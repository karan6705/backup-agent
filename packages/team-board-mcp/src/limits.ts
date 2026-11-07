/** Team Board limits. Every one is enforced by the daemon, whatever the shim sends. */
export const BOARD_LIMITS = {
  /** Characters in one board message body. */
  maxMessageChars: 8_000,
  /** Messages one agent may post per window. */
  messagesPerWindow: 20,
  windowMs: 60_000,
  /** Messages read_inbox returns at once. */
  maxInboxBatch: 50,
  /** Tasks in one proposed plan. */
  maxPlanTasks: 30,
  /** Bytes of JSON in one proposed plan. */
  maxPlanBytes: 64 * 1024,
  /** Bytes in one request on the board socket. */
  maxRequestBytes: 128 * 1024,
} as const;
