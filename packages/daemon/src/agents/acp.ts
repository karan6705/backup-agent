/**
 * Launching an ACP agent: grok, opencode, gemini (Gemini CLI) or agy
 * (Antigravity CLI, Google's replacement for Gemini CLI and the main Google
 * agent). Settings per vendor: adapters/src/acp/vendors.ts; verification:
 * tools/compat-sweep/compat-matrix.json.
 *
 * - The binary is the owner's own, resolved and checked (signature or npm
 *   package, then version) before every launch; never one we bundle.
 * - apiKey (default): the key comes from our keychain into this one child's
 *   environment. A fresh vendor home per session.
 * - subscription (grok, gemini only): the binary's own login, made once with
 *   `agent-login`, kept by the binary in a persistent app-owned home in the
 *   data folder (grok-home, gemini-home), never the owner's ~/.grok or
 *   ~/.gemini. Behind each vendor's flag: development only until xAI and
 *   Google confirm commercial use. agy has none: its Google sign-in sits in
 *   the shared macOS Keychain. opencode has none: it is a harness.
 * - The agent runs under our Seatbelt profile. It allows network, so the
 *   policy engine does not treat it as confined.
 */

import { AcpAdapter, ACP_SUBSCRIPTION, checkVendorBinary, type AcpVendor, type OpencodeProvider } from '@agent-rooms/adapters';
import * as os from 'node:os';
import { LOGIN_FILES, type Daemon, type LoginHomeVendor } from '../daemon.js';
import { assertSubscription } from '../features.js';
import type { ApiKeyName, ApiKeys } from '../keychain.js';
import type { Trust } from '../policy/rules.js';
import { secureLoginHome } from './codex-home.js';
import { agentProtectedPaths, gateLaunchVersion, launchAgent, type LaunchedAgent } from './launch.js';

/** Which keychain key each vendor's API-key mode uses. */
const VENDOR_KEY: Record<Exclude<AcpVendor, 'opencode'>, ApiKeyName> = { grok: 'xai', gemini: 'google', agy: 'google' };
/** And for opencode, which keychain key belongs to the chosen provider. */
const OPENCODE_KEY: Record<OpencodeProvider, ApiKeyName> = { openai: 'openai', anthropic: 'anthropic', xai: 'xai', google: 'google' };

export interface AcpAgentOptions {
  vendor: AcpVendor;
  roomId: string;
  agent: string;
  taskId?: string;
  worktree: string;
  /** Default apiKey. */
  auth?: 'apiKey' | 'subscription';
  /** opencode: the provider and model (provider/model). Required for opencode. */
  opencode?: { provider: OpencodeProvider; model: string };
  model?: string;
  keys?: ApiKeys;
  boardRole?: 'planner' | 'worker';
  trust?: Trust;
  /** Chat mode: read-only (launch.ts). */
  readOnly?: boolean;
  /** Chat mode: false, the chat service schedules turns (launch.ts). */
  boardDelivery?: boolean;
  instructions?: string;
  /** An explicit binary instead of the PATH lookup (still checked). */
  bin?: string;
  /** Tests: a stand-in binary, unchecked and run without the Seatbelt wrapper. */
  testBin?: string;
  env?: NodeJS.ProcessEnv;
}

export type AcpAgent = LaunchedAgent<AcpAdapter>;

export async function startAcpAgent(daemon: Daemon, options: AcpAgentOptions): Promise<AcpAgent> {
  const { vendor } = options;
  const mode = options.auth ?? 'apiKey';
  const keys = options.keys ?? daemon.keys;
  let apiKey: (() => string) | undefined;
  let loginHome: string | undefined;

  if (mode === 'subscription') {
    if (!ACP_SUBSCRIPTION[vendor]) throw new Error(`${vendor} has no subscription mode; use an API key`);
    const v = vendor as LoginHomeVendor;
    assertSubscription(daemon.features, v);
    loginHome = daemon.loginHomes[v];
    await secureLoginHome(loginHome, { tmutil: daemon.tmutil, logger: daemon.logger, credentialFiles: LOGIN_FILES[v] });
  } else {
    if (vendor === 'opencode' && !options.opencode) throw new Error('opencode needs a provider and model, for example openai and openai/gpt-5');
    const name = vendor === 'opencode' ? OPENCODE_KEY[options.opencode!.provider] : VENDOR_KEY[vendor];
    if (!keys.has(name)) throw new Error(`no ${name} API key in the keychain; store one with: pnpm --filter @agent-rooms/daemon keys set ${name}`);
    apiKey = () => {
      const key = keys.get(name);
      if (!key) throw new Error(`the ${name} API key is no longer in the keychain`);
      return key;
    };
  }

  let bin: string;
  if (options.testBin) bin = options.testBin;
  else {
    const checked = await checkVendorBinary(vendor, { ...(options.bin ? { bin: options.bin } : {}), ...(options.env ? { env: options.env } : {}) });
    bin = await gateLaunchVersion(daemon, vendor, checked.bin, checked.version);
  }

  return launchAgent(
    daemon,
    {
      roomId: options.roomId,
      agent: options.agent,
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      engine: 'acp',
      worktree: options.worktree,
      ...(options.trust ? { trust: options.trust } : {}),
      ...(options.boardRole ? { boardRole: options.boardRole } : {}),
      ...(options.readOnly ? { readOnly: true } : {}),
      ...(options.boardDelivery === false ? { boardDelivery: false } : {}),
      sandbox: ({ worktree, tempDir }) =>
        options.testBin ? { kind: 'none' } : { kind: 'agent-rooms-seatbelt', writableRoots: [worktree, tempDir], networkAccess: true },
    },
    ({ worktree, tempDir, board, privateDir }) => {
      const tokenFile = board.args[board.args.indexOf('--token-file') + 1];
      return new AcpAdapter({
        vendor,
        auth: mode,
        cwd: worktree,
        tempDir,
        vendorHome: loginHome ?? privateDir(`${vendor}-home`),
        profileDir: privateDir('sandbox'),
        ownerHome: os.homedir(),
        protectedPaths: agentProtectedPaths(daemon),
        board,
        boardFiles: tokenFile ? [tokenFile] : [],
        ...(apiKey ? { apiKey } : {}),
        ...(options.opencode ? { opencode: options.opencode } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.instructions ? { instructions: options.instructions } : {}),
        bin,
        ...(options.testBin ? { unsandboxed: true } : {}),
        ...(options.env ? { env: options.env } : {}),
      });
    },
  );
}
