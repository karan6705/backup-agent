/**
 * Shared constants — consolidates magic numbers scattered across the codebase.
 *
 * Grouped by domain. Import what you need rather than using inline numbers.
 */

// ─── Context & Token Limits ────────────────────────────────────────────────

/** Token threshold that triggers the onContextHigh hook */
export const CONTEXT_HIGH_THRESHOLD = 140_000;

// ─── History ────────────────────────────────────────────────────────────────

/** Max history entries kept in memory per session (oldest evicted via shift) */
export const MAX_HISTORY_ITEMS = 100;
/** Default number of history entries returned by getHistory() */
export const DEFAULT_HISTORY_LIMIT = 50;
/** Number of history entries fetched for grep operations */
export const GREP_HISTORY_FETCH = 500;

// ─── Timeouts ───────────────────────────────────────────────────────────────

/** Wait for session init/ready event after spawn */
export const SESSION_READY_TIMEOUT_MS = 30_000;
/** Fallback delay before checking if proc is alive (resume path) */
export const SESSION_READY_FALLBACK_MS = 2_000;
/** Default timeout for a send() / turn completion */
export const TURN_TIMEOUT_MS = 300_000;
/** Timeout for compact / context summary operations */
export const COMPACT_TIMEOUT_MS = 60_000;
/** Delay before SIGKILL after initial SIGTERM on stop() */
export const STOP_SIGKILL_DELAY_MS = 3_000;
/** Session TTL cleanup check interval */
export const CLEANUP_INTERVAL_MS = 60_000;
/** Debounce delay for persisted session writes */
export const DEBOUNCED_SAVE_MS = 5_000;
/** Persisted sessions disk TTL (7 days) */
export const PERSIST_DISK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Circuit Breaker ────────────────────────────────────────────────────────

/** Consecutive failures before circuit opens */
export const CIRCUIT_BREAKER_THRESHOLD = 3;
/** Base backoff delay (doubles each failure) */
export const CIRCUIT_BREAKER_BACKOFF_BASE_MS = 1_000;
/** Maximum backoff duration cap */
export const CIRCUIT_BREAKER_MAX_BACKOFF_MS = 300_000;
/** Maximum failure count cap (prevents unbounded backoff growth) */
export const CIRCUIT_BREAKER_MAX_COUNT = 10;

// ─── Session Events ─────────────────────────────────────────────────────────

export const SESSION_EVENT = {
  READY: 'ready',
  INIT: 'init',
  TEXT: 'text',
  TOOL_USE: 'tool_use',
  TOOL_RESULT: 'tool_result',
  RESULT: 'result',
  /** A result for a turn the session did not send (see PersistentClaudeSession). */
  UNSOLICITED_RESULT: 'unsolicited_result',
  TURN_COMPLETE: 'turn_complete',
  ERROR: 'error',
  LOG: 'log',
  CLOSE: 'close',
  PAUSED: 'paused',
  RESUMED: 'resumed',
  SYSTEM: 'system',
  API_RETRY: 'api_retry',
  STREAM_EVENT: 'stream_event',
  USER_ECHO: 'user_echo',
  ASSISTANT: 'assistant',
  EVENT: 'event',
} as const;

export type SessionEventName = (typeof SESSION_EVENT)[keyof typeof SESSION_EVENT];
