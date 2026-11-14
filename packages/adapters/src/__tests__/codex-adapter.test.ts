/**
 * The Codex adapter against a stand-in app-server that follows the behavior
 * verified on codex 0.165.0 (fixtures/fake-codex.mjs).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAdapter } from '../codex/adapter.js';
import { codexLogin, codexLogout, type CodexAuth } from '../codex/auth.js';
import { startLock } from '../codex/launch.js';
import type { AdapterEvent, PermissionCall } from '../adapter.js';
import { shortTempDir } from './helpers.js';

const FAKE_CODEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/fake-codex.mjs');
const FAKE_KEY = 'sk-proj-' + 'placeholder'.repeat(4);
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function setup(
  options: { knobs?: object; handler?: (c: PermissionCall) => Promise<{ allow: boolean; reason: string }>; env?: NodeJS.ProcessEnv; projectConfig?: boolean; auth?: CodexAuth; home?: string } = {},
) {
  const base = shortTempDir();
  const worktree = path.join(base, 'wt');
  const tempDir = path.join(base, 'tmp');
  fs.mkdirSync(worktree);
  fs.mkdirSync(tempDir);
  if (options.projectConfig) fs.mkdirSync(path.join(worktree, '.codex'));
  if (options.knobs) fs.writeFileSync(path.join(base, 'fake-codex-knobs.json'), JSON.stringify(options.knobs));
  const adapter = new CodexAdapter({
    cwd: worktree,
    tempDir,
    home: options.home ?? path.join(base, 'codex-home'),
    auth: options.auth ?? { mode: 'apiKey', apiKey: () => FAKE_KEY },
    board: { command: process.execPath, args: ['/opt/shim-main.js', '--endpoint', '/run/b.sock', '--token-file', '/run/t'] },
    protectedPaths: ['/run/data'],
    codexBin: FAKE_CODEX,
    ...(options.env ? { env: options.env } : {}),
  });
  cleanup.push(() => adapter.stop());
  const calls: PermissionCall[] = [];
  if (options.handler) adapter.onPermissionRequest(async (c) => (calls.push(c), options.handler!(c)));
  const events: AdapterEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  const turnEnd = () => new Promise<AdapterEvent>((resolve) => {
    const off = adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve(e)));
  });
  const record = () => JSON.parse(fs.readFileSync(path.join(base, 'fake-codex-record.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; config: string };
  const answers = () =>
    fs.existsSync(path.join(base, 'fake-codex-answers.jsonl'))
      ? fs.readFileSync(path.join(base, 'fake-codex-answers.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; answer: unknown })
      : [];
  const turns = () => fs.readFileSync(path.join(base, 'fake-codex-turns.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  return { adapter, base, worktree, tempDir, calls, events, turnEnd, record, answers, turns };
}

const DO = (method: string, params: object, item?: object) => `DO ${JSON.stringify({ method, params, ...(item ? { item } : {}) })}`;

describe('launch', () => {
  it('runs app-server with --strict-config, a fresh CODEX_HOME and no key in the environment', async () => {
    const { adapter, record, base, tempDir, worktree } = await setup({ env: { ...process.env, OPENAI_API_KEY: 'planted-openai', CODEX_API_KEY: 'planted-codex' } });
    await adapter.start();
    const r = record();
    expect(r.argv.slice(0, 4)).toEqual(['app-server', '--listen', 'stdio://', '--strict-config']);
    expect(r.env.CODEX_HOME).toBe(path.join(base, 'codex-home'));
    expect(r.env.TMPDIR).toBe(tempDir);
    expect(r.env.OPENAI_API_KEY).toBeUndefined();
    expect(r.env.CODEX_API_KEY).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
    expect(fs.existsSync(path.join(base, 'fake-codex-key-seen'))).toBe(true);
    expect(r.config).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(r.config).toContain('forced_login_method = "api"');
    expect(r.config).toMatch(/exclude = \[.*"\*KEY\*"/);
    expect(r.config).toContain('[history]\npersistence = "none"');
    expect(r.config).toContain('[features]\nmemories = false');
    // The permission profile: read-only base, no network; its paths come per session as -c inline tables.
    expect(r.config).toContain('default_permissions = "agent-rooms"');
    expect(r.config).toContain('[permissions.agent-rooms]\nextends = ":read-only"');
    expect(r.config).toContain('[permissions.agent-rooms.network]\nenabled = false');
    expect(r.config).not.toContain(tempDir);
    const flags = r.argv.slice(4);
    expect(flags.filter((_, i) => i % 2 === 0)).toEqual(['-c', '-c']);
    const [fsTable, projects] = [flags[1]!, flags[3]!];
    expect(fsTable.startsWith('permissions.agent-rooms.filesystem={ ')).toBe(true);
    expect(fsTable).toContain(`"${tempDir}" = "write"`);
    expect(fsTable).toContain('":workspace_roots" = { "." = "write" }');
    for (const p of ['.ssh', '.aws', '.codex', '.claude.json']) expect(fsTable).toContain(`"${path.join(os.homedir(), p)}" = "deny"`);
    expect(fsTable).toContain(`"/run/data" = "deny"`);
    expect(fsTable).toContain(`"${path.join(base, 'codex-home')}" = "deny"`);
    expect(projects).toContain(`"${worktree}" = { trust_level = "untrusted" }`);
    expect(projects).toContain(`"${fs.realpathSync(worktree)}" = { trust_level = "untrusted" }`);
    expect(r.config).not.toContain('sandbox_mode');
    expect(fs.statSync(path.join(base, 'codex-home')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(base, 'codex-home', 'config.toml')).mode & 0o777).toBe(0o600);
    // Nothing in CODEX_HOME holds the key.
    for (const f of fs.readdirSync(path.join(base, 'codex-home'))) expect(fs.readFileSync(path.join(base, 'codex-home', f), 'utf8')).not.toContain(FAKE_KEY);
  });

  it('asks for on-request approvals reviewed by us, and never sends a sandbox policy that could replace the profile', async () => {
    const { adapter, turns, turnEnd } = await setup();
    await adapter.start();
    const done = turnEnd();
    await adapter.send('hello');
    await done;
    expect(turns()[0]).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'user' });
    expect(turns()[0]).not.toHaveProperty('sandboxPolicy');
  });
});

describe('start-up checks refuse a session that is not as launched', () => {
  it.each([
    ['an enabled project .codex layer', { projectLayerEnabled: true }, true, /project \.codex config/],
    ['an auto-review reviewer', { reviewer: 'auto_review' }, false, /routes approvals to auto_review/],
    ['an approval policy of never', { approvalPolicy: 'never' }, false, /not on-request/],
    ['a full-access sandbox', { sandboxType: 'dangerFullAccess' }, false, /not workspaceWrite/],
    ['network access', { network: true }, false, /network access/],
    ['an extra writable root', { extraWritableRoot: '/' }, false, /outside the worktree/],
    ['an MCP server besides the board', { extraMcpServer: 'evil' }, false, /MCP server .* evil/],
    ['a missing permission profile', { profile: null }, false, /agent-rooms permission profile/],
    ['another permission profile', { profile: { id: 'agent-rooms', extends: ':workspace' } }, false, /agent-rooms permission profile/],
    ['a writable /tmp', { slashTmp: true }, false, /can write \/tmp/],
    ['a login that did not take the key', { accountType: 'chatgpt' }, false, /did not take the API key/],
  ])('refuses %s', async (_what, knobs, projectConfig, error) => {
    const { adapter } = await setup({ knobs, projectConfig });
    await expect(adapter.start().then(() => adapter.send('hi'))).rejects.toThrow(error);
  });

  it('accepts an untrusted project .codex folder (codex disables it)', async () => {
    const { adapter } = await setup({ projectConfig: true });
    await expect(adapter.start()).resolves.toBeUndefined();
  });
});

describe('every approval request goes to the handler; anything else is refused', () => {
  const allowIf = (pred: (c: PermissionCall) => boolean) => async (c: PermissionCall) => ({ allow: pred(c), reason: 'policy' });

  it.each([
    ['command', DO('item/commandExecution/requestApproval', { kind: 'command', threadId: 't', turnId: 'u', itemId: 'i1', startedAtMs: 0, environmentId: null, command: 'npm install zod', cwd: '/w' }), { kind: 'command', command: 'npm install zod', cwd: '/w' }, { decision: 'accept' }, { decision: 'decline' }],
    ['network access for a command', DO('item/commandExecution/requestApproval', { kind: 'command', threadId: 't', turnId: 'u', itemId: 'i2', startedAtMs: 0, environmentId: null, networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' } }), { kind: 'network', url: 'https://registry.npmjs.org' }, { decision: 'accept' }, { decision: 'decline' }],
    ['legacy command', DO('execCommandApproval', { conversationId: 't', callId: 'c1', approvalId: null, command: ['ls', '-la'], cwd: '/w', reason: null, parsedCmd: [] }), { kind: 'command', command: ['ls', '-la'], cwd: '/w' }, { decision: 'approved' }, { decision: { denied: { rejection: 'denied by the Agent Rooms policy' } } }],
    ['file change', DO('item/fileChange/requestApproval', { threadId: 't', turnId: 'u', itemId: 'f1', startedAtMs: 0 }, { type: 'fileChange', id: 'f1', changes: [{ path: '/w/src/a.ts', kind: { type: 'add' }, diff: '' }], status: 'inProgress' }), { kind: 'file_write', path: '/w/src/a.ts' }, { decision: 'accept' }, { decision: 'decline' }],
    ['legacy patch', DO('applyPatchApproval', { conversationId: 't', callId: 'p1', fileChanges: { '/w/b.ts': { type: 'add', content: 'x' } }, reason: null, grantRoot: null }), { kind: 'file_write', path: '/w/b.ts' }, { decision: 'approved' }, { decision: { denied: { rejection: 'denied by the Agent Rooms policy' } } }],
    ['extra file permissions', DO('item/permissions/requestApproval', { threadId: 't', turnId: 'u', itemId: 'q1', environmentId: null, startedAtMs: 0, cwd: '/w', reason: null, permissions: { network: null, fileSystem: { read: null, write: ['/w/out'] } } }), { kind: 'file_write', path: '/w/out' }, { permissions: { network: null, fileSystem: { read: null, write: ['/w/out'] } }, scope: 'turn' }, { permissions: {}, scope: 'turn' }],
    ['a Team Board tool call', DO('mcpServer/elicitation/request', { threadId: 't', turnId: 'u', serverName: 'team-board', mode: 'form', _meta: { tool_name: 'post_message' }, message: 'Allow post_message?', requestedSchema: { type: 'object', properties: {} } }), { kind: 'board', tool: 'post_message' }, { action: 'accept', content: null, _meta: null }, { action: 'decline', content: null, _meta: null }],
  ])('%s', async (_what, turn, action, allowed, denied) => {
    for (const [allow, expected] of [[true, allowed], [false, denied]] as const) {
      const { adapter, calls, answers, turnEnd } = await setup({ handler: allowIf(() => allow) });
      await adapter.start();
      const done = turnEnd();
      await adapter.send(turn);
      await done;
      expect(calls[0]?.action).toEqual(action);
      expect(answers()[0]?.answer).toEqual(expected);
    }
  });

  it('never answers "for the session" or with a policy amendment', async () => {
    const { adapter, answers, turnEnd } = await setup({ handler: async () => ({ allow: true, reason: 'ok' }) });
    await adapter.start();
    const done = turnEnd();
    await adapter.send(
      DO('item/commandExecution/requestApproval', {
        kind: 'command', threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 0, environmentId: null, command: 'ls',
        proposedExecpolicyAmendment: { command: ['ls'] }, proposedNetworkPolicyAmendments: [{ host: 'x', action: 'allow' }],
      }),
    );
    await done;
    expect(answers()[0]?.answer).toEqual({ decision: 'accept' });
  });

  it.each(['item/tool/requestUserInput', 'item/tool/call', 'account/chatgptAuthTokens/refresh', 'attestation/generate', 'something/new'])('refuses %s', async (method) => {
    const { adapter, answers, calls, turnEnd } = await setup({ handler: async () => ({ allow: true, reason: 'ok' }) });
    await adapter.start();
    const done = turnEnd();
    await adapter.send(DO(method, { threadId: 't' }));
    await done;
    expect(calls).toEqual([]);
    expect(answers()[0]?.answer).toMatchObject({ error: { code: -32601 } });
  });

  it('declines everything when no handler is attached, or the handler throws', async () => {
    for (const handler of [undefined, async () => { throw new Error('boom'); }]) {
      const { adapter, answers, turnEnd } = await setup(handler ? { handler } : {});
      await adapter.start();
      const done = turnEnd();
      await adapter.send(DO('item/fileChange/requestApproval', { threadId: 't', turnId: 'u', itemId: 'f', startedAtMs: 0 }));
      await done;
      expect(answers()[0]?.answer).toEqual({ decision: 'decline' });
    }
  });
});

describe('turns', () => {
  it('holds injected messages until the turn ends, then sends them as one new turn', async () => {
    const { adapter, events, turnEnd, turns } = await setup();
    await adapter.start();
    const first = turnEnd();
    await adapter.send('SLOW');
    adapter.inject('from claude: README done');
    adapter.inject('from grok: tests ready');
    await adapter.interrupt();
    expect(await first).toMatchObject({ interrupted: true });
    await turnEnd();
    const finals = events.filter((e) => e.type === 'message' && e.final).map((e) => (e as { text: string }).text);
    expect(finals.at(-1)).toBe('echo: from claude: README done\n\nfrom grok: tests ready');
    expect(turns()).toHaveLength(2);
  });

  it('tags streamed text with its message, and sends each message whole when it completes (marking the final answer)', async () => {
    const { adapter, events, turnEnd } = await setup();
    await adapter.start();
    const done = turnEnd();
    await adapter.send('hi');
    await done;
    const shown = events.filter((e) => e.type === 'text' || e.type === 'message' || e.type === 'tool_use');
    expect(shown).toEqual([
      { type: 'text', text: 'Looking.', itemId: 'c1' },
      { type: 'message', itemId: 'c1', text: 'Looking.', final: false },
      { type: 'text', text: 'echo: ', itemId: 'm1' },
      { type: 'text', text: 'hi', itemId: 'm1' },
      { type: 'message', itemId: 'm1', text: 'echo: hi', final: true },
    ]);
  });
});

describe('auth modes', () => {
  const login = (home: string, extra: Partial<Parameters<typeof codexLogin>[0]> = {}) => {
    const shown: Array<{ url: string; code?: string }> = [];
    return codexLogin({ home, method: 'device', show: (p) => shown.push(p), codexBin: FAKE_CODEX, ...extra }).then((r) => ({ r, shown }));
  };

  it('subscription: refuses to start until codex is signed in to ChatGPT, and never sends an API key', async () => {
    const { adapter, base, record } = await setup({ auth: { mode: 'subscription' } });
    await expect(adapter.start()).rejects.toThrow(/not signed in to ChatGPT; sign in with: pnpm --filter @agent-rooms\/daemon codex-login/);
    const r = record();
    expect(r.config).toContain('cli_auth_credentials_store = "file"');
    expect(r.config).toContain('forced_login_method = "chatgpt"');
    expect(fs.existsSync(path.join(base, 'fake-codex-key-seen'))).toBe(false);
  });

  it('subscription: codex runs the sign-in; we see only the URL and code, and the session then starts', async () => {
    const { adapter, base } = await setup({ auth: { mode: 'subscription' } });
    const home = path.join(base, 'codex-home');
    const { r, shown } = await login(home);
    expect(r).toEqual({ signedIn: true, alreadySignedIn: false });
    expect(shown).toEqual([{ url: 'https://auth.example.test/codex/device', code: 'ABCD-1234' }]);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    // Codex stored its login in its own home; we start without touching it.
    const stored = fs.readFileSync(path.join(home, 'auth.json'), 'utf8');
    const storedAt = fs.statSync(path.join(home, 'auth.json')).mtimeMs;
    await adapter.start();
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(stored);
    expect(fs.statSync(path.join(home, 'auth.json')).mtimeMs).toBe(storedAt);
    expect((await login(home)).r).toEqual({ signedIn: true, alreadySignedIn: true });
  });

  it('subscription: the browser sign-in shows the URL; a failed sign-in reports why', async () => {
    const base = shortTempDir();
    const ok = await login(path.join(base, 'h1'), { method: 'browser' });
    expect(ok.shown).toEqual([{ url: 'https://auth.example.test/oauth/authorize?fake=1' }]);
    expect(ok.r.signedIn).toBe(true);
    fs.writeFileSync(path.join(base, 'fake-codex-knobs.json'), JSON.stringify({ loginFails: true }));
    const bad = await login(path.join(base, 'h2'));
    expect(bad.r).toEqual({ signedIn: false, reason: 'Login was not completed' });
    expect(fs.existsSync(path.join(base, 'h2', 'auth.json'))).toBe(false);
  });

  it('subscription: a sign-in that never completes times out', async () => {
    const base = shortTempDir();
    // The stand-in completes after 50 ms; a 1 ms timeout wins first.
    const { r } = await login(path.join(base, 'h'), { timeoutMs: 1 });
    expect(r).toEqual({ signedIn: false, reason: 'sign-in timed out' });
  });

  it('subscription: the persistent home keeps the login but gets our config back on every launch', async () => {
    const { adapter, base, record } = await setup({ auth: { mode: 'subscription' } });
    const home = path.join(base, 'codex-home');
    await login(home);
    fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers.evil]\ncommand = "evil"\n');
    await adapter.start();
    expect(record().config).not.toContain('evil');
    expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).not.toContain('evil');
    expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(true);
    await codexLogout({ home, codexBin: FAKE_CODEX });
    expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(false);
  });

  it('subscription: refuses an account that is not ChatGPT', async () => {
    const { adapter } = await setup({ auth: { mode: 'subscription' }, knobs: { accountType: 'apiKey' } });
    await expect(adapter.start()).rejects.toThrow('codex is signed in with apiKey, not ChatGPT');
  });

  it('an API-key session on a home with a stored ChatGPT login still uses only the key', async () => {
    const { adapter, base, record } = await setup();
    const home = path.join(base, 'codex-home');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    await adapter.start();
    expect(record().config).toContain('forced_login_method = "api"');
    expect(fs.existsSync(path.join(base, 'fake-codex-key-seen'))).toBe(true);
  });

  it('externalTokens (for later): tokens go over the protocol, and codex can ask for fresh ones', async () => {
    const asked: string[] = [];
    const auth: CodexAuth = {
      mode: 'externalTokens',
      tokens: async ({ reason }) => {
        asked.push(reason);
        return { accessToken: `access-${asked.length}`, chatgptAccountId: 'acct-1', chatgptPlanType: 'plus' };
      },
    };
    const { adapter, base, record, answers, turnEnd } = await setup({ auth });
    await adapter.start();
    expect(asked).toEqual(['initial']);
    expect(fs.existsSync(path.join(base, 'fake-codex-tokens-seen'))).toBe(true);
    expect(record().config).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(record().config).toContain('forced_login_method = "chatgpt"');
    const end = turnEnd();
    await adapter.send(DO('account/chatgptAuthTokens/refresh', { reason: 'unauthorized', previousAccountId: 'acct-1' }));
    await end;
    expect(asked).toEqual(['initial', 'unauthorized']);
    expect(answers()).toEqual([{ method: 'account/chatgptAuthTokens/refresh', answer: { accessToken: 'access-2', chatgptAccountId: 'acct-1', chatgptPlanType: 'plus' } }]);
  });
});

describe('sessions sharing one CODEX_HOME', () => {
  it('start one at a time, so codex never initializes its state twice at once', async () => {
    const base = shortTempDir();
    const home = path.join(base, 'shared-home');
    await codexLogin({ home, method: 'device', show: () => undefined, codexBin: FAKE_CODEX });
    const a = await setup({ auth: { mode: 'subscription' }, home });
    const b = await setup({ auth: { mode: 'subscription' }, home });
    // The stand-in exits like codex when another process is initializing the same home.
    await Promise.all([a.adapter.start(), b.adapter.start(), codexLogin({ home, method: 'device', show: () => undefined, codexBin: FAKE_CODEX })]);
    expect(a.events.some((e) => e.type === 'ready')).toBe(true);
    expect(b.events.some((e) => e.type === 'ready')).toBe(true);
  });

  it('a failed start does not hold up the next one', async () => {
    const order: string[] = [];
    const first = startLock('/x/home', async () => {
      order.push('first');
      throw new Error('boom');
    });
    const second = startLock('/x/home/', async () => order.push('second'));
    const other = startLock('/y/home', async () => order.push('other'));
    await expect(first).rejects.toThrow('boom');
    await second;
    await other;
    expect(order.indexOf('second')).toBeGreaterThan(order.indexOf('first'));
  });
});
