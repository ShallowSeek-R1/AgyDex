---
name: ad
description: Prepare a Codex delegation or continue an existing Codex task when explicitly invoked with /ad.
---

# Delegate to Codex

1. Call AgyDex `open` with `mode: delegate`. This enables the current Antigravity conversation.
2. Use the effective workspace and model settings returned by `open`. These include global defaults where the conversation has no override. Pass `projectId` or `workspace` to `open` if the user specifies a target.
3. For a legacy task, call `legacy` with `action: bind` and its known `threadId`. If the tool returns `needs_selection`, ask the user to pick a candidate with `ask_question` or in chat, then bind that `threadId`. Verify the last completed work and establish the remaining scope. If resume fails, explain why and request a separate handoff. Use `legacy` with `action: clear` before starting that new thread.
4. Use `execute` for changes, `inspect` for read-only work, or `review` for native Git review. Use `usePlan: true` for the selected plan and `imagePaths` for requested attachments. Call `steer` for an in-scope follow-up to a running turn. Start routine execution and steering directly. Mark destructive, irreversible, or high-risk work with `majorAction: true` so the Antigravity host can enforce approval. On `needs_confirmation`, resubmit the same request with `majorAction: true` for host approval.
5. Poll the same run with `waitSeconds: 15` and the latest `sinceRevision`. When waiting, call `interact`. On `needs_user_input`, always present the summary and choices in the built-in `ask_question` popup. Reply with `runId`, `requestId`, and the selected `decision` (`allow`, `decline`, or `allow_session` when offered) or `answers` keyed by question ID, such as `{"question-id":{"answers":["choice"]}}`. Check an unverified run for recovery before overlapping work. Request `includeDiff` when needed for verification.
6. Independently read the relevant workspace files and check the test evidence. Report results and the original or new Codex thread ID in chat.
