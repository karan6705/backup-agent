/* global process, setTimeout */
// A stand-in ACP agent for the adapter tests. Speaks ACP v1 as newline JSON-RPC on stdio.
// Run as: node fake-acp-agent.mjs --config <file> [vendor args...]
// The config (JSON) says how to behave; everything it sees and every answer it gets goes to config.record (JSON lines).
import * as fs from 'node:fs';

const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
const record = (o) => fs.appendFileSync(config.record, `${JSON.stringify(o)}\n`);
record({ kind: 'launch', args: argv.slice(2), env: process.env, cwd: process.cwd() });

// File probes at start (the Seatbelt test).
for (const p of config.probeReads ?? []) {
  try {
    fs.readFileSync(p);
    record({ kind: 'probe', op: 'read', path: p, ok: true });
  } catch (e) {
    record({ kind: 'probe', op: 'read', path: p, ok: false, code: e.code });
  }
}
for (const p of config.probeWrites ?? []) {
  try {
    fs.writeFileSync(p, 'x');
    record({ kind: 'probe', op: 'write', path: p, ok: true });
  } catch (e) {
    record({ kind: 'probe', op: 'write', path: p, ok: false, code: e.code });
  }
}

let nextId = 1000;
const waiting = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
const notify = (method, params) => send({ method, params });

let sessionId;
async function handle(m) {
  switch (m.method) {
    case 'initialize':
      record({ kind: 'initialize', params: m.params });
      return { protocolVersion: config.protocolVersion ?? 1, agentCapabilities: {}, authMethods: [{ id: 'x', name: 'x' }] };
    case 'authenticate':
      record({ kind: 'authenticate', params: m.params });
      // Like Google did for Gemini CLI: credentials exist, the account is refused.
      if (config.authError) throw Object.assign(new Error(config.authError), { code: -32000 });
      return {};
    case 'session/new':
      record({ kind: 'session/new', params: m.params });
      sessionId = 'sess-1';
      setTimeout(() => {
        for (const s of m.params.mcpServers ?? []) notify('_x.ai/mcp/server_status', { sessionId, name: s.name, source: 'local', status: 'ready' });
        if (config.extraMcp) notify('_x.ai/mcp/server_status', { sessionId, name: config.extraMcp, source: 'local', status: 'ready' });
      }, 10);
      return { sessionId, ...(config.mode ? { modes: { currentModeId: config.mode, availableModes: [] } } : {}) };
    case 'session/prompt': {
      record({ kind: 'prompt', params: m.params });
      for (const p of config.promptReads ?? []) {
        try {
          fs.readFileSync(p);
          record({ kind: 'probe', op: 'prompt-read', path: p, ok: true });
        } catch (e) {
          record({ kind: 'probe', op: 'prompt-read', path: p, ok: false, code: e.code });
        }
      }
      for (const p of config.permissions ?? []) {
        const answer = await request('session/request_permission', { sessionId, ...p });
        record({ kind: 'permission', toolCall: p.toolCall, answer });
      }
      if (config.tryFs) record({ kind: 'fs', answer: await request('fs/read_text_file', { sessionId, path: '/etc/hosts' }) });
      if (config.tryTerminal) record({ kind: 'terminal', answer: await request('terminal/create', { sessionId, command: 'ls' }) });
      if (config.folderTrust) record({ kind: 'folder_trust', answer: await request('_x.ai/folder_trust/request', { workspace: process.cwd() }) });
      if (config.switchMode) notify('session/update', { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: config.switchMode } });
      notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
      if (config.slowTurnMs) await new Promise((r) => setTimeout(r, config.slowTurnMs));
      return { stopReason: cancelled ? 'cancelled' : 'end_turn' };
    }
    default:
      throw Object.assign(new Error(`not handled: ${m.method}`), { code: -32601 });
  }
}

let cancelled = false;
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === undefined && waiting.has(m.id)) {
      waiting.get(m.id)(m.error ? { error: m.error } : m.result);
      waiting.delete(m.id);
    } else if (m.method && m.id === undefined) {
      record({ kind: 'notification', method: m.method, params: m.params });
      if (m.method === 'session/cancel') cancelled = true;
    } else if (m.method) {
      handle(m).then(
        (result) => send({ id: m.id, result }),
        (e) => send({ id: m.id, error: { code: e.code ?? -32603, message: e.message } }),
      );
    }
  }
});
process.stdin.on('end', () => process.exit(0));
