/**
 * The page's side of the typed API: one function per call, and the stream.
 * Everything the daemon returns that an agent wrote is untrusted text; the
 * components render it as text only (never HTML, never links).
 */

import type { AgentStatus, ApiResponse, ApiStream, RoomSummary, StatusResult } from '@agent-rooms/protocol';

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

export const api = {
  status: () => call<StatusResult>('status'),
  rooms: () => call<RoomSummary[]>('rooms.list'),
  agents: () => call<AgentStatus[]>('agents.status'),
};

export function onStream(listener: (m: ApiStream) => void): () => void {
  return window.agentRooms.onStream(listener);
}
