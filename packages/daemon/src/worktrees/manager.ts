/**
 * Git worktrees: one worktree and branch per (agent, task), outside the
 * user's repository, at <dataDir>-worktrees/<room>/<agent>/<task>, every
 * folder 0700.
 *
 * - Branch names come only from branchName() (`room/<room>/<agent>/<task>`),
 *   are checked again with isDaemonBranchName and `git check-ref-format`, and
 *   a branch that already exists is never reused.
 * - Each step is recorded around its git call: `allocated` before git runs,
 *   `created` after, `removed` once the folder and the branch are both gone.
 *   A crash leaves a record that says what to clean up.
 * - Orphans are worktrees that never reached `created` and worktrees of
 *   cancelled tasks. reconcile() removes them at startup, with any folder
 *   under the worktree root that no live record owns.
 * - Only branches recorded here are deleted, so the user's own branches are
 *   never touched, even one that happens to look like ours.
 * - The first openRoom() records the repository's local git config (with
 *   included files expanded) as a `repo` event: a fingerprint plus a scrubbed
 *   copy. Filter drivers, diff.external, textconv, core.sshCommand and
 *   submodule settings can all run commands, so every git call for the room,
 *   and every later openRoom (after a restart too), checks the fingerprint
 *   and refuses if the config changed, showing what changed. Only the owner
 *   can re-pin, through requestRepin() and a typed confirmation.
 */

import { createHash } from 'node:crypto';
import type { RepoPayload, RoomSettings } from '@agent-rooms/protocol';
import { scrubDeep } from '../security/scrub.js';
import type { ApprovalService } from '../policy/approvals.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { repoFolderProblem } from './repo-folder.js';
import {
  AGENT_ID_RE,
  UUID_RE,
  uuidv7,
  assertSafePath,
  branchName,
  integrationBranchName,
  isDaemonBranchName,
  isIntegrationBranchName,
  type StoredEvent,
} from '@agent-rooms/protocol';
import { COORDINATOR } from '../coordinator/actor.js';
import type { EventStore } from '../store/event-store.js';
import { VENDOR_STATE_PATHS } from '../policy/paths.js';
import { createGit, gitOk, GitError, type GitResult, type GitRunner } from './git.js';

/** The integrator's worktrees use this id in the agent's place: `room/<room>/integrator/<task>`. No room agent may take it. */
export const INTEGRATOR = 'integrator';

/**
 * Stage everything, then put vendor state (policy/paths.ts) back as it was.
 * Not an exclude pathspec: git refuses to add when a pathspec names an
 * ignored path, and an owner's global gitignore often ignores these.
 */
async function stageWork(git: GitRunner, dir: string): Promise<void> {
  await gitOk(git, dir, ['add', '--all', '--', '.']);
  await gitOk(git, dir, ['reset', '-q', '--', ...VENDOR_STATE_PATHS]);
}

/** git for one room's repository: every call checks the room's pinned config first. */
export interface RoomGit {
  repo: string;
  /** Any exit code; `cwd` defaults to the repository. */
  run(args: readonly string[], cwd?: string): Promise<GitResult>;
  /** Throws GitError unless git exits 0. */
  ok(args: readonly string[], cwd?: string): Promise<string>;
}

export interface Worktree {
  roomId: string;
  agent: string;
  taskId: string;
  branch: string;
  path: string;
  repo: string;
  baseCommit: string;
}

export interface CreateWorktree {
  roomId: string;
  agent: string;
  taskId: string;
  /** `HEAD` (the default), a commit id, a daemon task branch, or the room's integration branch. */
  base?: string;
  causalChain?: string[];
}

export interface CleanupReport {
  removed: Array<{ path: string; branch?: string; reason: string }>;
  /** Left alone: not a plain folder of the daemon's shape. */
  skipped: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; error: string }>;
}

const OWNER_ONLY_DIR = 0o700;
const FINISHED = new Set(['done', 'failed', 'cancelled']);
const BASE_RE = /^(?:HEAD|[0-9a-f]{7,64})$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class RepoConfigChangedError extends Error {
  constructor(
    readonly repo: string,
    /** `- old` and `+ new` lines, secrets scrubbed. */
    readonly diff: string,
  ) {
    super(
      `the git config of ${repo} changed since the room was pinned. Filter drivers, diff drivers, ` +
        `core.sshCommand and submodule settings can run commands, so git stays off for this room until the owner re-pins it.\n${diff}`,
    );
    this.name = 'RepoConfigChangedError';
  }
}

interface RepoConfig {
  fingerprint: string;
  /** `key=value` lines, scrubbed and cut to fit an event, as stored in the `repo` event. */
  listing: string;
}

/** Lines removed from `before` and added in `after`, as `- line` and `+ line`. */
export function configDiff(before: string, after: string): string {
  const count = (text: string) => {
    const m = new Map<string, number>();
    for (const line of text.split('\n').filter(Boolean)) m.set(line, (m.get(line) ?? 0) + 1);
    return m;
  };
  const a = count(before);
  const b = count(after);
  const out: string[] = [];
  for (const [line, n] of a) for (let i = (b.get(line) ?? 0); i < n; i++) out.push(`- ${line}`);
  for (const [line, n] of b) for (let i = (a.get(line) ?? 0); i < n; i++) out.push(`+ ${line}`);
  return out.length > 0 ? out.join('\n') : '(a value changed that is not shown, such as a scrubbed secret)';
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const emptyReport = (): CleanupReport => ({ removed: [], skipped: [], failed: [] });

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Create a folder (and its parents) owner-only, refusing one that is a link or a file. */
function makePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: OWNER_ONLY_DIR });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  fs.chmodSync(dir, OWNER_ONLY_DIR);
}

const isPlainDir = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;

/** Delete a folder the daemon owns. A link or a file in its place is refused, never followed. */
function removeOwnedDir(dir: string): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error(`${dir} is not a folder; leaving it alone`);
  fs.rmSync(dir, { recursive: true, force: true });
}

function removeIfEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty, or already gone.
  }
}

/** Where worktrees live for a data folder: beside it, never in it. */
export function worktreesRootDir(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  return path.join(path.dirname(resolved), `${path.basename(resolved)}-worktrees`);
}

export class WorktreeManager {
  /**
   * <dataDir>-worktrees (a sibling of the data folder), resolved through links.
   * Not inside the data folder: every sandbox and the policy deny the data
   * folder outright, and no sandbox has to carve an agent's own worktree back
   * out of a denied parent (found by the step 10 demo: inside it, an agent
   * could not write, or under Seatbelt even read, its own worktree).
   */
  readonly root: string;
  private readonly git: GitRunner;
  /** Open rooms: the repository each one works on and its config fingerprint. */
  private readonly rooms = new Map<string, { repo: string; fingerprint: string }>();

  constructor(
    private readonly store: EventStore,
    options: { dataDir: string; git?: GitRunner; approvals?: ApprovalService },
  ) {
    const root = worktreesRootDir(options.dataDir);
    makePrivateDir(root);
    this.root = fs.realpathSync(root);
    this.git = options.git ?? createGit();
    this.approvals = options.approvals;
    this.dataDir = path.resolve(options.dataDir);
  }

  /** The app's data folder (never a room's repository). */
  private readonly dataDir: string;

  private readonly approvals: ApprovalService | undefined;

  /**
   * Start working on a repository for a room. The first open records the
   * config pin; every later open, in this run or after a restart, checks the
   * config against it and refuses (RepoConfigChangedError, with a diff) if it
   * changed. git stays off for the room until requestRepin() succeeds.
   */
  async openRoom(roomId: string, repo: string, settings?: RoomSettings): Promise<string> {
    // A new room: the folder given must be allowed before git even looks at it.
    if (!this.pinOf(roomId)) this.checkRepoFolder(repo);
    const root = await this.repoRoot(repo);
    if (isInside(this.root, root)) {
      throw new Error(`worktrees must live outside the repository, but ${this.root} is inside ${root}`);
    }
    if (isInside(root, this.root)) throw new Error(`${root} is inside the worktree folder ${this.root}`);
    const current = await this.readConfig(root);
    const pin = this.pinOf(roomId);
    if (pin) {
      if (pin.repo !== root) throw new Error(`room ${roomId} is pinned to ${pin.repo}, not ${root}`);
      if (pin.fingerprint !== current.fingerprint) {
        this.rooms.delete(roomId);
        throw new RepoConfigChangedError(root, configDiff(pin.config, current.listing));
      }
    } else {
      // And its repository root (a project inside a repository at the home folder, say).
      this.checkRepoFolder(root);
      this.recordPin('pinned', roomId, root, current, [], settings);
    }
    this.rooms.set(roomId, { repo: root, fingerprint: current.fingerprint });
    return root;
  }

  /**
   * Ask the owner to accept the repository's current git config for this
   * room. Shows the diff and needs a typed confirmation, because a new
   * filter or diff driver can run code. Records `repinned` only when granted
   * and only if the config is still exactly what the owner was shown.
   */
  async requestRepin(roomId: string, repo: string): Promise<boolean> {
    if (!this.approvals) throw new Error('re-pinning needs the approval service');
    const root = await this.repoRoot(repo);
    const pin = this.pinOf(roomId);
    if (!pin || pin.repo !== root) throw new Error(`room ${roomId} has no pin for ${root}`);
    const current = await this.readConfig(root);
    if (current.fingerprint === pin.fingerprint) return true;
    const outcome = await this.approvals.request({
      requestId: uuidv7(),
      roomId,
      agent: 'coordinator',
      category: 'repo_config',
      ruleId: 'repo-config-changed',
      reason: 'the repository git config changed; new settings can run commands when git runs',
      action: `accept the new git config of ${root}:\n${configDiff(pin.config, current.listing)}`,
      cwd: root,
      scope: 'once',
      chain: [],
      remote: false,
      typed: true,
      causalChain: [],
    });
    if (!outcome.granted || !outcome.eventId) return false;
    const now = await this.readConfig(root);
    if (now.fingerprint !== current.fingerprint) return false;
    this.recordPin('repinned', roomId, root, now, [outcome.eventId]);
    this.rooms.set(roomId, { repo: root, fingerprint: now.fingerprint });
    return true;
  }

  /**
   * Record new room settings (the owner changed them). The pin itself (repo,
   * fingerprint, config) is copied unchanged from the current one, so every
   * config check still compares against what the owner accepted.
   */
  changeSettings(roomId: string, settings: RoomSettings): void {
    const pin = this.pinOf(roomId);
    if (!pin) throw new Error(`room ${roomId} has no pin`);
    this.store.append({
      room_id: roomId,
      type: 'repo',
      ...COORDINATOR,
      causal_chain: [],
      payload: { action: 'settings_changed', repo: pin.repo, fingerprint: pin.fingerprint, config: pin.config, room: settings },
    });
  }

  /**
   * Record an apply to one of the owner's branches, or its undo (M8). The pin
   * (repo, fingerprint, config) is copied unchanged, as for a settings change.
   */
  recordApply(
    roomId: string,
    fields: { action: 'applied' | 'apply_undone'; target_branch: string; mode: 'new' | 'fast_forward' | 'merge'; before_commit?: string; after_commit: string; apply_id?: string },
    causalChain: string[],
  ): StoredEvent {
    const pin = this.pinOf(roomId);
    if (!pin) throw new Error(`room ${roomId} has no pin`);
    return this.store.append({
      room_id: roomId,
      type: 'repo',
      ...COORDINATOR,
      causal_chain: causalChain.slice(-64),
      payload: { repo: pin.repo, fingerprint: pin.fingerprint, config: pin.config, ...fields },
    }).event;
  }

  /** Forget a room's fingerprint, e.g. when the room ends. */
  closeRoom(roomId: string): void {
    this.rooms.delete(roomId);
  }

  async create(input: CreateWorktree): Promise<Worktree> {
    const { roomId, agent, taskId } = input;
    // Throws on any id outside the allowlist, before the store, git or the disk is touched.
    const branch = branchName(roomId, agent, taskId);
    if (!isDaemonBranchName(branch)) throw new Error(`refusing branch name ${JSON.stringify(branch)}`);
    const task = this.store.read.task(taskId);
    if (!task || task.roomId !== roomId) throw new Error(`task ${taskId} is not in room ${roomId}`);
    if (FINISHED.has(task.status)) throw new Error(`task ${taskId} is ${task.status}`);
    return this.make(input);
  }

  /**
   * A chat checkout: a throwaway worktree of the repository's HEAD for one
   * agent's read-only chat session. Its id takes the task's place in the
   * branch and the folder; no task row owns it, so startup cleanup removes
   * it if the daemon stops before removeChat() does.
   */
  async createChat(roomId: string, agent: string): Promise<Worktree> {
    return this.make({ roomId, agent, taskId: uuidv7() });
  }

  /** Remove a chat checkout (its folder, git's record and its branch). */
  async removeChat(wt: Worktree, reason = 'chat session ended'): Promise<void> {
    if (this.store.read.task(wt.taskId)) throw new Error(`${wt.path} belongs to a task, not a chat`);
    const report = emptyReport();
    await this.removeRecorded(wt, reason, [], report);
    if (report.failed.length > 0) throw new Error(report.failed[0]!.error);
  }

  private async make(input: CreateWorktree): Promise<Worktree> {
    const { roomId, agent, taskId } = input;
    // Throws on any id outside the allowlist, before git or the disk is touched.
    const branch = branchName(roomId, agent, taskId);
    if (!isDaemonBranchName(branch)) throw new Error(`refusing branch name ${JSON.stringify(branch)}`);

    const prior = this.store.read.worktrees({ roomId, taskId }).find((w) => w.agent === agent);
    if (prior && prior.status !== 'removed') throw new Error(`${agent} already has a worktree for task ${taskId}`);

    const repo = this.rooms.get(roomId)?.repo;
    if (!repo) throw new Error(`room ${roomId} is not open; call openRoom first`);
    await this.checkConfig(roomId, repo);
    makePrivateDir(this.root);
    const dir = path.join(this.root, roomId, agent, taskId);
    assertSafePath(dir, 'worktree path');
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`${dir} already exists`);

    // `check-ref-format --branch` takes no `--`; the name cannot start with `-` (isDaemonBranchName).
    const checked = await gitOk(this.git, repo, ['check-ref-format', '--branch', branch]);
    if (checked.trim() !== branch) throw new Error(`git normalised ${branch} to ${checked.trim()}`);
    if (await this.branchExists(repo, branch)) {
      throw new Error(`branch ${branch} already exists; the daemon only uses branches it creates`);
    }
    const baseCommit = await this.resolveBase(repo, input.base ?? 'HEAD');

    makePrivateDir(path.join(this.root, roomId));
    makePrivateDir(path.join(this.root, roomId, agent));
    const wt: Worktree = { roomId, agent, taskId, branch, path: dir, repo, baseCommit };
    const allocated = this.record('allocated', wt, input.causalChain ?? []);
    try {
      // Checkout runs filter drivers, so check once more right before it.
      await this.checkConfig(roomId, repo);
      await gitOk(this.git, repo, ['worktree', 'add', '--quiet', '-b', branch, '--', dir, baseCommit]);
      fs.chmodSync(dir, OWNER_ONLY_DIR);
    } catch (err) {
      // Undo what git managed. If that fails too, the record stays `allocated` and startup retries.
      await this.teardown(wt).then(
        () => this.record('removed', wt, [allocated.id], `creation failed: ${message(err)}`),
        () => undefined,
      );
      throw err;
    }
    this.record('created', wt, [allocated.id]);
    return wt;
  }

  /**
   * The room's integration branch, `room/<room>/integration`. Made once, with
   * `git branch` at the commit HEAD points to then: the owner's checkout,
   * current branch and uncommitted changes are never touched. Task worktrees
   * start from it; only approved merges (M8) move it.
   */
  async ensureIntegration(roomId: string, causalChain: string[] = []): Promise<{ branch: string; baseCommit: string }> {
    const branch = integrationBranchName(roomId);
    const repo = this.rooms.get(roomId)?.repo;
    if (!repo) throw new Error(`room ${roomId} is not open; call openRoom first`);
    await this.checkConfig(roomId, repo);
    const made = this.store.events(roomId).find((e) => e.type === 'repo' && e.payload.action === 'integration_created');
    if (made?.type === 'repo') {
      if (!(await this.branchExists(repo, branch))) throw new Error(`the room's integration branch ${branch} is missing from ${repo}; it was not removed by Agent Rooms`);
      return { branch, baseCommit: made.payload.base_commit! };
    }
    if (await this.branchExists(repo, branch)) throw new Error(`${branch} already exists in ${repo}, but this room did not make it; the daemon only uses branches it creates`);
    const checked = await gitOk(this.git, repo, ['check-ref-format', '--branch', branch]);
    if (checked.trim() !== branch) throw new Error(`git normalised ${branch} to ${checked.trim()}`);
    const baseCommit = await this.resolveBase(repo, 'HEAD');
    // The name cannot start with '-' (isIntegrationBranchName), and the start point is a full commit id.
    await gitOk(this.git, repo, ['branch', '--no-track', branch, baseCommit]);
    const pin = this.pinOf(roomId)!;
    this.store.append({
      room_id: roomId,
      type: 'repo',
      ...COORDINATOR,
      causal_chain: causalChain.slice(-64),
      payload: { action: 'integration_created', repo: pin.repo, fingerprint: pin.fingerprint, config: pin.config, branch, base_commit: baseCommit },
    });
    return { branch, baseCommit };
  }

  /**
   * git for a room's repository (the integrator and Apply, M8). Every call
   * checks the pinned config first, as every other git call here does.
   * `cwd` must be an absolute path: the repository, one of this room's
   * worktrees, or a folder git lists as a worktree of the repository.
   */
  gitFor(roomId: string): RoomGit {
    const repo = this.rooms.get(roomId)?.repo;
    if (!repo) throw new Error(`room ${roomId} is not open; call openRoom first`);
    const run = async (args: readonly string[], cwd = repo) => {
      if (!path.isAbsolute(cwd)) throw new Error('git folder must be an absolute path');
      assertSafePath(cwd, 'git folder');
      await this.checkConfig(roomId, repo);
      return this.git(args, { cwd });
    };
    return {
      repo,
      run,
      ok: async (args, cwd) => {
        const r = await run(args, cwd);
        if (r.code !== 0) throw new GitError(args, r);
        return r.stdout;
      },
    };
  }

  /**
   * The integrator's worktree for a task: a fresh checkout of the room's
   * integration branch on `room/<room>/integrator/<task>`, where the task's
   * work is merged and checked (M8). An earlier one for the task is removed
   * first. It goes with the task's other worktrees when the task ends.
   */
  async createIntegrator(roomId: string, taskId: string, causalChain: string[] = []): Promise<Worktree> {
    const task = this.store.read.task(taskId);
    if (!task || task.roomId !== roomId) throw new Error(`task ${taskId} is not in room ${roomId}`);
    for (const row of this.store.read.worktrees({ roomId, taskId }).filter((w) => w.agent === INTEGRATOR && w.status !== 'removed')) {
      const report = emptyReport();
      await this.removeRecorded(row, 'replaced by a new review', causalChain, report);
      if (report.failed.length > 0) throw new Error(report.failed[0]!.error);
    }
    return this.make({ roomId, agent: INTEGRATOR, taskId, base: integrationBranchName(roomId), causalChain });
  }

  /**
   * Everything a task's worktree holds that its base does not: the agent's
   * commits, staged and unstaged changes and new files (not ignored ones), as
   * one binary-safe patch. Undefined when nothing changed. Stages in the
   * worktree's own index, which goes away with the worktree.
   */
  async workPatch(row: Worktree): Promise<{ patch: string; files: string[] } | undefined> {
    const dir = this.ownedPath(row);
    await this.checkConfig(row.roomId, row.repo);
    await stageWork(this.git, dir);
    const files = (await gitOk(this.git, dir, ['diff', '--cached', '--name-only', '-z', row.baseCommit, '--'])).split('\0').filter(Boolean);
    if (files.length === 0) return undefined;
    const patch = await gitOk(this.git, dir, ['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', row.baseCommit, '--']);
    return { patch, files };
  }

  /**
   * Commit a finished task's work on its own branch (the daemon as author,
   * hooks off as for every git call), for the integrator. Vendor state
   * (policy/paths.ts VENDOR_STATE_PATHS) is left out. Returns the commit,
   * or undefined when there was nothing to commit.
   */
  async commitWork(row: Worktree, message: string): Promise<string | undefined> {
    const dir = this.ownedPath(row);
    await this.checkConfig(row.roomId, row.repo);
    await stageWork(this.git, dir);
    const staged = await this.git(['diff', '--cached', '--quiet'], { cwd: dir });
    if (staged.code === 0) return undefined;
    await gitOk(this.git, dir, ['-c', `user.name=Agent Rooms (${row.agent})`, '-c', 'user.email=agent-rooms@localhost.invalid', '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '--quiet', '-m', message.slice(0, 2_000)]);
    return (await gitOk(this.git, dir, ['rev-parse', 'HEAD'])).trim();
  }

  /** Remove every agent's worktree and branch for a task. */
  async removeTask(roomId: string, taskId: string, reason: string, causalChain: string[] = []): Promise<CleanupReport> {
    const report = emptyReport();
    for (const row of this.store.read.worktrees({ roomId, taskId })) {
      if (row.status !== 'removed') await this.removeRecorded(row, reason, causalChain, report);
    }
    return report;
  }

  /**
   * Startup cleanup. Removes worktrees that never finished being created,
   * worktrees of cancelled tasks, and folders under the root that no live
   * record owns. Worktrees of a plan's cancelled tasks are left to the
   * dispatcher, which saves their work as a patch first. Worktrees of open,
   * done and failed tasks are kept, with any
   * uncommitted work in them. Never throws for one bad entry; it reports it.
   */
  async reconcile(): Promise<CleanupReport> {
    const report = emptyReport();
    const rows = this.store.read.worktrees();
    const live = new Set<string>();
    for (const row of rows) {
      if (row.status === 'removed') continue;
      const orphan =
        row.status === 'allocated'
          ? 'creation never finished'
          : this.store.read.task(row.taskId) === undefined
            ? 'a chat checkout from an earlier run'
            : this.store.read.task(row.taskId)?.status === 'cancelled' && !this.store.read.task(row.taskId)?.planId
              ? 'its task was cancelled'
              : undefined;
      if (orphan) await this.removeRecorded(row, `orphan: ${orphan}`, [], report);
      else live.add(row.path);
    }

    for (const dir of this.leafDirs(report)) {
      if (live.has(dir)) continue;
      try {
        removeOwnedDir(dir);
        // If git still lists it, clear that record too.
        const row = rows.find((r) => r.path === dir);
        if (row && fs.existsSync(row.repo) && (await this.isRegistered(row.repo, dir))) {
          await gitOk(this.git, row.repo, ['worktree', 'remove', '--force', '--', dir]);
        }
        this.removeEmptyParents(dir);
        report.removed.push({ path: dir, reason: 'orphan: no live record owns this folder' });
      } catch (err) {
        report.failed.push({ path: dir, error: message(err) });
      }
    }
    return report;
  }

  private async removeRecorded(row: Worktree, reason: string, causalChain: string[], report: CleanupReport) {
    try {
      await this.teardown(row);
      this.record('removed', row, causalChain, reason);
      report.removed.push({ path: row.path, branch: row.branch, reason });
    } catch (err) {
      report.failed.push({ path: row.path, error: message(err) });
    }
  }

  /** Delete the worktree folder, git's record of it, and its branch. */
  private async teardown(wt: Worktree): Promise<void> {
    const dir = this.ownedPath(wt);
    if (this.rooms.has(wt.roomId)) await this.checkConfig(wt.roomId, wt.repo);
    if (!fs.existsSync(wt.repo)) {
      // The repository is gone, and its branch with it.
      removeOwnedDir(dir);
      this.removeEmptyParents(dir);
      return;
    }
    const entry = (await this.listWorktrees(wt.repo)).find((e) => e.path === dir);
    if (entry?.locked) throw new Error(`git has ${dir} locked; unlock it to let the daemon remove it`);
    removeOwnedDir(dir);
    // With the folder gone, this only clears git's record of it.
    if (entry) await gitOk(this.git, wt.repo, ['worktree', 'remove', '--force', '--', dir]);
    if (await this.branchExists(wt.repo, wt.branch)) {
      await gitOk(this.git, wt.repo, ['branch', '-D', '--', wt.branch]);
    }
    this.removeEmptyParents(dir);
  }

  /** The record's path, only if it is exactly where this daemon puts that worktree, under real folders. */
  private ownedPath(wt: Worktree): string {
    if (!isDaemonBranchName(wt.branch)) throw new Error(`refusing to touch branch ${wt.branch}`);
    const expected = path.join(this.root, wt.roomId, wt.agent, wt.taskId);
    if (wt.path !== expected) throw new Error(`${wt.path} is not where the daemon keeps this worktree (${expected})`);
    for (const parent of [path.join(this.root, wt.roomId), path.join(this.root, wt.roomId, wt.agent)]) {
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error(`${parent} is not a folder; leaving it alone`);
    }
    return expected;
  }

  private removeEmptyParents(dir: string): void {
    const agentDir = path.dirname(dir);
    removeIfEmpty(agentDir);
    removeIfEmpty(path.dirname(agentDir));
  }

  /** Every <room>/<agent>/<task> folder under the root. Anything else there is reported and left alone. */
  private leafDirs(report: CleanupReport): string[] {
    const leaves: string[] = [];
    const children = (dir: string, shape: RegExp, what: string): string[] => {
      const out: string[] = [];
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        if (shape.test(name) && isPlainDir(p)) out.push(p);
        else report.skipped.push({ path: p, reason: `not a ${what} folder` });
      }
      return out;
    };
    for (const room of children(this.root, UUID_RE, 'room')) {
      for (const agent of children(room, AGENT_ID_RE, 'agent')) leaves.push(...children(agent, UUID_RE, 'task'));
    }
    return leaves;
  }

  /**
   * Worktree-relative paths changed since the worktree's base commit:
   * committed, staged, unstaged, untracked and git-ignored (whole ignored
   * folders listed once). Undefined for a folder that is not one of this
   * room's worktrees. Checks the room's pinned git config first, like every
   * other git call here, and lists names only (no external diff, no textconv).
   */
  async changedPaths(roomId: string, worktree: string): Promise<string[] | undefined> {
    const created = this.store
      .events(roomId)
      .find((e) => e.type === 'worktree' && e.payload.action === 'created' && fs.existsSync(e.payload.path) && fs.realpathSync(e.payload.path) === worktree);
    if (created?.type !== 'worktree') return undefined;
    await this.checkConfig(roomId, created.payload.repo);
    const run = (args: string[]) => gitOk(this.git, worktree, args);
    const split = (out: string) => out.split('\0').filter((p) => p !== '');
    const [diff, untracked, ignored] = await Promise.all([
      run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', created.payload.base_commit, '--']),
      run(['ls-files', '-z', '--others', '--exclude-standard']),
      // A .gitignore must not hide a change.
      run(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']),
    ]);
    return [...new Set([...split(diff), ...split(untracked), ...split(ignored).map((p) => p.replace(/\/$/, ''))])];
  }

  /** Refuse the app's own folders, home folders and system folders as a room's repository (repo-folder.ts). */
  private checkRepoFolder(dir: string): void {
    if (!path.isAbsolute(dir)) throw new Error('repo must be an absolute path');
    const protectedDirs = [fs.existsSync(this.dataDir) ? fs.realpathSync(this.dataDir) : this.dataDir, this.root];
    const problem = repoFolderProblem(fs.realpathSync(dir), { protectedDirs, home: fs.realpathSync(os.homedir()) });
    if (problem) throw new Error(problem);
  }

  private async repoRoot(repo: string): Promise<string> {
    if (!path.isAbsolute(repo)) throw new Error('repo must be an absolute path');
    const real = fs.realpathSync(repo);
    assertSafePath(real, 'repository path');
    let top: string;
    try {
      top = fs.realpathSync((await gitOk(this.git, real, ['rev-parse', '--show-toplevel'])).trim());
    } catch (err) {
      if (err instanceof GitError) throw new Error(`${real} is not in a git repository. Pick a folder with a git repository (run git init there first).`);
      throw err;
    }
    assertSafePath(top, 'repository path');
    return top;
  }

  /** The repository's local config, included files expanded: a fingerprint of the raw listing and a scrubbed copy. */
  private async readConfig(repo: string): Promise<RepoConfig> {
    const args = ['config', '--local', '--includes', '--null', '--list'];
    const result = await this.git(args, { cwd: repo });
    // Exit 1 means no local entries at all.
    if (result.code !== 0 && result.code !== 1) throw new GitError(args, result);
    const lines = result.stdout
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const nl = entry.indexOf('\n');
        return nl < 0 ? entry : `${entry.slice(0, nl)}=${entry.slice(nl + 1).replace(/\n/g, '\\n')}`;
      });
    const listing = scrubDeep({ config: lines.join('\n').slice(0, 32_000) }).config;
    return { fingerprint: createHash('sha256').update(result.stdout).digest('hex'), listing };
  }

  /** The room's latest pin, from the log. */
  private pinOf(roomId: string): RepoPayload | undefined {
    const pins = this.store.events(roomId).filter((e) => e.type === 'repo');
    const last = pins.at(-1);
    return last?.type === 'repo' ? last.payload : undefined;
  }

  private recordPin(action: 'pinned' | 'repinned', roomId: string, repo: string, config: RepoConfig, causalChain: string[], settings?: RoomSettings) {
    this.store.append({
      room_id: roomId,
      type: 'repo',
      ...COORDINATOR,
      causal_chain: causalChain,
      payload: { action, repo, fingerprint: config.fingerprint, config: config.listing, ...(settings ? { room: settings } : {}) },
    });
  }

  private async checkConfig(roomId: string, repo: string): Promise<void> {
    const open = this.rooms.get(roomId);
    if (!open || open.repo !== repo) throw new Error(`room ${roomId} is not open on ${repo}`);
    const current = await this.readConfig(repo);
    if (current.fingerprint !== open.fingerprint) {
      throw new RepoConfigChangedError(repo, configDiff(this.pinOf(roomId)?.config ?? '', current.listing));
    }
  }

  private async resolveBase(repo: string, base: string): Promise<string> {
    if (!BASE_RE.test(base) && !isDaemonBranchName(base) && !isIntegrationBranchName(base)) {
      throw new Error('base must be HEAD, a commit id, a daemon branch or an integration branch');
    }
    const result = await this.git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`], {
      cwd: repo,
    });
    const sha = result.stdout.trim();
    if (result.code !== 0 || !COMMIT_RE.test(sha)) throw new Error(`${base} is not a commit in ${repo}`);
    return sha;
  }

  private async branchExists(repo: string, branch: string): Promise<boolean> {
    const args = ['show-ref', '--verify', '--quiet', '--', `refs/heads/${branch}`];
    const result = await this.git(args, { cwd: repo });
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    throw new GitError(args, result);
  }

  private async listWorktrees(repo: string): Promise<Array<{ path: string; locked: boolean }>> {
    const out = await gitOk(this.git, repo, ['worktree', 'list', '--porcelain', '-z']);
    const entries: Array<{ path: string; locked: boolean }> = [];
    for (const field of out.split('\0')) {
      if (field.startsWith('worktree ')) entries.push({ path: field.slice('worktree '.length), locked: false });
      else if ((field === 'locked' || field.startsWith('locked ')) && entries.length > 0) entries.at(-1)!.locked = true;
    }
    return entries;
  }

  private async isRegistered(repo: string, dir: string): Promise<boolean> {
    return (await this.listWorktrees(repo)).some((e) => e.path === dir);
  }

  private record(action: 'allocated' | 'created' | 'removed', wt: Worktree, causalChain: string[], reason?: string) {
    return this.store.append({
      room_id: wt.roomId,
      type: 'worktree',
      ...COORDINATOR,
      causal_chain: causalChain,
      payload: {
        action,
        task_id: wt.taskId,
        agent: wt.agent,
        branch: wt.branch,
        path: wt.path,
        repo: wt.repo,
        base_commit: wt.baseCommit,
        ...(reason ? { reason: reason.slice(0, 1024) } : {}),
      },
    }).event as StoredEvent;
  }
}
