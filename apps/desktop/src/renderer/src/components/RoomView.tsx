import type { RoomSummary } from '@agent-rooms/protocol';
import { useEffect, useRef } from 'react';
import { api } from '../api';
import { useCards, useRoomEvents } from '../hooks';
import { safeLine } from '../text';
import { ApprovalCard } from './ApprovalCard';
import { EventRow } from './EventRow';
import { Composer, CostPanel } from './RoomParts';

/** One room: the timeline of every event, the cards waiting for the owner, costs, and the composer. */
export function RoomView({ room }: { room: RoomSummary }) {
  const { events, error } = useRoomEvents(room.roomId);
  const cards = useCards(room.roomId);
  const bottom = useRef<HTMLLIElement>(null);
  // A statement, not the arrow's value: Chromium's scrollIntoView returns a promise, which React would take for a cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [events.length]);
  const agents = room.room?.agents.map((a) => a.agent) ?? [];

  return (
    <div className="grid h-full grid-cols-[1fr_22rem] overflow-hidden">
      <div className="flex min-w-0 flex-col overflow-hidden">
        <header className="border-b border-neutral-800 px-4 py-2">
          <h2 data-testid="room-title" className="font-semibold">{safeLine(room.room?.name ?? room.repo, 120)}</h2>
          <p className="truncate font-mono text-xs text-neutral-500">{safeLine(room.repo, 300)}</p>
          {room.room && (
            <p className="text-xs text-neutral-400">
              Agents: {agents.join(', ')}. Planner: {room.room.planner}.
            </p>
          )}
        </header>
        <ol data-testid="timeline" className="flex-1 overflow-y-auto">
          {events.map((e) => (
            <EventRow key={e.seq} event={e} />
          ))}
          <li ref={bottom} aria-hidden="true" />
        </ol>
        {error && <p className="px-3 text-xs text-red-300">{safeLine(error, 300)}</p>}
        <Composer roomId={room.roomId} agents={agents} events={events} />
      </div>
      <aside className="flex flex-col gap-3 overflow-y-auto border-l border-neutral-800 p-3">
        <section data-testid="cards" className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">Waiting for you ({cards.length})</h3>
          {cards.map((c) => (
            <ApprovalCard
              key={c.requestId}
              card={c}
              onAnswer={async (a) => {
                await api.answer(c.requestId, a.granted, a.typed);
              }}
            />
          ))}
        </section>
        <CostPanel roomId={room.roomId} />
      </aside>
    </div>
  );
}
