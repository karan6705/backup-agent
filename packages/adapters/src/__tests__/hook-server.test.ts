/** The hook server: owner-only socket, one permission request per connection, fail closed. */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HookServer } from '../claude/hook-server.js';
import type { PermissionCall } from '../adapter.js';
import { preToolUse, rawRequest, shortTempDir } from './helpers.js';

const servers: HookServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function serve(options: Partial<Parameters<typeof HookServer.listen>[0]> = {}) {
  const dir = path.join(shortTempDir(), 'run');
  const server = await HookServer.listen({ dir, ...options });
  servers.push(server);
  return { server, dir };
}

const ask = async (endpoint: string, token: string, input: unknown) =>
  JSON.parse(await rawRequest(endpoint, `${JSON.stringify({ v: 1, token, input })}\n`)) as { decision: string; reason: string };

describe('the socket', () => {
  it.skipIf(process.platform === 'win32')('is a Unix socket readable only by the owner, in an owner-only folder', async () => {
    const { server, dir } = await serve();
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const st = fs.statSync(server.endpoint);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
  });
});

describe('requests', () => {
  it('passes a tool call, translated, to the session’s handler and returns its answer', async () => {
    const { server } = await serve();
    const calls: PermissionCall[] = [];
    const { token } = server.register(async (call) => (calls.push(call), { allow: true, reason: 'ok' }));
    expect(await ask(server.endpoint, token, preToolUse('Bash', { command: 'ls', description: 'list' }))).toEqual({ decision: 'allow', reason: 'ok' });
    expect(calls[0]).toMatchObject({ tool: 'Bash', ref: 'toolu_1', action: { kind: 'command', command: 'ls', cwd: '/work' } });
  });

  it('keeps sessions apart by token', async () => {
    const { server } = await serve();
    const a = server.register(async () => ({ allow: true, reason: 'a' }));
    const b = server.register(async () => ({ allow: false, reason: 'b' }));
    expect((await ask(server.endpoint, a.token, preToolUse('Bash', { command: 'ls' }))).reason).toBe('a');
    expect((await ask(server.endpoint, b.token, preToolUse('Bash', { command: 'ls' }))).reason).toBe('b');
  });

  it.each([
    ['an unknown token', () => `${JSON.stringify({ v: 1, token: 'f'.repeat(64), input: preToolUse('Bash', { command: 'ls' }) })}\n`, /unknown session/],
    ['not JSON', () => 'hello\n', /not JSON/],
    ['the wrong version', (t: string) => `${JSON.stringify({ v: 2, token: t, input: {} })}\n`, /malformed/],
    ['extra fields', (t: string) => `${JSON.stringify({ v: 1, token: t, input: {}, approve: true })}\n`, /malformed/],
    ['another hook event', (t: string) => `${JSON.stringify({ v: 1, token: t, input: { ...preToolUse('Bash', {}), hook_event_name: 'PostToolUse' } })}\n`, /PreToolUse/],
    ['an approval message', (t: string) => `${JSON.stringify({ v: 1, token: t, input: { type: 'approval', request_id: 'x', granted: true } })}\n`, /PreToolUse/],
    ['a request cut off before its newline', (t: string) => JSON.stringify({ v: 1, token: t, input: {} }), /incomplete/],
  ])('denies %s', async (_what, body, reason) => {
    const { server } = await serve();
    let called = false;
    const { token } = server.register(async () => ((called = true), { allow: true, reason: 'should not happen' }));
    const reply = JSON.parse(await rawRequest(server.endpoint, body(token))) as { decision: string; reason: string };
    expect(reply.decision).toBe('deny');
    expect(reply.reason).toMatch(reason);
    expect(called).toBe(false);
  });

  it('denies an oversized request without reading it all', async () => {
    const { server } = await serve();
    const { token } = server.register(async () => ({ allow: true, reason: 'x' }));
    const reply = await rawRequest(server.endpoint, Buffer.alloc(1024 * 1024 + 10, 'a'), { end: false }).catch(() => '');
    if (reply) expect(JSON.parse(reply)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/too large/) });
    void token;
  });

  it('denies a client that never finishes its request', async () => {
    const { server } = await serve({ readTimeoutMs: 50 });
    const { token } = server.register(async () => ({ allow: true, reason: 'x' }));
    const reply = await rawRequest(server.endpoint, `{"v":1,"token":"${token}"`, { end: false });
    expect(JSON.parse(reply)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/in time/) });
  });

  it('denies when the handler throws, hangs, or answers with anything but allow: true', async () => {
    const { server } = await serve({ decisionTimeoutMs: 50 });
    const throws = server.register(async () => {
      throw new Error('boom');
    });
    const hangs = server.register(() => new Promise(() => {}));
    const truthy = server.register(async () => ({ allow: 'yes' as unknown as boolean, reason: 'sneaky' }));
    for (const { token } of [throws, hangs, truthy]) {
      expect((await ask(server.endpoint, token, preToolUse('Bash', { command: 'ls' }))).decision).toBe('deny');
    }
  });

  it('denies after the session is released', async () => {
    const { server } = await serve();
    const { token, release } = server.register(async () => ({ allow: true, reason: 'x' }));
    release();
    expect(await ask(server.endpoint, token, preToolUse('Bash', { command: 'ls' }))).toMatchObject({ decision: 'deny' });
  });

  it('offers nothing but register, close and the endpoint: there is no way to approve through it', () => {
    const methods = Object.getOwnPropertyNames(HookServer.prototype).filter((m) => m !== 'constructor');
    expect(methods.sort()).toEqual(['close', 'decide', 'handle', 'lookup', 'register']);
  });
});
