/**
 * The wire format between the PreToolUse hook client (run by Claude Code)
 * and the daemon's hook server: one JSON line each way per connection.
 *
 * The server accepts exactly one kind of message, a permission request. There
 * is no message that approves anything: approvals come from the owner through
 * the app (or, later, a signed device), never through this socket. So an
 * agent that reads the token from its own environment and talks to the socket
 * itself can only ask, and its asks go through the same policy as any other.
 */

import { z } from 'zod';

export const HOOK_PROTOCOL_VERSION = 1;
/** The largest request line accepted, in bytes. A tool input bigger than this is denied. */
export const MAX_HOOK_REQUEST_BYTES = 1024 * 1024;
export const MAX_HOOK_RESPONSE_BYTES = 64 * 1024;

/** Environment variables the hook client reads. */
export const HOOK_ENV = {
  endpoint: 'AR_HOOK_ENDPOINT',
  token: 'AR_HOOK_TOKEN',
  timeoutMs: 'AR_HOOK_TIMEOUT_MS',
} as const;

export const HookRequest = z.strictObject({
  v: z.literal(HOOK_PROTOCOL_VERSION),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  input: z.unknown(),
});
export type HookRequest = z.infer<typeof HookRequest>;

export const HookResponse = z.strictObject({
  decision: z.enum(['allow', 'deny']),
  reason: z.string().max(1024),
});
export type HookResponse = z.infer<typeof HookResponse>;

/**
 * Claude Code's PreToolUse hook input, keys verified against 2.1.301: cwd,
 * effort, hook_event_name, permission_mode, prompt_id, session_id,
 * tool_input, tool_name, tool_use_id, transcript_path. Extra keys pass
 * through; the ones we rely on are checked.
 */
export const ClaudeHookInput = z.looseObject({
  hook_event_name: z.literal('PreToolUse'),
  tool_name: z.string().min(1).max(256),
  tool_input: z.unknown(),
  tool_use_id: z.string().min(1).max(256),
  session_id: z.string().max(256).optional(),
  cwd: z.string().max(4096).optional(),
});
export type ClaudeHookInput = z.infer<typeof ClaudeHookInput>;
