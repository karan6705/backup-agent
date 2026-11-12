# Phase 0 summary

Phase 0 (the CLI-only spike) is done: tasks 1 to 10 from CLAUDE.md, built on
branch `phase-0` and tagged `v0.0.1`. This page says what exists, what was
checked against the real vendor CLIs, what is still open, and what Phase 1
needs first.

## What is built

- **Monorepo**: pnpm workspaces, Turborepo, strict TypeScript, Vitest, CI on
  Node 22 and 24.
- **`packages/engine`**: the forked Claw Orchestrator core (MIT notice kept),
  trimmed to what we use.
- **`packages/protocol`**: zod schemas for the 10 event types, with `origin`
  and `causal_chain`; the lease glob grammar; typed tool actions.
- **`packages/daemon`**:
  - SQLite event store: append-only, hash-chained, scrubbed before writing;
    projections rebuildable from the log.
  - Policy engine: default deny, YAML rules, the approval matrix, typed
    confirmation for dangerous actions, 15-minute expiry, CLI approval cards
    with the causal chain.
  - Worktrees (daemon-made branch names, `execFile` only), leases, the Team
    Board service, the keychain, feature flags, `codex-login` and
    `agent-login`.
  - The end-to-end demo (`pnpm --filter @agent-rooms/daemon demo`).
- **`packages/adapters`**: one interface, three adapters.
  - Claude: stream-json, PreToolUse hook to the daemon, Claude's own sandbox.
  - Codex: app-server JSON-RPC typed from its own schema, our permission
    profile, ChatGPT subscription or API key.
  - ACP: grok, OpenCode, Gemini CLI and Antigravity (agy), each run
    unmodified under our Seatbelt profile.
- **`packages/team-board-mcp`**: the board MCP server and shim, bound
  identities, untrusted envelopes.
- **`tools/compat-sweep`**: the compatibility sweep and matrix, run nightly
  by `.github/workflows/compat-nightly.yml` once the repo has a remote.

Every agent: an app-owned config home (never the owner's), only the Team
Board as MCP server, every permission request through the policy engine
(never "always allow"), its own worktree as the only writable project
folder, the data folder and every other worktree denied, and a version gate
at launch (release builds refuse versions we have not verified).

## Verified live, against the real CLIs

| Check | Agents |
|---|---|
| Launch settings, auth, project-config overrides (compat matrix) | claude 2.1.321, codex 0.165.0, grok 1.0.70, opencode 1.19.5, gemini 0.68.0, agy 1.5.6 |
| Start-up with only the Team Board, nothing planted in a hostile worktree runs | all six |
| API traffic cannot be redirected by a worktree `.env`, project config or the daemon's environment | all six |
| Sandbox: no writes outside the worktree, credential and data folders unreadable, a room created later unreadable | claude, codex, and the ACP agents (Seatbelt) |
| Phase 0 exit: Claude and Codex exchange board messages, one package install approved end to end, no credential in events, logs or files | claude + codex (subscription) |
| End-to-end demo | see below |
| Full git history secret scan (gitleaks 8.28.0) | clean; five reviewed test fixtures in `.gitleaksignore` |

**Demo run (2026-11-12):** run once with Gemini as the tester on the owner's
Google login, plus Claude and Codex on the owner's plans. It stopped at
start-up, before any agent took a turn (no plan usage): Google refused the
signed-in Gemini CLI session with "This client is no longer supported for
Gemini Code Assist for individuals ... migrate to the Antigravity suite".
Gemini subscription mode is now off in every build. The demo's orchestration
is covered by `demo.test.ts` (stand-in agents through the real board, policy
engine and approval card); a real run needs a tester with an API key (a
Google key for Gemini or agy, an xAI key for grok, or an OpenAI key for
OpenCode) or a grok login.

## Open items (details in docs/TODO.md)

- **Windows**: named-pipe permissions are a blocker for any Windows build.
- **Our agent sandbox is macOS only**: ACP agents are refused elsewhere.
- **Egress allowlist proxy** (Phase 1): each agent should reach only its
  vendor's API hosts. Today network is open inside the sandboxes, and the
  redirect guards rely on each vendor's current behavior.
- **agy**: refused when a repo has `.agents/` (common in real repos), and its
  web tools have no switch we found.
- **Model turns not yet seen** for grok, OpenCode, Gemini and agy (no key or
  working login yet), so their permission-request shapes are unverified, and
  so is the real end-to-end demo.
- **Gemini subscription is off**: Google no longer serves Gemini CLI on
  personal logins. Gemini and agy run on a Google API key.
- **Merge queue** must call `mergeFlags()`; **lease renewal** waits for the
  dispatcher; **remote feature flags** replace the local ones.
- **Nightly job**: no model turns in CI yet (needs a CI keychain); agy has
  no documented installer to pin.
- **Codex**: our own ChatGPT OAuth (`externalTokens`) waits for OpenAI's
  approval.

## What Phase 1 needs first

1. **The Electron app shell and the daemon as a utility process**, with typed
   IPC, so rooms run with the window closed.
2. **The planner and plan gate**: `propose_plan` rendered as a board the
   owner edits and approves; nothing runs before approval.
3. **The dispatcher and merge queue**: worktrees, leases (with renewal) and
   sessions from the approved plan; serial rebase, acceptance checks
   (agents cannot edit them), `mergeFlags()`, diff review, human approval.
4. **The egress allowlist proxy**, before any agent runs unattended.
5. **Mobile read-only plus approvals over the relay**, with device pairing
   and signed approvals.
