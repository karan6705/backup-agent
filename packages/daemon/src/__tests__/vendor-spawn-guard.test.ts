/** Tests never launch a real vendor CLI (test-support/vendor-spawn-guard.ts). */
/* eslint-disable no-restricted-imports, no-restricted-syntax -- this test calls exec on purpose, to prove the guard blocks it too */
import { describe, it, expect } from 'vitest';
import * as cp from 'node:child_process';
import * as path from 'node:path';
import { ClaudeAdapter } from '@agent-rooms/adapters';
import { FAKE_CLAUDE } from './claude-harness.js';
import { tempDir } from './fixtures.js';

const blocked = /launch the real .* CLI; vendor binaries run only in the live suite/;

describe('the vendor spawn guard', () => {
  it('is on in this suite', () => {
    expect(process.env.LIVE_TESTS).not.toBe('1');
  });

  it.each([
    ['spawn claude', () => cp.spawn('claude', ['--version'])],
    ['spawnSync codex', () => cp.spawnSync('codex', ['--version'])],
    ['execFile grok', () => cp.execFile('/usr/local/bin/grok', ['--version'])],
    ['execFileSync opencode.cmd', () => cp.execFileSync('C:\\npm\\opencode.cmd', [])],
    ['exec a claude command line', () => cp.exec('claude -p hi')],
    ['a shell running claude', () => cp.spawnSync('/bin/sh', ['-c', 'claude --version'])],
    ['node running the npm package', () => cp.spawnSync(process.execPath, ['/x/node_modules/@anthropic-ai/claude-code/cli.js'])],
    ['the xAI installer path', () => cp.spawnSync('/Users/me/.grok/bin/grok', [])],
    ['the real grok binary', () => cp.spawnSync('/Users/me/.grok/downloads/grok-macos-aarch64', [])],
    ['spawn gemini', () => cp.spawn('gemini', ['--acp'])],
    ['spawn agy', () => cp.spawn('/Users/me/.local/bin/agy', ['acp'])],
    ['the gemini npm bundle under node', () => cp.spawnSync(process.execPath, ['/x/node_modules/@google/gemini-cli/bundle/gemini.js'])],
    ['grok under our Seatbelt wrapper', () => cp.spawnSync('/usr/bin/sandbox-exec', ['-f', '/tmp/p.sb', '/usr/local/bin/grok', 'agent', 'stdio'])],
    ['opencode under our Seatbelt wrapper', () => cp.spawn('/usr/bin/sandbox-exec', ['-f', '/tmp/p.sb', 'opencode', 'acp'])],
  ])('blocks %s', (_what, launch) => {
    expect(launch).toThrow(blocked);
  });

  it('lets ordinary programs and the stand-in claude through', () => {
    expect(cp.spawnSync('git', ['--version']).status).toBe(0);
    expect(cp.spawnSync(process.execPath, ['-e', 'process.exit(0)']).status).toBe(0);
    expect(path.basename(FAKE_CLAUDE)).toBe('fake-claude.mjs');
  });

  it('stops an adapter that was not given a stand-in from starting the real claude', async () => {
    const base = tempDir('ar-guard-');
    const adapter = new ClaudeAdapter({
      server: { endpoint: path.join(base, 'h.sock'), register: () => ({ token: 'a'.repeat(64), release() {} }) } as never,
      name: 'guard',
      cwd: base,
      mode: 'manual',
    });
    await expect(adapter.start()).rejects.toThrow(blocked);
  });
});
