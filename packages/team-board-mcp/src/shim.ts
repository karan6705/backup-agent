/**
 * The Team Board MCP server an agent CLI launches over stdio:
 *   node shim-main.js --endpoint <socket> --token-file <file> [--planner]
 *
 * At startup it reads its single-use token from the owner-only file the
 * daemon wrote, deletes the file, and binds one board connection with it
 * (wire.ts). The token is never in argv or the environment, and after
 * startup it is nowhere on disk either. The shim holds no state and makes no
 * decisions: each tool call is checked against its schema (a clear error for
 * the agent) and sent on the bound connection; the daemon checks it again.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import { BOARD_LIMITS } from './limits.js';
import { BOARD_TOOLS, BOARD_TOOL_NAMES, type BoardTool } from './schemas.js';
import type { BoardResponse, CallReply, HelloReply } from './wire.js';

/** One bound connection to the board. */
export class BoardConnection {
  private nextId = 1;
  private readonly pending = new Map<number, (r: BoardResponse) => void>();
  private closed = false;

  private constructor(private readonly socket: net.Socket) {
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      if (buffered.length > BOARD_LIMITS.maxRequestBytes * 8) return socket.destroy();
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        try {
          const reply = JSON.parse(line) as CallReply;
          this.pending.get(reply.id)?.({ ...(reply.ok ? { ok: true, result: reply.result } : { ok: false, error: reply.error }) } as BoardResponse);
          this.pending.delete(reply.id);
        } catch {
          // Not a reply; ignore.
        }
      }
    });
    socket.on('close', () => {
      this.closed = true;
      for (const resolve of this.pending.values()) resolve({ ok: false, error: 'the board connection was lost' });
      this.pending.clear();
    });
  }

  /** Connect and present the token. Rejects if the board refuses it. */
  static connect(endpoint: string, token: string, timeoutMs = 10_000): Promise<BoardConnection> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      let first = '';
      const fail = (err: Error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error('the board did not answer the hello in time')), timeoutMs);
      const onData = (chunk: Buffer) => {
        first += chunk.toString('utf8');
        const nl = first.indexOf('\n');
        if (nl < 0) return;
        socket.off('data', onData);
        clearTimeout(timer);
        let reply: HelloReply;
        try {
          reply = JSON.parse(first.slice(0, nl)) as HelloReply;
        } catch {
          return fail(new Error('the board hello reply is not readable'));
        }
        if (!reply.ok) return fail(new Error(`the board refused this session: ${reply.error}`));
        resolve(new BoardConnection(socket));
      };
      socket.on('data', onData);
      socket.on('error', (err) => fail(err));
      socket.on('connect', () => socket.write(`${JSON.stringify({ v: 1, hello: token })}\n`));
    });
  }

  call(tool: BoardTool, args: unknown, timeoutMs = 30_000): Promise<BoardResponse> {
    if (this.closed) return Promise.resolve({ ok: false, error: 'the board connection was lost' });
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: 'the board did not answer in time' });
      }, timeoutMs);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.socket.write(`${JSON.stringify({ id, tool, args })}\n`);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/**
 * Board tools that change nothing the agent works on: reading, and naming who
 * answers (route_reply only tells the coordinator), and proposing a plan
 * (propose_plan only records a proposal for the owner to approve).
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read_inbox', 'list_tasks', 'route_reply', 'propose_plan']);

export interface ShimOptions {
  connection: BoardConnection;
  /** Lists propose_plan. The daemon refuses it from a non-planner whatever this says. */
  planner: boolean;
}

/** The MCP server, connected to `transport`. */
export async function startShim(options: ShimOptions, transport: Transport): Promise<McpServer> {
  const server = new McpServer({ name: TEAM_BOARD_SERVER, version: '0.0.0' });
  for (const tool of BOARD_TOOL_NAMES) {
    if (tool === 'propose_plan' && !options.planner) continue;
    const def = BOARD_TOOLS[tool];
    // The strict schema itself, not its shape: an unknown field is refused, not silently dropped.
    // Read-only for the agent's own client (Claude's plan mode runs only read-only tools): these change no file and no work.
    const annotations = READ_ONLY_TOOLS.has(tool) ? { annotations: { readOnlyHint: true } } : {};
    server.registerTool(tool, { description: def.description, inputSchema: def.args, ...annotations }, async (args: unknown) => {
      const response = await options.connection.call(tool, args);
      const text = response.ok
        ? typeof response.result === 'string'
          ? response.result
          : JSON.stringify(response.result)
        : `Refused: ${response.error}`;
      return { content: [{ type: 'text' as const, text }], ...(response.ok ? {} : { isError: true }) };
    });
  }
  await server.connect(transport);
  return server;
}

export interface ShimArgs {
  endpoint: string;
  tokenFile: string;
  planner: boolean;
}

export function parseShimArgs(argv: string[]): ShimArgs {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const endpoint = value('--endpoint');
  const tokenFile = value('--token-file');
  if (!endpoint || !tokenFile) throw new Error('usage: shim-main --endpoint <socket> --token-file <file> [--planner]');
  return { endpoint, tokenFile, planner: argv.includes('--planner') };
}

/** Read the single-use token and delete its file, so it is on disk only until the shim starts. */
export function takeToken(file: string): string {
  const token = fs.readFileSync(file, 'utf8').trim();
  fs.rmSync(file, { force: true });
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('the token file does not hold a session token');
  return token;
}
