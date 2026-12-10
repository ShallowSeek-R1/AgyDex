---
name: ad-plan
description: Coordinate Antigravity discovery and Codex's native Plan when the user invokes /ad-plan.
---

# Plan with Antigravity and Codex

1. Call AgyDex `open` with `mode: plan`. Pass `projectId` or `workspace` if the user specifies a target. Establish the goal, constraints, and testable acceptance criteria.
2. Use Antigravity's native planning workflow to inspect and discuss the requirements. If the host only exposes native Plan as a composer command, ask the user to run `/plan` for the discovery phase, then continue here once the requirements are settled. Treat that phase as read-only. Write artifacts only to Antigravity's artifact directory.
3. Share the requirements with the user and call `task` with `mode: plan` and the agreed requirements. Codex plans in a read-only sandbox with configured MCP servers, plugins, and apps disabled.
4. Poll with `waitSeconds: 15` and the latest `sinceRevision`. When waiting, call `interact`. For `needs_user_input`, use the built-in `ask_question` popup. Relay the answers to the matching `requestId`. Report unavailable native Plan or a completed turn that produced no final plan.
5. Present Codex's final plan and validation steps. When the user requests implementation, follow the `ad` skill's execution workflow in the enabled conversation.
