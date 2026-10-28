/**
 * Daemon startup. Phase 0 is CLI-only; this grows the policy engine,
 * adapters and Team Board in later steps.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { createLogger, type Logger } from './logger.js';
import { EventStore } from './store/event-store.js';

export interface DaemonOptions {
  /** Defaults to AR_DATA_DIR, then ~/.agent-rooms. */
  dataDir?: string;
  logger?: Logger;
}

export interface Daemon {
  readonly dataDir: string;
  readonly store: EventStore;
  stop(): void;
}

export function defaultDataDir(): string {
  return process.env.AR_DATA_DIR || path.join(os.homedir(), '.agent-rooms');
}

/**
 * Open the room database and verify every hash chain before anything else
 * runs. A broken chain throws ChainBrokenError naming the first bad event;
 * the daemon does not start on a log it cannot trust.
 */
export function startDaemon(options: DaemonOptions = {}): Daemon {
  const dataDir = options.dataDir ?? defaultDataDir();
  const logger = options.logger ?? createLogger();
  const store = EventStore.open(path.join(dataDir, 'rooms.db'));
  logger.info('event log verified', { file: store.file });
  return { dataDir, store, stop: () => store.close() };
}
