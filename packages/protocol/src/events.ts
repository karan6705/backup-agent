/**
 * The room event envelope.
 *
 * Callers append an `EventInput`. The store adds what only it may decide: the
 * id, `seq`, the timestamp, `taint` and the hash chain, giving a `StoredEvent`.
 *
 * Every event says who produced it (`actor`), on whose behalf (`origin`), and
 * which earlier events led to it (`causal_chain`). The policy engine raises the
 * gate level for anything whose chain reaches a remote origin; the store
 * records that as `taint` so the policy engine does not walk the chain itself.
 */

import { z } from 'zod';
import { AGENT_ID_RE, UUID_V7_RE } from './ids.js';
import { branchName } from './validators.js';
import {
  AGENT_TASK_ACTIONS,
  AgentPayload,
  ApprovalPayload,
  DecisionPayload,
  LeasePayload,
  MessagePayload,
  PlanPayload,
  RepoPayload,
  Taint,
  TaskPayload,
  ToolRequestPayload,
  Uuid,
  IsoTime,
  WorktreePayload,
} from './payloads.js';

export const SCHEMA_VERSION = 1;

export const ORIGINS = ['owner', 'own_agent', 'remote_user', 'remote_agent'] as const;
export const Origin = z.enum(ORIGINS);
export type Origin = z.infer<typeof Origin>;

export const EVENT_TYPES = [
  'message',
  'plan',
  'task',
  'lease',
  'worktree',
  'repo',
  'tool_request',
  'decision',
  'approval',
  'agent',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** `owner` is this machine's user; a remote user is `user-<id>` (Phase 2). */
const HUMAN_ID_RE = /^(owner|user-[a-z0-9-]{1,40})$/;

export const Actor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('human'), id: z.string().regex(HUMAN_ID_RE) }),
  z.strictObject({ kind: z.literal('agent'), id: z.string().regex(AGENT_ID_RE) }),
  z.strictObject({ kind: z.literal('coordinator'), id: z.literal('coordinator') }),
]);
export type Actor = z.infer<typeof Actor>;

export const MAX_CAUSAL_CHAIN = 64;
export const CausalChain = z
  .array(Uuid)
  .max(MAX_CAUSAL_CHAIN)
  .refine((ids) => new Set(ids).size === ids.length, 'causal_chain must not repeat an id');

const Hash = z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest');

const base = { room_id: Uuid, origin: Origin, actor: Actor, causal_chain: CausalChain };
const stored = {
  schema_version: z.literal(SCHEMA_VERSION),
  id: z.string().regex(UUID_V7_RE, 'event id must be a UUIDv7'),
  seq: z.number().int().positive(),
  ts: IsoTime,
  taint: Taint,
  prev_hash: Hash,
  hash: Hash,
};

function variant<T extends EventType, P extends z.ZodType>(type: T, payload: P) {
  return z.strictObject({ ...base, type: z.literal(type), payload });
}
function storedVariant<T extends EventType, P extends z.ZodType>(type: T, payload: P) {
  return z.strictObject({ ...base, ...stored, type: z.literal(type), payload });
}

type Shape = { room_id: string; type: EventType; origin: Origin; actor: Actor; payload: object };

/**
 * Who may produce what. Rule 5: an agent never decides, approves its own
 * action, or grants leases; those come from the coordinator or a human.
 */
function checkAuthority(event: Shape, ctx: z.RefinementCtx): void {
  const { type, origin, actor } = event;
  const action = 'action' in event.payload ? (event.payload as { action: string }).action : undefined;
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message, path: ['actor'] });

  const originMatches =
    (origin === 'owner' && ((actor.kind === 'human' && actor.id === 'owner') || actor.kind === 'coordinator')) ||
    (origin === 'own_agent' && actor.kind === 'agent') ||
    (origin === 'remote_user' && actor.kind === 'human' && actor.id !== 'owner') ||
    (origin === 'remote_agent' && actor.kind === 'agent');
  if (!originMatches) fail(`actor ${actor.kind}:${actor.id} cannot have origin ${origin}`);

  const human = actor.kind === 'human';
  const coordinator = actor.kind === 'coordinator';
  switch (type) {
    case 'decision':
    case 'agent':
    case 'worktree':
    case 'repo':
      if (!coordinator) fail(`${type} events come from the coordinator`);
      break;
    case 'approval':
      if (action === 'granted' || action === 'denied') {
        if (!human) fail('only a human grants or denies an approval');
      } else if (!coordinator) {
        fail('approval requests and expiries come from the coordinator');
      }
      break;
    case 'plan':
      if (action === 'proposed') {
        if (actor.kind !== 'agent') fail('a plan is proposed by the planner agent');
      } else if (!human) {
        fail('only a human edits, approves or rejects a plan');
      }
      break;
    case 'lease':
      if ((action === 'granted' || action === 'denied' || action === 'expired') && !coordinator) {
        fail('only the coordinator grants, denies or expires a lease');
      }
      break;
    case 'task':
      if ((AGENT_TASK_ACTIONS as readonly string[]).includes(action ?? '')) {
        if (actor.kind !== 'agent') fail(`a task ${action} comes from the agent asking`);
      } else if (!coordinator) {
        fail('only the coordinator creates, assigns, finishes or cancels a task; agents can only ask');
      }
      break;
    case 'tool_request':
      if (actor.kind !== 'agent') fail('a tool request is raised by the agent that wants to act');
      break;
    case 'message':
      break;
  }
}

/** A worktree's branch is the one its room, agent and task produce, never a name carried in from elsewhere. */
function checkWorktreeBranch(event: Shape, ctx: z.RefinementCtx): void {
  if (event.type !== 'worktree') return;
  const { agent, task_id, branch } = event.payload as WorktreePayload;
  let expected: string | undefined;
  try {
    expected = branchName(event.room_id, agent, task_id);
  } catch {
    // The payload schema has already reported the bad id.
  }
  if (branch !== expected) ctx.addIssue({ code: 'custom', message: 'branch does not match the room, agent and task', path: ['payload', 'branch'] });
}

function checkEvent(event: Shape, ctx: z.RefinementCtx): void {
  checkAuthority(event, ctx);
  checkWorktreeBranch(event, ctx);
}

export const EventInput = z
  .discriminatedUnion('type', [
    variant('message', MessagePayload),
    variant('plan', PlanPayload),
    variant('task', TaskPayload),
    variant('lease', LeasePayload),
    variant('worktree', WorktreePayload),
    variant('repo', RepoPayload),
    variant('tool_request', ToolRequestPayload),
    variant('decision', DecisionPayload),
    variant('approval', ApprovalPayload),
    variant('agent', AgentPayload),
  ])
  .superRefine(checkEvent);
export type EventInput = z.infer<typeof EventInput>;

export const StoredEvent = z
  .discriminatedUnion('type', [
    storedVariant('message', MessagePayload),
    storedVariant('plan', PlanPayload),
    storedVariant('task', TaskPayload),
    storedVariant('lease', LeasePayload),
    storedVariant('worktree', WorktreePayload),
    storedVariant('repo', RepoPayload),
    storedVariant('tool_request', ToolRequestPayload),
    storedVariant('decision', DecisionPayload),
    storedVariant('approval', ApprovalPayload),
    storedVariant('agent', AgentPayload),
  ])
  .superRefine(checkEvent);
export type StoredEvent = z.infer<typeof StoredEvent>;

/** A stored event of one type, e.g. `EventOf<'lease'>`. */
export type EventOf<T extends EventType> = Extract<StoredEvent, { type: T }>;
