/**
 * How the daemon launches `codex app-server`, verified against codex 0.165.0
 * (tools/compat-sweep/compat-matrix.json):
 *
 * - A fresh CODEX_HOME per session (never the owner's ~/.codex), holding only
 *   the config below, so the owner's config, profiles and MCP servers cannot
 *   load. `--strict-config` makes a key this version does not know an error.
 * - `cli_auth_credentials_store = "ephemeral"` and API-key login over the
 *   protocol: the key lives in codex's memory only, never in a file or in
 *   the environment (verified: nothing on disk; an OPENAI_API_KEY in the
 *   environment was not used for auth anyway). Subscription (ChatGPT) login
 *   is refused by `forced_login_method = "api"` until the feature flag.
 * - The worktree is marked untrusted. Untrusted, codex skips the project's
 *   .codex/ config, hooks and rules. Without the explicit entry, codex marks
 *   the project trusted on the first thread (verified), after which the
 *   project config, including its MCP servers, loads.
 * - Commands run under the `agent-rooms` permission profile (verified with
 *   command/exec): a read-only base, writes only in the worktree and the
 *   session temp folder (not /tmp, not home), reads denied for credential
 *   files and the daemon's data folder, and no network. `:workspace` was not
 *   used as the base because it always adds /tmp. Turns pass no
 *   sandboxPolicy of their own, which could replace the profile.
 * - Commands get only the core environment and nothing named like a key,
 *   secret or token; TMPDIR is the session's own temp folder.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import * as os from 'node:os';
import { agentEnv, SANDBOXED_CREDENTIAL_PATHS } from '../env.js';
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams.js';

export const CODEX_VERIFIED_VERSION = '0.165.0';
export const CODEX_ARGS = ['app-server', '--listen', 'stdio://', '--strict-config'];
/** The permission profile every session runs under. */
export const CODEX_PROFILE = 'agent-rooms';

/** A TOML basic string. Refuses anything that is not a plain path. */
function tomlString(value: string): string {
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (/["\\\u0000-\u001f\u007f]/.test(value)) throw new Error(`refusing to put ${JSON.stringify(value)} in the codex config`);
  return `"${value}"`;
}

export interface CodexHomeOptions {
  worktree: string;
  tempDir: string;
  /** More folders commands may not read, such as the daemon's data folder. */
  protectedPaths?: string[];
  home?: string;
}

export function codexConfigToml(options: CodexHomeOptions): string {
  const projects = [...new Set([options.worktree, fs.realpathSync(options.worktree)])];
  const home = options.home ?? os.homedir();
  const denied = [...new Set([...SANDBOXED_CREDENTIAL_PATHS.map((p) => path.join(home, p)), ...(options.protectedPaths ?? [])])];
  return [
    '# Written by Agent Rooms for one session. The owner\'s ~/.codex is never read.',
    'cli_auth_credentials_store = "ephemeral"',
    'forced_login_method = "api"',
    `default_permissions = ${tomlString(CODEX_PROFILE)}`,
    '',
    `[permissions.${CODEX_PROFILE}]`,
    'extends = ":read-only"',
    '',
    `[permissions.${CODEX_PROFILE}.filesystem]`,
    `${tomlString(options.tempDir)} = "write"`,
    ...denied.map((p) => `${tomlString(p)} = "deny"`),
    '',
    `[permissions.${CODEX_PROFILE}.filesystem.":workspace_roots"]`,
    '"." = "write"',
    '',
    `[permissions.${CODEX_PROFILE}.network]`,
    'enabled = false',
    '',
    '[shell_environment_policy]',
    'inherit = "core"',
    'ignore_default_excludes = false',
    'exclude = ["*KEY*", "*SECRET*", "*TOKEN*", "*PASSWORD*", "AR_*"]',
    `set = { TMPDIR = ${tomlString(options.tempDir)} }`,
    '',
    ...projects.flatMap((p) => [`[projects.${tomlString(p)}]`, 'trust_level = "untrusted"', '']),
  ].join('\n');
}

/** Write the session's CODEX_HOME (an owner-only folder the daemon made) and its config. */
export function prepareCodexHome(home: string, options: CodexHomeOptions): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  fs.writeFileSync(path.join(home, 'config.toml'), codexConfigToml(options), { mode: 0o600 });
}

export function codexEnv(options: { home: string; tempDir: string }, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return agentEnv({ CODEX_HOME: options.home, TMPDIR: options.tempDir }, source);
}

export interface BoardServerLaunch {
  command: string;
  args: string[];
}

export function codexThreadStart(options: {
  worktree: string;
  tempDir: string;
  board: BoardServerLaunch;
  model?: string;
  instructions?: string;
}): ThreadStartParams {
  return {
    cwd: options.worktree,
    approvalPolicy: 'on-request',
    // Approval requests come to us (the policy engine), never to an auto-review subagent.
    approvalsReviewer: 'user',
    // No `sandbox` here: the permission profile in CODEX_HOME decides, and the two must not be combined.
    ...(options.model ? { model: options.model } : {}),
    ...(options.instructions ? { developerInstructions: options.instructions } : {}),
    config: {
      mcp_servers: {
        [TEAM_BOARD_SERVER]: {
          command: options.board.command,
          args: options.board.args,
          // Every board call is asked about, so it reaches the policy engine.
          default_tools_approval_mode: 'prompt',
        },
      },
    },
  };
}
