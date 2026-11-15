/**
 * A room's tasks as the app and the dispatcher see them, rebuilt from the
 * event log: every task of every approved plan, its state, why it failed or
 * stopped, and the turns and reported cost of its agent sessions.
 */

import type { StoredEvent, TaskWire } from '@agent-rooms/protocol';
import type { EventStore } from '../store/event-store.js';

export type TaskView = TaskWire;

const STATUS: Partial<Record<string, TaskWire['status']>> = {
  created: 'planned',
  claimed: 'working',
  started: 'working',
  handed_off: 'working',
  done_reported: 'verifying',
  done: 'done',
  failed: 'failed',
  cancelled: 'stopped',
};

/** Every task of the room's approved plans, in plan order. */
export function roomTasks(store: EventStore, roomId: string, events: StoredEvent[] = store.events(roomId)): TaskView[] {
  const tasks = new Map<string, TaskView>();
  for (const e of events) {
    if (e.type === 'plan' && e.payload.action === 'approved') {
      for (const t of e.payload.tasks) {
        if (tasks.has(t.id)) continue;
        tasks.set(t.id, {
          taskId: t.id,
          planId: e.payload.plan_id,
          title: t.title,
          owner: t.owner_agent,
          globs: t.allowed_globs,
          dependsOn: t.depends_on,
          status: 'planned',
          turns: 0,
          costUsd: 0,
          dispatched: false,
        });
      }
    } else if (e.type === 'task') {
      const t = tasks.get(e.payload.task_id);
      if (!t) continue;
      const p = e.payload;
      if (p.action === 'created') t.dispatched = true;
      const status = STATUS[p.action];
      if (status) {
        t.status = status;
        if (status === 'planned' || status === 'working') delete t.note;
      }
      if ((p.action === 'failed' || p.action === 'cancelled') && p.note) t.note = p.note;
      if (p.action === 'created') delete t.review;
      if (p.action === 'verified' && p.review) t.review = p.review;
      if (p.action === 'done' && p.commit) t.mergedCommit = p.commit;
      if (p.action === 'done_reported' && p.summary) t.summary = p.summary;
    } else if (e.type === 'agent' && e.payload.action === 'turn_completed' && e.payload.task_id) {
      const t = tasks.get(e.payload.task_id);
      if (!t) continue;
      t.turns += 1;
      t.costUsd += e.payload.usage?.cost_usd ?? 0;
    }
  }
  return [...tasks.values()];
}

/** The tasks a task waits for that are not merged yet (M8 marks a task done once it is merged). */
export function waitingOn(task: TaskView, all: TaskView[]): TaskView[] {
  return task.dependsOn.flatMap((id) => {
    const d = all.find((x) => x.taskId === id);
    return d && d.status !== 'done' ? [d] : [];
  });
}
