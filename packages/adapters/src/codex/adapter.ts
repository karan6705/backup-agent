/**
 * The Codex adapter: `codex app-server` over stdio JSON-RPC, typed with the
 * protocol generated from codex 0.165.0 itself (./protocol).
 *
 * Start-up checks, all fatal, so a session that does not look exactly as
 * launched never takes a turn:
 * - Authentication by the session's mode (./auth.ts): API key or our own
 *   tokens over the protocol, or codex's own ChatGPT login; account/read must
 *   then report the account kind the mode expects.
 * - config/read for the worktree: a project .codex layer must be disabled.
 * - thread/start must come back on-request, reviewed by the user (us),
 *   workspace-write, no network, writable roots inside {worktree, temp}.
 * - Any MCP server other than the Team Board starting ends the session.
 *
 * Every server-to-client request is routed explicitly. Command, file-change,
 * permission and MCP approvals (and their legacy forms) go to the policy
 * engine; we only ever answer accept or decline, never "for the session" or
 * a policy amendment. Everything else (user-input prompts, dynamic tool
 * calls, attestation, unknown methods) is refused, and so is a ChatGPT token
 * refresh except in an externalTokens session.
 */

import { spawnEngine } from '@agent-rooms/engine';
import { TEAM_BOARD_SERVER, type ToolAction } from '@agent-rooms/protocol';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AdapterEvent, AgentAdapter, PermissionAnswer, PermissionHandler, TurnUsage } from '../adapter.js';
import type { ThreadTokenUsageUpdatedNotification } from './protocol/v2/ThreadTokenUsageUpdatedNotification.js';
import type { TokenUsageBreakdown } from './protocol/v2/TokenUsageBreakdown.js';
import { authenticate, refreshTokens, type CodexAuth } from './auth.js';
import { CODEX_ARGS, CODEX_PROFILE, codexEnv, codexSessionOverrides, codexThreadStart, prepareCodexHome, startLock, type BoardServerLaunch } from './launch.js';
import type { ChatgptAuthTokensRefreshParams } from './protocol/v2/ChatgptAuthTokensRefreshParams.js';
import type { ApplyPatchApprovalParams } from './protocol/ApplyPatchApprovalParams.js';
import type { ExecCommandApprovalParams } from './protocol/ExecCommandApprovalParams.js';
import type { ReviewDecision } from './protocol/ReviewDecision.js';
import type { ActivePermissionProfile } from './protocol/v2/ActivePermissionProfile.js';
import type { CommandExecutionRequestApprovalParams } from './protocol/v2/CommandExecutionRequestApprovalParams.js';
import type { CommandExecutionRequestApprovalResponse } from './protocol/v2/CommandExecutionRequestApprovalResponse.js';
import type { ConfigReadResponse } from './protocol/v2/ConfigReadResponse.js';
import type { FileChangeRequestApprovalParams } from './protocol/v2/FileChangeRequestApprovalParams.js';
import type { FileChangeRequestApprovalResponse } from './protocol/v2/FileChangeRequestApprovalResponse.js';
import type { McpServerElicitationRequestParams } from './protocol/v2/McpServerElicitationRequestParams.js';
import type { McpServerElicitationRequestResponse } from './protocol/v2/McpServerElicitationRequestResponse.js';
import type { PermissionsRequestApprovalParams } from './protocol/v2/PermissionsRequestApprovalParams.js';
import type { PermissionsRequestApprovalResponse } from './protocol/v2/PermissionsRequestApprovalResponse.js';
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse.js';
import type { ThreadItem } from './protocol/v2/ThreadItem.js';
import type { TurnStartParams } from './protocol/v2/TurnStartParams.js';
import { JsonRpcPeer, METHOD_NOT_FOUND, RpcError } from './rpc.js';

export interface CodexAdapterOptions {
  /** The agent's worktree (a real path). */
  cwd: string;
  /** The session's own temp folder, writable in the sandbox. */
  tempDir: string;
  /**
   * CODEX_HOME, owner-only: a fresh folder per session for apiKey and
   * externalTokens, the app's persistent one for subscription. Never ~/.codex.
   * Sandboxed commands can never read it.
   */
  home: string;
  /** How the session signs in (./auth.ts). */
  auth: CodexAuth;
  board: BoardServerLaunch;
  /** More folders sandboxed commands may not read, such as the daemon's data folder. */
  protectedPaths?: string[];
  /** Worktree-relative write entries from the agent's leases (leaseWriteEntries); the rest of the worktree is read-only. */
  leaseWrites?: string[];
  model?: string;
  instructions?: string;
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
}

type Approval = { tool: string; ref: string; actions: ToolAction[]; raw: unknown };

/** Thread items that are not tool calls. */
const NOT_TOOLS: ReadonlySet<string> = new Set(['agentMessage', 'reasoning', 'userMessage']);

export class CodexAdapter implements AgentAdapter {
  private proc: ChildProcess | undefined;
  private peer: JsonRpcPeer | undefined;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private handler: PermissionHandler | undefined;
  private readonly listeners = new Set<(e: AdapterEvent) => void>();
  private readonly queue: string[] = [];
  /** File changes seen in item/started, by item id: what a file-change approval would write. */
  private readonly fileChanges = new Map<string, string[]>();
  /** codex's latest thread token totals, and the totals when the last turn ended. */
  private usageTotal: TokenUsageBreakdown | undefined;
  private usageAtLastTurn: TokenUsageBreakdown | undefined;
  private busy = false;
  private interrupting = false;
  private refused: string | undefined;

  constructor(private readonly options: CodexAdapterOptions) {}

  onPermissionRequest(handler: PermissionHandler): void {
    this.handler = handler;
  }

  onEvent(listener: (e: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.proc) throw new Error('already started');
    // Starts on one home take turns (see startLock).
    await startLock(this.options.home, () => this.startUnlocked());
  }

  private async startUnlocked(): Promise<void> {
    const { cwd, tempDir, home } = this.options;
    prepareCodexHome(home, this.options.auth.mode);
    const args = [
      ...CODEX_ARGS,
      ...codexSessionOverrides({
        worktree: cwd,
        tempDir,
        home,
        ...(this.options.protectedPaths ? { protectedPaths: this.options.protectedPaths } : {}),
        ...(this.options.leaseWrites ? { leaseWrites: this.options.leaseWrites } : {}),
      }),
    ];
    const proc = spawnEngine(this.options.codexBin ?? 'codex', args, {
      cwd,
      env: codexEnv({ home, tempDir }, this.options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.proc = proc;
    const peer = new JsonRpcPeer(proc.stdout!, proc.stdin!);
    this.peer = peer;
    proc.stderr?.resume();
    proc.on('exit', (code) => {
      peer.close(new Error(`codex exited with ${code}`));
      this.emit({ type: 'exit', code });
    });
    peer.onRequest((method, params) => this.serverRequest(method, params));
    peer.on('notification', (method: string, params: unknown) => this.notification(method, params));

    try {
      await peer.request('initialize', { clientInfo: { name: 'agent-rooms', title: 'Agent Rooms', version: '0.0.0' }, capabilities: null });
      peer.notify('initialized');

      const authProblem = await authenticate(peer, this.options.auth);
      if (authProblem) {
        this.refuse(authProblem);
        throw new Error(authProblem);
      }

      const config = await peer.request<ConfigReadResponse>('config/read', { includeLayers: true, cwd });
      const project = (config.layers ?? []).find((l) => l.name.type === 'project' && l.disabledReason === null);
      if (project) this.refuse('codex loaded the project .codex config; the worktree must stay untrusted');

      const thread = await peer.request<ThreadStartResponse>(
        'thread/start',
        codexThreadStart({
          worktree: cwd,
          tempDir,
          board: this.options.board,
          ...(this.options.model ? { model: this.options.model } : {}),
          ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
        }),
      );
      this.checkThread(thread);
      this.threadId = thread.thread.id;
    } catch (err) {
      this.kill();
      throw this.refused ? new Error(this.refused) : err;
    }
    if (this.refused) {
      this.kill();
      throw new Error(this.refused);
    }
    this.emit({ type: 'ready' });
  }

  async send(text: string): Promise<void> {
    if (this.refused) throw new Error(this.refused);
    const peer = this.peer;
    if (!peer || !this.threadId) throw new Error('not started');
    this.busy = true;
    const params: TurnStartParams = {
      threadId: this.threadId,
      input: [{ type: 'text', text, text_elements: [] }],
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      // No sandboxPolicy: it would replace the permission profile (and its read denials).
    };
    try {
      const r = await peer.request<{ turn: { id: string } }>('turn/start', params);
      // A reply already in the pipe still arrives after a refusal killed the process.
      if (this.refused) throw new Error(this.refused);
      this.turnId = r.turn.id;
    } catch (err) {
      this.busy = false;
      // MCP servers report their start-up after thread/start returns, so a refusal can
      // end the process while a turn is starting: report why, not the exit it caused.
      throw this.refused ? new Error(this.refused) : err;
    }
  }

  inject(text: string): void {
    if (!this.busy && this.threadId) {
      void this.send(text).catch((err: unknown) => this.emit({ type: 'error', message: String(err) }));
    } else {
      this.queue.push(text);
    }
  }

  async interrupt(): Promise<void> {
    if (!this.busy || !this.peer || !this.threadId || !this.turnId) return;
    this.interrupting = true;
    await this.peer.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }

  async stop(): Promise<void> {
    this.queue.length = 0;
    this.kill();
  }

  // ─── Checks ──────────────────────────────────────────────────────────────

  private checkThread(t: ThreadStartResponse): void {
    const { cwd, tempDir } = this.options;
    const sandbox = t.sandbox;
    if (t.approvalPolicy !== 'on-request') this.refuse(`codex thread approval policy is ${JSON.stringify(t.approvalPolicy)}, not on-request`);
    if (t.approvalsReviewer !== 'user') this.refuse(`codex routes approvals to ${t.approvalsReviewer}, not to us`);
    // Sent by codex 0.165.0 (verified) but only in the experimental schema, so not in the generated stable type.
    const profile = (t as ThreadStartResponse & { activePermissionProfile?: ActivePermissionProfile | null }).activePermissionProfile;
    if (profile?.id !== CODEX_PROFILE || profile.extends !== ':read-only') {
      this.refuse(`codex is not running the ${CODEX_PROFILE} permission profile (got ${JSON.stringify(profile)})`);
    }
    if (sandbox.type !== 'workspaceWrite') this.refuse(`codex sandbox is ${sandbox.type}, not workspaceWrite`);
    else {
      if (sandbox.networkAccess) this.refuse('codex sandbox has network access');
      if (!sandbox.excludeSlashTmp) this.refuse('codex sandbox can write /tmp');
      // Writable: only the worktree (or lease folders and files inside it) and the session temp folder, compared by real path.
      const real = (p: string) => {
        try {
          return fs.realpathSync(p);
        } catch {
          return path.resolve(p);
        }
      };
      const [wt, tmp] = [real(cwd), real(tempDir)];
      const extra = sandbox.writableRoots.filter((r) => {
        const rr = real(r);
        return rr !== tmp && rr !== wt && !rr.startsWith(`${wt}${path.sep}`);
      });
      if (extra.length > 0) this.refuse(`codex sandbox can write outside the worktree and temp folder: ${extra.join(', ')}`);
    }
  }

  private refuse(reason: string): void {
    if (this.refused) return;
    this.refused = reason;
    this.queue.length = 0;
    this.emit({ type: 'error', message: reason });
    if (this.threadId) this.kill();
  }

  private kill(): void {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) return;
    try {
      if (proc.pid && process.platform !== 'win32') process.kill(-proc.pid, 'SIGTERM');
      else proc.kill('SIGTERM');
    } catch {
      proc.kill('SIGTERM');
    }
  }

  // ─── Notifications ───────────────────────────────────────────────────────

  private notification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'mcpServer/startupStatus/updated':
        if (p.name !== TEAM_BOARD_SERVER) this.refuse(`codex started an MCP server the daemon did not give it: ${String(p.name)}`);
        return;
      case 'item/agentMessage/delta':
        if (typeof p.delta === 'string') this.emit({ type: 'text', text: p.delta, ...(typeof p.itemId === 'string' ? { itemId: p.itemId } : {}) });
        return;
      case 'item/started': {
        const item = p.item as ThreadItem | undefined;
        if (item?.type === 'fileChange') this.fileChanges.set(item.id, item.changes.map((c) => c.path));
        // Messages and reasoning are not tool calls.
        if (item && 'type' in item && !NOT_TOOLS.has(item.type)) this.emit({ type: 'tool_use', tool: item.type, id: item.id });
        return;
      }
      case 'item/completed': {
        // The whole message: it replaces the streamed deltas, so nothing is shown twice.
        const item = p.item as ThreadItem | undefined;
        if (item?.type === 'agentMessage' && typeof item.text === 'string') {
          this.emit({ type: 'message', itemId: item.id, text: item.text, final: item.phase === 'final_answer' });
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        // Thread totals; a turn's usage is the change since the last turn ended.
        const total = (p as Partial<ThreadTokenUsageUpdatedNotification>).tokenUsage?.total;
        if (total && typeof total.inputTokens === 'number') this.usageTotal = total;
        return;
      }
      case 'turn/completed': {
        const turn = (p.turn ?? {}) as { status?: string };
        const interrupted = this.interrupting || turn.status === 'interrupted';
        this.interrupting = false;
        this.busy = false;
        this.turnId = undefined;
        const usage = codexTurnUsage(this.usageTotal, this.usageAtLastTurn);
        this.usageAtLastTurn = this.usageTotal;
        this.emit({
          type: 'turn_end',
          isError: turn.status === 'failed',
          interrupted,
          ...(usage ? { usage } : {}),
          ...(this.threadId ? { vendorSessionRef: this.threadId } : {}),
        });
        if (this.queue.length > 0) {
          const next = this.queue.splice(0).join('\n\n');
          void this.send(next).catch((err: unknown) => this.emit({ type: 'error', message: String(err) }));
        }
        return;
      }
      case 'error': {
        const e = (p.error ?? {}) as { message?: string };
        this.emit({ type: 'error', message: e.message ?? 'codex reported an error' });
        return;
      }
      default:
        return;
    }
  }

  // ─── Server requests ─────────────────────────────────────────────────────

  private async serverRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const p = params as CommandExecutionRequestApprovalParams;
        const actions: ToolAction[] = p.networkApprovalContext
          ? [{ kind: 'network', url: `${p.networkApprovalContext.protocol}://${p.networkApprovalContext.host}` }]
          : [p.command ? { kind: 'command', command: p.command, ...(p.cwd ? { cwd: p.cwd } : {}) } : { kind: 'other_tool', tool: 'codex command' }];
        const ok = await this.decide({ tool: method, ref: p.approvalId ?? p.itemId, actions, raw: p });
        return { decision: ok ? 'accept' : 'decline' } satisfies CommandExecutionRequestApprovalResponse;
      }
      case 'execCommandApproval': {
        const p = params as ExecCommandApprovalParams;
        const ok = await this.decide({ tool: method, ref: p.approvalId ?? p.callId, actions: [{ kind: 'command', command: p.command, cwd: p.cwd }], raw: p });
        return { decision: ok ? 'approved' : ({ denied: { rejection: 'denied by the Agent Rooms policy' } } satisfies ReviewDecision) };
      }
      case 'item/fileChange/requestApproval': {
        const p = params as FileChangeRequestApprovalParams;
        const paths = [...(this.fileChanges.get(p.itemId) ?? []), ...(p.grantRoot ? [p.grantRoot] : [])];
        const actions: ToolAction[] = paths.length > 0 ? paths.map((path) => ({ kind: 'file_write', path })) : [{ kind: 'other_tool', tool: 'codex file change' }];
        const ok = await this.decide({ tool: method, ref: p.itemId, actions, raw: p });
        return { decision: ok ? 'accept' : 'decline' } satisfies FileChangeRequestApprovalResponse;
      }
      case 'applyPatchApproval': {
        const p = params as ApplyPatchApprovalParams;
        const paths = [...Object.keys(p.fileChanges), ...(p.grantRoot ? [p.grantRoot] : [])];
        const actions: ToolAction[] = paths.length > 0 ? paths.map((path) => ({ kind: 'file_write', path })) : [{ kind: 'other_tool', tool: 'codex patch' }];
        const ok = await this.decide({ tool: method, ref: p.callId, actions, raw: p });
        return { decision: ok ? 'approved' : ({ denied: { rejection: 'denied by the Agent Rooms policy' } } satisfies ReviewDecision) };
      }
      case 'item/permissions/requestApproval': {
        const p = params as PermissionsRequestApprovalParams;
        const actions: ToolAction[] = [];
        // Blanket network for the turn, not one host: always asked about, never a room grant.
        if (p.permissions.network?.enabled) actions.push({ kind: 'other_tool', tool: 'codex: network access for this turn' });
        for (const w of p.permissions.fileSystem?.write ?? []) actions.push({ kind: 'file_write', path: w });
        for (const r of p.permissions.fileSystem?.read ?? []) actions.push({ kind: 'file_read', path: r });
        if (actions.length === 0) actions.push({ kind: 'other_tool', tool: 'codex permissions' });
        const ok = await this.decide({ tool: method, ref: p.itemId, actions, raw: p });
        // A grant lasts for this turn only; the policy engine keeps any room grant itself.
        return { permissions: ok ? (p.permissions as never) : {}, scope: 'turn' } satisfies PermissionsRequestApprovalResponse;
      }
      case 'mcpServer/elicitation/request': {
        const p = params as McpServerElicitationRequestParams;
        const meta = (p._meta ?? {}) as Record<string, unknown>;
        const toolName = String(meta.tool_name ?? meta.toolName ?? meta.tool ?? p.message ?? 'elicitation').slice(0, 128);
        const action: ToolAction = p.serverName === TEAM_BOARD_SERVER ? { kind: 'board', tool: toolName } : { kind: 'mcp', server: p.serverName, tool: toolName };
        const ok = await this.decide({ tool: method, ref: `${p.serverName}:${toolName}`, actions: [action], raw: p });
        return { action: ok ? 'accept' : 'decline', content: null, _meta: null } satisfies McpServerElicitationRequestResponse;
      }
      case 'account/chatgptAuthTokens/refresh': {
        // Only our own OAuth (externalTokens) has tokens to give; codex refreshes a subscription itself.
        const tokens = await refreshTokens(this.options.auth, params as ChatgptAuthTokensRefreshParams);
        if (!tokens) throw new RpcError(METHOD_NOT_FOUND, 'this session has no ChatGPT tokens to give');
        return tokens;
      }
      default:
        // item/tool/requestUserInput, item/tool/call, attestation/generate,
        // and anything newer: not ours to grant.
        throw new RpcError(METHOD_NOT_FOUND, `Agent Rooms does not handle ${method}`);
    }
  }

  /** All of a request's actions must be allowed; no handler, a throw or a hang is a deny. */
  private async decide(a: Approval): Promise<boolean> {
    if (!this.handler) return false;
    for (const action of a.actions) {
      let answer: PermissionAnswer;
      try {
        answer = await this.handler({ tool: a.tool, ref: a.ref.slice(0, 256), action, raw: a.raw });
      } catch {
        return false;
      }
      if (answer?.allow !== true) return false;
    }
    return true;
  }

  private emit(e: AdapterEvent): void {
    for (const l of this.listeners) l(e);
  }
}

/** One turn's tokens: the thread totals now minus at the last turn's end (codex reports totals). */
export function codexTurnUsage(now: TokenUsageBreakdown | undefined, before: TokenUsageBreakdown | undefined): TurnUsage | undefined {
  if (!now) return undefined;
  const d = (k: 'inputTokens' | 'outputTokens' | 'cachedInputTokens') => Math.max(0, (now[k] ?? 0) - (before?.[k] ?? 0));
  return { input: d('inputTokens'), output: d('outputTokens'), cachedInput: d('cachedInputTokens') };
}
