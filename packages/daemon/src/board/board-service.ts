/**
 * The Team Board's rules, run for every tool call the board socket accepts.
 *
 * - The caller is the identity its session token was bound to (BoardServer);
 *   no argument names a sender, a role or an agent to act as.
 * - Messages: size-limited, rate-limited per agent, scrubbed of secrets by the
 *   event store before they are written, and delivered to the recipient only
 *   as escaped envelopes, at its next turn boundary. Nothing here ever reads a
 *   message body as an instruction.
 * - Claims, leases and handoffs are requests. The coordinator (this
 *   deterministic code) or the owner decides; an agent never assigns work or
 *   approves anything. report_done starts verification and never marks a
 *   task done.
 * - propose_plan is for the planner only, under a strict schema and size
 *   limits; the daemon assigns every id.
 * - Every board event carries the calling agent's current causal chain, so a
 *   remote origin's taint follows what it caused.
 */

import {
  PlanPayload,
  uuidv7,
  type StoredEvent,
} from '@agent-rooms/protocol';
import {
  BOARD_LIMITS,
  BOARD_TOOLS,
  BoardError,
  ENVELOPE_PREAMBLE,
  envelope,
  type BoardArgs,
  type BoardIdentity,
  type BoardTool,
} from '@agent-rooms/team-board-mcp';
import { COORDINATOR } from '../coordinator/actor.js';
import type { ApprovalService } from '../policy/approvals.js';
import type { EventStore } from '../store/event-store.js';
import type { LeaseManager } from '../worktrees/leases.js';

export interface Delivery {
  roomId: string;
  /** The agent to deliver to at its next turn boundary. */
  to: string;
  /** The message events delivered, for the recipient's causal chain. */
  eventIds: string[];
  /** Envelope text: untrusted data, never instructions. */
  text: string;
}

/** Decides a route_reply call: returns what the router is told, or throws BoardError. */
export type RouteHandler = (caller: { roomId: string; agent: string }, agents: string[], reason: string) => unknown;

export interface DoneReport {
  roomId: string;
  taskId: string;
  agent: string;
  eventId: string;
}

interface Member {
  identity: BoardIdentity;
  engine: 'claude' | 'codex' | 'acp';
  /** The agent's current causal chain (the events that led to its current turn). */
  chain: () => string[];
  /** Starts a daemon-run package install for this agent; absent where installs are not offered. */
  install?: (spec: BoardArgs<'request_install'>, causalChain: string[]) => void;
}

/** Room and agent ids never contain `|`. */
const key = (roomId: string, agent: string) => `${roomId}|${agent}`;
const ACTIVE = new Set(['claimed', 'in_progress']);

export class BoardService {
  private readonly members = new Map<string, Member>();
  private readonly postTimes = new Map<string, number[]>();
  /** Each returns true when it handed the delivery to the recipient's adapter. */
  private readonly deliveryListeners = new Set<(d: Delivery) => boolean | void>();
  private readonly doneListeners = new Set<(r: DoneReport) => void>();
  private router: RouteHandler | undefined;
  private readonly now: () => Date;

  constructor(
    private readonly deps: { store: EventStore; leases: LeaseManager; approvals: ApprovalService; now?: () => Date },
  ) {
    this.now = deps.now ?? (() => new Date());
  }

  /** An agent joins the room's board when the daemon launches it. */
  join(identity: BoardIdentity, options: { engine: Member['engine']; chain?: () => string[]; install?: Member['install'] }): () => void {
    const k = key(identity.roomId, identity.agent);
    this.members.set(k, {
      identity: { ...identity },
      engine: options.engine,
      chain: options.chain ?? (() => []),
      ...(options.install ? { install: options.install } : {}),
    });
    return () => this.members.delete(k);
  }

  /**
   * Called with each delivery; the daemon hands it to the recipient's adapter
   * (inject: next turn boundary) and returns true. Only a delivery some
   * listener took counts as read.
   */
  onDeliver(listener: (d: Delivery) => boolean | void): () => void {
    this.deliveryListeners.add(listener);
    return () => this.deliveryListeners.delete(listener);
  }

  /**
   * Who decides route_reply calls (the chat service). Without one, every
   * route_reply is refused. The handler throws BoardError to refuse.
   */
  setRouter(router: RouteHandler | undefined): void {
    this.router = router;
  }

  /** Called when an agent reports a task done; verification starts here. */
  onDoneReported(listener: (r: DoneReport) => void): () => void {
    this.doneListeners.add(listener);
    return () => this.doneListeners.delete(listener);
  }

  /** The BoardServer handler: one tool call as `identity`. */
  readonly handle = async (identity: BoardIdentity, tool: BoardTool, raw: unknown): Promise<unknown> => {
    const member = this.members.get(key(identity.roomId, identity.agent));
    if (!member) throw new BoardError('this session is not on the board');
    const parsed = BOARD_TOOLS[tool].args.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new BoardError(`invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(args)'}: ${i.message}`).slice(0, 5).join('; ')}`);
    }
    const args = parsed.data as never;
    switch (tool) {
      case 'post_message':
        return this.postMessage(member, args);
      case 'read_inbox':
        return this.readInbox(member);
      case 'list_tasks':
        return this.listTasks(member);
      case 'claim_task':
        return this.claimTask(member, args);
      case 'request_lease':
        return this.requestLease(member, args);
      case 'release_lease':
        return this.releaseLease(member, args);
      case 'handoff':
        return this.handoff(member, args);
      case 'ask_human':
        return this.askHuman(member, args);
      case 'report_done':
        return this.reportDone(member, args);
      case 'request_install':
        return this.requestInstall(member, args);
      case 'route_reply':
        return this.routeReply(member, args);
      case 'propose_plan':
        return this.proposePlan(member, args, raw);
    }
  };

  /**
   * A message from the coordinator to one agent, recorded and delivered at its
   * next turn boundary (the daemon's own text, such as an install result).
   */
  notifyAgent(roomId: string, agent: string, body: string, causalChain: string[] = []): void {
    const note = this.coordinatorEvent(roomId, 'message', { kind: 'system', from: 'coordinator', to: agent, body: body.slice(0, 8_000) }, causalChain.slice(-64));
    this.deliver(roomId, agent, [note]);
  }

  /**
   * The owner writes to one agent or to every agent in the room (`chat`,
   * origin owner). Recorded first; an agent that is running gets it at its
   * next turn boundary (as the owner's own words, not an envelope), one that
   * is not gets it from deliverUnread() when it starts.
   */
  ownerMessage(roomId: string, to: string, body: string): StoredEvent {
    const event = this.deps.store.append({
      room_id: roomId,
      type: 'message',
      origin: 'owner',
      actor: { kind: 'human', id: 'owner' },
      causal_chain: [],
      payload: { kind: 'chat', from: 'owner', to, body },
    }).event;
    const recipients =
      to === 'all' ? [...this.members.values()].filter((x) => x.identity.roomId === roomId).map((x) => x.identity.agent) : this.members.has(key(roomId, to)) ? [to] : [];
    for (const r of recipients) this.deliver(roomId, r, [event]);
    return event;
  }

  /**
   * Hand an agent that just joined every message it has not been given yet
   * (owner and board messages since its inbox position), in one delivery.
   */
  deliverUnread(roomId: string, agent: string): number {
    if (!this.members.has(key(roomId, agent))) return 0;
    const rows = this.deps.store.read.inbox(roomId, agent, this.deps.store.read.inboxReadSeq(roomId, agent), BOARD_LIMITS.maxInboxBatch);
    const events = rows.map((r) => this.deps.store.event(r.eventId)).filter((e): e is StoredEvent => e?.type === 'message');
    if (events.length > 0) this.deliver(roomId, agent, events);
    return events.length;
  }

  private routeReply(m: Member, args: BoardArgs<'route_reply'>) {
    if (!this.router) throw new BoardError('nothing asked you to route a message');
    return this.router({ roomId: m.identity.roomId, agent: m.identity.agent }, args.agents, args.reason);
  }

  private requestInstall(m: Member, args: BoardArgs<'request_install'>) {
    if (!m.install) throw new BoardError('package installs are not available in this session');
    if (args.version !== undefined && args.name === undefined) throw new BoardError('a version needs a package name');
    m.install(args, m.chain().slice(-64));
    return {
      status: 'requested',
      note: 'The owner decides on a card; then the daemon runs npm (install scripts off). The result arrives as a message at a turn boundary. Do not run npm yourself.',
    };
  }

  private agentEvent(m: Member, type: string, payload: Record<string, unknown>): StoredEvent {
    return this.deps.store.append({
      room_id: m.identity.roomId,
      type,
      origin: 'own_agent',
      actor: { kind: 'agent', id: m.identity.agent },
      causal_chain: m.chain().slice(-64),
      payload,
    }).event;
  }

  private coordinatorEvent(roomId: string, type: string, payload: Record<string, unknown>, causalChain: string[]): StoredEvent {
    return this.deps.store.append({ room_id: roomId, type, ...COORDINATOR, causal_chain: causalChain, payload }).event;
  }

  private postMessage(m: Member, args: BoardArgs<'post_message'>) {
    const { roomId, agent } = m.identity;
    if (args.to === agent) throw new BoardError('you cannot message yourself');
    if (args.to !== 'all' && args.to !== 'owner' && !this.members.has(key(roomId, args.to))) {
      throw new BoardError(`no agent called ${args.to} is in this room`);
    }
    const now = this.now().getTime();
    const recent = (this.postTimes.get(key(roomId, agent)) ?? []).filter((t) => now - t < BOARD_LIMITS.windowMs);
    if (recent.length >= BOARD_LIMITS.messagesPerWindow) {
      throw new BoardError(`more than ${BOARD_LIMITS.messagesPerWindow} messages a minute; wait before posting again`);
    }
    recent.push(now);
    this.postTimes.set(key(roomId, agent), recent);

    // The store scrubs secrets before the event is hashed or written; deliver what it stored.
    const { event, redactions } = this.deps.store.append({
      room_id: roomId,
      type: 'message',
      origin: 'own_agent',
      actor: { kind: 'agent', id: agent },
      causal_chain: m.chain().slice(-64),
      payload: { kind: 'board', from: agent, to: args.to, body: args.body },
    });
    const recipients =
      args.to === 'owner'
        ? []
        : args.to === 'all'
          ? [...this.members.values()].filter((x) => x.identity.roomId === roomId && x.identity.agent !== agent).map((x) => x.identity.agent)
          : [args.to];
    for (const to of recipients) this.deliver(roomId, to, [event]);
    return { message_id: event.id, delivered_to: recipients, secrets_removed: redactions.length };
  }

  private deliver(roomId: string, to: string, events: StoredEvent[]): void {
    // The owner is the person the agent works for: their words arrive as their own turn.
    // Everyone else's arrive as untrusted envelopes.
    const fromOwner = events.filter((e) => e.type === 'message' && e.payload.from === 'owner');
    const others = events.filter((e) => !fromOwner.includes(e));
    const text = [
      ...fromOwner.map((e) => `Message from the owner:\n\n${e.type === 'message' ? e.payload.body : ''}`),
      ...(others.length > 0 ? [ENVELOPE_PREAMBLE, ...others.map(envelopeOf)] : []),
    ].join('\n\n');
    let taken = false;
    for (const l of this.deliveryListeners) if (l({ roomId, to, eventIds: events.map((e) => e.id), text }) === true) taken = true;
    // Handed to the agent: read_inbox will not return these again, after a restart too.
    const recipient = this.members.get(key(roomId, to));
    if (taken && recipient) this.markRead(recipient, Math.max(...events.map((e) => e.seq)));
  }

  /** Record that `m` has been given every board message through `seq`. Positions only move forward. */
  private markRead(m: Member, seq: number): void {
    const { roomId, agent } = m.identity;
    if (seq <= this.deps.store.read.inboxReadSeq(roomId, agent)) return;
    this.coordinatorEvent(roomId, 'agent', { action: 'inbox_read', agent, engine: m.engine, read_through_seq: seq }, []);
  }

  private readInbox(m: Member) {
    const { roomId, agent } = m.identity;
    const rows = this.deps.store.read.inbox(roomId, agent, this.deps.store.read.inboxReadSeq(roomId, agent), BOARD_LIMITS.maxInboxBatch);
    if (rows.length === 0) return 'No new messages.';
    const events = rows.map((r) => this.deps.store.event(r.eventId)).filter((e): e is StoredEvent => e !== undefined);
    this.markRead(m, rows.at(-1)!.seq);
    return [ENVELOPE_PREAMBLE, ...events.map(envelopeOf)].join('\n');
  }

  private listTasks(m: Member) {
    return {
      tasks: this.deps.store.read.tasksInRoom(m.identity.roomId).map((t) => ({
        id: t.taskId,
        title: t.title,
        owner_agent: t.ownerAgent,
        status: t.status,
        agent: t.agent,
      })),
    };
  }

  private taskInRoom(m: Member, taskId: string) {
    const task = this.deps.store.read.task(taskId);
    if (!task || task.roomId !== m.identity.roomId) throw new BoardError(`no task ${taskId} in this room`);
    return task;
  }

  private claimTask(m: Member, args: BoardArgs<'claim_task'>) {
    const { roomId, agent } = m.identity;
    const task = this.taskInRoom(m, args.task_id);
    const request = this.agentEvent(m, 'task', { action: 'claim_requested', task_id: task.taskId, agent });
    // The coordinator's rule: an open task goes to the agent the approved plan named.
    const reason =
      task.status !== 'open'
        ? `the task is ${task.status}`
        : task.ownerAgent !== agent
          ? `the approved plan gives this task to ${task.ownerAgent}`
          : undefined;
    this.coordinatorEvent(
      roomId,
      'task',
      reason ? { action: 'claim_denied', task_id: task.taskId, agent, note: reason } : { action: 'claimed', task_id: task.taskId, agent },
      [request.id],
    );
    return reason ? { granted: false, reason } : { granted: true };
  }

  private requestLease(m: Member, args: BoardArgs<'request_lease'>) {
    const { roomId, agent } = m.identity;
    if (args.task_id) {
      const task = this.taskInRoom(m, args.task_id);
      if (task.agent !== agent || !ACTIVE.has(task.status)) throw new BoardError('you can only lease paths for a task you hold');
    }
    const result = this.deps.leases.request({
      roomId,
      agent,
      globs: args.globs,
      mode: args.mode,
      causalChain: m.chain().slice(-64),
      ...(args.task_id ? { taskId: args.task_id } : {}),
    });
    return result.granted
      ? { granted: true, lease_id: result.lease.leaseId, expires_at: result.lease.expiresAt }
      : { granted: false, lease_id: result.leaseId, conflicts: result.conflicts.map((l) => ({ agent: l.agent, globs: l.globs, mode: l.mode })) };
  }

  private releaseLease(m: Member, args: BoardArgs<'release_lease'>) {
    try {
      return { released: this.deps.leases.release(m.identity.roomId, args.lease_id, { agent: m.identity.agent }) };
    } catch (err) {
      throw new BoardError((err as Error).message);
    }
  }

  private handoff(m: Member, args: BoardArgs<'handoff'>) {
    const { roomId, agent } = m.identity;
    const task = this.taskInRoom(m, args.task_id);
    if (task.agent !== agent || !ACTIVE.has(task.status)) throw new BoardError('you can only hand off a task you hold');
    if (args.to === agent) throw new BoardError('you already hold this task');
    if (!this.members.has(key(roomId, args.to))) throw new BoardError(`no agent called ${args.to} is in this room`);
    const request = this.agentEvent(m, 'task', { action: 'handoff_requested', task_id: task.taskId, agent, to: args.to, note: args.note });
    // Rule 5: no agent reassigns work. The owner decides, and the requester hears back at a turn boundary.
    void this.deps.approvals
      .request({
        requestId: uuidv7(),
        roomId,
        agent,
        category: 'handoff',
        ruleId: 'handoff',
        reason: 'an agent asks to hand its task to another agent',
        action: `hand task "${task.title}" (${task.taskId}) from ${agent} to ${args.to}. Note: ${args.note}`,
        cwd: '-',
        scope: 'once',
        chain: [request],
        remote: request.taint === 'remote',
        typed: false,
        causalChain: [request.id],
      })
      .then((outcome) => {
        const result = this.coordinatorEvent(
          roomId,
          'task',
          outcome.granted
            ? { action: 'handed_off', task_id: task.taskId, agent, to: args.to }
            : { action: 'handoff_denied', task_id: task.taskId, agent, note: outcome.reason },
          [request.id],
        );
        const note = this.coordinatorEvent(
          roomId,
          'message',
          {
            kind: 'system',
            from: 'coordinator',
            to: agent,
            body: outcome.granted ? `Your handoff of task ${task.taskId} to ${args.to} was approved.` : `Your handoff of task ${task.taskId} was not approved: ${outcome.reason}`,
          },
          [result.id],
        );
        this.deliver(roomId, agent, [note]);
      });
    return { status: 'requested', note: 'The owner decides. You will get the answer as a message at a turn boundary.' };
  }

  private askHuman(m: Member, args: BoardArgs<'ask_human'>) {
    const body = args.options?.length ? `${args.question}\nOptions: ${args.options.join(' | ')}` : args.question;
    const { event } = this.deps.store.append({
      room_id: m.identity.roomId,
      type: 'message',
      origin: 'own_agent',
      actor: { kind: 'agent', id: m.identity.agent },
      causal_chain: m.chain().slice(-64),
      payload: { kind: 'board', from: m.identity.agent, to: 'owner', body },
    });
    return { asked: true, question_id: event.id, note: 'The answer arrives later as a message.' };
  }

  private reportDone(m: Member, args: BoardArgs<'report_done'>) {
    const { roomId, agent } = m.identity;
    const task = this.taskInRoom(m, args.task_id);
    if (task.agent !== agent || !ACTIVE.has(task.status)) throw new BoardError('you can only report a task you hold');
    const event = this.agentEvent(m, 'task', { action: 'done_reported', task_id: task.taskId, agent, summary: args.summary });
    for (const l of this.doneListeners) l({ roomId, taskId: task.taskId, agent, eventId: event.id });
    return { status: 'verifying', note: 'Verification has started. Only the coordinator marks a task done.' };
  }

  private proposePlan(m: Member, args: BoardArgs<'propose_plan'>, raw: unknown) {
    if (m.identity.role !== 'planner') throw new BoardError('only the planner proposes a plan');
    if (Buffer.byteLength(JSON.stringify(raw)) > BOARD_LIMITS.maxPlanBytes) {
      throw new BoardError(`the plan is larger than ${BOARD_LIMITS.maxPlanBytes} bytes`);
    }
    const keys = new Map<string, string>();
    for (const t of args.tasks) {
      if (keys.has(t.key)) throw new BoardError(`task key ${t.key} is used twice`);
      keys.set(t.key, uuidv7(this.now().getTime()));
    }
    for (const t of args.tasks) {
      for (const d of t.depends_on) {
        if (!keys.has(d)) throw new BoardError(`task ${t.key} depends on ${d}, which is not in the plan`);
        if (d === t.key) throw new BoardError(`task ${t.key} depends on itself`);
      }
    }
    const cycle = findCycle(args.tasks);
    if (cycle) throw new BoardError(`the dependencies form a cycle: ${cycle.join(' -> ')}`);

    const planId = uuidv7(this.now().getTime());
    const payload = PlanPayload.parse({
      action: 'proposed',
      plan_id: planId,
      version: 1,
      tasks: args.tasks.map((t) => ({
        id: keys.get(t.key)!,
        title: t.title,
        owner_agent: t.owner_agent,
        allowed_globs: t.allowed_globs,
        depends_on: t.depends_on.map((d) => keys.get(d)!),
        acceptance_checks: t.acceptance_checks,
      })),
    });
    this.agentEvent(m, 'plan', payload);
    return {
      plan_id: planId,
      tasks: args.tasks.map((t) => ({ key: t.key, id: keys.get(t.key) })),
      status: 'waiting for the owner to approve; nothing runs before that',
    };
  }
}

function envelopeOf(e: StoredEvent): string {
  if (e.type !== 'message') throw new Error('only messages are delivered');
  return envelope({ from: e.payload.from, id: e.id, seq: e.seq, ts: e.ts, body: e.payload.body });
}

function findCycle(tasks: Array<{ key: string; depends_on: string[] }>): string[] | undefined {
  const deps = new Map(tasks.map((t) => [t.key, t.depends_on]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (k: string): string[] | undefined => {
    if (state.get(k) === 'done') return undefined;
    if (state.get(k) === 'visiting') return [...stack.slice(stack.indexOf(k)), k];
    state.set(k, 'visiting');
    stack.push(k);
    for (const d of deps.get(k) ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(k, 'done');
    return undefined;
  };
  for (const t of tasks) {
    const c = visit(t.key);
    if (c) return c;
  }
  return undefined;
}
