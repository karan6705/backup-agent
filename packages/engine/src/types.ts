/**
 * Shared types for claw-orchestrator
 */

// Re-export model types and functions from centralized registry
import type { ModelPricing, ProviderName, ModelDef } from './models.js';
import { getAliases } from './models.js';
export type { ModelPricing, ProviderName, ModelDef };
export {
  getModelPricing,
  overrideModelPricing,
  _resetPricingOverrides,
  getModelList,
  resolveAlias,
  resolveEngineAndModel,
  resolveProvider,
  getContextWindow,
  isGeminiModel,
  isClaudeModel,
  estimateTokens,
  lookupModelStrict,
  getAliases,
} from './models.js';

// Backward compat: MODEL_ALIASES as a static object
export const MODEL_ALIASES: Record<string, string> = getAliases();

// ─── Permission & Effort ─────────────────────────────────────────────────────

// Only the modes that keep every risky action behind our policy engine. The
// CLI also accepts `bypassPermissions` and `auto` (and `default` as a hidden
// alias of `manual`); docs/ARCHITECTURE.md rule 8 forbids the first two, so they are not
// representable here. `manual` is the CLI 2.1.200+ name for `default`.
export const PERMISSION_MODES = ['plan', 'manual', 'acceptEdits', 'dontAsk'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Runtime check for values that arrive as plain strings (stored specs, config files). */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

/** Where a permission request came from, in the engine's own terms. */
export type PermissionRequestKind = 'tool' | 'command' | 'file_change' | 'permissions';

/**
 * A request an engine raised to run something, handed to the policy engine.
 * `input` is the vendor's own payload, untrusted and unmodified.
 */
export interface PermissionRequest {
  engine: EngineType;
  /** The SessionManager name of the session that asked, when known. */
  session?: string;
  kind: PermissionRequestKind;
  /** Tool or method name as the engine reported it. */
  tool: string;
  input: unknown;
  cwd?: string;
  /** The engine's id for the request (tool_use_id, item id, ACP toolCallId). */
  vendorRef: string;
}

/**
 * How long an allow lasts, as the policy engine decided it. `room` is a
 * room-scoped grant from the approval matrix (e.g. package installs approved
 * once per room); the policy engine remembers it and answers matching
 * requests itself. Engines still reply allow-once to the vendor either way:
 * vendor "always" grants are never used (rule 8), and nothing in a
 * PermissionRequest lets an agent ask for a scope.
 */
export type PermissionScope = 'once' | 'room';

export type PermissionDecision = { outcome: 'allow'; scope: PermissionScope } | { outcome: 'deny'; reason?: string };

/**
 * The policy engine's entry point, called on every permission path. With no
 * broker configured, or when it throws, the engine denies (rule 4).
 */
export type PermissionBroker = (
  request: PermissionRequest,
) => Promise<{ outcome: 'allow'; scope?: PermissionScope } | { outcome: 'deny'; reason?: string }>;

/** Ask the broker, denying when there is none or it fails. */
export async function decidePermission(
  broker: PermissionBroker | undefined,
  request: PermissionRequest,
): Promise<PermissionDecision> {
  if (!broker) return { outcome: 'deny', reason: 'no policy engine configured' };
  try {
    const decision = await broker(request);
    if (decision?.outcome !== 'allow') return { outcome: 'deny', reason: decision?.reason };
    // Anything but an explicit room grant is once.
    return { outcome: 'allow', scope: decision.scope === 'room' ? 'room' : 'once' };
  } catch (err) {
    return { outcome: 'deny', reason: `policy engine failed: ${(err as Error).message}` };
  }
}

// Engines do not share one ladder, so a level is requested here and clamped by
// whichever wrapper receives it. Claude Code takes low|medium|high|xhigh|max,
// Codex adds `ultra` above `max`, Grok stops at `xhigh`, Antigravity at `high`,
// and OpenCode forwards the level to its provider without validating it. Each
// wrapper documents its own clamp; none of them silently drops the field.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

// ─── Engine ─────────────────────────────────────────────────────────────────

/**
 * Grok and OpenCode run as ACP agents (`engine: 'acp'` with a preset), not as
 * engines of their own: the one-shot wrappers could not relay permission requests.
 */
export const ENGINE_TYPES = ['claude', 'codex-app', 'acp'] as const;
export type EngineType = (typeof ENGINE_TYPES)[number];

/** Common execution binding shared by every directly configured agent. */
export interface AgentBinding {
  engine?: EngineType;
  model?: string;
  effort?: EffortLevel;
  /**
   * The agent an `acp` engine starts: a bundled preset id (`clawo engines`). Only
   * the id travels here — a stored workflow spec is written to disk, and an inline
   * config can carry an environment; `session_start` takes inline configs.
   */
  acpAgent?: string;
}

/**
 * The executables the built-in engines and ACP presets actually spawn. Not
 * derivable from ENGINE_TYPES: `codex-app` runs the `codex` binary, and `acp`
 * runs whichever agent its preset names.
 *
 * Kept as one list because orphan reaping matches a live process against it, and
 * a name missing from that match is a CLI that survives a crash forever: `grok`
 * was added as an engine without being added there.
 */
export const ENGINE_BINARY_NAMES = ['claude', 'codex', 'grok', 'opencode'] as const;

/**
 * Does this engine carry conversation across sends on its own? All three do:
 * claude keeps one subprocess alive, codex-app keeps a thread, and an ACP agent
 * keeps its session. The function stays so callers need not assume that.
 */
export function engineHasNativeConversation(
  engine: EngineType | undefined,
  customEngine?: CustomEngineConfig,
): boolean {
  void customEngine;
  switch (engine) {
    case 'claude':
    case 'codex-app':
    case 'acp':
      return true;
    default:
      return false;
  }
}

// ─── Custom Engine Config ───────────────────────────────────────────────────
//
// Allows users to plug in any coding agent CLI (internal or third-party)
// without writing engine-specific code. The config describes how to invoke
// the CLI binary and map its flags to OpenClaw session concepts.
//
// Two protocol modes:
//   persistent  — long-running subprocess with stream-json I/O over stdin/stdout
//                 (like Claude Code: start once, send messages as JSON lines)
//   one-shot    — spawn a new process per send(), message passed as CLI argument
//                 (like Gemini/Codex: each send is a fresh invocation)

export interface CustomEngineConfig {
  /** Display name for this engine (used in logs and session IDs) */
  name: string;

  /** Binary path or command name, e.g. 'my-agent' or '/usr/local/bin/my-agent' */
  bin: string;

  /**
   * Environment variable name that overrides `bin` at runtime.
   * e.g. 'MY_AGENT_BIN' → process.env.MY_AGENT_BIN takes precedence.
   */
  binEnv?: string;

  /**
   * true  = persistent subprocess (Claude Code style: start once, JSON I/O on stdin/stdout)
   * false = one-shot per send (Gemini/Codex style: spawn per message)
   * @default false
   */
  persistent?: boolean;

  /**
   * CLI flag mappings. Each key is an OpenClaw concept; the value is the CLI
   * flag string your agent expects. Omit any flag your CLI doesn't support.
   *
   * Example for a Claude Code-compatible CLI:
   * ```json
   * {
   *   "print": "-p",
   *   "outputFormat": "--output-format",
   *   "outputFormatValue": "stream-json",
   *   "inputFormat": "--input-format",
   *   "inputFormatValue": "stream-json",
   *   "skipPermissions": "-y",
   *   "permissionMode": "--permission-mode",
   *   "model": "--model",
   *   "systemPrompt": "--system-prompt",
   *   "appendSystemPrompt": "--append-system-prompt",
   *   "maxTurns": "--max-turns",
   *   "resume": "--resume",
   *   "verbose": "--verbose",
   *   "replayUserMessages": "--replay-user-messages",
   *   "includePartialMessages": "--include-partial-messages"
   * }
   * ```
   */
  args: {
    /** Flag for non-interactive / print mode, e.g. '-p' */
    print?: string;
    /** Flag for output format, e.g. '--output-format' */
    outputFormat?: string;
    /** Value for stream-json output format, e.g. 'stream-json' */
    outputFormatValue?: string;
    /** Flag for input format (persistent mode only), e.g. '--input-format' */
    inputFormat?: string;
    /** Value for stream-json input format, e.g. 'stream-json' */
    inputFormatValue?: string;
    /** Flag to skip all permissions, e.g. '-y' or '--dangerously-skip-permissions' */
    skipPermissions?: string;
    /** Flag for permission mode, e.g. '--permission-mode' */
    permissionMode?: string;
    /** Flag for model selection, e.g. '--model' */
    model?: string;
    /** Flag for system prompt override, e.g. '--system-prompt' */
    systemPrompt?: string;
    /** Flag for appending to system prompt, e.g. '--append-system-prompt' */
    appendSystemPrompt?: string;
    /** Flag for max agent turns, e.g. '--max-turns' */
    maxTurns?: string;
    /** Flag for resuming a session, e.g. '--resume' */
    resume?: string;
    /** Flag for verbose output, e.g. '--verbose' */
    verbose?: string;
    /** Flag for replaying user messages, e.g. '--replay-user-messages' (persistent only) */
    replayUserMessages?: string;
    /** Flag for including partial messages, e.g. '--include-partial-messages' (persistent only) */
    includePartialMessages?: string;
    /** Flag for effort level, e.g. '--effort' */
    effort?: string;
    /** Flag for workspace/cwd, e.g. '--workspace' (one-shot only; overrides cwd) */
    workspace?: string;
    /** Additional static arguments always appended to the CLI invocation */
    extra?: string[];
  };

  /**
   * Maps OpenClaw permission mode names to CLI-specific values.
   * e.g. { bypassPermissions: 'yolo', default: 'sandbox' }
   * If omitted, mode names are passed through as-is.
   */
  permissionModes?: Record<string, string>;

  /**
   * Pricing per 1M tokens for a model the registry cannot price: an unregistered
   * one, or none. Without it such a model is priced at the claude-sonnet-4-6 rate.
   */
  pricing?: { input: number; output: number; cached?: number };

  /** Context window size in tokens. @default 200000 */
  contextWindow?: number;

  /** Extra environment variables to set when spawning the CLI process */
  env?: Record<string, string>;

  /**
   * Regex patterns to sanitize from stderr output (e.g. API key patterns).
   * Applied as global replacements with '***'.
   */
  sanitizePatterns?: string[];
}

// ─── ACP Agent Config ───────────────────────────────────────────────────────
//
// An agent that speaks the Agent Client Protocol on stdio (`kimi acp`,
// `opencode acp`, a Claude Code ACP adapter, …). The protocol is the same for
// all of them, so the config only says how to start the process.

export interface AcpAgentConfig {
  /** Display name (logs, session ids). */
  name: string;
  /** Command name or path that serves ACP on stdio, e.g. 'kimi'. */
  command: string;
  /** Environment variable that overrides `command` at runtime, e.g. 'KIMI_BIN'. */
  commandEnv?: string;
  /** Arguments after the command, e.g. ['acp']. */
  args?: string[];
  /** Extra environment for the process. */
  env?: Record<string, string>;
  /** Context window in tokens, when the agent does not report one. */
  contextWindow?: number;
  /** Price per million tokens, used only when the agent reports no cost. */
  pricing?: { input: number; output: number; cached?: number };
  /**
   * The `authenticate` method id to call after `initialize`, e.g. `xai.api_key`.
   * Never chosen automatically: an agent may also offer a cached vendor login,
   * which only a subscription-mode feature flag may select (docs/ARCHITECTURE.md rule 1).
   */
  authMethod?: string;
}

/** A stdio MCP server handed to an ACP agent on `session/new` (ACP `McpServerStdio`). */
export interface AcpMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

// ─── Session Config ──────────────────────────────────────────────────────────

/**
 * One entry of Claude Code's `--agents` JSON, passed to the CLI verbatim.
 *
 * Only `prompt` is required. The CLI's schema for this object grows from
 * release to release — `tools`, `model`, `maxTurns`, `background`, `memory`,
 * `isolation` and `effort` already sit beside the two fields this type used to
 * name — so it stays open: a field the CLI adds reaches it without waiting for
 * a change here.
 */
export interface AgentDefinition {
  description?: string;
  prompt: string;
  /**
   * Run the subagent without the user, project and local CLAUDE.md files
   * (CLI 2.1.271+; managed policy still applies). Verified accepted by 2.1.271.
   */
  omitClaudeMd?: boolean;
  [field: string]: unknown;
}

export interface SessionConfig {
  name: string;
  cwd: string;
  engine?: EngineType;
  model?: string;
  permissionMode: PermissionMode;
  /** Called for every permission request the engine raises. Absent means deny. */
  permissionBroker?: PermissionBroker;
  /** MCP servers an ACP agent gets on `session/new`, `session/load` and `session/resume`. */
  acpMcpServers?: AcpMcpServerStdio[];
  // Tool control
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Claude Code's built-in tool set (`--tools`): names, `''` for none, or `'default'`. */
  tools?: string | string[];
  // Limits
  maxTurns?: number;
  maxBudgetUsd?: number;
  /**
   * Compact the conversation before a send once context use reaches this
   * percentage (1–99). Off when unset. For long-lived sessions, where every
   * call re-reads the whole context from cache and cost grows with its size.
   */
  autoCompactPercent?: number;
  // System prompts
  systemPrompt?: string;
  appendSystemPrompt?: string;
  // Agents
  agents?: Record<string, AgentDefinition>;
  agent?: string;
  // Session identity
  customSessionId?: string;
  sessionName?: string;
  claudeResumeId?: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  // Directories
  addDir?: string[];
  // Effort & model
  effort?: EffortLevel;
  modelOverrides?: Record<string, string>;
  resolvedModel?: string;
  // New CLI flags
  bare?: boolean;
  worktree?: string | boolean;
  fallbackModel?: string | string[];
  jsonSchema?: string;
  mcpConfig?: string | string[];
  /**
   * Claude Code only. Load MCP servers only from `mcpConfig`
   * (`--strict-mcp-config`). Without it the owner's claude.ai connectors
   * connect inside the session (verified against 2.1.301).
   */
  strictMcpConfig?: boolean;
  /**
   * Claude Code only. Which settings files load (`--setting-sources`); `[]`
   * loads none, so `settings` is the only source the session's files can
   * not override (verified against 2.1.301 for project and local settings).
   */
  settingSources?: Array<'user' | 'project' | 'local'>;
  /**
   * The child's complete environment. When set, nothing is inherited from
   * the daemon's own environment: no API key meant for another agent, no
   * variable that changes the CLI's behavior behind the caller's back.
   */
  env?: Record<string, string>;
  settings?: string;
  /**
   * Enable Claude Code "ultracode" / dynamic workflows for this session (Claude engine only).
   * Passed as the `ultracode: true` settings key, merged into --settings. When on, Claude
   * writes a JS orchestration script per substantive task and fans out to subagents.
   *
   * In this headless session a workflow runs in the background: the send resolves with the
   * launch reply. Its completion arrives later as a turn this session did not send, which no
   * send returns and `turnsSucceeded` does not count; its cost is counted.
   */
  ultracode?: boolean;
  /**
   * Do not save this session to disk.
   *
   * Two stores, one switch: the engine's own transcript (Claude Code gets
   * `--no-session-persistence`; other CLIs have no equivalent flag) AND this
   * orchestrator's session registry, which is what auto-resume reads. Setting
   * only the first left the session in `~/.openclaw/claude-sessions.json`, so a
   * later `session-start` under the same name silently reattached to the
   * conversation the caller had asked not to keep.
   */
  noSessionPersistence?: boolean;
  /**
   * Internal spelling of the registry half, for callers that create ephemeral
   * sessions programmatically (the openai-compat bridge, the ACP adapter) and
   * must not pass an engine flag that some CLI forks do not accept. Declared
   * here so the check does not have to read it through a cast.
   */
  skipPersistence?: boolean;
  betas?: string | string[];
  enableAgentTeams?: boolean;
  // CLI 2.1.111 features
  /**
   * Policy for peer messages arriving from other Claude Code sessions on this
   * machine (Claude engine). Delivered as a `crossSessionInbound` settings key.
   *
   * `accept` delivers straight into the session, `hold` parks the message until
   * a human approves it in that session's terminal, `refuse` rejects it.
   *
   * Worth setting explicitly for orchestrated sessions. With no value, the CLI
   * decides from the two sides' permission modes and holds when they differ —
   * and an orchestrated session runs `bypassPermissions` or `acceptEdits` while
   * a human's own terminal is usually prompting, so the default outcome for a
   * message between them is `hold`. A held message waits for someone to approve
   * it in a terminal nobody is watching, which for a headless session means it
   * simply expires.
   */
  crossSessionInbound?: 'accept' | 'hold' | 'refuse';
  /** Stream hook lifecycle events (PreToolUse/PostToolUse) */
  includeHookEvents?: boolean;
  /**
   * Forward subagent text and thinking into the stream-json output (CLI 2.1.211+).
   * Without it the parent stream goes quiet while a subagent works, so sessions that
   * fan out (ultracode, agent teams) surface no intermediate output.
   */
  forwardSubagentText?: boolean;
  /** Move cwd/env/git status from system prompt to user message for better prompt cache hits */
  excludeDynamicSystemPromptSections?: boolean;
  /** Enable debug output for specific categories (e.g. "api", "mcp") */
  debug?: string | string[];
  /** Write debug output to file instead of stderr */
  debugFile?: string;
  /** Enable 1-hour prompt cache TTL (vs default 5-min) */
  enablePromptCaching1H?: boolean;
  // CLI 2.1.121 features
  /** Fork subagent for non-interactive sessions (sets CLAUDE_CODE_FORK_SUBAGENT=1) */
  forkSubagent?: boolean;
  /** Enable Vertex AI tool search (sets ENABLE_TOOL_SEARCH=1) */
  enableToolSearch?: boolean;
  /** OpenTelemetry: include user prompts in logs (sets OTEL_LOG_USER_PROMPTS=1) */
  otelLogUserPrompts?: boolean;
  /** OpenTelemetry: include raw API request/response bodies in logs (sets OTEL_LOG_RAW_API_BODIES=1) — debug only */
  otelLogRawApiBodies?: boolean;
  // CLI 2.1.122 features
  /**
   * AWS Bedrock service tier (sets ANTHROPIC_BEDROCK_SERVICE_TIER → X-Amzn-Bedrock-Service-Tier header).
   * Only effective when routing through Bedrock. Values: 'default' | 'flex' | 'priority'.
   */
  bedrockServiceTier?: 'default' | 'flex' | 'priority';
  // ─── Sandbox policy ───────────────────────────────────────────────────
  /**
   * Sandbox policy. Codex supports both values; other built-in engines consume
   * `read-only` as their native plan/read-only mode when available. Codex's
   * `danger-full-access` is not representable (rule 8). Defaults to
   * 'workspace-write' for Codex.
   */
  sandboxMode?: 'read-only' | 'workspace-write';
  /**
   * Argv prefix the engine binary runs under, e.g. a sandbox wrapper:
   * `['/opt/task/sandbox.sh', 'task', '0 1']`. Set by the caller that owns the
   * session; never taken from an agent.
   */
  launcher?: string[];
  /**
   * Codex only. Named config profile from `~/.codex/config.toml`, passed as
   * `codex exec --profile <name>`. Bundles model + reasoning effort + approval +
   * permissions on the Codex side.
   */
  codexProfile?: string;
  /**
   * Codex only. Run without loading `$CODEX_HOME/config.toml`
   * (`codex exec --ignore-user-config`), so an orchestrated run is decided by
   * what the caller passed rather than by whatever the machine's own Codex
   * config happens to say. Notably `model = …` in that file changes which model
   * a session with no explicit model actually uses, while the ledger still
   * records this engine's default. Auth continues to resolve from CODEX_HOME.
   */
  ignoreUserConfig?: boolean;
  /**
   * Claude Code only. Restricted mode (`--restricted`): the CLI removes the
   * built-in tools that run commands or code — Bash, PowerShell, the REPL — plus
   * WebFetch unless `tools` names them, and ignores user, project and local
   * settings files.
   *
   * Deliberately separate from `sandboxMode: 'read-only'` rather than folded
   * into it. Read-only maps to plan mode, which holds on its own: measured
   * against 2.1.251, a plan-mode session refused a direct write, a shell write
   * and a delegated subagent write. What `--restricted` adds is that the shell
   * is not merely refused but absent — worth having on an untrusted prompt, and
   * not something to switch on behind a caller's back, because dropping their
   * settings files also drops their CLAUDE.md and hooks.
   */
  restricted?: boolean;
  /**
   * Custom engine configuration — required when engine is 'custom'.
   *
   * Either an inline config, or the id of a bundled community preset from
   * `configs/engines/`. The preset form exists so a third-party CLI can be
   * described once and shipped, rather than re-typed by every caller; see
   * `src/engine-presets.ts` for what a preset promises and what it does not.
   */
  customEngine?: CustomEngineConfig | string;
  /**
   * The agent to run — required when engine is 'acp'. An inline config, or the
   * id of a bundled preset from `configs/engines/` (the only form accepted over
   * HTTP, as for `customEngine`).
   */
  acpAgent?: AcpAgentConfig | string;
}

// ─── Session Stats ───────────────────────────────────────────────────────────

export interface SessionStats {
  /**
   * Turns that reached the engine, whatever their outcome — NOT sends, and not
   * successes.
   *
   * A turn that ran and then failed still counts here; a turn refused before the
   * engine saw it (spend cap, wrapper timeout) does not. On the one-shot engines
   * this is one per send. On `claude` and a persistent `custom` it counts `user`
   * events, and the CLI emits one per tool-result batch as well as the prompt echo,
   * so a send that used eight tools counts nine — measured against claude-code
   * stream-json, not inferred.
   */
  turns: number;
  /**
   * Turns the engine reported as successful — one per send, on every engine.
   *
   * The predicate is the engine's own terminal verdict, not the exit code: codex
   * fails a turn that emits `turn.failed` while exiting 0, gemini succeeds on exit
   * 53 (its turn limit is a completion), codex-app requires `status: 'completed'`
   * so an interrupted turn does not count.
   *
   * Because `turns` is not one-per-send everywhere, the difference between the two
   * is the failure count on the one-shot engines only. On `claude` and persistent
   * `custom`, compare `turnsSucceeded` against the number of sends instead.
   */
  turnsSucceeded: number;
  toolCalls: number;
  toolErrors: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
  isReady: boolean;
  startTime: string | null;
  lastActivity: string | null;
  /**
   * How full the context is (0-100). Two different readings, by engine:
   *
   * - every engine but persistent `custom`: the last turn's prompt over the window
   *   the engine reports it enforces (`claude`, `codex`, `codex-app`, `acp`), else
   *   the model's registry window (the agent preset's window for `acp`). It rises
   *   and falls with the conversation. For `claude` the prompt includes cached
   *   reads and cache writes. `getContextWindow()` falls back to 200,000 for a
   *   model that is not in the registry.
   * - persistent `custom`: cumulative `tokensIn + tokensOut` over the engine
   *   config's `contextWindow` (200,000 when unset), so it only grows and
   *   overcounts a conversation whose history is replayed each turn.
   *
   * Distinct in either case from `tokensIn`, which is total billed input tokens.
   */
  contextPercent: number;
  /** Total API retry attempts during this session */
  retries: number;
  /** Last API retry error category (e.g. "overloaded", "rate_limit") */
  lastRetryError?: string;
  /**
   * Turns the model refused and the CLI re-ran on another model (Claude's
   * `system/model_refusal_fallback`), and the most recent one. The run ledger
   * compares the count across a turn to mark the rows where it happened.
   */
  refusalFallbacks?: number;
  lastRefusalFallback?: { from: string; to: string; category?: string };
  /** Plugins that failed to load due to unmet dependencies (from system/init event, CLI 2.1.121+) */
  pluginErrors?: Array<{ plugin: string; reason: string }>;
  /** Codex thread ID captured from the most recent `thread.started` event (Codex 0.119+). Used by `codex_resume`. */
  codexThreadId?: string;
  /** Antigravity conversation ID harvested from the agy log file after the first turn. Reused via `--conversation` for multi-turn context. */
  agyConversationId?: string;
  /** Cursor chat ID captured from the stream's `session_id`. Reused via `--resume` for multi-turn context. */
  cursorChatId?: string;
  /** OpenCode session ID captured from the run's JSON output. Reused via `--session` for multi-turn context. */
  opencodeSessionId?: string;
  /** Grok Build session ID captured from the turn's JSON result. Reused via `--resume` for multi-turn context. */
  grokSessionId?: string;
  /** ACP session id from `session/new`; a later session loads it with `session/load` or `session/resume`. */
  acpSessionId?: string;
  /**
   * True when the most recent turn's token counts came from estimateTokens()
   * because the engine reported no usage. Cost derived from those counts is an
   * estimate; the run ledger and budget docs surface it as such.
   */
  tokensEstimated?: boolean;
}

// ─── Hook Config ─────────────────────────────────────────────────────────────

export interface HookConfig {
  onToolError?: string;
  onContextHigh?: string;
  onStop?: string;
  onTurnComplete?: string;
  onStopFailure?: string;
}

// ─── Send Options ────────────────────────────────────────────────────────────

export interface SendOptions {
  effort?: EffortLevel;
  plan?: boolean;
  autoResume?: boolean;
  timeout?: number;
  stream?: boolean;
  onChunk?: (chunk: string) => void;
  onEvent?: (event: StreamEvent) => void;
  /**
   * council id / fanout id / autoloop run id / workflow run id. Stamped onto the
   * run-ledger row so a multi-agent run can be reassembled from the ledger.
   */
  parentRunId?: string;
  /** Kernel node kind this turn belongs to (`agent`, `council`, `verifier`, …). */
  nodeKind?: string;
  /**
   * Caller-declared task class, for later grouping in the ledger. Never inferred
   * from the prompt — a guessed label would corrupt the comparison it exists to
   * enable.
   */
  taskKind?: string;
}

// ─── Stream Events ───────────────────────────────────────────────────────────

export interface StreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: {
    content?: Array<{ type: string; text?: string }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  result?: string;
  is_error?: boolean;
  num_turns?: number;
  total_cost_usd?: number;
  [key: string]: unknown;
}

// ─── Results ─────────────────────────────────────────────────────────────────

export interface SessionInfo {
  name: string;
  claudeSessionId?: string;
  created: string;
  cwd: string;
  model?: string;
  paused: boolean;
  stats: SessionStats;
  /** Cumulative USD spent by this session, as reported by the engine's cost model. */
  costUsd?: number;
  /** The session's spend cap, when one was configured via `maxBudgetUsd`. */
  budgetUsd?: number;
  /** True once `costUsd` reached `budgetUsd` — further turns are refused. */
  budgetExhausted?: boolean;
}

/** A tool call the engine refused to run during a turn. */
export interface PermissionDenial {
  toolName: string;
  toolUseId?: string;
  /** The arguments the model passed, as the engine reported them. */
  input?: unknown;
}

export interface SendResult {
  output: string;
  sessionId?: string;
  error?: string;
  events: StreamEvent[];
  /**
   * Tool calls the engine blocked during this turn. Present only when there was
   * at least one.
   *
   * Read this alongside `error`, not instead of it: a turn whose every tool call
   * was denied still ends `subtype: 'success'` with `is_error: false`, so it
   * counts in `turnsSucceeded` and sets no `error`. Measured against Claude Code
   * 2.1.269 with `--permission-prompts none` (what a session gets when no prompt
   * tool is configured): asked to write a file, the turn "succeeded", the Bash
   * call appeared here, and no file was written. A caller that treats a
   * successful turn as work done needs this field to know otherwise.
   */
  permissionDenials?: PermissionDenial[];
  /**
   * Images the engine generated during this turn, as files on this machine.
   * Present only when there was at least one. Codex is the engine that
   * generates them (its built-in image generation); the reply text may name
   * the same files, but this list is the one to read.
   */
  images?: GeneratedImage[];
  /**
   * Tokens and cost this send added to the session's running totals — `getStats()` accumulates
   * over the session, so it cannot say what one turn cost. Measured inside the per-session send
   * chain, so a send queued behind another is not charged for it.
   */
  usage?: { tokensIn: number; tokensOut: number; costUsd: number };
}

export interface GeneratedImage {
  /** Absolute path of the saved image. */
  path: string;
  /** The prompt the engine actually used, when it reports one. */
  revisedPrompt?: string;
}

export interface GrepMatch {
  time: string;
  type: string;
  content: string;
}

// ─── Session Send Types (used by ISession) ──────────────────────────────────

export interface SessionSendOptions {
  effort?: EffortLevel;
  plan?: boolean;
  waitForComplete?: boolean;
  timeout?: number;
  callbacks?: StreamCallbacks;
}

export interface StreamCallbacks {
  onText?: (text: string) => void;
  onToolUse?: (event: unknown) => void;
  onToolResult?: (event: unknown) => void;
}

export interface TurnResult {
  text: string;
  event: StreamEvent;
}

export interface CostBreakdown {
  model: string;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  pricing: { inputPer1M: number; outputPer1M: number; cachedPer1M: number | undefined };
  breakdown: { inputCost: number; cachedCost: number; outputCost: number };
  totalUsd: number;
}

// ─── ISession Interface ─────────────────────────────────────────────────────
//
// Engine-agnostic session interface. Every coding engine (Claude Code, Codex,
// Aider, …) implements this so SessionManager can orchestrate them uniformly.

export interface ISession {
  // ── Identity ────────────────────────────────────────────────────────────
  sessionId?: string;
  readonly pid?: number;

  // ── State ───────────────────────────────────────────────────────────────
  readonly isReady: boolean;
  readonly isPaused: boolean;
  readonly isBusy: boolean;

  // ── Lifecycle ───────────────────────────────────────────────────────────
  /** Initialise the engine subprocess. Engine-specific; config passed via constructor. */
  start(): Promise<this>;
  stop(): void;
  pause(): void;
  resume(): void;

  // ── Communication ───────────────────────────────────────────────────────
  send(
    message: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }>;

  // ── Observability ───────────────────────────────────────────────────────
  getStats(): SessionStats & { sessionId?: string; uptime: number };
  getHistory(limit?: number): Array<{ time: string; type: string; event: unknown }>;
  getCost(): CostBreakdown;

  // ── Context Management ──────────────────────────────────────────────────
  compact(summary?: string): Promise<TurnResult | { requestId: number; sent: boolean }>;
  getEffort(): EffortLevel;
  setEffort(level: EffortLevel): void;

  // ── Model ───────────────────────────────────────────────────────────────
  resolveModel(alias: string): string;

  // ── EventEmitter ────────────────────────────────────────────────────────
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  emit(event: string, ...args: unknown[]): boolean;
  removeListener(event: string, listener: (...args: unknown[]) => void): this;
}

// ─── Plugin Config ───────────────────────────────────────────────────────────

export interface PluginConfig {
  claudeBin: string;
  defaultModel?: string;
  defaultPermissionMode: PermissionMode;
  defaultEffort: EffortLevel;
  maxConcurrentSessions: number;
  sessionTtlMinutes: number;
  /** Override or extend model pricing at runtime without a new release. */
  pricingOverrides?: Record<string, Partial<ModelPricing>>;
}
