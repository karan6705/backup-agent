# compat-sweep

Checks that the vendor CLIs on this machine still match what Agent Rooms was
verified against (`compat-matrix.json`): claude, codex, grok, opencode,
gemini and agy.

```
pnpm --filter @agent-rooms/compat-sweep sweep                 # versions, binaries, flags
pnpm --filter @agent-rooms/compat-sweep sweep -- --live       # plus the no-cost live checks
pnpm --filter @agent-rooms/compat-sweep sweep -- --json
```

No model requests and no keys: the live checks start each agent under our
sandbox in a hostile worktree and run the API-redirect check with placeholder
keys. A version that differs from the matrix is a regression until someone
re-verifies the launch settings and updates the matrix.

The nightly GitHub Actions job (`.github/workflows/compat-nightly.yml`) runs
the same sweep on macOS with each CLI installed at its pinned version.

`sweep.ts` was originally forked from claw-orchestrator's `scripts/sweep.ts`
(MIT, Copyright (c) 2024 enderfga, see `LICENSE`) and rewritten for Agent
Rooms in Phase 0 step 10.
