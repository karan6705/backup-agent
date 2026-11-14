/**
 * The page's side of the typed API: one function per call, and the stream.
 * Everything the daemon returns that an agent wrote is untrusted text; the
 * components render it through ./text.ts, as text only.
 */

import type {
  AgentStatus,
  ApiResponse,
  ApiStream,
  ApprovalCardWire,
  BudgetRow,
  ChatActivity,
  ChatMode,
  ChatSettings,
  PlanWire,
  RoomAgent,
  RoomSummary,
  StatusResult,
  TimelinePage,
} from '@agent-rooms/protocol';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, params: unknown = {}): Promise<T> {
  const r: ApiResponse = await window.agentRooms.request(method, params);
  if (!r.ok) throw new ApiError(r.error.code, r.error.message);
  return r.result as T;
}

export interface NewRoomInput {
  name: string;
  agents: Array<{ agent: string; vendor: string }>;
  planner: string;
}

export const api = {
  status: () => call<StatusResult>('status'),
  rooms: () => call<RoomSummary[]>('rooms.list'),
  agents: () => call<AgentStatus[]>('agents.status'),
  createRoom: (repo: string, room: NewRoomInput) => call<{ roomId: string; repo: string }>('room.create', { repo, room }),
  timeline: (roomId: string, afterSeq: number, limit = 200) => call<TimelinePage>('timeline.page', { roomId, afterSeq, limit }),
  waiting: (roomId?: string) => call<ApprovalCardWire[]>('approvals.waiting', roomId ? { roomId } : {}),
  answer: (requestId: string, granted: boolean, typed?: string) => call<{ answered: true }>('approval.answer', { requestId, granted, ...(typed !== undefined ? { typed } : {}) }),
  message: (roomId: string, to: string, body: string, mode?: ChatMode, rounds?: number) =>
    call<{ messageId: string }>('owner.message', { roomId, to, body, ...(mode ? { mode } : {}), ...(rounds !== undefined ? { rounds } : {}) }),
  stop: (roomId: string) => call<{ stopped: true }>('chat.stop', { roomId }),
  planStart: (roomId: string, goal: string) => call<{ messageId: string }>('plan.start', { roomId, goal }),
  plans: (roomId: string) => call<PlanWire[]>('plans', { roomId }),
  planDecide: (roomId: string, planId: string, approve: boolean, note?: string) =>
    call<{ status: string }>('plan.decide', { roomId, planId, approve, ...(note ? { note } : {}) }),
  roomSettings: (roomId: string, chat: ChatSettings) => call<{ saved: true }>('room.settings', { roomId, chat }),
  budgets: (roomId: string) => call<BudgetRow[]>('budgets', { roomId }),
  roomAgents: (roomId: string) => call<RoomAgent[]>('room.agents', { roomId }),
  chatActivity: () => call<ChatActivity[]>('chat.activity', {}),
};

export function onStream(listener: (m: ApiStream) => void): () => void {
  return window.agentRooms.onStream(listener);
}
