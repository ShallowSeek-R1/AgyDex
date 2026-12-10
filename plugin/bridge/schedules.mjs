import { randomUUID } from 'node:crypto';
import { balanceBlockReason } from './balance.mjs';
import { selected } from './policy.mjs';
import { digest, key, validId } from './store.mjs';

const resultSchema = {
  type: 'object', additionalProperties: false, required: ['outcome', 'checks', 'summary'],
  properties: {
    outcome: { type: 'string', enum: ['done', 'continue', 'blocked'] },
    summary: { type: 'string' },
    checks: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['criterion', 'passed', 'evidence'],
      properties: { criterion: { type: 'string' }, passed: { type: 'boolean' }, evidence: { type: 'string' } },
    } },
  },
};
const defaultRounds = 6;

function needsWork(schedule) {
  return schedule && ['armed', 'running', 'paused'].includes(schedule.status);
}

function timer(schedule, at) {
  return {
    status: schedule.status, scheduleId: schedule.id, wake: schedule.wake,
    timer: {
      DurationSeconds: Math.max(1, Math.ceil((schedule.nextAt - at) / 1000)),
      TimerCondition: 'never',
      Prompt: 'AGYDEX_TIMER ' + schedule.wake + '\nLoad the ad-schedule skill and call the AgyDex schedule tick with the wake ID above.',
    },
  };
}

export class Schedules {
  constructor(controller) {
    this.c = controller;
  }

  async recover(owner, schedule) {
    const c = this.c;
    if (schedule.status === 'armed' && c.now() - schedule.nextAt >= 120_000) {
      c.change(owner, state => {
        const current = state.schedule;
        if (current?.id !== schedule.id || current.wake !== schedule.wake || current.status !== 'armed') return;
        current.status = 'paused';
        current.pauseReason = current.nativeTask ? 'timer_not_delivered' : 'timer_not_registered';
      });
      return;
    }
    if (schedule.status !== 'running' || schedule.result) return;
    const live = c.current.get(owner);
    if (live && live.id === schedule.runId && live.status !== 'unverified') return;
    const saved = c.store.active().find(run => run.owner === owner && run.id === schedule.runId);
    if (saved) {
      const result = await c.reconcile(saved, live?.id === saved.id ? live : undefined);
      if (result.liveOwner) return;
    }
    c.change(owner, state => {
      const current = state.schedule;
      if (current?.id !== schedule.id || current.status !== 'running' || current.runId !== schedule.runId || current.result) return;
      if (current.runId || !current.claimedAt || c.now() - current.claimedAt >= 30_000) {
        current.status = 'paused';
        current.pauseReason = 'interrupted_round';
      }
    });
  }

  async handle(ticket, args) {
    const { owner } = ticket;
    const c = this.c;
    let session = c.store.get(owner);
    if (!session.enabled) throw Error('This AgyDex conversation is not enabled.');
    if (ticket.hostApproved === true && args.action !== 'create') throw Error('The schedule action differs from the approved operation.');
    if (['create', 'resume'].includes(args.action)) c.assertRunAllowed(c.effectiveConfig(session).balance, 'schedule');
    if (['status', 'result', 'resume'].includes(args.action) && session.schedule &&
        !balanceBlockReason(c.effectiveConfig(session).balance)) {
      await this.recover(owner, session.schedule);
      session = c.store.get(owner);
    }
    const existing = session.schedule;
    switch (args.action) {
      case 'create': {
        if (session.intent !== 'schedule') throw Error('Use /ad-schedule to authorize a timer.');
        if (needsWork(existing)) throw Error('This conversation already has a schedule. Cancel it before creating another.');
        const { cwd, config, effective } = await c.resolveScope(ticket, session);
        const interval = args.intervalSeconds ?? 300;
        const maxRounds = args.maxRounds ?? defaultRounds;
        const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
        const criteria = Array.isArray(args.criteria) ? args.criteria : [];
        const scope = typeof args.scope === 'string' ? args.scope.trim() : '';
        const write = args.write === true;
        if (!Number.isInteger(interval) || interval < 60 || interval > 86_400) throw Error('Use an interval from 60 seconds to 24 hours.');
        if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 24) throw Error('Approve a limit of 1 to 24 scheduled rounds.');
        if (!goal || goal.length > 4000 || !scope || scope.length > 3000 ||
            !criteria.length || criteria.length > 12 || new Set(criteria).size !== criteria.length ||
            criteria.some(item => typeof item !== 'string' || !item.trim() || item.length > 500)) {
          throw Error('Provide a goal, allowed actions, and up to 12 distinct verifiable conditions.');
        }
        const options = { cwd, goal, criteria, scope, interval, write, config, generation: session.generation, maxRounds };
        const summary = '启用无人值守巡检？\n工作区：' + cwd + '\n间隔：' + interval +
            ' 秒\n最多轮数：' + maxRounds + '\n模式：' + (write ? '工作区写入，保留原生审批' : '只读') + '\n模型：' +
            (config.model || '继承') + ' · ' + (config.effort || '继承') + '\n目标：' + goal +
            '\n允许的操作：' + scope + '\n完成条件：\n' + criteria.join('\n') +
            (config.roots.length > 1 ? '\n项目根目录：\n' + config.roots.join('\n') : '');
        c.ensureSame(ticket, session, cwd, effective);
        const confirmation = c.requireConfirmation(ticket, 'schedule', args, session, summary);
        if (confirmation) return confirmation;
        return c.change(owner, state => {
          c.assertRunAllowed(c.effectiveConfig(state).balance, 'schedule');
          if (needsWork(state.schedule)) throw Error('A schedule was approved in the meantime.');
          state.schedule = {
            id: randomUUID(), wake: randomUUID(), status: 'armed', ...options,
            nextAt: c.now() + interval * 1000, failures: 0, rounds: 0,
          };
          return timer(state.schedule, c.now());
        });
      }

      case 'armed': {
        return c.change(owner, state => {
          const schedule = state.schedule;
          if (schedule?.status !== 'armed' || schedule.wake !== args.wake || !validId(args.nativeTaskId)) {
            throw Error('This timer is no longer awaiting registration.');
          }
          const reason = balanceBlockReason(c.effectiveConfig(state).balance);
          if (reason) {
            const nativeTasksToCancel = [...new Set([schedule.nativeTask, args.nativeTaskId].filter(Boolean))];
            schedule.nativeTask = undefined;
            schedule.status = 'paused';
            schedule.pauseReason = reason;
            return { status: 'paused', reason, nativeTaskToCancel: args.nativeTaskId, nativeTasksToCancel };
          }
          if (schedule.nativeTask && schedule.nativeTask !== args.nativeTaskId) {
            return { status: 'duplicate_timer', nativeTaskToCancel: args.nativeTaskId };
          }
          schedule.nativeTask = args.nativeTaskId;
          return { status: 'armed', scheduleId: schedule.id };
        });
      }

      case 'tick': {
        // Native wake-ups are agent notifications. The host can retain the last typed user input.
        if (!validId(args.wake) || (ticket.wake && ticket.wake !== args.wake)) return { status: 'ignored' };
        const claimed = c.change(owner, state => {
          const schedule = state.schedule;
          if (!schedule || state.generation !== schedule.generation || schedule.wake !== args.wake ||
              schedule.status !== 'armed' || !schedule.nativeTask || schedule.nextAt - 2000 > c.now()) return null;
          const reason = balanceBlockReason(c.effectiveConfig(state).balance);
          if (reason) {
            schedule.status = 'paused';
            schedule.pauseReason = reason;
            return { status: 'paused', reason };
          }
          try {
            if (key(selected(ticket, { config: schedule.config })) !== key(schedule.cwd)) throw Error('Workspace changed.');
          } catch {
            schedule.status = 'paused';
            schedule.pauseReason = 'workspace';
            return { status: 'paused', reason: schedule.pauseReason };
          }
          if (c.store.active().some(run => run.owner === owner)) {
            schedule.status = 'paused';
            schedule.pauseReason = 'workspace_busy';
            return { status: 'paused', reason: schedule.pauseReason };
          }
          schedule.status = 'running';
          schedule.claimedAt = c.now();
          schedule.rounds = (schedule.rounds ?? 0) + 1;
          schedule.runId = undefined;
          schedule.result = undefined;
          schedule.nativeTask = undefined;
          return { schedule, state };
        });
        if (!claimed || !claimed.schedule) return claimed ?? { status: 'ignored' };
        const { schedule, state } = claimed;
        const prompt = 'Perform one scheduled check in this workspace. Stay within the approved scope. ' +
          'Return blocked for a scope change, uncertainty needing a user decision, or missing permission. ' +
          'For each criterion provide a checkable file, command result or concrete observation; do not infer completion.\n\n' +
          'Goal: ' + schedule.goal + '\nApproved scope: ' + schedule.scope + '\nCompletion criteria:\n' + schedule.criteria.join('\n');
        try {
          return await c.start({ ...state, config: schedule.config }, {
            cwd: schedule.cwd, write: schedule.write, prompt, mode: 'schedule',
            scheduleId: schedule.id, outputSchema: resultSchema,
            projectId: schedule.config?.projectId || undefined,
            roots: schedule.config?.roots || undefined,
          });
        } catch (error) {
          c.change(owner, current => {
            if (current.schedule?.id === schedule.id && current.schedule.status === 'running') {
              current.schedule.status = 'paused';
              current.schedule.pauseReason = balanceBlockReason(c.effectiveConfig(current).balance) ?? 'round_failed';
            }
          });
          throw error;
        }
      }

      case 'result': {
        const run = c.current.get(owner);
        if (existing?.status === 'paused' && existing.runId === args.runId) return { status: 'paused', reason: existing.pauseReason };
        if (!existing || existing.status !== 'running' || !existing.runId || existing.runId !== args.runId) {
          return { status: 'ignored' };
        }
        return c.change(owner, state => {
          const schedule = state.schedule;
          if (schedule?.id !== existing.id || schedule.status !== 'running' || schedule.runId !== args.runId) return { status: 'ignored' };
          const reason = balanceBlockReason(c.effectiveConfig(state).balance);
          const checkpoint = schedule.result;
          if (!checkpoint) {
            return run?.status === 'waiting' ? { status: 'needs_user', runId: run.id } : { status: run?.status ?? 'running' };
          }
          let report;
          try { report = JSON.parse(checkpoint.message || ''); } catch { /* failure counted below */ }
          if (report?.outcome === 'blocked' || checkpoint.status !== 'completed') {
            schedule.status = 'paused';
            schedule.pauseReason = report?.outcome === 'blocked' ? 'blocked' : 'round_failed';
            return { status: 'paused', reason: schedule.pauseReason, report };
          }
          if (!['done', 'continue'].includes(report?.outcome)) schedule.failures += 1;
          else schedule.failures = 0;
          const validated = report?.outcome === 'done' && Array.isArray(report.checks) &&
            schedule.criteria.every(criterion => report.checks.some(value =>
              value.criterion === criterion && value.passed === true && typeof value.evidence === 'string' && value.evidence.trim()));
          if (validated && args.verified === true) {
            schedule.status = 'completed';
            return { status: 'completed', report };
          }
          if ((schedule.rounds ?? 0) >= (schedule.maxRounds ?? defaultRounds) || schedule.failures >= 3 || report?.outcome === 'done') {
            schedule.status = 'paused';
            schedule.pauseReason = report?.outcome === 'done' ? 'verification_required' :
              schedule.failures >= 3 ? 'too_many_failures' : 'round_limit';
            return { status: 'paused', reason: schedule.pauseReason, report };
          }
          if (reason) {
            schedule.status = 'paused';
            schedule.pauseReason = reason;
            return { status: 'paused', reason, report };
          }
          schedule.status = 'armed';
          schedule.wake = randomUUID();
          schedule.nextAt = c.now() + schedule.interval * 1000;
          return { ...timer(schedule, c.now()), report };
        });
      }

      case 'resume': {
        if (ticket.command !== 'ad-schedule' || existing?.status !== 'paused') {
          throw Error('Use /ad-schedule resume for a paused schedule.');
        }
        if (c.store.active().some(run => run.owner === owner)) throw Error('Resolve the previous Codex turn before resuming.');
        if (key(selected(ticket, { config: existing.config })) !== key(existing.cwd)) throw Error('The original workspace is no longer mounted.');
        if ((existing.rounds ?? 0) >= (existing.maxRounds ?? defaultRounds)) {
          throw Error('The schedule has reached its approved round limit. Cancel it and create a new schedule to continue.');
        }
        return c.change(owner, state => {
          const schedule = state.schedule;
          if (!state.enabled || schedule?.status !== 'paused' || digest(schedule) !== digest(existing)) throw Error('The schedule changed.');
          c.assertRunAllowed(c.effectiveConfig(state).balance, 'schedule');
          schedule.status = 'armed';
          schedule.failures = 0;
          schedule.pauseReason = undefined;
          schedule.runId = undefined;
          schedule.result = undefined;
          schedule.nativeTask = undefined;
          schedule.wake = randomUUID();
          schedule.nextAt = c.now() + schedule.interval * 1000;
          return timer(schedule, c.now());
        });
      }

      case 'cancel': {
        if (ticket.command !== 'ad-schedule') throw Error('Use /ad-schedule cancel.');
        const task = c.change(owner, state => {
          if (!state.schedule) return false;
          state.schedule.status = 'cancelled';
          return state.schedule.nativeTask || false;
        });
        const run = c.current.get(owner);
        if (run && run.scheduleId === existing?.id) await c.interrupt(run);
        return { status: 'cancelled', nativeTaskToCancel: task || undefined };
      }

      default:
        return { status: existing?.status ?? 'empty', scheduleId: existing?.id, runId: existing?.runId,
          resultReady: Boolean(existing?.result), reason: existing?.pauseReason, rounds: existing?.rounds, maxRounds: existing?.maxRounds,
          failures: existing?.failures };
    }
  }
}
