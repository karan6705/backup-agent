/**
 * The one way the daemon runs git (rule 7).
 *
 * - `execFile` with an argument array and no shell. Nothing is ever joined
 *   into a command line.
 * - Every argument is refused if it holds a control character, a non-ASCII
 *   space, `;`, `|`, `$` or a backtick. Callers put `--` before path
 *   arguments and `--end-of-options` before revisions, so no value can be
 *   read as an option.
 * - Hooks and fsmonitor are switched off for these calls, so creating or
 *   removing a worktree never runs code from the repository.
 * - The child gets a clean environment: only the variables git needs to find
 *   itself, the user's home and a temp folder. No `GIT_*` variable we did not
 *   set (one could point git at another repository or inject config), no
 *   system config, no credential prompts, and never an agent's API key.
 *
 * - No push, ever, in Stage A: `push` and `send-pack` are refused here, so
 *   nothing the daemon does can send commits anywhere. Pushing stays a
 *   thing the owner does by hand.
 *
 * This is the only file in the daemon that imports child_process;
 * git.test.ts fails if another one does.
 */

import { execFile } from 'node:child_process';
import * as os from 'node:os';
import { assertSafePath } from '@agent-rooms/protocol';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `git <args>` in `cwd`. Resolves with any exit code; rejects only when git cannot run or times out. */
export type GitRunner = (args: readonly string[], options: { cwd: string }) => Promise<GitResult>;

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly result: GitResult,
  ) {
    super(`git ${args[0] ?? ''} exited ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`);
    this.name = 'GitError';
  }
}

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const SAFETY_CONFIG = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false'];

/** Variables copied from the daemon's environment. Everything else, API keys included, stays behind. */
const PASSED_THROUGH = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  // Windows: where git finds the system, the user profile and temp.
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
]);

export function gitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (PASSED_THROUGH.has(key) || key.startsWith('LC_'))) env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/** Subcommands the daemon never runs: nothing it does sends commits anywhere. */
const REFUSED_SUBCOMMANDS = new Set(['push', 'send-pack']);

/** Global options allowed before the subcommand, besides `-c key=value`. */
const GLOBAL_FLAGS = new Set(['--no-optional-locks']);

/** The subcommand of a git argument list: the first argument after any `-c key=value` pairs and allowed global flags. */
export function gitSubcommand(args: readonly string[]): string | undefined {
  let i = 0;
  while (args[i] === '-c' || GLOBAL_FLAGS.has(args[i] ?? '')) i += args[i] === '-c' ? 2 : 1;
  return args[i];
}

export function createGit(binary = 'git'): GitRunner {
  return async (args, { cwd }) => {
    args.forEach((arg, i) => assertSafePath(arg, `git argument ${i}`));
    const sub = gitSubcommand(args);
    if (sub === undefined || sub.startsWith('-') || REFUSED_SUBCOMMANDS.has(sub)) throw new Error(`refusing git ${String(sub)}: the daemon never pushes (Stage A)`);
    return new Promise((resolve, reject) => {
      execFile(
        binary,
        [...SAFETY_CONFIG, ...args],
        { cwd, env: gitEnv(), shell: false, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr });
          const { code, killed } = err as { code?: unknown; killed?: boolean };
          if (typeof code === 'number' && !killed) return resolve({ code, stdout, stderr });
          reject(err);
        },
      );
    });
  };
}

/** Run git and throw GitError unless it exits 0. */
export async function gitOk(git: GitRunner, cwd: string, args: readonly string[]): Promise<string> {
  const result = await git(args, { cwd });
  if (result.code !== 0) throw new GitError(args, result);
  return result.stdout;
}
