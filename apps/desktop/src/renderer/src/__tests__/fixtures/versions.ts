/**
 * Recordings of what each earlier daemon wrote and answered, one per version
 * of the app, plus one from an imagined newer daemon. replay.test.tsx renders
 * every screen of each. Shapes follow the commits that introduced them:
 *
 * - phase0: the CLI demo (v0.0.1). Rooms without settings; board messages,
 *   tasks, leases, worktrees, an npm install, an approval.
 * - m5: the first app (6da214e). Rooms with settings but no chat settings;
 *   room.agents without `profile`; status without a build stamp.
 * - chat: chat mode (0f849bb). Chat messages, coordinator notes, a change
 *   outside the lease, turn usage, chat activity without `task`.
 * - conversation: routing and limits (2b9cb24). A settings change with chat
 *   settings, a "Routed to" note, a stop note, activity with `task`.
 * - m6: plans (59ec767). A plan proposed with a summary, rejected with a
 *   note, superseded, approved; planWaiting on the room.
 * - m7: tasks (2026-11-15). An integration branch, a task started and
 *   stopped, its lease released, a saved patch with a secret warning.
 * - m8: the integrator (2026-11-15). A task reviewed and merged (with a
 *   review on `verified` and the commit on `done`), a dependent task whose
 *   check failed, an apply to a new branch and its undo.
 * - newer: fields and values this page does not know (an unknown event
 *   type, extra fields, an unknown readiness). Must not break the window.
 */
import type { Recording } from '../replay-harness';

const ROOM = '01a1e000-0000-7000-8000-000000000001';
const ROOM2 = '01a1e000-0000-7000-8000-000000000002';
const TASK1 = '01a1e000-0000-7000-8000-0000000000a1';
const TASK2 = '01a1e000-0000-7000-8000-0000000000a2';
const PLAN1 = '01a1e000-0000-7000-8000-0000000000b1';
const PLAN2 = '01a1e000-0000-7000-8000-0000000000b2';
const REQ1 = '01a1e000-0000-7000-8000-0000000000c1';
const REQ2 = '01a1e000-0000-7000-8000-0000000000c2';
const LEASE1 = '01a1e000-0000-7000-8000-0000000000d1';
const SHA = 'a'.repeat(40);
const FP = 'f'.repeat(64);
const REPO = '/Users/someone/code/todo';
const WT = '/Users/someone/.agent-rooms-worktrees';

type Actor = { kind: 'human'; id: 'owner' } | { kind: 'agent'; id: string } | { kind: 'coordinator'; id: 'coordinator' };
const OWNER: Actor = { kind: 'human', id: 'owner' };
const COORD: Actor = { kind: 'coordinator', id: 'coordinator' };
const agent = (id: string): Actor => ({ kind: 'agent', id });

/** A room's events, numbered from 1, with valid-looking ids and hashes. */
function room(roomId: string, list: Array<[type: string, actor: Actor, payload: Record<string, unknown>]>, start = Date.parse('2026-11-12T10:00:00.000Z')) {
  return list.map(([type, actor, payload], i) => ({
    schema_version: 1,
    id: `${roomId.slice(0, 24)}${String(i + 1).padStart(12, '0')}`,
    room_id: roomId,
    seq: i + 1,
    ts: new Date(start + i * 30_000).toISOString(),
    type,
    origin: actor.kind === 'agent' ? 'own_agent' : 'owner',
    actor,
    causal_chain: [],
    taint: 'local',
    prev_hash: '0'.repeat(64),
    hash: String((i % 9) + 1).repeat(64),
    payload,
  }));
}

const settings = (extra: Record<string, unknown> = {}) => ({
  name: 'Todo app',
  agents: [
    { agent: 'claude', vendor: 'claude' },
    { agent: 'codex', vendor: 'codex' },
  ],
  planner: 'claude',
  trust: 'own',
  owner: 'owner',
  ...extra,
});

const pin = (room?: unknown) => ['repo', COORD, { action: 'pinned', repo: REPO, fingerprint: FP, config: 'core.hooksPath=', ...(room ? { room } : {}) }] as [string, Actor, Record<string, unknown>];
const msg = (from: string, to: string, body: string, kind = 'chat'): [string, Actor, Record<string, unknown>] => [
  'message',
  from === 'owner' ? OWNER : from === 'coordinator' ? COORD : agent(from),
  { kind, from, to, body },
];
const worktree = (roomId: string, action: string, a: string, task: string): [string, Actor, Record<string, unknown>] => [
  'worktree',
  COORD,
  { action, task_id: task, agent: a, branch: `room/${roomId}/${a}/${task}`, path: `${WT}/${roomId}/${a}/${task}`, repo: REPO, base_commit: SHA },
];
const toolRequest = (a: string, req: string, display: string, action_class = 'shell'): [string, Actor, Record<string, unknown>] => [
  'tool_request',
  agent(a),
  { request_id: req, agent: a, engine: a === 'codex' ? 'codex' : 'claude', vendor_ref: 'tool-1', action_class, tool: 'Bash', display, cwd: `${WT}/${ROOM}/${a}/${TASK1}`, raw_truncated: '{}' },
];
const decision = (req: string, outcome: string, extra: Record<string, unknown> = {}): [string, Actor, Record<string, unknown>] => [
  'decision',
  COORD,
  { request_id: req, outcome, rule_id: 'shell-other', reason: 'not on the allowlist', trust: 'own', taint: 'local', ...extra },
];
const planTask = (id: string, title: string, owner: string, globs: string[], deps: string[] = []) => ({
  id,
  title,
  owner_agent: owner,
  allowed_globs: globs,
  depends_on: deps,
  acceptance_checks: [
    { spec: { type: 'command', cmd: 'npm', args: ['test'] } },
    { spec: { type: 'file', path: 'README.md', matches: 'npm test' } },
    { spec: { type: 'diff_policy', maxFiles: 1 } },
  ],
});
const TASKS = [planTask(TASK1, 'Add toggleTodo with tests', 'codex', ['src/todo.js', 'test/**']), planTask(TASK2, 'Document toggleTodo in the README', 'claude', ['README.md'], [TASK1])];
const summary = (roomId: string, events: unknown[], room?: unknown, extra: Record<string, unknown> = {}) => ({
  roomId,
  repo: REPO,
  ...(room ? { room } : {}),
  createdAt: '2026-11-12T10:00:00.000Z',
  lastSeq: events.length,
  ...extra,
});
const agentsOf = (withProfile: boolean) => [
  { agent: 'claude', vendor: 'claude', readiness: 'ready', ...(withProfile ? { profile: 'architecture, planning and writing' } : {}) },
  { agent: 'codex', vendor: 'codex', readiness: 'needs_login', problem: 'Sign in to Codex', ...(withProfile ? { profile: 'implementation and debugging' } : {}) },
];

// ─── phase0 ────────────────────────────────────────────────────────────────
const phase0Events = room(ROOM, [
  pin(),
  ['task', COORD, { action: 'created', task_id: TASK1 }],
  ['task', agent('codex'), { action: 'claim_requested', task_id: TASK1, agent: 'codex' }],
  ['task', COORD, { action: 'claimed', task_id: TASK1, agent: 'codex' }],
  worktree(ROOM, 'allocated', 'codex', TASK1),
  worktree(ROOM, 'created', 'codex', TASK1),
  ['lease', COORD, { action: 'granted', lease_id: LEASE1, task_id: TASK1, agent: 'codex', globs: ['src/**'], mode: 'write', expires_at: '2026-11-12T10:30:00.000Z' }],
  ['agent', COORD, { action: 'started', agent: 'codex', engine: 'codex' }],
  msg('codex', 'claude', 'I added `sum()` in src/math.js. Can you write the README section?', 'board'),
  toolRequest('codex', REQ1, 'npm install left-pad@1.3.0', 'package_install'),
  decision(REQ1, 'ask'),
  ['approval', COORD, { action: 'requested', request_id: REQ1, expires_at: '2026-11-12T10:20:00.000Z', scope: 'once' }],
  ['approval', OWNER, { action: 'granted', request_id: REQ1, expires_at: '2026-11-12T10:20:00.000Z', scope: 'once', approver: { kind: 'cli', id: 'owner' } }],
  ['agent', COORD, { action: 'install_completed', agent: 'codex', engine: 'codex', install: { manager: 'npm', name: 'left-pad', version: '1.3.0', registry: 'https://registry.npmjs.org/', scripts_ran: false } }],
  ['task', agent('codex'), { action: 'done_reported', task_id: TASK1, agent: 'codex', summary: 'sum() added' }],
  ['task', COORD, { action: 'done', task_id: TASK1, agent: 'codex' }],
  ['lease', COORD, { action: 'released', lease_id: LEASE1, task_id: TASK1, agent: 'codex', globs: ['src/**'], mode: 'write' }],
  ['agent', COORD, { action: 'error', agent: 'codex', engine: 'codex', error: 'the session ended' }],
  ['agent', COORD, { action: 'stopped', agent: 'codex', engine: 'codex' }],
  worktree(ROOM, 'removed', 'codex', TASK1),
]);

// ─── m5 ────────────────────────────────────────────────────────────────────
const m5Events = room(ROOM, [
  pin(settings()),
  msg('owner', 'all', 'What does this repo do?', 'board'),
  toolRequest('claude', REQ1, 'npm run build'),
  decision(REQ1, 'ask'),
  ['approval', COORD, { action: 'requested', request_id: REQ1, expires_at: '2026-11-12T10:20:00.000Z', scope: 'once' }],
  ['agent', COORD, { action: 'turn_completed', agent: 'claude', engine: 'claude', usage: { input: 1200, output: 300, cost_usd: 0.02 } }],
]);
const m5Card = {
  requestId: REQ1,
  roomId: ROOM,
  agent: 'claude',
  category: 'shell',
  ruleId: 'shell-other',
  reason: 'not on the allowlist',
  action: 'npm run build',
  cwd: `${WT}/${ROOM}/claude/${TASK1}`,
  scope: 'once',
  expiresAt: '2099-01-01T00:00:00.000Z',
  chain: [m5Events[1]],
  remote: false,
};

// ─── chat ──────────────────────────────────────────────────────────────────
const chatEvents = room(ROOM, [
  pin(settings()),
  msg('owner', 'claude', 'Explain src/todo.js'),
  worktree(ROOM, 'allocated', 'claude', TASK1),
  worktree(ROOM, 'created', 'claude', TASK1),
  ['agent', COORD, { action: 'started', agent: 'claude', engine: 'claude' }],
  ['agent', COORD, { action: 'inbox_read', agent: 'claude', engine: 'claude', read_through_seq: 2 }],
  toolRequest('claude', REQ1, `${WT}/${ROOM}/claude/${TASK1}/src/todo.js`, 'file_read'),
  decision(REQ1, 'allow', { scope: 'once' }),
  toolRequest('claude', REQ2, 'echo hi > notes.txt', 'file_write'),
  ['decision', COORD, { request_id: REQ2, outcome: 'deny', rule_id: 'chat-read-only', reason: 'read-only chat', trust: 'own', taint: 'local' }],
  msg('claude', 'owner', 'It exports `addTodo` and `listTodos`.\n\n```js\naddTodo("milk")\n```'),
  ['agent', COORD, { action: 'out_of_lease_change', agent: 'claude', engine: 'claude', paths: ['.claude', '.claude/.cc-writes'] }],
  msg('coordinator', 'owner', 'claude finished without a written reply.', 'system'),
  ['agent', COORD, { action: 'turn_completed', agent: 'claude', engine: 'claude', vendor_session_ref: 's-1', usage: { input: 47779, output: 476, cost_usd: 0.08, cached_input: 39637 } }],
  ['agent', COORD, { action: 'stopped', agent: 'claude', engine: 'claude' }],
  worktree(ROOM, 'removed', 'claude', TASK1),
]);

// ─── conversation ──────────────────────────────────────────────────────────
const convSettings = settings({ chat: { profiles: { claude: 'architecture', codex: 'implementation' }, maxTurns: 4, costCapUsd: 2 } });
const conversationEvents = room(ROOM, [
  pin(settings()),
  ['repo', COORD, { action: 'settings_changed', repo: REPO, fingerprint: FP, config: 'core.hooksPath=', room: convSettings }],
  msg('owner', 'all', 'Claude, propose a structure for a todo app; Codex, review it'),
  msg('coordinator', 'all', 'Routed to claude, codex: the owner asked Claude first, then Codex.', 'system'),
  msg('claude', 'all', 'Structure: src/todo.js, test/todo.test.js. @codex can you review?'),
  msg('codex', 'all', 'Looks good. Add a toggle function.'),
  msg('coordinator', 'all', 'Stopped: the room reached its limit of 4 agent turns for this message.', 'system'),
]);

// ─── m6 ────────────────────────────────────────────────────────────────────
const m6Events = room(ROOM, [
  pin(settings()),
  msg('owner', 'claude', 'Plan: add a toggle to the todo list'),
  ['plan', agent('claude'), { action: 'proposed', plan_id: PLAN1, version: 1, tasks: TASKS }],
  ['plan', OWNER, { action: 'rejected', plan_id: PLAN1, version: 1, tasks: TASKS, note: 'Split the README work out' }],
  ['plan', agent('claude'), { action: 'proposed', plan_id: PLAN2, version: 2, tasks: TASKS, summary: 'Codex builds **toggleTodo** with tests; then Claude documents it.' }],
  ['plan', OWNER, { action: 'approved', plan_id: PLAN2, version: 2, tasks: TASKS }],
]);
const m6Plans = [
  { planId: PLAN1, version: 1, status: 'rejected', proposedBy: 'claude', proposedAt: '2026-11-12T10:01:00.000Z', decidedAt: '2026-11-12T10:01:30.000Z', note: 'Split the README work out', tasks: TASKS },
  { planId: PLAN2, version: 2, status: 'approved', proposedBy: 'claude', proposedAt: '2026-11-12T10:02:00.000Z', decidedAt: '2026-11-12T10:02:30.000Z', summary: 'Codex builds **toggleTodo** with tests; then Claude documents it.', tasks: TASKS },
];
// A second room whose plan still waits.
const m6WaitingEvents = room(ROOM2, [pin(settings()), ['plan', agent('claude'), { action: 'proposed', plan_id: PLAN1, version: 1, tasks: TASKS, summary: 'Two tasks.' }]]);

// ─── m7 ────────────────────────────────────────────────────────────────────
const m7Events = room(ROOM, [
  pin(settings()),
  ['plan', agent('claude'), { action: 'proposed', plan_id: PLAN1, version: 1, tasks: TASKS }],
  ['plan', OWNER, { action: 'approved', plan_id: PLAN1, version: 1, tasks: TASKS }],
  ['repo', COORD, { action: 'integration_created', repo: REPO, fingerprint: FP, config: 'core.hooksPath=', branch: `room/${ROOM}/integration`, base_commit: SHA }],
  ['task', COORD, { action: 'created', task_id: TASK1 }],
  ['task', COORD, { action: 'created', task_id: TASK2 }],
  worktree(ROOM, 'allocated', 'codex', TASK1),
  worktree(ROOM, 'created', 'codex', TASK1),
  ['task', COORD, { action: 'claimed', task_id: TASK1, agent: 'codex' }],
  ['lease', agent('codex'), { action: 'requested', lease_id: LEASE1, task_id: TASK1, agent: 'codex', globs: ['src/todo.js', 'test/**'], mode: 'write' }],
  ['lease', COORD, { action: 'granted', lease_id: LEASE1, task_id: TASK1, agent: 'codex', globs: ['src/todo.js', 'test/**'], mode: 'write', expires_at: '2026-11-15T10:30:00.000Z' }],
  ['task', COORD, { action: 'started', task_id: TASK1, agent: 'codex' }],
  ['agent', COORD, { action: 'started', agent: 'codex', engine: 'codex', task_id: TASK1 }],
  ['agent', COORD, { action: 'turn_completed', agent: 'codex', engine: 'codex', task_id: TASK1, usage: { input: 900, output: 200, cost_usd: 0 } }],
  ['task', COORD, { action: 'cancelled', task_id: TASK1, note: 'Stopped by you.' }],
  ['lease', COORD, { action: 'released', lease_id: LEASE1, task_id: TASK1, agent: 'codex', globs: ['src/todo.js', 'test/**'], mode: 'write' }],
  msg('coordinator', 'owner', 'codex\'s unfinished work on "Add toggleTodo with tests" is saved as a patch (2 files), readable only by you, for 7 days.', 'system'),
  worktree(ROOM, 'removed', 'codex', TASK1),
  ['task', COORD, { action: 'cancelled', task_id: TASK2, note: 'Stopped by you.' }],
]);
const m7Tasks = [
  { taskId: TASK1, planId: PLAN1, title: 'Add toggleTodo with tests', owner: 'codex', globs: ['src/todo.js', 'test/**'], dependsOn: [], status: 'stopped', note: 'Stopped by you.', turns: 1, costUsd: 0, dispatched: true },
  { taskId: TASK2, planId: PLAN1, title: 'Document toggleTodo in the README', owner: 'claude', globs: ['README.md'], dependsOn: [TASK1], status: 'stopped', note: 'Stopped by you.', turns: 0, costUsd: 0, dispatched: true },
];
const m7Patches = [
  { taskId: TASK1, agent: 'codex', title: 'Add toggleTodo with tests', savedAt: '2026-11-15T10:05:00.000Z', expiresAt: '2026-11-22T10:05:00.000Z', files: 2, bytes: 812, secretWarning: true, path: `/Users/someone/.agent-rooms/patches/${ROOM}/${TASK1}.patch` },
];

// ─── m8 ────────────────────────────────────────────────────────────────────
const SHA2 = 'b'.repeat(40);
const APPLY1 = '01a1e000-0000-7000-8000-0000000000e1';
const REVIEW_OK = {
  ok: true,
  integration_commit: SHA,
  task_commit: 'c'.repeat(40),
  merge_commit: SHA2,
  files: [
    { path: 'src/todo.js', change: 'added' },
    { path: 'test/todo.test.js', change: 'added' },
    { path: 'package.json', change: 'added' },
  ],
  flags: [{ path: 'package.json', reason: 'package.json scripts changed: they run on install and test' }],
  out_of_lease: ['package.json'],
  vendor_state: [],
  protected: [],
  checks: [{ id: 'tests-pass', label: '`npm test` succeeds', required: true, outcome: 'passed', output: 'Exit code 0.\n# pass 4', ms: 812 }],
};
const REVIEW_FAILED = {
  ok: false,
  integration_commit: SHA2,
  task_commit: 'd'.repeat(40),
  merge_commit: 'e'.repeat(40),
  files: [{ path: 'README.md', change: 'modified' }],
  flags: [],
  out_of_lease: [],
  vendor_state: [],
  protected: [],
  checks: [{ label: 'README.md contains `npm test`', required: true, outcome: 'failed', output: 'README.md has no text matching the pattern' }],
};
const m8Events = room(ROOM, [
  pin(settings()),
  ['plan', agent('claude'), { action: 'proposed', plan_id: PLAN1, version: 1, tasks: TASKS }],
  ['plan', OWNER, { action: 'approved', plan_id: PLAN1, version: 1, tasks: TASKS }],
  ['repo', COORD, { action: 'integration_created', repo: REPO, fingerprint: FP, config: 'core.hooksPath=', branch: `room/${ROOM}/integration`, base_commit: SHA }],
  ['task', COORD, { action: 'created', task_id: TASK1 }],
  ['task', COORD, { action: 'created', task_id: TASK2 }],
  ['task', COORD, { action: 'started', task_id: TASK1, agent: 'codex' }],
  ['task', agent('codex'), { action: 'done_reported', task_id: TASK1, agent: 'codex', summary: 'Added toggleTodo' }],
  ['task', COORD, { action: 'verified', task_id: TASK1, review: REVIEW_OK }],
  ['approval', COORD, { action: 'requested', request_id: REQ1, expires_at: '2026-11-15T10:20:00.000Z', scope: 'once' }],
  ['approval', OWNER, { action: 'granted', request_id: REQ1, expires_at: '2026-11-15T10:20:00.000Z', scope: 'once', approver: { kind: 'desktop', id: 'owner' } }],
  ['task', COORD, { action: 'done', task_id: TASK1, commit: SHA2, note: "Merged into the room's integration branch (bbbbbbbbbbbb)." }],
  msg('coordinator', 'owner', 'Merged "Add toggleTodo with tests" into the room\'s integration branch (bbbbbbbbbbbb).', 'system'),
  ['task', COORD, { action: 'started', task_id: TASK2, agent: 'claude' }],
  ['task', agent('claude'), { action: 'done_reported', task_id: TASK2, agent: 'claude', summary: 'Docs' }],
  ['task', COORD, { action: 'verified', task_id: TASK2, review: REVIEW_FAILED }],
  ['task', COORD, { action: 'failed', task_id: TASK2, note: '1 required check did not pass: README.md contains `npm test` (failed). Its work is saved as a patch.' }],
  ['repo', COORD, { action: 'applied', repo: REPO, fingerprint: FP, config: 'core.hooksPath=', target_branch: 'agent-work', mode: 'new', after_commit: SHA2 }],
  ['repo', COORD, { action: 'apply_undone', repo: REPO, fingerprint: FP, config: 'core.hooksPath=', target_branch: 'agent-work', mode: 'new', after_commit: SHA2, apply_id: APPLY1 }],
]);
const m8Tasks = [
  { taskId: TASK1, planId: PLAN1, title: 'Add toggleTodo with tests', owner: 'codex', globs: ['src/todo.js', 'test/**'], dependsOn: [], status: 'done', turns: 2, costUsd: 0, dispatched: true, summary: 'Added toggleTodo', review: REVIEW_OK, mergedCommit: SHA2 },
  { taskId: TASK2, planId: PLAN1, title: 'Document toggleTodo in the README', owner: 'claude', globs: ['README.md'], dependsOn: [TASK1], status: 'failed', note: '1 required check did not pass.', turns: 1, costUsd: 0.04, dispatched: true, review: REVIEW_FAILED },
];
const m8Apply = {
  integration: { branch: `room/${ROOM}/integration`, commit: SHA2, baseCommit: SHA, commits: 2 },
  mergedTasks: 1,
  checkout: { branch: 'main', clean: true },
  branches: [{ name: 'main', commit: SHA, current: true }],
  applies: [{ applyId: APPLY1, branch: 'agent-work', mode: 'new', after: SHA2, at: '2026-11-15T10:30:00.000Z', undone: true, canUndo: false }],
};

// ─── newer ─────────────────────────────────────────────────────────────────
const newerEvents = [
  ...room(ROOM, [pin(convSettings), msg('owner', 'all', 'hello')]),
  // An event type this page does not know, and a known type with a payload it cannot read.
  { schema_version: 2, id: `${ROOM.slice(0, 24)}000000000003`, room_id: ROOM, seq: 3, ts: '2026-11-12T10:01:30.000Z', type: 'merge', origin: 'owner', actor: COORD, causal_chain: [], taint: 'local', prev_hash: '0'.repeat(64), hash: '3'.repeat(64), payload: { action: 'queued' } },
  { schema_version: 1, id: `${ROOM.slice(0, 24)}000000000004`, room_id: ROOM, seq: 4, ts: '2026-11-12T10:02:00.000Z', type: 'message', origin: 'owner', actor: OWNER, causal_chain: [], taint: 'local', prev_hash: '0'.repeat(64), hash: '4'.repeat(64), payload: { kind: 'reaction', from: 'owner', to: 'all' } },
  ...room(ROOM, [msg('claude', 'owner', 'still here')]).map((e) => ({ ...e, seq: 5, id: `${ROOM.slice(0, 24)}000000000005` })),
];

export const VERSIONS: Record<string, { rec: Recording; unreadable: number }> = {
  phase0: {
    rec: { rooms: [summary(ROOM, phase0Events)], perRoom: { [ROOM]: { events: phase0Events, plans: [], budgets: [] } }, roomAgents: {} },
    unreadable: 0,
  },
  m5: {
    rec: {
      status: { version: '0.0.0', build: 'development', egressEnforced: false },
      rooms: [summary(ROOM, m5Events, settings())],
      perRoom: { [ROOM]: { events: m5Events, plans: [], budgets: [{ agent: 'claude', turns: 1, inputTokens: 1200, outputTokens: 300, costUsd: 0.02 }] } },
      roomAgents: { [ROOM]: agentsOf(false) },
      cards: [m5Card],
    },
    unreadable: 0,
  },
  chat: {
    rec: {
      rooms: [summary(ROOM, chatEvents, settings())],
      perRoom: { [ROOM]: { events: chatEvents, plans: [], budgets: [{ agent: 'claude', turns: 1, inputTokens: 47779, outputTokens: 476, costUsd: 0.08 }] } },
      roomAgents: { [ROOM]: agentsOf(false) },
      activity: [{ roomId: ROOM, agent: 'codex', vendor: 'codex', state: 'working', draft: 'Reading the code' }],
    },
    unreadable: 0,
  },
  conversation: {
    rec: {
      rooms: [summary(ROOM, conversationEvents, convSettings)],
      perRoom: { [ROOM]: { events: conversationEvents, plans: [], budgets: [] } },
      roomAgents: { [ROOM]: agentsOf(true) },
      activity: [{ roomId: ROOM, agent: 'claude', vendor: 'claude', state: 'working', task: 'route' }],
    },
    unreadable: 0,
  },
  m6: {
    rec: {
      rooms: [summary(ROOM, m6Events, settings()), summary(ROOM2, m6WaitingEvents, settings(), { planWaiting: true })],
      perRoom: {
        [ROOM]: { events: m6Events, plans: m6Plans, budgets: [] },
        [ROOM2]: { events: m6WaitingEvents, plans: [{ planId: PLAN1, version: 1, status: 'proposed', proposedBy: 'claude', proposedAt: '2026-11-12T10:01:00.000Z', summary: 'Two tasks.', tasks: TASKS }], budgets: [] },
      },
      roomAgents: { [ROOM]: agentsOf(true), [ROOM2]: agentsOf(true) },
      activity: [{ roomId: ROOM2, agent: 'claude', vendor: 'claude', state: 'working', task: 'plan' }],
    },
    unreadable: 0,
  },
  m7: {
    rec: {
      rooms: [summary(ROOM, m7Events, settings())],
      perRoom: {
        [ROOM]: {
          events: m7Events,
          plans: [{ planId: PLAN1, version: 1, status: 'approved', proposedBy: 'claude', proposedAt: '2026-11-12T10:00:30.000Z', decidedAt: '2026-11-12T10:01:00.000Z', tasks: TASKS }],
          budgets: [],
          tasks: m7Tasks,
          patches: m7Patches,
        },
      },
      roomAgents: { [ROOM]: agentsOf(true) },
    },
    unreadable: 0,
  },
  m8: {
    rec: {
      rooms: [summary(ROOM, m8Events, settings())],
      perRoom: {
        [ROOM]: {
          events: m8Events,
          plans: [{ planId: PLAN1, version: 1, status: 'approved', proposedBy: 'claude', proposedAt: '2026-11-12T10:00:30.000Z', decidedAt: '2026-11-12T10:01:00.000Z', tasks: TASKS }],
          budgets: [],
          tasks: m8Tasks,
          patches: [],
          applyState: m8Apply,
        },
      },
      roomAgents: { [ROOM]: agentsOf(true) },
    },
    unreadable: 0,
  },
  newer: {
    rec: {
      status: { version: '9.0.0', build: 'nightly', egressEnforced: true, extra: 1 },
      rooms: [summary(ROOM, newerEvents, convSettings, { pinned: true }), { roomId: 'not-a-uuid' }],
      perRoom: {
        [ROOM]: {
          events: newerEvents,
          plans: [{ planId: PLAN1, version: 1, status: 'executing', proposedBy: 'claude', proposedAt: 'x', tasks: TASKS }],
          budgets: [{ agent: 'claude', turns: 'many', inputTokens: 1, outputTokens: 1, costUsd: 0 }, 'junk'],
        },
      },
      roomAgents: { [ROOM]: [{ agent: 'claude', vendor: 'claude', readiness: 'sleeping', profile: 7 }, { agent: 'codex', vendor: 'codex', readiness: 'ready' }] },
      activity: [{ roomId: ROOM, agent: 'claude', vendor: 'claude', state: 'dreaming' }],
    },
    // The unknown event type and the unreadable message.
    unreadable: 2,
  },
};

/** Every recorded event, for the schema check (all but `newer` must parse). */
export const OLD_EVENTS = [phase0Events, m5Events, chatEvents, conversationEvents, m6Events, m6WaitingEvents, m7Events].flat();
