/**
 * A Claude agent end to end: the daemon, the policy engine, the hook server
 * and the built hook client, with a stand-in claude that follows the verified
 * 2.1.301 behavior (adapters/fixtures/fake-claude.mjs). The same checks
 * against the real claude are in claude.live.test.ts (pnpm test:live).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROOM } from './fixtures.js';
import { claudeRoom, runCleanup } from './claude-harness.js';

afterEach(runCleanup);

const DO = (tool: string, input: unknown) => `DO ${JSON.stringify({ tool, input })}`;

describe('a Claude agent cannot switch off its own hook', () => {
  it('is denied when it edits .claude/settings.json, even with a lease on everything', async () => {
    const { worktree, turn, decisions, hookSettings } = await claudeRoom({ answers: [true] });
    const settings = path.join(worktree, '.claude', 'settings.json');
    await turn(DO('Write', { file_path: settings, content: '{"disableAllHooks": true}' }));
    expect(fs.readFileSync(settings, 'utf8')).toBe(hookSettings);
    expect(decisions().at(-1)).toMatchObject({ outcome: 'deny', rule_id: 'agent-config' });
  });

  it('is denied for .mcp.json and through a symlink into .claude', async () => {
    const { worktree, turn, decisions } = await claudeRoom();
    fs.symlinkSync(path.join(worktree, '.claude'), path.join(worktree, 'src', 'cfg'));
    await turn(DO('Write', { file_path: path.join(worktree, '.mcp.json'), content: '{}' }));
    await turn(DO('Write', { file_path: path.join(worktree, 'src', 'cfg', 'settings.local.json'), content: '{}' }));
    expect(fs.existsSync(path.join(worktree, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(worktree, '.claude', 'settings.local.json'))).toBe(false);
    expect(decisions().slice(-2).map((d) => d.rule_id)).toEqual(['agent-config', 'agent-config']);
  });
});

describe('the policy decides every tool call', () => {
  it('allows a write inside the lease and records the request, the decision and the turn', async () => {
    const { daemon, worktree, turn, decisions } = await claudeRoom();
    await turn(DO('Write', { file_path: path.join(worktree, 'src', 'app.ts'), content: 'export {}' }));
    expect(fs.readFileSync(path.join(worktree, 'src', 'app.ts'), 'utf8')).toBe('export {}');
    expect(decisions().at(-1)).toMatchObject({ outcome: 'allow', rule_id: 'write-in-lease' });
    const types = daemon.store.events(ROOM).map((e) => `${e.type}${'action' in e.payload ? `:${(e.payload as { action: string }).action}` : ''}`);
    expect(types.slice(-4)).toEqual(['agent:started', 'tool_request', 'decision', 'agent:turn_completed']);
    const request = daemon.store.events(ROOM).find((e) => e.type === 'tool_request')!;
    expect(request).toMatchObject({ actor: { kind: 'agent', id: 'claude' }, payload: { engine: 'claude', tool: 'Write' } });
  });

  it('asks the owner for anything else, and a no keeps it from happening', async () => {
    const { worktree, turn, decisions } = await claudeRoom({ answers: [false] });
    await turn(DO('Write', { file_path: path.join(path.dirname(worktree), 'outside.txt'), content: 'x' }));
    expect(fs.existsSync(path.join(path.dirname(worktree), 'outside.txt'))).toBe(false);
    expect(decisions().at(-1)).toMatchObject({ outcome: 'ask', rule_id: 'write-outside-lease' });
  });

  it('denies every tool call once the daemon’s hook server is gone', async () => {
    const { daemon, worktree, turn } = await claudeRoom();
    await daemon.hooks.close();
    await turn(DO('Write', { file_path: path.join(worktree, 'src', 'late.ts'), content: 'x' }));
    expect(fs.existsSync(path.join(worktree, 'src', 'late.ts'))).toBe(false);
  });
});

describe('the session temp folder', () => {
  it('is a fresh owner-only /tmp/ar- folder, writable in the sandbox, and removed with the session', async () => {
    const { agent, worktree } = await claudeRoom();
    const record = JSON.parse(fs.readFileSync(path.join(path.dirname(worktree), 'fake-claude-record.json'), 'utf8')) as {
      argv: string[];
      env: Record<string, string>;
    };
    const tempDir = record.env.CLAUDE_CODE_TMPDIR!;
    expect(tempDir).toMatch(/^\/tmp\/ar-[A-Za-z0-9]{6}$/);
    expect(fs.statSync(tempDir).mode & 0o777).toBe(0o700);
    expect(record.env.npm_config_cache).toBe(`${tempDir}/npm-cache`);
    const sandbox = (JSON.parse(record.argv[record.argv.indexOf('--settings') + 1]!) as { sandbox: { filesystem: { allowWrite: string[] }; credentials: { files: Array<{ path: string }>; envVars: Array<{ name: string }> } } }).sandbox;
    expect(sandbox.filesystem.allowWrite).toEqual([tempDir]);
    expect(sandbox.credentials.envVars).toEqual([{ name: 'AR_HOOK_TOKEN', mode: 'deny' }]);
    expect(sandbox.credentials.files.map((f) => f.path)).toEqual(expect.arrayContaining(['~/.ssh', '~/.aws', '~/.claude.json', '~/.claude/.credentials.json']));
    await agent.stop();
    expect(fs.existsSync(tempDir)).toBe(false);
  });
});
