/**
 * Room database schema.
 *
 * `events` is the source of truth: append-only, hash-chained per room. Every
 * other table is a projection, rebuilt from `events` by replaying them, so
 * none of them holds anything the log does not.
 *
 * The DDL is written out here because the append-only triggers cannot be
 * expressed in Drizzle. The Drizzle tables below give typed projection writes;
 * schema.test.ts fails if the two drift apart.
 */

import { integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Bumped whenever a projection table changes. Opening an older database drops
 * the projection tables and rebuilds them from the events.
 * 2: worktrees. 3: approvals.action_key and approvals.granted_event_id.
 * 4: agents.inbox_read_seq.
 */
export const DB_SCHEMA_VERSION = 4;

export const EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS events (
  room_id    TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  id         TEXT    NOT NULL UNIQUE,
  type       TEXT    NOT NULL,
  taint      TEXT    NOT NULL,
  -- Canonical JSON (RFC 8785) of the stored event without its hash.
  event_json TEXT    NOT NULL,
  hash       TEXT    NOT NULL,
  PRIMARY KEY (room_id, seq)
);
CREATE TRIGGER IF NOT EXISTS events_append_only_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_append_only_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
`;

export const PROJECTION_DDL = `
CREATE TABLE IF NOT EXISTS tasks (
  task_id       TEXT PRIMARY KEY,
  room_id       TEXT NOT NULL,
  plan_id       TEXT,
  title         TEXT NOT NULL,
  owner_agent   TEXT NOT NULL,
  allowed_globs TEXT NOT NULL,
  status        TEXT NOT NULL,
  agent         TEXT,
  summary       TEXT,
  updated_seq   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  event_id  TEXT PRIMARY KEY,
  room_id   TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  from_id   TEXT NOT NULL,
  to_id     TEXT NOT NULL,
  body      TEXT NOT NULL,
  thread_id TEXT,
  urgent    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS leases (
  lease_id    TEXT PRIMARY KEY,
  room_id     TEXT NOT NULL,
  task_id     TEXT,
  agent       TEXT NOT NULL,
  globs       TEXT NOT NULL,
  mode        TEXT NOT NULL,
  status      TEXT NOT NULL,
  expires_at  TEXT,
  updated_seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS worktrees (
  room_id     TEXT NOT NULL,
  agent       TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  branch      TEXT NOT NULL,
  path        TEXT NOT NULL,
  repo        TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  status      TEXT NOT NULL,
  updated_seq INTEGER NOT NULL,
  PRIMARY KEY (room_id, agent, task_id)
);
CREATE TABLE IF NOT EXISTS approvals (
  request_id    TEXT PRIMARY KEY,
  room_id       TEXT NOT NULL,
  agent         TEXT,
  action_class  TEXT,
  tool          TEXT,
  display       TEXT,
  decision      TEXT,
  rule_id       TEXT,
  scope         TEXT,
  action_key    TEXT,
  status        TEXT NOT NULL,
  expires_at    TEXT,
  approver_kind TEXT,
  approver_id   TEXT,
  granted_event_id TEXT,
  updated_seq   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  room_id            TEXT NOT NULL,
  agent              TEXT NOT NULL,
  engine             TEXT NOT NULL,
  status             TEXT NOT NULL,
  vendor_session_ref TEXT,
  last_error         TEXT,
  inbox_read_seq     INTEGER NOT NULL DEFAULT 0,
  updated_seq        INTEGER NOT NULL,
  PRIMARY KEY (room_id, agent)
);
CREATE TABLE IF NOT EXISTS budgets (
  room_id       TEXT NOT NULL,
  agent         TEXT NOT NULL,
  turns         INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  PRIMARY KEY (room_id, agent)
);
`;

export const PROJECTION_TABLES = ['tasks', 'messages', 'leases', 'worktrees', 'approvals', 'agents', 'budgets'] as const;
export type ProjectionTable = (typeof PROJECTION_TABLES)[number];

/** Primary key columns, in order, for stable snapshots. */
export const PROJECTION_KEYS: Record<ProjectionTable, readonly string[]> = {
  tasks: ['task_id'],
  messages: ['event_id'],
  leases: ['lease_id'],
  worktrees: ['room_id', 'agent', 'task_id'],
  approvals: ['request_id'],
  agents: ['room_id', 'agent'],
  budgets: ['room_id', 'agent'],
};

export const events = sqliteTable(
  'events',
  {
    roomId: text('room_id').notNull(),
    seq: integer('seq').notNull(),
    id: text('id').notNull().unique(),
    type: text('type').notNull(),
    taint: text('taint').notNull(),
    eventJson: text('event_json').notNull(),
    hash: text('hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.seq] })],
);

export const tasks = sqliteTable('tasks', {
  taskId: text('task_id').primaryKey(),
  roomId: text('room_id').notNull(),
  planId: text('plan_id'),
  title: text('title').notNull(),
  ownerAgent: text('owner_agent').notNull(),
  allowedGlobs: text('allowed_globs').notNull(),
  status: text('status').notNull(),
  agent: text('agent'),
  summary: text('summary'),
  updatedSeq: integer('updated_seq').notNull(),
});

export const messages = sqliteTable('messages', {
  eventId: text('event_id').primaryKey(),
  roomId: text('room_id').notNull(),
  seq: integer('seq').notNull(),
  kind: text('kind').notNull(),
  fromId: text('from_id').notNull(),
  toId: text('to_id').notNull(),
  body: text('body').notNull(),
  threadId: text('thread_id'),
  urgent: integer('urgent').notNull(),
});

export const leases = sqliteTable('leases', {
  leaseId: text('lease_id').primaryKey(),
  roomId: text('room_id').notNull(),
  taskId: text('task_id'),
  agent: text('agent').notNull(),
  globs: text('globs').notNull(),
  mode: text('mode').notNull(),
  status: text('status').notNull(),
  expiresAt: text('expires_at'),
  updatedSeq: integer('updated_seq').notNull(),
});

export const worktrees = sqliteTable(
  'worktrees',
  {
    roomId: text('room_id').notNull(),
    agent: text('agent').notNull(),
    taskId: text('task_id').notNull(),
    branch: text('branch').notNull(),
    path: text('path').notNull(),
    repo: text('repo').notNull(),
    baseCommit: text('base_commit').notNull(),
    status: text('status').notNull(),
    updatedSeq: integer('updated_seq').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.agent, t.taskId] })],
);

export const approvals = sqliteTable('approvals', {
  requestId: text('request_id').primaryKey(),
  roomId: text('room_id').notNull(),
  agent: text('agent'),
  actionClass: text('action_class'),
  tool: text('tool'),
  display: text('display'),
  decision: text('decision'),
  ruleId: text('rule_id'),
  scope: text('scope'),
  actionKey: text('action_key'),
  status: text('status').notNull(),
  expiresAt: text('expires_at'),
  approverKind: text('approver_kind'),
  approverId: text('approver_id'),
  grantedEventId: text('granted_event_id'),
  updatedSeq: integer('updated_seq').notNull(),
});

export const agents = sqliteTable(
  'agents',
  {
    roomId: text('room_id').notNull(),
    agent: text('agent').notNull(),
    engine: text('engine').notNull(),
    status: text('status').notNull(),
    vendorSessionRef: text('vendor_session_ref'),
    lastError: text('last_error'),
    inboxReadSeq: integer('inbox_read_seq').notNull().default(0),
    updatedSeq: integer('updated_seq').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.agent] })],
);

export const budgets = sqliteTable(
  'budgets',
  {
    roomId: text('room_id').notNull(),
    agent: text('agent').notNull(),
    turns: integer('turns').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    costUsd: real('cost_usd').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.agent] })],
);

export const projectionSchema = { tasks, messages, leases, worktrees, approvals, agents, budgets };
