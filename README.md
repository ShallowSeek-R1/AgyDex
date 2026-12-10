<div align="center">

<img src="plugin/assets/logo.png" alt="AgyDex Logo" width="112" height="112" />

# AgyDex

**风帆掌舵规划，船体稳健执行 —— 在 Google Antigravity 中无缝协同本地 OpenAI Codex**

<p>
  <img src="https://img.shields.io/badge/version-2.6.0-c65d3b?style=flat-square" alt="Version 2.6.0" />
  <img src="https://img.shields.io/badge/Antigravity-%E2%89%A52.34-3b6e8c?style=flat-square" alt="Antigravity >= 2.34" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-267352?style=flat-square" alt="Node.js >= 22.13" />
  <img src="https://img.shields.io/badge/license-MIT-30364e?style=flat-square" alt="MIT License" />
</p>

**简体中文** · [English](README.en.md) · [插件详细手册](plugin/README.md) · [桌面验收清单](ACCEPTANCE.md)

</div>

---

## 为什么做 AgyDex？

**AgyDex** 是一款简洁、轻量化的 **Google Antigravity** 协同插件，将 Antigravity 的对话编排与规划能力（风帆）与本地 **OpenAI Codex App Server** 的深度代码执行、原生沙箱与代码审计能力（船体）无缝衔接在一起。

- **轻量化、按对话显式开启**：零第三方 npm 依赖，基于 Node.js 内置 `node:sqlite` 运行；每个新对话默认关闭委派，不干扰日常原生使用，调用 `/ad-bar`、`/ad`、`/ad-plan` 或 `/ad-schedule` 才激活当前会话，随时 `/ad-exit` 秒切回原生模式。
- **五档参与度动态调节 Token 消耗**：在「`1 全权` · `2 均衡` · `3 执审` · `4 仅审` · `5 原生`」五个离散挡位间一键切换（默认 `2 均衡`），根据双端剩余额度实时分配工作量，并由桥接层强制执行各挡边界。
- **独立审计与分诊闭环**：复杂方案按需审计、实质代码变更后由 Codex 执行独立只读 `review`，Antigravity 对照源码与用户意图逐条核实（采纳修复有效问题、驳回误报、产品取舍弹窗确认），兼顾执行效率与交付质量。
- **零侵入原生能力**：可写任务完整继承你本机 `~/.codex/config.toml` 的原生沙箱、权限档、登录态与工具链；只读规划/调研/代码审查则自动隔离外部 MCP、插件与 Apps。

---

## 界面预览

<p align="center">
  <img src="docs/images/workspace-preview.png" alt="Antigravity 主对话与 AgyDex 侧边面板联动示意图" width="100%" />
  <br />
  <sub><b>桌面联动使用效果</b> · 左侧 Antigravity 正常对话与审计分诊，右侧 AgyDex 实时切换五档参与度、查看双端额度并回看 Agent 协作流</sub>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/panel-light.png" alt="AgyDex 浅色模式侧边面板" />
      <br />
      <sub><b>浅色模式</b> · 2 均衡 · Antigravity 四项 + Codex 双窗口配额圆环</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/panel-dark.png" alt="AgyDex 深色模式侧边面板" />
      <br />
      <sub><b>深色模式</b> · 4 仅审 · Codex 严格只读审计与对话式协作流</sub>
    </td>
  </tr>
</table>

---

## 五档参与度与审计闭环

点击面板顶部挡位按钮或拖动对波滑块即可实时切换分工，按两边额度灵活分配 Token 消耗（切换至权限更低挡位时，桥接层会自动中止不合规的运行中回合）：

| 挡位 | Antigravity 职责 | Codex 职责 | 桥接层硬拦截 | 典型适用场景 |
| --- | --- | --- | --- | --- |
| **1 全权** | 仅负责与用户对话、理解意图、转达审批弹窗与审计分诊 | 承接全部代码阅读、检索、规划、实现、测试与审计 | 放行全部模式 | Antigravity 额度紧张，希望最大化节省反重力 Token |
| **2 均衡**（默认） | 主导规划、任务拆解、管理、定向抽检与审计分诊 | 主导代码执行、多文件修改、测试与审计，必要时协同调研/规划 | 放行全部模式 | 日常开发默认推荐，兼顾编排质量与执行速度 |
| **3 执审** | 负责对话、全部代码阅读/检索、完整规划、文档与审计分诊 | **严格仅负责执行（`execute`）与只读审计（`review`）** | 硬禁 `inspect` / `plan` | 希望把 Codex 额度集中在核心编码与审计上 |
| **4 仅审** | 负责对话、调研、规划与**全部原生代码实现**，按审计结果自行修正 | **严格仅做独立只读审计（`review`）**（非 Git 目录自动只读回退） | 硬禁写入、`inspect` / `plan` / `steer` / 巡检 | Codex 额度偏紧，仅用其充当独立第二意见把关 |
| **5 原生** | 100% 原生接管全部工作 | 完全静默（零委派、零对话、冷启动零 RPC） | 硬禁全部 Codex 调用 | 临时完全切回 Antigravity 纯原生工作流 |

> **效率与质量平衡的审计策略**：纯问答、只读查询与单行/文案微调直接免审；复杂/多模块方案按需发只读 `review` 审规划；1–3 挡实质改动后与 4 挡每次实质改动后触发独立 `review`。Antigravity 逐条核实并一次性打包修复有效问题、简述理由驳回误报；默认 1 轮闭环，仅原审计含需实质修改的 P0/P1 时追加 1 次聚焦复审（上限 2 轮），避免死循环。

---

## 核心功能

| 模块 | 核心特性 |
| --- | --- |
| **五档参与度** | **1 全权**：Antigravity 负责对话、审批与审计分诊，Codex 承接其余工作。**2 均衡**：Antigravity 规划管理，Codex 执行审计。**3 执审**：Codex 仅执行与审计。**4 仅审**：Codex 仅提供只读审计。**5 原生**：Antigravity 独立完成任务。桥接层强制执行各档限制。 |
| **审计分诊** | 复杂任务可先审方案，实质变更后做独立审计。Antigravity 核实发现，合并修复有效问题并说明误报；仅在原审计发现需实质修复的 P0/P1 时复审一次。问答、只读查询和琐碎修改跳过审计。 |
| **双端额度与遥测** | 统一环形配额视图，同时展示 **Antigravity 四项配额**（`Gemini 周`、`Gemini 5h`、`Claude·GPT 周`、`Claude·GPT 5h`）与 **Codex 双窗口配额**（`5 小时`、`每周`），附带实时倒计时与 Token / 缓存命中率 / 上下文占比统计。 |
| **对话式协作流** | 在侧栏下半部分以 AGY / CDX 气泡形式实时记录每次委派、模型、推理强度、消耗 Token 与执行状态；支持 **收起顶栏** 放大浏览区域，并支持 **默认配置 / 返回对话** 一键切换。 |
| **原生权限与只读隔离** | 可写任务（`execute`）完整保留本机 Codex 的权限配置档（`default_permissions`）、沙箱策略和审批流；只读任务（`plan` / `inspect` / `review`）强制 `read-only` 沙箱并禁用已配置的 MCP servers、插件和 Apps，切回可写前自动解除订阅以完整恢复原生工具链。 |
| **宿主级安全门禁** | 常规范围内的执行与回合内补充指令（`steer`）直接丝滑推进；高风险/破坏性操作与新建巡检由 `PreToolUse` 触发 Antigravity **宿主强制弹窗确认**（不可绕过）；Codex 回合中提出的澄清问题与审批请求自动映射至内置 `ask_question` 弹窗。 |
| **智能路由与直连兜底** | 纯官方配置零探测、零覆写；若配置了本地回环代理（`openai_base_url` / `chatgpt_base_url` / 自定义 Provider），优先走本地代理；当本地监听不可达时自动验证原生官方登录并回退至官方直连，且在回合间隙自动检测恢复。 |
| **定时巡检与断线恢复** | 支持 `/ad-schedule` 基于 Antigravity 原生一次性计时器按核准轮数无人值守巡检，重启后可从持久化运行 ID 恢复核实，避免重复提交任务。 |

---

## 快速安装

### 环境要求

- **Node.js** `>= 22.13`（使用内置 `node:sqlite`，零第三方 npm 依赖）
- **Codex CLI**（已通过官方账号或你配置的方式完成登录，终端可执行 `codex`）
- **Google Antigravity**（桌面端 `>= 2.34` 以支持 MCP Apps 侧边面板与插件 Hooks）

### 方式一：让 Antigravity Agent 自动安装（最推荐）

直接打开一个 Antigravity 对话，把下面这段提示词复制发给 Agent，让它自动完成环境检查、拉取、校验与安装：

```text
请帮我安装 GitHub 仓库 https://github.com/ShallowSeek-R1/AgyDex.git 中的 AgyDex 插件，步骤如下：
1. 检查本机 Node.js 版本（需 >= 22.13）以及 codex CLI 是否可用；
2. 将该仓库克隆到本地临时目录。若 agy CLI 可用，先运行 `agy plugin validate ./plugin --strict`；
3. 优先用 `agy plugin install ./plugin` 安装。若安装命令不可用，将 ./plugin 的内容复制到 ~/.gemini/config/plugins/agydex/，确保清单直接位于 ~/.gemini/config/plugins/agydex/plugin.json；
4. 若 agy CLI 可用，用 `agy plugin list` 核实安装；否则直接检查清单位置。清理临时克隆目录，全程不要修改 ~/.codex/config.toml 或 ~/.gemini/config/config.json；
5. 完成后告诉我结果，并提醒我刷新 MCP Servers 中的 agydex_bridge（或重启 Antigravity）以生效。
```

### 方式二：通过 `agy` CLI 手动安装

```bash
# 1. 克隆仓库
git clone https://github.com/ShallowSeek-R1/AgyDex.git
cd AgyDex

# 2. 严格校验插件清单与目录结构
agy plugin validate ./plugin --strict

# 3. 安装插件到 Antigravity
agy plugin install ./plugin

# 4. 确认安装成功
agy plugin list
```

### 方式三：手动复制到插件目录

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
| `/ad-plan` | 按当前挡位进入只读规划：1–2 挡可由 Codex 只读 `Plan` 协同，3–5 挡由 Antigravity 原生规划，复杂方案可走独立只读审计 |
| `/ad-schedule` | 在 1–3 挡创建、恢复或取消带轮数上限的无人值守定时巡检（切至 4–5 挡自动暂停并阻止新建） |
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

- **Antigravity 额度紧张**：选择 **1 全权**，把代码阅读、检索、规划、改动和验证交给 Codex，最大程度降低反重力 Token 消耗。
- **希望省 Codex 额度同时保执行**：选择 **3 执审**，由 Antigravity 原生完成调研与规划，Codex 仅承担编码执行与审计。
- **只需要 Codex 提供第二意见**：选择 **4 仅审**，由 Antigravity 原生实现并核实审计发现。
- **暂时完全使用原生工具**：选择 **5 原生**。桥接会请求中止活动回合，并拦截新的 Codex 委派。

### 示例 3：复杂需求先规划再执行

```text
/ad-plan 重构缓存层以支持并发去重和过期回收，先不要改代码
```

1. Antigravity 与你对齐目标与约束（纯只读）。
2. 第 1–2 档可由 Codex 在隔离 MCP、插件和 Apps 的只读沙箱中规划，第 3–5 档由 Antigravity 原生规划。第 1–4 档可对复杂方案发起独立只读审计。
3. 确认方案后，回复「按计划开始实施」。Antigravity 按当前档位安排实现、验证及审计。

### 示例 4：秒切回原生模式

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
├── tests/agydex.test.mjs    # 135 项全链路自动化测试（无外网依赖）
├── docs/images/             # 脱敏桌面联动图与浅/深色面板预览图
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
