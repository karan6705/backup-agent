export { startDaemon, defaultDataDir, type Daemon, type DaemonOptions } from './daemon.js';
export {
  EventStore,
  ChainBrokenError,
  type AppendResult,
  type ChainFailure,
  type ChainReport,
  type EventStoreOptions,
} from './store/event-store.js';
export { DatabaseLockedError } from './store/db.js';
export { scrubText, scrubDeep, type ScrubResult } from './security/scrub.js';
export { createLogger, type Logger } from './logger.js';
