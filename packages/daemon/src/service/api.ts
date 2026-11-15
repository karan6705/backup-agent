/**
 * The daemon's API (protocol/src/api.ts) served over any transport: parse,
 * dispatch to the existing services, answer. A message that does not parse
 * is refused with an error, never guessed at; a handler that throws answers
 * `failed` with a short, scrubbed message.
 *
 * The stream: every committed event, every new approval card, every notice.
 * Cards come from the UI prompt (./ui-prompt.ts); answers come back as
 * `approval.answer` and go to ApprovalService.answer, which still checks the
 * typed confirmation and the expiry.
 */

import {
  API_VERSION,
  ApiRequest,
  RoomSettings,
  uuidv7,
  type AgentStatus,
  type ApiErrorCode,
  type ApiParams,
  type ApiResponse,
  type ApiStream,
  type ApprovalCardWire,
  type BudgetRow,
  type PlanWire,
  type RoomAgent,
  type RoomSummary,
  type StatusResult,
  type TimelinePage,
} from '@agent-rooms/protocol';
import type { Daemon } from '../daemon.js';
import type { ApprovalCard, Notice } from '../policy/approvals.js';
import { disabledReason } from '../features.js';
import { scrubText } from '../security/scrub.js';
import type { ChatService } from '../chat/chat-service.js';
import type { Readiness } from '../chat/start.js';
import { profileOf } from '../chat/settings.js';
import { decidePlan, roomPlans } from '../coordinator/plan.js';
import type { Dispatcher } from '../coordinator/dispatcher.js';
import type { Integrator } from '../coordinator/integrator.js';
import { ApplyRefused } from '../worktrees/apply.js';
import { INTEGRATOR } from '../worktrees/manager.js';
import { roomTasks } from '../coordinator/task-view.js';

export interface DaemonApiOptions {
  version: string;
  build: StatusResult['build'];
  /** The staged build's stamp (see host.ts daemonStamp). */
  stamp?: string;
  /** Runs approved plans (M7). Absent in tests that only check the API surface. */
  dispatcher?: Dispatcher;
  /** Merges finished tasks and applies the room's work to the owner's branches (M8). */
  integrator?: Integrator;
  /** Whether the egress proxy enforces agent network (false until M1). */
  egressEnforced: () => boolean;
  agentStatus: () => Promise<AgentStatus[]>;
  /** Chat mode. Without it, owner messages only go through the board. */
  chat?: ChatService;
  /** Whether a vendor can start now (chat/start.ts chatReadiness). */
  readiness?: (vendor: RoomAgent['vendor']) => Promise<Readiness>;
}

/** How long a readiness answer is reused (each check may run the vendor's status command). */
const READINESS_TTL_MS = 60_000;

class ApiFailure extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const METHODS = new Set(ApiRequest.options.map((o) => o.shape.method.value));

export function cardToWire(card: ApprovalCard): ApprovalCardWire {
  return {
    requestId: card.requestId,
    roomId: card.roomId,
    agent: card.agent,
    category: card.category,
    ruleId: card.ruleId,
    reason: card.reason,
    action: card.action,
    cwd: card.cwd,
    ...(card.typedCode ? { typedCode: card.typedCode } : {}),
    scope: card.scope,
    expiresAt: card.expiresAt,
    ...(card.details ? { details: card.details.slice(0, 32).map((d) => d.slice(0, 4_096)) } : {}),
    ...(card.subject ? { subject: card.subject } : {}),
    chain: card.chain.slice(-128),
    remote: card.remote,
  };
}

export class DaemonApi {
  private readonly listeners = new Set<(m: ApiStream) => void>();
  private readonly offAppend: () => void;
  private readonly offActivity: () => void;
  private readonly readinessCache = new Map<string, { at: number; value: Promise<Readiness> }>();

  constructor(
    private readonly daemon: Daemon,
    private readonly options: DaemonApiOptions,
  ) {
    this.offAppend = daemon.store.onAppend((event) => this.emit({ v: API_VERSION, stream: 'event', event }));
    const offChat = options.chat?.onActivity((activity) => this.emit({ v: API_VERSION, stream: 'activity', activity })) ?? (() => undefined);
    const offWork = options.dispatcher?.onActivity((activity) => this.emit({ v: API_VERSION, stream: 'activity', activity })) ?? (() => undefined);
    this.offActivity = () => {
      offChat();
      offWork();
    };
  }

  /** Stream messages to one listener. Returns an unsubscribe function. */
  subscribe(listener: (m: ApiStream) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stop streaming (before the daemon stops). */
  close(): void {
    this.offAppend();
    this.offActivity();
    this.listeners.clear();
  }

  emitCard(card: ApprovalCard): void {
    this.emit({ v: API_VERSION, stream: 'card', card: cardToWire(card) });
  }

  emitNotice(notice: Notice): void {
    this.emit({ v: API_VERSION, stream: 'notice', notice: { roomId: notice.roomId, agent: notice.agent, title: notice.title.slice(0, 200), body: notice.body.slice(0, 8_000) } });
  }

  private emit(m: ApiStream): void {
    for (const l of this.listeners) {
      try {
        l(m);
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  /** Answer one request. Never throws. */
  async handle(raw: unknown): Promise<ApiResponse> {
    const envelope = (raw && typeof raw === 'object' ? raw : {}) as { v?: unknown; id?: unknown; method?: unknown };
    const id = typeof envelope.id === 'number' && Number.isInteger(envelope.id) && envelope.id >= 0 ? envelope.id : 0;
    const fail = (code: ApiErrorCode, message: string): ApiResponse => ({ v: API_VERSION, id, ok: false, error: { code, message: scrubText(message).text.slice(0, 2_000) } });
    if (envelope.v !== API_VERSION) return fail('version', `this daemon speaks API version ${API_VERSION}`);
    if (typeof envelope.method !== 'string' || !METHODS.has(envelope.method as never)) return fail('unknown_method', `unknown method ${String(envelope.method).slice(0, 64)}`);
    const parsed = ApiRequest.safeParse(raw);
    if (!parsed.success) {
      return fail('invalid_request', parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(request)'}: ${i.message}`).join('; '));
    }
    try {
      const result = await this.dispatch(parsed.data);
      return { v: API_VERSION, id, ok: true, result };
    } catch (err) {
      return err instanceof ApiFailure ? fail(err.code, err.message) : fail('failed', (err as Error).message ?? String(err));
    }
  }

  private async dispatch(req: ApiRequest): Promise<unknown> {
    switch (req.method) {
      case 'status':
        return { version: this.options.version, build: this.options.build, egressEnforced: this.options.egressEnforced(), ...(this.options.stamp ? { stamp: this.options.stamp } : {}) } satisfies StatusResult;
      case 'rooms.list':
        return this.roomsList();
      case 'room.create':
        return this.roomCreate(req.params);
      case 'timeline.page':
        return this.timeline(req.params);
      case 'approvals.waiting':
        return this.daemon.approvals
          .waiting()
          .filter((c) => !req.params.roomId || c.roomId === req.params.roomId)
          .map(cardToWire);
      case 'approval.answer':
        return this.answer(req.params);
      case 'owner.message':
        return this.ownerMessage(req.params);
      case 'budgets':
        return this.daemon.store.read.budgets(req.params.roomId).map(
          (b): BudgetRow => ({ agent: b.agent, turns: b.turns, inputTokens: b.inputTokens, outputTokens: b.outputTokens, costUsd: b.costUsd }),
        );
      case 'agents.status':
        return this.options.agentStatus();
      case 'room.agents':
        return this.roomAgents(req.params.roomId);
      case 'chat.activity':
        return [...(this.options.chat?.activity(req.params.roomId) ?? []), ...(this.options.dispatcher?.activity(req.params.roomId) ?? [])];
      case 'chat.stop':
        this.needRoom(req.params.roomId);
        // Stop ends chat turns and every task in the room (running ones stopped and cleaned up, waiting ones cancelled).
        await Promise.all([this.options.chat?.stopRoom(req.params.roomId), this.options.dispatcher?.stopRoom(req.params.roomId)]);
        return { stopped: true };
      case 'plan.run':
        this.needRoom(req.params.roomId);
        try {
          return await this.dispatcherOrFail().runPlan(req.params.roomId, req.params.planId);
        } catch (err) {
          throw err instanceof ApiFailure ? err : new ApiFailure('refused', (err as Error).message);
        }
      case 'tasks':
        this.needRoom(req.params.roomId);
        return roomTasks(this.daemon.store, req.params.roomId);
      case 'task.retry':
        this.needRoom(req.params.roomId);
        try {
          await this.dispatcherOrFail().retry(req.params.roomId, req.params.taskId);
        } catch (err) {
          throw err instanceof ApiFailure ? err : new ApiFailure('refused', (err as Error).message);
        }
        return { retried: true };
      case 'patches':
        this.needRoom(req.params.roomId);
        return this.options.dispatcher?.patches.list(req.params.roomId) ?? [];
      case 'patch.delete':
        this.needRoom(req.params.roomId);
        if (!this.dispatcherOrFail().patches.delete(req.params.roomId, req.params.taskId)) throw new ApiFailure('not_found', 'no such patch');
        return { deleted: true };
      case 'merge.review':
        this.needRoom(req.params.roomId);
        return this.refusing(() => this.integratorOrFail().review(req.params.roomId, req.params.taskId));
      case 'merge.request':
        this.needRoom(req.params.roomId);
        await this.refusing(() => this.integratorOrFail().requestReview(req.params.roomId, req.params.taskId));
        return { requested: true };
      case 'apply.state':
        this.needRoom(req.params.roomId);
        return this.refusing(() => this.integratorOrFail().applyState(req.params.roomId));
      case 'apply.request': {
        this.needRoom(req.params.roomId);
        const plan = await this.refusing(() => this.integratorOrFail().requestApply(req.params.roomId, req.params.branch, req.params.create));
        return { requested: true, mode: plan.mode };
      }
      case 'apply.undo':
        this.needRoom(req.params.roomId);
        await this.refusing(() => this.integratorOrFail().requestUndo(req.params.roomId, req.params.applyId));
        return { requested: true };
      case 'room.settings':
        return this.roomSettings(req.params);
      case 'plan.start':
        return this.planStart(req.params);
      case 'plans':
        if (!this.daemon.store.rooms().some((r) => r.roomId === req.params.roomId)) throw new ApiFailure('not_found', 'no such room');
        return roomPlans(this.daemon.store, req.params.roomId).map(({ eventId: _e, ...p }): PlanWire => p);
      case 'plan.decide':
        return this.planDecide(req.params);
    }
  }

  private needRoom(roomId: string): void {
    if (!this.daemon.store.rooms().some((r) => r.roomId === roomId)) throw new ApiFailure('not_found', 'no such room');
  }

  private integratorOrFail(): Integrator {
    if (!this.options.integrator) throw new ApiFailure('refused', 'merging needs the integrator, which is off here');
    return this.options.integrator;
  }

  /** Run a step whose refusals (an apply that cannot be done cleanly, a task in the wrong state) answer `refused`. */
  private async refusing<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ApiFailure) throw err;
      throw new ApiFailure(err instanceof ApplyRefused ? 'refused' : 'failed', (err as Error).message);
    }
  }

  private dispatcherOrFail(): Dispatcher {
    if (!this.options.dispatcher) throw new ApiFailure('refused', 'tasks need the dispatcher, which is off here');
    return this.options.dispatcher;
  }

  private roomsList(): RoomSummary[] {
    return this.daemon.store.rooms().map(({ roomId, firstPin, lastSeq, settings }) => {
      const p = firstPin.type === 'repo' ? firstPin.payload : undefined;
      const planWaiting = roomPlans(this.daemon.store, roomId).some((x) => x.status === 'proposed');
      return { roomId, repo: p?.repo ?? '', ...(settings ? { room: settings } : {}), createdAt: firstPin.ts, lastSeq, ...(planWaiting ? { planWaiting } : {}) };
    });
  }

  private async roomCreate(params: ApiParams<'room.create'>): Promise<{ roomId: string; repo: string }> {
    const settings = RoomSettings.safeParse({ ...params.room, trust: 'own', owner: 'owner' });
    if (!settings.success) throw new ApiFailure('invalid_request', settings.error.issues[0]?.message ?? 'invalid room');
    if (!settings.data.agents.some((a) => a.agent === settings.data.planner)) throw new ApiFailure('invalid_request', 'the planner must be one of the room agents');
    const reserved = settings.data.agents.find((a) => a.agent === INTEGRATOR || a.agent === 'coordinator' || a.agent === 'owner');
    if (reserved) throw new ApiFailure('invalid_request', `"${reserved.agent}" is a name Agent Rooms uses itself; pick another name for this agent`);
    const off = settings.data.agents.find((a) => disabledReason(a.vendor));
    if (off) throw new ApiFailure('refused', `${off.vendor} cannot be added to a room. ${disabledReason(off.vendor)}`);
    const roomId = uuidv7();
    const repo = await this.daemon.worktrees.openRoom(roomId, params.repo, settings.data);
    return { roomId, repo };
  }

  private timeline(params: ApiParams<'timeline.page'>): TimelinePage {
    if (!this.daemon.store.rooms().some((r) => r.roomId === params.roomId)) throw new ApiFailure('not_found', 'no such room');
    const events = this.daemon.store.eventsPage(params.roomId, params.afterSeq, params.limit);
    return { events, nextSeq: events.at(-1)?.seq ?? params.afterSeq };
  }

  private answer(params: ApiParams<'approval.answer'>): { answered: true } {
    const ok = this.daemon.approvals.answer(params.requestId, {
      granted: params.granted,
      ...(params.typed !== undefined ? { typed: params.typed } : {}),
      approver: { kind: 'desktop', id: 'owner' },
    });
    if (!ok) throw new ApiFailure('not_found', 'that card is no longer waiting (answered or expired)');
    return { answered: true };
  }

  private ownerMessage(params: ApiParams<'owner.message'>): { messageId: string } {
    if (!this.daemon.store.rooms().some((r) => r.roomId === params.roomId)) throw new ApiFailure('not_found', 'no such room');
    if (!this.options.chat) return { messageId: this.daemon.board.ownerMessage(params.roomId, params.to, params.body).id };
    try {
      return {
        messageId: this.options.chat.message(params.roomId, params.to, params.body, {
          ...(params.mode ? { mode: params.mode } : {}),
          ...(params.rounds !== undefined ? { rounds: params.rounds } : {}),
        }).id,
      };
    } catch (err) {
      throw new ApiFailure('refused', (err as Error).message);
    }
  }

  private planStart(params: ApiParams<'plan.start'>): { messageId: string } {
    if (!this.daemon.store.rooms().some((r) => r.roomId === params.roomId)) throw new ApiFailure('not_found', 'no such room');
    if (!this.options.chat) throw new ApiFailure('refused', 'planning needs chat mode');
    try {
      return { messageId: this.options.chat.plan(params.roomId, params.goal).id };
    } catch (err) {
      throw new ApiFailure('refused', (err as Error).message);
    }
  }

  /** The owner's decision on a plan. A rejection with a note asks the planner for a revised version. */
  private planDecide(params: ApiParams<'plan.decide'>): { status: string } {
    let decided: ReturnType<typeof decidePlan>;
    try {
      decided = decidePlan(this.daemon.store, params.roomId, params.planId, params.approve, params.note);
    } catch (err) {
      throw new ApiFailure('refused', (err as Error).message);
    }
    if (params.approve && this.options.dispatcher) {
      // Approval is the plan's one execution gate: its tasks start now. A failure to start is told in the room.
      void this.options.dispatcher.runPlan(params.roomId, params.planId).catch((err: Error) =>
        this.daemon.board.notifyAgent(params.roomId, 'owner', `The plan could not start: ${err.message}`.slice(0, 2_000)),
      );
    }
    if (!params.approve && params.note?.trim() && this.options.chat) {
      this.options.chat.plan(params.roomId, '', { version: decided.plan.version, note: params.note.trim() });
    }
    return { status: decided.plan.status };
  }

  /** New chat settings for a room: profiles only for its agents; recorded as a settings change. */
  private roomSettings(params: ApiParams<'room.settings'>): { saved: true } {
    const room = this.roomsList().find((r) => r.roomId === params.roomId);
    if (!room) throw new ApiFailure('not_found', 'no such room');
    if (!room.room) throw new ApiFailure('refused', 'this room has no settings to change');
    const agents = room.room.agents.map((a) => a.agent);
    const strangers = Object.keys(params.chat.profiles ?? {}).filter((a) => !agents.includes(a));
    if (strangers.length > 0) throw new ApiFailure('invalid_request', `not in this room: ${strangers.join(', ')}`);
    const chat = { ...room.room.chat, ...params.chat, profiles: { ...room.room.chat?.profiles, ...params.chat.profiles } };
    this.daemon.worktrees.changeSettings(params.roomId, { ...room.room, chat });
    return { saved: true };
  }

  private async roomAgents(roomId: string): Promise<RoomAgent[]> {
    const room = this.roomsList().find((r) => r.roomId === roomId);
    if (!room) throw new ApiFailure('not_found', 'no such room');
    const check = this.options.readiness;
    return Promise.all(
      (room.room?.agents ?? []).map(async ({ agent, vendor }): Promise<RoomAgent> => {
        const profile = profileOf(room.room!, agent);
        if (!check) return { agent, vendor, readiness: 'ready', profile };
        let cached = this.readinessCache.get(vendor);
        if (!cached || Date.now() - cached.at > READINESS_TTL_MS) {
          cached = { at: Date.now(), value: check(vendor).catch((err: unknown) => ({ state: 'unavailable' as const, problem: (err as Error).message })) };
          this.readinessCache.set(vendor, cached);
        }
        const r = await cached.value;
        return r.state === 'ready' ? { agent, vendor, readiness: 'ready', profile } : { agent, vendor, readiness: r.state, problem: scrubText(r.problem).text.slice(0, 500), profile };
      }),
    );
  }
}
