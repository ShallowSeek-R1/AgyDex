---
name: ad-schedule
description: Create, resume, cancel, or handle an explicitly authorized AgyDex conversation timer.
---

# Scheduled AgyDex checks

Gears 1–3 support new schedules and resuming paused schedules. Gears 4–5 pause scheduled delegation. For a new schedule, call AgyDex `open` with `mode: schedule` and check the returned participation gear. Establish the interval, workspace, goal, allowed actions, verifiable criteria, and round limit. Use read-only unless the user authorizes a specific write scope. Call `schedule` with `action: create`. The default limit is 6 rounds and the user can approve 1 to 24. For `/ad-schedule resume` or `/ad-schedule cancel`, call the corresponding action when permitted. Cancellation remains available for existing timers.

Antigravity’s host confirmation covers schedule creation and its requested scope. If creation returns `needs_confirmation`, submit the same create request through the Antigravity tool hook. An explicit resume uses the remaining approved rounds. At the round limit, cancel the old schedule and create a new one. Routine in-scope execution and steering outside a running schedule round can start directly.

Whenever a result includes a `timer` object, call the **native Antigravity schedule tool** with that exact object. Record the resulting native task ID using AgyDex `schedule`, `action: armed`, and the corresponding `wake`. Use native `manage_task` to cancel every distinct ID returned in `nativeTasksToCancel` or `nativeTaskToCancel`. Report any timer the host fails to cancel. Its old wake ID cannot start AgyDex work after the schedule pauses or is cancelled.

When the native timer delivers `AGYDEX_TIMER`, call `schedule` with `action: tick` and its wake ID. Poll with `waitSeconds: 15` and the latest `sinceRevision`. On pending requests, call `interact`. Use the built-in `ask_question` popup for `needs_user_input`, then relay the choice or answers to the matching `requestId`. Independently verify evidence before calling `schedule` with `action: result` and `verified: true`. After a restart, recover the run ID with `action: status`. Arm any returned timer. Report completion, interruption, exhausted rounds, or a user decision.
