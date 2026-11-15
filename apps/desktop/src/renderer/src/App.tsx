import type { AgentStatus } from '@agent-rooms/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderGit2, Globe, Monitor, Moon, Plus, Sun, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { api, onStream } from './api';
import { CreateRoom } from './components/RoomParts';
import { RoomView } from './components/RoomView';
import { AgentAvatar } from './components/ui/avatar';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { Card } from './components/ui/card';
import { StatusDot } from './components/ui/status-dot';
import { Tooltip } from './components/ui/tooltip';
import { useTheme, type ThemeChoice } from './lib/theme';
import { cn } from './lib/utils';
import { roomStatus, useLive } from './live';
import { safeLine } from './text';

/** Which screen is open. Everything else comes from the daemon. */
interface Nav {
  view: { kind: 'home' } | { kind: 'new-room' } | { kind: 'room'; roomId: string };
  go(view: Nav['view']): void;
}
export const useNav = create<Nav>((set) => ({ view: { kind: 'home' }, go: (view) => set({ view }) }));

const BANNER_KEY = 'agent-rooms.network-banner-dismissed';
const OPEN_NETWORK = 'Agents have open network access. Use this build only on your own Mac.';

/**
 * Shown until the egress proxy enforces every agent's network (M1). The owner
 * can hide the strip for this session; the badge in the sidebar stays.
 */
export function OpenNetworkBanner({ enforced }: { enforced: boolean | undefined }) {
  const [hidden, setHidden] = useState(() => {
    try {
      return sessionStorage.getItem(BANNER_KEY) === '1';
    } catch {
      return false;
    }
  });
  if (enforced !== false || hidden) return null;
  return (
    <div role="status" className="flex items-center gap-2 border-b border-warning-border/60 bg-warning-soft px-4 py-1.5 text-[12px] text-warning-foreground">
      <Globe className="size-3.5 shrink-0" />
      <span data-testid="open-network-banner" className="flex-1">
        {OPEN_NETWORK}
      </span>
      <button
        data-testid="dismiss-banner"
        aria-label="Hide for this session"
        className="rounded p-0.5 hover:bg-warning/15"
        onClick={() => {
          try {
            sessionStorage.setItem(BANNER_KEY, '1');
          } catch {
            // Hidden for now only.
          }
          setHidden(true);
        }}
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

const THEMES: Array<{ choice: ThemeChoice; icon: typeof Sun; label: string }> = [
  { choice: 'system', icon: Monitor, label: 'Match the system' },
  { choice: 'light', icon: Sun, label: 'Light' },
  { choice: 'dark', icon: Moon, label: 'Dark' },
];

function ThemeSwitch() {
  const { choice, set } = useTheme();
  return (
    <div role="radiogroup" aria-label="Appearance" className="flex rounded-md bg-sidebar-accent/70 p-0.5">
      {THEMES.map(({ choice: c, icon: Icon, label }) => (
        <Tooltip key={c} content={label}>
          <button
            role="radio"
            aria-checked={choice === c}
            aria-label={label}
            data-testid={`theme-${c}`}
            onClick={() => set(c)}
            className={cn('rounded-[5px] p-1 text-muted-foreground transition-colors hover:text-foreground', choice === c && 'bg-card text-foreground shadow-xs')}
          >
            <Icon className="size-3.5" />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

const repoName = (repo: string) => safeLine(repo.split('/').filter(Boolean).at(-1) ?? repo, 60);

function AgentsOnThisMac({ agents }: { agents: AgentStatus[] | undefined }) {
  return (
    <section className="w-full max-w-md">
      <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Agents on this Mac</h3>
      <Card className="divide-y divide-border">
        <ul data-testid="agent-list">
          {agents
            ?.filter((a) => !a.experimental)
            .map((a) => (
              <li key={a.vendor} className="flex items-center gap-3 px-3 py-2.5">
                <AgentAvatar name={a.vendor} vendor={a.vendor} />
                <span className="flex-1 text-[13px] font-medium">{a.vendor}</span>
                {a.disabled ? (
                  <Tooltip content={safeLine(a.disabled, 300)}>
                    <Badge data-testid={`agent-disabled-${a.vendor}`} variant="secondary" tabIndex={0}>
                      Temporarily disabled, see TODO
                    </Badge>
                  </Tooltip>
                ) : !a.installed ? (
                  <Badge variant="secondary">Not installed</Badge>
                ) : (
                  <span className="text-[12px] text-muted-foreground">
                    {a.version ?? '?'}
                    {!a.verified && (
                      <Badge variant="warning" className="ml-1.5">
                        not verified
                      </Badge>
                    )}
                  </span>
                )}
              </li>
            ))}
        </ul>
      </Card>
    </section>
  );
}

function Home({ hasRooms, agents, onNew }: { hasRooms: boolean; agents: AgentStatus[] | undefined; onNew: () => void }) {
  return (
    <div data-testid="home" className="flex h-full flex-col items-center gap-8 overflow-y-auto px-8 py-16">
      <div className="flex max-w-md flex-col items-center text-center">
        <div className="mb-4 flex size-12 items-center justify-center rounded-xl bg-primary-soft text-primary">
          <FolderGit2 className="size-6" />
        </div>
        <h2 className="text-lg font-semibold">{hasRooms ? 'Pick a room' : 'Create your first room'}</h2>
        <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
          {hasRooms
            ? 'Choose a room on the left, or start a new one for another repository.'
            : 'A room connects your coding agents to one git repository. Ask them about the code right away; they make changes only after you approve a plan.'}
        </p>
        <Button className="mt-5" onClick={onNew}>
          <Plus />
          New room
        </Button>
      </div>
      <AgentsOnThisMac agents={agents} />
    </div>
  );
}

const REBUILD_COMMAND = 'pnpm --filter @agent-rooms/desktop app';

/**
 * The page and the background service come from different builds (a window
 * reloaded after a rebuild, for example). Running them together can show
 * rooms wrongly, so the page stops here and says how to fix it.
 */
export function RebuildNeeded({ page, service }: { page: string; service: string }) {
  return (
    <div data-testid="rebuild-needed" className="flex h-full items-center justify-center bg-background p-8">
      <Card className="max-w-lg p-6">
        <h2 className="text-lg font-semibold">Rebuild needed</h2>
        <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
          This window was built from {safeLine(page, 64)} but the background service is running {safeLine(service, 64)}. Your rooms and their history are safe, but the two
          should not run together.
        </p>
        <p className="mt-3 text-[13px] text-muted-foreground">Quit Agent Rooms, then build and start everything with:</p>
        <code className="mt-2 block select-all rounded-md bg-muted px-3 py-2 font-mono text-[12px]">{REBUILD_COMMAND}</code>
      </Card>
    </div>
  );
}

export function App() {
  const client = useQueryClient();
  const { view, go } = useNav();
  const status = useQuery({ queryKey: ['status'], queryFn: api.status });
  const rooms = useQuery({ queryKey: ['rooms'], queryFn: api.rooms });
  const agents = useQuery({ queryKey: ['agents'], queryFn: api.agents });
  const live = useLive();

  // A new room's first event refreshes the list.
  useEffect(
    () =>
      onStream((m) => {
        if (m.stream === 'event' && m.event.type === 'repo') void client.invalidateQueries({ queryKey: ['rooms'] });
      }),
    [client],
  );
  const open = view.kind === 'room' ? rooms.data?.find((r) => r.roomId === view.roomId) : undefined;
  const openNetwork = status.data?.egressEnforced === false;

  // The daemon reports its build stamp only when it runs from the app's staged copy.
  if (status.data?.stamp && status.data.stamp !== __AR_STAMP__) return <RebuildNeeded page={__AR_STAMP__} service={status.data.stamp} />;

  return (
    <div className="grid h-full grid-cols-[15.5rem_minmax(0,1fr)] bg-background">
      <nav className="flex min-h-0 flex-col border-r border-border bg-sidebar">
        <div className="flex items-center gap-2 px-4 pb-3 pt-4">
          <span className="flex size-6 items-center justify-center rounded-md bg-primary text-[11px] font-bold text-primary-foreground">AR</span>
          <h1 className="flex-1 text-[14px] font-semibold">
            <button onClick={() => go({ kind: 'home' })}>Agent Rooms</button>
          </h1>
          <Tooltip content="New room">
            <Button data-testid="new-room" variant="ghost" size="icon-sm" aria-label="New room" onClick={() => go({ kind: 'new-room' })}>
              <Plus />
            </Button>
          </Tooltip>
        </div>
        <div className="px-4 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-subtle-foreground">Rooms</div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2">
          {rooms.data?.length ? (
            <ul data-testid="room-list" className="space-y-px">
              {rooms.data.map((r) => {
                const s = roomStatus(live, r.roomId);
                const active = view.kind === 'room' && view.roomId === r.roomId;
                return (
                  <li key={r.roomId}>
                    <button
                      data-testid="room-item"
                      data-status={s}
                      onClick={() => go({ kind: 'room', roomId: r.roomId })}
                      title={safeLine(r.repo, 300)}
                      className={cn('flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-sidebar-accent/70', active && 'bg-sidebar-accent')}
                    >
                      <StatusDot status={s === 'waiting' ? 'waiting' : s === 'working' ? 'working' : 'idle'} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{safeLine(r.room?.name ?? repoName(r.repo), 80)}</span>
                        <span className="block truncate text-[11px] text-muted-foreground">{s === 'waiting' ? 'Waiting for you' : s === 'working' ? 'Working' : repoName(r.repo)}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-2 py-1 text-[12px] text-muted-foreground">No rooms yet.</p>
          )}
        </div>
        <div className="space-y-2 border-t border-border px-4 py-3">
          {openNetwork && (
            <Tooltip content={OPEN_NETWORK} side="right">
              <Badge data-testid="open-network-badge" variant="warning" tabIndex={0}>
                <Globe />
                Open network
              </Badge>
            </Tooltip>
          )}
          <div className="flex items-center justify-between gap-2">
            <span data-testid="daemon-status" className="truncate text-[11px] text-subtle-foreground">
              {status.isPending ? 'Starting…' : status.isError ? 'Daemon not reachable' : `Daemon ${status.data.version} (${status.data.build})`}
            </span>
            <ThemeSwitch />
          </div>
        </div>
      </nav>

      <main className="flex min-h-0 min-w-0 flex-col">
        <OpenNetworkBanner enforced={status.data?.egressEnforced} />
        <div className="min-h-0 flex-1">
          {view.kind === 'new-room' && agents.data && (
            <CreateRoom agents={agents.data} onCreated={(roomId) => void client.invalidateQueries({ queryKey: ['rooms'] }).then(() => go({ kind: 'room', roomId }))} onCancel={() => go({ kind: 'home' })} />
          )}
          {view.kind === 'room' && open && <RoomView room={open} />}
          {view.kind === 'home' && <Home hasRooms={!!rooms.data?.length} agents={agents.data} onNew={() => go({ kind: 'new-room' })} />}
        </div>
      </main>
    </div>
  );
}
