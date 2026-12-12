<div align="center">

<img src="plugin/assets/logo.png" alt="AgyDex Logo" width="112" height="112" />

# AgyDex

**Sail to plan, hull to ship — a clean, lightweight collaboration plugin bridging Google Antigravity and local OpenAI Codex.**

<p>
  <img src="https://img.shields.io/badge/version-2.6.1-c65d3b?style=flat-square" alt="Version 2.6.1" />
  <img src="https://img.shields.io/badge/Antigravity-%E2%89%A52.34-3b6e8c?style=flat-square" alt="Antigravity >= 2.34" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-267352?style=flat-square" alt="Node.js >= 22.13" />
  <img src="https://img.shields.io/badge/license-MIT-30364e?style=flat-square" alt="MIT License" />
</p>

[简体中文](README.md) · **English** · [Plugin Reference](plugin/README.md) · [Acceptance Checklist](ACCEPTANCE.md)

</div>

---

## Overview

**AgyDex** is a clean, lightweight open-source **Google Antigravity** plugin that connects Antigravity’s conversational planning and orchestration (the sail) with a local **OpenAI Codex App Server** for deep code execution, native sandboxing, and backend audits (the hull).

- **Lightweight & conversation-scoped opt-in**: Zero third-party npm dependencies (built on Node.js `node:sqlite`). Disabled by default in every new conversation; enable explicitly with `/ad-bar`, `/ad`, `/ad-plan`, or `/ad-schedule`, and return instantly to native mode via `/ad-exit`.
- **Five participation gears for dynamic token control**: Switch cleanly across `1 Full Codex`, `2 Balanced` (default), `3 Execute & Audit`, `4 Audit Only`, and `5 Native Only` to shift token consumption between Antigravity and Codex on the fly, backed by hard bridge enforcement.
- **Independent audit & triage loop**: Audit complex plans on demand and run independent read-only Codex `review` after substantive changes. Antigravity verifies each finding against actual code and user intent, batches valid fixes, rejects false alarms with reasons, and caps convergence at 2 rounds.
- **Zero-intrusion native permissions**: Writable tasks honor your native `~/.codex/config.toml` permissions and login, while read-only turns isolate external MCP servers, plugins, and apps.

---

## Panel Preview

<p align="center">
  <img src="docs/images/workspace-preview.png" alt="Google Antigravity chat alongside AgyDex v2.6.1 side panel" width="100%" />
  <br />
  <sub><b>Workspace Showcase</b> · Antigravity main conversation and audit triage on the left; live AgyDex 5-gear control, dual-provider quota rings, and collaboration stream on the right</sub>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/panel-light.png" alt="AgyDex Light Side Panel" />
      <br />
      <sub><b>Light Theme</b> · Gear 2 Balanced · 4 Antigravity + 2 Codex Quota Rings</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/panel-dark.png" alt="AgyDex Dark Side Panel" />
      <br />
      <sub><b>Dark Theme</b> · Gear 4 Audit Only · Independent Review & Collaboration Stream</sub>
    </td>
  </tr>
</table>

---

## Five Participation Gears & Audit Loop

| Gear | Antigravity Role | Codex Role | Bridge Hard Enforcement |
| --- | --- | --- | --- |
| **1 全权 (Full Codex)** | User dialogue, intent clarification, host approvals, audit triage | All reading, search, planning, implementation, tests, and audits | All modes allowed |
| **2 均衡 (Balanced, default)** | Planning, task breakdown, orchestration, targeted verification, audit triage | Execution, multi-file edits, builds/tests, audits (plus heavy research/planning as needed) | All modes allowed |
| **3 执审 (Execute & Audit)** | Dialogue, codebase exploration, planning, docs, audit triage | Strictly `execute` and read-only `review` | Blocks `inspect` and `plan` |
| **4 仅审 (Audit Only)** | Dialogue, exploration, planning, native implementation, tests, audit triage & fixes | Strictly read-only `review` (with read-only fallback outside Git repos) | Blocks writes, `inspect`, `plan`, `steer`, schedules, legacy bind |
| **5 原生 (Native Only)** | Handles 100% of work natively | Completely silent (zero delegation, zero Codex RPCs) | Blocks all Codex calls |

---

## Key Features

| Area | Highlights |
| --- | --- |
| **Participation gears** | **1 Full Codex** keeps Antigravity on dialogue, approvals, and audit triage. **2 Balanced** puts Antigravity in charge of planning and Codex in charge of execution and audits. **3 Execute & Audit** limits Codex to those two modes. **4 Audit Only** allows read-only Codex reviews. **5 Native Only** keeps work in Antigravity. The bridge enforces each gear. |
| **Audit triage** | Audit complex plans on demand and substantive changes after implementation. Antigravity verifies findings, batches accepted fixes, and explains false alarms. One focused re-review is reserved for non-trivial fixes to original P0/P1 findings. Skip audits for Q&A, read-only queries, and trivial edits. |
| **Unified Quota & Telemetry** | Circular quota rings for all four **Antigravity** buckets (`Gemini Weekly`, `Gemini 5h`, `Claude·GPT Weekly`, `Claude·GPT 5h`) alongside both **Codex** windows (`5h`, `Weekly`), complete with live reset countdowns, token totals, cache hit rates, and context utilization. |
| **Conversational Collaboration Stream** | Chat-bubble history of Antigravity ↔ Codex exchanges showing task kind, model, reasoning effort, token usage, and live execution phase, with a collapsible top bar and a **Defaults / Back to Conversation** toggle. |
| **Native Permissions & Read-Only Isolation** | Writable runs (`execute`) preserve native Codex `default_permissions` profiles, sandbox settings, and approvals. Read-only runs (`plan`, `inspect`, `review`) enforce `read-only` sandboxing with configured MCP servers, plugins, and apps disabled — and unsubscribe before resuming writable turns so native tools restore cleanly. |
| **Host-Backed Safety Gates** | Routine in-scope execution and mid-turn steering run without friction. High-risk/destructive operations and new schedules trigger Antigravity’s host-enforced `force_ask` confirmation bound to the exact argument digest. Mid-turn Codex questions and approvals open Antigravity’s native `ask_question` popup. |
| **Smart Routing & Official Fallback** | Pure official configurations run with zero TCP probes and zero CLI overrides. Local loopback proxies (`localhost`, `127.0.0.0/8`, `::1`) are used natively when reachable; if unreachable, AgyDex verifies your native official login (even when a custom provider sets `requires_openai_auth = false`) and falls back cleanly to official endpoints, rechecking health safely between turns. |
| **Scheduled Check-ins & Recovery** | Run bounded unattended check-ins with `/ad-schedule` backed by Antigravity native one-shot timers, with persisted run recovery across bridge restarts. |

---

## Installation

### Prerequisites

- **Node.js** `>= 22.13` (zero npm dependencies; uses built-in `node:sqlite`)
- **Codex CLI** installed and signed in (`codex` available on `PATH`)
- **Google Antigravity** `>= 2.34` (with MCP Apps and plugin hooks support)

### Option 1: Let Antigravity Agent Install It Automatically (Recommended)

Open a new Antigravity conversation and paste this prompt directly to let the agent verify prerequisites, validate, and install AgyDex for you:

```text
Please install the AgyDex plugin from https://github.com/ShallowSeek-R1/AgyDex.git by following these steps:
1. Verify that Node.js (>= 22.13) and the `codex` CLI are available on this machine.
2. Clone the repository into a temporary local directory. If the agy CLI is available, run `agy plugin validate ./plugin --strict`.
3. Run `agy plugin install ./plugin` when available. Otherwise copy the contents of `./plugin` into `~/.gemini/config/plugins/agydex/` so the manifest is directly at `~/.gemini/config/plugins/agydex/plugin.json`.
4. Verify the installation with `agy plugin list` when the agy CLI is available, or check the manifest location directly. Clean up the temporary clone. Do NOT modify `~/.codex/config.toml` or `~/.gemini/config/config.json`.
5. Report the result and remind me to refresh `agydex_bridge` in MCP Servers (or restart Antigravity).
```

### Option 2: Install via `agy` CLI

```bash
# 1. Clone the repository
git clone https://github.com/ShallowSeek-R1/AgyDex.git
cd AgyDex

# 2. Strictly validate the plugin bundle
agy plugin validate ./plugin --strict

# 3. Install into Antigravity
agy plugin install ./plugin

# 4. Verify installation
agy plugin list
```

### Option 3: Manual Installation

Copy the contents of `plugin/` into your Antigravity plugins directory:

- **Windows**: `%USERPROFILE%\.gemini\config\plugins\agydex\`
- **macOS / Linux**: `~/.gemini/config/plugins/agydex/`

Then refresh `agydex_bridge` in **MCP Servers** (or restart Antigravity).

---

## Slash Commands

| Command | Description |
| --- | --- |
| `/ad-bar` | Enable delegation for the current conversation and open **Codex配置**, **参与度**, quota telemetry, and **协作流** in the side pane |
| `/ad` | Enable delegation and hand off tasks to Codex |
| `/ad-plan` | Plan according to the active gear (Codex read-only `Plan` available in gears 1–2; native planning in gears 3–5; optional `review` audit on complex plans) |
| `/ad-schedule` | Create, resume, or cancel an approved periodic check in gears 1–3 (gears 4–5 pause and block new schedules) |
| `/ad-exit` | Disable delegation, interrupt active turns / cancel timers, and resume native Antigravity mode |

> **Tip**: You can also open **AgyDex** from the side pane’s **`+`** menu to view live quota and edit **Global Defaults**, then click **绑定当前对话** to bind the current conversation via `/ad-bar`.

---

## Usage Examples

### 1. Everyday Delegation
Run `/ad-bar` once in a conversation to activate delegation and open the side panel. After that, write natural prompts normally:
```text
Investigate why session refresh fails on reconnect, fix the root cause, and add regression tests.
```
Antigravity orchestrates and reviews while Codex reads, edits, and tests inside your selected project — with every turn logged in the side panel’s collaboration stream.

### 2. Adjusting Participation on the Fly
- Choose **1 全权** to delegate exploration, planning, edits, and testing to Codex when conserving Antigravity quota.
- Choose **3 执审** to handle exploration and planning in Antigravity while reserving Codex strictly for execution and review.
- Choose **4 仅审** for an independent Codex review while Antigravity implements and triages findings natively.
- Choose **5 原生** to work in Antigravity. New delegation is blocked immediately. Wait for any submitted turn to finish before starting overlapping work, or use **中止** to interrupt it.

### 3. Plan Before Implementing
```text
/ad-plan Refactor the caching layer for request coalescing and bounded eviction
```
Codex can plan in gears 1–2. In gears 3–5, Antigravity plans natively. Gears 1–4 can use an independent read-only `review` for qualifying plans and substantive changes.

### 4. Instant Exit to Native Mode
```text
/ad-exit
```
When idle, the `PreInvocation` hook disables delegation immediately with zero extra LLM turns. You can also append a follow-up request directly (e.g., `/ad-exit Summarize these release notes`) so Antigravity handles it natively in the same turn.

---

## Development & Verification

```bash
# Run the full automated test suite (159 tests, offline, disposable SQLite & mocked RPC)
node --test tests/agydex.test.mjs

# Validate plugin manifest, hooks, skills, and MCP config
agy plugin validate ./plugin --strict
```

See [plugin/README.md](plugin/README.md) for detailed routing/fallback behavior and [ACCEPTANCE.md](ACCEPTANCE.md) for the desktop acceptance checklist.

---

## License

Released under the [MIT License](LICENSE).
