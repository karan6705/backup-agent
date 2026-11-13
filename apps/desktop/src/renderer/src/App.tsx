import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';
import { api, onStream } from './api';
import { CreateRoom } from './components/RoomParts';
import { RoomView } from './components/RoomView';
import { safeLine } from './text';

/** Which screen is open. Everything else comes from the daemon. */
interface Nav {
  view: { kind: 'home' } | { kind: 'new-room' } | { kind: 'room'; roomId: string };
  go(view: Nav['view']): void;
}
export const useNav = create<Nav>((set) => ({ view: { kind: 'home' }, go: (view) => set({ view }) }));

/** Shown until the egress proxy enforces every agent's network (M1). */
export function OpenNetworkBanner({ enforced }: { enforced: boolean | undefined }) {
  if (enforced !== false) return null;
  return (
    <div role="alert" data-testid="open-network-banner" className="border-b border-amber-700 bg-amber-950 px-4 py-2 text-sm text-amber-200">
      Agents have open network access. Use this build only on your own Mac.
    </div>
  );
}

export function App() {
  const client = useQueryClient();
  const { view, go } = useNav();
  const status = useQuery({ queryKey: ['status'], queryFn: api.status });
  const rooms = useQuery({ queryKey: ['rooms'], queryFn: api.rooms });
  const agents = useQuery({ queryKey: ['agents'], queryFn: api.agents });

  // A new room's first event refreshes the list.
  useEffect(
    () =>
      onStream((m) => {
        if (m.stream === 'event' && m.event.type === 'repo') void client.invalidateQueries({ queryKey: ['rooms'] });
      }),
    [client],
  );
  const open = view.kind === 'room' ? rooms.data?.find((r) => r.roomId === view.roomId) : undefined;

  return (
    <div className="flex h-full flex-col">
      <OpenNetworkBanner enforced={status.data?.egressEnforced} />
      <header className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
        <h1 className="text-lg font-semibold">
          <button onClick={() => go({ kind: 'home' })}>Agent Rooms</button>
        </h1>
        <span data-testid="daemon-status" className="text-xs text-neutral-400">
          {status.isPending ? 'Starting…' : status.isError ? 'Daemon not reachable' : `Daemon ${status.data.version} (${status.data.build})`}
        </span>
      </header>
      <main className="grid flex-1 grid-cols-[16rem_1fr] overflow-hidden">
        <nav className="overflow-y-auto border-r border-neutral-800 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-neutral-400">Rooms</h2>
            <button data-testid="new-room" onClick={() => go({ kind: 'new-room' })} className="rounded bg-neutral-800 px-2 text-xs">
              New
            </button>
          </div>
          {rooms.data?.length ? (
            <ul data-testid="room-list" className="space-y-1">
              {rooms.data.map((r) => (
                <li key={r.roomId}>
                  <button
                    onClick={() => go({ kind: 'room', roomId: r.roomId })}
                    title={safeLine(r.repo, 300)}
                    className={`w-full truncate rounded px-2 py-1 text-left text-sm hover:bg-neutral-900 ${view.kind === 'room' && view.roomId === r.roomId ? 'bg-neutral-900' : ''}`}
                  >
                    {safeLine(r.room?.name ?? r.repo, 80)}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-neutral-500">No rooms yet.</p>
          )}
        </nav>
        <section className="overflow-hidden">
          {view.kind === 'new-room' && agents.data && (
            <CreateRoom agents={agents.data} onCreated={(roomId) => void client.invalidateQueries({ queryKey: ['rooms'] }).then(() => go({ kind: 'room', roomId }))} onCancel={() => go({ kind: 'home' })} />
          )}
          {view.kind === 'room' && open && <RoomView room={open} />}
          {view.kind === 'home' && (
            <div className="overflow-y-auto p-6">
              <h2 className="mb-3 text-sm font-semibold text-neutral-300">Agents on this Mac</h2>
              <ul data-testid="agent-list" className="space-y-1 text-sm">
                {agents.data
                  ?.filter((a) => !a.experimental)
                  .map((a) => (
                    <li key={a.vendor} className="flex gap-3">
                      <span className="w-20 font-mono">{a.vendor}</span>
                      <span className="text-neutral-400">{!a.installed ? 'not installed' : `${a.version ?? '?'}${a.verified ? '' : ' (not a verified version)'}`}</span>
                    </li>
                  ))}
              </ul>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
