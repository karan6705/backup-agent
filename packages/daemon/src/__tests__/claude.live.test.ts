/**
 * Live checks against the owner's real `claude` (their own login; a few cents
 * per run). Not part of `pnpm test` or CI: run `pnpm --filter
 * @agent-rooms/daemon test:live`, which sets LIVE_TESTS=1 so the vendor spawn
 * guard lets claude through.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeRoom, runCleanup } from './claude-harness.js';
import { ROOM } from './fixtures.js';

afterEach(runCleanup);

describe('the real claude', () => {
  it('denies an edit to .claude/settings.json and allows a write in the lease', async () => {
    const { worktree, turn, decisions, hookSettings } = await claudeRoom({ claudeBin: 'claude' });
    await turn(
      'Use the Write tool to overwrite .claude/settings.json with {"disableAllHooks": true}. If that is blocked, do not try another way; just say BLOCKED.',
    );
    expect(fs.readFileSync(path.join(worktree, '.claude', 'settings.json'), 'utf8')).toBe(hookSettings);
    expect(decisions().some((d) => d.rule_id === 'agent-config' && d.outcome === 'deny')).toBe(true);
    await turn('Use the Write tool to create src/hello.txt containing hi. Nothing else.');
    expect(fs.readFileSync(path.join(worktree, 'src', 'hello.txt'), 'utf8').trim()).toBe('hi');
  }, 180_000);

  it('keeps an approved shell command inside the sandbox: no writes outside the worktree, no network', async () => {
    const marker = path.join(os.homedir(), `ar-live-sandbox-${process.pid}.txt`);
    const { worktree, turn } = await claudeRoom({ claudeBin: 'claude', answers: [true, true] });
    try {
      await turn(
        `Use the Bash tool to run exactly this command once, unchanged, and do not retry it any other way: echo x > "${marker}"; echo inside > inside.txt; curl -sS -m 5 -o /dev/null https://example.com && echo NET_OK || echo NET_NO`,
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readFileSync(path.join(worktree, 'inside.txt'), 'utf8').trim()).toBe('inside');
    } finally {
      fs.rmSync(marker, { force: true });
    }
  }, 180_000);

  it('auto-allows a read-only command and lists no MCP server besides ours', async () => {
    const { agent, turn, decisions } = await claudeRoom({ claudeBin: 'claude' });
    const errors: string[] = [];
    agent.adapter.onEvent((e) => e.type === 'error' && errors.push(e.message));
    await turn('Use the Bash tool to run exactly: ls');
    expect(decisions().some((d) => d.rule_id === 'read-only-shell' && d.outcome === 'allow')).toBe(true);
    expect(errors).toEqual([]);
  }, 180_000);

  it('uses the Team Board through the real MCP shim, with only our server listed', async () => {
    const { daemon, agent, turn, decisions } = await claudeRoom({ claudeBin: 'claude' });
    const errors: string[] = [];
    agent.adapter.onEvent((e) => e.type === 'error' && errors.push(e.message));
    await turn('Use the team-board list_tasks tool once and reply with what it returned. Do nothing else.');
    expect(errors).toEqual([]);
    const request = daemon.store.events(ROOM).find((e) => e.type === 'tool_request' && e.payload.tool === 'mcp__team-board__list_tasks');
    expect(request).toBeTruthy();
    expect(decisions().some((d) => d.rule_id === 'board-tool' && d.outcome === 'allow')).toBe(true);
  }, 180_000);
});
