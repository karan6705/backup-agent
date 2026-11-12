/**
 * How the daemon launches `codex app-server`, verified against codex 0.165.0
 * (tools/compat-sweep/compat-matrix.json):
 *
 * - CODEX_HOME is never the owner's ~/.codex, so the owner's config, profiles
 *   and MCP servers cannot load. API-key sessions get a fresh one each; the
 *   ChatGPT subscription uses one persistent, owner-only home
 *   (~/.agent-rooms/codex-home) so codex keeps its own login there. Either
 *   way the config.toml is ours, rewritten on every launch. `--strict-config`
 *   makes a key this version does not know an error.
 * - Credentials (./auth.ts): API key over the protocol into an ephemeral
 *   (memory-only) store; or codex's own ChatGPT login, which codex stores
 *   and refreshes in its home ("file" store: inside a folder every sandbox
 *   denies, unlike the login keychain). `forced_login_method` refuses the
 *   other kind. Memories, prompt history and multi-agent tools are off, so
 *   nothing carries over between sessions that share the persistent home and
 *   no agent can reach another room's thread.
 * - The worktree is marked untrusted. Untrusted, codex skips the project's
 *   .codex/ config, hooks and rules. Without the explicit entry, codex marks
 *   the project trusted on the first thread (verified), after which the
 *   project config, including its MCP servers, loads.
 * - Commands run under the `agent-rooms` permission profile (verified with
 *   command/exec): a read-only base, writes only in the worktree and the
 *   session temp folder (not /tmp, not home), reads denied for credential
 *   files, CODEX_HOME and the daemon's data folder, and no network.
 *   `:workspace` was not used as the base because it always adds /tmp.
 *   Per-session paths come as `-c` inline tables, so sessions sharing a home
 *   never overwrite each other's. Turns pass no sandboxPolicy of their own,
 *   which could replace the profile.
 * - Commands get only the core environment and nothing named like a key,
 *   secret or token; TMPDIR is the session's own temp folder.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import { agentEnv, SANDBOXED_CREDENTIAL_PATHS } from '../env.js';
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams.js';

export const CODEX_VERIFIED_VERSION = '0.165.0';
export const CODEX_ARGS = ['app-server', '--listen', 'stdio://', '--strict-config'];
/** The permission profile every session runs under. */
export const CODEX_PROFILE = 'agent-rooms';

/**
 * How codex authenticates (see auth.ts). Each mode has its own credential
 * store and login restriction:
 * - apiKey: a fresh CODEX_HOME per session; the key goes over the protocol
 *   into an ephemeral (memory-only) store.
 * - subscription: codex's own ChatGPT login, kept by codex in a file in the
 *   app's persistent CODEX_HOME (never the owner's ~/.codex).
 * - externalTokens: for later, if OpenAI approves: our app runs the OAuth and
 *   hands codex the tokens over the protocol; ephemeral store.
 */
export type CodexAuthMode = 'apiKey' | 'subscription' | 'externalTokens';

/** A TOML basic string. Refuses anything that is not a plain path. */
function tomlString(value: string): string {
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (/["\\\u0000-\u001f\u007f]/.test(value)) throw new Error(`refusing to put ${JSON.stringify(value)} in the codex config`);
  return `"${value}"`;
}

/**
 * The fixed part of the config, the same for every session of a mode. It is
 * rewritten on every launch (so nothing else, codex included, can change it
 * for long). Per-session paths come as `-c` flags (codexSessionOverrides), so
 * sessions sharing the subscription CODEX_HOME never overwrite each other.
 */
export function codexConfigToml(mode: CodexAuthMode): string {
  return [
    "# Written by Agent Rooms on every launch. The owner's ~/.codex is never read.",
    `cli_auth_credentials_store = ${mode === 'subscription' ? '"file"' : '"ephemeral"'}`,
    `forced_login_method = ${mode === 'apiKey' ? '"api"' : '"chatgpt"'}`,
    `default_permissions = ${tomlString(CODEX_PROFILE)}`,
    // Codex's web search runs at OpenAI and never asks us (a webSearch item, no approval request).
    'web_search = "disabled"',
    '',
    '[shell_environment_policy]',
    'inherit = "core"',
    'ignore_default_excludes = false',
    'exclude = ["*KEY*", "*SECRET*", "*TOKEN*", "*PASSWORD*", "AR_*"]',
    '',
    '[history]',
    'persistence = "none"',
    '',
    // Off: anything that carries state between sessions sharing a home, lets
    // the agent start or resume other agents (other rooms' threads live in the
    // same home), or adds tools and connectors from outside the room.
    '[features]',
    'memories = false',
    'collab = false',
    'multi_agent = false',
    'multi_agent_v2 = false',
    'apps = false',
    'remote_plugin = false',
    'tool_suggest = false',
    '',
    `[permissions.${CODEX_PROFILE}]`,
    'extends = ":read-only"',
    '',
    `[permissions.${CODEX_PROFILE}.network]`,
    'enabled = false',
    '',
  ].join('\n');
}

export interface CodexSessionPaths {
  worktree: string;
  tempDir: string;
  /** The session's CODEX_HOME: never readable by the agent's commands. */
  home: string;
  /** More folders commands may not read, such as the daemon's data folder. */
  protectedPaths?: string[];
  /** The owner's home folder, for the credential paths. */
  ownerHome?: string;
  /**
   * Worktree-relative write entries from the agent's write leases
   * (leaseWriteEntries). The rest of the worktree is read-only to codex's
   * commands and patches. Absent: the whole worktree is writable (stand-in tests only).
   */
  leaseWrites?: string[];
}

/**
 * Codex write entries for lease globs. Codex 0.165.0 takes exact paths and
 * whole folders for write, not globs ("only supports `deny` access; use an
 * exact path or trailing `/**`", verified), so: an exact path stays exact,
 * `dir/**` is the folder, and any other wildcard becomes its fixed leading
 * folder, which is broader than the lease (`broader` names those globs; the
 * daemon's post-turn lease check is the second layer for them). `folders`:
 * the folders the daemon creates first.
 */
export function leaseWriteEntries(globs: string[]): { entries: string[]; broader: string[]; folders: string[] } {
  const entries = new Set<string>();
  const folders = new Set<string>();
  const broader: string[] = [];
  for (const glob of globs.flatMap(expandBraces)) {
    const segs = glob.split('/');
    const wild = segs.findIndex((s) => /[*?]/.test(s));
    if (wild === -1) {
      entries.add(glob);
      if (segs.length > 1) folders.add(segs.slice(0, -1).join('/'));
      continue;
    }
    const prefix = segs.slice(0, wild).join('/') || '.';
    entries.add(prefix);
    if (prefix !== '.') folders.add(prefix);
    if (!(wild === segs.length - 1 && segs[wild] === '**')) broader.push(glob);
  }
  // Codex cannot create a write-entry folder that does not exist yet (its parent is read-only; verified), so the daemon makes them.
  return { entries: entries.has('.') ? ['.'] : [...entries].sort(), broader, folders: entries.has('.') ? [] : [...folders].sort() };
}

/** `{a,b}` alternatives (the lease grammar: not nested, at most 64 in all). */
function expandBraces(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1]!.split(',').flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

/**
 * Per-session settings, as `-c key=<TOML inline table>` flags (a dotted -c
 * key cannot quote a path, so whole tables are passed; verified on 0.165.0):
 * the profile's filesystem entries and the untrusted-project entry.
 */
export function codexSessionOverrides(p: CodexSessionPaths): string[] {
  const ownerHome = p.ownerHome ?? os.homedir();
  const denied = [...new Set([...SANDBOXED_CREDENTIAL_PATHS.map((c) => path.join(ownerHome, c)), p.home, ...(p.protectedPaths ?? [])])];
  const entries = [
    `${tomlString(p.tempDir)} = "write"`,
    ...denied.map((d) => `${tomlString(d)} = "deny"`),
    p.leaseWrites === undefined
      ? '":workspace_roots" = { "." = "write" }'
      : p.leaseWrites.includes('.')
        ? '":workspace_roots" = { "." = "write" }'
        : `":workspace_roots" = { ${['"." = "read"', ...p.leaseWrites.map((w) => `${tomlString(w)} = "write"`)].join(', ')} }`,
  ];
  const projects = [...new Set([p.worktree, fs.realpathSync(p.worktree)])].map((w) => `${tomlString(w)} = { trust_level = "untrusted" }`);
  return [
    '-c',
    `permissions.${CODEX_PROFILE}.filesystem={ ${entries.join(', ')} }`,
    '-c',
    `projects={ ${projects.join(', ')} }`,
  ];
}

/** Write CODEX_HOME's config (atomically: another session may be starting). The folder is owner-only. */
export function prepareCodexHome(home: string, mode: CodexAuthMode): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(home).isDirectory()) throw new Error(`${home} is not a folder`);
  fs.chmodSync(home, 0o700);
  // Codex loads CODEX_HOME/.env into its own environment (verified on 0.165.0: a proxy set there took its traffic).
  fs.rmSync(path.join(home, '.env'), { force: true });
  const file = path.join(home, 'config.toml');
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, codexConfigToml(mode), { mode: 0o600 });
  fs.renameSync(temp, file);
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

const homeQueues = new Map<string, Promise<unknown>>();

/**
 * Codex creates its sqlite state on first start, and two app-servers doing
 * that at once on one home fail ("failed to initialize sqlite state
 * runtime", verified on 0.165.0). Run `fn` after every earlier start on the
 * same CODEX_HOME has finished, failed or not.
 */
export function startLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const home = path.resolve(dir);
  const previous = homeQueues.get(home) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  homeQueues.set(home, settled);
  void settled.then(() => {
    if (homeQueues.get(home) === settled) homeQueues.delete(home);
  });
  return run;
}
