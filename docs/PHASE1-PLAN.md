# Phase 1 plan: the desktop app for a friends-and-family beta (macOS)

## Context

Phase 0 (v0.0.1 plus fixes on `main`) proved the core works on the CLI: the daemon, three adapters (all six CLIs), the policy engine with approval cards, the Team Board, worktrees and leases, daemon-run npm installs, the event log, and the demo. Phase 1 turns it into a Mac app that friends and family can install and use on their own machines: a room per repo, with a planner, a plan you approve, agents in worktrees, an integrator that merges only with your approval, and every risky step on a card. It also closes the Phase 0 items that make it unsafe to hand to someone else, first of all open network inside the agent sandboxes. Out of scope: mobile, relay, friends, Windows and Linux.

Reused as is: `startDaemon`, `PolicyEngine`, `ApprovalService` (its `ApprovalPrompt` and `Notifier` hooks are the seam for the UI), `BoardService`, `WorktreeManager`, `LeaseManager`, `InstallService`, `LeaseCheck`, the adapters, `checkVendorBinary` and `gateVendorVersion` (adapters), `ApiKeys` (keychain), `codex-login` and `agent-login` logic, `seatbeltProfile` (with `onlyLocalPort`), `startEgressProxy` (installs/egress-proxy.ts), `mergeFlags()` (policy/paths.ts), the plan, task and lease event schemas, and the `propose_plan` board tool.

## Stages (approved 2026-11-12)

- **Stage A, self-alpha on the owner's Mac only, unsigned:** M0, M2, M3, M5, M6, M7, M8. Network behavior stays as in Phase 0. Until M1 lands, the app shows a clear, persistent warning: "Agents have open network access."
- **Stage B, friends beta:** M1, M4, M9, M10, M11. **No one but the owner gets the app before M1 is done.**
- Each M0 spike's result is reported before M2 starts.

**Scope for the first beta (all four levers adopted):**
- **Agents:** Claude, Codex and agy are the main agents. Grok, OpenCode and Gemini CLI are hidden as experimental.
- **Plan board:** approve and reject only; editing comes later.
- **Installs:** pnpm before yarn (yarn after the beta).
- **Diff view:** a simple unified diff, not Monaco.

## Milestones (numbered as designed; run in the stage order above)

Effort is in working days for one engineer, with a range. After the scope levers, the total is about 50 to 68 days (10 to 14 weeks).

### M0. Spikes that decide the design (3 to 5 days)
Answer the risky questions before building on them. Each spike is a test or probe in the scratchpad, with the result written into the compat matrix.
- **Nested Seatbelt.** Can Claude and Codex, which use `sandbox-exec` for their own command sandboxes, run inside our Seatbelt profile? (macOS normally refuses a second `sandbox_init`.) This decides how the egress proxy is enforced for them (M1).
- **Proxy support per vendor.** Does each CLI send its API traffic through `HTTPS_PROXY` (CONNECT), and which hosts does each one need (API, sign-in, token refresh, telemetry that must still work)? Check against the installed binaries and their docs, not guesses.
- **Electron and native modules.** `better-sqlite3`, `re2` and `@napi-rs/keyring` loaded in an Electron `utilityProcess` (rebuilt for Electron's ABI), signed and run from a packaged app.
- **agy without `.agents/`.** A git sparse checkout that leaves `.agents/` (and `.agent/`, `_agents/`, `_agent/`) out of agy's worktree: does agy start clean, and does a merge from that worktree leave the folder untouched in the integration branch?
- **Codex lease changes.** Can a Codex session be restarted with new write entries and resume its thread (`thread/resume`, same CODEX_HOME)? This is free to check (no model turn needed for start-up and resume).
- **Claude's own sign-in command** in 2.1.321 (`claude --help`, docs): what the login flow is when run in a terminal we host.

### M1. Egress allowlist proxy for agents (6 to 9 days). Beta blocker.
Each agent reaches only its vendor's hosts.
- `packages/daemon/src/egress/`: generalize `installs/egress-proxy.ts` into `proxy.ts` (CONNECT only, exact host:443 list, per session, refusals recorded as events), `allowlists.ts` (per vendor, from the M0 findings, pinned in the compat matrix), `session-proxy.ts` (one proxy per agent session, started and stopped with it).
- Enforcement:
  - ACP agents: they already run under our Seatbelt profile, so `onlyLocalPort` plus `HTTPS_PROXY`.
  - Claude and Codex: depends on M0. If nesting works, wrap them in our profile the same way. If it does not, set the proxy in their own settings (Claude's sandbox `network` settings, Codex's network config) for their command sandboxes, and run the CLI process itself with `HTTPS_PROXY`. Its direct traffic is then guarded by the setting only, not the kernel. Write down which agents get kernel enforcement, and show the weaker ones in the app.
- Tests: proxy unit tests (allowed host, other hosts, IP literals, plain HTTP), allowlist snapshot test against the compat matrix.
- Live checks, per vendor: start-up through the proxy with no model turn; one model turn each for Claude, Codex and agy; a planted request to another host is refused at the proxy (extend `redirect.live.test.ts`).
- Closes: the "Phase 1: egress allowlist proxy" item, and agy's web tools (their traffic stops at the proxy whatever agy's own switch says).

#### M1 threat model (checked 2026-11-13 on the real binaries)

Nested sandboxes are refused (M0), so Claude and Codex cannot run inside our profile. The check that decides the design: commands run by the agent, under the agent's own sandbox, with our launch settings.

| Path | ACP agents (agy; grok, OpenCode, Gemini CLI) | Codex 0.165.0 | Claude 2.1.321 |
|---|---|---|---|
| **Agent-run commands** (shell, exec, test runners, scripts, background children) | **Kernel.** Our Seatbelt profile: outbound only to our proxy's loopback port; the proxy allows only the vendor's hosts. | **Kernel, no network at all** (Codex's own Seatbelt, network disabled in our profile). Verified with `command/exec`, no model turn: no DNS, raw IP refused, `node fetch` fails, our loopback proxy port unreachable, a nohup child blocked, proxy variables not passed to commands. | **Kernel, except one port.** Claude's sandbox (Seatbelt) lets commands reach only Claude's own in-process proxy (it sets the proxy variables for them); that proxy refuses everything because our `allowedDomains` is empty. Verified with one Haiku turn ($0.002): direct HTTPS, raw IP, `node fetch`, and our loopback proxy all blocked by the kernel (`deny network-outbound`); the env proxy path got "403" from Claude's proxy. So the kernel limits commands to that one port, and Claude's own code does the refusing there. |
| **The vendor process itself** (model API, sign-in, telemetry, in-process tools) | **Kernel**, same profile: only to our proxy. A vendor that ignores `HTTPS_PROXY` simply cannot connect. | **By setting only.** Runs outside any sandbox, with `HTTPS_PROXY` set; verified it honors it (chatgpt.com, ab.chatgpt.com, github.com). A Codex bug or feature that ignores the variable would reach any host. | **By setting only.** Same: honors `HTTPS_PROXY` (api.anthropic.com, Datadog telemetry), nothing enforces it. Cannot run in our profile on a subscription (the login is in the keychain). |
| **In-process network tools** | Through the proxy (kernel). | `web_search` is off (server side at OpenAI anyway). | `WebFetch` runs inside the Claude process, through the proxy (setting), after a policy card. `WebSearch` runs at Anthropic, server side. M1: deny `WebFetch` in our settings, or the proxy refuses it anyway when the host is not on the list. |
| **Processes we start for them** (board shim, hook client) | Inside the agent's profile (kernel). | Launched by Codex as an MCP server, outside Codex's command sandbox: our own code; only needs the board's local socket. | Hook client and board shim run outside Claude's sandbox: our own code; only need local sockets. |

What depends on the vendor honoring the proxy:
- **Claude and Codex:** only their own process's traffic. If either ignored the setting, or a vendor bug opened a connection directly, nothing on the Mac would stop it.
- **Everything their commands do:** the kernel stops it either way. So does every ACP agent's traffic.
- Residual risk for Claude and Codex: the vendor's own code. Agent-written code and prompt-injected commands cannot reach the network on either.

What the app shows, per agent (onboarding and the room's agent list):
- **agy (and the experimental ACP agents):** "Network: only <vendor hosts>, enforced by macOS."
- **Claude and Codex:** "Commands: no network, enforced by macOS. <Vendor> itself: through Agent Rooms' network filter (the app asks it to; macOS does not enforce it)." There is a "Why?" link to a short explanation.
- **Any agent whose proxy saw a refused host:** a notice with the host and the agent, from the proxy's refusal events.
- **Stage A, until M1 lands:** the "agents have open network access" banner for all agents.

M1 tests add:
- the `command/exec` network check for Codex (free, in the live suite);
- the one-turn Claude check (a few cents, live suite only);
- a check that every agent's vendor host list matches the compat matrix.

### M2. The daemon as a service with a typed API (4 to 6 days)
- `packages/protocol/src/api.ts`: zod schemas for every command (create room, approve plan, answer approval, store key, start login), every query (rooms, timeline page, plan, tasks, approvals waiting, budgets, agents ready) and every stream message (event appended, approval card, notice). It is versioned and transport-neutral, so Phase 2 can serve it over the relay.
- `packages/daemon/src/service/`:
  - `api.ts`: the handlers, thin wrappers over the existing services;
  - `host.ts`: runs the daemon in an Electron `utilityProcess`, talks over a `MessagePort`, and uses the ordered `Daemon.stop()`;
  - `ui-prompt.ts`: an `ApprovalPrompt` and `Notifier` that send cards and notices to the UI and take answers back. The typed confirmation is still checked by `ApprovalService`.
- Projection additions as needed (room list, timeline paging), rebuildable from events (existing test pattern).
- Tests: every API message round-trips through its schema; a malformed or unknown message is refused; an answer for an expired or unknown card is refused; a stand-in UI answers a card end to end.

### M3. Electron shell (4 to 6 days)
- `apps/desktop` (closed source): electron-vite, React 19, Tailwind, shadcn/ui, TanStack Query, Zustand.
  - `src/main/`: window, menu bar presence (rooms keep running with the window closed), starts the daemon `utilityProcess`, quits through the ordered stop.
  - `src/preload/index.ts`: `contextBridge` exposes only the typed API: `invoke(command)`, `query`, `subscribe`. No `ipcRenderer`, no Node.
  - `src/renderer/`: app routes.
- Security settings and tests:
  - `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`;
  - a strict CSP; navigation and `window.open` refused; no remote content;
  - main checks the sender frame on every IPC message.
- Tests: unit tests for the preload surface (only the typed API is exposed). A Playwright for Electron smoke test: app starts, the daemon starts, the window has no `require` or `process`, quitting writes the `stopped` events.

### M4. Onboarding (5 to 7 days)
- Detect CLIs: reuse `checkVendorBinary` and `gateVendorVersion`. One readiness model per agent:
  - **ready**: installed, a verified version, and a working login or key;
  - **needs login** / **needs key**;
  - **unverified version**: a beta warning;
  - **not installed**: with the vendor's own install link, never a bundled binary.
- Sign-ins, each run by the vendor itself:
  - **Claude:** its own login (command from M0), in a terminal panel (xterm.js plus node-pty in main) the app hosts.
  - **Codex:** the existing `codex-login` flow (ChatGPT, browser or device code) through the API, or an OpenAI key.
  - **Grok:** `agent-login grok` logic (vendor login checked by the vendor itself), or an xAI key.
  - **agy, Gemini CLI, OpenCode:** API key only.
  - Keys go through a masked input into the keychain (`ApiKeys`), never shown again, never in IPC logs (the scrubber covers the log path).
- Status checks: the vendor's own status check (`checkAcpLogin`, codex `account/read`), never "a file exists".
- `apps/desktop/src/renderer/onboarding/*`, plus `packages/daemon/src/service/onboarding.ts`.
- Tests: the readiness model for each state (stand-in binaries); a key typed into the UI never appears in events, logs or IPC traces (leak scan); login status uses the vendor check.

### M5. Room, timeline, approval cards, costs (7 to 10 days)
- Create a room from a local git repo: `WorktreeManager.openRoom` (config pin), pick agents (only ready ones) and the planner.
- **Timeline:** one list of every message (agent, board, coordinator, owner), tool request, decision and approval, paged from the store. All agent text is shown as plain text inside labeled "untrusted" blocks, never as HTML or markdown that can link or embed.
- **Approval cards:**
  - action, folder, agent, rule, scope, expiry countdown, and the full causal chain;
  - a typed-confirmation input for `ask_typed`;
  - the install card with package, version, registry, scripts in the tree, project scripts and the package.json script changes (from `details`);
  - "changes outside the lease" notices.
- **Cost panel:** turns, tokens (input, cached, output) and reported cost per agent, from the `budgets` projection; "no cost reported" for subscriptions.
- The owner's messages and their answers to `ask_human` go through the API as owner events (closes the ask_human item).
- Tests:
  - component tests (Vitest and Testing Library) render hostile agent text safely: script tags, bidi characters, very long lines, fake card text;
  - card answer flows, including an expired card and a wrong typed code;
  - the timeline rebuilds identically after a daemon restart.

### M5b. Chat mode and design pass (added 2026-11-13, done)
- **Chat mode:** when the owner writes to an agent and no plan is running, the daemon starts it read-only in its own throwaway checkout of HEAD (`daemon/src/chat/`) and records its reply. Every file change and install is denied without a card (policy session `readOnly`, guard `chat-read-only`); Claude runs in plan mode, Codex with no write entries. Other tool calls go through the policy and cards as usual. Checkouts are removed after 20 idle minutes and at shutdown; startup removes leftovers. M6's planner and M7's dispatcher build on this launch path.
- **Design system:** tokens for light and dark (`renderer/src/styles.css`), Inter, a 4px spacing scale and a radius scale, and shadcn-style components (`components/ui/`). The timeline is a chat (bubbles grouped by sender, system events as chips, cards inline and in the side panel, a typing indicator with the streaming reply), with status dots in the sidebar, agent readiness in the side panel, and empty states.
- Live checks: Claude, Codex and agy each answered in chat mode with the edit refused. Finding: agy sometimes runs a shell command without asking (TODO.md, beta blocker).

### M5c. Agent conversation (added 2026-11-13, done)
- Every chat turn gets the recent room conversation (`daemon/src/chat/context.ts`: last 30 messages within about 6,000 tokens); the owner's messages as `<owner_message>`, every agent's text in escaped `<untrusted_message>` envelopes.
- Who answers: @mentions (the owner's, and agents' replies); else the planner routes with the board tool `route_reply(agents, reason)` (coordinator checks room agents only; a "Routed to" chip), falling back to the planner. Agent strengths per room (defaults: Claude architecture, planning and writing; Codex implementation and debugging; agy research and large-context reading), editable in the app. Modes: Auto, Ask, Compare (all, then a planner summary), Discuss (N rounds, then a summary).
- Limits: 6 agent turns per owner message (per room), a room cost cap ($5 default), loop detection (two agents mentioning each other more than twice, or one repeating itself), and Stop (interrupts every agent in the room). Chat stays read-only.
- Rule 6 note: an agent's @mention starts another agent's turn. It is the one thing agent text can trigger, and it only ever starts a read-only chat turn inside those limits.
- Fixes: one message per Codex turn (its final text replaces the streamed one); Claude's `.claude/.cc-writes` (its settings writer's staging folder, which follows the settings file and cannot be moved) is vendor state the lease check ignores (`policy/paths.ts` VENDOR_STATE_PATHS, never merged in M8); each out-of-lease change shows once; long commands on cards can be expanded.
- Finding: Claude's plan mode runs only MCP tools marked read-only; `read_inbox`, `list_tasks` and `route_reply` carry `readOnlyHint` (they change no file or work).

### M6. Planner and plan board (5 to 7 days)
**Done 2026-11-13.** "Start planning" asks the room's planner (read-only chat session, board role planner) for a plan toward a goal; it must call `propose_plan`. The coordinator (`daemon/src/coordinator/plan.ts`) refuses a plan with an owner not in the room, a missing or circular dependency, or two tasks that can run at the same time and change overlapping files, and tells the planner why so it can fix it. Plans are versioned per room; a newer proposal supersedes one still waiting. The plan board shows tasks in steps (dependency order), each with owner, files it may change, what it waits for and its acceptance checks, and warns when a task's owner cannot start. Approve or reject only (the scope lever); a rejection's reason goes to the planner for the next version. Approval is a `plan` event by the owner; the tasks projection gets `planned` rows; nothing else runs (the dispatcher is M7). Claude's plan mode needs `propose_plan` marked read-only (it only records a proposal). Live: Claude and Codex as planners each proposed an accepted two-task plan (implement plus tests, then README, with the dependency). Not done here: editing a plan on the board (after the beta), a dependency graph drawing (steps instead).
- The planner runs read-only:
  - Claude: `--permission-mode plan`;
  - Codex: a read-only profile with no write entries;
  - ACP agents: the `plan` mode where allowed (gemini).
- It must call `propose_plan` (existing board tool and schema).
- **Plan board:** tasks with owner agent, allowed globs (validated with the protocol glob grammar, with overlap shown), dependencies (shown as a graph, cycles refused) and acceptance checks. You edit and approve. Edits and approval are `plan` events (`edited`, `approved`), and `plan_execute` goes through the policy (ask once per plan).
- `packages/daemon/src/coordinator/planner.ts`, `plan.ts` (validation, versioning); `apps/desktop/src/renderer/plan/*`.
- Tests: plan validation (globs, cycles, unknown owners, overlapping write globs between tasks); nothing starts before approval; an edited plan needs approval again.
- Live check: one real planner run each for Claude and Codex on a small repo.

### M7. Dispatcher (7 to 10 days)
- `packages/daemon/src/coordinator/dispatcher.ts`. From an approved plan it creates tasks, worktrees, leases (from `allowed_globs`) and agent sessions, with scoped prompts. It starts a task only when its dependencies are merged.
- **Dependent tasks:** the worktree is built (or rebased) from the room's integration branch after the dependency merges, so agents see each other's work in their own worktree (closes the TODO; the demo's signature stopgap goes away).
- **Lease renewal:** `LeaseManager.renew`, coordinator only, 4-hour cap (closes the TODO).
- **Codex leases:** leases are fixed per task at dispatch. A later lease change restarts the Codex session with new write entries and resumes its thread (from the M0 spike; closes the TODO).
- **Missed board messages:** delivered when an agent starts (closes the TODO).
- **agy and `.agents/`:** a sparse checkout without those folders, instead of refusing the repo (from M0; closes the TODO).
- **Budgets:** stop or ask when a room or agent passes a cost or turn cap.
- Tests: dispatch order with dependencies, renewal limits, restart on lease change (stand-in Codex), missed-message delivery, sparse checkout content, budget stop.
- Live check: a two-task plan with a dependency (Codex writes the function, agy writes the test from the merged code, no hint in the prompt).
- **Done (2026-11-15).** `coordinator/dispatcher.ts`, `task-view.ts`, `patches.ts`; `LeaseManager.renew`; `WorktreeManager.ensureIntegration`, `commitWork`, `workPatch`; the plan board shows task states, Start, Retry and saved patches. Cleanup of a failed or stopped task as approved by the owner (patches 0600 in 0700 folders, 7 days, Delete now, secret warning). Changes from the plan: the integration branch is made at HEAD's commit with `git branch` (never a checkout); agy is disabled, so the sparse checkout and the agy live check wait (TODO); Codex restart on a mid-task lease change is in TODO. Live check on the owner's rooms-playground with plan v1 (Codex to the end, then a run stopped partway).

### M8. Integrator and merge queue (7 to 10 days)
- `packages/daemon/src/coordinator/integrator.ts`: one room integration branch, merging one task at a time:
  - `report_done` puts the task in `verifying`;
  - its branch is rebased onto the integration branch in a separate integrator worktree (`execFile` git only, the room's pinned config checked);
  - the out-of-lease check runs on the full diff and fails the task (closes Codex's "writes inside the worktree are not asked about");
  - `mergeFlags()` runs on every file (closes the merge-check TODO; un-skip `merge-flags.todo.test.ts`);
  - the acceptance checks run in a sandbox with no network, using the check files from the approved plan's base so agents cannot edit them;
  - the diff and the flags are shown in the app (Monaco diff editor);
  - the merge happens only after your approval (the `merge` policy category).
- Push, PR or deploy is a separate card (`push` category), never automatic.
- Tests: rebase conflict (task goes back to its agent), a failing check, a check file the agent changed (ignored, flagged), every merge flag on the card, a merge refused without approval, crash mid-merge recovers from the log.
- Live check: the full demo story from the app with real agents.
- **Done (2026-11-15).** `coordinator/integrator.ts`, `check-sandbox.ts`; `worktrees/merge.ts`, `apply.ts`. Guardrails from the owner: two steps (merge into the room's integration branch after checks and an approved diff; then Apply to my branch with its own card); apply only with a clean folder and no conflict, fast-forward or a normal merge commit, never forced, uncommitted work and the stash never touched; Undo while nothing is on top; checks with no network, using the plan's check definitions and the test files and test scripts from before the task; the review (every file's diff, merge flags, out-of-lease changes) is on screen before Allow turns on; no git push at all (refused in `worktrees/git.ts`). Changes from the plan: a merge commit instead of a rebase (agents' commits are never rewritten); a conflict fails the task (patch saved, Retry) instead of sending it back; out-of-lease changes are marked on the review for the owner rather than failing the task; a simple diff view, not Monaco; `merge-flags.todo.test.ts` replaced by `integrator.test.ts`. Live check on rooms-playground: plan v1, Codex merged, Claude's README task ran from the merged code and was merged, then applied to a new branch `agent-rooms/plan-v1`; `main` and the folder unchanged.
- **Follow-ups before Stage B (2026-11-16).** Checks get the project's dependencies, installed from package-lock.json through the installer (sandbox, scripts off, registry-only proxy), cached per lockfile; when a check fails and packages have install scripts, a typed card asks whether to run them and check again. Test helpers are protected by following the tests' JavaScript and TypeScript imports recursively. Commit messages no longer repeat the author ("Work on task …", "Merge task … (codex)"). Tagged v0.1.0-alpha.

### M9. Remaining beta blockers (5 to 8 days)
- **pnpm installs** through `request_install`, with the same treatment as npm (lockfile-only resolve, isolated config and cache, sandbox, registry on the proxy list). yarn comes after the first beta; pip, cargo and go stay in TODO.
- **Claude managed settings:** parse the macOS MDM profile (`plutil -convert json`), and refuse to start Claude when a managed policy drops our hook (closes the TODO for macOS).
- **Remote kill switch for subscription modes:** a small signed JSON flags file (Ed25519) at a static URL.
  - The daemon checks the signature and keeps the last valid file cached, valid for 7 days from its signing time.
  - It fails closed (Codex and Grok subscription off) only when there is no valid cached copy, so offline use works for up to 7 days.
  - A newer valid file always replaces the cache; an invalid or older one never does.
  - Tests: fetch fails with a valid cache, fetch fails with no cache, a cache older than 7 days, a bad signature, an older file served again, and a flag turned off while an agent runs.
  - This is a minimal version of the remote flags item; the full flag service waits for the cloud API.
- **Codex shared-login refresh watchdog:** when one session's account signs out, stop the others before they write (TODO option b).
- **Experimental agents:** Grok, OpenCode and Gemini CLI are hidden behind an "experimental agents" setting, labeled as such, and excluded from the beta's verification bar. Their model-turn checks run when keys exist; they are not blockers.
- **Remove the stale `PersistentCodexAppSession`** from `packages/engine`.

### M10. Packaging and updates (4 to 6 days)
- `apps/desktop/electron-builder.yml`:
  - Developer ID signing, hardened runtime, an entitlements file (only what we need, plus the JIT entitlement Electron needs), notarization with `notarytool`, stapled;
  - universal or arm64-only build (decide in M0 from the native module rebuilds).
- Auto-update: `electron-updater` with a `beta` channel and a `stable` channel. The app never embeds a GitHub token.
  - Releases are hosted on a separate public releases repo or a Cloudflare R2 bucket (decide in M10).
  - Artifacts are code-signed and notarized, and the update metadata carries checksums.
  - The updater refuses an update not signed by our Developer ID.
- **Build kinds** in `features.ts`: add `beta`. Subscription flags are on in beta (Claude, Codex, Grok; Gemini stays off), and the remote kill switch still applies. `release` keeps Codex and Grok off by default. The release version gate refuses unverified CLI versions; beta warns.
- **Bundled Node and Electron fuses:**
  - Ship a pinned Node binary, signed with our Developer ID, for the board shim, the hook client and npm (`AR_NODE_BIN`).
  - Then turn off Electron's `RunAsNode`, `EnableNodeOptionsEnvironmentVariable` and `EnableNodeCliInspectArguments` fuses in the packaged app (`@electron/fuses`, applied by electron-builder before signing).
  - A packaging test reads the fuses back from the signed binary, and checks that the app binary with `ELECTRON_RUN_AS_NODE=1`, `NODE_OPTIONS=--require ...` or `--inspect` does not run as Node, load the file or open an inspector.
- CI: a signed, notarized build in GitHub Actions on a macOS runner, with secrets for the certificate and the notary key.
- Tests: the build kind table; update channel selection. A packaged-app smoke test: install the DMG, launch, onboarding shows, quit cleanly. Verify the signature and notarization with `spctl` and `stapler validate`.

### M11. Beta hardening (4 to 6 days)
- An end-to-end Playwright for Electron test with stand-in agents: onboarding, then create room, plan, approve, dispatch, cards, integrate, merge.
- Crash recovery:
  - kill the daemon mid-room, restart, and confirm the projections rebuild and the rooms resume;
  - expired cards are recorded as expired.
- Upgrade test: an older app's database opens in the new build (schema version path).
- A full gitleaks history scan; a review of every new IPC handler against rule 6 (untrusted text) and rule 7 (no shell strings).
- **First-run notice for testers**, accepted once and recorded: agents edit code in your repos and use your own plans and API keys, at your own risk; nothing leaves your Mac except the agents' own vendor traffic and, if you opt in, crash reports.
- **Opt-in crash reporting:** off by default, asked at first run, changeable in settings. Every report goes through the secret scrubber (`scrubText` / `scrubDeep`) before it leaves, and has no room content (no messages, code or file paths beyond the app's own). Test: a crash carrying a fake key and a room message sends neither.
- Beta docs: install, what is verified per agent, how to report a problem (logs export, scrubbed).

## Packages and main files (new or changed)

- `apps/desktop/`: `electron.vite.config.ts`, `electron-builder.yml`, `src/main/{index,window,daemon-host,ipc,terminal}.ts`, `src/preload/index.ts`, `src/renderer/{app,onboarding,room,timeline,cards,plan,diff,costs}/...`
- `packages/protocol/src/api.ts` (the typed API).
- `packages/daemon/src/service/{api,host,ui-prompt,onboarding}.ts`
- `packages/daemon/src/egress/{proxy,allowlists,session-proxy}.ts` (`installs/egress-proxy.ts` folds into it).
- `packages/daemon/src/coordinator/{planner,plan,dispatcher,integrator,budgets}.ts`
- `packages/daemon/src/installs/{pnpm,yarn}.ts`
- `packages/daemon/src/features.ts` (beta kind, remote kill switch), `flags/remote.ts`
- `packages/adapters/src/{claude,codex}/launch.ts` (proxy settings); `acp/vendors.ts` (proxy env); `worktrees/manager.ts` (sparse checkout, worktree from the integration branch).

## Riskiest parts

1. **Proxy enforcement for Claude and Codex** if nested Seatbelt fails (M0). The fallback relies on each vendor honoring the proxy setting, which is weaker. The app should say so per agent.
2. **Vendor hosts change.** Allowlists break agents when vendors add hosts. The nightly compat sweep must check them, and a refused host shows up clearly in the app rather than as a silent hang.
3. **Native modules in a signed Electron app** (better-sqlite3, re2, keyring): ABI rebuilds and notarization of the `.node` files.
4. **The integrator:** rebases, conflicts and acceptance checks agents cannot edit are where data loss or a bypass could happen. It needs the most tests.
5. **Rendering agent text in a web UI:** the CLI's terminal-safe rendering does not carry over. Every agent string must go through text nodes only.
6. **Vendor terms for subscription modes in a beta others install:** Codex (OpenAI's Sign in with ChatGPT approval) and Grok (xAI has not confirmed). A free friends-and-family beta with flags on is your call. The remote kill switch must work before you invite anyone.
7. **Schedule:** 11 to 15 weeks against the 6 in ARCHITECTURE.md.

## Needs your accounts or money

- **Apple Developer Program** ($99 a year): a Developer ID Application certificate for signing, and an App Store Connect API key (or an app-specific password) for notarization. Needed by M10; I can build unsigned until then.
- **Update hosting:** a separate public releases repo (free) or a Cloudflare R2 bucket (small cost). No token in the app. Your choice by M10.
- **Crash reporting service** (M11, opt-in): Sentry or similar (a free tier is likely enough), or a simple upload endpoint on the same bucket.
- **A static URL for the signed flags file** (M9): the same bucket or GitHub Pages; free or nearly.
- **GitHub Actions macOS minutes** for signed builds and the nightly sweep (paid beyond the free tier on private repos).
- **API keys for live checks:** OpenAI (or your ChatGPT plan), xAI for Grok, Google (stored); OpenCode on a provider key. Each live run costs a little.
- **Optional:** a domain for the beta download page.

## Phase 2 needs from Phase 1 (so nothing is redone)

- The typed API (`protocol/src/api.ts`) stays transport-neutral and versioned, so the relay can carry the same commands and stream to mobile.
- Approvals already record `approver: {kind: 'cli' | 'device', id}`. Add an optional `signature` field to the approval event now, so signed mobile approvals fit later without a schema break.
- `origin`, `causal_chain`, taint and trust levels stay the only gate inputs. Rooms record their trust level and owner id from the start.
- Notices go through the `Notifier` seam, so push notifications plug in.
- Events serialize canonically (they already do for hashing); the relay can ship them end-to-end encrypted.
- No Mac-only assumptions in the daemon API or protocol. Mac-only code stays in sandbox and packaging modules behind interfaces (`seatbeltAvailable`, the proxy enforcement choice).
- Remote flags read through one module (`flags/remote.ts`) that the cloud API can later serve.
- **Remote @mentions must not drive the owner's agents.** In chat, an agent's @mention (or board message) starts another agent's turn (`daemon/src/chat/chat-service.ts`). In a shared room, a mention that comes from a remote user's agent, or from anything with a remote origin in its causal chain, must not start the owner's agents' turns unless the owner approves it on a card, or a separate per-connection limit allows it (its own turn and cost budget per friend connection, apart from the owner's per-message limits). The check uses `origin` and `taint`, never the text. Add a test that a remote agent's mention starts nothing without approval.

## Verification, per milestone

Every milestone ends with: build, type-check, lint, all unit tests, and only the live checks listed for it (never the full live suite). Results go into the compat matrix and docs/TODO.md, and every milestone is committed. The beta is ready when M11's end-to-end test passes, a real three-agent room (Claude, Codex, agy) completes in the packaged, notarized app on a second Mac, and the gitleaks scan is clean.

## Stage A open-network warning

- Until M1's proxy is on, the room view and onboarding show a persistent banner: "Agents have open network access. Use this build only on your own Mac."
- It is driven by one daemon flag (`egressEnforced: false`) exposed through the API, so the banner goes away only when M1 actually enforces the proxy.
- Test: the banner shows while the flag is false.

## M0 results (2026-11-12)

Details are in `tools/compat-sweep/compat-matrix.json`.

1. **Nested Seatbelt: refused.** `sandbox-exec` inside our profile fails with "sandbox_apply: Operation not permitted". Claude (Bash sandbox) and Codex (command sandbox) cannot run inside our profile with their own sandboxes on. Claude also cannot read its subscription login from inside it, because the login lives in the login keychain, which the profile denies; allowing it would expose the whole keychain.
2. **Proxy support: all three main agents honor `HTTPS_PROXY`.**
   - Claude: `api.anthropic.com`, plus Datadog telemetry (`http-intake.logs.us5.datadoghq.com`).
   - Codex on ChatGPT: `chatgpt.com`, `ab.chatgpt.com`, `github.com`.
   - agy: `generativelanguage.googleapis.com` only, and it works with the kernel limiting its network to the proxy.
   - M1 design: agy (and the other ACP agents) get kernel enforcement. Claude and Codex get the proxy by setting, with their command sandboxes keeping network off. The app shows that difference per agent.
3. **Electron 45.1.0 and native modules: work.**
   - better-sqlite3, re2 and the keychain module run in a `utilityProcess`, packaged and signed with the hardened runtime.
   - Decision for M3/M10: ship a pinned, signed Node binary for the board shim and npm, and turn Electron's RunAsNode fuse off. The app clears `ELECTRON_RUN_AS_NODE` at start.
   - The build is arm64 only for the beta. Universal needs x64 native builds; revisit if a tester has an Intel Mac.
4. **agy without `.agents/`: works with a sparse checkout.**
   - Commits, merges and rebases keep those folders out of agy's worktree and untouched in the branch.
   - Cost: git sets `extensions.worktreeConfig = true` in the repo config. The daemon adds it, with the owner told, before pinning a room that includes agy.
   - agy's Seatbelt profile must also deny writes to those folders in its worktree, so agy cannot create one mid-session.
5. **Codex lease change: restart and resume works.** A new app-server with different write entries resumes the thread, writes to the new lease path, and keeps the conversation.
6. **Claude sign-in:** `claude auth login` (`--claudeai` default, `--console` for API billing); status from `claude auth status --json` (read `loggedIn`, `authMethod`, `subscriptionType` only; it also prints email and org, never logged).

## M3 notes (2026-11-13)

- **Running the app:** `pnpm --filter @agent-rooms/desktop stage-daemon` (copies the daemon with its native modules rebuilt for Electron into `apps/desktop/.daemon`), then `pnpm --filter @agent-rooms/desktop build` and `start`; or `test:e2e` for the smoke test. The workspace keeps its Node builds. Do not run electron-rebuild on the staged folder: on 2026-11-13 it also rebuilt the workspace's re2 and broke the Node tests. The script runs node-gyp in the two module folders instead.
- **Helper processes inside the app (decided 2026-11-13):**
  - The board shim, Claude's hook client and npm run on a real Node named by `AR_NODE_BIN` (`packages/daemon/src/node-runtime.ts`), never on the Electron helper.
  - Stage A: the app finds the system's Node 22 or newer (`apps/desktop/src/main/node.ts`). Stage B: the bundled signed Node, with the fuses off (M10).
  - Inside Electron, the daemon refuses to fall back to its own binary.
  - Run-as-Node was dropped for Stage A: npm runs install scripts and node-gyp with the same Node, so `ELECTRON_RUN_AS_NODE` would have reached installs.
- **Runtime variables never reach agents or installs:** `agentEnv` passes only its allowlist, also drops `ELECTRON_*`, `NODE_OPTIONS` and `NODE_INSPECT*` from the source, and throws if our own code tries to set one. The installer's environment is built from scratch. Both are tested.
