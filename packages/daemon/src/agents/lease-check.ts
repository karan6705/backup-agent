/**
 * The second layer behind every sandbox: after each turn, the daemon lists
 * what changed in the agent's worktree since its base commit (committed,
 * staged, unstaged, untracked and git-ignored) and flags at once any path no
 * write lease of the agent covers. Flagged paths are recorded
 * (`out_of_lease_change`) and the owner gets a notice; each path is flagged
 * once per agent and room, across sessions (a chat agent gets a new session
 * and checkout each time it starts).
 *
 * Not the agent's change: what the daemon's own installer wrote
 * (node_modules, and package.json / package-lock.json while they still hold
 * what npm wrote), and vendor state the CLI writes for itself
 * (policy/paths.ts VENDOR_STATE_PATHS, such as Claude's `.claude/.cc-writes`).
 *
 * The listing is WorktreeManager.changedPaths: the room's pinned git config
 * is checked first, and git only lists names.
 */

import { COORDINATOR } from '../coordinator/actor.js';
import type { Daemon } from '../daemon.js';
import { isVendorState } from '../policy/paths.js';
import { StoreClosedError } from '../store/event-store.js';

/** Paths already flagged, per daemon, room and agent. */
const FLAGGED = new WeakMap<object, Map<string, Set<string>>>();
function flaggedFor(daemon: object, roomId: string, agent: string): Set<string> {
  let rooms = FLAGGED.get(daemon);
  if (!rooms) FLAGGED.set(daemon, (rooms = new Map()));
  const k = `${roomId}|${agent}`;
  let set = rooms.get(k);
  if (!set) rooms.set(k, (set = new Set()));
  return set;
}

export interface LeaseCheckTarget {
  roomId: string;
  agent: string;
  taskId?: string;
  engine: 'claude' | 'codex' | 'acp';
  /** Real path of the worktree. */
  worktree: string;
}

export class LeaseCheck {
  private readonly flagged: Set<string>;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly daemon: Daemon,
    private readonly target: LeaseCheckTarget,
  ) {
    this.flagged = flaggedFor(daemon, target.roomId, target.agent);
  }

  /** Queue a check (turn ends can overlap); resolves with the newly flagged paths. */
  check(causalChain: string[] = []): Promise<string[]> {
    const result = this.running.then(() => this.run(causalChain));
    this.running = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async run(causalChain: string[]): Promise<string[]> {
    const { daemon, target: t } = this;
    let changed: string[] | undefined;
    try {
      changed = await daemon.worktrees.changedPaths(t.roomId, t.worktree);
    } catch (err) {
      daemon.logger.warn('could not list the worktree changes for the lease check', { agent: t.agent, error: (err as Error).message });
      return [];
    }
    if (!changed) return [];
    const outside = changed.filter(
      (p) =>
        !this.flagged.has(p) &&
        !isVendorState(t.worktree, p) &&
        !daemon.installs.ownsPath(t.worktree, p) &&
        !daemon.leases.covering({ roomId: t.roomId, agent: t.agent, ...(t.taskId !== undefined ? { taskId: t.taskId } : {}), path: p, mode: 'write' }),
    );
    if (outside.length === 0) return [];
    for (const p of outside) this.flagged.add(p);
    const shown = outside.slice(0, 256);
    try {
      daemon.store.append({
        room_id: t.roomId,
        type: 'agent',
        ...COORDINATOR,
        causal_chain: causalChain.slice(-64),
        payload: { action: 'out_of_lease_change', agent: t.agent, engine: t.engine, paths: shown.map((p) => p.slice(0, 4096)) },
      });
    } catch (err) {
      // A closed log has already logged the lost write.
      if (err instanceof StoreClosedError) return outside;
      throw err;
    }
    daemon.approvals.notify({
      roomId: t.roomId,
      agent: t.agent,
      title: 'Changes outside the lease',
      body: `${t.agent} changed ${outside.length} path(s) no write lease of theirs covers: ${shown.slice(0, 10).join(', ')}${outside.length > 10 ? ` and ${outside.length - 10} more` : ''}. Nothing is merged without your review.`,
    }, { record: false }); // the out_of_lease_change event above is the record
    return outside;
  }
}
