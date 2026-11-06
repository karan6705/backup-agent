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
export { type ReadModel, type TaskRow, type LeaseRow, type WorktreeRow } from './store/read-model.js';
export { createGit, gitOk, GitError, type GitRunner, type GitResult } from './worktrees/git.js';
export {
  LeaseManager,
  DEFAULT_LEASE_TTL_MS,
  MAX_LEASE_TTL_MS,
  type Lease,
  type LeaseMode,
  type LeaseRequest,
  type LeaseResult,
} from './worktrees/leases.js';
export { WorktreeManager, RepoConfigChangedError, type Worktree, type CreateWorktree, type CleanupReport } from './worktrees/manager.js';
export { cancelTask, type RoomServices } from './coordinator/tasks.js';
