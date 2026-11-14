/**
 * The room event log.
 *
 * `append` is the only write path. In one IMMEDIATE transaction it validates
 * the event, scrubs secrets from the payload (before hashing, so a raw secret
 * never reaches disk or the chain), checks that every causal-chain id is an
 * earlier event in the same room, computes taint, assigns seq and the hash
 * link, inserts, and updates the projections. Either all of that commits or
 * none of it does.
 *
 * One process holds the database (see openDatabase), and better-sqlite3 runs
 * each transaction to completion before the next, so there is one writer.
 */

import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  EventInput,
  GENESIS_HASH,
  SCHEMA_VERSION,
  StoredEvent,
  canonicalJson,
  uuidv7,
  type RoomSettings,
  type Taint,
} from '@agent-rooms/protocol';
import { createHash } from 'node:crypto';
import { scrubDeep } from '../security/scrub.js';
import { openDatabase, type Db } from './db.js';
import { applyEvent } from './projections.js';
import { createReadModel, type ReadModel } from './read-model.js';
import { PROJECTION_DDL, PROJECTION_KEYS, PROJECTION_TABLES } from './schema.js';

export class ChainBrokenError extends Error {
  constructor(readonly failure: ChainFailure) {
    super(
      `event log hash chain is broken in room ${failure.roomId} at seq ${failure.seq}` +
        `${failure.eventId ? ` (event ${failure.eventId})` : ''}: ${failure.reason}`,
    );
    this.name = 'ChainBrokenError';
  }
}

export interface ChainFailure {
  roomId: string;
  seq: number;
  eventId?: string;
  reason: string;
}

export type ChainReport = { ok: true; events: number } | ({ ok: false } & ChainFailure);

export interface AppendResult {
  event: StoredEvent;
  /** Labels of secrets removed from the payload before it was stored. */
  redactions: string[];
}

export interface EventStoreOptions {
  /** Check every room's hash chain when opening. Default true. */
  verify?: boolean;
  now?: () => Date;
  /** Told about every write that arrives after close() (the write then throws StoreClosedError); the daemon logs it. */
  onLateWrite?: (late: { type: string; roomId: string }) => void;
}

/** A write after the store closed. It is never stored, and never silent: onLateWrite heard about it first. */
export class StoreClosedError extends Error {
  constructor(readonly type: string) {
    super(`the event log is closed; a ${type} event was not recorded`);
    this.name = 'StoreClosedError';
  }
}

interface EventRow {
  room_id: string;
  seq: number;
  id: string;
  type: string;
  taint: string;
  event_json: string;
  hash: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export class EventStore {
  /** Typed, read-only access to the projections. */
  readonly read: ReadModel;
  private readonly orm;
  private readonly now: () => Date;
  private readonly stmts;

  private constructor(
    readonly file: string,
    private readonly db: Db,
    private readonly options: EventStoreOptions,
  ) {
    this.orm = drizzle(db);
    this.read = createReadModel(this.orm);
    this.now = options.now ?? (() => new Date());
    this.stmts = {
      head: db.prepare<[string], { seq: number; hash: string }>(
        'SELECT seq, hash FROM events WHERE room_id = ? ORDER BY seq DESC LIMIT 1',
      ),
      taintOf: db.prepare<[string, string], { taint: string }>('SELECT taint FROM events WHERE room_id = ? AND id = ?'),
      insert: db.prepare(
        'INSERT INTO events (room_id, seq, id, type, taint, event_json, hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ),
      rooms: db.prepare<[], { room_id: string }>('SELECT DISTINCT room_id FROM events ORDER BY room_id'),
      roomEvents: db.prepare<[string], EventRow>('SELECT * FROM events WHERE room_id = ? ORDER BY seq'),
      allEvents: db.prepare<[], EventRow>('SELECT * FROM events ORDER BY rowid'),
      byId: db.prepare<[string], EventRow>('SELECT * FROM events WHERE id = ?'),
      page: db.prepare<[string, number, number], EventRow>('SELECT * FROM events WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?'),
      pins: db.prepare<[], EventRow>("SELECT * FROM events WHERE type = 'repo' ORDER BY rowid"),
      lastSeq: db.prepare<[], { room_id: string; seq: number }>('SELECT room_id, MAX(seq) AS seq FROM events GROUP BY room_id'),
    };
  }

  /** Listeners told about every event after it is committed (never one a rolled-back transaction wrote). */
  private readonly appendListeners = new Set<(event: StoredEvent) => void>();
  /** Events appended inside a transaction that has not committed yet. */
  private pendingEmit: StoredEvent[] = [];

  /** Called with each event after its transaction commits. Returns an unsubscribe function. */
  onAppend(listener: (event: StoredEvent) => void): () => void {
    this.appendListeners.add(listener);
    return () => this.appendListeners.delete(listener);
  }

  private emitCommitted(): void {
    const events = this.pendingEmit;
    this.pendingEmit = [];
    for (const e of events) {
      for (const l of this.appendListeners) {
        try {
          l(e);
        } catch {
          // A listener's failure never affects the write, which is already committed.
        }
      }
    }
  }

  /** A room's events after `afterSeq`, at most `limit`, in order. */
  eventsPage(roomId: string, afterSeq: number, limit: number): StoredEvent[] {
    return this.stmts.page.all(roomId, afterSeq, limit).map((row) => StoredEvent.parse(rowToEvent(row)));
  }

  /** Every room with a pin, oldest first: its first pin (repo, settings, time) and its last seq. */
  rooms(): Array<{ roomId: string; firstPin: StoredEvent; lastSeq: number; settings?: RoomSettings }> {
    const last = new Map(this.stmts.lastSeq.all().map((r) => [r.room_id, r.seq]));
    const seen = new Map<string, StoredEvent>();
    // The room's current settings: the latest repo event that carries them.
    const settings = new Map<string, RoomSettings>();
    for (const row of this.stmts.pins.all()) {
      const e = StoredEvent.parse(rowToEvent(row));
      if (!seen.has(e.room_id)) seen.set(e.room_id, e);
      if (e.type === 'repo' && e.payload.room) settings.set(e.room_id, e.payload.room);
    }
    return [...seen.values()].map((firstPin) => {
      const s = settings.get(firstPin.room_id);
      return { roomId: firstPin.room_id, firstPin, lastSeq: last.get(firstPin.room_id) ?? 0, ...(s ? { settings: s } : {}) };
    });
  }

  /**
   * Open the store. By default every room's hash chain is verified first, and
   * a broken chain throws ChainBrokenError: the daemon refuses to run on a log
   * it cannot trust.
   */
  static open(file: string, options: EventStoreOptions = {}): EventStore {
    const { db, projectionsDropped } = openDatabase(file);
    const store = new EventStore(file, db, options);
    if (options.verify !== false) {
      const report = store.verifyChain();
      if (!report.ok) {
        store.close();
        throw new ChainBrokenError(report);
      }
    }
    if (projectionsDropped) store.rebuildProjections();
    return store;
  }

  /** False once close() ran. */
  get isOpen(): boolean {
    return this.db.open;
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  append(input: unknown): AppendResult {
    const parsed = EventInput.parse(input);
    if (!this.db.open) {
      this.options.onLateWrite?.({ type: parsed.type, roomId: parsed.room_id });
      throw new StoreClosedError(parsed.type);
    }
    const redactions: string[] = [];
    // Re-validated after scrubbing: a redaction marker must still fit the schema.
    const event = EventInput.parse({ ...parsed, payload: scrubDeep(parsed.payload, redactions) });

    const stored = this.db
      .transaction((): StoredEvent => {
        const head = this.stmts.head.get(event.room_id);
        const taint = this.taintFor(event);
        const withoutHash = {
          ...event,
          schema_version: SCHEMA_VERSION,
          id: uuidv7(this.now().getTime()),
          seq: (head?.seq ?? 0) + 1,
          ts: this.now().toISOString(),
          taint,
          prev_hash: head?.hash ?? GENESIS_HASH,
        };
        const eventJson = canonicalJson(withoutHash);
        const full = StoredEvent.parse({ ...withoutHash, hash: sha256(eventJson) });
        this.stmts.insert.run(full.room_id, full.seq, full.id, full.type, full.taint, eventJson, full.hash);
        applyEvent(this.orm, full);
        return full;
      })
      .immediate();
    this.pendingEmit.push(stored);
    if (!this.db.inTransaction) this.emitCommitted();
    return { event: stored, redactions };
  }

  /**
   * Run `fn` in one transaction: every append inside it commits together or
   * not at all, and nothing else writes in between. `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T {
    const outer = !this.db.inTransaction;
    const before = this.pendingEmit.length;
    try {
      const result = this.db.transaction(fn).immediate();
      if (outer) this.emitCommitted();
      return result;
    } catch (err) {
      // Rolled back (this level or the whole transaction): its events were never committed.
      this.pendingEmit.length = outer ? 0 : before;
      throw err;
    }
  }

  /**
   * `remote` when the event itself has a remote origin or any event in its
   * causal chain does. Chain events carry their own taint, which already
   * covers their chains, so one level is enough. Every chain id must be an
   * earlier event in this room.
   */
  private taintFor(event: EventInput): Taint {
    let taint: Taint = event.origin === 'remote_user' || event.origin === 'remote_agent' ? 'remote' : 'local';
    for (const id of event.causal_chain) {
      const row = this.stmts.taintOf.get(event.room_id, id);
      if (!row) throw new Error(`causal_chain names ${id}, which is not an event in room ${event.room_id}`);
      if (row.taint === 'remote') taint = 'remote';
    }
    return taint;
  }

  /** One event by id. */
  event(id: string): StoredEvent | undefined {
    const row = this.stmts.byId.get(id);
    return row ? StoredEvent.parse(rowToEvent(row)) : undefined;
  }

  /** A room's events in order. */
  events(roomId: string): StoredEvent[] {
    return this.stmts.roomEvents.all(roomId).map((row) => StoredEvent.parse(rowToEvent(row)));
  }

  /**
   * Re-derive every hash and link. Reports the first event that does not
   * check out: a changed field changes its hash, a changed hash breaks the
   * next event's prev_hash, and a removed or inserted event breaks seq.
   */
  verifyChain(): ChainReport {
    let count = 0;
    for (const { room_id: roomId } of this.stmts.rooms.all()) {
      let prev = GENESIS_HASH;
      let expectedSeq = 1;
      for (const row of this.stmts.roomEvents.iterate(roomId)) {
        const fail = (reason: string): ChainReport => ({ ok: false, roomId, seq: row.seq, eventId: row.id, reason });
        if (row.seq !== expectedSeq) return fail(`expected seq ${expectedSeq}, found ${row.seq}`);
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(row.event_json);
        } catch {
          return fail('event_json is not valid JSON');
        }
        if (canonicalJson(event) !== row.event_json) return fail('event_json is not in canonical form');
        if (sha256(row.event_json) !== row.hash) return fail('hash does not match the event contents');
        if (event.prev_hash !== prev) return fail('prev_hash does not link to the previous event');
        const columns = { room_id: row.room_id, seq: row.seq, id: row.id, type: row.type, taint: row.taint };
        for (const [k, v] of Object.entries(columns)) {
          if (event[k] !== v) return fail(`column ${k} does not match the hashed event`);
        }
        if (!StoredEvent.safeParse(rowToEvent(row)).success) return fail('event does not match the schema');
        prev = row.hash;
        expectedSeq++;
        count++;
      }
    }
    return { ok: true, events: count };
  }

  /** Drop every projection table and rebuild them by replaying the log in append order. */
  rebuildProjections(): void {
    this.db
      .transaction(() => {
        for (const table of PROJECTION_TABLES) this.db.exec(`DROP TABLE IF EXISTS ${table}`);
        this.db.exec(PROJECTION_DDL);
        // Read first: better-sqlite3 refuses writes while a cursor is open on the connection.
        for (const row of this.stmts.allEvents.all()) applyEvent(this.orm, StoredEvent.parse(rowToEvent(row)));
      })
      .immediate();
  }

  /** Every projection row, ordered by primary key. For tests and diagnostics. */
  snapshotProjections(): Record<string, unknown[]> {
    const out: Record<string, unknown[]> = {};
    for (const table of PROJECTION_TABLES) {
      out[table] = this.db.prepare(`SELECT * FROM ${table} ORDER BY ${PROJECTION_KEYS[table].join(', ')}`).all();
    }
    return out;
  }
}

function rowToEvent(row: EventRow): unknown {
  return { ...JSON.parse(row.event_json), hash: row.hash };
}
