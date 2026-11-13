/**
 * Typed reads of the projections. Writes go only through EventStore.append,
 * so nothing here can change a table.
 */

import { and, asc, eq, gt, ne, or } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { agents, approvals, budgets, leases, messages, tasks, worktrees } from './schema.js';

export type TaskRow = typeof tasks.$inferSelect;
export type LeaseRow = typeof leases.$inferSelect;
export type WorktreeRow = typeof worktrees.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type BudgetRow = typeof budgets.$inferSelect;

export function createReadModel(orm: BetterSQLite3Database<Record<string, never>>) {
  return {
    task: (taskId: string): TaskRow | undefined => orm.select().from(tasks).where(eq(tasks.taskId, taskId)).get(),

    /** Board messages up to this seq have been given to the agent (read_inbox or a turn-boundary delivery). */
    inboxReadSeq: (roomId: string, agent: string): number =>
      orm
        .select({ seq: agents.inboxReadSeq })
        .from(agents)
        .where(and(eq(agents.roomId, roomId), eq(agents.agent, agent)))
        .get()?.seq ?? 0,

    budgets: (roomId: string): BudgetRow[] => orm.select().from(budgets).where(eq(budgets.roomId, roomId)).orderBy(asc(budgets.agent)).all(),
    tasksInRoom: (roomId: string): TaskRow[] => orm.select().from(tasks).where(eq(tasks.roomId, roomId)).all(),

    /** Messages to `agent` (or to everyone, from someone else) after `afterSeq`, oldest first. */
    inbox: (roomId: string, agent: string, afterSeq: number, limit: number): MessageRow[] =>
      orm
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.roomId, roomId),
            gt(messages.seq, afterSeq),
            or(eq(messages.toId, agent), and(eq(messages.toId, 'all'), ne(messages.fromId, agent))),
          ),
        )
        .orderBy(asc(messages.seq))
        .limit(limit)
        .all(),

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

    /** Approvals still waiting for a human, in one room or all. */
    awaitingApprovals: (roomId?: string): ApprovalRow[] =>
      orm
        .select()
        .from(approvals)
        .where(and(eq(approvals.status, 'awaiting_human'), roomId === undefined ? undefined : eq(approvals.roomId, roomId)))
        .all(),

    /** A granted room-scoped approval for exactly this action key. */
    roomGrant: (roomId: string, actionKey: string): ApprovalRow | undefined =>
      orm
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.roomId, roomId),
            eq(approvals.actionKey, actionKey),
            eq(approvals.scope, 'room'),
            eq(approvals.status, 'granted'),
          ),
        )
        .get(),
  };
}

export type ReadModel = ReturnType<typeof createReadModel>;
