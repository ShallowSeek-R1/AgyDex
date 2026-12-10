---
name: ad-exit
description: Stop Codex delegation and native timers for the current conversation and return immediately to Antigravity native mode when invoked with /ad-exit.
---

# Stop and exit

The PreInvocation hook disables AgyDex delegation immediately on `/ad-exit`. If the hook reports an active or unverified `runId`, call `agydex_bridge.exit({})` and cancel any `nativeTaskToCancel` with native `manage_task`. If the response is `stop_unverified`, poll the same run and report its remaining lock. Resume overlapping Antigravity work once the terminal state is verified. For an idle conversation, follow the hook’s timer cancellation and native handoff instructions.
