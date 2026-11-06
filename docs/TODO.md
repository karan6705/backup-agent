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
