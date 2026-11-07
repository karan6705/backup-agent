/** One JSON line each way on the board socket: a tool call, then its result. */

import { z } from 'zod';

export const BoardRequest = z.strictObject({
  v: z.literal(1),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  tool: z.string().min(1).max(64),
  args: z.unknown(),
});
export type BoardRequest = z.infer<typeof BoardRequest>;

export type BoardResponse = { ok: true; result: unknown } | { ok: false; error: string };

export const BOARD_ENV = { endpoint: 'AR_BOARD_ENDPOINT' } as const;
