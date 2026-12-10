---
name: ad-bar
description: Open Codex配置, 参与度, quota, and 协作流, and enable delegation for this conversation until /ad-exit.
---

# AgyDex settings

Call AgyDex `bar` with `{}` immediately. It enables delegation for this conversation until `/ad-exit` and opens the AgyDex side panel. Reply concisely in one sentence unless the user also gave a task.

The side pane `+` menu opens **默认配置** and quota. Use **绑定当前对话** in a message-capable pane, or send `/ad-bar` in a conversation, to bind its settings and **协作流**. **返回对话** returns from **默认配置** to the bound conversation.

If the side panel is unavailable, present the returned projects, workspaces, and model options with `ask_question`, then call `bar` with `action: save`.
