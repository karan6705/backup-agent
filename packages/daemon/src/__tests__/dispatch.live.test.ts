/**
 * Live check of the dispatcher (M7) on the owner's ~/code/rooms-playground,
 * with the real Codex on the app's own ChatGPT login. Not part of `pnpm test`:
 *
 *   env -u ELECTRON_RUN_AS_NODE AR_BUILD=development npx vitest run \
 *     --config vitest.live.config.ts src/__tests__/dispatch.live.test.ts
 *
 * It uses its own temporary data folder (the owner's app holds
 * ~/.agent-rooms/rooms.db), re-creates the owner's approved plan v1 from it
 * (same tasks, files, checks and dependency; fresh ids), and approves it.
 * 1. Codex runs its task to the end; the work is committed on its task branch.
 * 2. A second run is stopped as soon as Codex has written a file; everything
 *    is cleaned up and the work is saved as a patch.
 * Each step prints git status, git worktree list and git branch for the
 * repository, and the worktrees folder. Afterwards the test rooms' own
 * branches are removed (they are test rooms; nothing will merge them).
 * Approval cards are denied by the test and logged.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { uuidv7, type AcceptanceCheck } from '@agent-rooms/protocol';
import { Dispatcher } from '../coordinator/dispatcher.js';
import { decidePlan } from '../coordinator/plan.js';
import { roomTasks } from '../coordinator/task-view.js';
import { codexHomeDir, defaultDataDir, startDaemon, type Daemon } from '../daemon.js';
import { tempDir } from './fixtures.js';

const REPO = fs.realpathSync(path.join(os.homedir(), 'code', 'rooms-playground'));
const OUT = process.env.AR_LIVE_OUT;
const lines: string[] = [];
const say = (line = '') => {
  lines.push(line);
  console.log(line);
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trimEnd();
const silent = { info() {}, warn() {}, error() {} };

/** Plan v1 as the owner approved it on 2026-11-13 (from a copy of their database). */
function planV1(): Array<{ id: string; title: string; owner_agent: string; allowed_globs: string[]; depends_on: string[]; acceptance_checks: AcceptanceCheck[] }> {
  const a = uuidv7();
  const b = uuidv7();
  return [
    {
      id: a,
      title: 'Implement todo list module (src/todo.js) with node:test tests and package.json',
      owner_agent: 'codex',
      allowed_globs: ['package.json', 'src/**', 'test/**'],
      depends_on: [],
      acceptance_checks: [
        { id: 'tests-pass', required: true, spec: { type: 'command', cmd: 'npm', args: ['test'], timeoutMs: 60000 } },
        { id: 'module-exists', required: true, spec: { type: 'file', path: 'src/todo.js', exists: true } },
        { id: 'tests-exist', required: true, spec: { type: 'file', path: 'test/todo.test.js', exists: true } },
        { id: 'scope', required: true, spec: { type: 'diff_policy', maxFiles: 5, forbidPaths: ['README.md'] } },
      ],
    },
    {
      id: b,
      title: 'Document the todo module API and how to run tests in README.md',
      owner_agent: 'claude',
      allowed_globs: ['README.md'],
      depends_on: [a],
      acceptance_checks: [
        { id: 'readme-mentions-tests', required: true, spec: { type: 'file', path: 'README.md', matches: 'npm test' } },
        { id: 'tests-still-pass', required: true, spec: { type: 'command', cmd: 'npm', args: ['test'], timeoutMs: 60000 } },
        { id: 'scope', required: true, spec: { type: 'diff_policy', maxFiles: 1, requirePaths: ['README.md'] } },
      ],
    },
  ];
}

let daemon: Daemon;
let dispatcher: Dispatcher;
const testRooms: Array<{ roomId: string; taskIds: string[] }> = [];

function snapshot(title: string): void {
  say(`\n--- ${title} ---`);
  say(`$ git status --short --branch\n${git('status', '--short', '--branch')}`);
  say(`$ git worktree list\n${git('worktree', 'list')}`);
  say(`$ git branch\n${git('branch')}`);
  const root = daemon.worktrees.root;
  const listing = fs.existsSync(root) ? execFileSync('find', [root, '-mindepth', '1', '-maxdepth', '3'], { encoding: 'utf8' }).trimEnd() : '';
  say(`$ find <this run's worktrees folder> (${root})\n${listing || '(empty)'}`);
}

async function room(name: string): Promise<{ roomId: string; tasks: ReturnType<typeof planV1> }> {
  const roomId = uuidv7();
  await daemon.worktrees.openRoom(roomId, REPO, { name, agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude', trust: 'own', owner: 'owner' });
  const tasks = planV1();
  const planId = uuidv7();
  daemon.store.append({
    room_id: roomId,
    type: 'plan',
    origin: 'own_agent',
    actor: { kind: 'agent', id: 'claude' },
    causal_chain: [],
    payload: { action: 'proposed', plan_id: planId, version: 1, tasks, summary: 'Plan v1, as approved on 2026-11-13.' },
  });
  decidePlan(daemon.store, roomId, planId, true);
  testRooms.push({ roomId, taskIds: tasks.map((t) => t.id) });
  await dispatcher.runPlan(roomId, planId);
  return { roomId, tasks };
}

function events(roomId: string): void {
  for (const e of daemon.store.events(roomId)) {
    const p = e.payload as Record<string, unknown>;
    const what = [p.action, p.outcome, p.agent ?? p.from, p.rule_id].filter((x) => typeof x === 'string').join(' ');
    const extra = e.type === 'message' ? String(p.body).slice(0, 260) : e.type === 'tool_request' ? String(p.display).slice(0, 160) : '';
    say(`  ${String(e.seq).padStart(3)} ${e.type.padEnd(12)} ${what}${extra ? ` | ${extra.replace(/\n/g, ' ')}` : ''}`);
  }
}

describe('the dispatcher with the real Codex on rooms-playground', () => {
  afterAll(async () => {
    try {
      await dispatcher?.stop();
      // Test rooms only: their worktrees and task branches go through the daemon, then their integration branches.
      for (const r of testRooms) {
        for (const t of r.taskIds) {
          const report = await daemon.worktrees.removeTask(r.roomId, t, 'live test room finished').catch((err: Error) => ({ removed: [], failed: [{ path: t, error: err.message }] }));
          for (const f of report.failed) say(`  could not remove ${f.path}: ${f.error}`);
        }
        const branch = `room/${r.roomId}/integration`;
        try {
          if (git('branch', '--list', branch)) git('branch', '-D', '--', branch);
        } catch (err) {
          say(`  could not delete ${branch}: ${(err as Error).message}`);
        }
      }
      await daemon?.stop();
      snapshot("after removing the test rooms' worktrees and branches");
    } finally {
      if (OUT) fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
    }
  });

  it('dispatches plan v1: Codex runs its task to the end in its own worktree; Claude\'s task waits for the merge', async () => {
    const dataDir = path.join(tempDir('ar-dispatch-live-'), 'data');
    daemon = await startDaemon({ dataDir, logger: silent, codexHome: codexHomeDir(defaultDataDir()) });
    daemon.approvals.setPrompt(async (card) => {
      say(`  (card for ${card.agent}, denied by the test: ${card.category} ${card.action.slice(0, 160).replace(/\n/g, ' ')})`);
      return { granted: false, approver: { kind: 'cli', id: 'live-test' } };
    });
    dispatcher = new Dispatcher(daemon);
    const head = git('rev-parse', 'HEAD');
    snapshot('before');

    const { roomId, tasks } = await room('Live dispatch 1');
    const [a, b] = tasks;
    // Done means the dispatcher has committed the work and ended the session (its note), or the task failed.
    await vi.waitFor(
      () => {
        const t = roomTasks(daemon.store, roomId).find((x) => x.taskId === a!.id)!;
        const finished = daemon.store.events(roomId).some((e) => e.type === 'message' && e.payload.from === 'coordinator' && e.payload.body.includes('reported'));
        expect(finished || t.status === 'failed' || t.status === 'stopped').toBe(true);
      },
      { timeout: 600_000, interval: 1_000 },
    );
    say('\nRun 1 events:');
    events(roomId);
    const states = roomTasks(daemon.store, roomId);
    say(`\nTasks: ${states.map((t) => `${t.owner}: ${t.status}${t.note ? ` (${t.note})` : ''}, ${t.turns} turns`).join('; ')}`);
    const branch = `room/${roomId}/codex/${a!.id}`;
    say(`\n$ git log --format='%h %an: %s' -1 ${branch}\n${git('log', '--format=%h %an: %s', '-1', branch)}`);
    say(`$ git show --stat --format= ${branch}\n${git('show', '--stat', '--format=', branch)}`);
    snapshot('after run 1 (Codex done; its worktree waits for the integrator)');

    expect(states.find((t) => t.taskId === a!.id)!.status).toBe('verifying');
    expect(states.find((t) => t.taskId === b!.id)!.status).toBe('planned');
    expect(git('show', `${branch}:src/todo.js`)).toBeTruthy();
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('branch', '--show-current')).toBe('main');
    expect(git('status', '--porcelain')).toBe('');
    // The owner's README is untouched on main; Codex's branch did not change it either.
    expect(git('diff', '--name-only', head, branch).split('\n')).not.toContain('README.md');
    // The checks (npm test) are not run here: running agent-written code is the integrator's job, in its no-network sandbox (M8).
    say(`$ git show ${branch}:src/todo.js | head -15\n${git('show', `${branch}:src/todo.js`).split('\n').slice(0, 15).join('\n')}`);
  }, 700_000);

  it('a second run, stopped partway, leaves nothing behind but a patch', async () => {
    const before = { status: git('status', '--porcelain'), worktrees: git('worktree', 'list'), head: git('rev-parse', 'HEAD') };
    const { roomId, tasks } = await room('Live dispatch 2');
    const a = tasks[0]!;
    const wtDir = path.join(daemon.worktrees.root, roomId, 'codex', a.id);
    // Stop as soon as Codex has written anything in its worktree.
    await vi.waitFor(
      () => {
        const status = fs.existsSync(wtDir) ? execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim() : '';
        expect(status).not.toBe('');
      },
      { timeout: 600_000, interval: 200 },
    );
    say(`\nCodex has started writing in ${wtDir}:\n${execFileSync('git', ['status', '--short'], { cwd: wtDir, encoding: 'utf8' }).trimEnd()}`);
    snapshot('run 2, partway (before Stop)');
    const stopped = await dispatcher.stopRoom(roomId);
    say(`\nStop: ${stopped} tasks ended.`);
    say('\nRun 2 events:');
    events(roomId);
    snapshot('after Stop');

    const states = roomTasks(daemon.store, roomId);
    expect(states.map((t) => t.status)).toEqual(['stopped', 'stopped']);
    expect(fs.existsSync(wtDir)).toBe(false);
    expect(daemon.leases.active(roomId)).toEqual([]);
    expect(git('status', '--porcelain')).toBe(before.status);
    expect(git('worktree', 'list')).toBe(before.worktrees);
    expect(git('rev-parse', 'HEAD')).toBe(before.head);
    expect(git('branch', '--list', `room/${roomId}/codex/*`)).toBe('');
    const patches = dispatcher.patches.list(roomId);
    say(`\nSaved patches: ${JSON.stringify(patches.map((p) => ({ files: p.files, bytes: p.bytes, secretWarning: p.secretWarning, mode: (fs.statSync(p.path).mode & 0o777).toString(8), folder: (fs.statSync(path.dirname(p.path)).mode & 0o777).toString(8) })))}`);
    expect(patches).toHaveLength(1);
    say(`$ head -20 <patch>\n${fs.readFileSync(patches[0]!.path, 'utf8').split('\n').slice(0, 20).join('\n')}`);
  }, 700_000);
});
