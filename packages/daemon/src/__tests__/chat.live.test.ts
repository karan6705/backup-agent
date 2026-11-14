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
  it.each(['claude', 'codex', 'agy'] as const)('%s reads the repository and answers in the timeline; an edit is refused', async (vendor) => {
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
