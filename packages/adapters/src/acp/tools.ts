/**
 * ACP permission requests into the policy engine's typed actions, and the
 * policy's answer back into an ACP outcome.
 *
 * A request (session/request_permission) carries the vendor's tool call:
 * kind (read, edit, delete, move, search, execute, think, fetch,
 * switch_mode, other), locations (paths), a title and the raw input. All of
 * it is agent-influenced and untrusted; it is only ever used to describe the
 * action to the policy engine, never to decide anything by itself.
 *
 * Mapping, conservative by design (anything we cannot read asks the human):
 * - execute: the command from rawInput (command, cmd or argv), else other_tool.
 * - edit, delete, move: one file_write per path (locations, rawInput paths).
 * - read, search: one file_read per path; a search with no path is a worktree
 *   read only with a pattern and no query or url (a web search asks).
 * - fetch: a network action for rawInput.url.
 * - A Team Board tool: only when the vendor's own metadata names the server
 *   (gemini's _meta['gemini-cli'].mcp) or the title is exactly one of the
 *   board's fixed tool names, and the call is not a shell or file call.
 * - Everything else (think, switch_mode, other, unknown): other_tool.
 *
 * Answers: allow picks an allow_once option, never allow_always; deny picks
 * reject_once (or reject_always if that is all there is); with no matching
 * option the request is answered cancelled, which every agent treats as no.
 */

import { TEAM_BOARD_SERVER, type ToolAction } from '@agent-rooms/protocol';

/** The Team Board's tools (team-board-mcp BOARD_TOOLS; a daemon test keeps the two equal). */
export const BOARD_TOOL_NAMES = [
  'post_message',
  'read_inbox',
  'list_tasks',
  'claim_task',
  'request_lease',
  'release_lease',
  'handoff',
  'ask_human',
  'report_done',
  'request_install',
  'propose_plan',
] as const;

export interface AcpToolCall {
  toolCallId?: string;
  title?: string | null;
  kind?: string | null;
  locations?: Array<{ path?: string | null }> | null;
  rawInput?: unknown;
  _meta?: Record<string, unknown> | null;
}

export interface AcpPermissionOption {
  optionId: string;
  kind: string;
  name?: string;
}

export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

const MAX_PATHS = 64;

function record(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= 65_536 ? v : undefined;
}

function pathsOf(call: AcpToolCall): string[] {
  const out: string[] = [];
  for (const l of call.locations ?? []) {
    const p = str(l?.path);
    if (p) out.push(p);
  }
  const raw = record(call.rawInput);
  for (const key of ['path', 'file_path', 'filePath', 'filepath', 'absolute_path', 'target', 'destination', 'source', 'old_path', 'new_path', 'dir_path']) {
    const p = str(raw[key]);
    if (p) out.push(p);
  }
  for (const key of ['paths', 'files', 'file_paths']) {
    const list = raw[key];
    if (Array.isArray(list)) for (const p of list) if (str(p)) out.push(p as string);
  }
  return [...new Set(out)].slice(0, MAX_PATHS);
}

function commandOf(call: AcpToolCall): string | string[] | undefined {
  const raw = record(call.rawInput);
  for (const key of ['command', 'cmd', 'commandLine', 'script']) {
    const v = raw[key];
    if (str(v)) return v as string;
    if (Array.isArray(v) && v.length > 0 && v.length <= 256 && v.every((x) => typeof x === 'string' && x.length <= 65_536)) return v as string[];
  }
  const argv = raw.argv;
  if (Array.isArray(argv) && argv.length > 0 && argv.length <= 256 && argv.every((x) => typeof x === 'string')) return argv as string[];
  return undefined;
}

/** The board tool this call is, if the vendor says so plainly. */
export function boardToolOf(call: AcpToolCall): string | undefined {
  if (call.kind && call.kind !== 'other') return undefined;
  const gemini = record(record(call._meta)['gemini-cli']);
  const mcp = record(gemini.mcp);
  if (mcp.server_name !== undefined) {
    const tool = str(mcp.tool_name);
    return mcp.server_name === TEAM_BOARD_SERVER && tool && (BOARD_TOOL_NAMES as readonly string[]).includes(tool) ? tool : undefined;
  }
  const title = str(call.title)?.trim();
  if (!title) return undefined;
  const m = /^(?:mcp__)?team-board(?:__|\/|:|\.)([a-z_]+)$/.exec(title);
  const tool = m?.[1];
  return tool && (BOARD_TOOL_NAMES as readonly string[]).includes(tool) ? tool : undefined;
}

/** The typed actions a request asks for. Never empty; every one must be allowed. */
export function acpToolActions(call: AcpToolCall, cwd: string): ToolAction[] {
  const label = (str(call.title) ?? str(call.kind) ?? 'acp tool').slice(0, 256);
  const board = boardToolOf(call);
  if (board) return [{ kind: 'board', tool: board }];
  const gemini = record(record(call._meta)['gemini-cli']);
  const mcp = record(gemini.mcp);
  if (str(mcp.server_name) && str(mcp.tool_name)) return [{ kind: 'mcp', server: mcp.server_name as string, tool: mcp.tool_name as string }];

  switch (call.kind) {
    case 'execute': {
      const command = commandOf(call);
      return command ? [{ kind: 'command', command, cwd }] : [{ kind: 'other_tool', tool: `shell: ${label}` }];
    }
    case 'edit':
    case 'delete':
    case 'move': {
      const paths = pathsOf(call);
      return paths.length > 0 ? paths.map((path) => ({ kind: 'file_write', path, cwd })) : [{ kind: 'other_tool', tool: `${call.kind}: ${label}` }];
    }
    case 'read':
    case 'search': {
      const paths = pathsOf(call);
      if (paths.length > 0) return paths.map((path) => ({ kind: 'file_read', path, cwd }));
      // A search with no path is a worktree grep only when it says so (a pattern and nothing web-like);
      // a web search arrives the same way and must never pass as a file read.
      const raw = record(call.rawInput);
      const grep = call.kind === 'search' && (str(raw.pattern) ?? str(raw.glob)) !== undefined && raw.query === undefined && raw.url === undefined;
      return grep ? [{ kind: 'file_read', path: '.', cwd }] : [{ kind: 'other_tool', tool: `${call.kind}: ${label}` }];
    }
    case 'fetch': {
      const url = str(record(call.rawInput).url);
      return url ? [{ kind: 'network', url }] : [{ kind: 'other_tool', tool: `fetch: ${label}` }];
    }
    default:
      return [{ kind: 'other_tool', tool: label }];
  }
}

/** The ACP answer for the policy's decision. Never allow_always. */
export function acpOutcome(options: AcpPermissionOption[], allow: boolean): AcpPermissionOutcome {
  const pick = (kind: string) => options.find((o) => o.kind === kind);
  const option = allow ? pick('allow_once') : (pick('reject_once') ?? pick('reject_always'));
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}
