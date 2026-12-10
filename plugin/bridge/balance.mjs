export const DEFAULT_BALANCE = 50;
export const MIN_BALANCE = 10;
export const MAX_BALANCE = 100;

const allModes = Object.freeze(['inspect', 'plan', 'execute', 'review']);

export const BALANCE_LEVELS = Object.freeze([
  {
    level: 1, tier: 'codex_full', balance: MIN_BALANCE, label: '全权', name: 'Codex 全权',
    summary: 'Antigravity 仅对话理解意图 · 其余全部交给 Codex',
    allowedModes: allModes,
    guidance: 'Antigravity handles only user dialogue, intent clarification, host popups and approvals, and synthesizing and triaging audit findings. Delegate all reading, searching, analysis, planning, implementation, testing, and audits to Codex.',
  },
  {
    level: 2, tier: 'balanced', balance: DEFAULT_BALANCE, label: '均衡', name: '均衡协作',
    summary: 'Antigravity 规划管理 · Codex 执行审计',
    allowedModes: allModes,
    guidance: 'Antigravity leads planning, task breakdown, management, targeted verification, and audit triage. Codex leads execution, multi-file edits, builds, tests, and audits, and can assist with heavy research or planning.',
  },
  {
    level: 3, tier: 'exec_audit', balance: 70, label: '执审', name: '仅执行与审计',
    summary: 'Codex 严格仅执行与审计 · 其余全部由 Antigravity 负责',
    allowedModes: Object.freeze(['execute', 'review']),
    guidance: 'Antigravity handles dialogue, codebase reading and search, planning, documentation, and audit triage natively. Codex tasks are strictly limited to execute and read-only review.',
  },
  {
    level: 4, tier: 'audit_only', balance: 90, label: '仅审', name: '仅审计',
    summary: 'Codex 严格仅审计 · Antigravity 规划执行并按审计修正',
    allowedModes: Object.freeze(['review']),
    guidance: 'Antigravity handles dialogue, exploration, planning, execution, edits, and audit triage natively. Codex may only perform independent read-only review. Verify its findings and fix accepted issues natively.',
  },
  {
    level: 5, tier: 'native_only', balance: MAX_BALANCE, label: '原生', name: '纯原生模式',
    summary: 'Antigravity 完全接管 · Codex 完全静默',
    allowedModes: Object.freeze([]), nativeOnly: true,
    guidance: 'Handle the entire request with Antigravity native tools. Codex accepts no delegation, steering, schedules, or dialogue.',
  },
].map(profile => Object.freeze({ nativeOnly: false, ...profile })));

export const AUDIT_GUIDANCE =
  'Skip audits for pure Q&A, read-only queries, trivial single-line, copy, or formatting edits, or at the user\'s request. ' +
  'For complex, multi-module, architectural, security-sensitive, or explicitly requested planning, send the plan summary and constraints to a critical read-only review. ' +
  'After substantive Codex edits in gears 1-3 (multi-file, core logic, bug fixes, or pre-release), run one independent review. For minor single-file changes with solid test evidence, use targeted verification. ' +
  'In gear 4, run one independent review after each substantive native code or config change. ' +
  'Antigravity must verify each finding against the code and user intent. In gear 1, use code evidence and file references supplied by Codex. ' +
  'Adopt and fix valid P0/P1 and high-value P2 findings, briefly reject false alarms or out-of-scope findings, and ask the user about genuine product trade-offs. ' +
  'Batch accepted fixes into one pass through Codex execute in gears 1-3 or native edits in gear 4. Verify the fixes with tests or targeted checks. ' +
  'Default to one audit-to-fix round. Allow one focused re-review only for non-trivial original P0/P1 fixes, scoped to those findings and the fix diff. Cap at two audit rounds per task. ' +
  'Report what was found, fixed, or rejected, and raise any remaining disagreement with the user.';

export function normalizeBalance(value) {
  if (typeof value === 'string') {
    value = value.trim();
    const profile = BALANCE_LEVELS.find(({ tier }) => tier === value);
    if (profile) return profile.balance;
    if (!value) return DEFAULT_BALANCE;
  } else if (typeof value !== 'number') return DEFAULT_BALANCE;
  const numeric = Number(value);
  if (Number.isNaN(numeric)) return DEFAULT_BALANCE;
  if (numeric >= 100) return MAX_BALANCE;
  if (numeric >= 80) return 90;
  if (numeric >= 60) return 70;
  if (numeric >= 26) return DEFAULT_BALANCE;
  return MIN_BALANCE;
}

export function balanceProfile(value) {
  const balance = normalizeBalance(value);
  return BALANCE_LEVELS.find(profile => profile.balance === balance);
}

export function isNativeOnly(value) {
  return normalizeBalance(value) === MAX_BALANCE;
}

export function isAuditOnly(value) {
  return normalizeBalance(value) === 90;
}

export function isModeAllowed(value, mode) {
  return balanceProfile(value).allowedModes.includes(mode);
}

export function isRunAllowed(value, mode) {
  if (['schedule', 'legacy', 'steer'].includes(mode)) return !isNativeOnly(value) && !isAuditOnly(value);
  return isModeAllowed(value, mode);
}

export function balanceBlockReason(value) {
  if (isNativeOnly(value)) return 'native_only';
  if (isAuditOnly(value)) return 'audit_only';
  return null;
}
