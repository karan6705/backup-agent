/**
 * Launching a Codex agent (`codex app-server`) in its worktree. Two modes:
 *
 * - apiKey (default): the key comes from the OS keychain at login and goes
 *   to codex over the protocol, into an ephemeral credential store: never a
 *   file, the environment, a log or an event. A fresh CODEX_HOME per session.
 * - subscription: codex's own ChatGPT login, made once with `codex-login`
 *   and kept and refreshed by codex in the persistent ~/.agent-rooms/codex-home
 *   (never the owner's ~/.codex). We never read, copy or log those tokens.
 *   Behind the codex subscription flag: off in release builds, "Pending
 *   OpenAI approval."
 *
 * Either way the config.toml in CODEX_HOME is ours, rewritten every launch,
 * and sandboxed commands can never read CODEX_HOME or the data folder.
 * Shared plumbing: ./launch.ts.
 */

import { CodexAdapter, type CodexAuth } from '@agent-rooms/adapters';
import type { Daemon } from '../daemon.js';
import { assertSubscription } from '../features.js';
import { secureCodexHome } from './codex-home.js';
import type { ApiKeys } from '../keychain.js';
import type { Trust } from '../policy/rules.js';
import { agentProtectedPaths, gateLaunchVersion, launchAgent, type LaunchedAgent } from './launch.js';

export interface CodexAgentOptions {
  roomId: string;
  agent: string;
  taskId?: string;
  worktree: string;
  /** How codex signs in. Default apiKey. */
  auth?: 'apiKey' | 'subscription';
  /** Where the OpenAI key is (apiKey mode). Default: the daemon's keychain-backed ApiKeys. */
  keys?: ApiKeys;
  model?: string;
  boardRole?: 'planner' | 'worker';
  trust?: Trust;
  /** The daemon's instructions for the agent (codex developerInstructions). */
  instructions?: string;
  /** Tests: a stand-in codex. */
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
}

export type CodexAgent = LaunchedAgent<CodexAdapter>;

export async function startCodexAgent(daemon: Daemon, options: CodexAgentOptions): Promise<CodexAgent> {
  const mode = options.auth ?? 'apiKey';
  if (options.codexBin === undefined) await gateLaunchVersion(daemon, 'codex');
  let auth: CodexAuth;
  if (mode === 'subscription') {
    assertSubscription(daemon.features, 'codex');
    await secureCodexHome(daemon.codexHome, { tmutil: daemon.tmutil, logger: daemon.logger });
    auth = { mode: 'subscription' };
  } else {
    const keys = options.keys ?? daemon.keys;
    if (!keys.has('openai')) {
      throw new Error('no OpenAI API key in the keychain; store one with: pnpm --filter @agent-rooms/daemon keys set openai');
    }
    auth = {
      mode: 'apiKey',
      apiKey: () => {
        const key = keys.get('openai');
        if (!key) throw new Error('the OpenAI API key is no longer in the keychain');
        return key;
      },
    };
  }
  return launchAgent(
    daemon,
    {
      roomId: options.roomId,
      agent: options.agent,
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      engine: 'codex',
      worktree: options.worktree,
      ...(options.trust ? { trust: options.trust } : {}),
      ...(options.boardRole ? { boardRole: options.boardRole } : {}),
      // Codex's own sandbox, exactly as the adapter checks it on thread/start.
      sandbox: ({ worktree, tempDir }) => ({ kind: 'codex-workspace-write', writableRoots: [worktree, tempDir], networkAccess: false }),
    },
    ({ worktree, tempDir, board, privateDir }) =>
      new CodexAdapter({
        cwd: worktree,
        tempDir,
        // The subscription home persists (codex keeps its login there); an API-key home is the session's own.
        home: mode === 'subscription' ? daemon.codexHome : privateDir('codex-home'),
        auth,
        board,
        protectedPaths: agentProtectedPaths(daemon),
        ...(options.model ? { model: options.model } : {}),
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...(options.codexBin ? { codexBin: options.codexBin } : {}),
        ...(options.env ? { env: options.env } : {}),
      }),
  );
}
