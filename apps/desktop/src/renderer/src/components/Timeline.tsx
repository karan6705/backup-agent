import type { ApprovalCardWire, ChatActivity, StoredEvent } from '@agent-rooms/protocol';
import { Check, CircleAlert, ClipboardList, FolderGit2, GitBranch, Info, Lock, OctagonX, Play, Route, X } from 'lucide-react';
import { useRoomTab } from '../lib/room-tab';
import type { ReactNode } from 'react';
import { cn } from '../lib/utils';
import { safeLine, safeText } from '../text';
import { ApprovalCard, type CardAnswer } from './ApprovalCard';
import { AgentAvatar, agentColor, OwnerAvatar } from './ui/avatar';
import { withMentions } from './RichText';
import { Untrusted } from './Untrusted';
import { CouldNotDisplay, ItemBoundary } from '../ErrorBoundary';
import { isUnreadable, type TimelineEvent } from '../lib/parse';

const time = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const fullTime = (ts: string) => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium', hour12: false });
const GROUP_MS = 5 * 60_000;

type Bubble = { kind: 'bubble'; key: string; from: string; to: string; body: string; ts: string; board: boolean };
type Chip = { kind: 'chip'; key: string; ts: string; tone: 'muted' | 'success' | 'danger' | 'warning'; icon?: ReactNode; text: ReactNode; testid?: string };
type Inline = { kind: 'card'; key: string; card: ApprovalCardWire };
type Broken = { kind: 'broken'; key: string };
type Item = Bubble | Chip | Inline | Broken;

const VERB: Record<string, string> = { file_read: 'read', shell: 'ran', file_write: 'changed', network: 'fetched', secret: 'read', package_install: 'installed', merge: 'merged', push: 'pushed', mcp: 'used', other: 'used' };

/** A tool call's display with the agent's own checkout folder left out (paths read from the repository root). */
function shortDisplay(display: string, cwd: string): string {
  const roots = [cwd, cwd.replace(/^\/private(?=\/)/, ''), `/private${cwd}`].map((r) => `${r.replace(/\/$/, '')}/`);
  let out = display;
  for (const r of roots) out = out.split(r).join('');
  return out;
}

/** The room's events as chat items. Agent-written parts stay untrusted text. */
export function toItems(events: TimelineEvent[], cards: Record<string, ApprovalCardWire>): Item[] {
  const requests = new Map<string, StoredEvent & { type: 'tool_request' }>();
  const items: Item[] = [];
  const chip = (e: StoredEvent, tone: Chip['tone'], text: ReactNode, icon?: ReactNode) => items.push({ kind: 'chip', key: e.id, ts: e.ts, tone, text, ...(icon ? { icon } : {}), testid: `event-${e.type}` });
  for (const e of events) {
    if (isUnreadable(e)) {
      items.push({ kind: 'broken', key: `${e.id}-${e.seq}` });
      continue;
    }
    try {
      addItem(e);
    } catch {
      items.push({ kind: 'broken', key: e.id });
    }
  }
  return items;

  function addItem(e: StoredEvent): void {
    switch (e.type) {
      case 'message': {
        const p = e.payload;
        if (p.from === 'coordinator') {
          const routed = p.body.startsWith('Routed to ');
          const stopped = p.body.startsWith('Stopped');
          chip(e, stopped ? 'warning' : 'muted', safeLine(p.body, 300), routed ? <Route /> : stopped ? <OctagonX /> : <Info />);
        }
        else items.push({ kind: 'bubble', key: e.id, from: p.from, to: p.to, body: p.body, ts: e.ts, board: p.kind === 'board' });
        break;
      }
      case 'repo': {
        const p = e.payload;
        const repo = safeLine(p.repo.split('/').filter(Boolean).at(-1) ?? p.repo, 80);
        if (p.action === 'pinned') chip(e, 'muted', `Room created on ${repo}`, <FolderGit2 />);
        else if (p.action === 'repinned') chip(e, 'muted', `Room repinned to ${repo}`, <FolderGit2 />);
        else if (p.action === 'settings_changed') chip(e, 'muted', 'Room settings changed', <FolderGit2 />);
        else if (p.action === 'integration_created') chip(e, 'muted', `Made the room's integration branch in ${repo}. Your own branches are not touched.`, <GitBranch />);
        break;
      }
      case 'tool_request':
        requests.set(e.payload.request_id, e);
        break;
      case 'decision': {
        const p = e.payload;
        const req = requests.get(p.request_id);
        if (p.outcome === 'ask' || p.outcome === 'ask_typed' || !req) break;
        const what = (
          <>
            {safeLine(req.payload.agent, 32)} {VERB[req.payload.action_class] ?? 'used'}{' '}
            <Untrusted text={shortDisplay(req.payload.display, req.payload.cwd)} line max={120} className="font-mono text-[11px]" />
          </>
        );
        if (p.outcome === 'allow') chip(e, 'muted', what, <Check />);
        else
          chip(
            e,
            'danger',
            <>
              {what} <span className="opacity-80">· denied{p.rule_id === 'chat-read-only' ? ' (read-only chat)' : ''}</span>
            </>,
            p.rule_id === 'chat-read-only' ? <Lock /> : <X />,
          );
        break;
      }
      case 'approval': {
        const p = e.payload;
        const waiting = cards[p.request_id];
        if (p.action === 'requested') {
          if (waiting) items.push({ kind: 'card', key: e.id, card: waiting });
          break;
        }
        const req = requests.get(p.request_id);
        const what = req ? <Untrusted text={shortDisplay(req.payload.display, req.payload.cwd)} line max={120} className="font-mono text-[11px]" /> : 'the request';
        if (p.action === 'granted') chip(e, 'success', <>You allowed {what}{p.scope === 'room' ? ' for this room' : ''}</>, <Check />);
        else if (p.action === 'denied') chip(e, 'danger', <>{p.approver?.id === 'no-answer' ? 'Denied' : 'You denied'} {what}</>, <X />);
        else chip(e, 'warning', <>No answer in time, denied {what}</>, <X />);
        break;
      }
      case 'agent': {
        const p = e.payload;
        if (p.action === 'error') chip(e, 'danger', `${safeLine(p.agent, 32)}: ${safeLine(p.error ?? 'something went wrong', 300)}`, <CircleAlert />);
        else if (p.action === 'out_of_lease_change') chip(e, 'warning', `${safeLine(p.agent, 32)} changed files outside its area: ${(p.paths ?? []).map((x) => safeLine(x, 80)).join(', ')}`, <CircleAlert />);
        else if (p.action === 'install_completed') chip(e, 'success', `Installed ${safeLine(`${p.install?.name ?? 'dependencies'}${p.install?.version ? `@${p.install.version}` : ''}`, 120)}`, <Check />);
        else if (p.action === 'install_failed') chip(e, 'danger', `Install failed: ${safeLine(p.error ?? '', 200)}`, <X />);
        break;
      }
      case 'plan': {
        const p = e.payload;
        const n = `${p.tasks.length} ${p.tasks.length === 1 ? 'task' : 'tasks'}`;
        const text =
          p.action === 'proposed'
            ? `${safeLine(e.actor.id, 32)} proposed plan v${p.version} (${n})`
            : p.action === 'approved'
              ? `You approved plan v${p.version}`
              : p.action === 'rejected'
                ? `You rejected plan v${p.version}`
                : `Plan v${p.version} ${p.action}`;
        chip(e, p.action === 'approved' ? 'success' : p.action === 'rejected' ? 'danger' : 'muted', <PlanChip text={text} />, <ClipboardList />);
        break;
      }
      case 'task': {
        const p = e.payload;
        const who = p.agent ? safeLine(p.agent, 32) : 'the agent';
        if (p.action === 'started') chip(e, 'muted', `${who} started a task in its own worktree`, <Play />);
        else if (p.action === 'done_reported') chip(e, 'success', `${who} reported its task done`, <Check />);
        else if (p.action === 'done') chip(e, 'success', 'A task was merged', <Check />);
        else if (p.action === 'failed') chip(e, 'danger', `A task failed: ${safeLine(p.note ?? 'no reason given', 200)}`, <X />);
        else if (p.action === 'cancelled') chip(e, 'warning', `A task stopped: ${safeLine(p.note ?? 'stopped', 200)}`, <OctagonX />);
        // created, claimed and the agents' requests: the plan board shows these.
        break;
      }
      case 'lease':
        if (e.payload.action === 'granted' || e.payload.action === 'denied') {
          chip(e, e.payload.action === 'granted' ? 'muted' : 'warning', `${safeLine(e.payload.agent, 32)} ${e.payload.action === 'granted' ? 'may now' : 'may not'} ${e.payload.mode} ${e.payload.globs.map((g) => safeLine(g, 60)).join(', ')}`);
        }
        break;
      case 'worktree':
        // Checkouts come and go with every chat session; not chat-worthy.
        break;
    }
  }
}

/** A plan chip with a link to the board. */
function PlanChip({ text }: { text: string }) {
  const setTab = useRoomTab((s) => s.set);
  return (
    <>
      {text}{' '}
      <button type="button" data-testid="plan-chip-open" onClick={() => setTab('plan')} className="font-medium text-primary hover:underline">
        Open the plan
      </button>
    </>
  );
}

/** Consecutive bubbles from one sender within a few minutes share a header. */
function groups(items: Item[]): Array<Item | { kind: 'group'; key: string; from: string; bubbles: Bubble[] }> {
  const out: Array<Item | { kind: 'group'; key: string; from: string; bubbles: Bubble[] }> = [];
  for (const it of items) {
    const prev = out.at(-1);
    if (it.kind === 'bubble' && prev?.kind === 'group' && prev.from === it.from && Date.parse(it.ts) - Date.parse(prev.bubbles.at(-1)!.ts) < GROUP_MS) prev.bubbles.push(it);
    else if (it.kind === 'bubble') out.push({ kind: 'group', key: it.key, from: it.from, bubbles: [it] });
    else out.push(it);
  }
  return out;
}

const CHIP_TONE: Record<Chip['tone'], string> = {
  muted: 'text-muted-foreground',
  success: 'text-success',
  danger: 'text-destructive',
  warning: 'text-warning-foreground',
};

function ChipRow({ chip }: { chip: Chip }) {
  return (
    <li data-testid={chip.testid} data-kind="chip" className="flex justify-center px-6 py-1" title={fullTime(chip.ts)}>
      <span className={cn('inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-0.5 text-[12px] [&_svg]:size-3.5 [&_svg]:shrink-0', CHIP_TONE[chip.tone])}>
        {chip.icon}
        <span className="min-w-0 truncate">{chip.text}</span>
      </span>
    </li>
  );
}

function Group({ from, bubbles, vendors }: { from: string; bubbles: Bubble[]; vendors: Record<string, string> }) {
  const own = from === 'owner';
  const first = bubbles[0]!;
  const name = own ? 'You' : safeLine(from, 32);
  return (
    <li data-testid="message-group" data-from={own ? 'owner' : from} className={cn('flex gap-2.5 px-6 py-1.5', own && 'flex-row-reverse')}>
      {own ? <OwnerAvatar className="mt-0.5" /> : <AgentAvatar name={from} {...(vendors[from] ? { vendor: vendors[from] } : {})} className="mt-0.5" />}
      <div className={cn('flex min-w-0 max-w-[min(42rem,78%)] flex-col gap-1', own && 'items-end')}>
        <div className={cn('flex items-baseline gap-2 text-[12px]', own && 'flex-row-reverse')}>
          <span className="font-semibold" style={own ? undefined : { color: agentColor(from, vendors[from]) }}>
            {name}
          </span>
          <span className="text-subtle-foreground" title={fullTime(first.ts)}>
            {time(first.ts)}
          </span>
        </div>
        {bubbles.map((b) => (
          <div key={b.key} data-testid="message" data-type="message" className={cn('group/bubble relative flex items-end gap-2', own && 'flex-row-reverse')}>
            <div
              className={cn(
                'min-w-0 rounded-lg px-3 py-2 text-[14px] leading-relaxed',
                own ? 'rounded-tr-sm bg-bubble-own text-bubble-own-foreground' : 'rounded-tl-sm bg-bubble text-foreground',
              )}
            >
              {(b.board || (own && b.to !== 'all')) && (
                <div className={cn('mb-0.5 text-[11px] font-medium', own ? 'text-bubble-own-foreground/75' : 'text-muted-foreground')}>
                  to {b.to === 'all' ? 'everyone' : b.to === 'owner' ? 'you' : safeLine(b.to, 32)}
                </div>
              )}
              {own ? (
                <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{withMentions(safeText(b.body, 16_000), 'font-semibold underline decoration-bubble-own-foreground/40 underline-offset-2')}</span>
              ) : (
                <Untrusted text={b.body} from={from} variant="rich" />
              )}
            </div>
            <time className="shrink-0 pb-1 text-[11px] text-subtle-foreground opacity-0 transition-opacity group-hover/bubble:opacity-100" title={fullTime(b.ts)}>
              {time(b.ts)}
            </time>
          </div>
        ))}
      </div>
    </li>
  );
}

/** An agent at work: its reply so far (untrusted, streaming), or dots. */
function Typing({ activity, vendor }: { activity: ChatActivity; vendor?: string }) {
  const name = safeLine(activity.agent, 32);
  return (
    <li data-testid="typing" data-agent={activity.agent} className="flex gap-2.5 px-6 py-1.5">
      <AgentAvatar name={activity.agent} {...(vendor ? { vendor } : {})} className="mt-0.5" />
      <div className="flex min-w-0 max-w-[min(42rem,78%)] flex-col gap-1">
        <div className="flex items-baseline gap-2 text-[12px]">
          <span className="font-semibold" style={{ color: agentColor(activity.agent, vendor) }}>
            {name}
          </span>
          <span className="text-subtle-foreground">
            {activity.state === 'starting' ? 'starting, read-only' : activity.task === 'route' ? 'is choosing who answers' : activity.task === 'summary' ? 'is summarizing' : 'is writing'}
          </span>
        </div>
        <div className="rounded-lg rounded-tl-sm bg-bubble px-3 py-2 text-[14px] leading-relaxed">
          {activity.draft && <Untrusted text={activity.draft} from={activity.agent} variant="rich" />}
          <span aria-label={`${name} is working`} className={cn('inline-flex items-center gap-1 align-middle', activity.draft && 'ml-1')}>
            {[0, 1, 2].map((i) => (
              <span key={i} className="size-1.5 animate-typing rounded-full bg-muted-foreground" style={{ animationDelay: `${i * 0.15}s` }} />
            ))}
          </span>
        </div>
      </div>
    </li>
  );
}

export function Timeline({
  events,
  cards,
  activity,
  vendors,
  onAnswer,
  empty,
}: {
  events: TimelineEvent[];
  cards: Record<string, ApprovalCardWire>;
  activity: ChatActivity[];
  vendors: Record<string, string>;
  onAnswer: (card: ApprovalCardWire, a: CardAnswer) => Promise<void>;
  empty?: ReactNode;
}) {
  const items = groups(toItems(events, cards));
  const working = activity.filter((a) => a.state === 'working' || a.state === 'starting');
  const hasMessages = items.some((i) => i.kind === 'group');
  return (
    <>
      {items.map((it) =>
        it.kind === 'broken' ? (
          <CouldNotDisplay key={it.key} as="li" />
        ) : (
          <ItemBoundary key={it.key} as="li">
            {it.kind === 'group' ? (
              <Group from={it.from} bubbles={it.bubbles} vendors={vendors} />
            ) : it.kind === 'chip' ? (
              <ChipRow chip={it} />
            ) : it.kind === 'card' ? (
              <li data-testid="inline-card" className="mx-auto w-full max-w-xl px-6 py-2">
                <ApprovalCard card={it.card} compact onAnswer={(a) => onAnswer(it.card, a)} {...(vendors[it.card.agent] ? { vendor: vendors[it.card.agent] } : {})} />
              </li>
            ) : null}
          </ItemBoundary>
        ),
      )}
      {!hasMessages && working.length === 0 && empty}
      {working.map((a) => (
        <ItemBoundary key={a.agent} as="li">
          <Typing activity={a} {...(vendors[a.agent] ? { vendor: vendors[a.agent] } : {})} />
        </ItemBoundary>
      ))}
    </>
  );
}
