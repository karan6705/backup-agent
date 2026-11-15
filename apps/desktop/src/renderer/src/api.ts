/**
 * The page's side of the typed API: one function per call, and the stream.
 * Everything the daemon returns that an agent wrote is untrusted text; the
 * components render it through ./text.ts, as text only.
 */

import {
  AgentStatus,
  ApplyState,
  ApprovalCardWire,
  MergeReviewResult,
  PatchWire,
  TaskWire,
  BudgetRow,
  ChatActivity,
  PlanWire,
  RoomAgent,
  RoomSummary,
  StatusResult,
  TimelinePage,
  type ApiResponse,
  type ApiStream,
  type ChatMode,
  type ChatSettings,
} from '@agent-rooms/protocol';
import { parseEvent, parseList, parseResult, parseStream, type TimelineEvent, type UnreadableEvent } from './lib/parse';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function raw(method: string, params: unknown = {}): Promise<unknown> {
  const r = (await window.agentRooms.request(method, params)) as Partial<ApiResponse> | undefined;
  if (!r || typeof r !== 'object') throw new ApiError('failed', 'No answer from the background service.');
  if (r.ok === false) {
    const e = (r as { error?: { code?: unknown; message?: unknown } }).error;
    throw new ApiError(typeof e?.code === 'string' ? e.code : 'failed', typeof e?.message === 'string' ? e.message.slice(0, 2_000) : 'The request failed.');
  }
  return (r as { result?: unknown }).result;
}

/** A call whose result the page only needs to succeed (acknowledgements). */
const call = async (method: string, params: unknown = {}): Promise<void> => void (await raw(method, params));

async function timelinePage(roomId: string, afterSeq: number, limit: number): Promise<{ events: TimelineEvent[]; nextSeq: number; count: number }> {
  const page = parseResult(TimelinePage, await raw('timeline.page', { roomId, afterSeq, limit }), 'a timeline page');
  return { events: page.events.flatMap((e) => parseEvent(e) ?? []), nextSeq: page.nextSeq, count: page.events.length };
}

export interface NewRoomInput {
  name: string;
  agents: Array<{ agent: string; vendor: string }>;
  planner: string;
}

export const api = {
  status: async () => parseResult(StatusResult, await raw('status'), 'its status'),
  rooms: async () => parseList(RoomSummary, await raw('rooms.list')),
  agents: async () => parseList(AgentStatus, await raw('agents.status')),
  createRoom: async (repo: string, room: NewRoomInput) => {
    const r = (await raw('room.create', { repo, room })) as { roomId?: unknown; repo?: unknown } | undefined;
    if (typeof r?.roomId !== 'string') throw new ApiError('failed', 'The room was not created.');
    return { roomId: r.roomId, repo: typeof r.repo === 'string' ? r.repo : repo };
  },
  timeline: timelinePage,
  waiting: async (roomId?: string) => parseList(ApprovalCardWire, await raw('approvals.waiting', roomId ? { roomId } : {})),
  answer: (requestId: string, granted: boolean, typed?: string) => call('approval.answer', { requestId, granted, ...(typed !== undefined ? { typed } : {}) }),
  message: (roomId: string, to: string, body: string, mode?: ChatMode, rounds?: number) =>
    call('owner.message', { roomId, to, body, ...(mode ? { mode } : {}), ...(rounds !== undefined ? { rounds } : {}) }),
  stop: (roomId: string) => call('chat.stop', { roomId }),
  planStart: (roomId: string, goal: string) => call('plan.start', { roomId, goal }),
  plans: async (roomId: string) => parseList(PlanWire, await raw('plans', { roomId })),
  planDecide: (roomId: string, planId: string, approve: boolean, note?: string) => call('plan.decide', { roomId, planId, approve, ...(note ? { note } : {}) }),
  roomSettings: (roomId: string, chat: ChatSettings) => call('room.settings', { roomId, chat }),
  budgets: async (roomId: string) => parseList(BudgetRow, await raw('budgets', { roomId })),
  roomAgents: async (roomId: string) => parseList(RoomAgent, await raw('room.agents', { roomId })),
  chatActivity: async () => parseList(ChatActivity, await raw('chat.activity', {})),
  planRun: (roomId: string, planId: string) => call('plan.run', { roomId, planId }),
  tasks: async (roomId: string) => parseList(TaskWire, await raw('tasks', { roomId })),
  taskRetry: (roomId: string, taskId: string) => call('task.retry', { roomId, taskId }),
  patches: async (roomId: string) => parseList(PatchWire, await raw('patches', { roomId })),
  patchDelete: (roomId: string, taskId: string) => call('patch.delete', { roomId, taskId }),
  mergeReview: async (roomId: string, taskId: string) => parseResult(MergeReviewResult, await raw('merge.review', { roomId, taskId }), 'the merge review'),
  mergeRequest: (roomId: string, taskId: string) => call('merge.request', { roomId, taskId }),
  applyState: async (roomId: string) => parseResult(ApplyState, await raw('apply.state', { roomId }), 'your branches'),
  applyRequest: (roomId: string, branch: string, create: boolean) => call('apply.request', { roomId, branch, create }),
  applyUndo: (roomId: string, applyId: string) => call('apply.undo', { roomId, applyId }),
};

export type StreamMessage = ApiStream | { stream: 'unreadable-event'; event: UnreadableEvent };

/** Every stream message, parsed; one that cannot be read is dropped (an unreadable event still reaches its timeline). */
export function onStream(listener: (m: StreamMessage) => void): () => void {
  return window.agentRooms.onStream((m: unknown) => {
    const parsed = parseStream(m);
    if (parsed) listener(parsed);
  });
}
