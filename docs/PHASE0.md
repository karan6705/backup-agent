# Phase 0 summary

Phase 0 (the CLI-only spike) is done: tasks 1 to 10 from ARCHITECTURE.md, built on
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
  - Package installs run by the daemon: agents ask with the board's
    `request_install` (their own npm commands are refused); one card shows
    the exact package, version, registry, install scripts and package.json
    script changes; npm runs with `--ignore-scripts` (scripts need a typed
    confirmation) in its own sandbox, with network only to the registry
    through a loopback allowlist proxy.
  - A post-turn lease check: any worktree change outside the agent's write
    leases is flagged at once.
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
folder (for Codex, only its lease paths in it), the data folder and every other worktree denied, and a version gate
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
| Daemon-run npm install: real registry through the proxy, other hosts refused, an install script cannot read another worktree or write home | npm (installs.live.test.ts) |
| Codex write entries from leases: only lease paths writable, the rest of the worktree readable | codex 0.165.0 (command/exec, no model) |
| Full git history secret scan (gitleaks 8.28.0) | clean (31 commits, 2026-11-12); five reviewed test fixtures in `.gitleaksignore` |

**Demo runs (2026-11-12), Claude and Codex on the owner's plans:**

1. With Gemini as the tester: stopped at start-up, before any turn. Google
   refused the Gemini CLI session ("This client is no longer supported for
   Gemini Code Assist for individuals"); Gemini subscription mode is now
   off in every build.
2. Two agents (`--tester codex`): steps 1 to 5 passed with real turns
   (README section, function, test, board message, untrusted envelope
   delivered). Step 6 failed: the install was approved, but Claude's
   sandbox has no network, so its `npm install` could not download. Claude
   reported $0.27 over 3 turns; Codex on a subscription reports no cost.
   Permission shapes that differed from the mapping: Codex's file writes
   inside its worktree never asked (its sandbox allowed them, so leases were
   not enforced for Codex), and its board call arrived as
   `mcpServer/elicitation/request` (already handled).
3. Fixes: the daemon runs installs itself (above), Codex gets its leases as
   write entries, the post-turn lease check, real token usage, and vendor
   ids exempt from the entropy check. Step 6 alone was then rerun with
   Claude and passed: one card, the daemon installed left-pad 1.3.0, and the
   step checked it on disk. (Claude's turn was still running when the step
   passed, so that run recorded no turn usage.)

## Open items (details in docs/TODO.md)

- **Windows**: named-pipe permissions are a blocker for any Windows build.
- **Our agent sandbox is macOS only**: ACP agents are refused elsewhere.
- **Egress allowlist proxy** (Phase 1): each agent should reach only its
  vendor's API hosts. Today network is open inside the sandboxes, and the
  redirect guards rely on each vendor's current behavior.
- **agy**: refused when a repo has `.agents/` (common in real repos), and its
  web tools have no switch we found.
- **Model turns not yet seen** for grok, OpenCode, Gemini and agy (no key or
  working login yet), so their permission-request shapes are unverified.
  Codex token usage and Codex writes to a lease granted after launch are
  not yet seen in a live turn.
- **Other package managers** (pnpm, yarn, pip, cargo, go): refused until
  each gets the npm treatment.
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
