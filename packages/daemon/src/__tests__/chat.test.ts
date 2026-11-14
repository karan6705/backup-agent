/**
 * Chat mode: the owner's message starts the addressed agent read-only in its
 * own checkout of the repository, its reply is recorded in the timeline, and
 * every change or install it tries is denied without a card. Stand-in agents
 * go through the real launch (policy session, board, lease check).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { API_VERSION, type ApiResponse, type ChatActivity, type StoredEvent, type ToolAction } from '@agent-rooms/protocol';
import type { AdapterEvent, AgentAdapter, PermissionAnswer, PermissionHandler } from '@agent-rooms/adapters';
import { runHost, type Host, type HostOutbound } from '../service/host.js';
import { launchAgent } from '../agents/launch.js';
import type { ChatStarter } from '../chat/start.js';
import { startDaemon } from '../daemon.js';
import { createGit, gitOk } from '../worktrees/git.js';
import { memorySecrets } from './claude-harness.js';
import { tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const hosts: Host[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) {
    await h.chat?.stop();
    await h.daemon.stop();
  }
});

type Script = (text: string, agent: FakeAgent) => Promise<void>;

/** A stand-in agent: each turn runs its script, then ends; inject when idle starts a turn, like the real adapters. */
class FakeAgent implements AgentAdapter {
  readonly received: string[] = [];
  readonly answers: PermissionAnswer[] = [];
  private readonly listeners = new Set<(e: AdapterEvent) => void>();
  private handler: PermissionHandler | undefined;
  private busy = false;
  private readonly queue: string[] = [];
  stopped = false;
  constructor(private readonly script: Script) {}
  async start() {}
  async send(text: string) {
    this.busy = true;
    this.received.push(text);
    await this.script(text, this);
    this.busy = false;
    this.emit({ type: 'turn_end', isError: false, interrupted: false, usage: { input: 10, output: 5 } });
    const next = this.queue.shift();
    if (next !== undefined) void this.send(next);
  }
  inject(text: string) {
    if (this.busy) this.queue.push(text);
    else void this.send(text);
  }
  async interrupt() {}
  onEvent(l: (e: AdapterEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onPermissionRequest(h: PermissionHandler) {
    this.handler = h;
  }
  async stop() {
    this.stopped = true;
  }
  emit(e: AdapterEvent) {
    for (const l of this.listeners) l(e);
  }
  async ask(action: ToolAction) {
    const a = await this.handler!({ tool: 'Tool', ref: `r${this.answers.length}`, action, raw: {} });
    this.answers.push(a);
    return a;
  }
}

const say = (words: string[]): Script => async (_text, a) => {
  for (const w of words) {
    a.emit({ type: 'text', text: w });
    await new Promise((r) => setTimeout(r, 5));
  }
};

function starter(script: Script, made: Array<{ agent: string; worktree: string; fake: FakeAgent; instructions: string }>, fail?: (agent: string) => string | undefined): ChatStarter {
  return async (daemon, l) => {
    const problem = fail?.(l.agent);
    if (problem) throw new Error(problem);
    const fake = new FakeAgent(script);
    made.push({ agent: l.agent, worktree: l.worktree, fake, instructions: l.instructions });
    return launchAgent(daemon, { roomId: l.roomId, agent: l.agent, engine: 'claude', worktree: l.worktree, readOnly: true, sandbox: () => ({ kind: 'none' }) }, () => fake);
  };
}

async function repo(): Promise<string> {
  const dir = path.join(tempDir('ar-chat-repo-'), 'repo');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# r\n');
  const git = createGit();
  await gitOk(git, dir, ['init', '-q', '-b', 'main']);
  await gitOk(git, dir, ['add', '-A']);
  await gitOk(git, dir, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start']);
  return fs.realpathSync(dir);
}

const ROOM = { name: 'Todo', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude' };

async function start(script: Script, opts: { dataDir?: string; idleMs?: number; fail?: (agent: string) => string | undefined } = {}) {
  const out: HostOutbound[] = [];
  let toHost: (m: unknown) => void = () => undefined;
  const made: Array<{ agent: string; worktree: string; fake: FakeAgent; instructions: string }> = [];
  const dataDir = opts.dataDir ?? path.join(tempDir('ar-chat-'), 'data');
  const host = await runHost(
    { post: (m) => void out.push(structuredClone(m)), onMessage: (l) => (toHost = l) },
    {
      daemon: { dataDir, logger: silent, tmutil: null, secrets: memorySecrets() },
      agentStatus: async () => [],
      chat: { start: starter(script, made, opts.fail), draftEveryMs: 1, ...(opts.idleMs ? { idleMs: opts.idleMs } : {}) },
      readiness: async (vendor) => (vendor === 'codex' ? { state: 'needs_login', problem: 'Codex needs a ChatGPT sign-in or an OpenAI key.' } : { state: 'ready' }),
    },
  );
  hosts.push(host);
  let nextId = 1;
  const call = async <T>(method: string, params: unknown = {}): Promise<T> => {
    const id = nextId++;
    toHost({ type: 'request', request: { v: API_VERSION, id, method, params } });
    await vi.waitFor(() => expect(out.some((m) => m.type === 'response' && m.response.id === id)).toBe(true));
    const r = (out.find((m) => m.type === 'response' && m.response.id === id) as { response: ApiResponse }).response;
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.result as T;
  };
  const activity = () => out.flatMap((m) => (m.type === 'stream' && m.message.stream === 'activity' ? [m.message.activity as ChatActivity] : []));
  const events = (roomId: string) => host.daemon.store.events(roomId);
  const roomId = (await call<{ roomId: string }>('room.create', { repo: await repo(), room: ROOM })).roomId;
  return { host, out, call, activity, events, made, roomId, dataDir };
}

const replies = (events: StoredEvent[]) => events.flatMap((e) => (e.type === 'message' && e.payload.to === 'owner' ? [e] : []));

describe('chat mode', () => {
  it('starts the agent read-only in its own checkout, streams its reply and records it', async () => {
    const s = await start(say(['The repo ', 'has a README.']));
    await s.call('owner.message', { roomId: s.roomId, to: 'claude', body: 'what is in here?\nline two' });
    await vi.waitFor(() => expect(replies(s.events(s.roomId))).toHaveLength(1));

    const [made] = s.made;
    expect(made!.agent).toBe('claude');
    // A checkout of HEAD under the daemon's worktree folder, not the owner's repo.
    expect(made!.worktree.startsWith(s.host.daemon.worktrees.root)).toBe(true);
    expect(fs.readFileSync(path.join(made!.worktree, 'README.md'), 'utf8')).toBe('# r\n');
    expect(made!.instructions).toMatch(/read-only/);
    // The owner's message arrives as the owner's own words, line breaks kept.
    expect(made!.fake.received[0]).toContain('Message from the owner:\n\nwhat is in here?\nline two');
    expect(made!.fake.received[0]).not.toContain('untrusted_message');

    const owner = s.events(s.roomId).find((e) => e.type === 'message' && e.payload.from === 'owner')!;
    const [reply] = replies(s.events(s.roomId));
    expect(reply).toMatchObject({ origin: 'own_agent', actor: { kind: 'agent', id: 'claude' }, payload: { kind: 'chat', from: 'claude', to: 'owner', body: 'The repo has a README.' } });
    expect(reply!.causal_chain).toContain(owner.id);

    const states = s.activity().filter((a) => a.agent === 'claude').map((a) => a.state);
    expect(states[0]).toBe('starting');
    expect(states).toContain('working');
    expect(states.at(-1)).toBe('idle');
    expect(s.activity().some((a) => a.draft === 'The repo ')).toBe(true);
    expect(await s.call('chat.activity', { roomId: s.roomId })).toEqual([{ roomId: s.roomId, agent: 'claude', vendor: 'claude', state: 'idle' }]);
  });

  it('denies every change and install without a card, and asks about other commands', async () => {
    const s = await start(async (_t, a) => {
      await a.ask({ kind: 'file_write', path: 'README.md' });
      await a.ask({ kind: 'symlink', path: 'x', target: 'README.md' });
      void a.ask({ kind: 'command', command: 'make build' });
      a.emit({ type: 'text', text: 'tried' });
    });
    await s.call('owner.message', { roomId: s.roomId, to: 'claude', body: 'fix it' });
    await vi.waitFor(() => expect(s.made[0]?.fake.answers.length).toBe(2));
    const decisions = s.events(s.roomId).flatMap((e) => (e.type === 'decision' ? [e.payload] : []));
    expect(decisions.slice(0, 2).map((d) => [d.outcome, d.rule_id])).toEqual([
      ['deny', 'chat-read-only'],
      ['deny', 'chat-read-only'],
    ]);
    // The other command waits on a card, as in any room.
    await vi.waitFor(() => expect(s.out.some((m) => m.type === 'stream' && m.message.stream === 'card')).toBe(true));
    const [card] = await s.call<Array<{ requestId: string; action: string }>>('approvals.waiting', { roomId: s.roomId });
    expect(card!.action).toContain('make build');
    await s.call('approval.answer', { requestId: card!.requestId, granted: false });
    await vi.waitFor(() => expect(s.made[0]!.fake.answers).toHaveLength(3));
    expect(s.made[0]!.fake.answers[2]!.allow).toBe(false);
    expect(fs.readFileSync(path.join(s.made[0]!.worktree, 'README.md'), 'utf8')).toBe('# r\n');

    // No installs on the board either.
    await expect(s.host.daemon.board.handle({ roomId: s.roomId, agent: 'claude', role: 'worker' }, 'request_install', { manager: 'npm', name: 'left-pad' })).rejects.toThrow(/not available/);
  });

  it('starts every agent for "all", and a running agent gets the next message at its turn boundary', async () => {
    const s = await start(say(['ok']));
    await s.call('owner.message', { roomId: s.roomId, to: 'all', body: 'hi both' });
    await vi.waitFor(() => expect(replies(s.events(s.roomId))).toHaveLength(2));
    expect(s.made.map((m) => m.agent).sort()).toEqual(['claude', 'codex']);
    await s.call('owner.message', { roomId: s.roomId, to: 'codex', body: 'just you' });
    await vi.waitFor(() => expect(replies(s.events(s.roomId))).toHaveLength(3));
    expect(s.made).toHaveLength(2);
    expect(s.made.find((m) => m.agent === 'codex')!.fake.received.at(-1)).toContain('just you');
    await expect(s.call('owner.message', { roomId: s.roomId, to: 'grok', body: 'x' })).rejects.toThrow(/refused: no agent called grok/);
  });

  it('records why an agent could not start, and tries again on the next message', async () => {
    let failing = true;
    const s = await start(say(['back']), { fail: () => (failing ? 'Codex needs a ChatGPT sign-in or an OpenAI key' : undefined) });
    await s.call('owner.message', { roomId: s.roomId, to: 'codex', body: 'hello' });
    await vi.waitFor(() => expect(s.activity().at(-1)).toMatchObject({ agent: 'codex', state: 'failed', error: expect.stringMatching(/sign-in/) }));
    const error = s.events(s.roomId).find((e) => e.type === 'agent' && e.payload.action === 'error');
    expect(error?.type === 'agent' && error.payload.error).toMatch(/could not start for chat: Codex needs/);
    // No checkout is left behind.
    expect(s.events(s.roomId).filter((e) => e.type === 'worktree').map((e) => e.type === 'worktree' && e.payload.action)).toEqual(['allocated', 'created', 'removed']);
    failing = false;
    await s.call('owner.message', { roomId: s.roomId, to: 'codex', body: 'again' });
    await vi.waitFor(() => expect(replies(s.events(s.roomId))).toHaveLength(1));
    expect(s.made[0]!.fake.received[0]).toContain('again');
  });

  it('stops an idle agent and removes its checkout; the next message starts it again', async () => {
    const s = await start(say(['ok']), { idleMs: 50 });
    await s.call('owner.message', { roomId: s.roomId, to: 'claude', body: 'hi' });
    await vi.waitFor(() => expect(s.activity().at(-1)?.state).toBe('stopped'));
    expect(s.made[0]!.fake.stopped).toBe(true);
    expect(fs.existsSync(s.made[0]!.worktree)).toBe(false);
    expect(await s.call('chat.activity', {})).toEqual([]);
    await s.call('owner.message', { roomId: s.roomId, to: 'claude', body: 'again' });
    await vi.waitFor(() => expect(s.made).toHaveLength(2));
  });

  it('sends nothing to chat while a plan is running', async () => {
    const s = await start(say(['ok']));
    vi.spyOn(s.host.chat!, 'planRunning').mockReturnValue(true);
    await s.call('owner.message', { roomId: s.roomId, to: 'claude', body: 'hi' });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.made).toHaveLength(0);
  });

  it('removes checkouts on shutdown, and startup removes any a crash left behind', async () => {
    const s = await start(say(['ok']));
    await s.call('owner.message', { roomId: s.roomId, to: 'claude', body: 'hi' });
    await vi.waitFor(() => expect(replies(s.events(s.roomId))).toHaveLength(1));
    const wt = s.made[0]!.worktree;
    await s.host.chat!.stop();
    expect(fs.existsSync(wt)).toBe(false);

    // A crash: a chat checkout that nobody removed.
    const left = await s.host.daemon.worktrees.createChat(s.roomId, 'codex');
    await s.host.daemon.stop();
    hosts.splice(0);
    const again = await startDaemon({ dataDir: s.dataDir, logger: silent, tmutil: null, secrets: memorySecrets() });
    expect(fs.existsSync(left.path)).toBe(false);
    expect(again.store.events(s.roomId).at(-1)).toMatchObject({ type: 'worktree', payload: { action: 'removed', reason: 'orphan: a chat checkout from an earlier run' } });
    await again.stop();
  });

  it('reports each room agent as ready or not', async () => {
    const s = await start(say(['ok']));
    expect(await s.call('room.agents', { roomId: s.roomId })).toEqual([
      { agent: 'claude', vendor: 'claude', readiness: 'ready' },
      { agent: 'codex', vendor: 'codex', readiness: 'needs_login', problem: 'Codex needs a ChatGPT sign-in or an OpenAI key.' },
    ]);
  });
});
