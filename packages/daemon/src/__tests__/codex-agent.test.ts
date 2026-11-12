/**
 * A Codex agent end to end through the daemon, with a stand-in app-server
 * that follows the verified codex 0.165.0 behavior (adapters/fixtures/fake-codex.mjs).
 * The same against the real codex is in codex.live.test.ts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AdapterEvent } from '@agent-rooms/adapters';
import { databaseFiles } from '../store/db.js';
import { startCodexAgent } from '../agents/codex.js';
import { claudeRoom, cleanup, FAKE_CODEX, memorySecrets, runCleanup } from './claude-harness.js';
import { fakeNpm } from './fake-npm.js';
import { ROOM, tempDir } from './fixtures.js';

const KEY = 'sk-proj-' + 'Zq8XkP2mR7tN4vB9wL3cY6hJ' + 'Ab3Cd5Ef7Gh9';

afterEach(runCleanup);

async function codexRoom(options: { answers?: boolean[]; key?: boolean } = {}) {
  const lines: string[] = [];
  const secrets = memorySecrets(options.key === false ? {} : { openai: KEY });
  const room = await claudeRoom({ ...(options.answers ? { answers: options.answers } : {}), secrets, npm: fakeNpm({ zod: { version: '3.23.8' } }).npm });
  const worktree = fs.realpathSync(fs.mkdtempSync(path.join(tempDir('ar-codex-'), 'wt-')));
  const codex = await startCodexAgent(room.daemon, { roomId: ROOM, agent: 'codex', worktree, codexBin: FAKE_CODEX });
  cleanup.push(() => codex.stop());
  const turn = async (text: string) => {
    const ended = new Promise<AdapterEvent>((resolve) => {
      const off = codex.adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve(e)));
    });
    await codex.send(text);
    return ended;
  };
  const answers = () =>
    fs.readFileSync(path.join(path.dirname(worktree), 'fake-codex-answers.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { answer: unknown });
  const record = () =>
    JSON.parse(fs.readFileSync(path.join(path.dirname(worktree), 'fake-codex-record.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; config: string };
  return { ...room, codex, codexWorktree: worktree, turn, answers, record, lines };
}

const DO = (method: string, params: object) => `DO ${JSON.stringify({ method, params })}`;
const commandApproval = (command: string) =>
  DO('item/commandExecution/requestApproval', { kind: 'command', threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 0, environmentId: null, command });

describe('a Codex agent', () => {
  it('is recorded with its own sandbox, from the daemon’s launch config', async () => {
    const { daemon, codex, codexWorktree, record } = await codexRoom();
    const r = record();
    const data = fs.realpathSync(daemon.dataDir);
    expect(r.argv.join(' ')).toContain(`"${data}" = "deny"`);
    expect(r.argv.join(' ')).toContain(`"${path.join(data, 'codex-home')}" = "deny"`);
    expect(r.env.TMPDIR).toMatch(/^\/tmp\/ar-[A-Za-z0-9]{6}$/);
    expect(r.env.CODEX_HOME!.startsWith(path.join(daemon.dataDir, 'run'))).toBe(true);
    const started = daemon.store.events(ROOM).filter((e) => e.type === 'agent' && e.payload.agent === 'codex');
    expect(started.map((e) => e.type === 'agent' && e.payload.action)).toEqual(['started']);
    void codex;
    void codexWorktree;
  });

  it('sends every approval request to the policy engine', async () => {
    const { turn, answers, decisions } = await codexRoom({ answers: [false] });
    await turn(commandApproval('git status'));
    await turn(commandApproval('make deploy'));
    expect(answers().map((a) => a.answer)).toEqual([{ decision: 'accept' }, { decision: 'decline' }]);
    expect(decisions().slice(-2).map((d) => [d.rule_id, d.outcome])).toEqual([
      ['read-only-shell', 'allow'],
      ['other-shell', 'ask'],
    ]);
  });

  it('refuses to start without an OpenAI key in the keychain, and says how to add one', async () => {
    await expect(codexRoom({ key: false })).rejects.toThrow(/keys set openai/);
  });

  it('never puts the key in the event log, the environment, CODEX_HOME or a log line', async () => {
    const { daemon, turn, record } = await codexRoom();
    await turn(commandApproval('git status'));
    const r = record();
    expect(JSON.stringify(r)).not.toContain(KEY);
    const home = r.env.CODEX_HOME!;
    for (const f of fs.readdirSync(home)) expect(fs.readFileSync(path.join(home, f), 'utf8')).not.toContain(KEY);
    // The database and its WAL, read as raw bytes while open.
    const bytes = databaseFiles(path.join(daemon.dataDir, 'rooms.db'))
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f).toString('latin1'))
      .join('');
    expect(bytes).not.toContain(KEY);
  });

  it('removes its CODEX_HOME and temp folder when it stops', async () => {
    const { codex, record } = await codexRoom();
    const { env } = record();
    await codex.stop();
    expect(fs.existsSync(env.CODEX_HOME!)).toBe(false);
    expect(fs.existsSync(env.TMPDIR!)).toBe(false);
  });
});

describe('the Phase 0 exit scenario, with stand-in CLIs', () => {
  it('Codex messages Claude through the board, Claude replies, and one package install is approved end to end', async () => {
    const { daemon, agent: claude, codex, codexWorktree, turn, answers } = await codexRoom({ answers: [true] });
    const claudeTexts: string[] = [];
    claude.adapter.onEvent((e) => e.type === 'text' && claudeTexts.push(e.text));
    const claudeTurn = new Promise<void>((resolve) => {
      const off = claude.adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve()));
    });

    // Codex posts through the board as itself; Claude gets it at its next turn boundary.
    await daemon.board.handle({ roomId: ROOM, agent: 'codex', role: 'worker' }, 'post_message', { to: 'claude', body: 'The API is at /api/todos.' });
    await claudeTurn;
    expect(claudeTexts.join('')).toContain('<untrusted_message from="codex"');
    expect(claudeTexts.join('')).toContain('The API is at /api/todos.');

    // Claude answers through the board; idle, Codex takes it as a new turn at once.
    const codexTexts: string[] = [];
    codex.adapter.onEvent((e) => e.type === 'text' && codexTexts.push(e.text));
    const codexTurn = new Promise<void>((resolve) => {
      const off = codex.adapter.onEvent((e) => e.type === 'turn_end' && (off(), resolve()));
    });
    await daemon.board.handle({ roomId: ROOM, agent: 'claude', role: 'worker' }, 'post_message', { to: 'codex', body: 'Thanks, wiring the frontend to it.' });
    await codexTurn;
    expect(codexTexts.join('')).toContain('<untrusted_message from="claude"');

    // Codex's own npm command is declined without a card: agents never run package managers.
    await turn(commandApproval('npm install zod'));
    expect(answers().at(-1)?.answer).toEqual({ decision: 'decline' });
    expect(daemon.store.events(ROOM).filter((e) => e.type === 'approval')).toHaveLength(0);

    // It asks the board instead; the owner approves one card; the daemon installs; codex is told.
    const asked = await daemon.board.handle({ roomId: ROOM, agent: 'codex', role: 'worker' }, 'request_install', { manager: 'npm', name: 'zod' });
    expect(asked).toMatchObject({ status: 'requested' });
    const installed = () => daemon.store.events(ROOM).find((e) => e.type === 'agent' && e.payload.action === 'install_completed');
    await vi.waitFor(() => expect(installed()).toBeDefined(), { timeout: 10_000 });
    expect(fs.existsSync(path.join(codexWorktree, 'node_modules', 'zod', 'package.json'))).toBe(true);
    const types = daemon.store.events(ROOM).map((e) => `${e.type}${'action' in e.payload ? `:${(e.payload as { action: string }).action}` : ''}`);
    for (const t of ['message', 'tool_request', 'decision', 'approval:requested', 'approval:granted', 'agent:install_completed']) expect(types).toContain(t);
    const granted = daemon.store.events(ROOM).filter((e) => e.type === 'approval' && e.payload.action === 'granted');
    expect(granted).toHaveLength(1);
    expect(daemon.store.events(ROOM).some((e) => e.type === 'message' && e.payload.to === 'codex' && e.payload.body.startsWith('Installed zod@3.23.8'))).toBe(true);
    expect(daemon.store.verifyChain().ok).toBe(true);
  });
});
