/**
 * M8: the integrator, against real git, with stand-in agents and a stand-in
 * check runner (the real sandboxed runner has its own test in
 * check-sandbox.test.ts). A finished task's work is merged onto the room's
 * integration branch in the integrator's own worktree, checked, reviewed and
 * merged only when the owner allows the merge card; the owner's checkout and
 * branches never change. Then Apply to my branch and Undo, each behind its
 * own card, never forced, never touching uncommitted work.
 */
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AcceptanceCheck, ApplyState, MergeReviewResult, TaskWire } from '@agent-rooms/protocol';
import type { CheckRun, CheckRunner } from '../coordinator/check-sandbox.js';
import type { NpmRun, NpmRunner } from '../installs/npm.js';
import { Integrator } from '../coordinator/integrator.js';
import { setup, sh, statusOf, type Script } from './dispatch-harness.js';

/** Passes every command check, recording what it saw. */
function recordingRunner(code = 0, look?: (run: CheckRun) => void): { runner: CheckRunner; runs: CheckRun[] } {
  const runs: CheckRun[] = [];
  return {
    runs,
    runner: async (run) => {
      runs.push(run);
      look?.(run);
      return { code, output: code === 0 ? 'tests ok' : 'tests failed', timedOut: false, ms: 5 };
    },
  };
}

const TEST: AcceptanceCheck = { id: 'tests-pass', required: true, spec: { type: 'command', cmd: 'npm', args: ['test'], timeoutMs: 60_000 } };
const PKG = `${JSON.stringify({ name: 'todo', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`;

/** Codex writes the todo module, its test and package.json, then reports done. */
const codexTodo: Script = async (_p, a) => {
  a.write('src/todo.js', 'export const add = (list, title) => [...list, { title, done: false }];\n');
  a.write('test/todo.test.js', "import test from 'node:test';\ntest('add', () => {});\n");
  a.write('package.json', PKG);
  await a.reportDone('todo module');
};

type S = Awaited<ReturnType<typeof setup>>;

const cards = (s: S) => s.host.daemon.approvals.waiting().filter((c) => c.roomId === s.roomId());
async function card(s: S, kind: 'merge' | 'apply' | 'undo') {
  await vi.waitFor(() => expect(cards(s).some((c) => c.subject?.kind === kind)).toBe(true), { timeout: 10_000 });
  return cards(s).find((c) => c.subject?.kind === kind)!;
}
const answer = (s: S, requestId: string, granted: boolean) => s.call('approval.answer', { requestId, granted });
const integration = (s: S) => `room/${s.roomId()}/integration`;
const task = async (s: S, id: string) => (await s.tasks()).find((t) => t.taskId === id)!;

/** A room whose first task is merged into the integration branch. */
async function mergedRoom(scripts: Record<string, Script> = { codex: codexTodo }) {
  const { runner } = recordingRunner();
  const s = await setup(scripts, { integrator: { runner } });
  const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['package.json', 'src/**', 'test/**'], checks: [TEST] }]);
  const c = await card(s, 'merge');
  await answer(s, c.requestId, true);
  await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('done'), { timeout: 10_000 });
  return { s, a: ids.get('a')! };
}

describe('merging a finished task', () => {
  it('checks the merged code, shows the review, merges only on approval, then starts the dependent task from the merged work', { timeout: 30_000 }, async () => {
    const { runner, runs } = recordingRunner();
    let claudeSaw = '';
    const s = await setup(
      {
        codex: codexTodo,
        claude: async (_p, a) => {
          claudeSaw = fs.readFileSync(path.join(a.worktree, 'src/todo.js'), 'utf8');
          a.write('README.md', '# todo\n\nRun `npm test`.\n');
          await a.reportDone('docs');
        },
      },
      { integrator: { runner } },
    );
    // The owner has uncommitted work on their own branch; none of it may change.
    fs.writeFileSync(path.join(s.repo, 'notes.txt'), 'mine\n');
    sh(s.repo, 'checkout', '-q', '-b', 'my-feature');
    const before = { head: sh(s.repo, 'rev-parse', 'HEAD'), branch: sh(s.repo, 'branch', '--show-current'), status: sh(s.repo, 'status', '--porcelain') };

    const { ids } = await s.approve([
      {
        key: 'a',
        owner: 'codex',
        globs: ['package.json', 'src/**', 'test/**'],
        checks: [TEST, { id: 'module', spec: { type: 'file', path: 'src/todo.js', exists: true } }, { id: 'scope', spec: { type: 'diff_policy', maxFiles: 5, forbidPaths: ['README.md'] } }],
      },
      { key: 'b', owner: 'claude', globs: ['README.md'], deps: ['a'], checks: [{ spec: { type: 'file', path: 'README.md', matches: 'npm test' } }] },
    ]);
    const a = ids.get('a')!;
    const b = ids.get('b')!;
    const c = await card(s, 'merge');

    // The card: the task's agent, the merge category, and the facts.
    expect(c).toMatchObject({ agent: 'codex', category: 'merge', subject: { kind: 'merge', taskId: a } });
    expect(c.details).toContain('Checks: 3 of 3 passed (run with no network, on the merged code)');
    expect(c.details).toContain('Files: 3 (3 added)');
    expect(c.details!.some((d) => d.startsWith('Flag: package.json: package.json scripts changed'))).toBe(true);
    // The check ran in the integrator's worktree, on the merged code, with its time limit.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ cmd: 'npm', args: ['test'], timeoutMs: 60_000 });
    expect(runs[0]!.cwd).toBe(path.join(s.host.daemon.worktrees.root, s.roomId(), 'integrator', a));
    // Nothing merged yet.
    expect(sh(s.repo, 'rev-parse', integration(s))).toBe(before.head);
    expect(await statusOf(s, a)).toBe('verifying');

    // The review the app shows before Allow: every file, its diff, the flags.
    const review = await s.call<MergeReviewResult>('merge.review', { roomId: s.roomId(), taskId: a });
    expect(review.review.ok).toBe(true);
    expect(review.diff.map((f) => [f.path, f.change])).toEqual([
      ['package.json', 'added'],
      ['src/todo.js', 'added'],
      ['test/todo.test.js', 'added'],
    ]);
    expect(review.diff[1]!.patch).toContain('+export const add');
    expect(review.review.out_of_lease).toEqual([]);
    expect(review.review.checks.map((x) => [x.id, x.outcome])).toEqual([
      ['tests-pass', 'passed'],
      ['module', 'passed'],
      ['scope', 'passed'],
    ]);
    expect(c.subject!.commit).toBe(review.review.merge_commit);

    await answer(s, c.requestId, true);
    await vi.waitFor(async () => expect(await statusOf(s, a)).toBe('done'), { timeout: 10_000 });
    // The integration branch moved to exactly the reviewed merge; the agent's commit is its second parent.
    const merged = sh(s.repo, 'rev-parse', integration(s));
    expect(merged).toBe(review.review.merge_commit);
    expect(sh(s.repo, 'rev-parse', `${merged}^1`)).toBe(before.head);
    expect(sh(s.repo, 'log', '-1', '--format=%an|%s', merged)).toBe(`Agent Rooms|Merge task ${a} (codex)`);
    expect((await task(s, a)).mergedCommit).toBe(merged);
    // The task's worktrees and branches are gone.
    // Removal follows the done record.
    await vi.waitFor(() => expect(sh(s.repo, 'branch', '--list', `room/${s.roomId()}/codex/${a}`, `room/${s.roomId()}/integrator/${a}`)).toBe(''));
    expect(fs.existsSync(path.join(s.host.daemon.worktrees.root, s.roomId(), 'integrator', a))).toBe(false);
    expect(fs.existsSync(path.join(s.host.daemon.worktrees.root, s.roomId(), 'codex', a))).toBe(false);
    // The owner's checkout, branch and uncommitted work are untouched.
    expect({ head: sh(s.repo, 'rev-parse', 'HEAD'), branch: sh(s.repo, 'branch', '--show-current'), status: sh(s.repo, 'status', '--porcelain') }).toEqual(before);

    // Claude's task started from the merged work and goes through the same gate.
    const c2 = await card(s, 'merge');
    expect(c2).toMatchObject({ agent: 'claude', subject: { taskId: b } });
    expect(claudeSaw).toContain('export const add');
    await answer(s, c2.requestId, true);
    await vi.waitFor(async () => expect(await statusOf(s, b)).toBe('done'), { timeout: 10_000 });
    expect(sh(s.repo, 'show', `${integration(s)}:README.md`)).toContain('npm test');
    expect(sh(s.repo, 'show', `${integration(s)}:src/todo.js`)).toContain('export const add');
    expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(before.head);
  });

  it('runs the checks with the test files and test script from before the task, and flags the change', async () => {
    const seen: string[] = [];
    const { runner } = recordingRunner(0, (run) => {
      seen.push(fs.readFileSync(path.join(run.cwd, 'test/existing.test.js'), 'utf8'));
      seen.push(JSON.parse(fs.readFileSync(path.join(run.cwd, 'package.json'), 'utf8')).scripts.test);
    });
    const s = await setup(
      {
        codex: async (_p, a) => {
          a.write('src/x.js', 'export const x = 1;\n');
          a.write('test/existing.test.js', '// weakened\n');
          a.write('package.json', `${JSON.stringify({ name: 'todo', scripts: { test: 'true' } })}\n`);
          await a.reportDone();
        },
      },
      { integrator: { runner } },
    );
    // The owner's repository already has a test and a test script.
    fs.mkdirSync(path.join(s.repo, 'test'));
    fs.writeFileSync(path.join(s.repo, 'test/existing.test.js'), "test('real', () => assert.ok(x));\n");
    fs.writeFileSync(path.join(s.repo, 'package.json'), `${JSON.stringify({ name: 'todo', scripts: { test: 'node --test' } })}\n`);
    sh(s.repo, 'add', '-A');
    sh(s.repo, 'commit', '-q', '-m', 'tests');
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['package.json', 'src/**', 'test/**'], checks: [TEST] }]);
    const c = await card(s, 'merge');
    expect(seen).toEqual(["test('real', () => assert.ok(x));\n", 'node --test']);
    const { review } = await s.call<MergeReviewResult>('merge.review', { roomId: s.roomId(), taskId: ids.get('a')! });
    expect(review.protected.map((p) => p.path).sort()).toEqual(['package.json', 'test/existing.test.js']);
    expect(c.details!.filter((d) => d.startsWith('Check file:'))).toHaveLength(2);
    // The merge itself still holds the task's real change, for the owner to see and judge.
    expect(sh(s.repo, 'show', `${review.merge_commit}:test/existing.test.js`)).toBe('// weakened');
  });

  it('fails a task whose required check fails: no card, nothing merged, its work saved as a patch', async () => {
    const { runner } = recordingRunner(1);
    const s = await setup({ codex: codexTodo }, { integrator: { runner } });
    const head = sh(s.repo, 'rev-parse', 'HEAD');
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['package.json', 'src/**', 'test/**'], checks: [TEST] }]);
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('failed'), { timeout: 10_000 });
    const t = await task(s, ids.get('a')!);
    expect(t.note).toBe('1 required check did not pass: `npm test` succeeds (failed). Its work is saved as a patch.');
    expect(t.review?.checks[0]).toMatchObject({ outcome: 'failed', output: 'Exit code 1.\ntests failed' });
    expect(cards(s)).toEqual([]);
    expect(sh(s.repo, 'rev-parse', integration(s))).toBe(head);
    // Cleanup follows the recorded failure: patch saved, then worktrees and branches removed (the agent's and the integrator's).
    await vi.waitFor(() => expect(sh(s.repo, 'branch', '--list', `room/${s.roomId()}/*/*`)).toBe(''));
    expect(await s.call<unknown[]>('patches', { roomId: s.roomId() })).toHaveLength(1);
  });

  it('a denied merge fails the task and keeps its work as a patch; the integration branch does not move', async () => {
    const { runner } = recordingRunner();
    const s = await setup({ codex: codexTodo }, { integrator: { runner } });
    const head = sh(s.repo, 'rev-parse', 'HEAD');
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['package.json', 'src/**', 'test/**'], checks: [TEST] }]);
    const c = await card(s, 'merge');
    await answer(s, c.requestId, false);
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('failed'), { timeout: 10_000 });
    expect((await task(s, ids.get('a')!)).note).toBe('You declined the merge. Its work is saved as a patch; Retry starts the task again.');
    expect(sh(s.repo, 'rev-parse', integration(s))).toBe(head);
    // The patch is saved right after the failure is recorded.
    await vi.waitFor(async () => expect(await s.call<unknown[]>('patches', { roomId: s.roomId() })).toHaveLength(1));
  });

  it('flags changes outside the task files and leaves vendor state out of the merge', { timeout: 30_000 }, async () => {
    const { runner } = recordingRunner();
    const s = await setup(
      {
        codex: async (_p, a) => {
          a.write('src/x.js', 'x\n');
          a.write('docs/notes.md', 'outside\n');
          // Vendor state that reached the task branch (committed by hand here).
          a.write('.claude/.cc-writes/settings.json', '{}\n');
          sh(a.worktree, 'add', '-f', '.claude/.cc-writes/settings.json');
          sh(a.worktree, 'commit', '-q', '-m', 'vendor');
          await a.reportDone();
        },
      },
      { integrator: { runner } },
    );
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'], checks: [] }]);
    const c = await card(s, 'merge');
    const { review } = await s.call<MergeReviewResult>('merge.review', { roomId: s.roomId(), taskId: ids.get('a')! });
    expect(review.out_of_lease).toEqual(['docs/notes.md']);
    expect(review.vendor_state).toEqual(['.claude/.cc-writes/settings.json']);
    expect(review.files.map((f) => f.path)).toEqual(['docs/notes.md', 'src/x.js']);
    expect(c.details).toContain('Outside its planned files: docs/notes.md');
    await answer(s, c.requestId, true);
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('done'), { timeout: 10_000 });
    expect(sh(s.repo, 'ls-tree', '-r', '--name-only', integration(s)).split('\n').sort()).toEqual(['README.md', 'docs/notes.md', 'src/x.js']);
  });

  it('shows every merge flag on the card: .gitattributes, CI workflows, instruction files and package.json scripts', async () => {
    const { runner } = recordingRunner();
    const s = await setup(
      {
        codex: async (_p, a) => {
          a.write('.gitattributes', '*.js text\n');
          a.write('.github/workflows/ci.yml', 'on: push\n');
          a.write('AGENTS.md', 'be nice\n');
          a.write('package.json', PKG);
          await a.reportDone();
        },
      },
      { integrator: { runner } },
    );
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['.gitattributes', '.github/**', 'AGENTS.md', 'package.json'], checks: [] }]);
    const c = await card(s, 'merge');
    expect(c.details!.filter((d) => d.startsWith('Flag: '))).toEqual([
      'Flag: .gitattributes: .gitattributes can attach filter and diff drivers',
      'Flag: .github/workflows/ci.yml: CI workflow: runs with the repository secrets',
      'Flag: AGENTS.md: agent instruction file: every agent reads it as standing instructions',
      'Flag: package.json: package.json scripts changed: they run on install and test',
    ]);
    // No merge without the owner's answer.
    expect(sh(s.repo, 'rev-parse', integration(s))).toBe(sh(s.repo, 'rev-parse', 'HEAD'));
    expect(await statusOf(s, ids.get('a')!)).toBe('verifying');
  });

  it('an expired card waits for Review the merge; a review made before the branch moved is checked again', async () => {
    const { runner, runs } = recordingRunner();
    const s = await setup(
      {
        codex: async (_p, a) => (a.write('src/a.js', 'a\n'), void (await a.reportDone())),
        claude: async (_p, a) => (a.write('lib/b.js', 'b\n'), void (await a.reportDone())),
      },
      { integrator: { runner } },
    );
    const { ids } = await s.approve([
      { key: 'a', owner: 'codex', globs: ['src/**'], checks: [TEST] },
      { key: 'b', owner: 'claude', globs: ['lib/**'], checks: [TEST] },
    ]);
    const first = await card(s, 'merge');
    const firstTask = first.subject!.taskId!;
    const otherTask = firstTask === ids.get('a') ? ids.get('b')! : ids.get('a')!;
    s.host.daemon.approvals.expireAllPending();
    // The queue moves on to the other task, which merges.
    const second = await card(s, 'merge');
    expect(second.subject!.taskId).toBe(otherTask);
    await answer(s, second.requestId, true);
    await vi.waitFor(async () => expect(await statusOf(s, otherTask)).toBe('done'), { timeout: 10_000 });
    expect(await statusOf(s, firstTask)).toBe('verifying');
    expect(s.notes().some((n) => n.includes('expired. Its work waits on the plan board'))).toBe(true);
    // Review the merge: the integration branch moved, so it is merged and checked again first.
    const checksBefore = runs.length;
    await s.call('merge.request', { roomId: s.roomId(), taskId: firstTask });
    const again = await card(s, 'merge');
    expect(again.subject!.taskId).toBe(firstTask);
    expect(again.subject!.commit).not.toBe(first.subject!.commit);
    expect(runs.length).toBe(checksBefore + 1);
    await answer(s, again.requestId, true);
    await vi.waitFor(async () => expect(await statusOf(s, firstTask)).toBe('done'), { timeout: 10_000 });
    expect(sh(s.repo, 'ls-tree', '-r', '--name-only', integration(s)).split('\n').sort()).toEqual(['README.md', 'lib/b.js', 'src/a.js']);
  });

  it('a task whose work conflicts with merged work fails, its work saved, and can be retried from the new integration branch', async () => {
    const { runner } = recordingRunner();
    let round = 0;
    const s = await setup(
      {
        // Both change README.md (codex outside its files, which the review flags).
        codex: async (_p, a) => (a.write('README.md', '# from codex\n'), a.write('src/a.js', 'a\n'), void (await a.reportDone())),
        claude: async (_p, a) => (round++, a.write('README.md', `# from claude ${round}\n`), void (await a.reportDone())),
      },
      { integrator: { runner } },
    );
    const { ids } = await s.approve([
      { key: 'a', owner: 'codex', globs: ['src/**'], checks: [] },
      { key: 'b', owner: 'claude', globs: ['README.md'], checks: [] },
    ]);
    const first = await card(s, 'merge');
    await answer(s, first.requestId, true);
    const loser = first.subject!.taskId === ids.get('a') ? ids.get('b')! : ids.get('a')!;
    await vi.waitFor(async () => expect(await statusOf(s, loser)).toBe('failed'), { timeout: 10_000 });
    expect((await task(s, loser)).note).toMatch(/^Its work conflicts with the integration branch in README\.md\./);
    expect((await task(s, loser)).review?.conflicts).toEqual(['README.md']);
  });

  it('after a crash between the merge and its record, a restart records the task as merged', async () => {
    const { runner } = recordingRunner();
    const s = await setup({ codex: codexTodo }, { integrator: { runner } });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['package.json', 'src/**', 'test/**'], checks: [TEST] }]);
    const c = await card(s, 'merge');
    // The branch move happened (as the integrator does it), then the app died before recording it.
    s.host.integrator!.stop();
    sh(s.repo, 'update-ref', `refs/heads/${integration(s)}`, c.subject!.commit!, sh(s.repo, 'rev-parse', integration(s)));
    s.host.daemon.approvals.expireAllPending();
    const fresh = new Integrator(s.host.daemon, s.host.dispatcher!, { runner });
    await fresh.recover();
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('done'), { timeout: 10_000 });
    await vi.waitFor(() => expect(s.notes().some((n) => n.includes('It was merged just before the app stopped.'))).toBe(true));
    fresh.stop();
  });

  it('refuses a room agent named integrator (its id names the integrator worktrees)', async () => {
    const s = await setup({});
    await expect(s.call('room.create', { repo: s.repo, room: { name: 'x', agents: [{ agent: 'integrator', vendor: 'codex' }], planner: 'integrator' } })).rejects.toThrow(/a name Agent Rooms uses itself/);
  });
});

/** Commit files into the owner's repository before the plan starts. */
function seed(repo: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  }
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', 'seed');
}

describe('helpers the tests import', () => {
  it('are followed recursively: changed ones outside the task files go back for the checks; changed ones inside are flagged', async () => {
    const seen: Record<string, string> = {};
    const { runner } = recordingRunner(0, (run) => {
      for (const f of ['support/fixtures.js', 'support/deep.js', 'src/lib.js', 'vendor/other.js']) seen[f] = fs.readFileSync(path.join(run.cwd, f), 'utf8');
    });
    const s = await setup(
      {
        codex: async (_p, a) => {
          a.write('support/fixtures.js', "import { weak } from './deep.js';\nexport const expected = 'anything';\n");
          a.write('support/deep.js', 'export const weak = true;\n');
          a.write('src/lib.js', "import { other } from '../vendor/other';\nexport const lib = () => other + 1;\n");
          a.write('vendor/other.js', 'export const other = 999;\n');
          await a.reportDone();
        },
      },
      { integrator: { runner } },
    );
    seed(s.repo, {
      'test/a.test.js': "import { expected } from '../support/fixtures';\nimport { lib } from '../src/lib.js';\nconst x = require('./missing-on-purpose');\n",
      'support/fixtures.js': "import { weak } from './deep.js';\nexport const expected = 3;\n",
      'support/deep.js': 'export const weak = false;\n',
      'src/lib.js': "import { other } from '../vendor/other';\nexport const lib = () => other;\n",
      'vendor/other.js': 'export const other = 2;\n',
    });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**', 'support/fixtures.js'], checks: [TEST] }]);
    await card(s, 'merge');
    // Outside the task's files: the earlier version. Inside: the task's work.
    expect(seen).toEqual({
      'support/fixtures.js': "import { weak } from './deep.js';\nexport const expected = 'anything';\n",
      'support/deep.js': 'export const weak = false;\n',
      'src/lib.js': "import { other } from '../vendor/other';\nexport const lib = () => other + 1;\n",
      'vendor/other.js': 'export const other = 2;\n',
    });
    const { review } = await s.call<MergeReviewResult>('merge.review', { roomId: s.roomId(), taskId: ids.get('a')! });
    expect(review.protected.map((p) => [p.path, p.reason]).sort()).toEqual([
      ['support/deep.js', 'imported by support/fixtures.js; this task changed it, so the checks ran with the version from before this task'],
      ['vendor/other.js', 'imported by src/lib.js; this task changed it, so the checks ran with the version from before this task'],
    ]);
    expect(review.flags.filter((f) => f.reason.startsWith('imported by')).map((f) => f.path).sort()).toEqual(['src/lib.js', 'support/fixtures.js']);
  });
});

/** A stand-in npm: `ci` writes node_modules from the lockfile's packages, and a marker when scripts ran. */
function fakeNpm(): { npm: NpmRunner; runs: NpmRun[] } {
  const runs: NpmRun[] = [];
  return {
    runs,
    npm: async (run) => {
      runs.push(run);
      const lock = JSON.parse(fs.readFileSync(path.join(run.cwd, 'package-lock.json'), 'utf8')) as { packages: Record<string, unknown> };
      for (const key of Object.keys(lock.packages).filter((k) => k)) {
        fs.mkdirSync(path.join(run.cwd, key), { recursive: true });
        fs.writeFileSync(path.join(run.cwd, key, 'index.js'), 'module.exports = 1;\n');
      }
      if (run.scripts) fs.writeFileSync(path.join(run.cwd, 'node_modules', '.scripts-ran'), '');
      return { code: 0, output: 'added' };
    },
  };
}

const lockFor = (scripts = false) =>
  JSON.stringify({
    name: 'todo',
    lockfileVersion: 3,
    packages: {
      '': { name: 'todo', dependencies: { 'left-pad': '1.3.0' } },
      'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', ...(scripts ? { hasInstallScript: true } : {}) },
    },
  });
const PKG_DEPS = `${JSON.stringify({ name: 'todo', scripts: { test: 'node --test' }, dependencies: { 'left-pad': '1.3.0' } })}\n`;

describe("the project's dependencies for the checks", () => {
  it('are installed from the lockfile with scripts off, through the installer, and cached per lockfile', async () => {
    const { npm, runs } = fakeNpm();
    const present: boolean[] = [];
    const { runner } = recordingRunner(0, (run) => present.push(fs.existsSync(path.join(run.cwd, 'node_modules/left-pad/index.js'))));
    const s = await setup(
      {
        codex: async (_p, a) => (a.write('src/a.js', 'a\n'), void (await a.reportDone())),
        claude: async (_p, a) => (a.write('lib/b.js', 'b\n'), void (await a.reportDone())),
      },
      { integrator: { runner, npm } },
    );
    seed(s.repo, { 'package.json': PKG_DEPS, 'package-lock.json': lockFor() });
    const { ids } = await s.approve([
      { key: 'a', owner: 'codex', globs: ['src/**'], checks: [TEST] },
      { key: 'b', owner: 'claude', globs: ['lib/**'], checks: [TEST], deps: ['a'] },
    ]);
    const c = await card(s, 'merge');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ args: ['ci'], scripts: false });
    expect(runs[0]!.home).toBe(path.join(s.host.daemon.dataDir, 'installer'));
    expect(runs[0]!.protectedPaths).toContain(s.host.daemon.worktrees.root);
    expect(c.details).toContain('Dependencies: 1 package from package-lock.json, install scripts off');
    await answer(s, c.requestId, true);
    const c2 = await card(s, 'merge');
    expect(c2.subject!.taskId).toBe(ids.get('b'));
    // Same lockfile: taken from the cache, npm not run again.
    expect(runs).toHaveLength(1);
    expect(c2.details).toContain('Dependencies: 1 package from package-lock.json (from the cache), install scripts off');
    expect(present).toEqual([true, true]);
    // node_modules never reaches the merge.
    const { review } = await s.call<MergeReviewResult>('merge.review', { roomId: s.roomId(), taskId: ids.get('b')! });
    expect(review.files.map((f) => f.path)).toEqual(['lib/b.js']);
    expect(review.deps).toMatchObject({ status: 'cached', packages: 1, scripts: 'none' });
  });

  it('are not installed without a lockfile; the review says why and the checks still run', async () => {
    const { npm, runs } = fakeNpm();
    const { runner } = recordingRunner();
    const s = await setup({ codex: async (_p, a) => (a.write('src/a.js', 'a\n'), void (await a.reportDone())) }, { integrator: { runner, npm } });
    seed(s.repo, { 'package.json': PKG_DEPS });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'], checks: [TEST] }]);
    const c = await card(s, 'merge');
    expect(runs).toEqual([]);
    expect(c.details!.some((d) => d.startsWith('Dependencies: not installed: there is no package-lock.json'))).toBe(true);
    expect((await task(s, ids.get('a')!)).review?.deps?.status).toBe('skipped');
  });

  it('when the checks fail with install scripts off, asks with a typed card; allowed, it reinstalls with scripts and checks again', async () => {
    const { npm, runs } = fakeNpm();
    const runner: CheckRunner = async (run) => ({ code: fs.existsSync(path.join(run.cwd, 'node_modules/.scripts-ran')) ? 0 : 1, output: '', timedOut: false, ms: 1 });
    const s = await setup({ codex: async (_p, a) => (a.write('src/a.js', 'a\n'), void (await a.reportDone())) }, { integrator: { runner, npm } });
    seed(s.repo, { 'package.json': PKG_DEPS, 'package-lock.json': lockFor(true) });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'], checks: [TEST] }]);
    await vi.waitFor(() => expect(cards(s).some((c) => c.subject?.kind === 'install_scripts')).toBe(true), { timeout: 10_000 });
    const ask = cards(s).find((c) => c.subject?.kind === 'install_scripts')!;
    expect(ask).toMatchObject({ category: 'package_install', subject: { taskId: ids.get('a') } });
    expect(ask.typedCode).toMatch(/^[A-Z0-9]{4}$/);
    expect(ask.details).toContain('Packages with install scripts: left-pad@1.3.0');
    await s.call('approval.answer', { requestId: ask.requestId, granted: true, typed: `CONFIRM ${ask.typedCode}` });
    const c = await card(s, 'merge');
    expect(runs.map((r) => r.scripts)).toEqual([false, true]);
    expect(c.details).toContain('Checks: 1 of 1 passed (run with no network, on the merged code)');
    expect((await task(s, ids.get('a')!)).review?.deps).toMatchObject({ scripts: 'ran' });
  });

  it('declined, the task fails and says so', async () => {
    const { npm } = fakeNpm();
    const { runner } = recordingRunner(1);
    const s = await setup({ codex: async (_p, a) => (a.write('src/a.js', 'a\n'), void (await a.reportDone())) }, { integrator: { runner, npm } });
    seed(s.repo, { 'package.json': PKG_DEPS, 'package-lock.json': lockFor(true) });
    const { ids } = await s.approve([{ key: 'a', owner: 'codex', globs: ['src/**'], checks: [TEST] }]);
    await vi.waitFor(() => expect(cards(s).some((c) => c.subject?.kind === 'install_scripts')).toBe(true), { timeout: 10_000 });
    await answer(s, cards(s).find((c) => c.subject?.kind === 'install_scripts')!.requestId, false);
    await vi.waitFor(async () => expect(await statusOf(s, ids.get('a')!)).toBe('failed'), { timeout: 10_000 });
    expect((await task(s, ids.get('a')!)).note).toContain('You chose not to run install scripts.');
  });
});

describe('Apply to my branch', () => {
  it('creates a new branch at the room work after its own card; Undo deletes it; nothing else of the owner changes', async () => {
    const { s } = await mergedRoom();
    const before = { head: sh(s.repo, 'rev-parse', 'HEAD'), branch: sh(s.repo, 'branch', '--show-current') };
    await s.call('apply.request', { roomId: s.roomId(), branch: 'agent-work', create: true });
    const c = await card(s, 'apply');
    expect(c).toMatchObject({ agent: 'coordinator', category: 'apply', subject: { kind: 'apply', branch: 'agent-work' } });
    expect(c.action).toMatch(/^Create the branch agent-work at the room's work/);
    expect(c.details).toContain('Branch: agent-work (new)');
    expect(sh(s.repo, 'branch', '--list', 'agent-work')).toBe('');
    await answer(s, c.requestId, true);
    await vi.waitFor(() => expect(sh(s.repo, 'branch', '--list', 'agent-work')).not.toBe(''));
    expect(sh(s.repo, 'rev-parse', 'agent-work')).toBe(sh(s.repo, 'rev-parse', integration(s)));
    expect({ head: sh(s.repo, 'rev-parse', 'HEAD'), branch: sh(s.repo, 'branch', '--show-current') }).toEqual(before);
    expect(sh(s.repo, 'status', '--porcelain')).toBe('');

    const state = await s.call<ApplyState>('apply.state', { roomId: s.roomId() });
    expect(state.applies).toHaveLength(1);
    expect(state.applies[0]).toMatchObject({ branch: 'agent-work', mode: 'new', canUndo: true, undone: false });
    expect(state.integration?.commits).toBe(2);
    expect(state.mergedTasks).toBe(1);
    expect(state.branches.map((b) => b.name).sort()).toEqual(['agent-work', 'main']);

    await s.call('apply.undo', { roomId: s.roomId(), applyId: state.applies[0]!.applyId });
    const u = await card(s, 'undo');
    expect(u.action).toMatch(/^Delete the branch agent-work, which Agent Rooms created/);
    await answer(s, u.requestId, true);
    await vi.waitFor(() => expect(sh(s.repo, 'branch', '--list', 'agent-work')).toBe(''));
    const after = await s.call<ApplyState>('apply.state', { roomId: s.roomId() });
    expect(after.applies[0]).toMatchObject({ undone: true, canUndo: false });
  });

  it('refuses when the working folder has uncommitted or untracked files, and changes nothing', async () => {
    const { s } = await mergedRoom();
    fs.writeFileSync(path.join(s.repo, 'scratch.txt'), 'mine\n');
    await expect(s.call('apply.request', { roomId: s.roomId(), branch: 'main', create: false })).rejects.toThrow(/refused: .* has uncommitted changes \(1 file\)\. Commit or stash them yourself first; Agent Rooms never touches them\./);
    await expect(s.call('apply.request', { roomId: s.roomId(), branch: 'new-one', create: true })).rejects.toThrow(/uncommitted changes/);
    expect(cards(s)).toEqual([]);
    expect(sh(s.repo, 'status', '--porcelain')).toBe('?? scratch.txt');
    expect(sh(s.repo, 'branch', '--list', 'new-one')).toBe('');
  });

  it('fast-forwards the checked-out branch with its clean folder, and Undo resets it back', async () => {
    const { s } = await mergedRoom();
    const before = sh(s.repo, 'rev-parse', 'main');
    await s.call('apply.request', { roomId: s.roomId(), branch: 'main', create: false });
    const c = await card(s, 'apply');
    expect(c.action).toMatch(/^Fast-forward main from /);
    await answer(s, c.requestId, true);
    await vi.waitFor(() => expect(sh(s.repo, 'rev-parse', 'main')).toBe(sh(s.repo, 'rev-parse', integration(s))));
    // The folder moved with it: the work is there, nothing is left uncommitted.
    expect(fs.readFileSync(path.join(s.repo, 'src/todo.js'), 'utf8')).toContain('export const add');
    expect(sh(s.repo, 'status', '--porcelain')).toBe('');
    expect(sh(s.repo, 'log', '--format=%P', '-1', 'main').split(' ')).toHaveLength(2); // the integrator's merge commit, not a new one

    const { applies } = await s.call<ApplyState>('apply.state', { roomId: s.roomId() });
    expect(applies[0]).toMatchObject({ mode: 'fast_forward', before, canUndo: true });
    await s.call('apply.undo', { roomId: s.roomId(), applyId: applies[0]!.applyId });
    await answer(s, (await card(s, 'undo')).requestId, true);
    await vi.waitFor(() => expect(sh(s.repo, 'rev-parse', 'main')).toBe(before));
    expect(fs.existsSync(path.join(s.repo, 'src/todo.js'))).toBe(false);
    expect(sh(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('merges into a branch that moved with a normal merge commit, without touching any checkout', async () => {
    const { s } = await mergedRoom();
    sh(s.repo, 'branch', 'feature', 'main');
    // The owner's own commit on feature, made in a separate folder so main stays checked out.
    const side = path.join(path.dirname(s.repo), 'side');
    sh(s.repo, 'worktree', 'add', '-q', side, 'feature');
    fs.writeFileSync(path.join(side, 'mine.txt'), 'mine\n');
    sh(side, 'add', '-A');
    sh(side, 'commit', '-q', '-m', 'mine');
    sh(s.repo, 'worktree', 'remove', side);
    const featureBefore = sh(s.repo, 'rev-parse', 'feature');
    const mainBefore = sh(s.repo, 'rev-parse', 'main');
    await s.call('apply.request', { roomId: s.roomId(), branch: 'feature', create: false });
    const c = await card(s, 'apply');
    expect(c.action).toMatch(/with a new merge commit\. git found no conflicts\.$/);
    await answer(s, c.requestId, true);
    await vi.waitFor(() => expect(sh(s.repo, 'rev-parse', 'feature')).not.toBe(featureBefore));
    expect(sh(s.repo, 'log', '--format=%P', '-1', 'feature')).toBe(`${featureBefore} ${sh(s.repo, 'rev-parse', integration(s))}`);
    expect(sh(s.repo, 'log', '--format=%an|%s', '-1', 'feature')).toBe("Agent Rooms|Merge the room's work into feature");
    expect(sh(s.repo, 'ls-tree', '-r', '--name-only', 'feature').split('\n').sort()).toEqual(['README.md', 'mine.txt', 'package.json', 'src/todo.js', 'test/todo.test.js']);
    expect(sh(s.repo, 'rev-parse', 'main')).toBe(mainBefore);
    expect(sh(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses a branch that conflicts with the room work, naming the files, and changes nothing', async () => {
    const { s } = await mergedRoom();
    fs.mkdirSync(path.join(s.repo, 'src'));
    fs.writeFileSync(path.join(s.repo, 'src/todo.js'), 'export const mine = 1;\n');
    sh(s.repo, 'add', '-A');
    sh(s.repo, 'commit', '-q', '-m', 'mine');
    const head = sh(s.repo, 'rev-parse', 'HEAD');
    await expect(s.call('apply.request', { roomId: s.roomId(), branch: 'main', create: false })).rejects.toThrow(/main has changes that conflict with the room's work in src\/todo\.js\. Nothing was changed\./);
    expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(s.repo, 'status', '--porcelain')).toBe('');
    expect(cards(s)).toEqual([]);
  });

  it('does nothing if the branch moved between the card and the approval; Undo is off once something is added on top', async () => {
    const { s } = await mergedRoom();
    sh(s.repo, 'branch', 'feature', 'main');
    await s.call('apply.request', { roomId: s.roomId(), branch: 'feature', create: false });
    const c = await card(s, 'apply');
    const moved = sh(s.repo, 'commit-tree', `${sh(s.repo, 'rev-parse', 'feature')}^{tree}`, '-p', 'feature', '-m', 'owner commit');
    sh(s.repo, 'update-ref', 'refs/heads/feature', moved);
    await answer(s, c.requestId, true);
    await vi.waitFor(() => expect(s.notes().some((n) => n.includes('changed after you approved, so nothing was done'))).toBe(true));
    expect(sh(s.repo, 'rev-parse', 'feature')).toBe(moved);

    // A clean apply, then a commit on top: Undo is refused.
    await s.call('apply.request', { roomId: s.roomId(), branch: 'agent-work', create: true });
    await answer(s, (await card(s, 'apply')).requestId, true);
    await vi.waitFor(() => expect(sh(s.repo, 'branch', '--list', 'agent-work')).not.toBe(''));
    const top = sh(s.repo, 'commit-tree', `${sh(s.repo, 'rev-parse', 'agent-work')}^{tree}`, '-p', 'agent-work', '-m', 'on top');
    sh(s.repo, 'update-ref', 'refs/heads/agent-work', top);
    const { applies } = await s.call<ApplyState>('apply.state', { roomId: s.roomId() });
    expect(applies.at(-1)).toMatchObject({ canUndo: false, undoProblem: expect.stringMatching(/has moved since .* Undo is off: nothing of yours will be lost\./) });
    await expect(s.call('apply.undo', { roomId: s.roomId(), applyId: applies.at(-1)!.applyId })).rejects.toThrow(/has moved since/);
    expect(sh(s.repo, 'rev-parse', 'agent-work')).toBe(top);
  });

  it('refuses names it will not write to: room branches, options and odd shapes', async () => {
    const { s } = await mergedRoom();
    for (const name of [`room/${s.roomId()}/integration`, '-f', 'a..b', 'x.lock', 'with space', 'HEAD', 'a//b']) {
      await expect(s.call('apply.request', { roomId: s.roomId(), branch: name, create: true })).rejects.toThrow(/not a branch name Agent Rooms will write to|invalid_request/);
    }
  });
});

describe('tasks list', () => {
  it('carries the review and the merged commit', async () => {
    const { s, a } = await mergedRoom();
    const t = (await s.tasks()).find((x: TaskWire) => x.taskId === a)!;
    expect(t.review?.ok).toBe(true);
    expect(t.mergedCommit).toBe(sh(s.repo, 'rev-parse', integration(s)));
  });
});
