/**
 * PersistentClaudeSession launch options the Agent Rooms Claude adapter
 * depends on: an exact child environment, settings sources, strict MCP config,
 * and the stream-json interrupt (shapes verified against claude 2.1.301).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const mockSpawn = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
}));

const { PersistentClaudeSession } = await import('../persistent-session.js');

function mockProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new Readable({ read() {} }),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn(), writable: true },
    kill: vi.fn(),
    unref: vi.fn(),
    pid: 4242,
    exitCode: null,
    killed: false,
  });
  return proc;
}

async function start(options: ConstructorParameters<typeof PersistentClaudeSession>[0], proc: ReturnType<typeof mockProcess>) {
  const session = new PersistentClaudeSession(options);
  const p = session.start();
  setTimeout(() => proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n'), 5);
  await p;
  return session;
}

describe('Claude launch options', () => {
  let proc: ReturnType<typeof mockProcess>;
  beforeEach(() => {
    proc = mockProcess();
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue(proc);
    process.env.OPENAI_API_KEY = 'planted-openai';
    process.env.CLAUDE_CODE_SIMPLE = '1';
  });
  afterEach(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.CLAUDE_CODE_SIMPLE;
  });

  it('passes exactly the given environment, inheriting nothing', async () => {
    await start({ name: 't', cwd: '/tmp', env: { PATH: '/usr/bin', HOME: '/home/me' } }, proc);
    const env = mockSpawn.mock.calls[0][2].env as Record<string, string>;
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/me' });
  });

  it('still inherits when no environment is given (unchanged engine behavior)', async () => {
    await start({ name: 't', cwd: '/tmp' }, proc);
    expect((mockSpawn.mock.calls[0][2].env as Record<string, string>).OPENAI_API_KEY).toBe('planted-openai');
  });

  it('adds --strict-mcp-config and --setting-sources, empty meaning none', async () => {
    await start({ name: 't', cwd: '/tmp', strictMcpConfig: true, settingSources: [] }, proc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv).toContain('--strict-mcp-config');
    expect(argv[argv.indexOf('--setting-sources') + 1]).toBe('');
  });

  it('interrupts with the stream-json control request', async () => {
    const session = await start({ name: 't', cwd: '/tmp' }, proc);
    session.interrupt('req_1');
    const written = proc.stdin.write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('control_request'));
    expect(written.map((l) => JSON.parse(l))).toEqual([{ type: 'control_request', request_id: 'req_1', request: { subtype: 'interrupt' } }]);
  });

  it('refuses to launch with --bare even when asked', async () => {
    const real = await vi.importActual<typeof import('../engine-spawn.js')>('../engine-spawn.js');
    expect(() => real.assertSafeArgv(['-p', '--bare'])).toThrow(/not allowed/);
  });
});
