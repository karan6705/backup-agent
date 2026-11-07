/**
 * Claude Code tool calls translated into the policy engine's actions. Input
 * shapes verified against 2.1.301 where noted; anything unexpected becomes
 * `other_tool`, which the policy never allows automatically.
 */

import { TEAM_BOARD_SERVER, type ToolAction } from '@agent-rooms/protocol';

/** The built-in tools a session gets (`--tools`). Everything else is absent. */
export const CLAUDE_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'WebFetch'] as const;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const field = (input: unknown, key: string) =>
  input !== null && typeof input === 'object' && !Array.isArray(input) ? str((input as Record<string, unknown>)[key]) : undefined;

/** `mcp__<server>__<tool>` */
const MCP_TOOL = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/;

export function mapClaudeToolCall(tool: string, input: unknown, cwd?: string): ToolAction {
  const unknown: ToolAction = { kind: 'other_tool', tool };
  const at = cwd ? { cwd } : {};
  switch (tool) {
    case 'Bash': {
      // Verified: {command, description}. A call asking to leave the sandbox is
      // never the same action as a sandboxed one, so it is an unknown tool: an ask.
      if ((input as Record<string, unknown> | null)?.dangerouslyDisableSandbox === true) {
        return { kind: 'other_tool', tool: 'Bash (outside the sandbox)' };
      }
      const command = field(input, 'command');
      return command ? { kind: 'command', command, ...at } : unknown;
    }
    case 'Write': // verified: {file_path, content}
    case 'Edit':
    case 'MultiEdit': {
      const path = field(input, 'file_path');
      return path ? { kind: 'file_write', path, ...at } : unknown;
    }
    case 'NotebookEdit': {
      const path = field(input, 'notebook_path');
      return path ? { kind: 'file_write', path, ...at } : unknown;
    }
    case 'Read': {
      // Verified: {file_path}
      const path = field(input, 'file_path');
      return path ? { kind: 'file_read', path, ...at } : unknown;
    }
    case 'Glob':
    case 'Grep':
    case 'LS':
      return { kind: 'file_read', path: field(input, 'path') ?? '.', ...at };
    case 'WebFetch': {
      const url = field(input, 'url');
      return url ? { kind: 'network', url } : unknown;
    }
    default: {
      const m = MCP_TOOL.exec(tool);
      if (!m) return unknown;
      return m[1] === TEAM_BOARD_SERVER ? { kind: 'board', tool: m[2]! } : { kind: 'mcp', server: m[1]!, tool: m[2]! };
    }
  }
}
