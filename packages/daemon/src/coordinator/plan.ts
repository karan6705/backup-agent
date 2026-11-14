/**
 * Plans: the checks a proposed plan must pass, and each room's plan history.
 * Deterministic code (rule 5): the planner proposes, this code checks, the
 * owner approves or rejects. Nothing runs before an approval (the dispatcher,
 * M7, starts only approved plans' tasks).
 *
 * A plan must:
 * - give every task an owner that is an agent in the room;
 * - name the files each task may change with valid globs (the schema checks the grammar);
 * - have no dependency cycles, and depend only on tasks in the plan;
 * - not let two tasks that can run at the same time (neither depends on the
 *   other, directly or not) change overlapping files: their write leases would
 *   conflict, so the planner must split the files or add a dependency.
 */

import { globsOverlap, type PlanPayload, type StoredEvent } from '@agent-rooms/protocol';
import type { EventStore } from '../store/event-store.js';

export interface PlanTaskInput {
  key: string;
  title: string;
  owner_agent: string;
  allowed_globs: string[];
  depends_on: string[];
}

/** Every problem with a proposed plan, in words the planner can act on. Empty when it is fine. */
export function planProblems(tasks: PlanTaskInput[], roomAgents: string[]): string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const t of tasks) {
    if (keys.has(t.key)) problems.push(`task key ${t.key} is used twice`);
    keys.add(t.key);
    if (!roomAgents.includes(t.owner_agent)) problems.push(`task ${t.key}: ${t.owner_agent} is not an agent in this room (agents: ${roomAgents.join(', ')})`);
  }
  for (const t of tasks) {
    for (const d of t.depends_on) {
      if (d === t.key) problems.push(`task ${t.key} depends on itself`);
      else if (!keys.has(d)) problems.push(`task ${t.key} depends on ${d}, which is not in the plan`);
    }
  }
  const cycle = findCycle(tasks);
  if (cycle) problems.push(`the dependencies form a cycle: ${cycle.join(' -> ')}`);
  if (problems.length > 0) return problems;

  // Tasks that can run at the same time must not change the same files.
  const before = ancestors(tasks);
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      if (before.get(a.key)!.has(b.key) || before.get(b.key)!.has(a.key)) continue;
      const clash = a.allowed_globs.flatMap((ga) => b.allowed_globs.filter((gb) => globsOverlap(ga, gb)).map((gb) => `${ga} and ${gb}`));
      if (clash.length > 0) {
        problems.push(`tasks ${a.key} and ${b.key} can run at the same time but both change ${clash.slice(0, 3).join('; ')}: split the files, or make one depend on the other`);
      }
    }
  }
  return problems;
}

/** For each task, every task it waits for, directly or not. */
function ancestors(tasks: PlanTaskInput[]): Map<string, Set<string>> {
  const deps = new Map(tasks.map((t) => [t.key, t.depends_on]));
  const memo = new Map<string, Set<string>>();
  const visit = (k: string): Set<string> => {
    const known = memo.get(k);
    if (known) return known;
    const out = new Set<string>();
    memo.set(k, out);
    for (const d of deps.get(k) ?? []) {
      out.add(d);
      for (const x of visit(d)) out.add(x);
    }
    return out;
  };
  for (const t of tasks) visit(t.key);
  return memo;
}

export function findCycle(tasks: Array<{ key: string; depends_on: string[] }>): string[] | undefined {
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

export type PlanStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';

export interface PlanRecord {
  planId: string;
  version: number;
  status: PlanStatus;
  proposedBy: string;
  proposedAt: string;
  decidedAt?: string;
  /** The owner's reason, on a rejection. */
  note?: string;
  summary?: string;
  tasks: PlanPayload['tasks'];
  /** The event that proposed it, for causal chains. */
  eventId: string;
}

/**
 * A room's plans, oldest first, rebuilt from the event log. A proposal is
 * superseded once a newer one arrives while it is still waiting.
 */
export function roomPlans(store: EventStore, roomId: string): PlanRecord[] {
  const plans = new Map<string, PlanRecord>();
  const order: string[] = [];
  for (const e of store.events(roomId)) {
    if (e.type !== 'plan') continue;
    const p = e.payload;
    if (p.action === 'proposed') {
      for (const id of order) {
        const earlier = plans.get(id)!;
        if (earlier.status === 'proposed') earlier.status = 'superseded';
      }
      plans.set(p.plan_id, {
        planId: p.plan_id,
        version: p.version,
        status: 'proposed',
        proposedBy: e.actor.id,
        proposedAt: e.ts,
        tasks: p.tasks,
        eventId: e.id,
        ...(summaryOf(e) ? { summary: summaryOf(e)! } : {}),
      });
      order.push(p.plan_id);
    } else if (p.action === 'approved' || p.action === 'rejected') {
      const plan = plans.get(p.plan_id);
      if (!plan) continue;
      plan.status = p.action;
      plan.decidedAt = e.ts;
      const note = (p as { note?: string }).note;
      if (note) plan.note = note;
    }
  }
  return order.map((id) => plans.get(id)!);
}

function summaryOf(e: StoredEvent): string | undefined {
  return e.type === 'plan' ? (e.payload as { summary?: string }).summary : undefined;
}

/** The next plan version in a room: one more than the highest so far. */
export function nextPlanVersion(store: EventStore, roomId: string): number {
  return roomPlans(store, roomId).reduce((v, p) => Math.max(v, p.version), 0) + 1;
}

/**
 * The owner approves or rejects a plan. Only the latest proposal that is
 * still waiting can be decided; the record carries the same tasks and
 * version, with the owner as the actor.
 */
export function decidePlan(store: EventStore, roomId: string, planId: string, approve: boolean, note?: string): { plan: PlanRecord; event: StoredEvent } {
  const plan = roomPlans(store, roomId).find((p) => p.planId === planId);
  if (!plan) throw new Error('no such plan in this room');
  if (plan.status !== 'proposed') throw new Error(`this plan is already ${plan.status}`);
  const event = store.append({
    room_id: roomId,
    type: 'plan',
    origin: 'owner',
    actor: { kind: 'human', id: 'owner' },
    causal_chain: [plan.eventId],
    payload: { action: approve ? 'approved' : 'rejected', plan_id: plan.planId, version: plan.version, tasks: plan.tasks, ...(note && !approve ? { note: note.slice(0, 2_000) } : {}) },
  }).event;
  return { plan: roomPlans(store, roomId).find((p) => p.planId === planId)!, event };
}
