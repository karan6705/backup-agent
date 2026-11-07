/**
 * Launching a Claude Code agent in its worktree. The daemon, not the agent,
 * decides everything about the launch: the policy session (no vendor
 * sandbox for Claude), the flags and settings (adapters/claude/launch.ts) and
 * the environment. Every tool call reaches the policy engine through the
 * PreToolUse hook; nothing the agent writes is parsed into an action.
 *
 * Phase 0 uses the owner's own `claude` login. Nothing here reads Claude's
 * credential files or keychain entries (claude-agent.test.ts checks).
 */

import * as fs from 'node:fs';
import { ClaudeAdapter, type ClaudeMode } from '@agent-rooms/adapters';
import { COORDINATOR } from '../coordinator/actor.js';
import type { Daemon } from '../daemon.js';
import type { Trust } from '../policy/rules.js';

export interface ClaudeAgentOptions {
  roomId: string;
  agent: string;
  taskId?: string;
  /** The agent's worktree, from the worktree manager. */
  worktree: string;
  mode: ClaudeMode;
  model?: string;
  /** MCP config JSON (the Team Board), when there is one. */
  mcpConfig?: string;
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

export interface ClaudeAgent {
  readonly adapter: ClaudeAdapter;
  /** The policy engine's session for this agent. */
  readonly policySession: string;
  /** Start a turn. `causalChain`: the events that led to it, so the policy sees a remote origin. */
  send(text: string, causalChain?: string[]): Promise<void>;
  stop(): Promise<void>;
}

export async function startClaudeAgent(daemon: Daemon, options: ClaudeAgentOptions): Promise<ClaudeAgent> {
  const worktree = fs.realpathSync(options.worktree);
  const policySession = daemon.policy.registerSession({
    roomId: options.roomId,
    agent: options.agent,
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    engine: 'claude',
    worktree,
    trust: options.trust ?? 'own',
    // Recorded from this launch config, never from anything the agent reports.
    sandbox:
      options.sandbox === false
        ? { kind: 'none' }
        : { kind: 'claude-bash-sandbox', writableRoots: [worktree], networkAccess: false },
  });
  let chain: string[] = [];

  const adapter = new ClaudeAdapter({
    server: daemon.hooks,
    name: options.agent,
    cwd: worktree,
    mode: options.mode,
    sandbox: options.sandbox !== false,
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.mcpConfig ? { mcpConfig: options.mcpConfig } : {}),
    ...(options.claudeBin ? { claudeBin: options.claudeBin } : {}),
    ...(options.hookCommand ? { hookCommand: options.hookCommand } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  adapter.onPermissionRequest(async (call) => {
    const result = await daemon.policy.authorize({
      session: policySession,
      origin: 'own_agent',
      causalChain: chain,
      action: call.action,
      vendor: { tool: call.tool, ref: call.ref, raw: call.raw },
    });
    return result.outcome === 'allow'
      ? { allow: true, reason: `allowed by Agent Rooms policy (${result.scope})` }
      : { allow: false, reason: result.reason };
  });

  const record = (payload: Record<string, unknown>) =>
    daemon.store.append({
      room_id: options.roomId,
      type: 'agent',
      ...COORDINATOR,
      causal_chain: [],
      payload: { agent: options.agent, engine: 'claude', ...payload },
    });
  adapter.onEvent((e) => {
    if (e.type === 'turn_end') {
      record({
        action: 'turn_completed',
        ...(e.vendorSessionRef ? { vendor_session_ref: e.vendorSessionRef } : {}),
        usage: { input: 0, output: 0, cost_usd: e.costUsd ?? 0 },
      });
    } else if (e.type === 'error') {
      record({ action: 'error', error: e.message.slice(0, 1024) });
    }
  });

  await adapter.start();
  record({ action: 'started' });
  return {
    adapter,
    policySession,
    async send(text, causalChain = []) {
      chain = causalChain;
      await adapter.send(text);
    },
    async stop() {
      await adapter.stop();
      daemon.policy.endSession(policySession);
      record({ action: 'stopped' });
    },
  };
}
