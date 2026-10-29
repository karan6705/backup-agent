/**
 * Coordinator task actions. Deterministic code (rule 5): an agent or a human
 * can ask for these, but only this code records them.
 */

import type { EventStore } from '../store/event-store.js';
import type { LeaseManager } from '../worktrees/leases.js';
import type { CleanupReport, WorktreeManager } from '../worktrees/manager.js';
import { COORDINATOR } from './actor.js';

export interface RoomServices {
  store: EventStore;
  leases: LeaseManager;
  worktrees: WorktreeManager;
}

/**
 * Cancel a task: record it, release its leases, then remove its worktrees
 * and branches. The record and the releases commit together first, so if
 * removal fails part-way the task is already cancelled and the next
 * startup's reconcile finishes the job. Cancelling again only retries removal.
 */
export async function cancelTask(
  room: RoomServices,
  roomId: string,
  taskId: string,
  options: { causalChain?: string[]; note?: string } = {},
): Promise<CleanupReport> {
  const task = room.store.read.task(taskId);
  if (!task || task.roomId !== roomId) throw new Error(`task ${taskId} is not in room ${roomId}`);
  let chain: string[] = [];
  if (task.status !== 'cancelled') {
    const cancelled = room.store.transaction(() => {
      const event = room.store.append({
        room_id: roomId,
        type: 'task',
        ...COORDINATOR,
        causal_chain: options.causalChain ?? [],
        payload: { action: 'cancelled', task_id: taskId, ...(options.note ? { note: options.note } : {}) },
      }).event;
      room.leases.releaseTask(roomId, taskId, [event.id]);
      return event;
    });
    chain = [cancelled.id];
  }
  return room.worktrees.removeTask(roomId, taskId, 'task cancelled', chain);
}
