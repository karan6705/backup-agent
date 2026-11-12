/**
 * Public entry point of the forked engine, for the Agent Rooms adapters.
 * Everything else stays engine-internal.
 */
export { SessionManager } from './session-manager.js';
export { PersistentClaudeSession } from './persistent-session.js';
export { SESSION_EVENT, type SessionEventName } from './constants.js';
export { assertSafeArgv, killEngineTree, spawnEngine } from './engine-spawn.js';
export type { SessionConfig, SessionSendOptions, TurnResult, PermissionBroker, PermissionDecision } from './types.js';
