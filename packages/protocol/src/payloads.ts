/**
 * Event payloads, one schema per event type. Every object is strict: an
 * unknown key is a validation error, not something carried along unread.
 */

import { z } from 'zod';
import { globError } from './globs.js';
import { AGENT_ID_RE, UUID_RE } from './ids.js';
import { findUnsafePathChar, isDaemonBranchName, isIntegrationBranchName, isOwnerBranchName } from './validators.js';

export const AgentId = z.string().regex(AGENT_ID_RE, 'agent id must match ^[a-z][a-z0-9-]{0,31}$');
export const Uuid = z.string().regex(UUID_RE, 'must be a lower-case UUID');
export const IsoTime = z.iso.datetime({ offset: false });

/** A full git object id: 40 hex digits (SHA-1) or 64 (SHA-256). */
export const CommitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'must be a full git object id');

/** 32 KiB of text. Bodies are untrusted and scrubbed before they are stored. */
export const MAX_BODY_CHARS = 32_768;
const Body = z.string().max(MAX_BODY_CHARS);

/** A glob relative to the worktree root, e.g. `src/**`, in the grammar of globs.ts. */
export const RepoGlob = z.string().superRefine((glob, ctx) => {
  const error = globError(glob);
  if (error) ctx.addIssue({ code: 'custom', message: error });
});

// ─── message ────────────────────────────────────────────────────────────────

export const MessagePayload = z.strictObject({
  kind: z.enum(['board', 'chat', 'system']),
  from: z.union([AgentId, z.literal('owner'), z.literal('coordinator')]),
  to: z.union([AgentId, z.literal('all'), z.literal('owner')]),
  body: Body,
  thread_id: Uuid.optional(),
  /** Only an owner message may interrupt a turn; everything else waits for the boundary. */
  urgent: z.boolean().optional(),
});

// ─── plan ───────────────────────────────────────────────────────────────────

/** An acceptance check the integrator runs. Mirrors the engine's verify contract. */
export const AcceptanceCheck = z.strictObject({
  id: z.string().max(64).optional(),
  required: z.boolean().optional(),
  spec: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('command'),
      cmd: z.string().min(1).max(256),
      args: z.array(z.string().max(4096)).max(64),
      timeoutMs: z.number().int().positive().optional(),
    }),
    z.strictObject({
      type: z.literal('http'),
      url: z.url(),
      expectStatus: z.number().int().optional(),
    }),
    z.strictObject({
      type: z.literal('file'),
      path: z.string().min(1).max(512),
      exists: z.boolean().optional(),
      matches: z.string().max(1024).optional(),
    }),
    z.strictObject({
      type: z.literal('diff_policy'),
      maxFiles: z.number().int().positive().optional(),
      forbidPaths: z.array(RepoGlob).optional(),
      requirePaths: z.array(RepoGlob).optional(),
    }),
  ]),
});

export const PlanTask = z.strictObject({
  id: Uuid,
  title: z.string().min(1).max(200),
  owner_agent: AgentId,
  allowed_globs: z.array(RepoGlob).min(1).max(64),
  depends_on: z.array(Uuid).max(64),
  acceptance_checks: z.array(AcceptanceCheck).max(32),
});

export const PlanPayload = z.strictObject({
  action: z.enum(['proposed', 'edited', 'approved', 'rejected']),
  plan_id: Uuid,
  version: z.number().int().positive(),
  tasks: z.array(PlanTask).max(100),
  /** proposed: the planner's short summary (agent text, untrusted). */
  summary: z.string().max(2_000).optional(),
  /** rejected: the owner's reason, which the planner gets for its next version. */
  note: z.string().max(2_000).optional(),
});

// ─── task ───────────────────────────────────────────────────────────────────

/**
 * Agents only ask (`claim_requested`, `handoff_requested`, `done_reported`);
 * every outcome comes from the coordinator. A done report starts
 * verification; only the coordinator marks a task done.
 */
export const AGENT_TASK_ACTIONS = ['claim_requested', 'handoff_requested', 'done_reported'] as const;

const RepoPath = z.string().min(1).max(4096);

/**
 * What the integrator found for a task (M8), recorded on `verified`: the
 * candidate merge (the task's work merged onto the integration branch in the
 * integrator's own worktree), every changed file, the merge flags, changes
 * outside the task's files, check files the task changed (the checks ran
 * with the earlier version), and each acceptance check's outcome. Check
 * output is the checked code's own output (untrusted, scrubbed).
 */
export const TaskReview = z.strictObject({
  /** Every required check passed and the merge had no conflicts. */
  ok: z.boolean(),
  /** The integration branch's commit the review was made against. */
  integration_commit: CommitSha,
  /** The task branch's commit that was merged. */
  task_commit: CommitSha.optional(),
  /** The candidate merge commit; merging moves the integration branch to exactly this. */
  merge_commit: CommitSha.optional(),
  files: z.array(z.strictObject({ path: RepoPath, change: z.enum(['added', 'modified', 'deleted', 'other']) })).max(2_000),
  flags: z.array(z.strictObject({ path: RepoPath, reason: z.string().max(300) })).max(500),
  out_of_lease: z.array(RepoPath).max(500),
  /** Vendor state left out of the merge (policy/paths.ts VENDOR_STATE_PATHS). */
  vendor_state: z.array(RepoPath).max(100),
  /** Check files the task changed; the checks ran with the version from before this task. */
  protected: z.array(z.strictObject({ path: RepoPath, reason: z.string().max(300) })).max(200),
  /** Files that conflict with the integration branch (the merge was not made). */
  conflicts: z.array(RepoPath).max(500).optional(),
  checks: z
    .array(
      z.strictObject({
        id: z.string().max(64).optional(),
        label: z.string().max(400),
        required: z.boolean(),
        outcome: z.enum(['passed', 'failed', 'not_run']),
        output: z.string().max(4_000).optional(),
        ms: z.number().int().nonnegative().optional(),
      }),
    )
    .max(32),
  /** Why the review could not be made, when it could not. */
  problem: z.string().max(2_000).optional(),
  /** The project's dependencies for the checks: installed from the lockfile (or the cache), not needed, skipped (why), or failed. */
  deps: z
    .strictObject({
      status: z.enum(['none', 'installed', 'cached', 'skipped', 'failed']),
      packages: z.number().int().nonnegative().optional(),
      /** none: no package has install scripts; off: not run; ran: the owner allowed them; declined: the owner said no. */
      scripts: z.enum(['none', 'off', 'ran', 'declined']).optional(),
      note: z.string().max(1_000).optional(),
    })
    .optional(),
});
export const TaskPayload = z.strictObject({
  action: z.enum([
    'created',
    ...AGENT_TASK_ACTIONS,
    'claimed',
    'claim_denied',
    'started',
    'handed_off',
    'handoff_denied',
    /** The integrator's review (M8): checks run, candidate merge made. The task stays verifying until the owner approves the merge. */
    'verified',
    'done',
    'failed',
    'cancelled',
  ]),
  task_id: Uuid,
  agent: AgentId.optional(),
  to: AgentId.optional(),
  note: Body.optional(),
  summary: Body.optional(),
  /** verified: the review. */
  review: TaskReview.optional(),
  /** done: the integration branch's commit after the merge. */
  commit: CommitSha.optional(),
});

// ─── lease ──────────────────────────────────────────────────────────────────

export const LeasePayload = z
  .strictObject({
    action: z.enum(['requested', 'granted', 'denied', 'released', 'expired']),
    lease_id: Uuid,
    task_id: Uuid.optional(),
    agent: AgentId,
    globs: z.array(RepoGlob).min(1).max(64),
    mode: z.enum(['read', 'write']),
    expires_at: IsoTime.optional(),
    /** On a denial: the held leases the request overlapped. */
    conflicts_with: z.array(Uuid).max(64).optional(),
  })
  .refine((l) => l.conflicts_with === undefined || l.action === 'denied', {
    message: 'only a denied lease names conflicts',
  })
  .refine((l) => l.action !== 'granted' || l.expires_at !== undefined, {
    message: 'a granted lease has an expiry',
  });

// ─── worktree ───────────────────────────────────────────────────────────────


/** An absolute local path the daemon passes to git, free of the characters rule 7 refuses. */
export const LocalPath = z
  .string()
  .min(1)
  .max(4096)
  .superRefine((p, ctx) => {
    if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) ctx.addIssue({ code: 'custom', message: 'path must be absolute' });
    const bad = findUnsafePathChar(p);
    if (bad) ctx.addIssue({ code: 'custom', message: `path contains a refused character (${bad})` });
  });

/**
 * A task's git worktree and branch. `allocated` is written before git runs and
 * `created` after, so a crash in between leaves a record that startup cleans up.
 * `removed` means the worktree folder and the branch are both gone.
 */
export const WorktreePayload = z.strictObject({
  action: z.enum(['allocated', 'created', 'removed']),
  task_id: Uuid,
  agent: AgentId,
  branch: z.string().refine(isDaemonBranchName, 'branch must be room/<room>/<agent>/<task>'),
  path: LocalPath,
  repo: LocalPath,
  base_commit: CommitSha,
  reason: z.string().max(1024).optional(),
});

// ─── repo ───────────────────────────────────────────────────────────────────

/**
 * The git config a room's repository had when the room was first opened.
 * Filter drivers, diff drivers, textconv, core.sshCommand and submodule
 * settings can run commands, so a changed config stops git for the room
 * until the owner approves a re-pin (`repinned`, caused by that approval).
 */
/** The vendors an agent can run on. */
export const AGENT_VENDORS = ['claude', 'codex', 'grok', 'opencode', 'gemini', 'agy'] as const;
export const AgentVendor = z.enum(AGENT_VENDORS);

/** Room chat settings. Defaults live in the daemon (chat/settings.ts). */
export const ChatSettings = z.strictObject({
  /** Strengths per agent, in the owner's words; the router reads them. */
  profiles: z.record(AgentId, z.string().max(300)).optional(),
  /** Agent turns one owner message may cause, routing and summaries included. */
  maxTurns: z.number().int().min(1).max(20).optional(),
  /** Stop starting turns, and stop every task, once the room's reported cost (chat and tasks) reaches this (USD). */
  costCapUsd: z.number().min(0).max(1_000).optional(),
  /** Turns one task's agent may take before the task is stopped. */
  taskMaxTurns: z.number().int().min(1).max(500).optional(),
  /** Reported cost one task may reach before it is stopped (USD). */
  taskCostCapUsd: z.number().min(0).max(1_000).optional(),
  /** Turns all of a room's tasks together may take. */
  roomTaskMaxTurns: z.number().int().min(1).max(5_000).optional(),
});
export type ChatSettings = z.infer<typeof ChatSettings>;

/**
 * A room's settings, recorded with its first pin (the room's first event):
 * its name, the agents in it and which plans, its trust level and its owner.
 * Phase 2 rooms (friends) keep the same shape with another trust level.
 */
export const RoomSettings = z.strictObject({
  name: z.string().min(1).max(120),
  agents: z
    .array(z.strictObject({ agent: AgentId, vendor: AgentVendor }))
    .min(1)
    .max(8)
    .refine((a) => new Set(a.map((x) => x.agent)).size === a.length, 'agent ids must be unique'),
  planner: AgentId,
  trust: z.enum(['own', 'collab', 'delegate']),
  owner: z.string().min(1).max(128),
  /** Chat mode: what each agent is good at (for routing), and the limits per message. */
  chat: ChatSettings.optional(),
});

export const RepoPayload = z
  .strictObject({
    /** `settings_changed`: the owner changed the room's settings; the pin itself (repo, fingerprint, config) is copied unchanged. */
    /**
     * `applied`: with the owner's approval, the integration branch was brought
     * into one of the owner's branches (`target_branch`), which was at
     * `before_commit` (absent for a new branch) and is now at `after_commit`.
     * `apply_undone`: that apply (`apply_id`, the `applied` event) was undone,
     * the branch reset to `before_commit` (or deleted, for a new branch).
     */
    action: z.enum(['pinned', 'repinned', 'settings_changed', 'integration_created', 'applied', 'apply_undone']),
    repo: LocalPath,
    /** sha256 of the raw local config listing, included files expanded. */
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest'),
    /** The listing as `key=value` lines, secrets scrubbed, for showing what changed. */
    config: Body,
    /** On the first pin of a room created by the app: the room's settings. */
    room: RoomSettings.optional(),
    /** integration_created: the room's integration branch and the commit it starts from (never the owner's own branch). */
    branch: z.string().refine(isIntegrationBranchName, 'branch must be room/<room>/integration').optional(),
    base_commit: CommitSha.optional(),
    target_branch: z.string().refine(isOwnerBranchName, 'not a branch name Agent Rooms writes to').optional(),
    mode: z.enum(['new', 'fast_forward', 'merge']).optional(),
    before_commit: CommitSha.optional(),
    after_commit: CommitSha.optional(),
    apply_id: Uuid.optional(),
  })
  .refine((r) => !r.room || r.room.agents.some((a) => a.agent === r.room!.planner), { message: 'the planner must be one of the room agents' })
  .refine((r) => r.action !== 'settings_changed' || r.room !== undefined, { message: 'a settings change carries the settings' })
  .refine((r) => (r.action === 'integration_created') === (r.branch !== undefined && r.base_commit !== undefined), {
    message: 'only integration_created carries a branch and a base commit, and it carries both',
  })
  .refine((r) => (r.action === 'applied' || r.action === 'apply_undone') === (r.target_branch !== undefined && r.after_commit !== undefined && r.mode !== undefined), {
    message: 'only an apply (or its undo) names a target branch, a mode and the commit after, and it names all three',
  })
  .refine((r) => (r.action === 'apply_undone') === (r.apply_id !== undefined), { message: 'only an undo names the apply it undoes' })
  .refine((r) => r.mode !== 'new' || r.before_commit === undefined, { message: 'a new branch has no commit before' });

// ─── tool_request / decision / approval ─────────────────────────────────────

export const ACTION_CLASSES = [
  'file_read',
  'file_write',
  'shell',
  'network',
  'package_install',
  'secret',
  'merge',
  'push',
  'mcp',
  'other',
] as const;
export const ActionClass = z.enum(ACTION_CLASSES);

export const ToolRequestPayload = z.strictObject({
  request_id: Uuid,
  agent: AgentId,
  engine: z.enum(['claude', 'codex', 'acp']),
  /** The engine's own id for the call: tool_use_id, item id or ACP toolCallId. */
  vendor_ref: z.string().min(1).max(256),
  action_class: ActionClass,
  tool: z.string().min(1).max(256),
  /** Present when the request is a command we could split into argv. */
  argv: z.array(z.string().max(4096)).max(256).optional(),
  /** What the approval card shows. Untrusted agent text. */
  display: Body,
  cwd: z.string().min(1).max(4096),
  paths: z.array(z.string().max(4096)).max(256).optional(),
  /** The vendor payload as JSON text, cut to fit. For audit, never parsed back into an action. */
  raw_truncated: Body,
});

export const TrustLevel = z.enum(['own', 'collab', 'delegate']);
export const Taint = z.enum(['local', 'remote']);

/**
 * How long an allow lasts. Only the policy engine sets it, on a coordinator
 * decision event; nothing an agent sends carries a scope. `room` grants come
 * from the approval matrix (e.g. a package install approved once per room).
 */
export const GrantScope = z.enum(['once', 'room']);

export const DecisionPayload = z
  .strictObject({
    request_id: Uuid,
    outcome: z.enum(['allow', 'deny', 'ask', 'ask_typed']),
    rule_id: z.string().min(1).max(128),
    reason: z.string().max(1024),
    trust: TrustLevel,
    taint: Taint,
    /** Present on an allow. */
    scope: GrantScope.optional(),
    /** The approval event whose room grant this allow relies on, if any. */
    grant_id: Uuid.optional(),
    /**
     * sha256 of the normalized action. A room grant covers exactly this key,
     * never a broader pattern.
     */
    action_key: z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest').optional(),
  })
  .refine((d) => d.outcome === 'allow' || (d.scope === undefined && d.grant_id === undefined), {
    message: 'only an allow carries a scope or a grant',
  })
  .refine((d) => d.grant_id === undefined || d.scope === 'room', {
    message: 'an allow that relies on a grant is room-scoped',
  });

export const ApprovalPayload = z.strictObject({
  action: z.enum(['requested', 'granted', 'denied', 'expired']),
  request_id: Uuid,
  expires_at: IsoTime,
  approver: z
    .strictObject({
      kind: z.enum(['cli', 'desktop', 'device']),
      id: z.string().min(1).max(128),
    })
    .optional(),
  scope: GrantScope,
  typed_confirm: z.boolean().optional(),
  /** Phase 1: the mobile device that signed a granted or denied approval. */
  device_id: z.string().max(128).optional(),
  /** Phase 1: Ed25519 signature over the approval, base64url. */
  signature: z.string().max(256).optional(),
});

// ─── agent ──────────────────────────────────────────────────────────────────

export const AgentPayload = z
  .strictObject({
  /**
   * `inbox_read`: the agent has been given every board message up to
   * `read_through_seq`, by read_inbox or by delivery at a turn boundary.
   */
  /**
   * `install_completed` / `install_failed`: the daemon ran (or could not run)
   * an approved package install in the agent's worktree.
   * `out_of_lease_change`: after a turn, the worktree had changes no write
   * lease of the agent covers (the second layer behind each sandbox).
   */
  action: z.enum(['started', 'stopped', 'turn_completed', 'error', 'inbox_read', 'install_completed', 'install_failed', 'out_of_lease_change']),
  agent: AgentId,
  engine: z.enum(['claude', 'codex', 'acp']),
  /** The task the session works on (absent for chat sessions). */
  task_id: Uuid.optional(),
  /** The vendor's session or thread id. The transcript stays in the vendor's own store. */
  vendor_session_ref: z.string().max(256).optional(),
  usage: z
    .strictObject({
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
      cost_usd: z.number().nonnegative(),
      /** Of `input`, how many were read from the vendor's prompt cache. */
      cached_input: z.number().int().nonnegative().optional(),
    })
    .optional(),
  error: z.string().max(1024).optional(),
  /** install_*: what the daemon installed, built from the request's fields (never an agent's command). */
  install: z
    .strictObject({
      manager: z.literal('npm'),
      /** The requested package; absent for the project's own dependencies. */
      name: z.string().max(214).optional(),
      version: z.string().max(256).optional(),
      registry: z.string().max(256),
      scripts_ran: z.boolean(),
      /** package.json `scripts` after the install: the next card's baseline. */
      package_scripts: z.record(z.string().max(256), z.string().max(4096)).optional(),
    })
    .optional(),
  /** out_of_lease_change: worktree-relative paths no write lease covers. */
  paths: z.array(z.string().max(4096)).max(256).optional(),
  read_through_seq: z.number().int().positive().optional(),
})
  .refine((a) => (a.action === 'inbox_read') === (a.read_through_seq !== undefined), {
    message: 'an inbox_read event, and only one, carries read_through_seq',
  });

export type MessagePayload = z.infer<typeof MessagePayload>;
export type PlanPayload = z.infer<typeof PlanPayload>;
export type PlanTask = z.infer<typeof PlanTask>;
export type AcceptanceCheck = z.infer<typeof AcceptanceCheck>;
export type TaskPayload = z.infer<typeof TaskPayload>;
export type TaskReview = z.infer<typeof TaskReview>;
export type LeasePayload = z.infer<typeof LeasePayload>;
export type RepoPayload = z.infer<typeof RepoPayload>;
export type RoomSettings = z.infer<typeof RoomSettings>;
export type AgentVendor = z.infer<typeof AgentVendor>;
export type WorktreePayload = z.infer<typeof WorktreePayload>;
export type ToolRequestPayload = z.infer<typeof ToolRequestPayload>;
export type ActionClass = z.infer<typeof ActionClass>;
export type DecisionPayload = z.infer<typeof DecisionPayload>;
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;
export type AgentPayload = z.infer<typeof AgentPayload>;
export type TrustLevel = z.infer<typeof TrustLevel>;
export type Taint = z.infer<typeof Taint>;
export type GrantScope = z.infer<typeof GrantScope>;
