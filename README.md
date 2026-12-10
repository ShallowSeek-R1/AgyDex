<div align="center">

<img src="plugin/assets/logo.png" alt="AgyDex Logo" width="112" height="112" />

# AgyDex

**风帆掌舵规划，船体稳健执行 —— 在 Google Antigravity 中无缝协同本地 OpenAI Codex**

<p>
  <img src="https://img.shields.io/badge/version-2.5.0-c65d3b?style=flat-square" alt="Version 2.5.0" />
  <img src="https://img.shields.io/badge/Antigravity-%E2%89%A52.34-3b6e8c?style=flat-square" alt="Antigravity >= 2.34" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-267352?style=flat-square" alt="Node.js >= 22.13" />
  <img src="https://img.shields.io/badge/license-MIT-30364e?style=flat-square" alt="MIT License" />
</p>

**简体中文** · [English](README.en.md) · [插件详细手册](plugin/README.md) · [桌面验收清单](ACCEPTANCE.md)

</div>

---

## 为什么做 AgyDex？

**AgyDex** 是一款面向 **Google Antigravity** 的开源协同插件，将 Antigravity 的对话编排、架构规划能力（风帆）与本地 **OpenAI Codex App Server** 的深度代码执行、原生沙箱和代码审计能力（船体）无缝衔接在一起。

- **按对话显式开启**：每个新对话默认关闭委派，不干扰日常原生使用；调用 `/ad-bar`、`/ad`、`/ad-plan` 或 `/ad-schedule` 才激活当前会话，随时 `/ad-exit` 秒切回 Antigravity 原生模式。
- **动态调节参与度（5%–100%）**：根据两边模型剩余额度实时拖动滑块，自由在「Codex 全面承接」与「Antigravity 原生全权接管（Codex 零执行、零对话）」之间切换。
- **零侵入原生能力**：可写任务完整继承你本机 `~/.codex/config.toml` 的原生沙箱、权限档、登录态与工具链；只读规划/调研/代码审查则自动隔离外部 MCP、插件与 Apps。

---

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/panel-light.png" alt="AgyDex 浅色模式侧边面板" />
      <br />
      <sub><b>浅色模式</b> · 平衡态（50% / 50%）· 四项 Antigravity + 双窗口 Codex 配额圆环</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/panel-dark.png" alt="AgyDex 深色模式侧边面板" />
      <br />
      <sub><b>深色模式</b> · 原生全权接管（100% / 0%，Codex 完全静默）· 对话式协作流</sub>
    </td>
  </tr>
</table>

---

## 核心功能

| 模块 | 核心特性 |
| --- | --- |
| **参与度控制（5%–100%）** | 拖动对波进度条实时调整分工：**最左侧（5%–10%）** Antigravity 仅承担最低限度对话与中转，Codex 承接全部调研/编码/测试；**中间（50%）** 风帆规划 + 船体执行；**最右侧（100% / 0%）** 桥接与 Hook 双重硬拦截，Codex 不执行任何操作、不接受委派也不对话，由 Antigravity 纯原生全权控制。 |
| **双端额度与遥测** | 统一环形配额视图，同时展示 **Antigravity 四项配额**（`Gemini 周`、`Gemini 5h`、`Claude·GPT 周`、`Claude·GPT 5h`）与 **Codex 双窗口配额**（`5 小时`、`每周`），附带实时倒计时与 Token / 缓存命中率 / 上下文占比统计。 |
| **对话式协作流** | 在侧栏下半部分以 AGY / CDX 气泡形式实时记录每次委派、模型、推理强度、消耗 Token 与执行状态；支持 **收起顶栏** 放大浏览区域，并支持 **默认配置 / 返回对话** 一键切换。 |
| **原生权限与只读隔离** | 可写任务（`execute`）完整保留本机 Codex 的权限配置档（`default_permissions`）、沙箱策略和审批流；只读任务（`plan` / `inspect` / `review`）强制 `read-only` 沙箱并禁用已配置的 MCP servers、插件和 Apps，切回可写前自动解除订阅以完整恢复原生工具链。 |
| **宿主级安全门禁** | 常规范围内的执行与回合内补充指令（`steer`）直接丝滑推进；高风险/破坏性操作与新建巡检由 `PreToolUse` 触发 Antigravity **宿主强制弹窗确认**（不可绕过）；Codex 回合中提出的澄清问题与审批请求自动映射至内置 `ask_question` 弹窗。 |
| **智能路由与直连兜底** | 纯官方配置零探测、零覆写；若配置了本地回环代理（`openai_base_url` / `chatgpt_base_url` / 自定义 Provider），优先走本地代理；当本地监听不可达时自动验证原生官方登录并回退至官方直连，且在回合间隙自动检测恢复。 |
| **旧线程续接与定时巡检** | 支持 `/ad 继续旧任务` 校验工作区后接续原有 Codex 线程；支持 `/ad-schedule` 基于 Antigravity 原生一次性计时器按核准轮数无人值守巡检，重启后可从持久化运行 ID 恢复核实。 |

---

## 工作架构

```mermaid
flowchart LR
    U["用户对话 (Antigravity)"] -->|"/ad-bar · /ad · /ad-plan · /ad-exit"| H["Lifecycle Hooks\nPreInvocation & PreToolUse"]
    H -->|"宿主票据 / 强制确认 / 参与度注入"| M["agydex_bridge\nMCP Server & MCP App 侧栏"]
    M <-->|"状态 · 写锁 · 默认配置"| DB[("SQLite Runtime\nsessions & tickets")]
    M <-->|"JSON-RPC over stdio\n(原生登录 · 自动路由回退)"| C["本地 Codex App Server\n(只读隔离 / 原生可写沙箱)"]
    M -->|"agy usage --json"| Q["Antigravity & Codex\n统一配额遥测"]
```

---

## 快速安装

### 环境要求

- **Node.js** `>= 22.13`（使用内置 `node:sqlite`，零第三方 npm 依赖）
- **Codex CLI**（已通过官方账号或你配置的方式完成登录，终端可执行 `codex`）
- **Google Antigravity**（桌面端 `>= 2.34` 以支持 MCP Apps 侧边面板与插件 Hooks）

### 方式一：通过 `agy` CLI 安装（推荐）

```bash
# 1. 克隆仓库
git clone https://github.com/<你的用户名>/AgyDex.git
cd AgyDex

# 2. 严格校验插件清单与目录结构
agy plugin validate ./plugin --strict

# 3. 安装插件到 Antigravity
agy plugin install ./plugin

# 4. 确认安装成功
agy plugin list
```

### 方式二：手动复制到插件目录

将仓库中的 `plugin/` 文件夹内容直接复制到 Antigravity 插件目录：

- **Windows**：`%USERPROFILE%\.gemini\config\plugins\agydex\`
- **macOS / Linux**：`~/.gemini/config/plugins/agydex/`

安装或更新完成后，在 Antigravity 的 **MCP Servers** 设置中刷新 `agydex_bridge`（或重启 Antigravity）即可生效。

---

## 指令速查

| 指令 | 说明 |
| --- | --- |
| `/ad-bar` | 启用当前对话的 AgyDex 委派，并在右侧栏打开 **Codex配置**、**参与度**、**额度与遥测** 与 **协作流** |
| `/ad` | 显式启用当前对话并委派 Codex 执行任务 |
| `/ad 继续旧任务` | 列出当前项目/工作区匹配的既有 Codex 线程，核验后绑定并续接 |
| `/ad-plan` | 进入双阶段只读规划：Antigravity 澄清需求 → Codex 原生只读 `Plan` 输出完整方案 |
| `/ad-schedule` | 创建、恢复或取消带轮数上限的无人值守定时巡检 |
| `/ad-exit` | 立即关闭当前对话委派，中止活跃回合、取消巡检计时器并切回 Antigravity 原生执行模式 |

> **小提示**：你也可以直接点击 Antigravity 右侧栏的 **`+`** 菜单打开 **AgyDex** 查看实时配额并编辑 **默认配置**；在对话侧栏中点击 **绑定当前对话** 即可一键发送 `/ad-bar` 绑定当前会话。

---

## 使用示例

### 示例 1：开箱即用的日常开发协作

1. 在对话中输入：
   ```text
   /ad-bar
   ```
   AgyDex 会自动为当前对话启用委派，并在右侧打开控制面板，继承你的默认项目、模型、推理强度和参与度配置。
2. 之后直接像平时一样自然对话即可（无需每次重复输入 `/ad`）：
   ```text
   帮我排查登录态刷新失败的原因，修复后补齐单元测试并跑一遍测试。
   ```
   Antigravity 会按当前 **参与度** 自动与 Codex 协作：调研定位 → 修改代码 → 运行测试 → 返回结果与变更摘要，全过程可在右侧 **协作流** 气泡中直观查看。

### 示例 2：根据额度动态调节参与度

- **Antigravity 额度紧张 / Codex 额度充裕**：把 **参与度** 滑块拖向最左侧（`5% / 95%`），Antigravity 仅保留最低限度对话与指令转发，几乎全部代码阅读、检索、改动和验证都交由 Codex。
- **Codex 额度耗尽 / 想临时纯原生处理**：把 **参与度** 滑块拖到最右侧（`100% / 0%`），Codex 会立即停止运行并被桥接层硬拦截，不接受任何任务或对话，整个会话切换为 Antigravity 100% 原生控制；随时把滑块左移即可恢复协同。

### 示例 3：复杂需求先规划再执行

```text
/ad-plan 重构缓存层以支持并发去重和过期回收，先不要改代码
```

1. Antigravity 与你对齐目标与约束（纯只读）。
2. Codex 在隔离外部 MCP/插件的只读沙箱中调用原生 `Plan` 生成可执行方案；如遇设计分歧，会通过 Antigravity 内置 `ask_question` 弹窗向你确认。
3. 方案确认后，只需回复「按计划开始实施」，即可在同一对话无缝进入可写执行并运行 `review` 代码审计。

### 示例 4：续接历史 Codex 会话

```text
/ad 继续旧任务
```

或直接附带线程 ID：

```text
/ad 继续旧任务，线程 ID 是 <thread-id>，继续补完剩余的集成测试
```

AgyDex 会先校验该线程与当前选定项目/工作区是否一致，确认后绑定并在原上下文基础上继续推进。

### 示例 5：秒切回原生模式

```text
/ad-exit
```

- 当没有正在运行的 Codex 任务或巡检计时器时，由 `PreInvocation` Hook 直接完成关闭与提示，**零模型回合消耗，瞬间切回原生模式**。
- 也可以直接带新任务一起发送，例如 `/ad-exit 接下来你直接帮我整理这份会议纪要`，Antigravity 会先关闭委派并立刻用原生工具处理后续请求。

---

## 连接路由与兜底机制

面板顶栏会实时显示当前 Codex 连接状态：

| 状态标签 | 含义与行为 |
| --- | --- |
| **官方直连** | 使用标准 Codex 官方配置（零 TCP 探测、零配置覆写），或在本地代理不可达时已自动回退到原生官方端点。 |
| **本地代理** | 检测到配置了本地回环地址（`localhost` / `127.0.0.0/8` / `::1`）且监听正常，直接保持原有代理连接。 |
| **自定义端点** | 配置了远端自定义接口或自定义 Provider，直接沿用原配置，不探测无关的陈旧内置地址。 |
| **未连接** | 尚未建立连接或 App Server 已断开。 |

> **自动回退说明**：当你平时使用本地代理、偶尔未启动代理软件时，AgyDex 会先检测活跃回环端口；若不可达，会自动在官方 `openai` Provider 下核验你的本机 ChatGPT 或 API Key 登录并无缝切换至官方直连。待你在回合间隙重新启动本地代理后，也会安全感知并恢复代理路由。

---

## 目录结构与开发测试

```text
AgyDex/
├── plugin/                  # 可直接安装的 Antigravity 插件目录
│   ├── plugin.json          # 插件清单与元信息
│   ├── mcp_config.json      # agydex_bridge MCP 服务器入口配置
│   ├── hooks.json           # PreInvocation / PreToolUse 生命周期钩子配置
│   ├── assets/logo.png      # 插件图标（512×512，零元数据）
│   ├── bridge/              # MCP Server、路由探测、权限策略、配额遥测与巡检调度
│   ├── hooks/session.mjs    # 会话激活、参与度注入与宿主强制审批钩子
│   ├── ui/panel.html        # 零外部依赖单文件 MCP App 侧栏面板
│   ├── rules/AGENTS.md      # 协同行为规范
│   └── skills/              # /ad、/ad-bar、/ad-plan、/ad-schedule、/ad-exit 技能定义
├── tests/agydex.test.mjs    # 106 项全链路自动化测试（无外网依赖）
├── docs/images/             # 脱敏面板预览图
├── ACCEPTANCE.md            # 桌面端与 Codex App Server 验收清单
└── LICENSE                  # MIT License
```

在仓库根目录运行本地自动化验证：

```bash
# 运行全部自动化单元测试
node --test tests/agydex.test.mjs

# 严格校验插件规范
agy plugin validate ./plugin --strict
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
