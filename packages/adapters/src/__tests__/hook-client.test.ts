/**
 * The hook client Claude Code runs. Anything but an explicit allow must print
 * a deny and exit 2: claude 2.1.301 lets the tool call through on any other
 * non-zero exit (verified), so exit 2 is the only safe failure.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as net from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HookServer } from '../claude/hook-server.js';
import { preToolUse, shortTempDir } from './helpers.js';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../claude/hook-client.ts');
const servers: Array<{ close(): unknown }> = [];

/** A raw socket server that closes its open connections on close. */
async function rawServer(endpoint: string, onConnection: (s: net.Socket) => void) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    onConnection(s);
  });
  server.listen(endpoint);
  await new Promise((r) => server.once('listening', r));
  servers.push({
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(r);
      }),
  });
}
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

/** Runs the client as Claude would: hook input on stdin, endpoint and token in the environment. */
async function runClient(env: Record<string, string>, stdin: string | Buffer = JSON.stringify(preToolUse('Bash', { command: 'ls' }))) {
  // Asynchronous: the server under test lives in this process and must keep running.
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', CLIENT], {
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  const out = stdout ? (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }) : undefined;
  return { code, decision: out?.hookSpecificOutput.permissionDecision, reason: out?.hookSpecificOutput.permissionDecisionReason, stderr };
}

async function serve(answer: { allow: boolean; reason: string }) {
  const server = await HookServer.listen({ dir: path.join(shortTempDir(), 'run') });
  servers.push(server);
  const { token } = server.register(async () => answer);
  return { AR_HOOK_ENDPOINT: server.endpoint, AR_HOOK_TOKEN: token };
}

describe('hook client', () => {
  it('prints allow and exits 0 only on an explicit allow', async () => {
    const r = await runClient(await serve({ allow: true, reason: 'inside lease' }));
    expect(r).toMatchObject({ code: 0, decision: 'allow', reason: 'inside lease' });
  });

  it('prints deny and exits 2 on a deny', async () => {
    const r = await runClient(await serve({ allow: false, reason: 'agents never touch .git' }));
    expect(r).toMatchObject({ code: 2, decision: 'deny' });
    expect(r.reason).toContain('agents never touch .git');
  });

  it.each([
    ['no endpoint or token', async () => ({}), /no daemon endpoint/],
    ['an unreachable daemon', async () => ({ AR_HOOK_ENDPOINT: path.join(shortTempDir(), 'gone.sock'), AR_HOOK_TOKEN: 'a'.repeat(64) }), /not reachable/],
    ['a wrong token', async () => ({ ...(await serve({ allow: true, reason: 'x' })), AR_HOOK_TOKEN: 'b'.repeat(64) }), /unknown session/],
  ])('denies with exit 2 on %s', async (_what, env, reason) => {
    const r = await runClient((await env()) as Record<string, string>);
    expect(r.code).toBe(2);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(reason);
  });

  it('denies with exit 2 when the daemon never answers', async () => {
    const dir = shortTempDir();
    const endpoint = path.join(dir, 'silent.sock');
    await rawServer(endpoint, () => {});
    const r = await runClient({ AR_HOOK_ENDPOINT: endpoint, AR_HOOK_TOKEN: 'a'.repeat(64), AR_HOOK_TIMEOUT_MS: '300' });
    expect(r).toMatchObject({ code: 2, decision: 'deny' });
    expect(r.reason).toMatch(/in time/);
  });

  it('denies with exit 2 on a reply it cannot read, even one that says allow in passing', async () => {
    const dir = shortTempDir();
    const endpoint = path.join(dir, 'odd.sock');
    await rawServer(endpoint, (s) => s.end('allow\n'));
    expect(await runClient({ AR_HOOK_ENDPOINT: endpoint, AR_HOOK_TOKEN: 'a'.repeat(64) })).toMatchObject({ code: 2, decision: 'deny' });
  });

  it('denies with exit 2 on input that is not JSON or is too large', async () => {
    const env = await serve({ allow: true, reason: 'x' });
    expect(await runClient(env, 'not json')).toMatchObject({ code: 2, decision: 'deny' });
    expect(await runClient(env, Buffer.alloc(1024 * 1024 + 1, 'a'))).toMatchObject({ code: 2, decision: 'deny' });
  });
});
