import { EventEmitter } from 'node:events';

const terminal = new Set(['completed', 'failed', 'interrupted']);
const trim = (value, limit = 8_000) => typeof value === 'string' ? value.slice(0, limit) : '';
export const isTerminal = status => terminal.has(status);

export class Turns extends EventEmitter {
  constructor(codex, now = Date.now) {
    super();
    this.codex = codex;
    this.now = now;
    this.runs = new Map();
    this.terminalRuns = new Map();
    this.retained = new WeakSet();
    this.completedTurns = new Map();
    codex.on('message', packet => this.onMessage(packet));
    codex.on('disconnected', () => {
      for (const run of this.runs.values()) {
        if (isTerminal(run.status)) continue;
        run.status = 'unverified';
        run.pending.clear();
        this.emit('change', run);
      }
    });
  }

  attach(run) {
    const previous = this.runs.get(run.threadId);
    run.previousTurnId = previous?.turnId ?? this.completedTurns.get(run.threadId);
    Object.assign(run, {
      status: 'starting', phase: 'thinking', revision: 0, pending: new Map(), items: new Map(),
      changedFiles: new Set(), evidence: [], plan: '', diff: '',
    });
    this.runs.set(run.threadId, run);
  }

  retainTerminal(run) {
    if (this.retained.has(run)) return;
    this.retained.add(run);
    if (run.threadId && run.turnId) {
      this.completedTurns.delete(run.threadId);
      this.completedTurns.set(run.threadId, run.turnId);
      if (this.completedTurns.size > 200) this.completedTurns.delete(this.completedTurns.keys().next().value);
    }
    this.terminalRuns.set(run.id, run);
    if (this.terminalRuns.size <= 16) return;
    const [id, oldest] = this.terminalRuns.entries().next().value;
    this.terminalRuns.delete(id);
    if (this.runs.get(oldest.threadId) === oldest) this.runs.delete(oldest.threadId);
    this.emit('evicted', oldest);
  }

  acknowledge(run, turn) {
    if (!turn?.id) throw Object.assign(Error('Codex did not return a turn ID.'), { uncertain: true });
    run.turnId ||= turn.id;
    if (run.turnId !== turn.id) throw Object.assign(Error('Codex returned a different turn ID.'), { uncertain: true });
    if (!isTerminal(run.status)) {
      run.status = isTerminal(turn.status) ? turn.status : run.pending.size ? 'waiting' : 'running';
      run.error = '';
      for (const item of turn.items ?? []) this.capture(run, item);
    }
    if (isTerminal(run.status)) this.retainTerminal(run);
    this.emit('change', run);
  }

  onMessage(packet) {
    const { method, id, params = {} } = packet;
    const legacyApproval = id !== undefined && (method === 'execCommandApproval' || method === 'applyPatchApproval');
    const run = this.runs.get(params.threadId ?? (legacyApproval ? params.conversationId : undefined));
    const turnId = params.turnId ?? params.turn?.id;
    if (id !== undefined) {
      // Legacy approvals report a conversation ID without a turn ID.
      const requestTurnId = turnId ?? (legacyApproval ? run?.turnId : undefined);
      if (run?.submitted && !run.cancelled && !isTerminal(run.status) &&
          requestTurnId && requestTurnId !== run.previousTurnId && requestTurnId !== run.baselineTurnId &&
          (!run.turnId || run.turnId === requestTurnId)) {
        run.turnId ||= requestTurnId;
        run.pending.set(id, { id, method, params, created: this.now(), resolving: false });
        run.status = 'waiting';
        this.emit('change', run);
      } else {
        try { this.codex.reject(id); } catch { /* the connection has closed */ }
      }
      return;
    }
    if (!run?.submitted || (isTerminal(run.status) && method !== 'thread/tokenUsage/updated')) return;
    if (method === 'serverRequest/resolved') {
      run.pending.delete(params.requestId);
      if (!run.pending.size && run.status === 'waiting') {
        run.status = 'running';
        run.lastProgressAt = this.now();
      }
      this.emit('change', run);
      return;
    }
    if (!turnId || turnId === run.previousTurnId || turnId === run.baselineTurnId ||
        (run.turnId && run.turnId !== turnId)) return;
    run.turnId ||= turnId;
    switch (method) {
      case 'turn/started':
        if (!run.pending.size) {
          run.status = 'running';
          run.error = '';
        }
        break;
      case 'turn/completed':
        run.status = isTerminal(params.turn.status) ? params.turn.status : 'unverified';
        run.error = trim(params.turn.error?.message, 500);
        run.pending.clear();
        break;
      case 'turn/plan/updated':
        run.lastProgressAt = this.now();
        return;
      case 'turn/diff/updated':
        run.diff = trim(params.diff, 16_000);
        break;
      case 'item/started':
        if (params.item?.id && run.items.size < 100) run.items.set(params.item.id, params.item);
        if (params.item?.type !== 'userMessage') run.lastProgressAt = this.now();
        break;
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
      case 'item/commandExecution/outputDelta':
        run.lastProgressAt = this.now();
        return;
      case 'item/completed': {
        const item = params.item;
        if (!item) return;
        run.items.delete(item.id);
        this.capture(run, item, true);
        if (item.type !== 'userMessage') run.lastProgressAt = this.now();
        break;
      }
      case 'thread/tokenUsage/updated': {
        const { last, total, modelContextWindow } = params.tokenUsage ?? {};
        if (!last || !total) return;
        run.usage = { lastRequest: last, threadTotal: total, modelContextWindow };
        run.lastProgressAt = this.now();
        break;
      }
      case 'error': {
        if (params.willRetry === true) run.error = 'Codex is retrying the connection.';
        break;
      }
      default:
        return;
    }
    if (isTerminal(run.status)) this.retainTerminal(run);
    this.emit('change', run);
  }

  capture(run, item, evidence = false) {
    if (item.type === 'agentMessage' && item.phase !== 'commentary') run.final = trim(item.text, 20_000);
    if (item.type === 'plan') run.plan = trim(item.text, 20_000);
    if (item.type === 'exitedReviewMode') run.final = trim(item.review, 20_000);
    if (item.type === 'fileChange' && (item.status === 'completed' || item.status === undefined)) {
      run.changedFiles ??= new Set();
      for (const change of item.changes ?? []) {
        if (typeof change.path === 'string' && change.path) run.changedFiles.add(change.path);
      }
    }
    if (!evidence || run.evidence.length >= 12) return;
    if (item.type === 'commandExecution') {
      run.evidence.push({ command: trim(item.command, 300), status: item.status, exitCode: item.exitCode });
    }
    if (item.type === 'fileChange') {
      run.evidence.push({ files: (item.changes ?? []).slice(0, 10).map(change => trim(change.path, 250)), status: item.status });
    }
  }

  updatePhase(run) {
    if (isTerminal(run.status)) run.phase = run.status;
    else if (run.status === 'waiting') run.phase = 'waiting';
    else {
      const items = [...(run.items?.values() ?? [])];
      run.phase = items.some(item => item.type === 'fileChange') ? 'editing'
        : items.some(item => item.type === 'commandExecution') ? 'command' : 'thinking';
    }
    if (run.changedFiles) run.changedFilesCount = run.changedFiles.size;
  }

  snapshot(run, { includeDiff = false, sinceRevision } = {}) {
    const summary = { id: run.id, status: run.status, revision: run.revision };
    if (!includeDiff && sinceRevision === run.revision) return { ...summary, unchanged: true };
    Object.assign(summary, {
      threadId: run.threadId, turnId: run.turnId, mode: run.mode, nativePlan: run.nativePlan ?? false,
      model: run.model ?? null, effort: run.effort ?? null, error: run.error || run.stopReason || undefined, usage: run.usage,
      phase: run.phase ?? (isTerminal(run.status) ? run.status : 'thinking'),
      changedFilesCount: run.changedFilesCount ?? 0,
    });
    if (run.status === 'waiting') {
      summary.requests = [...(run.pending?.values() ?? [])].map(request => ({
        type: request.method, questionCount: request.params.questions?.length,
      }));
    }
    if (isTerminal(run.status)) {
      if (run.plan) summary.plan = run.plan;
      else if (run.final) summary.message = run.final;
      if (run.evidence?.length) summary.evidence = run.evidence;
    }
    if (includeDiff && run.diff) summary.diff = run.diff;
    return summary;
  }

  async wait(run, seconds, { terminalOnly = false } = {}) {
    const settled = () => terminalOnly
      ? isTerminal(run.status) || run.status === 'unverified'
      : run.status !== 'running' && run.status !== 'starting';
    if (settled()) return;
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.off('change', listener);
        resolve();
      };
      const listener = changed => {
        if (run === changed && settled()) done();
      };
      const timer = setTimeout(done, seconds * 1000);
      this.on('change', listener);
    });
  }
}
