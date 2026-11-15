import type { ApprovalCardWire, RoomSummary } from '@agent-rooms/protocol';
import { FolderGit2, MessagesSquare, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useRoomEvents } from '../hooks';
import { ItemBoundary } from '../ErrorBoundary';
import { useLive } from '../live';
import { safeLine } from '../text';
import { ApprovalCard } from './ApprovalCard';
import { AgentsPanel, Composer, CostPanel, LimitsPanel, SectionTitle } from './RoomParts';
import { PlanBoard, StartPlanning } from './PlanBoard';
import { Timeline } from './Timeline';
import { useRoomTab } from '../lib/room-tab';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

const answerCard = async (card: ApprovalCardWire, a: { granted: boolean; typed?: string }) => {
  await api.answer(card.requestId, a.granted, a.typed);
};

/** One line on what the room is doing now. */
function statusLine(cards: number, working: string[], agents: number, planWaiting = false): string {
  if (planWaiting && cards === 0) return 'A plan is waiting for your approval';
  if (cards > 0) return cards === 1 ? '1 request is waiting for you' : `${cards} requests are waiting for you`;
  if (working.length === 1) return `${working[0]} is working`;
  if (working.length > 1) return `${working.join(' and ')} are working`;
  return `${agents} ${agents === 1 ? 'agent' : 'agents'}, read-only chat until you approve a plan`;
}

function EmptyRoom({ agents }: { agents: string[] }) {
  return (
    <li data-testid="room-empty" className="flex flex-1 flex-col items-center justify-center px-8 py-16 text-center">
      <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-primary-soft text-primary">
        <MessagesSquare className="size-5" />
      </div>
      <h3 className="text-[15px] font-semibold">Start with a question</h3>
      <p className="mt-1 max-w-sm text-[13px] text-muted-foreground">
        Ask {agents.length > 1 ? 'your agents' : agents[0] ? safeLine(agents[0], 32) : 'an agent'} about this repository. They can read the code, but they cannot change anything until you approve a
        plan.
      </p>
    </li>
  );
}

/** One room: the chat, the cards waiting for the owner, agents and usage, and the composer. */
export function RoomView({ room }: { room: RoomSummary }) {
  const { all, events, error } = useRoomEvents(room.roomId);
  const allCards = useLive((s) => s.cards);
  const allActivity = useLive((s) => s.activity);
  const roomCards = useMemo(() => Object.fromEntries(Object.entries(allCards).filter(([, c]) => c.roomId === room.roomId)), [allCards, room.roomId]);
  const cardList = useMemo(() => Object.values(roomCards).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)), [roomCards]);
  const activity = useMemo(() => Object.values(allActivity).filter((a) => a.roomId === room.roomId), [allActivity, room.roomId]);
  const agents = room.room?.agents.map((a) => a.agent) ?? [];
  const vendors = useMemo(() => Object.fromEntries((room.room?.agents ?? []).map((a) => [a.agent, a.vendor])), [room.room]);
  const working = activity.filter((a) => a.state === 'working' || a.state === 'starting').map((a) => safeLine(a.agent, 32));
  const planWaiting = useLive((s) => !!s.plans[room.roomId]);
  const [planning, setPlanning] = useState(false);
  const { tab, set: setTab } = useRoomTab();
  // A new proposal opens the board.
  useEffect(() => {
    if (planWaiting) setTab('plan');
  }, [planWaiting, setTab]);

  const scroller = useRef<HTMLDivElement>(null);
  const draftLength = activity.reduce((n, a) => n + (a.draft?.length ?? 0), 0);
  // Follow the conversation while the owner is near the bottom.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 240) el.scrollTop = el.scrollHeight;
  }, [all.length, draftLength, working.length, cardList.length]);

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_18rem]">
      <div className="relative flex min-h-0 min-w-0 flex-col">
        <header className="flex items-center gap-4 border-b border-border px-6 py-3">
          <div className="min-w-0 flex-1">
            <h2 data-testid="room-title" className="truncate text-[15px] font-semibold leading-tight">
              {safeLine(room.room?.name ?? room.repo, 120)}
            </h2>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground">
              <FolderGit2 className="size-3.5 shrink-0" />
              <span className="truncate font-mono text-[11px]" title={safeLine(room.repo, 300)}>
                {safeLine(room.repo, 300)}
              </span>
              <span className="text-subtle-foreground">·</span>
              <span data-testid="room-status" className={cardList.length > 0 || planWaiting ? 'shrink-0 text-warning-foreground' : 'shrink-0'}>
                {statusLine(cardList.length, working, agents.length, planWaiting)}
              </span>
            </div>
          </div>
          <Button data-testid="start-planning" variant={planWaiting ? 'outline' : 'default'} disabled={!room.room} onClick={() => setPlanning((p) => !p)}>
            <Sparkles />
            Start planning
          </Button>
        </header>

        {planning && room.room && <StartPlanning roomId={room.roomId} planner={room.room.planner} onCancel={() => setPlanning(false)} onStarted={() => setPlanning(false)} />}
        <nav className="flex gap-1 border-b border-border px-6" aria-label="Room views">
          {(['chat', 'plan'] as const).map((t) => (
            <button
              key={t}
              data-testid={`tab-${t}`}
              onClick={() => setTab(t)}
              className={cn(
                '-mb-px flex items-center gap-1.5 border-b-2 px-2 py-2 text-[13px] font-medium transition-colors',
                tab === t ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t === 'chat' ? 'Chat' : 'Plan'}
              {t === 'plan' && planWaiting && <span className="size-1.5 rounded-full bg-warning" />}
            </button>
          ))}
        </nav>
        {tab === 'plan' ? (
          <div className="min-h-0 flex-1">
            <PlanBoard roomId={room.roomId} vendors={vendors} onStartPlanning={() => setPlanning(true)} />
          </div>
        ) : (
          <>
            <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
              <ol data-testid="timeline" className="flex min-h-full flex-col py-4">
                <Timeline events={all} cards={roomCards} activity={activity} vendors={vendors} onAnswer={answerCard} empty={<EmptyRoom agents={agents} />} />
              </ol>
            </div>
            {error && <p className="px-6 text-xs text-destructive">{safeLine(error, 300)}</p>}
          </>
        )}
        <Composer roomId={room.roomId} agents={agents} events={events} busy={working.length > 0} {...(room.room ? { planner: room.room.planner } : {})} />
      </div>

      <aside className="flex min-h-0 flex-col gap-6 overflow-y-auto border-l border-border bg-sidebar/50 px-4 py-4">
        <section data-testid="cards">
          <SectionTitle count={cardList.length}>Waiting for you</SectionTitle>
          {cardList.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">Nothing needs you right now.</p>
          ) : (
            <div className="space-y-3">
              {cardList.map((c) => (
                <ItemBoundary key={c.requestId}>
                  <ApprovalCard card={c} onAnswer={(a) => answerCard(c, a)} {...(vendors[c.agent] ? { vendor: vendors[c.agent] } : {})} />
                </ItemBoundary>
              ))}
            </div>
          )}
        </section>
        <ItemBoundary key={`agents-${room.roomId}`}>
          <AgentsPanel roomId={room.roomId} activity={activity} />
        </ItemBoundary>
        <ItemBoundary key={`cost-${room.roomId}`}>
          <CostPanel roomId={room.roomId} />
        </ItemBoundary>
        {room.room && (
          <ItemBoundary key={`limits-${room.roomId}`}>
            <LimitsPanel roomId={room.roomId} room={room.room} />
          </ItemBoundary>
        )}
      </aside>
    </div>
  );
}
