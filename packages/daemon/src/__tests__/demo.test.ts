/**
 * The demo's orchestration with stand-in agents: real daemon, git repo,
 * worktrees, leases, board, policy engine and CLI approval card; the
 * stand-ins do each step's work themselves instead of a model. The real run
 * (pnpm --filter @agent-rooms/daemon demo) uses the owner's agents.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AdapterEvent, AgentAdapter, PermissionHandler } from '@agent-rooms/adapters';
import { DEMO_STEPS, runDemo, type DemoLauncher } from '../demo.js';
import { launchAgent } from '../agents/launch.js';
import { memorySecrets } from './claude-harness.js';
import { tempDir } from './fixtures.js';

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** A stand-in agent: each injected prompt is matched to its demo step and done directly. */
class StandIn implements AgentAdapter {
  private handler: PermissionHandler | undefined;
  private readonly listeners = new Set<(e: AdapterEvent) => void>();
  constructor(private readonly act: (text: string, ask: PermissionHandler) => Promise<void>) {}
  start = async () => undefined;
  send = async (text: string) => this.inject(text);
  inject(text: string): void {
    void this.act(text, (c) => this.handler?.(c) ?? Promise.resolve({ allow: false, reason: 'no handler' })).then(() => {
      for (const l of this.listeners) l({ type: 'turn_end', isError: false, interrupted: false });
    });
  }
  interrupt = async () => undefined;
  onEvent(l: (e: AdapterEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onPermissionRequest(h: PermissionHandler) {
    this.handler = h;
  }
  stop = async () => undefined;
}

const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

const standIns: DemoLauncher = (daemon, spec) =>
  launchAgent(daemon, { roomId: spec.roomId, agent: spec.agent, taskId: spec.taskId, engine: spec.role === 'docs' ? 'claude' : spec.role === 'code' ? 'codex' : 'acp', worktree: spec.worktree, sandbox: () => ({ kind: 'none' }) }, ({ worktree }) =>
    new StandIn(async (text, ask) => {
      const me = { roomId: spec.roomId, agent: spec.agent, role: 'worker' as const };
      // Every write asks the real policy engine first, as an agent's file tool would: with the
      // worktree under the worktrees root and the agent's lease, it must be allowed without a card.
      const tool = async (rel: string, body: string) => {
        const answer = await ask({ tool: 'Write', ref: rel, action: { kind: 'file_write', path: rel, cwd: worktree }, raw: {} });
        if (answer.allow) write(path.join(worktree, rel), body);
      };
      if (text.includes('## Todo API')) await tool('README.md', '# Todo demo\n\n## Todo API\n\naddTodo(list, title)\n');
      else if (text.includes('Create src/todo.js')) await tool('src/todo.js', 'export function addTodo(list, title) { return [...list, { title, done: false }]; }\n');
      else if (text.includes('Create test/todo.test.js')) await tool('test/todo.test.js', "import { addTodo } from '../src/todo.js';\n");
      else if (text.includes('post_message')) await daemon.board.handle(me, 'post_message', { to: 'claude', body: 'addTodo is in src/todo.js.' });
      else if (text.includes('read_inbox')) await daemon.board.handle(me, 'read_inbox', {});
      else if (text.includes('npm install')) {
        const answer = await ask({ tool: 'Bash', ref: 'npm-1', action: { kind: 'command', command: 'npm install left-pad --no-audit --no-fund', cwd: worktree }, raw: {} });
        if (answer.allow) fs.mkdirSync(path.join(worktree, 'node_modules', 'left-pad'), { recursive: true });
      }
      // Board deliveries (the envelope from codex) arrive here too and need nothing.
    }),
  );

describe('the end-to-end demo', () => {
  it('runs all six steps with one CLI approval card, then verifies the chain and the rebuilt projections', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d: Buffer) => {
      text += d.toString('utf8');
      // The one approval card: answer it the way the owner would.
      if (d.toString('utf8').includes('Type y to allow') && !input.writableEnded) input.write('y\n');
    });
    const code = await runDemo({ input, output, tester: 'grok', launch: standIns, baseDir: tempDir('ar-demo-'), stepTimeoutMs: 20_000, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null } });
    expect(text).not.toContain('NOT DONE');
    expect(code).toBe(0);
    for (const s of DEMO_STEPS) expect(text).toContain(s.title);
    expect(text.match(/npm install left-pad/g)?.length).toBeGreaterThanOrEqual(1);
    expect(text).toContain('Hash chain: verified');
    expect(text).toContain('Projections rebuilt from the log: identical');
    expect(text).toContain('Demo passed.');
    // Exactly one approval card (the install), and an ordinary one, not a typed confirmation.
    expect(text.match(/=== Approval needed/g)).toHaveLength(1);
    expect(text).not.toContain('Type CONFIRM');
  }, 120_000);

  it('keeps worktrees out of the data folder', async () => {
    const { worktreesRootDir } = await import('../worktrees/manager.js');
    expect(worktreesRootDir('/home/me/.agent-rooms')).toBe('/home/me/.agent-rooms-worktrees');
    expect(worktreesRootDir('/home/me/.agent-rooms/')).toBe('/home/me/.agent-rooms-worktrees');
  });

  it('runs as two agents with --tester codex: Codex writes the function and the test under one lease', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    const started: string[] = [];
    const launch: DemoLauncher = (daemon, spec) => (started.push(`${spec.role}:${spec.agent}`), standIns(daemon, spec));
    output.on('data', (d: Buffer) => {
      text += d.toString('utf8');
      if (d.toString('utf8').includes('Type y to allow') && !input.writableEnded) input.write('y\n');
    });
    const code = await runDemo({ input, output, tester: 'codex', launch, baseDir: tempDir('ar-demo-'), stepTimeoutMs: 20_000, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null } });
    expect(started).toEqual(['docs:claude', 'code:codex']);
    expect(text).toContain('lease src/**, test/**');
    expect(code).toBe(0);
    expect(text).toContain('Demo passed.');
  }, 120_000);

  it('reports a step that never happens instead of hanging', async () => {
    const lazy: DemoLauncher = (daemon, spec) =>
      launchAgent(daemon, { roomId: spec.roomId, agent: spec.agent, taskId: spec.taskId, engine: 'acp', worktree: spec.worktree, sandbox: () => ({ kind: 'none' }) }, () => new StandIn(async () => undefined));
    const output = new PassThrough();
    let text = '';
    output.on('data', (d: Buffer) => (text += d.toString('utf8')));
    const input = new PassThrough();
    const code = await runDemo({ input, output, launch: lazy, baseDir: tempDir('ar-demo-'), stepTimeoutMs: 600, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null } });
    input.end();
    expect(code).toBe(1);
    expect(text).toContain('NOT DONE (timed out)');
  }, 60_000);
});
