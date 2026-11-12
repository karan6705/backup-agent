/**
 * The Claude Code adapter: a stream-json session (the engine's
 * PersistentClaudeSession) plus the PreToolUse hook that sends every tool call
 * to the daemon's policy engine through the hook server.
 */

import * as fs from 'node:fs';
import { PersistentClaudeSession, SESSION_EVENT, type SessionConfig } from '@agent-rooms/engine';
import type { AdapterEvent, AgentAdapter, PermissionAnswer, PermissionCall, PermissionHandler, TurnUsage } from '../adapter.js';
import type { HookServer } from './hook-server.js';
import { claudeSessionConfig, type ClaudeLaunch } from './launch.js';

/** The server names in an MCP config (`{"mcpServers": {...}}`), inline JSON or a file path. */
export function mcpServerNames(config: string | undefined): Set<string> {
  if (!config) return new Set();
  try {
    const text = config.trim().startsWith('{') ? config : fs.readFileSync(config, 'utf8');
    return new Set(Object.keys((JSON.parse(text) as { mcpServers?: object }).mcpServers ?? {}));
  } catch {
    return new Set();
  }
}

/** The parts of the engine session the adapter uses; tests pass a fake. */
export interface ClaudeSessionLike {
  start(): Promise<unknown>;
  send(message: string): Promise<unknown>;
  interrupt(): void;
  stop(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ClaudeAdapterOptions extends Omit<ClaudeLaunch, 'hook'> {
  server: HookServer;
  createSession?: (config: SessionConfig) => ClaudeSessionLike;
}

export class ClaudeAdapter implements AgentAdapter {
  private session: ClaudeSessionLike | undefined;
  private handler: PermissionHandler | undefined;
  private release: (() => void) | undefined;
  private readonly listeners = new Set<(event: AdapterEvent) => void>();
  private readonly queue: string[] = [];
  private busy = false;
  private interrupting = false;
  /** Set when the session showed something it must not have; nothing more is sent. */
  private refused: string | undefined;

  constructor(private readonly options: ClaudeAdapterOptions) {}

  onPermissionRequest(handler: PermissionHandler): void {
    this.handler = handler;
  }

  onEvent(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.session) throw new Error('already started');
    const registration = this.options.server.register((call) => this.decide(call));
    this.release = registration.release;
    const { server, createSession, claudeBin, ...launch } = this.options;
    const config = claudeSessionConfig({ ...launch, hook: { endpoint: server.endpoint, token: registration.token } });
    const session = (createSession ?? ((c) => new PersistentClaudeSession(c, claudeBin) as unknown as ClaudeSessionLike))(config);
    this.session = session;
    // Claude reports its MCP servers in every system/init (once per turn, verified against
    // 2.1.301). --strict-mcp-config should leave only ours; anything else ends the session.
    const allowed = mcpServerNames(launch.mcpConfig);
    session.on(SESSION_EVENT.INIT, (e) => {
      const listed = (e as { mcp_servers?: unknown }).mcp_servers;
      const names = Array.isArray(listed) ? listed.map((s) => String((s as { name?: unknown })?.name ?? s)) : [];
      const extra = names.filter((n) => !allowed.has(n));
      if (extra.length > 0) this.refuse(`the session lists MCP servers the daemon did not give it: ${extra.join(', ')}`);
    });
    session.on(SESSION_EVENT.TEXT, (text) => this.emit({ type: 'text', text: String(text) }));
    session.on(SESSION_EVENT.TOOL_USE, (e) => {
      const ev = e as { name?: unknown; id?: unknown };
      this.emit({ type: 'tool_use', tool: String(ev.name ?? ''), id: String(ev.id ?? '') });
    });
    session.on(SESSION_EVENT.RESULT, (e) => this.turnEnded(e as Record<string, unknown>));
    session.on(SESSION_EVENT.ERROR, (err) => this.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) }));
    session.on(SESSION_EVENT.CLOSE, (code) => {
      this.release?.();
      this.emit({ type: 'exit', code: typeof code === 'number' ? code : null });
    });
    try {
      await session.start();
    } catch (err) {
      this.release?.();
      // A refusal stops the process mid-start; report why, not the exit it caused.
      throw this.refused ? new Error(this.refused) : err;
    }
    if (this.refused) throw new Error(this.refused);
    this.emit({ type: 'ready' });
  }

  async send(text: string): Promise<void> {
    if (this.refused) throw new Error(this.refused);
    const session = this.requireSession();
    this.busy = true;
    await session.send(text);
  }

  /** Delivered when the current turn ends; at once if the session is idle. */
  inject(text: string): void {
    if (!this.busy && this.session) {
      void this.send(text).catch((err: unknown) => this.emit({ type: 'error', message: String(err) }));
    } else {
      this.queue.push(text);
    }
  }

  async interrupt(): Promise<void> {
    if (!this.busy) return;
    this.interrupting = true;
    this.requireSession().interrupt();
  }

  async stop(): Promise<void> {
    this.queue.length = 0;
    this.session?.stop();
    this.release?.();
  }

  /** Every tool call: the daemon's handler decides; no handler, a throw or a bad answer is a deny. */
  private async decide(call: PermissionCall): Promise<PermissionAnswer> {
    if (!this.handler) return { allow: false, reason: 'no policy engine is attached to this agent' };
    try {
      const answer = await this.handler(call);
      return { allow: answer?.allow === true, reason: typeof answer?.reason === 'string' ? answer.reason : '' };
    } catch {
      return { allow: false, reason: 'the policy engine failed' };
    }
  }

  private turnEnded(result: Record<string, unknown>): void {
    const interrupted = this.interrupting || result.terminal_reason === 'aborted_streaming';
    this.interrupting = false;
    this.busy = false;
    this.emit({
      type: 'turn_end',
      isError: result.is_error === true,
      interrupted,
      ...(typeof result.total_cost_usd === 'number' ? { costUsd: result.total_cost_usd } : {}),
      ...(claudeUsage(result.usage) ? { usage: claudeUsage(result.usage)! } : {}),
      ...(typeof result.session_id === 'string' ? { vendorSessionRef: result.session_id } : {}),
    });
    // Queued board messages go in as one user turn at the boundary.
    if (this.queue.length > 0) {
      const next = this.queue.splice(0).join('\n\n');
      void this.send(next).catch((err: unknown) => this.emit({ type: 'error', message: String(err) }));
    }
  }

  private refuse(reason: string): void {
    if (this.refused) return;
    this.refused = reason;
    this.queue.length = 0;
    this.emit({ type: 'error', message: reason });
    this.session?.stop();
    this.release?.();
  }

  private requireSession(): ClaudeSessionLike {
    if (!this.session) throw new Error('not started');
    return this.session;
  }

  private emit(event: AdapterEvent): void {
    for (const l of this.listeners) l(event);
  }
}

/**
 * Tokens from a stream-json `result` (this turn): input_tokens counts only
 * uncached input, so input here adds the cache reads and writes.
 */
export function claudeUsage(raw: unknown): TurnUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === 'number' && Number.isFinite(u[k]) && (u[k] as number) >= 0 ? Math.round(u[k] as number) : 0);
  if (typeof u.input_tokens !== 'number' && typeof u.output_tokens !== 'number') return undefined;
  const cached = n('cache_read_input_tokens');
  return { input: n('input_tokens') + n('cache_creation_input_tokens') + cached, output: n('output_tokens'), cachedInput: cached };
}
