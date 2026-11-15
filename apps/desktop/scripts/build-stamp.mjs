/* global process */
/**
 * The build stamp: which code a build came from. The commit, plus, when the
 * working tree has uncommitted changes, a short hash of them (tracked diffs
 * and untracked files' contents), so two builds of different uncommitted code
 * never share a stamp. The staging script writes it next to the staged
 * daemon; electron-vite bakes it into the main process and the page. At
 * startup the app compares them and asks for a rebuild when they differ.
 *
 * Every git command is execFileSync with an argument array (rule 7).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const git = (root, args, input) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(input !== undefined ? { input } : {}) });

/**
 * The stamp for the repository containing `dir`, for example `59ec767a1b2c`
 * or `59ec767a1b2c+3f9a01c2`. Always computed at the repository's top folder
 * (untracked files are listed relative to the folder git runs in), so any
 * folder inside the repository gives the same stamp.
 */
export function buildStamp(dir) {
  if (process.env.AR_BUILD_STAMP) return process.env.AR_BUILD_STAMP;
  const root = git(dir, ['rev-parse', '--show-toplevel']).trim();
  const commit = git(root, ['rev-parse', '--short=12', 'HEAD']).trim();
  const diff = git(root, ['diff', 'HEAD', '--binary']);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  if (diff === '' && untracked.length === 0) return commit;
  const hash = createHash('sha256').update(diff);
  if (untracked.length > 0) {
    // Names and contents (by git's own object hash) of every untracked file.
    const ids = git(root, ['hash-object', '--stdin-paths'], untracked.join('\n')).trim().split('\n');
    untracked.forEach((name, i) => hash.update(`\0${name}\0${ids[i]}`));
  }
  return `${commit}+${hash.digest('hex').slice(0, 8)}`;
}
