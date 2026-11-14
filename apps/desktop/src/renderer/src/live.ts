/**
 * What is happening now, across every room: approval cards waiting for the
 * owner and each chat agent's state. Fed by the daemon's stream after one
 * initial load; the daemon stays the only source.
 */
import type { ApprovalCardWire, ChatActivity } from '@agent-rooms/protocol';
import { create } from 'zustand';
import { api, onStream } from './api';

interface Live {
  /** Cards still waiting, by request id. */
  cards: Record<string, ApprovalCardWire>;
  /** Chat agents by `room|agent`. A stopped agent is removed. */
  activity: Record<string, ChatActivity>;
  /** Rooms with a proposed plan waiting for the owner. */
  plans: Record<string, boolean>;
}

export const useLive = create<Live>(() => ({ cards: {}, activity: {}, plans: {} }));

const SETTLED = new Set(['granted', 'denied', 'expired']);
const key = (a: { roomId: string; agent: string }) => `${a.roomId}|${a.agent}`;

/** Start following the stream. Returns a stop function. */
export function startLive(): () => void {
  const settled = new Set<string>();
  const seen = new Set<string>();
  const setCard = (c: ApprovalCardWire) => {
    if (settled.has(c.requestId)) return;
    useLive.setState((s) => ({ cards: { ...s.cards, [c.requestId]: c } }));
  };
  const setActivity = (a: ChatActivity) => {
    seen.add(key(a));
    useLive.setState((s) => {
      const activity = { ...s.activity };
      if (a.state === 'stopped') delete activity[key(a)];
      else activity[key(a)] = a;
      return { activity };
    });
  };
  const off = onStream((m) => {
    if (m.stream === 'card') setCard(m.card);
    else if (m.stream === 'activity') setActivity(m.activity);
    else if (m.stream === 'event' && m.event.type === 'plan') {
      const waiting = m.event.payload.action === 'proposed';
      const room = m.event.room_id;
      useLive.setState((s) => ({ plans: { ...s.plans, [room]: waiting } }));
    } else if (m.stream === 'event' && m.event.type === 'approval' && SETTLED.has(m.event.payload.action)) {
      const id = m.event.payload.request_id;
      settled.add(id);
      useLive.setState((s) => {
        if (!(id in s.cards)) return s;
        const cards = { ...s.cards };
        delete cards[id];
        return { cards };
      });
    }
  });
  void api
    .waiting()
    .then((cards) => cards.forEach(setCard))
    .catch(() => undefined);
  void api
    .rooms()
    .then((rooms) => useLive.setState((s) => ({ plans: { ...Object.fromEntries(rooms.map((r) => [r.roomId, !!r.planWaiting])), ...s.plans } })))
    .catch(() => undefined);
  void api
    .chatActivity()
    .then((list) => list.filter((a) => !seen.has(key(a))).forEach(setActivity))
    .catch(() => undefined);
  return off;
}

export type RoomStatus = 'waiting' | 'working' | 'idle';

/** One room's state for the sidebar: a card waits for the owner, an agent works, or all quiet. */
export function roomStatus(live: Live, roomId: string): RoomStatus {
  if (live.plans[roomId] || Object.values(live.cards).some((c) => c.roomId === roomId)) return 'waiting';
  if (Object.values(live.activity).some((a) => a.roomId === roomId && (a.state === 'working' || a.state === 'starting'))) return 'working';
  return 'idle';
}
