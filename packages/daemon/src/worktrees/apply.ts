/**
 * "Apply to my branch" (M8): bring the room's integration branch into one of
 * the owner's branches, or a new one, only with the owner's approval.
 *
 * - Only when the owner's working folder is clean (no uncommitted or
 *   untracked files, no merge or rebase in progress), and the folder that has
 *   the branch checked out, if another, is clean too.
 * - A fast-forward when the branch has nothing the room's work lacks;
 *   otherwise a normal merge commit, made with `git merge-tree` and
 *   `git commit-tree` without touching any checkout. If the two conflict,
 *   nothing is done and the conflicted files are named.
 * - Never forced, never rewriting the owner's history: a branch not checked
 *   out moves with `git update-ref` given the commit it must still be at; a
 *   checked-out branch moves with `git merge --ff-only` in its own folder
 *   (which refuses rather than touch a local change). Uncommitted changes and
 *   the stash are never touched. No push.
 * - Undo resets the branch to where it was before, only while the branch is
 *   still exactly where the apply left it (nothing added on top since).
 *
 * The plan shown on the card is checked again at the moment of applying: if
 * the branch or the room's work moved in between, nothing is done.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isOwnerBranchName } from '@agent-rooms/protocol';
import { changedFiles, isAncestor } from './merge.js';
import type { RoomGit } from './manager.js';

export type ApplyMode = 'new' | 'fast_forward' | 'merge';

export interface ApplyPlan {
  branch: string;
  create: boolean;
  mode: ApplyMode;
  /** Where the branch is now (absent for a new branch). */
  before?: string;
  /** The integration branch's commit being applied. */
  target: string;
  /** The plan's starting commit (where the integration branch began). */
  base: string;
  /** mode merge: the merged tree, from git merge-tree. */
  tree?: string;
  /** The folder the branch is checked out in, if any. */
  checkedOutAt?: string;
  commits: string[];
  commitCount: number;
  files: string[];
  fileCount: number;
}

export class ApplyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApplyRefused';
  }
}

const IDENTITY = ['-c', 'user.name=Agent Rooms', '-c', 'user.email=agent-rooms@localhost.invalid'];
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const split0 = (out: string) => out.split('\0').filter((p) => p !== '');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The owner's worktrees as git lists them: folder and checked-out branch. The first is the main folder. */
export async function ownerWorktrees(git: RoomGit): Promise<Array<{ path: string; branch?: string }>> {
  const out: Array<{ path: string; branch?: string }> = [];
  for (const field of split0(await git.ok(['worktree', 'list', '--porcelain', '-z']))) {
    if (field.startsWith('worktree ')) out.push({ path: field.slice('worktree '.length) });
    else if (field.startsWith('branch refs/heads/') && out.length > 0) out.at(-1)!.branch = field.slice('branch refs/heads/'.length);
  }
  return out;
}

/** Why a folder is not clean, or undefined. Untracked files count; ignored ones do not. */
export async function folderProblem(git: RoomGit, dir: string): Promise<string | undefined> {
  const status = split0(await git.ok(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal'], dir));
  if (status.length > 0) return `${dir} has uncommitted changes (${plural(status.length, 'file', 'files')}). Commit or stash them yourself first; Agent Rooms never touches them.`;
  for (const [marker, what] of [
    ['MERGE_HEAD', 'a merge'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
  ] as const) {
    const p = (await git.ok(['rev-parse', '--git-path', marker], dir)).trim();
    if (fs.existsSync(path.resolve(dir, p))) return `${dir} has ${what} in progress. Finish or abort it first.`;
  }
  return undefined;
}

async function branchTip(git: RoomGit, branch: string): Promise<string | undefined> {
  const r = await git.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`]);
  const sha = r.stdout.trim();
  return r.code === 0 && COMMIT_RE.test(sha) ? sha : undefined;
}

async function checkBranchName(git: RoomGit, branch: string): Promise<void> {
  if (!isOwnerBranchName(branch)) throw new ApplyRefused(`"${branch.slice(0, 80)}" is not a branch name Agent Rooms will write to (plain letters, digits, ".", "_", "-" and "/", and not a room/ branch).`);
  const checked = await git.run(['check-ref-format', '--branch', branch]);
  if (checked.code !== 0 || checked.stdout.trim() !== branch) throw new ApplyRefused(`git does not accept "${branch}" as a branch name.`);
}

/**
 * What applying the integration branch (at `target`, made from `base`) to
 * `branch` would do. Throws ApplyRefused, with the reason in plain words,
 * whenever it cannot be done cleanly.
 */
export async function planApply(git: RoomGit, input: { branch: string; create: boolean; target: string; base: string }): Promise<ApplyPlan> {
  const { branch, create, target, base } = input;
  await checkBranchName(git, branch);
  if (target === base) throw new ApplyRefused('Nothing has been merged into the room\'s integration branch yet, so there is nothing to apply.');
  const trees = await ownerWorktrees(git);
  const main = trees[0];
  if (!main) throw new ApplyRefused('git lists no working folder for this repository.');
  const mainProblem = await folderProblem(git, main.path);
  if (mainProblem) throw new ApplyRefused(mainProblem);
  const tip = await branchTip(git, branch);
  const listCommits = async (range: string) => {
    const lines = (await git.ok(['log', '--format=%h %s', '--no-color', range, '--'])).split('\n').filter(Boolean);
    return { commits: lines.slice(0, 20), commitCount: lines.length };
  };
  const listFiles = async (from: string) => {
    const files = await changedFiles(git, from, target);
    return { files: files.slice(0, 50).map((f) => `${f.change} ${f.path}`), fileCount: files.length };
  };
  if (create) {
    if (tip) throw new ApplyRefused(`A branch named ${branch} already exists. Pick it from the list, or choose another name.`);
    return { branch, create, mode: 'new', target, base, ...(await listCommits(`${base}..${target}`)), ...(await listFiles(base)) };
  }
  if (!tip) throw new ApplyRefused(`There is no branch named ${branch}.`);
  const holder = trees.find((t) => t.branch === branch);
  if (holder && holder.path !== main.path) {
    const problem = await folderProblem(git, holder.path);
    if (problem) throw new ApplyRefused(`${branch} is checked out in another folder. ${problem}`);
  }
  if (await isAncestor(git, target, tip)) throw new ApplyRefused(`${branch} already has all of the room's work. Nothing to do.`);
  const common = { branch, create, before: tip, target, base, ...(holder ? { checkedOutAt: holder.path } : {}) };
  if (await isAncestor(git, tip, target)) {
    return { ...common, mode: 'fast_forward', ...(await listCommits(`${tip}..${target}`)), ...(await listFiles(tip)) };
  }
  const merged = await git.run(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', tip, target]);
  const fields = merged.stdout.split('\0');
  if (merged.code === 1) {
    const conflicted = fields.slice(1).filter(Boolean);
    throw new ApplyRefused(
      `${branch} has changes that conflict with the room's work${conflicted.length > 0 ? ` in ${conflicted.slice(0, 10).join(', ')}${conflicted.length > 10 ? ` and ${conflicted.length - 10} more` : ''}` : ''}. Nothing was changed. You can merge it by hand, or apply to a new branch.`,
    );
  }
  if (merged.code !== 0 || !COMMIT_RE.test(fields[0] ?? '')) throw new ApplyRefused(`git could not work out the merge: ${merged.stderr.trim().slice(0, 300)}`);
  return { ...common, mode: 'merge', tree: fields[0]!, ...(await listCommits(`${tip}..${target}`)), ...(await listFiles(tip)) };
}

/** Apply a plan the owner approved. Checks it again first; if anything moved, nothing is done. Returns the branch's new commit. */
export async function applyPlan(git: RoomGit, approved: ApplyPlan, message: string): Promise<string> {
  const now = await planApply(git, { branch: approved.branch, create: approved.create, target: approved.target, base: approved.base }).catch((err: Error) => {
    throw new ApplyRefused(`${err.message} Nothing was changed.`);
  });
  if (now.mode !== approved.mode || now.before !== approved.before || now.checkedOutAt !== approved.checkedOutAt || now.tree !== approved.tree) {
    throw new ApplyRefused(`${approved.branch} or the room's work changed after you approved, so nothing was done. Ask again to see what it would do now.`);
  }
  const ref = `refs/heads/${approved.branch}`;
  let after = approved.target;
  if (approved.mode === 'merge') {
    after = (await git.ok([...IDENTITY, 'commit-tree', approved.tree!, '-p', approved.before!, '-p', approved.target, '-m', message.slice(0, 2_000)])).trim();
    if (!COMMIT_RE.test(after)) throw new Error('git did not make the merge commit');
  }
  if (approved.mode === 'new') {
    await git.ok(['update-ref', '-m', 'Agent Rooms: apply approved by the owner', ref, after, '0'.repeat(after.length)]);
  } else if (approved.checkedOutAt) {
    // The branch is checked out: move it with its folder, fast-forward only (git refuses rather than touch a local change).
    const head = (await git.ok(['symbolic-ref', '-q', 'HEAD'], approved.checkedOutAt)).trim();
    if (head !== ref) throw new ApplyRefused(`${approved.checkedOutAt} is no longer on ${approved.branch}. Nothing was changed.`);
    await git.ok(['merge', '--ff-only', '--quiet', after], approved.checkedOutAt);
  } else {
    await git.ok(['update-ref', '-m', 'Agent Rooms: apply approved by the owner', ref, after, approved.before!]);
  }
  return after;
}

export interface AppliedRecord {
  branch: string;
  mode: ApplyMode;
  before?: string;
  after: string;
}

/** Why an apply cannot be undone now, or undefined. */
export async function undoProblem(git: RoomGit, applied: AppliedRecord): Promise<string | undefined> {
  const tip = await branchTip(git, applied.branch);
  if (!tip) return `${applied.branch} no longer exists.`;
  if (tip !== applied.after) return `${applied.branch} has moved since (new commits were added, or it was changed by hand), so Undo is off: nothing of yours will be lost.`;
  const holder = (await ownerWorktrees(git)).find((t) => t.branch === applied.branch);
  if (holder) {
    if (applied.mode === 'new') return `${applied.branch} is checked out in ${holder.path}. Switch that folder to another branch first.`;
    const problem = await folderProblem(git, holder.path);
    if (problem) return problem;
  }
  return undefined;
}

/** Undo an apply: the branch goes back to where it was (a new branch is deleted). Checked again first. */
export async function undoApply(git: RoomGit, applied: AppliedRecord): Promise<void> {
  const problem = await undoProblem(git, applied);
  if (problem) throw new ApplyRefused(`${problem} Nothing was changed.`);
  const ref = `refs/heads/${applied.branch}`;
  const holder = (await ownerWorktrees(git)).find((t) => t.branch === applied.branch);
  if (applied.mode === 'new') {
    await git.ok(['update-ref', '-m', 'Agent Rooms: undo approved by the owner', '-d', ref, applied.after]);
  } else if (holder) {
    // Checked out and clean: --keep refuses rather than lose a local change.
    await git.ok(['reset', '--keep', '--quiet', applied.before!], holder.path);
  } else {
    await git.ok(['update-ref', '-m', 'Agent Rooms: undo approved by the owner', ref, applied.before!, applied.after]);
  }
}

/** The owner's own branches (never the daemon's room/ branches), with where each is checked out. */
export async function ownerBranches(git: RoomGit): Promise<{ branches: Array<{ name: string; commit: string; current: boolean; checkedOutAt?: string }>; checkout: { branch?: string; clean: boolean; problem?: string } }> {
  const trees = await ownerWorktrees(git);
  const main = trees[0];
  const lines = (await git.ok(['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads'])).split('\n').filter(Boolean);
  const branches = lines
    .map((l) => l.split('\0') as [string, string])
    .filter(([name]) => isOwnerBranchName(name))
    .map(([name, commit]) => {
      const holder = trees.find((t) => t.branch === name);
      const current = holder !== undefined && holder.path === main?.path;
      return { name, commit, current, ...(holder && !current ? { checkedOutAt: holder.path } : {}) };
    });
  const problem = main ? await folderProblem(git, main.path) : 'git lists no working folder for this repository.';
  return { branches, checkout: { ...(main?.branch ? { branch: main.branch } : {}), clean: !problem, ...(problem ? { problem } : {}) } };
}
