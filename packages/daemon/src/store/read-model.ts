/**
 * Typed reads of the projections. Writes go only through EventStore.append,
 * so nothing here can change a table.
 */

import { and, eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { leases, tasks, worktrees } from './schema.js';

export type TaskRow = typeof tasks.$inferSelect;
export type LeaseRow = typeof leases.$inferSelect;
export type WorktreeRow = typeof worktrees.$inferSelect;

export function createReadModel(orm: BetterSQLite3Database<Record<string, never>>) {
  return {
    task: (taskId: string): TaskRow | undefined => orm.select().from(tasks).where(eq(tasks.taskId, taskId)).get(),

    /** One room's leases, or every room's. */
    leases: (roomId?: string): LeaseRow[] =>
      roomId === undefined
        ? orm.select().from(leases).all()
        : orm.select().from(leases).where(eq(leases.roomId, roomId)).all(),

    /** Every worktree record, optionally narrowed to one task. */
    worktrees: (filter: { roomId?: string; taskId?: string } = {}): WorktreeRow[] =>
      orm
        .select()
        .from(worktrees)
        .where(
          and(
            filter.roomId === undefined ? undefined : eq(worktrees.roomId, filter.roomId),
            filter.taskId === undefined ? undefined : eq(worktrees.taskId, filter.taskId),
          ),
        )
        .all(),
  };
}

export type ReadModel = ReturnType<typeof createReadModel>;
