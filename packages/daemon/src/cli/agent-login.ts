/**
 * Sign grok in to your own plan for subscription mode:
 *
 *   pnpm --filter @agent-rooms/daemon agent-login grok            (grok opens a sign-in page)
 *   pnpm --filter @agent-rooms/daemon agent-login grok --device   (a code to enter on any device)
 *   pnpm --filter @agent-rooms/daemon agent-login grok status     (asks grok whether the login works)
 *   pnpm --filter @agent-rooms/daemon agent-login grok logout
 *
 * grok runs the sign-in itself (`grok login`) and keeps the login in
 * ~/.agent-rooms/grok-home, apart from your own ~/.grok. Every grok process
 * started here runs in that folder, never your home folder. Whether the
 * login works is asked of grok itself (it must authenticate and open a
 * session; no prompt is sent, so no model request and no tools), never
 * decided by finding its files. This command never reads, copies or prints
 * the login.
 *
 * Not available:
 * - gemini: Google no longer serves Gemini CLI on personal Google logins
 *   ("This client is no longer supported for Gemini Code Assist for
 *   individuals", 2026-11-12). Use a Gemini API key: keys set google. The
 *   code path stays (it signs in through Gemini's own ACP authenticate, no
 *   interactive session) behind the gemini flag, which is off.
 * - agy (Antigravity): it keeps its Google sign-in in the shared macOS
 *   Keychain, which cannot be kept apart from your own agy. Use a Gemini API
 *   key.
 *
 * Development builds only until xAI confirms commercial use.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { agentEnv, checkAcpLogin, checkVendorBinary, GROK_CONFIG_TOML, type LoginCheck } from '@agent-rooms/adapters';
import { defaultDataDir, hasLogin, loginHomeDir, LOGIN_FILES, type LoginHomeVendor } from '../daemon.js';
import { secureLoginHome } from '../agents/codex-home.js';
import { resolveFeatureFlags, SubscriptionDisabledError, type FeatureFlags } from '../features.js';

export interface AgentLoginDeps {
  dataDir?: string;
  features?: FeatureFlags;
  /** Tests: a stand-in binary, not checked. */
  testBin?: string;
  env?: NodeJS.ProcessEnv;
  tmutil?: string | null;
  /** Tests: where the vendor's terminal goes. Default: this terminal. */
  stdio?: 'inherit' | 'ignore';
  /** Tests: how long the vendor may take to answer the login check. */
  checkTimeoutMs?: number;
}

export const AGENT_LOGIN_USAGE = 'Usage: agent-login grok [status|logout] [--device]   (gemini and agy: use a Gemini API key, keys set google)';

export async function agentLoginCommand(argv: string[], io: { output: NodeJS.WritableStream }, deps: AgentLoginDeps = {}): Promise<number> {
  const say = (line: string) => io.output.write(`${line}\n`);
  const [vendor, command] = argv.filter((a) => !a.startsWith('--'));
  if (vendor === 'agy') {
    say('agy (Antigravity) has no subscription mode here: it keeps your Google sign-in in the macOS Keychain, shared with your own agy. Use a Gemini API key instead: keys set google');
    return 1;
  }
  if (vendor !== 'grok' && vendor !== 'gemini') {
    say(AGENT_LOGIN_USAGE);
    return 1;
  }
  const features = deps.features ?? resolveFeatureFlags();
  if (!features.subscription[vendor]) {
    say(`${new SubscriptionDisabledError(vendor).message}${vendor === 'gemini' ? ' (keys set google)' : ''}`);
    return 1;
  }
  if (command !== undefined && command !== 'status' && !(vendor === 'grok' && command === 'logout')) {
    say(`Unknown command: ${command}`);
    return 1;
  }
  const dataDir = deps.dataDir ?? defaultDataDir();
  const home = loginHomeDir(dataDir, vendor);
  fs.mkdirSync(path.dirname(home), { recursive: true, mode: 0o700 });
  const secure = () =>
    secureLoginHome(home, {
      ...(deps.tmutil !== undefined ? { tmutil: deps.tmutil } : {}),
      credentialFiles: LOGIN_FILES[vendor],
      logger: { warn: (m, f) => say(`Warning: ${m}${typeof f?.error === 'string' ? ` (${f.error})` : ''}`) },
    });
  await secure();
  const bin = deps.testBin ?? (await checkVendorBinary(vendor, deps.env ? { env: deps.env } : {})).bin;
  const check = (timeoutMs: number): Promise<LoginCheck> =>
    checkAcpLogin({ vendor, bin, home, ...(deps.env ? { env: deps.env } : {}), timeoutMs: deps.checkTimeoutMs ?? timeoutMs });

  if (command === 'status') {
    if (!hasLogin(dataDir, vendor as LoginHomeVendor)) {
      say(`${vendor}: not signed in`);
      return 1;
    }
    const r = await check(60_000);
    say(r.ok ? `${vendor}: signed in, and ${vendor} accepts the login` : `${vendor}: has a stored login, but ${vendor} refuses it: ${r.message}`);
    return r.ok ? 0 : 1;
  }

  if (vendor === 'grok') {
    // grok's own sign-in, in its app-owned home with our settings; a login subcommand, not an agent session.
    fs.writeFileSync(path.join(home, 'config.toml'), GROK_CONFIG_TOML, { mode: 0o600 });
    fs.rmSync(path.join(home, '.env'), { force: true });
    const args = command === 'logout' ? ['logout'] : ['login', ...(argv.includes('--device') ? ['--device-auth'] : [])];
    const env = agentEnv({ GROK_HOME: home, GROK_DISABLE_AUTOUPDATER: '1' }, deps.env);
    const code = await new Promise<number>((resolve) => {
      const child = spawn(bin, args, { cwd: home, env, stdio: deps.stdio ?? 'inherit', shell: false });
      child.on('error', () => resolve(1));
      child.on('exit', (c) => resolve(c ?? 1));
    });
    await secure();
    if (command === 'logout') {
      const left = hasLogin(dataDir, 'grok');
      say(left ? 'grok is still signed in' : 'grok: signed out');
      return left ? 1 : 0;
    }
    if (code !== 0 && !hasLogin(dataDir, 'grok')) {
      say(`grok: not signed in (grok login exited ${code})`);
      return 1;
    }
  } else {
    say('Gemini is opening the Google sign-in page in your browser.');
  }

  // The vendor itself decides whether the login works (for gemini this is also the sign-in).
  const r = await check(vendor === 'gemini' ? 300_000 : 60_000);
  await secure();
  say(r.ok ? `${vendor}: signed in, and ${vendor} accepts the login. Subscription mode is ready.` : `${vendor}: the login does not work: ${r.message}`);
  return r.ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await agentLoginCommand(process.argv.slice(2), { output: process.stdout });
}
