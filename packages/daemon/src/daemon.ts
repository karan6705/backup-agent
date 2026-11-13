/**
 * Daemon startup. Phase 0 is CLI-only; this grows the policy engine,
 * adapters and Team Board in later steps.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { HookServer } from '@agent-rooms/adapters';
import { BoardServer } from '@agent-rooms/team-board-mcp';
import { BoardService } from './board/board-service.js';
import { inspectClaudeManagedSettings } from './agents/claude-managed.js';
import { ApiKeys, osKeychain, type SecretStore } from './keychain.js';
import { createLogger, type Logger } from './logger.js';
import { ApprovalService, type ApprovalPrompt, type Notifier } from './policy/approvals.js';
import { PolicyEngine } from './policy/engine.js';
import { DEFAULT_POLICY_FILE, loadPolicy } from './policy/rules.js';
import { EventStore } from './store/event-store.js';
import type { GitRunner } from './worktrees/git.js';
import { TMUTIL } from './agents/codex-home.js';
import { agentProtectedPaths, makeSessionTempDir, removeSessionTempDir } from './agents/launch.js';
import { InstallService } from './installs/service.js';
import type { NpmRunner } from './installs/npm.js';
import { resolveFeatureFlags, type FeatureFlags } from './features.js';
import { LeaseManager } from './worktrees/leases.js';
import { WorktreeManager } from './worktrees/manager.js';

export interface DaemonOptions {
  /** Defaults to AR_DATA_DIR, then ~/.agent-rooms. */
  dataDir?: string;
  logger?: Logger;
  git?: GitRunner;
  now?: () => Date;
  /** The rules file. Defaults to the bundled default-rules.yaml. */
  policyFile?: string;
  /** Where approval cards go, e.g. createCliPrompt. */
  prompt?: ApprovalPrompt;
  /** Where notices go (summaries and alarms), e.g. createCliNotifier. */
  notifier?: Notifier;
  /** Where API keys live. Default: the OS keychain. Tests pass an in-memory store. */
  secrets?: SecretStore;
  /** Codex subscription mode's persistent CODEX_HOME. Default: codex-home in the data folder. */
  codexHome?: string;
  /** Grok and Gemini subscription modes' persistent homes. Default: grok-home and gemini-home in the data folder. */
  loginHomes?: Partial<Record<LoginHomeVendor, string>>;
  /** The Time Machine tool for the codex login folder's backup exclusion; null skips it. Default /usr/bin/tmutil. */
  tmutil?: string | null;
  /** Feature flag overrides; the rest come from the build kind (features.ts). */
  features?: { subscription?: Partial<FeatureFlags['subscription']> };
  /** Claude Code's managed settings folder and MDM profile folders. Tests only; defaults per OS. */
  claudeManaged?: { dir?: string; profileDirs?: string[] };
  /** Tests: a stand-in npm for the package installer. */
  npm?: NpmRunner;
  /** Tests: how long an approval card waits (default 15 minutes). */
  approvalTtlMs?: number;
}

export interface Daemon {
  readonly dataDir: string;
  readonly store: EventStore;
  readonly leases: LeaseManager;
  readonly worktrees: WorktreeManager;
  readonly approvals: ApprovalService;
  readonly policy: PolicyEngine;
  /** Where Claude Code's PreToolUse hooks ask the policy engine. */
  readonly hooks: HookServer;
  /** The Team Board: its rules, and the socket agents' MCP shims call. */
  readonly board: BoardService;
  readonly boardServer: BoardServer;
  /** API keys, from the OS keychain. */
  readonly keys: ApiKeys;
  readonly features: FeatureFlags;
  /** Where codex keeps its own ChatGPT login (subscription mode). No agent may read it. */
  readonly codexHome: string;
  /** Where grok (GROK_HOME) and gemini (GEMINI_CLI_HOME) keep their own logins (subscription mode). No agent may read them. */
  readonly loginHomes: Record<LoginHomeVendor, string>;
  readonly tmutil: string | null;
  readonly logger: Logger;
  /** Package installs agents ask for (Team Board request_install), run by the daemon. */
  readonly installs: InstallService;
  /** Agents running now; stop() stops them first. */
  readonly agents: Set<{ stop(): Promise<void> }>;
  /**
   * Ordered shutdown, so every audit event is written before the log closes:
   * stop the agents and wait for them, expire approval cards still waiting
   * (recorded), wait for running installs, close the hook and board servers,
   * then close the event store. A write that still arrives later is logged as
   * a warning with its event type (never silently dropped).
   */
  stop(): Promise<void>;
}

export function defaultDataDir(): string {
  return process.env.AR_DATA_DIR || path.join(os.homedir(), '.agent-rooms');
}

/**
 * The persistent CODEX_HOME for Codex subscription mode: codex keeps its own
 * ChatGPT login here, apart from the owner's ~/.codex. Inside the data
 * folder, so every sandbox already denies it; agents get it denied by name too.
 */
export function codexHomeDir(dataDir: string): string {
  return path.join(dataDir, 'codex-home');
}

/** ACP vendors with a subscription login of their own. */
export type LoginHomeVendor = 'grok' | 'gemini';

/**
 * The login files a vendor writes in its home, checked by metadata only
 * (never opened). Gemini 0.68.0 with GEMINI_FORCE_FILE_STORAGE writes
 * .gemini/gemini-credentials.json (0600; seen after the owner's sign-in on
 * 2026-11-12); oauth_creds.json is its other storage's name.
 */
export const LOGIN_FILES: Record<LoginHomeVendor, string[]> = {
  grok: ['auth.json'],
  gemini: ['.gemini/gemini-credentials.json', '.gemini/oauth_creds.json'],
};

/** Whether a vendor's own login is in its app-owned home (a file exists; nothing is read). */
export function hasLogin(dataDir: string, vendor: LoginHomeVendor): boolean {
  return LOGIN_FILES[vendor].some((f) => fs.existsSync(path.join(loginHomeDir(dataDir, vendor), f)));
}

/** The persistent home where a vendor keeps its own login: grok-home, gemini-home. In the data folder, like codex-home. */
export function loginHomeDir(dataDir: string, vendor: LoginHomeVendor): string {
  return path.join(dataDir, `${vendor}-home`);
}

/**
 * Open the room database and verify every hash chain before anything else
 * runs. A broken chain throws ChainBrokenError naming the first bad event;
 * the daemon does not start on a log it cannot trust. Then load the policy
 * rules (an invalid file makes the engine deny everything), expire leases
 * past their TTL and approvals nobody can answer any more, and remove
 * orphaned worktrees.
 */
export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const logger = options.logger ?? createLogger();
  const store = EventStore.open(path.join(dataDir, 'rooms.db'), {
    ...(options.now ? { now: options.now } : {}),
    onLateWrite: (late) => logger.warn('an event arrived after the event log closed and was not recorded', { type: late.type, room: late.roomId }),
  });
  logger.info('event log verified', { file: store.file });
  try {
    const leases = new LeaseManager(store, options.now ? { now: options.now } : {});
    const approvals = new ApprovalService(store, {
      ...(options.now ? { now: options.now } : {}),
      ...(options.prompt ? { prompt: options.prompt } : {}),
      ...(options.notifier ? { notifier: options.notifier } : {}),
      ...(options.approvalTtlMs !== undefined ? { ttlMs: options.approvalTtlMs } : {}),
    });
    const worktrees = new WorktreeManager(store, { dataDir, approvals, ...(options.git ? { git: options.git } : {}) });
    const loaded = loadPolicy(options.policyFile ?? DEFAULT_POLICY_FILE);
    if (loaded.ok) logger.info('policy rules loaded', { file: loaded.policy.file, rules: loaded.policy.rules.length });
    else logger.error('policy rules are invalid; every action will be denied', { file: loaded.file, error: loaded.error });
    const policy = new PolicyEngine({ store, leases, approvals, policy: loaded, protectedDirs: [fs.realpathSync(dataDir), worktrees.root], logger });

    const expiredLeases = leases.expireStale();
    const expiredApprovals = approvals.expireAbandoned();
    const cleanup = await worktrees.reconcile();
    logger.info('startup cleanup', { expiredLeases, expiredApprovals, removed: cleanup.removed, skipped: cleanup.skipped });
    for (const failure of cleanup.failed) logger.warn('could not remove an orphaned worktree', failure);

    const managed = options.claudeManaged
      ? inspectClaudeManagedSettings(options.claudeManaged.dir, options.claudeManaged.profileDirs ?? [])
      : inspectClaudeManagedSettings();
    if (managed.findings.length > 0 || managed.unreadable.length > 0 || managed.profiles.length > 0) {
      logger.warn('Claude Code managed settings outrank the daemon and set keys that affect agent safety; review them before running Claude agents', {
        findings: managed.findings,
        unreadable: managed.unreadable,
        profilesNotInspected: managed.profiles,
      });
    }
    const hooks = await HookServer.listen({ dir: path.join(dataDir, 'run') });
    const board = new BoardService({ store, leases, approvals, ...(options.now ? { now: options.now } : {}) });
    const boardServer = await BoardServer.listen({ dir: path.join(dataDir, 'run'), handler: board.handle });
    boardServer.onSecurityEvent((e) => {
      if (e.kind === 'token_reused') {
        logger.warn('a Team Board token was presented twice; the session was revoked', { room: e.identity.roomId, agent: e.identity.agent });
        approvals.notify({
          roomId: e.identity.roomId,
          agent: e.identity.agent,
          title: 'Team Board token reused',
          body:
            `Another connection presented ${e.identity.agent}'s Team Board token. Only the agent's own board process should ever hold it, ` +
            `so the board session was revoked. ${e.identity.agent} can no longer post or read until it is restarted.`,
        });
      } else {
        logger.warn('an agent lost its Team Board connection', { room: e.identity.roomId, agent: e.identity.agent });
      }
    });
    const daemon: Daemon = {
      dataDir,
      store,
      leases,
      worktrees,
      approvals,
      policy,
      hooks,
      board,
      boardServer,
      keys: new ApiKeys(options.secrets ?? osKeychain()),
      features: resolveFeatureFlags(options.features),
      codexHome: options.codexHome ?? codexHomeDir(dataDir),
      loginHomes: {
        grok: options.loginHomes?.grok ?? loginHomeDir(dataDir, 'grok'),
        gemini: options.loginHomes?.gemini ?? loginHomeDir(dataDir, 'gemini'),
      },
      tmutil: options.tmutil === undefined ? TMUTIL : options.tmutil,
      logger,
      installs: undefined as unknown as InstallService,
      agents: new Set(),
      stop: () => (stopping ??= shutdown()),
    };
    let stopping: Promise<void> | undefined;
    const shutdown = async () => {
      await Promise.allSettled([...daemon.agents].map((a) => a.stop()));
      approvals.expireAllPending();
      await daemon.installs.drain();
      await Promise.allSettled([hooks.close(), boardServer.close()]);
      store.close();
    };
    (daemon as { installs: InstallService }).installs = new InstallService({
      store,
      policy,
      home: path.join(dataDir, 'installer'),
      protectedPaths: () => agentProtectedPaths(daemon),
      tempDir: () => {
        const dir = makeSessionTempDir();
        return { dir, remove: () => removeSessionTempDir(dir) };
      },
      tell: (roomId, agent, body, chain) => board.notifyAgent(roomId, agent, body, chain),
      logger,
      ...(options.npm ? { npm: options.npm } : {}),
    });
    return daemon;
  } catch (err) {
    store.close();
    throw err;
  }
}
