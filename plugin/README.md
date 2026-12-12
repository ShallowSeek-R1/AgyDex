# AgyDex 2.6.1

AgyDex connects an enabled Antigravity conversation to the local Codex App Server. It uses native sign-in and requires Node.js 22.13 or newer, the Codex CLI, and an Antigravity host with plugin hooks. The panel requires Antigravity App 2.34 or later with MCP Apps. AgyDex starts disabled in every conversation.

| Command | Purpose |
| --- | --- |
| `/ad` | Delegate a task or continue a bound Codex thread |
| `/ad-bar` | Enable delegation and open **Codex配置**, **参与度**, quota, and **协作流** |
| `/ad-plan` | Plan using the selected gear, with independent review when appropriate |
| `/ad-schedule` | Create a conversation-scoped native timer in gears 1–3 |
| `/ad-exit` | Cancel the conversation's timers, interrupt Codex, and resume native Antigravity execution |

## Panel and defaults

Direct launches from the side pane **+** menu open **默认配置** and live quota. To bind the panel to a specific conversation, use `/ad-bar` there. The side pane offers **绑定当前对话** when the host can send that command. In a bound panel, use **默认配置** and **返回对话** to switch between views. **收起顶栏** expands **协作流**.

Use **保存默认配置** to save a preferred project, workspace, model, or reasoning effort. Adjusting **参与度** saves the selected gear in the current panel mode. A bound conversation can choose its own scope, model, effort, and gear. Choose **跟随默认** for the model’s native reasoning effort.

| Gear | Division of work |
| --- | --- |
| 1 全权 | Antigravity handles dialogue, approvals, and audit triage. Codex handles exploration, planning, execution, tests, and reviews. |
| 2 均衡 (default) | Antigravity leads planning and management. Codex leads execution, tests, and reviews. |
| 3 执审 | Antigravity explores and plans natively. Codex tasks use `execute` or `review`. |
| 4 仅审 | Antigravity also implements natively. Codex accepts only read-only `review`. |
| 5 原生 | Antigravity handles the entire task natively. Codex accepts no delegation. |

Switching gears blocks newly disallowed tasks and steering immediately. Submitted turns finish with their workspace locks held. Use **中止** or `/ad-exit` to stop a turn immediately. Gears 4 and 5 block schedule creation and resumption and pause existing schedules before another round.

## Audit and triage

Review complex plans on demand and substantive changes after implementation. Skip pure Q&A, read-only queries, trivial edits, and user-exempted work. Antigravity verifies findings against the code and intent, batches accepted fixes, explains false alarms, and raises product trade-offs with the user. Gear 4 fixes findings natively. Use one audit-to-fix round by default, with one focused re-review only for non-trivial original P0/P1 fixes. Report the findings, fixes, and rejected items.

## Connection routes

- **官方直连** uses the standard Codex configuration or an official fallback after a configured local endpoint becomes unreachable.
- **本地代理** uses reachable loopback listeners. For a custom provider, the bridge checks its active `base_url`. For the built-in provider, it checks `openai_base_url` and also considers `chatgpt_base_url` for non-API-key accounts. AgyDex rechecks the route between turns and on manual quota refresh when no other run holds a lock.
- **自定义端点** uses the configured remote endpoint or provider through the native connection.
- **未连接** appears before Codex connects or after it disconnects.

Official fallback requires a native ChatGPT or OpenAI API login. If a custom provider hides the account, the bridge checks for login under the official provider. If the configured default model is absent from the official catalog, AgyDex selects the catalog’s default. A retained custom `model_catalog_json` blocks automatic selection on fallback. Restore the local proxy or remove `model_catalog_json` from Codex configuration to use the official catalog.

## Delegation and recovery

Routine execution and steering start directly in an enabled conversation. Antigravity enforces host approval for high-risk tool calls and new schedules. Its `ask_question` popup handles Codex requests that arise during a turn. Writable tasks use native Codex permissions and approvals. Planning, inspection, and review use the read-only sandbox with configured MCP servers, plugins, and apps disabled. The bridge locks selected workspace roots against overlapping AgyDex writes. If `/ad-exit` reports `stop_unverified`, check the run until its terminal state is verified before resuming overlapping work.

In gears 1–3, invoke `/ad` and ask to continue the existing task in the original conversation. Provide the original Codex thread ID if available. The bridge verifies its workspace before binding. Confirm the remaining scope before submitting another turn. Polling reads the current run. Schedules use approved round limits and pause when verification or recovery is needed.
