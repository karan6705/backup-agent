/**
 * The integrator (M8): deterministic code that merges finished tasks into the
 * room's integration branch, one at a time, only after the checks pass and
 * the owner approves the diff; and, as a separate step, applies the
 * integration branch to one of the owner's branches with its own card.
 *
 * Merging a task (one room at a time, in plan order):
 * 1. Its work is merged onto the integration branch in the integrator's own
 *    worktree (worktrees/merge.ts): a normal merge commit, vendor state left
 *    out. A conflict fails the task (its work is saved as a patch; Retry
 *    starts it again from the integration branch, which has the others' work).
 * 2. The review: every changed file, the merge flags (policy/paths.ts
 *    mergeFlags: package.json scripts, CI files, instruction files,
 *    .gitattributes), changes outside the task's planned files, and check
 *    files the task changed.
 * 3. The acceptance checks, as the approved plan defines them, run on the
 *    merged code. Test files, the files they import (followed recursively,
 *    ./test-imports.ts) and the package.json scripts the checks call go back
 *    to their version from before this task (the plan's starting commit plus
 *    merges the owner approved) when the task changed them, unless an
 *    imported file is the task's own work (inside its planned files, not a
 *    test file by name), which is flagged instead. So an agent cannot weaken
 *    the checks that judge it. The project's dependencies are installed from
 *    its lockfile first (../installs/check-deps.ts: the installer sandbox,
 *    scripts off, registry only, cached per lockfile); if a check then fails
 *    and packages have install scripts, a typed card asks whether to run
 *    them and check again. Commands run in a sandbox with no network
 *    (./check-sandbox.ts).
 * 4. Recorded as `verified`, with the review. A failed required check fails
 *    the task.
 * 5. The merge card: the app shows the full diff, flags and out-of-lease
 *    changes, and enables Allow only once they are on screen. Allowed: the
 *    integration branch moves to exactly the reviewed commit, if it is still
 *    where the review was made (else the task is checked again). Denied: the
 *    task fails, its work saved. Expired: it waits for "Review the merge".
 * 6. Merged: the task is done, its worktrees and branch go, dependents start.
 *
 * A restart picks up where it stopped: a reviewed merge whose branch move
 * happened before the crash is recorded as merged; anything else is checked again.
 *
 * Apply to my branch (worktrees/apply.ts) is never automatic: the owner asks,
 * it is checked (clean folder, no conflict), a card shows exactly what will
 * happen, and it is checked again at the moment of applying. Undo, likewise.
 * Nothing is ever pushed.
 *
 * No agent decides any of this, and agent text is never parsed into actions.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import RE2 from 're2';
import {
  globMatches,
  integrationBranchName,
  uuidv7,
  type AcceptanceCheck,
  type ApplyState,
  type ApplyWire,
  type MergeReviewResult,
  type StoredEvent,
  type TaskReview,
} from '@agent-rooms/protocol';
import type { Daemon } from '../daemon.js';
import { agentProtectedPaths, makeSessionTempDir, removeSessionTempDir } from '../agents/launch.js';
import type { ApprovalOutcome } from '../policy/approvals.js';
import { mergeFlags, type ChangedFile } from '../policy/paths.js';
import { scrubText } from '../security/scrub.js';
import { applyPlan, ApplyRefused, ownerBranches, planApply, undoApply, undoProblem, type ApplyPlan, type AppliedRecord } from '../worktrees/apply.js';
import { INTEGRATOR, type RoomGit } from '../worktrees/manager.js';
import { branchCommit, commitExists, diffParts, fileAt, makeCandidateMerge, moveIntegration } from '../worktrees/merge.js';
import { COORDINATOR } from './actor.js';
import { sandboxedCheck, type CheckRunner } from './check-sandbox.js';
import { CheckDeps, type DepsPlan } from '../installs/check-deps.js';
import { NPM_REGISTRY_HOST, type NpmRunner } from '../installs/npm.js';
import { checkLine, commitMessages, type Dispatcher } from './dispatcher.js';
import { roomPlans } from './plan.js';
import { roomTasks, type TaskView } from './task-view.js';
import { isScript, relativeSpecifiers, resolveSpecifier } from './test-imports.js';

const DEFAULT_CHECK_MS = 120_000;
const MAX_CHECK_MS = 10 * 60_000;
const MAX_FILE_CHECK_BYTES = 1024 * 1024;
const MAX_OUTPUT = 3_500;
/** Files followed from the tests' imports, at most. */
const MAX_FOLLOWED = 5_000;

export interface IntegratorOptions {
  runner?: CheckRunner;
  /** Tests: a stand-in npm for the checks' dependency installs. */
  npm?: NpmRunner;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const short = (sha: string | undefined) => (sha ?? '').slice(0, 12);
const listOf = (items: string[], max = 8) => `${items.slice(0, max).join(', ')}${items.length > max ? ` and ${items.length - max} more` : ''}`;

/**
 * Files that judge the work rather than do it: tests, test fixtures and test
 * runner configs. When a task changes one that existed before it, the checks
 * run with the earlier version.
 */
export function isCheckFile(file: string): boolean {
  const segments = file.toLowerCase().split('/');
  const name = segments.at(-1) ?? '';
  if (segments.slice(0, -1).some((s) => ['test', 'tests', '__tests__', 'spec', 'specs', '__snapshots__', '__mocks__'].includes(s))) return true;
  return (
    /\.(test|spec)\.[a-z0-9]+$/.test(name) ||
    /^test_.+\.py$/.test(name) ||
    /_test\.(go|py)$/.test(name) ||
    /^(jest|vitest|playwright|karma|cypress|ava|mocha)\.config\.[a-z0-9.]+$/.test(name) ||
    /^\.mocharc(\.[a-z]+)?$/.test(name) ||
    ['pytest.ini', 'conftest.py', 'tox.ini', 'noxfile.py'].includes(name)
  );
}

/** The npm script a check command runs (`npm test`, `npm run build`...), if any. */
export function npmScriptOf(check: AcceptanceCheck): string | undefined {
  const s = check.spec;
  if (s.type !== 'command' || !['npm', 'pnpm', 'yarn'].includes(s.cmd)) return undefined;
  const [first, second] = s.args;
  if (first === 'test' || first === 't' || first === 'tst') return 'test';
  if ((first === 'run' || first === 'run-script') && second && !second.startsWith('-')) return second;
  if (s.cmd === 'yarn' && first && !first.startsWith('-')) return first;
  return undefined;
}

/** A file check, inside the worktree only (a link out of it is not followed). */
export function fileCheck(worktree: string, spec: Extract<AcceptanceCheck['spec'], { type: 'file' }>): { ok: boolean; output: string } {
  const segments = spec.path.split('/');
  if (path.isAbsolute(spec.path) || segments.some((s) => s === '' || s === '.' || s === '..')) return { ok: false, output: `${spec.path} is not a path inside the repository` };
  const root = fs.realpathSync(worktree);
  const full = path.join(root, ...segments);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  let real: string | undefined;
  if (stat) {
    try {
      real = fs.realpathSync(full);
    } catch {
      real = undefined;
    }
    if (real && path.relative(root, real).startsWith('..')) return { ok: false, output: `${spec.path} links outside the repository` };
  }
  const exists = stat !== undefined && real !== undefined && fs.statSync(real).isFile();
  if (spec.exists === false) return exists ? { ok: false, output: `${spec.path} exists` } : { ok: true, output: `${spec.path} does not exist` };
  if (!exists) return { ok: false, output: `${spec.path} does not exist` };
  if (spec.matches === undefined || spec.matches === '') return { ok: true, output: `${spec.path} exists` };
  let re: RE2;
  try {
    re = new RE2(spec.matches);
  } catch {
    return { ok: false, output: 'the pattern is not a valid regular expression' };
  }
  const fd = fs.openSync(real!, 'r');
  const buf = Buffer.alloc(MAX_FILE_CHECK_BYTES);
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  return re.test(buf.subarray(0, n).toString('utf8')) ? { ok: true, output: `${spec.path} matches` } : { ok: false, output: `${spec.path} has no text matching the pattern` };
}

/** A diff_policy check against the files the task changed. */
export function diffPolicyCheck(files: string[], spec: Extract<AcceptanceCheck['spec'], { type: 'diff_policy' }>): { ok: boolean; output: string } {
  const problems: string[] = [];
  if (spec.maxFiles !== undefined && files.length > spec.maxFiles) problems.push(`${plural(files.length, 'file', 'files')} changed, more than ${spec.maxFiles}`);
  const forbidden = files.filter((f) => (spec.forbidPaths ?? []).some((g) => globMatches(g, f)));
  if (forbidden.length > 0) problems.push(`changed files it must leave alone: ${listOf(forbidden)}`);
  const missing = (spec.requirePaths ?? []).filter((g) => !files.some((f) => globMatches(g, f)));
  if (missing.length > 0) problems.push(`did not change ${listOf(missing)}`);
  return problems.length > 0 ? { ok: false, output: problems.join('; ') } : { ok: true, output: `${plural(files.length, 'file', 'files')} changed, within the policy` };
}

/** The task's latest review: the last `verified` since it was last (re)started. */
export function latestReview(events: StoredEvent[], taskId: string): { review: TaskReview; eventId: string } | undefined {
  let found: { review: TaskReview; eventId: string } | undefined;
  for (const e of events) {
    if (e.type !== 'task' || e.payload.task_id !== taskId) continue;
    if (e.payload.action === 'created') found = undefined;
    if (e.payload.action === 'verified' && e.payload.review) found = { review: e.payload.review, eventId: e.id };
  }
  return found;
}

export class Integrator {
  private readonly runner: CheckRunner;
  private readonly deps: CheckDeps;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly applyQueues = new Map<string, Promise<unknown>>();
  /** Tasks whose merge card expired: they wait for "Review the merge". */
  private readonly waitingForOwner = new Set<string>();
  private readonly abort = new AbortController();
  private readonly offFinished: () => void;
  private stopped = false;

  constructor(
    private readonly daemon: Daemon,
    private readonly dispatcher: Dispatcher,
    options: IntegratorOptions = {},
  ) {
    this.runner = options.runner ?? sandboxedCheck();
    this.deps = new CheckDeps({
      cacheDir: path.join(daemon.dataDir, 'check-deps'),
      home: path.join(daemon.dataDir, 'installer'),
      protectedPaths: () => agentProtectedPaths(daemon),
      tempDir: () => {
        const dir = makeSessionTempDir();
        return { dir, remove: () => removeSessionTempDir(dir) };
      },
      ...(options.npm ? { npm: options.npm } : {}),
    });
    this.offFinished = dispatcher.onTaskFinished((roomId) => void this.enqueue(roomId));
  }

  // ─── Merging tasks ──────────────────────────────────────────────────────

  /** Work through the room's finished tasks, one at a time. */
  enqueue(roomId: string): Promise<void> {
    return this.queue(this.queues, roomId, () => this.drain(roomId)).catch((err: Error) => {
      this.note(roomId, `The integrator stopped on an error: ${err.message}`);
    });
  }

  /** "Review the merge": show a task's merge card again (checked again first if the integration branch moved). */
  requestReview(roomId: string, taskId: string): Promise<void> {
    const task = roomTasks(this.daemon.store, roomId).find((t) => t.taskId === taskId);
    if (!task) throw new Error('no such task in this room');
    if (task.status !== 'verifying') throw new Error(`the task is ${task.status}; only a finished task waits for a merge`);
    this.waitingForOwner.delete(taskId);
    void this.enqueue(roomId);
    return Promise.resolve();
  }

  /** After a restart: every room with finished tasks is worked through again. */
  async recover(): Promise<void> {
    for (const room of this.daemon.store.rooms()) {
      if (!roomTasks(this.daemon.store, room.roomId).some((t) => t.status === 'verifying')) continue;
      try {
        await this.open(room.roomId);
      } catch (err) {
        this.daemon.logger.warn('integrator: cannot open room to recover', { roomId: room.roomId, error: (err as Error).message });
        continue;
      }
      void this.enqueue(room.roomId);
    }
  }

  /** Quit: running checks are killed; waiting cards expire with the daemon's ordered stop. */
  stop(): void {
    this.stopped = true;
    this.offFinished();
    this.abort.abort();
  }

  private async drain(roomId: string): Promise<void> {
    for (let guard = 0; guard < 200 && !this.stopped; guard++) {
      const next = roomTasks(this.daemon.store, roomId).find((t) => t.status === 'verifying' && !this.waitingForOwner.has(t.taskId) && !this.dispatcher.isRunning(t.taskId));
      if (!next) return;
      await this.integrate(roomId, next);
    }
  }

  private async integrate(roomId: string, task: TaskView): Promise<void> {
    const git = await this.open(roomId);
    const branch = integrationBranchName(roomId);
    const tip = await branchCommit(git, branch);
    let found = latestReview(this.daemon.store.events(roomId), task.taskId);
    // The branch moved to this review's merge before the app stopped: it was merged.
    if (found?.review.ok && found.review.merge_commit && found.review.merge_commit !== found.review.integration_commit && tip === found.review.merge_commit) {
      return this.finishMerge(roomId, task, found.review, [found.eventId], 'It was merged just before the app stopped.');
    }
    const current =
      found?.review.ok &&
      found.review.integration_commit === tip &&
      found.review.merge_commit !== undefined &&
      (await commitExists(git, found.review.merge_commit)) &&
      this.integratorWorktree(roomId, task.taskId) !== undefined;
    if (!current) found = await this.verify(roomId, task, git);
    if (this.stopped) return;
    const review = found!.review;
    if (!review.ok) {
      await this.dispatcher.end(roomId, task.taskId, 'failed', this.failureNote(review));
      return;
    }
    const outcome = await this.offerMerge(roomId, task, review, found!.eventId);
    if (this.stopped) return;
    if (!outcome.granted) {
      if (outcome.expired) {
        this.waitingForOwner.add(task.taskId);
        this.note(roomId, `The merge card for "${task.title}" expired. Its work waits on the plan board: Review the merge when you are ready.`);
        return;
      }
      await this.dispatcher.end(roomId, task.taskId, 'failed', outcome.reason === "typed confirmation did not match" ? "The merge was not allowed (the typed confirmation did not match). Its work is saved as a patch; Retry starts the task again." : "You declined the merge. Its work is saved as a patch; Retry starts the task again.");
      return;
    }
    const now = await branchCommit(git, branch);
    if (now !== review.integration_commit) {
      // Something else merged first: check this task again against the new branch (the loop picks it up).
      this.note(roomId, `The integration branch moved before "${task.title}" was merged, so it is checked again. Nothing was merged.`);
      return;
    }
    await moveIntegration(git, branch, review.integration_commit, review.merge_commit!);
    await this.finishMerge(roomId, task, review, [outcome.eventId ?? found!.eventId]);
  }

  private async finishMerge(roomId: string, task: TaskView, review: TaskReview, chain: string[], extra = ''): Promise<void> {
    const changed = review.merge_commit !== review.integration_commit;
    this.daemon.store.append({
      room_id: roomId,
      type: 'task',
      ...COORDINATOR,
      causal_chain: chain,
      payload: {
        action: 'done',
        task_id: task.taskId,
        ...(review.merge_commit ? { commit: review.merge_commit } : {}),
        note: changed ? `Merged into the room's integration branch (${short(review.merge_commit)}).` : 'It changed no files; nothing to merge.',
      },
    });
    const report = await this.daemon.worktrees.removeTask(roomId, task.taskId, 'task merged', chain);
    for (const f of report.failed) this.note(roomId, `Could not remove ${f.path}: ${f.error}`, chain);
    this.note(
      roomId,
      `${changed ? `Merged "${task.title}" into the room's integration branch (${short(review.merge_commit)}).` : `"${task.title}" changed no files, so there was nothing to merge.`}${extra ? ` ${extra}` : ''} Your own branches are unchanged; use Apply to my branch on the plan board when you want the work.`,
      chain,
    );
    await this.dispatcher.advanceRoom(roomId);
  }

  private failureNote(review: TaskReview): string {
    if (review.problem) return review.problem;
    if (review.conflicts?.length) return `Its work conflicts with the integration branch in ${listOf(review.conflicts)}. Its work is saved as a patch; Retry starts it again from the integration branch.`;
    const failed = review.checks.filter((c) => c.required && c.outcome !== 'passed');
    const d = review.deps;
    const why =
      d?.scripts === 'declined'
        ? ' You chose not to run install scripts.'
        : d?.status === 'skipped' || d?.status === 'failed'
          ? ` Dependencies were not installed: ${d.note ?? d.status}.`
          : '';
    return `${plural(failed.length, 'required check', 'required checks')} did not pass: ${failed.map((c) => `${c.label} (${c.outcome === 'not_run' ? 'not run' : 'failed'})`).join('; ')}.${why} Its work is saved as a patch.`.slice(0, 2_000);
  }

  private integratorWorktree(roomId: string, taskId: string) {
    return this.daemon.store.read.worktrees({ roomId, taskId }).find((w) => w.agent === INTEGRATOR && w.status === 'created');
  }

  /** Make the candidate merge, run the checks, record the review. */
  private async verify(roomId: string, task: TaskView, git: RoomGit): Promise<{ review: TaskReview; eventId: string }> {
    const events = this.daemon.store.events(roomId);
    const started = events.filter((e) => e.type === 'task' && e.payload.task_id === task.taskId && e.payload.action === 'done_reported').at(-1);
    const chain = started ? [started.id] : [];
    const record = (review: TaskReview) => {
      const e = this.daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: chain, payload: { action: 'verified', task_id: task.taskId, review } }).event;
      return { review, eventId: e.id };
    };
    const tip = await branchCommit(git, integrationBranchName(roomId));
    const empty = (problem: string): TaskReview => ({ ok: false, integration_commit: tip, files: [], flags: [], out_of_lease: [], vendor_state: [], protected: [], checks: [], problem });
    const agentRow = this.daemon.store.read.worktrees({ roomId, taskId: task.taskId }).find((w) => w.agent === task.owner && w.status === 'created');
    if (!agentRow) return record(empty("Its work is missing: the task's worktree is gone, so there is nothing to merge."));
    // Anything left uncommitted (the app stopped before the commit) is committed first.
    await this.daemon.worktrees.commitWork(agentRow, commitMessages.taskWork(task.taskId));
    const wt = await this.daemon.worktrees.createIntegrator(roomId, task.taskId, chain);
    const candidate = await makeCandidateMerge(git, wt.path, { integrationCommit: wt.baseCommit, taskBranch: agentRow.branch, message: commitMessages.taskMerge(task.taskId, task.owner) });
    const base = { integration_commit: candidate.integrationCommit, task_commit: candidate.taskCommit, vendor_state: candidate.vendorState.slice(0, 100) };
    if (candidate.conflicts) {
      return record({ ...base, ok: false, files: [], flags: [], out_of_lease: [], protected: [], checks: [], conflicts: candidate.conflicts.slice(0, 500) });
    }
    const files = candidate.files.slice(0, 2_000);
    const paths = files.map((f) => f.path);
    const I = candidate.integrationCommit;
    const M = candidate.mergeCommit!;
    // Merge flags, with package.json before and after so a scripts change is caught.
    const changes: ChangedFile[] = await Promise.all(
      files.map(async (f): Promise<ChangedFile> => {
        if ((f.path.split('/').at(-1) ?? '').toLowerCase() !== 'package.json') return { path: f.path };
        const [before, after] = await Promise.all([fileAt(git, I, f.path), fileAt(git, M, f.path)]);
        return { path: f.path, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
      }),
    );
    const flags: TaskReview['flags'] = mergeFlags(changes).map((f) => ({ path: f.path, reason: f.reason.slice(0, 300) }));
    const out_of_lease = paths.filter((p) => !task.globs.some((g) => globMatches(g, p)));
    const checks = this.planChecks(roomId, task);
    // Check files that existed before this task go back to that version for the checks.
    const protectedFiles: TaskReview['protected'] = [];
    for (const f of files) {
      if (f.change === 'added' || !isCheckFile(f.path)) continue;
      await git.ok(['checkout', I, '--', f.path], wt.path);
      protectedFiles.push({ path: f.path, reason: `a check file this task ${f.change === 'deleted' ? 'deleted' : 'changed'}; the checks ran with the version from before this task` });
    }
    // And the files the tests import, followed recursively within the repository.
    const imports = await this.protectImports(git, wt.path, task, I, M, files, new Set(protectedFiles.map((p) => p.path)));
    protectedFiles.push(...imports.restored);
    flags.push(...imports.noted);
    const scripts = [...new Set(checks.map(npmScriptOf).filter((s): s is string => s !== undefined))];
    if (scripts.length > 0 && paths.includes('package.json')) {
      const restored = this.restoreScripts(wt.path, await fileAt(git, I, 'package.json'), scripts);
      for (const name of restored) protectedFiles.push({ path: 'package.json', reason: `the "${name}" script changed; the checks ran with the one from before this task` });
    }
    // The project's dependencies, from its lockfile, install scripts off.
    const deps = this.deps.plan(wt.path);
    let depsReview: TaskReview['deps'] = { status: 'none' };
    let ready: Extract<DepsPlan, { status: 'ready' }> | undefined;
    if (deps.status === 'skipped') depsReview = { status: 'skipped', note: deps.reason };
    else if (deps.status === 'ready') {
      const r = await this.deps.install(wt.path, deps, false);
      ready = r.status === 'failed' ? undefined : deps;
      depsReview = { status: r.status, packages: deps.packages, scripts: deps.withScripts.length + deps.projectScripts.length > 0 ? 'off' : 'none', note: r.note.slice(0, 1_000) };
    }
    const runAll = async () => {
      const out: TaskReview['checks'] = [];
      for (const c of checks) {
        if (this.stopped) break;
        out.push(await this.runCheck(c, wt.path, paths));
      }
      return out;
    };
    const passed = (rs: TaskReview['checks']) => rs.length === checks.length && rs.every((r) => !r.required || r.outcome === 'passed');
    let results = await runAll();
    let ok = passed(results);
    // Failed with install scripts off: ask whether to run them (typed), then check again.
    if (!ok && !this.stopped && ready && depsReview.scripts === 'off' && results.some((r, i) => r.required && r.outcome === 'failed' && checks[i]?.spec.type === 'command')) {
      const allowed = await this.askInstallScripts(roomId, task, ready, results);
      if (allowed) {
        const r = await this.deps.install(wt.path, ready, true);
        depsReview = { status: r.status, packages: ready.packages, scripts: r.status === 'failed' ? 'off' : 'ran', note: r.note.slice(0, 1_000) };
        if (r.status !== 'failed') {
          results = await runAll();
          ok = passed(results);
        }
      } else {
        depsReview = { ...depsReview, scripts: 'declined' };
      }
    }
    return record({ ...base, ok, merge_commit: M, files, flags: flags.slice(0, 500), out_of_lease: out_of_lease.slice(0, 500), protected: protectedFiles.slice(0, 200), checks: results, deps: depsReview });
  }

  /**
   * Follow every test file's local imports (and theirs) within the
   * repository. A file the task changed that existed before it goes back to
   * that version for the checks, and is flagged, unless it is the task's own
   * work: a file its planned globs cover that is not a check file by name
   * (the code under test, which the checks must judge as changed).
   */
  private async protectImports(
    git: RoomGit,
    worktree: string,
    task: TaskView,
    I: string,
    M: string,
    files: Array<{ path: string; change: string }>,
    restored: Set<string>,
  ): Promise<{ restored: TaskReview['protected']; noted: TaskReview['flags'] }> {
    const list = async (commit: string) => new Set((await git.ok(['ls-tree', '-r', '--name-only', '-z', commit])).split('\0').filter(Boolean));
    const [atI, atM] = await Promise.all([list(I), list(M)]);
    const changed = new Map(files.map((f) => [f.path, f.change]));
    const exists = (p: string) => atM.has(p) || restored.has(p);
    const read = (p: string) => fileAt(git, restored.has(p) ? I : M, p, 512 * 1024);
    const out: TaskReview['protected'] = [];
    const noted: TaskReview['flags'] = [];
    const queue = [...new Set([...atM, ...atI])].filter((p) => exists(p) && isCheckFile(p) && isScript(p));
    const seen = new Set(queue);
    while (queue.length > 0 && seen.size < MAX_FOLLOWED && !this.stopped) {
      const from = queue.shift()!;
      const text = await read(from);
      if (text === undefined) continue;
      for (const spec of relativeSpecifiers(text)) {
        const file = resolveSpecifier(from, spec, (p) => atM.has(p) || atI.has(p));
        if (!file || seen.has(file)) continue;
        seen.add(file);
        const change = changed.get(file);
        const ownWork = !isCheckFile(file) && task.globs.some((g) => globMatches(g, file));
        if (change && change !== 'added' && atI.has(file) && !ownWork && !restored.has(file)) {
          await git.ok(['checkout', I, '--', file], worktree);
          restored.add(file);
          out.push({ path: file, reason: `imported by ${from}; this task ${change === 'deleted' ? 'deleted' : 'changed'} it, so the checks ran with the version from before this task`.slice(0, 300) });
        } else if (change && change !== 'added' && ownWork) {
          noted.push({ path: file, reason: `imported by ${from}; this task changed it within its planned files, so the checks ran with the new version`.slice(0, 300) });
        }
        if (isScript(file)) queue.push(file);
      }
    }
    return { restored: out, noted };
  }

  /** The checks failed with install scripts off: ask (typed confirmation) whether to run them, sandboxed, and check again. */
  private async askInstallScripts(roomId: string, task: TaskView, plan: Extract<DepsPlan, { status: 'ready' }>, results: TaskReview['checks']): Promise<boolean> {
    const failed = results.filter((r) => r.required && r.outcome !== 'passed');
    const outcome = await this.daemon.approvals.request({
      requestId: uuidv7(),
      roomId,
      agent: 'coordinator',
      category: 'package_install',
      ruleId: 'check-install-scripts',
      reason: "The checks failed with install scripts off. Packages' install scripts run code from the package authors; they would run in the installer sandbox (writes only the install folder, network only to the npm registry).",
      action: `Run install scripts to check "${task.title}" again`,
      cwd: this.daemon.worktrees.gitFor(roomId).repo,
      scope: 'once',
      chain: [],
      remote: false,
      typed: true,
      causalChain: [],
      details: [
        `Failed with scripts off: ${failed.map((f) => f.label).join('; ')}`.slice(0, 600),
        `Packages with install scripts: ${plan.withScripts.length ? listOf(plan.withScripts, 12) : 'none'}`,
        `The project's own install scripts (agent-editable): ${plan.projectScripts.length ? plan.projectScripts.join(', ') : 'none'}`,
        `From package-lock.json: ${plan.packages} packages, all from ${NPM_REGISTRY_HOST}`,
        'If you say no, the task fails with these check results.',
      ],
      subject: { kind: 'install_scripts', taskId: task.taskId },
    });
    return outcome.granted;
  }

  /** Put the earlier version of these package.json scripts back in the worktree. Returns the names put back. */
  private restoreScripts(worktree: string, before: string | undefined, names: string[]): string[] {
    if (before === undefined) return [];
    const file = path.join(worktree, 'package.json');
    try {
      const earlier = (JSON.parse(before) as { scripts?: Record<string, unknown> }).scripts ?? {};
      const now = JSON.parse(fs.readFileSync(file, 'utf8')) as { scripts?: Record<string, unknown> };
      const restored: string[] = [];
      for (const name of names) {
        if (typeof earlier[name] !== 'string' || now.scripts?.[name] === earlier[name]) continue;
        now.scripts = { ...now.scripts, [name]: earlier[name] };
        restored.push(name);
      }
      if (restored.length > 0) fs.writeFileSync(file, `${JSON.stringify(now, null, 2)}\n`);
      return restored;
    } catch {
      return [];
    }
  }

  private planChecks(roomId: string, task: TaskView): AcceptanceCheck[] {
    return (
      roomPlans(this.daemon.store, roomId)
        .find((p) => p.planId === task.planId)
        ?.tasks.find((t) => t.id === task.taskId)?.acceptance_checks ?? []
    );
  }

  private async runCheck(c: AcceptanceCheck, worktree: string, files: string[]): Promise<TaskReview['checks'][number]> {
    const base = { ...(c.id ? { id: c.id.slice(0, 64) } : {}), label: checkLine(c).slice(0, 400), required: c.required !== false };
    const s = c.spec;
    if (s.type === 'command') {
      const temp = makeSessionTempDir();
      try {
        const r = await this.runner({
          cmd: s.cmd,
          args: s.args,
          cwd: worktree,
          timeoutMs: Math.min(Math.max(s.timeoutMs ?? DEFAULT_CHECK_MS, 1_000), MAX_CHECK_MS),
          tempDir: temp,
          protectedPaths: agentProtectedPaths(this.daemon),
          signal: this.abort.signal,
        });
        const tail = scrubText(r.output.slice(-MAX_OUTPUT)).text;
        const outcome = r.notRun ? 'not_run' : r.code === 0 && !r.timedOut ? 'passed' : 'failed';
        const why = r.notRun ? `Not run: ${r.notRun}` : r.timedOut ? 'Timed out.' : `Exit code ${r.code}.`;
        return { ...base, outcome, output: `${why}\n${tail}`.trim().slice(0, 4_000), ms: Math.round(r.ms) };
      } finally {
        removeSessionTempDir(temp);
      }
    }
    if (s.type === 'http') return { ...base, outcome: 'not_run', output: 'HTTP checks need a running server; Agent Rooms does not run them yet.' };
    const r = s.type === 'file' ? fileCheck(worktree, s) : diffPolicyCheck(files, s);
    return { ...base, outcome: r.ok ? 'passed' : 'failed', output: r.output.slice(0, 4_000) };
  }

  /** The merge card. The app shows the review and the diff before Allow is enabled. */
  private offerMerge(roomId: string, task: TaskView, review: TaskReview, reviewEventId: string): Promise<ApprovalOutcome> {
    const counts = (['added', 'modified', 'deleted'] as const).map((k) => [k, review.files.filter((f) => f.change === k).length] as const).filter(([, n]) => n > 0);
    const details = [
      `Checks: ${review.checks.filter((c) => c.outcome === 'passed').length} of ${review.checks.length} passed (run with no network, on the merged code)`,
      `Files: ${review.files.length}${counts.length > 0 ? ` (${counts.map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}`,
      ...review.flags.slice(0, 8).map((f) => `Flag: ${f.path}: ${f.reason}`),
      ...(review.out_of_lease.length > 0 ? [`Outside its planned files: ${listOf(review.out_of_lease)}`] : []),
      ...review.protected.slice(0, 6).map((p) => `Check file: ${p.path}: ${p.reason}`),
      ...(review.vendor_state.length > 0 ? [`Left out (the agent CLI's own files): ${listOf(review.vendor_state, 4)}`] : []),
      ...(review.deps && review.deps.status !== 'none' ? [`Dependencies: ${review.deps.status === 'skipped' ? `not installed: ${review.deps.note ?? ''}` : (review.deps.note ?? review.deps.status)}${review.deps.scripts === 'off' ? '. Some packages have install scripts; the checks passed without them' : ''}`] : []),
      `Merge commit ${short(review.merge_commit)} onto ${integrationBranchName(roomId)} at ${short(review.integration_commit)}`,
    ].slice(0, 32);
    const chainEvents = this.daemon.store.events(roomId).filter((e) => e.id === reviewEventId || (e.type === 'task' && e.payload.task_id === task.taskId && e.payload.action === 'done_reported'));
    return this.daemon.approvals.request({
      requestId: uuidv7(),
      roomId,
      agent: task.owner,
      category: 'merge',
      ruleId: 'merge-into-integration',
      reason: "Every required check passed. Allowing moves the room's integration branch to this merge; your own branches and your checkout do not change.",
      action: `Merge "${task.title}" (${task.owner}) into ${integrationBranchName(roomId)}`,
      cwd: this.daemon.worktrees.gitFor(roomId).repo,
      scope: 'once',
      chain: chainEvents.slice(-16),
      remote: false,
      typed: false,
      causalChain: [reviewEventId],
      details,
      subject: { kind: 'merge', taskId: task.taskId, ...(review.merge_commit ? { commit: review.merge_commit } : {}) },
    });
  }

  /** The review and the full diff of its candidate merge, for the app. */
  async review(roomId: string, taskId: string): Promise<MergeReviewResult> {
    const found = latestReview(this.daemon.store.events(roomId), taskId);
    if (!found) throw new Error('this task has no review yet');
    const git = await this.open(roomId);
    const tip = await branchCommit(git, integrationBranchName(roomId));
    const { review } = found;
    const merged = review.merge_commit && (await commitExists(git, review.merge_commit));
    const diff = merged ? await diffParts(git, review.integration_commit, review.merge_commit!) : { parts: [], truncated: review.files.length > 0 };
    return { taskId, review, stale: tip !== review.integration_commit && tip !== review.merge_commit, diff: diff.parts, diffTruncated: diff.truncated };
  }

  // ─── Apply to my branch ─────────────────────────────────────────────────

  /** The integration branch, the owner's branches and checkout, and earlier applies. */
  async applyState(roomId: string): Promise<ApplyState> {
    const git = await this.open(roomId);
    const made = this.daemon.store.events(roomId).find((e) => e.type === 'repo' && e.payload.action === 'integration_created');
    let integration: ApplyState['integration'];
    if (made?.type === 'repo' && made.payload.branch && made.payload.base_commit) {
      const commit = await branchCommit(git, made.payload.branch);
      const count = Number((await git.ok(['rev-list', '--count', `${made.payload.base_commit}..${commit}`])).trim()) || 0;
      integration = { branch: made.payload.branch, commit, baseCommit: made.payload.base_commit, commits: count };
    }
    const { branches, checkout } = await ownerBranches(git);
    const applies: ApplyWire[] = [];
    const records = this.appliedRecords(roomId);
    for (const r of records.slice(-20)) {
      const problem = r.undone ? undefined : await undoProblem(git, r);
      applies.push({ applyId: r.applyId, branch: r.branch, mode: r.mode, ...(r.before ? { before: r.before } : {}), after: r.after, at: r.at, undone: r.undone, canUndo: !r.undone && !problem, ...(problem ? { undoProblem: problem } : {}) });
    }
    return { ...(integration ? { integration } : {}), mergedTasks: roomTasks(this.daemon.store, roomId).filter((t) => t.status === 'done').length, checkout, branches, applies };
  }

  /** Check an apply now (throws with the reason if it cannot be done cleanly), then show its card. */
  async requestApply(roomId: string, branch: string, create: boolean): Promise<ApplyPlan> {
    const git = await this.open(roomId);
    const made = this.daemon.store.events(roomId).find((e) => e.type === 'repo' && e.payload.action === 'integration_created');
    if (made?.type !== 'repo' || !made.payload.base_commit) throw new ApplyRefused("This room has no integration branch yet: start a plan's tasks first.");
    const target = await branchCommit(git, integrationBranchName(roomId));
    const plan = await planApply(git, { branch, create, target, base: made.payload.base_commit });
    void this.queue(this.applyQueues, roomId, () => this.offerApply(roomId, git, plan)).catch((err: Error) => this.note(roomId, `Apply to ${branch} failed: ${err.message} Nothing was changed.`));
    return plan;
  }

  private async offerApply(roomId: string, git: RoomGit, plan: ApplyPlan): Promise<void> {
    const what =
      plan.mode === 'new'
        ? `Create the branch ${plan.branch} at the room's work (${short(plan.target)}).`
        : plan.mode === 'fast_forward'
          ? `Fast-forward ${plan.branch} from ${short(plan.before)} to ${short(plan.target)}. No merge commit is made.`
          : `Merge the room's work (${short(plan.target)}) into ${plan.branch} (at ${short(plan.before)}) with a new merge commit. git found no conflicts.`;
    const outcome = await this.daemon.approvals.request({
      requestId: uuidv7(),
      roomId,
      agent: 'coordinator',
      category: 'apply',
      ruleId: 'apply-to-branch',
      reason: 'This changes your own branch. Undo stays available until something is added on top. Nothing is pushed.',
      action: what,
      cwd: git.repo,
      scope: 'once',
      chain: [],
      remote: false,
      typed: false,
      causalChain: [],
      details: [
        `Branch: ${plan.branch}${plan.create ? ' (new)' : ''}${plan.checkedOutAt ? ` (checked out in ${plan.checkedOutAt}; that folder is clean and moves with it)` : ''}`,
        `Commits: ${plan.commitCount}`,
        ...plan.commits.slice(0, 10).map((c) => `  ${c}`),
        `Files: ${plan.fileCount}`,
        ...plan.files.slice(0, 15).map((f) => `  ${f}`),
      ].slice(0, 32),
      subject: { kind: 'apply', branch: plan.branch, commit: plan.target },
    });
    if (!outcome.granted) {
      if (!outcome.expired) this.note(roomId, `You declined the apply to ${plan.branch}. Nothing was changed.`);
      return;
    }
    try {
      const after = await applyPlan(git, plan, commitMessages.apply(plan.branch));
      this.daemon.worktrees.recordApply(
        roomId,
        { action: 'applied', target_branch: plan.branch, mode: plan.mode, ...(plan.before ? { before_commit: plan.before } : {}), after_commit: after },
        outcome.eventId ? [outcome.eventId] : [],
      );
      this.note(roomId, `Applied the room's work to ${plan.branch} (${plan.mode === 'new' ? 'new branch' : plan.mode === 'fast_forward' ? 'fast-forward' : 'merge commit'}, now at ${short(after)}). Undo is on the plan board while nothing is added on top. Nothing was pushed.`);
    } catch (err) {
      this.note(roomId, err instanceof ApplyRefused ? err.message : `Apply to ${plan.branch} failed: ${(err as Error).message} Nothing was changed.`);
    }
  }

  /** Check an undo now (throws with the reason if it is not possible), then show its card. */
  async requestUndo(roomId: string, applyId: string): Promise<void> {
    const git = await this.open(roomId);
    const record = this.appliedRecords(roomId).find((r) => r.applyId === applyId);
    if (!record) throw new ApplyRefused('No such apply in this room.');
    if (record.undone) throw new ApplyRefused('That apply was already undone.');
    const problem = await undoProblem(git, record);
    if (problem) throw new ApplyRefused(problem);
    void this.queue(this.applyQueues, roomId, async () => {
      const outcome = await this.daemon.approvals.request({
        requestId: uuidv7(),
        roomId,
        agent: 'coordinator',
        category: 'apply',
        ruleId: 'undo-apply',
        reason: 'Possible only because nothing was added to the branch since. Nothing else of yours changes.',
        action: record.mode === 'new' ? `Delete the branch ${record.branch}, which Agent Rooms created at ${short(record.after)}.` : `Reset ${record.branch} from ${short(record.after)} back to ${short(record.before)}, where it was before the apply.`,
        cwd: git.repo,
        scope: 'once',
        chain: [],
        remote: false,
        typed: false,
        causalChain: [applyId],
        subject: { kind: 'undo', applyId, branch: record.branch },
      });
      if (!outcome.granted) return;
      try {
        await undoApply(git, record);
        this.daemon.worktrees.recordApply(
          roomId,
          { action: 'apply_undone', target_branch: record.branch, mode: record.mode, ...(record.before ? { before_commit: record.before } : {}), after_commit: record.after, apply_id: applyId },
          [applyId, ...(outcome.eventId ? [outcome.eventId] : [])],
        );
        this.note(roomId, record.mode === 'new' ? `Undone: the branch ${record.branch} is deleted.` : `Undone: ${record.branch} is back at ${short(record.before)}.`);
      } catch (err) {
        this.note(roomId, err instanceof ApplyRefused ? err.message : `Undo failed: ${(err as Error).message} Nothing was changed.`);
      }
    }).catch((err: Error) => this.note(roomId, `Undo failed: ${err.message}`));
  }

  private appliedRecords(roomId: string): Array<AppliedRecord & { applyId: string; at: string; undone: boolean }> {
    const out: Array<AppliedRecord & { applyId: string; at: string; undone: boolean }> = [];
    for (const e of this.daemon.store.events(roomId)) {
      if (e.type !== 'repo') continue;
      const p = e.payload;
      if (p.action === 'applied' && p.target_branch && p.after_commit && p.mode) {
        out.push({ applyId: e.id, branch: p.target_branch, mode: p.mode, ...(p.before_commit ? { before: p.before_commit } : {}), after: p.after_commit, at: e.ts, undone: false });
      } else if (p.action === 'apply_undone' && p.apply_id) {
        const r = out.find((x) => x.applyId === p.apply_id);
        if (r) r.undone = true;
      }
    }
    return out;
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  private async open(roomId: string): Promise<RoomGit> {
    const room = this.daemon.store.rooms().find((r) => r.roomId === roomId);
    if (!room) throw new Error('no such room');
    const repo = room.firstPin.type === 'repo' ? room.firstPin.payload.repo : '';
    await this.daemon.worktrees.openRoom(roomId, repo);
    return this.daemon.worktrees.gitFor(roomId);
  }

  private note(roomId: string, body: string, chain: string[] = []): void {
    try {
      this.daemon.store.append({ room_id: roomId, type: 'message', ...COORDINATOR, causal_chain: chain.slice(-64), payload: { kind: 'system', from: 'coordinator', to: 'owner', body: body.slice(0, 8_000) } });
    } catch {
      // The store is closing.
    }
  }

  private queue<T>(queues: Map<string, Promise<unknown>>, roomId: string, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(
      roomId,
      next.catch(() => undefined),
    );
    return next;
  }
}
