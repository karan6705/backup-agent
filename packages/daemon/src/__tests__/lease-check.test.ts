/**
 * The second layer behind every sandbox (agents/lease-check.ts): after each
 * turn, changes outside the agent's write leases are flagged at once. Also:
 * real token usage on turn events, and Codex launched with its leases as its
 * only write entries.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AdapterEvent, AgentAdapter, PermissionHandler, TurnUsage } from '@agent-rooms/adapters';
import { uuidv7 } from '@agent-rooms/protocol';
import { launchAgent } from '../agents/launch.js';
import { startCodexAgent } from '../agents/codex.js';
import { startDaemon, type Daemon } from '../daemon.js';
import { createGit, gitOk } from '../worktrees/git.js';
import { FAKE_CODEX, memorySecrets } from './claude-harness.js';
import { ROOM, tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

/** An agent whose turn writes the given files, then ends with the given usage. */
class Writer implements AgentAdapter {
  private readonly listeners = new Set<(e: AdapterEvent) => void>();
  constructor(
    private readonly worktree: string,
    private readonly usage?: TurnUsage,
  ) {}
  start = async () => undefined;
  send = async (text: string) => this.inject(text);
  inject(text: string): void {
    for (const rel of text.split(',').filter(Boolean)) {
      fs.mkdirSync(path.dirname(path.join(this.worktree, rel)), { recursive: true });
      fs.writeFileSync(path.join(this.worktree, rel), 'x');
    }
    for (const l of this.listeners) l({ type: 'turn_end', isError: false, interrupted: false, ...(this.usage ? { usage: this.usage } : {}), costUsd: 0.01 });
  }
  interrupt = async () => undefined;
  onEvent(l: (e: AdapterEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onPermissionRequest(_h: PermissionHandler) {}
  stop = async () => undefined;
}

async function room(agent: string, globs: string[]) {
  const base = tempDir('ar-lease-check-');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# hi\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n*.log\n');
  const git = createGit();
  await gitOk(git, repo, ['init', '-q', '-b', 'main']);
  await gitOk(git, repo, ['add', '-A']);
  await gitOk(git, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start']);
  const daemon: Daemon = await startDaemon({ dataDir: path.join(base, 'data'), logger: silent, tmutil: null, secrets: memorySecrets({ openai: 'sk-test-placeholder-not-a-real-key-000' }) });
  stops.push(() => daemon.stop());
  await daemon.worktrees.openRoom(ROOM, fs.realpathSync(repo));
  const taskId = uuidv7();
  daemon.store.append({ room_id: ROOM, type: 'task', origin: 'owner', actor: { kind: 'coordinator', id: 'coordinator' }, causal_chain: [], payload: { action: 'created', task_id: taskId } });
  const wt = await daemon.worktrees.create({ roomId: ROOM, agent, taskId });
  expect(daemon.leases.request({ roomId: ROOM, agent, taskId, globs, mode: 'write' }).granted).toBe(true);
  return { daemon, taskId, worktree: fs.realpathSync(wt.path) };
}

const flagged = (daemon: Daemon) => daemon.store.events(ROOM).flatMap((e) => (e.type === 'agent' && e.payload.action === 'out_of_lease_change' ? [e.payload.paths] : []));
const turnEnd = (a: { adapter: AgentAdapter }) => new Promise<void>((r) => a.adapter.onEvent((e) => e.type === 'turn_end' && setTimeout(r, 300)));

describe('the post-turn lease check', () => {
  it('flags changes outside the write lease right after the turn, git-ignored ones too, each path once', async () => {
    const r = await room('claude', ['README.md', 'src/**']);
    const usage = { input: 1200, output: 40, cachedInput: 1000 };
    const agent = await launchAgent(r.daemon, { roomId: ROOM, agent: 'claude', taskId: r.taskId, engine: 'claude', worktree: r.worktree, sandbox: () => ({ kind: 'none' }) }, ({ worktree }) => new Writer(worktree, usage));
    stops.push(() => agent.stop());

    let ended = turnEnd(agent);
    agent.inject('README.md,src/a.js,docs/x.md,debug.log');
    await ended;
    expect(flagged(r.daemon)).toEqual([['debug.log', 'docs/x.md']].map((p) => expect.arrayContaining(p)));
    expect(flagged(r.daemon)[0]).toHaveLength(2);
    // One record of it in the room: the event, not a second message.
    expect(r.daemon.store.events(ROOM).some((e) => e.type === 'message' && e.payload.body.startsWith('Changes outside the lease'))).toBe(false);

    // The next turn flags only what is new.
    ended = turnEnd(agent);
    agent.inject('src/b.js,.github/workflows/x.yml');
    await ended;
    expect(flagged(r.daemon)).toHaveLength(2);
    expect(flagged(r.daemon)[1]).toEqual(['.github/workflows/x.yml']);

    // Real token usage on the turn events.
    const turns = r.daemon.store.events(ROOM).flatMap((e) => (e.type === 'agent' && e.payload.action === 'turn_completed' ? [e.payload.usage] : []));
    expect(turns[0]).toEqual({ input: 1200, output: 40, cost_usd: 0.01, cached_input: 1000 });
  });

  it('ignores the vendor’s own state (.claude/.cc-writes), and flags a path once across sessions', async () => {
    const r = await room('claude', ['README.md']);
    const launch = () => launchAgent(r.daemon, { roomId: ROOM, agent: 'claude', taskId: r.taskId, engine: 'claude', worktree: r.worktree, sandbox: () => ({ kind: 'none' }) }, ({ worktree }) => new Writer(worktree));
    let agent = await launch();
    let ended = turnEnd(agent);
    agent.inject('.claude/.cc-writes/settings.json.tmp,notes.txt');
    await ended;
    expect(flagged(r.daemon)).toEqual([['notes.txt']]);
    await agent.stop();
    // A new session of the same agent in the room: notes.txt is not flagged again.
    agent = await launch();
    stops.push(() => agent.stop());
    ended = turnEnd(agent);
    agent.inject('other.txt');
    await ended;
    expect(flagged(r.daemon)).toEqual([['notes.txt'], ['other.txt']]);
    // But a real settings file next to the staging folder is flagged.
    ended = turnEnd(agent);
    agent.inject('.claude/settings.local.json');
    await ended;
    // (git may also list the .claude folder, which now holds more than vendor state)
    expect(flagged(r.daemon).at(-1)).toEqual(expect.arrayContaining(['.claude/settings.local.json']));
    expect(flagged(r.daemon).at(-1)!.every((p) => !p.includes('.cc-writes'))).toBe(true);
  });

  it('does not count files the daemon installed as the agent’s change', async () => {
    const r = await room('claude', ['README.md']);
    const agent = await launchAgent(r.daemon, { roomId: ROOM, agent: 'claude', taskId: r.taskId, engine: 'claude', worktree: r.worktree, sandbox: () => ({ kind: 'none' }) }, ({ worktree }) => new Writer(worktree));
    stops.push(() => agent.stop());
    // As the installer leaves it: package files it wrote, recorded as its own.
    fs.writeFileSync(path.join(r.worktree, 'package.json'), '{}');
    fs.writeFileSync(path.join(r.worktree, 'package-lock.json'), '{}');
    (r.daemon.installs as unknown as { own(w: string): void }).own(r.worktree);
    const ended = turnEnd(agent);
    agent.inject('node_modules/left-pad/index.js');
    await ended;
    expect(flagged(r.daemon)).toEqual([]);
  });
});

describe('Codex launched with its leases', () => {
  it('gets only its lease paths as write entries (the rest of the worktree read-only), with lease folders created first', async () => {
    const r = await room('codex', ['src/**', 'test/**', 'README.md']);
    const codex = await startCodexAgent(r.daemon, { roomId: ROOM, agent: 'codex', taskId: r.taskId, worktree: r.worktree, codexBin: FAKE_CODEX });
    stops.push(() => codex.stop());
    const record = JSON.parse(fs.readFileSync(path.join(path.dirname(r.worktree), 'fake-codex-record.json'), 'utf8')) as { argv: string[] };
    const table = record.argv.find((a) => a.startsWith('permissions.agent-rooms.filesystem='))!;
    expect(table).toContain('":workspace_roots" = { "." = "read", "README.md" = "write", "src" = "write", "test" = "write" }');
    expect(table).not.toContain('"." = "write"');
    for (const d of ['src', 'test']) expect(fs.statSync(path.join(r.worktree, d)).isDirectory()).toBe(true);
  });
});
