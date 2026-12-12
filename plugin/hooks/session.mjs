import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUDIT_GUIDANCE, balanceProfile, isRunAllowed } from '../bridge/balance.mjs';
import { isTerminal } from '../bridge/turns.mjs';
import { approvalDigest, digest, hostApprovalTtl, markBindingStale, mergeConfig, openTickets, stateFolder, Store, validId } from '../bridge/store.mjs';
import { isMajorAction } from '../bridge/major-action.mjs';

const commandPattern = /(?:^|[\s,，、。！？!?：:；;（(【\[])\/(ad(?:-(?:bar|plan|schedule|exit))?)(?=$|[\s,，、。！？!?：:；;）)】\]])/i;
const allCommands = new RegExp(commandPattern, 'gi');

function matchedCommands(input) {
  return [...String(input ?? '').matchAll(allCommands)].map(match => match[1].toLowerCase());
}

function commandText(input) {
  let fence;
  return String(input ?? '').split(/\r?\n/).map(line => {
    if (/^[ \t]*>/.test(line)) return '';
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return '';
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      return '';
    }
    return line;
  }).join('\n').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ');
}

function stripCommand(input, name) {
  return String(input ?? '')
    .replace(new RegExp(`(?:^|[\\s,，、。！？!?：:；;（(【\\[])\\/${name}(?=$|[\\s,，、。！？!?：:；;）)】\\]])`, 'gi'), ' ')
    .replace(/^[\s,，、。！？!?：:；;]+|[\s,，、。！？!?：:；;]+$/g, '')
    .trim();
}

function gearState(store, owner, midTurn) {
  const session = store.get(owner);
  if (session.enabled !== true) return;
  const config = mergeConfig(store.getDefaults(), session.config);
  const profile = balanceProfile(config.balance);
  const previousGear = session.lastNotifiedGear;
  const gearChanged = previousGear !== profile.level;
  if (midTurn && (previousGear === undefined || !gearChanged)) return;
  const markStale = profile.level >= 4 && session.binding &&
    (session.binding.staleAfterNative !== true || (previousGear && previousGear < 4));
  return { session, config, profile, previousGear, gearChanged, markStale };
}

function gearHandoff({ session, profile, previousGear }, store) {
  const notes = [];
  if (previousGear && previousGear !== profile.level) {
    if (previousGear >= 3 && profile.level <= 2) {
      notes.push('Include a brief handoff in the first Codex delegation with the goal, settled decisions, and files edited natively.');
    }
    if (previousGear <= 3 && profile.level >= 4) {
      notes.push('Check workspace status or diff before native edits if Codex recently changed files.');
    }
  }
  const active = store.active().find(run => run.owner === session.id && run.generation === session.generation &&
    run.submitted && session.interruptRunId !== run.id && !isTerminal(run.status) && !isRunAllowed(profile.balance, run.mode) &&
    (!run.scheduleId || (session.schedule?.id === run.scheduleId && session.schedule.status === 'running')));
  if (active) {
    notes.push('Codex runId=' + JSON.stringify(active.id) + ' is draining. Poll it to a verified terminal state before overlapping work. ' +
      'Use ask_question for any pending input or approvals and mention the turn is draining. Stop it if the user requests. Do not steer the draining run.');
  }
  return notes.length ? ' ' + notes.join(' ') : '';
}

export function delegationReminder(event, folder = stateFolder()) {
  if (!validId(event.conversationId) || !Number.isInteger(event.invocationNum) || event.invocationNum < 0) return {};
  const midTurn = event.invocationNum > 0;
  const input = String(event.lastUserInput ?? '');
  const commands = midTurn ? [] : matchedCommands(commandText(input));
  const hasExit = commands.includes('ad-exit');
  const hasBar = commands.includes('ad-bar');
  const hasDatabase = existsSync(path.join(folder, 'sessions.sqlite'));
  if (!hasDatabase && !hasExit && !hasBar) return {};

  let store;
  try {
    if (hasDatabase || (!hasExit && hasBar)) store = new Store(folder, { readOnly: !hasExit && !hasBar });
    if (hasExit) {
      const { nativeTask, runId } = store?.transaction(() => {
        const session = store.get(event.conversationId);
        const nativeTask = session.schedule?.nativeTask;
        if (session.enabled) session.generation += 1;
        session.enabled = false;
        session.intent = undefined;
        if (session.schedule) session.schedule.status = 'cancelled';
        store.put(session);
        return { nativeTask, runId: store.active().find(run => run.owner === event.conversationId)?.id };
      }) ?? {};
      if (runId) {
        const message = 'AgyDex delegation is DISABLED. An active or unverified Codex run still owns this conversation. ' +
          'Call agydex_bridge.exit({}) now to request and verify interruption of runId=' + JSON.stringify(runId) + '. ' +
          'Cancel any nativeTaskToCancel through native manage_task. If exit returns stop_unverified, poll this runId and report any remaining lock. ' +
          'Resume overlapping Antigravity work only after the Codex turn has a verified terminal state.';
        return { injectSteps: [{ systemMessage: { systemMessage: message } }], terminationBehavior: '' };
      }
      const remainder = stripCommand(input, 'ad-exit');
      if (!remainder && !nativeTask) {
        return {
          injectSteps: [{
            systemMessage: {
              systemMessage: 'AgyDex delegation was disabled by /ad-exit.',
              metadata: { user_markdown: '已关闭当前对话的 AgyDex 委派，已切回 Antigravity 原生执行模式。' },
            },
          }],
          terminationBehavior: 'terminate',
        };
      }
      const message = nativeTask
        ? `AgyDex delegation is already DISABLED by /ad-exit. Immediately call native manage_task(Action: "kill", TaskId: ${JSON.stringify(nativeTask)}) to cancel the remaining timer, do NOT call read_file on SKILL.md or agydex_bridge.exit, then continue the user's request directly with Antigravity native tools without asking how to proceed.`
        : 'AgyDex delegation is already DISABLED by /ad-exit. Do NOT call read_file on SKILL.md or agydex_bridge.exit. Immediately handle the user\'s request directly using Antigravity native tools without asking how to proceed.';
      return { injectSteps: [{ systemMessage: { systemMessage: message } }], terminationBehavior: '' };
    }

    let opening = '';
    if (hasBar) {
      store.transaction(() => {
        const session = store.get(event.conversationId);
        if (session.barOpened && session.enabled) return;
        session.barOpened = true;
        if (!session.enabled) {
          session.enabled = true;
          session.intent = session.intent || 'delegate';
        }
        store.put(session);
      });
      const remainder = stripCommand(input, 'ad-bar');
      opening = remainder
        ? 'User invoked /ad-bar (delegation is now enabled). Do NOT call read_file on SKILL.md. Immediately call agydex_bridge.bar({}) to open the side panel, and handle the rest of the user request in the same turn.'
        : 'User invoked /ad-bar (delegation is now enabled). Do NOT call read_file on SKILL.md. Immediately call agydex_bridge.bar({}) and reply in one concise sentence.';
    }

    let gear = gearState(store, event.conversationId, midTurn);
    if (!gear) return {};
    let handoff = gearHandoff(gear, store);
    if (gear.gearChanged || gear.markStale) {
      try {
        if (!hasBar) {
          store.close();
          store = undefined;
          store = new Store(folder);
        }
        gear = store.transaction(() => {
          const current = gearState(store, event.conversationId, midTurn);
          if (!current) return;
          handoff = gearHandoff(current, store);
          if (current.gearChanged || current.markStale) {
            current.session.lastNotifiedGear = current.profile.level;
            if (current.markStale) markBindingStale(current.session);
            store.put(current.session);
          }
          return current;
        });
      } catch {
        // Deliver the read-only warning now and retry bookkeeping on the next invocation.
      }
      if (!gear) return {};
    }
    const { profile, config: { projectId, projectName, workspace, roots, model, effort } } = gear;
    if (midTurn) {
      const message = `AgyDex participation changed to gear ${profile.level}/5 (${profile.name}). ` +
        (profile.nativeOnly ? 'Use native Antigravity tools for new work.' : 'Allowed task modes: ' + profile.allowedModes.join(', ') + '.') +
        handoff;
      return { injectSteps: [{ systemMessage: { systemMessage: message } }], terminationBehavior: '' };
    }
    const settings = Object.entries({ project: projectName, workspace, model, effort, gear: `${profile.level}/5 (${profile.name})` })
      .filter(([, value]) => typeof value === 'string' && value)
      .map(([label, value]) => label + '=' + JSON.stringify(value));
    if (projectId) settings.push('projectId=' + JSON.stringify(projectId));
    if (roots?.length) settings.push('roots=' + JSON.stringify(roots));
    const context = 'Configured scope and options: ' + settings.join(', ') + '. ' + profile.guidance;
    const approvals = profile.allowedModes.includes('execute')
      ? ' Start routine in-scope execute and steer directly. Mark high-risk calls with majorAction: true for host approval.' : '';
    const message = (opening ? opening + ' ' : '') + (profile.nativeOnly
      ? 'AgyDex is in native-only mode. ' + context + ' Make zero Codex calls for new work.'
      : 'AgyDex delegation is ACTIVE for this conversation until /ad-exit. ' + context +
        ' Allowed agydex_bridge task modes: ' + profile.allowedModes.join(', ') +
        '. Apply this gear automatically without another /ad or explicit Codex mention.' + approvals +
        ' Use the built-in ask_question popup for Codex needs_user_input. Honor the answer and always pass sinceRevision to poll. ' +
        AUDIT_GUIDANCE) + handoff;
    return { injectSteps: [{ systemMessage: { systemMessage: message } }], terminationBehavior: '' };
  } catch {
    return {};
  } finally {
    store?.close();
  }
}

export function identify(event) {
  const call = event.toolCall;
  const args = call?.args;
  if (!args || typeof args !== 'object') return;
  if (call.name === 'call_mcp_tool' && args.ServerName === 'agydex_bridge') {
    const input = typeof args.Arguments === 'string' ? JSON.parse(args.Arguments) : args.Arguments ?? {};
    return { name: args.ToolName, input, wrap: value => ({
      Arguments: typeof args.Arguments === 'string' ? JSON.stringify(value) : value,
    }) };
  }
  if (typeof call.name === 'string' && call.name.startsWith('mcp_agydex_bridge_')) {
    return { name: call.name.slice('mcp_agydex_bridge_'.length), input: args, wrap: value => value };
  }
}

function approvalFor(call, owner, folder, ticket) {
  const { name, input } = call;
  const isTask = name === 'task' && input.mode === 'execute';
  const isSteer = name === 'steer';
  const isSchedule = name === 'schedule' && input.action === 'create';
  if (!isTask && !isSteer && !isSchedule) return null;
  const marked = input.majorAction === true || input.confirmToken !== undefined;
  if (!isSchedule && !marked && !isMajorAction(input.prompt) && !(isTask && input.usePlan && input.prompt === undefined)) return null;
  let session = { id: owner, config: {} };
  let defaults = {};
  let store;
  try {
    if (existsSync(path.join(folder, 'sessions.sqlite'))) {
      store = new Store(folder, { readOnly: true });
      session = store.get(owner);
      defaults = store.getDefaults();
    }
  } catch { /* The bridge will verify approval against its current state. */ }
  finally { store?.close(); }
  if (isTask && input.usePlan && !marked && !isMajorAction(input.prompt) && !isMajorAction(session.plan?.text)) return null;
  const workspace = mergeConfig(defaults, session.config).workspace || ticket.cwd || ticket.roots[0];
  const title = isSchedule ? '批准创建 AgyDex 定时巡检？' : isSteer ? '批准向当前 Codex 回合发送高风险指令？' : '批准 Codex 执行高风险操作？';
  const detail = isSchedule ? [input.goal, input.scope].filter(Boolean).join('\n') : (isTask && input.usePlan ? session.plan?.text : input.prompt);
  const reason = title + (workspace ? '\n工作区：' + workspace : '') +
    (isSchedule ? '\n模式：' + (input.write === true ? '可写入' : '只读') + '，间隔 ' + (input.intervalSeconds ?? 300) + ' 秒，最多 ' + (input.maxRounds ?? 6) + ' 轮' : '') +
    (isSteer ? '\n运行：' + input.runId : '') + (detail ? '\n' + String(detail).slice(0, 900) : '');
  return { reason, digest: approvalDigest(name, input, session, defaults) };
}

export function issueTicket(event, connect = openTickets, folder = stateFolder()) {
  const call = identify(event);
  if (!call || !['open', 'bar', 'task', 'poll', 'steer', 'interact', 'exit', 'legacy', 'schedule'].includes(call.name)) return { decision: 'allow' };
  if (!validId(event.conversationId) || !Array.isArray(event.workspacePaths)) return { decision: 'deny', reason: 'AgyDex needs a local conversation context.' };
  const input = String(event.lastUserInput ?? '');
  const text = commandText(input);
  const commands = matchedCommands(text);
  const command = commands.includes('ad-exit') ? 'ad-exit' : commands[0];
  const wake = /^AGYDEX_TIMER ([\w-]+)(?:\r?\n|$)/.exec(input.trim())?.[1];
  const tickets = connect();
  try {
    const context = {
      name: call.name, owner: event.conversationId, roots: event.workspacePaths,
      cwd: event.cwd, command, wake, turnDigest: digest(input),
      planConsent: /(?:^|[\s,，、。！？!?：:；;（(【\[])\/ad-plan\s+(?:continue|继续)(?=$|[\s,，、。！？!?：:；;）)】\]])/i.test(text),
    };
    const approval = approvalFor(call, context.owner, folder, context);
    const ticket = approval
      ? tickets.issue({ ...context, hostApproved: true, approvalDigest: approval.digest }, hostApprovalTtl)
      : tickets.issue(context);
    return {
      decision: approval ? 'force_ask' : 'allow', ...(approval ? { reason: approval.reason } : {}),
      overwrite: call.wrap({ ...call.input, _hostTicket: ticket }),
    };
  } finally {
    tickets.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let event;
  try {
    event = JSON.parse(readFileSync(0, 'utf8'));
    const result = event.hookEventName === 'PreInvocation' ? delegationReminder(event) : issueTicket(event);
    process.stdout.write(JSON.stringify(result));
  } catch {
    process.stdout.write(JSON.stringify(event?.hookEventName === 'PreInvocation' ? {} : { decision: 'allow' }));
  }
}
