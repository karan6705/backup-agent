/**
 * Running an acceptance check's command (M8). The command comes from the
 * plan the owner approved; the code it runs is the agents' work, so it only
 * ever runs inside our Seatbelt sandbox, with:
 *
 * - no network beyond this machine (adapters seatbelt `onlyLoopback`: a
 *   public host, a raw IP and DNS are all refused; a test may still start
 *   and reach its own local server);
 * - writes only to the integrator's worktree for the task and the check's
 *   own temp folder (which is also HOME);
 * - reads denied for credential folders, vendor homes, the daemon's data
 *   folder and the worktrees folder, with only that one worktree allowed back;
 * - a clean environment: PATH with Node and the system tools only, no API
 *   key or token of any kind, npm's own config pointed at empty files and
 *   offline;
 * - a time limit, after which the whole process group is killed.
 *
 * Where our sandbox is not available, nothing runs: the check is reported as
 * not run. execFile-style launch: an argument array, never a shell string.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findOnPath, SANDBOX_EXEC, seatbeltAvailable, seatbeltProfile } from '@agent-rooms/adapters';
import { findNpmCli } from '../installs/npm.js';
import { nodeBinary } from '../node-runtime.js';

export interface CheckRun {
  /** The check's command and arguments, from the approved plan. */
  cmd: string;
  args: string[];
  /** Where it runs: the integrator's worktree for the task. */
  cwd: string;
  timeoutMs: number;
  /** The check's own temp folder (HOME, TMPDIR, npm cache). Made and removed by the caller. */
  tempDir: string;
  /** Folders the check may not read. */
  protectedPaths: string[];
  signal?: AbortSignal;
}

export interface CheckResult {
  /** The exit code; undefined when it did not run or was killed. */
  code?: number;
  output: string;
  timedOut: boolean;
  /** Why it did not run at all. */
  notRun?: string;
  ms: number;
}

export type CheckRunner = (run: CheckRun) => Promise<CheckResult>;

const MAX_OUTPUT = 64 * 1024;

/** The command as a binary and arguments: npm and node by this daemon's own Node; anything else from PATH or the worktree. */
export function resolveCheckCommand(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (cmd === 'npm') {
    const npm = findNpmCli(env);
    return [npm.node, npm.cli, ...args];
  }
  if (cmd === 'node') return [nodeBinary(env), ...args];
  if (cmd.includes('/')) {
    const full = path.resolve(cwd, cmd);
    const rel = path.relative(cwd, full);
    if (path.isAbsolute(cmd) || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`the command ${cmd} is outside the worktree`);
    return [full, ...args];
  }
  const found = findOnPath(cmd, env.PATH);
  if (!found) throw new Error(`${cmd} is not installed`);
  return [found, ...args];
}

/** Only these variables; nothing from the daemon's environment. */
export function checkEnv(tempDir: string, node: string): Record<string, string> {
  return {
    PATH: `${path.dirname(node)}:/usr/bin:/bin`,
    HOME: path.join(tempDir, 'home'),
    TMPDIR: path.join(tempDir, 'tmp'),
    LANG: 'C',
    CI: '1',
    NO_COLOR: '1',
    npm_config_userconfig: path.join(tempDir, 'npmrc'),
    npm_config_globalconfig: path.join(tempDir, 'npmrc-global'),
    npm_config_cache: path.join(tempDir, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_loglevel: 'warn',
  };
}

/** The real runner: the command under sandbox-exec with the check profile. */
export function sandboxedCheck(): CheckRunner {
  return (run) =>
    new Promise((resolve) => {
      const started = Date.now();
      const done = (r: Omit<CheckResult, 'ms'>) => resolve({ ...r, ms: Date.now() - started });
      if (!seatbeltAvailable()) return done({ output: '', timedOut: false, notRun: 'checks run only inside the Agent Rooms sandbox, which this system does not have' });
      let argv: string[];
      let node: string;
      try {
        argv = resolveCheckCommand(run.cmd, run.args, run.cwd);
        node = nodeBinary();
      } catch (err) {
        return done({ output: '', timedOut: false, notRun: (err as Error).message });
      }
      for (const dir of ['home', 'tmp', 'npm-cache']) fs.mkdirSync(path.join(run.tempDir, dir), { recursive: true, mode: 0o700 });
      for (const f of ['npmrc', 'npmrc-global']) fs.writeFileSync(path.join(run.tempDir, f), '', { mode: 0o600 });
      const profile = path.join(run.tempDir, 'check.sb');
      fs.writeFileSync(
        profile,
        seatbeltProfile({
          home: process.env.HOME ?? '/',
          worktree: run.cwd,
          tempDir: run.tempDir,
          vendorHome: path.join(run.tempDir, 'home'),
          protectedPaths: run.protectedPaths,
          onlyLoopback: true,
        }),
        { mode: 0o600 },
      );
      const child = spawn(SANDBOX_EXEC, ['-f', profile, ...argv], {
        cwd: run.cwd,
        env: checkEnv(run.tempDir, node),
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let output = '';
      const take = (b: Buffer) => {
        output = (output + b.toString('utf8')).slice(-MAX_OUTPUT);
      };
      child.stdout?.on('data', take);
      child.stderr?.on('data', take);
      let timedOut = false;
      // The whole group: a test runner's children too.
      const killGroup = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, run.timeoutMs);
      const onAbort = () => killGroup();
      run.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => {
        clearTimeout(timer);
        done({ output: `${output}\n${err.message}`.trim(), timedOut: false, notRun: `it could not start: ${err.message}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        run.signal?.removeEventListener('abort', onAbort);
        // Anything it left running goes too.
        killGroup();
        done({ ...(code !== null && !timedOut && !run.signal?.aborted ? { code } : {}), output, timedOut, ...(run.signal?.aborted ? { notRun: 'stopped' } : {}) });
      });
    });
}
