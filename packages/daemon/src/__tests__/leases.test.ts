/** File leases: overlap conflicts, TTL, release, and one transaction per request. */
import { describe, it, expect, afterEach } from 'vitest';
import * as path from 'node:path';
import { uuidv7 } from '@agent-rooms/protocol';
import { EventStore } from '../store/event-store.js';
import { LeaseManager, MAX_LEASE_TTL_MS } from '../worktrees/leases.js';
import { ROOM, tempDir } from './fixtures.js';

const open: EventStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

function setup() {
  let t = Date.parse('2026-10-29T09:00:00.000Z');
  const clock = { now: () => new Date(t), advance: (ms: number) => (t += ms) };
  const store = EventStore.open(path.join(tempDir(), 'data', 'rooms.db'), { now: clock.now });
  open.push(store);
  const leases = new LeaseManager(store, { now: clock.now });
  return { store, leases, clock };
}

const taskA = uuidv7();
const taskB = uuidv7();
const MIN = 60_000;

const leaseEvents = (store: EventStore) =>
  store.events(ROOM).flatMap((e) => (e.type === 'lease' ? [{ ...e.payload, actor: e.actor.id, chain: e.causal_chain, id: e.id }] : []));

describe('two agents requesting overlapping globs', () => {
  it('grants the first, denies the second and names the lease in the way', () => {
    const { store, leases } = setup();
    const codex = leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['server/**'], mode: 'write' });
    expect(codex.granted).toBe(true);
    const codexId = codex.granted ? codex.lease.leaseId : '';

    const claude = leases.request({
      roomId: ROOM,
      agent: 'claude',
      taskId: taskB,
      globs: ['server/api/*.ts', 'client/**'],
      mode: 'write',
    });
    expect(claude.granted).toBe(false);
    expect(!claude.granted && claude.conflicts.map((l) => [l.leaseId, l.agent])).toEqual([[codexId, 'codex']]);

    const events = leaseEvents(store);
    const [requested, denied] = events.slice(-2);
    expect(requested).toMatchObject({ action: 'requested', actor: 'claude', agent: 'claude' });
    expect(denied).toMatchObject({ action: 'denied', actor: 'coordinator', conflicts_with: [codexId], chain: [requested!.id] });
    expect(leases.active(ROOM).map((l) => l.agent)).toEqual(['codex']);
  });

  it('grants a disjoint request beside it', () => {
    const { leases } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['server/**'], mode: 'write' });
    const claude = leases.request({ roomId: ROOM, agent: 'claude', taskId: taskB, globs: ['client/**'], mode: 'write' });
    expect(claude.granted).toBe(true);
    expect(leases.active(ROOM).map((l) => l.agent).sort()).toEqual(['claude', 'codex']);
  });

  it('denies a read over another agent’s write, and shares overlapping reads', () => {
    const { leases } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['server/**'], mode: 'write' });
    expect(leases.request({ roomId: ROOM, agent: 'grok', globs: ['server/**/*.ts'], mode: 'read' }).granted).toBe(false);
    expect(leases.request({ roomId: ROOM, agent: 'grok', globs: ['docs/**'], mode: 'read' }).granted).toBe(true);
    expect(leases.request({ roomId: ROOM, agent: 'claude', globs: ['docs/*.md'], mode: 'read' }).granted).toBe(true);
  });

  it('counts overlaps that differ only in letter case or reach a dotfile', () => {
    const { leases } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', globs: ['SRC/**'], mode: 'write' });
    expect(leases.request({ roomId: ROOM, agent: 'claude', globs: ['src/index.ts'], mode: 'write' }).granted).toBe(false);
    expect(leases.request({ roomId: ROOM, agent: 'claude', globs: ['src/.env'], mode: 'write' }).granted).toBe(false);
  });

  it('never blocks a holder with its own lease, but separates one agent’s tasks', () => {
    const { leases } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['src/**'], mode: 'write' });
    expect(leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['src/a.ts'], mode: 'write' }).granted).toBe(true);
    // Each task has its own branch, so two tasks writing the same file would conflict at merge.
    expect(leases.request({ roomId: ROOM, agent: 'codex', taskId: taskB, globs: ['src/a.ts'], mode: 'write' }).granted).toBe(false);
  });
});

describe('TTL', () => {
  it('stops an expired lease from blocking and records the expiry first', () => {
    const { store, leases, clock } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', globs: ['server/**'], mode: 'write', ttlMs: 10 * MIN });
    clock.advance(9 * MIN);
    expect(leases.request({ roomId: ROOM, agent: 'claude', globs: ['server/**'], mode: 'write' }).granted).toBe(false);
    clock.advance(1 * MIN);
    expect(leases.request({ roomId: ROOM, agent: 'claude', globs: ['server/**'], mode: 'write' }).granted).toBe(true);
    const actions = leaseEvents(store).map((e) => `${e.agent}:${e.action}`);
    expect(actions.slice(-3)).toEqual(['codex:expired', 'claude:requested', 'claude:granted']);
    expect(store.read.leases(ROOM).find((r) => r.agent === 'codex')?.status).toBe('expired');
  });

  it('sets expires_at from the TTL and expires at that instant', () => {
    const { leases, clock } = setup();
    const r = leases.request({ roomId: ROOM, agent: 'codex', globs: ['a/**'], mode: 'write', ttlMs: 5 * MIN });
    expect(r.granted && r.lease.expiresAt).toBe('2026-10-29T09:05:00.000Z');
    clock.advance(5 * MIN);
    expect(leases.active(ROOM)).toEqual([]);
    expect(leases.expireStale()).toBe(1);
    expect(leases.expireStale()).toBe(0);
  });

  it.each([0, -1, 1.5, MAX_LEASE_TTL_MS + 1])('refuses a TTL of %s ms', (ttlMs) => {
    const { leases } = setup();
    expect(() => leases.request({ roomId: ROOM, agent: 'codex', globs: ['a/**'], mode: 'write', ttlMs })).toThrow(RangeError);
  });
});

describe('release', () => {
  it('lets only the holder or the coordinator release, then frees the paths', () => {
    const { leases } = setup();
    const r = leases.request({ roomId: ROOM, agent: 'codex', globs: ['server/**'], mode: 'write' });
    const id = r.granted ? r.lease.leaseId : '';
    expect(() => leases.release(ROOM, id, { agent: 'claude' })).toThrow(/held by codex/);
    expect(leases.release(ROOM, id, { agent: 'codex' })).toBe(true);
    expect(leases.release(ROOM, id, 'coordinator')).toBe(false);
    expect(leases.request({ roomId: ROOM, agent: 'claude', globs: ['server/**'], mode: 'write' }).granted).toBe(true);
  });

  it('releases every lease of a task', () => {
    const { leases } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['a/**'], mode: 'write' });
    leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['b/**'], mode: 'read' });
    leases.request({ roomId: ROOM, agent: 'grok', taskId: taskB, globs: ['c/**'], mode: 'write' });
    expect(leases.releaseTask(ROOM, taskA)).toBe(2);
    expect(leases.active(ROOM).map((l) => l.agent)).toEqual(['grok']);
  });
});

describe('one transaction per request', () => {
  it('writes nothing, not even pending expiries, when the request is invalid', () => {
    const { store, leases, clock } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', globs: ['a/**'], mode: 'write', ttlMs: MIN });
    clock.advance(2 * MIN);
    const before = store.events(ROOM).length;
    expect(() => leases.request({ roomId: ROOM, agent: 'claude', globs: ['src/[ab].ts'], mode: 'write' })).toThrow();
    expect(() => leases.request({ roomId: ROOM, agent: 'claude', globs: ['../x/**'], mode: 'write' })).toThrow();
    expect(store.events(ROOM)).toHaveLength(before);
  });

  it('rebuilds to the same lease table', () => {
    const { store, leases, clock } = setup();
    leases.request({ roomId: ROOM, agent: 'codex', globs: ['server/**'], mode: 'write', ttlMs: MIN });
    leases.request({ roomId: ROOM, agent: 'claude', globs: ['server/**'], mode: 'write' });
    clock.advance(2 * MIN);
    leases.request({ roomId: ROOM, agent: 'claude', globs: ['server/**'], mode: 'write' });
    const before = store.snapshotProjections();
    store.rebuildProjections();
    expect(store.snapshotProjections()).toEqual(before);
  });
});
