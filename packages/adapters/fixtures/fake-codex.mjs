#!/usr/bin/env node
// A stand-in for `codex app-server --listen stdio://` that follows the
// behavior verified against codex 0.165.0 (tools/compat-sweep/compat-matrix.json).
//
// Knobs, read from fake-codex-knobs.json beside the working folder:
//   projectLayerEnabled, reviewer, approvalPolicy, sandboxType, network,
//   extraWritableRoot, extraMcpServer, accountType.
// A turn whose text is `DO <json>` sends that server request
// ({"method": ..., "params": ...}) and records our answer in
// fake-codex-answers.jsonl beside the working folder.
// It writes its argv, env and CODEX_HOME config to fake-codex-record.json.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const cwd = process.cwd();
const beside = (name) => path.join(cwd, '..', name);
let knobs = {};
try { knobs = JSON.parse(fs.readFileSync(beside('fake-codex-knobs.json'), 'utf8')); } catch {}
const home = process.env.CODEX_HOME;
fs.writeFileSync(beside('fake-codex-record.json'), JSON.stringify({ argv: process.argv.slice(2), env: process.env, config: fs.readFileSync(path.join(home, 'config.toml'), 'utf8') }));

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let nextId = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
let loggedIn = false;
let threadId;
let mcpServers = {};

async function handle(m) {
  const reply = (result) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ userAgent: 'fake/0.165.0', codexHome: home, platformFamily: 'unix', platformOs: 'macos' });
    case 'account/login/start':
      if (m.params?.type === 'apiKey' && m.params.apiKey) { loggedIn = true; fs.writeFileSync(beside('fake-codex-key-seen'), 'yes'); }
      return reply({ type: 'apiKey' });
    case 'account/read': return reply({ account: loggedIn ? { type: knobs.accountType ?? 'apiKey' } : null, requiresOpenaiAuth: true, workspaceRouting: null });
    case 'config/read': return reply({ config: {}, origins: {}, layers: [
      ...(fs.existsSync(path.join(cwd, '.codex')) ? [{ name: { type: 'project', dotCodexFolder: path.join(cwd, '.codex') }, version: '1', config: {}, disabledReason: knobs.projectLayerEnabled ? null : 'untrusted' }] : []),
      { name: { type: 'user', file: path.join(home, 'config.toml'), profile: null }, version: '1', config: {}, disabledReason: null },
    ] });
    case 'thread/start': {
      threadId = randomUUID();
      mcpServers = m.params?.config?.mcp_servers ?? {};
      // Like codex 0.165.0 under the agent-rooms profile: the profile's write folders, as read from CODEX_HOME.
      const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
      const roots = [...config.matchAll(/^"(\/[^"]+)" = "write"$/gm)].map((x) => x[1]);
      const profileId = (config.match(/^default_permissions = "([^"]+)"/m) ?? [])[1];
      reply({
        thread: { id: threadId },
        approvalPolicy: knobs.approvalPolicy ?? m.params.approvalPolicy,
        approvalsReviewer: knobs.reviewer ?? m.params.approvalsReviewer,
        sandbox: { type: knobs.sandboxType ?? 'workspaceWrite', writableRoots: [...roots, ...(knobs.extraWritableRoot ? [knobs.extraWritableRoot] : [])], networkAccess: Boolean(knobs.network), excludeTmpdirEnvVar: true, excludeSlashTmp: !knobs.slashTmp },
        activePermissionProfile: knobs.profile === null ? null : (knobs.profile ?? (profileId ? { id: profileId, extends: ':read-only' } : null)),
      });
      for (const name of [...Object.keys(mcpServers), ...(knobs.extraMcpServer ? [knobs.extraMcpServer] : [])]) {
        send({ method: 'mcpServer/startupStatus/updated', params: { threadId, name, status: 'starting', error: null, failureReason: null } });
      }
      return;
    }
    case 'turn/start': {
      const turnId = randomUUID();
      reply({ turn: { id: turnId } });
      fs.appendFileSync(beside('fake-codex-turns.jsonl'), JSON.stringify(m.params) + '\n');
      const text = m.params.input.map((i) => i.text ?? '').join('');
      if (text.startsWith('DO ')) {
        const request = JSON.parse(text.slice(3));
        if (request.item) send({ method: 'item/started', params: { item: request.item, threadId, turnId, startedAtMs: 0 } });
        const answer = await ask(request.method, request.params);
        fs.appendFileSync(beside('fake-codex-answers.jsonl'), JSON.stringify({ method: request.method, answer }) + '\n');
      } else if (text.startsWith('SLOW')) {
        await new Promise((r) => { interrupted = r; });
        return send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
      } else {
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: `echo: ${text}` } });
      }
      return send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
    case 'turn/interrupt':
      reply({});
      interrupted?.();
      return;
    default:
      return send({ id: m.id, error: { code: -32601, message: `fake codex: no ${m.method}` } });
  }
}
let interrupted;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method !== undefined && m.id !== undefined) return void handle(m);
  if (m.id !== undefined && waiting.has(m.id)) {
    waiting.get(m.id)(m.error ? { error: m.error } : m.result);
    waiting.delete(m.id);
  }
});
