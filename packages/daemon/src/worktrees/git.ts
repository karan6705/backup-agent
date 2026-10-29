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
 * - The child gets no inherited `GIT_*` variables (which could point git at
 *   another repository) and never prompts for credentials.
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

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

export function createGit(binary = 'git'): GitRunner {
  return async (args, { cwd }) => {
    args.forEach((arg, i) => assertSafePath(arg, `git argument ${i}`));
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
