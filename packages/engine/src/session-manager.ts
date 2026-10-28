/**
 * SessionManager — manages multiple PersistentClaudeSession instances
 *
 * Replaces the Express server layer. Pure class with no HTTP dependency.
 * Can be used by Plugin tools, CLI, or any other consumer.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import RE2 from 're2';

const _require = createRequire(import.meta.url);
function getPluginVersion(): string {
  try {
    // Walk up from this file to find package.json
    let dir = path.dirname(_require.resolve('./session-manager.js').replace('/dist/', '/'));
    for (let i = 0; i < 5; i++) {
      const pkgPath = path.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (pkg.version) return pkg.version;
      }
      dir = path.dirname(dir);
    }
  } catch {
    /* ignore */
  }
  return 'unknown';
}

// ─── Persistence ─────────────────────────────────────────────────────────────

// CLAWO_SESSIONS_DIR relocates the file, so tests never touch the real one.
const PERSIST_DIR = process.env.CLAWO_SESSIONS_DIR || path.join(os.homedir(), '.openclaw');
const PERSIST_FILE = path.join(PERSIST_DIR, 'claude-sessions.json');
// PERSIST_DISK_TTL_MS imported from ./constants.js

interface PersistedSession {
  name: string;
  claudeSessionId: string;
  cwd: string;
  model?: string;
  engine?: EngineType;
  sandboxMode?: SessionConfig['sandboxMode'];
  autoCompactPercent?: number;
  chrome?: boolean;
  originalCreated: string;
  lastResumed: string;
  lastActivity: number;
}

function loadPersistedSessions(): Map<string, PersistedSession> {
  try {
    if (!fs.existsSync(PERSIST_FILE)) return new Map();
    const raw = fs.readFileSync(PERSIST_FILE, 'utf8');
    const arr: PersistedSession[] = JSON.parse(raw);
    const now = Date.now();
    // Filter out entries older than disk TTL
    const valid = arr.filter((s) => now - s.lastActivity < PERSIST_DISK_TTL_MS);
    return new Map(valid.map((s) => [s.name, s]));
  } catch {
    return new Map();
  }
}

/**
 * Write this process's changes into the shared session file.
 *
 * Several processes share the file — the server, the OpenClaw plugin, every
 * `clawo-mcp` and `clawo acp` a host starts. Each used to write its whole
 * in-memory map back, so the last writer erased whatever the others had added
 * since it loaded: a long-lived session's resume record could vanish because an
 * unrelated process exited. Now only the names this process changed (`dirty`,
 * set or deleted) are merged into what is on disk, under a lock, and the merged
 * map is returned so the caller sees the other processes' sessions too.
 *
 * Returns undefined when the lock stays busy; `dirty` is left as it was, so
 * the changes go out with the next save instead of being lost.
 */
function savePersistedSessions(
  mine: Map<string, PersistedSession>,
  dirty: Set<string>,
  logger?: Logger,
): Map<string, PersistedSession> | undefined {
  const log = logger || createConsoleLogger('SessionManager');
  try {
    fs.mkdirSync(PERSIST_DIR, { recursive: true });
    const result = withFileLock(`${PERSIST_FILE}.lock`, () => {
      const merged = loadPersistedSessions();
      for (const name of dirty) {
        const entry = mine.get(name);
        if (entry) merged.set(name, entry);
        else merged.delete(name);
      }
      const tmp = `${PERSIST_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Array.from(merged.values()), null, 2));
      fs.renameSync(tmp, PERSIST_FILE);
      return merged;
    });
    if (!result.ok) {
      log.warn('Session file busy; changes kept for the next save');
      return undefined;
    }
    dirty.clear();
    return result.value;
  } catch (err) {
    log.warn('Failed to persist sessions:', (err as Error).message);
    return undefined;
  }
}

function makeDebounced(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, ms);
  };
}

import { type Logger, createConsoleLogger } from './logger.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { detectRepoLang } from './kernel/repo.js';
import { RunKernel, runDir as kernelRunDir } from './kernel/engine.js';
import { registerDefaultExecutors } from './kernel/nodes/index.js';
import { loadRun, runExists, type RunSummary } from './kernel/store.js';
import type { KernelEvent, RunRecord, RunState, WorkflowSpec } from './kernel/types.js';
import { normalizeContract } from './verify/contract.js';
import { runContract } from './verify/runner.js';
import { evidenceDir, listEvidence, readEvidence, writeEvidence, type EvidenceBundle } from './verify/evidence.js';
import {
  annotateVerdicts,
  appendRunRow,
  readRunLedger,
  summarizeRuns,
  type RunLedgerQuery,
  type RunLedgerRow,
  type RunLedgerSummary,
} from './run-ledger.js';
import { checkBudget, isBudgetExceeded } from './budget.js';
import { withFileLock } from './kernel/file-lock.js';
import { PersistentClaudeSession } from './persistent-session.js';
import { PersistentCodexAppServerSession } from './persistent-codex-app-session.js';
import { PersistentAcpSession } from './persistent-acp-session.js';
import { resolveCustomEngine } from './engine-presets.js';
import {
  type SessionConfig,
  type SessionInfo,
  type SendOptions,
  type PermissionDenial,
  type GeneratedImage,
  type SendResult,
  type PluginConfig,
  type EffortLevel,
  type EngineType,
  type StreamEvent,
  type ISession,
  overrideModelPricing,
  ENGINE_BINARY_NAMES,
} from './types.js';
import { resolveAlias, lookupModel, resolveEngineAndModel } from './models.js';
import {
  PERSIST_DISK_TTL_MS,
  DEBOUNCED_SAVE_MS,
  CLEANUP_INTERVAL_MS,
  TURN_TIMEOUT_MS,
  GREP_HISTORY_FETCH,
  STOP_SIGKILL_DELAY_MS,
  SESSION_EVENT,
  DEFAULT_HISTORY_LIMIT,
} from './constants.js';

// ─── Internal Types ──────────────────────────────────────────────────────────

interface ManagedSession {
  session: ISession;
  config: SessionConfig;
  created: string;
  lastActivity: number;
  cwd: string;
  claudeSessionId?: string;
  skipPersistence?: boolean;
  /**
   * Per-session send chain. Concurrent sendMessage() calls on the same session
   * MUST serialize, otherwise PersistentClaudeSession's single _streamCallbacks
   * field and shared TURN_COMPLETE listener race — the second caller would
   * receive the first caller's response. Each call awaits the previous chain
   * link, then installs its own; release happens in a finally block so a
   * thrown send still unblocks waiters.
   */
  sendChain?: Promise<unknown>;
  /**
   * Latched once cumulative spend reaches `config.maxBudgetUsd`. The gate in
   * sendMessage re-derives this from getCost() anyway; the flag exists so the
   * session listings can show *why* a session stopped accepting turns.
   */
  budgetExhausted?: boolean;
  /**
   * Sends recorded in the run ledger for this session in this process — the
   * row's `turn` index. Not `stats.turns`: on claude that counts every `user`
   * event, one per tool-result batch, so it is not an index of anything.
   */
  ledgerTurns?: number;
}

/**
 * Structural type for the `codex-app` engine session, exposing the app-server
 * v2 RPC methods used by the codex_interrupt/steer/fork/rollback/models tools.
 * The `interrupt` method is the discriminator for "this is a codex-app session".
 */
type CodexAppSession = ISession & {
  interrupt: () => Promise<{ interrupted: boolean }>;
  steer: (text: string) => Promise<{ steered: boolean; turnId?: string; text?: string }>;
  forkThread: () => Promise<{ threadId: string }>;
  rollback: (numTurns: number) => Promise<void>;
  listModels: () => Promise<unknown[]>;
  listThreads: (opts?: {
    cwd?: string;
    searchTerm?: string;
    archived?: boolean;
    cursor?: string;
    limit?: number;
  }) => Promise<{ data: unknown[]; nextCursor: string | null }>;
  setGoal: PersistentCodexAppServerSession['setGoal'];
  getGoal: PersistentCodexAppServerSession['getGoal'];
  clearGoal: PersistentCodexAppServerSession['clearGoal'];
};

/** A process's command line as `ps` prints it, or undefined when it cannot be read. */
function processCommand(pid: number): string | undefined {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3_000 }).trim();
  } catch {
    return undefined;
  }
}

/** Images an engine attached to its result event as `generated_images`. */
function readGeneratedImages(evt: Record<string, unknown> | undefined): GeneratedImage[] {
  const raw = evt?.generated_images;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (i): i is GeneratedImage => !!i && typeof i === 'object' && typeof (i as GeneratedImage).path === 'string',
  );
}

/**
 * The tool calls a turn's `result` event says the engine refused, normalized.
 *
 * Read defensively: anything that is not an array of objects naming a tool is
 * ignored rather than trusted.
 */
function readPermissionDenials(evt: Record<string, unknown> | undefined): PermissionDenial[] {
  const raw = evt?.permission_denials;
  if (!Array.isArray(raw)) return [];
  const out: PermissionDenial[] = [];
  for (const d of raw) {
    if (!d || typeof d !== 'object') continue;
    const r = d as Record<string, unknown>;
    if (typeof r.tool_name !== 'string') continue;
    out.push({
      toolName: r.tool_name,
      ...(typeof r.tool_use_id === 'string' ? { toolUseId: r.tool_use_id } : {}),
      ...('tool_input' in r ? { input: r.tool_input } : {}),
    });
  }
  return out;
}

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  private _pendingSessions = new Map<string, Promise<SessionInfo>>();
  /**
   * Starts that passed the capacity check and are not in `sessions` yet. The
   * check runs before the first await and a session enters the map only after
   * its process is up, so without this every start launched in the same tick
   * passed it, and the cap limited nothing.
   */
  private _startsInFlight = 0;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private pluginConfig: PluginConfig;
  private persistedSessions: Map<string, PersistedSession>;
  private _debouncedSave: () => void;
  private _activePids = new Map<string, number>();
  /**
   * Each recorded pid's command line when it was recorded. An orphan is killed
   * only if it is still that process: this is what lets cleanup recognise an
   * ACP agent or a custom engine, whose binary is no fixed name.
   */
  private _pidCommands = new Map<number, string>();
  private _circuitBreaker = new CircuitBreaker();
  /** cwd → detected language, so the manifest probe runs once per directory. */
  private _repoLangCache = new Map<string, string | undefined>();
  private logger: Logger;

  constructor(config?: Partial<PluginConfig>, logger?: Logger) {
    this.logger = logger || createConsoleLogger('SessionManager');
    this.pluginConfig = {
      claudeBin: config?.claudeBin || 'claude',
      defaultModel: config?.defaultModel,
      defaultPermissionMode: config?.defaultPermissionMode || 'acceptEdits',
      defaultEffort: config?.defaultEffort || 'auto',
      maxConcurrentSessions: config?.maxConcurrentSessions || 5,
      sessionTtlMinutes: config?.sessionTtlMinutes || 120,
    };

    // Apply pricing overrides if provided
    if (config?.pricingOverrides) {
      overrideModelPricing(config.pricingOverrides);
    }

    // Load persisted session registry from disk
    this.persistedSessions = loadPersistedSessions();
    // Clean up orphaned child processes from a previous unclean exit
    this._cleanupOrphanedPids();
    // Debounced async writer — at most one write per 5 seconds on hot paths
    this._debouncedSave = makeDebounced(() => this._savePersisted(), DEBOUNCED_SAVE_MS);

    // Start TTL cleanup timer
    this.cleanupTimer = setInterval(() => this._cleanupIdleSessions(), CLEANUP_INTERVAL_MS);
  }

  // ─── Session Lifecycle ─────────────────────────────────────────────────

  async startSession(config: Partial<SessionConfig> & { name?: string }): Promise<SessionInfo> {
    const name = config.name || `session-${Date.now()}`;
    const compactAt = config.autoCompactPercent;
    if (compactAt !== undefined && !(Number.isFinite(compactAt) && compactAt >= 1 && compactAt <= 99)) {
      throw new Error('autoCompactPercent must be a number from 1 to 99');
    }

    // Check pending first — a concurrent caller may have already started creation
    const pending = this._pendingSessions.get(name);
    if (pending) return pending;

    if (this.sessions.has(name)) {
      const existing = this.sessions.get(name)!;
      return this._toSessionInfo(name, existing);
    }

    // Create the promise and register it in _pendingSessions BEFORE any async work,
    // so concurrent callers arriving between now and completion see the pending entry.
    const promise = this._doStartSession(name, config);
    this._pendingSessions.set(name, promise);
    try {
      return await promise;
    } finally {
      this._pendingSessions.delete(name);
    }
  }

  /** Session slots a new start could take right now. */
  freeSessionSlots(): number {
    return Math.max(0, this.pluginConfig.maxConcurrentSessions - this.sessions.size - this._startsInFlight);
  }

  private async _doStartSession(
    name: string,
    config: Partial<SessionConfig> & { name?: string },
  ): Promise<SessionInfo> {
    if (this.freeSessionSlots() === 0) {
      throw new Error(`Max concurrent sessions (${this.pluginConfig.maxConcurrentSessions}) reached`);
    }
    this._startsInFlight++;
    let reserved = true;
    // Released at the moment the session enters the map, in the same tick, so no
    // other start ever sees it counted twice; or when the start fails.
    const release = () => {
      if (reserved) {
        reserved = false;
        this._startsInFlight--;
      }
    };
    try {
      return await this._startReservedSession(name, config, release);
    } finally {
      release();
    }
  }

  private async _startReservedSession(
    name: string,
    config: Partial<SessionConfig> & { name?: string },
    release: () => void,
  ): Promise<SessionInfo> {
    // Auto-resume: if we have a persisted claudeSessionId for this name, inject it.
    // Skip when the caller asked for no persistence — either spelling. This read
    // used to be `skipPersistence` alone, through a cast, and that field is set
    // only by in-process callers (openai-compat bridge, ACP adapter); everything
    // that arrives over the CLI (`--skip-persistence`) or the MCP tool spells it
    // `noSessionPersistence`, so those sessions were written to the registry and
    // auto-resumed on the next start under the same name.
    const skipPersist = !!(config.skipPersistence || config.noSessionPersistence);
    const persisted = skipPersist ? undefined : this.persistedSessions.get(name);
    // Unified: only use resumeSessionId (claudeResumeId is an internal alias, not exposed)
    const resumeId = config.resumeSessionId ?? persisted?.claudeSessionId;
    const engine: EngineType = config.engine || persisted?.engine || 'claude';

    // ORDER IS LOAD-BEARING — do not "fix" it by moving `...config` up.
    //
    // Object spread copies own keys even when their value is `undefined`, so any
    // key the caller sets EXPLICITLY (even to undefined) wins over the resolved
    // fallbacks above it. That is deliberate: `model: undefined` for a non-Claude
    // engine means "use that engine's own default", which must NOT be replaced by
    // the Claude-shaped global default; likewise `sandboxMode: undefined` means
    // "no sandbox". Callers that simply omit a key (auto-resume by name) leave it
    // absent, so the persisted/default fallback below still applies.
    const fullConfig: SessionConfig = {
      name,
      cwd: config.cwd || persisted?.cwd || process.cwd(),
      permissionMode: config.permissionMode || this.pluginConfig.defaultPermissionMode,
      effort: config.effort || this.pluginConfig.defaultEffort,
      model: config.model || persisted?.model || this._defaultModelFor(engine),
      sandboxMode: config.sandboxMode ?? persisted?.sandboxMode,
      autoCompactPercent: config.autoCompactPercent ?? persisted?.autoCompactPercent,
      chrome: config.chrome ?? persisted?.chrome,
      ...config,
      ...(resumeId ? { resumeSessionId: resumeId } : {}),
    };

    // Resolve model alias
    if (fullConfig.model) {
      fullConfig.resolvedModel = this._resolveModel(fullConfig.model, fullConfig.modelOverrides);
    }

    // Write the resolved engine back so downstream consumers of the managed
    // config (_persistSession's registry entry) see the
    // real engine even when it came from the persisted registry.
    fullConfig.engine = engine;

    // Circuit breaker — reject early if engine is in backoff
    this._circuitBreaker.check(engine);

    const session = this._createSession(engine, fullConfig);

    session.on(SESSION_EVENT.LOG, (...args: unknown[]) => this.logger.info(`[Session:${name}]`, ...args));

    try {
      await session.start();
    } catch (err) {
      this._circuitBreaker.recordFailure(engine);
      throw err;
    }

    // Engine started successfully — reset circuit breaker
    this._circuitBreaker.reset(engine);

    // Track child process PID for orphan cleanup
    if (session.pid) {
      this._activePids.set(name, session.pid);
      const command = processCommand(session.pid);
      if (command) this._pidCommands.set(session.pid, command);
      this._savePids();
    }

    const managed: ManagedSession = {
      session,
      config: fullConfig,
      created: persisted?.originalCreated || new Date().toISOString(),
      lastActivity: Date.now(),
      cwd: fullConfig.cwd,
      claudeSessionId: this._sessionResumeId(engine, session),
      skipPersistence: skipPersist,
    };

    release();
    this.sessions.set(name, managed);

    // Persist registry after session is live (skip for ephemeral sessions
    // like the openai-compat bridge that set skipPersistence: true)
    if (!skipPersist) {
      this._persistSession(name, managed);
    }

    return this._toSessionInfo(name, managed);
  }

  async sendMessage(name: string, message: string, options: SendOptions = {}): Promise<SendResult> {
    return this._sendTurn(name, message, options);
  }

  /** `onDispatch` fires once the turn has passed every check and is handed to the engine. */
  private async _sendTurn(
    name: string,
    message: string,
    options: SendOptions,
    onDispatch?: () => void,
  ): Promise<SendResult> {
    const managed = this._getSession(name);

    // Per-session serialization. Two concurrent sendMessage() calls on the
    // same session previously raced on PersistentClaudeSession._streamCallbacks
    // and the shared TURN_COMPLETE listener — the second caller would receive
    // the first caller's response, and stream callbacks would clobber each
    // other. Chain waiters via a per-session promise so a slow turn blocks
    // (rather than corrupts) subsequent sends.
    const prior = managed.sendChain ?? Promise.resolve();
    let releaseChain!: () => void;
    const link = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    managed.sendChain = prior.then(() => link).catch(() => link);
    try {
      await prior;
    } catch {
      /* prior failure shouldn't block this caller */
    }

    // The prior-chain await can sleep arbitrarily long. In that window a
    // concurrent stopSession() may have stopped this session and removed it
    // from the map. Re-check before writing, so we fail cleanly instead of
    // calling send() on a detached/stopped session (TOCTOU on the sessions map).
    if (this.sessions.get(name) !== managed) {
      releaseChain();
      if (managed.sendChain === link) managed.sendChain = undefined;
      throw new Error(`Session '${name}' was stopped while a prior turn was in flight`);
    }

    try {
      managed.lastActivity = Date.now();

      // Spend cap, enforced here rather than per-engine. Claude Code also gets
      // --max-budget-usd (an in-CLI stop is cheaper than an after-the-fact one),
      // but every other engine ignores that flag, so this gate is what actually
      // makes `maxBudgetUsd` mean something on codex-app and ACP agents.
      checkBudget(this._spentUsd(managed), managed.config.maxBudgetUsd, {
        session: name,
        engine: managed.config.engine || 'claude',
      });

      // Compact before the send rather than after the previous reply, so the
      // caller is never kept waiting for it, and inside the send chain, so no
      // other send can interleave. Best effort: a failed or unsupported compact
      // must not cost the caller their turn.
      const compactAt = managed.config.autoCompactPercent;
      if (compactAt && managed.session.getStats().contextPercent >= compactAt) {
        try {
          await managed.session.compact();
          this.logger.info(`[SessionManager] ${name}: context at or above ${compactAt}% — compacted before send`);
        } catch (err) {
          this.logger.warn(`[SessionManager] ${name}: auto-compact failed: ${(err as Error).message}`);
        }
      }

      const sendOpts: Record<string, unknown> = {
        waitForComplete: true,
        timeout: options.timeout || TURN_TIMEOUT_MS,
      };

      if (options.effort) sendOpts.effort = options.effort;
      if (options.plan) sendOpts.plan = true;

      if (options.onEvent || options.onChunk) {
        // A throwing user callback must not corrupt the turn or leave the
        // sendChain unreleased — isolate each invocation.
        const safe = (fn: () => void): void => {
          try {
            fn();
          } catch (err) {
            this.logger.warn?.(`sendMessage stream callback threw: ${(err as Error).message}`);
          }
        };
        sendOpts.callbacks = {
          onText: (text: string) => {
            safe(() => options.onChunk?.(text));
            safe(() => options.onEvent?.({ type: 'text', result: text } as StreamEvent));
          },
          onToolUse: (event: unknown) => {
            safe(() => options.onEvent?.({ type: 'tool_use', ...(event as object) } as StreamEvent));
          },
          onToolResult: (event: unknown) => {
            safe(() => options.onEvent?.({ type: 'tool_result', ...(event as object) } as StreamEvent));
          },
        };
      }

      // Ledger bookkeeping. The snapshot/record pair brackets the one place
      // every caller funnels through, so a single hook covers all of them.
      const ledgerBefore = this._statsSnapshot(managed);
      const startedAt = Date.now();
      let turnError: string | undefined;

      try {
        onDispatch?.();
        const result = await managed.session.send(message, sendOpts);
        const after = this._statsSnapshot(managed);
        const usage = {
          tokensIn: Math.max(0, after.tokensIn - ledgerBefore.tokensIn),
          tokensOut: Math.max(0, after.tokensOut - ledgerBefore.tokensOut),
          costUsd: Math.max(0, after.costUsd - ledgerBefore.costUsd),
        };

        // Update the resume-capable session ID if available (skip disk persist
        // for ephemeral sessions that were started with skipPersistence)
        const resumableId = this._managedResumeId(managed);
        if (resumableId) {
          managed.claudeSessionId = resumableId;
          if (!managed.skipPersistence) {
            this._persistSession(name, managed);
          }
        }

        if ('text' in result) {
          // The CLI reports turn-level failures (invalid --model, auth loss) as a
          // result event with is_error and the explanation as its text — without
          // surfacing that here, the error text is indistinguishable from a reply.
          //
          // Deliberately NOT widened to `stop_reason === 'error'`: an engine can stop
          // that way while carrying a usable reply, and `error` is read as a hard
          // failure downstream. The ledger learns the outcome from the session's own
          // counter instead (see `_recordRunTurn`).
          const evt = (result as { event?: Record<string, unknown> }).event;
          if (evt?.is_error) {
            turnError = String((evt.result as string) || result.text || 'turn failed');
          }
          // Surfaced here because this is the one place every caller funnels
          // through. The result event was dropped at this line, and it is the
          // only record of a blocked call: the turn itself still reports success.
          const permissionDenials = readPermissionDenials(evt);
          const images = readGeneratedImages(evt);
          return {
            output: result.text,
            sessionId: this._managedResumeId(managed),
            error: turnError,
            events: [],
            usage,
            ...(permissionDenials.length ? { permissionDenials } : {}),
            ...(images.length ? { images } : {}),
          };
        }

        return { output: '', sessionId: this._managedResumeId(managed), events: [], usage };
      } catch (err) {
        turnError = (err as Error).message;
        throw err;
      } finally {
        this._recordRunTurn(name, managed, ledgerBefore, startedAt, turnError, options.parentRunId, {
          nodeKind: options.nodeKind,
          taskKind: options.taskKind,
        });
      }
    } finally {
      releaseChain();
      // If this was the tail of the chain, clear it so memory doesn't grow.
      if (managed.sendChain === link) managed.sendChain = undefined;
    }
  }

  // ─── Run ledger + budget bookkeeping ───────────────────────────────────
  //
  // Every helper here is defensive by design: a session that throws from
  // getCost()/getStats() (unknown model pricing, engine already torn down)
  // must degrade to "no data" rather than fail the turn it is measuring.

  /** Cumulative USD this session has spent, or 0 when the engine can't say. */
  private _spentUsd(managed: ManagedSession): number {
    try {
      const total = managed.session.getCost()?.totalUsd;
      return Number.isFinite(total) ? total : 0;
    } catch {
      return 0;
    }
  }

  private _statsSnapshot(managed: ManagedSession): {
    turns: number;
    turnsSucceeded: number;
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    toolCalls: number;
    toolErrors: number;
    costUsd: number;
    refusalFallbacks: number;
  } {
    const empty = {
      turns: 0,
      turnsSucceeded: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      toolCalls: 0,
      toolErrors: 0,
      costUsd: 0,
      refusalFallbacks: 0,
    };
    try {
      const st = managed.session.getStats();
      return {
        turns: st.turns || 0,
        turnsSucceeded: st.turnsSucceeded || 0,
        tokensIn: st.tokensIn || 0,
        tokensOut: st.tokensOut || 0,
        cachedTokens: st.cachedTokens || 0,
        toolCalls: st.toolCalls || 0,
        toolErrors: st.toolErrors || 0,
        costUsd: this._spentUsd(managed),
        refusalFallbacks: st.refusalFallbacks || 0,
      };
    } catch {
      return empty;
    }
  }

  /**
   * Append one ledger row for the turn that just settled, and latch
   * budgetExhausted when this turn took the session over its cap.
   *
   * Rows carry per-turn deltas rather than session totals so that summing a
   * query gives the spend for that window without double-counting.
   */
  private _recordRunTurn(
    name: string,
    managed: ManagedSession,
    before: ReturnType<SessionManager['_statsSnapshot']>,
    startedAt: number,
    error: string | undefined,
    parent: string | undefined,
    dims: { nodeKind?: string; taskKind?: string } = {},
  ): void {
    const after = this._statsSnapshot(managed);
    const delta = (a: number, b: number): number => Math.max(0, a - b);
    const row: RunLedgerRow = {
      ts: new Date().toISOString(),
      session: name,
      engine: (managed.config.engine || 'claude') as EngineType,
      cwd: managed.cwd,
      turn: (managed.ledgerTurns = (managed.ledgerTurns ?? 0) + 1),
      tokensIn: delta(after.tokensIn, before.tokensIn),
      tokensOut: delta(after.tokensOut, before.tokensOut),
      cachedTokens: delta(after.cachedTokens, before.cachedTokens),
      costUsd: Math.round(delta(after.costUsd, before.costUsd) * 10000) / 10000,
      tokensEstimated: this._turnWasEstimated(managed),
      durationMs: Date.now() - startedAt,
      toolCalls: delta(after.toolCalls, before.toolCalls),
      toolErrors: delta(after.toolErrors, before.toolErrors),
      // One signal, not two predicates: the row is successful when the session's own
      // counter moved, so `ok` and `stats.turnsSucceeded` cannot disagree. `turns` is the
      // guard — when no turn was recorded at all (a getStats() that threw and left both
      // snapshots empty, so the counter cannot be read) this falls back to "nothing was
      // thrown", which is what the field meant before. The counter is also what closes
      // `stop_reason: 'process_exit'`: a CLI that dies mid-turn resolves without a result
      // event, so the counter never moves and the row is no longer recorded as a success.
      ok: !error && (after.turns > before.turns ? after.turnsSucceeded > before.turnsSucceeded : true),
    };
    // Fall back to the engine's own reported model, so a session started
    // without an explicit `model` still records what actually answered. An
    // alias (`opus[1m]`) is the CLI's to resolve, so what it reports wins there.
    const configured = managed.config.resolvedModel || managed.config.model;
    const bare = configured?.replace(/\[1m\]$/i, '');
    const isAlias = !!bare && resolveAlias(bare) !== bare;
    const model = (isAlias ? this._reportedModel(managed) : undefined) || configured || this._reportedModel(managed);
    if (model) row.model = model;
    if (error) row.error = error.slice(0, 500);
    if (after.refusalFallbacks > before.refusalFallbacks) {
      const fallback = managed.session.getStats().lastRefusalFallback;
      if (fallback) row.refusalFallback = fallback;
    }
    if (parent) row.parent = parent;
    if (dims.nodeKind) row.nodeKind = dims.nodeKind;
    if (dims.taskKind) row.taskKind = dims.taskKind;
    // Detected from a manifest, never guessed. `verified` is deliberately absent
    // here: the verdict does not exist yet at turn time, and is joined in at read
    // time by annotateVerdicts().
    const repoLang = this._repoLang(managed.cwd);
    if (repoLang) row.repoLang = repoLang;

    appendRunRow(row, this.logger);

    if (isBudgetExceeded(after.costUsd, managed.config.maxBudgetUsd)) {
      managed.budgetExhausted = true;
    }
  }

  /**
   * Repo language for the ledger row, memoised per cwd — the detector stats a
   * handful of manifest paths and a turn-rate filesystem probe is wasteful when
   * a session's cwd never changes.
   */
  private _repoLang(cwd: string): string | undefined {
    if (!cwd) return undefined;
    if (!this._repoLangCache.has(cwd)) {
      this._repoLangCache.set(cwd, detectRepoLang(cwd));
    }
    return this._repoLangCache.get(cwd);
  }

  private _reportedModel(managed: ManagedSession): string | undefined {
    try {
      // 'default' is getCost()'s placeholder when neither the caller nor the
      // engine named a model — recording it would name a model that does not exist.
      const model = managed.session.getCost()?.model;
      return model && model !== 'default' ? model : undefined;
    } catch {
      return undefined;
    }
  }

  private _turnWasEstimated(managed: ManagedSession): boolean {
    try {
      return managed.session.getStats().tokensEstimated === true;
    } catch {
      return false;
    }
  }

  /**
   * Query the durable run ledger. Unlike getStats()/getCost(), this survives a
   * process restart and covers sessions this manager never owned.
   */
  getRunLedger(query: RunLedgerQuery = {}): { rows: RunLedgerRow[]; summary: RunLedgerSummary } {
    // Join each row to the verdict of the run it belonged to. The turns that did
    // the work all finish before the verifier that judged it, so the verdict
    // cannot be written at turn time — see `annotateVerdicts`.
    //
    // `verified` is deliberately withheld from the read: applying it there would
    // filter on a field no row carries yet and return nothing. It is applied
    // after the join instead.
    const { verified, ...readQuery } = query;
    // For the same reason the row limit cannot be applied during the read: it
    // would cut the newest N rows first and filter them afterwards, returning
    // fewer than asked while older matching rows exist. Read every row in the
    // window, filter, then keep the newest N.
    const limit = query.limit && query.limit > 0 ? query.limit : 200;
    if (verified !== undefined) readQuery.limit = Number.MAX_SAFE_INTEGER;
    const rows = annotateVerdicts(readRunLedger(readQuery, this.logger), (parent) => {
      const record = loadRun(parent);
      if (!record || record.outcome === 'unverified') return undefined;
      return {
        verified: record.outcome === 'verified',
        evidenceId: record.evidenceId,
        contractId: record.spec?.contract?.id,
      };
    });
    const filtered = verified === undefined ? rows : rows.filter((r) => r.verified === verified).slice(-limit);
    return { rows: filtered, summary: summarizeRuns(filtered) };
  }

  // ─── Workflow kernel ──────────────────────────────────────────────────────

  /**
   * Lazily built, like every other subsystem here — constructing it at plugin
   * load would create run directories for a process that may never run anything.
   */
  private _kernel: RunKernel | null = null;

  private get kernel(): RunKernel {
    if (!this._kernel) {
      const kernel = registerDefaultExecutors(new RunKernel({ manager: this, logger: this.logger }), (name) =>
        this._resolveTemplate(name),
      );
      this._kernel = kernel;
    }
    return this._kernel;
  }

  /** Named built-ins available to `subflow` nodes and to `workflow_start`. */
  private _resolveTemplate(name: string): WorkflowSpec | undefined {
    // Built-ins need caller arguments, so a bare name only resolves to a
    // previously started run's spec — a subflow referencing a template by name
    // without arguments has nothing to run.
    const record = loadRun(name);
    return record?.spec;
  }

  /**
   * Subscribe to kernel events (for the SSE endpoint). Returns an unsubscribe
   * function — SessionManager is not an EventEmitter, and making it one just for
   * this would widen its surface for one consumer.
   */
  onWorkflowEvent(listener: (e: { runId: string; event: KernelEvent }) => void): () => void {
    const k = this.kernel;
    k.on('kernel-event', listener);
    return () => {
      k.off('kernel-event', listener);
    };
  }

  async workflowStart(
    spec: WorkflowSpec,
    opts: { runId?: string; cwd?: string; contract?: unknown } = {},
  ): Promise<RunRecord> {
    return this.kernel.start(spec, opts);
  }

  workflowStatus(runId: string): RunRecord {
    const record = this.kernel.get(runId);
    if (!record) throw new Error(`Workflow run '${runId}' not found`);
    return record;
  }

  workflowList(query: { workflow?: string; state?: RunState; limit?: number } = {}): RunSummary[] {
    return this.kernel.list(query);
  }

  workflowCancel(runId: string): { cancelled: boolean } {
    return { cancelled: this.kernel.cancel(runId) };
  }

  /**
   * Re-attach to a run.
   *
   * `secrets` re-supplies the material the spec deliberately does not carry —
   * per-agent custom-engine configs, keyed as `{ agentCustomEngines: { <name>: cfg } }`.
   * A run that used one cannot be resumed in a fresh process without them,
   * because they were never written down.
   */
  async workflowResume(runId: string, opts: { secrets?: Record<string, unknown> } = {}): Promise<RunRecord> {
    return this.kernel.resume(runId, { secrets: opts.secrets });
  }

  workflowSteer(runId: string, text: string): { steered: boolean } {
    return { steered: this.kernel.steer(runId, text) };
  }

  /**
   * Answer a parked `human_gate`. A run parked by a process that has since
   * restarted is resumed with the answer attached, so a caller does not need to
   * know whether the server restarted in between.
   */
  async workflowApprove(runId: string, approved: boolean): Promise<{ answered: boolean }> {
    return { answered: await this.kernel.approveStored(runId, approved) };
  }

  workflowDelete(runId: string): void {
    this.kernel.delete(runId);
  }

  workflowEvidence(runId: string, evidenceId?: string): EvidenceBundle | undefined {
    const dir = kernelRunDir(runId);
    const id = evidenceId ?? this.kernel.get(runId)?.evidenceId ?? listEvidence(dir).at(-1);
    return id ? readEvidence(dir, id) : undefined;
  }

  /**
   * Run an acceptance contract against a directory, outside any workflow.
   *
   * This is the escape hatch for work that did not come through the kernel — a
   * plain `session_send` that edited a repo, or a run from an older version. The
   * contract comes from the caller and is normalized before anything executes.
   */
  async verifyRun(args: { cwd: string; contract: unknown; baseSha?: string; label?: string }): Promise<EvidenceBundle> {
    const contract = normalizeContract(args.contract);
    if (!contract) throw new Error('verifyRun requires a contract with at least one recognised check');
    const runId = args.label || `verify-${Date.now().toString(36)}`;
    // The bundle goes under the run store, keyed by the label. A label naming a
    // workflow run would plant this evidence in that run's directory.
    if (runExists(runId)) {
      throw new Error(`verify_run label '${runId}' names an existing workflow run; choose another label`);
    }
    const dir = kernelRunDir(runId);
    const evidenceId = 'verify-01';
    const { results, rounds } = await runContract(contract, {
      cwd: args.cwd,
      artifactDir: evidenceDir(dir, evidenceId),
      baseSha: args.baseSha,
      logger: this.logger,
    });
    return writeEvidence({
      runDir: dir,
      runId,
      node: 'run',
      evidenceId,
      cwd: args.cwd,
      baseSha: args.baseSha,
      contractId: contract.id,
      results,
      rounds,
      logger: this.logger,
    });
  }

  async stopSession(name: string, opts: { keepPersisted?: boolean } = {}): Promise<void> {
    const managed = this._getSession(name);
    managed.session.stop();
    this.sessions.delete(name);
    // Remove PID tracking
    this._forgetPid(name);
    this._savePids();
    if (!opts.keepPersisted) {
      // Explicit stop = user intent to end session — remove from disk too.
      // Callers that want the session resumable pass keepPersisted: true.
      this._forgetPersisted(name);
      this._savePersisted();
    }
  }

  hasSession(name: string): boolean {
    return this.sessions.has(name);
  }

  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.entries()).map(([name, managed]) => this._toSessionInfo(name, managed));
  }

  listPersistedSessions(): PersistedSession[] {
    return Array.from(this.persistedSessions.values());
  }

  getStatus(name: string): SessionInfo & { stats: ReturnType<ISession['getStats']> } {
    const managed = this._getSession(name);
    return {
      ...this._toSessionInfo(name, managed),
      stats: managed.session.getStats(),
    };
  }

  // ─── Session Operations ────────────────────────────────────────────────

  async grepSession(
    name: string,
    pattern: string,
    limit = DEFAULT_HISTORY_LIMIT,
  ): Promise<Array<{ time: string; type: string; content: string }>> {
    const managed = this._getSession(name);
    const history = managed.session.getHistory(GREP_HISTORY_FETCH);
    const regex = new RE2(pattern, 'i');
    return history
      .filter((ev) => regex.test(JSON.stringify(ev)))
      .slice(0, limit)
      .map((ev) => ({
        time: ev.time,
        type: ev.type,
        content: JSON.stringify(ev.event),
      }));
  }

  async compactSession(name: string, summary?: string): Promise<void> {
    const managed = this._getSession(name);
    await managed.session.compact(summary);
  }

  setEffort(name: string, level: EffortLevel): void {
    const managed = this._getSession(name);
    managed.session.setEffort(level);
    managed.config.effort = level;
  }

  /**
   * Switch model for a session.
   * Updates in-memory config only (takes effect on next restart/resume).
   * For immediate effect, call restartWithConfig() explicitly.
   */
  setModel(name: string, model: string): void {
    const managed = this._getSession(name);
    const resolved = this._resolveModel(model, managed.config.modelOverrides);
    managed.config.model = model;
    managed.config.resolvedModel = resolved;
  }

  /**
   * Switch model immediately by restarting the session with --resume.
   * Conversation history is preserved via the claude session ID.
   *
   * Guards:
   * - Rejects if session is currently processing a message (busy guard)
   * - Validates model string against known aliases before restarting
   * - Rolls back to old session if startSession fails
   */
  async switchModel(name: string, model: string): Promise<SessionInfo> {
    const managed = this._getSession(name);

    // Busy guard — don't restart mid-message
    if (managed.session.isBusy) {
      throw new Error(
        `Session '${name}' is currently processing a message. Wait for it to finish before switching model.`,
      );
    }

    const sessionId = this._managedResumeId(managed);
    if (!sessionId) {
      throw new Error(`Session '${name}' has no claude session ID — cannot resume after restart`);
    }

    // Validate against the registry, not against a frozen prefix list. The list
    // was ['claude-','gemini-','gpt-','anthropic/','google/','openai/'] and the
    // registry has since grown grok-4.6, composer-*, o3, o4-mini and
    // codex-mini-latest — every one of which `_createSession` can dispatch and
    // this guard rejected. A provider-qualified string stays accepted because
    // the error message below offers it.
    const resolvedModel = this._resolveModel(model, managed.config.modelOverrides);
    const looksValid = !!lookupModel(resolvedModel) || resolvedModel.includes('/');
    if (!looksValid) {
      throw new Error(
        `Unknown model '${model}' (resolved: '${resolvedModel}'). Use a known alias (opus, sonnet, haiku, gemini-pro, etc.) or a full provider/model string.`,
      );
    }

    const oldConfig = { ...managed.config };
    managed.session.stop();
    this.sessions.delete(name);

    try {
      return await this.startSession({
        ...oldConfig,
        name,
        model,
        ...(sessionId ? { resumeSessionId: sessionId } : {}),
      });
    } catch (err) {
      // Rollback: restart with original config
      this.logger.error(`switchModel failed for '${name}', attempting rollback:`, err);
      try {
        await this.startSession({ ...oldConfig, name, ...(sessionId ? { resumeSessionId: sessionId } : {}) });
      } catch (rollbackErr) {
        this.logger.error(`Rollback also failed for '${name}':`, rollbackErr);
      }
      throw new Error(`Failed to switch model for '${name}': ${(err as Error).message}`);
    }
  }

  /**
   * Update allowedTools or disallowedTools at runtime.
   *
   * The claude CLI does not support changing tool lists while running, so
   * the only way to apply new constraints is to restart the process with
   * the updated flags and --resume to replay conversation history.
   *
   * Guards:
   * - Rejects if session is busy
   * - Rolls back to old session if startSession fails
   * - merge:true adds tools; removeTools removes specific tools from the list
   */
  async updateTools(
    name: string,
    opts: {
      allowedTools?: string[];
      disallowedTools?: string[];
      removeTools?: string[];
      merge?: boolean;
    },
  ): Promise<SessionInfo> {
    const managed = this._getSession(name);

    // Busy guard
    if (managed.session.isBusy) {
      throw new Error(
        `Session '${name}' is currently processing a message. Wait for it to finish before updating tools.`,
      );
    }

    const sessionId = this._managedResumeId(managed);
    if (!sessionId) {
      throw new Error(`Session '${name}' has no claude session ID — cannot resume after restart`);
    }

    const oldConfig = { ...managed.config };
    let newAllowed = opts.allowedTools;
    let newDisallowed = opts.disallowedTools;

    if (opts.merge) {
      newAllowed = opts.allowedTools
        ? [...new Set([...(oldConfig.allowedTools || []), ...opts.allowedTools])]
        : oldConfig.allowedTools;
      newDisallowed = opts.disallowedTools
        ? [...new Set([...(oldConfig.disallowedTools || []), ...opts.disallowedTools])]
        : oldConfig.disallowedTools;
    }

    // Remove specific tools if requested
    if (opts.removeTools?.length) {
      const removeSet = new Set(opts.removeTools);
      if (newAllowed) newAllowed = newAllowed.filter((t) => !removeSet.has(t));
      if (newDisallowed) newDisallowed = newDisallowed.filter((t) => !removeSet.has(t));
    }

    managed.session.stop();
    this.sessions.delete(name);

    try {
      return await this.startSession({
        ...oldConfig,
        name,
        allowedTools: newAllowed,
        disallowedTools: newDisallowed,
        ...(sessionId ? { resumeSessionId: sessionId } : {}),
      });
    } catch (err) {
      this.logger.error(`updateTools failed for '${name}', attempting rollback:`, err);
      try {
        await this.startSession({ ...oldConfig, name, ...(sessionId ? { resumeSessionId: sessionId } : {}) });
      } catch (rollbackErr) {
        this.logger.error(`Rollback also failed for '${name}':`, rollbackErr);
      }
      throw new Error(`Failed to update tools for '${name}': ${(err as Error).message}`);
    }
  }

  getCost(name: string) {
    const managed = this._getSession(name);
    return managed.session.getCost();
  }

  // ─── Health ────────────────────────────────────────────────────────────

  /**
   * Returns an overview of all active sessions — analogous to a dashboard.
   * Unlike coding_session_status (single session), this gives the aggregate
   * view: how many sessions are running, which are busy, total uptime, etc.
   */
  health(): {
    ok: boolean;
    version: string;
    sessions: number;
    sessionNames: string[];
    uptime: number;
    details: Array<{
      name: string;
      ready: boolean;
      busy: boolean;
      paused: boolean;
      turns: number;
      turnsSucceeded: number;
      costUsd: number;
      contextPercent: number;
      lastActivity: string | null;
    }>;
    circuitBreakers: Record<string, { failures: number; backoffUntil: string | null }>;
  } {
    const details = Array.from(this.sessions.entries()).map(([name, managed]) => {
      const stats = managed.session.getStats();
      return {
        name,
        ready: stats.isReady,
        busy: managed.session.isBusy,
        paused: managed.session.isPaused,
        turns: stats.turns,
        turnsSucceeded: stats.turnsSucceeded,
        costUsd: stats.costUsd,
        contextPercent: stats.contextPercent,
        lastActivity: stats.lastActivity,
      };
    });

    return {
      ok: true,
      version: getPluginVersion(),
      sessions: this.sessions.size,
      sessionNames: Array.from(this.sessions.keys()),
      uptime: process.uptime(),
      details,
      circuitBreakers: this._circuitBreaker.getStatus(),
    };
  }

  /** Return plugin version from package.json */
  getVersion(): string {
    return getPluginVersion();
  }

  // ─── Shutdown ──────────────────────────────────────────────────────────

  /**
   * Gracefully shut down the session manager.
   *
   * 1. Cancels the periodic TTL cleanup timer
   * 2. Cancels live workflow runs
   * 3. Sends SIGTERM to all active session child processes
   * 4. Persists final session registry to disk
   *
   * After shutdown(), no new sessions can be started. Idempotent.
   */
  async shutdown(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    // The kernel owns every workflow run's lifecycle; `shutdown` cancels each live one.
    if (this._kernel) await this._kernel.shutdown();
    // Stop all sessions
    for (const [name, managed] of this.sessions) {
      try {
        managed.session.stop();
      } catch {
        // Best-effort — session may already be dead; must not block cleanup
      }
      this.logger.info(`Stopped session: ${name}`);
    }
    this.sessions.clear();
    // Clear PID tracking
    this._activePids.clear();
    this._pidCommands.clear();
    this._savePids();
    // Persist final state (TTL-expired sessions already removed by cleanup)
    this._savePersisted();
  }

  // ─── Codex app-server v2 RPCs (codex-app engine only, Codex 0.137) ────────
  //
  // turn/interrupt, turn/steer, thread/fork, thread/rollback, model/list — the
  // high-value app-server surface beyond /goal. Each requires a `codex-app`
  // session; the discriminator is the presence of the `interrupt` method.

  private _getCodexAppSession(name: string, feature: string): CodexAppSession {
    const managed = this.sessions.get(name);
    if (!managed) throw new Error(`Session not found: ${name}`);
    const session = managed.session as CodexAppSession;
    if (typeof session.interrupt !== 'function') {
      const engine = managed.config.engine || 'claude';
      throw new Error(
        `Session "${name}" uses engine "${engine}" which does not support ${feature}. ` +
          `Start a session with engine: "codex-app".`,
      );
    }
    return session;
  }

  async codexInterrupt(name: string): Promise<{ ok: true; interrupted: boolean }> {
    const r = await this._getCodexAppSession(name, 'turn/interrupt').interrupt();
    return { ok: true, ...r };
  }

  async codexSteer(
    name: string,
    text: string,
  ): Promise<{ ok: true; steered: boolean; turnId?: string; text?: string }> {
    const r = await this._getCodexAppSession(name, 'turn/steer').steer(text);
    return { ok: true, ...r };
  }

  async codexForkThread(name: string): Promise<{ ok: true; threadId: string }> {
    const r = await this._getCodexAppSession(name, 'thread/fork').forkThread();
    return { ok: true, ...r };
  }

  async codexRollback(name: string, numTurns: number): Promise<{ ok: true; numTurns: number }> {
    await this._getCodexAppSession(name, 'thread/rollback').rollback(numTurns);
    return { ok: true, numTurns };
  }

  async codexModels(name: string): Promise<{ ok: true; models: unknown[] }> {
    const models = await this._getCodexAppSession(name, 'model/list').listModels();
    return { ok: true, models };
  }

  async codexThreads(
    name: string,
    opts: { cwd?: string; searchTerm?: string; archived?: boolean; cursor?: string; limit?: number } = {},
  ): Promise<{ ok: true; data: unknown[]; nextCursor: string | null }> {
    const r = await this._getCodexAppSession(name, 'thread/list').listThreads(opts);
    return { ok: true, ...r };
  }

  // ─── Private ───────────────────────────────────────────────────────────

  /** Names this process has set or deleted since its last save; see savePersistedSessions. */
  private readonly _persistDirty = new Set<string>();

  private _forgetPersisted(name: string): void {
    this.persistedSessions.delete(name);
    this._persistDirty.add(name);
  }

  /** Merge this process's changes into the shared file and adopt the merged view. */
  private _savePersisted(): void {
    if (this._persistDirty.size === 0) return;
    const merged = savePersistedSessions(this.persistedSessions, this._persistDirty, this.logger);
    if (merged) this.persistedSessions = merged;
  }

  private _persistSession(name: string, managed: ManagedSession): void {
    const resumeSessionId = this._managedResumeId(managed);
    if (!resumeSessionId) return;
    managed.claudeSessionId = resumeSessionId;
    const existing = this.persistedSessions.get(name);
    this._persistDirty.add(name);
    this.persistedSessions.set(name, {
      name,
      claudeSessionId: resumeSessionId,
      cwd: managed.cwd,
      model: managed.config.resolvedModel || managed.config.model,
      engine: managed.config.engine,
      sandboxMode: managed.config.sandboxMode,
      autoCompactPercent: managed.config.autoCompactPercent,
      chrome: managed.config.chrome,
      originalCreated: existing?.originalCreated || managed.created,
      lastResumed: new Date().toISOString(),
      lastActivity: managed.lastActivity,
    });
    this._debouncedSave();
  }

  // ─── PID Tracking ──────────────────────────────────────────────────────

  private static PID_FILE = path.join(os.homedir(), '.openclaw', 'session-pids.json');

  private _forgetPid(name: string): void {
    const pid = this._activePids.get(name);
    if (pid !== undefined) this._pidCommands.delete(pid);
    this._activePids.delete(name);
  }

  private _savePids(): void {
    try {
      const dir = path.dirname(SessionManager.PID_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // The PID file is host-shared: any SessionManager (gateway, dashboard,
      // standalone test runner) writes here. We MUST NOT overwrite entries
      // owned by another live SessionManager process — that would erase its
      // record of pids it spawned, and its next cleanup pass might decide
      // they're orphans and kill them. Read-merge-write keyed by ownerPid.
      let existing: Record<string, unknown> = {};
      try {
        existing = JSON.parse(fs.readFileSync(SessionManager.PID_FILE, 'utf8')) as Record<string, unknown>;
      } catch {
        /* missing or malformed — start fresh */
      }
      const merged: Record<string, { pid: number; ownerPid: number; since: string; command?: string }> = {};
      const now = new Date().toISOString();
      // Keep entries from OTHER LIVE owners untouched. Entries whose
      // ownerPid is a dead process are stale bookkeeping — drop them so
      // the file doesn't grow unboundedly across server restarts. The
      // child processes those entries used to track were already reaped
      // by _cleanupOrphanedPids (which runs at SessionManager init,
      // before the first save).
      for (const [name, raw] of Object.entries(existing)) {
        if (typeof raw === 'number') continue; // legacy format — drop on first save
        const entry = raw as { pid?: number; ownerPid?: number; since?: string; command?: string };
        if (typeof entry.pid !== 'number' || typeof entry.ownerPid !== 'number') continue;
        if (entry.ownerPid === process.pid) continue; // ours; we're about to rewrite
        try {
          process.kill(entry.ownerPid, 0);
        } catch {
          continue; // owner dead — stale entry, drop it
        }
        merged[name] = {
          pid: entry.pid,
          ownerPid: entry.ownerPid,
          since: entry.since ?? now,
          ...(typeof entry.command === 'string' ? { command: entry.command } : {}),
        };
      }
      // Add OUR current entries
      for (const [name, pid] of this._activePids) {
        const command = this._pidCommands.get(pid);
        merged[name] = { pid, ownerPid: process.pid, since: now, ...(command ? { command } : {}) };
      }
      fs.writeFileSync(SessionManager.PID_FILE, JSON.stringify(merged));
    } catch {
      /* best effort */
    }
  }

  /**
   * Verify that a PID belongs to a known coding CLI before killing it.
   * Prevents killing unrelated processes if the OS recycled the PID.
   */
  private _isKnownCliProcess(pid: number, recordedCommand?: string): boolean {
    // Match known CLI binaries by basename to avoid false positives
    // (e.g., 'agent' must not match 'ssh-agent' or 'gpg-agent')
    // Anchor each name to executable/path position ((?:^|[/\s])name(?:[\s/]|$))
    // so a hyphenated lookalike ('vim claude-notes.md', 'ssh-agent') can never
    // match, while the real binary ('claude', '/usr/local/bin/claude',
    // 'node /x/claude/cli.js') still does. \b alone treated '-' as a boundary.
    // Built from ENGINE_BINARY_NAMES rather than restated here: this list had
    // fallen a binary behind (no `grok`), and the failure is silent — an orphan
    // that matches nothing is logged as "alive but not a known CLI" and left
    // running for the life of the machine.
    const knownPatterns = [
      ...ENGINE_BINARY_NAMES.map((bin) => new RegExp(`(?:^|[/\\s])${bin}(?:[\\s/]|$)`)),
      /(?:^|\/)agent(?:[\s/]|$)/, // 'agent' only as executable/after a slash (not ssh-agent)
    ];
    const cmd = processCommand(pid);
    if (cmd === undefined) return false; // ps failed — process likely dead or not accessible
    // The same command line as when it was recorded: the process itself, not a
    // recycled pid — whatever binary it runs.
    if (recordedCommand && cmd === recordedCommand) return true;
    return knownPatterns.some((pattern) => pattern.test(cmd));
  }

  private _cleanupOrphanedPids(): void {
    try {
      if (!fs.existsSync(SessionManager.PID_FILE)) return;
      const data = JSON.parse(fs.readFileSync(SessionManager.PID_FILE, 'utf8')) as Record<string, unknown>;
      for (const [name, raw] of Object.entries(data)) {
        // Resolve entry shape: legacy = number; current = { pid, ownerPid, since }.
        let pid: number;
        let ownerPid: number | null;
        let recordedCommand: string | undefined;
        if (typeof raw === 'number') {
          pid = raw;
          ownerPid = null; // unknown owner — treat conservatively (skip kill)
        } else if (raw && typeof raw === 'object') {
          const e = raw as { pid?: number; ownerPid?: number; command?: string };
          if (typeof e.pid !== 'number') continue;
          pid = e.pid;
          ownerPid = typeof e.ownerPid === 'number' ? e.ownerPid : null;
          recordedCommand = typeof e.command === 'string' ? e.command : undefined;
        } else {
          continue;
        }
        // Cross-process safety: if this PID has a known owner SessionManager
        // and that owner is still alive, the child is NOT an orphan — it's
        // owned by another live manager. Only kill if owner is dead or unknown
        // AND the conservative legacy-format path has been ruled out.
        if (ownerPid !== null && ownerPid !== process.pid) {
          let ownerAlive = false;
          try {
            process.kill(ownerPid, 0);
            ownerAlive = true;
          } catch {
            /* owner dead */
          }
          if (ownerAlive) {
            this.logger.info(`PID ${pid} (session: ${name}) owned by live SessionManager pid=${ownerPid} — skipping`);
            continue;
          }
        } else if (ownerPid === null) {
          // Legacy format with no owner info — too risky to kill if a host
          // shares the file across managers. Skip; the entry will be cleaned
          // up on the next save (read-merge-write drops legacy format).
          this.logger.info(`PID ${pid} (session: ${name}) is legacy-format (no ownerPid) — skipping kill`);
          continue;
        }
        try {
          process.kill(pid, 0); // check if alive
          // Alive — but verify it's actually a coding CLI, not a recycled PID
          if (!this._isKnownCliProcess(pid, recordedCommand)) {
            this.logger.info(`PID ${pid} (session: ${name}) is alive but not a known CLI — skipping kill`);
            continue;
          }
          this.logger.info(`Killing orphaned process ${pid} (session: ${name})`);
          // Graceful shutdown: SIGTERM first
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            /* group kill failed */
          }
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* individual kill failed */
          }
          // Give process time to shut down, then SIGKILL
          const orphanSigkill = setTimeout(() => {
            try {
              process.kill(pid, 0);
              process.kill(-pid, 'SIGKILL');
            } catch {
              /* already dead or group kill failed */
            }
            try {
              process.kill(pid, 0);
              process.kill(pid, 'SIGKILL');
            } catch {
              /* already dead */
            }
          }, STOP_SIGKILL_DELAY_MS);
          orphanSigkill.unref(); // force-kill fallback must not keep the loop alive
        } catch {
          // Process already dead — nothing to do
        }
      }
    } catch {
      /* file doesn't exist or parse error */
    }
    // Clear the PID file
    this._savePids();
  }

  // Circuit breaker is delegated to this._circuitBreaker (src/circuit-breaker.ts)

  private _getSession(name: string): ManagedSession {
    const managed = this.sessions.get(name);
    if (!managed) throw new Error(`Session '${name}' not found`);
    return managed;
  }

  private _toSessionInfo(name: string, managed: ManagedSession): SessionInfo {
    const stats = managed.session.getStats();
    const resumeSessionId = this._managedResumeId(managed);
    if (resumeSessionId) managed.claudeSessionId = resumeSessionId;
    const costUsd = this._spentUsd(managed);
    const info: SessionInfo = {
      name,
      claudeSessionId: resumeSessionId,
      created: managed.created,
      cwd: managed.cwd,
      model: managed.config.resolvedModel || managed.config.model,
      paused: false,
      stats,
      costUsd: Math.round(costUsd * 10000) / 10000,
    };
    if (managed.config.maxBudgetUsd) {
      info.budgetUsd = managed.config.maxBudgetUsd;
      info.budgetExhausted = managed.budgetExhausted || isBudgetExceeded(costUsd, managed.config.maxBudgetUsd);
    }
    return info;
  }

  /** The configured default model, but only for the engine that serves it. */
  private _defaultModelFor(engine: EngineType): string | undefined {
    const defaultModel = this.pluginConfig.defaultModel;
    if (!defaultModel || engine === 'claude') return defaultModel;
    const owner = resolveEngineAndModel(defaultModel).engine;
    return owner === (engine === 'codex-app' ? 'codex' : engine) ? defaultModel : undefined;
  }

  private _resolveModel(alias: string, overrides?: Record<string, string>): string {
    if (overrides?.[alias]) return overrides[alias];
    return resolveAlias(alias);
  }

  private _managedResumeId(managed: ManagedSession): string | undefined {
    return (
      this._sessionResumeId(managed.config.engine, managed.session) ||
      this._storedResumeId(managed.config.engine, managed.claudeSessionId)
    );
  }

  /**
   * Return only IDs that can actually resume the engine. Codex-app and ACP
   * sessions carry a label of ours as `sessionId`, which must never be
   * persisted for resume.
   */
  private _sessionResumeId(engine: EngineType | undefined, session: ISession): string | undefined {
    // `sessionId` on a codex-app session is a label of ours; `thread/resume`
    // needs the app-server's own thread id, and silently opened a new thread
    // when handed the label.
    if (engine === 'codex-app') {
      return (session as { codexThreadId?: string }).codexThreadId;
    }
    // Likewise an ACP session's `sessionId` is ours; the agent resumes its own.
    if (engine === 'acp') {
      return (session as { agentSessionId?: string }).agentSessionId;
    }
    return session.sessionId;
  }

  private _storedResumeId(engine: EngineType | undefined, id: string | undefined): string | undefined {
    if (engine === 'codex-app') return id && !id.startsWith('codex-app-') ? id : undefined;
    if (engine === 'acp') return id && !id.startsWith('acp-') ? id : undefined;
    return id;
  }

  private _createSession(engine: EngineType, config: SessionConfig): ISession {
    // A `customEngine` given as a preset id is expanded here, once, so every
    // consumer downstream sees a config object rather than having to know both
    // shapes. An unknown id throws instead of falling through to the default
    // engine, which would silently run something the caller did not ask for.
    if (typeof config.customEngine === 'string') {
      config = { ...config, customEngine: resolveCustomEngine(config.customEngine) };
    }
    switch (engine) {
      case 'codex-app':
        return new PersistentCodexAppServerSession(config, process.env.CODEX_BIN);
      case 'acp':
        return new PersistentAcpSession(config);
      case 'claude':
      default:
        return new PersistentClaudeSession(config, this.pluginConfig.claudeBin);
    }
  }

  private _cleanupIdleSessions(): void {
    const ttlMs = this.pluginConfig.sessionTtlMinutes * 60_000;
    const now = Date.now();
    let pidsChanged = false;
    for (const [name, managed] of this.sessions) {
      if (now - managed.lastActivity > ttlMs) {
        this.logger.info(`Cleaning up idle in-memory session: ${name}`);
        try {
          managed.session.stop();
        } catch {
          // Best-effort — session may already be dead; must not block TTL cleanup
        }
        this.sessions.delete(name);
        // The child is gone, so its PID must go too — `stopSession` does this
        // and the TTL path did not, so `_activePids` only ever grew and the
        // next `_savePids()` rewrote those dead PIDs to disk under the current
        // owner. After an unclean exit `_cleanupOrphanedPids()` reads them back
        // and probes each one; a PID the OS has since recycled to a
        // coding-CLI-shaped process gets killed.
        this._forgetPid(name);
        pidsChanged = true;
        // NOTE: do NOT delete from persistedSessions — idle cleanup is
        // in-memory only. Persisted entries survive for PERSIST_DISK_TTL_MS
        // (7 days) so the session can be resumed after a gateway restart.
      }
    }
    if (pidsChanged) this._savePids();
    // Prune disk entries that exceeded the longer disk TTL
    let pruned = false;
    for (const [name, entry] of this.persistedSessions) {
      if (now - entry.lastActivity > PERSIST_DISK_TTL_MS) {
        this._forgetPersisted(name);
        pruned = true;
      }
    }
    if (pruned) this._debouncedSave();
  }
}
