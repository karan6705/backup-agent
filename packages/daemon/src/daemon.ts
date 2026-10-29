/**
 * Daemon startup. Phase 0 is CLI-only; this grows the policy engine,
 * adapters and Team Board in later steps.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { createLogger, type Logger } from './logger.js';
import { EventStore } from './store/event-store.js';
import type { GitRunner } from './worktrees/git.js';
import { LeaseManager } from './worktrees/leases.js';
import { WorktreeManager } from './worktrees/manager.js';

export interface DaemonOptions {
  /** Defaults to AR_DATA_DIR, then ~/.agent-rooms. */
  dataDir?: string;
  logger?: Logger;
  git?: GitRunner;
  now?: () => Date;
}

export interface Daemon {
  readonly dataDir: string;
  readonly store: EventStore;
  readonly leases: LeaseManager;
  readonly worktrees: WorktreeManager;
  stop(): void;
}

export function defaultDataDir(): string {
  return process.env.AR_DATA_DIR || path.join(os.homedir(), '.agent-rooms');
}

/**
 * Open the room database and verify every hash chain before anything else
 * runs. A broken chain throws ChainBrokenError naming the first bad event;
 * the daemon does not start on a log it cannot trust. Then expire leases
 * past their TTL and remove orphaned worktrees.
 */
export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const logger = options.logger ?? createLogger();
  const store = EventStore.open(path.join(dataDir, 'rooms.db'), options.now ? { now: options.now } : {});
  logger.info('event log verified', { file: store.file });
  try {
    const leases = new LeaseManager(store, options.now ? { now: options.now } : {});
    const worktrees = new WorktreeManager(store, { dataDir, ...(options.git ? { git: options.git } : {}) });
    const expiredLeases = leases.expireStale();
    const cleanup = await worktrees.reconcile();
    logger.info('startup cleanup', { expiredLeases, removed: cleanup.removed, skipped: cleanup.skipped });
    for (const failure of cleanup.failed) logger.warn('could not remove an orphaned worktree', failure);
    return { dataDir, store, leases, worktrees, stop: () => store.close() };
  } catch (err) {
    store.close();
    throw err;
  }
}
