/**
 * The Team Board tools and their arguments. Strict objects: an unknown field
 * is an error. No tool takes a sender, an agent id for "me", a role or a
 * task status: who is calling comes from the session, never from the agent.
 * There is no tool that approves, merges, assigns or marks anything done.
 */

import { AcceptanceCheck, AgentId, RepoGlob, Uuid } from '@agent-rooms/protocol';
import { z } from 'zod';
import { BOARD_LIMITS } from './limits.js';

const Text = (max: number) => z.string().min(1).max(max);
/** A planner's own name for a task in its proposal; the daemon assigns the real ids. */
export const TaskKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'task key must be lower-case words joined by hyphens');

export const ProposedTask = z.strictObject({
  key: TaskKey,
  title: Text(200),
  owner_agent: AgentId,
  allowed_globs: z.array(RepoGlob).min(1).max(32),
  depends_on: z.array(TaskKey).max(32),
  acceptance_checks: z.array(AcceptanceCheck).max(16),
});

export const BOARD_TOOLS = {
  post_message: {
    description: 'Post a message to another agent, to all agents in the room, or to the owner. You are always the sender.',
    args: z.strictObject({
      to: z.union([AgentId, z.literal('all'), z.literal('owner')]),
      body: Text(BOARD_LIMITS.maxMessageChars),
    }),
  },
  read_inbox: {
    description: 'Read messages sent to you since you last read. Each one is wrapped as untrusted text from its sender.',
    args: z.strictObject({}),
  },
  list_tasks: {
    description: 'List the tasks in this room with their owner and status.',
    args: z.strictObject({}),
  },
  claim_task: {
    description: 'Ask to work on a task. The coordinator decides.',
    args: z.strictObject({ task_id: Uuid }),
  },
  request_lease: {
    description: 'Ask for a lease on paths in your worktree. The coordinator grants it unless another agent holds an overlapping one.',
    args: z.strictObject({
      globs: z.array(RepoGlob).min(1).max(32),
      mode: z.enum(['read', 'write']),
      task_id: Uuid.optional(),
    }),
  },
  release_lease: {
    description: 'Give back a lease you hold.',
    args: z.strictObject({ lease_id: Uuid }),
  },
  handoff: {
    description: 'Ask to hand a task you hold to another agent. The owner decides; you are told the answer later.',
    args: z.strictObject({ task_id: Uuid, to: AgentId, note: Text(2_000) }),
  },
  ask_human: {
    description: 'Ask the owner a question. The answer arrives later as a message.',
    args: z.strictObject({ question: Text(2_000), options: z.array(Text(200)).max(10).optional() }),
  },
  report_done: {
    description: 'Report a task you hold as finished. This starts verification; it does not mark the task done.',
    args: z.strictObject({ task_id: Uuid, summary: Text(4_000) }),
  },
  request_install: {
    description:
      'Ask for an npm package to be installed in your worktree. You cannot run npm install yourself. The owner approves it; the daemon runs npm with install scripts off. The result arrives later as a message. Leave out name to install the dependencies already in package.json.',
    args: z.strictObject({
        manager: z.literal('npm'),
        name: z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/, 'an npm package name, like left-pad or @scope/name').optional(),
        version: z
          .string()
          .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/, 'an exact version, like 1.3.0')
          .optional(),
      }),
  },
  route_reply: {
    description:
      "Router only, when the daemon asks you to route: choose which agents in this room answer the owner's message, in the order they should answer. Do not answer the message yourself.",
    args: z.strictObject({
      agents: z.array(AgentId).min(1).max(6),
      /** One sentence is enough; the room shows the first 300 characters. */
      reason: Text(1_000),
    }),
  },
  propose_plan: {
    description: 'Planner only: propose the plan for the room. Nothing runs until the owner approves it.',
    args: z.strictObject({
      summary: Text(2_000).optional(),
      tasks: z.array(ProposedTask).min(1).max(BOARD_LIMITS.maxPlanTasks),
    }),
  },
} as const;

export type BoardTool = keyof typeof BOARD_TOOLS;
export const BOARD_TOOL_NAMES = Object.keys(BOARD_TOOLS) as BoardTool[];
export type BoardArgs<T extends BoardTool> = z.infer<(typeof BOARD_TOOLS)[T]['args']>;

export function isBoardTool(name: string): name is BoardTool {
  return Object.prototype.hasOwnProperty.call(BOARD_TOOLS, name);
}
