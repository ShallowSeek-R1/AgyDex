export const DEFAULT_BALANCE = 50;
export const MIN_BALANCE = 5;
export const MAX_BALANCE = 100;

export function normalizeBalance(value) {
  if (value == null || value === '') return DEFAULT_BALANCE;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_BALANCE;
  const clamped = Math.min(MAX_BALANCE, Math.max(MIN_BALANCE, numeric));
  return Math.round(clamped / 5) * 5;
}

export function isNativeOnly(value) {
  return normalizeBalance(value) >= MAX_BALANCE;
}

export function balanceProfile(value) {
  const agyShare = normalizeBalance(value);
  const codexShare = 100 - agyShare;
  if (agyShare >= MAX_BALANCE) {
    return {
      agyShare, codexShare, tier: 'agy_only', nativeOnly: true,
      summary: 'Antigravity 原生全权接管 · Codex 完全静默',
      guidance: 'Participation is Antigravity 100% / Codex 0% (Antigravity native-only mode). Handle ALL work completely inside Antigravity using native tools only. Do NOT delegate any tasks, do NOT invoke agydex_bridge task, steer, legacy, or schedule, and do NOT converse with or send instructions to Codex.',
    };
  }
  if (agyShare <= 10) {
    return {
      agyShare, codexShare, tier: 'codex_max', nativeOnly: false,
      summary: 'Antigravity 仅最低限度对话 · Codex 承接全部任务',
      guidance: `Participation is Antigravity ${agyShare}% / Codex ${codexShare}% (Codex-maximum). Keep Antigravity strictly to minimal user chat, intent clarification, and relaying handoffs; offload virtually all file reading, searching, analysis, detailed planning, implementation, debugging, builds, tests, and audits to Codex.`,
    };
  }
  if (agyShare <= 25) {
    return {
      agyShare, codexShare, tier: 'codex_heavy', nativeOnly: false,
      summary: 'Codex 全面承接调研与执行',
      guidance: `Participation is Antigravity ${agyShare}% / Codex ${codexShare}% (Codex-heavy). Minimize Antigravity token usage: offload almost all reading, searching, analysis, implementation, debugging, builds, tests, and audits to Codex; keep Antigravity focused strictly on user dialogue, high-level planning, and handoffs.`,
    };
  }
  if (agyShare <= 44) {
    return {
      agyShare, codexShare, tier: 'codex_lean', nativeOnly: false,
      summary: 'Codex 承接多数中间工作',
      guidance: `Participation is Antigravity ${agyShare}% / Codex ${codexShare}% (Codex-leaning). Offload codebase exploration, large reads, log analysis, multi-file edits, builds, tests, and backend audits to Codex; keep Antigravity focused on planning, decisions, and concise verification.`,
    };
  }
  if (agyShare <= 55) {
    return {
      agyShare, codexShare, tier: 'balanced', nativeOnly: false,
      summary: 'Antigravity 规划 · Codex 执行',
      guidance: `Participation is Antigravity ${agyShare}% / Codex ${codexShare}% (balanced). Antigravity leads planning, user dialogue, and targeted verification; Codex handles execution, multi-file edits, builds, tests, and final backend audits.`,
    };
  }
  if (agyShare <= 74) {
    return {
      agyShare, codexShare, tier: 'agy_lean', nativeOnly: false,
      summary: 'Antigravity 分担调研与中间工作',
      guidance: `Participation is Antigravity ${agyShare}% / Codex ${codexShare}% (Antigravity-leaning, conserving Codex quota). Antigravity should directly handle planning, codebase exploration, file reading, documentation, and lightweight intermediate work using native tools, while delegating core implementation, heavy execution, and final backend audits to Codex.`,
    };
  }
  return {
    agyShare, codexShare, tier: 'agy_heavy', nativeOnly: false,
    summary: 'Antigravity 接管中间地带 · Codex 聚焦核心执行与审计',
    guidance: `Participation is Antigravity ${agyShare}% / Codex ${codexShare}% (Antigravity-heavy, strongly conserving Codex quota). Antigravity should directly handle planning, exploration, reading, analysis, documentation, and intermediate edits with native tools; reserve Codex strictly for core code execution and final backend audits.`,
  };
}
