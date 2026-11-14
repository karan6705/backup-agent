#!/usr/bin/env node
// A stand-in for `codex app-server --listen stdio://` that follows the
// behavior verified against codex 0.165.0 (tools/compat-sweep/compat-matrix.json).
//
// Knobs, read from fake-codex-knobs.json beside the working folder:
//   projectLayerEnabled, reviewer, approvalPolicy, sandboxType, network,
//   extraWritableRoot, extraMcpServer, accountType, loginFails.
// Sign-in follows codex 0.165.0: forced_login_method in config.toml refuses
// the other kind; a ChatGPT sign-in completes on its own a moment later and
// stores a fake token in CODEX_HOME/auth.json, as codex does with its own.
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
const homeConfig = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
const argv = process.argv.slice(2);
try {
  fs.writeFileSync(beside('fake-codex-record.json'), JSON.stringify({ argv, env: process.env, config: homeConfig }));
} catch {}
// Like codex 0.165.0 creating its sqlite state: a second process starting on
// the same home meanwhile fails.
const initMark = path.join(home, '.fake-codex-initializing');
try {
  fs.writeFileSync(initMark, String(process.pid), { flag: 'wx' });
} catch {
  process.stderr.write(`Error: failed to initialize sqlite state runtime under ${home}\n`);
  process.exit(1);
}
await new Promise((r) => setTimeout(r, 150));
fs.rmSync(initMark, { force: true });
const forced = (homeConfig.match(/^forced_login_method = "([^"]+)"/m) ?? [])[1];
const authFile = path.join(home, 'auth.json');
/** What a stored ChatGPT login looks like to a leak scan: a JWT-shaped access token. */
const FAKE_STORED_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmYWtlLWNvZGV4LXN0b3JlZC10b2tlbiJ9.ZmFrZS1zaWduYXR1cmUtZmFrZS1zaWduYXR1cmU';

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let nextId = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
let loggedIn;
let threadId;
let mcpServers = {};

async function handle(m) {
  const reply = (result) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ userAgent: 'fake/0.165.0', codexHome: home, platformFamily: 'unix', platformOs: 'macos' });
    case 'account/login/start': {
      const type = m.params?.type;
      if (type === 'apiKey') {
        if (forced === 'chatgpt') return send({ id: m.id, error: { code: -32600, message: 'API key login is disabled. Use ChatGPT login instead.' } });
        if (m.params.apiKey) { loggedIn = 'apiKey'; fs.writeFileSync(beside('fake-codex-key-seen'), 'yes'); }
        return reply({ type: 'apiKey' });
      }
      if (forced === 'api') return send({ id: m.id, error: { code: -32600, message: 'ChatGPT login is disabled. Use API key login instead.' } });
      if (type === 'chatgptAuthTokens') {
        loggedIn = 'chatgpt';
        fs.writeFileSync(beside('fake-codex-tokens-seen'), 'yes');
        return reply({ type });
      }
      const loginId = randomUUID();
      reply(type === 'chatgptDeviceCode'
        ? { type, loginId, verificationUrl: 'https://auth.example.test/codex/device', userCode: 'ABCD-1234' }
        : { type: 'chatgpt', loginId, authUrl: 'https://auth.example.test/oauth/authorize?fake=1' });
      setTimeout(() => {
        if (!knobs.loginFails) fs.writeFileSync(authFile, JSON.stringify({ tokens: { access_token: FAKE_STORED_TOKEN } }), { mode: 0o600 });
        send({ method: 'account/login/completed', params: { loginId, success: !knobs.loginFails, error: knobs.loginFails ? 'Login was not completed' : null, onboardingEntrypoint: null } });
      }, 50);
      return;
    }
    case 'account/login/cancel': return reply({ status: 'canceled' });
    case 'account/logout': fs.rmSync(authFile, { force: true }); return reply({});
    case 'account/read': {
      // A ChatGPT login stored by "codex" in its home counts unless this home forces API keys.
      const stored = forced !== 'api' && fs.existsSync(authFile) ? 'chatgpt' : undefined;
      const kind = knobs.accountType ?? loggedIn ?? stored;
      return reply({ account: kind ? (kind === 'chatgpt' ? { type: kind, email: 'owner@example.test', planType: 'plus' } : { type: kind }) : null, requiresOpenaiAuth: true, workspaceRouting: null });
    }
    case 'config/read': return reply({ config: {}, origins: {}, layers: [
      ...(fs.existsSync(path.join(cwd, '.codex')) ? [{ name: { type: 'project', dotCodexFolder: path.join(cwd, '.codex') }, version: '1', config: {}, disabledReason: knobs.projectLayerEnabled ? null : 'untrusted' }] : []),
      { name: { type: 'user', file: path.join(home, 'config.toml'), profile: null }, version: '1', config: {}, disabledReason: null },
    ] });
    case 'thread/start': {
      threadId = randomUUID();
      mcpServers = m.params?.config?.mcp_servers ?? {};
      // Like codex 0.165.0 under the agent-rooms profile: the write folders from the
      // profile's filesystem table (passed with -c), the profile from CODEX_HOME.
      const fsArg = argv.find((a) => a.startsWith('permissions.') && a.includes('.filesystem=')) ?? '';
      const roots = [...fsArg.matchAll(/"(\/[^"]+)" = "write"/g)].map((x) => x[1]);
      const profileId = (homeConfig.match(/^default_permissions = "([^"]+)"/m) ?? [])[1];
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
        // Like codex 0.165: a commentary message, then the answer streamed in pieces, each completed with its whole text.
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'c1', delta: 'Looking.' } });
        send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 0, item: { type: 'agentMessage', id: 'c1', text: 'Looking.', phase: 'commentary', memoryCitation: null, delivery: null, questions: null } } });
        const answer = `echo: ${text}`;
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: answer.slice(0, 6) } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: answer.slice(6) } });
        send({ method: 'item/completed', params: { threadId, turnId, completedAtMs: 0, item: { type: 'agentMessage', id: 'm1', text: answer, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null } } });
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
