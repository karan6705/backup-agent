# Tracked TODOs

Work that is decided but waiting for a later step. Each item names the test
that will fail or must be un-skipped when it is done.

## BLOCKER before any Windows build: named-pipe permissions

- **What:** on Windows the hook server (and the Team Board) listen on a named
  pipe. Node cannot set an owner-only ACL on it, so another local user might
  connect. Agents can only ask through these endpoints, never approve, but a
  stranger must not be able to raise cards or read decisions either.
- **Done when:** the pipe is created with an owner-only security descriptor
  (or replaced by an AF_UNIX socket in an owner-only folder, which Windows 10+
  supports), with a test run on Windows that a second user is refused.
- **Added:** 2026-11-06. No Windows build ships until this is closed.

## Keychain

- **What:** API keys in the OS keychain, passed only as env vars to the one
  agent that needs them (rule 3).
- **Done when:** the first adapter that uses an API key (Codex) lands with it.
- **Added:** 2026-11-06. Not needed for the Claude adapter, which uses the
  owner's own `claude` login in Phase 0.

## Claude adapter: open items from verification (claude 2.1.301)

- **User settings exclusion is not verified behaviorally.** `--setting-sources ''`
  provably drops project and local settings, but testing the user file needs a
  HOME that also holds the owner's login. Covered meanwhile by
  `disableAllHooks: false` in `--settings` (flag settings beat every file
  source; verified against a project file), hook deny beating allow rules
  (verified), and `onFailure: "block"` (verified).
- **Windows:** see the blocker at the top of this file.
- **Managed settings** (`/Library/Application Support/ClaudeCode/managed-settings.json`
  and the like) can set `disableAllHooks` or `allowManagedHooksOnly` and
  outrank `--settings`. The adapter should refuse to start when a managed
  policy would drop our hook; check what `system/init` or `--debug-file`
  reveals about it.
- **Managed settings beyond the files:** startup reads the managed-settings
  files and reports an MDM profile's presence, but does not parse the macOS
  profile (`com.anthropic.claudecode`), the Windows registry (`HKLM`/`HKCU`
  `SOFTWARE\Policies\ClaudeCode`), or server-managed settings from the
  claude.ai console. Parse the profile with `plutil -convert json` and read
  the registry before shipping those platforms to managed fleets.
- **Bash sandbox (on by default, verified on macOS 2.1.301):** only the
  worktree is writable (the per-user temp folder `/tmp/claude-<uid>` that
  Claude points TMPDIR at is denied), no network, no unsandboxed retry, and
  `failIfUnavailable` so Claude exits rather than run unsandboxed. Open:
  (1) Linux needs bubblewrap and socat, and the per-user temp path there is
  unverified; (2) each session now has its own /tmp/ar-<random> temp folder
  (CLAUDE_CODE_TMPDIR; it must stay short or Claude falls back to the shared
  one), and a test runner works inside the sandbox; (3) the file tools
  (Write, Edit) are not sandboxed, only Bash; the policy and leases cover
  those; (4) the keychain tool (`security`) still runs inside the sandbox;
  the policy asks before `security find-*`.
- **API key mode** (Phase 1): the key comes from the keychain into this
  agent's environment only (`claudeEnv` drops every inherited key today).

## Team Board: open items (step 7)

- **ask_human answers:** the question reaches the owner as a message; there is
  no CLI command yet for the owner to answer it.
- **Board token binding uses the connection, not the peer pid.** Node has no
  API for SO_PEERCRED or LOCAL_PEERPID, and getpeereid only gives the uid
  (the same for every agent). The only npm packages for it are Linux-only and
  unmaintained since 2016. Instead the token is single-use: the shim deletes
  its file at startup and binds one connection; any second presentation is
  refused, revokes the session and alarms the owner. A small N-API addon
  with prebuilds could add a pid check later.
- **Delivery to an agent that is not running** is not queued; it is only in
  read_inbox. Closed for tasks (M7): the dispatcher delivers missed messages
  when it starts a task's agent.

## Dispatcher (M7): open items

- **Pause and resume tasks (after the beta).** Stop ends tasks (owner's
  decision, 2026-11-15): running ones are stopped and cleaned up, their work
  saved as a patch; waiting ones are cancelled; Retry starts one again from a
  fresh worktree. Pause would keep the worktree and the agent's thread so the
  task can continue where it stopped.
- **Codex: a lease granted mid-task.** Codex's write entries are fixed when
  its session starts (the task's planned files). A lease it gets later from
  request_lease is recorded, but codex's own sandbox still refuses those
  writes. Fix: restart the session with the new entries and resume its
  thread (`thread/resume`, same CODEX_HOME; M0 spike says it works).
- **agy and `.agents/` (sparse checkout):** postponed while agy is disabled
  (see the agy item below); it comes with re-enabling agy.
- **The integration branch outlives the room.** `room/<room>/integration`
  stays in the owner's repository (it is the room's, and holds only approved
  merges). Room deletion should offer to remove it.
- **Patch scanning uses the named secret patterns only** (no entropy pass: a
  binary patch and git ids always trip it), so a random-looking token with no
  known prefix is not flagged.

## Integrator (M8): open items

- **Dependencies for checks: npm with package-lock.json only.** The checks'
  install (`installs/check-deps.ts`) needs a package-lock.json; pnpm and yarn
  lockfiles, npm workspaces and packages from outside the registry are not
  installed, and the review says so (the checks still run, and may fail).
- **HTTP checks are not run.** They need a running server; the review shows
  them as "not run", and a required one fails the task.
- **Protecting test helpers: JavaScript and TypeScript imports only.**
  Relative `import`, `export from`, `import()` and `require()` are followed
  from every test file. Python, Go and other languages' imports are not; for
  them only test files by name are protected. A helper the task was allowed
  to change (inside its planned files, not a test file by name) is the task's
  own work: the checks use the new version and the merge card flags it. Only
  the owner can tell a helper from the code under test there.
- **A conflict fails the task.** Its work is saved as a patch, and Retry
  starts it again from the integration branch (which has the others' work).
  Sending the conflict back to the agent in its own worktree comes later.
- **Stop does not reach the integrator.** Stop ends agents; a running check
  ends at its time limit (at most 10 minutes) and a merge card expires after
  15 minutes. Quitting the app stops both.
- **An expired merge card waits in memory.** After a restart the card comes
  back by itself (the task is still `verifying` with its review).
- **Merge commits on the owner's branch are by "Agent Rooms".** Apply makes
  a merge commit (when it cannot fast-forward) with the daemon as author.
  Consider the owner's own git identity.

## Codex adapter: open items (codex 0.165.0)

- **Turn-level checks need the owner's key.** Store it once
  (`pnpm --filter @agent-rooms/daemon keys set openai`), then run
  `pnpm --filter @agent-rooms/daemon test:live`. That runs the Phase 0 exit
  test and shows how codex asks before a Team Board call under
  `default_tools_approval_mode = "prompt"` (the adapter expects
  `mcpServer/elicitation/request` and reads the tool name from `_meta`).
- **Writes inside the worktree are not asked about.** Under on-request,
  codex writes in its writable roots without a request, so the lease is
  checked after the fact: after each turn (a notice), and on the full diff
  at merge (M8: every change outside the task's files is marked on the merge
  review, and a plan's diff_policy check fails the task). It does not fail
  the task by itself: the owner decides on the merge card.
- **Codex skills load even in untrusted projects.** Agent writes to
  `.agents/**` and any `SKILL.md` are denied; the owner's committed skills
  still load.
- **The engine's PersistentCodexAppSession** (from Claw) predates 0.165.0 (its
  permissions reply lacks the required `scope`). The daemon uses the new
  adapter; remove or update the engine wrapper.

## Remote feature flags

- **What:** subscription modes are behind local per-vendor flags
  (`packages/daemon/src/features.ts`: on in development, Codex and Grok off in
  release builds). ARCHITECTURE.md wants remote flags that can turn a vendor off
  overnight. The cloud API serves signed flags; the daemon caches them and
  fails closed (off) for Codex and Grok when it cannot fetch them.
- **Done when:** `resolveFeatureFlags` reads the remote values, with tests for
  the fetch failing and for a flag turned off while an agent runs.
- **Added:** 2026-11-11.

## Codex: our own ChatGPT OAuth (externalTokens)

- **What:** if OpenAI approves Sign in with ChatGPT for our app, our app runs
  the OAuth with our own client ID and passes the tokens to `codex
  app-server` (`account/login/start {type: chatgptAuthTokens}`, then answers
  `account/chatgptAuthTokens/refresh`). The adapter path exists
  (`CodexAuth` mode `externalTokens` in `adapters/src/codex/auth.ts`, with a
  stand-in test); the OAuth client, token storage in the keychain and the
  daemon option do not.
- **Done when:** OpenAI approves; then a daemon `auth: 'externalTokens'`
  option, a keychain-backed token source, and a live test.
- **Added:** 2026-11-11.

## Codex subscription: verify a completed sign-in

- **What:** sign-in start and cancel were verified on codex 0.165.0; a
  completed sign-in, codex's own token refresh, and two sessions sharing the
  persistent home need the owner's ChatGPT account.
- **Done when:** the owner runs `codex-login`, then the live test
  `subscription mode: the same board exchange on the owner's ChatGPT login`
  passes; record the result in the compat matrix.
- **Added:** 2026-11-11.

## Codex subscription: concurrent token refresh on the shared login

- **Risk:** every subscription session runs its own `codex app-server` on the
  one persistent CODEX_HOME, so they share one ChatGPT login. If two refresh
  at the same moment and OpenAI rotates refresh tokens (the old one stops
  working once used), the slower process can be left with a dead refresh
  token and be signed out, and might write that state back to auth.json.
- **What we know:** codex 0.165.0 has auth reload paths ("Reloading auth for
  account", "Skipping auth reload due to account id mismatch"), so it
  probably re-reads auth.json before giving up. No file lock around refresh
  was found. A refresh cannot be forced from outside (it is codex's own
  timer, and we never touch the tokens), so this is unverified.
- **Meanwhile:** the live test `one ChatGPT login, two rooms at once` runs two
  sessions in parallel. A signed-out session refuses its next turn with
  "codex is not signed in"; the owner runs `codex-login` again.
- **Fix options if it bites:** (a) one shared app-server process for all
  subscription sessions, with a thread per agent (needs per-thread
  permission profiles, which 0.165.0 sets per process); (b) a watchdog that
  notices `account/updated` with no account and stops the other sessions
  before they write. Ask OpenAI how app-server handles rotation for
  multi-process clients.
- **Added:** 2026-11-12.

## Codex subscription: shared state files

- **What:** sessions sharing the home share codex's sqlite state (threads,
  logs, goals, queue). Verified: parallel starts on an existing home work,
  starts on a fresh home race (handled by startLock), a session's own
  `thread/loaded/list` shows only its thread, and the multi-agent tools that
  could reach other threads are off. Not yet verified: whether any codex
  feature added later reads another thread's rollout. The live test checks
  that a second room's session cannot repeat a word told to the first.
- **Done when:** the compat sweep re-runs the shared-home probes on each
  codex upgrade (new state file versions bring the start race back).
- **Added:** 2026-11-12.

## Phase 1: egress allowlist proxy

- **What:** every agent process reaches only its own vendor's API hosts
  (grok: api.x.ai and its auth hosts; gemini and agy: Google's Gemini API
  and sign-in hosts; codex: OpenAI; claude: Anthropic; opencode: the chosen
  provider). The daemon runs a local allowlisting proxy per session and the
  sandbox allows outbound connections only to that proxy, so a redirected
  base URL, a vendor's own server-side web tools, telemetry and start-up
  catalog fetches (opencode contacts models.opencode.ai, gemini
  play.googleapis.com) all stop at the allowlist.
- **Why:** today our Seatbelt profile allows all network (the agents need
  their model APIs), so the base-URL pins, stripped variables and settings
  in step 9 are the only guard against traffic leaving for another host.
  Verified 2026-11-11: none of the six CLIs can be redirected by a worktree
  .env or the daemon's environment (redirect.live.test.ts), but that rests on
  each vendor's current behavior.
- **Done when:** a test shows each agent's request to a host outside its
  list is refused at the proxy, with the vendor's own requests still working.
- **Added:** 2026-11-11.
- **Update 2026-11-12:** the package installer already has its own small
  proxy (`installs/egress-proxy.ts`: CONNECT to registry.npmjs.org:443 only,
  and the installer's Seatbelt profile allows only that loopback port). The
  general per-agent proxy is still this item.

## Phase 1: dependent tasks see their dependency's work

- **What:** when a task depends on another, the dispatcher creates (or
  rebases) the dependent agent's worktree from the integration branch after
  the dependency is merged, so agents see each other's work in their own
  worktree and never read another agent's worktree (which every sandbox
  denies). Until then the demo's tester prompt carries the function's
  signature instead (a stopgap).
- **Why:** in the 2026-11-12 demo run agy, writing the test, tried to read
  src/todo.js, which existed only in Codex's worktree, and stopped.
- **Done when:** the demo's tester step works with the dependency's code in
  its worktree and no signature in its prompt.
- **Added:** 2026-11-12.

## Package installs: other package managers

- **What:** `request_install` supports npm only. pnpm, yarn, bun, pip/uv,
  cargo and go need the same treatment: typed fields, the daemon builds the
  command, an isolated config and cache, lockfile-only resolution first so
  the card shows the exact tree and install scripts, the installer sandbox,
  and the registry host on the proxy's list. Until then an agent's own
  package-manager command is refused (built in), so those projects cannot
  install anything.
- **Also:** a project `.npmrc` makes the installer refuse (it can set the
  registry, scripts or a shell); private registries need an owner-approved
  registry setting instead. Workspaces and git or URL dependencies fail at
  the proxy today.
- **Added:** 2026-11-12.

## Codex: leases granted after launch

- **What:** codex's write entries come from the agent's write leases at
  launch. A lease granted later is not in its profile, so a write there
  fails in the sandbox and codex asks; the policy engine allows a write in
  the lease, but whether codex then applies a patch outside its writable
  roots is unverified (needs a model turn). Restart the session with the new
  lease, or verify the approval path, once the dispatcher grants leases
  mid-session.
- **Added:** 2026-11-12.

## Token usage: unverified paths

- **Codex** turn usage comes from `thread/tokenUsage/updated` totals; the
  shape is from the generated protocol, not yet seen in a live turn, and a
  notification that arrives after `turn/completed` would count toward the
  next turn. **ACP agents:** agy sends per-turn usage on `session/prompt`
  (verified, recorded); grok, OpenCode and Gemini are unverified until a
  model turn, and record 0 tokens if they send none.
- **Added:** 2026-11-12.

## ACP agents: open items (step 9)

- **Our sandbox profile is macOS only** (`/usr/bin/sandbox-exec`, Seatbelt).
  Linux (bubblewrap or Landlock) and Windows need their own wrapper before an
  ACP agent can run there. Until then ACP agents are refused off macOS
  (`seatbeltAvailable`), never run unsandboxed.
- **Refusing agy when a repo has `.agents/` (or `.agent/`, `_agents/`,
  `_agent/`) will block many real repos**, since the folder is a cross-tool
  convention. Needs a better answer before the beta: for example run agy in
  a copy of the worktree without those folders, find an agy setting that
  ignores workspace customizations, or show the owner what the folder would
  load and ask.
- **agy's web tools (search_web, read_url_content, browser) have no switch we
  found.** Its "Internet Access Policy" lives in agy's own state, not in a
  file we could set. Until a model turn shows each web call arrives as a
  permission request (the model-turn live test asserts this), agy's web
  access is unverified. The egress proxy above closes it either way.
- **agy sometimes runs a shell command without asking.** In chat-mode live
  runs on 2026-11-13, agy 1.5.6 ran `cat README.md` (its `run_command` tool)
  with no `session/request_permission` in 2 of 3 runs; in the third it asked
  and our policy allowed it. **agy is disabled** (features.ts
  `DISABLED_AGENTS`): listed as "temporarily disabled", refused for new
  rooms and chat. Investigation on 2026-11-15:
  - **Ruled out, Auto mode.** agy's changelog says sessions with no saved
    mode start in Auto, which runs commands in agy's own terminal sandbox
    without asking and lets a Gemini Flash reviewer approve others. But on a
    Gemini API key Auto is not offered: `session/new` returns mode `default`
    with `default, accept-edits, plan` (probe, no model turn). As a guard,
    agy's launch now allows only `default` and `plan`
    (`allowedModes`), so a session in `auto` or `accept-edits` is refused.
  - **Ruled out, remembered approvals.** We answer `allow_once`; a second
    identical command asked again (model-turn probe).
  - **Ruled out, our Seatbelt profile alone.** Under our profile, in a plain
    folder, `cat`, `wc` and `ls` each asked (model-turn probe).
  - **Left: agy's built-in auto-run list.** Its binary carries
    `auto-command-config` with `sandbox_system_allowlist`: head, tail,
    mkdir, cd, cp, mv, cat, find, grep, rm, touch, less, clear, ls (and
    `system_allowlist`: cd), plus a `TerminalCommandAutoExecutionPolicy`
    (OFF/AUTO/EAGER), `autoExecutionPolicy`, `toolPermission` (`strict`) and
    `sandboxMode` settings keys. A command on that list may auto-run when agy
    believes its terminal sandbox is on. What switched it on in the chat runs
    (git worktree, board MCP server, longer sessions) is not reproduced yet.
  - **Before re-enabling:** (1) a tripwire in the ACP adapter: an `execute`
    tool call that starts or completes with no permission request for it
    stops the session and records an error; (2) find the settings values
    that turn auto-execution off (`autoExecutionPolicy`, `toolPermission:
    "strict"`) and write them into agy's app-owned settings each launch;
    (3) a model-turn live test in a real chat worktree with the board server
    that runs `cat`, `ls` and `rm` and asserts each one asks.
- **grok's web-tool switches are verified as accepted settings, not in a
  model turn.** Gemini's are verified from its outgoing request (the tools
  it offers the model). The model-turn live test checks no web tool runs
  without a policy request.
- **Model turns are unverified for all four** until the owner stores a key or
  signs in (agent-login): permission request shapes, interrupt.
- **Added:** 2026-11-11.

## Nightly compat job: model turns and agy

- **Model turns are not checked nightly.** The daemon reads API keys only
  from the OS keychain (rule 3), so CI needs a keychain step fed from repo
  secrets before the model-turn live tests can run there.
- **agy is not installed in CI**: no documented installer to pin. The sweep
  reports it as missing (`--allow-missing agy`).
- **The workflow runs once the repo has a GitHub remote.**
- **Added:** 2026-11-12.
