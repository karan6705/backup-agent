# @agent-rooms/engine

Agent session wrappers (Claude stream-json, Codex app-server, ACP), the
workflow kernel with `human_gate`, the verification plane, the run ledger
and spend caps.

Forked from [claw-orchestrator](https://github.com/Enderfga/claw-orchestrator)
v7.15.0 (MIT). See `NOTICE` for what changed and `LICENSE` for the original
copyright notice.

## Fork baseline

The unchanged upstream copy (commit `d6c75b7`, claw-orchestrator v7.15.0 @
`158fae8`), built and tested on macOS with Node 24.2.0 on 2026-10-28:

| Test files | Tests | Passed | Failed | Skipped |
| ---------- | ----- | ------ | ------ | ------- |
| 97         | 2,139 | 2,126  | 8      | 5       |

All 8 failures are in `grok-session.test.ts`, the one-shot Grok wrapper that
the next commit removes. On this machine they trip the wrapper's guard against
read-only projects under the temp directory and its mocked-output ordering;
they are upstream behaviour, not something this fork changed.

After the removals and hardening, the engine suite is the remaining files plus
the new rule 7 and rule 8 tests (`lint-rules.test.ts`, `no-bypass.test.ts`).
