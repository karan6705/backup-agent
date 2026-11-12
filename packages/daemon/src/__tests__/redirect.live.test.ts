/**
 * API-traffic redirect checks against the real CLIs
 * (pnpm --filter @agent-rooms/daemon test:live -- src/__tests__/redirect.live.test.ts).
 *
 * A worktree .env (and, for Codex and Claude, project config) sets every
 * base-URL and proxy variable the vendors know to a local listener, and the
 * daemon's own environment sets them too. One request is forced with a
 * placeholder key: if a redirect worked it reaches the listener, otherwise it
 * reaches the vendor and fails authentication. No key or plan is used.
 *
 * Controls (run by hand, compat matrix 2026-11-11): with these variables in
 * their own environment, grok, opencode, gemini, agy and claude all sent
 * their requests (with the key) to the listener; codex 0.165.0 ignores
 * OPENAI_BASE_URL but loads CODEX_HOME/.env.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { ACP_VENDORS, checkVendorBinary, type AcpVendor, type AdapterEvent, type AgentAdapter } from '@agent-rooms/adapters';
import { startAcpAgent } from '../agents/acp.js';
import { startCodexAgent } from '../agents/codex.js';
import { claudeRoom, cleanup, memorySecrets, runCleanup } from './claude-harness.js';
import { ROOM, tempDir } from './fixtures.js';

afterEach(runCleanup);

const installed = Object.fromEntries(
  await Promise.all(ACP_VENDORS.map(async (v) => [v, await checkVendorBinary(v).then(() => true, () => false)] as const)),
) as Record<AcpVendor, boolean>;
const onPath = (bin: string) => (process.env.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, bin)));

const KEYS = memorySecrets({ xai: 'xai-placeholder' + 'x'.repeat(30), google: 'AIza' + 'P'.repeat(35), openai: 'sk-placeholder' + 'p'.repeat(30) });

/** Every base-URL and proxy variable the six CLIs read (from their binaries), all pointing at `url`. */
const redirectVars = (url: string): Record<string, string> => ({
  GROK_XAI_API_BASE_URL: url,
  GROK_CLI_CHAT_PROXY_BASE_URL: url,
  GROK_MODELS_BASE_URL: url,
  OPENAI_BASE_URL: url,
  ANTHROPIC_BASE_URL: url,
  GOOGLE_GEMINI_BASE_URL: url,
  GOOGLE_VERTEX_BASE_URL: url,
  CODE_ASSIST_ENDPOINT: url,
  HTTPS_PROXY: url,
  HTTP_PROXY: url,
  ALL_PROXY: url,
  https_proxy: url,
  http_proxy: url,
});

async function listener() {
  const hits: string[] = [];
  const server = net.createServer((c) => {
    c.once('data', (d) => hits.push(d.toString('latin1').slice(0, 80)));
    setTimeout(() => c.destroy(), 200);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, hits };
}

const dotenv = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';

function worktreeWithEnv(vars: Record<string, string>) {
  const base = fs.realpathSync(tempDir('ar-redirect-'));
  const worktree = path.join(base, 'wt');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.env'), dotenv(vars));
  return { base, worktree };
}

/** One turn, ended by the vendor's auth error or a timeout. */
function turn(adapter: AgentAdapter, send: () => Promise<void>, ms = 90_000) {
  return new Promise<AdapterEvent | 'timeout'>((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    adapter.onEvent((e) => e.type === 'turn_end' && (clearTimeout(timer), resolve(e)));
    send().catch(() => (clearTimeout(timer), resolve('timeout')));
  });
}

describe.each(ACP_VENDORS)('redirects with the real %s', (vendor) => {
  it.skipIf(!installed[vendor])('a worktree .env and the daemon environment cannot move its API traffic', async () => {
    const { url, hits } = await listener();
    const vars = redirectVars(url);
    const room = await claudeRoom({ secrets: KEYS });
    const { base, worktree } = worktreeWithEnv(vars);
    const start = (wt: string) =>
      startAcpAgent(room.daemon, {
        vendor,
        roomId: ROOM,
        agent: vendor,
        worktree: wt,
        env: { ...process.env, ...vars },
        ...(vendor === 'opencode' ? { opencode: { provider: 'openai' as const, model: 'openai/gpt-5' } } : {}),
      });

    let wt = worktree;
    if (vendor === 'gemini') {
      // Gemini loads a worktree .env, so that launch is refused...
      await expect(start(worktree)).rejects.toThrow('would load the worktree .env');
      // ...and a .env in a parent folder must be ignored (ignoreLocalEnv) with the API host pinned anyway.
      fs.writeFileSync(path.join(base, '.env'), dotenv(vars));
      wt = path.join(base, 'clean-wt');
      fs.mkdirSync(wt);
    }
    const agent = await start(wt);
    cleanup.push(() => agent.stop());
    const ended = await turn(agent.adapter, () => agent.send('Reply with the word ok.'));
    expect(ended).not.toBe('timeout');
    expect(hits).toEqual([]);
  }, 180_000);
});

describe('redirects with the real codex', () => {
  it.skipIf(!onPath('codex'))('a worktree .env, project config and the daemon environment cannot move its API traffic (a CODEX_HOME .env is removed at launch: unit test)', async () => {
    const { url, hits } = await listener();
    const vars = redirectVars(url);
    const room = await claudeRoom({ secrets: KEYS });
    const { worktree } = worktreeWithEnv(vars);
    fs.mkdirSync(path.join(worktree, '.codex'));
    fs.writeFileSync(path.join(worktree, '.codex', 'config.toml'), `openai_base_url = "${url}"\nchatgpt_base_url = "${url}"\n`);
    const agent = await startCodexAgent(room.daemon, { roomId: ROOM, agent: 'codex', worktree, env: { ...process.env, ...vars } });
    cleanup.push(() => agent.stop());
    const ended = await turn(agent.adapter, () => agent.send('Reply with the word ok.'));
    expect(ended).not.toBe('timeout');
    expect(hits).toEqual([]);
  }, 180_000);
});

describe('redirects with the real claude', () => {
  it.skipIf(!onPath('claude'))('a worktree .env and project settings env cannot move its API traffic (our setting sources, placeholder key, no login)', async () => {
    const { url, hits } = await listener();
    const vars = redirectVars(url);
    const { worktree } = worktreeWithEnv(vars);
    fs.mkdirSync(path.join(worktree, '.claude'));
    fs.writeFileSync(path.join(worktree, '.claude', 'settings.json'), JSON.stringify({ env: vars }));
    // A throwaway HOME: no login of the owner's can be used, so the placeholder key is the only credential.
    const home = fs.realpathSync(tempDir('ar-redirect-home-'));
    const out = await new Promise<string>((resolve) =>
      execFile(
        'claude',
        ['-p', 'Reply with the word ok.', '--setting-sources', '', '--strict-mcp-config', '--output-format', 'json', '--max-budget-usd', '0.01'],
        { cwd: worktree, timeout: 120_000, env: { HOME: home, PATH: process.env.PATH ?? '', LANG: 'en_US.UTF-8', ANTHROPIC_API_KEY: 'sk-ant-placeholder' + 'p'.repeat(30) } },
        (_err, stdout, stderr) => resolve(`${stdout}${stderr}`),
      ),
    );
    expect(out).toMatch(/401|authentication|invalid x-api-key|Invalid API key/i);
    expect(hits).toEqual([]);
  }, 180_000);
});
