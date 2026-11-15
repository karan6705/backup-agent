/**
 * Chat defaults: what each agent is good at (the router reads these; the
 * owner can change them per room) and the limits on one owner message.
 */

import type { RoomSettings } from '@agent-rooms/protocol';

export const DEFAULT_PROFILES: Record<string, string> = {
  claude: 'architecture, planning and writing',
  codex: 'implementation and debugging',
  agy: 'research and reading large amounts of code',
  gemini: 'research and reading large amounts of code',
  grok: 'general coding',
  opencode: 'general coding',
};

/** Agent turns one owner message may cause (routing and summaries included). */
export const DEFAULT_MAX_TURNS = 6;
/** Stop starting turns once the room's reported cost reaches this (USD). */
export const DEFAULT_COST_CAP_USD = 5;
/** Room context given to each turn: at most this many messages, within this many tokens (about 4 characters each). */
export const CONTEXT_MAX_MESSAGES = 30;
export const CONTEXT_BUDGET_TOKENS = 6_000;
/** Discuss mode: rounds when the owner does not say. */
export const DEFAULT_DISCUSS_ROUNDS = 2;
/** How many times two agents may mention each other in one exchange before it is a loop. */
export const MAX_PAIR_BOUNCES = 2;

export function profileOf(room: RoomSettings, agent: string): string {
  const vendor = room.agents.find((a) => a.agent === agent)?.vendor ?? agent;
  return room.chat?.profiles?.[agent] ?? DEFAULT_PROFILES[vendor] ?? 'general coding';
}

export function chatLimits(room: RoomSettings): { maxTurns: number; costCapUsd: number } {
  return { maxTurns: room.chat?.maxTurns ?? DEFAULT_MAX_TURNS, costCapUsd: room.chat?.costCapUsd ?? DEFAULT_COST_CAP_USD };
}

/** Turns one task's agent may take before the task is stopped. */
export const DEFAULT_TASK_MAX_TURNS = 40;
/** Reported cost one task may reach before it is stopped (USD). */
export const DEFAULT_TASK_COST_CAP_USD = 3;
/** Turns all of a room's tasks together may take. */
export const DEFAULT_ROOM_TASK_MAX_TURNS = 200;

export function taskLimits(room: RoomSettings | undefined): { taskMaxTurns: number; taskCostCapUsd: number; roomTaskMaxTurns: number; roomCostCapUsd: number } {
  return {
    taskMaxTurns: room?.chat?.taskMaxTurns ?? DEFAULT_TASK_MAX_TURNS,
    taskCostCapUsd: room?.chat?.taskCostCapUsd ?? DEFAULT_TASK_COST_CAP_USD,
    roomTaskMaxTurns: room?.chat?.roomTaskMaxTurns ?? DEFAULT_ROOM_TASK_MAX_TURNS,
    roomCostCapUsd: room?.chat?.costCapUsd ?? DEFAULT_COST_CAP_USD,
  };
}
