/**
 * The daemon end of the Team Board: a local socket (owner-only Unix socket;
 * a named pipe on Windows, see the blocker in docs/TODO.md).
 *
 * Each agent session gets a single-use token bound to a room, an agent and a
 * role when the daemon launches it. The shim presents the token once, on the
 * connection it keeps for its whole life (wire.ts), and every call on that
 * connection is answered as that identity: no argument names a sender, and no
 * other process can use the connection. A second presentation of a token,
 * from any process, is refused and revokes the session, and the daemon is
 * told, so a stolen token cannot be used quietly.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { BOARD_LIMITS } from './limits.js';
import { isBoardTool, type BoardTool } from './schemas.js';
import { Call, Hello, type BoardResponse, type CallReply, type HelloReply } from './wire.js';

export interface BoardIdentity {
  roomId: string;
  agent: string;
  /** Only a planner may propose a plan. */
  role: 'planner' | 'worker';
}

/** Runs one tool call for an identity. Throw BoardError for a refusal the agent should see. */
export type BoardHandler = (identity: BoardIdentity, tool: BoardTool, args: unknown) => Promise<unknown>;

export class BoardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoardError';
  }
}

export type BoardSecurityEvent =
  | { kind: 'token_reused'; identity: BoardIdentity }
  | { kind: 'disconnected'; identity: BoardIdentity };

interface Session {
  digest: Buffer;
  identity: BoardIdentity;
  state: 'fresh' | 'bound' | 'revoked';
  socket?: net.Socket;
}

const MAX_SOCKET_PATH = 100;
const digest = (token: string) => createHash('sha256').update(token).digest();

export class BoardServer {
  /** Set when listen() had to make a short socket folder in /tmp. */
  private fallbackDir: string | undefined;
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<(e: BoardSecurityEvent) => void>();

  private constructor(
    private readonly server: net.Server,
    readonly endpoint: string,
    private readonly handler: BoardHandler,
    private readonly helloTimeoutMs: number,
  ) {}

  static async listen(options: { dir: string; handler: BoardHandler; helloTimeoutMs?: number }): Promise<BoardServer> {
    let endpoint: string;
    let fallbackDir: string | undefined;
    if (process.platform === 'win32') {
      endpoint = `\\\\.\\pipe\\agent-rooms-board-${randomBytes(8).toString('hex')}`;
    } else {
      fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(options.dir).isDirectory()) throw new Error(`${options.dir} is not a folder`);
      fs.chmodSync(options.dir, 0o700);
      const name = `b-${randomBytes(4).toString('hex')}.sock`;
      endpoint = path.join(fs.realpathSync(options.dir), name);
      if (Buffer.byteLength(endpoint) > MAX_SOCKET_PATH) {
        const short = fs.mkdtempSync('/tmp/ar-');
        fs.chmodSync(short, 0o700);
        fallbackDir = short;
        endpoint = path.join(short, name);
      }
    }
    const board = new BoardServer(net.createServer(), endpoint, options.handler, options.helloTimeoutMs ?? 10_000);
    board.server.on('connection', (socket) => board.handle(socket));
    await new Promise<void>((resolve, reject) => {
      board.server.once('error', reject);
      board.server.listen(endpoint, () => resolve());
    });
    if (process.platform !== 'win32') fs.chmodSync(endpoint, 0o600);
    board.fallbackDir = fallbackDir;
    return board;
  }

  /** Bind a new single-use token to an identity. The daemon calls this when it launches the agent. */
  register(identity: BoardIdentity): { token: string; release: () => void } {
    const token = randomBytes(32).toString('hex');
    const d = digest(token);
    const key = d.toString('hex');
    this.sessions.set(key, { digest: d, identity: { ...identity }, state: 'fresh' });
    return {
      token,
      release: () => {
        this.sessions.get(key)?.socket?.destroy();
        this.sessions.delete(key);
      },
    };
  }

  /** Told when a token is presented twice (and the session revoked) or a bound shim disconnects. */
  onSecurityEvent(listener: (e: BoardSecurityEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    for (const s of this.sessions.values()) s.socket?.destroy();
    this.sessions.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    // A short socket folder made because the requested one was too long.
    if (this.fallbackDir) fs.rmSync(this.fallbackDir, { recursive: true, force: true });
  }

  private emit(e: BoardSecurityEvent): void {
    for (const l of this.listeners) l(e);
  }

  private lookup(token: string): Session | undefined {
    const d = digest(token);
    const s = this.sessions.get(d.toString('hex'));
    return s && timingSafeEqual(s.digest, d) ? s : undefined;
  }

  private handle(socket: net.Socket): void {
    let buffered = Buffer.alloc(0);
    let session: Session | undefined;
    const send = (o: HelloReply | CallReply) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(o)}\n`);
    };
    const refuse = (error: string) => {
      send({ ok: false, error });
      socket.end();
      socket.destroySoon?.();
    };
    const helloTimer = setTimeout(() => refuse('no hello in time'), this.helloTimeoutMs);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (session && session.socket === socket && session.state === 'bound') {
        session.state = 'revoked';
        session.socket = undefined;
        this.emit({ kind: 'disconnected', identity: { ...session.identity } });
      }
    });
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const nl = buffered.indexOf(0x0a);
        if (nl < 0) {
          if (buffered.length > BOARD_LIMITS.maxRequestBytes) refuse('the request is too large');
          return;
        }
        const line = buffered.subarray(0, nl).toString('utf8');
        buffered = buffered.subarray(nl + 1);
        if (!session) {
          clearTimeout(helloTimer);
          session = this.hello(line, socket);
          if (!session) return;
          send({ ok: true });
        } else {
          void this.call(session, line).then(send);
        }
      }
    });
  }

  /** Bind the connection to the token's session, or refuse it. */
  private hello(line: string, socket: net.Socket): Session | undefined {
    let token: string;
    try {
      const parsed = Hello.safeParse(JSON.parse(line));
      if (!parsed.success) {
        socket.end(`${JSON.stringify({ ok: false, error: 'expected a hello' })}\n`);
        return undefined;
      }
      token = parsed.data.hello;
    } catch {
      socket.end(`${JSON.stringify({ ok: false, error: 'the hello is not JSON' })}\n`);
      return undefined;
    }
    const s = this.lookup(token);
    if (!s) {
      socket.end(`${JSON.stringify({ ok: false, error: 'unknown session' })}\n`);
      return undefined;
    }
    if (s.state !== 'fresh') {
      // Presented a second time: someone else has the token. Nobody keeps the session.
      const wasBound = s.state === 'bound';
      s.state = 'revoked';
      s.socket?.destroy();
      s.socket = undefined;
      socket.end(`${JSON.stringify({ ok: false, error: 'this session token was already used; the session is revoked' })}\n`);
      if (wasBound) this.emit({ kind: 'token_reused', identity: { ...s.identity } });
      return undefined;
    }
    s.state = 'bound';
    s.socket = socket;
    return s;
  }

  private async call(session: Session, line: string): Promise<CallReply> {
    let call: Call;
    try {
      const parsed = Call.safeParse(JSON.parse(line));
      if (!parsed.success) return { id: -1, ok: false, error: 'malformed call' };
      call = parsed.data;
    } catch {
      return { id: -1, ok: false, error: 'the call is not JSON' };
    }
    if (session.state !== 'bound') return { id: call.id, ok: false, error: 'the session is revoked' };
    if (!isBoardTool(call.tool)) return { id: call.id, ok: false, error: `no such tool: ${call.tool.slice(0, 64)}` };
    let response: BoardResponse;
    try {
      response = { ok: true, result: await this.handler({ ...session.identity }, call.tool, call.args) };
    } catch (err) {
      response = { ok: false, error: err instanceof BoardError ? err.message : 'the board failed' };
    }
    return { id: call.id, ...response };
  }
}
