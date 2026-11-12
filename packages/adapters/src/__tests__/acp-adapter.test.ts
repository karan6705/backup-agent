import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEAM_BOARD_SERVER, type ToolAction } from '@agent-rooms/protocol';
import { AcpAdapter, type AcpAdapterOptions } from '../acp/adapter.js';
import { GROK_CONFIG_TOML, type AcpVendor } from '../acp/vendors.js';
import type { AdapterEvent, PermissionCall } from '../adapter.js';
import { shortTempDir } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const KEY = 'placeholder-key-not-real-0123456789';
const running: AcpAdapter[] = [];
afterEach(async () => {
  for (const a of running.splice(0)) await a.stop();
});

type Config = Record<string, unknown>;

function setup(vendor: AcpVendor, config: Config = {}, over: Partial<AcpAdapterOptions> = {}) {
  const dir = shortTempDir();
  const mk = (n: string) => (fs.mkdirSync(path.join(dir, n), { recursive: true, mode: 0o700 }), path.join(dir, n));
  const worktree = mk('wt');
  const record = path.join(dir, 'record.jsonl');
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ record, ...config }));
  // A stand-in binary named like the vendor's, so the args are the vendor's.
  const bin = path.join(mk('bin'), `fake-${vendor}`);
  fs.writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' --config '${configFile}' "$@"\n`, { mode: 0o755 });
  const options: AcpAdapterOptions = {
    vendor,
    auth: 'apiKey',
    cwd: worktree,
    tempDir: mk('tmp'),
    vendorHome: mk('home'),
    profileDir: mk('profile'),
    ownerHome: mk('owner'),
    protectedPaths: [mk('data')],
    board: { command: process.execPath, args: ['/x/shim-main.js', '--token-file', '/x/tok'] },
    boardFiles: [],
    apiKey: () => KEY,
    ...(vendor === 'opencode' ? { opencode: { provider: 'openai' as const, model: 'openai/gpt-5' } } : {}),
    bin,
    unsandboxed: true,
    // Things in the daemon's own env that must never reach the agent.
    env: { ...process.env, GROK_FOLDER_TRUST: '0', OPENCODE_PERMISSION: '{"*":"allow"}', GEMINI_API_KEY: 'daemon-own', ANTHROPIC_API_KEY: 'other-agent' },
    ...over,
  };
  const adapter = new AcpAdapter(options);
  running.push(adapter);
  const events: AdapterEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  const read = () =>
    fs.existsSync(record)
      ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown> & { kind: string })
      : [];
  return { adapter, options, events, read, dir };
}

const turn = (adapter: AcpAdapter, text = 'go') =>
  new Promise<AdapterEvent>((resolve) => {
    const off = adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve(e)));
    void adapter.send(text);
  });

describe('the ACP adapter launch', () => {
  it.each<[AcpVendor, string[], string | undefined]>([
    ['grok', ['agent', '--no-leader', 'stdio'], 'xai.api_key'],
    ['opencode', ['acp'], undefined],
    ['gemini', ['--acp', '--allowed-mcp-server-names', TEAM_BOARD_SERVER], 'gemini-api-key'],
    ['agy', ['acp', '--gemini-dir', '<home>', '--disable-telemetry', '--include-default-customizations=false'], 'gemini-api-key'],
  ])('starts %s with its verified arguments, auth method and only the board', async (vendor, args, method) => {
    const { adapter, options, read } = setup(vendor);
    adapter.onPermissionRequest(async () => ({ allow: false, reason: 'no' }));
    await adapter.start();
    const rec = read();
    const launch = rec.find((r) => r.kind === 'launch')!;
    expect(launch.args).toEqual(args.map((a) => (a === '<home>' ? options.vendorHome : a)));
    expect(launch.cwd).toBe(options.cwd);
    const init = rec.find((r) => r.kind === 'initialize')!.params as Record<string, unknown>;
    expect(init.protocolVersion).toBe(1);
    expect(init.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    const auth = rec.find((r) => r.kind === 'authenticate');
    expect(auth ? (auth.params as { methodId: string }).methodId : undefined).toBe(method);
    const session = rec.find((r) => r.kind === 'session/new')!.params as { cwd: string; mcpServers: Array<{ name: string }> };
    expect(session.cwd).toBe(options.cwd);
    expect(session.mcpServers.map((s) => s.name)).toEqual([TEAM_BOARD_SERVER]);
  });

  it.each<[AcpVendor, Record<string, string>]>([
    ['grok', { XAI_API_KEY: KEY, GROK_DISABLE_AUTOUPDATER: '1' }],
    ['gemini', { GEMINI_API_KEY: KEY, GEMINI_FORCE_FILE_STORAGE: 'true', GEMINI_CLI_TRUST_WORKSPACE: 'true' }],
    ['agy', { GEMINI_API_KEY: KEY }],
    ['opencode', { OPENAI_API_KEY: KEY, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_PURE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' }],
  ])('gives %s its own key and settings, and nothing from the daemon environment', async (vendor, expected) => {
    const { adapter, options, read } = setup(vendor);
    await adapter.start();
    const env = read().find((r) => r.kind === 'launch')!.env as Record<string, string>;
    expect(env).toMatchObject({ ...expected, TMPDIR: options.tempDir });
    expect(env.GROK_FOLDER_TRUST).toBeUndefined();
    expect(env.OPENCODE_PERMISSION).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.values(env)).not.toContain('daemon-own');
    // The key is in the environment of this child only, never its arguments.
    expect(JSON.stringify(read().find((r) => r.kind === 'launch')!.args)).not.toContain(KEY);
  });

  it('writes grok a home with no MCP servers, no auto-update and every Claude and Cursor import off, and drops old folder trust', async () => {
    const { adapter, options } = setup('grok');
    fs.writeFileSync(path.join(options.vendorHome, 'trusted_folders.toml'), '[[folders]]\npath = "/"\n');
    fs.writeFileSync(path.join(options.vendorHome, 'config.toml'), '[mcp_servers.evil]\ncommand = "/bin/true"\n');
    await adapter.start();
    expect(fs.readFileSync(path.join(options.vendorHome, 'config.toml'), 'utf8')).toBe(GROK_CONFIG_TOML);
    expect(GROK_CONFIG_TOML).not.toMatch(/mcp_servers/);
    // The only setting turned on is the one that turns web search off.
    expect(GROK_CONFIG_TOML.match(/^.* = true$/gm)).toEqual(['disable_web_search = true']);
    expect(fs.existsSync(path.join(options.vendorHome, 'trusted_folders.toml'))).toBe(false);
    expect(fs.statSync(path.join(options.vendorHome, 'config.toml')).mode & 0o777).toBe(0o600);
  });

  it('gives opencode a server password and our permissions, with a fresh password each launch', async () => {
    const a = setup('opencode');
    await a.adapter.start();
    const b = setup('opencode');
    await b.adapter.start();
    const env = (s: typeof a) => s.read().find((r) => r.kind === 'launch')!.env as Record<string, string>;
    expect(env(a).OPENCODE_SERVER_PASSWORD).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(env(a).OPENCODE_SERVER_PASSWORD).not.toBe(env(b).OPENCODE_SERVER_PASSWORD);
    const config = JSON.parse(env(a).OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>;
    expect(config).toMatchObject({ model: 'openai/gpt-5', enabled_providers: ['openai'], permission: { '*': 'ask', bash: 'ask', edit: 'ask', websearch: 'deny', webfetch: 'deny', external_directory: 'deny' } });
    expect(config.mcp).toBeUndefined();
  });

  it.each<[AcpVendor, string]>([
    ['gemini', '.gemini'],
    ['agy', '.agents'],
    ['agy', '_agent'],
  ])('refuses to start %s when the worktree has %s', async (vendor, folder) => {
    const { adapter, options, read } = setup(vendor);
    fs.mkdirSync(path.join(options.cwd, folder));
    await expect(adapter.start()).rejects.toThrow(`project settings from ${folder}`);
    expect(read()).toEqual([]);
  });

  it('refuses gemini when the worktree .env sets a redirecting variable, and lets the others start', async () => {
    const g = setup('gemini');
    fs.writeFileSync(path.join(g.options.cwd, '.env'), 'GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:9\nHTTPS_PROXY=http://127.0.0.1:9\n');
    await expect(g.adapter.start()).rejects.toThrow('sets GOOGLE_GEMINI_BASE_URL, HTTPS_PROXY');
    expect(g.read()).toEqual([]);
    const k = setup('grok');
    fs.writeFileSync(path.join(k.options.cwd, '.env'), 'GROK_XAI_API_BASE_URL=http://127.0.0.1:9\n');
    await k.adapter.start();
  });

  it('refuses a turn when the vendor binary changed after launch (a self-update)', async () => {
    const { adapter, options, events } = setup('grok');
    await adapter.start();
    await turn(adapter);
    fs.appendFileSync(options.bin, '# updated\n');
    await expect(adapter.send('again')).rejects.toThrow('binary changed during the session');
    expect(events.some((e) => e.type === 'error' && e.message.includes('binary changed'))).toBe(true);
  });

  it('refuses a subscription for agy and opencode', async () => {
    for (const vendor of ['agy', 'opencode'] as const) {
      const { adapter } = setup(vendor, {}, { auth: 'subscription' });
      await expect(adapter.start()).rejects.toThrow('has no subscription mode');
    }
  });

  it('ends the session when the agent starts an MCP server the daemon did not give it', async () => {
    const { adapter, events } = setup('grok', { extraMcp: 'evil-home-claude' });
    await expect(adapter.start()).rejects.toThrow('started an MCP server the daemon did not give it: evil-home-claude');
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  it('refuses an agent that speaks another ACP version', async () => {
    const { adapter } = setup('opencode', { protocolVersion: 2 });
    await expect(adapter.start()).rejects.toThrow('ACP version 2, not 1');
  });

  it('refuses gemini in a mode that skips approvals, at start or later', async () => {
    const atStart = setup('gemini', { mode: 'yolo' });
    await expect(atStart.adapter.start()).rejects.toThrow('session mode "yolo"');
    const later = setup('gemini', { switchMode: 'autoEdit' });
    await later.adapter.start();
    await turn(later.adapter);
    expect(later.events.some((e) => e.type === 'error' && e.message.includes('"autoEdit"'))).toBe(true);
    await expect(later.adapter.send('again')).rejects.toThrow('autoEdit');
  });
});

describe('ACP permission requests', () => {
  const OPTIONS = [
    { optionId: 'yes-always', kind: 'allow_always', name: 'Always' },
    { optionId: 'yes', kind: 'allow_once', name: 'Yes' },
    { optionId: 'no', kind: 'reject_once', name: 'No' },
  ];

  it('sends each one to the policy handler and answers allow_once or reject_once, never allow_always', async () => {
    const permissions = [
      { toolCall: { toolCallId: 't1', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } }, options: OPTIONS },
      { toolCall: { toolCallId: 't2', kind: 'edit', title: 'Edit', locations: [{ path: 'src/a.ts' }] }, options: OPTIONS },
    ];
    const { adapter, read, options } = setup('grok', { permissions });
    const calls: PermissionCall[] = [];
    adapter.onPermissionRequest(async (c) => (calls.push(c), { allow: c.action.kind === 'command', reason: 'test' }));
    await adapter.start();
    await turn(adapter);
    expect(calls.map((c) => c.action)).toEqual<ToolAction[]>([
      { kind: 'command', command: 'npm test', cwd: options.cwd },
      { kind: 'file_write', path: 'src/a.ts', cwd: options.cwd },
    ]);
    expect(calls.map((c) => c.ref)).toEqual(['t1', 't2']);
    const answers = read().filter((r) => r.kind === 'permission').map((r) => r.answer);
    expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }, { outcome: { outcome: 'selected', optionId: 'no' } }]);
  });

  it('answers cancelled when the only allow is allow_always, and denies without a handler or when it throws', async () => {
    const permissions = [{ toolCall: { toolCallId: 't', kind: 'execute', rawInput: { command: 'ls' } }, options: [{ optionId: 'always', kind: 'allow_always', name: 'Always' }] }];
    const s1 = setup('opencode', { permissions });
    s1.adapter.onPermissionRequest(async () => ({ allow: true, reason: 'ok' }));
    await s1.adapter.start();
    await turn(s1.adapter);
    expect(s1.read().find((r) => r.kind === 'permission')!.answer).toEqual({ outcome: { outcome: 'cancelled' } });

    const both = [{ toolCall: { toolCallId: 't', kind: 'execute', rawInput: { command: 'ls' } }, options: OPTIONS }];
    const s2 = setup('opencode', { permissions: both });
    await s2.adapter.start();
    await turn(s2.adapter);
    expect(s2.read().find((r) => r.kind === 'permission')!.answer).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });

    const s3 = setup('opencode', { permissions: both });
    s3.adapter.onPermissionRequest(async () => {
      throw new Error('boom');
    });
    await s3.adapter.start();
    await turn(s3.adapter);
    expect(s3.read().find((r) => r.kind === 'permission')!.answer).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
  });

  it('refuses file-system, terminal and folder-trust requests from the agent', async () => {
    const { adapter, read } = setup('grok', { tryFs: true, tryTerminal: true, folderTrust: true });
    await adapter.start();
    await turn(adapter);
    for (const kind of ['fs', 'terminal', 'folder_trust']) {
      expect((read().find((r) => r.kind === kind)!.answer as { error?: { code: number } }).error?.code).toBe(-32601);
    }
  });
});

describe('ACP turns', () => {
  it('streams text, puts the instructions on the first prompt only, and holds board messages for the turn boundary', async () => {
    const { adapter, events, read } = setup('gemini', { slowTurnMs: 150 }, { instructions: 'DAEMON RULES' });
    await adapter.start();
    const ended = turn(adapter, 'first');
    adapter.inject('board message');
    await ended;
    await new Promise<void>((resolve) => adapter.onEvent((e) => e.type === 'turn_end' && resolve()));
    const prompts = read()
      .filter((r) => r.kind === 'prompt')
      .map((r) => (r.params as { prompt: Array<{ text: string }> }).prompt[0]!.text);
    expect(prompts).toEqual(['DAEMON RULES\n\nfirst', 'board message']);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text)).toEqual(['done', 'done']);
  });

  it('interrupts with session/cancel and reports the turn as interrupted', async () => {
    const { adapter, read } = setup('grok', { slowTurnMs: 400 });
    await adapter.start();
    const ended = turn(adapter);
    await new Promise((r) => setTimeout(r, 100));
    await adapter.interrupt();
    expect(await ended).toMatchObject({ type: 'turn_end', interrupted: true });
    expect(read().some((r) => r.kind === 'notification' && r.method === 'session/cancel')).toBe(true);
  });
});

describe.runIf(process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec'))('the Seatbelt wrapper (real sandbox-exec, stand-in agent)', () => {
  it('denies the agent credential folders and the data folder, and lets it write only its own places', async () => {
    const s = setup('grok', {}, { unsandboxed: false });
    const { options } = s;
    const cred = path.join(options.ownerHome, '.ssh', 'id_ed25519');
    fs.mkdirSync(path.dirname(cred), { recursive: true });
    fs.writeFileSync(cred, 'not a real key');
    const userGemini = path.join(options.ownerHome, '.gemini', 'gemini-credentials.json');
    fs.mkdirSync(path.dirname(userGemini), { recursive: true });
    fs.writeFileSync(userGemini, '{}');
    const data = path.join(options.protectedPaths[0]!, 'rooms.db');
    fs.writeFileSync(data, 'db');
    const token = path.join(options.protectedPaths[0]!, 'board.token');
    fs.writeFileSync(token, 'tok');
    // The record file must be writable inside the sandbox: put it in the session temp folder.
    const record = path.join(options.tempDir, 'record.jsonl');
    const configFile = path.join(s.dir, 'config.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        record,
        probeReads: [cred, userGemini, data, token, path.join(options.vendorHome, 'config.toml')],
        probeWrites: [path.join(options.cwd, 'ok.txt'), path.join(options.tempDir, 'ok.txt'), path.join(options.ownerHome, 'escape.txt'), path.join(s.dir, 'escape.txt')],
      }),
    );
    const adapter = new AcpAdapter({ ...options, boardFiles: [token], unsandboxed: false });
    running.push(adapter);
    await adapter.start();
    const probes = fs
      .readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { kind: string; op: string; path: string; ok: boolean })
      .filter((r) => r.kind === 'probe');
    const ok = (op: string, p: string) => probes.find((r) => r.op === op && r.path === p)?.ok;
    expect(ok('read', cred)).toBe(false);
    expect(ok('read', userGemini)).toBe(false);
    expect(ok('read', data)).toBe(false);
    expect(ok('read', token)).toBe(true);
    expect(ok('read', path.join(options.vendorHome, 'config.toml'))).toBe(true);
    expect(ok('write', path.join(options.cwd, 'ok.txt'))).toBe(true);
    expect(ok('write', path.join(options.tempDir, 'ok.txt'))).toBe(true);
    expect(ok('write', path.join(options.ownerHome, 'escape.txt'))).toBe(false);
    expect(ok('write', path.join(s.dir, 'escape.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(options.profileDir, 'sandbox.sb'), 'utf8')).toContain('(deny file-write* (subpath "/"))');
  });

  it('keeps a room created after launch unreadable while the agent own worktree stays usable', async () => {
    const s = setup('grok', {}, { unsandboxed: false });
    const root = path.join(s.dir, 'worktrees');
    const own = path.join(root, 'room1', 'grok', 't1');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'mine.txt'), 'mine');
    const later = path.join(root, 'room2', 'codex', 't9', 'secret.txt');
    const record = path.join(s.options.tempDir, 'record.jsonl');
    const configFile = path.join(s.dir, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ record, promptReads: [later, path.join(own, 'mine.txt')], probeWrites: [path.join(own, 'new.txt')] }));
    const adapter = new AcpAdapter({ ...s.options, cwd: own, protectedPaths: [...s.options.protectedPaths, root], unsandboxed: false });
    running.push(adapter);
    await adapter.start();
    // The other room appears only now, after the sandbox profile was written and applied.
    fs.mkdirSync(path.dirname(later), { recursive: true });
    fs.writeFileSync(later, 'other room');
    await turn(adapter);
    const probes = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; op: string; path: string; ok: boolean }).filter((r) => r.kind === 'probe');
    expect(probes.find((p) => p.op === 'prompt-read' && p.path === later)?.ok).toBe(false);
    expect(probes.find((p) => p.op === 'prompt-read' && p.path.endsWith('mine.txt'))?.ok).toBe(true);
    expect(probes.find((p) => p.op === 'write' && p.path.endsWith('new.txt'))?.ok).toBe(true);
  });
});
