import type { StoredEvent } from '@agent-rooms/protocol';
import { safeLine } from '../text';
import { Untrusted } from './Untrusted';

const time = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** Who an event is from, for the timeline's left column. */
export function actorOf(e: StoredEvent): string {
  if (e.actor.kind === 'human') return 'you';
  if (e.actor.kind === 'coordinator') return 'coordinator';
  return safeLine(e.actor.id, 32);
}

/** One event as one timeline row. Agent-written parts go through <Untrusted>. */
export function EventRow({ event: e }: { event: StoredEvent }) {
  const remote = e.origin === 'remote_user' || e.origin === 'remote_agent';
  const who = e.actor.kind === 'agent' ? 'text-sky-300' : e.actor.kind === 'human' ? 'text-emerald-300' : 'text-neutral-400';
  return (
    <li data-testid={`event-${e.seq}`} data-type={e.type} className="grid grid-cols-[4.5rem_7rem_minmax(0,1fr)] gap-2 border-b border-neutral-900 px-3 py-1.5 text-sm">
      <span className="text-xs text-neutral-500">{time(e.ts)}</span>
      <span className={`truncate text-xs ${who}`}>
        {actorOf(e)}
        {remote ? ' (remote)' : ''}
      </span>
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
        <Body event={e} />
      </span>
    </li>
  );
}

function Body({ event: e }: { event: StoredEvent }) {
  switch (e.type) {
    case 'message': {
      const p = e.payload;
      const fromAgent = p.from !== 'owner' && p.from !== 'coordinator';
      return (
        <>
          <span className="text-neutral-400">to {safeLine(p.to, 32)}: </span>
          {fromAgent ? <Untrusted text={p.body} from={p.from} /> : <span className="whitespace-pre-wrap break-words">{safeLine(p.body, 4_000)}</span>}
        </>
      );
    }
    case 'tool_request':
      return (
        <>
          <span className="text-neutral-400">asks to use {safeLine(e.payload.tool, 64)}: </span>
          <Untrusted text={e.payload.display} line max={400} />
        </>
      );
    case 'decision': {
      const p = e.payload;
      const color = p.outcome === 'allow' ? 'text-emerald-300' : p.outcome === 'deny' ? 'text-red-300' : 'text-amber-300';
      return (
        <span className={color}>
          {p.outcome} ({safeLine(p.rule_id, 64)}): {safeLine(p.reason, 300)}
        </span>
      );
    }
    case 'approval':
      return (
        <span className="text-amber-200">
          approval {e.payload.action}
          {e.payload.scope === 'room' ? ' (for this room)' : ''}
        </span>
      );
    case 'agent': {
      const p = e.payload;
      if (p.action === 'turn_completed' && p.usage) {
        return (
          <span className="text-neutral-400">
            turn done: {p.usage.input} in{p.usage.cached_input ? ` (${p.usage.cached_input} cached)` : ''} / {p.usage.output} out
            {p.usage.cost_usd > 0 ? `, $${p.usage.cost_usd.toFixed(4)}` : ''}
          </span>
        );
      }
      if (p.action === 'out_of_lease_change') {
        return <span className="text-red-300">changed outside its lease: {(p.paths ?? []).map((x) => safeLine(x, 120)).join(', ')}</span>;
      }
      if (p.action === 'install_completed' || p.action === 'install_failed') {
        const what = `${p.install?.name ?? 'dependencies'}${p.install?.version ? `@${p.install.version}` : ''}`;
        return (
          <span className={p.action === 'install_completed' ? 'text-emerald-300' : 'text-red-300'}>
            {p.action === 'install_completed' ? 'installed' : 'install failed'} {safeLine(what, 120)}
            {p.error ? `: ${safeLine(p.error, 300)}` : ''}
          </span>
        );
      }
      return (
        <span className="text-neutral-400">
          {p.action.replace(/_/g, ' ')}
          {p.error ? `: ${safeLine(p.error, 300)}` : ''}
        </span>
      );
    }
    case 'task':
      return <span className="text-neutral-400">task {safeLine(e.payload.action.replace(/_/g, ' '), 40)}</span>;
    case 'lease':
      return (
        <span className="text-neutral-400">
          lease {e.payload.action} for {safeLine(e.payload.agent, 32)}: {e.payload.globs.map((g) => safeLine(g, 80)).join(', ')} ({e.payload.mode})
        </span>
      );
    case 'worktree':
      return <span className="text-neutral-400">worktree {e.payload.action} for {safeLine(e.payload.agent, 32)}</span>;
    case 'plan':
      return (
        <span className="text-neutral-400">
          plan {e.payload.action} (version {e.payload.version}, {e.payload.tasks.length} tasks)
        </span>
      );
    case 'repo':
      return <span className="text-neutral-400">repository {e.payload.action}: {safeLine(e.payload.repo, 300)}</span>;
  }
}
