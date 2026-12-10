# AgyDex 2.5.0

AgyDex connects an enabled Antigravity conversation to the local Codex App Server. It uses native sign-in and requires Node.js 22.13 or newer, the Codex CLI, and an Antigravity host with plugin hooks. The panel requires Antigravity App 2.34 or later with MCP Apps. AgyDex starts disabled in every conversation.

| Command | Purpose |
| --- | --- |
| `/ad` | Delegate a task or continue a bound Codex thread |
| `/ad-bar` | Enable delegation and open **Codex配置**, **参与度**, quota, and **协作流** |
| `/ad-plan` | Discuss requirements in Antigravity and request a read-only Codex plan |
| `/ad-schedule` | Create a conversation-scoped native timer |
| `/ad-exit` | Cancel the conversation's timers, interrupt Codex, and resume native Antigravity execution |

## Panel and defaults

Direct launches from the side pane **+** menu open **默认配置** and live quota. To bind the panel to a specific conversation, use `/ad-bar` there. The side pane offers **绑定当前对话** when the host can send that command. In a bound panel, use **默认配置** and **返回对话** to switch between views. **收起顶栏** expands **协作流**.

Use **保存默认配置** to save a preferred project, workspace, model, or reasoning effort. Adjusting **参与度** saves it in the current panel mode. The range spans **5%–100%** Antigravity (initial split 50% / 50%): the far left keeps Antigravity to minimal user chat while Codex handles everything else, and the far right (**100% / 0%**) switches to Antigravity native-only control where Codex accepts no tasks, steering, or dialogue. A conversation can choose its own scope, model, effort, and participation. Choose **跟随默认** in a bound conversation to use the model’s native reasoning effort. A different model also uses its native effort when no effort is specified.

## Connection routes

- **官方直连** uses the standard Codex configuration or an official fallback after a configured local endpoint becomes unreachable.
- **本地代理** uses reachable loopback listeners. For a custom provider, the bridge checks its active `base_url`. For the built-in provider, it checks `openai_base_url` and also considers `chatgpt_base_url` for non-API-key accounts. AgyDex rechecks the route between turns and on manual quota refresh when no other run holds a lock.
- **自定义端点** uses the configured remote endpoint or provider through the native connection.
- **未连接** appears before Codex connects or after it disconnects.

Official fallback requires a native ChatGPT or OpenAI API login. If a custom provider hides the account, the bridge checks for login under the official provider. If the configured default model is absent from the official catalog, AgyDex selects the catalog’s default. A retained custom `model_catalog_json` blocks automatic selection on fallback. Restore the local proxy or remove `model_catalog_json` from Codex configuration to use the official catalog.

## Delegation and recovery

Routine execution and steering start directly in an enabled conversation. Antigravity enforces host approval for high-risk tool calls and new schedules. Its `ask_question` popup handles Codex requests that arise during a turn. Writable tasks use native Codex permissions and approvals. Planning, inspection, and review use the read-only sandbox with configured MCP servers, plugins, and apps disabled. The bridge locks selected workspace roots against overlapping AgyDex writes. If `/ad-exit` reports `stop_unverified`, check the run until its terminal state is verified before resuming overlapping work.

For an existing task, invoke `/ad 继续旧任务` in the original conversation and provide the original Codex thread ID if available. The bridge verifies its workspace before binding. Confirm the remaining scope before submitting another turn. Polling reads the current run. Schedules use approved round limits and pause when verification or recovery is needed.
