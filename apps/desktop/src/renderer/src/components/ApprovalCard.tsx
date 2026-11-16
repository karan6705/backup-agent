import type { ApprovalCardWire, StoredEvent } from '@agent-rooms/protocol';
import { ChevronRight, Clock, GitMerge, ShieldAlert, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useSecondsLeft } from '../hooks';
import { cn } from '../lib/utils';
import { safeLine } from '../text';
import { AgentAvatar } from './ui/avatar';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { MergeReview } from './MergeReview';
import { Untrusted } from './Untrusted';

export interface CardAnswer {
  granted: boolean;
  typed?: string;
}

/** Who an event is from, in plain words. */
export function actorOf(e: StoredEvent): string {
  if (e.actor.kind === 'human') return 'you';
  if (e.actor.kind === 'coordinator') return 'Agent Rooms';
  return safeLine(e.actor.id, 32);
}

/** What the agent wants, in words, by policy category. */
const ASKS: Record<string, string> = {
  other_shell: 'wants to run a command',
  read_only_shell: 'wants to run a command',
  dangerous: 'wants to do something risky',
  network: 'wants to reach the network',
  secret: 'wants to read a secret',
  package_install: 'wants to install a package',
  write_outside_lease: 'wants to change a file outside its area',
  write_in_lease: 'wants to change a file',
  read_outside: 'wants to read outside the repository',
  merge: 'wants to merge its work',
  apply: 'wants to change your branch',
  push: 'wants to push or deploy',
  plan_execute: 'wants to run the plan',
  repo_config: 'needs you to accept a changed git config',
  mcp: 'wants to use a tool',
};

/** One event of the causal chain. */
function ChainItem({ event: e }: { event: StoredEvent }) {
  const remote = e.origin === 'remote_user' || e.origin === 'remote_agent';
  const who = (
    <span className="font-medium text-foreground">
      {actorOf(e)}
      {remote ? ' (REMOTE)' : ''}
    </span>
  );
  if (e.type === 'message') {
    return (
      <>
        {who} to {safeLine(e.payload.to, 32)}: <Untrusted text={e.payload.body} from={e.payload.from} line max={300} />
      </>
    );
  }
  if (e.type === 'tool_request') {
    return (
      <>
        {who} asked to use {safeLine(e.payload.tool, 64)}: <Untrusted text={e.payload.display} line max={300} />
      </>
    );
  }
  return (
    <>
      {who} {e.type}
      {'action' in e.payload ? ` ${safeLine(String((e.payload as { action: string }).action), 40)}` : ''}
    </>
  );
}

/** Shown before the owner expands a long command. */
const PREVIEW_LINES = 6;
const PREVIEW_CHARS = 400;

/** The command, cut when long, with a button to read all of it before deciding. */
function CardAction({ action }: { action: string }) {
  const [open, setOpen] = useState(false);
  const lines = action.split('\n');
  const long = lines.length > PREVIEW_LINES || action.length > PREVIEW_CHARS;
  const preview = long ? lines.slice(0, PREVIEW_LINES).join('\n').slice(0, PREVIEW_CHARS) : action;
  return (
    <div data-testid="card-action">
      <div className={cn(open && 'max-h-[50vh] overflow-y-auto rounded-md')}>
        <Untrusted text={open ? action : preview} max={open ? 65_536 : PREVIEW_CHARS} variant="code" />
      </div>
      {long && (
        <button data-testid="card-expand" type="button" onClick={() => setOpen((o) => !o)} className="mt-1 text-xs font-medium text-primary hover:underline">
          {open ? 'Show less' : `Show the full command (${lines.length} ${lines.length === 1 ? 'line' : 'lines'}, ${action.length.toLocaleString()} characters)`}
        </button>
      )}
    </div>
  );
}

function Countdown({ seconds }: { seconds: number }) {
  return (
    <Badge data-testid="card-expiry" variant={seconds === 0 ? 'secondary' : seconds < 60 ? 'destructive' : 'warning'} className="tabular-nums">
      {seconds > 0 && <Clock />}
      {seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left` : 'expired'}
    </Badge>
  );
}

/**
 * An approval card: the action exactly as the agent asked for it (untrusted),
 * the daemon's facts about it, the causal chain, and the time left (then it
 * is denied). A typed confirmation needs the exact `CONFIRM <code>` before
 * Allow works. `compact` is the version inline in the chat.
 */
/** Who the card is from, in the header: an agent, or Agent Rooms itself for its own steps. */
function cardTitle(card: ApprovalCardWire): string {
  if (card.subject?.kind === 'apply') return 'Agent Rooms wants to change your branch';
  if (card.subject?.kind === 'undo') return 'Agent Rooms wants to undo an apply';
  if (card.subject?.kind === 'install_scripts') return 'Agent Rooms wants to run install scripts for a check';
  if (card.subject?.kind === 'merge') return `${safeLine(card.agent, 32)} finished a task: merge it?`;
  return `${card.agent === 'coordinator' ? 'Agent Rooms' : safeLine(card.agent, 32)} ${ASKS[card.category] ?? 'needs your approval'}`;
}

export function ApprovalCard({ card, onAnswer, compact = false, vendor }: { card: ApprovalCardWire; onAnswer: (a: CardAnswer) => Promise<void>; compact?: boolean; vendor?: string }) {
  const [reviewing, setReviewing] = useState(false);
  const isMerge = card.subject?.kind === 'merge';
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const seconds = useSecondsLeft(card.expiresAt);
  const needsCode = card.typedCode !== undefined;
  const codeOk = !needsCode || typed.trim() === `CONFIRM ${card.typedCode}`;
  const answer = async (granted: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      await onAnswer({ granted, ...(needsCode && granted ? { typed: typed.trim() } : {}) });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const danger = card.remote || needsCode;

  return (
    <article
      data-testid="approval-card"
      aria-label={`Approval needed for ${safeLine(card.agent, 32)}`}
      className={cn('overflow-hidden rounded-lg border bg-card text-[13px] shadow-card', danger ? 'border-destructive/50' : 'border-warning-border')}
    >
      <header className={cn('flex items-center gap-2 px-3 py-2', danger ? 'bg-destructive-soft' : 'bg-warning-soft')}>
        {danger ? <ShieldAlert className="size-4 shrink-0 text-destructive" /> : <AgentAvatar name={card.agent} {...(vendor ? { vendor } : {})} size="sm" />}
        <h3 className="min-w-0 flex-1 font-medium leading-snug">{cardTitle(card)}</h3>
        <Countdown seconds={seconds} />
      </header>

      <div className="space-y-2.5 px-3 py-3">
        {card.remote && (
          <p className="flex items-start gap-1.5 font-medium text-destructive">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />A remote user or agent is in the chain that led here.
          </p>
        )}
        <CardAction action={card.action} />
        <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Why</dt>
          <dd>
            {safeLine(card.reason, 400)} <span className="text-subtle-foreground">({safeLine(card.ruleId, 64)})</span>
          </dd>
          {!compact && (
            <>
              <dt className="text-muted-foreground">Folder</dt>
              <dd className="truncate font-mono text-[11px]" title={safeLine(card.cwd, 400)}>
                {safeLine(card.cwd, 400)}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">If allowed</dt>
          <dd>{card.scope === 'room' ? 'this exact action, for the rest of this room' : 'this one time'}</dd>
        </dl>
        {card.details && card.details.length > 0 && (
          <ul data-testid="card-details" className="space-y-0.5 rounded-md bg-muted px-2.5 py-2 font-mono text-[11px]">
            {card.details.map((d, i) => (
              // The daemon's own facts; script text inside them is marked <untrusted> by the daemon.
              <li key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {safeLine(d, 600)}
              </li>
            ))}
          </ul>
        )}
        {card.chain.length > 0 && (
          <details className="group text-xs" open={card.remote}>
            <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
              What led here ({card.chain.length})
            </summary>
            <ol data-testid="card-chain" className="mt-1.5 space-y-1 border-l border-border pl-3 text-muted-foreground">
              {card.chain.map((e) => (
                <li key={e.id}>
                  <ChainItem event={e} />
                </li>
              ))}
            </ol>
          </details>
        )}
        {needsCode && (
          <label className="block text-xs">
            <span className="text-muted-foreground">
              Type <code className="rounded-sm bg-muted px-1 font-mono text-foreground">CONFIRM {card.typedCode}</code> to allow
            </span>
            <Input data-testid="card-typed" value={typed} onChange={(ev) => setTyped(ev.target.value)} autoComplete="off" spellCheck={false} className="mt-1 font-mono" />
          </label>
        )}
        {error && <p className="text-xs text-destructive">{safeLine(error, 300)}</p>}
      </div>

      <footer className="flex justify-end gap-2 border-t border-border px-3 py-2">
        <Button data-testid="card-deny" variant="outline" disabled={busy || seconds === 0} onClick={() => void answer(false)}>
          Deny
        </Button>
        {isMerge ? (
          // A merge is allowed only from its review, once the diff, flags and checks are on screen.
          <Button data-testid="card-review" variant="success" disabled={busy || seconds === 0} onClick={() => setReviewing(true)}>
            <GitMerge />
            Review the merge
          </Button>
        ) : (
          <Button data-testid="card-allow" variant={danger ? 'destructive' : 'success'} disabled={busy || !codeOk || seconds === 0} onClick={() => void answer(true)}>
            Allow
          </Button>
        )}
      </footer>
      {reviewing && <MergeReview card={card} onAnswer={onAnswer} onClose={() => setReviewing(false)} />}
    </article>
  );
}
