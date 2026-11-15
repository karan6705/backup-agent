/**
 * Human approvals. A request waits at most 15 minutes; no answer, a late
 * answer, or a wrong typed confirmation is a deny. Every step is an event:
 * `requested` and `expired` from the coordinator, `granted` or `denied` from
 * the human.
 */

import { randomInt } from 'node:crypto';
import type { CardSubject, GrantScope, StoredEvent } from '@agent-rooms/protocol';
import { COORDINATOR } from '../coordinator/actor.js';
import type { EventStore } from '../store/event-store.js';

export const APPROVAL_TTL_MS = 15 * 60_000;

/** What a human sees before deciding. Agent-authored parts must be rendered as untrusted. */
export interface ApprovalCard {
  requestId: string;
  roomId: string;
  agent: string;
  category: string;
  ruleId: string;
  reason: string;
  /** The command or action, as the agent asked for it. Untrusted. */
  action: string;
  cwd: string;
  /** Present for a typed confirmation: the human must type `CONFIRM <code>`. */
  typedCode?: string;
  scope: GrantScope;
  expiresAt: string;
  /** Facts the daemon established itself (exact package, registry, scripts), one per line. */
  details?: string[];
  /** The events that led here, oldest first, ending with the tool request. */
  chain: StoredEvent[];
  remote: boolean;
  /** A coordinator step the app shows its own way (M8: a merge with its review, an apply, an undo). */
  subject?: CardSubject;
}

export interface ApprovalAnswer {
  granted: boolean;
  /** What the human typed, for a typed confirmation. */
  typed?: string;
  approver: { kind: 'cli' | 'desktop' | 'device'; id: string };
}

/** Shows a card and resolves with the human's answer. Aborted when the request expires. */
export type ApprovalPrompt = (card: ApprovalCard, signal: AbortSignal) => Promise<ApprovalAnswer>;

/** Something the owner should know that needs no answer: a summary or an alarm. */
export interface Notice {
  roomId: string;
  /** The agent it concerns. */
  agent: string;
  title: string;
  body: string;
}

export type Notifier = (notice: Notice) => void;

export interface ApprovalOutcome {
  granted: boolean;
  scope: GrantScope;
  /** The `granted` event, when granted. */
  eventId?: string;
  reason: string;
  /** Nobody answered in time (or the daemon stopped first). */
  expired?: boolean;
}

interface Pending {
  card: ApprovalCard;
  expiresMs: number;
  timer: ReturnType<typeof setTimeout>;
  abort: AbortController;
  resolve: (outcome: ApprovalOutcome) => void;
}

/** Letters and digits that cannot be confused with each other. */
const CODE_ALPHABET = 'ACDEFHJKMNPRTUVWXY34679';

export class ApprovalService {
  private readonly now: () => Date;
  private readonly ttlMs: number;
  private readonly pending = new Map<string, Pending>();
  private prompt: ApprovalPrompt | undefined;
  private notifier: Notifier | undefined;

  constructor(
    private readonly store: EventStore,
    options: { now?: () => Date; ttlMs?: number; prompt?: ApprovalPrompt; notifier?: Notifier } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? APPROVAL_TTL_MS;
    this.prompt = options.prompt;
    this.notifier = options.notifier;
  }

  setNotifier(notifier: Notifier | undefined): void {
    this.notifier = notifier;
  }

  /**
   * Tell the owner something that needs no answer. Recorded as a system
   * message to the owner (so it survives a restart and reaches every
   * screen), then shown by the notifier.
   */
  /** Record a notice in the room and pass it on. `record: false` when the caller's own event already records it (one notice, not two). */
  notify(notice: Notice, options: { record?: boolean } = {}): void {
    if (options.record !== false) this.store.append({
      room_id: notice.roomId,
      type: 'message',
      ...COORDINATOR,
      causal_chain: [],
      payload: { kind: 'system', from: 'coordinator', to: 'owner', body: `${notice.title}: ${notice.body}`.slice(0, 8_000) },
    });
    try {
      this.notifier?.(notice);
    } catch {
      // A broken notifier must not break the caller; the message is recorded.
    }
  }

  /** Where cards go. Without one, requests wait for answer() until they expire. */
  setPrompt(prompt: ApprovalPrompt | undefined): void {
    this.prompt = prompt;
  }

  request(input: Omit<ApprovalCard, 'typedCode' | 'expiresAt'> & { typed: boolean; causalChain: string[] }): Promise<ApprovalOutcome> {
    const { typed, causalChain, ...rest } = input;
    const expiresMs = this.now().getTime() + this.ttlMs;
    const card: ApprovalCard = {
      ...rest,
      expiresAt: new Date(expiresMs).toISOString(),
      ...(typed ? { typedCode: Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('') } : {}),
    };
    this.store.append({
      room_id: card.roomId,
      type: 'approval',
      ...COORDINATOR,
      causal_chain: causalChain,
      payload: { action: 'requested', request_id: card.requestId, expires_at: card.expiresAt, scope: card.scope },
    });
    return new Promise<ApprovalOutcome>((resolve) => {
      const abort = new AbortController();
      const timer = setTimeout(() => this.expire(card.requestId), this.ttlMs);
      timer.unref?.();
      this.pending.set(card.requestId, { card, expiresMs, timer, abort, resolve });
      this.prompt?.(card, abort.signal).then(
        (answer) => this.answer(card.requestId, answer),
        () => this.answer(card.requestId, { granted: false, approver: { kind: 'cli', id: 'prompt-error' } }),
      );
    });
  }

  /** Shutdown: every card still waiting expires now (recorded), so nothing waits on an answer that cannot come. */
  expireAllPending(): number {
    const ids = [...this.pending.keys()];
    for (const id of ids) this.expire(id);
    return ids.length;
  }

  /** Cards waiting for an answer. */
  waiting(): ApprovalCard[] {
    return [...this.pending.values()].map((p) => p.card);
  }

  /**
   * Record a human's answer. Returns false when the request is not waiting
   * (already answered or expired). An answer at or after the expiry is an
   * expiry, and a typed confirmation must match exactly.
   */
  answer(requestId: string, answer: ApprovalAnswer): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    if (this.now().getTime() >= p.expiresMs) {
      this.expire(requestId);
      return false;
    }
    const typedOk = p.card.typedCode === undefined || answer.typed?.trim() === `CONFIRM ${p.card.typedCode}`;
    const granted = answer.granted && typedOk;
    const event = this.store.append({
      room_id: p.card.roomId,
      type: 'approval',
      origin: 'owner',
      actor: { kind: 'human', id: 'owner' },
      causal_chain: [],
      payload: {
        action: granted ? 'granted' : 'denied',
        request_id: requestId,
        expires_at: p.card.expiresAt,
        scope: p.card.scope,
        approver: answer.approver,
        ...(p.card.typedCode !== undefined ? { typed_confirm: granted } : {}),
      },
    }).event;
    const reason = granted ? 'approved' : answer.granted && !typedOk ? 'typed confirmation did not match' : 'denied by the human';
    this.settle(requestId, { granted, scope: p.card.scope, reason, ...(granted ? { eventId: event.id } : {}) });
    return true;
  }

  /**
   * Startup: approvals left waiting by a previous run can never be answered,
   * so they expire now. Returns how many.
   */
  expireAbandoned(): number {
    const rows = this.store.read.awaitingApprovals().filter((r) => !this.pending.has(r.requestId));
    // A decision to ask whose request was never written (a crash in between) expires as of now.
    const now = this.now().toISOString();
    this.store.transaction(() => {
      for (const row of rows) {
        this.store.append({
          room_id: row.roomId,
          type: 'approval',
          ...COORDINATOR,
          causal_chain: [],
          payload: {
            action: 'expired',
            request_id: row.requestId,
            expires_at: row.expiresAt ?? now,
            scope: row.scope === 'room' ? 'room' : 'once',
          },
        });
      }
    });
    return rows.length;
  }

  private expire(requestId: string): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.store.append({
      room_id: p.card.roomId,
      type: 'approval',
      ...COORDINATOR,
      causal_chain: [],
      payload: { action: 'expired', request_id: requestId, expires_at: p.card.expiresAt, scope: p.card.scope },
    });
    this.settle(requestId, { granted: false, scope: p.card.scope, reason: 'no answer within 15 minutes', expired: true });
  }

  private settle(requestId: string, outcome: ApprovalOutcome): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    p.abort.abort();
    p.resolve(outcome);
  }
}
