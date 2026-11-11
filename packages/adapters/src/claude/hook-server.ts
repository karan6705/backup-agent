/**
 * The daemon end of the PreToolUse hook: a local socket that takes one
 * permission request per connection and answers allow or deny.
 *
 * - A Unix socket in an owner-only (0700) folder, itself 0600; a named pipe
 *   on Windows. No TCP port, so nothing on the network can reach it.
 * - Each session gets a random 32-byte token, passed to its hook through the
 *   environment. A request without a known token is denied.
 * - It accepts only permission requests. There is no way to approve anything
 *   through it (see hook-protocol.ts), so an agent that finds its own token
 *   gains nothing it could not get by calling a tool.
 * - Fails closed: a malformed, oversized or slow request, an unknown tool
 *   input, or a handler that throws or hangs is answered with deny.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import type { PermissionAnswer, PermissionHandler } from '../adapter.js';
import { ClaudeHookInput, HookRequest, MAX_HOOK_REQUEST_BYTES, type HookResponse } from './hook-protocol.js';
import { mapClaudeToolCall } from './tools.js';

export interface HookServerOptions {
  /** Owner-only folder for the socket (Unix). Created 0700 if missing. */
  dir: string;
  /** How long a handler may take: longer than the approval window. Default 15.5 minutes. */
  decisionTimeoutMs?: number;
  /** How long a client may take to send its request. Default 10 seconds. */
  readTimeoutMs?: number;
}

/** Unix socket paths are limited to about 104 bytes (macOS) or 108 (Linux). */
const MAX_SOCKET_PATH = 100;

const digest = (token: string) => createHash('sha256').update(token).digest();

export class HookServer {
  /** Set when listen() had to make a short socket folder in /tmp. */
  private fallbackDir: string | undefined;
  private readonly handlers = new Map<string, { digest: Buffer; handler: PermissionHandler }>();

  private constructor(
    private readonly server: net.Server,
    readonly endpoint: string,
    private readonly decisionTimeoutMs: number,
    private readonly readTimeoutMs: number,
  ) {}

  static async listen(options: HookServerOptions): Promise<HookServer> {
    let endpoint: string;
    let fallbackDir: string | undefined;
    if (process.platform === 'win32') {
      endpoint = `\\\\.\\pipe\\agent-rooms-hooks-${randomBytes(8).toString('hex')}`;
    } else {
      fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(options.dir).isDirectory()) throw new Error(`${options.dir} is not a folder`);
      fs.chmodSync(options.dir, 0o700);
      const name = `h-${randomBytes(4).toString('hex')}.sock`;
      endpoint = path.join(fs.realpathSync(options.dir), name);
      if (Buffer.byteLength(endpoint) > MAX_SOCKET_PATH) {
        // Too long for a socket address: use a fresh owner-only folder in /tmp instead.
        const short = fs.mkdtempSync('/tmp/ar-');
        fs.chmodSync(short, 0o700);
        fallbackDir = short;
        endpoint = path.join(short, name);
      }
    }
    const hooks = new HookServer(
      net.createServer(),
      endpoint,
      options.decisionTimeoutMs ?? 15.5 * 60_000,
      options.readTimeoutMs ?? 10_000,
    );
    hooks.server.on('connection', (socket) => hooks.handle(socket));
    await new Promise<void>((resolve, reject) => {
      hooks.server.once('error', reject);
      hooks.server.listen(endpoint, () => resolve());
    });
    if (process.platform !== 'win32') fs.chmodSync(endpoint, 0o600);
    hooks.fallbackDir = fallbackDir;
    return hooks;
  }

  /** Give a session a token. Its hook's requests go to `handler`. */
  register(handler: PermissionHandler): { token: string; release: () => void } {
    const token = randomBytes(32).toString('hex');
    const key = digest(token).toString('hex');
    this.handlers.set(key, { digest: digest(token), handler });
    return { token, release: () => this.handlers.delete(key) };
  }

  async close(): Promise<void> {
    this.handlers.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    // A short socket folder made because the requested one was too long.
    if (this.fallbackDir) fs.rmSync(this.fallbackDir, { recursive: true, force: true });
  }

  private lookup(token: string): PermissionHandler | undefined {
    const d = digest(token);
    const entry = this.handlers.get(d.toString('hex'));
    return entry && timingSafeEqual(entry.digest, d) ? entry.handler : undefined;
  }

  private handle(socket: net.Socket): void {
    let buffered = Buffer.alloc(0);
    let answered = false;
    const reply = (response: HookResponse) => {
      if (answered) return;
      answered = true;
      clearTimeout(readTimer);
      socket.end(`${JSON.stringify(response)}\n`);
    };
    const deny = (reason: string) => reply({ decision: 'deny', reason });
    const readTimer = setTimeout(() => deny('the hook request did not arrive in time'), this.readTimeoutMs);
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      if (answered) return;
      buffered = Buffer.concat([buffered, chunk]);
      const nl = buffered.indexOf(0x0a);
      if (nl < 0) {
        if (buffered.length > MAX_HOOK_REQUEST_BYTES) deny('the hook request is too large');
        return;
      }
      clearTimeout(readTimer);
      socket.pause();
      void this.decide(buffered.subarray(0, nl).toString('utf8')).then(reply, () => deny('the hook server failed'));
    });
    socket.on('end', () => deny('the hook request was incomplete'));
  }

  private async decide(line: string): Promise<HookResponse> {
    let request: HookRequest;
    try {
      const parsed = HookRequest.safeParse(JSON.parse(line));
      if (!parsed.success) return { decision: 'deny', reason: 'malformed hook request' };
      request = parsed.data;
    } catch {
      return { decision: 'deny', reason: 'the hook request is not JSON' };
    }
    const handler = this.lookup(request.token);
    if (!handler) return { decision: 'deny', reason: 'unknown session' };
    const input = ClaudeHookInput.safeParse(request.input);
    if (!input.success) return { decision: 'deny', reason: 'not a PreToolUse request this server understands' };
    const { tool_name: tool, tool_input: toolInput, tool_use_id: ref, cwd } = input.data;
    const action = mapClaudeToolCall(tool, toolInput, cwd);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<PermissionAnswer>((resolve) => {
      timer = setTimeout(() => resolve({ allow: false, reason: 'no decision in time' }), this.decisionTimeoutMs);
    });
    try {
      const answer = await Promise.race([handler({ tool, ref, action, raw: input.data }), timeout]);
      return { decision: answer.allow === true ? 'allow' : 'deny', reason: String(answer.reason ?? '').slice(0, 1024) };
    } catch {
      return { decision: 'deny', reason: 'the policy engine failed' };
    } finally {
      clearTimeout(timer);
    }
  }
}
