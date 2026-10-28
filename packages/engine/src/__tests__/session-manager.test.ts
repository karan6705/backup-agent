/**
 * Unit tests for SessionManager — the core orchestrator.
 *
 * Strategy: mock the ISession interface so no real CLI processes are spawned.
 * We test orchestration logic: lifecycle, concurrency guards, inbox, model
 * resolution, grep, ultraplan/ultrareview, and shutdown.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ISession,
  SessionConfig,
  SessionStats,
  SessionSendOptions,
  TurnResult,
  CostBreakdown,
  EffortLevel,
} from '../types.js';

// ─── Mock ISession ──────────────────────────────────────────────────────────

class MockSession extends EventEmitter implements ISession {
  sessionId?: string;
  conversationId?: string;
  threadId?: string;
  private _isReady = true;
  private _isPaused = false;
  private _isBusy = false;
  private _effort: EffortLevel = 'auto';
  private _history: Array<{ time: string; type: string; event: unknown }> = [];

  // Track calls for assertions
  startCalled = 0;
  stopCalled = 0;
  sendCalls: Array<{ message: string | unknown[]; options?: SessionSendOptions }> = [];
  compactCalls: string[] = [];
  contextPercentOverride?: number;
  compactThrows = false;
  /** Overrides the result event this session resolves with. */
  nextEvent?: Record<string, unknown>;
  /** Test seam for exercising real SessionManager/dispatcher send outcomes. */
  sendImplementation?: (
    message: string | unknown[],
    options?: SessionSendOptions,
  ) => Promise<TurnResult | { requestId: number; sent: boolean }>;
  /** Overrides `turnsSucceeded`, to simulate a turn the engine did not count. */
  turnsSucceededOverride?: number;

  get isReady() {
    return this._isReady;
  }
  get isPaused() {
    return this._isPaused;
  }
  get isBusy() {
    return this._isBusy;
  }

  setBusy(b: boolean) {
    this._isBusy = b;
  }
  setReady(r: boolean) {
    this._isReady = r;
  }

  async start(): Promise<this> {
    this.startCalled++;
    this.sessionId = `mock-session-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return this;
  }

  stop(): void {
    this.stopCalled++;
  }

  pause(): void {
    this._isPaused = true;
  }

  resume(): void {
    this._isPaused = false;
  }

  async send(
    message: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    this.sendCalls.push({ message, options });
    if (options?.waitForComplete === false) {
      return { requestId: 1, sent: true };
    }
    if (this.sendImplementation) return await this.sendImplementation(message, options);
    return {
      text: `response to: ${typeof message === 'string' ? message : JSON.stringify(message)}`,
      event: this.nextEvent ?? { type: 'result', result: 'done' },
    };
  }

  private _settledSends(): Array<{ message: string | unknown[]; options?: SessionSendOptions }> {
    return this.sendCalls.filter((c) => c.options?.waitForComplete !== false);
  }

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      // A fire-and-forget send has not settled a turn, so a real engine's counters
      // have not moved yet either.
      turns: this._settledSends().length,
      turnsSucceeded: this.turnsSucceededOverride ?? this._settledSends().length,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 100,
      tokensOut: 50,
      cachedTokens: 0,
      costUsd: 0.01,
      isReady: this._isReady,
      startTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      contextPercent: this.contextPercentOverride ?? 5,
      retries: 0,
      sessionId: this.sessionId,
      uptime: 60,
    };
  }

  getHistory(limit?: number): Array<{ time: string; type: string; event: unknown }> {
    const h = this._history;
    return limit ? h.slice(-limit) : h;
  }

  addHistory(entries: Array<{ time: string; type: string; event: unknown }>) {
    this._history.push(...entries);
  }

  getCost(): CostBreakdown {
    return {
      model: 'mock-model',
      tokensIn: 100,
      tokensOut: 50,
      cachedTokens: 0,
      pricing: { inputPer1M: 3, outputPer1M: 15, cachedPer1M: 0.3 },
      breakdown: { inputCost: 0.0003, cachedCost: 0, outputCost: 0.00075 },
      totalUsd: 0.00105,
    };
  }

  async compact(summary?: string): Promise<TurnResult | { requestId: number; sent: boolean }> {
    this.compactCalls.push(summary || '');
    if (this.compactThrows) throw new Error('compact unsupported');
    return { text: 'compacted', event: { type: 'result' } };
  }

  getEffort(): EffortLevel {
    return this._effort;
  }
  setEffort(level: EffortLevel): void {
    this._effort = level;
  }
  resolveModel(alias: string): string {
    return alias;
  }
}

// ─── Mock Factory ─────────────────────────────────────────────────────────

let mockSessions: MockSession[] = [];
let createdConfigs: SessionConfig[] = [];

/**
 * We intercept the _createSession private method to inject MockSession
 * instances instead of real PersistentClaudeSession / PersistentCodexSession.
 */
function patchCreateSession(manager: InstanceType<typeof SessionManager>): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (manager as any)._createSession = (_engine: string, _config: SessionConfig): ISession => {
    const mock = new MockSession();
    if (_engine === 'agy' && _config.resumeSessionId) mock.conversationId = _config.resumeSessionId;
    mockSessions.push(mock);
    createdConfigs.push(_config);
    return mock;
  };
}

// ─── Mock fs for persistence tests ──────────────────────────────────────────

// We mock the module-level persistence functions by mocking the node:fs module
// BEFORE importing SessionManager. However, SessionManager also uses fs for
// agents/skills/rules, so we only mock what we need.

// The kernel's run store writes under CLAWO_WF_DIR. Redirect it for the whole
// file: these tests use fixed run ids, and without this they would write into —
// and collide inside — the developer's real ~/.claw-orchestrator/wf.
const TEST_WF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-wf-'));
process.env.CLAWO_WF_DIR = TEST_WF_DIR;
// The session file's lock is a real file; keep it out of the developer's ~/.openclaw.
process.env.CLAWO_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-sessions-'));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');

  // Only the two files SessionManager persists into the developer's real
  // ~/.openclaw are stubbed. Everything else passes through.
  //
  // This used to no-op every write in the process, which kept the home
  // directory clean and quietly broke any other code that touched the disk —
  // the run store writes its checkpoints through the same `fs`, so a
  // kernel-backed mode looked like it had lost every run. A mock that stubs a
  // whole module to protect two paths is a landmine; this one names them.
  const PROTECTED = ['claude-sessions.json', 'session-pids.json'];
  const isProtected = (p: unknown): boolean => typeof p === 'string' && PROTECTED.some((name) => p.includes(name));

  const existsSync = vi.fn((p: string) => (isProtected(p) ? false : actual.existsSync(p)));
  const readFileSync = vi.fn((p: string, enc?: string) =>
    isProtected(p) ? '[]' : actual.readFileSync(p, enc as BufferEncoding),
  );
  const writeFileSync = vi.fn((p: unknown, ...rest: unknown[]) => {
    if (isProtected(p)) return;
    (actual.writeFileSync as (...a: unknown[]) => void)(p, ...rest);
  });
  const appendFileSync = vi.fn((p: unknown, ...rest: unknown[]) => {
    if (isProtected(p)) return;
    (actual.appendFileSync as (...a: unknown[]) => void)(p, ...rest);
  });
  const openSync = vi.fn((p: unknown, ...rest: unknown[]) =>
    (actual.openSync as (...a: unknown[]) => number)(p, ...rest),
  );
  const writeSync = vi.fn((fd: unknown, ...rest: unknown[]) =>
    (actual.writeSync as (...a: unknown[]) => number)(fd, ...rest),
  );
  const mkdirSync = vi.fn((p: unknown, ...rest: unknown[]) => {
    if (isProtected(p)) return undefined;
    return (actual.mkdirSync as (...a: unknown[]) => string | undefined)(p, ...rest);
  });
  const renameSync = vi.fn((from: unknown, to: unknown) => {
    if (isProtected(from) || isProtected(to)) return;
    (actual.renameSync as (...a: unknown[]) => void)(from, to);
  });

  const shim = {
    existsSync,
    readFileSync,
    writeFileSync,
    appendFileSync,
    openSync,
    writeSync,
    mkdirSync,
    renameSync,
    // The async persistence path is stubbed wholesale: nothing else in the
    // codebase uses these callback forms.
    writeFile: vi.fn((_p: unknown, _d: unknown, cb: (err: null) => void) => cb(null)),
    rename: vi.fn((_o: unknown, _n: unknown, cb: (err: null) => void) => cb(null)),
    mkdir: vi.fn((_p: unknown, _opts: unknown, cb: (err: null) => void) => cb(null)),
    unlink: vi.fn((_p: unknown, cb: () => void) => cb()),
  };

  return { ...actual, ...shim, default: { ...actual, ...shim } };
});

// Import AFTER mocking fs
const { SessionManager } = await import('../session-manager.js');

// ─── Helpers ────────────────────────────────────────────────────────────────

function createManager(overrides?: Record<string, unknown>): InstanceType<typeof SessionManager> {
  const mgr = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 5,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
    ...overrides,
  });
  patchCreateSession(mgr);
  return mgr;
}

function lastMock(): MockSession {
  return mockSessions[mockSessions.length - 1];
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('SessionManager', () => {
  let mgr: InstanceType<typeof SessionManager>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockSessions = [];
    createdConfigs = [];
    // Fresh run store per test. These cases use fixed run ids, and the store
    // now refuses to reuse one — which is the point, but it means the tests
    // have to start from an empty directory rather than leaking into each other.
    fs.rmSync(TEST_WF_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_WF_DIR, { recursive: true });
    mgr = createManager();
  });

  afterEach(async () => {
    await mgr.shutdown();
    vi.useRealTimers();
  });

  // ─── Session Lifecycle ──────────────────────────────────────────────

  describe('session lifecycle', () => {
    it('startSession creates a session and returns SessionInfo', async () => {
      const info = await mgr.startSession({ name: 'test1', cwd: '/tmp' });

      expect(info.name).toBe('test1');
      expect(info.cwd).toBe('/tmp');
      expect(info.created).toBeDefined();
      expect(info.stats).toBeDefined();
      expect(info.stats.isReady).toBe(true);
      expect(lastMock().startCalled).toBe(1);
    });

    // ── "Do not save session to disk" means both stores.
    //
    //    The flag reached the engine (Claude Code's --no-session-persistence)
    //    but not this orchestrator's own registry, which is what auto-resume
    //    reads — so `clawo session-start x --skip-persistence` twice silently
    //    reattached to the first conversation.
    it('noSessionPersistence keeps the session out of the resume registry', async () => {
      await mgr.startSession({ name: 'ephemeral', cwd: '/tmp', noSessionPersistence: true });
      expect((mgr as unknown as { persistedSessions: Map<string, unknown> }).persistedSessions.has('ephemeral')).toBe(
        false,
      );
    });

    it('still registers an ordinary session', async () => {
      // Half the contract: skipping everything would be just as wrong.
      await mgr.startSession({ name: 'ordinary', cwd: '/tmp' });
      expect((mgr as unknown as { persistedSessions: Map<string, unknown> }).persistedSessions.has('ordinary')).toBe(
        true,
      );
    });

    // ── TTL cleanup must forget the PID it stopped.
    //
    //    `stopSession` deletes from `_activePids` and saves; the TTL path did
    //    not, so the map only ever grew and the next save rewrote dead PIDs to
    //    disk under the current owner. After an unclean exit those come back as
    //    orphan candidates and get probed — and a PID the OS has recycled to a
    //    coding-CLI-shaped process is killed.
    it('idle cleanup forgets the PID along with the session', async () => {
      await mgr.startSession({ name: 'idle-one', cwd: '/tmp' });
      const internals = mgr as unknown as {
        _activePids: Map<string, number>;
        sessions: Map<string, { lastActivity: number }>;
        _cleanupIdleSessions(): void;
      };
      internals._activePids.set('idle-one', 424242);
      internals.sessions.get('idle-one')!.lastActivity = 0; // long past the TTL

      internals._cleanupIdleSessions();

      expect(internals.sessions.has('idle-one')).toBe(false);
      expect(internals._activePids.has('idle-one')).toBe(false);
    });

    it('idle cleanup leaves a live session and its PID alone', async () => {
      await mgr.startSession({ name: 'busy-one', cwd: '/tmp' });
      const internals = mgr as unknown as {
        _activePids: Map<string, number>;
        sessions: Map<string, unknown>;
        _cleanupIdleSessions(): void;
      };
      internals._activePids.set('busy-one', 424243);

      internals._cleanupIdleSessions();

      expect(internals.sessions.has('busy-one')).toBe(true);
      expect(internals._activePids.get('busy-one')).toBe(424243);
    });

    it('startSession returns existing session without re-creating', async () => {
      const info1 = await mgr.startSession({ name: 'dup', cwd: '/tmp' });
      const info2 = await mgr.startSession({ name: 'dup', cwd: '/other' });

      expect(info1.name).toBe(info2.name);
      // Only one mock was created
      expect(mockSessions.length).toBe(1);
    });

    it('startSession generates name if none provided', async () => {
      const info = await mgr.startSession({ cwd: '/tmp' });
      expect(info.name).toMatch(/^session-\d+$/);
    });

    it('stopSession removes the session', async () => {
      await mgr.startSession({ name: 'to-stop', cwd: '/tmp' });
      expect(mgr.listSessions().length).toBe(1);

      await mgr.stopSession('to-stop');
      expect(mgr.listSessions().length).toBe(0);
      expect(lastMock().stopCalled).toBe(1);
    });

    it('stopSession throws for unknown session', async () => {
      await expect(mgr.stopSession('nonexistent')).rejects.toThrow("Session 'nonexistent' not found");
    });

    it('listSessions returns all active sessions', async () => {
      await mgr.startSession({ name: 'a', cwd: '/tmp' });
      await mgr.startSession({ name: 'b', cwd: '/tmp' });
      await mgr.startSession({ name: 'c', cwd: '/tmp' });

      const list = mgr.listSessions();
      expect(list.length).toBe(3);
      expect(list.map((s) => s.name).sort()).toEqual(['a', 'b', 'c']);
    });

    it('getStatus returns detailed session info', async () => {
      await mgr.startSession({ name: 'status-test', cwd: '/tmp' });
      const status = mgr.getStatus('status-test');

      expect(status.name).toBe('status-test');
      expect(status.stats.uptime).toBeDefined();
      expect(status.stats.isReady).toBe(true);
    });

    it('getStatus throws for unknown session', () => {
      expect(() => mgr.getStatus('nope')).toThrow("Session 'nope' not found");
    });
  });

  // ─── Concurrent Session Guard ───────────────────────────────────────

  describe('concurrent session guard (_pendingSessions)', () => {
    it('deduplicates concurrent startSession calls for same name', async () => {
      // Launch two starts concurrently for the same name
      const [info1, info2] = await Promise.all([
        mgr.startSession({ name: 'concurrent', cwd: '/tmp' }),
        mgr.startSession({ name: 'concurrent', cwd: '/tmp' }),
      ]);

      expect(info1.name).toBe('concurrent');
      expect(info2.name).toBe('concurrent');
      // Only one underlying session should have been created
      expect(mockSessions.length).toBe(1);
    });

    it('allows creation of different names concurrently', async () => {
      const [a, b] = await Promise.all([
        mgr.startSession({ name: 'alpha', cwd: '/tmp' }),
        mgr.startSession({ name: 'beta', cwd: '/tmp' }),
      ]);

      expect(a.name).toBe('alpha');
      expect(b.name).toBe('beta');
      expect(mockSessions.length).toBe(2);
    });
  });

  // ─── Max Concurrent Sessions ────────────────────────────────────────

  describe('max concurrent sessions', () => {
    it('throws when limit is reached', async () => {
      const maxMgr = createManager({ maxConcurrentSessions: 2 });

      await maxMgr.startSession({ name: 's1', cwd: '/tmp' });
      await maxMgr.startSession({ name: 's2', cwd: '/tmp' });

      await expect(maxMgr.startSession({ name: 's3', cwd: '/tmp' })).rejects.toThrow(
        'Max concurrent sessions (2) reached',
      );

      await maxMgr.shutdown();
    });

    it('allows creation after stopping a session', async () => {
      const maxMgr = createManager({ maxConcurrentSessions: 2 });

      await maxMgr.startSession({ name: 's1', cwd: '/tmp' });
      await maxMgr.startSession({ name: 's2', cwd: '/tmp' });
      await maxMgr.stopSession('s1');

      // Now should succeed
      const info = await maxMgr.startSession({ name: 's3', cwd: '/tmp' });
      expect(info.name).toBe('s3');

      await maxMgr.shutdown();
    });
  });

  // ─── sendMessage ────────────────────────────────────────────────────

  describe('sendMessage', () => {
    it('sends message and returns output', async () => {
      await mgr.startSession({ name: 'msg-test', cwd: '/tmp' });
      const result = await mgr.sendMessage('msg-test', 'hello world');

      expect(result.output).toContain('hello world');
      expect(result.sessionId).toBeDefined();
      expect(lastMock().sendCalls.length).toBe(1);
      expect(lastMock().sendCalls[0].message).toBe('hello world');
    });

    it('throws for unknown session', async () => {
      await expect(mgr.sendMessage('nope', 'hi')).rejects.toThrow("Session 'nope' not found");
    });

    // agy resolves with `stop_reason: 'error'` while carrying a usable reply. That
    // must NOT become `SendResult.error`: openai-compat answers 502 on a non-empty
    // error and drops the text, and ultraplan discards the plan. The outcome is
    // recorded in the ledger instead, from the session's own counter.
    it('records a turn the engine did not count as ok:false without failing the caller', async () => {
      await mgr.startSession({ name: 'sr-error', cwd: '/tmp' });
      lastMock().nextEvent = { type: 'result', result: 'agy stopped early', stop_reason: 'error' };
      lastMock().turnsSucceededOverride = 0;
      const ledger = vi.mocked((await import('node:fs')).default.appendFileSync);
      ledger.mockClear();

      const result = await mgr.sendMessage('sr-error', 'hello');

      // The reply still reaches the caller.
      expect(result.error).toBeUndefined();
      expect(result.output).toContain('hello');
      const rows = ledger.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((r) => r.session === 'sr-error');
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(false);
    });

    // The guard: a session whose getStats() throws leaves both snapshots empty, so the
    // counter cannot be read. A telemetry failure must not be recorded as a failed turn —
    // the row falls back to what it meant before, "nothing was thrown".
    it('keeps ok:true when the counter cannot be read at all', async () => {
      await mgr.startSession({ name: 'sr-blind', cwd: '/tmp' });
      lastMock().getStats = () => {
        throw new Error('engine torn down');
      };
      const ledger = vi.mocked((await import('node:fs')).default.appendFileSync);
      ledger.mockClear();

      await mgr.sendMessage('sr-blind', 'hello');

      const rows = ledger.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((r) => r.session === 'sr-blind');
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(true);
    });

    // Positive control for the assertion above: the default event still reads as a
    // success, so `ok: false` above is the classification and not a constant.
    it('records a clean turn as ok in the ledger', async () => {
      await mgr.startSession({ name: 'sr-ok', cwd: '/tmp' });
      const ledger = vi.mocked((await import('node:fs')).default.appendFileSync);
      ledger.mockClear();

      const result = await mgr.sendMessage('sr-ok', 'hello');

      expect(result.error).toBeUndefined();
      const rows = ledger.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((r) => r.session === 'sr-ok');
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(true);
    });

    it('passes effort and plan options through', async () => {
      await mgr.startSession({ name: 'opts-test', cwd: '/tmp' });
      await mgr.sendMessage('opts-test', 'plan this', { effort: 'max', plan: true });

      const sendOpts = lastMock().sendCalls[0].options;
      expect(sendOpts).toBeDefined();
      expect(sendOpts!.effort).toBe('max');
      expect(sendOpts!.plan).toBe(true);
    });

    it('calls onChunk and onEvent callbacks via stream callbacks', async () => {
      await mgr.startSession({ name: 'cb-test', cwd: '/tmp' });
      const chunks: string[] = [];
      const events: unknown[] = [];

      // Override the mock's send to call callbacks
      const mock = lastMock();
      mock.send = async (message, options) => {
        mock.sendCalls.push({ message, options });
        if (options?.callbacks?.onText) options.callbacks.onText('chunk1');
        if (options?.callbacks?.onToolUse) options.callbacks.onToolUse({ tool: 'Read' });
        if (options?.callbacks?.onToolResult) options.callbacks.onToolResult({ result: 'ok' });
        return { text: 'done', event: { type: 'result' } };
      };

      await mgr.sendMessage('cb-test', 'test', {
        onChunk: (c) => chunks.push(c),
        onEvent: (e) => events.push(e),
      });

      expect(chunks).toEqual(['chunk1']);
      // onEvent should receive text, tool_use, and tool_result events
      expect(events.length).toBe(3);
    });

    it('serializes concurrent sendMessage calls on the same session', async () => {
      // Two concurrent sends on the same session must NOT interleave —
      // PersistentClaudeSession's _streamCallbacks and TURN_COMPLETE listener
      // are single-slot, so without serialization the second caller would
      // receive the first caller's response.
      await mgr.startSession({ name: 'race-test', cwd: '/tmp' });
      const mock = lastMock();
      const log: string[] = [];

      // Replace send() with a slow, instrumented version that logs entry/exit.
      mock.send = async (message) => {
        const tag = String(message);
        log.push(`enter:${tag}`);
        // Yield to the event loop so any concurrent caller would race here
        // if no mutex was holding them off.
        await new Promise((r) => setTimeout(r, 20));
        log.push(`exit:${tag}`);
        return { text: `reply:${tag}`, event: { type: 'result' } };
      };

      // Fire two sends in parallel — both should resolve with the correct
      // matching reply, and the log must show no interleaving.
      const [r1, r2] = await Promise.all([mgr.sendMessage('race-test', 'one'), mgr.sendMessage('race-test', 'two')]);

      expect(r1.output).toBe('reply:one');
      expect(r2.output).toBe('reply:two');
      // No interleaving: every enter must be immediately followed by its exit
      expect(log).toEqual(['enter:one', 'exit:one', 'enter:two', 'exit:two']);
    });

    it('does not deadlock subsequent sends after a failed send', async () => {
      // If the prior link in the chain rejects, the next caller must still
      // proceed (we catch in the chain hand-off so failures don't poison it).
      await mgr.startSession({ name: 'recover-test', cwd: '/tmp' });
      const mock = lastMock();
      let failedOnce = false;
      mock.send = async (message) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('boom');
        }
        return { text: `ok:${message}`, event: { type: 'result' } };
      };

      await expect(mgr.sendMessage('recover-test', 'first')).rejects.toThrow('boom');
      const r2 = await mgr.sendMessage('recover-test', 'second');
      expect(r2.output).toBe('ok:second');
    });
  });

  // ─── Model Resolution ───────────────────────────────────────────────

  describe('model resolution (_resolveModel)', () => {
    it('resolves known aliases (opus -> claude-opus-5-5)', async () => {
      await mgr.startSession({ name: 'alias-test', model: 'opus', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-opus-5-5');
    });

    it('resolves sonnet alias', async () => {
      await mgr.startSession({ name: 'sonnet-test', model: 'sonnet', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-sonnet-5-5');
    });

    it('resolves haiku alias', async () => {
      await mgr.startSession({ name: 'haiku-test', model: 'haiku', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-haiku-5-5');
    });

    it('passes through unknown model strings as-is', async () => {
      await mgr.startSession({ name: 'custom-test', model: 'my-custom-model', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('my-custom-model');
    });

    it('respects modelOverrides over default aliases', async () => {
      await mgr.startSession({
        name: 'override-test',
        model: 'opus',
        modelOverrides: { opus: 'claude-opus-custom-v2' },
        cwd: '/tmp',
      });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-opus-custom-v2');
    });

    it('setModel updates model for a session', async () => {
      await mgr.startSession({ name: 'model-set', model: 'opus', cwd: '/tmp' });
      mgr.setModel('model-set', 'sonnet');
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-sonnet-5-5');
    });

    // Engines do not share a model namespace: a Claude id handed to codex, agy,
    // grok or opencode names a model that CLI does not have.
    it('gives defaultModel only to an engine that runs that model', async () => {
      await mgr.shutdown();
      mgr = createManager({ defaultModel: 'opus', maxConcurrentSessions: 10 });
      const engines = ['claude', 'codex', 'codex-app', 'agy', 'grok', 'opencode'] as const;
      for (const engine of engines) await mgr.startSession({ name: `dm-${engine}`, cwd: '/tmp', engine });
      expect(createdConfigs.map((c) => [c.engine, c.model])).toEqual([
        ['claude', 'opus'],
        ['codex', undefined],
        ['codex-app', undefined],
        ['agy', undefined],
        ['grok', undefined],
        ['opencode', undefined],
      ]);
      // A model the caller names is theirs, whatever the engine.
      await mgr.startSession({ name: 'dm-explicit', cwd: '/tmp', engine: 'codex', model: 'opus' });
      expect(createdConfigs.at(-1)?.model).toBe('opus');
    });

    it('gives a non-Claude defaultModel to the engines that run it', async () => {
      await mgr.shutdown();
      mgr = createManager({ defaultModel: 'gpt-5.5', maxConcurrentSessions: 10 });
      for (const engine of ['codex', 'codex-app', 'grok'] as const) {
        await mgr.startSession({ name: `dm-${engine}`, cwd: '/tmp', engine });
      }
      expect(createdConfigs.map((c) => c.model)).toEqual(['gpt-5.5', 'gpt-5.5', undefined]);
    });
  });

  // ─── Grep Session ───────────────────────────────────────────────────

  describe('grepSession', () => {
    it('filters history entries by regex pattern', async () => {
      await mgr.startSession({ name: 'grep-test', cwd: '/tmp' });
      const mock = lastMock();
      mock.addHistory([
        { time: '2025-01-01T00:00:00Z', type: 'user', event: { text: 'hello world' } },
        { time: '2025-01-01T00:01:00Z', type: 'assistant', event: { text: 'foo bar' } },
        { time: '2025-01-01T00:02:00Z', type: 'user', event: { text: 'hello again' } },
        { time: '2025-01-01T00:03:00Z', type: 'tool', event: { text: 'something else' } },
      ]);

      const results = await mgr.grepSession('grep-test', 'hello');
      expect(results.length).toBe(2);
      expect(results[0].type).toBe('user');
      expect(results[1].type).toBe('user');
    });

    it('respects limit parameter', async () => {
      await mgr.startSession({ name: 'grep-limit', cwd: '/tmp' });
      const mock = lastMock();
      mock.addHistory(
        Array.from({ length: 100 }, (_, i) => ({
          time: `2025-01-01T00:${String(i).padStart(2, '0')}:00Z`,
          type: 'user',
          event: { text: `message ${i}` },
        })),
      );

      const results = await mgr.grepSession('grep-limit', 'message', 5);
      expect(results.length).toBe(5);
    });

    it('is case-insensitive', async () => {
      await mgr.startSession({ name: 'grep-ci', cwd: '/tmp' });
      lastMock().addHistory([
        { time: '2025-01-01T00:00:00Z', type: 'user', event: { text: 'Hello World' } },
        { time: '2025-01-01T00:01:00Z', type: 'user', event: { text: 'HELLO AGAIN' } },
      ]);

      const results = await mgr.grepSession('grep-ci', 'hello');
      expect(results.length).toBe(2);
    });

    it('returns empty array when no matches', async () => {
      await mgr.startSession({ name: 'grep-empty', cwd: '/tmp' });
      lastMock().addHistory([{ time: '2025-01-01T00:00:00Z', type: 'user', event: { text: 'nothing here' } }]);

      const results = await mgr.grepSession('grep-empty', 'zzz_not_found');
      expect(results.length).toBe(0);
    });

    it('throws for unknown session', async () => {
      await expect(mgr.grepSession('nope', 'test')).rejects.toThrow("Session 'nope' not found");
    });
  });

  // ─── setEffort ──────────────────────────────────────────────────────

  describe('setEffort', () => {
    it('updates effort on the session', async () => {
      await mgr.startSession({ name: 'effort-test', cwd: '/tmp' });
      mgr.setEffort('effort-test', 'max');

      expect(lastMock().getEffort()).toBe('max');
    });

    it('throws for unknown session', () => {
      expect(() => mgr.setEffort('nope', 'high')).toThrow("Session 'nope' not found");
    });
  });

  // ─── compactSession ─────────────────────────────────────────────────

  describe('compactSession', () => {
    it('calls compact on the underlying session', async () => {
      await mgr.startSession({ name: 'compact-test', cwd: '/tmp' });
      await mgr.compactSession('compact-test', 'summarize this');
      expect(lastMock().compactCalls).toEqual(['summarize this']);
    });

    it('works without summary', async () => {
      await mgr.startSession({ name: 'compact-test2', cwd: '/tmp' });
      await mgr.compactSession('compact-test2');
      expect(lastMock().compactCalls).toEqual(['']);
    });
  });

  // ─── generated images ───────────────────────────────────────────────

  describe('generated images', () => {
    it('surfaces the images an engine attached to its result', async () => {
      await mgr.startSession({ name: 'img', cwd: '/tmp', engine: 'codex' });
      lastMock().sendImplementation = async () => ({
        text: 'drawn',
        event: { type: 'result', generated_images: [{ path: '/g/a.png' }, { bogus: true }] },
      });
      const result = await mgr.sendMessage('img', 'draw');
      expect(result.images).toEqual([{ path: '/g/a.png' }]);
    });

    it('leaves the field out when there are none', async () => {
      await mgr.startSession({ name: 'noimg', cwd: '/tmp' });
      const result = await mgr.sendMessage('noimg', 'hi');
      expect(result).not.toHaveProperty('images');
    });
  });

  // ─── autoCompactPercent ─────────────────────────────────────────────

  describe('autoCompactPercent', () => {
    it('compacts before a send once context reaches the threshold', async () => {
      await mgr.startSession({ name: 'ac-hit', cwd: '/tmp', autoCompactPercent: 85 });
      const mock = lastMock();
      mock.contextPercentOverride = 85;
      await mgr.sendMessage('ac-hit', 'hello');
      expect(mock.compactCalls).toEqual(['']);
      expect(mock.sendCalls.map((c) => c.message)).toEqual(['hello']);
    });

    it('leaves the session alone below the threshold or when unset', async () => {
      await mgr.startSession({ name: 'ac-below', cwd: '/tmp', autoCompactPercent: 85 });
      lastMock().contextPercentOverride = 84;
      await mgr.sendMessage('ac-below', 'hello');
      expect(lastMock().compactCalls).toEqual([]);

      await mgr.startSession({ name: 'ac-off', cwd: '/tmp' });
      lastMock().contextPercentOverride = 99;
      await mgr.sendMessage('ac-off', 'hello');
      expect(lastMock().compactCalls).toEqual([]);
    });

    it('still sends when the compact fails', async () => {
      await mgr.startSession({ name: 'ac-fail', cwd: '/tmp', autoCompactPercent: 50 });
      const mock = lastMock();
      mock.contextPercentOverride = 90;
      mock.compactThrows = true;
      await mgr.sendMessage('ac-fail', 'hello');
      expect(mock.sendCalls.map((c) => c.message)).toEqual(['hello']);
    });

    it.each([0, 100, Number.NaN])('rejects an out-of-range threshold (%s)', async (value) => {
      await expect(mgr.startSession({ name: 'ac-bad', cwd: '/tmp', autoCompactPercent: value })).rejects.toThrow(
        'autoCompactPercent must be a number from 1 to 99',
      );
    });
  });

  // ─── getCost ────────────────────────────────────────────────────────

  describe('getCost', () => {
    it('returns cost breakdown from session', async () => {
      await mgr.startSession({ name: 'cost-test', cwd: '/tmp' });
      const cost = mgr.getCost('cost-test');
      expect(cost.model).toBe('mock-model');
      expect(cost.totalUsd).toBeGreaterThan(0);
    });
  });

  // ─── Inbox (cross-session messaging) ────────────────────────────────

  // ─── Team tools (issue #48 regression guard) ────────────────────────────
  // Claude Code CLI does not expose `/team` or `@teammate` syntax. team_list
  // and team_send must use the virtual-team / inbox layer for every engine.

  // ─── Ultraplan / Ultrareview ────────────────────────────────────────
  //
  // Both are kernel runs now, so these drive the real path — a temp run store
  // and stubbed node executors — instead of stubbing `fanoutStart`, which
  // ultrareview no longer calls. The assertions moved with them: what used to be
  // checked on the arguments handed to `fanoutStart` is now checked on the spec
  // that reached the kernel, which is the thing that actually gets executed.

  // ─── Health ─────────────────────────────────────────────────────────

  describe('health', () => {
    it('returns health with no sessions', () => {
      const h = mgr.health();
      expect(h.ok).toBe(true);
      expect(h.sessions).toBe(0);
      expect(h.sessionNames).toEqual([]);
      expect(h.details).toEqual([]);
    });

    it('returns health with active sessions', async () => {
      await mgr.startSession({ name: 'h1', cwd: '/tmp' });
      await mgr.startSession({ name: 'h2', cwd: '/tmp' });

      const h = mgr.health();
      expect(h.sessions).toBe(2);
      expect(h.sessionNames.sort()).toEqual(['h1', 'h2']);
      expect(h.details.length).toBe(2);
      expect(h.details[0].ready).toBe(true);
      expect(h.details[0].turns).toBeDefined();
    });
  });

  // ─── Shutdown ───────────────────────────────────────────────────────

  describe('shutdown', () => {
    it('stops all sessions', async () => {
      await mgr.startSession({ name: 'shutdown1', cwd: '/tmp' });
      await mgr.startSession({ name: 'shutdown2', cwd: '/tmp' });

      const mock1 = mockSessions[0];
      const mock2 = mockSessions[1];

      await mgr.shutdown();

      expect(mock1.stopCalled).toBe(1);
      expect(mock2.stopCalled).toBe(1);
      expect(mgr.listSessions().length).toBe(0);
    });

    it('clears cleanup timer', async () => {
      // After shutdown, the cleanup timer should be cleared
      // We can verify by checking that no cleanup runs after shutdown
      await mgr.shutdown();

      // Create a fresh manager to verify the timer cleanup logic path
      const mgr2 = createManager();
      // Access the private timer to verify it exists
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((mgr2 as any).cleanupTimer).not.toBeNull();
      await mgr2.shutdown();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((mgr2 as any).cleanupTimer).toBeNull();
    });

    it('cancels live kernel runs (there are no per-mode timers left to clear)', async () => {
      // Every workflow is a kernel run, so shutdown has exactly one thing to stop.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      let cancelled = false;
      kernel.setExecutor('agent', async (_n: unknown, ctx: { signal: { aborted: boolean } }) => {
        for (let i = 0; i < 200; i++) {
          if (ctx.signal.aborted) {
            cancelled = true;
            return { ok: false, error: 'cancelled' };
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        return { ok: true };
      });

      const run = await mgr.workflowStart({ name: 'w', nodes: [{ id: 'a', kind: 'agent', prompt: 'go' }] }, {});
      await vi.waitFor(() => expect(mgr.workflowStatus(run.runId).state).toBe('running'));
      await mgr.shutdown();
      expect(cancelled).toBe(true);
    });

    it('is idempotent', async () => {
      await mgr.startSession({ name: 'idempotent', cwd: '/tmp' });
      await mgr.shutdown();
      // Second shutdown should not throw
      await mgr.shutdown();
    });
  });

  // ─── TTL Cleanup ────────────────────────────────────────────────────

  describe('TTL cleanup', () => {
    it('cleans up sessions that exceed TTL', async () => {
      const shortTtlMgr = createManager({ sessionTtlMinutes: 1 });

      await shortTtlMgr.startSession({ name: 'ttl-test', cwd: '/tmp' });
      expect(shortTtlMgr.listSessions().length).toBe(1);

      // Advance time past the TTL (1 minute = 60_000ms) + cleanup interval (60_000ms)
      vi.advanceTimersByTime(2 * 60_000);

      expect(shortTtlMgr.listSessions().length).toBe(0);

      await shortTtlMgr.shutdown();
    });
  });

  // ─── Constructor Config ─────────────────────────────────────────────

  describe('constructor config', () => {
    it('uses defaults when no config provided', () => {
      const defaultMgr = new SessionManager();
      patchCreateSession(defaultMgr);

      const h = defaultMgr.health();
      expect(h.ok).toBe(true);

      // Clean up
      defaultMgr.shutdown();
    });

    it('applies pricing overrides', async () => {
      // This is tested indirectly — if pricingOverrides is passed,
      // overrideModelPricing should be called. We test the effect via getModelPricing:
      const { getModelPricing } = await import('../types.js');

      const overrideMgr = createManager({
        pricingOverrides: { 'claude-opus-4-6': { input: 999 } },
      });

      expect(getModelPricing('claude-opus-4-6').input).toBe(999);

      await overrideMgr.shutdown();
    });
  });

  // ─── switchModel ────────────────────────────────────────────────────

  describe('switchModel', () => {
    it('rejects when session is busy', async () => {
      await mgr.startSession({ name: 'busy-switch', cwd: '/tmp' });
      lastMock().setBusy(true);

      await expect(mgr.switchModel('busy-switch', 'sonnet')).rejects.toThrow('currently processing a message');
    });

    it('rejects when session has no session ID', async () => {
      await mgr.startSession({ name: 'no-id', cwd: '/tmp' });
      const mock = lastMock();
      mock.setBusy(false);
      mock.sessionId = undefined;
      // Also clear the managed session's claudeSessionId
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const managed = (mgr as any).sessions.get('no-id');
      managed.claudeSessionId = undefined;

      await expect(mgr.switchModel('no-id', 'sonnet')).rejects.toThrow('has no claude session ID');
    });

    // ── The guard checks the registry, not a frozen prefix list.
    //
    //    It was ['claude-','gemini-','gpt-','anthropic/','google/','openai/'],
    //    which rejects every model the registry has gained since — each of
    //    which `_createSession` can dispatch.
    it('accepts every model the registry actually knows', async () => {
      for (const model of ['grok-4.6', 'grok', 'composer-2', 'o3', 'o4-mini', 'codex-mini-latest']) {
        const name = `switch-${model}`;
        await mgr.startSession({ name, cwd: '/tmp' });
        lastMock().setBusy(false);
        await expect(mgr.switchModel(name, model)).resolves.toBeDefined();
        await mgr.stopSession(name); // the fixture caps concurrent sessions at 5
      }
    });

    it('still accepts a provider-qualified string, which the error message offers', async () => {
      await mgr.startSession({ name: 'switch-qualified', cwd: '/tmp' });
      lastMock().setBusy(false);
      await expect(mgr.switchModel('switch-qualified', 'someprovider/some-model')).resolves.toBeDefined();
    });

    it('rejects unknown model that does not match known patterns', async () => {
      await mgr.startSession({ name: 'bad-model', cwd: '/tmp' });
      lastMock().setBusy(false);

      await expect(mgr.switchModel('bad-model', 'totally-unknown')).rejects.toThrow("Unknown model 'totally-unknown'");
    });

    it('successfully switches model for a valid known-pattern model', async () => {
      await mgr.startSession({ name: 'switch-ok', cwd: '/tmp' });
      lastMock().setBusy(false);

      const info = await mgr.switchModel('switch-ok', 'sonnet');
      expect(info.name).toBe('switch-ok');
      // The session should have been recreated
      expect(mockSessions.length).toBe(2); // original + new
    });

    // A codex-app session's `sessionId` is our own label. `thread/resume` needs
    // the app-server's thread id; handed the label it failed and the session
    // quietly opened a brand-new thread.
    it('uses the codex-app thread id, not the session label, when switching models', async () => {
      await mgr.startSession({ name: 'cxapp-switch', cwd: '/tmp', engine: 'codex-app', model: 'gpt-6.1-sol' });
      const mock = lastMock() as MockSession & { codexThreadId?: string };
      mock.codexThreadId = '019c6dcb-93ad-7dc1-b531-418d213b8761';
      mock.setBusy(false);

      await mgr.sendMessage('cxapp-switch', 'hello');
      await mgr.switchModel('cxapp-switch', 'gpt-6-luna');

      expect(createdConfigs[1].resumeSessionId).toBe('019c6dcb-93ad-7dc1-b531-418d213b8761');
    });
  });

  // ─── updateTools ────────────────────────────────────────────────────

  describe('updateTools', () => {
    it('rejects when session is busy', async () => {
      await mgr.startSession({ name: 'busy-tools', cwd: '/tmp' });
      lastMock().setBusy(true);

      await expect(mgr.updateTools('busy-tools', { allowedTools: ['Read'] })).rejects.toThrow(
        'currently processing a message',
      );
    });

    it('rejects when no session ID', async () => {
      await mgr.startSession({ name: 'no-id-tools', cwd: '/tmp' });
      const mock = lastMock();
      mock.setBusy(false);
      mock.sessionId = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any).sessions.get('no-id-tools').claudeSessionId = undefined;

      await expect(mgr.updateTools('no-id-tools', { allowedTools: ['Read'] })).rejects.toThrow(
        'has no claude session ID',
      );
    });

    it('restarts session with new tools when merge is false', async () => {
      await mgr.startSession({
        name: 'tools-replace',
        cwd: '/tmp',
        allowedTools: ['Read', 'Write'],
      });
      lastMock().setBusy(false);

      await mgr.updateTools('tools-replace', { allowedTools: ['Bash'] });
      // A new session should have been created
      expect(mockSessions.length).toBe(2);
    });

    it('merges tools when merge is true', async () => {
      await mgr.startSession({
        name: 'tools-merge',
        cwd: '/tmp',
        allowedTools: ['Read'],
      });
      lastMock().setBusy(false);

      const info = await mgr.updateTools('tools-merge', {
        allowedTools: ['Write'],
        merge: true,
      });
      expect(info.name).toBe('tools-merge');
    });

  });

  // ─── Autoloop role configuration ───────────────────────────────────

  // ─── Persisted Sessions ─────────────────────────────────────────────

  describe('persisted sessions', () => {
    it('listPersistedSessions returns persisted entries', async () => {
      await mgr.startSession({ name: 'persist-test', cwd: '/tmp' });

      // After starting, the session should be persisted (since mock has sessionId)
      const persisted = mgr.listPersistedSessions();
      expect(persisted.length).toBeGreaterThanOrEqual(1);
      const entry = persisted.find((p) => p.name === 'persist-test');
      expect(entry).toBeDefined();
      expect(entry!.claudeSessionId).toBeDefined();
    });

    it('stopSession removes from persisted sessions', async () => {
      await mgr.startSession({ name: 'persist-remove', cwd: '/tmp' });
      expect(mgr.listPersistedSessions().find((p) => p.name === 'persist-remove')).toBeDefined();

      await mgr.stopSession('persist-remove');
      expect(mgr.listPersistedSessions().find((p) => p.name === 'persist-remove')).toBeUndefined();
    });

    it('persists and restores sandboxMode for non-Claude sessions', async () => {
      await mgr.startSession({
        name: 'readonly-persist',
        cwd: '/tmp',
        engine: 'cursor',
        sandboxMode: 'read-only',
      });
      await mgr.stopSession('readonly-persist', { keepPersisted: true });
      await mgr.startSession({ name: 'readonly-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({
        engine: 'cursor',
        sandboxMode: 'read-only',
      });
    });

    // A long-lived session resumed by name after a restart keeps its compaction
    // threshold; without it the setting silently lapsed on the first restart.
    it('persists and restores autoCompactPercent', async () => {
      await mgr.startSession({ name: 'ac-persist', cwd: '/tmp', engine: 'cursor', autoCompactPercent: 85 });
      await mgr.stopSession('ac-persist', { keepPersisted: true });
      await mgr.startSession({ name: 'ac-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({ engine: 'cursor', autoCompactPercent: 85 });
    });

    it('persists and restores chrome', async () => {
      await mgr.startSession({ name: 'chrome-persist', cwd: '/tmp', engine: 'cursor', chrome: true });
      await mgr.stopSession('chrome-persist', { keepPersisted: true });
      await mgr.startSession({ name: 'chrome-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({ engine: 'cursor', chrome: true });
    });

  });

  // ─── Council ────────────────────────────────────────────────────────

  // ─── Input Validation ─────────────────────────────────────────────────

  describe('input validation', () => {

    it('getVersion returns a version string', () => {
      const version = mgr.getVersion();
      expect(typeof version).toBe('string');
      expect(version.length).toBeGreaterThan(0);
    });
  });

});
