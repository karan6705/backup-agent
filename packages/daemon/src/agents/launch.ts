/**
 * What every agent launch shares, whatever the engine: the policy session
 * (recorded from the daemon's own launch config, never from the agent), the
 * session temp folder, the Team Board identity and its single-use token, the
 * causal chain the policy sees, turn-boundary delivery of board messages,
 * and the agent's lifecycle events. Each engine supplies only its adapter.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findOnPath, gateVendorVersion, type AgentAdapter, type BoardServerLaunch, type VendorName } from '@agent-rooms/adapters';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import { SHIM_MAIN } from '@agent-rooms/team-board-mcp';
import { COORDINATOR } from '../coordinator/actor.js';
import type { Daemon } from '../daemon.js';
import type { SessionLaunch } from '../policy/engine.js';
import type { Trust } from '../policy/rules.js';
import { buildKind } from '../features.js';
import { LeaseCheck } from './lease-check.js';
import { nodeBinary } from '../node-runtime.js';
import { StoreClosedError } from '../store/event-store.js';

/**
 * Folders no agent may read: the data folder, every persistent login home by
 * name, and the whole worktrees folder (every room's worktrees, including
 * rooms created later). Each sandbox and the policy engine allow back only
 * the agent's own worktree: deny-then-allow, verified for Seatbelt (rule
 * order), Claude (filesystem.allowRead over denyRead) and Codex (workspace
 * root over a denied parent, command/exec on 0.165.0).
 */
export function agentProtectedPaths(daemon: Daemon): string[] {
  const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : path.join(fs.realpathSync(path.dirname(p)), path.basename(p)));
  return [...new Set([fs.realpathSync(daemon.dataDir), daemon.worktrees.root, real(daemon.codexHome), ...Object.values(daemon.loginHomes).map(real)])];
}

/**
 * The launch-time version gate for a vendor CLI (adapters/vendor-version.ts):
 * a release build refuses a version Agent Rooms has not verified; a
 * development build warns and runs the free flag check. Returns the binary
 * to spawn. `known` is a version the caller already read from the binary.
 */
export async function gateLaunchVersion(daemon: Daemon, vendor: VendorName, bin?: string, known?: string): Promise<string> {
  const resolved = bin ?? findOnPath(vendor);
  if (!resolved) throw new Error(`${vendor} is not installed (not on PATH)`);
  const gate = await gateVendorVersion(vendor, resolved, { release: buildKind() === 'release', ...(known ? { version: known } : {}) });
  for (const note of gate.notes) daemon.logger.warn(note, { vendor, version: gate.version });
  return resolved;
}

export interface AgentSpec {
  roomId: string;
  agent: string;
  taskId?: string;
  engine: 'claude' | 'codex' | 'acp';
  /** The agent's worktree, from the worktree manager. */
  worktree: string;
  trust?: Trust;
  /** The agent's role on the Team Board. Default worker; only a planner may propose a plan. */
  boardRole?: 'planner' | 'worker';
  /** Chat mode: the policy engine denies every change and install (no install requests either). */
  readOnly?: boolean;
  /**
   * false: board messages are not injected into this agent's turns here; the
   * chat service schedules its turns (within the room's limits) instead.
   */
  boardDelivery?: boolean;
  /** The vendor sandbox this launch turns on; recorded for the policy engine. */
  sandbox: (paths: { worktree: string; tempDir: string }) => SessionLaunch['sandbox'];
}

export interface AgentPlumbing {
  worktree: string;
  tempDir: string;
  /** Where the agent's CLI finds the Team Board MCP server. */
  board: BoardServerLaunch;
  /** The same, as an owner-only MCP config file (Claude's --mcp-config). */
  mcpConfigFile: string;
  /** An owner-only folder in the daemon's run folder, removed with the session. */
  privateDir: (name: string) => string;
}

export interface LaunchedAgent<A extends AgentAdapter> {
  readonly adapter: A;
  /** The policy engine's session for this agent. */
  readonly policySession: string;
  /** Start a turn. `causalChain`: the events that led to it, so the policy sees a remote origin. */
  send(text: string, causalChain?: string[]): Promise<void>;
  /** Queue text for the next turn boundary; its events join the causal chain. */
  inject(text: string, causalChain?: string[]): void;
  stop(): Promise<void>;
}

export async function launchAgent<A extends AgentAdapter>(
  daemon: Daemon,
  spec: AgentSpec,
  makeAdapter: (plumbing: AgentPlumbing) => A,
): Promise<LaunchedAgent<A>> {
  const worktree = fs.realpathSync(spec.worktree);
  const tempDir = makeSessionTempDir();
  const cleanups: Array<() => void> = [() => removeSessionTempDir(tempDir)];
  const cleanUp = () => {
    for (const c of cleanups.splice(0).reverse()) {
      try {
        c();
      } catch {
        // Keep cleaning up.
      }
    }
  };

  const policySession = daemon.policy.registerSession({
    roomId: spec.roomId,
    agent: spec.agent,
    ...(spec.taskId !== undefined ? { taskId: spec.taskId } : {}),
    engine: spec.engine,
    worktree,
    tempDir,
    trust: spec.trust ?? 'own',
    ...(spec.readOnly ? { readOnly: true } : {}),
    sandbox: spec.sandbox({ worktree, tempDir }),
  });
  cleanups.push(() => daemon.policy.endSession(policySession));
  let chain: string[] = [];

  // The Team Board: identity bound to a single-use token the MCP shim reads
  // (and deletes) from an owner-only file; never argv or the environment.
  const runDir = path.join(daemon.dataDir, 'run');
  const role = spec.boardRole ?? 'worker';
  const identity = { roomId: spec.roomId, agent: spec.agent, role };
  const boardToken = daemon.boardServer.register(identity);
  cleanups.push(boardToken.release);
  cleanups.push(
    daemon.board.join(identity, {
      engine: spec.engine,
      chain: () => chain,
      // Chat mode offers no installs: request_install answers that it is not available.
      ...(spec.readOnly
        ? {}
        : {
            install: (args: { name?: string; version?: string }, causalChain: string[]) =>
              void daemon.installs.request({
                ...(args.name !== undefined ? { name: args.name } : {}),
                ...(args.version !== undefined ? { version: args.version } : {}),
                session: policySession,
                roomId: spec.roomId,
                agent: spec.agent,
                engine: spec.engine,
                worktree,
                causalChain,
              }),
          }),
    }),
  );
  const secretFile = (name: string, content: string) => {
    const file = path.join(runDir, `${name}-${randomBytes(6).toString('hex')}`);
    fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
    cleanups.push(() => fs.rmSync(file, { force: true }));
    return file;
  };
  const tokenFile = secretFile('board.token', boardToken.token);
  const board: BoardServerLaunch = {
    command: nodeBinary(),
    args: [SHIM_MAIN, '--endpoint', daemon.boardServer.endpoint, '--token-file', tokenFile, ...(role === 'planner' ? ['--planner'] : [])],
  };
  const mcpConfigFile = secretFile('mcp.json', JSON.stringify({ mcpServers: { [TEAM_BOARD_SERVER]: board } }));
  const privateDir = (name: string) => {
    const dir = path.join(runDir, `${name}-${randomBytes(6).toString('hex')}`);
    fs.mkdirSync(dir, { mode: 0o700 });
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  let adapter: A;
  try {
    adapter = makeAdapter({ worktree, tempDir, board, mcpConfigFile, privateDir });
  } catch (err) {
    cleanUp();
    throw err;
  }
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

  const record = (payload: Record<string, unknown>) => {
    try {
      daemon.store.append({
        room_id: spec.roomId,
        type: 'agent',
        ...COORDINATOR,
        causal_chain: [],
        payload: { agent: spec.agent, engine: spec.engine, ...(spec.taskId !== undefined ? { task_id: spec.taskId } : {}), ...payload },
      });
    } catch (err) {
      // A vendor event after the log closed: the store has already logged it as a warning.
      if (!(err instanceof StoreClosedError)) throw err;
    }
  };
  const leaseCheck = new LeaseCheck(daemon, { roomId: spec.roomId, agent: spec.agent, ...(spec.taskId !== undefined ? { taskId: spec.taskId } : {}), engine: spec.engine, worktree });
  adapter.onEvent((e) => {
    if (e.type === 'turn_end') {
      record({
        action: 'turn_completed',
        ...(e.vendorSessionRef ? { vendor_session_ref: e.vendorSessionRef } : {}),
        usage: {
          input: e.usage?.input ?? 0,
          output: e.usage?.output ?? 0,
          cost_usd: e.costUsd ?? 0,
          ...(e.usage?.cachedInput !== undefined ? { cached_input: e.usage.cachedInput } : {}),
        },
      });
      // The second layer behind the sandbox: anything changed outside the agent's write leases is flagged now.
      void leaseCheck.check(chain);
    } else if (e.type === 'error') {
      record({ action: 'error', error: e.message.slice(0, 1024) });
    }
  });

  // Board messages arrive at the next turn boundary, as envelopes.
  if (spec.boardDelivery !== false) cleanups.push(
    daemon.board.onDeliver((d) => {
      if (d.roomId !== spec.roomId || d.to !== spec.agent) return false;
      chain = [...new Set([...chain, ...d.eventIds])].slice(-64);
      adapter.inject(d.text);
      return true;
    }),
  );

  try {
    await adapter.start();
  } catch (err) {
    await adapter.stop().catch(() => undefined);
    cleanUp();
    throw err;
  }
  record({ action: 'started' });
  let stopping: Promise<void> | undefined;
  const launched: LaunchedAgent<A> = {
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
    stop() {
      // Once, however many callers (the owner, the daemon's shutdown) ask.
      stopping ??= (async () => {
        try {
          await adapter.stop();
          await leaseCheck.check(chain).catch(() => undefined);
          cleanUp();
          record({ action: 'stopped' });
        } finally {
          daemon.agents.delete(launched);
        }
      })();
      return stopping;
    },
  };
  daemon.agents.add(launched);
  return launched;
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
