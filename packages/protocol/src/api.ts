/**
 * The daemon's API: every request a UI may make, every response, and every
 * message the daemon streams to it. Versioned and transport-neutral: the
 * desktop app carries it over Electron IPC today; the Phase 2 relay can
 * carry the same messages to a phone.
 *
 * Both sides parse every message with these schemas. A message that does not
 * parse is refused, never guessed at. Nothing here carries an API key back
 * out, and agent-written text in results stays untrusted data for the UI to
 * render as text only.
 */

import { z } from 'zod';
import { StoredEvent } from './events.js';
import { AgentId, AgentVendor, ChatSettings, CommitSha, PlanTask, RoomSettings, TaskReview, Uuid } from './payloads.js';

export const API_VERSION = 1;

const V = z.literal(API_VERSION);
const RequestId = z.number().int().nonnegative();
const LocalPath = z.string().min(1).max(4096);

export const ChatMode = z.enum(['auto', 'ask', 'compare', 'discuss']);
export type ChatMode = z.infer<typeof ChatMode>;

/** What the owner chooses when creating a room; the daemon adds trust and owner. */
export const NewRoom = RoomSettings.omit({ trust: true, owner: true });

const req = <M extends string, P extends z.ZodRawShape>(method: M, params: P) =>
  z.strictObject({ v: V, id: RequestId, method: z.literal(method), params: z.strictObject(params) });

export const ApiRequest = z.discriminatedUnion('method', [
  /** The daemon's state: version, build, and whether agent network is enforced (false until M1). */
  req('status', {}),
  req('rooms.list', {}),
  req('room.create', { repo: LocalPath, room: NewRoom }),
  /** A room's events in order, after `afterSeq`, at most `limit`. */
  req('timeline.page', { roomId: Uuid, afterSeq: z.number().int().nonnegative(), limit: z.number().int().min(1).max(500) }),
  req('approvals.waiting', { roomId: Uuid.optional() }),
  /** The owner's answer to a card. A typed confirmation must carry the exact `CONFIRM <code>`. */
  req('approval.answer', { requestId: Uuid, granted: z.boolean(), typed: z.string().max(64).optional() }),
  /**
   * The owner writes to the room. Chat modes: `auto` (mentioned agents answer, or
   * the planner routes), `ask` (only `to` answers), `compare` (everyone answers,
   * then a summary), `discuss` (agents answer each other for `rounds`, then a summary).
   */
  req('owner.message', {
    roomId: Uuid,
    to: z.union([AgentId, z.literal('all')]),
    body: z.string().min(1).max(16_000),
    mode: ChatMode.optional(),
    rounds: z.number().int().min(1).max(4).optional(),
  }),
  /** Interrupt every agent in the room and drop what was queued. */
  req('chat.stop', { roomId: Uuid }),
  /** Ask the room's planner for a plan toward `goal` (read-only; it calls propose_plan). */
  req('plan.start', { roomId: Uuid, goal: z.string().min(1).max(4_000) }),
  /** The room's plans, oldest first, with their status. */
  req('plans', { roomId: Uuid }),
  /** Approve or reject the latest proposed plan. A rejection's note goes to the planner for a revised version. */
  req('plan.decide', { roomId: Uuid, planId: Uuid, approve: z.boolean(), note: z.string().max(2_000).optional() }),
  /** Change the room's chat settings (profiles, turn limit, cost cap). */
  req('room.settings', { roomId: Uuid, chat: ChatSettings }),
  req('budgets', { roomId: Uuid }),
  /** Which vendor CLIs are installed and at which version (onboarding grows this in M4). */
  req('agents.status', {}),
  /** The room's agents and whether each can start now (installed, signed in or has a key). */
  req('room.agents', { roomId: Uuid }),
  /** Chat agents' current state (working, idle...), for one room or all. */
  req('chat.activity', { roomId: Uuid.optional() }),
  /** Start the tasks of an approved plan (approval starts them; this is for a plan approved before the dispatcher existed). */
  req('plan.run', { roomId: Uuid, planId: Uuid }),
  /** The room's tasks with their state, oldest plan first. */
  req('tasks', { roomId: Uuid }),
  /** Unfinished work saved from failed or stopped tasks (kept 7 days). */
  req('patches', { roomId: Uuid }),
  /** Delete one saved patch now. */
  req('patch.delete', { roomId: Uuid, taskId: Uuid }),
  /** Try a failed or stopped task again, from a fresh worktree. */
  req('task.retry', { roomId: Uuid, taskId: Uuid }),
  /** A task's merge review (M8): checks, flags, changes outside its files, and the full diff of the candidate merge. */
  req('merge.review', { roomId: Uuid, taskId: Uuid }),
  /** Show the merge card for a reviewed task again (after it expired), re-checking first if the integration branch moved. */
  req('merge.request', { roomId: Uuid, taskId: Uuid }),
  /** The room's integration branch, the owner's branches and checkout, and earlier applies with whether each can be undone. */
  req('apply.state', { roomId: Uuid }),
  /** Ask to bring the integration branch into one of the owner's branches (or a new one). Checked now; then a card. */
  req('apply.request', { roomId: Uuid, branch: z.string().min(1).max(200), create: z.boolean() }),
  /** Ask to undo an apply: reset the branch to where it was, only if nothing was added on top since. Checked now; then a card. */
  req('apply.undo', { roomId: Uuid, applyId: Uuid }),
]);
export type ApiRequest = z.infer<typeof ApiRequest>;
export type ApiMethod = ApiRequest['method'];
export type ApiParams<M extends ApiMethod> = Extract<ApiRequest, { method: M }>['params'];

export const ApiErrorCode = z.enum(['invalid_request', 'unknown_method', 'not_found', 'refused', 'failed', 'version']);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const ApiError = z.strictObject({ code: ApiErrorCode, message: z.string().max(2_000) });

export const ApiResponse = z.union([
  z.strictObject({ v: V, id: RequestId, ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ v: V, id: RequestId, ok: z.literal(false), error: ApiError }),
]);
export type ApiResponse = z.infer<typeof ApiResponse>;

// ─── Results ────────────────────────────────────────────────────────────────
//
// The UI parses every result with these. They are loose objects (a field a
// newer daemon adds is ignored) and give optional or newer fields a safe
// fallback, so a page and a daemon one version apart show what they can
// instead of breaking. The build stamp check (status.stamp) still asks for a
// rebuild when the two differ.

const Text = (max: number) => z.string().max(max);

export const StatusResult = z.object({
  version: Text(64),
  build: z.enum(['development', 'beta', 'release']).catch('development'),
  /** False until the egress proxy enforces each agent's network (M1): the UI shows the open-network warning. */
  egressEnforced: z.boolean().catch(false),
  /** The build the daemon was staged from (commit, plus a hash of uncommitted changes); the page compares its own. */
  stamp: Text(128).optional(),
});
export type StatusResult = z.infer<typeof StatusResult>;

export const RoomSummary = z.object({
  roomId: Uuid,
  repo: Text(4096).catch(''),
  /** The room's current settings (the latest change, else the first pin's). Absent for a room made before rooms had settings (the CLI demo). */
  room: RoomSettings.optional().catch(undefined),
  createdAt: Text(64).catch(''),
  lastSeq: z.number().int().nonnegative().catch(0),
  /** A proposed plan is waiting for the owner. */
  planWaiting: z.boolean().optional().catch(undefined),
});
export type RoomSummary = z.infer<typeof RoomSummary>;

/** Events stay unparsed here: the page parses each one, so one it cannot read does not hide the rest. */
export const TimelinePage = z.object({
  events: z.array(z.unknown()).max(10_000),
  /** Pass as afterSeq for the next page; equal to afterSeq when nothing is new. */
  nextSeq: z.number().int().nonnegative(),
});
export interface TimelinePage {
  events: StoredEvent[];
  nextSeq: number;
}

const Count = z.number().nonnegative().catch(0);
export const BudgetRow = z.object({ agent: Text(64), turns: Count, inputTokens: Count, outputTokens: Count, costUsd: Count });
export type BudgetRow = z.infer<typeof BudgetRow>;

export const AgentStatus = z.object({
  vendor: AgentVendor,
  installed: z.boolean().catch(false),
  version: Text(128).optional().catch(undefined),
  /** The version is in the compat matrix. */
  verified: z.boolean().catch(false),
  /** Hidden unless the owner turns on experimental agents. */
  experimental: z.boolean().catch(false),
  /** Shown, but cannot be picked (for example, turned off until a vendor problem is fixed). */
  disabled: Text(300).optional().catch(undefined),
  problem: Text(1_000).optional().catch(undefined),
});
export type AgentStatus = z.infer<typeof AgentStatus>;

export const RoomAgent = z.object({
  agent: Text(64),
  vendor: AgentVendor,
  readiness: z.enum(['ready', 'needs_login', 'not_installed', 'unavailable', 'disabled']).catch('unavailable'),
  problem: Text(1_000).optional().catch(undefined),
  /** What the agent is good at in this room (the router reads it). */
  profile: Text(1_000).catch(''),
});
export type RoomAgent = z.infer<typeof RoomAgent>;

/** A chat agent's state. `failed`: it could not start (see `error`). */
export const ChatState = z.enum(['starting', 'working', 'idle', 'stopped', 'failed']);
export type ChatState = z.infer<typeof ChatState>;

/** One chat agent now. `draft` is the reply so far (agent-written, scrubbed, untrusted). */
export const ChatActivity = z.strictObject({
  roomId: Uuid,
  agent: AgentId,
  vendor: AgentVendor,
  state: ChatState,
  /** What the current turn is for: an answer, choosing who answers, or a summary. */
  task: z.enum(['answer', 'route', 'summary', 'plan', 'work']).optional(),
  draft: z.string().max(8_192).optional(),
  error: z.string().max(1_000).optional(),
});
export type ChatActivity = z.infer<typeof ChatActivity>;

/** A plan as the app shows it. Titles, globs, checks and the summary are the planner's (untrusted). */
export const PlanWire = z.object({
  planId: Uuid,
  version: z.number().int().positive(),
  status: z.enum(['proposed', 'approved', 'rejected', 'superseded']),
  proposedBy: Text(64).catch('planner'),
  proposedAt: Text(64).catch(''),
  decidedAt: Text(64).optional().catch(undefined),
  note: Text(2_000).optional().catch(undefined),
  summary: Text(8_000).optional().catch(undefined),
  tasks: z.array(PlanTask).max(100),
});
export type PlanWire = z.infer<typeof PlanWire>;

/** A task as the app shows it. The title and summary are agent-written (untrusted). */
export const TaskWire = z.object({
  taskId: Uuid,
  planId: Uuid,
  title: Text(200),
  owner: Text(64),
  globs: z.array(Text(512)).max(64).catch([]),
  dependsOn: z.array(Uuid).max(64).catch([]),
  /** planned: waiting to start (or for the tasks it depends on); working; verifying: done reported, waiting for the integrator (M8); done; failed; stopped. */
  status: z.enum(['planned', 'working', 'verifying', 'done', 'failed', 'stopped']).catch('planned'),
  /** Why it failed or stopped, or what blocks it (coordinator text). */
  note: Text(2_000).optional().catch(undefined),
  summary: Text(8_000).optional().catch(undefined),
  turns: z.number().int().nonnegative().catch(0),
  costUsd: z.number().nonnegative().catch(0),
  /** Its plan has been started (approval, or plan.run). */
  dispatched: z.boolean().catch(false),
  /** The integrator's latest review (M8). Check output in it is untrusted. */
  review: TaskReview.optional().catch(undefined),
  /** Merged: the integration branch's commit after the merge. */
  mergedCommit: z.string().max(64).optional().catch(undefined),
});
export type TaskWire = z.infer<typeof TaskWire>;

/** One changed file of a candidate merge, as a unified diff (the task's code: untrusted text). */
export const DiffFile = z.object({
  path: Text(4096),
  change: z.enum(['added', 'modified', 'deleted', 'other']).catch('other'),
  patch: Text(400_000).catch(''),
  binary: z.boolean().catch(false),
  /** Cut to fit; the full change is on the task's branch. */
  truncated: z.boolean().catch(false),
});
export type DiffFile = z.infer<typeof DiffFile>;

export const MergeReviewResult = z.object({
  taskId: Uuid,
  review: TaskReview,
  /** The integration branch moved since this review: it is checked again before any merge. */
  stale: z.boolean().catch(false),
  diff: z.array(DiffFile).max(2_000),
  /** Some files' diffs were left out to fit. */
  diffTruncated: z.boolean().catch(false),
});
export type MergeReviewResult = z.infer<typeof MergeReviewResult>;

/** An earlier apply to one of the owner's branches. */
export const ApplyWire = z.object({
  applyId: Uuid,
  branch: Text(200),
  mode: z.enum(['new', 'fast_forward', 'merge']).catch('merge'),
  before: Text(64).optional().catch(undefined),
  after: Text(64),
  at: Text(64).catch(''),
  undone: z.boolean().catch(false),
  /** Undo is possible now: the branch is still exactly where the apply left it (and, if checked out, its folder is clean). */
  canUndo: z.boolean().catch(false),
  undoProblem: Text(1_000).optional().catch(undefined),
});
export type ApplyWire = z.infer<typeof ApplyWire>;

export const BranchWire = z.object({
  name: Text(200),
  commit: Text(64),
  /** Checked out in the owner's main folder. */
  current: z.boolean().catch(false),
  /** Checked out in another folder (a git worktree of the owner's). */
  checkedOutAt: Text(4096).optional().catch(undefined),
});
export type BranchWire = z.infer<typeof BranchWire>;

export const ApplyState = z.object({
  /** Absent until the room's plan started. */
  integration: z
    .object({
      branch: Text(200),
      commit: Text(64),
      baseCommit: Text(64),
      /** Commits on it since the plan's starting commit. */
      commits: z.number().int().nonnegative().catch(0),
    })
    .optional()
    .catch(undefined),
  /** Tasks merged into it. */
  mergedTasks: z.number().int().nonnegative().catch(0),
  /** The owner's main folder: its branch and whether it has uncommitted changes. */
  checkout: z.object({ branch: Text(200).optional().catch(undefined), clean: z.boolean().catch(false), problem: Text(1_000).optional().catch(undefined) }),
  branches: z.array(BranchWire).max(500).catch([]),
  applies: z.array(ApplyWire).max(500).catch([]),
});
export type ApplyState = z.infer<typeof ApplyState>;

/** Unfinished work of a failed or stopped task, saved as a patch readable only by the owner. */
export const PatchWire = z.object({
  taskId: Uuid,
  agent: Text(64),
  title: Text(200).catch(''),
  savedAt: Text(64),
  expiresAt: Text(64),
  files: z.number().int().nonnegative().catch(0),
  bytes: z.number().int().nonnegative().catch(0),
  /** The patch was scanned and something in it looks like a secret (the match is never shown). */
  secretWarning: z.boolean().catch(false),
  path: Text(4096),
});
export type PatchWire = z.infer<typeof PatchWire>;

// ─── Stream ─────────────────────────────────────────────────────────────────

export const CardSubject = z.strictObject({
  /** install_scripts: the checks failed with install scripts off; run them (sandboxed) and check again? */
  kind: z.enum(['merge', 'apply', 'undo', 'install_scripts']),
  taskId: Uuid.optional(),
  /** merge: the candidate merge commit the review shows; apply: the commit the branch moves to. */
  commit: CommitSha.optional(),
  applyId: Uuid.optional(),
  branch: z.string().max(200).optional(),
});
export type CardSubject = z.infer<typeof CardSubject>;

/** An approval card as the UI shows it. Agent-written fields are untrusted. */
export const ApprovalCardWire = z.strictObject({
  requestId: Uuid,
  roomId: Uuid,
  agent: z.string().max(64),
  category: z.string().max(64),
  ruleId: z.string().max(64),
  reason: z.string().max(2_000),
  action: z.string().max(65_536),
  cwd: z.string().max(4096),
  typedCode: z.string().max(16).optional(),
  scope: z.enum(['once', 'room']),
  expiresAt: z.string().max(64),
  details: z.array(z.string().max(4_096)).max(32).optional(),
  /** What the card decides, when it is a coordinator step the app shows its own way: a merge (with its review), an apply, or an undo. */
  subject: CardSubject.optional(),
  chain: z.array(StoredEvent).max(128),
  remote: z.boolean(),
});
export type ApprovalCardWire = z.infer<typeof ApprovalCardWire>;

export const ApiStream = z.discriminatedUnion('stream', [
  /** Every event the daemon commits, after the commit. */
  z.strictObject({ v: V, stream: z.literal('event'), event: StoredEvent }),
  z.strictObject({ v: V, stream: z.literal('card'), card: ApprovalCardWire }),
  z.strictObject({ v: V, stream: z.literal('activity'), activity: ChatActivity }),
  z.strictObject({ v: V, stream: z.literal('notice'), notice: z.strictObject({ roomId: Uuid, agent: z.string().max(64), title: z.string().max(200), body: z.string().max(8_000) }) }),
]);
export type ApiStream = z.infer<typeof ApiStream>;
