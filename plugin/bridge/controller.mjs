import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { answerRequest, describeRequest } from './consent.mjs';
import { Turns, isTerminal } from './turns.mjs';
import { approvalDigest, canonical, digest, inside, key, markBindingStale, mergeConfig, scopeKey, validId } from './store.mjs';
import { workspaces, mountedProjects, selected, checkThread, modelCatalog, projectCatalog, validateModel, threadOptions, checkReadyThread } from './policy.mjs';
import { AntigravityUsage, codexUsage, Quota } from './quota.mjs';
import { isMajorAction } from './major-action.mjs';
import { balanceProfile, isNativeOnly, isRunAllowed, normalizeBalance } from './balance.mjs';

const activating = { delegate: 'ad', plan: 'ad-plan', schedule: 'ad-schedule' };
const maxPrompt = 12_000;
const taskTimeout = 20 * 60_000;
const formTimeout = 5 * 60_000;
const initialResponseTimeout = 90_000;
const activityTimeout = 5 * 60_000;
const exitWait = 1_350;
const nativeNextAction = 'AgyDex is now disabled. Immediately resume normal Antigravity native execution and continue the user request directly without asking how to proceed.';
const lockedNextAction = 'AgyDex is disabled. Cancel any returned native timer and poll the Codex run. Resume overlapping work only after its terminal state is verified.';
const customCatalogError = 'Official fallback cannot safely select a model while model_catalog_json is configured in Codex config.toml. Restore the local proxy or remove model_catalog_json to use the official model catalog.';
const nativeOnlyError = 'Participation is set to Antigravity 100% / Codex 0% (native-only mode). Codex does not accept tasks, steering, or dialogue; handle this directly with Antigravity native tools or lower Antigravity participation in /ad-bar.';
const contextSyncNotice = '[Context Sync] Since your previous turn on this thread, the conversation used Antigravity native mode and workspace files may have changed. Inspect current disk files or git status/diff before editing; do not assume earlier file snapshots are still current.\n\n';

function localImages(values, roots) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > 4) throw Error('Attach up to four project images.');
  return values.map(value => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('Use an absolute path to a project image.');
    const file = realpathSync.native(value);
    const stat = statSync(file);
    if (!roots.some(root => inside(root, file)) || !/\.(png|jpe?g|webp)$/i.test(file) ||
        !stat.isFile() || stat.size > 10 * 1024 * 1024) throw Error('Use a PNG, JPEG or WebP under 10 MB inside the selected workspace.');
    return file;
  });
}

function requiredText(value, label, limit = maxPrompt) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw Error('Enter a valid ' + label + '.');
  return value.trim();
}

function timeline(session, source, text, time, meta = {}) {
  if (!text) return;
  session.timeline = [...session.timeline, { source, text: text.slice(0, 20_000), time, ...meta }].slice(-40);
}

function timelineRun(run) {
  return { runId: run.id, kind: run.mode, model: run.model ?? run.requestedModel,
    effort: run.effort ?? run.requestedEffort, threadId: run.threadId };
}

function statusOf(thread) {
  return typeof thread?.status === 'object' ? thread.status.type : thread?.status;
}

function clearBinding(session) {
  delete session.binding;
  delete session.plan;
  session.bindingRevision = (session.bindingRevision ?? 0) + 1;
}

function sameScope(left, right) {
  return digest(scopeKey(left)) === digest(scopeKey(right));
}

export class Controller {
  constructor({ codex, store, now = Date.now, quota = new Quota(codex, { now }), antigravityUsage = new AntigravityUsage() }) {
    Object.assign(this, { codex, store, now, quota, antigravityUsage });
    this.panels = new Map();
    this.current = new Map();
    this.turns = new Turns(codex, now);
    this.turns.on('change', run => this.changed(run));
    this.turns.on('evicted', run => {
      if (this.current.get(run.owner) === run) this.current.delete(run.owner);
    });
    codex.on('disconnected', () => {
      this.modelExpiry = 0;
      this.catalogRetryAt = 0;
      this.modelError = undefined;
      this.catalogInFlight = undefined;
      this.models = undefined;
      this.codexProjects = undefined;
      this.projects = undefined;
      this.customCatalog = undefined;
      this.nativeModel = undefined;
    });
  }

  change(owner, update) {
    return this.store.transaction(() => {
      const session = this.store.get(owner);
      const result = update(session);
      this.store.put(session);
      return result === undefined ? session : result;
    });
  }

  requireConfirmation(ticket, name, args, session, summary) {
    if (ticket.hostApproved === true && ticket.approvalDigest === approvalDigest(name, args, session, this.store.getDefaults())) return null;
    return { status: 'needs_confirmation', message: summary, retryWithMajorAction: true };
  }

  effectiveConfig(session) {
    return mergeConfig(this.store.getDefaults(), session.config);
  }

  assertRunAllowed(balance, mode) {
    if (isRunAllowed(balance, mode)) return;
    if (isNativeOnly(balance)) throw Error(nativeOnlyError);
    const profile = balanceProfile(balance);
    const allowed = profile.allowedModes.join(', ');
    throw Error(`Participation gear ${profile.level} does not allow ${mode}. Codex task modes: ${allowed}.`);
  }

  stopDisallowedRuns(owner) {
    for (const run of this.store.active()) {
      if (run.submitted || this.current.get(run.owner)?.id !== run.id || (owner !== undefined && run.owner !== owner)) continue;
      if (!isRunAllowed(this.effectiveConfig(this.store.get(run.owner)).balance, run.mode)) {
        void this.stopRun(run).catch(() => {});
      }
    }
  }

  saveDefaults(updates, validate = () => {}) {
    this.store.transaction(() => {
      const previous = this.store.getDefaults();
      const defaults = { ...previous, ...updates };
      validate(defaults);
      const saved = this.store.setDefaults(defaults);
      if (saved.balance < 90 || saved.balance === previous.balance) return;
      for (const session of this.store.boundSessions()) {
        if (session.config.balance == null && markBindingStale(session)) this.store.put(session);
      }
    });
    if (updates.balance !== undefined) this.stopDisallowedRuns();
  }

  async resolveScope(ticket, session, { loadCatalog = true } = {}) {
    const effective = this.effectiveConfig(session);
    if (loadCatalog && !effective.workspace && !workspaces(ticket).length && !this.codexProjects) {
      await this.catalog().catch(() => {});
    }
    return this.resolvedScope(ticket, effective);
  }

  resolvedScope(ticket, effective) {
    const cwd = selected(ticket, { config: effective }, this.codexProjects);
    const project = !effective.projectId && !effective.workspace && this.codexProjects?.find(entry =>
      entry.roots.some(root => key(root) === key(cwd)));
    const config = { ...effective, workspace: cwd, roots: effective.roots?.length ? effective.roots : [cwd] };
    if (project) Object.assign(config, { projectId: project.id, projectName: project.name, roots: project.roots });
    return { cwd, config, effective };
  }

  async explicitScope(args, previous = {}) {
    if (!args.projectId) return { workspace: canonical(args.workspace) };
    if (!this.codexProjects) await this.catalog(true);
    const project = this.codexProjects.find(entry => entry.id === args.projectId);
    if (!project) throw Error('Selected Codex project was not found.');
    const previousRoot = previous.projectId === project.id && previous.workspace
      ? project.roots.find(root => key(root) === key(previous.workspace)) : undefined;
    const workspace = args.workspace === undefined ? previousRoot ?? project.roots[0] : canonical(args.workspace, { allowRoot: true });
    if (!project.roots.some(root => key(root) === key(workspace))) throw Error('Select a workspace root of the Codex project.');
    return { projectId: project.id, projectName: project.name, workspace, roots: project.roots };
  }

  async open(ticket, args, host) {
    const { owner, command } = ticket;
    const mode = args.mode ?? 'bar';
    if (mode !== 'bar' && command !== activating[mode]) throw Error('Use /' + activating[mode] + ' in this Antigravity conversation.');
    let scope;
    if (mode !== 'bar') {
      const nativeOnly = isNativeOnly(this.effectiveConfig(this.store.get(owner)).balance);
      const hasExplicitScope = args.projectId !== undefined || args.workspace !== undefined;
      if (hasExplicitScope && (!nativeOnly || this.codexProjects?.some(project => project.id === args.projectId))) {
        scope = await this.explicitScope(args);
      } else if (args.workspace !== undefined) {
        scope = { workspace: canonical(args.workspace) };
      }
    }
    const session = this.change(owner, state => {
      if (mode === 'bar') {
        if (!state.enabled && command !== 'ad-bar') throw Error('Open the panel with /ad-bar.');
        if (command === 'ad-bar') {
          state.barOpened = true;
          if (!state.enabled) {
            state.enabled = true;
            state.intent = state.intent || 'delegate';
          }
        }
      } else {
        if (scope) {
          if (!sameScope(this.effectiveConfig(state), scope)) clearBinding(state);
          const { model, effort, balance } = state.config;
          state.config = { ...scope, model, effort, balance };
        }
        state.enabled = true;
        state.intent = mode;
      }
      state.lastNotifiedGear ??= balanceProfile(this.effectiveConfig(state).balance).level;
    });
    if (mode !== 'bar') {
      const effective = this.effectiveConfig(session);
      const profile = balanceProfile(effective.balance);
      const { cwd, config } = profile.nativeOnly
        ? await this.resolveScope(ticket, session, { loadCatalog: false }).catch(() => ({ cwd: effective.workspace, config: effective }))
        : await this.resolveScope(ticket, session);
      return {
        enabled: session.enabled, workspace: cwd,
        project: config.projectId ? { id: config.projectId, name: config.projectName, roots: config.roots } : null,
        projects: mountedProjects(ticket, this.codexProjects),
        workspaces: workspaces(ticket, [cwd, ...(this.projects ?? [])]),
        config, balanceProfile: profile,
      };
    }
    const payload = await this.settings(ticket, { action: 'view' }, { background: host.ui });
    if (host.ui) {
      return this.issuePanelToken(ticket, payload);
    }
    return payload;
  }

  issuePanelToken(ticket, payload) {
    const owner = ticket.owner;
    for (const [token, panel] of this.panels) if (panel.owner === owner || panel.expires < this.now()) this.panels.delete(token);
    const token = randomUUID();
    this.panels.set(token, { ...ticket, expires: this.now() + 86_400_000 });
    return { ...payload, revision: digest(payload), panelToken: token };
  }

  async openDirect(host) {
    const ticket = { name: 'bar', owner: '__defaults__', roots: [], cwd: '', command: 'entrypoint', hasConversation: false };
    const payload = await this.settings(ticket, { action: 'view' }, { background: host.ui, loadWhenDisabled: true });
    return host.ui ? this.issuePanelToken(ticket, payload) : payload;
  }

  catalog(fresh = false) {
    if (this.catalogInFlight) return this.catalogInFlight;
    if (!fresh && this.models && this.modelExpiry > this.now()) return Promise.resolve(this.models);
    const request = new Promise(resolve => setImmediate(resolve))
      .then(() => Promise.all([
        modelCatalog(this.codex),
        this.codex.request('config/read', { includeLayers: false }),
        projectCatalog(this.codex),
      ])).then(([models, settings, codexProjects]) => {
        if (this.catalogInFlight !== request) throw Error('Codex disconnected while loading the catalog.');
        this.models = models;
        this.customCatalog = Boolean(settings.config?.model_catalog_json);
        this.nativeModel = settings.config?.model;
        this.projects = Object.keys(settings.config?.projects ?? {});
        this.codexProjects = codexProjects;
        this.modelExpiry = this.now() + 60_000;
        this.catalogRetryAt = 0;
        this.modelError = undefined;
        return models;
      }).catch(error => {
        if (this.catalogInFlight === request) {
          this.modelError = error.message;
          this.catalogRetryAt = this.now() + 30_000;
        }
        throw error;
      }).finally(() => { if (this.catalogInFlight === request) this.catalogInFlight = undefined; });
    this.catalogInFlight = request;
    return request;
  }

  async panelCatalogError(fresh = false, timeoutMs = 8_000) {
    let timer;
    try {
      return await Promise.race([
        this.catalog(fresh).then(() => undefined, error => error.message),
        new Promise(resolve => {
          timer = setTimeout(() => resolve('Codex catalog request timed out.'), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  resolveModel(models, explicit, effort) {
    const fallback = this.codex.endpointMode === 'official_fallback';
    if (!explicit && fallback && this.customCatalog) throw Error(customCatalogError);
    const native = models.some(model => model.id === this.nativeModel) ? this.nativeModel : undefined;
    const model = explicit || native || models.find(entry => entry.default)?.id || models[0]?.id;
    if (!model && fallback) throw Error('Official fallback could not find an available Codex model.');
    validateModel(models, model, effort);
    return model;
  }

  refreshRoute(exceptRunId, options) {
    return this.codex.refreshRoute?.(() => !this.store.active().some(run => run.id !== exceptRunId), options);
  }

  async settings(ticket, args, { background = false, allowEnable = false, loadWhenDisabled = false } = {}) {
    const hasConversation = ticket.hasConversation !== false;
    const saving = args.action === 'save';
    if (saving) {
      if (!allowEnable && !this.store.get(ticket.owner).enabled) throw Error('Open /ad-bar to enable delegation.');
      const scope = await this.explicitScope(args, this.effectiveConfig(this.store.get(ticket.owner)));
      const model = args.model || null;
      const effort = args.effort ?? null;
      const effective = mergeConfig(this.store.getDefaults(), { model, effort });
      if (effective.model || effective.effort) {
        const models = await this.catalog(true);
        this.resolveModel(models, effective.model, effective.effort);
      }
      this.change(ticket.owner, session => {
        if (!allowEnable && !session.enabled) throw Error('Delegation ended before saving settings.');
        const previous = this.effectiveConfig(session);
        let previousScope = previous;
        if (session.binding && !previous.workspace) {
          try { previousScope = this.resolvedScope(ticket, previous).config; } catch { /* no usable previous scope */ }
        }
        if (!sameScope(previousScope, scope)) clearBinding(session);
        const balance = args.balance !== undefined ? normalizeBalance(args.balance) : session.config.balance;
        session.config = { ...scope, model, effort, balance };
        const effectiveBalance = this.effectiveConfig(session).balance;
        if (effectiveBalance >= 90 && effectiveBalance !== previous.balance) markBindingStale(session);
        session.enabled = true;
        session.intent = session.intent || 'delegate';
      });
      if (args.balance !== undefined) this.stopDisallowedRuns(ticket.owner);
    }
    const forceQuota = args.refreshQuota === true;
    const forceCatalog = args.refreshCatalog === true;
    const load = !saving && args.action !== 'peek' &&
      (forceQuota || forceCatalog || loadWhenDisabled || (hasConversation && this.store.get(ticket.owner).enabled));
    let modelError = this.modelError;
    let catalogRestartDeferred = false;
    let quota = this.quota.peek();
    if (load) {
      if (forceCatalog) {
        this.catalogRefreshing = true;
        const work = (async () => {
          try {
            if (this.store.active().length > 0) {
              catalogRestartDeferred = true;
            } else {
              await this.refreshRoute(undefined, { forceRestart: true });
            }
            await this.catalog(true);
          } finally {
            this.catalogRefreshing = false;
          }
        })();
        let timer;
        const catalogWait = Promise.race([
          work.then(() => undefined, error => {
            this.modelError = error.message;
            return error.message;
          }),
          new Promise(resolve => {
            timer = setTimeout(() => resolve(undefined), background ? 6_000 : 8_000);
          }),
        ]).finally(() => clearTimeout(timer));
        [modelError, quota] = await Promise.all([
          catalogWait,
          this.quota.read({ forceRefresh: false, waitMs: 0 }),
        ]);
      } else {
        const autoCatalogChanged = !forceQuota && Boolean(this.codex.hasCatalogChanged?.()) && !this.store.active().length;
        if (forceQuota || autoCatalogChanged) {
          try { await this.refreshRoute(); } catch (error) { modelError = error.message; }
        }
        const refreshModels = forceQuota || autoCatalogChanged;
        if (background) {
          if (refreshModels || !this.catalogRetryAt || this.catalogRetryAt <= this.now()) {
            void this.catalog(refreshModels).catch(() => {});
          }
          quota = await this.quota.read({ forceRefresh: forceQuota, waitMs: 0 });
        } else {
          [modelError, quota] = await Promise.all([
            this.panelCatalogError(refreshModels), this.quota.read({ forceRefresh: forceQuota, waitMs: 2_500 }),
          ]);
        }
      }
    }
    const defaults = this.store.getDefaults();
    const state = hasConversation ? this.store.get(ticket.owner) : null;
    const saved = state && this.store.active().find(run => run.owner === ticket.owner);
    const current = this.current.get(ticket.owner);
    const task = saved ? (current?.id === saved.id ? current : saved) : state?.last;
    const effective = state ? this.effectiveConfig(state) : defaults;
    const fallback = state && !effective.workspace
      ? await this.resolveScope(ticket, state, { loadCatalog: false }).catch(() => null) : null;
    const config = fallback?.config ?? effective;
    const { balance } = config;
    return {
      hasConversation, defaultsMode: !hasConversation, defaults, enabled: state?.enabled === true, workspace: config.workspace,
      project: config.projectId ? { id: config.projectId, name: config.projectName, roots: config.roots ?? [] } : null,
      projects: mountedProjects(ticket, this.codexProjects),
      workspaces: workspaces(ticket, [config.workspace, defaults.workspace, ...(this.projects ?? [])]),
      config, balance, balanceProfile: balanceProfile(balance),
      models: this.models ?? [], modelError, catalogLoading: Boolean(this.catalogInFlight || this.catalogRefreshing),
      ...(catalogRestartDeferred ? { catalogRestartDeferred: true } : {}), quota: quota ?? null,
      route: this.codex.route ?? 'idle', antigravityUsage: state ? this.antigravityUsage.peek(ticket.owner) : null,
      codexUsage: codexUsage(task?.usage ?? state?.last?.usage),
      customCatalog: this.customCatalog, timeline: state?.timeline ?? [],
      task: task ? { status: task.status, phase: task.phase ?? (isTerminal(task.status) ? task.status : 'thinking'),
        threadId: task.threadId, changedFilesCount: task.changedFilesCount ?? 0,
        draining: Boolean(saved && this.isDraining(task, state)),
        interrupting: Boolean(saved && (state.interruptRunId === saved.id || (current?.id === saved.id && current.cancelled))) } : null,
      schedule: state?.schedule ? { status: state.schedule.status, failures: state.schedule.failures } : null,
    };
  }

  async panel(args) {
    const ticket = this.panels.get(args.panelToken);
    if (!ticket || ticket.expires < this.now()) throw Error('The panel expired. Open it again with /ad-bar.');
    const action = args.action ?? 'view';
    if (ticket.hasConversation === false && ['enable', 'save', 'interrupt', 'new_thread', 'disable'].includes(action)) {
      throw Error('No active conversation yet. Open a conversation or configure Global Defaults.');
    }
    let result;
    if (action === 'disable') result = await this.disable(ticket.owner);
    else if (action === 'enable') {
      this.change(ticket.owner, state => {
        state.barOpened = true;
        state.enabled = true;
        state.intent = state.intent || 'delegate';
      });
      result = { status: 'enabled' };
    } else if (action === 'save_defaults') {
      const updates = {};
      if (args.projectId !== undefined || args.workspace !== undefined) {
        const clearingScope = (args.projectId === '' && args.workspace === undefined) ||
          (args.workspace === '' && args.projectId === undefined);
        Object.assign(updates, { projectId: null, workspace: null, projectName: null, roots: [] },
          clearingScope ? {} : await this.explicitScope(args));
      }
      for (const field of ['model', 'effort', 'balance']) if (args[field] !== undefined) updates[field] = args[field];
      const updatingModel = args.model !== undefined || args.effort !== undefined;
      const candidate = { ...this.store.getDefaults(), ...updates };
      const models = updatingModel && (candidate.model || candidate.effort) ? await this.catalog(true) : [];
      this.saveDefaults(updates, defaults => {
        if (updatingModel && (defaults.model || defaults.effort)) this.resolveModel(models, defaults.model, defaults.effort);
      });
      result = { status: 'defaults_saved' };
    } else if (action === 'set_balance') {
      const balance = normalizeBalance(args.balance);
      if (args.scope === 'defaults' || ticket.hasConversation === false) {
        this.saveDefaults({ balance });
      } else {
        this.change(ticket.owner, state => {
          const previousBalance = this.effectiveConfig(state).balance;
          state.config = { ...state.config, balance };
          if (balance >= 90 && balance !== previousBalance) markBindingStale(state);
        });
        this.stopDisallowedRuns(ticket.owner);
      }
      result = { status: 'balance_updated', balance };
    } else if (action === 'interrupt') {
      const active = this.store.active().find(run => run.owner === ticket.owner);
      if (active) {
        const current = this.current.get(active.owner);
        if (current?.id !== active.id) this.store.requestInterrupt(active);
        void this.stopRun(active).catch(() => {});
      }
      result = { status: active ? 'interrupting' : 'idle' };
    } else if (action === 'new_thread') {
      this.change(ticket.owner, state => {
        if (!state.enabled) throw Error('Open /ad-bar to enable delegation.');
        clearBinding(state);
      });
      result = { status: 'new_thread' };
    } else if (action !== 'view' && action !== 'save') throw Error('Unknown panel action.');
    const loadWhenDisabled = ticket.command === 'entrypoint' || action === 'enable';
    const state = await this.settings(ticket, result && action !== 'enable' ? { action: 'peek' } : args, { background: true, loadWhenDisabled });
    const revision = digest(state);
    return action === 'view' && !args.refreshCatalog && !args.refreshQuota && args.revision === revision
      ? { unchanged: true } : { ...state, ...result, revision };
  }

  async readThread(threadId, requestOptions) {
    if (!validId(threadId)) throw Error('Enter a Codex thread ID.');
    const result = await this.codex.request('thread/read', { threadId, includeTurns: false }, requestOptions);
    if (result.thread?.id !== threadId) throw Error('Codex did not return the requested thread.');
    return result.thread;
  }

  async legacy(ticket, args) {
    const session = this.store.get(ticket.owner);
    if (!session.enabled) throw Error('Enable AgyDex before managing a Codex thread.');
    if (args.action === 'clear') {
      this.change(ticket.owner, state => {
        delete state.binding;
        state.bindingRevision = (state.bindingRevision ?? 0) + 1;
      });
      return { status: 'cleared' };
    }
    this.assertRunAllowed(this.effectiveConfig(session).balance, 'legacy');
    if (session.intent !== 'delegate') throw Error('Use /ad and request to continue the existing task.');
    const { cwd, config, effective } = await this.resolveScope(ticket, session);
    this.ensureSame(ticket, session, cwd, effective);
    const requestOptions = { beforeSend: () => this.ensureSame(ticket, session, cwd, effective) };
    const id = args.threadId;
    const projectId = config.projectId || null;
    const projectRoots = config.roots;
    if (!id) {
      const query = projectId
        ? { projectId, limit: 20, sourceKinds: ['appServer', 'vscode', 'unknown', 'cli', 'exec'] }
        : { cwd, limit: 20, sourceKinds: ['appServer', 'vscode', 'unknown', 'cli', 'exec'] };
      const page = await this.codex.request('thread/list', query, requestOptions);
      this.ensureSame(ticket, session, cwd, effective);
      const choices = (page.data ?? []).filter(thread => {
        try {
          if (!validId(thread.id)) return false;
          if (projectId && thread.projectId === projectId) return true;
          return [cwd, ...projectRoots].some(root => key(root) === key(canonical(thread.cwd, { allowRoot: Boolean(projectId) })));
        } catch { return false; }
      });
      if (!choices.length) return { status: 'no_candidates', workspace: cwd, projectId, instruction: 'Use the original Codex thread ID if you have it.' };
      return {
        status: 'needs_selection', workspace: cwd, projectId,
        candidates: choices.map(thread => ({ id: thread.id, name: thread.name || 'Codex 会话', cwd: thread.cwd })),
      };
    }
    const thread = await this.readThread(id, requestOptions);
    checkThread(thread, cwd, projectId, projectRoots);
    this.ensureSame(ticket, session, cwd, effective);
    this.change(ticket.owner, state => {
      state.binding = { ...(state.binding?.threadId === id ? state.binding : {}), cwd, threadId: id };
      if (state.staleThreads?.includes(id)) {
        state.binding.staleAfterNative = true;
        state.binding.nativeRevision = state.nativeRevision ?? state.binding.nativeRevision ?? 1;
      }
      timeline(state, 'Antigravity', '已绑定旧 Codex 线程 ' + id + '。后续按核实的检查点继续。', this.now(),
        { kind: 'legacy', model: config.model, effort: config.effort, threadId: id });
    });
    return { status: 'bound', workspace: cwd, threadId: id, name: thread.name };
  }

  async task(ticket, args) {
    const session = this.store.get(ticket.owner);
    if (!session.enabled) throw Error('Enable AgyDex before starting a task.');
    if (session.schedule?.status === 'running') throw Error('The current schedule round owns this conversation.');
    const mode = args.mode ?? 'execute';
    if (!['plan', 'execute', 'inspect', 'review'].includes(mode)) throw Error('Unknown task mode.');
    this.assertRunAllowed(this.effectiveConfig(session).balance, mode);
    const { cwd, config, effective } = await this.resolveScope(ticket, session);
    const { roots, projectId, projectName, model, effort } = config;
    const images = localImages(args.imagePaths, roots);
    if (mode === 'review' && (args.usePlan || images.length)) throw Error('Use a review target or review instructions.');
    const prompt = mode === 'review' && !args.prompt ? 'Review uncommitted changes.' : args.usePlan ? session.plan?.text : args.prompt;
    if (args.usePlan && (!session.plan || !sameScope(session.plan, config))) throw Error('There is no saved plan for this project and workspace roots.');
    requiredText(prompt, 'task or plan');
    const write = mode === 'execute';
    const binding = ['plan', 'review'].includes(mode) || !session.binding || key(session.binding.cwd) !== key(cwd) ? undefined : session.binding;
    const options = {
      cwd, prompt, mode, write, threadId: binding?.threadId, images,
      requestedModel: model || undefined, requestedEffort: effort || undefined,
      reviewTarget: mode === 'review' ? args.prompt ? { type: 'custom', instructions: prompt } : { type: 'uncommittedChanges' } : undefined,
      projectId: projectId || undefined, roots,
    };
    this.ensureSame(ticket, session, cwd, effective);
    if (ticket.hostApproved === true || (write && (args.majorAction === true || args.confirmToken !== undefined || isMajorAction(prompt)))) {
      const scopeLabel = projectName ? '项目：' + projectName + '（' + cwd + '）' : '工作区：' + cwd;
      const summary = '按以下范围委派 Codex 执行\n' + scopeLabel + '\n' +
        [model || 'Codex 默认模型', effort || '默认推理强度'].join(' · ') +
        (roots.length > 1 ? '\n项目根目录：\n' + roots.join('\n') : '') +
        (binding ? '\n原线程：' + binding.threadId : '') + (images.length ? '\n图片：\n' + images.join('\n') : '') +
        '\n\n' + prompt;
      const confirmation = this.requireConfirmation(ticket, 'task', args, session, summary);
      if (confirmation) return confirmation;
    }
    return this.start(session, options);
  }

  ensureSame(ticket, previous, cwd, effective = this.effectiveConfig(previous)) {
    const current = this.store.get(ticket.owner);
    const currentConfig = this.effectiveConfig(current);
    if (!current.enabled || current.generation !== previous.generation || current.bindingRevision !== previous.bindingRevision ||
        key(selected(ticket, { config: currentConfig }, this.codexProjects)) !== key(cwd) ||
        digest(currentConfig) !== digest(effective) ||
        digest(current.config) !== digest(previous.config) || digest(current.binding ?? null) !== digest(previous.binding ?? null) ||
        digest(current.plan ?? null) !== digest(previous.plan ?? null) || current.intent !== previous.intent) {
      throw Error('The task settings changed while awaiting confirmation.');
    }
  }

  sessionActive(run, session = this.store.get(run.owner)) {
    return !run.cancelled && session.interruptRunId !== run.id && session.enabled && session.generation === run.generation &&
      (!run.scheduleId || (session.schedule?.id === run.scheduleId && session.schedule.status === 'running'));
  }

  live(run) {
    const session = this.store.get(run.owner);
    return this.sessionActive(run, session) && isRunAllowed(this.effectiveConfig(session).balance, run.mode);
  }

  isDraining(run, session = this.store.get(run.owner)) {
    return Boolean(run.submitted && !isTerminal(run.status) && this.sessionActive(run, session) &&
      !isRunAllowed(this.effectiveConfig(session).balance, run.mode));
  }

  runSnapshot(run, args) {
    const session = this.store.get(run.owner);
    const profile = this.isDraining(run, session) ? balanceProfile(this.effectiveConfig(session).balance) : null;
    const drainKey = profile?.level ?? 0;
    if (!isTerminal(run.status) && drainKey !== (run.lastDrainKey ?? 0)) {
      run.lastDrainKey = drainKey;
      run.revision = (run.revision ?? 0) + 1;
    }
    const snapshot = this.turns.snapshot(run, args);
    if (!profile || snapshot.unchanged) return snapshot;
    return { ...snapshot,
      draining: true, effectiveGear: profile.level, effectiveGearName: profile.name,
      changedFiles: [...(run.changedFiles ?? [])] };
  }

  record(run) {
    const { id, owner, cwd, status, threadId, turnId, write, generation, mode, submitted, scheduleId,
      baselineTurnId, inputDigest, reviewFallback, contextSyncSent, contextSyncRevision,
      workerPid, nativePlan, error, model, effort, bindingRevision, phase, changedFilesCount, usage } = run;
    return { id, owner, cwd, roots: run.roots, status, threadId, turnId, write, generation, mode, submitted, scheduleId,
      baselineTurnId, inputDigest, reviewFallback, contextSyncSent, contextSyncRevision,
      workerPid, nativePlan, error, model, effort, bindingRevision, phase, changedFilesCount, usage, pid: process.pid };
  }

  async start(session, options) {
    const config = options.scheduleId ? session.config : this.effectiveConfig(session);
    this.assertRunAllowed(this.effectiveConfig(this.store.get(session.id)).balance, options.mode);
    const saved = this.store.active().find(entry => entry.owner === session.id);
    const previous = this.current.get(session.id);
    if (saved && (!previous || previous.status === 'unverified')) {
      await this.reconcile(saved, previous?.id === saved.id ? previous : undefined);
      this.assertRunAllowed(this.effectiveConfig(this.store.get(session.id)).balance, options.mode);
    }
    const run = {
      id: randomUUID(), owner: session.id, generation: session.generation, status: 'starting', startedAt: this.now(),
      bindingRevision: session.bindingRevision,
      requestedModel: config.model || undefined, requestedEffort: config.effort || undefined, ...options,
    };
    this.store.reserve(this.record(run), session.generation);
    this.current.set(run.owner, run);
    const assertLive = () => {
      if (!this.live(run)) throw Error('Delegation stopped before submitting the Codex turn.');
      if (!run.scheduleId && this.store.get(run.owner).bindingRevision !== run.bindingRevision) {
        throw Error('Codex scope changed before the turn started.');
      }
    };
    const threadGuard = { beforeSend: assertLive };
    try {
      await this.refreshRoute(run.id);
      assertLive();
      await this.codex.verifyWorkspace();
      const autoFallback = this.codex.endpointMode === 'official_fallback' && !run.requestedModel;
      if (autoFallback || run.requestedModel || run.requestedEffort) {
        const model = this.resolveModel(await this.catalog(!autoFallback), run.requestedModel, run.requestedEffort);
        if (!run.requestedModel && (run.requestedEffort || model !== this.nativeModel)) run.requestedModel = model;
      }
      const options = await threadOptions(this.codex, run);
      const originalThreadId = run.threadId;
      assertLive();
      if (originalThreadId) checkThread(await this.readThread(originalThreadId, threadGuard), run.cwd, run.projectId, run.roots);
      // A subscribed thread can retain its earlier MCP tools even when the resume config changes.
      if (originalThreadId) await this.codex.request('thread/unsubscribe', { threadId: originalThreadId }, threadGuard);

      const response = run.threadId
        ? await this.codex.request('thread/resume', { threadId: run.threadId, excludeTurns: true, ...options }, threadGuard)
        : await this.codex.request('thread/start', {
          ...options, ...(run.projectId ? { projectId: run.projectId } : {}),
        }, threadGuard);
      await checkReadyThread(this.codex, response, run, options);
      run.threadId = response.thread?.id;
      if (!validId(run.threadId) || (originalThreadId && run.threadId !== originalThreadId)) {
        throw Error('Codex did not return the requested thread ID.');
      }
      run.model = run.requestedModel || response.model;
      run.effort = run.requestedEffort || response.reasoningEffort || null;

      let collaborationMode;
      if (run.mode === 'plan') {
        const modes = (await this.codex.request('collaborationMode/list', {})).data ?? [];
        const native = modes.find(mode => mode.mode === 'plan');
        run.nativePlan = Boolean(native);
        if (!native) throw Error('This Codex App Server does not offer native Plan.');
        run.model = run.requestedModel || (!autoFallback ? native.model : this.nativeModel) || run.model;
        run.effort = run.requestedEffort || native.reasoning_effort || run.effort;
        collaborationMode = {
          mode: 'plan', settings: { model: run.model, reasoning_effort: run.effort, developer_instructions: null },
        };
      }
      run.baselineTurnId = originalThreadId
        ? (await this.recentTurns(run.threadId, 1))[0]?.id ?? null : null;

      this.change(run.owner, state => {
        if (!state.enabled || state.generation !== run.generation || run.cancelled) throw Error('Delegation stopped before starting Codex.');
        this.assertRunAllowed(this.effectiveConfig(state).balance, run.mode);
        if (!run.scheduleId && state.bindingRevision !== run.bindingRevision) throw Error('Codex scope changed before the turn started.');
        if (run.scheduleId) {
          if (state.schedule?.id !== run.scheduleId || state.schedule.status !== 'running' || run.cancelled) {
            throw Error('The schedule stopped before starting Codex.');
          }
          state.schedule.threadId = run.threadId;
        } else if (!['plan', 'review'].includes(run.mode) && state.bindingRevision === run.bindingRevision) {
          state.binding = { ...(state.binding?.threadId === run.threadId ? state.binding : {}),
            cwd: run.cwd, threadId: run.threadId };
        }
        timeline(state, 'Antigravity', run.prompt, this.now(), timelineRun(run));
      });
      this.turns.attach(run);
      let input = [{ type: 'text', text: (run.mode === 'plan'
        ? 'Develop a decision-complete read-only plan. Do not implement it.\n\n' : '') + run.prompt },
        ...(run.images ?? []).map(file => ({ type: 'localImage', path: file }))];
      const requestOptions = {
        timeout: 15_000,
        // Admit the turn after connecting, when the RPC is ready to send.
        beforeSend: () => this.store.transaction(() => {
          assertLive();
          const binding = !run.scheduleId && this.store.get(run.owner).binding;
          if (originalThreadId && binding?.threadId === originalThreadId && binding.staleAfterNative === true &&
              run.mode !== 'review' && run.mode !== 'plan') {
            run.contextSyncSent = true;
            run.contextSyncRevision = binding.nativeRevision;
            input[0].text = contextSyncNotice + run.prompt;
          }
          run.inputDigest = digest(input);
          run.workerPid = this.codex.workerPid;
          run.submitted = true;
          this.store.update(this.record(run));
        }),
        onLateResult: reply => {
          if (run.finished) return;
          try { this.turns.acknowledge(run, reply.turn); } catch { return; }
          if (!this.sessionActive(run)) this.interrupt(run).catch(() => {});
        },
      };
      const startTurn = sandboxPolicy => this.codex.request('turn/start', {
        threadId: run.threadId, cwd: run.cwd, model: run.requestedModel, effort: run.requestedEffort,
        ...(options.approvalPolicy !== undefined ? { approvalPolicy: options.approvalPolicy } : {}),
        ...(options.permissions ? { permissions: options.permissions } : {}),
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
        collaborationMode, clientUserMessageId: run.id, input,
        outputSchema: run.outputSchema,
      }, requestOptions);
      let reply;
      if (run.reviewTarget) {
        try {
          reply = await this.codex.request('review/start', {
            threadId: run.threadId, target: run.reviewTarget, delivery: 'inline',
          }, requestOptions);
        } catch (error) {
          if (run.turnId || error.uncertain || !reviewUnavailable(error)) throw error;
          run.submitted = false;
          assertLive();
          const audit = run.reviewTarget.type === 'uncommittedChanges'
            ? 'Inspect uncommitted Git changes first (for example with git status and git diff) and audit only those changes for concrete correctness issues. ' +
              'If this is a Git repository with no uncommitted changes, report that clearly. If this directory is not a Git repository, audit the workspace for concrete correctness issues.'
            : run.prompt;
          run.reviewTarget = undefined;
          run.reviewFallback = true;
          input = [{ type: 'text', text: 'Perform an independent read-only audit in this workspace. ' +
            'Inspect relevant files and available change evidence without editing files or running commands that write to disk. ' +
            'Report prioritized findings with file locations and evidence.\n\n' + audit }];
          this.store.update(this.record(run));
          reply = await startTurn({ type: 'readOnly' });
        }
      } else {
        reply = await startTurn();
      }
      this.turns.acknowledge(run, reply.turn);
      if (!this.sessionActive(run)) await this.interrupt(run);
      return this.runSnapshot(run);
    } catch (error) {
      if (!isTerminal(run.status)) {
        if (!run.submitted || !error.uncertain || !run.turnId) {
          const active = run.submitted ? this.sessionActive(run) : this.live(run);
          run.status = run.submitted && error.uncertain ? 'unverified' : active ? 'failed' : 'interrupted';
          run.error = error.message;
        }
        this.changed(run);
      }
      if (!run.submitted) return { id: run.id, status: run.status, error: run.error };
      return this.runSnapshot(run);
    }
  }

  changed(run) {
    this.turns.updatePhase(run);
    run.revision = (run.revision ?? 0) + 1;
    if (isTerminal(run.status)) {
      this.turns.retainTerminal(run);
      if (run.finished) {
        if (run.usage) this.change(run.owner, state => {
          if (state.last?.id === run.id) state.last.usage = run.usage;
          const entry = state.timeline.find(item => item.source === 'Codex' && item.runId === run.id);
          if (entry) entry.usage = run.usage;
        });
        return;
      }
      run.finished = true;
      this.store.finish(run, this.turns.snapshot(run), state => {
        if (run.status === 'completed' && run.contextSyncSent && state.binding?.threadId === run.threadId &&
            state.binding.nativeRevision === run.contextSyncRevision) {
          delete state.binding.staleAfterNative;
          if (state.staleThreads) state.staleThreads = state.staleThreads.filter(id => id !== run.threadId);
        }
        if (run.status === 'completed' && run.mode === 'plan' &&
            state.generation === run.generation && state.bindingRevision === run.bindingRevision) {
          const text = run.plan;
          if (text) state.plan = { text, cwd: run.cwd, projectId: run.projectId ?? null,
            roots: run.roots ?? [run.cwd], threadId: run.threadId };
        }
        timeline(state, 'Codex', run.plan || run.final || run.error || run.stopReason || run.status, this.now(),
          { ...timelineRun(run), status: run.status, usage: run.usage });
      });
    } else {
      this.store.update(this.record(run));
    }
  }

  async poll(ticket, args) {
    const run = this.current.get(ticket.owner);
    if (run && run.id === args.runId && run.status !== 'unverified') {
      await this.turns.wait(run, Math.min(20, Math.max(0, Number(args.waitSeconds) || 0)));
      return this.runSnapshot(run, args);
    }
    const saved = this.store.active().find(entry => entry.id === args.runId && entry.owner === ticket.owner);
    const last = this.store.get(ticket.owner).last;
    if (!saved && last?.id === args.runId) {
      return !args.includeDiff && args.sinceRevision !== undefined && last.revision === args.sinceRevision
        ? { id: last.id, status: last.status, revision: last.revision, unchanged: true } : last;
    }
    if (!saved) throw Error('Unknown AgyDex task in this conversation.');
    return this.reconcile(saved, run?.id === saved.id ? run : undefined, args);
  }

  async recentTurns(threadId, limit) {
    try {
      const { data } = await this.codex.request('thread/turns/list', { threadId, limit, sortDirection: 'desc', itemsView: 'full' });
      if (Array.isArray(data)) return data;
    } catch (error) {
      if (error.uncertain) throw error;
    }
    const { thread } = await this.codex.request('thread/read', { threadId, includeTurns: true });
    if (!Array.isArray(thread?.turns)) throw Error('Codex did not return thread history.');
    return thread.turns.slice(-limit).reverse();
  }

  async reconcile(run, current, args) {
    if (!current && run.pid !== process.pid) {
      try {
        process.kill(run.pid, 0);
        return { id: run.id, status: 'unverified', threadId: run.threadId, liveOwner: true, error: 'The original AgyDex bridge still owns this run.' };
      } catch (error) {
        if (error.code !== 'ESRCH') return { id: run.id, status: 'unverified', liveOwner: true };
      }
    }
    if (!run.submitted) {
      const summary = { id: run.id, status: 'interrupted' };
      this.store.finish(run, summary);
      return summary;
    }
    if (run.threadId) {
      try {
        const thread = await this.readThread(run.threadId);
        const turns = await this.recentTurns(run.threadId, 20);
        if (current?.finished) return this.turns.snapshot(current);
        const baseline = run.baselineTurnId === null ? turns.length : turns.findIndex(turn => turn.id === run.baselineTurnId);
        const matches = run.turnId ? turns.filter(turn => turn.id === run.turnId) : baseline < 0 ? [] :
          turns.slice(0, baseline).filter(turn => turn.items?.some(item => {
            if (run.mode === 'review' && !run.reviewFallback) {
              return item.type === 'enteredReviewMode' || item.type === 'exitedReviewMode';
            }
            if (item.type !== 'userMessage' || !Array.isArray(item.content)) return false;
            const shape = item.content.map(value => value.type === 'text' ? { type: 'text', text: value.text } :
              value.type === 'localImage' ? { type: 'localImage', path: value.path } : { type: value.type });
            return item.id === run.id || digest(shape) === run.inputDigest;
          }));
        const recent = matches.length === 1 ? matches[0] : undefined;
        if (statusOf(thread) !== 'active' && recent && isTerminal(recent.status)) {
          const recovered = current ?? { ...run, evidence: [], pending: new Map() };
          recovered.turnId = recent.id;
          recovered.status = recent.status;
          recovered.error = recent.error?.message;
          for (const item of recent.items ?? []) this.turns.capture(recovered, item, true);
          this.changed(recovered);
          return this.turns.snapshot(recovered);
        }
        if (statusOf(thread) !== 'active' && baseline === 0 && !run.turnId && processStopped(run.workerPid)) {
          const summary = { id: run.id, threadId: run.threadId, status: 'interrupted',
            error: 'The original Codex worker exited and its thread has no newly submitted turn.' };
          if (current) {
            Object.assign(current, summary);
            this.changed(current);
          } else {
            this.store.finish(run, summary);
          }
          return summary;
        }
        if (current && recent?.status === 'inProgress' && run.workerPid && this.codex.workerPid === run.workerPid) {
          this.turns.acknowledge(current, recent);
          if (!this.sessionActive(current)) await this.interrupt(current);
          return this.runSnapshot(current);
        }
      } catch {
        // Retain the workspace lock while Codex cannot prove the terminal state.
      }
    }
    const unresolved = { id: run.id, threadId: run.threadId, status: 'unverified',
      error: 'Codex has not proved this turn finished. Overlapping work remains locked.' };
    if (!current && !this.isDraining(run)) return unresolved;
    const snapshot = this.runSnapshot(current ?? run, args);
    if (snapshot.unchanged) return snapshot;
    return { ...snapshot, ...unresolved };
  }

  async steer(ticket, args) {
    const session = this.store.get(ticket.owner);
    const assertAllowed = () => this.assertRunAllowed(this.effectiveConfig(this.store.get(ticket.owner)).balance, 'steer');
    assertAllowed();
    const run = this.current.get(ticket.owner);
    if (!run || run.id !== args.runId || !this.live(run) ||
        run.status !== 'running' || !run.turnId || run.scheduleId) {
      throw Error('Steering requires a running Codex turn in this conversation.');
    }
    const text = requiredText(args.prompt, 'follow-up');
    const turnId = run.turnId;
    if (ticket.hostApproved === true || args.majorAction === true || args.confirmToken !== undefined || isMajorAction(text)) {
      const confirmation = this.requireConfirmation(ticket, 'steer', args, session,
        '补充给当前 Codex 回合\n工作区：' + run.cwd + '\n\n' + text);
      if (confirmation) return confirmation;
    }
    await this.codex.request('turn/steer', { threadId: run.threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] }, {
      beforeSend: () => {
        assertAllowed();
        if (!this.live(run) || run.status !== 'running' || run.turnId !== turnId) throw Error('This Codex turn is no longer steerable.');
      },
    });
    this.change(run.owner, state => timeline(state, 'Antigravity', text, this.now(), { ...timelineRun(run), kind: 'steer' }));
    return { id: run.id, turnId, status: 'steered' };
  }

  async interact(ticket, args) {
    const run = this.current.get(ticket.owner);
    const session = this.store.get(ticket.owner);
    if (!run || run.id !== args.runId || !this.sessionActive(run, session) || isTerminal(run.status)) throw Error('This request no longer belongs to an active task.');
    const request = [...(run.pending?.values() ?? [])].find(value =>
      args.requestId === undefined || String(value.id) === args.requestId);
    if (!request) return this.runSnapshot(run);
    const policy = scopedReply(run, request);
    if (!policy && request.method !== 'mcpServer/elicitation/request' &&
        args.decision === undefined && args.answers === undefined) {
      const related = run.items.get(request.params.itemId);
      return { status: 'needs_user_input', runId: run.id, requestId: String(request.id), kind: request.method,
        ...describeRequest(request, related, run.cwd),
        ...(this.isDraining(run, session) ? { draining: true, effectiveGear: balanceProfile(this.effectiveConfig(session).balance).level } : {}) };
    }
    this.codex.reply(request.id, policy ?? answerRequest(request, args));
    run.pending.delete(request.id);
    if (!run.pending.size) {
      run.status = 'running';
      run.lastProgressAt = this.now();
    }
    this.changed(run);
    return { ...this.runSnapshot(run), submitted: true };
  }

  interrupt(run) {
    run.cancelled = true;
    if (run.interrupting) return run.interrupting;
    if (!run.turnId || isTerminal(run.status) || run.interruptSent ||
        (run.status === 'unverified' && (!run.workerPid || this.codex.workerPid !== run.workerPid))) return;
    run.interruptSent = true;
    run.interrupting = this.finishInterrupt(run).finally(() => { run.interrupting = undefined; });
    return run.interrupting;
  }

  async finishInterrupt(run) {
    try {
      await this.codex.request('turn/interrupt', { threadId: run.threadId, turnId: run.turnId }, { timeout: 8_000 });
      await this.turns.wait(run, 5, { terminalOnly: true });
      if (!isTerminal(run.status)) {
        run.status = 'unverified';
        this.changed(run);
      }
    } catch (error) {
      if (isTerminal(run.status)) return;
      run.status = 'unverified';
      run.error = error.message;
      this.changed(run);
    }
  }

  async exit(ticket) {
    if (ticket.command !== 'ad-exit') throw Error('Use /ad-exit in the current conversation.');
    return this.disable(ticket.owner);
  }

  async stopRun(saved) {
    const current = this.current.get(saved.owner);
    const run = current?.id === saved.id ? current : undefined;
    if (!run) {
      this.store.requestInterrupt(saved);
      // A second controller can share this process with the owner.
      if (saved.pid === process.pid) return;
    }
    if (run && !isTerminal(run.status)) await this.interrupt(run);
    const remaining = this.store.active().find(entry => entry.id === saved.id);
    if (remaining && (!run || run.status === 'unverified')) await this.reconcile(remaining, run);
  }

  async disable(owner) {
    const scheduleTaskId = this.change(owner, state => {
      const nativeTask = state.schedule?.nativeTask;
      state.generation += 1;
      state.enabled = false;
      state.intent = undefined;
      if (state.schedule) state.schedule.status = 'cancelled';
      return nativeTask || '';
    });
    let remaining = this.store.active().find(value => value.owner === owner);
    if (remaining) {
      let timer;
      try {
        await Promise.race([
          this.stopRun(remaining).catch(() => {}),
          new Promise(resolve => { timer = setTimeout(resolve, exitWait); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      remaining = this.store.active().find(value => value.owner === owner);
    }
    return { enabled: false, status: remaining ? 'stop_unverified' : 'exited', runId: remaining?.id,
      nativeTaskToCancel: scheduleTaskId || undefined, mode: 'native', nextAction: remaining ? lockedNextAction : nativeNextAction };
  }

  async stopRevoked() {
    for (const run of this.current.values()) {
      if (isTerminal(run.status)) continue;
      if (run.status === 'unverified' && run.workerPid && this.codex.workerPid === run.workerPid &&
          (run.cancelled || this.now() - run.startedAt >= 120_000) &&
          ![...this.current.values()].some(other => other !== run && !isTerminal(other.status))) {
        this.codex.close();
      }
      const oldestRequest = [...(run.pending?.values() ?? [])].find(request => !request.replied);
      const idle = run.status === 'running' && this.now() - (run.lastProgressAt ?? run.startedAt) >=
        (run.lastProgressAt === undefined ? initialResponseTimeout : activityTimeout);
      if (idle || this.now() - run.startedAt >= taskTimeout ||
          (oldestRequest && this.now() - oldestRequest.created >= formTimeout)) {
        run.stopReason = oldestRequest ? 'AgyDex reached the user-response timeout.' :
          idle ? 'AgyDex interrupted a Codex turn that stopped making progress.' : 'AgyDex reached the task timeout.';
        await this.interrupt(run);
      } else if (!(run.submitted ? this.sessionActive(run) : this.live(run))) {
        await this.interrupt(run);
      }
    }
  }
}

function reviewUnavailable(error) {
  const message = error.message || '';
  if ([401, 403, 429].includes(error.code) ||
      /authenticat|unauthori[sz]ed|forbidden|credential|sign[ -]?in|api[- _]?key|rate[- ]?limit|too many requests|quota|\bmodel\b/i.test(message)) return false;
  return error.code === -32601 ||
    /not (?:a |in a )?git|git repository.*(?:not found|required)|requires? (?:a )?git repository|review.*(?:unsupported|not supported)|method not found|no uncommitted|uncommitted.*(?:unsupported|not supported|unavailable)/i.test(message);
}

function processStopped(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function scopedReply(run, { method }) {
  if (run.write) return;
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    return { decision: 'decline' };
  }
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'abort' };
}
