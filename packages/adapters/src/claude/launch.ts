/**
 * How the daemon launches Claude Code, verified against claude 2.1.301
 * (tools/compat-sweep/compat-matrix.json):
 *
 * - `--setting-sources ''`: no user, project or local settings file is loaded,
 *   so nothing in the worktree (or written there by the agent) can switch the
 *   hook off. Our settings come only through `--settings`, which also sets
 *   `disableAllHooks: false` explicitly; flag settings win over every file
 *   source except managed policy.
 * - `--strict-mcp-config`: only the MCP servers we pass. Without it the
 *   owner's claude.ai connectors (mail, calendar, drive) connect inside the
 *   agent's session.
 * - `--permission-prompts none` (always added by the engine): anything that
 *   would still prompt is denied.
 * - A PreToolUse command hook on every tool, `onFailure: "block"`, with a
 *   timeout longer than the 15-minute approval window.
 * - An exact environment: no variable is inherited except the ones Claude
 *   needs to run as the owner (HOME for the owner's own login, PATH, locale,
 *   temp). No API key meant for another agent, no ANTHROPIC_BASE_URL, and no
 *   CLAUDE_CODE_SIMPLE or CLAUDE_CODE_SAFE_MODE (both switch hooks off).
 *
 * Phase 0 uses the owner's own `claude` login. Nothing here reads Claude's
 * credential files or keychain entries; the CLI does its own login.
 */

import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionConfig } from '@agent-rooms/engine';
import { findUnsafePathChar } from '@agent-rooms/protocol';
import { agentEnv, SANDBOXED_CREDENTIAL_PATHS } from '../env.js';
import { HOOK_ENV } from './hook-protocol.js';
import { CLAUDE_TOOLS } from './tools.js';

export const CLAUDE_VERIFIED_VERSION = '2.1.301';

/** Seconds Claude waits for the hook: past the 15-minute approval window, so a timeout means nobody answered. */
export const HOOK_TIMEOUT_SECONDS = 1000;
/** The hook client gives up a little before Claude would, and denies. */
export const HOOK_CLIENT_TIMEOUT_MS = 16 * 60_000;

export type ClaudeMode = 'plan' | 'manual' | 'acceptEdits' | 'dontAsk';

export function claudeEnv(
  hook: { endpoint: string; token: string },
  source: NodeJS.ProcessEnv = process.env,
  tempDir?: string,
): Record<string, string> {
  return agentEnv(
    {
      [HOOK_ENV.endpoint]: hook.endpoint,
      [HOOK_ENV.token]: hook.token,
      [HOOK_ENV.timeoutMs]: String(HOOK_CLIENT_TIMEOUT_MS),
      // The session's own temp folder. Claude appends /claude-<uid> and points
      // sandboxed commands' TMPDIR there (verified on 2.1.301 for a short path).
      ...(tempDir ? { CLAUDE_CODE_TMPDIR: tempDir, npm_config_cache: `${tempDir}/npm-cache` } : {}),
    },
    source,
  );
}

/**
 * Files sandboxed commands may not read (`sandbox.credentials`, mode deny;
 * verified on 2.1.301: a denied path does not even appear to exist). The
 * file tools follow the policy engine instead. The hook token is unset in
 * sandboxed commands; hooks run outside the sandbox and still get it.
 */
export const SANDBOX_DENIED_READS = SANDBOXED_CREDENTIAL_PATHS.map((p) => `~/${p}`);

/**
 * Claude Code's own bash sandbox (Seatbelt on macOS, bubblewrap on Linux),
 * verified against 2.1.301 with this exact block: only the working folder is
 * writable (the per-user temp folder Claude points TMPDIR at is denied too),
 * no network, no unsandboxed retry, and Claude exits at startup rather than
 * run unsandboxed when the sandbox cannot start.
 */
export function claudeSandboxSettings(
  options: { uid?: number; tempDir?: string; protectedPaths?: string[]; worktree?: string } = {},
): Record<string, unknown> {
  const uid = options.uid ?? process.getuid?.();
  const perUserTemp = uid === undefined ? [] : [`/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`];
  // A protected folder that holds this agent's own worktree (the worktrees folder) is denied with
  // denyRead and the worktree allowed back with allowRead, which takes precedence (claude 2.1.321's
  // own schema). A credentials deny would hide the worktree itself.
  const wt = options.worktree;
  const holdsWorktree = (p: string) => wt !== undefined && (wt === p || wt.startsWith(`${p.replace(/\/+$/, '')}/`));
  const regions = (options.protectedPaths ?? []).filter(holdsWorktree);
  const secrets = (options.protectedPaths ?? []).filter((p) => !holdsWorktree(p));
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    excludedCommands: [],
    network: { allowedDomains: [], strictAllowlist: true },
    filesystem: {
      denyWrite: perUserTemp,
      allowWrite: options.tempDir ? [options.tempDir] : [],
      ...(regions.length > 0 ? { denyRead: regions, allowRead: [wt!] } : {}),
    },
    credentials: {
      files: [...SANDBOX_DENIED_READS, ...secrets].map((p) => ({ path: p, mode: 'deny' })),
      envVars: [{ name: HOOK_ENV.token, mode: 'deny' }],
    },
  };
}

/** The compiled hook client next to this file. */
export function hookClientPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook-client.js');
}

/**
 * The hook's command string. Claude Code runs it through a shell, so both
 * paths are refused if they hold anything a shell would read specially, and
 * each is single-quoted.
 */
export function hookCommand(node: string = process.execPath, client: string = hookClientPath()): string {
  for (const p of [node, client]) {
    if (!path.isAbsolute(p) || p.includes("'") || findUnsafePathChar(p)) throw new Error(`refusing to put ${JSON.stringify(p)} in a hook command`);
  }
  return `'${node}' '${client}'`;
}

export function claudeSettings(
  command: string = hookCommand(),
  options: { sandbox?: boolean; tempDir?: string; protectedPaths?: string[]; worktree?: string } = {},
): Record<string, unknown> {
  return {
    disableAllHooks: false,
    // Honored from any scope: a second guard, behind --strict-mcp-config, against the owner's claude.ai connectors.
    disableClaudeAiConnectors: true,
    ...(options.sandbox === false
      ? {}
      : {
          sandbox: claudeSandboxSettings({
            ...(options.tempDir ? { tempDir: options.tempDir } : {}),
            ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
            ...(options.worktree ? { worktree: options.worktree } : {}),
          }),
        }),
    hooks: {
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS, onFailure: 'block' }] },
      ],
    },
  };
}

export interface ClaudeLaunch {
  /** A name for the engine's logs. */
  name: string;
  /** The agent's worktree. */
  cwd: string;
  mode: ClaudeMode;
  hook: { endpoint: string; token: string };
  model?: string;
  /** MCP config JSON (the Team Board server), when there is one. */
  mcpConfig?: string;
  /** The claude binary. Default: `claude` on the owner's PATH (never a bundled copy, rule 2). */
  claudeBin?: string;
  /** Turn on Claude's bash sandbox (worktree-only writes, no network). Default true. */
  sandbox?: boolean;
  /**
   * The session's own temp folder, writable in the sandbox. Must be a short
   * path (Claude falls back to a shared folder for long ones); the daemon
   * uses /tmp/ar-<random>.
   */
  tempDir?: string;
  /** More paths sandboxed commands may not read, such as the daemon's data folder. */
  protectedPaths?: string[];
  /**
   * The daemon's instructions for this agent, passed with
   * --append-system-prompt. Never written to a file in the worktree: agents
   * may not write CLAUDE.md or any other instruction file.
   */
  instructions?: string;
  /** Where the hook command finds node and the client. Tests only. */
  hookCommand?: string;
  env?: NodeJS.ProcessEnv;
}

export function claudeSessionConfig(launch: ClaudeLaunch): SessionConfig {
  return {
    name: launch.name,
    cwd: launch.cwd,
    permissionMode: launch.mode,
    settings: JSON.stringify(
      claudeSettings(launch.hookCommand ?? hookCommand(), {
        sandbox: launch.sandbox !== false,
        ...(launch.tempDir ? { tempDir: launch.tempDir } : {}),
        ...(launch.protectedPaths ? { protectedPaths: launch.protectedPaths } : {}),
        worktree: launch.cwd,
      }),
    ),
    settingSources: [],
    strictMcpConfig: true,
    tools: [...CLAUDE_TOOLS],
    env: claudeEnv(launch.hook, launch.env, launch.tempDir),
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.mcpConfig ? { mcpConfig: launch.mcpConfig } : {}),
    ...(launch.instructions ? { appendSystemPrompt: checkedInstructions(launch.instructions) } : {}),
  };
}

const MAX_INSTRUCTIONS = 32_768;

function checkedInstructions(text: string): string {
  if (text.length > MAX_INSTRUCTIONS) throw new Error(`instructions are longer than ${MAX_INSTRUCTIONS} characters`);
  if (text.includes('\0')) throw new Error('instructions contain a NUL character');
  return text;
}

