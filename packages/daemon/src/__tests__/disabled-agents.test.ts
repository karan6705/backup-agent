/**
 * agy is turned off until it asks before every command: listed with the
 * reason, never ready for chat, never started.
 */
import { describe, expect, it } from 'vitest';
import { disabledReason } from '../features.js';
import { chatReadiness, startChatAgent } from '../chat/start.js';
import type { Daemon } from '../daemon.js';

describe('disabled agents', () => {
  it('agy is disabled with a reason; the main agents are not', () => {
    expect(disabledReason('agy')).toMatch(/Temporarily disabled/);
    expect(disabledReason('claude')).toBeUndefined();
    expect(disabledReason('codex')).toBeUndefined();
  });

  it('chat readiness says disabled, and the starter refuses before launching anything', async () => {
    const daemon = {} as Daemon; // never touched: the check comes first
    await expect(chatReadiness(daemon, 'agy')).resolves.toMatchObject({ state: 'disabled' });
    await expect(startChatAgent(daemon, { roomId: 'r', agent: 'agy', vendor: 'agy', worktree: '/nowhere', instructions: '' } as never)).rejects.toThrow(/Temporarily disabled/);
  });
});
