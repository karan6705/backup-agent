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
 */

import * as os from 'node:os';
import { globMatches, ToolAction, uuidv7, type GrantScope, type StoredEvent, type Taint } from '@agent-rooms/protocol';
import { COORDINATOR } from '../coordinator/actor.js';
import type { Logger } from '../logger.js';
import type { EventStore } from '../store/event-store.js';
import type { LeaseManager } from '../worktrees/leases.js';
import type { ApprovalService } from './approvals.js';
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
  trust: Trust;
  sandbox: { kind: 'none' } | { kind: 'codex-workspace-write'; writableRoots: string[]; networkAccess: boolean };
}

/**
 * The vendor sandbox counts as on only for a Codex session the daemon
 * launched with workspace-write confined to exactly this worktree and no
 * network.
 */
export function sandboxActive(launch: SessionLaunch): boolean {
  const s = launch.sandbox;
  return (
    launch.engine === 'codex' &&
    s.kind === 'codex-workspace-write' &&
    s.writableRoots.length === 1 &&
    s.writableRoots[0] === launch.worktree &&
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
}

const MAX_TEXT = 32_768;
const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 3)}...` : s);

export class PolicyEngine {
  private readonly sessions = new Map<string, SessionLaunch>();

  constructor(private readonly deps: PolicyEngineDeps) {}

  /** Called by the daemon when it launches an agent. Returns the session id its requests carry. */
  registerSession(launch: SessionLaunch): string {
    const id = uuidv7();
    this.sessions.set(id, { ...launch, sandbox: structuredClone(launch.sandbox) });
    return id;
  }

  endSession(id: string): void {
    this.sessions.delete(id);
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
      const outcome: Outcome = grant ? 'allow' : evaluation.outcome;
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

      const answer = await this.deps.approvals.request({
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
        causalChain: [decision.id],
      });
      return answer.granted ? { requestId, outcome: 'allow', scope: answer.scope } : deny(answer.reason);
    } catch (err) {
      this.deps.logger?.error('policy engine failed; denying', { requestId, error: (err as Error).message });
      return deny(`policy engine failed: ${(err as Error).message}`);
    }
  }

  /** The tool request's causal chain as events, oldest first, then the request itself. */
  private chainOf(toolRequest: StoredEvent): StoredEvent[] {
    const chain = toolRequest.causal_chain.map((id) => this.deps.store.event(id)).filter((e): e is StoredEvent => e !== undefined);
    return [...chain, toolRequest];
  }
}
