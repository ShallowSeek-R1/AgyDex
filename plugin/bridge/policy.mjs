import { canonical, key } from './store.mjs';

export function workspaces(ticket, extra = []) {
  const candidates = [...(ticket.roots ?? []), ...extra];
  return [...new Map(candidates.flatMap(root => {
    try {
      const directory = canonical(root);
      return [[key(directory), directory]];
    } catch {
      return [];
    }
  })).values()];
}

export function mountedProjects(_ticket, catalog = []) {
  return catalog ?? [];
}

export function selected(ticket, session, fallbackProjects = []) {
  if (session.config.workspace) {
    return canonical(session.config.workspace, { allowRoot: Boolean(session.config.projectId) });
  }
  if (ticket.cwd) {
    try { return canonical(ticket.cwd); } catch { /* use the next available root */ }
  }
  const roots = workspaces(ticket);
  if (roots.length) return roots[0];
  if (Array.isArray(fallbackProjects) && fallbackProjects[0]?.roots?.[0]) return fallbackProjects[0].roots[0];
  throw Error('Select a Codex project using /ad-bar.');
}

export function checkThread(thread, cwd, projectId = null, projectRoots = []) {
  if (!thread?.id) throw Error('This Codex thread does not match the selected project.');
  if (thread.status?.type === 'active' || thread.status === 'active') throw Error('The previous Codex turn is still running.');
  if (projectId && thread.projectId && thread.projectId !== projectId) throw Error('This Codex thread does not match the selected project.');
  const allowed = new Set([cwd, ...(projectRoots ?? [])].flatMap(entry => {
    try { return [key(canonical(entry, { allowRoot: Boolean(projectId) }))]; } catch { return []; }
  }));
  let threadCwd;
  try { threadCwd = key(canonical(thread.cwd, { allowRoot: Boolean(projectId) })); } catch { threadCwd = ''; }
  if (!allowed.has(threadCwd)) throw Error('This Codex thread does not match the selected workspace.');
}

export async function projectCatalog(codex) {
  const entries = [];
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 10 && entries.length < 500; page++) {
    let result;
    try {
      result = await codex.request('project/list', { limit: 50, ...(cursor ? { cursor } : {}) });
    } catch {
      break;
    }
    if (Array.isArray(result?.data)) entries.push(...result.data.slice(0, 500 - entries.length));
    cursor = result?.nextCursor;
    if (!cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  const projects = new Map();
  for (const entry of entries) {
    if (!entry?.id || !entry?.name || projects.has(entry.id)) continue;
    const roots = [...new Map((entry.roots ?? []).flatMap(root => {
      try {
        const directory = canonical(typeof root === 'string' ? root : root?.path, { allowRoot: true });
        return [[key(directory), directory]];
      } catch {
        return [];
      }
    })).values()];
    if (roots.length) projects.set(entry.id, { id: entry.id, name: entry.name, roots });
  }
  return [...projects.values()];
}

export async function modelCatalog(codex) {
  const models = [];
  const cursors = new Set();
  let cursor;
  do {
    const result = await codex.request('model/list', { limit: 50, includeHidden: false, cursor });
    models.push(...(result?.data ?? []).filter(model => !model.hidden && model.model).map(model => ({
      id: model.model, label: model.displayName || model.model, default: model.isDefault === true,
      defaultEffort: model.defaultReasoningEffort ?? null,
      efforts: (model.supportedReasoningEfforts ?? []).map(entry => entry.reasoningEffort).filter(Boolean),
    })));
    cursor = result.nextCursor || undefined;
    if (!cursor || cursors.has(cursor) || cursors.size >= 4 || models.length >= 250) break;
    cursors.add(cursor);
  } while (true);
  return models;
}

export function validateModel(models, model, effort) {
  const entry = models.find(candidate => candidate.id === model);
  if (model && !entry) throw Error('That Codex model is unavailable. Choose an available model in /ad-bar.');
  if (effort && !entry?.efforts.includes(effort)) throw Error('The selected model does not offer this reasoning strength.');
}

export async function threadOptions(codex, run) {
  const { config } = await codex.request('config/read', { cwd: run.cwd, includeLayers: false });
  const options = {
    cwd: run.cwd,
    ...(run.requestedModel ? { model: run.requestedModel } : {}),
    ...(Array.isArray(run.roots) && run.roots.length > 0 ? { runtimeWorkspaceRoots: run.roots } : {}),
    ...(run.reviewTarget && run.requestedModel ? { config: { review_model: run.requestedModel } } : {}),
  };
  if (!run.write) {
    const disabled = entries => Object.fromEntries(Object.keys(entries ?? {}).map(name => [name, { enabled: false }]));
    return {
      ...options, sandbox: 'read-only', approvalPolicy: 'never',
      config: { ...options.config, mcp_servers: disabled(config?.mcp_servers), plugins: disabled(config?.plugins),
        features: { apps: false } },
    };
  }

  const permissions = config?.sandbox_mode == null ? config?.default_permissions : undefined;
  const sandbox = permissions ? undefined : config?.sandbox_mode ?? 'workspace-write';
  if (process.platform === 'win32' && sandbox !== 'danger-full-access' && permissions !== ':read-only') {
    const readiness = await codex.request('windowsSandbox/readiness', {});
    if (readiness?.status !== 'ready') throw Error('The native Codex Windows sandbox is not ready.');
  }
  return {
    ...options,
    approvalPolicy: config?.approval_policy ?? 'on-request',
    ...(permissions ? { permissions } : { sandbox }),
  };
}

export async function checkReadyThread(_codex, response, run) {
  const cwd = response.cwd ?? response.thread?.cwd;
  const allowRoot = Boolean(run.projectId);
  if (typeof cwd !== 'string' || key(canonical(cwd, { allowRoot })) !== key(canonical(run.cwd, { allowRoot }))) {
    throw Error('Codex resolved an unexpected workspace.');
  }
  if (!run.write && response.sandbox?.type !== 'readOnly') {
    throw Error('Codex did not establish a read-only sandbox.');
  }
  if (!run.write && response.approvalPolicy !== 'never') {
    throw Error('The Codex policy could not prevent planning-time permission elevation.');
  }
  return response.sandbox;
}
