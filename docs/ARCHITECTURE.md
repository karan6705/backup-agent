# Agent Rooms (working name)

A desktop and mobile app where a user connects their own AI coding agents (Claude Code, OpenAI Codex, xAI Grok Build, and any ACP-compatible agent) into one unified chat room per project. The agents plan, split work, message each other, and build together, while the human approves every risky step from desktop or phone. Later, users can connect their agents with friends' agents through Instagram-style connect requests.

This document is the source of truth for architecture and rules. Read it fully before planning or writing code.

## Product in one paragraph

The user types in one chat: "Build a todo app with login. Claude plans and does the frontend, Codex does the backend, Grok writes tests." The planner agent proposes a structured plan, the user approves it, each agent works in its own git worktree with a file lease, agents talk through a shared Team Board, an integrator merges branches only after tests pass and the human approves, and the user can watch and approve everything from their phone.

## Non-negotiable rules

1. **Never touch vendor subscription credentials.** Subscription mode means spawning the user's own unmodified vendor CLI and letting it run its own login (`claude` then `/login`, `codex login`, `grok login --device-auth`). Our code never reads, stores, copies, proxies, or forwards those tokens.
2. **Never modify or bundle vendor binaries.** We spawn the user-installed `claude`, `codex`, `grok`, `opencode` CLIs. Do not use "Claude Code" in our product name.
3. **API keys** live only in the OS keychain (Electron `safeStorage` or keytar) and are passed as env vars to that one agent's child process. Never logged, never sent to our cloud.
4. **Default deny.** Every tool call, shell command, network call, file write outside the lease, merge, push, and secret access goes through our policy engine. Unknown means ask. Expired approval means deny.
5. **The coordinator is deterministic TypeScript code, not an LLM.** Only the planner step uses an LLM. No agent ever decides a merge, reassigns work, or approves its own actions.
6. **All agent-authored and remote text is untrusted data.** Wrap it in labeled envelopes. Never parse agent text into actions. Only typed MCP tool calls count as actions.
7. **No shell strings, ever.** Use `execFile` / `spawn` with argument arrays. The daemon generates all branch names (`room/<uuid>/<agent>/<task>`, the integrator's `room/<uuid>/integrator/<task>` (so no room agent may be called `integrator`), and each room's `room/<uuid>/integration`, made with `git branch` at a fixed commit, never by checking anything out in the owner's repo). The owner's own branches change only through Apply to my branch, behind its own card; the daemon never runs `git push` (refused in `worktrees/git.ts`). Reject control characters, non-ASCII spaces (for example U+3000), `;`, `|`, `$`, backticks in anything that reaches git or a shell. Reference case: the 2026 Codex branch-name command injection.
8. **Never use bypass modes.** No Claude `bypassPermissions` or `auto`, no Codex `danger-full-access`, no auto-review approvals.
9. **Scrub secrets** (gitleaks-style patterns plus entropy check) from every message, log line, and relay payload before it is written or sent.
10. **Keep license notices.** Forked MIT and Apache-2.0 code keeps its LICENSE and copyright notices. Do not copy code from Superset (Elastic License), forge-orchestrator (FSL), Conductor, or MAO.

## Vendor auth status (October 2026, re-check before launch)

- **Claude Code:** subscription mode allowed only through the unmodified `claude` CLI with the user's own login. API key mode allowed. Do not use the Claude Agent SDK with subscription auth.
- **Codex:** API key mode, plus subscription mode as a core feature: codex runs its own ChatGPT sign-in through app-server (browser or device code) and keeps and refreshes the login in one persistent app-owned `CODEX_HOME` (`~/.agent-rooms/codex-home`, 0700, never `~/.codex`) whose `config.toml` we rewrite on every launch and that every sandbox denies. We never read, copy or log its tokens. A paid app needs OpenAI's Sign in with ChatGPT approval, so the flag is on for development and off by default in release builds ("Pending OpenAI approval."). If approved, a third auth path (`externalTokens`, already in `adapters/src/codex/auth.ts`) has our app run the OAuth with our own client ID and pass the tokens to `codex app-server`.
- **Grok Build:** API key mode (`XAI_API_KEY`, ACP auth method `xai.api_key`, not advertised but accepted) by default. Subscription mode via grok's own `grok login` into the app-owned `~/.agent-rooms/grok-home` (`GROK_HOME`), behind a feature flag (development only) until xAI confirms commercial use in writing.
- **Gemini CLI:** API key mode (`GEMINI_API_KEY`) only. Subscription mode is off in every build: on 2026-11-12 Google refused the owner's fresh Gemini CLI sign-in at authenticate ("This client is no longer supported for Gemini Code Assist for individuals ... migrate to the Antigravity suite"), checked with no prompt through Gemini's own ACP. `agent-login` checks every login with the vendor itself (authenticate plus a session, no prompt), never by finding credential files.
- **Antigravity CLI (`agy`, Google's replacement for Gemini CLI, the main Google agent):** API key mode only. Its Google sign-in lives in the shared macOS Keychain, so it cannot be an app-owned login; no subscription mode until that changes.
- **OpenCode:** API key mode only, for the provider the owner picks (it is a harness, not a vendor plan).

Every vendor subscription mode sits behind a remote feature flag so it can be turned off overnight if a policy changes. Until the remote flag service exists, `packages/daemon/src/features.ts` holds per-vendor local flags (claude, codex, grok, gemini): on for development, and in a release build (`AR_BUILD=release`) only Claude; gemini is off in every build.

## Architecture

```
[Mobile: Expo]            [Friend's desktop]
     |  E2E ciphertext          |
     v                          v
+----------------- Cloud (closed) -----------------+
| Relay: Cloudflare Durable Objects (ciphertext)   |
| API: Hono on Workers (accounts, graph, billing)  |
| Supabase Postgres | Expo push | Stripe/RevenueCat|
+--------------------------------------------------+
     ^  E2E ciphertext only
+---------------- User's machine ------------------+
| Electron app (React UI)                          |
|   | typed IPC, contextIsolation on               |
| Room daemon (Node 22, TypeScript)                |
|   Coordinator (event-sourced, human gates)       |
|   Policy engine (default deny, budgets)          |
|   Team Board MCP server                          |
|   Adapters: claude, codex, acp (grok, opencode)  |
|   Worktrees, lease table, merge queue, verifier  |
|   SQLite WAL event log + projections             |
|   Keychain                                       |
|   spawns unmodified vendor CLIs, one worktree each|
+--------------------------------------------------+
```

### Coordinator flow

1. **Planner (LLM):** the user's chosen agent runs in read-only plan mode and must call `propose_plan` with JSON: tasks, owner agent, allowed file globs, dependencies, acceptance checks.
2. **Gate 1, plan approval (human):** plan renders as a board. User edits or approves. Nothing runs before approval.
3. **Dispatcher (code):** creates worktrees and branches, grants file leases, starts agent sessions with scoped prompts, routes Team Board messages, enforces budgets.
4. **Integrator (code):** serial merge queue per room (`coordinator/integrator.ts`). Merge the task branch onto the integration branch in the integrator's own worktree (a normal merge commit, vendor state left out), install the project's dependencies from its lockfile through the installer (scripts off, registry only, cached per lockfile; a typed card before install scripts run), run the acceptance contract from the approved plan in a no-network sandbox with test files, the helpers they import and test scripts from before the task (agents cannot weaken the tests that judge them), show every file's diff, the merge flags and out-of-lease changes, and move the integration branch only after human approval, to exactly the reviewed commit. Apply to my branch (fast-forward or a normal merge commit, clean folder only, never forced, with Undo while nothing is on top) is a separate step with its own card. Push or deploy is a separate gate; in Stage A the daemon never pushes.

Pattern borrowed from LangGraph (interrupt, checkpoint, resume by thread ID) but implemented on our own event log. Do not add LangGraph or LangChain to the core. Vercel AI SDK is used only for chat-only model members (any provider via user API key).

### Adapters (one interface)

`start`, `send`, `inject`, `interrupt`, `onEvent`, `onPermissionRequest`, `stop`.

- **Claude:** spawn `claude -p --output-format stream-json --input-format stream-json` with `--permission-mode` (`plan` for planning, `default` or `acceptEdits` for work, `dontAsk` with empty allowlist for chat-only turns from remote users). Register a `PreToolUse` hook that calls the daemon's local endpoint and returns allow, deny, or ask. Add deny rules for credential paths and pipe-to-shell.
- **Codex:** `codex app-server` over stdio JSON-RPC, typed from the binary's own `generate-ts` output. A `CODEX_HOME` that is never `~/.codex` (fresh per session for API keys, the persistent app-owned one for subscription), with a config we rewrite every launch and per-session paths passed as `-c` inline tables, the worktree marked untrusted, an ephemeral credential store for API keys (sent over the protocol, never in the environment or on disk), and an `agent-rooms` permission profile: read-only base, writes only in the agent's write-lease paths inside the worktree (exact files and folders; codex takes no globs, so a narrower glob is widened to its folder and the daemon's post-turn lease check flags anything outside the lease) and the session temp folder, credential reads denied, network off. `approvalPolicy: on-request` with approvals routed to us (never auto review), answered by our policy engine.
- **ACP agents (Grok, OpenCode, Gemini CLI, Antigravity `agy`):** `@agentclientprotocol/sdk` client, pinned to ACP v1 (`packages/adapters/src/acp`). Launch: `grok agent --no-leader stdio` (1.0.70 has no `--no-auto-update`; `GROK_DISABLE_AUTOUPDATER=1`), `opencode acp`, `gemini --acp --allowed-mcp-server-names team-board` (its settings go in the user settings file inside our `GEMINI_CLI_HOME`, `.gemini/settings.json`, because Gemini 0.68.0 does not apply a system settings file named by `GEMINI_CLI_SYSTEM_SETTINGS_PATH`; its web tools are denied by a user-tier policy file, `.gemini/policies/agent-rooms.toml`, not the deprecated `tools.exclude`), `agy acp --gemini-dir <home>`. Each binary is checked before launch (real path, vendor code signature or npm package, version). Every agent runs unmodified under our Seatbelt profile (credential folders, other vendors' homes, the data folder and the whole worktrees folder denied, then only its own worktree allowed back; writes only to the worktree, session temp and its own home; network stays on, so it does not count as a confined sandbox). Vendor config homes are app-owned and rewritten each launch; project config that could add MCP servers, hooks or permissions is switched off by the vendor's own setting or the launch is refused (`.gemini/` for Gemini, `.agents/` for agy). Every `session/request_permission` goes to the policy engine and is answered allow_once or reject, never allow_always. No fs or terminal capabilities are advertised.

### Team Board MCP server

Registered into every agent session. Tools:

- `post_message(to, body)`
- `read_inbox()`
- `list_tasks()`
- `claim_task(id)`
- `request_lease(globs, mode)` / `release_lease(id)`
- `handoff(task, to, note)`
- `ask_human(question, options)`
- `report_done(task, summary)`
- `request_install(manager, name, version)`: asks the daemon to install a package (npm only for now). Agents never run package managers themselves; the daemon builds the command from these fields, shows one approval card (exact package, version, registry, install scripts, package.json script changes) and runs npm with `--ignore-scripts` in its installer sandbox (writes only that worktree, network only to the registry through its egress proxy). Install scripts need a separate typed confirmation.
- `route_reply(agents, reason)`: the room's planner, only when the daemon asks it to route an owner message, picks which agents answer (in order). The coordinator checks every name is in the room; it starts read-only chat turns only.
- `propose_plan(plan)` (planner only)

Every call becomes an event. `read_inbox` returns other agents' text wrapped as `<untrusted_message from="codex" ...>`.

**Message injection:** queue messages during a turn and deliver at the next turn boundary. Claude: write a user turn into stream-json stdin. Codex: new `turn/start` on the same thread. ACP: `session/prompt` after the current turn ends. Only urgent human messages interrupt.

### Storage

SQLite (better-sqlite3 + Drizzle), WAL mode. Append-only `events` table, hash-chained for tamper evidence. Projections must be fully rebuildable from events after a crash. Vendor transcripts stay in each vendor's own session store; we keep references and summaries.

Event types (10): `message`, `plan`, `task`, `lease`, `worktree`, `repo` (the git config pin for a room's repository), `tool_request`, `decision`, `approval`, `agent`. Projection tables (7): `tasks`, `messages`, `leases`, `worktrees`, `approvals`, `agents`, `budgets`. When the database schema version changes, the daemon drops the projection tables and rebuilds them from events.

Every event has `origin` (`owner`, `own_agent`, `remote_user`, `remote_agent`) and `causal_chain` (ids of events that led to it). The policy engine raises the gate level for any action whose chain contains a remote origin.

### Lease globs

Plans, leases and diff policies use one small glob grammar (`packages/protocol/src/globs.ts`), so overlap has an exact answer:

- Relative, `/`-separated segments. No empty, `.` or `..` segment, no leading `/`.
- A segment is `**` (any number of whole segments, including none), or literal characters `[A-Za-z0-9._@+-]` mixed with `*` (any run inside the segment), `?` (one character) and `{a,b}` alternatives (not nested, no `/` inside, at most 64 expansions).
- Refused: character classes, `!` negation, extglobs, escapes, spaces, non-ASCII.
- Two leases conflict when their globs overlap, at least one is a write lease, and they belong to different holders (agent plus task). Overlap ignores letter case and lets wildcards reach dotfiles, so it errs toward a conflict.
- Dotfile rule: when checking whether a lease covers a path, a wildcard never matches a leading dot. `src/**` does not cover `src/.env`; the glob must name the dot (`src/.env`, `.*`). Letters compare exactly.
- Leases expire (default 30 minutes, maximum 4 hours). Only the coordinator grants or renews a lease, and a renewal stays within the 4 hour maximum.

## Approval matrix (default deny)

| Action | Own room | Collab (friend) | Delegate (friend-initiated) |
|---|---|---|---|
| Plan execution | Ask once per plan | Ask | Ask |
| File write inside own lease | Auto | Auto | Ask per task |
| File write outside lease | Ask | Deny | Deny |
| Read-only shell allowlist (ls, git status, test runner) | Auto | Auto | Ask |
| Other shell | Ask | Ask | Ask |
| Package install / network egress | Ask (room-scoped grant) | Ask per call | Ask per call |
| Pipe to shell, sudo, rm -rf outside worktree, credential files | Deny unless typed confirm | Deny | Deny |
| Secrets (.env, keychain, env vars) | Ask | Deny | Deny |
| Merge to integration branch | Ask | Ask (both owners) | Ask |
| git push, deploy, PR | Ask | Ask | Deny |
| Anything caused by a remote user's message | Ask | Ask | Ask |

Every approval card shows: the command or action, cwd, which agent asked, and the full causal chain of messages that led to it. Mobile approvals require biometric confirm and are signed with the device key. Approvals expire after 15 minutes and default to deny.

## Tech stack

- TypeScript strict, Node 22 LTS, pnpm workspaces + Turborepo, Vitest, changesets
- Desktop: Electron, electron-vite, electron-builder + electron-updater, React 19, Tailwind, shadcn/ui, TanStack Query, Zustand, xterm.js + node-pty, Monaco diff editor
- Daemon runs as a separate Node process (Electron `utilityProcess`) so rooms keep running with the window closed
- Local DB: better-sqlite3 + Drizzle
- Protocols: `@agentclientprotocol/sdk` (ACP v1), `@modelcontextprotocol/sdk`, Codex app-server JSON-RPC (generate types from its schema), Claude stream-json
- Mobile (Phase 1 later half): Expo, Expo Router, react-native-libsodium, expo-local-authentication, expo-notifications, expo-secure-store
- Crypto: libsodium (sodium-native on desktop), X25519 + XChaCha20-Poly1305, Ed25519 signatures, `crypto_kx` for device pairing via QR
- Cloud (Phase 1 later half): Hono on Cloudflare Workers, Durable Objects relay, Supabase Postgres and Auth (Apple, Google, GitHub), Expo push with contentless payloads, Stripe and RevenueCat
- Observability: OpenTelemetry, Sentry with scrubbing. No room content leaves the device without explicit opt-in.

## Monorepo layout

```
/apps
  /desktop          Electron main + renderer        closed
  /mobile           Expo                            closed
  /cloud-api        Hono Workers + Supabase         closed
  /relay            Durable Objects                 closed
/packages
  /daemon           coordinator, policy, storage    closed
  /engine           forked Claw Orchestrator core   MIT
  /adapters         claude, codex, acp              MIT
  /team-board-mcp   MCP server + schema             MIT
  /protocol         event types, zod schemas        MIT
  /crypto           libsodium wrappers              closed
  /ui               shared React components         closed
/tools
  /compat-sweep     nightly CLI compatibility test  MIT
```

## Code we reuse

- **Claw Orchestrator** (github.com/Enderfga/claw-orchestrator, MIT): fork into `/packages/engine`. Keep `SessionManager`, engine wrappers (claude, codex, grok, opencode, acp), workflow kernel (`human_gate`, `verifier`, checkpointing), verification plane, run ledger and spend caps, `scripts/sweep.ts`. Remove the OpenClaw plugin, Ultraapp/forge, dashboard, OpenAI-compatible proxy, and the server-token HTTP API. Add our policy engine hook into every permission path.
- **Happy** (github.com/slopus/happy, MIT): study and reimplement its encrypted sync, key exchange, QR device pairing, and permission push UX. Do not fork the whole app. It is a direct competitor.
- **agent-talk** (github.com/xhluca/agent-talk): design reference only for cross-user identity (keypair fingerprint) and relay that deletes on delivery. Do not depend on its crypto (not audited). Verify its LICENSE before copying anything.
- **Vibe Kanban** (BloopAI/vibe-kanban, Apache-2.0, Rust): ideas only for worktree lifecycle, process-group reaping, diff review UX.

## Roadmap

- **Phase 0, spike (weeks 1 to 2):** CLI-only daemon. Three adapters, Team Board MCP, one approval loop. Exit: Claude and Codex (API key) exchange a message through the board and one approval works end to end.
- **Phase 1, MVP personal room (weeks 3 to 8):** Electron app, plan gate, worktrees, leases, merge queue with verification, event log, keychain, Claude subscription mode, Codex and Grok API key mode, mobile read-only plus approvals over the relay.
- **Phase 2, social (months 3 to 4):** accounts, profiles, connect requests, Chat trust level (text only, tools disabled), E2E cross-user rooms, block and report, rate limits, Pro billing. External security review before this ships.
- **Phase 3, shared rooms (months 4 to 6):** Collab and Delegate trust levels, dual-owner merges, container sandbox option, Team plan.
- **Phase 4, cloud runners (month 7+):** Firecracker or gVisor sandboxes, Restate or Temporal for server-side rooms.

## Phase 0 task list

1. Monorepo scaffold (pnpm, Turborepo, TS strict, Vitest, changesets). Fork Claw into `/packages/engine` with its MIT notice. Run its tests.
2. `/packages/protocol`: zod schemas for events (`message`, `task`, `lease`, `approval`, `tool_request`, `decision`, `plan`) with `origin` and `causal_chain`.
3. SQLite event store: append, hash chain, projections, rebuild-from-log test.
4. Claude adapter: stream-json in and out, PreToolUse hook to daemon endpoint, runs in a temp git worktree.
5. Codex adapter: app-server JSON-RPC, approval request handling, API key auth.
6. ACP adapter for Grok and OpenCode: `requestPermission`, `sessionUpdate`.
7. Team Board MCP server with the tools above, registered into all three agents, untrusted envelopes on inbox.
8. Policy engine v0: YAML rules, default deny, typed confirm for dangerous patterns, CLI approval prompt.
9. Worktree manager: daemon-generated branch names, `execFile`-only git, lease table, unit test that rejects branch names containing U+3000 or `;`.
10. End-to-end demo script: Claude writes a README section, Codex writes a function, Grok writes its test, Codex messages Claude, one package-install approval. Nightly compatibility job in GitHub Actions.

## How to work in this repo

- Plan before coding. For each phase, propose the plan, list files to create or change, and wait for approval.
- Small, testable steps. Every package has unit tests. Security rules above get explicit tests.
- When a vendor CLI flag, protocol field, or SDK API is uncertain, check the installed CLI's `--help`, the official docs, or the package types. Do not guess. If still unclear, ask.
- Pin exact versions of vendor CLIs and SDKs in the compatibility matrix.
- No em dashes in user-facing copy. Plain, simple language in UI text.
