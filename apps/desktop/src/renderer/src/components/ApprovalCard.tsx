import type { ApprovalCardWire, StoredEvent } from '@agent-rooms/protocol';
import { useState } from 'react';
import { useSecondsLeft } from '../hooks';
import { safeLine } from '../text';
import { actorOf } from './EventRow';
import { Untrusted } from './Untrusted';

export interface CardAnswer {
  granted: boolean;
  typed?: string;
}

/** One event of the causal chain, as on the CLI card. */
function ChainItem({ event: e }: { event: StoredEvent }) {
  const who = `${actorOf(e)}${e.origin === 'remote_user' || e.origin === 'remote_agent' ? ' (REMOTE)' : ''}`;
  if (e.type === 'message') {
    return (
      <>
        #{e.seq} {who}, message to {safeLine(e.payload.to, 32)}: <Untrusted text={e.payload.body} from={e.payload.from} line max={300} />
      </>
    );
  }
  if (e.type === 'tool_request') {
    return (
      <>
        #{e.seq} {who} asks to use {safeLine(e.payload.tool, 64)}: <Untrusted text={e.payload.display} line max={300} />
      </>
    );
  }
  return (
    <>
      #{e.seq} {who} {e.type}
      {'action' in e.payload ? ` ${safeLine(String((e.payload as { action: string }).action), 40)}` : ''}
    </>
  );
}

/**
 * An approval card: the action exactly as the agent asked for it (untrusted),
 * the daemon's facts about it, the full causal chain, and the expiry. A typed
 * confirmation needs the exact `CONFIRM <code>` before Allow is possible.
 */
export function ApprovalCard({ card, onAnswer }: { card: ApprovalCardWire; onAnswer: (a: CardAnswer) => Promise<void> }) {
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

  return (
    <article data-testid="approval-card" aria-label={`Approval needed for ${safeLine(card.agent, 32)}`} className={`rounded-lg border p-3 text-sm ${card.remote ? 'border-red-700 bg-red-950/40' : 'border-amber-700 bg-amber-950/30'}`}>
      <header className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="font-semibold text-amber-100">Approval needed: {safeLine(card.agent, 32)}</h3>
        <span data-testid="card-expiry" className={`text-xs ${seconds < 60 ? 'text-red-300' : 'text-neutral-400'}`}>
          {seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left, then denied` : 'expired'}
        </span>
      </header>
      {card.remote && <p className="mb-2 font-semibold text-red-300">A remote user or agent is in the chain that led here.</p>}
      <dl className="grid grid-cols-[5rem_1fr] gap-x-2 gap-y-1">
        <dt className="text-neutral-400">Action</dt>
        <dd data-testid="card-action">
          <Untrusted text={card.action} max={2_000} />
        </dd>
        <dt className="text-neutral-400">Folder</dt>
        <dd className="break-all font-mono text-xs">{safeLine(card.cwd, 400)}</dd>
        <dt className="text-neutral-400">Why</dt>
        <dd>
          {safeLine(card.reason, 400)} <span className="text-neutral-500">[rule {safeLine(card.ruleId, 64)}]</span>
        </dd>
        <dt className="text-neutral-400">Scope</dt>
        <dd>{card.scope === 'room' ? 'this exact action, for the rest of this room' : 'this one time'}</dd>
      </dl>
      {card.details && card.details.length > 0 && (
        <ul data-testid="card-details" className="mt-2 space-y-0.5 rounded bg-neutral-900/60 p-2 font-mono text-xs">
          {card.details.map((d, i) => (
            // The daemon's own facts; script text inside them is marked <untrusted> by the daemon.
            <li key={i} className="whitespace-pre-wrap break-words">
              {safeLine(d, 600)}
            </li>
          ))}
        </ul>
      )}
      <details className="mt-2" open>
        <summary className="cursor-pointer text-neutral-400">What led here ({card.chain.length})</summary>
        <ol data-testid="card-chain" className="mt-1 space-y-1 pl-4 text-xs">
          {card.chain.map((e) => (
            <li key={e.id}>
              <ChainItem event={e} />
            </li>
          ))}
        </ol>
      </details>
      {needsCode && (
        <label className="mt-3 block text-xs">
          <span className="text-neutral-300">
            Type <code className="rounded bg-neutral-800 px-1 font-mono">CONFIRM {card.typedCode}</code> to allow:
          </span>
          <input
            data-testid="card-typed"
            value={typed}
            onChange={(ev) => setTyped(ev.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="mt-1 block w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono"
          />
        </label>
      )}
      {error && <p className="mt-2 text-xs text-red-300">{safeLine(error, 300)}</p>}
      <div className="mt-3 flex gap-2">
        <button
          data-testid="card-allow"
          disabled={busy || !codeOk || seconds === 0}
          onClick={() => void answer(true)}
          className="rounded bg-emerald-700 px-3 py-1 font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          Allow
        </button>
        <button data-testid="card-deny" disabled={busy || seconds === 0} onClick={() => void answer(false)} className="rounded bg-neutral-700 px-3 py-1 font-medium text-white disabled:opacity-40">
          Deny
        </button>
      </div>
    </article>
  );
}
