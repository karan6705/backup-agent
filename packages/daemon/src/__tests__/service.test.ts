/**
 * M2: the daemon as a service. The typed API (protocol/src/api.ts) over a
 * stand-in port, the event stream (after commit only), approval cards
 * answered by a stand-in UI, and the ordered shutdown message.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { API_VERSION, ApiRequest, ApiStream, ApprovalCardWire, type ApiResponse } from '@agent-rooms/protocol';
import { runHost, type Host, type HostOutbound } from '../service/host.js';
import { createGit, gitOk } from '../worktrees/git.js';
import { memorySecrets } from './claude-harness.js';
import { tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const hosts: Host[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.daemon.stop();
});

/** A stand-in for Electron's parentPort, plus a client that sends requests and collects what comes back. */
async function start(daemonOptions: Record<string, unknown> = {}) {
  const out: HostOutbound[] = [];
  let toHost: (m: unknown) => void = () => undefined;
  const host = await runHost(
    { post: (m) => void out.push(structuredClone(m)), onMessage: (l) => (toHost = l) },
    // Chat mode has its own tests (chat.test.ts); here owner messages only go to the board.
    { daemon: { dataDir: path.join(tempDir('ar-svc-'), 'data'), logger: silent, tmutil: null, secrets: memorySecrets(), ...daemonOptions }, agentStatus: async () => [], chat: false },
  );
  hosts.push(host);
  let nextId = 1;
  const call = async (method: string, params: unknown = {}): Promise<ApiResponse> => {
    const id = nextId++;
    toHost({ type: 'request', request: { v: API_VERSION, id, method, params } });
    await vi.waitFor(() => expect(out.some((m) => m.type === 'response' && m.response.id === id)).toBe(true));
    return (out.find((m) => m.type === 'response' && m.response.id === id) as { response: ApiResponse }).response;
  };
  const raw = async (request: unknown): Promise<ApiResponse> => {
    const before = out.filter((m) => m.type === 'response').length;
    toHost({ type: 'request', request });
    await vi.waitFor(() => expect(out.filter((m) => m.type === 'response').length).toBe(before + 1));
    return (out.filter((m) => m.type === 'response').at(-1) as { response: ApiResponse }).response;
  };
  const streamed = () => out.flatMap((m) => (m.type === 'stream' ? [m.message] : []));
  return { host, out, call, raw, streamed, send: (m: unknown) => toHost(m) };
}

async function repo(): Promise<string> {
  const dir = path.join(tempDir('ar-svc-repo-'), 'repo');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# r\n');
  const git = createGit();
  await gitOk(git, dir, ['init', '-q', '-b', 'main']);
  await gitOk(git, dir, ['add', '-A']);
  await gitOk(git, dir, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start']);
  return fs.realpathSync(dir);
}

const ROOM = { name: 'Todo app', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude' };

const result = <T>(r: ApiResponse): T => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.result as T;
};

describe('the daemon API', () => {
  it('says it is ready with its status, and reports open agent network until M1', async () => {
    const s = await start();
    expect(s.out[0]).toMatchObject({ type: 'ready', status: { egressEnforced: false } });
    expect(result(await s.call('status'))).toMatchObject({ egressEnforced: false, build: expect.stringMatching(/development|release/) });
  });

  it('refuses what does not parse: another version, an unknown method, bad or extra params', async () => {
    const s = await start();
    expect(await s.raw({ v: 2, id: 7, method: 'status', params: {} })).toMatchObject({ ok: false, id: 7, error: { code: 'version' } });
    expect(await s.raw({ v: API_VERSION, id: 8, method: 'shell.run', params: {} })).toMatchObject({ ok: false, error: { code: 'unknown_method' } });
    expect(await s.raw({ v: API_VERSION, id: 9, method: 'timeline.page', params: { roomId: 'nope', afterSeq: 0, limit: 10 } })).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(await s.raw({ v: API_VERSION, id: 10, method: 'status', params: { extra: 1 } })).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(await s.raw('not an object')).toMatchObject({ ok: false, id: 0, error: { code: 'version' } });
    expect(await s.raw({ v: API_VERSION, id: 11, method: 'timeline.page', params: { roomId: '01a1d138-5bb3-7507-81c0-64eb3390d5cf', afterSeq: 0, limit: 10 } })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('creates a room with its settings (trust own, owner set by the daemon), lists it and pages its timeline', async () => {
    const s = await start();
    const r = await repo();
    const { roomId } = result<{ roomId: string }>(await s.call('room.create', { repo: r, room: ROOM }));
    const rooms = result<Array<{ roomId: string; room?: { trust: string; owner: string; planner: string } }>>(await s.call('rooms.list'));
    expect(rooms).toEqual([expect.objectContaining({ roomId, repo: r, room: expect.objectContaining({ ...ROOM, trust: 'own', owner: 'owner' }) })]);
    // A planner outside the room, and trust chosen by the UI, are refused.
    expect(await s.call('room.create', { repo: r, room: { ...ROOM, planner: 'grok' } })).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(await s.call('room.create', { repo: r, room: { ...ROOM, trust: 'collab' } })).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    // A disabled agent (agy, for now) cannot be added to a new room.
    const withAgy = { ...ROOM, agents: [...ROOM.agents, { agent: 'agy', vendor: 'agy' }] };
    expect(await s.call('room.create', { repo: r, room: withAgy })).toMatchObject({ ok: false, error: { code: 'refused', message: expect.stringContaining('Temporarily disabled') } });

    for (let i = 0; i < 3; i++) result(await s.call('owner.message', { roomId, to: 'claude', body: `hello ${i}` }));
    const first = result<{ events: Array<{ seq: number; type: string; origin: string }>; nextSeq: number }>(await s.call('timeline.page', { roomId, afterSeq: 0, limit: 2 }));
    expect(first.events.map((e) => e.type)).toEqual(['repo', 'message']);
    const next = result<{ events: Array<{ seq: number; origin: string }>; nextSeq: number }>(await s.call('timeline.page', { roomId, afterSeq: first.nextSeq, limit: 10 }));
    expect(next.events.map((e) => e.seq)).toEqual([3, 4]);
    expect(next.events.every((e) => e.origin === 'owner')).toBe(true);
    expect(result<{ events: unknown[]; nextSeq: number }>(await s.call('timeline.page', { roomId, afterSeq: 4, limit: 10 }))).toEqual({ events: [], nextSeq: 4 });
    expect(result(await s.call('budgets', { roomId }))).toEqual([]);
  });

  it('streams every committed event, and nothing from a transaction that rolled back', async () => {
    const s = await start();
    const { roomId } = result<{ roomId: string }>(await s.call('room.create', { repo: await repo(), room: ROOM }));
    const store = s.host.daemon.store;
    const append = () =>
      store.append({ room_id: roomId, type: 'message', origin: 'owner', actor: { kind: 'human', id: 'owner' }, causal_chain: [], payload: { kind: 'chat', from: 'owner', to: 'claude', body: 'x' } });
    expect(() =>
      store.transaction(() => {
        append();
        throw new Error('roll back');
      }),
    ).toThrow('roll back');
    store.transaction(() => {
      append();
      append();
    });
    const events = s.streamed().flatMap((m) => (m.stream === 'event' ? [m.event] : []));
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'repo'],
      [2, 'message'],
      [3, 'message'],
    ]);
    for (const m of s.streamed()) expect(ApiStream.safeParse(m).success).toBe(true);
  });

  it('sends a card to the UI and takes its answer back: granted, an answer to a card no longer waiting, and a wrong typed code', async () => {
    const s = await start();
    const { roomId } = result<{ roomId: string }>(await s.call('room.create', { repo: await repo(), room: ROOM }));
    const d = s.host.daemon;
    const worktree = fs.realpathSync(tempDir('ar-svc-wt-'));
    const session = d.policy.registerSession({ roomId, agent: 'claude', engine: 'claude', worktree, trust: 'own', sandbox: { kind: 'none' } });
    const ask = (command: string) => d.policy.authorize({ session, origin: 'own_agent', causalChain: [], action: { kind: 'command', command }, vendor: { tool: 'Bash', ref: 'r' } });
    const cards = () => s.streamed().flatMap((m) => (m.stream === 'card' ? [m.card] : []));

    const one = ask('make build');
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    const card = cards()[0]!;
    expect(ApprovalCardWire.safeParse(card).success).toBe(true);
    expect(card).toMatchObject({ roomId, agent: 'claude', ruleId: 'other-shell', action: 'make build' });
    expect(card.chain.at(-1)).toMatchObject({ type: 'tool_request' });
    expect(result<unknown[]>(await s.call('approvals.waiting', { roomId }))).toHaveLength(1);
    result(await s.call('approval.answer', { requestId: card.requestId, granted: true }));
    expect(await one).toMatchObject({ outcome: 'allow' });
    // Answered once; a second answer finds nothing waiting.
    expect(await s.call('approval.answer', { requestId: card.requestId, granted: true })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const granted = d.store.events(roomId).find((e) => e.type === 'approval' && e.payload.action === 'granted');
    expect(granted?.payload).toMatchObject({ approver: { kind: 'desktop', id: 'owner' } });

    // A typed confirmation: the card carries the code; a wrong code is a deny.
    const two = ask('sudo ls');
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    const typed = cards()[1]!;
    expect(typed.typedCode).toMatch(/^[A-Z0-9]{4}$/);
    result(await s.call('approval.answer', { requestId: typed.requestId, granted: true, typed: 'CONFIRM XXXX' }));
    expect(await two).toMatchObject({ outcome: 'deny' });
  });

  it('records a card nobody answered as expired and denies the action; a late answer is refused', async () => {
    const s = await start({ approvalTtlMs: 400 });
    const { roomId } = result<{ roomId: string }>(await s.call('room.create', { repo: await repo(), room: ROOM }));
    const d = s.host.daemon;
    const session = d.policy.registerSession({ roomId, agent: 'claude', engine: 'claude', worktree: fs.realpathSync(tempDir('ar-svc-wt-')), trust: 'own', sandbox: { kind: 'none' } });
    const pending = d.policy.authorize({ session, origin: 'own_agent', causalChain: [], action: { kind: 'command', command: 'make build' }, vendor: { tool: 'Bash', ref: 'r' } });
    await vi.waitFor(() => expect(s.streamed().some((m) => m.stream === 'card')).toBe(true));
    const card = s.streamed().flatMap((m) => (m.stream === 'card' ? [m.card] : []))[0]!;

    // Nobody answers: the card expires, is recorded as expired, and the action is denied.
    expect(await pending).toMatchObject({ outcome: 'deny' });
    const approvals = d.store.events(roomId).flatMap((e) => (e.type === 'approval' ? [e.payload.action] : []));
    expect(approvals).toEqual(['requested', 'expired']);
    // The UI saw the expiry on the stream, and the card is no longer waiting.
    expect(s.streamed().some((m) => m.stream === 'event' && m.event.type === 'approval' && m.event.payload.action === 'expired')).toBe(true);
    expect(result<unknown[]>(await s.call('approvals.waiting', { roomId }))).toEqual([]);

    // A late yes changes nothing: refused, and no grant is recorded.
    expect(await s.call('approval.answer', { requestId: card.requestId, granted: true })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(d.store.events(roomId).some((e) => e.type === 'approval' && e.payload.action === 'granted')).toBe(false);
  });

  it('rebuilds the same timeline and room list after a restart', async () => {
    const dataDir = path.join(tempDir('ar-svc-restart-'), 'data');
    const first = await start({ dataDir });
    const { roomId } = result<{ roomId: string }>(await first.call('room.create', { repo: await repo(), room: ROOM }));
    for (let i = 0; i < 3; i++) result(await first.call('owner.message', { roomId, to: 'codex', body: `note ${i}` }));
    const before = result<{ events: unknown[] }>(await first.call('timeline.page', { roomId, afterSeq: 0, limit: 500 }));
    const roomsBefore = result(await first.call('rooms.list'));
    first.send({ type: 'shutdown' });
    await first.host.stopped;
    hosts.splice(hosts.indexOf(first.host), 1);

    const second = await start({ dataDir });
    expect(result(await second.call('timeline.page', { roomId, afterSeq: 0, limit: 500 }))).toEqual(before);
    expect(result(await second.call('rooms.list'))).toEqual(roomsBefore);
  });

  it('shuts down in order on request and says so', async () => {
    const s = await start();
    const { roomId } = result<{ roomId: string }>(await s.call('room.create', { repo: await repo(), room: ROOM }));
    s.send({ type: 'shutdown' });
    await s.host.stopped;
    expect(s.out.at(-1)).toEqual({ type: 'stopped' });
    expect(s.host.daemon.store.isOpen).toBe(false);
    hosts.splice(0);
    expect(roomId).toBeTruthy();
  });

  it('has a schema for every method the daemon serves', () => {
    const methods = ApiRequest.options.map((o) => o.shape.method.value).sort();
    expect(methods).toEqual(['agents.status', 'apply.request', 'apply.state', 'apply.undo', 'approval.answer', 'approvals.waiting', 'budgets', 'chat.activity', 'chat.stop', 'merge.request', 'merge.review', 'owner.message', 'patch.delete', 'patches', 'plan.decide', 'plan.run', 'plan.start', 'plans', 'room.agents', 'room.create', 'room.settings', 'rooms.list', 'status', 'task.retry', 'tasks', 'timeline.page']);
  });
});
