/**
 * The one interface every agent adapter implements (docs/ARCHITECTURE.md, Adapters).
 * The daemon drives agents only through this; nothing an agent says is ever
 * parsed into an action here (rule 6). Permission requests arrive as typed
 * tool calls and go to the handler the daemon registers, which is the policy
 * engine.
 */

import type { ToolAction } from '@agent-rooms/protocol';

export type AdapterEvent =
  | { type: 'ready' }
  /** Streamed assistant text. Untrusted. `itemId`: the message it belongs to, when the vendor says. */
  | { type: 'text'; text: string; itemId?: string }
  /**
   * One assistant message, complete: replaces what was streamed for `itemId`.
   * `final`: the vendor marked it as the turn's answer (codex final_answer).
   */
  | { type: 'message'; itemId: string; text: string; final: boolean }
  | { type: 'tool_use'; tool: string; id: string }
  /** A turn ended. `interrupted` when it was stopped by interrupt(). */
  | {
      type: 'turn_end';
      isError: boolean;
      interrupted: boolean;
      costUsd?: number;
      /** Tokens this turn used, as the vendor reported them. `input` includes `cachedInput`. */
      usage?: TurnUsage;
      vendorSessionRef?: string;
    }
  | { type: 'error'; message: string }
  | { type: 'exit'; code: number | null };

export interface PermissionCall {
  /** The vendor's tool name and its id for this call. */
  tool: string;
  ref: string;
  /** What the call would do, translated for the policy engine. Untrusted. */
  action: ToolAction;
  /** The vendor payload, kept for audit and never parsed back into an action. */
  raw: unknown;
}

export interface PermissionAnswer {
  allow: boolean;
  reason: string;
}

/** Decides a tool call. Must never throw; the adapter treats a throw or a hang as deny. */
export type PermissionHandler = (call: PermissionCall) => Promise<PermissionAnswer>;

export interface AgentAdapter {
  start(): Promise<void>;
  /** Start a turn with this user message now. */
  send(text: string): Promise<void>;
  /** Queue a message for the next turn boundary (Team Board delivery). */
  inject(text: string): void;
  /** Stop the current turn; the session stays up. */
  interrupt(): Promise<void>;
  onEvent(listener: (event: AdapterEvent) => void): () => void;
  /** Must be set before start(). Without it every tool call is denied. */
  onPermissionRequest(handler: PermissionHandler): void;
  stop(): Promise<void>;
}

export interface TurnUsage {
  input: number;
  output: number;
  /** Of `input`, read from the vendor's prompt cache. */
  cachedInput?: number;
}
