/**
 * The git side of the integrator (M8): the candidate merge of a task's
 * branch onto the room's integration branch, made in the integrator's own
 * worktree, and moving the integration branch to exactly that commit once
 * the owner approves.
 *
 * - The merge is a normal merge commit (`--no-ff`, the daemon as author, no
 *   hooks). Nothing is rebased, so the agent's own commit is never rewritten.
 * - A conflict aborts the merge and is reported with the conflicted files.
 * - Vendor state (policy/paths.ts VENDOR_STATE_PATHS) is taken out of the
 *   merge before it is committed.
 * - The integration branch only ever moves forward, with `git update-ref`
 *   given the commit it must still be at, so a branch that moved since the
 *   review is never overwritten. No checkout of the owner's is touched: the
 *   integration branch is not checked out anywhere.
 *
 * Every call goes through RoomGit, which checks the room's pinned git config
 * first. Diffs use --no-ext-diff and --no-textconv: no configured program runs.
 */

import { isIntegrationBranchName, isDaemonBranchName } from '@agent-rooms/protocol';
import { isVendorStatePath } from '../policy/paths.js';
import { GitError } from './git.js';
import type { RoomGit } from './manager.js';

export type FileChange = 'added' | 'modified' | 'deleted' | 'other';

export interface CandidateMerge {
  integrationCommit: string;
  taskCommit: string;
  /** The candidate merge commit. Equal to integrationCommit when the task changed nothing. Absent on a conflict. */
  mergeCommit?: string;
  conflicts?: string[];
  files: Array<{ path: string; change: FileChange }>;
  /** Vendor state left out of the merge. */
  vendorState: string[];
}

const IDENTITY = ['-c', 'user.name=Agent Rooms', '-c', 'user.email=agent-rooms@localhost.invalid', '-c', 'commit.gpgSign=false'];
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NO_PROGRAMS = ['--no-ext-diff', '--no-textconv', '--no-renames'];

const split0 = (out: string) => out.split('\0').filter((p) => p !== '');

/** A commit id for a daemon branch or an integration branch. */
export async function branchCommit(git: RoomGit, branch: string): Promise<string> {
  if (!isDaemonBranchName(branch) && !isIntegrationBranchName(branch)) throw new Error(`refusing branch ${branch}`);
  const sha = (await git.ok(['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`])).trim();
  if (!COMMIT_RE.test(sha)) throw new Error(`${branch} is not a commit`);
  return sha;
}

/** Whether `ancestor` is reachable from `descendant` (equal counts). */
export async function isAncestor(git: RoomGit, ancestor: string, descendant: string): Promise<boolean> {
  const r = await git.run(['merge-base', '--is-ancestor', ancestor, descendant]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new GitError(['merge-base'], r);
}

export async function commitExists(git: RoomGit, sha: string): Promise<boolean> {
  if (!COMMIT_RE.test(sha)) return false;
  return (await git.run(['cat-file', '-e', `${sha}^{commit}`])).code === 0;
}

/** `git diff --name-status -z` between two commits, as paths and changes. */
export async function changedFiles(git: RoomGit, from: string, to: string): Promise<Array<{ path: string; change: FileChange }>> {
  const fields = split0(await git.ok(['diff', ...NO_PROGRAMS, '--name-status', '-z', from, to, '--']));
  const out: Array<{ path: string; change: FileChange }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i]![0];
    out.push({ path: fields[i + 1]!, change: status === 'A' ? 'added' : status === 'M' ? 'modified' : status === 'D' ? 'deleted' : 'other' });
  }
  return out;
}

/** A file's text at a commit, or undefined when it is not there (or larger than `max` bytes). */
export async function fileAt(git: RoomGit, commit: string, file: string, max = 2 * 1024 * 1024): Promise<string | undefined> {
  if (!COMMIT_RE.test(commit)) throw new Error('not a commit id');
  const size = await git.run(['cat-file', '-s', `${commit}:${file}`]);
  if (size.code !== 0 || Number(size.stdout.trim()) > max) return undefined;
  const r = await git.run(['cat-file', 'blob', `${commit}:${file}`]);
  return r.code === 0 ? r.stdout : undefined;
}

/**
 * Merge `taskBranch` into the integrator worktree `dir` (a checkout of the
 * integration branch at `integrationCommit`) and commit the result there.
 */
export async function makeCandidateMerge(git: RoomGit, dir: string, input: { integrationCommit: string; taskBranch: string; message: string }): Promise<CandidateMerge> {
  const { integrationCommit } = input;
  const head = (await git.ok(['rev-parse', 'HEAD'], dir)).trim();
  if (head !== integrationCommit) throw new Error('the integrator worktree is not at the integration commit');
  const taskCommit = await branchCommit(git, input.taskBranch);
  if (await isAncestor(git, taskCommit, integrationCommit)) {
    return { integrationCommit, taskCommit, mergeCommit: integrationCommit, files: [], vendorState: [] };
  }
  const merged = await git.run(['merge', '--no-ff', '--no-commit', '--no-edit', '--quiet', taskCommit], dir);
  if (merged.code !== 0) {
    const conflicts = split0((await git.run(['diff', '--name-only', '--diff-filter=U', '-z'], dir)).stdout);
    await git.run(['merge', '--abort'], dir);
    if (conflicts.length === 0) throw new GitError(['merge'], merged);
    return { integrationCommit, taskCommit, conflicts, files: [], vendorState: [] };
  }
  // Vendor state never merges: put back what the integration branch had, or drop it.
  const staged = split0(await git.ok(['diff', '--cached', ...NO_PROGRAMS, '--name-only', '-z', integrationCommit, '--'], dir));
  const vendorState = staged.filter(isVendorStatePath);
  for (const p of vendorState) {
    const before = await git.run(['cat-file', '-e', `${integrationCommit}:${p}`]);
    if (before.code === 0) await git.ok(['checkout', integrationCommit, '--', p], dir);
    else await git.ok(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', p], dir);
  }
  await git.ok([...IDENTITY, 'commit', '--no-verify', '--quiet', '--allow-empty', '-m', input.message.slice(0, 2_000)], dir);
  const mergeCommit = (await git.ok(['rev-parse', 'HEAD'], dir)).trim();
  return { integrationCommit, taskCommit, mergeCommit, files: await changedFiles(git, integrationCommit, mergeCommit), vendorState };
}

/**
 * Move the integration branch from `from` to `to`, only forward, and only if
 * it is still at `from` (update-ref compares and swaps).
 */
export async function moveIntegration(git: RoomGit, branch: string, from: string, to: string): Promise<void> {
  if (!isIntegrationBranchName(branch)) throw new Error(`refusing branch ${branch}`);
  if (!COMMIT_RE.test(from) || !COMMIT_RE.test(to)) throw new Error('not a commit id');
  if (!(await isAncestor(git, from, to))) throw new Error('the merge does not build on the integration branch');
  await git.ok(['update-ref', '-m', 'Agent Rooms: merge approved by the owner', `refs/heads/${branch}`, to, from]);
}

export interface DiffPart {
  path: string;
  change: FileChange;
  patch: string;
  binary: boolean;
  truncated: boolean;
}

const MAX_FILE_PATCH = 400_000;
const MAX_TOTAL = 4_000_000;

/** The unified diff between two commits, one part per file, cut to fit. */
export async function diffParts(git: RoomGit, from: string, to: string): Promise<{ parts: DiffPart[]; truncated: boolean }> {
  const files = await changedFiles(git, from, to);
  if (files.length === 0) return { parts: [], truncated: false };
  let text: string;
  try {
    text = await git.ok(['diff', '--no-color', ...NO_PROGRAMS, '--src-prefix=a/', '--dst-prefix=b/', from, to, '--']);
  } catch {
    // Too large for one call: list the files only.
    return { parts: files.map((f) => ({ ...f, patch: '', binary: false, truncated: true })), truncated: true };
  }
  const chunks = text.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '));
  // git lists files in the same order for --name-status and the patch.
  const aligned = chunks.length === files.length;
  let total = 0;
  let truncated = false;
  const parts = files.map((f, i): DiffPart => {
    const chunk = aligned ? chunks[i]! : '';
    const binary = /^Binary files .* differ$/m.test(chunk.split('\n').slice(0, 6).join('\n'));
    let patch = chunk;
    let cut = !aligned;
    if (patch.length > MAX_FILE_PATCH || total + patch.length > MAX_TOTAL) {
      patch = total < MAX_TOTAL ? patch.slice(0, Math.min(MAX_FILE_PATCH, MAX_TOTAL - total)) : '';
      cut = true;
    }
    total += patch.length;
    if (cut) truncated = true;
    return { ...f, patch, binary, truncated: cut };
  });
  return { parts, truncated };
}
