# compat-sweep

Nightly check that the vendor CLIs we spawn still accept the flags and
protocol fields our adapters use, against the versions pinned in the
compatibility matrix.

`sweep.ts` is forked from claw-orchestrator's `scripts/sweep.ts` (MIT,
Copyright (c) 2024 enderfga, see `LICENSE`). It still points at the removed
engine wrappers and is reworked in Phase 0 step 10 for claude, codex, grok and
opencode.
