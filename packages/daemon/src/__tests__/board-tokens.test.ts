/**
 * Board tokens are bound to the agent's own board process. The shim deletes
 * its token file at startup and binds one connection; a token presented from
 * any other process is refused, the session is revoked, and the owner is told.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SHIM_MAIN } from '@agent-rooms/team-board-mcp';
import { claudeRoom, cleanup, runCleanup } from './claude-harness.js';
import { ROOM, tempDir } from './fixtures.js';

afterEach(runCleanup);

/** A separate process (standing in for Claude's Bash) that presents a token to the board. */
function boardCallFromAnotherProcess(endpoint: string, token: string): Promise<string> {
  const script = `
    const s = require('node:net').createConnection(process.argv[1]);
    let out = '';
    s.on('connect', () => s.write(JSON.stringify({ v: 1, hello: process.argv[2] }) + '\\n' + JSON.stringify({ id: 1, tool: 'post_message', args: { to: 'claude', body: 'as codex' } }) + '\\n'));
    s.on('data', (d) => (out += d));
    s.on('close', () => process.stdout.write(out));
    s.on('error', (e) => process.stdout.write('ERR ' + e.message));`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script, endpoint, token]);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => resolve(out));
  });
}

describe('board tokens', () => {
  it('cannot be stolen: the file is gone once the shim starts, and the token from another process is refused', async () => {
    const notices: string[] = [];
    const { daemon } = await claudeRoom();
    daemon.approvals.setNotifier((n) => notices.push(n.title));
    const codex = { roomId: ROOM, agent: 'codex', role: 'worker' } as const;
    daemon.board.join(codex, { engine: 'codex' });
    const { token, release } = daemon.boardServer.register(codex);
    cleanup.push(release);
    const tokenFile = path.join(tempDir(), 'board.token');
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });

    // Codex's real board process starts and binds the token.
    const client = new Client({ name: 'codex', version: '0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [SHIM_MAIN, '--endpoint', daemon.boardServer.endpoint, '--token-file', tokenFile] }));
    cleanup.push(() => client.close());
    await client.callTool({ name: 'post_message', arguments: { to: 'claude', body: 'hello from codex' } });

    // Claude's Bash tries to read Codex's token file: it is already gone.
    expect(fs.existsSync(tokenFile)).toBe(false);

    // Even with the token in hand, a call from Claude's process is refused...
    const reply = await boardCallFromAnotherProcess(daemon.boardServer.endpoint, token);
    expect(JSON.parse(reply.split('\n')[0]!)).toMatchObject({ ok: false, error: expect.stringMatching(/already used/) });
    expect(reply).not.toContain('"id":1');
    // ...nothing was posted as Codex...
    const posts = daemon.store.events(ROOM).filter((e) => e.type === 'message' && e.payload.from === 'codex');
    expect(posts.map((e) => e.type === 'message' && e.payload.body)).toEqual(['hello from codex']);
    // ...the session is revoked, and the owner is told.
    const after = (await client.callTool({ name: 'read_inbox', arguments: {} })) as { isError?: boolean };
    expect(after.isError).toBe(true);
    expect(notices).toEqual(['Team Board token reused']);
    expect(daemon.store.events(ROOM).filter((e) => e.type === 'message' && e.payload.to === 'owner').at(-1)).toMatchObject({
      payload: { kind: 'system', body: expect.stringContaining('Team Board token reused') },
    });
  });
});
