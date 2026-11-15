/**
 * M7: the dispatcher runs an approved plan with stand-in agents, against real
 * git. Each task gets its own worktree from the room's integration branch and
 * a write lease on its planned files; the owner's checkout, branch and
 * uncommitted changes are never touched. A finished task is committed on its
 * branch; a failed or stopped one is cleaned up (agent stopped, outcome and
 * lease release recorded, work saved as an owner-only patch, worktree and
 * branch removed). Caps, renewal, retry, recovery and missed messages too.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { API_VERSION, uuidv7, type AcceptanceCheck, type ApiResponse, type PatchWire, type TaskWire } from '@agent-rooms/protocol';
import type { AdapterEvent, AgentAdapter, PermissionHandler } from '@agent-rooms/adapters';
import { runHost, type Host, type HostOutbound } from '../service/host.js';
import { launchAgent } from '../agents/launch.js';
import type { WorkStarter } from '../chat/start.js';
import { Dispatcher, taskBrief } from '../coordinator/dispatcher.js';
import { COORDINATOR } from '../coordinator/actor.js';
import { LeaseManager, MAX_LEASE_TTL_MS } from '../worktrees/leases.js';
import { memorySecrets } from './claude-harness.js';
import { tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const hosts: Host[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) {
    await h.dispatcher?.stop();
    await h.daemon.stop();
  }
});

type Script = (prompt: string, a: FakeWorker) => Promise<void>;

/** A stand-in task agent: each turn runs its script in the task's worktree, then ends. */
class FakeWorker implements AgentAdapter {
  readonly received: string[] = [];
  private readonly listeners = new Set<(e: AdapterEvent) => void>();
  private busy = false;
  private readonly queue: string[] = [];
  private wake: (() => void) | undefined;
  stopped = false;
  constructor(
    readonly agent: string,
    readonly worktree: string,
    readonly taskId: string,
    private readonly script: Script,
    private readonly host: () => Host,
    private readonly roomId: string,
  ) {}
  async start() {}
  async send(text: string) {
    this.busy = true;
    this.received.push(text);
    await this.script(text, this);
    this.busy = false;
    if (this.stopped) return;
    this.emit({ type: 'turn_end', isError: false, interrupted: false, costUsd: 0.01, usage: { input: 10, output: 5 } });
    const next = this.queue.shift();
    if (next !== undefined) void this.send(next);
  }
  inject(text: string) {
    if (this.busy) this.queue.push(text);
    else void this.send(text);
  }
  async interrupt() {
    this.wake?.();
  }
  onEvent(l: (e: AdapterEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onPermissionRequest(_h: PermissionHandler) {}
  async stop() {
    this.stopped = true;
    this.wake?.();
  }
  emit(e: AdapterEvent) {
    for (const l of this.listeners) l(e);
  }
  write(rel: string, text: string) {
    fs.mkdirSync(path.dirname(path.join(this.worktree, rel)), { recursive: true });
    fs.writeFileSync(path.join(this.worktree, rel), text);
  }
  /** The typed board call an agent makes when it is done. */
  reportDone(summary = 'done') {
    return this.host().daemon.board.handle({ roomId: this.roomId, agent: this.agent, role: 'worker' }, 'report_done', { task_id: this.taskId, summary });
  }
  /** Stay in the turn until stopped. */
  hang() {
    return new Promise<void>((r) => (this.wake = r));
  }
}

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, encoding: 'utf8' }).trim();

function makeRepo(): string {
  const dir = path.join(tempDir('ar-disp-repo-'), 'repo');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# todo\n');
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'start');
  return fs.realpathSync(dir);
}

const ROOM = { name: 'Todo', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude' };
const CHECK: AcceptanceCheck = { spec: { type: 'command', cmd: 'npm', args: ['test'] } };

async function setup(scripts: Record<string, Script>, opts: { room?: object; dispatcher?: object } = {}) {
  const out: HostOutbound[] = [];
  let toHost: (m: unknown) => void = () => undefined;
  const workers: FakeWorker[] = [];
  // Filled in once the host runs; the stand-in agents reach the board through it.
  const ref: { host?: Host } = {};
  let roomId = '';
  const starter: WorkStarter = async (daemon, l) => {
    const fake = new FakeWorker(l.agent, l.worktree, l.taskId, scripts[l.agent] ?? (async () => undefined), () => ref.host!, roomId);
    workers.push(fake);
    return launchAgent(daemon, { roomId: l.roomId, agent: l.agent, taskId: l.taskId, engine: 'claude', worktree: l.worktree, sandbox: () => ({ kind: 'none' }) }, () => fake);
  };
  const dataDir = path.join(tempDir('ar-disp-'), 'data');
  const host = await runHost(
    { post: (m) => void out.push(structuredClone(m)), onMessage: (l) => (toHost = l) },
    { daemon: { dataDir, logger: silent, tmutil: null, secrets: memorySecrets() }, agentStatus: async () => [], chat: false, dispatcher: { starter, doneGraceMs: 50, ...opts.dispatcher } },
  );
  ref.host = host;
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
  const repo = makeRepo();
  roomId = (await call<{ roomId: string }>('room.create', { repo, room: opts.room ?? ROOM })).roomId;
  const notes = () => host.daemon.store.events(roomId).flatMap((e) => (e.type === 'message' && e.payload.from === 'coordinator' ? [e.payload.body] : []));
  const tasks = () => call<TaskWire[]>('tasks', { roomId });
  const worker = (agent: string) => workers.filter((w) => w.agent === agent).at(-1)!;

  /** The planner proposes (as itself, on the log) and the owner approves through the API, which starts the plan. */
  const approve = async (planTasks: Array<{ key: string; owner: string; globs: string[]; deps?: string[] }>) => {
    const ids = new Map(planTasks.map((t) => [t.key, uuidv7()]));
    const planId = uuidv7();
    host.daemon.store.append({
      room_id: roomId,
      type: 'plan',
      origin: 'own_agent',
      actor: { kind: 'agent', id: 'claude' },
      causal_chain: [],
      payload: {
        action: 'proposed',
        plan_id: planId,
        version: 1,
        tasks: planTasks.map((t) => ({ id: ids.get(t.key)!, title: `do ${t.key}`, owner_agent: t.owner, allowed_globs: t.globs, depends_on: (t.deps ?? []).map((d) => ids.get(d)!), acceptance_checks: [CHECK] })),
      },
    });
    await call('plan.decide', { roomId, planId, approve: true });
    return { planId, ids };
  };
  return { host, call, repo, roomId: () => roomId, notes, tasks, worker, workers, approve, dataDir };
}

const statusOf = async (s: Awaited<ReturnType<typeof setup>>, id: string) => (await s.tasks()).find((t) => t.taskId === id)?.status;

describe('dispatching an approved plan', () => {
  it('runs a task in its own worktree from the integration branch, never touching the owner checkout; done work is committed on its branch', async () => {
    const s = await setup({
      codex: async (_p, a) => {
        a.write('src/todo.js', 'export const toggle = (t) => ({ ...t, done: !t.done });\n');
        await a.reportDone('added toggle');
      },
    });
    // The owner has uncommitted work and is on their own branch.
    fs.writeFileSync(path.join(s.repo, 'notes.txt'), 'mine\n');
    sh(s.repo, 'checkout', '-q', '-b', 'my-feature');
    const before = { head: sh(s.repo, 'rev-parse', 'HEAD'), branch: sh(s.repo, 'branch', '--show-current'), status: sh(s.repo, 'status', '--porcelain') };

    const { ids } = await s.approve([
      { key: 'a', owner: 'codex', globs: ['src/**'] },
      { key: 'b', owner: 'claude', globs: ['README.md'], deps: ['a'] },
    ]);
    const a = ids.get('a')!;
    const b = ids.get('b')!;
    await vi.waitFor(() => expect(s.notes().some((n) => n.includes('reported "do a" done'))).toBe(true), { timeout: 5_000 });

    const room = s.roomId();
    const integration = `room/${room}/integration`;
    const taskBranch = `room/${room}/codex/${a}`;
    // The integration branch was made at the owner's HEAD, without moving it.
    expect(sh(s.repo, 'rev-parse', integration)).toBe(before.head);
    expect({ head: sh(s.repo, 'rev-parse', 'HEAD'), branch: sh(s.repo, 'branch', '--show-current'), status: sh(s.repo, 'status', '--porcelain') }).toEqual(before);
    // The work is a commit on the task's own branch, on top of the integration branch.
    expect(sh(s.repo, 'show', `${taskBranch}:src/todo.js`)).toContain('toggle');
    expect(sh(s.repo, 'rev-parse', `${taskBranch}~1`)).toBe(before.head);
    expect(sh(s.repo, 'log', '-1', '--format=%an|%s', taskBranch)).toBe(`Agent Rooms (codex)|Agent Rooms task ${a} by codex`);
    // The agent worked in its own worktree (under the worktrees folder), with a lease on exactly its files, now released.
    const w = s.worker('codex');
    expect(w.worktree.startsWith(s.host.daemon.worktrees.root)).toBe(true);
    expect(w.stopped).toBe(true);
    const leaseEvents = s.host.daemon.store.events(room).filter((e) => e.type === 'lease');
    expect(leaseEvents.map((e) => (e.type === 'lease' ? `${e.payload.action} ${e.payload.globs.join(',')}` : ''))).toEqual(['requested src/**', 'granted src/**', 'released src/**']);
    expect(await statusOf(s, a)).toBe('verifying');
    // The dependent task waits for the merge (M8): no worktree, no agent.
    expect(await statusOf(s, b)).toBe('planned');
    expect(s.workers.filter((x) => x.agent === 'claude')).toHaveLength(0);
    // The brief named the task, its files and how to finish.
    expect(w.received[0]).toContain(`Task id: ${a}`);
    expect(w.received[0]).toContain('You may change only these files (paths from the repository root): src/**');
    expect(w.received[0]).toContain('`npm test` succeeds');
  });

  it('Stop ends a running task and cleans up: leases released, work saved as an owner-only patch, worktree and branch gone, dependents cancelled', async () => {
    const s = await setup({
      codex: async (_p, a) => {
        a.write('src/half.js', 'export const half = 1;\n');
        await a.hang();
      },
    });
    const branchesBefore = sh(s.repo, 'branch', '--format=%(refname:short)');
    const { ids } = await s.approve([
      { key: 'a', owner: 'codex', globs: ['src/**'] },
      { key: 'b', owner: 'claude', globs: ['README.md'], deps: ['a'] },
    ]);
    const a = ids.get('a')!;
    await vi.waitFor(() => expect(fs.existsSync(path.join(s.worker('codex').worktree, 'src/half.js'))).toBe(true));
    const wt = s.worker('codex').worktree;

    await s.call('chat.stop', { roomId: s.roomId() });

    const tasks = await s.tasks();
    expect(tasks.map((t) => [t.status, t.note])).toEqual([
      ['stopped', 'Stopped by you.'],
      ['stopped', 'Stopped by you.'],
    ]);
    expect(s.worker('codex').stopped).toBe(true);
    expect(s.host.daemon.leases.active(s.roomId())).toEqual([]);
    expect(fs.existsSync(wt)).toBe(false);
    expect(sh(s.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '))).toEqual([`worktree ${s.repo}`]);
    // Only the room's integration branch is new (it holds approved merges only).
    expect(sh(s.repo, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual([...branchesBefore.split('\n'), `room/${s.roomId()}/integration`].sort());
    expect(sh(s.repo, 'status', '--porcelain')).toBe('');

    // The unfinished work is a patch only the owner can read.
    const [patch] = await s.call<PatchWire[]>('patches', { roomId: s.roomId() });
    expect(patch).toMatchObject({ taskId: a, agent: 'codex', files: 1, secretWarning: false });
    expect(fs.readFileSync(patch!.path, 'utf8')).toContain('+export const half = 1;');
    expect(fs.statSync(patch!.path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(patch!.path)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(path.dirname(patch!.path))).mode & 0o777).toBe(0o700);
    expect(s.notes().some((n) => n.includes('saved as a patch (1 file), readable only by you, for 7 days'))).toBe(true);
    // Delete now.
    await s.call('patch.delete', { roomId: s.roomId(), taskId: a });
    expect(await s.call('patches', { roomId: s.roomId() })).toEqual([]);
    expect(fs.existsSync(patch!.path)).toBe(false);
  });

  it('warns in the room when a patch holds something secret-shaped, without showing it', async () => {
    const key = `sk-${'A1b2C3d4'.repeat(5)}`;
    const s = await setup({
      codex: async (_p, a) => {
        a.write('src/config.js', `export const key = "${key}";\n`);
        await a.hang();
      },
    });
    await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    await vi.waitFor(() => expect(fs.existsSync(path.join(s.worker('codex').worktree, 'src/config.js'))).toBe(true));
    await s.call('chat.stop', { roomId: s.roomId() });
    const [patch] = await s.call<PatchWire[]>('patches', { roomId: s.roomId() });
    expect(patch!.secretWarning).toBe(true);
    // The patch is the agent's work as it was; the room only warns.
    expect(fs.readFileSync(patch!.path, 'utf8')).toContain(key);
    const warning = s.notes().find((n) => n.includes('looks like a secret'))!;
    expect(warning).toBeDefined();
    expect(JSON.stringify(s.host.daemon.store.events(s.roomId()))).not.toContain(key);
  });

  it('fails a task at its turn cap after reminding the agent, and cleans up', async () => {
    const s = await setup({ codex: async (_p, a) => a.write('src/x.js', 'x\n') }, { room: { ...ROOM, chat: { taskMaxTurns: 3 } } });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('failed'), { timeout: 5_000 });
    const w = s.worker('codex');
    expect(w.received).toHaveLength(3);
    expect(w.received[1]).toContain('is not reported done');
    expect((await s.tasks())[0]!.note).toBe('It used its 3 turns without finishing.');
    // The outcome is recorded first; the worktree goes right after.
    await vi.waitFor(() => expect(fs.existsSync(w.worktree)).toBe(false));
  });

  it('fails a task whose agent session ends, and stops every task when the room reaches its cost cap', async () => {
    const s = await setup({ codex: async (_p, a) => a.emit({ type: 'exit', code: 1 }) });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('failed'));
    expect((await s.tasks())[0]!.note).toBe("Its agent's session ended unexpectedly (exit code 1).");

    const t = await setup({ codex: async () => undefined }, { room: { ...ROOM, chat: { costCapUsd: 0.015 } } });
    const r = await t.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    // Each turn reports $0.01 of cost; the second turn passes the room cap.
    await vi.waitFor(async () => expect(await statusOf(t, r.ids.get('a')!)).toBe('failed'), { timeout: 5_000 });
    expect((await t.tasks())[0]!.note).toBe('the room reached its cost cap of $0.01.');
  });

  it('retry starts a stopped task again from a fresh worktree; a task that is not failed or stopped cannot be retried', async () => {
    const s = await setup(
      {
        codex: async (_p, a) => {
          if (a.received.length === 1 && s.workers.length === 1) await a.hang();
          else await a.reportDone('second try');
        },
      },
      { room: { ...ROOM, agents: [...ROOM.agents] } },
    );
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    const a = ids.get('a')!;
    await vi.waitFor(() => expect(s.workers).toHaveLength(1));
    const first = s.worker('codex').worktree;
    await s.call('chat.stop', { roomId: s.roomId() });
    expect(await statusOf(s, a)).toBe('stopped');
    await s.call('task.retry', { roomId: s.roomId(), taskId: a });
    await vi.waitFor(async () => expect(await statusOf(s, a)).toBe('verifying'), { timeout: 5_000 });
    expect(s.workers).toHaveLength(2);
    expect(s.worker('codex').worktree).toBe(first); // the same place, made fresh
    await expect(s.call('task.retry', { roomId: s.roomId(), taskId: a })).rejects.toThrow(/only a failed or stopped task/);
  });

  it('delivers board messages the agent missed when its task starts', async () => {
    const seen: string[] = [];
    const s = await setup({ codex: async (p) => void seen.push(p) });
    s.host.daemon.board.ownerMessage(s.roomId(), 'codex', 'Use tabs, please.');
    await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    await vi.waitFor(() => expect(seen.some((p) => p.includes('Use tabs, please.'))).toBe(true));
  });
});

describe('messages between task agents', () => {
  it('an agent can message a room agent that is not running; it gets the message when its task starts', async () => {
    const seen: string[] = [];
    let answer: unknown;
    const s = await setup({
      codex: async (_p, a) => {
        answer = await s.host.daemon.board.handle({ roomId: s.roomId(), agent: 'codex', role: 'worker' }, 'post_message', { to: 'claude', body: 'The API is createTodoList().' });
        await a.reportDone();
      },
      claude: async (p) => void seen.push(p),
    });
    await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    await vi.waitFor(() => expect(s.notes().some((n) => n.includes('reported "do a" done'))).toBe(true), { timeout: 5_000 });
    expect(answer).toMatchObject({ delivered_to: [], note: 'claude is not running now; it gets this message when it starts.' });
    await s.approve([{ key: 'b', owner: 'claude', globs: ['README.md'] }]);
    await vi.waitFor(() => expect(seen.some((p) => p.includes('The API is createTodoList().'))).toBe(true));
  });
});

describe('recovery and leases', () => {
  it('after a restart, a task that was running is failed and cleaned up, its work saved', async () => {
    const s = await setup({ codex: async (_p, a) => (a.write('src/wip.js', 'wip\n'), a.hang()) });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'] }]);
    const a = ids.get('a')!;
    await vi.waitFor(() => expect(fs.existsSync(path.join(s.worker('codex').worktree, 'src/wip.js'))).toBe(true));
    const wt = s.worker('codex').worktree;
    // A crash: the old dispatcher is gone without cleaning up; a new one starts on the same log.
    const fresh = new Dispatcher(s.host.daemon, { starter: () => Promise.reject(new Error('not used')) });
    await fresh.recover();
    expect((await s.tasks())[0]).toMatchObject({ status: 'failed', note: 'The app stopped while this task was running.' });
    expect(fs.existsSync(wt)).toBe(false);
    expect(fresh.patches.list(s.roomId())).toHaveLength(1);
    expect(s.host.daemon.leases.active(s.roomId())).toEqual([]);
    expect(a).toBeTruthy();
    await fresh.stop();
  });

  it('only the coordinator renews a lease, never past 4 hours from its first grant', async () => {
    let now = Date.now();
    const s = await setup({});
    const leases = new LeaseManager(s.host.daemon.store, { now: () => new Date(now) });
    // Times on the log come from the store's clock; give the grant the same clock.
    const taskId = uuidv7();
    s.host.daemon.store.append({ room_id: s.roomId(), type: 'task', ...COORDINATOR, causal_chain: [], payload: { action: 'created', task_id: taskId } });
    const granted = leases.request({ roomId: s.roomId(), agent: 'codex', taskId, globs: ['src/**'], mode: 'write', ttlMs: 30 * 60_000 });
    expect(granted.granted).toBe(true);
    const id = granted.granted ? granted.lease.leaseId : '';
    const firstGrant = Date.parse(s.host.daemon.store.events(s.roomId()).find((e) => e.type === 'lease' && e.payload.action === 'granted')!.ts);
    now = firstGrant + 20 * 60_000;
    expect(leases.renew(s.roomId(), id, 30 * 60_000)).toBe(new Date(now + 30 * 60_000).toISOString());
    // Close to the cap, a renewal stops at 4 hours from the first grant.
    for (let i = 0; i < 20; i++) {
      now += 20 * 60_000;
      if (now >= firstGrant + MAX_LEASE_TTL_MS) break;
      leases.renew(s.roomId(), id, 30 * 60_000);
    }
    const row = s.host.daemon.store.read.leases(s.roomId()).find((l) => l.leaseId === id)!;
    expect(Date.parse(row.expiresAt!)).toBe(firstGrant + MAX_LEASE_TTL_MS);
    expect(leases.renew(s.roomId(), id, 30 * 60_000)).toBeUndefined();
  });

  it('the brief names the task, its files and checks, and forbids git commands and installs', () => {
    const brief = taskBrief(
      { taskId: 't', planId: 'p', title: 'Add toggle', owner: 'codex', globs: ['src/todo.js', 'test/**'], dependsOn: [], status: 'planned', turns: 0, costUsd: 0, dispatched: true },
      [CHECK, { spec: { type: 'diff_policy', maxFiles: 1 } }],
      ['claude'],
    );
    expect(brief).toContain('src/todo.js, test/**');
    expect(brief).toContain('`npm test` succeeds; at most 1 file changes');
    expect(brief).toContain('Do not run git commit');
    expect(brief).toContain('request_install');
    expect(brief).toContain('report_done with task_id "t"');
  });
});
