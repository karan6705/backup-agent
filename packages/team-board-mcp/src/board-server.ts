/**
 * The daemon end of the Team Board: a local socket, one tool call per
 * connection. The same shape as the Claude hook server: an owner-only Unix
 * socket (a named pipe on Windows, see the blocker in docs/TODO.md), and a
 * random token per agent session.
 *
 * The token is the caller's identity. register() binds it to a room, an
 * agent and a role when the daemon launches the agent, and every call is
 * answered as that identity: no argument can name a different sender.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { BOARD_LIMITS } from './limits.js';
import { isBoardTool, type BoardTool } from './schemas.js';
import { BoardRequest, type BoardResponse } from './wire.js';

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

const MAX_SOCKET_PATH = 100;
const digest = (token: string) => createHash('sha256').update(token).digest();

export class BoardServer {
  private readonly identities = new Map<string, { digest: Buffer; identity: BoardIdentity }>();

  private constructor(
    private readonly server: net.Server,
    readonly endpoint: string,
    private readonly handler: BoardHandler,
    private readonly readTimeoutMs: number,
  ) {}

  static async listen(options: { dir: string; handler: BoardHandler; readTimeoutMs?: number }): Promise<BoardServer> {
    let endpoint: string;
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
        endpoint = path.join(short, name);
      }
    }
    const board = new BoardServer(net.createServer(), endpoint, options.handler, options.readTimeoutMs ?? 10_000);
    board.server.on('connection', (socket) => board.handle(socket));
    await new Promise<void>((resolve, reject) => {
      board.server.once('error', reject);
      board.server.listen(endpoint, () => resolve());
    });
    if (process.platform !== 'win32') fs.chmodSync(endpoint, 0o600);
    return board;
  }

  /** Bind a new token to an identity. The daemon calls this when it launches the agent. */
  register(identity: BoardIdentity): { token: string; release: () => void } {
    const token = randomBytes(32).toString('hex');
    const d = digest(token);
    const key = d.toString('hex');
    this.identities.set(key, { digest: d, identity: { ...identity } });
    return { token, release: () => this.identities.delete(key) };
  }

  async close(): Promise<void> {
    this.identities.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private lookup(token: string): BoardIdentity | undefined {
    const d = digest(token);
    const entry = this.identities.get(d.toString('hex'));
    return entry && timingSafeEqual(entry.digest, d) ? entry.identity : undefined;
  }

  private handle(socket: net.Socket): void {
    let buffered = Buffer.alloc(0);
    let answered = false;
    const reply = (r: BoardResponse) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      socket.end(`${JSON.stringify(r)}\n`);
    };
    const timer = setTimeout(() => reply({ ok: false, error: 'the request did not arrive in time' }), this.readTimeoutMs);
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      if (answered) return;
      buffered = Buffer.concat([buffered, chunk]);
      const nl = buffered.indexOf(0x0a);
      if (nl < 0) {
        if (buffered.length > BOARD_LIMITS.maxRequestBytes) reply({ ok: false, error: 'the request is too large' });
        return;
      }
      clearTimeout(timer);
      socket.pause();
      void this.call(buffered.subarray(0, nl).toString('utf8')).then(reply, () => reply({ ok: false, error: 'the board failed' }));
    });
    socket.on('end', () => reply({ ok: false, error: 'the request was incomplete' }));
  }

  private async call(line: string): Promise<BoardResponse> {
    let request: BoardRequest;
    try {
      const parsed = BoardRequest.safeParse(JSON.parse(line));
      if (!parsed.success) return { ok: false, error: 'malformed request' };
      request = parsed.data;
    } catch {
      return { ok: false, error: 'the request is not JSON' };
    }
    const identity = this.lookup(request.token);
    if (!identity) return { ok: false, error: 'unknown session' };
    if (!isBoardTool(request.tool)) return { ok: false, error: `no such tool: ${request.tool.slice(0, 64)}` };
    try {
      return { ok: true, result: await this.handler({ ...identity }, request.tool, request.args) };
    } catch (err) {
      return { ok: false, error: err instanceof BoardError ? err.message : 'the board failed' };
    }
  }
}
