/**
 * Projections: tables derived from events, updated in the same transaction
 * as the append and rebuilt by replaying the log. `applyEvent` must be a pure
 * function of the event and the projection state, so a rebuild reproduces the
 * tables exactly.
 */

import { eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { StoredEvent } from '@agent-rooms/protocol';
import { agents, approvals, budgets, leases, messages, tasks, worktrees } from './schema.js';

type Tx = BetterSQLite3Database<Record<string, never>>;

const json = (v: unknown) => JSON.stringify(v);

export function applyEvent(db: Tx, e: StoredEvent): void {
  switch (e.type) {
    case 'message': {
      const p = e.payload;
      db.insert(messages)
        .values({
          eventId: e.id,
          roomId: e.room_id,
          seq: e.seq,
          kind: p.kind,
          fromId: p.from,
          toId: p.to,
          body: p.body,
          threadId: p.thread_id ?? null,
          urgent: p.urgent ? 1 : 0,
        })
        .run();
      return;
    }

    case 'plan': {
      if (e.payload.action !== 'approved') return;
      for (const t of e.payload.tasks) {
        const row = {
          roomId: e.room_id,
          planId: e.payload.plan_id,
          title: t.title,
          ownerAgent: t.owner_agent,
          allowedGlobs: json(t.allowed_globs),
          status: 'planned',
          updatedSeq: e.seq,
        };
        db.insert(tasks)
          .values({ taskId: t.id, ...row })
          .onConflictDoUpdate({ target: tasks.taskId, set: row })
          .run();
      }
      return;
    }

    case 'task': {
      const p = e.payload;
      // Requests and denials leave the status alone; a done report starts verification.
      // The integrator's review leaves the task verifying.
      if (p.action === 'claim_requested' || p.action === 'handoff_requested' || p.action === 'claim_denied' || p.action === 'handoff_denied' || p.action === 'verified') {
        db.update(tasks).set({ updatedSeq: e.seq }).where(eq(tasks.taskId, p.task_id)).run();
        return;
      }
      const status = {
        created: 'open',
        claimed: 'claimed',
        started: 'in_progress',
        handed_off: 'claimed',
        done_reported: 'verifying',
        done: 'done',
        failed: 'failed',
        cancelled: 'cancelled',
      }[p.action];
      const agent = p.action === 'handed_off' ? p.to : p.agent;
      const set = {
        status,
        updatedSeq: e.seq,
        ...(agent !== undefined ? { agent } : {}),
        ...(p.summary !== undefined ? { summary: p.summary } : {}),
      };
      db.insert(tasks)
        .values({
          taskId: p.task_id,
          roomId: e.room_id,
          title: '',
          ownerAgent: p.agent ?? '',
          allowedGlobs: '[]',
          agent: agent ?? null,
          summary: p.summary ?? null,
          status,
          updatedSeq: e.seq,
        })
        .onConflictDoUpdate({ target: tasks.taskId, set })
        .run();
      return;
    }

    case 'lease': {
      const p = e.payload;
      const set = {
        status: p.action,
        updatedSeq: e.seq,
        ...(p.expires_at !== undefined ? { expiresAt: p.expires_at } : {}),
      };
      db.insert(leases)
        .values({
          leaseId: p.lease_id,
          roomId: e.room_id,
          taskId: p.task_id ?? null,
          agent: p.agent,
          globs: json(p.globs),
          mode: p.mode,
          expiresAt: p.expires_at ?? null,
          status: p.action,
          updatedSeq: e.seq,
        })
        .onConflictDoUpdate({ target: leases.leaseId, set })
        .run();
      return;
    }

    case 'worktree': {
      const p = e.payload;
      const row = {
        branch: p.branch,
        path: p.path,
        repo: p.repo,
        baseCommit: p.base_commit,
        status: p.action,
        updatedSeq: e.seq,
      };
      db.insert(worktrees)
        .values({ roomId: e.room_id, agent: p.agent, taskId: p.task_id, ...row })
        .onConflictDoUpdate({ target: [worktrees.roomId, worktrees.agent, worktrees.taskId], set: row })
        .run();
      return;
    }

    case 'repo':
      // Read straight from the log when a room opens; no projection.
      return;

    case 'tool_request': {
      const p = e.payload;
      const row = {
        roomId: e.room_id,
        agent: p.agent,
        actionClass: p.action_class,
        tool: p.tool,
        display: p.display,
        updatedSeq: e.seq,
      };
      db.insert(approvals)
        .values({ requestId: p.request_id, status: 'pending', ...row })
        .onConflictDoUpdate({ target: approvals.requestId, set: row })
        .run();
      return;
    }

    case 'decision': {
      const p = e.payload;
      const status = { allow: 'allowed', deny: 'denied', ask: 'awaiting_human', ask_typed: 'awaiting_human' }[
        p.outcome
      ];
      const set = {
        decision: p.outcome,
        ruleId: p.rule_id,
        scope: p.scope ?? null,
        actionKey: p.action_key ?? null,
        status,
        updatedSeq: e.seq,
      };
      db.insert(approvals)
        .values({ requestId: p.request_id, roomId: e.room_id, ...set })
        .onConflictDoUpdate({ target: approvals.requestId, set })
        .run();
      return;
    }

    case 'approval': {
      const p = e.payload;
      const status = { requested: 'awaiting_human', granted: 'granted', denied: 'denied', expired: 'expired' }[
        p.action
      ];
      const set = {
        status,
        scope: p.scope,
        expiresAt: p.expires_at,
        updatedSeq: e.seq,
        ...(p.approver ? { approverKind: p.approver.kind, approverId: p.approver.id } : {}),
        ...(p.action === 'granted' ? { grantedEventId: e.id } : {}),
      };
      db.insert(approvals)
        .values({ requestId: p.request_id, roomId: e.room_id, ...set })
        .onConflictDoUpdate({ target: approvals.requestId, set })
        .run();
      return;
    }

    case 'agent': {
      const p = e.payload;
      if (p.action === 'turn_completed') {
        const usage = p.usage ?? { input: 0, output: 0, cost_usd: 0 };
        db.insert(budgets)
          .values({
            roomId: e.room_id,
            agent: p.agent,
            turns: 1,
            inputTokens: usage.input,
            outputTokens: usage.output,
            costUsd: usage.cost_usd,
          })
          .onConflictDoUpdate({
            target: [budgets.roomId, budgets.agent],
            set: {
              turns: sql`${budgets.turns} + 1`,
              inputTokens: sql`${budgets.inputTokens} + ${usage.input}`,
              outputTokens: sql`${budgets.outputTokens} + ${usage.output}`,
              costUsd: sql`${budgets.costUsd} + ${usage.cost_usd}`,
            },
          })
          .run();
        return;
      }
      if (p.action === 'inbox_read') {
        // Positions only move forward, so a replay lands on the same value.
        const seq = p.read_through_seq!;
        db.insert(agents)
          .values({ roomId: e.room_id, agent: p.agent, engine: p.engine, status: 'registered', inboxReadSeq: seq, updatedSeq: e.seq })
          .onConflictDoUpdate({
            target: [agents.roomId, agents.agent],
            set: { inboxReadSeq: sql`max(${agents.inboxReadSeq}, ${seq})`, updatedSeq: e.seq },
          })
          .run();
        return;
      }
      // Install results and out-of-lease alerts live in the log only; they do not change the agent's status.
      if (p.action !== 'started' && p.action !== 'stopped' && p.action !== 'error') return;
      const status = { started: 'running', stopped: 'stopped', error: 'error' }[p.action];
      const set = {
        engine: p.engine,
        status,
        updatedSeq: e.seq,
        ...(p.vendor_session_ref !== undefined ? { vendorSessionRef: p.vendor_session_ref } : {}),
        ...(p.error !== undefined ? { lastError: p.error } : {}),
      };
      db.insert(agents)
        .values({ roomId: e.room_id, agent: p.agent, ...set })
        .onConflictDoUpdate({ target: [agents.roomId, agents.agent], set })
        .run();
      return;
    }
  }
}
