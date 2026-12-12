import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Codex, Rpc } from '../plugin/bridge/protocol.mjs';
import { makeServer } from '../plugin/bridge/server.mjs';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store, digest, hostApprovalTtl, markBindingStale, openTickets } from '../plugin/bridge/store.mjs';
import { Controller } from '../plugin/bridge/controller.mjs';
import { Schedules } from '../plugin/bridge/schedules.mjs';
import { answerRequest, describeRequest } from '../plugin/bridge/consent.mjs';
import { checkReadyThread, projectCatalog, threadOptions } from '../plugin/bridge/policy.mjs';
import { Turns } from '../plugin/bridge/turns.mjs';
import { AntigravityUsage, normalizeAntigravityQuota, normalizeCodexQuota, parseAntigravityUsage, Quota } from '../plugin/bridge/quota.mjs';
import { isMajorAction } from '../plugin/bridge/major-action.mjs';
import { BALANCE_LEVELS, DEFAULT_BALANCE, MIN_BALANCE, MAX_BALANCE, balanceBlockReason, balanceProfile,
  isAuditOnly, isModeAllowed, isNativeOnly, isRunAllowed, normalizeBalance } from '../plugin/bridge/balance.mjs';
import { delegationReminder, identify, issueTicket } from '../plugin/hooks/session.mjs';

const account = { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true };
const codexLimit = {
  limitId: 'codex', limitName: null, planType: 'plus',
  primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1796808611 },
  secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1796897808 },
  credits: { hasCredits: false, unlimited: false, balance: '0' },
};
const limits = { rateLimits: codexLimit, rateLimitsByLimitId: { codex: codexLimit } };
const agyUsage = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.3121325969696045, reset_time: '2026-12-13T08:17:00Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9424780011177063, reset_time: '2026-12-09T08:59:58Z',
      description: 'Some of the 5-hour limit has been used.' },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
  ] },
] } } };

test('panel uses the host CSP and avoids external resources and unsafe DOM or script APIs on LF and CRLF', () => {
  const source = readFileSync(new URL('../plugin/ui/panel.html', import.meta.url), 'utf8');
  for (const newline of ['\n', '\r\n']) {
    const html = source.replace(/\r?\n/g, newline);
    assert.doesNotMatch(html, /<meta\b[^>]*\bcontent-security-policy\b/i);
    assert.doesNotMatch(html, /https?:/i);
    assert.doesNotMatch(html, /<script\b(?:[^>"']|"[^"]*"|'[^']*')*\ssrc\s*=|<link\b/i);
    assert.doesNotMatch(html, /\son[\w:-]+\s*=/i);
    assert.doesNotMatch(html, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval|Function)\b/);
  }
});

test('panel exposes five accessible gear stops and no quota tier badges', () => {
  const html = readFileSync(new URL('../plugin/ui/panel.html', import.meta.url), 'utf8');
  assert.match(html, /id="balanceSlider" type="range" min="0" max="4" step="1" value="1"/);
  const stops = [...html.matchAll(/data-balance="(\d+)" aria-pressed="(true|false)" disabled>([^<]+)<\/button>/g)];
  assert.deepEqual(stops.map(([, balance, pressed, label]) => [Number(balance), pressed === 'true', label]),
    BALANCE_LEVELS.map(gear => [gear.balance, gear.balance === DEFAULT_BALANCE, gear.level + ' ' + gear.label]));
  assert.doesNotMatch(html, /id="(?:agyShare|codexShare|agyPlan|codexPlan)"/);
  assert.match(html, /class="clash-ticks">(?:<span><\/span>){5}/);
  assert.ok(html.includes('const activeGear = balanceMeta(data.balance ?? balance)'));
  assert.ok(html.includes("'已切至 ' + activeGear.level + ' ' + activeGear.label + '；新限制已生效，当前回合收尾中，点「中止」可立即停止'"));
  assert.match(html, /id="settings-title">Codex配置<\/h2>[\s\S]*?<button id="catalogRefresh" class="quiet" type="button" disabled>刷新<\/button>/);
});

function hostEvent(ticket, name, args, input = '') {
  return {
    conversationId: ticket.owner, workspacePaths: ticket.roots, cwd: ticket.cwd,
    lastUserInput: input, toolCall: { name: 'mcp_agydex_bridge_' + name, args },
  };
}

function hostApproved(folder, ticket, name, args) {
  const result = issueTicket(hostEvent(ticket, name, args), () => openTickets(folder), folder);
  assert.equal(result.decision, 'force_ask');
  const tickets = openTickets(folder);
  try { return tickets.consume(result.overwrite._hostTicket); } finally { tickets.close(); }
}

const isolatedTools = { mcp_servers: { example: { enabled: false } }, plugins: { example: { enabled: false } }, features: { apps: false } };

function fixture(t, nativeConfig = {}) {
  const folder = mkdtempSync(path.join(tmpdir(), 'agydex-test-'));
  const root = path.join(folder, 'project');
  const otherRoot = path.join(folder, 'other');
  mkdirSync(root);
  mkdirSync(otherRoot);
  const cwd = realpathSync.native(root);
  const calls = [];
  const replies = [];
  const projects = [];
  let agyReads = 0;
  const codex = new EventEmitter();
  codex.close = () => {};
  codex.verifyWorkspace = async () => {};
  let early;
  let foreign = false;
  let holdTurn = false;
  let sequence = 0;
  codex.reply = (id, result) => replies.push({ id, result });
  codex.reject = id => replies.push({ rejected: id });
  codex.request = async (name, args, options) => {
    options?.beforeSend?.();
    calls.push({ name, args });
    if (name === 'account/rateLimits/read') return limits;
    if (name === 'account/read') return account;
    if (name === 'config/read') return { config: {
      model_provider: 'custom', openai_base_url: 'http://localhost:18080/v1',
      features: { apps: true, hooks: true, goals: true },
      mcp_servers: { example: { enabled: true } }, plugins: { example: { enabled: true } },
      ...nativeConfig,
    } };
    if (name === 'windowsSandbox/readiness') return { status: 'ready' };
    if (name === 'project/list') return { data: projects };
    if (name === 'mcpServerStatus/list') return { data: [{ tools: { example: {} } }] };
    if (name === 'model/list') return { data: [{ model: 'model-1', displayName: 'Example', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
    if (name === 'collaborationMode/list') return { data: [{ mode: 'plan', reasoning_effort: 'medium' }] };
    if (name === 'thread/read') return { thread: { id: args.threadId, cwd: foreign ? otherRoot : cwd, status: { type: 'idle' } } };
    if (name === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (name === 'thread/turns/list') return { data: [] };
    if (name === 'turn/steer') return { turnId: args.expectedTurnId };
    if (name === 'thread/list') return { data: [{ id: 'original', cwd, name: 'Old task' }, { id: 'different', cwd: otherRoot }] };
    if (name === 'thread/start' || name === 'thread/resume') return {
      thread: { id: args.threadId || 'thread-' + (++sequence), cwd: args.cwd }, cwd: args.cwd, model: args.model || 'default',
      reasoningEffort: 'medium', modelProvider: 'openai', approvalPolicy: args.approvalPolicy, approvalsReviewer: 'user',
      sandbox: args.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } :
        { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeSlashTmp: true, excludeTmpdirEnvVar: true },
      activePermissionProfile: { id: 'native' },
    };
    if (name === 'turn/start' || name === 'review/start') {
      const turn = { id: 'turn-' + (++sequence), status: 'inProgress' };
      notification('turn/started', { threadId: args.threadId, turn });
      if (early) early(args.threadId, turn.id);
      if (holdTurn) await new Promise(resolve => { codex.release = resolve; });
      return { turn };
    }
    if (name === 'turn/interrupt') {
      notification('turn/completed', { threadId: args.threadId, turn: { id: args.turnId, status: 'interrupted' } });
      return {};
    }
    throw Error('Unexpected request ' + name);
  };
  function notification(method, params, id) { codex.emit('message', { method, params, ...(id === undefined ? {} : { id }) }); }
  function complete(threadId, turnId, message) {
    if (message) notification('item/completed', { threadId, turnId, item: { id: 'agent', type: 'agentMessage', text: message } });
    notification('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
  }
  const store = new Store(folder);
  let time = Date.now();
  const now = () => time;
  const quota = new Quota(codex, { now, readAntigravity: async () => { agyReads++; return agyUsage; } });
  const antigravityUsage = new AntigravityUsage(folder);
  const controller = new Controller({ codex, store, now, quota, antigravityUsage });
  const schedule = new Schedules(controller);
  const host = { ui: true };
  const ticket = (command, owner = 'first') => ({ command, owner, roots: [root], cwd: root, turnDigest: digest(command ?? 'follow-up') });
  const cleanup = [];
  t.after(() => {
    for (const action of cleanup) action();
    store.db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return {
    codex, calls, replies, controller, schedule, ticket, host, notification, complete, cwd, folder,
    projects, cleanup, quota, antigravityUsage,
    get agyReads() { return agyReads; },
    execute: (ticket, prompt) => controller.task(ticket, { mode: 'execute', prompt }),
    createSchedule(ticket, options) {
      const args = { action: 'create', ...options };
      return schedule.handle(hostApproved(folder, ticket, 'schedule', args), args);
    },
    early(fn) { early = fn; },
    foreign() { foreign = true; },
    advance(ms) { time += ms; },
    hold() { holdTurn = true; },
  };
}

function routeFixture(config, { reachable = true, accountType = 'chatgpt', officialAccountType = accountType } = {}) {
  const launches = [];
  const probes = [];
  const codex = new Codex({ probe: async endpoint => {
    probes.push(endpoint);
    return typeof reachable === 'function' ? reachable(endpoint) : reachable;
  } });
  codex.launch = async (overrides = []) => {
    const rpc = new EventEmitter();
    rpc.close = () => { rpc.closed = true; rpc.emit('closed'); };
    const reads = [];
    rpc.request = async method => {
      reads.push(method);
      const type = overrides.length ? officialAccountType : accountType;
      return method === 'account/read' ? { account: type ? { type } : null } : { config };
    };
    launches.push({ rpc, overrides, reads });
    return { rpc };
  };
  return { codex, probes, launches };
}

test('official and custom remote Codex routes leave CLI configuration and TCP untouched', async t => {
  const cases = [
    ['stock configuration', {}, 'official'],
    ['known official URLs', { model_provider: 'openai', openai_base_url: 'https://api.openai.com/v1/',
      chatgpt_base_url: 'https://chatgpt.com/backend-api/',
      model_providers: { inactive: { base_url: 'http://localhost:18080' } } }, 'official'],
    ['remote OpenAI URL', { openai_base_url: 'https://gateway.example/v1' }, 'custom'],
    ['remote ChatGPT URL', { chatgpt_base_url: 'https://gateway.example/backend-api/' }, 'custom'],
    ['remote provider', { model_provider: 'custom', model_providers: { custom: { base_url: 'https://gateway.example' } } }, 'custom'],
    ['remote provider with inactive loopback URLs', { model_provider: 'custom', openai_base_url: 'http://127.0.0.2:18080',
      chatgpt_base_url: 'http://localhost:18080', model_providers: { custom: { base_url: 'https://gateway.example' } } }, 'custom'],
    ['custom provider with implicit endpoint', { model_provider: 'custom' }, 'custom'],
  ];
  for (const [name, config, route] of cases) await t.test(name, async () => {
    const { codex, probes, launches } = routeFixture(config, { accountType: null });
    try {
      assert.equal(codex.route, 'idle');
      await codex.connect();
      assert.equal(codex.route, route);
      assert.equal(codex.endpointMode, 'native');
      await codex.refreshRoute();
      assert.deepEqual(probes, []);
      assert.deepEqual(launches.map(entry => entry.overrides), [[]]);
    } finally {
      codex.close();
    }
  });
});

test('Codex probes each active loopback setting and falls back with the matching official login', async t => {
  const cases = [
    ['OpenAI base URL', { openai_base_url: 'http://127.0.0.1:18080/v1' }, '127.0.0.1', 'apiKey', 'https://api.openai.com/v1'],
    ['ChatGPT base URL', { chatgpt_base_url: 'http://localhost:18080/backend-api/' }, 'localhost', 'chatgpt', 'https://chatgpt.com/backend-api/codex'],
    ['active provider', { model_provider: 'custom', model_providers: { custom: { base_url: 'http://[::1]:18080/v1' } } },
      '::1', 'chatgptAuthTokens', 'https://chatgpt.com/backend-api/codex'],
    ['IPv4 loopback range', { openai_base_url: 'http://127.0.0.2:18080/v1', chatgpt_base_url: 'http://localhost:18081' },
      '127.0.0.2', 'apiKey', 'https://api.openai.com/v1'],
    ['IPv4-mapped IPv6', { openai_base_url: 'http://[::ffff:127.1.254.255]:18080/v1' },
      '::ffff:7f01:feff', 'apiKey', 'https://api.openai.com/v1'],
  ];
  for (const [name, config, host, accountType, url] of cases) {
    for (const reachable of [true, false]) await t.test(name + (reachable ? ' reachable' : ' unreachable'), async () => {
      const { codex, probes, launches } = routeFixture({ ...config, model: 'proxy-only', model_catalog_json: 'catalog.json' },
        { reachable, accountType });
      try {
        await codex.connect();
        assert.deepEqual(probes, [{ host, port: 18080 }]);
        assert.equal(codex.endpointMode, reachable ? 'native' : 'official_fallback');
        assert.equal(codex.route, reachable ? 'proxy' : 'official');
        assert.deepEqual(launches[0].overrides, []);
        if (reachable) {
          assert.equal(launches.length, 1);
          assert.equal(new URL(codex.inferenceUrl).port, '18080');
        } else {
          assert.equal(launches[0].rpc.closed, true);
          assert.equal(launches.length, 2);
          assert.equal(codex.inferenceUrl, url);
          assert.deepEqual(launches[1].overrides, [
            'model_provider="openai"', 'chatgpt_base_url="https://chatgpt.com/backend-api/"', 'openai_base_url=' + JSON.stringify(url),
          ]);
        }
      } finally {
        codex.close();
      }
      assert.equal(codex.route, 'idle');
      assert.equal(codex.endpointMode, undefined);
    });
  }
});

test('Codex probes unique active loopback host and port pairs and requires official login for fallback', async () => {
  const { codex, probes, launches } = routeFixture({
    openai_base_url: 'http://localhost:18080/v1', chatgpt_base_url: 'http://localhost:18080/backend-api/',
    model_providers: { unused: { base_url: 'https://[::1]/v1' } },
  }, { reachable: false, accountType: null });
  await assert.rejects(codex.connect(), {
    message: 'Local Codex proxy is unreachable and no official ChatGPT or OpenAI API login is available.',
  });
  assert.deepEqual(probes, [{ host: 'localhost', port: 18080 }]);
  assert.equal(codex.route, 'idle');
  assert.equal(launches.length, 2);
  assert.ok(launches.every(launch => launch.rpc.closed));
  assert.deepEqual(launches[1].reads, ['account/read']);
});

test('a custom provider that masks login triggers an official account check only on fallback', async t => {
  for (const type of ['apiKey', 'chatgpt', 'chatgptAuthTokens']) await t.test(type, async () => {
    const { codex, launches } = routeFixture({ model_provider: 'custom', model_providers: {
      custom: { base_url: 'http://127.0.0.2:18080', requires_openai_auth: false },
    } }, { accountType: null, officialAccountType: type, reachable: false });
    try {
      await codex.connect();
      assert.deepEqual(launches[1].reads, ['account/read']);
      assert.equal(codex.route, 'official');
      assert.equal(codex.endpointMode, 'official_fallback');
      assert.equal(launches.length, type === 'apiKey' ? 2 : 3);
      assert.equal(launches[1].overrides.at(-1), 'openai_base_url="https://api.openai.com/v1"');
      assert.equal(launches[1].rpc.closed === true, type !== 'apiKey');
      assert.equal(codex.inferenceUrl, type === 'apiKey' ? 'https://api.openai.com/v1' : 'https://chatgpt.com/backend-api/codex');
    } finally {
      codex.close();
    }
  });
});

test('controller checks routes before idle submissions and quota refreshes while protecting active and unverified runs', async t => {
  const f = fixture(t);
  const operations = [];
  f.codex.refreshRoute = async guard => { operations.push(guard()); };
  const first = f.ticket('ad');
  const second = f.ticket('ad', 'second');
  await f.controller.open(first, { mode: 'delegate' }, f.host);
  await f.controller.open(second, { mode: 'delegate' }, f.host);
  const defaults = await f.controller.openDirect(f.host);
  const refresh = () => f.controller.panel({ panelToken: defaults.panelToken, action: 'view', refreshQuota: true });
  await refresh();
  const run = await f.controller.task(first, { mode: 'inspect', prompt: 'Check notes' });
  const concurrent = await f.controller.task(second, { mode: 'inspect', prompt: 'Read docs' });
  assert.equal(run.status, 'running');
  assert.equal(concurrent.status, 'running');
  await refresh();
  f.complete(concurrent.threadId, concurrent.turnId);
  f.codex.emit('disconnected');
  assert.equal(f.controller.store.active()[0].status, 'unverified');
  await refresh();
  f.complete(run.threadId, run.turnId);
  await refresh();
  assert.deepEqual(operations, [true, true, false, false, false, true]);
});

test('loopback route can fail over and recover between turns and rechecks the guard after probing', async () => {
  let healthy = true;
  let idle = true;
  let pending;
  const { codex, probes, launches } = routeFixture({
    openai_base_url: 'http://127.0.0.2:18080', chatgpt_base_url: 'http://localhost:18081',
  }, { reachable: () => pending?.promise ?? healthy });
  try {
    await codex.connect();
    assert.equal(codex.route, 'proxy');
    assert.deepEqual(codex.localEndpoints, [{host: 'localhost', port: 18081}, {host: '127.0.0.2', port: 18080}]);
    healthy = false;
    idle = false;
    await codex.refreshRoute(() => idle);
    assert.equal(probes.length, 2);
    idle = true;
    pending = Promise.withResolvers();
    const checking = codex.refreshRoute(() => idle);
    idle = false;
    pending.resolve(false);
    await checking;
    assert.equal(launches.length, 1);
    pending = undefined;
    idle = true;
    await codex.refreshRoute(() => idle);
    assert.equal(codex.endpointMode, 'official_fallback');
    assert.equal(launches.length, 3);
    healthy = true;
    await codex.refreshRoute(() => idle);
    assert.equal(codex.route, 'proxy');
    assert.equal(launches.length, 4);
  } finally {
    codex.close();
  }
});

test('close cancels provisional App Server initialization without clearing a subsequent connection', async () => {
  const workers = [];
  const codex = new Codex({ spawnProcess: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stdin: new PassThrough(), exitCode: null, killed: false, pid: workers.length + 1,
    });
    workers.push(child);
    child.kill = () => { child.killed = true; child.stdout.end(); };
    child.stdin.on('data', line => {
      const { method, id } = JSON.parse(line);
      if (id === undefined || child.pid === 1) return;
      const result = method === 'config/read' ? { config: {} } : method === 'account/read' ? { account: null } : {};
      child.stdout.write(JSON.stringify({ id, result }) + '\n');
    });
    return child;
  } });
  const interrupted = codex.connect();
  assert.equal(codex.provisional.size, 1);
  codex.close();
  const next = codex.connect();
  await assert.rejects(interrupted, /disconnected/);
  await next;
  assert.equal(codex.connect(), next);
  assert.equal(workers[0].killed, true);
  assert.equal(codex.provisional.size, 0);
  codex.close();
  assert.equal(workers[1].killed, true);
});

test('host tickets can only be consumed once, and lazy MCP arguments are nested', t => {
  const f = fixture(t);
  const tickets = openTickets(f.folder);
  const event = { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agydex_bridge', ToolName: 'task', Arguments: '{"mode":"plan"}' } } };
  const tool = identify(event);
  const ticket = tickets.issue({ owner: 'one', name: tool.name });
  assert.equal(JSON.parse(tool.wrap({ ...tool.input, _hostTicket: ticket }).Arguments).mode, 'plan');
  assert.deepEqual(tickets.consume(ticket), { owner: 'one', name: 'task' });
  assert.throws(() => tickets.consume(ticket), /expired/);
  tickets.close();
});

test('quoted and displayed slash commands have no authority, while commands in prose still work', t => {
  const f = fixture(t);
  const ticket = f.ticket();
  const marked = [
    '\x60\x60\x60markdown\n/ad-exit\n/ad-bar\n\x60\x60\x60',
    '~~~~bash\r\n/ad-schedule\r\n~~~~',
    'The reference is \x60/ad-plan continue\x60 and \x60\x60/ad-bar\x60\x60.',
    '> /ad\n  > /ad-exit\n> /ad-plan continue',
  ].join('\n');
  const event = hostEvent(ticket, 'open', { mode: 'delegate' }, marked);
  const tickets = openTickets(f.folder);
  f.cleanup.push(() => tickets.close());
  const issue = args => {
    const result = issueTicket(args, () => ({ ...tickets, close() {} }), f.folder);
    return tickets.consume(result.overwrite._hostTicket);
  };
  const preview = issue(event);
  assert.equal(preview.command, undefined);
  assert.equal(preview.planConsent, false);
  assert.deepEqual(delegationReminder({ invocationNum: 0, ...event }, f.folder), {});
  const inline = issue({ ...event, lastUserInput: marked + '\n请使用（/AD-PLAN 继续）。' });
  assert.equal(inline.command, 'ad-plan');
  assert.equal(inline.planConsent, true);
  const punctuation = issue({ ...event, lastUserInput: '请使用【/ad-plan 继续】！' });
  assert.equal(punctuation.command, 'ad-plan');
  assert.equal(punctuation.planConsent, true);
  const quotedConsent = issue({ ...event, lastUserInput: '/ad-plan\n> continue' });
  assert.equal(quotedConsent.planConsent, false);
  assert.equal(f.controller.store.get(ticket.owner).enabled, false);
});

test('the hook issues case-insensitive slash commands from the middle or end of user input', t => {
  const f = fixture(t);
  const tickets = openTickets(f.folder);
  f.cleanup.push(() => tickets.close());
  for (const [input, command, planConsent = false] of [
    ['Please use /AD for this task', 'ad'],
    ['Open the panel with /Ad-Bar', 'ad-bar'],
    ['先讨论（/AD-PLAN 继续），然后评估。', 'ad-plan', true],
    ['Then [/ad-plan CONTINUE] here.', 'ad-plan', true],
    ['Try /ad-plan continueLater.', 'ad-plan'],
    ['Schedule it: /ad-SCHEDULE;', 'ad-schedule'],
    ['完成后，/ad-exit。', 'ad-exit'],
    ['Inspect /foo/ad/bar and /ad/bar and /ad-planner', undefined],
    ['Inspect ./ad-plan continue', undefined],
    ['Inspect /ad-plan continue/file', 'ad-plan'],
    [undefined, undefined],
  ]) {
    const event = { conversationId: 'first', workspacePaths: [f.cwd], lastUserInput: input,
      toolCall: { name: 'mcp_agydex_bridge_open', args: {} } };
    const result = issueTicket(event, () => openTickets(f.folder));
    const payload = tickets.consume(result.overwrite._hostTicket);
    assert.equal(payload.command, command);
    assert.equal(payload.planConsent, planConsent);
    assert.equal(payload.turnDigest, digest(input ?? ''));
  }
});

test('/ad-bar enables delegation and resolves an unmounted default project', async t => {
  const f = fixture(t);
  const firstProject = { id: 'project-native', name: 'Native project', roots: [f.cwd] };
  f.projects.push(firstProject);
  const ticket = { ...f.ticket('ad-bar'), roots: [], cwd: '' };
  const panel = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  assert.equal(panel.enabled, true);
  assert.equal(panel.catalogLoading, true);
  const session = f.controller.store.get(ticket.owner);
  assert.equal(session.barOpened, true);
  assert.equal(session.intent, 'delegate');
  await f.controller.catalog();
  const loaded = await f.controller.panel({ panelToken: panel.panelToken });
  assert.equal(loaded.config.workspace, f.cwd);
  assert.deepEqual(loaded.project, firstProject);
  assert.equal(loaded.config.projectId, firstProject.id);

  const state = await f.controller.panel({ panelToken: panel.panelToken, action: 'save', workspace: f.cwd, model: 'model-1', effort: 'high' });
  assert.equal(state.enabled, true);
  assert.equal(state.config.effort, 'high');
  assert.equal(f.controller.store.get(ticket.owner).intent, 'delegate');
  await f.controller.exit(f.ticket('ad-exit'));
  await assert.rejects(f.controller.panel({ panelToken: panel.panelToken, action: 'save', workspace: f.cwd }), /enable delegation/);
  await assert.rejects(f.controller.panel({ panelToken: 'forged', action: 'view' }), /expired/);
});

test('PreInvocation only injects the delegation reminder for enabled conversations on the first invocation', async t => {
  const f = fixture(t);
  const event = { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'first', lastUserInput: 'Check the tests.' };
  assert.deepEqual(delegationReminder(event, f.folder), {});
  const missing = path.join(f.folder, 'missing');
  assert.deepEqual(delegationReminder(event, missing), {});
  assert.equal(existsSync(missing), false);
  f.controller.change('first', state => {
    state.enabled = true;
    state.config = { projectName: 'Example', workspace: f.cwd, model: 'model-1', effort: 'high' };
  });
  const result = delegationReminder(event, f.folder);
  assert.equal(result.terminationBehavior, '');
  const message = result.injectSteps[0].systemMessage.systemMessage;
  for (const value of ['ACTIVE', 'Example', 'model-1', 'high', 'gear="2/5 (均衡协作)"', 'task breakdown', 'audit triage',
    'agydex_bridge task', 'ask_question', 'sinceRevision']) assert.ok(message.includes(value), value);
  assert.ok(message.includes(JSON.stringify(f.cwd)));
  assert.deepEqual(delegationReminder({ ...event, invocationNum: 1 }, f.folder), {});
  assert.deepEqual(delegationReminder({ ...event, conversationId: '../first' }, f.folder), {});
  const exitWithText = delegationReminder({ ...event, lastUserInput: '先查看 /ad-bar，然后（/AD-EXIT）。' }, f.folder);
  assert.equal(exitWithText.terminationBehavior, '');
  assert.match(exitWithText.injectSteps[0].systemMessage.systemMessage, /already DISABLED by \/ad-exit.*native tools/);
  const standaloneExit = delegationReminder({ ...event, lastUserInput: '  /ad-exit  ' }, f.folder);
  assert.equal(standaloneExit.terminationBehavior, 'terminate');
  assert.match(standaloneExit.injectSteps[0].systemMessage.metadata.user_markdown, /已关闭/);
  assert.equal(f.controller.store.get('first').enabled, false);
  f.controller.change('first', state => {
    state.enabled = true;
    state.config = { projectName: 'Example', workspace: f.cwd, model: 'model-1', effort: 'high' };
  });
  const [hook] = JSON.parse(readFileSync(new URL('../plugin/hooks.json', import.meta.url), 'utf8'))['agydex-session'].PreInvocation;
  assert.deepEqual(hook, { type: 'command', command: 'node ./hooks/session.mjs', timeout: 5 });
  const invocation = spawnSync(process.execPath, [fileURLToPath(new URL('../plugin/hooks/session.mjs', import.meta.url))], {
    input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, PLUGIN_DATA: f.folder },
  });
  assert.equal(invocation.status, 0, invocation.stderr);
  assert.deepEqual(JSON.parse(invocation.stdout), result);
  await f.controller.exit(f.ticket('ad-exit'));
  assert.deepEqual(delegationReminder(event, f.folder), {});
});

test('live quota schemas normalize windows, buckets, credits, and untouched Antigravity reset dates', () => {
  const now = 123_000;
  const quota = normalizeCodexQuota(limits, account, now);
  assert.equal(quota.available, true);
  assert.equal(quota.accountType, 'chatgpt');
  assert.equal(quota.planType, 'plus');
  assert.deepEqual(quota.primary, { remainingPercent: 100, usedPercent: 0, windowMins: 300, resetsAt: '2026-12-09T09:30:11.000Z' });
  assert.deepEqual(quota.secondary, { remainingPercent: 75, usedPercent: 25, windowMins: 10080, resetsAt: '2026-12-10T10:16:48.000Z' });
  assert.deepEqual(quota.credits, codexLimit.credits);
  assert.deepEqual(quota.buckets, [{ id: 'codex', label: null, primary: quota.primary, secondary: quota.secondary, credits: quota.credits }]);
  assert.equal(quota.updatedAt, now);

  const agy = normalizeAntigravityQuota(agyUsage, now);
  assert.equal(agy.available, true);
  assert.equal(agy.planName, null);
  assert.equal(agy.updatedAt, now);
  assert.deepEqual(agy.items.map(item => item.label), ['Gemini Models · weekly', 'Gemini Models · 5h', 'Claude and GPT models · weekly']);
  assert.deepEqual(agy.items[0], { label: 'Gemini Models · weekly', remainingPercent: 31.21325969696045,
    usedPercent: 68.78674030303955, resetsAt: '2026-12-13T08:17:00.000Z', detail: null });
  assert.equal(agy.items[1].detail, 'Some of the 5-hour limit has been used.');
  assert.equal(agy.items[2].resetsAt, null);
  const exhausted = normalizeAntigravityQuota({
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-16T13:52:52Z\nGemini Models\tFive Hour Limit Remaining\t86%\t2026-12-10T09:52:52Z\n',
    command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', reset_time: '2026-12-16T13:52:52Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.86, reset_time: '2026-12-10T09:52:52Z' },
      ] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
      ] },
    ] } },
  }, now);
  assert.equal(exhausted.available, true);
  assert.deepEqual(exhausted.items.map(item => [item.label, item.remainingPercent]), [
    ['Gemini Models · weekly', 0],
    ['Gemini Models · 5h', 86],
    ['Claude and GPT models · weekly', 100],
    ['Claude and GPT models · 5h', 100],
  ]);
  const tsvOnly = normalizeAntigravityQuota({
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-16T13:52:52Z\n',
    command: { name: 'usage', data: {} },
  }, now);
  assert.equal(tsvOnly.available, true);
  assert.deepEqual(tsvOnly.items.map(item => [item.label, item.remainingPercent]), [['Gemini Models · weekly', 90]]);
  assert.equal(normalizeAntigravityQuota({ status: 'ERROR', response: 'Usage is unavailable in API key mode.' }, now).error,
    'Usage is unavailable in API key mode.');
  assert.equal(normalizeCodexQuota(undefined, account, now, 'Rate limits unavailable').available, false);
});

test('mixed Antigravity JSON and TSV backfill matching buckets and preserve TSV-only windows', () => {
  const result = normalizeAntigravityQuota({
    status: 'SUCCESS',
    response: [
      'gEmInI mOdElS\tWeekly Limit Remaining\t83%\t2026-12-16T13:52:52Z',
      'Gemini Models\tFive Hour Limit Remaining\t71%\t2026-12-10T09:52:52Z',
      'CLAUDE AND GPT MODELS\tWEEKLY LIMIT REMAINING\t95%\t2026-12-17T13:52:52Z',
      'GEMINI MODELS\t5h\t72%\t2026-12-10T09:52:52Z',
    ].join('\n'),
    command: { data: { groups: [
      { name: 'Gemini Models', buckets: [{ name: 'weekly', resetTime: 'invalid' }] },
      { name: 'Claude and GPT models', buckets: [
        { window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-18T13:52:52Z' },
        { id: '3p-5h', window: '5h' },
      ] },
    ] } },
  }, 0);
  assert.equal(result.available, true);
  assert.deepEqual(result.items.map(({ label, remainingPercent, resetsAt }) => [label, remainingPercent, resetsAt]), [
    ['Gemini Models · weekly', 83, '2026-12-16T13:52:52.000Z'],
    ['Claude and GPT models · weekly', 0, '2026-12-18T13:52:52.000Z'],
    ['Claude and GPT models · 5h', 0, null],
    ['Gemini Models · 5h', 71, '2026-12-10T09:52:52.000Z'],
  ]);
});

test('hyphenated five-hour TSV labels backfill one JSON 5h bucket', () => {
  for (const label of ['Five-Hour Limit Remaining', '5-hour']) {
    const result = normalizeAntigravityQuota({
      status: 'SUCCESS',
      response: 'Gemini Models\t' + label + '\t71%\t2026-12-10T09:52:52Z',
      command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h' }] }] } },
    }, 0);
    assert.deepEqual(result.items, [{
      label: 'Gemini Models · 5h', remainingPercent: 71, usedPercent: 29,
      resetsAt: '2026-12-10T09:52:52.000Z', detail: null,
    }], label);
  }
});

test('quota fetch failures are isolated and concurrent readers reuse a fetch', async () => {
  const calls = [];
  const codex = { request: async (method, params) => {
    calls.push({ method, params });
    if (method === 'account/read') throw Error('Account unavailable');
    return limits;
  } };
  const quota = new Quota(codex, { readAntigravity: async () => { throw Error('agy not found'); } });
  const [result, concurrent] = await Promise.all([quota.read(), quota.read({ forceRefresh: true })]);
  assert.deepEqual(concurrent, result);
  assert.deepEqual(calls, [
    { method: 'account/rateLimits/read', params: {} },
    { method: 'account/read', params: { refreshToken: false } },
  ]);
  assert.equal(result.codex.available, true);
  assert.equal(result.codex.accountType, null);
  assert.equal(result.antigravity.available, false);
  assert.equal(result.antigravity.error, 'agy not found');
});

test('Antigravity usage parses plain JSON and JSON surrounded by CLI log lines', () => {
  const json = JSON.stringify(agyUsage);
  assert.deepEqual(parseAntigravityUsage('\uFEFF' + json + '\r\n'), agyUsage);
  assert.deepEqual(parseAntigravityUsage('INFO starting language server\r\nINFO signed in\n' + json + '\nINFO done'), agyUsage);
  assert.throws(() => parseAntigravityUsage('INFO no usage payload'), SyntaxError);
});

test('Codex quota is available within the wait budget while Antigravity loads in the background', { timeout: 1000 }, async () => {
  const antigravity = Promise.withResolvers();
  let calls = 0;
  const quota = new Quota({ request: async method => method === 'account/read' ? account : limits }, {
    readAntigravity: () => { calls++; return antigravity.promise; },
  });
  try {
    const initial = await quota.read({ waitMs: 0 });
    assert.equal(initial.antigravity.loading, true);
    assert.equal(initial.codex.loading, true);
    const partial = await quota.read({ waitMs: 10 });
    assert.deepEqual(partial.antigravity, {
      available: false, loading: true, planName: null, items: [], error: null, updatedAt: null,
    });
    assert.equal(partial.codex.available, true);
    assert.equal(partial.codex.loading, false);
    assert.equal(partial.codex.secondary.remainingPercent, 75);
    antigravity.resolve(agyUsage);
    const complete = await quota.read();
    assert.equal(complete.antigravity.available, true);
    assert.equal(complete.antigravity.loading, false);
    assert.equal(complete.antigravity.items.length, 3);
    assert.deepEqual(complete.codex, partial.codex);
    assert.equal(calls, 1);
  } finally {
    antigravity.resolve(agyUsage);
  }
});

test('panel_state caches quota for 120 seconds, refreshes on demand, and saves while a refresh is pending', async t => {
  const f = fixture(t);
  const panel = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
  const panelToken = panel.panelToken;
  assert.equal(panel.quota.antigravity.loading, true);
  assert.equal(panel.quota.codex.loading, true);
  await Promise.all([f.controller.catalog(), f.quota.read()]);
  const cached = await f.controller.panel({ panelToken });
  assert.equal(cached.quota.antigravity.available, true);
  assert.equal(cached.quota.codex.available, true);
  assert.deepEqual(await f.controller.panel({ panelToken, revision: cached.revision }), { unchanged: true });
  f.advance(1000);
  const loading = await f.controller.panel({ panelToken, revision: cached.revision, refreshQuota: true });
  assert.equal(loading.quota.antigravity.loading, true);
  await f.quota.read();
  const fresh = await f.controller.panel({ panelToken });
  assert.equal(f.agyReads, 2);
  assert.notEqual(fresh.revision, cached.revision);
  f.advance(119_999);
  assert.deepEqual((await f.controller.panel({ panelToken })).quota, fresh.quota);
  assert.equal(f.agyReads, 2);
  f.advance(1);
  await f.controller.panel({ panelToken });
  await Promise.all([f.controller.catalog(), f.quota.read()]);
  const refreshed = await f.controller.panel({ panelToken });
  assert.equal(refreshed.quota.codex.updatedAt, fresh.quota.codex.updatedAt + 120_000);
  assert.equal(f.agyReads, 3);

  const pending = Promise.withResolvers();
  f.quota.readAntigravity = () => pending.promise;
  await f.controller.panel({ panelToken, refreshQuota: true });
  try {
    const saved = await f.controller.panel({ panelToken, action: 'save', workspace: f.cwd });
    assert.equal(saved.enabled, true);
    assert.equal(saved.config.workspace, f.cwd);
    assert.deepEqual(saved.quota, f.quota.peek());
    assert.deepEqual(saved.quota.antigravity, { ...refreshed.quota.antigravity, loading: true });
  } finally {
    pending.resolve(agyUsage);
    await f.quota.read();
  }
});

test('high-risk execution requires the host approval for exact arguments and scope', async t => {
  const f = fixture(t);
  const first = f.ticket('ad');
  await f.controller.open(first, { mode: 'delegate' }, f.host);
  const args = { mode: 'execute', prompt: 'Run git reset --hard HEAD' };
  const result = await f.controller.task(first, args);
  assert.equal(result.status, 'needs_confirmation');
  assert.equal(result.retryWithMajorAction, true);
  assert.equal(result.confirmToken, undefined);
  assert.match(result.message, /git reset --hard/);
  assert.equal((await f.controller.task(first, { ...args, confirmToken: 'forged' })).status, 'needs_confirmation');
  const approved = hostApproved(f.folder, first, 'task', args);
  assert.equal(approved.hostApproved, true);
  assert.equal((await f.controller.task(approved, { ...args, prompt: 'different scope' })).status, 'needs_confirmation');
  f.controller.change(first.owner, state => { state.bindingRevision = 1; });
  assert.equal((await f.controller.task(approved, args)).status, 'needs_confirmation');
  assert.equal(f.calls.length, 0);
  assert.equal((await f.controller.task(hostApproved(f.folder, first, 'task', args), args)).status, 'running');
  assert.equal(f.calls.filter(call => call.name === 'turn/start').length, 1);
});

test('PreToolUse detects high-risk saved plans, legacy token arguments, and schedule creation with a 15-minute ticket', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  f.controller.change(ticket.owner, state => { state.plan = { cwd: f.cwd, text: 'Run git reset --hard HEAD' }; });
  const args = { mode: 'execute', usePlan: true };
  const tickets = openTickets(f.folder);
  f.cleanup.push(() => tickets.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const connect = () => ({ ...tickets, close() {} });
  const issue = (name, args) => issueTicket(hostEvent(ticket, name, args), connect, f.folder);
  const call = issue('task', args);
  assert.equal(call.decision, 'force_ask');
  assert.match(call.reason, /git reset --hard/);
  assert.equal(issue('task', { mode: 'inspect', prompt: 'Run git reset --hard HEAD' }).decision, 'allow');
  assert.equal(issue('task', { mode: 'execute', prompt: 'Check a file' }).decision, 'allow');
  assert.equal(issue('steer', { runId: 'example', prompt: 'Follow up', confirmToken: 'legacy' }).decision, 'force_ask');
  assert.equal(issue('schedule', { action: 'create', goal: 'Check a file' }).decision, 'force_ask');
  const shortened = issueTicket(hostEvent(ticket, 'task', args), connect, path.join(f.folder, 'missing'));
  assert.equal(shortened.decision, 'allow');
  assert.equal((await f.controller.task(tickets.consume(shortened.overwrite._hostTicket), args)).status, 'needs_confirmation');
  now += 90_000;
  const approved = tickets.consume(call.overwrite._hostTicket);
  assert.equal(approved.hostApproved, true);
  assert.throws(() => tickets.consume(call.overwrite._hostTicket), /expired/);
  const expiring = issue('task', args);
  now += hostApprovalTtl;
  assert.throws(() => tickets.consume(expiring.overwrite._hostTicket), /expired/);
  f.controller.change(ticket.owner, state => { state.plan.text = 'Run git clean -fd'; });
  assert.equal((await f.controller.task(approved, args)).status, 'needs_confirmation');
});

test('major action detection recognizes destructive commands and ignores routine work and references', () => {
  for (const prompt of ['Run rm -rf build', 'Remove-Item -Path output -Recurse', 'del /s *.tmp',
    'git push origin -f', 'git push --force', 'git reset --hard HEAD', 'git clean -fdx',
    'Execute DROP TABLE old_events', 'DROP DATABASE data', 'Update ~/.codex/config.toml',
    '写入 ~/.gemini/config/config.json', '请清空目录', '强制推送', '删除所有文件',
    'Run tests, then run git clean -fd']) assert.equal(isMajorAction(prompt), true, prompt);
  for (const prompt of ['Implement the feature', 'Remove all unused imports', 'Run unit tests and debug the failure',
    'Read ~/.codex/config.toml', 'Never modify ~/.gemini/config/config.json', 'Document git reset --hard',
    'Add tests for the DROP TABLE detector', 'Run tests without running git push --force', 'git push origin main']) {
    assert.equal(isMajorAction(prompt), false, prompt);
  }
});

test('a new conversation stays disabled and an idle exit never contacts Codex', async t => {
  const f = fixture(t);
  const ticket = f.ticket();
  assert.equal(f.controller.store.get(ticket.owner).enabled, false);
  await assert.rejects(f.controller.task(ticket, { mode: 'execute', prompt: 'Fix the tests' }), /Enable AgyDex/);
  await assert.rejects(f.controller.open(ticket, { mode: 'bar' }, f.host), /Open the panel/);
  await assert.rejects(f.controller.settings(ticket, { action: 'save', workspace: f.cwd }), /enable delegation/);
  const stopped = await f.controller.exit(f.ticket('ad-exit'));
  assert.equal(stopped.mode, 'native');
  assert.equal(stopped.status, 'exited');
  assert.match(stopped.nextAction, /Immediately resume normal Antigravity native execution/);
  assert.equal(f.controller.store.get(ticket.owner).generation, 1);
  assert.deepEqual(f.calls, []);
});

test('official fallback chooses the listed default for an unavailable native model', async t => {
  const f = fixture(t, { model: 'proxy-only' });
  const baseRequest = f.codex.request;
  f.codex.verifyWorkspace = async () => { f.codex.endpointMode = 'official_fallback'; };
  f.codex.request = async (method, args, options) => method === 'model/list'
    ? { data: [{ model: 'first-model' }, { model: 'official-default', isDefault: true }] } : baseRequest(method, args, options);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.controller.task(f.ticket(), { mode: 'inspect', prompt: 'Read a file.' });
  assert.equal(run.status, 'running');
  assert.equal(f.calls.find(call => call.name === 'thread/start').args.model, 'official-default');
  assert.equal(f.calls.find(call => call.name === 'turn/start').args.model, 'official-default');
});

test('official fallback keeps a listed native model and reports unavailable official catalogs', async t => {
  const cases = [
    { name: 'listed native model', config: { model: 'model-1' } },
    { name: 'first listed model', config: { model: 'proxy-only' }, models: [{ model: 'first-model' }], selected: 'first-model' },
    { name: 'empty list', config: { model: 'proxy-only' }, models: [], error: /could not find an available Codex model/ },
    { name: 'custom catalog', config: { model: 'proxy-only', model_catalog_json: 'catalog.json' },
      models: [{ model: 'proxy-only', isDefault: true }], error: /remove model_catalog_json to use the official model catalog/ },
    { name: 'custom catalog without an explicit default', config: { model_catalog_json: 'catalog.json' },
      models: [{ model: 'proxy-only', isDefault: true }], error: /remove model_catalog_json to use the official model catalog/ },
  ];
  for (const { name, config, models, error, selected } of cases) await t.test(name, async t => {
    const f = fixture(t, config);
    f.codex.endpointMode = 'official_fallback';
    if (models) {
      const baseRequest = f.codex.request;
      f.codex.request = (method, args, options) => method === 'model/list' ? Promise.resolve({ data: models }) : baseRequest(method, args, options);
    }
    await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
    const run = await f.controller.task(f.ticket(), { mode: 'inspect', prompt: 'Read a file.' });
    const start = f.calls.find(call => call.name === 'thread/start');
    if (error) {
      assert.equal(run.status, 'failed');
      assert.match(run.error, error);
      assert.equal(start, undefined);
    } else {
      assert.equal(run.status, 'running');
      assert.equal(start.args.model, selected);
    }
  });
});

test('disconnect clears catalog data and backoff before a route change', async t => {
  const f = fixture(t);
  const baseRequest = f.codex.request;
  let model = 'old-route-model';
  f.codex.request = (method, args, options) => method === 'model/list'
    ? Promise.resolve({ data: [{ model }] }) : baseRequest(method, args, options);
  assert.equal((await f.controller.catalog())[0].id, model);
  f.controller.modelError = 'old route error';
  f.controller.catalogRetryAt = f.controller.now() + 30_000;
  model = 'new-route-model';
  f.codex.emit('disconnected');
  assert.equal(f.controller.modelExpiry, 0);
  assert.equal(f.controller.catalogRetryAt, 0);
  assert.equal(f.controller.modelError, undefined);
  assert.equal((await f.controller.catalog())[0].id, model);
});

test('an in-flight catalog from a disconnected route cannot replace the new catalog', async t => {
  const f = fixture(t);
  const baseRequest = f.codex.request;
  const old = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.codex.request = (method, args, options) => {
    if (method !== 'model/list') return baseRequest(method, args, options);
    started.resolve();
    return old.promise;
  };
  const stale = f.controller.catalog();
  await started.promise;
  f.codex.emit('disconnected');
  f.codex.request = (method, args, options) => method === 'model/list'
    ? Promise.resolve({ data: [{ model: 'new-route-model' }] }) : baseRequest(method, args, options);
  assert.equal((await f.controller.catalog())[0].id, 'new-route-model');
  old.resolve({ data: [{ model: 'old-route-model' }] });
  await assert.rejects(stale, /disconnected while loading the catalog/);
  assert.equal((await f.controller.catalog())[0].id, 'new-route-model');
  assert.equal(f.controller.modelError, undefined);
});

test('UI open and follow-up return pending data without waiting for catalog or quota', { timeout: 1000 }, async t => {
  const f = fixture(t);
  const models = Promise.withResolvers();
  const agy = Promise.withResolvers();
  const request = f.codex.request;
  f.codex.request = async (method, params, options) => {
    if (method === 'model/list') await models.promise;
    return request(method, params, options);
  };
  f.quota.readAntigravity = () => agy.promise;
  try {
    const first = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
    assert.equal(first.catalogLoading, true);
    assert.equal(first.quota.antigravity.loading, true);
    assert.equal(first.route, 'idle');
    const loading = await f.controller.panel({ panelToken: first.panelToken, refreshQuota: true });
    assert.equal(loading.catalogLoading, true);
    assert.equal(loading.quota.antigravity.loading, true);
    models.resolve();
    agy.resolve(agyUsage);
    await Promise.all([f.controller.catalog(), f.quota.read()]);
    const settled = await f.controller.panel({ panelToken: first.panelToken, revision: loading.revision });
    assert.equal(settled.catalogLoading, false);
    assert.equal(settled.models.length, 1);
    assert.equal(settled.quota.antigravity.available, true);
    assert.equal(f.calls.filter(call => call.name === 'model/list').length, 1);
  } finally {
    models.resolve();
    agy.resolve(agyUsage);
  }
});

test('Antigravity telemetry aggregates only planner responses and refreshes when the transcript changes', async t => {
  const f = fixture(t);
  const logs = path.join(f.folder, 'brain', 'first', '.system_generated', 'logs');
  const file = path.join(logs, 'transcript.jsonl');
  assert.equal(await f.antigravityUsage.read('first'), null);
  assert.equal(await f.antigravityUsage.read('../other'), null);
  mkdirSync(logs, { recursive: true });
  const line = fields => JSON.stringify(fields) + '\n';
  writeFileSync(file, line({ type: 'USER_INPUT', input_tokens: 999 }) + '{malformed PLANNER_RESPONSE\n' +
    line({ type: 'PLANNER_RESPONSE', model: 'gemini', input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 }));
  const first = await f.antigravityUsage.read('first');
  assert.deepEqual(first.last, { inputTokens: 10, cacheReadTokens: 20, outputTokens: 5, totalTokens: 35, cacheHitRate: 66.7 });
  assert.equal(await f.antigravityUsage.read('first'), first);
  appendFileSync(file, line({ type: 'PLANNER_RESPONSE', output_tokens: 7 }));
  const all = await f.antigravityUsage.read('first');
  assert.deepEqual(all, {
    last: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 7, totalTokens: 7, cacheHitRate: null },
    total: { ...first.last, outputTokens: 12, totalTokens: 42, turns: 2 }, model: 'gemini',
  });
  const panel = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
  assert.deepEqual(panel.antigravityUsage, all);
});

test('task and panel expose live phases, unique changed files, thread ID, route, and Codex usage', async t => {
  const f = fixture(t);
  f.codex.route = 'proxy';
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const run = await f.execute(ticket, 'Implement the feature');
  const ids = { threadId: run.threadId, turnId: run.turnId };
  const poll = () => f.controller.poll(ticket, { runId: run.id, waitSeconds: 0 });
  assert.equal(run.phase, 'thinking');
  f.notification('item/started', { ...ids, item: { id: 'shell', type: 'commandExecution' } });
  assert.equal((await poll()).phase, 'command');
  const edit = { id: 'patch', type: 'fileChange', changes: [{ path: 'app.js' }, { path: 'app.js' }, { path: 'test.js' }] };
  f.notification('item/started', { ...ids, item: edit });
  assert.equal((await poll()).phase, 'editing');
  f.notification('item/completed', { ...ids, item: { ...edit, status: 'completed' } });
  assert.equal((await poll()).changedFilesCount, 2);
  assert.equal((await poll()).phase, 'command');
  f.notification('item/completed', { ...ids, item: { ...edit, changes: [{ path: 'ignored' }], status: 'declined' } });
  const last = { totalTokens: 250 };
  const total = { inputTokens: 300, cachedInputTokens: 100, totalTokens: 480 };
  f.notification('thread/tokenUsage/updated', { ...ids, tokenUsage: { last, total, modelContextWindow: 1000 } });
  f.notification('item/commandExecution/requestApproval', { ...ids, command: 'example' }, 11);
  const waiting = await f.controller.panel({ panelToken });
  assert.equal(waiting.route, 'proxy');
  assert.deepEqual(waiting.task, { status: 'waiting', phase: 'waiting', threadId: run.threadId, changedFilesCount: 2,
    draining: false, interrupting: false });
  assert.deepEqual(waiting.codexUsage, { lastRequest: last, threadTotal: total, modelContextWindow: 1000, contextPercent: 25, cacheHitRate: 33.3 });
  await f.controller.interact(ticket, { runId: run.id, requestId: '11', decision: 'allow_session' });
  assert.deepEqual(f.replies.at(-1), { id: 11, result: { decision: 'accept' } });
  f.complete(run.threadId, run.turnId, 'Done');
  assert.equal((await poll()).phase, 'completed');
  assert.deepEqual((await f.controller.panel({ panelToken })).codexUsage, waiting.codexUsage);
});

test('panel quick actions interrupt locally, clear bindings and plans, and disable without reactivating', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const run = await f.execute(ticket, 'Fix code');
  f.controller.change(ticket.owner, state => { state.plan = { cwd: f.cwd, text: 'Previous plan' }; });
  const fresh = await f.controller.panel({ panelToken, action: 'new_thread' });
  assert.equal(fresh.status, 'new_thread');
  assert.equal(f.controller.store.get(ticket.owner).binding, undefined);
  assert.equal(f.controller.store.get(ticket.owner).plan, undefined);
  const cancelled = await f.controller.panel({ panelToken, action: 'interrupt' });
  assert.equal(cancelled.enabled, true);
  assert.equal(cancelled.task.phase, 'interrupted');
  assert.equal(f.calls.find(call => call.name === 'turn/interrupt').args.threadId, run.threadId);
  const next = await f.execute(ticket, 'Continue in a fresh thread');
  assert.notEqual(next.threadId, run.threadId);
  const disabled = await f.controller.panel({ panelToken, action: 'disable' });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.mode, 'native');
  assert.equal(disabled.task.phase, 'interrupted');
  await assert.rejects(f.controller.panel({ panelToken, action: 'save', workspace: f.cwd }), /enable delegation/);
  await assert.rejects(f.controller.task(ticket, { mode: 'execute', prompt: 'Next change' }), /Enable AgyDex/);
  await assert.rejects(f.controller.panel({ panelToken: 'forged', action: 'interrupt' }), /expired/);
});

test('an enabled conversation switches modes and steers routine work directly', async t => {
  const f = fixture(t);
  const ticket = f.ticket();
  const legacy = { source: 'Antigravity', text: 'Previous handoff', time: 1 };
  f.controller.change(ticket.owner, state => { state.timeline = [legacy]; });
  await f.controller.open(f.ticket('ad-plan'), { mode: 'plan' }, f.host);
  const panel = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
  assert.equal(f.controller.store.get(ticket.owner).intent, 'plan');
  for (const mode of ['plan', 'inspect', 'review']) {
    const run = await f.controller.task(ticket, { mode, prompt: 'Check ' + mode });
    assert.equal(run.status, 'running');
    assert.equal(run.mode, mode);
    const thread = f.calls.findLast(call => ['thread/start', 'thread/resume'].includes(call.name));
    assert.equal(thread.args.sandbox, 'read-only');
    assert.equal(thread.args.approvalPolicy, 'never');
    if (mode === 'review') {
      const followUp = await f.controller.steer(ticket, { runId: run.id, prompt: 'Check the existing test coverage too' });
      assert.equal(followUp.status, 'steered');
    }
    f.complete(run.threadId, run.turnId, 'Checked ' + mode);
  }
  const run = await f.execute(ticket, 'Apply changes');
  assert.equal(run.mode, 'execute');
  assert.equal(f.calls.findLast(call => ['thread/start', 'thread/resume'].includes(call.name)).args.sandbox, 'workspace-write');
  const steer = f.controller.steer.bind(f.controller);
  const steerArgs = { runId: run.id, prompt: 'Include the agreed follow-up' };
  assert.equal((await steer(ticket, steerArgs)).status, 'steered');
  f.complete(run.threadId, run.turnId, 'Applied changes');
  const tokens = { inputTokens: 42, outputTokens: 24, totalTokens: 66 };
  f.notification('thread/tokenUsage/updated', { threadId: run.threadId, turnId: run.turnId,
    tokenUsage: { last: tokens, total: tokens } });
  const { timeline } = await f.controller.panel({ panelToken: panel.panelToken });
  assert.deepEqual(timeline[0], legacy);
  const [handoff, followUp, terminal] = timeline.slice(-3);
  assert.deepEqual({ ...handoff, time: 0 }, {
    source: 'Antigravity', text: 'Apply changes', time: 0, runId: run.id,
    kind: 'execute', model: 'default', effort: 'medium', threadId: run.threadId,
  });
  assert.equal(followUp.kind, 'steer');
  assert.equal(followUp.text, steerArgs.prompt);
  assert.equal(followUp.threadId, run.threadId);
  assert.equal(terminal.source, 'Codex');
  assert.equal(terminal.kind, 'execute');
  assert.equal(terminal.status, 'completed');
  assert.equal(terminal.model, handoff.model);
  assert.equal(terminal.effort, handoff.effort);
  assert.equal(terminal.threadId, run.threadId);
  assert.deepEqual(terminal.usage.threadTotal, tokens);

  await f.controller.open(f.ticket('ad-schedule'), { mode: 'schedule' }, f.host);
  f.controller.change(ticket.owner, state => { state.schedule = { id: 'schedule', status: 'running' }; });
  await assert.rejects(f.controller.task(ticket, { mode: 'inspect', prompt: 'Check while scheduled' }), /schedule round owns/);
  f.controller.change(ticket.owner, state => { state.schedule.status = 'completed'; });
  assert.equal((await f.controller.task(ticket, { mode: 'inspect', prompt: 'Check after schedule' })).status, 'running');
});

test('a bound thread restores default writable permissions each time inspect switches to execute', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const binding = await f.controller.legacy(ticket, { action: 'bind', threadId: 'original' });
  assert.equal(binding.threadId, 'original');

  for (const mode of ['inspect', 'execute', 'inspect', 'execute']) {
    const writable = mode === 'execute';
    const callCount = f.calls.length;
    const run = writable
      ? await f.execute(ticket, 'Apply approved changes')
      : await f.controller.task(ticket, { mode, prompt: 'Inspect the workspace' });
    assert.equal(run.status, 'running');
    assert.equal(run.threadId, 'original');
    const calls = f.calls.slice(callCount);
    const resume = calls.find(call => call.name === 'thread/resume').args;
    const turn = calls.find(call => call.name === 'turn/start').args;
    const approvalPolicy = writable ? 'on-request' : 'never';
    assert.equal(resume.threadId, run.threadId);
    assert.equal(resume.sandbox, writable ? 'workspace-write' : 'read-only');
    assert.equal(resume.approvalPolicy, approvalPolicy);
    assert.equal(turn.threadId, run.threadId);
    assert.equal(turn.approvalPolicy, approvalPolicy);
    assert.deepEqual(calls.filter(call => call.name === 'config/read').map(call => call.args),
      [{ cwd: f.cwd, includeLayers: false }]);
    assert.deepEqual(resume.config, writable ? undefined : isolatedTools);
    assert.ok(calls.findIndex(call => call.name === 'thread/unsubscribe') < calls.findIndex(call => call.name === 'thread/resume'));
    assert.equal(calls.some(call => call.name === 'windowsSandbox/readiness'), writable && process.platform === 'win32');
    f.complete(run.threadId, run.turnId, 'Done');
  }
});

test('writable tasks honor custom native sandbox and approval policy', async t => {
  const nativeConfig = { approval_policy: 'on-failure', sandbox_mode: 'danger-full-access' };
  const f = fixture(t, nativeConfig);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.execute(f.ticket('ad'), 'Apply approved changes');
  assert.equal(run.status, 'running');
  const start = f.calls.find(call => call.name === 'thread/start').args;
  assert.equal(start.cwd, f.cwd);
  assert.equal(start.sandbox, nativeConfig.sandbox_mode);
  assert.equal(start.approvalPolicy, nativeConfig.approval_policy);
  const { args } = f.calls.find(call => call.name === 'turn/start');
  assert.equal(args.approvalPolicy, nativeConfig.approval_policy);
  assert.equal(args.sandboxPolicy, undefined);
  assert.equal(start.config, undefined);
  assert.equal(f.calls.some(call => call.name === 'mcpServerStatus/list'), false);
  assert.equal(f.calls.some(call => call.name === 'windowsSandbox/readiness'), false);
});

test('named native profile is preserved on start, resume, and turn start', async t => {
  const f = fixture(t, { default_permissions: ':read-only' });
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const first = await f.execute(ticket, 'Apply a scoped change');
  f.complete(first.threadId, first.turnId);
  const second = await f.execute(ticket, 'Check the result');
  assert.equal(second.status, 'running');
  for (const method of ['thread/start', 'thread/resume', 'turn/start']) {
    const call = f.calls.find(call => call.name === method);
    assert.equal(call.args.permissions, ':read-only');
    assert.equal(call.args.sandbox, undefined);
    assert.equal(call.args.sandboxPolicy, undefined);
  }
  assert.equal(f.calls.some(call => call.name === 'windowsSandbox/readiness'), false);
});

test('read-only turns disable apps, MCP servers and plugins even if Windows readiness would fail', async t => {
  const f = fixture(t, { mcp_servers: { 'name.with.dot': { enabled: true } }, plugins: { 'example@local': { enabled: true } } });
  const request = f.codex.request;
  f.codex.request = (name, args, options) => {
    if (name === 'windowsSandbox/readiness') throw Error('Unexpected sandbox readiness check');
    return request(name, args, options);
  };
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const run = await f.controller.task(ticket, { mode: 'inspect', prompt: 'Read notes' });
  assert.equal(run.status, 'running');
  assert.deepEqual(f.calls.find(call => call.name === 'config/read').args, { cwd: f.cwd, includeLayers: false });
  assert.deepEqual(f.calls.find(call => call.name === 'thread/start').args.config, {
    features: { apps: false }, mcp_servers: { 'name.with.dot': { enabled: false } }, plugins: { 'example@local': { enabled: false } },
  });
});

test('legacy tasks use their original thread and current selected reasoning strength', async t => {
  const f = fixture(t);
  const panel = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
  await f.controller.panel({ panelToken: panel.panelToken, action: 'save', workspace: f.cwd, model: 'model-1', effort: 'high' });
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const selection = await f.controller.legacy(f.ticket('ad'), { action: 'bind' });
  assert.deepEqual(selection, { status: 'needs_selection', workspace: f.cwd, projectId: null,
    candidates: [{ id: 'original', name: 'Old task', cwd: f.cwd }] });
  const binding = await f.controller.legacy(f.ticket(), { action: 'bind', threadId: 'original' });
  assert.equal(binding.threadId, 'original');
  f.early((thread, turn) => f.complete(thread, turn, 'done before acknowledgement'));
  const run = await f.execute(f.ticket('ad'), 'continue');
  assert.equal(run.threadId, 'original');
  assert.equal(run.effort, 'high');
  assert.equal(run.status, 'completed');
  assert.equal(f.calls.find(call => call.name === 'thread/resume').args.threadId, 'original');
  assert.equal(f.calls.find(call => call.name === 'thread/resume').args.model, 'model-1');
  assert.equal(f.calls.find(call => call.name === 'turn/start').args.effort, 'high');

  f.early(undefined);
  const next = await f.execute(f.ticket('ad'), 'next');
  f.notification('turn/diff/updated', { threadId: run.threadId, turnId: run.turnId, diff: 'old diff' });
  const current = await f.controller.poll(f.ticket(), { runId: next.id, includeDiff: true });
  assert.equal(current.message, undefined);
  assert.equal(current.diff, undefined);
  assert.equal(current.status, 'running');
  await assert.rejects(f.controller.poll(f.ticket(), { runId: 'made-up' }), /Unknown/);
  assert.deepEqual(await f.controller.legacy(f.ticket(), { action: 'clear' }), { status: 'cleared' });
});

test('legacy binding rejects a different workspace', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  f.foreign();
  await assert.rejects(f.controller.legacy(f.ticket('ad'), { threadId: 'original' }, f.host), /does not match/);
});

test('native Plan is read-only and forwards exactly one matching user reply', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad-plan'), { mode: 'plan' }, f.host);
  const run = await f.controller.task(f.ticket('ad-plan'), { mode: 'plan', prompt: 'Plan a test' }, f.host);
  const params = f.calls.find(call => call.name === 'turn/start').args;
  const thread = f.calls.find(call => call.name === 'thread/start').args;
  assert.equal(thread.cwd, f.cwd);
  assert.equal(thread.sandbox, 'read-only');
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(params.approvalPolicy, 'never');
  assert.equal(params.collaborationMode.mode, 'plan');
  const questions = [{ id: 'framework', question: 'Which framework?', options: [{ label: 'node:test' }, { label: 'other label' }], isOther: true }];
  f.notification('item/tool/requestUserInput', { threadId: run.threadId, turnId: run.turnId, questions }, 6);
  const pending = await f.controller.interact(f.ticket(), { runId: run.id });
  assert.deepEqual(pending, { status: 'needs_user_input', runId: run.id, requestId: '6', kind: 'item/tool/requestUserInput',
    summary: 'Codex 需要你的回答才能继续当前回合。', questions });
  assert.deepEqual(f.replies, []);
  const args = { runId: run.id, requestId: pending.requestId, answers: { framework: { answers: ['standard library'] } } };
  const submitted = await f.controller.interact(f.ticket(), args);
  assert.equal(submitted.submitted, true);
  assert.equal(submitted.status, 'running');
  assert.equal((await f.controller.interact(f.ticket(), args)).submitted, undefined);
  assert.equal(f.replies.length, 1);
  assert.deepEqual(f.replies[0], { id: 6, result: { answers: args.answers } });
  await assert.rejects(f.controller.interact(f.ticket(undefined, 'second'), { runId: run.id }), /no longer belongs/);

  f.notification('item/permissions/requestApproval', {
    threadId: run.threadId, turnId: run.turnId, permissions: { network: { enabled: true } },
  }, 7);
  assert.equal((await f.controller.interact(f.ticket(), { runId: run.id })).submitted, true);
  assert.deepEqual(f.replies[1], { id: 7, result: { permissions: {}, scope: 'turn' } });
});

test('read-only thread verification rejects a different workspace or elevated sandbox or approvals', async t => {
  const f = fixture(t);
  const run = { cwd: f.cwd, write: false };
  const response = { cwd: f.cwd, modelProvider: 'openai', sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' };
  const options = { approvalPolicy: 'never' };
  await assert.rejects(checkReadyThread(f.codex, { ...response, cwd: f.folder }, run, options), /unexpected workspace/);
  await assert.rejects(checkReadyThread(f.codex, { ...response, sandbox: { type: 'workspaceWrite' } }, run, options), /read-only sandbox/);
  await assert.rejects(checkReadyThread(f.codex, { ...response, approvalPolicy: 'on-request' }, run, options), /permission elevation/);
});

test('write policy accepts native Codex sandbox and rejects unexpected workspace', async t => {
  const f = fixture(t);
  const run = { cwd: f.cwd, write: true };
  const options = await threadOptions(f.codex, run);
  const response = { cwd: f.cwd, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' };
  assert.deepEqual(await checkReadyThread(f.codex, response, run, options), { type: 'dangerFullAccess' });
  await assert.rejects(checkReadyThread(f.codex, { ...response, cwd: f.folder }, run, options), /unexpected workspace/);
});

test('native command approvals present extra permissions and network-only requests', t => {
  const f = fixture(t);
  const method = 'item/commandExecution/requestApproval';
  const additionalPermissions = { fileSystem: { write: ['extra root'] } };
  const extra = { params: { command: 'write report', additionalPermissions, reason: 'write approved report' }, method };
  const extraSummary = describeRequest(extra, undefined, f.cwd).summary;
  assert.deepEqual(answerRequest(extra, { decision: 'allow' }), { decision: 'accept' });
  assert.match(extraSummary, /write report/);
  assert.match(extraSummary, /extra root/);
  assert.match(extraSummary, /write approved report/);

  const network = { params: { networkApprovalContext: { host: 'example.com', protocol: 'https' } }, method };
  const networkSummary = describeRequest(network, undefined, f.cwd).summary;
  assert.deepEqual(answerRequest(network, { decision: 'decline' }), { decision: 'decline' });
  assert.match(networkSummary, /example\.com/);
  assert.match(networkSummary, /https/);
  assert.deepEqual(answerRequest(network, { decision: 'allow' }), { decision: 'accept' });
});

test('file and turn permission approvals present the requested scope', t => {
  const f = fixture(t);
  const file = { method: 'item/fileChange/requestApproval', params: { grantRoot: 'extra root', reason: 'update docs' } };
  const related = { changes: [{ path: 'extra root/README.md' }] };
  const fileSummary = describeRequest(file, related, f.cwd).summary;
  assert.deepEqual(answerRequest(file, { decision: 'allow' }), { decision: 'accept' });
  assert.match(fileSummary, /extra root\nextra root\/README\.md/);
  assert.match(fileSummary, /update docs/);
  assert.deepEqual(answerRequest(file, { decision: 'decline' }), { decision: 'decline' });
  assert.match(describeRequest(file, undefined, f.cwd).summary, /extra root/);

  const permissions = { network: { enabled: true } };
  const grant = { method: 'item/permissions/requestApproval', params: { permissions, reason: 'fetch documentation' } };
  const grantSummary = describeRequest(grant, undefined, f.cwd).summary;
  assert.deepEqual(answerRequest(grant, { decision: 'decline' }), { permissions: {}, scope: 'turn' });
  assert.match(grantSummary, /"network"/);
  assert.match(grantSummary, /fetch documentation/);
  assert.deepEqual(answerRequest(grant, { decision: 'allow' }), { permissions, scope: 'turn' });
});

test('writable approvals forward both scoped and escalated requests to the user', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.execute(f.ticket('ad'), 'Apply approved changes');
  const command = { threadId: run.threadId, turnId: run.turnId, command: 'tool argument', cwd: f.cwd };
  f.notification('item/commandExecution/requestApproval', { ...command, threadId: 'other' }, 10);
  f.notification('item/commandExecution/requestApproval', { ...command, availableDecisions: ['accept', 'acceptForSession', 'decline'] }, 11);
  f.notification('item/commandExecution/requestApproval', { ...command, additionalPermissions: { network: true } }, 12);
  const first = await f.controller.interact(f.ticket(), { runId: run.id });
  assert.equal(first.status, 'needs_user_input');
  assert.equal(first.requestId, '11');
  assert.match(first.summary, /tool argument/);
  assert.deepEqual(first.decisions, ['allow', 'allow_session', 'decline']);
  const second = await f.controller.interact(f.ticket(), { runId: run.id, requestId: '12' });
  assert.equal(second.status, 'needs_user_input');
  assert.match(second.summary, /"network": true/);
  const declined = await f.controller.interact(f.ticket(), { runId: run.id, requestId: second.requestId, decision: 'decline' });
  assert.equal(declined.status, 'waiting');
  const allowed = await f.controller.interact(f.ticket(), { runId: run.id, decision: 'allow_session' });
  assert.equal(allowed.status, 'running');
  assert.deepEqual(f.replies, [
    { rejected: 10 },
    { id: 12, result: { decision: 'decline' } },
    { id: 11, result: { decision: 'acceptForSession' } },
  ]);
});

test('exit interrupts the turn and rejects an answer submitted after exit', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad-plan'), { mode: 'plan' }, f.host);
  const run = await f.controller.task(f.ticket('ad-plan'), { mode: 'plan', prompt: 'Plan' }, f.host);
  f.notification('item/tool/requestUserInput', {
    threadId: run.threadId, turnId: run.turnId, questions: [{ id: 'q', question: 'question?' }],
  }, 9);
  const pending = await f.controller.interact(f.ticket(), { runId: run.id });
  assert.equal(pending.status, 'needs_user_input');
  assert.equal((await f.controller.exit(f.ticket('ad-exit'))).status, 'exited');
  await assert.rejects(f.controller.interact(f.ticket(), { runId: run.id, requestId: pending.requestId,
    answers: { q: { answers: ['late'] } } }), /no longer belongs/);
  assert.equal(f.replies.length, 0);
  assert.equal((await f.controller.exit(f.ticket('ad-exit'))).status, 'exited');
});

test('exit commits immediately and bounds a slow interrupt while retaining the lock until completion', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const run = await f.execute(ticket, 'Fix a test');
  f.controller.change(ticket.owner, state => {
    state.pendingConfirm = { token: 'pending' };
    state.schedule = { status: 'armed', nativeTask: 'native-task' };
  });
  const interrupt = Promise.withResolvers();
  const request = f.codex.request;
  f.codex.request = (method, args, options) => method === 'turn/interrupt' ? interrupt.promise : request(method, args, options);
  const started = performance.now();
  const exiting = f.controller.exit(f.ticket('ad-exit'));
  try {
    const state = f.controller.store.get(ticket.owner);
    assert.equal(state.enabled, false);
    assert.equal(state.generation, 1);
    assert.equal(state.pendingConfirm, undefined);
    assert.equal(state.schedule.status, 'cancelled');
    const result = await exiting;
    assert.ok(performance.now() - started < 1750);
    assert.equal(result.status, 'stop_unverified');
    assert.equal(result.nativeTaskToCancel, 'native-task');
    assert.equal(result.mode, 'native');
    assert.equal(f.controller.store.active()[0].id, run.id);
  } finally {
    f.notification('turn/completed', { threadId: run.threadId, turn: { id: run.turnId, status: 'interrupted' } });
    interrupt.resolve({});
    await f.controller.current.get(ticket.owner).interrupting;
  }
  assert.equal(f.controller.store.active().length, 0);
});

test('workspace write lock protects different conversations', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  await f.execute(f.ticket('ad'), 'first');
  const second = f.ticket('ad', 'second');
  await f.controller.open(second, { mode: 'delegate' }, f.host);
  await assert.rejects(f.execute(second, 'second'), /already owns/);
});

test('a disconnect retains the workspace lock', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.execute(f.ticket('ad'), 'write');
  f.codex.emit('disconnected');
  const status = await f.controller.poll(f.ticket(), { runId: run.id });
  assert.equal(status.status, 'unverified');
  await assert.rejects(f.execute(f.ticket('ad'), 'write again'), /already owns/);
});

test('schedule creation carries intent across turns and still requires confirmation', async t => {
  const f = fixture(t);
  const args = { action: 'create', intervalSeconds: 60, goal: 'Check tests', scope: 'Inspect', criteria: ['green'] };
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  await assert.rejects(f.schedule.handle(f.ticket('ad-schedule'), args), /Use \/ad-schedule to authorize a timer/);

  await f.controller.open(f.ticket('ad-schedule'), { mode: 'schedule' }, f.host);
  const followUp = f.ticket(undefined);
  const pending = await f.schedule.handle(followUp, args);
  assert.equal(pending.status, 'needs_confirmation');
  assert.equal(pending.retryWithMajorAction, true);
  const approved = hostApproved(f.folder, followUp, 'schedule', args);
  assert.equal((await f.schedule.handle(approved, { ...args, scope: 'Changed scope' })).status, 'needs_confirmation');
  assert.equal(f.controller.store.get(followUp.owner).schedule, undefined);
  const timer = await f.schedule.handle(approved, args);
  assert.equal(timer.status, 'armed');
  assert.equal(timer.timer.DurationSeconds, 60);
});

test('scheduled check is bounded to one approved round and stops when verified', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-schedule');
  await f.controller.open(ticket, { mode: 'schedule' }, f.host);
  const timer = await f.createSchedule(ticket, { intervalSeconds: 60, goal: 'Check tests', scope: 'Inspect', criteria: ['green'] });
  assert.match(timer.timer.Prompt, /^AGYDEX_TIMER /);
  await f.schedule.handle(ticket, { action: 'armed', wake: timer.wake, nativeTaskId: 'native-task' }, f.host);
  const tick = () => f.schedule.handle({ ...f.ticket(), wake: timer.wake }, { action: 'tick', wake: timer.wake }, f.host);
  assert.equal((await tick()).status, 'ignored');
  f.advance(60_000);
  const [first, duplicate] = await Promise.all([tick(), tick()]);
  assert.equal(first.mode, 'schedule');
  assert.equal(duplicate.status, 'ignored');
  const report = { outcome: 'done', summary: 'checked', checks: [{ criterion: 'green', passed: true, evidence: 'native result passed' }] };
  f.complete(first.threadId, first.turnId, JSON.stringify(report));
  const result = await f.schedule.handle(f.ticket(), { action: 'result', runId: first.id, verified: true }, f.host);
  assert.equal(result.status, 'completed');
  assert.equal(result.timer, undefined);
});

test('MCP handshake exposes the panel and native user flows without requesting a form', async t => {
  const f = fixture(t);
  const toServer = new PassThrough();
  const toHost = new PassThrough();
  const server = new Rpc(toServer, toHost);
  const host = new Rpc(toHost, toServer);
  const tickets = openTickets(f.folder);
  const store = new Store(f.folder);
  f.codex.removeAllListeners('message');
  const html = readFileSync(new URL('../plugin/ui/panel.html', import.meta.url), 'utf8');
  makeServer({ rpc: server, codex: f.codex, store, tickets, html, quota: f.quota });
  f.cleanup.push(() => {
    host.close();
    server.close();
    toServer.end();
    toHost.end();
    tickets.close();
    store.db.close();
  });
  const serverRequests = [];
  host.on('message', ({ id, method }) => {
    serverRequests.push(method);
    host.send({ id, result: { action: 'cancel' } });
  });

  const init = await host.request('initialize', { protocolVersion: '2025-11-25', capabilities: {
    elicitation: { form: {} }, extensions: {
      'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
      'com.google.antigravity/ui': { entrypoints: ['aux_pane'] },
    },
  } });
  assert.equal(init.serverInfo.name, 'AgyDex');
  assert.equal(init.serverInfo.version, '2.6.1');
  host.send({ method: 'notifications/initialized' });
  const list = await host.request('tools/list');
  const open = list.tools.find(tool => tool.name === 'bar');
  const schema = (name, property) => list.tools.find(tool => tool.name === name).inputSchema.properties[property];
  assert.deepEqual(schema('open', 'projectId'), { type: 'string' });
  assert.deepEqual(schema('open', 'workspace'), { type: 'string' });
  for (const name of ['task', 'schedule', 'steer']) assert.equal(schema(name, 'confirmToken'), undefined);
  for (const name of ['task', 'steer']) assert.deepEqual(schema(name, 'majorAction'), { type: 'boolean' });
  assert.deepEqual(schema('panel_state', 'refreshQuota'), { type: 'boolean' });
  assert.deepEqual(schema('panel_state', 'action').enum, ['view', 'save', 'save_defaults', 'enable', 'set_balance', 'interrupt', 'new_thread', 'disable']);
  assert.deepEqual(schema('panel_state', 'scope').enum, ['session', 'defaults']);
  assert.deepEqual(schema('panel_state', 'balance'), { type: 'integer' });
  assert.deepEqual(schema('interact', 'requestId'), { type: 'string' });
  assert.deepEqual(schema('interact', 'decision').enum, ['allow', 'allow_session', 'decline']);
  assert.deepEqual(schema('interact', 'answers'), { type: 'object' });
  assert.equal(open._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
  const resource = await host.request('resources/read', { uri: open._meta.ui.resourceUri });
  assert.equal(resource.contents[0].text, html);
  assert.deepEqual(resource.contents[0]._meta.ui.csp, {});

  const invoke = (name, args, lastUserInput) => {
    const event = { conversationId: 'first', workspacePaths: [f.cwd], cwd: f.cwd, lastUserInput,
      toolCall: { name: 'mcp_agydex_bridge_' + name, args } };
    const { overwrite, decision } = issueTicket(event, () => openTickets(f.folder), f.folder);
    assert.equal(decision, args.majorAction ? 'force_ask' : 'allow');
    return host.request('tools/call', { name, arguments: overwrite });
  };
  const panel = await invoke('bar', {}, 'Show /ad-bar');
  assert.equal(panel.structuredContent.enabled, true);
  assert.equal(panel.structuredContent.quota.codex.loading, true);
  assert.equal(panel.structuredContent.catalogLoading, true);
  assert.ok(panel._meta.panelToken);
  assert.doesNotMatch(panel.content[0].text, new RegExp(panel._meta.panelToken));
  await f.quota.read();
  const refreshing = await host.request('tools/call', { name: 'panel_state',
    arguments: { panelToken: panel._meta.panelToken, refreshQuota: true } });
  assert.equal(refreshing.structuredContent.quota.antigravity.loading, true);
  await f.quota.read();
  const refreshed = await host.request('tools/call', { name: 'panel_state',
    arguments: { panelToken: panel._meta.panelToken } });
  assert.equal(refreshed.structuredContent.quota.antigravity.available, true);
  assert.equal(f.agyReads, 2);
  const forged = await host.request('tools/call', { name: 'open', arguments: { mode: 'plan', _hostTicket: 'forged' } });
  assert.equal(forged.isError, true);

  const opened = await invoke('open', { mode: 'plan', workspace: f.cwd }, 'Please use /ad-plan');
  assert.equal(JSON.parse(opened.content[0].text).workspace, f.cwd);
  const plan = await invoke('task', { mode: 'plan', prompt: 'Plan one check' }, 'Please use /ad-plan');
  assert.equal(plan.structuredContent, undefined);
  const run = JSON.parse(plan.content[0].text);
  assert.equal(run.nativePlan, true);
  const questions = [{ id: 'check', question: 'Which check?' }];
  f.notification('tool/requestUserInput', { threadId: run.threadId, turnId: run.turnId, questions }, 'question');
  const input = await invoke('interact', { runId: run.id }, 'Please use /ad-plan');
  assert.deepEqual(JSON.parse(input.content[0].text).questions, questions);
  const answers = { check: { answers: ['One check'] } };
  const reply = await invoke('interact', { runId: run.id, requestId: 'question', answers }, 'One check');
  assert.equal(JSON.parse(reply.content[0].text).submitted, true);
  assert.deepEqual(f.replies, [{ id: 'question', result: { answers } }]);

  f.complete(run.threadId, run.turnId);
  const executeInput = 'Please run this with /ad';
  await invoke('open', { mode: 'delegate' }, executeInput);
  const args = { mode: 'execute', prompt: 'Apply one change', majorAction: true };
  const approved = await invoke('task', args, executeInput);
  assert.equal(JSON.parse(approved.content[0].text).status, 'running');
  assert.deepEqual(serverRequests, []);
});

test('non-UI bar saves with /ad-bar or after opening the panel in that conversation', async t => {
  const f = fixture(t);
  const toServer = new PassThrough();
  const toHost = new PassThrough();
  const server = new Rpc(toServer, toHost);
  const host = new Rpc(toHost, toServer);
  const tickets = openTickets(f.folder);
  makeServer({ rpc: server, codex: f.codex, store: f.controller.store, tickets, html: '', quota: f.quota });
  f.cleanup.push(() => {
    host.close();
    server.close();
    toServer.end();
    toHost.end();
    tickets.close();
  });
  const serverRequests = [];
  host.on('message', ({ id, method }) => {
    serverRequests.push(method);
    host.send({ id, result: { action: 'cancel' } });
  });
  await host.request('initialize', { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } } });
  host.send({ method: 'notifications/initialized' });

  const bar = (args, command, owner) => {
    const ticket = tickets.issue({ ...f.ticket(command, owner), name: 'bar' });
    return host.request('tools/call', { name: 'bar', arguments: { ...args, _hostTicket: ticket } });
  };
  const args = { action: 'save', workspace: f.cwd, model: 'model-1', effort: 'high' };
  const opened = await bar({}, 'ad-bar');
  assert.equal(JSON.parse(opened.content[0].text).enabled, true);
  assert.equal(opened._meta, undefined);

  await f.controller.open(f.ticket('ad', 'second'), { mode: 'delegate' }, f.host);
  assert.equal(JSON.parse((await bar({}, undefined, 'second')).content[0].text).enabled, true);
  const rejected = await bar(args, undefined, 'second');
  assert.equal(rejected.isError, true);
  assert.equal(rejected.content[0].text, 'Use /ad-bar to configure this conversation.');
  assert.deepEqual(f.controller.store.get('first').config, {});
  const saved = await bar(args, undefined);
  assert.equal(JSON.parse(saved.content[0].text).enabled, true);
  assert.deepEqual(JSON.parse(saved.content[0].text).config, { workspace: f.cwd, model: 'model-1', effort: 'high', balance: 50 });
  assert.deepEqual(JSON.parse((await bar(args, 'ad-bar', 'third')).content[0].text).config,
    { workspace: f.cwd, model: 'model-1', effort: 'high', balance: 50 });
  assert.deepEqual(serverRequests, []);
});

test('a non-form host can start native read-only Plan with an image', async t => {
  const f = fixture(t);
  const noForm = { form: false };
  await f.controller.open(f.ticket('ad-plan'), { mode: 'plan' }, noForm);
  const image = path.join(f.cwd, 'plan.png');
  writeFileSync(image, 'fixture');
  const result = await f.controller.task(f.ticket(), { mode: 'plan', prompt: 'Plan', imagePaths: [image] });
  assert.equal(result.mode, 'plan');
  const start = f.calls.find(call => call.name === 'turn/start').args;
  assert.equal(start.approvalPolicy, 'never');
  assert.deepEqual(start.input.at(-1), { type: 'localImage', path: image });
});

test('bar lists Codex projects and allows delegation without Antigravity mounted roots', async t => {
  const f = fixture(t);
  const ticket = { command: 'ad-bar', owner: 'no-roots', roots: [], cwd: '' };
  const panel = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const saved = await f.controller.panel({ panelToken: panel.panelToken, action: 'save', workspace: f.cwd });
  assert.equal(saved.config.workspace, f.cwd);
  await f.controller.open({ ...ticket, command: 'ad' }, { mode: 'delegate' }, f.host);
  const run = await f.execute(ticket, 'write');
  assert.equal(run.status, 'running');
  assert.equal(f.calls.find(call => call.name === 'thread/start').args.cwd, f.cwd);
});

test('zero-config scope prefers the current directory, then the first valid workspace', async t => {
  const f = fixture(t);
  const other = realpathSync.native(path.join(f.folder, 'other'));
  const current = { ...f.ticket('ad'), cwd: other, roots: [f.cwd] };
  const opened = await f.controller.open(current, { mode: 'delegate' }, f.host);
  assert.equal(opened.workspace, other);
  assert.equal((await f.controller.task(current, { mode: 'inspect', prompt: 'Inspect current' })).status, 'running');
  const invalid = path.join(f.folder, 'missing');
  const second = { ...f.ticket('ad-plan', 'second'), cwd: invalid, roots: [invalid, f.cwd, other] };
  assert.equal((await f.controller.open(second, { mode: 'plan' }, f.host)).workspace, f.cwd);
  assert.deepEqual(f.controller.store.get('first').config, {});
  assert.equal(f.calls.some(call => call.name === 'project/list'), false);
  const noWorkspace = { ...second, roots: [] };
  await assert.rejects(f.controller.open(noWorkspace, { mode: 'plan' }, f.host), /Select a Codex project using \/ad-bar/);
});

test('zero-config delegation, legacy lookup and schedule use the first Codex project with no mounted roots', async t => {
  const f = fixture(t);
  const extra = realpathSync.native(path.join(f.folder, 'other'));
  const project = { id: 'proj-01', name: 'Codex project', roots: [f.cwd, extra] };
  f.projects.push(project, { id: 'proj-02', name: 'Second project', roots: [extra] });
  const ticket = { ...f.ticket('ad'), cwd: '', roots: [] };
  const opened = await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  assert.deepEqual(opened.project, project);
  assert.deepEqual(opened.projects, f.projects);
  assert.equal(opened.workspace, f.cwd);
  const selection = await f.controller.legacy(ticket, { action: 'bind' });
  assert.equal(selection.projectId, project.id);
  assert.equal(f.calls.find(call => call.name === 'thread/list').args.projectId, project.id);
  const run = await f.execute(ticket, 'Default project');
  const start = f.calls.find(call => call.name === 'thread/start').args;
  assert.equal(start.projectId, project.id);
  assert.deepEqual(start.runtimeWorkspaceRoots, project.roots);
  assert.deepEqual(f.controller.store.get(ticket.owner).config, {});
  f.complete(run.threadId, run.turnId);

  const scheduling = { ...ticket, command: 'ad-schedule' };
  await f.controller.open(scheduling, { mode: 'schedule' }, f.host);
  const timer = await f.createSchedule(scheduling, { intervalSeconds: 60, goal: 'Check tests', scope: 'Inspect', criteria: ['green'] });
  await f.schedule.handle(scheduling, { action: 'armed', wake: timer.wake, nativeTaskId: 'native-task' });
  f.advance(60_000);
  const tick = await f.schedule.handle({ ...ticket, cwd: extra }, { action: 'tick', wake: timer.wake });
  assert.equal(tick.status, 'running');
  assert.deepEqual(f.calls.filter(call => call.name === 'thread/start').at(-1).args, {
    cwd: f.cwd, projectId: project.id, runtimeWorkspaceRoots: project.roots, sandbox: 'read-only', approvalPolicy: 'never', config: isolatedTools,
  });
});

test('open can select an unmounted project and root, or a standalone workspace', async t => {
  const f = fixture(t);
  const extra = realpathSync.native(path.join(f.folder, 'other'));
  const project = { id: 'proj-01', name: 'Codex project', roots: [extra, f.folder] };
  f.projects.push(project);
  const ticket = f.ticket('ad');
  await assert.rejects(f.controller.open(ticket, { mode: 'delegate', projectId: 'missing' }, f.host), /not found/);
  await assert.rejects(f.controller.open(ticket, { mode: 'delegate', projectId: project.id, workspace: f.cwd }, f.host), /workspace root/);
  const opened = await f.controller.open(ticket, { mode: 'delegate', projectId: project.id, workspace: f.folder }, f.host);
  assert.deepEqual(opened.project, project);
  assert.equal(opened.workspace, f.folder);
  await f.controller.task(f.ticket(), { mode: 'inspect', prompt: 'Inspect selected root' });
  const start = f.calls.find(call => call.name === 'thread/start').args;
  assert.equal(start.cwd, f.folder);
  assert.equal(start.projectId, project.id);
  assert.deepEqual(start.runtimeWorkspaceRoots, project.roots);
  const standalone = await f.controller.open({ ...ticket, cwd: '', roots: [] }, { mode: 'delegate', workspace: f.cwd }, f.host);
  assert.equal(standalone.workspace, f.cwd);
  assert.equal(standalone.project, null);
});

test('bar lists named Codex projects from project/list and binds threads to projectId and all roots', async t => {
  const f = fixture(t);
  const extra = path.join(path.dirname(f.cwd), 'extra-root');
  mkdirSync(extra, { recursive: true });
  const baseRequest = f.codex.request;
  f.codex.request = async (name, args, options) => {
    if (name === 'project/list') {
      return {
        data: [{
          id: 'proj-01',
          name: 'My Codex Project',
          roots: [{ path: f.cwd }, { path: extra }],
        }],
      };
    }
    return baseRequest(name, args, options);
  };
  const emptyTicket = { command: 'ad-bar', owner: 'proj-owner', roots: [f.cwd, extra], cwd: f.cwd };
  const panel = await f.controller.open(emptyTicket, { mode: 'bar' }, f.host);
  await f.controller.catalog();
  assert.deepEqual((await f.controller.panel({ panelToken: panel.panelToken })).projects,
    [{ id: 'proj-01', name: 'My Codex Project', roots: [f.cwd, extra] }]);
  const saved = await f.controller.panel({ panelToken: panel.panelToken, action: 'save', projectId: 'proj-01', model: 'model-1', effort: 'high' });
  assert.equal(saved.config.projectId, 'proj-01');
  assert.equal(saved.config.projectName, 'My Codex Project');
  assert.equal(saved.config.workspace, f.cwd);
  assert.deepEqual(saved.config.roots, [f.cwd, extra]);

  await f.controller.open({ ...emptyTicket, command: 'ad' }, { mode: 'delegate' }, f.host);
  const run = await f.execute({ ...emptyTicket, command: 'ad' }, 'work in project');
  assert.equal(run.status, 'running');
  const startCall = f.calls.find(call => call.name === 'thread/start');
  assert.equal(startCall.args.projectId, 'proj-01');
  assert.deepEqual(startCall.args.runtimeWorkspaceRoots, [f.cwd, extra]);
});

test('an unacknowledged turn is recovered from the matching persisted input without resubmission', async t => {
  const f = fixture(t);
  const base = f.codex.request;
  let historical;
  f.codex.request = async (method, args, options) => {
    if (method === 'turn/start' && !historical) {
      options.beforeSend();
      historical = { id: 'recovered-turn', status: 'completed', items: [
        { id: 'server-message', type: 'userMessage', content: [{ ...args.input[0], text_elements: [] }] },
        { id: 'answer', type: 'agentMessage', text: 'verified result' },
      ] };
      throw Object.assign(Error('start acknowledgement timed out'), { uncertain: true });
    }
    if (method === 'thread/turns/list') return { data: [historical].filter(Boolean) };
    return base(method, args, options);
  };
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const sent = await f.execute(f.ticket('ad'), 'original input');
  assert.equal(sent.status, 'unverified');
  assert.equal(sent.turnId, undefined);
  assert.equal(f.controller.store.active().length, 1);
  const recovered = await f.controller.poll(f.ticket(), { runId: sent.id });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.turnId, historical.id);
  assert.equal(recovered.message, 'verified result');
  assert.equal(f.controller.store.active().length, 0);
  const later = await f.execute(f.ticket('ad'), 'next approved input');
  assert.equal(later.status, 'running');
});

test('a late RPC acknowledgement is delivered once after the caller timed out', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rpc = new Rpc(input, output);
  try {
    const late = [];
    await assert.rejects(rpc.request('turn/start', {}, 5, '', result => late.push(result)), /Timed out/);
    input.write(JSON.stringify({ id: 1, result: { turn: { id: 'late' } } }) + '\n');
    input.write(JSON.stringify({ id: 1, result: { turn: { id: 'duplicate' } } }) + '\n');
    assert.deepEqual(late, [{ turn: { id: 'late' } }]);
  } finally {
    rpc.close();
    input.end();
    output.end();
  }
});

test('poll returns terminal content once by revision and never creates another turn', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.controller.task(f.ticket('ad'), { mode: 'inspect', prompt: 'read' }, f.host);
  const usage = { totalTokens: 23, inputTokens: 17, outputTokens: 6, cachedInputTokens: 0, reasoningOutputTokens: 2 };
  f.notification('turn/diff/updated', { threadId: run.threadId, turnId: run.turnId, diff: 'diff payload' });
  f.notification('thread/tokenUsage/updated', { threadId: run.threadId, turnId: run.turnId, tokenUsage: { last: usage, total: usage } });
  f.complete(run.threadId, run.turnId, 'x'.repeat(20_000));
  const result = await f.controller.poll(f.ticket(), { runId: run.id, sinceRevision: run.revision });
  assert.equal(result.message.length, 20_000);
  assert.equal(result.diff, undefined);
  assert.deepEqual(result.usage.lastRequest, usage);
  const duplicate = await f.controller.poll(f.ticket(), { runId: run.id, sinceRevision: result.revision });
  assert.deepEqual(duplicate, { id: run.id, revision: result.revision, status: 'completed', unchanged: true });
  assert.equal((await f.controller.poll(f.ticket(), { runId: run.id, includeDiff: true })).diff, 'diff payload');
  assert.equal(f.calls.filter(call => call.name === 'turn/start').length, 1);
});

test('watchdog interrupts a run with no initial progress and releases its workspace lock', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.execute(f.ticket('ad'), 'bounded');
  f.advance(89_999);
  await f.controller.stopRevoked();
  assert.equal(f.controller.store.active().length, 1);
  f.advance(1);
  await f.controller.stopRevoked();
  assert.equal((await f.controller.poll(f.ticket(), { runId: run.id })).status, 'interrupted');
  assert.equal(f.controller.store.active().length, 0);
  assert.equal(f.calls.filter(call => call.name === 'turn/interrupt').length, 1);
});

test('watchdog limits the total runtime even while Codex continues to emit activity', async t => {
  const f = fixture(t);
  await f.controller.open(f.ticket('ad'), { mode: 'delegate' }, f.host);
  const run = await f.execute(f.ticket('ad'), 'bounded');
  f.advance(20 * 60_000);
  f.notification('item/reasoning/summaryTextDelta', { threadId: run.threadId, turnId: run.turnId });
  await f.controller.stopRevoked();
  const result = await f.controller.poll(f.ticket(), { runId: run.id });
  assert.equal(result.status, 'interrupted');
  assert.match(result.error, /task timeout/);
});

test('schedule results survive bridge restart and round limits prevent further timers', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-schedule');
  await f.controller.open(ticket, { mode: 'schedule' }, f.host);
  const created = await f.createSchedule(ticket, {
    intervalSeconds: 60, maxRounds: 1, goal: 'Check tests', scope: 'Inspect', criteria: ['green'],
  });
  await f.schedule.handle(ticket, { action: 'armed', wake: created.wake, nativeTaskId: 'native-task' }, f.host);
  f.advance(60_000);
  assert.equal((await f.schedule.handle(ticket, { action: 'tick', wake: 'stale-wake' }, f.host)).status, 'ignored');
  const run = await f.schedule.handle(ticket, { action: 'tick', wake: created.wake }, f.host);
  f.complete(run.threadId, run.turnId, JSON.stringify({ outcome: 'continue', summary: 'checked', checks: [] }));
  const restarted = new Schedules(new Controller({ codex: f.codex, store: f.controller.store }));
  const result = await restarted.handle(ticket, { action: 'result', runId: run.id }, f.host);
  assert.equal(result.status, 'paused');
  assert.equal(result.reason, 'round_limit');
  assert.equal(result.timer, undefined);
  await assert.rejects(restarted.handle(ticket, { action: 'resume' }), /approved round limit/);
  f.controller.change(ticket.owner, state => { state.schedule.maxRounds = 2; });
  const resume = await restarted.handle(ticket, { action: 'resume' });
  assert.equal(resume.status, 'armed');
  assert.notEqual(resume.wake, created.wake);
  assert.equal(f.controller.store.get(ticket.owner).schedule.rounds, 1);
});

test('an orphaned running schedule is paused on status instead of launching again', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-schedule');
  await f.controller.open(ticket, { mode: 'schedule' }, f.host);
  f.controller.change(ticket.owner, state => { state.schedule = { id: 'old', status: 'running' }; });
  const status = await f.schedule.handle(ticket, { action: 'status' }, f.host);
  assert.equal(status.status, 'paused');
  assert.equal(status.reason, 'interrupted_round');
  assert.equal(f.calls.filter(call => call.name === 'turn/start').length, 0);
});

test('a running schedule remains running while the original bridge is alive', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-schedule');
  await f.controller.open(ticket, { mode: 'schedule' }, f.host);
  const pid = process.pid + 1;
  const kill = process.kill;
  t.mock.method(process, 'kill', (target, signal) => target === pid && signal === 0 ? true : kill(target, signal));
  f.controller.change(ticket.owner, state => {
    state.schedule = { id: 'running-schedule', status: 'running', runId: 'live-run' };
  });
  f.controller.store.update({ id: 'live-run', owner: ticket.owner, cwd: f.cwd, pid, status: 'running', submitted: true });
  const recovery = await f.controller.reconcile(f.controller.store.active()[0]);
  assert.equal(recovery.liveOwner, true);
  const result = await f.schedule.handle(ticket, { action: 'status' });
  assert.equal(result.status, 'running');
  assert.equal(result.runId, 'live-run');
});

test('images, steering and native review use their App Server methods with scoped input', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const file = path.join(f.cwd, 'picture.png');
  const outside = path.join(f.folder, 'outside.png');
  writeFileSync(file, 'fixture');
  writeFileSync(outside, 'fixture');
  await assert.rejects(f.controller.task(ticket, { mode: 'inspect', prompt: 'image', imagePaths: [outside] }, f.host), /selected workspace/);
  const run = await f.controller.task(ticket, { mode: 'inspect', prompt: 'image', imagePaths: [file] }, f.host);
  const request = f.calls.find(call => call.name === 'turn/start').args;
  assert.deepEqual(request.input.at(-1), { type: 'localImage', path: realpathSync.native(file) });
  const steerArgs = { runId: run.id, prompt: 'Focus on its shape', majorAction: true };
  const pending = await f.controller.steer(ticket, steerArgs);
  assert.equal(pending.status, 'needs_confirmation');
  const approved = hostApproved(f.folder, ticket, 'steer', steerArgs);
  assert.equal((await f.controller.steer(approved, { ...steerArgs, prompt: 'Different follow-up' })).status, 'needs_confirmation');
  assert.equal(f.calls.some(call => call.name === 'turn/steer'), false);
  const steer = await f.controller.steer(approved, steerArgs);
  assert.equal(steer.status, 'steered');
  assert.equal(f.calls.find(call => call.name === 'turn/steer').args.expectedTurnId, run.turnId);
  f.complete(run.threadId, run.turnId, 'square');
  const review = await f.controller.task(ticket, { mode: 'review' }, f.host);
  const native = f.calls.find(call => call.name === 'review/start').args;
  assert.deepEqual(native.target, { type: 'uncommittedChanges' });
  assert.equal(f.calls.filter(call => call.name === 'thread/start').at(-1).args.approvalPolicy, 'never');
  assert.notEqual(review.threadId, run.threadId);
  f.notification('item/completed', { threadId: review.threadId, turnId: review.turnId,
    item: { id: 'review', type: 'exitedReviewMode', review: 'native review report' } });
  f.complete(review.threadId, review.turnId);
  assert.equal((await f.controller.poll(ticket, { runId: review.id })).message, 'native review report');
});

test('five gear profiles normalize canonical values, tiers, and legacy percentages', () => {
  assert.deepEqual([MIN_BALANCE, DEFAULT_BALANCE, MAX_BALANCE], [10, 50, 100]);
  assert.deepEqual(BALANCE_LEVELS.map(profile => profile.allowedModes), [
    ['inspect', 'plan', 'execute', 'review'], ['inspect', 'plan', 'execute', 'review'], ['execute', 'review'], ['review'], [],
  ]);
  for (const profile of BALANCE_LEVELS) {
    assert.equal(normalizeBalance(profile.tier), profile.balance);
    assert.equal(normalizeBalance(profile.balance), profile.balance);
    assert.equal(balanceProfile(profile.balance), profile);
    for (const mode of ['inspect', 'plan', 'execute', 'review']) {
      assert.equal(isModeAllowed(profile.balance, mode), profile.allowedModes.includes(mode));
      assert.equal(isRunAllowed(profile.balance, mode), profile.allowedModes.includes(mode));
    }
    for (const mode of ['steer', 'legacy', 'schedule']) assert.equal(isRunAllowed(profile.balance, mode), profile.level <= 3);
  }
  for (const [value, expected] of [
    [undefined, 50], [null, 50], ['', 50], [' ', 50], [NaN, 50], ['invalid', 50], [0, 10], [5, 10], [25, 10],
    [26, 50], [50, 50], [59, 50], [60, 70], ['73', 70], [79, 70], [80, 90], [99, 90], [100, 100], [120, 100],
  ]) assert.equal(normalizeBalance(value), expected, String(value));
  assert.equal(isNativeOnly(95), false);
  assert.equal(isNativeOnly(100), true);
  assert.equal(isAuditOnly(80), true);
  assert.equal(isAuditOnly(100), false);
  assert.deepEqual([70, 90, 100].map(balanceBlockReason), [null, 'audit_only', 'native_only']);
});

test('gear 5 drains submitted work and blocks new native-only delegation', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const panel = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  assert.equal(panel.balance, 50);

  const activeRun = await f.execute(ticket, 'Edit one file');
  const callsBeforeSilent = f.calls.length;
  const silent = await f.controller.panel({ panelToken: panel.panelToken, action: 'set_balance', balance: 100 });
  assert.equal(silent.balance, 100);
  assert.equal(silent.balanceProfile.tier, 'native_only');
  assert.equal(silent.balanceProfile.nativeOnly, true);
  assert.equal(silent.task.draining, true);
  await f.controller.stopRevoked();
  assert.equal(f.calls.slice(callsBeforeSilent).some(call => call.name === 'turn/interrupt'), false);
  assert.equal(f.controller.store.active()[0].id, activeRun.id);

  const silentReminder = delegationReminder({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'first', lastUserInput: 'Inspect code' }, f.folder);
  const silentText = silentReminder.injectSteps[0].systemMessage.systemMessage;
  assert.match(silentText, /gear="5\/5 \(纯原生模式\)".*no delegation.*zero Codex calls/);
  assert.ok(silentText.includes('runId=' + JSON.stringify(activeRun.id) + ' is draining'));
  assert.doesNotMatch(silentText, /Allowed agydex_bridge task modes/);

  const callsAtSilent = f.calls.length;
  await assert.rejects(f.controller.task(ticket, { mode: 'inspect', prompt: 'Read a file' }), /Antigravity 100% \/ Codex 0%/);
  await assert.rejects(f.controller.task(ticket, { mode: 'execute', prompt: 'Edit a file' }), /Antigravity 100% \/ Codex 0%/);
  await assert.rejects(f.controller.task(ticket, { mode: 'review' }), /Antigravity 100% \/ Codex 0%/);
  await assert.rejects(f.controller.steer(ticket, { runId: activeRun.id, prompt: 'Keep going' }), /Antigravity 100% \/ Codex 0%/);
  await assert.rejects(f.controller.legacy(ticket, { action: 'bind' }), /Antigravity 100% \/ Codex 0%/);
  await f.controller.open(f.ticket('ad-schedule'), { mode: 'schedule' }, f.host);
  await assert.rejects(f.schedule.handle(f.ticket('ad-schedule'), {
    action: 'create', intervalSeconds: 60, maxRounds: 1, goal: 'Check', scope: 'Read', criteria: ['ok'],
  }), /Antigravity 100% \/ Codex 0%/);
  assert.equal(f.calls.length, callsAtSilent);
  f.complete(activeRun.threadId, activeRun.turnId);
  assert.equal((await f.controller.poll(ticket, { runId: activeRun.id })).status, 'completed');
  assert.deepEqual(f.controller.store.active(), []);

  await f.controller.panel({ panelToken: panel.panelToken, action: 'set_balance', balance: 50 });
  const created = await f.createSchedule(f.ticket('ad-schedule'), {
    intervalSeconds: 60, maxRounds: 2, goal: 'Check', scope: 'Read', criteria: ['ok'],
  });
  await f.schedule.handle(f.ticket('ad-schedule'), { action: 'armed', wake: created.wake, nativeTaskId: 'timer-native-only' });
  await f.controller.panel({ panelToken: panel.panelToken, action: 'set_balance', balance: 100 });
  f.advance(60_000);
  const tickCalls = f.calls.length;
  const paused = await f.schedule.handle(f.ticket('ad-schedule'), { action: 'tick', wake: created.wake });
  assert.deepEqual(paused, { status: 'paused', reason: 'native_only' });
  await assert.rejects(f.schedule.handle(f.ticket('ad-schedule'), { action: 'resume' }), /Antigravity 100% \/ Codex 0%/);
  assert.equal(f.calls.length, tickCalls);
});

test('gear 5 opens with existing, local, or cached scope without fetching Codex projects', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-plan');
  const localRoot = realpathSync.native(path.join(f.folder, 'other'));
  f.controller.store.setDefaults({ balance: 100, workspace: f.cwd });
  f.projects.push({ id: 'proj-1', name: 'Example project', roots: [localRoot] });

  const cold = await f.controller.open(ticket, { mode: 'plan', projectId: 'proj-1' }, f.host);
  assert.deepEqual(f.calls, []);
  assert.equal(cold.balanceProfile.tier, 'native_only');
  assert.equal(cold.workspace, f.cwd);
  assert.equal(cold.project, null);

  const local = await f.controller.open(ticket, { mode: 'plan', projectId: 'proj-1', workspace: localRoot }, f.host);
  assert.equal(local.workspace, localRoot);
  assert.equal(local.project, null);

  f.controller.codexProjects = f.projects;
  const cached = await f.controller.open(ticket, { mode: 'plan', projectId: 'proj-1' }, f.host);
  assert.equal(cached.project.id, 'proj-1');
  assert.equal(cached.workspace, localRoot);
  assert.deepEqual(f.calls, []);
});

test('PreInvocation describes the allowed work and audit policy across all five gears', t => {
  const f = fixture(t);
  const event = { invocationNum: 0, conversationId: 'first', lastUserInput: 'Continue the task' };
  for (const profile of BALANCE_LEVELS) {
    f.controller.change('first', state => {
      state.enabled = true;
      state.config.balance = profile.balance;
    });
    const message = delegationReminder(event, f.folder).injectSteps[0].systemMessage.systemMessage;
    assert.ok(message.includes(`gear="${profile.level}/5 (${profile.name})"`));
    assert.ok(message.includes(profile.guidance));
    if (profile.nativeOnly) {
      assert.doesNotMatch(message, /Allowed agydex_bridge task modes|audit-to-fix/);
    } else {
      assert.ok(message.includes('Allowed agydex_bridge task modes: ' + profile.allowedModes.join(', ') + '.'));
      assert.match(message, /verify each finding.*original P0\/P1 fixes.*two audit rounds/);
      assert.match(message, /Codex edits in gears 1-3.*Codex execute in gears 1-3/);
    }
  }
  const opening = delegationReminder({ ...event, lastUserInput: '/ad-bar Check the files' }, f.folder);
  assert.match(opening.injectSteps[0].systemMessage.systemMessage, /call agydex_bridge.bar.*native-only mode/);
});

test('gear 3 drains inspection, blocks inspect and plan, and allows execute, steer, review, and legacy', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const inspect = await f.controller.task(ticket, { mode: 'inspect', prompt: 'Inspect the source' });
  const updated = await f.controller.panel({ panelToken, action: 'save', workspace: f.cwd, balance: 70 });
  assert.equal(updated.balance, 70);
  assert.equal(updated.task.draining, true);
  assert.equal(f.calls.some(call => call.name === 'turn/interrupt'), false);
  const count = f.calls.length;
  for (const mode of ['inspect', 'plan']) {
    await assert.rejects(f.controller.task(ticket, { mode, prompt: 'Read the source' }), /gear 3/);
  }
  await assert.rejects(f.controller.steer(ticket, { runId: inspect.id, prompt: 'Read another file' }), /running Codex turn/);
  await assert.rejects(f.execute(ticket, 'Edit the source'), /already owns/);
  assert.equal(f.calls.length, count);
  f.complete(inspect.threadId, inspect.turnId);
  const execution = await f.execute(ticket, 'Edit the source');
  assert.equal(execution.status, 'running');
  assert.equal((await f.controller.steer(ticket, { runId: execution.id, prompt: 'Add a test' })).status, 'steered');
  f.complete(execution.threadId, execution.turnId);
  const review = await f.controller.task(ticket, { mode: 'review' });
  assert.equal(review.status, 'running');
  f.complete(review.threadId, review.turnId);
  assert.equal((await f.controller.legacy(ticket, { action: 'bind' })).status, 'needs_selection');
});

test('gear 4 drains execution and permits only read-only review and legacy clearing', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const execution = await f.execute(ticket, 'Edit the source');
  const updated = await f.controller.panel({ panelToken, action: 'set_balance', balance: 90 });
  assert.equal(updated.task.draining, true);
  assert.equal(f.calls.some(call => call.name === 'turn/interrupt'), false);
  const count = f.calls.length;
  for (const mode of ['inspect', 'plan', 'execute']) {
    await assert.rejects(f.controller.task(ticket, { mode, prompt: 'Inspect the source' }), /gear 4/);
  }
  await assert.rejects(f.controller.legacy(ticket, { action: 'bind' }), /gear 4/);
  await assert.rejects(f.controller.legacy(ticket, { action: 'bind', threadId: 'original' }), /gear 4/);
  assert.equal((await f.controller.legacy(ticket, { action: 'clear' })).status, 'cleared');
  assert.equal(f.controller.store.get(ticket.owner).binding, undefined);
  assert.equal(f.calls.length, count);
  f.complete(execution.threadId, execution.turnId);
  const review = await f.controller.task(ticket, { mode: 'review' });
  assert.equal(review.status, 'running');
  const { args } = f.calls.findLast(call => call.name === 'thread/start');
  assert.equal(args.sandbox, 'read-only');
  assert.equal(args.approvalPolicy, 'never');
  assert.deepEqual(args.config, isolatedTools);
  await assert.rejects(f.controller.steer(ticket, { runId: review.id, prompt: 'Focus on regressions' }), /gear 4/);
});

test('read-only review falls back on the same thread only for definite review unavailability', async t => {
  for (const [message, fallback, options] of [
    ['Not a git repository', true, {}], ['Method not found', true, { code: -32601 }],
    ['Authentication failed for review of uncommitted changes', false, {}],
    ['Model unavailable for this git repository', false, {}], ['Rate limit for review', false, {}],
    ['Internal error reviewing uncommitted changes', false, {}],
    ['Review unsupported', false, { uncertain: true }],
  ]) await t.test(message, async t => {
    const f = fixture(t);
    const ticket = f.ticket('ad-bar');
    await f.controller.open(ticket, { mode: 'bar' }, f.host);
    f.controller.change(ticket.owner, state => { state.config.balance = 90; });
    const request = f.codex.request;
    let target;
    f.codex.request = async (method, params, requestOptions) => {
      if (method !== 'review/start') return request(method, params, requestOptions);
      requestOptions.beforeSend();
      target = params;
      throw Object.assign(Error(message), options);
    };
    const prompt = 'Audit the error paths.';
    const result = await f.controller.task(ticket, { mode: 'review', prompt });
    assert.ok(target);
    const submitted = f.calls.filter(call => call.name === 'turn/start');
    assert.equal(submitted.length, fallback ? 1 : 0);
    if (!fallback) {
      assert.equal(result.status, options.uncertain ? 'unverified' : 'failed');
      assert.equal(result.error, message);
      return;
    }
    const thread = f.calls.find(call => call.name === 'thread/start').args;
    assert.equal(thread.sandbox, 'read-only');
    assert.equal(thread.approvalPolicy, 'never');
    assert.deepEqual(thread.config, isolatedTools);
    const { args } = submitted[0];
    assert.equal(args.threadId, target.threadId);
    assert.equal(args.approvalPolicy, 'never');
    assert.deepEqual(args.sandboxPolicy, { type: 'readOnly' });
    assert.match(args.input[0].text, /^Perform an independent read-only audit.*without editing files/s);
    assert.ok(args.input[0].text.endsWith(prompt));
    const active = f.controller.current.get(ticket.owner);
    assert.equal(active.reviewTarget, undefined);
    assert.equal(f.controller.store.active()[0].inputDigest, digest(args.input));
  });
});

test('uncommitted review fallback keeps its Git scope and recovers unacknowledged turns', async t => {
  for (const matchBy of ['message ID', 'input digest']) await t.test(matchBy, async t => {
    const f = fixture(t);
    const ticket = f.ticket('ad');
    await f.controller.open(ticket, { mode: 'delegate' }, f.host);
    const request = f.codex.request;
    let history;
    let submitted;
    f.codex.request = async (method, args, options) => {
      if (method === 'review/start') {
        assert.deepEqual(args.target, { type: 'uncommittedChanges' });
        throw Object.assign(Error('Method not found'), { code: -32601 });
      }
      if (method === 'turn/start') {
        options.beforeSend();
        submitted = args.input[0].text;
        const message = matchBy === 'message ID'
          ? { id: args.clientUserMessageId, content: [{ type: 'text', text: 'History rewrote the input text' }] }
          : { id: 'server-message', content: args.input };
        history = [{ id: 'fallback-turn', status: 'completed', items: [
          { type: 'userMessage', ...message },
          { id: 'answer', type: 'agentMessage', text: 'Audit complete.' },
        ] }];
        throw Object.assign(Error('Turn acknowledgment timed out'), { uncertain: true });
      }
      if (method === 'thread/turns/list') return { data: history };
      return request(method, args, options);
    };
    const result = await f.controller.task(ticket, { mode: 'review' });
    assert.equal(result.status, 'unverified');
    const store = f.controller.store;
    const [saved] = store.active();
    assert.equal(saved.turnId, undefined);
    assert.equal(saved.reviewFallback, true);
    const restarted = new Controller({ codex: f.codex, store });
    const recovered = await restarted.reconcile(saved);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.turnId, 'fallback-turn');
    assert.equal(recovered.message, 'Audit complete.');
    assert.deepEqual(store.active(), []);
    assert.match(submitted, /Inspect uncommitted Git changes first .* audit only those changes/i);
    assert.match(submitted, /no uncommitted changes, report that clearly/i);
    assert.match(submitted, /not a Git repository, audit the workspace/i);
  });
});

test('pre-submit rechecks inherited participation after waiting for a bound thread', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  await f.controller.legacy(ticket, { action: 'bind', threadId: 'original' });
  const request = f.codex.request;
  const store = f.controller.store;
  f.codex.request = async (method, params, options) => {
    const result = await request(method, params, options);
    if (method === 'thread/turns/list') {
      // Another bridge process can save defaults without cancelling this process's in-memory run.
      store.setDefaults({ balance: 100 });
    }
    return result;
  };
  const run = await f.execute(ticket, 'Edit the source');
  assert.equal(run.status, 'interrupted');
  assert.equal(f.calls.filter(call => call.name === 'thread/resume').length, 1);
  assert.equal(f.calls.filter(call => call.name === 'turn/start').length, 0);
  assert.deepEqual(store.active(), []);
});

test('Codex checks the send guard after connecting and before writing the RPC', async () => {
  let connected;
  const calls = [];
  const codex = new Codex();
  codex.connect = () => new Promise(resolve => { connected = resolve; });
  const pending = codex.request('turn/start', {}, { beforeSend: () => { throw Error('Participation changed'); } });
  connected({ rpc: { request: (...args) => calls.push(args) } });
  await assert.rejects(pending, /Participation changed/);
  assert.deepEqual(calls, []);
});

test('global gear changes drain inheriting runs and preserve allowed session overrides', async t => {
  const f = fixture(t);
  const inherited = f.ticket('ad-bar');
  const overridden = f.ticket('ad-bar', 'other');
  const { panelToken } = await f.controller.open(inherited, { mode: 'bar' }, f.host);
  await f.controller.open(overridden, { mode: 'bar' }, f.host);
  f.controller.change(overridden.owner, state => { state.config.balance = 50; });
  const inspect = await f.controller.task(inherited, { mode: 'inspect', prompt: 'Read the source' });
  const bound = await f.controller.task(overridden, { mode: 'inspect', prompt: 'Read the source' });
  f.complete(bound.threadId, bound.turnId);
  const review = await f.controller.task(overridden, { mode: 'review' });
  await f.controller.panel({ panelToken, action: 'save_defaults', balance: 100 });
  await f.controller.stopRevoked();
  assert.deepEqual(f.calls.filter(call => call.name === 'turn/interrupt'), []);
  const draining = await f.controller.poll(inherited, { runId: inspect.id });
  assert.equal(draining.draining, true);
  assert.equal(draining.effectiveGear, 5);
  const unaffected = await f.controller.poll(overridden, { runId: review.id });
  assert.equal(unaffected.status, 'running');
  assert.equal(unaffected.draining, undefined);
  assert.equal(f.controller.store.get(overridden.owner).binding.staleAfterNative, undefined);
  assert.equal(f.controller.store.get(inherited.owner).binding.staleAfterNative, true);
  const exit = await f.controller.exit(f.ticket('ad-exit'));
  assert.equal(exit.status, 'exited');
  assert.deepEqual(f.calls.filter(call => call.name === 'turn/interrupt').map(call => call.args.turnId), [inspect.turnId]);
});

test('draining turns retain workspace locks, accept pending approvals, and allow explicit interruption', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const run = await f.execute(ticket, 'Edit the source');
  const other = f.ticket('ad', 'other');
  await f.controller.open(other, { mode: 'delegate' }, f.host);
  f.notification('item/completed', { threadId: run.threadId, turnId: run.turnId,
    item: { id: 'change', type: 'fileChange', status: 'completed', changes: [{ path: 'source.mjs' }] } });
  f.notification('item/commandExecution/requestApproval', {
    threadId: run.threadId, turnId: run.turnId, command: 'run checks', cwd: f.cwd,
  }, 11);
  const { task } = await f.controller.panel({ panelToken, action: 'set_balance', balance: 90 });
  assert.equal(task.draining, true);
  const { draining, effectiveGear, effectiveGearName, changedFiles } =
    await f.controller.poll(ticket, { runId: run.id });
  assert.deepEqual({ draining, effectiveGear, effectiveGearName, changedFiles },
    { draining: true, effectiveGear: 4, effectiveGearName: '仅审计', changedFiles: ['source.mjs'] });
  await assert.rejects(f.execute(other, 'Edit the same workspace'), /already owns/);
  await assert.rejects(f.execute(ticket, 'Start another edit'), /gear 4/);
  await assert.rejects(f.controller.steer(ticket, { runId: run.id, prompt: 'Continue' }), /gear 4/);
  const pending = await f.controller.interact(ticket, { runId: run.id });
  assert.equal(pending.status, 'needs_user_input');
  assert.equal(pending.draining, true);
  assert.equal(pending.effectiveGear, 4);
  const answered = await f.controller.interact(ticket, { runId: run.id, requestId: pending.requestId, decision: 'allow' });
  assert.equal(answered.status, 'running');
  assert.equal(answered.draining, true);
  assert.deepEqual(f.replies, [{ id: 11, result: { decision: 'accept' } }]);
  assert.equal(f.calls.some(call => call.name === 'turn/interrupt'), false);
  await f.controller.panel({ panelToken, action: 'interrupt' });
  assert.equal(f.calls.filter(call => call.name === 'turn/interrupt').length, 1);
  assert.equal((await f.controller.poll(ticket, { runId: run.id })).status, 'interrupted');
  assert.deepEqual(f.controller.store.active(), []);
});

test('submitted runs keep draining when acknowledged or recovered after a gear switch', async t => {
  for (const acknowledgement of ['normal', 'late', 'reconciled']) await t.test(acknowledgement, async t => {
    const f = fixture(t);
    const ticket = f.ticket('ad-bar');
    const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
    f.codex.workerPid = process.pid;
    const request = f.codex.request;
    const sent = Promise.withResolvers();
    const response = Promise.withResolvers();
    let historical;
    let onLateResult;
    f.codex.request = async (method, args, options) => {
      if (method === 'turn/start') {
        options.beforeSend();
        onLateResult = options.onLateResult;
        historical = { id: 'delayed-turn', status: 'inProgress', items: [
          { id: args.clientUserMessageId, type: 'userMessage', content: args.input },
        ] };
        sent.resolve();
        return response.promise;
      }
      if (method === 'thread/turns/list') return { data: [historical] };
      return request(method, args, options);
    };
    const starting = f.execute(ticket, 'Edit the source');
    await Promise.race([sent.promise, starting.then(() => assert.fail('Turn was never submitted'))]);
    try {
      assert.equal(f.controller.store.active()[0].submitted, true);
      await f.controller.panel({ panelToken, action: 'set_balance', balance: 100 });
    } finally {
      if (acknowledgement === 'normal') response.resolve({ turn: historical });
      else response.reject(Object.assign(Error('Acknowledgement timed out'), { uncertain: true }));
    }
    const first = await starting;
    if (acknowledgement === 'late') onLateResult({ turn: historical });
    const running = await f.controller.poll(ticket, { runId: first.id });
    assert.equal(running.status, 'running');
    assert.equal(running.draining, true);
    assert.equal(f.calls.some(call => call.name === 'turn/interrupt'), false);
    f.complete(running.threadId, running.turnId);
    assert.equal((await f.controller.poll(ticket, { runId: first.id })).status, 'completed');
  });
});

test('a gear switch at the RPC send boundary aborts an unsent task or review', async t => {
  for (const [mode, method, balance] of [['execute', 'turn/start', 90], ['review', 'review/start', 100]]) {
    await t.test(mode, async t => {
      const f = fixture(t);
      const ticket = f.ticket('ad-bar');
      const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
      const request = f.codex.request;
      const reachedSend = Promise.withResolvers();
      const release = Promise.withResolvers();
      f.codex.request = async (name, args, options) => {
        if (name === method) {
          reachedSend.resolve();
          await release.promise;
        }
        return request(name, args, options);
      };
      const pending = f.controller.task(ticket, { mode, prompt: 'Check the source' });
      try {
        await Promise.race([reachedSend.promise, pending.then(() => assert.fail('Task never reached send guard'))]);
        assert.equal(f.controller.store.active()[0].submitted, undefined);
        const { task } = await f.controller.panel({ panelToken, action: 'set_balance', balance });
        assert.equal(task.draining, false);
      } finally {
        release.resolve();
      }
      assert.equal((await pending).status, 'interrupted');
      assert.equal(f.calls.some(call => ['turn/start', 'review/start', 'turn/interrupt'].includes(call.name)), false);
      assert.deepEqual(f.controller.store.active(), []);
    });
  }
});

test('resumed threads sync after native gears until a sync succeeds, without adding notices to the timeline', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const store = f.controller.store;
  const binding = () => store.get(ticket.owner).binding;
  const setBalance = balance => f.controller.panel({ panelToken, action: 'set_balance', balance });
  const original = await f.execute(ticket, 'Original task');
  f.complete(original.threadId, original.turnId);
  await f.controller.panel({ panelToken, action: 'save', workspace: f.cwd, balance: 90 });
  assert.equal(binding().staleAfterNative, true);
  assert.equal(binding().threadId, original.threadId);
  await setBalance(50);

  const resume = async prompt => {
    const run = await f.execute(ticket, prompt);
    assert.equal(run.threadId, original.threadId);
    const text = f.calls.findLast(call => call.name === 'turn/start').args.input[0].text;
    assert.match(text, /^\[Context Sync\].*Inspect current disk files or git status\/diff/s);
    assert.ok(text.endsWith('\n\n' + prompt));
    assert.equal(store.get(ticket.owner).timeline.findLast(item => item.source === 'Antigravity').text, prompt);
    assert.equal(store.active()[0].contextSyncSent, true);
    return run;
  };
  let run = await resume('Retry one');
  f.notification('turn/completed', { threadId: run.threadId, turn: { id: run.turnId, status: 'failed' } });
  assert.equal(binding().staleAfterNative, true);
  run = await resume('Retry two');
  await f.controller.panel({ panelToken, action: 'interrupt' });
  assert.equal((await f.controller.poll(ticket, { runId: run.id })).status, 'interrupted');
  assert.equal(binding().staleAfterNative, true);
  run = await resume('Retry three');
  await setBalance(100);
  await setBalance(50);
  f.complete(run.threadId, run.turnId);
  assert.equal(binding().staleAfterNative, true, 'a later native transition needs a fresh sync');
  run = await resume('Retry four');
  f.complete(run.threadId, run.turnId);
  assert.equal(binding().staleAfterNative, undefined);
  await f.execute(ticket, 'Follow-up');
  assert.equal(f.calls.findLast(call => call.name === 'turn/start').args.input[0].text, 'Follow-up');
  assert.ok(store.get(ticket.owner).timeline.every(entry => !entry.text.includes('[Context Sync]')));
});

test('the owning watchdog cancels pending work when another bridge changes inherited defaults', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const other = new Store(f.folder);
  f.cleanup.push(() => other.close());
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.codex.verifyWorkspace = () => {
    waiting.resolve();
    return release.promise;
  };
  const pending = f.execute(ticket, 'Edit the source');
  await waiting.promise;
  other.setDefaults({ balance: 100 });
  await f.controller.stopRevoked();
  // Even a switch back before the RPC resumes must not resurrect the cancelled run.
  other.setDefaults({ balance: 50 });
  release.resolve();
  assert.equal((await pending).status, 'interrupted');
  assert.equal(f.calls.some(call => ['turn/start', 'review/start'].includes(call.name)), false);
  assert.deepEqual(other.active(), []);
});

test('another bridge can explicitly interrupt a draining turn through SQLite', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const run = await f.execute(ticket, 'Edit the source');
  const store = new Store(f.folder);
  f.cleanup.push(() => store.close());
  const other = new Controller({ codex: new EventEmitter(), store });
  const { panelToken } = other.issuePanelToken(ticket, {});
  const changed = await other.panel({ panelToken, action: 'set_balance', balance: 100 });
  assert.equal(changed.task.draining, true);
  const interrupted = await other.panel({ panelToken, action: 'interrupt' });
  assert.equal(interrupted.task.interrupting, true);
  assert.equal(store.active()[0].id, run.id);
  f.notification('item/started', { threadId: run.threadId, turnId: run.turnId, item: { id: 'edit', type: 'fileChange' } });
  await f.controller.stopRevoked();
  assert.deepEqual(f.calls.filter(call => call.name === 'turn/interrupt').map(call => call.args.turnId), [run.turnId]);
  assert.equal((await f.controller.poll(ticket, { runId: run.id })).status, 'interrupted');
  assert.equal(store.get(ticket.owner).interruptRunId, undefined);
  assert.deepEqual(store.active(), []);
});

test('first slash command establishes a gear baseline for a mid-turn draining warning', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  const event = { conversationId: ticket.owner, lastUserInput: '/ad Edit the source' };
  assert.deepEqual(delegationReminder({ ...event, invocationNum: 0 }, f.folder), {});
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  assert.equal(f.controller.store.get(ticket.owner).lastNotifiedGear, 2);
  const run = await f.execute(ticket, 'Edit the source');
  f.controller.store.setDefaults({ balance: 100 });
  const result = delegationReminder({ ...event, invocationNum: 1 }, f.folder);
  const message = result.injectSteps[0].systemMessage.systemMessage;
  assert.match(message, /gear 5\/5.*native Antigravity/);
  assert.ok(message.includes('runId=' + JSON.stringify(run.id) + ' is draining'));
  assert.deepEqual(delegationReminder({ ...event, invocationNum: 2 }, f.folder), {});
});

test('rebinding a stale legacy thread preserves its sync obligation until success', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const { panelToken } = f.controller.issuePanelToken(ticket, {});
  const bind = threadId => f.controller.legacy(ticket, { action: 'bind', threadId });
  await bind('thread-a');
  for (const balance of [90, 100, 50]) await f.controller.panel({ panelToken, action: 'set_balance', balance });
  await bind('thread-b');
  assert.deepEqual(f.controller.store.get(ticket.owner).staleThreads, ['thread-a']);
  await bind('thread-a');
  const run = await f.execute(ticket, 'Resume original task');
  assert.equal(run.threadId, 'thread-a');
  assert.match(f.calls.findLast(call => call.name === 'turn/start').args.input[0].text, /^\[Context Sync\]/);
  f.complete(run.threadId, run.turnId);
  const session = f.controller.store.get(ticket.owner);
  assert.deepEqual(session.staleThreads, []);
  assert.equal(session.binding.staleAfterNative, undefined);
});

test('poll revisions track entering, changing, and leaving draining while unchanged polls stay compact', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-bar');
  const { panelToken } = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  const run = await f.execute(ticket, 'Edit the source');
  let revision = run.revision;
  const poll = () => f.controller.poll(ticket, { runId: run.id, sinceRevision: revision });
  for (const [balance, level] of [[100, 5], [90, 4], [50, undefined]]) {
    await f.controller.panel({ panelToken, action: 'set_balance', balance });
    const snapshot = await poll();
    assert.equal(snapshot.unchanged, undefined);
    assert.equal(snapshot.effectiveGear, level);
    assert.equal(Boolean(snapshot.draining), Boolean(level));
    assert.equal(snapshot.revision, revision + 1);
    revision = snapshot.revision;
    assert.deepEqual(await poll(), { id: run.id, status: 'running', revision, unchanged: true });
  }
});

test('a bookkeeping failure still emits the draining warning and retries next invocation', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const run = await f.execute(ticket, 'Edit the source');
  f.controller.store.setDefaults({ balance: 100 });
  const hook = invocationNum => delegationReminder({ conversationId: ticket.owner, invocationNum }, f.folder);
  const put = t.mock.method(Store.prototype, 'put', () => { throw Error('database is locked'); });
  const warning = hook(1).injectSteps[0].systemMessage.systemMessage;
  assert.match(warning, /gear 5\/5/);
  assert.ok(warning.includes('runId=' + JSON.stringify(run.id) + ' is draining'));
  assert.equal(f.controller.store.get(ticket.owner).lastNotifiedGear, 2);
  put.mock.restore();
  assert.equal(hook(2).injectSteps[0].systemMessage.systemMessage, warning);
  assert.equal(f.controller.store.get(ticket.owner).lastNotifiedGear, 5);
  assert.deepEqual(hook(3), {});
});

test('PreInvocation records cross-turn and mid-turn gear handoffs only on changes', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  const store = f.controller.store;
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const run = await f.execute(ticket, 'Edit the source');
  const event = { invocationNum: 0, conversationId: ticket.owner };
  const hook = invocationNum => delegationReminder({ ...event, invocationNum }, f.folder);
  const message = result => result.injectSteps[0].systemMessage.systemMessage;
  const writes = t.mock.method(Store.prototype, 'put');
  assert.deepEqual(hook(1), {});
  assert.equal(writes.mock.callCount(), 0);
  assert.match(message(hook(0)), /gear="2\/5/);
  assert.equal(store.get(ticket.owner).lastNotifiedGear, 2);
  assert.equal(writes.mock.callCount(), 0);
  store.setDefaults({ balance: 90 });
  const mid = message(hook(1));
  assert.match(mid, /gear 4\/5.*Allowed task modes: review/);
  assert.match(mid, /Check workspace status or diff before native edits/);
  assert.ok(mid.includes('runId=' + JSON.stringify(run.id) + ' is draining'));
  assert.equal(store.get(ticket.owner).binding.staleAfterNative, true);
  assert.equal(store.get(ticket.owner).lastNotifiedGear, 4);
  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual(hook(2), {});
  assert.match(message(hook(0)), /is draining/);
  assert.equal(writes.mock.callCount(), 1);
  store.setDefaults({ balance: 50 });
  assert.match(message(hook(0)), /first Codex delegation with the goal, settled decisions, and files edited natively/);
  assert.equal(store.get(ticket.owner).lastNotifiedGear, 2);
  assert.equal(writes.mock.callCount(), 2);
  assert.deepEqual(delegationReminder({ ...event, conversationId: 'disabled' }, f.folder), {});
  assert.deepEqual(hook(1), {});
  assert.equal(writes.mock.callCount(), 2);
});

test('gears 4 and 5 block schedule creation and resumption and pause tick and result', async t => {
  for (const [balance, reason] of [[90, 'audit_only'], [100, 'native_only']]) await t.test(reason, async t => {
    const f = fixture(t);
    const ticket = f.ticket('ad-schedule');
    const bar = f.ticket('ad-bar');
    const { panelToken } = await f.controller.open(bar, { mode: 'bar' }, f.host);
    await f.controller.open(ticket, { mode: 'schedule' }, f.host);
    const schedule = args => f.schedule.handle(ticket, args);
    const setBalance = value => f.controller.panel({ panelToken, action: 'set_balance', balance: value });
    const options = { intervalSeconds: 60, maxRounds: 3, goal: 'Check', scope: 'Read', criteria: ['ok'] };
    await setBalance(balance);
    const blocked = balance === 90 ? /gear 4/ : /native-only/;
    await assert.rejects(schedule({ action: 'create', ...options }), blocked);
    await setBalance(70);
    const created = await f.createSchedule(ticket, options);
    await schedule({ action: 'armed', wake: created.wake, nativeTaskId: 'timer' });
    await setBalance(balance);
    f.advance(60_000);
    assert.deepEqual(await schedule({ action: 'tick', wake: created.wake }), { status: 'paused', reason });
    await assert.rejects(schedule({ action: 'resume' }), blocked);
    await setBalance(70);
    const resumed = await schedule({ action: 'resume' });
    await schedule({ action: 'armed', wake: resumed.wake, nativeTaskId: 'next-timer' });
    f.advance(60_000);
    const run = await schedule({ action: 'tick', wake: resumed.wake });
    assert.equal(run.status, 'running');
    await setBalance(balance);
    assert.equal((await f.controller.poll(ticket, { runId: run.id })).draining, true);
    assert.deepEqual(await schedule({ action: 'result', runId: run.id }), { status: 'running' });
    assert.equal(f.calls.some(call => call.name === 'turn/interrupt'), false);
    const report = { outcome: 'continue', checks: [], summary: 'More work' };
    f.complete(run.threadId, run.turnId, JSON.stringify(report));
    assert.deepEqual(await schedule({ action: 'result', runId: run.id }), { status: 'paused', reason, report });
    assert.equal(f.controller.store.get(ticket.owner).schedule.pauseReason, reason);
    assert.equal(f.controller.store.get(ticket.owner).schedule.wake, resumed.wake);
  });
});

test('schedule cancellation still interrupts a submitted draining round', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-schedule');
  await f.controller.open(ticket, { mode: 'schedule' }, f.host);
  const { panelToken } = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
  const schedule = args => f.schedule.handle(ticket, args);
  const created = await f.createSchedule(ticket, {
    intervalSeconds: 60, goal: 'Check tests', scope: 'Read', criteria: ['green'],
  });
  await schedule({ action: 'armed', wake: created.wake, nativeTaskId: 'timer' });
  f.advance(60_000);
  const run = await schedule({ action: 'tick', wake: created.wake });
  await f.controller.panel({ panelToken, action: 'set_balance', balance: 90 });
  assert.equal((await f.controller.poll(ticket, { runId: run.id })).draining, true);
  assert.equal((await schedule({ action: 'cancel' })).status, 'cancelled');
  assert.deepEqual(f.calls.filter(call => call.name === 'turn/interrupt').map(call => call.args.turnId), [run.turnId]);
  assert.equal((await f.controller.poll(ticket, { runId: run.id })).status, 'interrupted');
});

test('verified done schedules finalize after switching to gear 4 or 5', async t => {
  for (const balance of [90, 100]) await t.test('balance ' + balance, async t => {
    const f = fixture(t);
    const ticket = f.ticket('ad-schedule');
    await f.controller.open(ticket, { mode: 'schedule' }, f.host);
    const created = await f.createSchedule(ticket, {
      intervalSeconds: 60, maxRounds: 2, goal: 'Check tests', scope: 'Read', criteria: ['green'],
    });
    await f.schedule.handle(ticket, { action: 'armed', wake: created.wake, nativeTaskId: 'timer' });
    f.advance(60_000);
    const run = await f.schedule.handle(ticket, { action: 'tick', wake: created.wake });
    f.controller.store.setDefaults({ balance });
    assert.deepEqual(await f.schedule.handle(ticket, { action: 'result', runId: run.id }), { status: 'running' });
    const report = { outcome: 'done', summary: 'Tests pass', checks: [{ criterion: 'green', passed: true, evidence: 'Exit code 0' }] };
    f.complete(run.threadId, run.turnId, JSON.stringify(report));
    const result = await f.schedule.handle(ticket, { action: 'result', runId: run.id, verified: true });
    assert.deepEqual(result, { status: 'completed', report });
    assert.equal(f.controller.store.get(ticket.owner).schedule.status, 'completed');
  });
});

test('pausing a duplicate armed registration returns both native timer IDs for cancellation', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad-schedule');
  await f.controller.open(ticket, { mode: 'schedule' }, f.host);
  const created = await f.createSchedule(ticket, {
    intervalSeconds: 60, goal: 'Check tests', scope: 'Read', criteria: ['green'],
  });
  const armed = nativeTaskId => f.schedule.handle(ticket, { action: 'armed', wake: created.wake, nativeTaskId });
  assert.equal((await armed('first-timer')).status, 'armed');
  f.controller.store.setDefaults({ balance: 90 });
  assert.deepEqual(await armed('duplicate-timer'), {
    status: 'paused', reason: 'audit_only', nativeTaskToCancel: 'duplicate-timer',
    nativeTasksToCancel: ['first-timer', 'duplicate-timer'],
  });
  const schedule = f.controller.store.get(ticket.owner).schedule;
  assert.equal(schedule.nativeTask, undefined);
  assert.equal(schedule.status, 'paused');
});

test('PreInvocation handles zero-LLM /ad-exit, timer cancellation, and /ad-bar pre-enable', async t => {
  const f = fixture(t);
  const barHook = delegationReminder({
    hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'fast-conv',
    workspacePaths: [f.cwd], cwd: f.cwd, lastUserInput: '/ad-bar',
  }, f.folder);
  assert.equal(barHook.terminationBehavior, '');
  assert.match(barHook.injectSteps[0].systemMessage.systemMessage, /Do NOT call read_file on SKILL\.md/);
  assert.equal(f.controller.store.get('fast-conv').enabled, true);

  f.controller.change('fast-conv', state => {
    state.schedule = { id: 'sched-1', status: 'armed', nativeTask: 'timer-42' };
  });
  const exitWithTimer = delegationReminder({
    hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'fast-conv',
    workspacePaths: [f.cwd], cwd: f.cwd, lastUserInput: '/ad-exit',
  }, f.folder);
  assert.equal(exitWithTimer.terminationBehavior, '');
  assert.match(exitWithTimer.injectSteps[0].systemMessage.systemMessage, /timer-42/);
  assert.equal(f.controller.store.get('fast-conv').enabled, false);
  assert.equal(f.controller.store.get('fast-conv').schedule.status, 'cancelled');

  f.controller.change('fast-conv', state => {
    state.enabled = true;
    delete state.schedule;
  });
  const exitFast = delegationReminder({
    hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'fast-conv',
    workspacePaths: [f.cwd], cwd: f.cwd, lastUserInput: '/ad-exit',
  }, f.folder);
  assert.equal(exitFast.terminationBehavior, 'terminate');
  assert.equal(exitFast.injectSteps[0].systemMessage.metadata.user_markdown.includes('原生执行模式'), true);
  assert.equal(f.controller.store.get('fast-conv').enabled, false);
});

test('PreInvocation leaves existing or missing state folders uninitialized during ordinary turns', t => {
  const f = fixture(t);
  const folder = path.join(f.folder, 'existing');
  const missing = path.join(f.folder, 'missing');
  mkdirSync(folder);
  const event = { invocationNum: 0, conversationId: 'current', workspacePaths: [f.cwd], cwd: f.cwd };
  for (const directory of [folder, missing]) {
    assert.deepEqual(delegationReminder(event, directory), {});
    assert.deepEqual(delegationReminder({ ...event, invocationNum: 1, lastUserInput: '/ad-bar' }, directory), {});
    assert.deepEqual(delegationReminder({ ...event, conversationId: '../invalid', lastUserInput: '/ad-bar' }, directory), {});
    assert.equal(existsSync(path.join(directory, 'sessions.sqlite')), false);
  }
  assert.equal(existsSync(missing), false);
});

test('fresh-install /ad-exit handles standalone and task text without creating plugin state', t => {
  const f = fixture(t);
  const missing = path.join(f.folder, 'missing');
  const existing = path.join(f.folder, 'existing');
  mkdirSync(existing);
  const event = { invocationNum: 0, conversationId: 'fresh-exit', workspacePaths: [f.cwd], cwd: f.cwd };
  for (const folder of [missing, existing]) {
    const standalone = delegationReminder({ ...event, lastUserInput: '/ad-exit' }, folder);
    assert.equal(standalone.terminationBehavior, 'terminate');
    assert.match(standalone.injectSteps[0].systemMessage.metadata.user_markdown, /原生执行模式/);
    const withTask = delegationReminder({ ...event, lastUserInput: '/ad-exit Check the notes.' }, folder);
    assert.equal(withTask.terminationBehavior, '');
    assert.match(withTask.injectSteps[0].systemMessage.systemMessage, /Immediately handle the user's request directly using Antigravity native tools/);
    assert.equal(existsSync(path.join(folder, 'sessions.sqlite')), false);
  }
  assert.equal(existsSync(missing), false);
});

test('fresh-install /ad-bar initializes plugin state, binds the conversation, and enables delegation', t => {
  const f = fixture(t);
  const missing = path.join(f.folder, 'missing');
  assert.equal(existsSync(missing), false);
  const result = delegationReminder({
    invocationNum: 0, conversationId: 'fresh-bar', workspacePaths: [f.cwd], cwd: f.cwd, lastUserInput: '/ad-bar',
  }, missing);
  assert.equal(result.terminationBehavior, '');
  assert.match(result.injectSteps[0].systemMessage.systemMessage, /Immediately call agydex_bridge\.bar\(\{\}\)/);
  assert.equal(existsSync(path.join(missing, 'sessions.sqlite')), true);
  const store = new Store(missing, { readOnly: true });
  try {
    const { enabled, barOpened, intent } = store.get('fresh-bar');
    assert.deepEqual({ enabled, barOpened, intent }, { enabled: true, barOpened: true, intent: 'delegate' });
  } finally {
    store.close();
  }
});

test('PreInvocation /ad-exit delegates terminal verification when Codex still owns the run', async t => {
  const f = fixture(t);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate' }, f.host);
  const run = await f.execute(ticket, 'Fix a fixture');
  f.controller.change(ticket.owner, state => {
    state.schedule = { status: 'armed', nativeTask: 'example-timer' };
  });
  f.codex.emit('disconnected');
  for (const lastUserInput of ['/ad-exit', '/ad-exit Continue the fixture']) {
    const result = delegationReminder({ invocationNum: 0, ...hostEvent(ticket, 'exit', {}, lastUserInput) }, f.folder);
    const message = result.injectSteps[0].systemMessage.systemMessage;
    assert.equal(result.terminationBehavior, '');
    assert.match(message, /agydex_bridge\.exit\(\{\}\)/);
    assert.ok(message.includes(run.id));
    assert.match(message, /stop_unverified.*poll.*remaining lock/);
    assert.match(message, /only after the Codex turn has a verified terminal state/);
  }
  assert.equal(f.controller.store.get(ticket.owner).enabled, false);
  assert.equal(f.controller.store.get(ticket.owner).schedule.status, 'cancelled');
  const result = await f.controller.exit(f.ticket('ad-exit'));
  assert.equal(result.status, 'stop_unverified');
  assert.equal(result.nativeTaskToCancel, 'example-timer');
  assert.match(result.nextAction, /only after its terminal state is verified/);
});

test('conversation effort can opt out and a model override does not inherit effort from another model', async t => {
  const f = fixture(t, { model: 'missing-model' });
  const baseRequest = f.codex.request;
  f.codex.request = (method, args, options) => method === 'model/list'
    ? Promise.resolve({ data: [
      { model: 'model-1', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { model: 'other-model', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
    ] }) : baseRequest(method, args, options);
  f.controller.store.setDefaults({ workspace: f.cwd, model: 'model-1', effort: 'high' });
  const ticket = f.ticket('ad-bar');
  const initial = await f.controller.open(ticket, { mode: 'bar' }, f.host);
  assert.equal(initial.config.effort, 'high');
  const save = args => f.controller.panel({ panelToken: initial.panelToken, action: 'save', workspace: f.cwd, ...args });
  assert.equal((await save({ model: 'other-model' })).config.effort, null);
  assert.equal((await save({ model: 'other-model', effort: 'low' })).config.effort, 'low');
  assert.equal((await save({ effort: '' })).config.effort, null);
  assert.equal(f.controller.store.get(ticket.owner).config.effort, '');
  assert.equal((await save({})).config.effort, 'high');
  assert.equal((await save({ effort: '' })).config.effort, null);
  const run = await f.controller.task(ticket, { mode: 'inspect', prompt: 'Read a fixture' });
  assert.equal(run.status, 'running');
  const turn = f.calls.find(call => call.name === 'turn/start').args;
  assert.equal(turn.model, 'model-1');
  assert.equal(turn.effort, undefined);
});

test('multi-root saves preserve the selected root and invalidate bindings and plans on scope changes', async t => {
  const f = fixture(t);
  const extra = realpathSync.native(path.join(f.folder, 'other'));
  const project = { id: 'multi-root', name: 'Example project', roots: [f.cwd, extra] };
  f.projects.push(project);
  const ticket = f.ticket('ad');
  await f.controller.open(ticket, { mode: 'delegate', projectId: project.id, workspace: extra }, f.host);
  const panel = await f.controller.open(f.ticket('ad-bar'), { mode: 'bar' }, f.host);
  const save = args => f.controller.panel({ panelToken: panel.panelToken, action: 'save', projectId: project.id, ...args });
  const seed = () => f.controller.change(ticket.owner, state => {
    state.binding = { cwd: extra, threadId: 'binding' };
    state.plan = { text: 'Check the implementation', cwd: extra, projectId: project.id, roots: [...project.roots], threadId: 'plan' };
  });
  const before = seed().bindingRevision;
  assert.equal((await save({})).workspace, extra);
  assert.equal(f.controller.store.get(ticket.owner).bindingRevision, before);
  await assert.rejects(save({ workspace: f.folder }), /workspace root/);
  assert.equal((await save({ workspace: f.cwd })).workspace, f.cwd);
  const after = f.controller.store.get(ticket.owner);
  assert.equal(after.bindingRevision, before + 1);
  assert.equal(after.binding, undefined);
  assert.equal(after.plan, undefined);

  await f.controller.open(ticket, { mode: 'delegate', projectId: project.id, workspace: extra }, f.host);
  const seeded = seed();
  project.roots = [extra, f.cwd];
  await f.controller.catalog(true);
  assert.equal((await save({})).workspace, extra);
  assert.equal(f.controller.store.get(ticket.owner).bindingRevision, seeded.bindingRevision);
  project.roots = [extra];
  await f.controller.catalog(true);
  await save({});
  const reduced = f.controller.store.get(ticket.owner);
  assert.equal(reduced.bindingRevision, seeded.bindingRevision + 1);
  assert.equal(reduced.plan, undefined);
  assert.equal(reduced.binding, undefined);
});

test('saved plans record and verify the project and all workspace roots', async t => {
  const f = fixture(t);
  const extra = realpathSync.native(path.join(f.folder, 'other'));
  const project = { id: 'multi-root', name: 'Example project', roots: [f.cwd, extra] };
  f.projects.push(project);
  const ticket = f.ticket('ad-plan');
  await f.controller.open(ticket, { mode: 'plan', projectId: project.id, workspace: f.cwd }, f.host);
  const plan = await f.controller.task(ticket, { mode: 'plan', prompt: 'Plan a fixture' });
  f.notification('item/completed', { threadId: plan.threadId, turnId: plan.turnId, item: { type: 'plan', text: 'Check a fixture' } });
  f.complete(plan.threadId, plan.turnId);
  const saved = f.controller.store.get(ticket.owner).plan;
  assert.deepEqual(saved, { text: 'Check a fixture', projectId: project.id, cwd: f.cwd, roots: project.roots, threadId: plan.threadId });
  for (const changes of [{ roots: [f.cwd] }, { projectId: 'other-project' }, { cwd: extra }]) {
    f.controller.change(ticket.owner, state => { state.plan = { ...saved, ...changes }; });
    await assert.rejects(f.controller.task(ticket, { mode: 'execute', usePlan: true }), /workspace roots/);
  }
  f.controller.change(ticket.owner, state => { state.plan = { ...saved, roots: [extra, f.cwd, extra] }; });
  assert.equal((await f.controller.task(ticket, { mode: 'execute', usePlan: true })).status, 'running');
});

test('a plan finishing after the conversation changes scope cannot restore a stale plan', async t => {
  const f = fixture(t);
  const extra = realpathSync.native(path.join(f.folder, 'other'));
  const ticket = f.ticket('ad-plan');
  await f.controller.open(ticket, { mode: 'plan', workspace: f.cwd }, f.host);
  const run = await f.controller.task(ticket, { mode: 'plan', prompt: 'Plan an update' });
  const before = f.controller.store.get(ticket.owner).bindingRevision;
  await f.controller.open(ticket, { mode: 'plan', workspace: extra }, f.host);
  f.notification('item/completed', { threadId: run.threadId, turnId: run.turnId, item: { type: 'plan', text: 'Old plan' } });
  f.complete(run.threadId, run.turnId);
  const session = f.controller.store.get(ticket.owner);
  assert.equal(session.bindingRevision, before + 1);
  assert.equal(session.plan, undefined);
  assert.equal(session.binding, undefined);
});

test('project catalog follows cursors, deduplicates projects and stops at a cycle or page bound', async t => {
  const f = fixture(t);
  const seen = [];
  const record = id => ({ id, name: 'Example', roots: [{ path: f.cwd }, f.cwd] });
  const cycling = { async request(name, args, options) {
    assert.equal(name, 'project/list');
    assert.equal(args.limit, 50);
    seen.push(args.cursor);
    return { data: [record('project-1'), ...(args.cursor ? [record('project-2')] : [])], nextCursor: 'second' };
  } };
  assert.deepEqual((await projectCatalog(cycling)).map(project => project.id), ['project-1', 'project-2']);
  assert.deepEqual(seen, [undefined, 'second']);
  let page = 0;
  const bounded = { async request() {
    page++;
    return { data: [record('p-' + page)], nextCursor: String(page) };
  } };
  assert.equal((await projectCatalog(bounded)).length, 10);
  assert.equal(page, 10);
});

test('Turns limits complete payloads and rejects late notifications for an evicted run', () => {
  const codex = new EventEmitter();
  const rejected = [];
  codex.reject = id => rejected.push(id);
  const turns = new Turns(codex);
  for (let index = 0; index < 205; index++) {
    const run = { id: 'run-' + index, threadId: 'thread-' + index, submitted: true };
    turns.attach(run);
    turns.acknowledge(run, { id:'turn-' + index, status: 'completed' });
  }
  assert.equal(turns.runs.size, 16);
  assert.equal(turns.terminalRuns.size, 16);
  assert.equal(turns.completedTurns.size, 200);
  assert.equal(turns.runs.has('thread-25'), false);
  const newRun = { id: 'new-run', threadId: 'thread-25', submitted: true };
  turns.attach(newRun);
  codex.emit('message', { method: 'turn/completed', params: { threadId: newRun.threadId, turn: { id: 'turn-25', status: 'completed' } } });
  codex.emit('message', { id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: newRun.threadId, turnId: 'turn-25' } });
  assert.equal(newRun.status, 'starting');
  assert.deepEqual(rejected, [9]);
});

test('Unix runtime permissions protect the folder and SQLite databases and sidecars', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t);
  const folder = path.join(f.folder, 'permissions-fixture');
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  const sessions = new Store(folder);
  const tickets = openTickets(folder);
  try {
    tickets.issue({ name: 'test' });
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    for (const base of ['sessions.sqlite', 'host.sqlite']) for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(statSync(path.join(folder, base + suffix)).mode & 0o777, 0o600);
    }
  } finally {
    sessions.close();
    tickets.close();
  }
});

test('global defaults persist, merge into new conversations, and keep explicit scopes together', async t => {
  const f = fixture(t);
  const { store } = f.controller;
  const extra = realpathSync.native(path.join(f.folder, 'other'));
  const project = { id: 'example-project', name: 'Example project', roots: [f.cwd, extra] };
  f.projects.push(project);
  const defaultsOnly = await f.controller.openDirect(f.host);
  const panelToken = defaultsOnly.panelToken;
  assert.deepEqual(f.controller.panels.get(panelToken), {
    name: 'bar', owner: '__defaults__', command: 'entrypoint', hasConversation: false,
    roots: [], cwd: '', expires: f.controller.now() + 86_400_000,
  });
  assert.equal(defaultsOnly.hasConversation, false);
  assert.equal(defaultsOnly.defaultsMode, true);
  assert.equal(defaultsOnly.enabled, false);
  assert.deepEqual(defaultsOnly.config, { projectId: null, projectName: null, workspace: null, roots: [],
    model: null, effort: null, balance: 50 });
  assert.deepEqual(defaultsOnly.timeline, []);
  assert.equal(defaultsOnly.task, null);
  assert.equal(defaultsOnly.schedule, null);
  for (const action of ['enable', 'save', 'interrupt', 'new_thread', 'disable']) {
    await assert.rejects(f.controller.panel({ panelToken, action }), {
      message: 'No active conversation yet. Open a conversation or configure Global Defaults.',
    });
  }

  const effortOnly = await f.controller.panel({ panelToken, action: 'save_defaults', effort: 'high' });
  assert.equal(effortOnly.defaults.model, null);
  assert.equal(effortOnly.defaults.effort, 'high');
  const options = await f.controller.panel({ panelToken, action: 'save_defaults', model: 'model-1', effort: 'high', balance: 72 });
  assert.equal(options.status, 'defaults_saved');
  assert.equal(options.defaults.workspace, null);
  assert.equal(options.defaults.model, 'model-1');
  assert.equal(options.defaults.effort, 'high');
  assert.equal(options.defaults.balance, 70);
  await assert.rejects(f.controller.panel({ panelToken, action: 'save_defaults', projectId: project.id, workspace: f.folder }), /workspace root/);
  await assert.rejects(f.controller.panel({ panelToken, action: 'save_defaults', model: 'missing' }), /unavailable/);
  await f.controller.panel({ panelToken, action: 'save_defaults', projectId: project.id, workspace: extra });
  const updated = await f.controller.panel({ panelToken, action: 'set_balance', balance: 82 });
  assert.equal(updated.balance, 90);
  assert.deepEqual(updated.defaults, { projectId: project.id, projectName: project.name, workspace: extra,
    roots: project.roots, model: 'model-1', effort: 'high', balance: 90 });
  const reopened = new Store(f.folder, { readOnly: true });
  try { assert.deepEqual(reopened.getDefaults(), updated.defaults); } finally { reopened.close(); }
  assert.deepEqual(store.get('__defaults__').config, {});

  const event = { invocationNum: 0, conversationId: 'new', workspacePaths: [f.cwd], cwd: f.cwd };
  assert.deepEqual(delegationReminder(event, f.folder), {});
  const sessionPanel = await f.controller.open(f.ticket('ad-bar', 'new'), { mode: 'bar' }, f.host);
  assert.equal(sessionPanel.hasConversation, true);
  assert.equal(sessionPanel.defaultsMode, false);
  assert.equal(sessionPanel.enabled, true);
  assert.deepEqual(sessionPanel.config, updated.defaults);
  const directToken = sessionPanel.panelToken;
  const inherited = delegationReminder(event, f.folder).injectSteps[0].systemMessage.systemMessage;
  assert.match(inherited, /projectId="example-project"/);
  assert.ok(inherited.includes('roots=' + JSON.stringify(project.roots)));
  assert.match(inherited, /model="model-1".*effort="high".*gear="4\/5 \(仅审计\)"/);

  const global = await f.controller.panel({ panelToken: directToken, action: 'set_balance', scope: 'defaults', balance: 65 });
  assert.equal(global.defaults.balance, 70);
  assert.equal(global.balance, 70);
  await f.controller.panel({ panelToken: directToken, action: 'set_balance', scope: 'session', balance: 30 });
  assert.equal(store.getDefaults().balance, 70);
  assert.equal(store.get('new').config.balance, 50);
  const tkt = f.ticket('ad', 'new');
  const opened = await f.controller.open(tkt, { mode: 'delegate', workspace: f.folder }, f.host);
  assert.equal(opened.project, null);
  assert.deepEqual(opened.config.roots, [f.folder]);
  assert.equal(opened.config.model, 'model-1');
  assert.equal(opened.config.effort, 'high');
  assert.equal(opened.config.balance, 50);
  const reminder = delegationReminder(event, f.folder).injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(reminder, /example-project/);
  assert.match(reminder, /gear="2\/5 \(均衡协作\)"/);
  const run = await f.controller.task(tkt, { mode: 'inspect', prompt: 'Read the workspace.' });
  assert.equal(run.status, 'running');
  const threadArgs = f.calls.find(call => call.name === 'thread/start').args;
  assert.equal(threadArgs.cwd, f.folder);
  assert.equal(threadArgs.model, 'model-1');
  assert.equal(f.calls.find(call => call.name === 'turn/start').args.effort, 'high');
  assert.equal(store.get('new').timeline.at(-1).time, f.controller.now());
});

test('direct entrypoints stay defaults-only even with a live conversation, and host tickets bind the exact conversation', async t => {
  const f = fixture(t);
  const toServer = new PassThrough();
  const toHost = new PassThrough();
  const server = new Rpc(toServer, toHost);
  const host = new Rpc(toHost, toServer);
  const tickets = openTickets(f.folder);
  makeServer({ rpc: server, codex: f.codex, store: f.controller.store, tickets, html: '<html lang="zh-CN"></html>', quota: f.quota });
  f.cleanup.push(() => {
    host.close();
    server.close();
    toServer.end();
    toHost.end();
    tickets.close();
  });
  await host.request('initialize', { protocolVersion: '2025-11-25', capabilities: {
    extensions: {
      'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
      'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
    },
  } });
  host.send({ method: 'notifications/initialized' });
  const list = await host.request('tools/list');
  const barDef = list.tools.find(tool => tool.name === 'bar');
  assert.deepEqual(barDef._meta['com.google.antigravity/ui'].entrypoints.map(e => e.type), ['aux_pane']);
  const panelDef = list.tools.find(tool => tool.name === 'panel_state');
  assert.ok(panelDef.inputSchema.properties.action.enum.includes('save_defaults'));
  assert.deepEqual(panelDef.inputSchema.properties.scope.enum, ['session', 'defaults']);

  const defaultsOnly = await host.request('tools/call', { name: 'bar', arguments: {} });
  assert.equal(defaultsOnly.structuredContent.hasConversation, false);
  const defaultsToken = defaultsOnly._meta.panelToken;
  const saved = await host.request('tools/call', { name: 'panel_state',
    arguments: { panelToken: defaultsToken, action: 'save_defaults', balance: 55 } });
  assert.equal(saved.structuredContent.defaults.balance, 50);
  const rejected = await host.request('tools/call', { name: 'panel_state',
    arguments: { panelToken: defaultsToken, action: 'enable' } });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /No active conversation yet/);


  const other = f.ticket('ad-bar', 'different-conversation');
  f.controller.change(other.owner, state => {
    state.enabled = true;
    state.config.balance = 90;
    state.timeline = [{ source: 'Codex', text: 'Private session output' }];
  });
  const direct = await host.request('tools/call', { name: 'bar', arguments: {} });
  assert.equal(direct.structuredContent.enabled, false);
  assert.equal(direct.structuredContent.hasConversation, false);
  assert.deepEqual(direct.structuredContent.timeline, []);
  assert.equal(direct.structuredContent.balance, 50);
  const balanced = await host.request('tools/call', { name: 'panel_state',
    arguments: { panelToken: direct._meta.panelToken, action: 'set_balance', scope: 'session', balance: 5 } });
  assert.equal(balanced.structuredContent.defaults.balance, 10);
  assert.equal(f.controller.store.get(other.owner).config.balance, 90);

  const current = f.ticket('ad-bar', 'current-conversation');
  const { overwrite } = issueTicket(hostEvent(current, 'bar', {}, '/ad-bar'), () => openTickets(f.folder), f.folder);
  const bound = await host.request('tools/call', { name: 'bar', arguments: overwrite });
  assert.equal(bound.structuredContent.hasConversation, true);
  assert.equal(bound.structuredContent.enabled, true);
  assert.equal(bound.structuredContent.balance, 10);
  assert.deepEqual(bound.structuredContent.timeline, []);
  assert.equal(f.controller.store.get(current.owner).enabled, true);
});

test('Codex restarts app-server when model catalog, config, or CLI binary changes while idle', async () => {
  const home = path.resolve('codex-home-fixture');
  const catalogFile = path.resolve(home, 'custom-models.json');
  const configFile = path.join(home, 'config.toml');
  const cacheFile = path.join(home, 'models_cache.json');
  let binary = '/bin/codex-v1';
  const stamps = new Map([
    [binary, '100:10'],
    [configFile, '100:20'],
    [cacheFile, '100:30'],
    [catalogFile, '100:40'],
  ]);
  const launches = [];
  const probes = [];
  const codex = new Codex({
    codexHome: home,
    resolveBinary: () => binary,
    statFile: file => stamps.get(file) ?? null,
    probe: async endpoint => { probes.push(endpoint); return true; },
  });
  codex.launch = async (overrides = []) => {
    const rpc = new EventEmitter();
    rpc.close = () => { rpc.closed = true; rpc.emit('closed'); };
    rpc.request = async method => method === 'account/read'
      ? { account: { type: 'chatgpt' } }
      : { config: { model_catalog_json: 'custom-models.json' } };
    launches.push({ rpc, overrides, binary: codex.binary });
    return { rpc };
  };
  try {
    await codex.connect();
    assert.equal(launches.length, 1);
    assert.equal(codex.hasCatalogChanged(), false);
    assert.equal(await codex.refreshRoute(), false);
    assert.deepEqual(probes, []);

    stamps.set(catalogFile, '200:55');
    assert.equal(codex.hasCatalogChanged(), true);
    assert.equal(await codex.refreshRoute(() => false), false);
    assert.equal(launches.length, 1);
    assert.equal(await codex.refreshRoute(() => true), true);
    assert.equal(launches.length, 2);
    assert.equal(codex.hasCatalogChanged(), false);

    binary = '/bin/codex-v2';
    stamps.set(binary, '300:15');
    assert.equal(codex.hasCatalogChanged(), true);
    assert.equal(await codex.refreshRoute(), true);
    assert.equal(launches.length, 3);
    assert.equal(launches[2].binary, '/bin/codex-v2');

    assert.equal(await codex.refreshRoute(() => true, { forceRestart: true }), true);
    assert.equal(launches.length, 4);
    assert.deepEqual(probes, []);
  } finally {
    codex.close();
  }
});

test('panel_state refreshes Codex catalog automatically on disk change and manually via refreshCatalog', async t => {
  const f = fixture(t);
  let version = 1;
  let diskChanged = false;
  const routeCalls = [];
  const baseRequest = f.codex.request;
  f.codex.hasCatalogChanged = () => diskChanged;
  f.codex.refreshRoute = async (guard, options) => {
    const canReconnect = guard();
    routeCalls.push({ canReconnect, forceRestart: Boolean(options?.forceRestart) });
    if (canReconnect && (diskChanged || options?.forceRestart)) {
      diskChanged = false;
      f.codex.emit('disconnected');
      return true;
    }
    return false;
  };
  f.codex.request = async (name, args, options) => {
    if (name === 'model/list') {
      const data = [{ model: 'gpt-5', displayName: 'GPT-5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
      if (version >= 2) data.unshift({ model: 'gpt-6-new', displayName: 'GPT-6 New', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] });
      if (version >= 3) data.unshift({ model: 'gpt-7-fresh', displayName: 'GPT-7 Fresh', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] });
      return { data };
    }
    return baseRequest(name, args, options);
  };

  const bar = f.ticket('ad-bar');
  const opened = await f.controller.open(bar, { mode: 'bar' }, f.host);
  await f.controller.catalog(true);
  const initial = await f.controller.panel({ panelToken: opened.panelToken, action: 'view' });
  assert.deepEqual(initial.models.map(m => m.id), ['gpt-5']);
  assert.deepEqual(routeCalls, []);

  // Automatic background refresh when catalog file changes on disk
  version = 2;
  diskChanged = true;
  await f.controller.panel({ panelToken: opened.panelToken, action: 'view', revision: initial.revision });
  await f.controller.catalogInFlight;
  const afterAuto = await f.controller.panel({ panelToken: opened.panelToken, action: 'view' });
  assert.deepEqual(afterAuto.models.map(m => m.id), ['gpt-6-new', 'gpt-5']);
  assert.deepEqual(routeCalls, [{ canReconnect: true, forceRestart: false }]);

  // Manual Codex config refresh forces restart and returns updated models even with same revision
  version = 3;
  const afterManual = await f.controller.panel({
    panelToken: opened.panelToken, action: 'view', revision: afterAuto.revision, refreshCatalog: true,
  });
  assert.equal(afterManual.unchanged, undefined);
  assert.equal(afterManual.catalogRestartDeferred, undefined);
  assert.deepEqual(afterManual.models.map(m => m.id), ['gpt-7-fresh', 'gpt-6-new', 'gpt-5']);
  assert.deepEqual(routeCalls.at(-1), { canReconnect: true, forceRestart: true });

  // Active run defers app-server restart but still refreshes catalog safely
  const run = await f.controller.task(f.ticket('ad'), { mode: 'inspect', prompt: 'Check status' });
  const whileBusy = await f.controller.panel({ panelToken: opened.panelToken, action: 'view', refreshCatalog: true });
  assert.equal(whileBusy.catalogRestartDeferred, true);
  assert.deepEqual(whileBusy.models.map(m => m.id), ['gpt-7-fresh', 'gpt-6-new', 'gpt-5']);
  f.complete(run.threadId, run.turnId);
});

test('panel_state refreshQuota refreshes models even without a previous catalog error', async t => {
  const f = fixture(t);
  let listCalls = 0;
  const baseRequest = f.codex.request;
  f.codex.request = async (name, args, options) => {
    if (name === 'model/list') {
      listCalls += 1;
      return { data: [{ model: listCalls > 1 ? 'gpt-updated' : 'gpt-initial', displayName: 'GPT', isDefault: true, supportedReasoningEfforts: [] }] };
    }
    return baseRequest(name, args, options);
  };
  const opened = await f.controller.openDirect(f.host);
  await f.controller.catalog(true);
  assert.deepEqual(f.controller.models.map(m => m.id), ['gpt-initial']);
  await f.controller.panel({ panelToken: opened.panelToken, action: 'view', refreshQuota: true });
  await f.controller.catalogInFlight;
  assert.deepEqual(f.controller.models.map(m => m.id), ['gpt-updated']);
});

test('Codex detects startup-window config edits and native binary replacements behind a wrapper', async () => {
  const home = path.resolve('codex-home-startup-fixture');
  const configFile = path.join(home, 'config.toml');
  const wrapper = '/usr/local/bin/codex';
  const payload = '/usr/local/lib/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex';
  const stamps = new Map([
    [wrapper, '100:10'],
    [payload, '100:500'],
    [configFile, '100:20'],
  ]);
  const launches = [];
  let mutateDuringStartup = true;
  const codex = new Codex({
    codexHome: home,
    resolveBinary: () => wrapper,
    binaryTargets: binary => [binary, payload],
    statFile: file => stamps.get(file) ?? null,
    probe: async () => true,
  });
  codex.launch = async () => {
    const rpc = new EventEmitter();
    rpc.close = () => { rpc.closed = true; rpc.emit('closed'); };
    rpc.request = async method => {
      if (method === 'account/read' && mutateDuringStartup) {
        mutateDuringStartup = false;
        stamps.set(configFile, '200:25');
      }
      return method === 'account/read' ? { account: { type: 'chatgpt' } } : { config: {} };
    };
    launches.push(rpc);
    return { rpc };
  };
  try {
    await codex.connect();
    assert.equal(codex.hasCatalogChanged(), true);
    assert.equal(await codex.refreshRoute(), true);
    assert.equal(launches.length, 2);
    assert.equal(codex.hasCatalogChanged(), false);

    // Replace only the native payload behind an unchanged wrapper path/stat
    stamps.set(payload, '300:600');
    assert.equal(codex.hasCatalogChanged(), true);
    assert.equal(await codex.refreshRoute(), true);
    assert.equal(launches.length, 3);
  } finally {
    codex.close();
  }
});

test('Quota invalidates in-flight Codex reads on disconnect instead of caching disconnect errors', async () => {
  const codex = new EventEmitter();
  let calls = 0;
  let pendingReject;
  codex.request = method => {
    if (method === 'account/rateLimits/read') {
      calls += 1;
      if (calls === 1) {
        return new Promise((_, reject) => { pendingReject = reject; });
      }
      return Promise.resolve({ rateLimits: { planType: 'plus', primary: { usedPercent: 20, windowDurationMins: 300 } } });
    }
    return Promise.resolve({ account: { type: 'chatgpt' } });
  };
  const quota = new Quota(codex, {
    readAntigravity: async () => ({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.9 }] }] } } }),
  });
  const firstRead = quota.read({ waitMs: 0 });
  await new Promise(resolve => setTimeout(resolve, 15));
  codex.emit('disconnected');
  pendingReject(Error('RPC disconnected.'));
  await firstRead;
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(quota.peek()?.codex?.error, null);

  const second = await quota.read({ waitMs: 2_000 });
  assert.equal(second.codex.available, true);
  assert.equal(second.codex.primary.remainingPercent, 80);
});

test('panel interrupt propagates remote persistence failures and unverified polls advance draining revisions', async t => {
  const f = fixture(t);
  const bar = f.ticket('ad-bar');
  const ad = f.ticket('ad');
  const { panelToken } = await f.controller.open(bar, { mode: 'bar' }, f.host);
  const run = await f.execute(ad, 'Edit module');
  assert.equal(run.status, 'running');

  // Simulate another bridge calling panel('interrupt') when SQLite requestInterrupt throws
  const peer = new Controller({ codex: f.codex, store: f.controller.store, quota: f.quota });
  const peerOpen = await peer.open(bar, { mode: 'bar' }, f.host);
  const origRequestInterrupt = f.controller.store.requestInterrupt;
  f.controller.store.requestInterrupt = () => { throw Error('SQLITE_BUSY: database is locked'); };
  try {
    await assert.rejects(
      peer.panel({ panelToken: peerOpen.panelToken, action: 'interrupt' }),
      /SQLITE_BUSY/
    );
  } finally {
    f.controller.store.requestInterrupt = origRequestInterrupt;
  }

  // Unverified run draining revisions: 90 -> 50 -> 90 must advance revision each transition
  const live = f.controller.current.get(ad.owner);
  live.status = 'unverified';
  f.controller.store.update(f.controller.record(live));
  const baseRequest = f.codex.request;
  f.codex.request = async (name, args, options) => {
    if (name === 'thread/read') throw Error('temporary network issue');
    return baseRequest(name, args, options);
  };
  await f.controller.panel({ panelToken, action: 'set_balance', balance: 90 });
  const drained = await f.controller.poll(ad, { runId: run.id });
  assert.equal(drained.status, 'unverified');
  assert.equal(drained.draining, true);
  await f.controller.panel({ panelToken, action: 'set_balance', balance: 50 });
  const restored = await f.controller.poll(ad, { runId: run.id, sinceRevision: drained.revision });
  assert.equal(restored.unchanged, undefined);
  assert.equal(restored.draining, undefined);
  assert.ok(restored.revision > drained.revision);
  await f.controller.panel({ panelToken, action: 'set_balance', balance: 90 });
  const drainedAgain = await f.controller.poll(ad, { runId: run.id, sinceRevision: restored.revision });
  assert.equal(drainedAgain.unchanged, undefined);
  assert.equal(drainedAgain.draining, true);
  assert.ok(drainedAgain.revision > restored.revision);
});

test('markBindingStale keeps session nativeRevision monotonic across legacy A->B->A rebinding', () => {
  const session = { binding: { cwd: '/repo', threadId: 'thread-a' } };
  assert.equal(markBindingStale(session), true);
  assert.equal(session.binding.nativeRevision, 1);
  // Switch to thread B, then rebind thread A and re-enter native mode
  session.binding = { cwd: '/repo', threadId: 'thread-b' };
  session.binding = { cwd: '/repo', threadId: 'thread-a', staleAfterNative: true, nativeRevision: session.nativeRevision };
  assert.equal(markBindingStale(session), true);
  assert.equal(session.binding.nativeRevision, 2);
});
