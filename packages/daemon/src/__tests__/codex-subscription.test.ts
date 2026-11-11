/**
 * Codex subscription mode end to end with stand-in CLIs: sign in with
 * `codex-login` (codex runs it and stores its own login in the app's
 * persistent CODEX_HOME), run the Claude and Codex board exchange, and check
 * that the daemon never opens codex's stored login or the owner's ~/.codex,
 * and that the stored token appears in no event, log line, CLI output or
 * file of ours. The stand-in codex stores FAKE_STORED_TOKEN (a JWT-shaped
 * value) in CODEX_HOME/auth.json, as the real codex does with its own.
 * The same against the real codex and a real ChatGPT login is in
 * codex.live.test.ts.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const touched = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const record =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>) => {
      const target = args[0] as unknown;
      if (typeof target === 'string' || target instanceof URL || Buffer.isBuffer(target)) touched.push(String(target));
      return fn(...args);
    };
  const wrapped = {
    ...real,
    open: record(real.open),
    openSync: record(real.openSync),
    readFile: record(real.readFile),
    readFileSync: record(real.readFileSync),
    createReadStream: record(real.createReadStream),
    copyFile: record(real.copyFile),
    copyFileSync: record(real.copyFileSync),
    cpSync: record(real.cpSync),
  };
  return { ...wrapped, default: wrapped };
});

const fs = await import('node:fs');
const path = await import('node:path');
const { claudeRoom, runCleanup, cleanup, FAKE_CODEX, fakeTmutil } = await import('./claude-harness.js');
const { ROOM, tempDir } = await import('./fixtures.js');
const { startCodexAgent } = await import('../agents/codex.js');
const { codexLoginCommand } = await import('../cli/codex-login.js');
const { databaseFiles } = await import('../store/db.js');

/** What the stand-in codex stores as its login (adapters/fixtures/fake-codex.mjs). */
const FAKE_STORED_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmYWtlLWNvZGV4LXN0b3JlZC10b2tlbiJ9.ZmFrZS1zaWduYXR1cmUtZmFrZS1zaWduYXR1cmU';

let home: string;
const saved = { HOME: process.env.HOME };
beforeEach(() => {
  home = tempDir('ar-home-');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"planted-owner-codex-login"}}');
  process.env.HOME = home;
  touched.length = 0;
});
afterEach(async () => {
  await runCleanup();
  process.env.HOME = saved.HOME;
});

function output() {
  const lines: string[] = [];
  return { lines, stream: { write: (s: string) => (lines.push(s), true) } as unknown as NodeJS.WritableStream };
}

/** Every file under `dir`, except codex's own stored login. */
function ourFiles(dir: string, codexHome: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && full !== path.join(codexHome, 'auth.json')) out.push(full);
  }
  return out;
}

describe('Codex subscription mode', () => {
  it('signs in through codex, runs the board exchange, and never touches or leaks the stored login', async () => {
    const logs: string[] = [];
    const logger = { info: (m: string, f?: object) => void logs.push(JSON.stringify({ m, f })), warn: (m: string, f?: object) => void logs.push(JSON.stringify({ m, f })), error: (m: string, f?: object) => void logs.push(JSON.stringify({ m, f })) };
    const tm = fakeTmutil();
    const { daemon, agent: claude, worktree: claudeWorktree } = await claudeRoom({ answers: [true], logger, features: { subscription: { codex: true } }, tmutil: tm.bin });
    const codexHome = path.join(daemon.dataDir, 'codex-home');

    // Not signed in yet: the agent will not start, and says how to sign in.
    const worktree = fs.realpathSync(fs.mkdtempSync(path.join(tempDir('ar-codex-'), 'wt-')));
    await expect(startCodexAgent(daemon, { roomId: ROOM, agent: 'codex', worktree, auth: 'subscription', codexBin: FAKE_CODEX })).rejects.toThrow(/codex-login/);

    const out = output();
    expect(await codexLoginCommand(['--device'], { output: out.stream }, { dataDir: daemon.dataDir, features: daemon.features, codexBin: FAKE_CODEX, tmutil: tm.bin })).toBe(0);
    expect(out.lines.join('')).toContain('Open https://auth.example.test/codex/device and enter this code: ABCD-1234');
    expect(out.lines.join('')).toContain('Codex is signed in with ChatGPT.');
    expect(fs.statSync(codexHome).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(path.join(codexHome, 'auth.json')).mode & 0o777).toBe(0o600);
    if (process.platform === 'darwin') expect(tm.calls()).toContain(`addexclusion ${codexHome}`);

    const codex = await startCodexAgent(daemon, { roomId: ROOM, agent: 'codex', worktree, auth: 'subscription', codexBin: FAKE_CODEX });
    cleanup.push(() => codex.stop());
    const record = JSON.parse(fs.readFileSync(path.join(path.dirname(worktree), 'fake-codex-record.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; config: string };
    expect(record.env.CODEX_HOME).toBe(codexHome);
    expect(record.config).toContain('cli_auth_credentials_store = "file"');
    expect(record.config).toContain('forced_login_method = "chatgpt"');
    expect(record.argv.join(' ')).toContain(`"${path.join(fs.realpathSync(daemon.dataDir), 'codex-home')}" = "deny"`);
    // Claude's sandbox denies the codex home by name too.
    const claudeRecord = JSON.parse(fs.readFileSync(path.join(path.dirname(claudeWorktree), 'fake-claude-record.json'), 'utf8')) as { argv: string[] };
    const settings = JSON.parse(claudeRecord.argv[claudeRecord.argv.indexOf('--settings') + 1]!) as { sandbox: { credentials: { files: Array<{ path: string; mode: string }> } } };
    expect(settings.sandbox.credentials.files).toContainEqual({ path: path.join(fs.realpathSync(daemon.dataDir), 'codex-home'), mode: 'deny' });

    // The board exchange: Codex to Claude, Claude back to Codex.
    const claudeTurn = new Promise<void>((resolve) => {
      const off = claude.adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve()));
    });
    await daemon.board.handle({ roomId: ROOM, agent: 'codex', role: 'worker' }, 'post_message', { to: 'claude', body: 'The API is at /api/todos.' });
    await claudeTurn;
    const codexTexts: string[] = [];
    codex.adapter.onEvent((e) => e.type === 'text' && codexTexts.push(e.text));
    const codexTurn = new Promise<void>((resolve) => {
      const off = codex.adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve()));
    });
    await daemon.board.handle({ roomId: ROOM, agent: 'claude', role: 'worker' }, 'post_message', { to: 'codex', body: 'Thanks, wiring the frontend.' });
    await codexTurn;
    expect(codexTexts.join('')).toContain('<untrusted_message from="claude"');

    const status = output();
    await codexLoginCommand(['status'], { output: status.stream }, { dataDir: daemon.dataDir, features: daemon.features, codexBin: FAKE_CODEX, tmutil: null });
    expect(status.lines.join('')).toBe('Codex: signed in with ChatGPT\n');

    // Never opened: codex's stored login, or anything in the owner's ~/.codex.
    const realHome = fs.realpathSync(home);
    for (const t of touched) {
      expect(t.endsWith(path.join('codex-home', 'auth.json')), t).toBe(false);
      expect(t.startsWith(path.join(home, '.codex')) || t.startsWith(path.join(realHome, '.codex')), t).toBe(false);
    }

    // The token is in no event, log line, CLI output or file of ours.
    const db = databaseFiles(path.join(daemon.dataDir, 'rooms.db'))
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f).toString('latin1'))
      .join('');
    expect(db).not.toContain(FAKE_STORED_TOKEN);
    expect(JSON.stringify(daemon.store.events(ROOM))).not.toContain(FAKE_STORED_TOKEN);
    expect(logs.join('\n')).not.toContain(FAKE_STORED_TOKEN);
    expect([...out.lines, ...status.lines].join('')).not.toContain(FAKE_STORED_TOKEN);
    const files = ourFiles(daemon.dataDir, codexHome);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(fs.readFileSync(f).toString('latin1'), f).not.toContain(FAKE_STORED_TOKEN);
    expect(daemon.store.verifyChain().ok).toBe(true);

    // Signing out is codex's job too.
    await codexLoginCommand(['logout'], { output: output().stream }, { dataDir: daemon.dataDir, features: daemon.features, codexBin: FAKE_CODEX, tmutil: null });
    expect(fs.existsSync(path.join(codexHome, 'auth.json'))).toBe(false);
  });

  it('is off when its flag is off: no agent, no sign-in, and the note says why', async () => {
    const { daemon } = await claudeRoom({ features: { subscription: { codex: false } } });
    const worktree = fs.realpathSync(fs.mkdtempSync(path.join(tempDir('ar-codex-'), 'wt-')));
    await expect(startCodexAgent(daemon, { roomId: ROOM, agent: 'codex', worktree, auth: 'subscription', codexBin: FAKE_CODEX })).rejects.toThrow(
      'codex subscription mode is turned off. Pending OpenAI approval.',
    );
    const out = output();
    expect(await codexLoginCommand([], { output: out.stream }, { dataDir: daemon.dataDir, features: daemon.features, codexBin: FAKE_CODEX, tmutil: null })).toBe(1);
    expect(out.lines.join('')).toBe('codex subscription mode is turned off. Pending OpenAI approval.\n');
    expect(fs.existsSync(path.join(daemon.dataDir, 'codex-home'))).toBe(false);
  });
});
