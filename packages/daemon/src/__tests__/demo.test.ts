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
import { fakeNpm } from './fake-npm.js';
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
      for (const l of this.listeners) l({ type: 'turn_end', isError: false, interrupted: false, usage: { input: 10, output: 2, cachedInput: 4 } });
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
      else if (text.includes('request_install')) await daemon.board.handle(me, 'request_install', { manager: 'npm', name: 'left-pad', version: '1.3.0' });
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
    const code = await runDemo({ input, output, tester: 'grok', launch: standIns, baseDir: tempDir('ar-demo-'), stepTimeoutMs: 20_000, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null, npm: fakeNpm().npm } });
    expect(text).not.toContain('NOT DONE');
    expect(code).toBe(0);
    for (const s of DEMO_STEPS) expect(text).toContain(s.title);
    // The card shows what the daemon will run, exactly: package, version, registry, scripts.
    expect(text).toContain('npm install left-pad@1.3.0 from https://registry.npmjs.org/');
    expect(text).toContain('left-pad 1.3.0 (exact)');
    expect(text).toContain('Install scripts: none in the package tree');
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
    const code = await runDemo({ input, output, tester: 'codex', launch, baseDir: tempDir('ar-demo-'), stepTimeoutMs: 20_000, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null, npm: fakeNpm().npm } });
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
    const code = await runDemo({ input, output, launch: lazy, baseDir: tempDir('ar-demo-'), stepTimeoutMs: 600, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null, npm: fakeNpm().npm } });
    input.end();
    expect(code).toBe(1);
    expect(text).toContain('NOT DONE (timed out)');
  }, 60_000);

  it("waits for the agent's turn to end after its step passes, so the turn and its tokens are recorded", async () => {
    // Claude writes the README at once, then keeps going for a while before its turn ends.
    const slow: DemoLauncher = (daemon, spec) =>
      launchAgent(daemon, { roomId: spec.roomId, agent: spec.agent, taskId: spec.taskId, engine: 'claude', worktree: spec.worktree, sandbox: () => ({ kind: 'none' }) }, ({ worktree }) =>
        new StandIn(async () => {
          write(path.join(worktree, 'README.md'), '# Todo demo\n\n## Todo API\n');
          await new Promise((r) => setTimeout(r, 1_500));
        }),
      );
    const output = new PassThrough();
    let text = '';
    output.on('data', (d: Buffer) => (text += d.toString('utf8')));
    const code = await runDemo({ input: new PassThrough(), output, launch: slow, steps: [1], baseDir: tempDir('ar-demo-'), stepTimeoutMs: 20_000, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null } });
    expect(code).toBe(0);
    expect(text).toMatch(/claude\s+1 turns\s+10 in \(4 cached\) \/ 2 out/);
    expect(text).not.toContain('still running');
  }, 60_000);

  it('runs only the steps asked for, starting only the agents they need', async () => {
    const started: string[] = [];
    const launch: DemoLauncher = (daemon, spec) => (started.push(spec.agent), standIns(daemon, spec));
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d: Buffer) => {
      text += d.toString('utf8');
      if (d.toString('utf8').includes('Type y to allow') && !input.writableEnded) input.write('y\n');
    });
    const code = await runDemo({ input, output, tester: 'codex', launch, steps: [6], baseDir: tempDir('ar-demo-'), stepTimeoutMs: 20_000, daemon: { logger: silent, secrets: memorySecrets(), tmutil: null, npm: fakeNpm().npm } });
    expect(started).toEqual(['claude']);
    expect(text).toContain('Step 6:');
    expect(text).not.toContain('Step 1:');
    expect(code).toBe(0);
  }, 60_000);

  it('keeps a failed run for diagnosis: the folder, the transcript, the log and the events, scrubbed', async () => {
    const lazy: DemoLauncher = (daemon, spec) =>
      launchAgent(daemon, { roomId: spec.roomId, agent: spec.agent, taskId: spec.taskId, engine: 'acp', worktree: spec.worktree, sandbox: () => ({ kind: 'none' }) }, () => new StandIn(async () => undefined));
    const output = new PassThrough();
    let text = '';
    output.on('data', (d: Buffer) => (text += d.toString('utf8')));
    const secret = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const code = await runDemo({
      input: new PassThrough(),
      output,
      launch: async (daemon, spec) => (daemon.logger.warn('a log line with a key', { key: secret }), lazy(daemon, spec)),
      steps: [1],
      stepTimeoutMs: 300,
      daemon: { logger, secrets: memorySecrets(), tmutil: null },
    });
    expect(code).toBe(1);
    const kept = /Kept for diagnosis: (\S+)/.exec(text)?.[1];
    expect(kept).toBeDefined();
    for (const f of ['demo-output.txt', 'daemon-log.jsonl', 'events.json', 'repo', 'data']) expect(fs.existsSync(path.join(kept!, f)), f).toBe(true);
    expect(fs.readFileSync(path.join(kept!, 'daemon-log.jsonl'), 'utf8')).toContain('a log line with a key');
    for (const f of ['demo-output.txt', 'daemon-log.jsonl', 'events.json']) expect(fs.readFileSync(path.join(kept!, f), 'utf8')).not.toContain(secret);
    expect(fs.readFileSync(path.join(kept!, 'demo-output.txt'), 'utf8')).toContain('NOT DONE');
    fs.rmSync(kept!, { recursive: true, force: true });
  }, 60_000);
});
