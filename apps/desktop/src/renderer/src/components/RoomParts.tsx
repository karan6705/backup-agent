import type { AgentStatus, BudgetRow, ChatActivity, ChatMode, RoomAgent, RoomSettings, StoredEvent } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, FolderGit2, Pencil, Square } from 'lucide-react';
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

const MODES: Array<{ mode: ChatMode; label: string; hint: string }> = [
  { mode: 'auto', label: 'Auto', hint: 'Mentioned agents answer; otherwise the planner picks who answers.' },
  { mode: 'ask', label: 'Ask', hint: 'Only the agent you pick answers.' },
  { mode: 'compare', label: 'Compare', hint: 'Every agent answers on its own, then the planner sums up.' },
  { mode: 'discuss', label: 'Discuss', hint: 'Agents reply to each other for a few rounds, then the planner sums up.' },
];

/** The @word being typed at the caret, if any. */
function mentionAt(text: string, caret: number): { start: number; query: string } | undefined {
  const m = /(^|\s)@([a-z0-9-]*)$/i.exec(text.slice(0, caret));
  return m ? { start: caret - m[2]!.length - 1, query: m[2]!.toLowerCase() } : undefined;
}

/**
 * The owner writes to the room. Enter sends, Shift+Enter adds a line; @
 * suggests the room's agents. Modes: Auto, Ask, Compare, Discuss. Stop
 * interrupts every agent in the room.
 */
export function Composer({ roomId, agents, planner, events, busy }: { roomId: string; agents: string[]; planner?: string; events: StoredEvent[]; busy?: boolean }) {
  const [mode, setMode] = useState<ChatMode>('auto');
  const [to, setTo] = useState(agents[0] ?? '');
  const [rounds, setRounds] = useState(2);
  const [body, setBody] = useState('');
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string; pick: number }>();
  const area = useRef<HTMLTextAreaElement>(null);
  const questions = useMemo(() => {
    const asked = events.filter((e) => e.type === 'message' && e.payload.to === 'owner' && e.actor.kind === 'agent' && e.payload.kind === 'board');
    return [...new Set(asked.slice(-3).map((q) => safeLine(q.actor.id, 32)))];
  }, [events]);
  const suggestions = mention ? agents.filter((a) => a.toLowerCase().startsWith(mention.query)) : [];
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
      await api.message(roomId, mode === 'ask' ? to : 'all', body, mode, mode === 'discuss' ? rounds : undefined);
      setBody('');
      setMention(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
      area.current?.focus();
    }
  };
  const stop = async () => {
    try {
      await api.stop(roomId);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const insert = (agent: string) => {
    if (!mention) return;
    const caret = mention.start + 1 + mention.query.length;
    const next = `${body.slice(0, mention.start)}@${agent} ${body.slice(caret)}`;
    setBody(next);
    setMention(undefined);
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.selectionStart = el.selectionEnd = mention.start + agent.length + 2;
    });
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && suggestions.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const d = e.key === 'ArrowDown' ? 1 : -1;
        setMention({ ...mention, pick: (mention.pick + d + suggestions.length) % suggestions.length });
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insert(suggestions[mention.pick % suggestions.length]!);
        return;
      }
      if (e.key === 'Escape') {
        setMention(undefined);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const placeholder =
    mode === 'ask' ? `Ask ${to}` : mode === 'compare' ? 'Ask every agent, then get a summary' : mode === 'discuss' ? 'Start a discussion between the agents' : planner && agents.length > 1 ? `Message the room. @mention an agent, or ${planner} picks who answers` : 'Message the room';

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
      <div className="relative rounded-xl border border-input bg-card shadow-card transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
        {mention && suggestions.length > 0 && (
          <ul data-testid="mention-list" role="listbox" className="absolute bottom-full left-3 mb-1 min-w-40 overflow-hidden rounded-lg border border-border bg-card py-1 shadow-card">
            {suggestions.map((a, i) => (
              <li key={a} role="option" aria-selected={i === mention.pick % suggestions.length}>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insert(a);
                  }}
                  className={cn('flex w-full items-center gap-2 px-2.5 py-1 text-left text-[13px]', i === mention.pick % suggestions.length && 'bg-muted')}
                >
                  <AgentAvatar name={a} size="sm" />
                  {a}
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={area}
          data-testid="composer-body"
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
            const m = mentionAt(e.target.value, e.target.selectionStart);
            setMention(m ? { ...m, pick: 0 } : undefined);
          }}
          onKeyDown={onKey}
          onBlur={() => setMention(undefined)}
          rows={1}
          maxLength={16_000}
          placeholder={placeholder}
          className="block max-h-[200px] w-full resize-none bg-transparent px-3.5 pt-3 text-[14px] leading-relaxed outline-none placeholder:text-subtle-foreground"
        />
        <div className="flex items-center gap-2 px-2.5 pb-2.5 pt-1">
          <div role="radiogroup" aria-label="How agents answer" className="flex rounded-md bg-muted p-0.5">
            {MODES.map((m) => (
              <Tooltip key={m.mode} content={m.hint}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === m.mode}
                  data-testid={`composer-mode-${m.mode}`}
                  onClick={() => setMode(m.mode)}
                  className={cn('rounded-[5px] px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground', mode === m.mode && 'bg-card text-foreground shadow-xs')}
                >
                  {m.label}
                </button>
              </Tooltip>
            ))}
          </div>
          {mode === 'ask' && (
            <select data-testid="composer-to" aria-label="Agent" value={to} onChange={(e) => setTo(e.target.value)} className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          )}
          {mode === 'discuss' && (
            <select data-testid="composer-rounds" aria-label="Rounds" value={rounds} onChange={(e) => setRounds(Number(e.target.value))} className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? 'round' : 'rounds'}
                </option>
              ))}
            </select>
          )}
          <span className="ml-auto hidden text-[11px] text-subtle-foreground lg:inline">Enter to send, Shift+Enter for a new line</span>
          {busy && (
            <Button type="button" data-testid="composer-stop" variant="outline" size="sm" onClick={() => void stop()} className="rounded-lg">
              <Square className="size-3 fill-current" />
              Stop
            </Button>
          )}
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
  disabled: { label: 'Temporarily disabled', status: 'off' },
  unavailable: { label: 'Unavailable', status: 'off' },
};

/** One agent's strengths, editable: the router reads them. */
function Profile({ roomId, agent, profile }: { roomId: string; agent: string; profile: string }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(profile);
  const [error, setError] = useState<string>();
  const save = async () => {
    try {
      await api.roomSettings(roomId, { profiles: { [agent]: value.trim() || profile } });
      await Promise.all([client.invalidateQueries({ queryKey: ['room-agents', roomId] }), client.invalidateQueries({ queryKey: ['rooms'] })]);
      setEditing(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  if (!editing) {
    return (
      <button
        type="button"
        data-testid={`profile-${agent}`}
        onClick={() => {
          setValue(profile);
          setEditing(true);
        }}
        className="group/profile mt-0.5 flex w-full items-start gap-1 text-left text-[12px] text-subtle-foreground hover:text-muted-foreground"
        title="What this agent is good at. The router reads it."
      >
        <span className="min-w-0 flex-1">{profile ? `Good at ${safeLine(profile, 300)}` : 'Add what this agent is good at'}</span>
        <Pencil className="mt-0.5 size-3 shrink-0 opacity-0 group-hover/profile:opacity-100" />
      </button>
    );
  }
  return (
    <form
      className="mt-1 space-y-1"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Input data-testid={`profile-input-${agent}`} autoFocus value={value} maxLength={300} onChange={(e) => setValue(e.target.value)} className="h-7 text-[12px]" />
      <div className="flex justify-end gap-1">
        <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
          Cancel
        </Button>
        <Button type="submit" size="sm" data-testid={`profile-save-${agent}`}>
          Save
        </Button>
      </div>
      {error && <p className="text-[11px] text-destructive">{safeLine(error, 200)}</p>}
    </form>
  );
}

/** The room's agents: working, ready, or what is missing (sign-in, install), and what each is good at. */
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
          const status = (
            <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
              <StatusDot status={s.status} />
              {s.label}
            </div>
          );
          return (
            <li key={a.agent} data-testid={`agent-${a.agent}`} data-state={key} className="flex items-start gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-muted/60">
              <AgentAvatar name={a.agent} vendor={a.vendor} className="mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{safeLine(a.agent, 32)}</div>
                {problem ? (
                  <Tooltip side="left" content={safeLine(problem, 300)}>
                    <div tabIndex={0}>{status}</div>
                  </Tooltip>
                ) : (
                  status
                )}
                <Profile roomId={roomId} agent={a.agent} profile={a.profile} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The limits on one message: agent turns, and the room's cost cap. */
export function LimitsPanel({ roomId, room }: { roomId: string; room: RoomSettings }) {
  const client = useQueryClient();
  const [turns, setTurns] = useState(String(room.chat?.maxTurns ?? 6));
  const [cap, setCap] = useState(String(room.chat?.costCapUsd ?? 5));
  const [saved, setSaved] = useState<string>();
  const t = Number(turns);
  const c = Number(cap);
  const valid = Number.isInteger(t) && t >= 1 && t <= 20 && Number.isFinite(c) && c >= 0 && c <= 1000;
  const save = async () => {
    try {
      await api.roomSettings(roomId, { maxTurns: t, costCapUsd: c });
      await client.invalidateQueries({ queryKey: ['rooms'] });
      setSaved('Saved.');
    } catch (err) {
      setSaved((err as Error).message);
    }
  };
  return (
    <section data-testid="limits-panel">
      <SectionTitle>Limits</SectionTitle>
      <form
        className="space-y-2 text-[12px]"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void save();
        }}
      >
        <label className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">Agent turns per message</span>
          <Input data-testid="limit-turns" type="number" min={1} max={20} value={turns} onChange={(e) => (setTurns(e.target.value), setSaved(undefined))} className="h-7 w-16 text-right" />
        </label>
        <label className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">Room cost cap ($)</span>
          <Input data-testid="limit-cost" type="number" min={0} max={1000} step="0.5" value={cap} onChange={(e) => (setCap(e.target.value), setSaved(undefined))} className="h-7 w-16 text-right" />
        </label>
        <div className="flex items-center justify-end gap-2">
          {saved && <span className="text-subtle-foreground">{safeLine(saved, 200)}</span>}
          <Button type="submit" size="sm" variant="outline" disabled={!valid}>
            Save
          </Button>
        </div>
      </form>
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
  const usable = agents.filter((a) => a.installed && !a.experimental && !a.disabled);
  const disabled = agents.filter((a) => a.installed && !a.experimental && a.disabled);
  const [repo, setRepo] = useState('');
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>(() => usable.map((a) => a.vendor));
  const [planner, setPlanner] = useState<string>(() => usable[0]?.vendor ?? '');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const room: NewRoomInput = { name: name.trim() || repo.split('/').filter(Boolean).at(-1) || 'Room', agents: picked.map((v) => ({ agent: v, vendor: v })), planner };
  const valid = repo.startsWith('/') && picked.length > 0 && picked.includes(planner);
  const pickFolder = async () => {
    try {
      const folder = await window.agentRooms.pickFolder();
      if (folder) {
        setRepo(folder);
        setError(undefined);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };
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
            <div className="space-y-1.5">
              <span className="text-[13px] font-medium">Git repository</span>
              <div className="flex items-center gap-2">
                <div data-testid="room-repo" className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-md border border-input px-2.5 py-1.5', !repo && 'text-subtle-foreground')}>
                  <FolderGit2 className="size-4 shrink-0 text-subtle-foreground" />
                  <span className="truncate font-mono text-[12px]" title={repo}>
                    {repo ? safeLine(repo, 300) : 'No folder chosen'}
                  </span>
                </div>
                <Button type="button" variant="outline" data-testid="room-pick-folder" onClick={() => void pickFolder()}>
                  {repo ? 'Change' : 'Choose folder'}
                </Button>
              </div>
              <span className="text-[12px] text-muted-foreground">A folder with a git repository. Not your home folder or a system folder.</span>
            </div>
            <Label>
              Name <span className="sr-only">(optional)</span>
              <Input data-testid="room-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder={repo.split('/').filter(Boolean).at(-1) || 'Optional'} />
            </Label>
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-[13px] font-medium">Agents</legend>
              {usable.length === 0 && <p className="text-[13px] text-muted-foreground">No agents are ready. Install Claude Code or Codex first.</p>}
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
                {disabled.map((a) => (
                  <Tooltip key={a.vendor} content={safeLine(a.disabled, 300)}>
                    <span
                      data-testid={`room-agent-disabled-${a.vendor}`}
                      tabIndex={0}
                      className="flex cursor-not-allowed items-center gap-2 rounded-md border border-dashed border-input px-2.5 py-1.5 text-[13px] text-subtle-foreground"
                    >
                      <AgentAvatar name={a.vendor} vendor={a.vendor} size="sm" className="opacity-50" />
                      {a.vendor}
                      <span className="text-[11px]">temporarily disabled, see TODO</span>
                    </span>
                  </Tooltip>
                ))}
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
