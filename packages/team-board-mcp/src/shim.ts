/**
 * The Team Board MCP server an agent CLI launches over stdio:
 *   node shim-main.js --endpoint <socket> --token-file <file> [--planner]
 *
 * It holds no state and makes no decisions. Each tool call is checked
 * against its schema here (to give the agent a clear error early) and again
 * by the daemon, then sent over the board socket with the session token. The
 * token comes from an owner-only file the daemon wrote, never from argv or
 * the environment, so it does not show up in a process listing.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import { BOARD_LIMITS } from './limits.js';
import { BOARD_TOOLS, BOARD_TOOL_NAMES, type BoardTool } from './schemas.js';
import type { BoardResponse } from './wire.js';

export interface ShimOptions {
  endpoint: string;
  token: string;
  /** Lists propose_plan. The daemon refuses it from a non-planner whatever this says. */
  planner: boolean;
}

export function callBoard(endpoint: string, token: string, tool: BoardTool, args: unknown, timeoutMs = 30_000): Promise<BoardResponse> {
  return new Promise((resolve) => {
    const socket = net.createConnection(endpoint);
    let reply = '';
    const done = (r: BoardResponse) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: false, error: 'the board did not answer in time' }), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ v: 1, token, tool, args })}\n`));
    socket.on('data', (chunk: string) => {
      reply += chunk;
      if (reply.length > BOARD_LIMITS.maxRequestBytes * 8) done({ ok: false, error: 'the board reply is too large' });
    });
    socket.on('error', () => done({ ok: false, error: 'the board is not reachable' }));
    socket.on('end', () => {
      try {
        done(JSON.parse(reply.split('\n')[0] ?? '') as BoardResponse);
      } catch {
        done({ ok: false, error: 'the board reply is not readable' });
      }
    });
  });
}

/** The MCP server, connected to `transport`. */
export async function startShim(options: ShimOptions, transport: Transport): Promise<McpServer> {
  const server = new McpServer({ name: TEAM_BOARD_SERVER, version: '0.0.0' });
  for (const tool of BOARD_TOOL_NAMES) {
    if (tool === 'propose_plan' && !options.planner) continue;
    const def = BOARD_TOOLS[tool];
    // The strict schema itself, not its shape: an unknown field is refused, not silently dropped.
    server.registerTool(tool, { description: def.description, inputSchema: def.args }, async (args: unknown) => {
      const response = await callBoard(options.endpoint, options.token, tool, args);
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

export function parseShimArgs(argv: string[]): ShimOptions {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const endpoint = value('--endpoint');
  const tokenFile = value('--token-file');
  if (!endpoint || !tokenFile) throw new Error('usage: shim-main --endpoint <socket> --token-file <file> [--planner]');
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('the token file does not hold a session token');
  return { endpoint, token, planner: argv.includes('--planner') };
}
