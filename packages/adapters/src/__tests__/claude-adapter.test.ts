/**
 * The Claude adapter against a stand-in claude that follows the verified
 * 2.1.301 behavior (fixtures/fake-claude.mjs): launch flags and settings, the
 * exact environment, every tool call through the hook server, turn-boundary
 * delivery and interrupt.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeAdapter } from '../claude/adapter.js';
import { HookServer } from '../claude/hook-server.js';
import { HOOK_TIMEOUT_SECONDS, claudeSandboxSettings } from '../claude/launch.js';
import type { AdapterEvent, PermissionCall } from '../adapter.js';
import { shortTempDir } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.resolve(here, '../../fixtures/fake-claude.mjs');
const CLIENT_TS = path.resolve(here, '../claude/hook-client.ts');
/** In tests the client runs from source; in the daemon it is the built dist/claude/hook-client.js. */
const TEST_HOOK_COMMAND = `'${process.execPath}' --experimental-strip-types --no-warnings '${CLIENT_TS}'`;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function setup(handler?: (call: PermissionCall) => Promise<{ allow: boolean; reason: string }>, env: NodeJS.ProcessEnv = process.env) {
  const base = shortTempDir();
  const worktree = path.join(base, 'wt');
  fs.mkdirSync(path.join(worktree, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(worktree, '.claude', 'settings.json'), '{"keep":"me"}');
  const server = await HookServer.listen({ dir: path.join(base, 'run') });
  cleanup.push(() => server.close());
  const record = path.join(base, 'fake-claude-record.json');
  const adapter = new ClaudeAdapter({
    server,
    name: 'claude-test',
    cwd: worktree,
    mode: 'manual',
    claudeBin: FAKE_CLAUDE,
    hookCommand: TEST_HOOK_COMMAND,
    env,
  });
  cleanup.push(() => adapter.stop());
  const calls: PermissionCall[] = [];
  if (handler) adapter.onPermissionRequest(async (call) => (calls.push(call), handler(call)));
  const events: AdapterEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  await adapter.start();
  const turnEnd = () =>
    new Promise<AdapterEvent>((resolve) => {
      const off = adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve(e)));
    });
  const launched = () => JSON.parse(fs.readFileSync(record, 'utf8')) as { argv: string[]; env: Record<string, string> };
  return { adapter, worktree, calls, events, turnEnd, launched };
}

const DO = (tool: string, input: unknown) => `DO ${JSON.stringify({ tool, input })}`;

describe('launch', () => {
  it('passes the verified safety flags and our hook, and nothing that switches hooks off', async () => {
    const { launched } = await setup(async () => ({ allow: false, reason: 'x' }));
    const { argv } = launched();
    const value = (f: string) => argv[argv.indexOf(f) + 1];
    expect(value('--setting-sources')).toBe('');
    expect(argv).toContain('--strict-mcp-config');
    expect(value('--permission-prompts')).toBe('none');
    expect(value('--permission-mode')).toBe('manual');
    expect(value('--tools')).toBe('Bash,Read,Write,Edit,MultiEdit,Glob,Grep,WebFetch');
    for (const f of ['--bare', '--safe-mode', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--allowed-tools', '--allowedTools']) {
      expect(argv).not.toContain(f);
    }
    const settings = JSON.parse(value('--settings')!) as Record<string, unknown>;
    expect(settings).toEqual({
      disableAllHooks: false,
      disableClaudeAiConnectors: true,
      sandbox: claudeSandboxSettings(),
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: TEST_HOOK_COMMAND, timeout: HOOK_TIMEOUT_SECONDS, onFailure: 'block' }] }] },
    });
    expect(HOOK_TIMEOUT_SECONDS).toBeGreaterThan(15 * 60);
  });

  it('gives claude an exact environment: the owner’s HOME and PATH, the hook, and nothing else', async () => {
    const planted = {
      OPENAI_API_KEY: 'planted-openai',
      XAI_API_KEY: 'planted-xai',
      ANTHROPIC_BASE_URL: 'http://proxy.invalid',
      CLAUDE_CODE_SIMPLE: '1',
      CLAUDE_CODE_SAFE_MODE: '1',
      GIT_DIR: '/elsewhere',
      AWS_SECRET_ACCESS_KEY: 'planted-aws',
    };
    const { launched } = await setup(async () => ({ allow: false, reason: 'x' }), { ...process.env, ...planted });
    const { env } = launched();
    for (const key of Object.keys(planted)) expect(env[key], key).toBeUndefined();
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.AR_HOOK_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(env.AR_HOOK_ENDPOINT).toMatch(/\.sock$/);
  });
});

describe('every tool call goes through the handler', () => {
  it('writes only when the handler allows, and passes the translated action', async () => {
    const { adapter, worktree, calls, turnEnd } = await setup(async (call) =>
      call.action.kind === 'file_write' && call.action.path.endsWith('ok.txt') ? { allow: true, reason: 'in lease' } : { allow: false, reason: 'no' },
    );
    let done = turnEnd();
    await adapter.send(DO('Write', { file_path: path.join(worktree, 'ok.txt'), content: 'yes' }));
    await done;
    expect(fs.readFileSync(path.join(worktree, 'ok.txt'), 'utf8')).toBe('yes');
    expect(calls[0]).toMatchObject({ tool: 'Write', action: { kind: 'file_write', path: path.join(worktree, 'ok.txt') } });

    done = turnEnd();
    await adapter.send(DO('Write', { file_path: path.join(worktree, 'no.txt'), content: 'x' }));
    await done;
    expect(fs.existsSync(path.join(worktree, 'no.txt'))).toBe(false);
  });

  it('denies every tool call when no handler is attached', async () => {
    const { adapter, worktree, turnEnd } = await setup();
    const done = turnEnd();
    await adapter.send(DO('Write', { file_path: path.join(worktree, '.claude', 'settings.json'), content: '{}' }));
    await done;
    expect(fs.readFileSync(path.join(worktree, '.claude', 'settings.json'), 'utf8')).toBe('{"keep":"me"}');
  });

  it('denies when the handler throws', async () => {
    const { adapter, worktree, turnEnd } = await setup(async () => {
      throw new Error('boom');
    });
    const done = turnEnd();
    await adapter.send(DO('Write', { file_path: path.join(worktree, 'x.txt'), content: 'x' }));
    await done;
    expect(fs.existsSync(path.join(worktree, 'x.txt'))).toBe(false);
  });
});

describe('turns', () => {
  it('holds injected messages until the turn ends, then delivers them as one turn', async () => {
    const { adapter, events, turnEnd } = await setup(async () => ({ allow: false, reason: 'x' }));
    const first = turnEnd();
    await adapter.send('SLOW');
    adapter.inject('from codex: the API is at /api/todos');
    adapter.inject('from grok: tests are in test/');
    await adapter.interrupt();
    expect(await first).toMatchObject({ type: 'turn_end', interrupted: true });
    await turnEnd();
    const echoes = events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text);
    expect(echoes.join('')).toContain('echo: from codex: the API is at /api/todos\n\nfrom grok: tests are in test/');
  });
});

describe('MCP servers', () => {
  it('always launches with --strict-mcp-config and claude.ai connectors disabled', async () => {
    const { launched } = await setup(async () => ({ allow: false, reason: 'x' }));
    const { argv } = launched();
    expect(argv).toContain('--strict-mcp-config');
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as Record<string, unknown>;
    expect(settings.disableClaudeAiConnectors).toBe(true);
  });

  it('ends the session when it lists any MCP server besides ours', async () => {
    const base = shortTempDir();
    const worktree = path.join(base, 'wt');
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(base, 'fake-claude-knobs.json'), JSON.stringify({ extraMcpServers: ['claude.ai Gmail'] }));
    const server = await HookServer.listen({ dir: path.join(base, 'run') });
    cleanup.push(() => server.close());
    const adapter = new ClaudeAdapter({
      server,
      name: 'mcp-test',
      cwd: worktree,
      mode: 'manual',
      claudeBin: FAKE_CLAUDE,
      hookCommand: TEST_HOOK_COMMAND,
      mcpConfig: JSON.stringify({ mcpServers: { 'team-board': { command: 'node', args: ['x'] } } }),
    });
    cleanup.push(() => adapter.stop());
    const errors: string[] = [];
    adapter.onEvent((e) => e.type === 'error' && errors.push(e.message));
    await expect(adapter.start()).rejects.toThrow(/claude\.ai Gmail/);
    await expect(adapter.send('hi')).rejects.toThrow(/MCP servers/);
    expect(errors[0]).toMatch(/claude\.ai Gmail/);
  });

  it('accepts a session that lists only ours', async () => {
    const base = shortTempDir();
    const worktree = path.join(base, 'wt');
    fs.mkdirSync(worktree);
    const server = await HookServer.listen({ dir: path.join(base, 'run') });
    cleanup.push(() => server.close());
    const adapter = new ClaudeAdapter({
      server,
      name: 'mcp-ok',
      cwd: worktree,
      mode: 'manual',
      claudeBin: FAKE_CLAUDE,
      hookCommand: TEST_HOOK_COMMAND,
      mcpConfig: JSON.stringify({ mcpServers: { 'team-board': { command: 'node', args: ['x'] } } }),
    });
    cleanup.push(() => adapter.stop());
    await expect(adapter.start()).resolves.toBeUndefined();
  });
});
