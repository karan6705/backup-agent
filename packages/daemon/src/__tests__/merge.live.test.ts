/**
 * Live check of the integrator (M8) on the owner's ~/code/rooms-playground,
 * with the real Codex (the app's own ChatGPT login) and the real Claude (the
 * owner's own claude login). Not part of `pnpm test`:
 *
 *   env -u ELECTRON_RUN_AS_NODE AR_BUILD=development npx vitest run \
 *     --config vitest.live.config.ts src/__tests__/merge.live.test.ts
 *
 * Its own temporary data folder; the owner's plan v1 re-created and approved
 * (same tasks, files, checks and dependency; fresh ids).
 * 1. Codex runs its task; the integrator merges it in its own worktree, runs
 *    the checks (npm test in the no-network sandbox), and shows the review.
 *    The test reads the review (every file, flags, checks) and allows the merge.
 * 2. Claude's README task starts from the merged work; the same again.
 * 3. Apply to a new branch (not main) behind its own card, allowed.
 * Prints git log and git status after. Agents' own tool cards are denied by
 * the test and logged. The room's integration branch goes afterwards (a test
 * room); the applied branch stays for the owner to look at.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { uuidv7, type AcceptanceCheck } from '@agent-rooms/protocol';
import { Dispatcher } from '../coordinator/dispatcher.js';
import { Integrator } from '../coordinator/integrator.js';
import { decidePlan } from '../coordinator/plan.js';
import { roomTasks } from '../coordinator/task-view.js';
import { codexHomeDir, defaultDataDir, startDaemon, type Daemon } from '../daemon.js';
import type { ApprovalCard } from '../policy/approvals.js';
import { tempDir } from './fixtures.js';

const REPO = fs.realpathSync(path.join(os.homedir(), 'code', 'rooms-playground'));
const BRANCH = 'agent-rooms/plan-v1';
const OUT = process.env.AR_LIVE_OUT;
const lines: string[] = [];
const say = (line = '') => {
  lines.push(line);
  console.log(line);
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trimEnd();
const silent = { info() {}, warn() {}, error() {} };

/** Plan v1 as the owner approved it on 2026-11-13. */
function planV1() {
  const a = uuidv7();
  const b = uuidv7();
  const tests: AcceptanceCheck = { id: 'tests-pass', required: true, spec: { type: 'command', cmd: 'npm', args: ['test'], timeoutMs: 60000 } };
  return [
    {
      id: a,
      title: 'Implement todo list module (src/todo.js) with node:test tests and package.json',
      owner_agent: 'codex',
      allowed_globs: ['package.json', 'src/**', 'test/**'],
      depends_on: [] as string[],
      acceptance_checks: [
        tests,
        { id: 'module-exists', required: true, spec: { type: 'file', path: 'src/todo.js', exists: true } },
        { id: 'tests-exist', required: true, spec: { type: 'file', path: 'test/todo.test.js', exists: true } },
        { id: 'scope', required: true, spec: { type: 'diff_policy', maxFiles: 5, forbidPaths: ['README.md'] } },
      ] as AcceptanceCheck[],
    },
    {
      id: b,
      title: 'Document the todo module API and how to run tests in README.md',
      owner_agent: 'claude',
      allowed_globs: ['README.md'],
      depends_on: [a],
      acceptance_checks: [
        { id: 'readme-mentions-tests', required: true, spec: { type: 'file', path: 'README.md', matches: 'npm test' } },
        { ...tests, id: 'tests-still-pass' },
        { id: 'scope', required: true, spec: { type: 'diff_policy', maxFiles: 1, requirePaths: ['README.md'] } },
      ] as AcceptanceCheck[],
    },
  ];
}

let daemon: Daemon;
let dispatcher: Dispatcher;
let integrator: Integrator;
let roomId = '';
const subjectCards: ApprovalCard[] = [];

function snapshot(title: string): void {
  say(`\n--- ${title} ---`);
  say(`$ git status --short --branch\n${git('status', '--short', '--branch')}`);
  say(`$ git worktree list\n${git('worktree', 'list')}`);
  say(`$ git branch\n${git('branch')}`);
}

async function waitCard(kind: 'merge' | 'apply', taskId?: string): Promise<ApprovalCard> {
  // Stops at once when the task fails (no point waiting out the timeout).
  const until = Date.now() + 900_000;
  for (;;) {
    const found = daemon.approvals.waiting().find((c) => c.subject?.kind === kind && (!taskId || c.subject.taskId === taskId));
    if (found) return found;
    const failed = taskId ? roomTasks(daemon.store, roomId).find((t) => t.taskId === taskId && (t.status === 'failed' || t.status === 'stopped')) : undefined;
    if (failed) {
      say(`\nTask ${failed.owner} ${failed.status}: ${failed.note ?? ''}`);
      for (const c of failed.review?.checks ?? []) say(`  check ${c.id ?? ''} ${c.outcome}: ${c.label}\n    ${(c.output ?? '').split('\n').slice(0, 12).join('\n    ')}`);
      throw new Error(`task ${failed.owner} ${failed.status}: ${failed.note ?? ''}`);
    }
    if (Date.now() > until) throw new Error(`no ${kind} card within 15 minutes`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

async function reviewAndAllow(taskId: string, who: string): Promise<void> {
  const card = await waitCard('merge', taskId);
  const r = await integrator.review(roomId, taskId);
  say(`\nMerge card for ${who}: ${card.action}`);
  for (const d of card.details ?? []) say(`  ${d}`);
  say(`Review: ok=${r.review.ok} stale=${r.stale}, files: ${r.diff.map((f) => `${f.change} ${f.path}`).join(', ')}`);
  for (const c of r.review.checks) say(`  check ${c.id ?? ''} ${c.outcome} (${c.ms ?? 0} ms): ${c.label}${c.output ? `\n    ${c.output.split('\n').slice(0, 8).join('\n    ')}` : ''}`);
  expect(r.review.ok).toBe(true);
  expect(r.stale).toBe(false);
  expect(r.review.merge_commit).toBe(card.subject!.commit);
  expect(r.diff.length).toBe(r.review.files.length);
  say(`Allowing the merge of ${card.subject!.commit!.slice(0, 12)} (as the owner, after reading the review).`);
  expect(daemon.approvals.answer(card.requestId, { granted: true, approver: { kind: 'cli', id: 'live-test-owner' } })).toBe(true);
  await vi.waitFor(() => expect(roomTasks(daemon.store, roomId).find((t) => t.taskId === taskId)!.status).toBe('done'), { timeout: 60_000, interval: 500 });
}

describe('the integrator with the real Codex and Claude on rooms-playground', () => {
  afterAll(async () => {
    try {
      integrator?.stop();
      await dispatcher?.stop();
      if (roomId) {
        const branch = `room/${roomId}/integration`;
        try {
          if (git('branch', '--list', branch)) git('branch', '-D', '--', branch);
        } catch (err) {
          say(`  could not delete ${branch}: ${(err as Error).message}`);
        }
      }
      await daemon?.stop();
      snapshot("after removing the test room's integration branch (the applied branch stays)");
    } finally {
      if (OUT) fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
    }
  });

  it('merges Codex, then Claude after it, each after its review; then applies to a new branch', async () => {
    expect(git('branch', '--list', BRANCH)).toBe('');
    const dataDir = path.join(tempDir('ar-merge-live-'), 'data');
    daemon = await startDaemon({ dataDir, logger: silent, codexHome: codexHomeDir(defaultDataDir()) });
    daemon.approvals.setPrompt(async (card) => {
      if (card.subject) {
        subjectCards.push(card);
        return new Promise(() => undefined); // answered by the test, after it reads the review
      }
      say(`  (card for ${card.agent}, denied by the test: ${card.category} ${card.action.slice(0, 160).replace(/\n/g, ' ')})`);
      return { granted: false, approver: { kind: 'cli', id: 'live-test' } };
    });
    dispatcher = new Dispatcher(daemon);
    integrator = new Integrator(daemon, dispatcher);
    const head = git('rev-parse', 'HEAD');
    snapshot('before');

    roomId = uuidv7();
    await daemon.worktrees.openRoom(roomId, REPO, { name: 'Live merge', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude', trust: 'own', owner: 'owner' });
    const tasks = planV1();
    const planId = uuidv7();
    daemon.store.append({ room_id: roomId, type: 'plan', origin: 'own_agent', actor: { kind: 'agent', id: 'claude' }, causal_chain: [], payload: { action: 'proposed', plan_id: planId, version: 1, tasks, summary: 'Plan v1, as approved on 2026-11-13.' } });
    decidePlan(daemon.store, roomId, planId, true);
    await dispatcher.runPlan(roomId, planId);
    const [a, b] = tasks;

    await reviewAndAllow(a!.id, 'codex');
    const integration = `room/${roomId}/integration`;
    say(`\n$ git log --format='%h %an: %s' -3 ${integration}\n${git('log', '--format=%h %an: %s', '-3', integration)}`);
    snapshot('after merging Codex (its worktree and branch are gone; Claude has started)');

    await reviewAndAllow(b!.id, 'claude');
    say(`\n$ git log --format='%h %an: %s' -5 ${integration}\n${git('log', '--format=%h %an: %s', '-5', integration)}`);
    expect(git('show', `${integration}:README.md`)).toMatch(/npm test/);
    expect(git('show', `${integration}:src/todo.js`)).toBeTruthy();
    // The owner's checkout never moved.
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain')).toBe('');

    const plan = await integrator.requestApply(roomId, BRANCH, true);
    const card = await waitCard('apply');
    say(`\nApply card: ${card.action}`);
    for (const d of card.details ?? []) say(`  ${d}`);
    expect(plan.mode).toBe('new');
    expect(daemon.approvals.answer(card.requestId, { granted: true, approver: { kind: 'cli', id: 'live-test-owner' } })).toBe(true);
    await vi.waitFor(() => expect(git('branch', '--list', BRANCH)).not.toBe(''), { timeout: 30_000 });
    expect(git('rev-parse', BRANCH)).toBe(git('rev-parse', integration));
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('branch', '--show-current')).toBe('main');

    say(`\n$ git log --graph --format='%h %an: %s' ${BRANCH}\n${git('log', '--graph', '--format=%h %an: %s', BRANCH)}`);
    say(`$ git log --format='%h %s' -3 main\n${git('log', '--format=%h %s', '-3', 'main')}`);
    say(`$ git status\n${git('status')}`);
    say(`$ git show --stat --format= ${BRANCH}~0 (files on ${BRANCH} vs main)\n${git('diff', '--stat', 'main', BRANCH)}`);
    say('\nRoom events (type and action):');
    for (const e of daemon.store.events(roomId)) {
      const p = e.payload as Record<string, unknown>;
      const what = [p.action, p.outcome, p.agent ?? p.from].filter((x) => typeof x === 'string').join(' ');
      const extra = e.type === 'message' ? String(p.body).slice(0, 220).replace(/\n/g, ' ') : '';
      say(`  ${String(e.seq).padStart(3)} ${e.type.padEnd(10)} ${what}${extra ? ` | ${extra}` : ''}`);
    }
  }, 1_900_000);
});
