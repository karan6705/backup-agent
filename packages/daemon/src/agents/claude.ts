/**
 * Launching a Claude Code agent in its worktree. The daemon, not the agent,
 * decides everything about the launch: the policy session (with Claude's bash
 * sandbox recorded only when this launch turns it on), the flags and settings
 * (adapters/claude/launch.ts) and the environment. Every tool call reaches
 * the policy engine through the PreToolUse hook; nothing the agent writes is
 * parsed into an action. Shared plumbing: ./launch.ts.
 *
 * Phase 0 uses the owner's own `claude` login. Nothing here reads Claude's
 * credential files or keychain entries (claude-credentials.test.ts checks).
 */

import * as fs from 'node:fs';
import { ClaudeAdapter, type ClaudeMode } from '@agent-rooms/adapters';
import type { Daemon } from '../daemon.js';
import type { Trust } from '../policy/rules.js';
import { launchAgent, type LaunchedAgent } from './launch.js';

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

export function startClaudeAgent(daemon: Daemon, options: ClaudeAgentOptions): Promise<ClaudeAgent> {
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
        protectedPaths: [fs.realpathSync(daemon.dataDir)],
        mcpConfig: mcpConfigFile,
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.claudeBin ? { claudeBin: options.claudeBin } : {}),
        ...(options.hookCommand ? { hookCommand: options.hookCommand } : {}),
        ...(options.env ? { env: options.env } : {}),
      }),
  );
}
