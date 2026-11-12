/**
 * The ACP adapter: grok, opencode, gemini and agy over the Agent Client
 * Protocol v1 (@agentclientprotocol/sdk, pinned), each run unmodified under
 * our Seatbelt profile (./seatbelt.ts) with the launch settings in
 * ./vendors.ts.
 *
 * Start-up, all fatal before the first turn:
 * - The worktree must not hold the vendor's project config (agy .agents/,
 *   gemini .gemini/); vendors.ts says why each is refused.
 * - initialize must report protocol version 1. We advertise no fs and no
 *   terminal capability: the agent uses its own tools, inside our sandbox,
 *   and every one of them asks us first.
 * - authenticate with the launch's method (API key, or the binary's own
 *   login), then session/new with the Team Board as the only MCP server.
 * - Any MCP server the vendor reports other than the board ends the session
 *   (grok names each one), and so does a session mode we did not allow.
 *
 * Every session/request_permission goes to the policy engine; we answer
 * allow_once or a reject, never allow_always. Every other agent request
 * (fs/*, terminal/*, x.ai/folder_trust/request, anything newer) is refused
 * by the SDK as method-not-found. We never call session/set_mode.
 *
 * Board messages wait for the turn boundary; send() then starts a new
 * session/prompt. interrupt() sends session/cancel.
 */

import * as acp from '@agentclientprotocol/sdk';
import { killEngineTree, spawnEngine } from '@agent-rooms/engine';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { AdapterEvent, AgentAdapter, PermissionAnswer, PermissionHandler, TurnUsage } from '../adapter.js';
import type { BoardServerLaunch } from '../codex/launch.js';
import { seatbeltAvailable, seatbeltCommand, seatbeltProfile } from './seatbelt.js';
import { acpOutcome, acpToolActions, type AcpPermissionOption, type AcpToolCall } from './tools.js';
import { acpEnv, dotenvRedirects, LOADS_WORKTREE_DOTENV, prepareAcpLaunch, projectConfigFound, type AcpAuthMode, type AcpVendor, type OpencodeProvider } from './vendors.js';

export interface AcpAdapterOptions {
  vendor: AcpVendor;
  auth: AcpAuthMode;
  /** The agent's worktree (a real path). */
  cwd: string;
  /** The session's own temp folder. */
  tempDir: string;
  /** The vendor's config home: fresh per session for API keys, the app's persistent one for a subscription. */
  vendorHome: string;
  /** Where the Seatbelt profile file goes (an owner-only folder of the daemon's). */
  profileDir: string;
  /** The owner's real home folder, for the credential denials. */
  ownerHome: string;
  /** Folders the agent may never read, such as the daemon's data folder. */
  protectedPaths: string[];
  board: BoardServerLaunch;
  /** Files inside a protected folder the board shim must read: its token file. */
  boardFiles: string[];
  /** apiKey mode: called once at start; the key goes into this child's env only. */
  apiKey?: () => string;
  opencode?: { provider: OpencodeProvider; model: string };
  model?: string;
  /** The daemon's instructions, sent at the top of the first prompt (ACP has no system prompt channel). */
  instructions?: string;
  /** The vendor binary; the daemon resolves and checks it (./binary.ts). */
  bin: string;
  /** Tests only: run without the Seatbelt wrapper (a stand-in agent on a platform without sandbox-exec). */
  unsandboxed?: boolean;
  env?: NodeJS.ProcessEnv;
}

const PERMISSION_TIMEOUT_MS = 16 * 60_000;

export class AcpAdapter implements AgentAdapter {
  private proc: ChildProcess | undefined;
  private conn: acp.ClientConnection | undefined;
  private sessionId: string | undefined;
  private handler: PermissionHandler | undefined;
  private readonly listeners = new Set<(e: AdapterEvent) => void>();
  private readonly queue: string[] = [];
  private pendingInstructions: string | undefined;
  private allowedModes: string[] | undefined;
  private busy = false;
  private interrupting = false;
  private refused: string | undefined;
  private stderrTail = '';
  /** The vendor binary as launched; a turn never starts on a binary that changed since (a self-update). */
  private binary: string | undefined;

  constructor(private readonly options: AcpAdapterOptions) {
    this.pendingInstructions = options.instructions;
  }

  onPermissionRequest(handler: PermissionHandler): void {
    this.handler = handler;
  }

  onEvent(listener: (e: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.proc) throw new Error('already started');
    const o = this.options;
    if (!o.unsandboxed && !seatbeltAvailable()) {
      throw new Error(`${o.vendor} runs only inside the Agent Rooms sandbox, which is macOS only for now`);
    }
    const found = projectConfigFound(o.vendor, o.cwd);
    if (found.length > 0) {
      throw new Error(`${o.vendor} would load project settings from ${found.join(', ')} in the worktree; remove them or use another agent`);
    }
    if (LOADS_WORKTREE_DOTENV[o.vendor]) {
      const redirects = dotenvRedirects(o.cwd);
      if (redirects.length > 0) {
        throw new Error(`${o.vendor} would load the worktree .env, which sets ${redirects.join(', ')} (these can send its traffic and key elsewhere); remove them or use another agent`);
      }
    }
    this.binary = binaryIdentity(o.bin);
    const launch = prepareAcpLaunch({
      vendor: o.vendor,
      auth: o.auth,
      vendorHome: o.vendorHome,
      tempDir: o.tempDir,
      ...(o.auth === 'apiKey' ? { apiKey: o.apiKey?.() ?? '' } : {}),
      ...(o.opencode ? { opencode: o.opencode } : {}),
      ...(o.model ? { model: o.model } : {}),
    });
    this.allowedModes = launch.allowedModes;

    let command = o.bin;
    let args = launch.args;
    if (!o.unsandboxed) {
      const profile = path.join(o.profileDir, 'sandbox.sb');
      fs.writeFileSync(
        profile,
        seatbeltProfile({ home: o.ownerHome, worktree: o.cwd, tempDir: o.tempDir, vendorHome: o.vendorHome, protectedPaths: o.protectedPaths, allowFiles: o.boardFiles }),
        { mode: 0o600 },
      );
      ({ command, args } = seatbeltCommand(profile, o.bin, launch.args));
    }
    const proc = spawnEngine(command, args, {
      cwd: o.cwd,
      env: acpEnv(launch, o.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.proc = proc;
    // The last of the vendor's stderr, to say why a start failed. The daemon scrubs events and logs (rule 9).
    proc.stderr?.on('data', (d: Buffer) => (this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-2048)));
    proc.on('exit', (code) => this.emit({ type: 'exit', code }));
    proc.on('error', (err) => this.emit({ type: 'error', message: `could not start ${o.vendor}: ${err.message}` }));

    const stream = acp.ndJsonStream(Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>);
    const anyParams = (p: unknown) => (p ?? {}) as Record<string, unknown>;
    const conn = acp
      .client({ name: 'agent-rooms' })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => this.permission(ctx.params))
      .onNotification(acp.methods.client.session.update, (ctx) => this.update(ctx.params))
      // grok names every MCP server it starts (verified on 1.0.70).
      .onNotification('_x.ai/mcp/server_status', anyParams, (ctx) => this.mcpServer(ctx.params.name))
      .onNotification('_x.ai/mcp/servers_updated', anyParams, (ctx) => {
        const list = Array.isArray(ctx.params.mcpServers) ? (ctx.params.mcpServers as Array<{ name?: unknown }>) : [];
        for (const s of list) this.mcpServer(s?.name);
      })
      .connect(stream);
    this.conn = conn;
    conn.closed.then(
      () => this.closed(),
      () => this.closed(),
    );

    try {
      const init = await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agent-rooms', version: '0.0.0' },
      });
      if (init.protocolVersion !== 1) this.refuse(`${o.vendor} speaks ACP version ${String(init.protocolVersion)}, not 1`);
      if (launch.authMethod) await conn.agent.request(acp.methods.agent.authenticate, { methodId: launch.authMethod });
      const session = await conn.agent.request(acp.methods.agent.session.new, {
        cwd: o.cwd,
        mcpServers: [{ name: TEAM_BOARD_SERVER, command: o.board.command, args: o.board.args, env: [] }],
      });
      this.sessionId = session.sessionId;
      const mode = (session as { modes?: { currentModeId?: string } | null }).modes?.currentModeId;
      this.checkMode(mode);
      // MCP servers report their start-up right after session/new.
      await new Promise((r) => setTimeout(r, 300));
    } catch (err) {
      this.kill();
      if (this.refused) throw new Error(this.refused);
      const tail = this.stderrTail.trim().split('\n').slice(-5).join(' | ').slice(-600);
      throw new Error(`${o.vendor} did not start: ${err instanceof Error ? err.message : String(err)}${tail ? ` (stderr: ${tail})` : ''}`);
    }
    if (this.refused) {
      this.kill();
      throw new Error(this.refused);
    }
    this.emit({ type: 'ready' });
  }

  async send(text: string): Promise<void> {
    if (this.refused) throw new Error(this.refused);
    const conn = this.conn;
    const sessionId = this.sessionId;
    if (!conn || !sessionId) throw new Error('not started');
    if (this.binary !== undefined && binaryIdentity(this.options.bin) !== this.binary) {
      this.refuse(`the ${this.options.vendor} binary changed during the session (an update?); start a new session so it is checked again`);
      throw new Error(this.refused);
    }
    if (this.busy) {
      this.queue.push(text);
      return;
    }
    this.busy = true;
    const body = this.pendingInstructions ? `${this.pendingInstructions}\n\n${text}` : text;
    this.pendingInstructions = undefined;
    void conn.agent
      .request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: body }] })
      .then(
        (r) => this.turnEnded(r.stopReason === 'refusal', r.stopReason === 'cancelled', acpUsage((r as { usage?: unknown }).usage)),
        (err: unknown) => {
          this.emit({ type: 'error', message: this.refused ?? (err instanceof Error ? err.message : String(err)) });
          this.turnEnded(true, false);
        },
      );
  }

  inject(text: string): void {
    if (!this.busy && this.sessionId && !this.refused) {
      void this.send(text).catch((err: unknown) => this.emit({ type: 'error', message: String(err) }));
    } else {
      this.queue.push(text);
    }
  }

  async interrupt(): Promise<void> {
    if (!this.busy || !this.conn || !this.sessionId) return;
    this.interrupting = true;
    await this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  async stop(): Promise<void> {
    this.queue.length = 0;
    this.kill();
  }

  // ─── Turns and updates ───────────────────────────────────────────────────

  private turnEnded(isError: boolean, cancelled: boolean, usage?: TurnUsage): void {
    const interrupted = this.interrupting || cancelled;
    this.interrupting = false;
    this.busy = false;
    this.emit({ type: 'turn_end', isError, interrupted, ...(usage ? { usage } : {}), ...(this.sessionId ? { vendorSessionRef: this.sessionId } : {}) });
    if (this.queue.length > 0 && !this.refused) {
      const next = this.queue.splice(0).join('\n\n');
      void this.send(next).catch((err: unknown) => this.emit({ type: 'error', message: String(err) }));
    }
  }

  private update(n: acp.SessionNotification): void {
    const u = n.update as { sessionUpdate?: string; content?: { type?: string; text?: string }; toolCallId?: string; title?: string; kind?: string; currentModeId?: string };
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && typeof u.content.text === 'string') this.emit({ type: 'text', text: u.content.text });
        return;
      case 'tool_call':
        this.emit({ type: 'tool_use', tool: String(u.kind ?? u.title ?? 'tool').slice(0, 128), id: String(u.toolCallId ?? '') });
        return;
      case 'current_mode_update':
        this.checkMode(u.currentModeId);
        return;
      default:
        return;
    }
  }

  private checkMode(mode: string | undefined): void {
    if (mode === undefined || !this.allowedModes) return;
    if (!this.allowedModes.includes(mode)) this.refuse(`${this.options.vendor} switched to session mode ${JSON.stringify(mode)}, which skips approvals`);
  }

  private mcpServer(name: unknown): void {
    if (name !== TEAM_BOARD_SERVER) this.refuse(`${this.options.vendor} started an MCP server the daemon did not give it: ${String(name).slice(0, 128)}`);
  }

  // ─── Permissions ─────────────────────────────────────────────────────────

  private async permission(p: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const options = (p.options ?? []) as AcpPermissionOption[];
    if (this.refused) return { outcome: acpOutcome(options, false) };
    const call = p.toolCall as AcpToolCall;
    const actions = acpToolActions(call, this.options.cwd);
    const allow = await this.decide({ tool: String(call.kind ?? call.title ?? 'acp tool').slice(0, 128), ref: String(call.toolCallId ?? '').slice(0, 256), actions, raw: p });
    return { outcome: acpOutcome(options, allow) };
  }

  /** All of a request's actions must be allowed; no handler, a throw or a hang is a deny. */
  private async decide(a: { tool: string; ref: string; actions: ReturnType<typeof acpToolActions>; raw: unknown }): Promise<boolean> {
    if (!this.handler) return false;
    for (const action of a.actions) {
      let answer: PermissionAnswer | undefined;
      let timer: ReturnType<typeof globalThis.setTimeout> | number | undefined;
      try {
        answer = await Promise.race([
          this.handler({ tool: a.tool, ref: a.ref, action, raw: a.raw }),
          new Promise<undefined>((r) => (timer = setTimeout(r, PERMISSION_TIMEOUT_MS))),
        ]);
      } catch {
        return false;
      } finally {
        clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
      }
      if (answer?.allow !== true) return false;
    }
    return true;
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────

  private refuse(reason: string): void {
    if (this.refused) return;
    this.refused = reason;
    this.queue.length = 0;
    this.emit({ type: 'error', message: reason });
    if (this.sessionId) this.kill();
  }

  private closed(): void {
    if (this.busy) this.turnEnded(true, false);
  }

  private kill(): void {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    killEngineTree(proc);
  }

  private emit(e: AdapterEvent): void {
    for (const l of this.listeners) l(e);
  }
}

/** Real path, size, change time and inode of a binary: changes when it is replaced or updated in place. */
function binaryIdentity(bin: string): string {
  try {
    const real = fs.realpathSync(bin);
    const st = fs.statSync(real);
    return `${real}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return 'missing';
  }
}

/**
 * Tokens from session/prompt's `usage` (ACP's experimental field). agy 1.5.6
 * sends it per turn (verified 2026-11-12: a second turn reported less input
 * than the first): inputTokens leaves out cache reads, so input here adds
 * them and the cache writes; outputTokens already includes thought tokens.
 */
export function acpUsage(raw: unknown): TurnUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === 'number' && Number.isFinite(u[k]) && (u[k] as number) >= 0 ? Math.round(u[k] as number) : 0);
  if (typeof u.inputTokens !== 'number' && typeof u.outputTokens !== 'number') return undefined;
  const cached = n('cachedReadTokens');
  return { input: n('inputTokens') + cached + n('cachedWriteTokens'), output: n('outputTokens'), cachedInput: cached };
}
