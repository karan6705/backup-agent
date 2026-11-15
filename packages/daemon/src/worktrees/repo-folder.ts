/**
 * Which folders may become a room's repository. The owner picks a folder; the
 * daemon refuses one that is:
 * - not inside a git repository (checked by git itself, in openRoom);
 * - the app's own data folder or the worktrees folder, or inside either, or
 *   containing either (agents would then see the app's data);
 * - a home folder itself, or the top of the disk or a system folder (or
 *   inside one), where a "repository" is almost certainly a mistake and an
 *   agent would be given far too much.
 *
 * Paths are compared after resolving symlinks (macOS /tmp is /private/tmp).
 * Temporary folders (/private/var/folders, /private/tmp below the top) stay
 * allowed: tests and scratch repositories live there.
 */

import * as os from 'node:os';
import * as path from 'node:path';

/** Folders refused, and everything inside them. */
const SYSTEM_TREES = ['/System', '/Library', '/bin', '/sbin', '/usr', '/etc', '/private/etc', '/dev', '/cores', '/Applications', '/opt'];
/** Folders refused themselves, though a project inside them is fine. */
const SYSTEM_TOPS = ['/', '/Users', '/Volumes', '/private', '/var', '/private/var', '/tmp', '/private/tmp', '/home'];

const inside = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export interface RepoFolderContext {
  /** The app's data folder and the worktrees folder, already resolved. */
  protectedDirs: string[];
  /** The owner's home folder, resolved. Default: os.homedir(). */
  home?: string;
}

/** Why `dir` (an absolute, resolved path) cannot be a room's repository, or undefined when it can. */
export function repoFolderProblem(dir: string, ctx: RepoFolderContext): string | undefined {
  const home = ctx.home ?? os.homedir();
  // The owner's home, or anyone's (/Users/<name>).
  if (dir === home || path.dirname(dir) === '/Users') {
    return `${dir} is a home folder. Pick a project folder inside it.`;
  }
  if (inside(path.join(home, 'Library'), dir)) return `${dir} is inside your Library folder. Pick a project folder instead.`;
  if (SYSTEM_TOPS.includes(dir)) return `${dir} is a system folder. Pick a project folder instead.`;
  const tree = SYSTEM_TREES.find((t) => inside(t, dir));
  if (tree) return `${dir} is inside the system folder ${tree}. Pick a project folder instead.`;
  // The app's own folders come after: a project containing them is refused too.
  for (const p of ctx.protectedDirs) {
    if (inside(p, dir)) return `${dir} is inside the Agent Rooms folder ${p}. Pick a project folder instead.`;
    if (inside(dir, p)) return `${dir} contains the Agent Rooms folder ${p}. Pick a project folder instead.`;
  }
  return undefined;
}
