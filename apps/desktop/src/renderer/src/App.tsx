import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, onStream } from './api';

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

  return (
    <div className="flex h-full flex-col">
      <OpenNetworkBanner enforced={status.data?.egressEnforced} />
      <header className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
        <h1 className="text-lg font-semibold">Agent Rooms</h1>
        <span data-testid="daemon-status" className="text-xs text-neutral-400">
          {status.isPending ? 'Starting…' : status.isError ? 'Daemon not reachable' : `Daemon ${status.data.version} (${status.data.build})`}
        </span>
      </header>
      <main className="grid flex-1 grid-cols-[18rem_1fr] overflow-hidden">
        <nav className="overflow-y-auto border-r border-neutral-800 p-3">
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-neutral-400">Rooms</h2>
          {rooms.data?.length ? (
            <ul data-testid="room-list" className="space-y-1">
              {rooms.data.map((r) => (
                <li key={r.roomId} className="truncate rounded px-2 py-1 text-sm hover:bg-neutral-900" title={r.repo}>
                  {r.room?.name ?? r.repo}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-neutral-500">No rooms yet.</p>
          )}
        </nav>
        <section className="overflow-y-auto p-6">
          <h2 className="mb-3 text-sm font-semibold text-neutral-300">Agents on this Mac</h2>
          <ul data-testid="agent-list" className="space-y-1 text-sm">
            {agents.data
              ?.filter((a) => !a.experimental)
              .map((a) => (
                <li key={a.vendor} className="flex gap-3">
                  <span className="w-20 font-mono">{a.vendor}</span>
                  <span className="text-neutral-400">
                    {!a.installed ? 'not installed' : `${a.version ?? '?'}${a.verified ? '' : ' (not a verified version)'}`}
                  </span>
                </li>
              ))}
          </ul>
        </section>
      </main>
    </div>
  );
}
