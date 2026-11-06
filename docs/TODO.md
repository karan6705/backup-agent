# Tracked TODOs

Work that is decided but waiting for a later step. Each item names the test
that will fail or must be un-skipped when it is done.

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
- **Windows:** the hook server listens on a named pipe, which Node cannot give
  an owner-only ACL. Verify the default pipe ACL before shipping on Windows.
- **Managed settings** (`/Library/Application Support/ClaudeCode/managed-settings.json`
  and the like) can set `disableAllHooks` or `allowManagedHooksOnly` and
  outrank `--settings`. The adapter should refuse to start when a managed
  policy would drop our hook; check what `system/init` or `--debug-file`
  reveals about it.
- **CLAUDE.md in a worktree** is still auto-loaded and agent-writable, so one
  agent could plant instructions for the next. Decide whether to deny writes
  to it or pass `--exclude-dynamic-system-prompt-sections` and our own prompt.
- **API key mode** (Phase 1): the key comes from the keychain into this
  agent's environment only (`claudeEnv` drops every inherited key today).
