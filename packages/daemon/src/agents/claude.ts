/**
 * Launching a Claude Code agent in its worktree. The daemon, not the agent,
 * decides everything about the launch: the policy session (with Claude's bash
 * sandbox recorded only when this launch turns it on), the flags and settings
 * (adapters/claude/launch.ts) and the environment. Every tool call reaches
 * the policy engine through the PreToolUse hook; nothing the agent writes is
 * parsed into an action. Shared plumbing: ./launch.ts.
 *
 * Phase 0 uses the owner's own `claude` login (Claude's subscription mode,
 * behind its feature flag). Nothing here reads Claude's credential files or
 * keychain entries (claude-credentials.test.ts checks).
 */

import { ClaudeAdapter, hookCommand, type ClaudeMode } from '@agent-rooms/adapters';
import { nodeBinary } from '../node-runtime.js';
import type { Daemon } from '../daemon.js';
import { assertSubscription } from '../features.js';
import type { Trust } from '../policy/rules.js';
import { agentProtectedPaths, gateLaunchVersion, launchAgent, type LaunchedAgent } from './launch.js';

export { makeSessionTempDir, removeSessionTempDir } from './launch.js';

export interface ClaudeAgentOptions {
  roomId: string;
  agent: string;
  taskId?: string;
  /** The agent's worktree, from the worktree manager. */
  worktree: string;
  mode: ClaudeMode;
  model?: string;
  /** The agent's role on the Team Board. Default worker; only a planner may propose a plan. */
  boardRole?: 'planner' | 'worker';
  trust?: Trust;
  /** Chat mode: read-only (launch.ts). */
  readOnly?: boolean;
  /** Chat mode: false, the chat service schedules turns (launch.ts). */
  boardDelivery?: boolean;
  /** Claude Code's bash sandbox (worktree-only writes, no network). Default on. */
  sandbox?: boolean;
  /** The daemon's instructions for the agent, passed with --append-system-prompt. */
  instructions?: string;
  /** Tests: a stand-in claude and the hook client run from source. */
  claudeBin?: string;
  hookCommand?: string;
  env?: NodeJS.ProcessEnv;
}

export type ClaudeAgent = LaunchedAgent<ClaudeAdapter>;

export async function startClaudeAgent(daemon: Daemon, options: ClaudeAgentOptions): Promise<ClaudeAgent> {
  // The owner's own `claude` login is Claude's subscription mode.
  assertSubscription(daemon.features, 'claude');
  // The real claude (not a test stand-in): a version Agent Rooms has verified, or the dev checks.
  if (options.claudeBin === undefined || options.claudeBin === 'claude') await gateLaunchVersion(daemon, 'claude');
  const sandboxed = options.sandbox !== false;
  return launchAgent(
    daemon,
    {
      roomId: options.roomId,
      agent: options.agent,
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      engine: 'claude',
      worktree: options.worktree,
      ...(options.trust ? { trust: options.trust } : {}),
      ...(options.boardRole ? { boardRole: options.boardRole } : {}),
      ...(options.readOnly ? { readOnly: true } : {}),
      ...(options.boardDelivery === false ? { boardDelivery: false } : {}),
      sandbox: ({ worktree, tempDir }) =>
        sandboxed ? { kind: 'claude-bash-sandbox', writableRoots: [worktree, tempDir], networkAccess: false } : { kind: 'none' },
    },
    ({ worktree, tempDir, mcpConfigFile }) =>
      new ClaudeAdapter({
        server: daemon.hooks,
        name: options.agent,
        cwd: worktree,
        mode: options.mode,
        sandbox: sandboxed,
        tempDir,
        protectedPaths: agentProtectedPaths(daemon),
        mcpConfig: mcpConfigFile,
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.claudeBin ? { claudeBin: options.claudeBin } : {}),
        // The hook client runs on a real Node (inside the app, not the Electron helper).
        hookCommand: options.hookCommand ?? hookCommand(nodeBinary()),
        ...(options.env ? { env: options.env } : {}),
      }),
  );
}
