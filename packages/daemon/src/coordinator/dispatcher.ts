/**
 * The dispatcher (M7): deterministic code that runs an approved plan.
 *
 * - Approval starts it (plan.decide), or plan.run for a plan approved before
 *   the dispatcher existed. It records every task as created, makes the
 *   room's integration branch once (`git branch` at HEAD's commit: the owner's
 *   checkout, branch and uncommitted changes are never touched), and starts
 *   each task whose dependencies are merged (M8 marks a task done once it is).
 * - A task starts in its own worktree, branched from the integration branch,
 *   with a write lease on exactly its planned files, and an agent session
 *   (its owner agent from the plan) given a scoped brief. Board messages it
 *   missed are delivered when it starts.
 * - Leases are renewed by the coordinator while the task runs, never past 4
 *   hours from the first grant.
 * - Caps: turns and reported cost per task, total task turns and total cost
 *   per room (chat included). Passing one stops the task (or every task).
 * - report_done: the agent's work is committed on its task branch and the
 *   task waits for the integrator (M8). The session ends.
 * - A failed or stopped task is cleaned up (the design the owner approved on
 *   2026-11-15): stop the agent, record the outcome and release its leases
 *   in one transaction, save its unfinished work as an owner-only patch (7
 *   days), remove its worktree, git's record of it and its branch. Tasks that
 *   depend on it wait. A restart finishes any cleanup left half done.
 * - Stop (chat.stop) stops every running task in the room and cancels the
 *   ones not started yet.
 *
 * No agent decides any of this: agent text is never parsed into actions; only
 * the typed report_done call and the agents' own session events count.
 */

import type { AgentAdapter } from '@agent-rooms/adapters';
import type { AcceptanceCheck, AgentVendor, ChatActivity, RoomSettings, StoredEvent } from '@agent-rooms/protocol';
import type { Daemon } from '../daemon.js';
import type { LaunchedAgent } from '../agents/launch.js';
import { startWorkAgent, type WorkStarter } from '../chat/start.js';
import { taskLimits } from '../chat/settings.js';
import { disabledReason } from '../features.js';
import { INTEGRATOR } from '../worktrees/manager.js';
import { COORDINATOR } from './actor.js';
import { PatchStore } from './patches.js';
import { roomPlans } from './plan.js';
import { roomTasks, waitingOn, type TaskView } from './task-view.js';

const LEASE_TTL_MS = 30 * 60_000;
const RENEW_EVERY_MS = 5 * 60_000;
/** A task whose agent ends a turn without reporting it done is reminded this many times, then failed. */
const MAX_NUDGES = 2;
/** After report_done, the agent's turn may run this long before the session is ended anyway. */
const DONE_GRACE_MS = 120_000;
const PRUNE_EVERY_MS = 60 * 60_000;

export interface DispatcherOptions {
  starter?: WorkStarter;
  patches?: PatchStore;
  now?: () => Date;
  /** Tests: shorter timers. */
  renewEveryMs?: number;
  doneGraceMs?: number;
}

interface Running {
  roomId: string;
  task: TaskView;
  vendor: AgentVendor;
  agent?: LaunchedAgent<AgentAdapter>;
  offs: Array<() => void>;
  turns: number;
  costUsd: number;
  nudges: number;
  done: boolean;
  doneTimer?: ReturnType<typeof setTimeout>;
  ending: boolean;
}

export type EndOutcome = 'failed' | 'cancelled';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a check proves, for the agent's brief and the integrator's review (the app words these for the owner). */
export function checkLine(c: AcceptanceCheck): string {
  const s = c.spec;
  switch (s.type) {
    case 'command':
      return `\`${[s.cmd, ...s.args].join(' ')}\` succeeds`;
    case 'http':
      return `${s.url} answers${s.expectStatus ? ` with status ${s.expectStatus}` : ''}`;
    case 'file':
      return s.exists === false ? `${s.path} does not exist` : s.matches ? `${s.path} has text matching the pattern ${JSON.stringify(s.matches)}` : `${s.path} exists`;
    case 'diff_policy':
      return [
        s.maxFiles ? `at most ${plural(s.maxFiles, 'file changes', 'files change')}` : '',
        s.requirePaths?.length ? `${s.requirePaths.join(', ')} change` : '',
        s.forbidPaths?.length ? `${s.forbidPaths.join(', ')} stay unchanged` : '',
      ]
        .filter(Boolean)
        .join('; ');
  }
}

/** The task's brief: what to do, where, and how to finish. Coordinator text; the title comes from the approved plan. */
export function taskBrief(task: TaskView, checks: AcceptanceCheck[], others: string[]): string {
  return [
    `You are working on one task of a plan the owner approved.`,
    `Task: ${task.title}`,
    `Task id: ${task.taskId}`,
    `You may change only these files (paths from the repository root): ${task.globs.join(', ')}. Changes anywhere else are refused or flagged.`,
    `Your current folder is a git worktree made for this task. Do not run git commit, push, checkout, branch, reset or stash: the coordinator commits your work when you report it done.`,
    `Do not install packages yourself; ask with the team-board tool request_install.`,
    checks.length > 0 ? `The integrator will check: ${checks.map(checkLine).join('; ')}. Do not edit those checks to make them pass.` : '',
    others.length > 0 ? `Other agents in the room: ${others.join(', ')}. Message them with post_message only when you need to.` : '',
    `When the task is complete, call the team-board tool report_done with task_id "${task.taskId}" and a short summary of what you changed. If you are blocked, call ask_human.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Commit messages. The author already says who ("Agent Rooms (codex)" for a
 * task's work, "Agent Rooms" for merges), so the message does not repeat it.
 * Only daemon-made parts (rule 7): the planner's title stays in the event log.
 */
export const commitMessages = {
  taskWork: (taskId: string) => `Work on task ${taskId}`,
  taskMerge: (taskId: string, owner: string) => `Merge task ${taskId} (${owner})`,
  apply: (branch: string) => `Merge the room's work into ${branch}`,
};

export class Dispatcher {
  readonly patches: PatchStore;
  private readonly starter: WorkStarter;
  private readonly now: () => Date;
  private readonly running = new Map<string, Running>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly activityListeners = new Set<(a: ChatActivity) => void>();
  private readonly finishedListeners = new Set<(roomId: string, taskId: string) => void>();
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];
  private readonly offDone: () => void;
  private stopped = false;

  constructor(
    private readonly daemon: Daemon,
    private readonly options: DispatcherOptions = {},
  ) {
    this.starter = options.starter ?? startWorkAgent;
    this.now = options.now ?? (() => new Date());
    this.patches = options.patches ?? new PatchStore(daemon.dataDir, this.now);
    this.offDone = daemon.board.onDoneReported((r) => this.onDoneReported(r.roomId, r.taskId));
    this.timers.push(setInterval(() => this.renewLeases(), options.renewEveryMs ?? RENEW_EVERY_MS));
    this.timers.push(setInterval(() => this.patches.prune(), PRUNE_EVERY_MS));
    for (const t of this.timers) t.unref?.();
  }

  /** Task agents' states, for the app (same stream as chat activity). */
  onActivity(listener: (a: ChatActivity) => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  /** Running task agents now, for one room or all. */
  activity(roomId?: string): ChatActivity[] {
    return [...this.running.values()].filter((r) => (!roomId || r.roomId === roomId) && r.agent && !r.ending).map((r) => this.activityOf(r, 'working'));
  }

  /** A task's work was committed and its session ended: it is ready for the integrator. */
  onTaskFinished(listener: (roomId: string, taskId: string) => void): () => void {
    this.finishedListeners.add(listener);
    return () => this.finishedListeners.delete(listener);
  }

  /** Whether the dispatcher still has this task (its agent, or its commit after report_done). */
  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  /** Start every task that is ready now (after a merge, its dependents). */
  advanceRoom(roomId: string): Promise<number> {
    return this.queue(roomId, () => this.advance(roomId));
  }

  /** Tasks running in a room (the chat service treats them as busy). */
  busy(roomId: string): boolean {
    return [...this.running.values()].some((r) => r.roomId === roomId);
  }

  // ─── Plans ──────────────────────────────────────────────────────────────

  /** Start an approved plan: record its tasks, make the integration branch, start every task that is ready. */
  runPlan(roomId: string, planId: string): Promise<{ started: number }> {
    return this.queue(roomId, async () => {
      if (this.stopped) throw new Error('the daemon is stopping');
      const plan = roomPlans(this.daemon.store, roomId).find((p) => p.planId === planId);
      if (!plan) throw new Error('no such plan in this room');
      if (plan.status !== 'approved') throw new Error(`this plan is ${plan.status}, not approved`);
      const room = this.roomOf(roomId);
      await this.daemon.worktrees.openRoom(roomId, room.repo);
      const approval = this.daemon.store.events(roomId).find((e) => e.type === 'plan' && e.payload.action === 'approved' && e.payload.plan_id === planId);
      await this.daemon.worktrees.ensureIntegration(roomId, approval ? [approval.id] : []);
      const tasks = roomTasks(this.daemon.store, roomId).filter((t) => t.planId === planId);
      this.daemon.store.transaction(() => {
        for (const t of tasks) {
          if (t.dispatched) continue;
          this.daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: approval ? [approval.id] : [], payload: { action: 'created', task_id: t.taskId } });
        }
      });
      return { started: await this.advance(roomId) };
    });
  }

  /** Try a failed or stopped task again, from a fresh worktree of the integration branch. */
  retry(roomId: string, taskId: string): Promise<void> {
    return this.queue(roomId, async () => {
      const task = roomTasks(this.daemon.store, roomId).find((t) => t.taskId === taskId);
      if (!task) throw new Error('no such task in this room');
      if (task.status !== 'failed' && task.status !== 'stopped') throw new Error(`the task is ${task.status}; only a failed or stopped task can be retried`);
      this.daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: [], payload: { action: 'created', task_id: taskId, note: 'retried by the owner' } });
      await this.advance(roomId);
    });
  }

  /** Start every dispatched task whose dependencies are merged and that is not running. Returns how many started. */
  private async advance(roomId: string): Promise<number> {
    const all = roomTasks(this.daemon.store, roomId);
    let started = 0;
    for (const task of all) {
      if (this.stopped || !task.dispatched || task.status !== 'planned' || this.running.has(task.taskId)) continue;
      if (waitingOn(task, all).length > 0) continue;
      const over = this.roomOverCap(roomId);
      if (over) {
        this.note(roomId, `Not starting "${task.title}": ${over}`);
        break;
      }
      if (await this.startTask(roomId, task)) started++;
    }
    return started;
  }

  // ─── One task ───────────────────────────────────────────────────────────

  private async startTask(roomId: string, task: TaskView): Promise<boolean> {
    const room = this.roomOf(roomId);
    const vendor = room.settings?.agents.find((a) => a.agent === task.owner)?.vendor;
    const r: Running = { roomId, task, vendor: vendor ?? 'claude', offs: [], turns: 0, costUsd: 0, nudges: 0, done: false, ending: false };
    this.running.set(task.taskId, r);
    try {
      if (!vendor) throw new Error(`${task.owner} is not an agent in this room`);
      const off = disabledReason(vendor);
      if (off) throw new Error(`${task.owner} cannot run tasks now. ${off}`);
      const { branch } = await this.daemon.worktrees.ensureIntegration(roomId);
      const created = this.daemon.store.events(roomId).filter((e) => e.type === 'task' && e.payload.task_id === task.taskId).at(-1);
      const chain = created ? [created.id] : [];
      const wt = await this.daemon.worktrees.create({ roomId, agent: task.owner, taskId: task.taskId, base: branch, causalChain: chain });
      const lease = this.daemon.store.transaction(() => {
        this.daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: chain, payload: { action: 'claimed', task_id: task.taskId, agent: task.owner } });
        const l = this.daemon.leases.request({ roomId, agent: task.owner, taskId: task.taskId, globs: task.globs, mode: 'write', ttlMs: LEASE_TTL_MS, causalChain: chain });
        if (l.granted) this.daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: chain, payload: { action: 'started', task_id: task.taskId, agent: task.owner } });
        return l;
      });
      if (!lease.granted) throw new Error(`its files are held by another task (${lease.conflicts.map((c) => c.agent).join(', ')})`);
      const checks = this.planTask(roomId, task)?.acceptance_checks ?? [];
      const others = (room.settings?.agents ?? []).map((a) => a.agent).filter((a) => a !== task.owner);
      const brief = taskBrief(task, checks, others);
      const agent = await this.starter(this.daemon, { roomId, agent: task.owner, vendor, worktree: wt.path, taskId: task.taskId, instructions: brief });
      r.agent = agent;
      if (r.ending || this.stopped) {
        await agent.stop().catch(() => undefined);
        return false;
      }
      r.offs.push(agent.adapter.onEvent((e) => this.onAgentEvent(r, e)));
      this.emit(this.activityOf(r, 'working'));
      // Board messages it missed while it was not running, then the task itself.
      this.daemon.board.deliverUnread(roomId, task.owner);
      void agent.send(`Start the task now.\n\n${brief}`, chain).catch((err: Error) => void this.end(roomId, task.taskId, 'failed', `The agent could not start its turn: ${err.message}`));
      return true;
    } catch (err) {
      await this.cleanUp(r, 'failed', `It could not start: ${(err as Error).message}`);
      return false;
    }
  }

  private onAgentEvent(r: Running, e: Parameters<Parameters<AgentAdapter['onEvent']>[0]>[0]): void {
    if (r.ending) return;
    if (e.type === 'turn_end') {
      r.turns += 1;
      r.costUsd += e.costUsd ?? 0;
      if (r.done) return void this.finishDone(r);
      const limits = taskLimits(this.roomOf(r.roomId).settings);
      if (r.turns >= limits.taskMaxTurns) return void this.end(r.roomId, r.task.taskId, 'failed', `It used its ${plural(limits.taskMaxTurns, 'turn', 'turns')} without finishing.`);
      if (r.costUsd >= limits.taskCostCapUsd && limits.taskCostCapUsd > 0) return void this.end(r.roomId, r.task.taskId, 'failed', `It reached the task cost cap of $${limits.taskCostCapUsd.toFixed(2)}.`);
      const over = this.roomOverCap(r.roomId);
      if (over) return void this.stopRoomTasks(r.roomId, 'failed', over);
      // The turn ended without report_done: remind it, a few times.
      if (r.nudges >= MAX_NUDGES) return void this.end(r.roomId, r.task.taskId, 'failed', 'Its agent kept stopping without reporting the task done.');
      r.nudges += 1;
      r.agent?.inject(
        `Your turn ended, but task ${r.task.taskId} is not reported done. If it is complete, call report_done with task_id "${r.task.taskId}" and a summary. Otherwise keep working on it, or call ask_human if you are blocked.`,
      );
    } else if (e.type === 'exit') {
      void this.end(r.roomId, r.task.taskId, 'failed', `Its agent's session ended unexpectedly${e.code !== null ? ` (exit code ${e.code})` : ''}.`);
    }
  }

  /** report_done: let the turn finish (briefly), then commit the work and end the session. */
  private onDoneReported(roomId: string, taskId: string): void {
    const r = this.running.get(taskId);
    if (!r || r.roomId !== roomId || r.ending) return;
    r.done = true;
    r.doneTimer = setTimeout(() => void this.finishDone(r), this.options.doneGraceMs ?? DONE_GRACE_MS);
    r.doneTimer.unref?.();
  }

  private finishDone(r: Running): Promise<void> {
    if (r.ending) return Promise.resolve();
    r.ending = true;
    if (r.doneTimer) clearTimeout(r.doneTimer);
    return this.queue(r.roomId, async () => {
      await this.stopAgent(r);
      const wt = this.daemon.store.read.worktrees({ roomId: r.roomId, taskId: r.task.taskId }).find((w) => w.status !== 'removed');
      let line: string;
      try {
        const commit = wt ? await this.daemon.worktrees.commitWork(wt, commitMessages.taskWork(r.task.taskId)) : undefined;
        line = commit ? `committed on its task branch (${commit.slice(0, 12)})` : 'no file changes to commit';
      } catch (err) {
        line = `its work could not be committed: ${(err as Error).message}`;
      }
      this.daemon.leases.releaseTask(r.roomId, r.task.taskId);
      this.running.delete(r.task.taskId);
      this.note(r.roomId, `${r.task.owner} reported "${r.task.title}" done: ${line}. The integrator checks it next, and merges only after your approval.`);
      for (const l of this.finishedListeners) {
        try {
          l(r.roomId, r.task.taskId);
        } catch {
          // A listener's failure never affects a task.
        }
      }
    });
  }

  // ─── Ending tasks ───────────────────────────────────────────────────────

  /** Fail or stop one task and clean up after it. */
  end(roomId: string, taskId: string, outcome: EndOutcome, note: string): Promise<void> {
    const r = this.running.get(taskId);
    if (r) {
      if (r.ending) return this.queue(roomId, async () => undefined);
      r.ending = true;
    }
    return this.queue(roomId, async () => {
      const task = r?.task ?? roomTasks(this.daemon.store, roomId).find((t) => t.taskId === taskId);
      if (!task) return;
      await this.cleanUp(r ?? { roomId, task, vendor: 'claude', offs: [], turns: 0, costUsd: 0, nudges: 0, done: false, ending: true }, outcome, note);
    });
  }

  /** Stop: every running task in the room is stopped and the ones not started yet are cancelled. */
  stopRoom(roomId: string, note = 'Stopped by you.'): Promise<number> {
    return this.stopRoomTasks(roomId, 'cancelled', note);
  }

  private async stopRoomTasks(roomId: string, outcome: EndOutcome, note: string): Promise<number> {
    const open = roomTasks(this.daemon.store, roomId).filter((t) => t.dispatched && (t.status === 'planned' || t.status === 'working'));
    await Promise.all(open.map((t) => this.end(roomId, t.taskId, outcome, note)));
    return open.length;
  }

  /**
   * The cleanup routine. Safe to repeat: each step checks what is left.
   * 1 stop the agent; 2 record the outcome and release leases together;
   * 3 save unfinished work as a patch; 4 remove worktree, git record, branch.
   */
  private async cleanUp(r: Running, outcome: EndOutcome, note: string): Promise<void> {
    r.ending = true;
    if (r.doneTimer) clearTimeout(r.doneTimer);
    const { roomId, task } = r;
    await this.stopAgent(r);
    const current = roomTasks(this.daemon.store, roomId).find((t) => t.taskId === task.taskId);
    let chain: string[] = [];
    if (current && (current.status === 'planned' || current.status === 'working' || current.status === 'verifying')) {
      const ended = this.daemon.store.transaction(() => {
        const e = this.daemon.store.append({ room_id: roomId, type: 'task', ...COORDINATOR, causal_chain: [], payload: { action: outcome, task_id: task.taskId, note: note.slice(0, 2_000) } }).event;
        this.daemon.leases.releaseTask(roomId, task.taskId, [e.id]);
        return e;
      });
      chain = [ended.id];
    } else {
      this.daemon.leases.releaseTask(roomId, task.taskId);
    }
    await this.removeWorktrees(roomId, task, chain);
    this.running.delete(task.taskId);
    this.emit(this.activityOf(r, 'stopped'));
  }

  /**
   * Save the work left in a task's worktrees, then remove them all (the
   * agent's and the integrator's). The integrator's worktree holds only a
   * candidate merge of that same work, so it is not saved. A worktree whose
   * work cannot be saved is kept, with the rest of the task's, and the room is told.
   */
  private async removeWorktrees(roomId: string, task: TaskView, chain: string[]): Promise<void> {
    const rows = this.daemon.store.read.worktrees({ roomId, taskId: task.taskId }).filter((w) => w.status !== 'removed');
    if (rows.length === 0) return;
    for (const row of rows) {
      if (row.status !== 'created' || row.agent === INTEGRATOR) continue;
      try {
        const work = await this.daemon.worktrees.workPatch(row);
        if (work) {
          const saved = this.patches.save(roomId, task.taskId, { agent: row.agent, title: task.title }, work.patch, work.files);
          this.note(
            roomId,
            `${row.agent}'s unfinished work on "${task.title}" is saved as a patch (${plural(saved.files, 'file', 'files')}), readable only by you, for 7 days. You can delete it from the plan board.` +
              (saved.secretWarning ? ' Warning: the patch contains something that looks like a secret. It is not shown here; check the patch before you share it.' : ''),
            chain,
          );
        }
      } catch (err) {
        this.note(roomId, `${row.agent}'s unfinished work on "${task.title}" could not be saved (${(err as Error).message}), so its worktree is kept at ${row.path}.`, chain);
        return;
      }
    }
    const report = await this.daemon.worktrees.removeTask(roomId, task.taskId, 'task ended', chain);
    for (const f of report.failed) this.note(roomId, `Could not remove ${f.path}: ${f.error}`, chain);
  }

  private async stopAgent(r: Running): Promise<void> {
    for (const off of r.offs.splice(0)) off();
    if (r.agent) await r.agent.stop().catch(() => undefined);
  }

  // ─── Caps, leases, recovery ─────────────────────────────────────────────

  /** Why the room may not run more task turns, or undefined. */
  private roomOverCap(roomId: string): string | undefined {
    const limits = taskLimits(this.roomOf(roomId).settings);
    const cost = this.daemon.store.read.budgets(roomId).reduce((n, b) => n + b.costUsd, 0);
    if (limits.roomCostCapUsd > 0 && cost >= limits.roomCostCapUsd) return `the room reached its cost cap of $${limits.roomCostCapUsd.toFixed(2)}.`;
    const turns = roomTasks(this.daemon.store, roomId).reduce((n, t) => n + t.turns, 0);
    if (turns >= limits.roomTaskMaxTurns) return `the room's tasks used their ${plural(limits.roomTaskMaxTurns, 'turn', 'turns')}.`;
    return undefined;
  }

  /** Keep running tasks' leases alive (coordinator only, 4 hours at most); a task whose lease runs out is failed. */
  renewLeases(): void {
    for (const r of this.running.values()) {
      if (r.ending || r.done) continue;
      for (const lease of this.daemon.store.read.leases(r.roomId).filter((l) => l.taskId === r.task.taskId && l.status === 'granted')) {
        const left = Date.parse(lease.expiresAt ?? '') - this.now().getTime();
        if (left > LEASE_TTL_MS / 2) continue;
        const renewed = this.daemon.leases.renew(r.roomId, lease.leaseId, LEASE_TTL_MS);
        if (!renewed && left <= 0) void this.end(r.roomId, r.task.taskId, 'failed', 'Its file lease reached the 4 hour limit.');
      }
    }
  }

  /**
   * After a restart: a task that was running has no agent any more, so it is
   * failed and cleaned up; a failed or stopped task whose worktree is still
   * there (cleanup cut short) is finished. Then ready tasks start.
   */
  async recover(): Promise<void> {
    this.patches.prune();
    for (const room of this.daemon.store.rooms()) {
      const roomId = room.roomId;
      const tasks = roomTasks(this.daemon.store, roomId);
      const leftovers = tasks.filter(
        (t) => t.status === 'working' || ((t.status === 'failed' || t.status === 'stopped') && this.daemon.store.read.worktrees({ roomId, taskId: t.taskId }).some((w) => w.status !== 'removed')),
      );
      if (leftovers.length === 0) continue;
      const repo = room.firstPin.type === 'repo' ? room.firstPin.payload.repo : '';
      try {
        await this.daemon.worktrees.openRoom(roomId, repo);
      } catch (err) {
        this.daemon.logger.warn('dispatcher: cannot open room to recover tasks', { roomId, error: (err as Error).message });
        continue;
      }
      for (const t of leftovers) await this.end(roomId, t.taskId, 'failed', 'The app stopped while this task was running.');
    }
  }

  /** Quit: every running task is stopped and cleaned up, then the timers end. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.offDone();
    for (const t of this.timers) clearInterval(t);
    const rooms = new Set([...this.running.values()].map((r) => r.roomId));
    await Promise.all([...rooms].map((roomId) => this.stopRoomTasks(roomId, 'cancelled', 'The app quit while this task was running.')));
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  private roomOf(roomId: string): { repo: string; settings?: RoomSettings } {
    const room = this.daemon.store.rooms().find((r) => r.roomId === roomId);
    if (!room) throw new Error('no such room');
    return { repo: room.firstPin.type === 'repo' ? room.firstPin.payload.repo : '', ...(room.settings ? { settings: room.settings } : {}) };
  }

  private planTask(roomId: string, task: TaskView) {
    return roomPlans(this.daemon.store, roomId)
      .find((p) => p.planId === task.planId)
      ?.tasks.find((t) => t.id === task.taskId);
  }

  /** A coordinator line in the room, for the owner. */
  private note(roomId: string, body: string, chain: string[] = []): StoredEvent | undefined {
    try {
      return this.daemon.store.append({ room_id: roomId, type: 'message', ...COORDINATOR, causal_chain: chain.slice(-64), payload: { kind: 'system', from: 'coordinator', to: 'owner', body: body.slice(0, 8_000) } }).event;
    } catch {
      return undefined;
    }
  }

  private activityOf(r: Running, state: ChatActivity['state']): ChatActivity {
    return { roomId: r.roomId, agent: r.task.owner, vendor: r.vendor, state, task: 'work' };
  }

  private emit(a: ChatActivity): void {
    for (const l of this.activityListeners) {
      try {
        l(a);
      } catch {
        // A listener's failure never affects a task.
      }
    }
  }

  /** One room's dispatcher work at a time, in order. */
  private queue<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      roomId,
      next.catch(() => undefined),
    );
    return next;
  }
}
