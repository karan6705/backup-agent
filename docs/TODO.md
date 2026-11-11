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

## Wire the merge check into the merge step

- **What:** the integrator (Phase 1 merge queue) must call `mergeFlags()` from
  `packages/daemon/src/policy/paths.ts` on every branch it is about to merge,
  with the file contents before and after, and put each flag on the merge
  approval card. Flagged: `.gitattributes`, CI workflow files, and changed
  `package.json` scripts.
- **Why:** these pass acceptance checks yet can run code later (filter and diff
  drivers, CI with repository secrets, install and test scripts).
- **Done when:** the skipped test `the merge step shows every merge flag on the
  approval card` in `packages/daemon/src/__tests__/merge-flags.todo.test.ts`
  is written against the real merge step and passes.
- **Added:** 2026-11-06, after step 5.

## Lease renewal

- **What:** agents may ask through the Team Board; only the coordinator grants
  a renewal, and it never takes a lease past 4 hours from its first grant.
- **Done when:** the dispatcher step adds `LeaseManager.renew` with tests for
  both limits.
- **Added:** 2026-11-06.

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

- **Verification after report_done:** the task moves to `verifying` and the
  board calls its done listeners, but nothing listens yet. The integrator
  (merge queue with acceptance checks) is what marks a task `done` or
  `failed`.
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
  read_inbox. The dispatcher should deliver missed messages when it starts the
  agent.

## Codex adapter: open items (codex 0.165.0)

- **Turn-level checks need the owner's key.** Store it once
  (`pnpm --filter @agent-rooms/daemon keys set openai`), then run
  `pnpm --filter @agent-rooms/daemon test:live`. That runs the Phase 0 exit
  test and shows how codex asks before a Team Board call under
  `default_tools_approval_mode = "prompt"` (the adapter expects
  `mcpServer/elicitation/request` and reads the tool name from `_meta`).
- **Writes inside the worktree are not asked about.** Under on-request,
  codex writes in its writable roots without a request, so the lease is
  checked after the fact. Wire the diff_policy check at report_done (with the
  merge step) so an out-of-lease change fails the task.
- **Codex skills load even in untrusted projects.** Agent writes to
  `.agents/**` and any `SKILL.md` are denied; the owner's committed skills
  still load.
- **The engine's PersistentCodexAppSession** (from Claw) predates 0.165.0 (its
  permissions reply lacks the required `scope`). The daemon uses the new
  adapter; remove or update the engine wrapper.

## Remote feature flags

- **What:** subscription modes are behind local per-vendor flags
  (`packages/daemon/src/features.ts`: on in development, Codex and Grok off in
  release builds). CLAUDE.md wants remote flags that can turn a vendor off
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
