/**
 * What an agent asked to do, as an adapter reports it to the policy engine.
 * Adapters translate each vendor's tool call into one of these; the policy
 * engine normalizes it further (real paths, argv, host and port) before any
 * rule runs. Every field is agent-influenced and untrusted.
 */

import { z } from 'zod';

const Text = z.string().max(65_536);
const Path = z.string().min(1).max(4096);

/** The Team Board's MCP server name in every agent's MCP config. */
export const TEAM_BOARD_SERVER = 'team-board';

export const ToolAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('command'), command: z.union([Text, z.array(Text).min(1).max(256)]), cwd: Path.optional() }),
  z.strictObject({ kind: z.literal('file_write'), path: Path, cwd: Path.optional() }),
  z.strictObject({ kind: z.literal('file_read'), path: Path, cwd: Path.optional() }),
  z.strictObject({ kind: z.literal('symlink'), path: Path, target: Path, cwd: Path.optional() }),
  z.strictObject({ kind: z.literal('network'), url: Text }),
  z.strictObject({ kind: z.literal('secret'), name: Text }),
  z.strictObject({ kind: z.literal('plan_execute'), planId: Text }),
  z.strictObject({ kind: z.literal('merge'), branch: Text }),
  z.strictObject({ kind: z.literal('push'), target: Text }),
  z.strictObject({ kind: z.literal('mcp'), server: Text, tool: Text }),
  /** A Team Board tool. The board enforces its own rules (identity, limits, coordinator decisions). */
  z.strictObject({ kind: z.literal('board'), tool: Text }),
  /** A tool the adapter does not know. Never allowed automatically. */
  z.strictObject({ kind: z.literal('other_tool'), tool: Text }),
]);
export type ToolAction = z.infer<typeof ToolAction>;
