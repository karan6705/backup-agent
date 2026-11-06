/**
 * The PreToolUse hook Claude Code runs before every tool call:
 * `<node> <this file>`. It forwards the call to the daemon's hook server and
 * prints the answer in Claude Code's hook format.
 *
 * It fails closed. Anything other than an explicit allow from the server
 * (a missing endpoint or token, an unreachable or silent server, a malformed
 * reply, an oversized input, any exception) prints a deny and exits 2. Exit 2
 * blocks the tool call even if nothing is printed; any other non-zero exit
 * does NOT (verified against claude 2.1.301), which is why this never exits
 * with anything else. The hook entry also sets `onFailure: "block"`, so a
 * crash or a Claude-side timeout blocks too.
 *
 * Node built-ins only: this runs once per tool call and must start fast.
 */

import * as net from 'node:net';

const MAX_INPUT = 1024 * 1024;
const MAX_REPLY = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 16 * 60_000;

let finished = false;

function answer(decision: 'allow' | 'deny', reason: string): void {
  if (finished) return;
  finished = true;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }),
  );
  if (decision === 'deny') {
    process.stderr.write(reason);
    process.exitCode = 2;
  } else {
    process.exitCode = 0;
  }
  // Leave nothing running: a stray socket or timer must not keep the hook alive.
  setImmediate(() => process.exit());
}

const deny = (reason: string) => answer('deny', `Agent Rooms policy: ${reason}`);

process.on('uncaughtException', () => deny('the hook failed'));
process.on('unhandledRejection', () => deny('the hook failed'));

async function readStdin(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > MAX_INPUT) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const endpoint = process.env.AR_HOOK_ENDPOINT;
  const token = process.env.AR_HOOK_TOKEN;
  if (!endpoint || !token) return deny('no daemon endpoint for this session');
  const timeoutMs = Number(process.env.AR_HOOK_TIMEOUT_MS) > 0 ? Number(process.env.AR_HOOK_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;

  const text = await readStdin();
  if (text === undefined) return deny('the tool call is too large to check');
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return deny('the hook input is not JSON');
  }

  const socket = net.createConnection(endpoint);
  const timer = setTimeout(() => {
    socket.destroy();
    deny('no decision from the daemon in time');
  }, timeoutMs);
  let reply = '';
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(`${JSON.stringify({ v: 1, token, input })}\n`));
  socket.on('error', () => {
    clearTimeout(timer);
    deny('the daemon is not reachable');
  });
  socket.on('data', (chunk: string) => {
    reply += chunk;
    if (reply.length > MAX_REPLY) {
      socket.destroy();
      deny('the daemon reply is too large');
    }
  });
  socket.on('end', () => {
    clearTimeout(timer);
    let parsed: { decision?: unknown; reason?: unknown };
    try {
      parsed = JSON.parse(reply.split('\n')[0] ?? '') as typeof parsed;
    } catch {
      return deny('the daemon reply is not readable');
    }
    const reason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 1024) : '';
    if (parsed.decision === 'allow') answer('allow', reason || 'allowed by Agent Rooms policy');
    else deny(reason || 'denied');
  });
}

main().catch(() => deny('the hook failed'));
