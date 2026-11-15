/**
 * File leases: which agent may write, or read, which paths of the repo.
 *
 * A lease is held by an agent for a task and expires after its TTL. Two
 * leases conflict when their globs overlap (globsOverlap, which errs toward
 * yes), at least one of them is a write lease, and they have different
 * holders. A request that conflicts with a live lease is denied, naming the
 * leases in the way. An expired lease never blocks; it is marked `expired`
 * the next time its room's leases are checked, and at startup.
 *
 * Each request is one transaction: the agent's `requested` event and the
 * coordinator's `granted` or `denied` commit together, after the conflict
 * check, with no other write in between.
 */

import { globMatches, globsOverlap, uuidv7 } from '@agent-rooms/protocol';
import { COORDINATOR } from '../coordinator/actor.js';
import type { EventStore } from '../store/event-store.js';
import type { LeaseRow } from '../store/read-model.js';

export const DEFAULT_LEASE_TTL_MS = 30 * 60_000;
export const MAX_LEASE_TTL_MS = 4 * 60 * 60_000;

export type LeaseMode = 'read' | 'write';

export interface Lease {
  leaseId: string;
  roomId: string;
  agent: string;
  taskId?: string;
  globs: string[];
  mode: LeaseMode;
  expiresAt: string;
}

export interface LeaseRequest {
  roomId: string;
  agent: string;
  taskId?: string;
  globs: string[];
  mode: LeaseMode;
  ttlMs?: number;
  causalChain?: string[];
}

export type LeaseResult = { granted: true; lease: Lease } | { granted: false; leaseId: string; conflicts: Lease[] };

type Holder = Pick<Lease, 'agent' | 'taskId' | 'globs' | 'mode'>;

function conflicts(a: Holder, b: Holder): boolean {
  if (a.agent === b.agent && a.taskId === b.taskId) return false;
  if (a.mode === 'read' && b.mode === 'read') return false;
  return a.globs.some((x) => b.globs.some((y) => globsOverlap(x, y)));
}

function payloadOf(row: LeaseRow) {
  return {
    lease_id: row.leaseId,
    agent: row.agent,
    globs: JSON.parse(row.globs) as string[],
    mode: row.mode as LeaseMode,
    ...(row.taskId ? { task_id: row.taskId } : {}),
  };
}

export class LeaseManager {
  private readonly now: () => Date;

  constructor(
    private readonly store: EventStore,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  request(req: LeaseRequest): LeaseResult {
    const ttl = req.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_LEASE_TTL_MS) {
      throw new RangeError(`lease ttl must be a whole number of ms from 1 to ${MAX_LEASE_TTL_MS}`);
    }
    return this.store.transaction((): LeaseResult => {
      this.expireStale(req.roomId);
      const leaseId = uuidv7(this.now().getTime());
      const fields = {
        lease_id: leaseId,
        agent: req.agent,
        globs: req.globs,
        mode: req.mode,
        ...(req.taskId ? { task_id: req.taskId } : {}),
      };
      const requested = this.store.append({
        room_id: req.roomId,
        type: 'lease',
        origin: 'own_agent',
        actor: { kind: 'agent', id: req.agent },
        causal_chain: req.causalChain ?? [],
        payload: { action: 'requested', ...fields },
      }).event;

      const blocking = this.active(req.roomId).filter((held) => conflicts(held, req));
      if (blocking.length > 0) {
        this.store.append({
          room_id: req.roomId,
          type: 'lease',
          ...COORDINATOR,
          causal_chain: [requested.id],
          payload: { action: 'denied', ...fields, conflicts_with: blocking.map((l) => l.leaseId) },
        });
        return { granted: false, leaseId, conflicts: blocking };
      }

      const expiresAt = new Date(this.now().getTime() + ttl).toISOString();
      this.store.append({
        room_id: req.roomId,
        type: 'lease',
        ...COORDINATOR,
        causal_chain: [requested.id],
        payload: { action: 'granted', ...fields, expires_at: expiresAt },
      });
      const lease: Lease = { leaseId, roomId: req.roomId, agent: req.agent, globs: req.globs, mode: req.mode, expiresAt };
      if (req.taskId) lease.taskId = req.taskId;
      return { granted: true, lease };
    });
  }

  /** Live leases in a room: granted and not yet past their expiry. */
  active(roomId: string): Lease[] {
    return this.store.read
      .leases(roomId)
      .filter((row) => this.isLive(row))
      .map((row) => {
        const lease: Lease = {
          leaseId: row.leaseId,
          roomId: row.roomId,
          agent: row.agent,
          globs: JSON.parse(row.globs) as string[],
          mode: row.mode as LeaseMode,
          expiresAt: row.expiresAt!,
        };
        if (row.taskId) lease.taskId = row.taskId;
        return lease;
      });
  }

  /**
   * The live lease of this holder that covers `path` (relative to the
   * worktree), if any. A write lease covers reads too. Matching follows the
   * dotfile rule: a wildcard never covers a dotfile the glob does not name.
   */
  covering(q: { roomId: string; agent: string; taskId?: string; path: string; mode: LeaseMode }): Lease | undefined {
    return this.active(q.roomId).find(
      (l) =>
        l.agent === q.agent &&
        (l.taskId === undefined || l.taskId === q.taskId) &&
        (q.mode === 'read' || l.mode === 'write') &&
        l.globs.some((g) => globMatches(g, q.path)),
    );
  }

  /** Mark every granted lease past its expiry as `expired`, in one room or all. Returns how many. */
  expireStale(roomId?: string): number {
    const stale = this.store.read.leases(roomId).filter((row) => row.status === 'granted' && !this.isLive(row));
    this.store.transaction(() => {
      for (const row of stale) {
        this.store.append({
          room_id: row.roomId,
          type: 'lease',
          ...COORDINATOR,
          causal_chain: [],
          payload: { action: 'expired', ...payloadOf(row), ...(row.expiresAt ? { expires_at: row.expiresAt } : {}) },
        });
      }
    });
    return stale.length;
  }

  /**
   * Release a granted lease. Only its holder or the coordinator may. Returns
   * false when the lease was no longer granted.
   */
  release(roomId: string, leaseId: string, by: { agent: string } | 'coordinator', causalChain: string[] = []): boolean {
    return this.store.transaction(() => {
      const row = this.store.read.leases(roomId).find((r) => r.leaseId === leaseId);
      if (!row) throw new Error(`no lease ${leaseId} in room ${roomId}`);
      if (by !== 'coordinator' && by.agent !== row.agent) {
        throw new Error(`lease ${leaseId} is held by ${row.agent}; only its holder or the coordinator releases it`);
      }
      if (row.status !== 'granted') return false;
      const who =
        by === 'coordinator' ? COORDINATOR : ({ origin: 'own_agent', actor: { kind: 'agent', id: by.agent } } as const);
      this.store.append({
        room_id: roomId,
        type: 'lease',
        ...who,
        causal_chain: causalChain,
        payload: { action: 'released', ...payloadOf(row) },
      });
      return true;
    });
  }

  /**
   * Renew a live lease, as the coordinator (agents cannot). The new expiry is
   * `ttlMs` from now, but never more than MAX_LEASE_TTL_MS after the lease was
   * first granted. Returns the new expiry, or undefined when the lease is not
   * live or has already reached its maximum.
   */
  renew(roomId: string, leaseId: string, ttlMs = DEFAULT_LEASE_TTL_MS, causalChain: string[] = []): string | undefined {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_LEASE_TTL_MS) throw new RangeError(`lease ttl must be a whole number of ms from 1 to ${MAX_LEASE_TTL_MS}`);
    return this.store.transaction(() => {
      const row = this.store.read.leases(roomId).find((r) => r.leaseId === leaseId);
      if (!row || !this.isLive(row)) return undefined;
      const first = this.store.events(roomId).find((e) => e.type === 'lease' && e.payload.lease_id === leaseId && e.payload.action === 'granted');
      if (!first) return undefined;
      const limit = Date.parse(first.ts) + MAX_LEASE_TTL_MS;
      const next = Math.min(this.now().getTime() + ttlMs, limit);
      if (next <= Date.parse(row.expiresAt!)) return undefined;
      const expiresAt = new Date(next).toISOString();
      this.store.append({
        room_id: roomId,
        type: 'lease',
        ...COORDINATOR,
        causal_chain: [first.id, ...causalChain].slice(-64),
        payload: { action: 'granted', ...payloadOf(row), expires_at: expiresAt },
      });
      return expiresAt;
    });
  }

  /** Release every granted lease of a task, as the coordinator. Returns how many. */
  releaseTask(roomId: string, taskId: string, causalChain: string[] = []): number {
    const held = this.store.read.leases(roomId).filter((r) => r.taskId === taskId && r.status === 'granted');
    this.store.transaction(() => {
      for (const row of held) this.release(roomId, row.leaseId, 'coordinator', causalChain);
    });
    return held.length;
  }

  private isLive(row: LeaseRow): boolean {
    return row.status === 'granted' && row.expiresAt !== null && Date.parse(row.expiresAt) > this.now().getTime();
  }
}
