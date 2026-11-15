/**
 * Worktree manager against real git: daemon-built branch names, argv-only
 * git with `--` before paths, worktrees outside the repo under the data dir
 * (0700), cleanup on cancel and at startup that never touches the user's
 * own branches.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { uuidv7 } from '@agent-rooms/protocol';
import { cancelTask } from '../coordinator/tasks.js';
import { startDaemon, type Daemon } from '../daemon.js';
import { createGit, type GitRunner } from '../worktrees/git.js';
import { RepoConfigChangedError } from '../worktrees/manager.js';
import { ROOM, coordinator, tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const running: Daemon[] = [];
afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
});

/** Test setup only; the daemon itself runs git solely through git.ts. */
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();

function makeRepo(): string {
  const repo = path.join(tempDir('ar-repo-'), 'My Project (copy)');
  fs.mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# todo\n');
  sh(repo, 'add', 'README.md');
  sh(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

const branches = (repo: string) => sh(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').sort();
const mode = (p: string) => fs.statSync(p).mode & 0o777;

/** Records every git call and passes it to real git. */
function recordingGit(): { git: GitRunner; calls: string[][] } {
  const real = createGit();
  const calls: string[][] = [];
  return { calls, git: (args, opts) => (calls.push([...args]), real(args, opts)) };
}

async function setup(options: { dataDir?: string; git?: GitRunner } = {}) {
  const repo = makeRepo();
  const dataDir = options.dataDir ?? path.join(tempDir(), 'data');
  const daemon = await startDaemon({ dataDir, logger: silent, ...(options.git ? { git: options.git } : {}) });
  running.push(daemon);
  await daemon.worktrees.openRoom(ROOM, repo);
  const newTask = () => {
    const id = uuidv7();
    daemon.store.append({
      room_id: ROOM,
      type: 'task',
      origin: 'owner',
      actor: coordinator,
      causal_chain: [],
      payload: { action: 'created', task_id: id },
    });
    return id;
  };
  return { repo, dataDir, daemon, newTask };
}

describe('creating a worktree', () => {
  it('puts it outside the repository, under the data dir, readable only by the owner', async () => {
    const { repo, dataDir, daemon, newTask } = await setup();
    const task = newTask();
    const wt = await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: task });

    const root = fs.realpathSync(`${dataDir}-worktrees`);
    expect(wt.path).toBe(path.join(root, ROOM, 'codex', task));
    expect(path.relative(fs.realpathSync(repo), wt.path).startsWith('..')).toBe(true);
    for (const dir of [root, path.join(root, ROOM), path.join(root, ROOM, 'codex'), wt.path]) expect(mode(dir), dir).toBe(0o700);

    expect(wt.branch).toBe(`room/${ROOM}/codex/${task}`);
    expect(branches(repo)).toContain(wt.branch);
    expect(sh(wt.path, 'symbolic-ref', '--short', 'HEAD')).toBe(wt.branch);
    expect(sh(wt.path, 'rev-parse', 'HEAD')).toBe(sh(repo, 'rev-parse', 'HEAD'));
    expect(fs.readFileSync(path.join(wt.path, 'README.md'), 'utf8')).toBe('# todo\n');

    const records = daemon.store.events(ROOM).filter((e) => e.type === 'worktree');
    expect(records.map((e) => e.type === 'worktree' && [e.payload.action, e.payload.path])).toEqual([
      ['allocated', wt.path],
      ['created', wt.path],
    ]);
    expect(daemon.store.read.worktrees()[0]).toMatchObject({ status: 'created', branch: wt.branch, repo: fs.realpathSync(repo) });
  });

  it.each([
    ['an agent id with `;`', 'codex;rm', undefined],
    ['an agent id with a space', 'co dex', undefined],
    ['an agent id with U+3000', 'codex　x', undefined],
    ['a task id with `$`', 'codex', '$(id)'],
    ['a task id with a backtick', 'codex', '`id`'],
  ])('refuses %s before git runs', async (_what, agentId, taskId) => {
    const { git, calls } = recordingGit();
    const { daemon, newTask } = await setup({ git });
    const task = taskId ?? newTask();
    calls.length = 0;
    const before = daemon.store.events(ROOM).length;
    await expect(daemon.worktrees.create({ roomId: ROOM, agent: agentId!, taskId: task })).rejects.toThrow(/branch/);
    expect(calls).toEqual([]);
    expect(daemon.store.events(ROOM)).toHaveLength(before);
  });

  it('runs git only with argument arrays, `--` before paths and `--end-of-options` before revisions', async () => {
    const { git, calls } = recordingGit();
    const { daemon, newTask } = await setup({ git });
    const task = newTask();
    const wt = await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: task });
    await cancelTask(daemon, ROOM, task);

    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args.every((a) => typeof a === 'string')).toBe(true);
    const after = (args: string[], value: string) => args.indexOf('--') >= 0 && args.indexOf(value) > args.indexOf('--');
    const add = calls.find((a) => a[0] === 'worktree' && a[1] === 'add')!;
    expect(after(add, wt.path)).toBe(true);
    for (const remove of calls.filter((a) => a[0] === 'worktree' && a[1] === 'remove')) expect(after(remove, wt.path)).toBe(true);
    const del = calls.find((a) => a[0] === 'branch' && a[1] === '-D')!;
    expect(after(del, wt.branch)).toBe(true);
    for (const showRef of calls.filter((a) => a[0] === 'show-ref')) expect(after(showRef, `refs/heads/${wt.branch}`)).toBe(true);
    const revParse = calls.find((a) => a[0] === 'rev-parse' && a.includes('--verify'))!;
    expect(revParse.indexOf('--end-of-options')).toBe(revParse.length - 2);
  });

  it('refuses a data dir inside the repository', async () => {
    const repo = makeRepo();
    const daemon = await startDaemon({ dataDir: path.join(repo, '.agent-rooms'), logger: silent });
    running.push(daemon);
    await expect(daemon.worktrees.openRoom(ROOM, repo)).rejects.toThrow(/contains the Agent Rooms folder/);
  });

  it('never reuses a branch it did not create, and leaves that branch alone', async () => {
    const { repo, daemon, newTask } = await setup();
    const task = newTask();
    const name = `room/${ROOM}/codex/${task}`;
    sh(repo, 'branch', name);
    const sha = sh(repo, 'rev-parse', name);
    await expect(daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: task })).rejects.toThrow(/already exists/);
    expect(sh(repo, 'rev-parse', name)).toBe(sha);
    expect(daemon.store.read.worktrees()).toEqual([]);
  });

  it('runs no hook from the repository', async () => {
    const { repo, daemon, newTask } = await setup();
    const marker = path.join(tempDir(), 'hook-ran');
    const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: newTask() });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each(['--upload-pack=x', 'main;id', 'HEAD~1'])('refuses base %j', async (base) => {
    const { daemon, newTask } = await setup();
    await expect(daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: newTask(), base })).rejects.toThrow(
      /base must be/,
    );
  });

  it('refuses a commit id that is not in the repository', async () => {
    const { daemon, newTask } = await setup();
    await expect(
      daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: newTask(), base: 'deadbeef' }),
    ).rejects.toThrow(/not a commit/);
  });
});

describe('the repository config is pinned when a room opens', () => {
  it.each([
    ['a filter driver', ['config', 'filter.evil.smudge', 'touch /tmp/pwned']],
    ['diff.external', ['config', 'diff.external', '/tmp/evil']],
    ['a textconv', ['config', 'diff.x.textconv', '/tmp/evil']],
    ['core.sshCommand', ['config', 'core.sshCommand', '/tmp/evil']],
    ['a submodule setting', ['config', 'submodule.recurse', 'true']],
  ])('refuses git for the room after %s is added', async (_what, change) => {
    const { repo, daemon, newTask } = await setup();
    const kept = await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: newTask() });
    sh(repo, ...change);
    await expect(daemon.worktrees.create({ roomId: ROOM, agent: 'claude', taskId: newTask() })).rejects.toThrow(
      RepoConfigChangedError,
    );
    const report = await cancelTask(daemon, ROOM, kept.taskId);
    expect(report.failed[0]?.error).toMatch(/config .* changed/);
    expect(fs.existsSync(kept.path)).toBe(true);
    // Reopening the room re-checks rather than re-pins.
    await expect(daemon.worktrees.openRoom(ROOM, repo)).rejects.toThrow(RepoConfigChangedError);
  });

  it('notices a change inside an included config file', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, '.git', 'extra.cfg'), '[core]\n\tautocrlf = false\n');
    sh(repo, 'config', 'include.path', 'extra.cfg');
    const daemon = await startDaemon({ dataDir: path.join(tempDir(), 'data'), logger: silent });
    running.push(daemon);
    await daemon.worktrees.openRoom(ROOM, repo);
    fs.appendFileSync(path.join(repo, '.git', 'extra.cfg'), '[filter "lfs2"]\n\tsmudge = /tmp/evil\n');
    await expect(daemon.worktrees.openRoom(ROOM, repo)).rejects.toThrow(RepoConfigChangedError);
  });

  it('keeps refusing after a daemon restart, shows the diff, and re-pins only with the owner’s typed confirmation', async () => {
    const { repo, dataDir, daemon } = await setup();
    sh(repo, 'config', 'filter.evil.smudge', 'touch /tmp/pwned');
    await daemon.stop();
    running.splice(0);

    const cards: string[] = [];
    let answer = 'n';
    const restarted = await startDaemon({
      dataDir,
      logger: silent,
      prompt: async (card) => (cards.push(card.action), { granted: answer !== 'n', typed: answer, approver: { kind: 'cli', id: 'tty' } }),
    });
    running.push(restarted);
    const refused = await restarted.worktrees.openRoom(ROOM, repo).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RepoConfigChangedError);
    expect((refused as RepoConfigChangedError).diff).toBe('+ filter.evil.smudge=touch /tmp/pwned');
    const task = uuidv7();
    restarted.store.append({ room_id: ROOM, type: 'task', origin: 'owner', actor: coordinator, causal_chain: [], payload: { action: 'created', task_id: task } });
    await expect(restarted.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: task })).rejects.toThrow(/not open/);

    expect(await restarted.worktrees.requestRepin(ROOM, repo)).toBe(false);
    expect(cards[0]).toContain('+ filter.evil.smudge=touch /tmp/pwned');
    await expect(restarted.worktrees.openRoom(ROOM, repo)).rejects.toThrow(RepoConfigChangedError);

    answer = 'CONFIRM WRONG';
    expect(await restarted.worktrees.requestRepin(ROOM, repo)).toBe(false);

    const real = restarted.approvals;
    real.setPrompt(async (card) => ({ granted: true, typed: `CONFIRM ${card.typedCode}`, approver: { kind: 'cli', id: 'tty' } }));
    expect(await restarted.worktrees.requestRepin(ROOM, repo)).toBe(true);
    await expect(restarted.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: task })).resolves.toMatchObject({ taskId: task });

    const pins = restarted.store.events(ROOM).filter((e) => e.type === 'repo');
    expect(pins.map((e) => e.type === 'repo' && e.payload.action)).toEqual(['pinned', 'repinned']);
    const grant = restarted.store.events(ROOM).find((e) => e.type === 'approval' && e.payload.action === 'granted')!;
    expect(pins[1]!.causal_chain).toEqual([grant.id]);
  });

  it('never stores a secret from the config in the pin', async () => {
    const repo = makeRepo();
    const token = 'gh' + 'p_' + 'Ab3Cd5Ef7Gh9Jk2Lm4Np6Qr8St0Uv1Wx2Ab3';
    sh(repo, 'config', 'http.extraheader', `Authorization: Bearer ${token}`);
    const daemon = await startDaemon({ dataDir: path.join(tempDir(), 'data'), logger: silent });
    running.push(daemon);
    await daemon.worktrees.openRoom(ROOM, repo);
    expect(JSON.stringify(daemon.store.events(ROOM))).not.toContain(token);
  });

  it('needs the room to be open before creating a worktree', async () => {
    const { daemon, newTask } = await setup();
    daemon.worktrees.closeRoom(ROOM);
    await expect(daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: newTask() })).rejects.toThrow(/not open/);
  });
});

describe('cancelling a task', () => {
  it('removes its worktrees and branches and releases its leases, leaving everything else alone', async () => {
    const { repo, daemon, newTask } = await setup();
    const taskA = newTask();
    const taskB = newTask();
    sh(repo, 'branch', 'feature/login');
    const lookalike = `room/${ROOM}/codex/${uuidv7()}`;
    sh(repo, 'branch', lookalike);

    const a1 = await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: taskA });
    const a2 = await daemon.worktrees.create({ roomId: ROOM, agent: 'claude', taskId: taskA });
    const b = await daemon.worktrees.create({ roomId: ROOM, agent: 'grok', taskId: taskB });
    fs.writeFileSync(path.join(a1.path, 'wip.ts'), 'uncommitted\n');
    daemon.leases.request({ roomId: ROOM, agent: 'codex', taskId: taskA, globs: ['server/**'], mode: 'write' });
    daemon.leases.request({ roomId: ROOM, agent: 'grok', taskId: taskB, globs: ['test/**'], mode: 'write' });

    const report = await cancelTask(daemon, ROOM, taskA);
    expect(report.failed).toEqual([]);
    expect(report.removed.map((r) => r.branch).sort()).toEqual([a1.branch, a2.branch].sort());

    for (const wt of [a1, a2]) expect(fs.existsSync(wt.path)).toBe(false);
    expect(fs.existsSync(path.join(daemon.worktrees.root, ROOM, 'codex'))).toBe(false);
    expect(branches(repo)).toEqual([b.branch, 'feature/login', lookalike, 'main'].sort());
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(taskA);
    expect(fs.existsSync(b.path)).toBe(true);

    expect(daemon.store.read.task(taskA)?.status).toBe('cancelled');
    expect(daemon.leases.active(ROOM).map((l) => l.agent)).toEqual(['grok']);
    expect(daemon.store.read.worktrees({ taskId: taskA }).map((w) => w.status)).toEqual(['removed', 'removed']);
    expect(daemon.store.verifyChain().ok).toBe(true);
  });

  it('never follows a link planted inside the worktree', async () => {
    const { daemon, newTask } = await setup();
    const task = newTask();
    const outside = tempDir('ar-outside-');
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep me');
    const wt = await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: task });
    fs.symlinkSync(outside, path.join(wt.path, 'escape'));
    await cancelTask(daemon, ROOM, task);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
  });
});

describe('startup removes orphaned worktrees', () => {
  it('cleans up crashes and cancelled tasks, keeps live work and never touches user branches', async () => {
    const { repo, dataDir, daemon, newTask } = await setup();
    const root = daemon.worktrees.root;
    const open = newTask();
    const done = newTask();
    const cancelled = newTask();
    const crashed = newTask();

    const live = await daemon.worktrees.create({ roomId: ROOM, agent: 'codex', taskId: open });
    fs.writeFileSync(path.join(live.path, 'wip.ts'), 'uncommitted\n');
    const finished = await daemon.worktrees.create({ roomId: ROOM, agent: 'claude', taskId: done });
    daemon.store.append({
      room_id: ROOM, type: 'task', origin: 'owner', actor: coordinator, causal_chain: [],
      payload: { action: 'done', task_id: done, agent: 'claude' },
    });
    const dropped = await daemon.worktrees.create({ roomId: ROOM, agent: 'grok', taskId: cancelled });
    // Cancelled while the daemon was down: the record says so, the cleanup never ran.
    daemon.store.append({ room_id: ROOM, type: 'task', origin: 'owner', actor: coordinator, causal_chain: [], payload: { action: 'cancelled', task_id: cancelled } });

    // A crash between git and the `created` record: allocated, and git did its part.
    const crashBranch = `room/${ROOM}/codex/${crashed}`;
    const crashPath = path.join(root, ROOM, 'codex', crashed);
    daemon.store.append({
      room_id: ROOM, type: 'worktree', origin: 'owner', actor: coordinator, causal_chain: [],
      payload: { action: 'allocated', task_id: crashed, agent: 'codex', branch: crashBranch, path: crashPath, repo: fs.realpathSync(repo), base_commit: sh(repo, 'rev-parse', 'HEAD') },
    });
    sh(repo, 'worktree', 'add', '--quiet', '-b', crashBranch, '--', crashPath, 'HEAD');

    // A folder no record owns, a link planted where a worktree would go, and a user branch shaped like ours.
    const stray = path.join(root, ROOM, 'opencode', uuidv7());
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'x'), 'x');
    const outside = tempDir('ar-outside-');
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep me');
    fs.mkdirSync(path.join(root, ROOM, 'claude'), { recursive: true });
    const planted = path.join(root, ROOM, 'claude', uuidv7());
    fs.symlinkSync(outside, planted);
    const lookalike = `room/${ROOM}/claude/${uuidv7()}`;
    sh(repo, 'branch', lookalike);
    await daemon.stop();
    running.splice(0);

    const restarted = await startDaemon({ dataDir, logger: silent });
    running.push(restarted);
    const report = (await restarted.worktrees.reconcile());
    // The startup pass already did the work; a second pass finds nothing to do.
    expect(report.removed).toEqual([]);

    expect(fs.existsSync(crashPath)).toBe(false);
    expect(fs.existsSync(dropped.path)).toBe(false);
    expect(fs.existsSync(stray)).toBe(false);
    expect(fs.readFileSync(path.join(live.path, 'wip.ts'), 'utf8')).toBe('uncommitted\n');
    expect(fs.existsSync(finished.path)).toBe(true);
    expect(fs.lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
    expect(report.skipped.map((s) => s.path)).toContain(planted);

    expect(branches(repo)).toEqual([live.branch, finished.branch, lookalike, 'main'].sort());
    const worktreeList = sh(repo, 'worktree', 'list', '--porcelain');
    expect(worktreeList).not.toContain(crashed);
    expect(worktreeList).not.toContain(cancelled);

    const status = Object.fromEntries(restarted.store.read.worktrees().map((w) => [w.taskId, w.status]));
    expect(status).toEqual({ [open]: 'created', [done]: 'created', [cancelled]: 'removed', [crashed]: 'removed' });
    expect(restarted.store.verifyChain().ok).toBe(true);
  });

  it('expires leases past their TTL', async () => {
    const dataDir = path.join(tempDir(), 'data');
    let t = Date.parse('2026-10-29T09:00:00.000Z');
    const now = () => new Date(t);
    const first = await startDaemon({ dataDir, logger: silent, now });
    first.leases.request({ roomId: ROOM, agent: 'codex', globs: ['a/**'], mode: 'write', ttlMs: 60_000 });
    await first.stop();
    t += 120_000;
    const second = await startDaemon({ dataDir, logger: silent, now });
    running.push(second);
    expect(second.store.read.leases(ROOM)[0]?.status).toBe('expired');
  });
});
