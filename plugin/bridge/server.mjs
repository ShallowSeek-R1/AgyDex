import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Rpc, Codex } from './protocol.mjs';
import { Store, openTickets, stateFolder } from './store.mjs';
import { Controller } from './controller.mjs';
import { Schedules } from './schedules.mjs';

const uri = 'ui://agydex/panel.html';
const mimeType = 'text/html;profile=mcp-app';
const formats = new Set(['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
const text = { type: 'string' };
const flag = { type: 'boolean' };
const integer = { type: 'integer' };
const list = (...values) => ({ type: 'string', enum: values });

function tool(name, description, properties = {}, required = [], meta) {
  return { name, description, inputSchema: { type: 'object', properties, required }, ...(meta ? { _meta: meta } : {}) };
}

const tools = [
  tool('open', 'Enable AgyDex delegation until /ad-exit for an explicit /ad, /ad-plan or /ad-schedule command.', {
    mode: list('delegate', 'plan', 'schedule'), projectId: text, workspace: text,
  }, ['mode']),
  tool('bar', 'Open AgyDex settings with /ad-bar and enable delegation for this conversation until /ad-exit. Use save only for a configuration change approved in the host.', {
    action: list('view', 'save'), projectId: text, workspace: text, model: text, effort: text, balance: integer,
  }, [], {
    ui: { resourceUri: uri },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'AgyDex' }] },
  }),
  tool('panel_state', 'Read panel state, refresh quota or Codex catalog, save session settings or global defaults, update participation, interrupt a turn, clear the thread binding, or toggle delegation.', {
    panelToken: text, action: list('view', 'save', 'save_defaults', 'enable', 'set_balance', 'interrupt', 'new_thread', 'disable'),
    projectId: text, workspace: text, model: text, effort: text, balance: integer, scope: list('session', 'defaults'),
    revision: text, refreshQuota: flag, refreshCatalog: flag,
  }, ['panelToken'], { ui: { visibility: ['app'] } }),
  tool('task', 'Delegate routine tasks directly in an enabled conversation. Set majorAction for high-risk execution so Antigravity can enforce approval.', {
    mode: list('plan', 'execute', 'inspect', 'review'), prompt: text, usePlan: flag, majorAction: flag,
    imagePaths: { type: 'array', items: text, maxItems: 4 },
  }, ['mode']),
  tool('poll', 'Read task status and terminal evidence. Pass the last revision to suppress unchanged output.', {
    runId: text, waitSeconds: integer, sinceRevision: integer, includeDiff: flag,
  }, ['runId']),
  tool('steer', 'Send a routine follow-up to the active turn. Set majorAction for a high-risk follow-up so Antigravity can enforce approval.', {
    runId: text, prompt: text, majorAction: flag,
  }, ['runId', 'prompt']),
  tool('interact', 'Read a pending Codex question or approval and submit the reply from the built-in ask_question popup.', {
    runId: text, requestId: text, decision: list('allow', 'allow_session', 'decline'), answers: { type: 'object' },
  }, ['runId']),
  tool('exit', 'Disable AgyDex after /ad-exit, verify Codex interruption, and return any native timer to cancel.'),
  tool('legacy', 'List candidate legacy Codex threads, bind a selected thread, or clear the binding.', { action: list('bind', 'clear'), threadId: text }),
  tool('schedule', 'Manage a conversation-scoped check using Antigravity native one-shot timers.', {
    action: list('create', 'armed', 'tick', 'result', 'resume', 'cancel', 'status'),
    intervalSeconds: integer, maxRounds: integer, goal: text, criteria: { type: 'array', items: text }, scope: text, write: flag,
    wake: text, nativeTaskId: text, runId: text, verified: flag,
  }, ['action']),
];

export function makeServer({ rpc, codex, store, tickets, html, quota }) {
  const controller = new Controller({ codex, store, quota });
  const schedules = new Schedules(controller);
  const host = { ui: false, auxPane: false };
  let initialized = false;
  const toolsByName = new Map(tools.map(definition => [definition.name, definition]));

  async function call(name, args) {
    const definition = toolsByName.get(name);
    if (!definition) throw Error('Unknown AgyDex tool.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected a tool argument object.');
    for (const required of definition.inputSchema.required) {
      if (args[required] === undefined) throw Error('Missing argument: ' + required);
    }
    if (name === 'panel_state') {
      if (!host.ui) throw Error('AgyDex panel access requires an MCP Apps host.');
      return controller.panel(args);
    }
    if (name === 'bar' && args._hostTicket === undefined && host.ui && Object.keys(args).length === 0) {
      return controller.openDirect(host);
    }
    const ticket = tickets.consume(args._hostTicket);
    if (ticket.name !== name) throw Error('This ticket is for a different tool.');
    switch (name) {
      case 'open': return controller.open(ticket, args, host);
      case 'bar': {
        if (args.action === 'save') {
          const explicit = ticket.command === 'ad-bar';
          if (!explicit && controller.store.get(ticket.owner).barOpened !== true) {
            throw Error('Use /ad-bar to configure this conversation.');
          }
          return controller.settings(ticket, args, { allowEnable: explicit });
        }
        return controller.open(ticket, { mode: 'bar' }, host);
      }
      case 'task': return controller.task(ticket, args);
      case 'poll': return controller.poll(ticket, args);
      case 'steer': return controller.steer(ticket, args);
      case 'interact': return controller.interact(ticket, args);
      case 'exit': return controller.exit(ticket);
      case 'legacy': return controller.legacy(ticket, args);
      case 'schedule': return schedules.handle(ticket, args);
    }
  }

  rpc.on('message', async ({ id, method, params = {} }) => {
    if (method === 'notifications/initialized') {
      initialized = true;
      return;
    }
    if (id === undefined) return;
    try {
      let result;
      if (!initialized && method !== 'initialize' && method !== 'ping') {
        throw Object.assign(Error('Initialize MCP before calling tools.'), { code: -32000 });
      }
      switch (method) {
        case 'initialize': {
          const capabilities = params.capabilities ?? {};
          const extensions = capabilities.extensions ?? {};
          const protocolVersion = formats.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25';
          host.ui = Boolean(extensions['io.modelcontextprotocol/ui']);
          const entrypoints = extensions['com.google.antigravity/ui']?.entrypoints ?? [];
          host.auxPane = entrypoints.includes('aux_pane');
          result = {
            protocolVersion, serverInfo: { name: 'AgyDex', version: '2.6.1' },
            capabilities: { tools: {}, resources: {} },
          };
          break;
        }
        case 'ping': result = {}; break;
        case 'tools/list':
          result = { tools: tools.filter(definition => host.ui || definition.name !== 'panel_state').map(definition => {
            if (definition.name !== 'bar') return definition;
            if (!host.ui) return { ...definition, _meta: undefined };
            const advertised = host.auxPane ? [{ type: 'aux_pane', title: 'AgyDex' }] : [];
            return {
              ...definition,
              _meta: advertised.length
                ? { ui: { resourceUri: uri }, 'com.google.antigravity/ui': { entrypoints: advertised } }
                : { ui: { resourceUri: uri } },
            };
          }) };
          break;
        case 'resources/list':
          result = { resources: host.ui ? [{ uri, mimeType, name: 'AgyDex' }] : [] };
          break;
        case 'resources/read':
          if (!host.ui || params.uri !== uri) throw Object.assign(Error('Unknown AgyDex resource.'), { code: -32002 });
          result = { contents: [{ uri, mimeType, text: html, _meta: { ui: { csp: {} } } }] };
          break;
        case 'tools/call': {
          try {
            const data = await call(params.name, params.arguments ?? {});
            const { panelToken, ...rest } = data;
            const panel = params.name === 'panel_state' || Boolean(panelToken);
            const forChat = panel ? { enabled: rest.enabled, modelError: rest.modelError } : rest;
            const content = [{ type: 'text', text: JSON.stringify(forChat) }];
            result = { content, ...(panel ? { structuredContent: rest } : {}), ...(panelToken ? { _meta: { panelToken } } : {}) };
          } catch (error) {
            result = { isError: true, content: [{ type: 'text', text: error.message }] };
          }
          break;
        }
        default: throw Object.assign(Error('Unknown MCP method.'), { code: -32601 });
      }
      rpc.send({ id, result });
    } catch (error) {
      if (!rpc.closed) rpc.send({ id, error: { code: error.code ?? -32603, message: error.message } });
    }
  });

  let checking = false;
  const watcher = setInterval(async () => {
    if (checking) return;
    checking = true;
    try { await controller.stopRevoked(); } catch { /* the next check can retry */ } finally { checking = false; }
  }, 500);
  watcher.unref();
  rpc.on('closed', () => {
    clearInterval(watcher);
    codex.close();
  });
  return controller;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rpc = new Rpc(process.stdin, process.stdout);
  makeServer({
    rpc, codex: new Codex(), store: new Store(stateFolder()), tickets: openTickets(),
    html: readFileSync(new URL('../ui/panel.html', import.meta.url), 'utf8'),
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      rpc.close();
      process.stdin.pause();
    });
  }
}
