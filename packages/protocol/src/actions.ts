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
  /**
   * A package install the daemon itself runs (Team Board request_install),
   * from these fields only: never an agent's command string. `scripts`: the
   * install would run install scripts (needs its own typed confirmation).
   */
  z.strictObject({
    kind: z.literal('package_install'),
    manager: z.literal('npm'),
    name: z.string().min(1).max(214).optional(),
    version: z.string().min(1).max(256).optional(),
    registry: z.string().url().max(256),
    scripts: z.boolean(),
    /** sha256 of package.json `scripts`: part of the key, so a room grant never covers a changed scripts section. */
    scriptsState: z.string().regex(/^[0-9a-f]{64}$|^none$/).optional(),
  }),
  /** A shell call whose command could not be read. Always a typed confirmation, never a plain yes. */
  z.strictObject({ kind: z.literal('unreadable_command'), tool: Text }),
  /** A tool the adapter does not know. Never allowed automatically. */
  z.strictObject({ kind: z.literal('other_tool'), tool: Text }),
]);
export type ToolAction = z.infer<typeof ToolAction>;
