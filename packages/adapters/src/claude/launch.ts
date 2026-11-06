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
import { HOOK_ENV } from './hook-protocol.js';
import { CLAUDE_TOOLS } from './tools.js';

export const CLAUDE_VERIFIED_VERSION = '2.1.301';

/** Seconds Claude waits for the hook: past the 15-minute approval window, so a timeout means nobody answered. */
export const HOOK_TIMEOUT_SECONDS = 1000;
/** The hook client gives up a little before Claude would, and denies. */
export const HOOK_CLIENT_TIMEOUT_MS = 16 * 60_000;

export type ClaudeMode = 'plan' | 'manual' | 'acceptEdits' | 'dontAsk';

/** Variables copied from the daemon's environment into Claude's. Everything else stays out. */
const PASSED_THROUGH = new Set(['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'LANG', 'TMPDIR', 'TMP', 'TEMP', 'TERM',
  // Windows equivalents.
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT']);

export function claudeEnv(hook: { endpoint: string; token: string }, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (PASSED_THROUGH.has(key) || key.startsWith('LC_'))) env[key] = value;
  }
  env[HOOK_ENV.endpoint] = hook.endpoint;
  env[HOOK_ENV.token] = hook.token;
  env[HOOK_ENV.timeoutMs] = String(HOOK_CLIENT_TIMEOUT_MS);
  return env;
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

export function claudeSettings(command: string = hookCommand()): Record<string, unknown> {
  return {
    disableAllHooks: false,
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
  /** Where the hook command finds node and the client. Tests only. */
  hookCommand?: string;
  env?: NodeJS.ProcessEnv;
}

export function claudeSessionConfig(launch: ClaudeLaunch): SessionConfig {
  return {
    name: launch.name,
    cwd: launch.cwd,
    permissionMode: launch.mode,
    settings: JSON.stringify(claudeSettings(launch.hookCommand ?? hookCommand())),
    settingSources: [],
    strictMcpConfig: true,
    tools: [...CLAUDE_TOOLS],
    env: claudeEnv(launch.hook, launch.env),
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.mcpConfig ? { mcpConfig: launch.mcpConfig } : {}),
  };
}

