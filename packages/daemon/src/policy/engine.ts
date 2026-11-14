/**
 * The policy engine (rule 4, default deny).
 *
 * - Fails closed. No matching rule means ask; an invalid rules file, an
 *   error, or an action that cannot be read means deny or ask, never allow.
 * - The most restrictive matching rule wins: deny > ask_typed > ask > allow.
 * - Built-in guards (`forbidden` actions) deny whatever the rules say.
 * - A remote origin anywhere in the causal chain follows the matrix's
 *   "caused by a remote user's message" row: an automatic allow becomes an
 *   ask, anything stricter stays as it is, and such an action never uses or
 *   earns a room grant.
 * - A room grant covers exactly the normalized action that was approved,
 *   by its key.
 * - Every request and decision is an event; asks go to the approval service,
 *   which denies after 15 minutes.
 * - At most APPROVAL_RATE.max new approval cards per session per minute;
 *   beyond that an ask is denied without asking. A repeat of an action that
 *   is already waiting on a card waits on that same card.
 */

import * as os from 'node:os';
import { globMatches, ToolAction, uuidv7, type GrantScope, type StoredEvent, type Taint } from '@agent-rooms/protocol';
import { COORDINATOR } from '../coordinator/actor.js';
import type { Logger } from '../logger.js';
import type { EventStore } from '../store/event-store.js';
import type { LeaseManager } from '../worktrees/leases.js';
import type { ApprovalOutcome, ApprovalService } from './approvals.js';

/** New approval cards one agent session may raise in a window. */
export const APPROVAL_RATE = { max: 10, windowMs: 60_000 };
import { normalize, type ActionInput, type NormalizedAction, type PolicyContext } from './normalize.js';
import { OUTCOMES, type LoadedPolicy, type Outcome, type Rule, type Trust } from './rules.js';

export interface Evaluation {
  outcome: Outcome;
  ruleId: string;
  reason: string;
  /** An approval of this action may be granted for the whole room. */
  roomGrantable: boolean;
}

const rank = (o: Outcome) => OUTCOMES.indexOf(o);

function matches(rule: Rule, action: NormalizedAction): boolean {
  const when = rule.when;
  if (when.category !== action.category) return false;
  if (when.argv_prefix) {
    const prefix = when.argv_prefix;
    const hit = (action.commands ?? []).some(
      (words) => prefix.length <= words.length && prefix.every((p, i) => (i === 0 ? words[0]!.split('/').at(-1) === p : words[i] === p)),
    );
    if (!hit) return false;
  }
  if (when.path && (action.relative === undefined || !globMatches(when.path, action.relative))) return false;
  if (when.host && action.host !== when.host) return false;
  return true;
}

/** Decide one normalized action. Pure: no events, no I/O. */
export function evaluate(loaded: LoadedPolicy, action: NormalizedAction, trust: Trust, taint: Taint): Evaluation {
  if (!loaded.ok) {
    return { outcome: 'deny', ruleId: 'policy-file-invalid', reason: `the rules file is invalid, so everything is denied: ${loaded.error}`, roomGrantable: false };
  }
  if (action.category === 'forbidden') {
    return { outcome: 'deny', ruleId: action.guard ?? 'forbidden', reason: action.reason, roomGrantable: false };
  }
  const hits = loaded.policy.rules.filter((r) => matches(r, action));
  let result: Evaluation;
  if (hits.length === 0) {
    result = { outcome: 'ask', ruleId: 'no-rule', reason: `no rule covers ${action.category}; unknown means ask`, roomGrantable: false };
  } else {
    const winner = hits.reduce((a, b) => (rank(b.decide[trust]) > rank(a.decide[trust]) ? b : a));
    const outcome = winner.decide[trust];
    result = {
      outcome,
      ruleId: winner.id,
      reason: action.reason,
      roomGrantable: outcome === 'ask' && hits.every((r) => r.room_grant?.includes(trust) === true),
    };
  }
  if (taint === 'remote') {
    result = {
      outcome: result.outcome === 'allow' ? 'ask' : result.outcome,
      ruleId: result.ruleId,
      reason: `${result.reason} (a remote origin is in the causal chain: never automatic, no room grant)`,
      roomGrantable: false,
    };
  }
  return result;
}

/** What chat mode (a read-only session) refuses outright: changes and installs. */
const READ_ONLY_REFUSED: ReadonlySet<string> = new Set(['write_in_lease', 'write_outside_lease', 'package_install']);

/**
 * Chat mode turns every change into a denial with its own guard, so the
 * timeline says why. Symlinks count as changes; Claude's ExitPlanMode is
 * refused too (chat answers in text and never leaves plan mode).
 */
export function readOnlyGuard(action: NormalizedAction, input: unknown): NormalizedAction {
  const kind = (input as { kind?: unknown } | null)?.kind;
  const tool = (input as { tool?: unknown } | null)?.tool;
  const change =
    READ_ONLY_REFUSED.has(action.category) ||
    kind === 'file_write' ||
    kind === 'symlink' ||
    kind === 'package_install' ||
    (kind === 'other_tool' && tool === 'ExitPlanMode');
  if (!change || action.category === 'forbidden') return action;
  return {
    ...action,
    category: 'forbidden',
    guard: 'chat-read-only',
    reason: 'chat mode is read-only: no file changes or installs until the owner approves a plan',
  };
}

/**
 * How the daemon launched an agent's session. Only the daemon registers
 * this, from its own launch config, before the agent runs; nothing an agent
 * or a vendor reports changes it. In particular, whether the vendor sandbox
 * is on is derived here, never taken from a request.
 */
export interface SessionLaunch {
  roomId: string;
  agent: string;
  taskId?: string;
  engine: 'claude' | 'codex' | 'acp';
  /** Real path of the agent's worktree. */
  worktree: string;
  /** The session's own temp folder, created and removed by the daemon. */
  tempDir?: string;
  trust: Trust;
  /**
   * Chat mode: the agent may read and ask, never change anything. File
   * writes (anywhere), symlinks and package installs are denied without a
   * card; everything else goes through the rules as usual.
   */
  readOnly?: boolean;
  sandbox:
    | { kind: 'none' }
    | { kind: 'codex-workspace-write'; writableRoots: string[]; networkAccess: boolean }
    /** Claude Code's bash sandbox, launched with claudeSandboxSettings (adapters/claude/launch.ts). */
    | { kind: 'claude-bash-sandbox'; writableRoots: string[]; networkAccess: boolean }
    /**
     * Our Seatbelt profile around an ACP agent (adapters/acp/seatbelt.ts). Network
     * stays on (the agent needs its model API), so it never counts as confined.
     */
    | { kind: 'agent-rooms-seatbelt'; writableRoots: string[]; networkAccess: true };
}

/**
 * The vendor sandbox counts as on only when the daemon launched it confined
 * to exactly this worktree with no network: Codex workspace-write, or Claude
 * Code's bash sandbox, each on its own engine.
 */
export function sandboxActive(launch: SessionLaunch): boolean {
  const s = launch.sandbox;
  if (s.kind === 'none') return false;
  const engineMatches =
    (s.kind === 'codex-workspace-write' && launch.engine === 'codex') ||
    (s.kind === 'claude-bash-sandbox' && launch.engine === 'claude');
  // Writable: the worktree, plus at most the session's own temp folder.
  const allowed = new Set([launch.worktree, ...(launch.tempDir ? [launch.tempDir] : [])]);
  return (
    engineMatches &&
    s.writableRoots.includes(launch.worktree) &&
    s.writableRoots.every((r) => allowed.has(r)) &&
    new Set(s.writableRoots).size === s.writableRoots.length &&
    !s.networkAccess
  );
}

export interface AuthorizeRequest {
  /** The id registerSession() returned when the daemon launched the agent. */
  session: string;
  origin: 'own_agent' | 'remote_agent';
  causalChain: string[];
  action: ActionInput;
  /** The vendor's tool name, its id for this call, and its raw payload (kept for audit, never parsed back). */
  vendor: { tool: string; ref: string; raw?: unknown };
  /** Facts the daemon itself established (never agent text), shown on the approval card. */
  details?: string[];
}

export type AuthorizeResult = { requestId: string } & (
  | { outcome: 'allow'; scope: GrantScope }
  | { outcome: 'deny'; reason: string }
);

export interface PolicyEngineDeps {
  store: EventStore;
  leases: LeaseManager;
  approvals: ApprovalService;
  policy: LoadedPolicy;
  home?: string;
  /** Folders no agent may touch, such as the daemon's data folder. */
  protectedDirs?: string[];
  logger?: Logger;
  now?: () => Date;
}

const MAX_TEXT = 32_768;
const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 3)}...` : s);

export class PolicyEngine {
  private readonly sessions = new Map<string, SessionLaunch>();
  /** When each session's recent approval cards were raised. */
  private readonly cardTimes = new Map<string, number[]>();
  /** Requests the rate limit dropped, per session, until the summary goes out. */
  private readonly dropped = new Map<string, { count: number; timer: ReturnType<typeof setTimeout>; launch: SessionLaunch }>();
  /** Cards still waiting, by session and action key: a repeat waits on the same card. */
  private readonly waiting = new Map<string, { requestId: string; outcome: Promise<ApprovalOutcome> }>();

  constructor(private readonly deps: PolicyEngineDeps) {}

  /** Called by the daemon when it launches an agent. Returns the session id its requests carry. */
  registerSession(launch: SessionLaunch): string {
    const id = uuidv7();
    this.sessions.set(id, { ...launch, sandbox: structuredClone(launch.sandbox) });
    return id;
  }

  endSession(id: string): void {
    this.flushDropped(id);
    this.sessions.delete(id);
    this.cardTimes.delete(id);
  }

  get policy(): LoadedPolicy {
    return this.deps.policy;
  }

  /**
   * Decide a tool call, asking a human when the rules say so. Resolves to
   * allow or deny and never rejects: any failure on the way is a deny.
   */
  async authorize(req: AuthorizeRequest): Promise<AuthorizeResult> {
    const requestId = uuidv7();
    const deny = (reason: string): AuthorizeResult => ({ requestId, outcome: 'deny', reason });
    try {
      const { store, leases } = this.deps;
      const launch = this.sessions.get(req.session);
      if (!launch) return deny('unknown session: only agents the daemon launched can ask');
      const ctx: PolicyContext = {
        roomId: launch.roomId,
        agent: launch.agent,
        ...(launch.taskId !== undefined ? { taskId: launch.taskId } : {}),
        engine: launch.engine,
        worktree: launch.worktree,
        trust: launch.trust,
        sandboxed: sandboxActive(launch),
        origin: req.origin,
        causalChain: req.causalChain,
      };
      let action: NormalizedAction;
      try {
        if (!this.deps.policy.ok) throw new Error('the rules file is invalid');
        // The action came from an adapter, translated from agent output: check its shape first.
        action = normalize(ToolAction.parse(req.action), ctx, {
          policy: this.deps.policy.policy,
          leases,
          home: this.deps.home ?? os.homedir(),
          protectedDirs: this.deps.protectedDirs ?? [],
        });
      } catch (err) {
        action = {
          category: 'forbidden',
          guard: this.deps.policy.ok ? 'unreadable-action' : 'policy-file-invalid',
          reason: `the action could not be read: ${(err as Error).message}`,
          actionClass: 'other',
          subject: {},
          key: '0'.repeat(64),
          display: JSON.stringify(req.action).slice(0, 512),
          cwd: ctx.worktree,
        };
      }
      if (launch.readOnly) action = readOnlyGuard(action, req.action);

      const toolRequest = store.append({
        room_id: ctx.roomId,
        type: 'tool_request',
        origin: ctx.origin,
        actor: { kind: 'agent', id: ctx.agent },
        causal_chain: ctx.causalChain,
        payload: {
          request_id: requestId,
          agent: ctx.agent,
          engine: ctx.engine,
          vendor_ref: req.vendor.ref.slice(0, 256) || '-',
          action_class: action.actionClass,
          tool: req.vendor.tool.slice(0, 256) || '-',
          ...(action.commands && action.commands.length === 1 ? { argv: action.commands[0]!.slice(0, 256).map((w) => w.slice(0, 4096)) } : {}),
          display: clip(action.display),
          cwd: action.cwd,
          ...(action.paths ? { paths: action.paths } : {}),
          raw_truncated: clip(JSON.stringify(req.vendor.raw ?? null) ?? 'null'),
        },
      }).event;

      const evaluation = evaluate(this.deps.policy, action, ctx.trust, toolRequest.taint);
      const grant = evaluation.roomGrantable ? store.read.roomGrant(ctx.roomId, action.key) : undefined;
      let outcome: Outcome = grant ? 'allow' : evaluation.outcome;

      // Asks: share a card already waiting for this exact action, else respect the rate limit.
      const asking = outcome === 'ask' || outcome === 'ask_typed';
      const waitKey = `${req.session}\u0000${action.key}\u0000${outcome}`;
      const same = asking ? this.waiting.get(waitKey) : undefined;
      if (asking && !same && !this.takeCardSlot(req.session)) {
        this.noteDropped(req.session, launch);
        outcome = 'deny';
        evaluation.ruleId = 'approval-rate-limit';
        evaluation.reason = `more than ${APPROVAL_RATE.max} approval requests in a minute from this agent; denied without asking`;
      } else if (same) {
        evaluation.reason = `${evaluation.reason}; same as request ${same.requestId}, which is waiting for an answer`;
      }
      const decision = store.append({
        room_id: ctx.roomId,
        type: 'decision',
        ...COORDINATOR,
        causal_chain: [toolRequest.id],
        payload: {
          request_id: requestId,
          outcome,
          rule_id: evaluation.ruleId,
          reason: (grant ? `${evaluation.reason}; approved earlier for this room` : evaluation.reason).slice(0, 1024),
          trust: ctx.trust,
          taint: toolRequest.taint,
          action_key: action.key,
          ...(outcome === 'allow' ? { scope: grant ? 'room' : 'once' } : {}),
          ...(grant?.grantedEventId ? { grant_id: grant.grantedEventId } : {}),
        },
      }).event;

      if (outcome === 'allow') return { requestId, outcome: 'allow', scope: grant ? 'room' : 'once' };
      if (outcome === 'deny') return deny(evaluation.reason);
      if (same) {
        const shared = await same.outcome;
        return shared.granted ? { requestId, outcome: 'allow', scope: shared.scope } : deny(shared.reason);
      }

      const pending = this.deps.approvals.request({
        requestId,
        roomId: ctx.roomId,
        agent: ctx.agent,
        category: action.category,
        ruleId: evaluation.ruleId,
        reason: evaluation.reason,
        action: action.display,
        cwd: action.cwd,
        scope: evaluation.roomGrantable ? 'room' : 'once',
        chain: this.chainOf(toolRequest),
        remote: toolRequest.taint === 'remote',
        typed: outcome === 'ask_typed',
        ...(req.details ? { details: req.details.slice(0, 32) } : {}),
        causalChain: [decision.id],
      });
      this.waiting.set(waitKey, { requestId, outcome: pending });
      let answer: ApprovalOutcome;
      try {
        answer = await pending;
      } finally {
        this.waiting.delete(waitKey);
      }
      return answer.granted ? { requestId, outcome: 'allow', scope: answer.scope } : deny(answer.reason);
    } catch (err) {
      this.deps.logger?.error('policy engine failed; denying', { requestId, error: (err as Error).message });
      return deny(`policy engine failed: ${(err as Error).message}`);
    }
  }

  /**
   * Count a request the rate limit dropped. The first drop of a burst starts
   * a timer for when the window has room again; then one summary card tells
   * the owner how many were dropped.
   */
  private noteDropped(session: string, launch: SessionLaunch): void {
    const existing = this.dropped.get(session);
    if (existing) {
      existing.count++;
      return;
    }
    const now = (this.deps.now ?? (() => new Date()))().getTime();
    const oldest = (this.cardTimes.get(session) ?? [now])[0] ?? now;
    const timer = setTimeout(() => this.flushDropped(session), Math.max(0, oldest + APPROVAL_RATE.windowMs - now));
    timer.unref?.();
    this.dropped.set(session, { count: 1, timer, launch });
  }

  private flushDropped(session: string): void {
    const d = this.dropped.get(session);
    if (!d) return;
    this.dropped.delete(session);
    clearTimeout(d.timer);
    this.deps.approvals.notify({
      roomId: d.launch.roomId,
      agent: d.launch.agent,
      title: 'Approval requests dropped',
      body:
        `${d.launch.agent} asked for more than ${APPROVAL_RATE.max} approvals in a minute. ` +
        `${d.count} ${d.count === 1 ? 'request was' : 'requests were'} denied without asking you. ` +
        'Each one is in the event log as a denied decision (rule approval-rate-limit).',
    });
  }

  /** Count one new card against the session's rate; false when the window is full. */
  private takeCardSlot(session: string): boolean {
    const now = (this.deps.now ?? (() => new Date()))().getTime();
    const recent = (this.cardTimes.get(session) ?? []).filter((t) => now - t < APPROVAL_RATE.windowMs);
    if (recent.length >= APPROVAL_RATE.max) {
      this.cardTimes.set(session, recent);
      return false;
    }
    recent.push(now);
    this.cardTimes.set(session, recent);
    return true;
  }

  /** The tool request's causal chain as events, oldest first, then the request itself. */
  private chainOf(toolRequest: StoredEvent): StoredEvent[] {
    const chain = toolRequest.causal_chain.map((id) => this.deps.store.event(id)).filter((e): e is StoredEvent => e !== undefined);
    return [...chain, toolRequest];
  }
}
