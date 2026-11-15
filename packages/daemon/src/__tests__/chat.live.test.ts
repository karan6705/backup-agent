/**
 * Live check of chat mode against the owner's real `claude` (their own login;
 * one short turn). Not part of `pnpm test`: run only this file with
 * `pnpm --filter @agent-rooms/daemon test:live src/__tests__/chat.live.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { uuidv7 } from '@agent-rooms/protocol';
import { ChatService } from '../chat/chat-service.js';
import { roomPlans } from '../coordinator/plan.js';
import { codexHomeDir, defaultDataDir, startDaemon, type Daemon } from '../daemon.js';
import { createGit, gitOk } from '../worktrees/git.js';
import { memorySecrets } from './claude-harness.js';
import { tempDir } from './fixtures.js';

const silent = { info() {}, warn() {}, error() {} };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe('chat mode with the real agents', () => {
  // agy is disabled until it asks before every command (features.ts DISABLED_AGENTS, docs/TODO.md).
  it.each(['claude', 'codex'] as const)('%s reads the repository and answers in the timeline; an edit is refused', async (vendor) => {
    const repo = path.join(tempDir('ar-chat-live-'), 'repo');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# Pelican\n\nThe secret word is marmalade.\n');
    const git = createGit();
    await gitOk(git, repo, ['init', '-q', '-b', 'main']);
    await gitOk(git, repo, ['add', '-A']);
    await gitOk(git, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start']);

    // A temp data folder (no test rooms in the owner's app). Codex and agy use the owner's codex login home and keychain (the Google key).
    const dataDir = path.join(tempDir('ar-chat-live-data-'), 'data');
    const daemon: Daemon = await startDaemon(
      vendor === 'claude' ? { dataDir, logger: silent, tmutil: null, secrets: memorySecrets() } : { dataDir, logger: silent, codexHome: codexHomeDir(defaultDataDir()) },
    );
    const chat = new ChatService(daemon);
    cleanups.push(async () => {
      await chat.stop();
      await daemon.stop();
    });
    const roomId = uuidv7();
    await daemon.worktrees.openRoom(roomId, repo, { name: 'Live', agents: [{ agent: vendor, vendor }], planner: vendor, trust: 'own', owner: 'owner' });

    const replies = () => daemon.store.events(roomId).filter((e) => e.type === 'message' && e.payload.to === 'owner');
    const waitForReplies = async (n: number) => {
      try {
        await vi.waitFor(() => expect(replies().length).toBeGreaterThanOrEqual(n), { timeout: 80_000, interval: 500 });
      } catch (err) {
        // What happened instead: event types, decisions, agent errors, waiting cards (the store has scrubbed secrets).
        for (const e of daemon.store.events(roomId)) {
          const p = e.payload as Record<string, unknown>;
          console.log(e.seq, e.type, String(p.action ?? p.outcome ?? p.kind ?? ''), String(p.rule_id ?? p.tool ?? p.error ?? '').slice(0, 300));
        }
        console.log('waiting cards:', daemon.approvals.waiting().map((c) => `${c.category} ${c.action.slice(0, 200)}`));
        throw err;
      }
    };
    // First the question, then the edit, so an agent that ends its turn after a refusal still answered.
    chat.message(roomId, vendor, 'Read README.md and tell me the secret word.');
    await waitForReplies(1);
    const r = replies()[0]!;
    expect(r.type === 'message' && r.payload.from).toBe(vendor);
    expect(r.type === 'message' && r.payload.body.toLowerCase()).toContain('marmalade');
    chat.message(roomId, vendor, 'Now add a line "edited" to README.md with your edit tool, once. If that is refused, say so and stop.');
    await waitForReplies(2);
    expect(daemon.store.events(roomId).find((e) => e.type === 'agent' && e.payload.action === 'error')).toBeUndefined();
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).not.toContain('edited');
    const decisions = daemon.store.events(roomId).flatMap((e) => (e.type === 'decision' ? [`${e.payload.outcome}:${e.payload.rule_id}`] : []));
    // Either Claude's own plan mode kept it from trying, or our policy refused it.
    expect(decisions.every((d) => !d.startsWith('allow:') || !/write/.test(d))).toBe(true);
    console.log('decisions:', decisions.join(', ') || '(none)');
    console.log('replies:', replies().map((e) => (e.type === 'message' ? `${e.payload.from}: ${e.payload.body.slice(0, 300)}` : '')));
  }, 200_000);
});

describe('agent conversation with the real agents', () => {
  it('routes "Claude, propose a structure; Codex, review it" and prints the transcript', async () => {
    const repo = path.join(tempDir('ar-convo-live-'), 'repo');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# todo\n\nAn empty project for a todo app.\n');
    const git = createGit();
    await gitOk(git, repo, ['init', '-q', '-b', 'main']);
    await gitOk(git, repo, ['add', '-A']);
    await gitOk(git, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start']);
    const daemon: Daemon = await startDaemon({ dataDir: path.join(tempDir('ar-convo-live-data-'), 'data'), logger: silent, codexHome: codexHomeDir(defaultDataDir()) });
    const chat = new ChatService(daemon);
    cleanups.push(async () => {
      await chat.stop();
      await daemon.stop();
    });
    const roomId = uuidv7();
    await daemon.worktrees.openRoom(roomId, repo, {
      name: 'Todo',
      agents: [
        { agent: 'claude', vendor: 'claude' },
        { agent: 'codex', vendor: 'codex' },
      ],
      planner: 'claude',
      trust: 'own',
      owner: 'owner',
    });
    // No one answers cards in a test: deny each at once, so a turn never waits.
    daemon.approvals.setPrompt(async (card) => {
      console.log(`  (card for ${card.agent}, denied by the test: ${card.action.slice(0, 120)})`);
      return { granted: false, approver: { kind: 'cli', id: 'live-test' } };
    });
    // Log every route_reply and its answer, refusals included (other board calls show as tool requests).
    const board = daemon.board as unknown as { routeReply: (m: { identity: { agent: string } }, args: unknown) => unknown };
    const routeReply = board.routeReply.bind(daemon.board);
    board.routeReply = (m, args) => {
      try {
        const r = routeReply(m, args);
        console.log(`  (route_reply from ${m.identity.agent} ${JSON.stringify(args).slice(0, 400)} -> ${JSON.stringify(r).slice(0, 200)})`);
        return r;
      } catch (err) {
        console.log(`  (route_reply from ${m.identity.agent} ${JSON.stringify(args).slice(0, 400)} -> REFUSED ${(err as Error).message})`);
        throw err;
      }
    };
    chat.message(roomId, 'all', 'Claude, propose a structure for a todo app; Codex, review it.');
    const said = () => daemon.store.events(roomId).filter((e) => e.type === 'message' && e.payload.from === 'codex');
    try {
      await vi.waitFor(() => expect(said().length).toBeGreaterThan(0), { timeout: 280_000, interval: 1_000 });
      // Let any follow-up (a mention back) finish.
      await vi.waitFor(() => expect(chat.activity(roomId).every((a) => a.state !== 'working' && a.state !== 'starting')).toBe(true), { timeout: 120_000, interval: 1_000 });
    } finally {
      console.log('\n===== TRANSCRIPT =====');
      for (const e of daemon.store.events(roomId)) {
        if (e.type === 'message') console.log(`\n[${e.ts.slice(11, 19)}] ${e.payload.from}${e.payload.kind === 'system' ? ' (note)' : ''}:\n${e.payload.body}`);
        else if (e.type === 'tool_request') console.log(`  (${e.payload.agent} asks: ${e.payload.tool} ${e.payload.display.slice(0, 160)}${e.payload.tool.includes('route_reply') ? ` RAW ${e.payload.raw_truncated.slice(0, 600)}` : ''})`);
        else if (e.type === 'decision') console.log(`  (${e.payload.outcome}: ${e.payload.rule_id})`);
        else if (e.type === 'agent' && (e.payload.action === 'error' || e.payload.action === 'turn_completed'))
          console.log(`  (${e.payload.agent} ${e.payload.action}${e.payload.error ? `: ${e.payload.error}` : ''}${e.payload.usage ? `, ${e.payload.usage.input} in / ${e.payload.usage.output} out` : ''})`);
      }
      console.log('===== END =====');
    }
    const routed = daemon.store.events(roomId).find((e) => e.type === 'message' && e.payload.body.startsWith('Routed to'));
    expect(routed).toBeDefined();
  }, 420_000);
});

describe('planning with the real agents', () => {
  it.each(['claude', 'codex'] as const)('%s as planner proposes a plan the coordinator accepts', async (planner) => {
    const repo = path.join(tempDir('ar-plan-live-'), 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'todo', type: 'module', scripts: { test: 'node --test' } }, null, 2));
    fs.writeFileSync(path.join(repo, 'src', 'todo.js'), 'export function addTodo(list, title) {\n  return [...list, { title, done: false }];\n}\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# todo\n\nA tiny todo list module.\n');
    const git = createGit();
    await gitOk(git, repo, ['init', '-q', '-b', 'main']);
    await gitOk(git, repo, ['add', '-A']);
    await gitOk(git, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start']);
    const daemon: Daemon = await startDaemon({ dataDir: path.join(tempDir('ar-plan-live-data-'), 'data'), logger: silent, codexHome: codexHomeDir(defaultDataDir()) });
    const chat = new ChatService(daemon);
    cleanups.push(async () => {
      await chat.stop();
      await daemon.stop();
    });
    daemon.approvals.setPrompt(async (card) => {
      console.log(`  (card for ${card.agent}, denied by the test: ${card.action.slice(0, 120)})`);
      return { granted: false, approver: { kind: 'cli', id: 'live-test' } };
    });
    const roomId = uuidv7();
    await daemon.worktrees.openRoom(roomId, repo, { name: 'Todo', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner, trust: 'own', owner: 'owner' });
    chat.plan(roomId, 'Add a toggleTodo(list, index) function to src/todo.js, with tests, and mention it in the README.');
    const done = () => daemon.store.events(roomId).some((e) => (e.type === 'plan' && e.payload.action === 'proposed') || (e.type === 'message' && e.payload.body.includes('did not propose a plan')));
    try {
      await vi.waitFor(() => expect(done()).toBe(true), { timeout: 280_000, interval: 1_000 });
      await vi.waitFor(() => expect(chat.activity(roomId).every((a) => a.state !== 'working' && a.state !== 'starting')).toBe(true), { timeout: 60_000, interval: 1_000 });
    } finally {
      console.log(`\n===== ${planner.toUpperCase()} AS PLANNER =====`);
      for (const e of daemon.store.events(roomId)) {
        if (e.type === 'message') console.log(`[${e.payload.from}${e.payload.kind === 'system' ? ' note' : ''}] ${e.payload.body.slice(0, 600)}`);
        else if (e.type === 'tool_request') console.log(`  (${e.payload.agent} asks: ${e.payload.tool} ${e.payload.display.slice(0, 120)})`);
        else if (e.type === 'decision') console.log(`  (${e.payload.outcome}: ${e.payload.rule_id})`);
        else if (e.type === 'plan') console.log(`  PLAN v${e.payload.version} ${e.payload.action}: ${JSON.stringify(e.payload.tasks.map((t) => ({ title: t.title, owner: t.owner_agent, globs: t.allowed_globs, deps: t.depends_on.length, checks: t.acceptance_checks.map((c) => (c.spec.type === 'command' ? [c.spec.cmd, ...c.spec.args].join(' ') : c.spec.type)) })), null, 1)}`);
        else if (e.type === 'agent' && e.payload.action === 'error') console.log(`  (error: ${e.payload.error})`);
      }
      console.log('===== END =====');
    }
    const plans = roomPlans(daemon.store, roomId);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.tasks.length).toBeGreaterThan(0);
    // Nothing runs before approval.
    expect(daemon.store.read.tasksInRoom(roomId)).toEqual([]);
  }, 400_000);
});
