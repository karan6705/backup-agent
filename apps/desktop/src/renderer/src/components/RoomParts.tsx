import type { AgentStatus, BudgetRow, ChatActivity, RoomAgent, StoredEvent } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, FolderGit2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, onStream, type NewRoomInput } from '../api';
import { cn } from '../lib/utils';
import { safeLine } from '../text';
import { AgentAvatar } from './ui/avatar';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './ui/card';
import { Input, Label, Select } from './ui/input';
import { StatusDot, type Status } from './ui/status-dot';
import { Tooltip } from './ui/tooltip';

/**
 * The owner writes to one agent or all. Enter sends, Shift+Enter adds a
 * line. Questions an agent asked show above, to answer here.
 */
export function Composer({ roomId, agents, events }: { roomId: string; agents: string[]; events: StoredEvent[] }) {
  const [to, setTo] = useState('all');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const questions = useMemo(() => {
    const asked = events.filter((e) => e.type === 'message' && e.payload.to === 'owner' && e.actor.kind === 'agent' && e.payload.kind === 'board');
    return [...new Set(asked.slice(-3).map((q) => safeLine(q.actor.id, 32)))];
  }, [events]);
  // Grow with the text, up to about eight lines.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [body]);

  const send = async () => {
    if (!body.trim() || sending) return;
    setError(undefined);
    setSending(true);
    try {
      await api.message(roomId, to, body);
      setBody('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
      area.current?.focus();
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  return (
    <form
      data-testid="composer"
      className="px-6 pb-4 pt-2"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {questions.length > 0 && <p className="mb-2 text-xs text-warning-foreground">{questions.join(', ')} asked you something above. Reply here.</p>}
      <div className="rounded-xl border border-input bg-card shadow-card transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
        <textarea
          ref={area}
          data-testid="composer-body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={onKey}
          rows={1}
          maxLength={16_000}
          placeholder={to === 'all' ? 'Message all agents' : `Message ${to}`}
          className="block max-h-[200px] w-full resize-none bg-transparent px-3.5 pt-3 text-[14px] leading-relaxed outline-none placeholder:text-subtle-foreground"
        />
        <div className="flex items-center gap-2 px-2.5 pb-2.5 pt-1">
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            To
            <select
              data-testid="composer-to"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <option value="all">All agents</option>
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </label>
          <span className="ml-auto hidden text-[11px] text-subtle-foreground sm:inline">Enter to send, Shift+Enter for a new line</span>
          <Button type="submit" data-testid="composer-send" size="icon-sm" aria-label="Send" disabled={!body.trim() || sending} className="rounded-lg">
            <ArrowUp />
          </Button>
        </div>
      </div>
      {error && <p className="mt-1.5 text-xs text-destructive">{safeLine(error, 300)}</p>}
    </form>
  );
}

function SectionTitle({ children, count }: { children: string; count?: number }) {
  return (
    <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
      {count !== undefined && count > 0 && <Badge variant="warning">{count}</Badge>}
    </h3>
  );
}
export { SectionTitle };

const AGENT_STATE: Record<string, { label: string; status: Status }> = {
  working: { label: 'Working', status: 'working' },
  starting: { label: 'Starting', status: 'working' },
  idle: { label: 'Ready', status: 'idle' },
  failed: { label: 'Could not start', status: 'problem' },
  ready: { label: 'Ready', status: 'idle' },
  needs_login: { label: 'Needs sign-in', status: 'problem' },
  not_installed: { label: 'Not installed', status: 'off' },
  unavailable: { label: 'Unavailable', status: 'off' },
};

/** The room's agents: working, ready, or what is missing (sign-in, install). */
export function AgentsPanel({ roomId, activity }: { roomId: string; activity: ChatActivity[] }) {
  const agents = useQuery({ queryKey: ['room-agents', roomId], queryFn: () => api.roomAgents(roomId), refetchInterval: 60_000 });
  const rows: RoomAgent[] = agents.data ?? [];
  return (
    <section data-testid="agents-panel">
      <SectionTitle>Agents</SectionTitle>
      <ul className="space-y-1">
        {rows.map((a) => {
          const live = activity.find((x) => x.agent === a.agent);
          const key = live && live.state !== 'idle' ? live.state : a.readiness;
          const s = AGENT_STATE[key] ?? AGENT_STATE.ready!;
          const problem = live?.state === 'failed' ? live.error : a.problem;
          const row = (
            <li key={a.agent} data-testid={`agent-${a.agent}`} data-state={key} className="flex items-center gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-muted/60">
              <AgentAvatar name={a.agent} vendor={a.vendor} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{safeLine(a.agent, 32)}</div>
                <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                  <StatusDot status={s.status} />
                  {s.label}
                </div>
              </div>
            </li>
          );
          return problem ? (
            <Tooltip key={a.agent} side="left" content={safeLine(problem, 300)}>
              {row}
            </Tooltip>
          ) : (
            row
          );
        })}
      </ul>
    </section>
  );
}

/** Turns, tokens and reported cost per agent (the daemon's budgets, from the agents' own turn events). */
export function CostPanel({ roomId }: { roomId: string }) {
  const client = useQueryClient();
  const budgets = useQuery({ queryKey: ['budgets', roomId], queryFn: () => api.budgets(roomId) });
  useEffect(
    () =>
      onStream((m) => {
        if (m.stream === 'event' && m.event.room_id === roomId && m.event.type === 'agent' && m.event.payload.action === 'turn_completed') {
          void client.invalidateQueries({ queryKey: ['budgets', roomId] });
        }
      }),
    [client, roomId],
  );
  const rows: BudgetRow[] = budgets.data ?? [];
  const tokens = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return (
    <section data-testid="cost-panel">
      <SectionTitle>Usage</SectionTitle>
      {rows.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No turns yet.</p>
      ) : (
        <table className="w-full text-[12px] tabular-nums">
          <thead className="text-subtle-foreground">
            <tr>
              <th className="pb-1 text-left font-normal">Agent</th>
              <th className="pb-1 text-right font-normal">Turns</th>
              <th className="pb-1 text-right font-normal">Tokens</th>
              <th className="pb-1 text-right font-normal">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.agent} data-testid={`cost-${r.agent}`} className="border-t border-border/60">
                <td className="py-1 font-medium">{safeLine(r.agent, 32)}</td>
                <td className="py-1 text-right">{r.turns}</td>
                <td className="py-1 text-right" title={`${r.inputTokens.toLocaleString()} in, ${r.outputTokens.toLocaleString()} out`}>
                  {tokens(r.inputTokens)} / {tokens(r.outputTokens)}
                </td>
                <td className="py-1 text-right">{r.costUsd > 0 ? `$${r.costUsd.toFixed(2)}` : <span className="text-subtle-foreground">plan</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-2 text-[11px] text-subtle-foreground">Tokens in / out. Agents on a subscription plan report no cost.</p>
    </section>
  );
}

/** Create a room: a local git repository, the agents (installed, main ones), and the planner. */
export function CreateRoom({ agents, onCreated, onCancel }: { agents: AgentStatus[]; onCreated: (roomId: string) => void; onCancel: () => void }) {
  const usable = agents.filter((a) => a.installed && !a.experimental);
  const [repo, setRepo] = useState('');
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>(() => usable.map((a) => a.vendor));
  const [planner, setPlanner] = useState<string>(() => usable[0]?.vendor ?? '');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const room: NewRoomInput = { name: name.trim() || repo.split('/').filter(Boolean).at(-1) || 'Room', agents: picked.map((v) => ({ agent: v, vendor: v })), planner };
  const valid = repo.startsWith('/') && picked.length > 0 && picked.includes(planner);
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onCreated((await api.createRoom(repo.trim(), room)).roomId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full items-start justify-center overflow-y-auto p-8">
      <Card className="w-full max-w-lg">
        <form
          data-testid="create-room"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) void submit();
          }}
        >
          <CardHeader>
            <CardTitle>New room</CardTitle>
            <CardDescription>A room connects your agents to one git repository. They start in read-only chat; nothing changes until you approve a plan.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Label>
              Git repository
              <div className="relative">
                <FolderGit2 className="pointer-events-none absolute left-2.5 top-2 size-4 text-subtle-foreground" />
                <Input data-testid="room-repo" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="/Users/you/code/project" spellCheck={false} className="pl-8 font-mono text-[12px]" />
              </div>
              <span className="text-[12px] font-normal text-muted-foreground">The full path of a folder with a git repository.</span>
            </Label>
            <Label>
              Name <span className="sr-only">(optional)</span>
              <Input data-testid="room-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder={repo.split('/').filter(Boolean).at(-1) || 'Optional'} />
            </Label>
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-[13px] font-medium">Agents</legend>
              {usable.length === 0 && <p className="text-[13px] text-muted-foreground">No agents are installed. Install Claude Code, Codex or Antigravity first.</p>}
              <div className="flex flex-wrap gap-2">
                {usable.map((a) => {
                  const on = picked.includes(a.vendor);
                  return (
                    <label
                      key={a.vendor}
                      className={cn('flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[13px] transition-colors', on ? 'border-primary/50 bg-primary-soft' : 'border-input hover:bg-muted')}
                    >
                      <input
                        type="checkbox"
                        className="sr-only"
                        data-testid={`room-agent-${a.vendor}`}
                        checked={on}
                        onChange={(e) => setPicked((p) => (e.target.checked ? [...p, a.vendor] : p.filter((x) => x !== a.vendor)))}
                      />
                      <AgentAvatar name={a.vendor} vendor={a.vendor} size="sm" />
                      {a.vendor}
                    </label>
                  );
                })}
              </div>
            </fieldset>
            <Label>
              Planner
              <Select data-testid="room-planner" value={planner} onChange={(e) => setPlanner(e.target.value)} className="w-48">
                {picked.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Select>
              <span className="text-[12px] font-normal text-muted-foreground">Proposes the plan you approve.</span>
            </Label>
            {error && (
              <p data-testid="room-error" className="rounded-md bg-destructive-soft px-2.5 py-2 text-[13px] text-destructive">
                {safeLine(error, 500)}
              </p>
            )}
          </CardContent>
          <CardFooter className="justify-end">
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" data-testid="room-create" disabled={!valid || busy}>
              Create room
            </Button>
          </CardFooter>
        </form>
      </Card>
    </div>
  );
}
