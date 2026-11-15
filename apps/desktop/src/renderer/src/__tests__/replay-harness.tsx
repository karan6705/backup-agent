/**
 * Render the whole app against recorded daemon data: a stand-in bridge
 * answers every API call from a recording (status, rooms, each room's events,
 * plans, budgets and agents, cards, activity), then the test opens every room
 * on both tabs. Used by replay.test.tsx for each earlier version's data and,
 * with AR_REPLAY_JSON set, for an export of a copy of a real database
 * (packages/daemon/scripts/replay-export.mjs).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { RoomSummary, type ApiResponse } from '@agent-rooms/protocol';
import { expect } from 'vitest';
import { App, useNav } from '../App';
import { ErrorBoundary } from '../ErrorBoundary';
import { useLive } from '../live';
import { useRoomTab } from '../lib/room-tab';
import { TooltipProvider } from '../components/ui/tooltip';

export interface Recording {
  status?: unknown;
  rooms: unknown[];
  perRoom: Record<string, { events: unknown[]; plans: unknown[]; budgets: unknown[]; tasks?: unknown[]; patches?: unknown[]; applyState?: unknown }>;
  /** room.agents answers by room; a room not listed answers from its settings, each agent ready with a profile. */
  roomAgents?: Record<string, unknown[]>;
  agents?: unknown[];
  cards?: unknown[];
  activity?: unknown[];
}

/** A stand-in daemon answering from a recording. Unknown methods fail like the daemon would. */
export function recordedBridge(rec: Recording) {
  let id = 0;
  const ok = (result: unknown): ApiResponse => ({ v: 1, id: ++id, ok: true, result });
  const roomId = (p: unknown) => (p as { roomId: string }).roomId;
  const room = (p: unknown) => rec.perRoom[roomId(p)];
  const handlers: Record<string, (p: unknown) => unknown> = {
    status: () => rec.status ?? { version: '0.0.0', build: 'development', egressEnforced: false },
    'rooms.list': () => rec.rooms,
    'agents.status': () => rec.agents ?? [],
    'timeline.page': (p) => {
      const { afterSeq, limit } = p as { afterSeq: number; limit: number };
      const events = (room(p)?.events ?? []).filter((e) => (e as { seq: number }).seq > afterSeq).slice(0, limit);
      return { events, nextSeq: (events.at(-1) as { seq: number } | undefined)?.seq ?? afterSeq };
    },
    'approvals.waiting': () => rec.cards ?? [],
    'chat.activity': () => rec.activity ?? [],
    plans: (p) => room(p)?.plans ?? [],
    budgets: (p) => room(p)?.budgets ?? [],
    tasks: (p) => room(p)?.tasks ?? [],
    patches: (p) => room(p)?.patches ?? [],
    'apply.state': (p) => room(p)?.applyState ?? { checkout: { clean: true }, branches: [], applies: [], mergedTasks: 0 },
    'room.agents': (p) => {
      const listed = rec.roomAgents?.[roomId(p)];
      if (listed) return listed;
      const r = rec.rooms.find((x) => (x as { roomId?: string }).roomId === roomId(p)) as { room?: { agents?: Array<{ agent: string; vendor: string }> } } | undefined;
      return (r?.room?.agents ?? []).map((a) => ({ ...a, readiness: 'ready', profile: 'reading code' }));
    },
  };
  return {
    request: async (method: string, params?: unknown): Promise<ApiResponse> => {
      const h = handlers[method];
      return h ? ok(h(params ?? {})) : { v: 1, id: ++id, ok: false, error: { code: 'unknown_method', message: method } };
    },
    onStream: () => () => undefined,
  };
}

/** Mount the app on a recording and open every readable room on both tabs. */
export async function renderEveryScreen(rec: Recording): Promise<{ errors: string[]; itemErrors: number; messages: number }> {
  (window as unknown as { agentRooms: unknown }).agentRooms = recordedBridge(rec);
  useNav.setState({ view: { kind: 'home' } });
  useRoomTab.setState({ tab: 'chat' });
  useLive.setState({ cards: {}, activity: {}, plans: {} });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  // What the live store would have loaded from the daemon (cards, activity), parsed the same way.
  const { api } = await import('../api');
  const [cards, activity] = await Promise.all([api.waiting(), api.chatActivity()]);
  act(() => {
    useLive.setState({
      cards: Object.fromEntries(cards.map((c) => [c.requestId, c])),
      activity: Object.fromEntries(activity.map((a) => [`${a.roomId}|${a.agent}`, a])),
      plans: {},
    });
  });

  const errors: string[] = [];
  let itemErrors = 0;
  let messages = 0;
  const check = (where: string) => {
    const broken = screen.queryByTestId('render-error');
    if (broken) errors.push(`${where}: ${broken.textContent ?? ''}`);
    return !broken;
  };
  const readable = rec.rooms.filter((r) => RoomSummary.safeParse(r).success) as Array<{ roomId: string }>;
  if (readable.length > 0) await waitFor(() => expect(screen.queryAllByTestId('room-item').length + (screen.queryByTestId('render-error') ? 99 : 0)).toBeGreaterThanOrEqual(readable.length));
  if (!check('home')) return { errors, itemErrors, messages };
  for (const { roomId } of readable) {
    for (const tab of ['chat', 'plan'] as const) {
      await act(async () => {
        useNav.setState({ view: { kind: 'room', roomId } });
        useRoomTab.setState({ tab });
      });
      const events = rec.perRoom[roomId]?.events.length ?? 0;
      if (tab === 'chat' && events > 0) {
        // History loaded: a timeline row (message or event line) shows, or an error did.
        await waitFor(() =>
          expect(screen.queryAllByTestId('message-group').length + screen.queryAllByTestId(/^event-/).length + screen.queryAllByTestId('item-error').length + (screen.queryByTestId('render-error') ? 1 : 0)).toBeGreaterThan(0),
        );
      }
      await act(async () => new Promise((res) => setTimeout(res, 30)));
      if (!check(`room ${roomId} ${tab}`)) return { errors, itemErrors, messages };
      if (tab === 'chat') {
        itemErrors += screen.queryAllByTestId('item-error').length;
        messages += screen.queryAllByTestId('message').length;
      } else {
        itemErrors += screen.queryAllByTestId('item-error').length;
      }
    }
  }
  return { errors, itemErrors, messages };
}
