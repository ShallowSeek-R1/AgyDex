---
name: ad-plan
description: Plan in Antigravity or Codex according to the participation gear when the user invokes /ad-plan.
---

# Plan with Antigravity and Codex

1. Call AgyDex `open` with `mode: plan`. Pass `projectId` or `workspace` if the user specifies a target. Establish the goal, constraints, and testable acceptance criteria.
2. In gear 1, Antigravity clarifies intent and delegates discovery and planning to Codex. In gear 2, Antigravity leads native discovery and planning and can delegate detailed work to Codex. These gears can call `task(mode: 'plan')` for Codex native Plan in a read-only sandbox with configured MCP servers, plugins, and apps disabled.
3. In gears 3–4, Antigravity explores and plans natively. For complex or explicitly requested planning, Antigravity can send the plan summary and constraints to a separate `task(mode: 'review')` audit under the collaboration rules. The same audit applies to qualifying plans from gears 1–2. In gear 5, use native planning and zero Codex calls.
4. For delegated work, poll with `waitSeconds: 15` and the latest `sinceRevision`. When waiting, use the built-in `ask_question` popup for `needs_user_input` and relay the answers with `interact` to the matching `requestId`. Verify and triage any audit findings before adopting them.
5. Present the final plan and validation steps. When the user requests implementation, follow the gear-specific `ad` workflow.
