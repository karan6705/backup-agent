/** Shared setup for the Claude agent tests: a daemon, a leased worktree and a started Claude agent. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterEvent } from '@agent-rooms/adapters';
import { startDaemon, type Daemon } from '../daemon.js';
import { startClaudeAgent, type ClaudeAgent } from '../agents/claude.js';
import { ROOM, tempDir } from './fixtures.js';

export const FAKE_CLAUDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../adapters/fixtures/fake-claude.mjs');
const silent = { info() {}, warn() {}, error() {} };

/** Teardown steps registered by claudeRoom; run them in afterEach. */
export const cleanup: Array<() => unknown> = [];
export async function runCleanup() {
  for (const c of cleanup.splice(0).reverse()) await c();
}

export async function claudeRoom(options: { claudeBin?: string; env?: NodeJS.ProcessEnv; answers?: boolean[] } = {}) {
  const base = tempDir('ar-agent-');
  fs.mkdirSync(path.join(base, 'wt', 'src'), { recursive: true });
  const worktree = fs.realpathSync(path.join(base, 'wt'));
  fs.mkdirSync(path.join(worktree, '.claude'), { recursive: true });
  const hookSettings = '{"hooks":{"PreToolUse":[]}}';
  fs.writeFileSync(path.join(worktree, '.claude', 'settings.json'), hookSettings);
  const answers = [...(options.answers ?? [])];
  const daemon: Daemon = await startDaemon({
    dataDir: path.join(base, 'data'),
    logger: silent,
    prompt: async () => ({ granted: answers.shift() ?? false, approver: { kind: 'cli', id: 'tty' } }),
  });
  cleanup.push(() => daemon.stop());
  daemon.leases.request({ roomId: ROOM, agent: 'claude', globs: ['**'], mode: 'write' });
  const agent: ClaudeAgent = await startClaudeAgent(daemon, {
    roomId: ROOM,
    agent: 'claude',
    worktree,
    mode: 'manual',
    claudeBin: options.claudeBin ?? FAKE_CLAUDE,
    ...(options.env ? { env: options.env } : {}),
  });
  cleanup.push(() => agent.stop());
  const turn = async (text: string) => {
    const ended = new Promise<AdapterEvent>((resolve) => {
      const off = agent.adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve(e)));
    });
    await agent.send(text);
    return ended;
  };
  const decisions = () => daemon.store.events(ROOM).flatMap((e) => (e.type === 'decision' ? [e.payload] : []));
  return { daemon, agent, worktree, turn, decisions, hookSettings };
}

