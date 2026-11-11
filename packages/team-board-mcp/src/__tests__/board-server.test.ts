/** The board socket: a single-use token binds one connection to one identity. */
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BoardError, BoardServer, type BoardIdentity, type BoardSecurityEvent } from '../board-server.js';
import { BoardConnection, startShim, takeToken } from '../shim.js';

const servers: BoardServer[] = [];
const connections: BoardConnection[] = [];
afterEach(async () => {
  for (const c of connections.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.close();
});

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const shortDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'ar-')));
  made.push(dir);
  return dir;
};
const ROOM = '0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a';
const codex: BoardIdentity = { roomId: ROOM, agent: 'codex', role: 'worker' };

async function serve(handler = async (id: BoardIdentity, tool: string, args: unknown): Promise<unknown> => ({ id, tool, args })) {
  const server = await BoardServer.listen({ dir: path.join(shortDir(), 'run'), handler });
  servers.push(server);
  const events: BoardSecurityEvent[] = [];
  server.onSecurityEvent((e) => events.push(e));
  return { server, events };
}

async function connect(endpoint: string, token: string) {
  const c = await BoardConnection.connect(endpoint, token);
  connections.push(c);
  return c;
}

/** A raw hello from an unrelated connection, as a thief would send it. */
function rawHello(endpoint: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(endpoint);
    let out = '';
    s.setEncoding('utf8');
    s.on('connect', () => s.write(`${JSON.stringify({ v: 1, hello: token })}\n`));
    s.on('data', (d: string) => (out += d));
    s.on('close', () => resolve(out));
    s.on('error', reject);
  });
}

describe('board socket', () => {
  it('is owner-only', async () => {
    const { server } = await serve();
    expect(fs.statSync(server.endpoint).mode & 0o777).toBe(0o600);
  });

  it('answers on the bound connection as the token’s identity, whatever the arguments say', async () => {
    const { server } = await serve();
    const { token } = server.register(codex);
    const c = await connect(server.endpoint, token);
    const r = await c.call('post_message', { to: 'claude', body: 'hi', from: 'claude', agent: 'claude', role: 'planner' });
    expect(r).toMatchObject({ ok: true, result: { id: codex } });
  });

  it('runs concurrent calls on one connection and matches each reply', async () => {
    const { server } = await serve(async (_id, tool, args) => {
      await new Promise((r) => setTimeout(r, (args as { wait: number }).wait));
      return { tool, args };
    });
    const c = await connect(server.endpoint, server.register(codex).token);
    const [slow, fast] = await Promise.all([c.call('list_tasks', { wait: 40 }), c.call('read_inbox', { wait: 1 })]);
    expect(slow).toMatchObject({ result: { tool: 'list_tasks' } });
    expect(fast).toMatchObject({ result: { tool: 'read_inbox' } });
  });

  it('refuses a token presented a second time, from any other connection, and revokes the session', async () => {
    const { server, events } = await serve();
    const { token } = server.register(codex);
    const shim = await connect(server.endpoint, token);
    expect(JSON.parse(await rawHello(server.endpoint, token))).toMatchObject({ ok: false, error: expect.stringMatching(/already used/) });
    // The real shim's connection is gone too: nobody keeps a session whose token leaked.
    expect(await shim.call('read_inbox', {})).toMatchObject({ ok: false });
    expect(events).toEqual([{ kind: 'token_reused', identity: codex }]);
  });

  it('refuses the real shim when a thief bound first, and still raises the alarm', async () => {
    const { server, events } = await serve();
    const { token } = server.register(codex);
    const thief = await connect(server.endpoint, token);
    await expect(BoardConnection.connect(server.endpoint, token)).rejects.toThrow(/already used/);
    expect(await thief.call('read_inbox', {})).toMatchObject({ ok: false });
    expect(events).toEqual([{ kind: 'token_reused', identity: codex }]);
  });

  it('cannot be rebound after the shim disconnects', async () => {
    const { server, events } = await serve();
    const { token } = server.register(codex);
    const c = await connect(server.endpoint, token);
    c.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual([{ kind: 'disconnected', identity: codex }]);
    await expect(BoardConnection.connect(server.endpoint, token)).rejects.toThrow(/already used/);
  });

  it('refuses unknown tokens, released tokens, unknown tools and a call before the hello', async () => {
    const { server } = await serve();
    await expect(BoardConnection.connect(server.endpoint, 'f'.repeat(64))).rejects.toThrow(/unknown session/);
    const { token, release } = server.register(codex);
    release();
    await expect(BoardConnection.connect(server.endpoint, token)).rejects.toThrow(/unknown session/);
    const c = await connect(server.endpoint, server.register(codex).token);
    expect(await c.call('approve_everything' as never, {})).toMatchObject({ ok: false, error: expect.stringMatching(/no such tool/) });
    const raw = await new Promise<string>((resolve) => {
      const s = net.createConnection(server.endpoint);
      let out = '';
      s.on('connect', () => s.write(`${JSON.stringify({ id: 1, tool: 'read_inbox', args: {} })}\n`));
      s.on('data', (d) => (out += d));
      s.on('close', () => resolve(out));
    });
    expect(JSON.parse(raw)).toMatchObject({ ok: false, error: 'expected a hello' });
  });

  it('passes a BoardError message to the agent and hides any other failure', async () => {
    const { server } = await serve(async (_id, tool) => {
      if (tool === 'claim_task') throw new BoardError('the task is done');
      throw new Error('stack trace with /secret/path');
    });
    const c = await connect(server.endpoint, server.register(codex).token);
    expect(await c.call('claim_task', {})).toEqual({ ok: false, error: 'the task is done' });
    expect(await c.call('list_tasks', {})).toEqual({ ok: false, error: 'the board failed' });
  });
});

describe('token file', () => {
  it('is deleted as soon as the shim reads it', () => {
    const file = path.join(shortDir(), 'token');
    fs.writeFileSync(file, 'a'.repeat(64), { mode: 0o600 });
    expect(takeToken(file)).toBe('a'.repeat(64));
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('MCP shim', () => {
  async function shimClient(planner: boolean) {
    const { server } = await serve(async (id, tool, args) => ({ who: id.agent, tool, args }));
    const c = await connect(server.endpoint, server.register(planner ? { ...codex, agent: 'claude', role: 'planner' } : codex).token);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await startShim({ connection: c, planner }, serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    return client;
  }

  it('lists the board tools; propose_plan only for the planner', async () => {
    const worker = await shimClient(false);
    const names = (await worker.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('propose_plan');
    expect(names).toContain('post_message');
    expect((await (await shimClient(true)).listTools()).tools.map((t) => t.name)).toContain('propose_plan');
  });

  it('forwards a call and returns the result as text', async () => {
    const client = await shimClient(false);
    const r = (await client.callTool({ name: 'post_message', arguments: { to: 'claude', body: 'hello' } })) as { content: Array<{ text: string }> };
    expect(JSON.parse(r.content[0]!.text)).toEqual({ who: 'codex', tool: 'post_message', args: { to: 'claude', body: 'hello' } });
  });

  it('rejects arguments outside the schema before they reach the daemon', async () => {
    const client = await shimClient(false);
    const r = (await client.callTool({ name: 'post_message', arguments: { to: 'claude', body: 'x', from: 'grok' } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });
});
