/**
 * The board socket protocol. A shim opens one connection and keeps it for
 * its whole life:
 *
 *   1. hello: {"v":1,"hello":"<token>"}  ->  {"ok":true} or {"ok":false,"error"}
 *   2. calls: {"id":1,"tool":"post_message","args":{...}}  ->  {"id":1,"ok":true,"result":...}
 *
 * The token is single-use. Once a connection has presented it, that
 * connection is the session: later calls carry no token, and any other
 * connection presenting the same token is refused and revokes the session.
 * Another process cannot take over a connection it does not hold, so a token
 * read from disk, memory or a process listing is worthless once the shim is up.
 */

import { z } from 'zod';

export const Hello = z.strictObject({
  v: z.literal(1),
  hello: z.string().regex(/^[0-9a-f]{64}$/),
});

export const Call = z.strictObject({
  id: z.number().int().min(0).max(2 ** 31),
  tool: z.string().min(1).max(64),
  args: z.unknown(),
});
export type Call = z.infer<typeof Call>;

export type HelloReply = { ok: true } | { ok: false; error: string };
export type BoardResponse = { ok: true; result: unknown } | { ok: false; error: string };
export type CallReply = { id: number } & BoardResponse;
