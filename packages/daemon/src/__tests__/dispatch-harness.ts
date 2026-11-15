/**
 * The shared harness for the dispatcher and integrator tests: a daemon host
 * with stand-in task agents (FakeWorker) against a real git repository, a
 * typed API caller, and a planner stand-in that proposes a plan the owner
 * approves through the API. Checks run through a stand-in runner unless a
 * test gives its own.
 */
import { afterEach, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { API_VERSION, uuidv7, type AcceptanceCheck, type ApiResponse, type TaskWire } from '@agent-rooms/protocol';
import type { AdapterEvent, AgentAdapter, PermissionHandler } from '@agent-rooms/adapters';
import { runHost, type Host, type HostOutbound } from '../service/host.js';
import { launchAgent } from '../agents/launch.js';
import type { WorkStarter } from '../chat/start.js';
import type { CheckRunner } from '../coordinator/check-sandbox.js';
import type { IntegratorOptions } from '../coordinator/integrator.js';
import { memorySecrets } from './claude-harness.js';
import { tempDir } from './fixtures.js';

/** A check runner that never finishes on its own (until the daemon stops): tasks stay verifying. */
export const waitingRunner: CheckRunner = (run) =>
  new Promise((resolve) => {
    if (run.signal?.aborted) return resolve({ output: '', timedOut: false, notRun: 'stopped', ms: 0 });
    run.signal?.addEventListener('abort', () => resolve({ output: '', timedOut: false, notRun: 'stopped', ms: 0 }), { once: true });
  });

export const silent = { info() {}, warn() {}, error() {} };
const hosts: Host[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) {
    h.integrator?.stop();
    await h.dispatcher?.stop();
    await h.daemon.stop();
  }
});

export type Script = (prompt: string, a: FakeWorker) => Promise<void>;

/** A stand-in task agent: each turn runs its script in the task's worktree, then ends. */
export class FakeWorker implements AgentAdapter {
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

export const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, encoding: 'utf8' }).trim();

export function makeRepo(): string {
  const dir = path.join(tempDir('ar-disp-repo-'), 'repo');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# todo\n');
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'start');
  return fs.realpathSync(dir);
}

export const ROOM = { name: 'Todo', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude' };
export const CHECK: AcceptanceCheck = { spec: { type: 'command', cmd: 'npm', args: ['test'] } };

export async function setup(scripts: Record<string, Script>, opts: { room?: object; dispatcher?: object; integrator?: IntegratorOptions } = {}) {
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
    { daemon: { dataDir, logger: silent, tmutil: null, secrets: memorySecrets() }, agentStatus: async () => [], chat: false, dispatcher: { starter, doneGraceMs: 50, ...opts.dispatcher }, integrator: { runner: waitingRunner, ...opts.integrator } },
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
  const approve = async (planTasks: Array<{ key: string; owner: string; globs: string[]; deps?: string[]; checks?: AcceptanceCheck[] }>) => {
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
        tasks: planTasks.map((t) => ({ id: ids.get(t.key)!, title: `do ${t.key}`, owner_agent: t.owner, allowed_globs: t.globs, depends_on: (t.deps ?? []).map((d) => ids.get(d)!), acceptance_checks: t.checks ?? [CHECK] })),
      },
    });
    await call('plan.decide', { roomId, planId, approve: true });
    return { planId, ids };
  };
  return { host, call, repo, roomId: () => roomId, notes, tasks, worker, workers, approve, dataDir };
}

export const statusOf = async (s: Awaited<ReturnType<typeof setup>>, id: string) => (await s.tasks()).find((t) => t.taskId === id)?.status;

