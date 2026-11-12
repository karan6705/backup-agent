/**
 * Sign grok or Gemini CLI in to your own plan for subscription mode:
 *
 *   pnpm --filter @agent-rooms/daemon agent-login grok            (grok opens a sign-in page)
 *   pnpm --filter @agent-rooms/daemon agent-login grok --device   (a code to enter on any device)
 *   pnpm --filter @agent-rooms/daemon agent-login gemini          (Gemini CLI opens; pick "Log in with Google", then /quit)
 *   pnpm --filter @agent-rooms/daemon agent-login <vendor> status
 *   pnpm --filter @agent-rooms/daemon agent-login grok logout
 *
 * The vendor's own binary runs the sign-in and keeps the login in
 * ~/.agent-rooms/<vendor>-home, apart from your own ~/.grok or ~/.gemini.
 * This command never reads, copies or prints the login; status only checks
 * whether the login file exists.
 *
 * Development builds only until xAI and Google confirm commercial use.
 * agy (Antigravity) has no subscription mode: it keeps its Google sign-in in
 * the shared macOS Keychain, which cannot be kept apart from your own agy.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { agentEnv, checkVendorBinary, GROK_CONFIG_TOML, geminiSettings } from '@agent-rooms/adapters';
import { defaultDataDir, loginHomeDir, type LoginHomeVendor } from '../daemon.js';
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
}

const LOGIN_FILE: Record<LoginHomeVendor, string> = { grok: 'auth.json', gemini: path.join('.gemini', 'oauth_creds.json') };

export async function agentLoginCommand(argv: string[], io: { output: NodeJS.WritableStream }, deps: AgentLoginDeps = {}): Promise<number> {
  const say = (line: string) => io.output.write(`${line}\n`);
  const [vendor, command] = argv.filter((a) => !a.startsWith('--'));
  if (vendor === 'agy') {
    say('agy (Antigravity) has no subscription mode here: it keeps your Google sign-in in the macOS Keychain, shared with your own agy. Use a Gemini API key instead.');
    return 1;
  }
  if (vendor !== 'grok' && vendor !== 'gemini') {
    say('Usage: agent-login <grok|gemini> [status|logout] [--device]');
    return 1;
  }
  const features = deps.features ?? resolveFeatureFlags();
  if (!features.subscription[vendor]) {
    say(new SubscriptionDisabledError(vendor).message);
    return 1;
  }
  const home = loginHomeDir(deps.dataDir ?? defaultDataDir(), vendor);
  fs.mkdirSync(path.dirname(home), { recursive: true, mode: 0o700 });
  await secureLoginHome(home, {
    ...(deps.tmutil !== undefined ? { tmutil: deps.tmutil } : {}),
    credentialFiles: [LOGIN_FILE[vendor]],
    logger: { warn: (m, f) => say(`Warning: ${m}${typeof f?.error === 'string' ? ` (${f.error})` : ''}`) },
  });

  if (command === 'status') {
    say(fs.existsSync(path.join(home, LOGIN_FILE[vendor])) ? `${vendor}: signed in (login kept by ${vendor} in ${home})` : `${vendor}: not signed in`);
    return 0;
  }
  if (command !== undefined && !(vendor === 'grok' && command === 'logout')) {
    say(`Unknown command: ${command}`);
    return 1;
  }

  // The same app-owned settings every session gets, so the sign-in session cannot load anything else either.
  let args: string[];
  let env: Record<string, string>;
  if (vendor === 'grok') {
    fs.writeFileSync(path.join(home, 'config.toml'), GROK_CONFIG_TOML, { mode: 0o600 });
    fs.rmSync(path.join(home, '.env'), { force: true });
    args = command === 'logout' ? ['logout'] : ['login', ...(argv.includes('--device') ? ['--device-auth'] : [])];
    env = agentEnv({ GROK_HOME: home, GROK_DISABLE_AUTOUPDATER: '1' }, deps.env);
  } else {
    // The user settings file in our home: Gemini does not apply a system settings file (verified).
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), `${JSON.stringify(geminiSettings(), null, 2)}\n`, { mode: 0o600 });
    for (const rel of ['.env', path.join('.gemini', '.env')]) fs.rmSync(path.join(home, rel), { force: true });
    args = [];
    env = agentEnv({ GEMINI_CLI_HOME: home, GEMINI_FORCE_FILE_STORAGE: 'true', NO_PROXY: '*', no_proxy: '*' }, deps.env);
    say('Gemini CLI is opening. Choose "Log in with Google", finish in your browser, then type /quit.');
  }
  const bin = deps.testBin ?? (await checkVendorBinary(vendor, deps.env ? { env: deps.env } : {})).bin;
  const code = await new Promise<number>((resolve) => {
    // The sign-in runs in the login home, so no project's settings are near it.
    const child = spawn(bin, args, { cwd: home, env, stdio: deps.stdio ?? 'inherit', shell: false });
    child.on('error', () => resolve(1));
    child.on('exit', (c) => resolve(c ?? 1));
  });
  await secureLoginHome(home, { ...(deps.tmutil !== undefined ? { tmutil: deps.tmutil } : {}), credentialFiles: [LOGIN_FILE[vendor]] });
  const signedIn = fs.existsSync(path.join(home, LOGIN_FILE[vendor]));
  if (command === 'logout') say(signedIn ? `${vendor} is still signed in` : `${vendor}: signed out`);
  else say(signedIn ? `${vendor}: signed in. Subscription mode is ready.` : `${vendor}: not signed in (exit ${code})`);
  return signedIn === (command !== 'logout') ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await agentLoginCommand(process.argv.slice(2), { output: process.stdout });
}
