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

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeAdapter, type ClaudeMode } from '@agent-rooms/adapters';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import { SHIM_MAIN } from '@agent-rooms/team-board-mcp';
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

export interface ClaudeAgent {
  readonly adapter: ClaudeAdapter;
  /** The policy engine's session for this agent. */
  readonly policySession: string;
  /** Start a turn. `causalChain`: the events that led to it, so the policy sees a remote origin. */
  send(text: string, causalChain?: string[]): Promise<void>;
  /** Queue text for the next turn boundary; its events join the causal chain. */
  inject(text: string, causalChain?: string[]): void;
  stop(): Promise<void>;
}

export async function startClaudeAgent(daemon: Daemon, options: ClaudeAgentOptions): Promise<ClaudeAgent> {
  const worktree = fs.realpathSync(options.worktree);
  const tempDir = makeSessionTempDir();
  const policySession = daemon.policy.registerSession({
    roomId: options.roomId,
    agent: options.agent,
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    engine: 'claude',
    worktree,
    tempDir,
    trust: options.trust ?? 'own',
    // Recorded from this launch config, never from anything the agent reports.
    sandbox:
      options.sandbox === false
        ? { kind: 'none' }
        : { kind: 'claude-bash-sandbox', writableRoots: [worktree, tempDir], networkAccess: false },
  });
  let chain: string[] = [];

  // The Team Board: the session's identity is bound here, to a token the MCP
  // shim reads from an owner-only file (never argv or the environment).
  const runDir = path.join(daemon.dataDir, 'run');
  const role = options.boardRole ?? 'worker';
  const identity = { roomId: options.roomId, agent: options.agent, role };
  const boardToken = daemon.boardServer.register(identity);
  const leaveBoard = daemon.board.join(identity, { engine: 'claude', chain: () => chain });
  const secret = (name: string, content: string) => {
    const file = path.join(runDir, `${name}-${randomBytes(6).toString('hex')}`);
    fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
    return file;
  };
  const tokenFile = secret('board.token', boardToken.token);
  const mcpConfigFile = secret(
    'mcp.json',
    JSON.stringify({
      mcpServers: {
        [TEAM_BOARD_SERVER]: {
          command: process.execPath,
          args: [SHIM_MAIN, '--endpoint', daemon.boardServer.endpoint, '--token-file', tokenFile, ...(role === 'planner' ? ['--planner'] : [])],
        },
      },
    }),
  );
  const leaveBoardFully = () => {
    leaveBoard();
    boardToken.release();
    for (const f of [tokenFile, mcpConfigFile]) fs.rmSync(f, { force: true });
  };

  const adapter = new ClaudeAdapter({
    server: daemon.hooks,
    name: options.agent,
    cwd: worktree,
    mode: options.mode,
    sandbox: options.sandbox !== false,
    tempDir,
    protectedPaths: [fs.realpathSync(daemon.dataDir)],
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.model ? { model: options.model } : {}),
    mcpConfig: mcpConfigFile,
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

  // Board messages arrive at the next turn boundary, as envelopes.
  const stopDelivery = daemon.board.onDeliver((d) => {
    if (d.roomId !== options.roomId || d.to !== options.agent) return false;
    chain = [...new Set([...chain, ...d.eventIds])].slice(-64);
    adapter.inject(d.text);
    return true;
  });

  try {
    await adapter.start();
  } catch (err) {
    stopDelivery();
    leaveBoardFully();
    removeSessionTempDir(tempDir);
    throw err;
  }
  record({ action: 'started' });
  return {
    adapter,
    policySession,
    async send(text, causalChain = []) {
      chain = causalChain;
      await adapter.send(text);
    },
    inject(text, causalChain = []) {
      // A superset of the causes is safe: more taint, never less.
      chain = [...new Set([...chain, ...causalChain])].slice(-64);
      adapter.inject(text);
    },
    async stop() {
      stopDelivery();
      leaveBoardFully();
      await adapter.stop();
      daemon.policy.endSession(policySession);
      removeSessionTempDir(tempDir);
      record({ action: 'stopped' });
    },
  };
}

/**
 * The session's own temp folder: a fresh owner-only /tmp/ar-<random>. Claude
 * points sandboxed commands' TMPDIR under it only when the path is short
 * (verified on 2.1.301: a 25-character path worked, a 47-character one fell
 * back to the shared per-user folder), so it cannot live under the data
 * folder in the home directory.
 */
export function makeSessionTempDir(): string {
  const dir = fs.mkdtempSync(process.platform === 'win32' ? path.join(os.tmpdir(), 'ar-') : '/tmp/ar-');
  fs.chmodSync(dir, 0o700);
  return dir;
}

export function removeSessionTempDir(dir: string): void {
  // Only ever a folder this module made.
  if (!/[\\/]ar-[A-Za-z0-9]{6}$/.test(dir)) throw new Error(`refusing to remove ${dir}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
