import type { AgentStatus, BudgetRow, RoomSettings, StoredEvent } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { api, onStream, type NewRoomInput } from '../api';
import { safeLine } from '../text';

/** The owner writes to one agent or all. Questions an agent asked (ask_human) show above, to answer here. */
export function Composer({ roomId, agents, events }: { roomId: string; agents: string[]; events: StoredEvent[] }) {
  const [to, setTo] = useState('all');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string>();
  const questions = useMemo(
    () => events.filter((e) => e.type === 'message' && e.payload.to === 'owner' && e.actor.kind === 'agent').slice(-3),
    [events],
  );
  const send = async () => {
    setError(undefined);
    try {
      await api.message(roomId, to, body);
      setBody('');
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <form
      data-testid="composer"
      className="border-t border-neutral-800 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (body.trim()) void send();
      }}
    >
      {questions.length > 0 && (
        <p className="mb-2 text-xs text-neutral-400">
          Waiting for your answer: {questions.map((q) => safeLine(q.actor.id, 32)).join(', ')} asked you something (see the timeline). Reply to them here.
        </p>
      )}
      <div className="flex gap-2">
        <select data-testid="composer-to" value={to} onChange={(e) => setTo(e.target.value)} className="rounded border border-neutral-700 bg-neutral-900 px-2 text-sm">
          <option value="all">all agents</option>
          {agents.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <textarea
          data-testid="composer-body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={2}
          maxLength={16_000}
          placeholder="Message the agents"
          className="flex-1 resize-none rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
        />
        <button type="submit" data-testid="composer-send" disabled={!body.trim()} className="rounded bg-sky-700 px-3 text-sm font-medium disabled:opacity-40">
          Send
        </button>
      </div>
      {error && <p className="mt-1 text-xs text-red-300">{safeLine(error, 300)}</p>}
    </form>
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
  return (
    <section data-testid="cost-panel" className="p-3 text-sm">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-neutral-400">Cost and tokens</h3>
      {rows.length === 0 ? (
        <p className="text-neutral-500">No turns yet.</p>
      ) : (
        <table className="w-full text-xs">
          <thead className="text-neutral-500">
            <tr>
              <th className="text-left font-normal">Agent</th>
              <th className="text-right font-normal">Turns</th>
              <th className="text-right font-normal">In</th>
              <th className="text-right font-normal">Out</th>
              <th className="text-right font-normal">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.agent} data-testid={`cost-${r.agent}`}>
                <td>{safeLine(r.agent, 32)}</td>
                <td className="text-right">{r.turns}</td>
                <td className="text-right">{r.inputTokens.toLocaleString()}</td>
                <td className="text-right">{r.outputTokens.toLocaleString()}</td>
                <td className="text-right">{r.costUsd > 0 ? `$${r.costUsd.toFixed(4)}` : 'not reported'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-2 text-[11px] text-neutral-500">Agents on a subscription report no cost.</p>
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
    <form
      data-testid="create-room"
      className="max-w-xl space-y-4 p-6 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) void submit();
      }}
    >
      <h2 className="text-lg font-semibold">New room</h2>
      <label className="block">
        <span className="text-neutral-300">Git repository (full path)</span>
        <input data-testid="room-repo" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="/Users/you/code/project" spellCheck={false} className="mt-1 block w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1 font-mono" />
      </label>
      <label className="block">
        <span className="text-neutral-300">Name (optional)</span>
        <input data-testid="room-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} className="mt-1 block w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1" />
      </label>
      <fieldset>
        <legend className="text-neutral-300">Agents</legend>
        {usable.length === 0 && <p className="text-neutral-500">No agents are installed.</p>}
        {usable.map((a) => (
          <label key={a.vendor} className="mr-4 inline-flex items-center gap-1">
            <input type="checkbox" data-testid={`room-agent-${a.vendor}`} checked={picked.includes(a.vendor)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, a.vendor] : p.filter((x) => x !== a.vendor)))} />
            {a.vendor}
          </label>
        ))}
      </fieldset>
      <label className="block">
        <span className="text-neutral-300">Planner (proposes the plan you approve)</span>
        <select data-testid="room-planner" value={planner} onChange={(e) => setPlanner(e.target.value)} className="mt-1 block rounded border border-neutral-700 bg-neutral-900 px-2 py-1">
          {picked.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      {error && <p data-testid="room-error" className="text-red-300">{safeLine(error, 500)}</p>}
      <div className="flex gap-2">
        <button type="submit" data-testid="room-create" disabled={!valid || busy} className="rounded bg-sky-700 px-3 py-1 font-medium disabled:opacity-40">
          Create room
        </button>
        <button type="button" onClick={onCancel} className="rounded bg-neutral-800 px-3 py-1">
          Cancel
        </button>
      </div>
    </form>
  );
}

export type { RoomSettings };
