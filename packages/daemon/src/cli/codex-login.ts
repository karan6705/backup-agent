/**
 * Sign Codex in to your ChatGPT plan for subscription mode:
 *
 *   pnpm --filter @agent-rooms/daemon codex-login            (opens a sign-in page)
 *   pnpm --filter @agent-rooms/daemon codex-login --device   (a code to enter on any device)
 *   pnpm --filter @agent-rooms/daemon codex-login status
 *   pnpm --filter @agent-rooms/daemon codex-login logout
 *
 * Codex runs the sign-in itself and keeps the login in ~/.agent-rooms/codex-home,
 * apart from your own ~/.codex. This command only shows where to sign in and
 * whether it worked; it never reads, copies or prints the login itself.
 */

import * as fs from 'node:fs';
import { codexAccountKind, codexLogin, codexLogout } from '@agent-rooms/adapters';
import { codexHomeDir, defaultDataDir } from '../daemon.js';
import { secureCodexHome } from '../agents/codex-home.js';
import { resolveFeatureFlags, SubscriptionDisabledError, type FeatureFlags } from '../features.js';

export interface CodexLoginDeps {
  dataDir?: string;
  /** Default: codex-home in the data folder, as the daemon uses. */
  codexHome?: string;
  features?: FeatureFlags;
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** null skips the Time Machine exclusion (tests). */
  tmutil?: string | null;
}

export async function codexLoginCommand(argv: string[], io: { output: NodeJS.WritableStream }, deps: CodexLoginDeps = {}): Promise<number> {
  const say = (line: string) => io.output.write(`${line}\n`);
  const features = deps.features ?? resolveFeatureFlags();
  if (!features.subscription.codex) {
    say(new SubscriptionDisabledError('codex').message);
    return 1;
  }
  const dataDir = deps.dataDir ?? defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const home = deps.codexHome ?? codexHomeDir(dataDir);
  const secure = () => secureCodexHome(home, { ...(deps.tmutil !== undefined ? { tmutil: deps.tmutil } : {}), logger: { warn: (m, f) => say(`Warning: ${m}${typeof f?.error === 'string' ? ` (${f.error})` : ''}`) } });
  await secure();
  const common = { home, ...(deps.codexBin ? { codexBin: deps.codexBin } : {}), ...(deps.env ? { env: deps.env } : {}) };
  const [command] = argv.filter((a) => !a.startsWith('--'));

  if (command === 'status') {
    const kind = await codexAccountKind(common);
    say(kind === 'chatgpt' ? 'Codex: signed in with ChatGPT' : kind === 'none' ? 'Codex: not signed in' : `Codex: signed in with ${kind}, not ChatGPT`);
    return 0;
  }
  if (command === 'logout') {
    await codexLogout(common);
    say('Codex: signed out');
    return 0;
  }
  if (command !== undefined) {
    say('usage: codex-login [--device] | codex-login status | codex-login logout');
    return 2;
  }

  const device = argv.includes('--device');
  const result = await codexLogin({
    ...common,
    method: device ? 'device' : 'browser',
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    show: ({ url, code }) => {
      if (code) say(`Open ${url} and enter this code: ${code}`);
      else say(`Open this page to sign in with ChatGPT:\n${url}`);
      say('Waiting for you to finish signing in...');
    },
  });
  // Codex has just written its login: owner-only, out of backups. Checked by metadata only.
  await secure();
  if (result.signedIn) {
    say(result.alreadySignedIn ? 'Codex is already signed in with ChatGPT.' : 'Codex is signed in with ChatGPT.');
    return 0;
  }
  say(`Sign-in did not finish: ${result.reason}`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await codexLoginCommand(process.argv.slice(2), { output: process.stdout });
}
