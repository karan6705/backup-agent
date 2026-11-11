/**
 * Launching a Codex agent (`codex app-server`) in its worktree, in API-key
 * mode (CLAUDE.md: the only Codex mode at launch). The key comes from the OS
 * keychain at login and goes to codex over the protocol, into an ephemeral
 * credential store: never a file, the environment, a log or an event. Each
 * session gets a fresh CODEX_HOME in the daemon's run folder, so the owner's
 * ~/.codex config, profiles and MCP servers never load. Subscription
 * (ChatGPT) login stays behind a disabled flag until OpenAI approves it.
 * Shared plumbing: ./launch.ts.
 */

import * as fs from 'node:fs';
import { CodexAdapter } from '@agent-rooms/adapters';
import type { Daemon } from '../daemon.js';
import type { ApiKeys } from '../keychain.js';
import type { Trust } from '../policy/rules.js';
import { launchAgent, type LaunchedAgent } from './launch.js';

export interface CodexAgentOptions {
  roomId: string;
  agent: string;
  taskId?: string;
  worktree: string;
  /** Where the OpenAI key is. Default: the daemon's keychain-backed ApiKeys. */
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

export function startCodexAgent(daemon: Daemon, options: CodexAgentOptions): Promise<CodexAgent> {
  const keys = options.keys ?? daemon.keys;
  if (!keys.has('openai')) {
    return Promise.reject(new Error('no OpenAI API key in the keychain; store one with: pnpm --filter @agent-rooms/daemon keys set openai'));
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
        home: privateDir('codex-home'),
        board,
        protectedPaths: [fs.realpathSync(daemon.dataDir)],
        apiKey: () => {
          const key = keys.get('openai');
          if (!key) throw new Error('the OpenAI API key is no longer in the keychain');
          return key;
        },
        ...(options.model ? { model: options.model } : {}),
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...(options.codexBin ? { codexBin: options.codexBin } : {}),
        ...(options.env ? { env: options.env } : {}),
      }),
  );
}
