/** Shared setup for the Claude agent tests: a daemon, a leased worktree and a started Claude agent. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterEvent } from '@agent-rooms/adapters';
import { startDaemon, type Daemon, type DaemonOptions } from '../daemon.js';
import { startClaudeAgent, type ClaudeAgent } from '../agents/claude.js';
import { ROOM, tempDir } from './fixtures.js';

export const FAKE_CLAUDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../adapters/fixtures/fake-claude.mjs');
export const FAKE_CODEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../adapters/fixtures/fake-codex.mjs');
const silent = { info() {}, warn() {}, error() {} };

/** Teardown steps registered by claudeRoom; run them in afterEach. */
export const cleanup: Array<() => unknown> = [];
export async function runCleanup() {
  for (const c of cleanup.splice(0).reverse()) await c();
}

/** In-memory API keys for tests; the OS keychain is never touched outside the live suite. */
export function memorySecrets(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return { get: (n: string) => map.get(n), set: (n: string, v: string) => void map.set(n, v), delete: (n: string) => map.delete(n) };
}

export async function claudeRoom(
  options: {
    claudeBin?: string;
    env?: NodeJS.ProcessEnv;
    answers?: boolean[];
    secrets?: ReturnType<typeof memorySecrets>;
    logger?: DaemonOptions['logger'];
    features?: DaemonOptions['features'];
    codexHome?: string;
    /** Default: none (no Time Machine changes from tests). */
    tmutil?: string | null;
  } = {},
) {
  const base = tempDir('ar-agent-');
  fs.mkdirSync(path.join(base, 'wt', 'src'), { recursive: true });
  const worktree = fs.realpathSync(path.join(base, 'wt'));
  fs.mkdirSync(path.join(worktree, '.claude'), { recursive: true });
  const hookSettings = '{"hooks":{"PreToolUse":[]}}';
  fs.writeFileSync(path.join(worktree, '.claude', 'settings.json'), hookSettings);
  const answers = [...(options.answers ?? [])];
  const daemon: Daemon = await startDaemon({
    dataDir: path.join(base, 'data'),
    logger: options.logger ?? silent,
    ...(options.features ? { features: options.features } : {}),
    ...(options.codexHome ? { codexHome: options.codexHome } : {}),
    tmutil: options.tmutil ?? null,
    prompt: async () => ({ granted: answers.shift() ?? false, approver: { kind: 'cli', id: 'tty' } }),
    secrets: options.secrets ?? memorySecrets(),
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


/** A stand-in tmutil that records its arguments, one call per line, in `<dir>/tmutil-calls`. */
export function fakeTmutil(): { bin: string; calls: () => string[] } {
  const dir = tempDir('ar-tmutil-');
  const bin = path.join(dir, 'tmutil');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${path.join(dir, 'tmutil-calls')}'\n`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(path.join(dir, 'tmutil-calls')) ? fs.readFileSync(path.join(dir, 'tmutil-calls'), 'utf8').trim().split('\n') : []) };
}
