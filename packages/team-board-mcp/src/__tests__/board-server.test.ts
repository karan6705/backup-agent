/** The board socket: the token is the identity; nothing in a request can change it. */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BoardError, BoardServer, type BoardIdentity } from '../board-server.js';
import { callBoard, startShim } from '../shim.js';

const servers: BoardServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

const shortDir = () => fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'ar-')));
const ROOM = '0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a';

async function serve(handler = async (id: BoardIdentity, tool: string, args: unknown): Promise<unknown> => ({ id, tool, args })) {
  const server = await BoardServer.listen({ dir: path.join(shortDir(), 'run'), handler });
  servers.push(server);
  return server;
}

describe('board socket', () => {
  it('is owner-only', async () => {
    const server = await serve();
    expect(fs.statSync(server.endpoint).mode & 0o777).toBe(0o600);
  });

  it('answers as the identity the token was bound to, whatever the arguments say', async () => {
    const server = await serve();
    const { token } = server.register({ roomId: ROOM, agent: 'codex', role: 'worker' });
    const r = await callBoard(server.endpoint, token, 'post_message', { to: 'claude', body: 'hi', from: 'claude', agent: 'claude', role: 'planner' });
    expect(r).toMatchObject({ ok: true, result: { id: { roomId: ROOM, agent: 'codex', role: 'worker' } } });
  });

  it('refuses unknown tokens, released tokens and unknown tools', async () => {
    const server = await serve();
    const { token, release } = server.register({ roomId: ROOM, agent: 'codex', role: 'worker' });
    expect(await callBoard(server.endpoint, 'f'.repeat(64), 'read_inbox', {})).toEqual({ ok: false, error: 'unknown session' });
    expect(await callBoard(server.endpoint, token, 'approve_everything' as never, {})).toMatchObject({ ok: false, error: expect.stringMatching(/no such tool/) });
    release();
    expect(await callBoard(server.endpoint, token, 'read_inbox', {})).toEqual({ ok: false, error: 'unknown session' });
  });

  it('passes a BoardError message to the agent and hides any other failure', async () => {
    const server = await serve(async (_id, tool) => {
      if (tool === 'claim_task') throw new BoardError('the task is done');
      throw new Error('stack trace with /secret/path');
    });
    const { token } = server.register({ roomId: ROOM, agent: 'codex', role: 'worker' });
    expect(await callBoard(server.endpoint, token, 'claim_task', {})).toEqual({ ok: false, error: 'the task is done' });
    expect(await callBoard(server.endpoint, token, 'list_tasks', {})).toEqual({ ok: false, error: 'the board failed' });
  });
});

describe('MCP shim', () => {
  async function connect(planner: boolean) {
    const server = await serve(async (id, tool, args) => ({ who: id.agent, tool, args }));
    const { token } = server.register({ roomId: ROOM, agent: planner ? 'claude' : 'codex', role: planner ? 'planner' : 'worker' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await startShim({ endpoint: server.endpoint, token, planner }, serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    return client;
  }

  it('lists the board tools; propose_plan only for the planner', async () => {
    const worker = await connect(false);
    const names = (await worker.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('propose_plan');
    expect(names).toContain('post_message');
    const planner = await connect(true);
    expect((await planner.listTools()).tools.map((t) => t.name)).toContain('propose_plan');
  });

  it('forwards a call with the session identity and returns the result as text', async () => {
    const client = await connect(false);
    const r = (await client.callTool({ name: 'post_message', arguments: { to: 'claude', body: 'hello' } })) as { content: Array<{ text: string }> };
    expect(JSON.parse(r.content[0]!.text)).toEqual({ who: 'codex', tool: 'post_message', args: { to: 'claude', body: 'hello' } });
  });

  it('rejects arguments outside the schema before they reach the daemon', async () => {
    const client = await connect(false);
    const r = (await client.callTool({ name: 'post_message', arguments: { to: 'claude', body: 'x', from: 'grok' } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });
});
