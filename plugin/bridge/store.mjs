import { chmodSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { normalizeBalance } from './balance.mjs';

export const runtime = path.join(homedir(), '.gemini', 'agydex-runtime');
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const validId = value => typeof value === 'string' && /^[\w-]{1,120}$/.test(value);
export const hostApprovalTtl = 15 * 60_000;

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeDefaults(config = {}) {
  const workspace = cleanString(config.workspace);
  const projectId = cleanString(config.projectId);
  const roots = Array.isArray(config.roots) ? [...new Set(config.roots.filter(root =>
    typeof root === 'string' && path.isAbsolute(root)))] : [];
  return {
    projectId, projectName: projectId ? cleanString(config.projectName) : null, workspace,
    roots: projectId && roots.length ? roots : workspace ? [workspace] : [],
    model: cleanString(config.model), effort: cleanString(config.effort), balance: normalizeBalance(config.balance),
  };
}

export function mergeConfig(defaults, config = {}) {
  const scope = config.workspace || config.projectId ? config : defaults;
  const overridesModel = config.model && config.model !== defaults.model;
  return {
    projectId: scope.projectId, projectName: scope.projectName, workspace: scope.workspace, roots: scope.roots,
    model: config.model || defaults.model,
    effort: config.effort === '' ? null : config.effort ?? (overridesModel ? null : defaults.effort),
    balance: normalizeBalance(config.balance ?? defaults.balance),
  };
}

export function markBindingStale(session) {
  if (!session.binding) return false;
  const { threadId } = session.binding;
  session.staleThreads = [...new Set([threadId, ...(session.staleThreads ?? [])])].slice(0, 20);
  session.binding.staleAfterNative = true;
  // A draining sync turn must not clear a newer native interval, even across rebinding.
  session.nativeRevision = Math.max(session.nativeRevision ?? 0, session.binding.nativeRevision ?? 0) + 1;
  session.binding.nativeRevision = session.nativeRevision;
  return true;
}

export function scopeKey({ workspace, cwd, projectId, roots }) {
  const directory = workspace || cwd;
  const paths = roots?.length ? roots : directory ? [directory] : [];
  return {
    cwd: directory ? key(path.normalize(directory)) : null,
    projectId: projectId || null,
    roots: [...new Set(paths.map(root => key(path.normalize(root))))].sort(),
  };
}

const approvalFields = {
  task: ['mode', 'prompt', 'usePlan', 'imagePaths', 'majorAction', 'confirmToken'],
  steer: ['runId', 'prompt', 'majorAction', 'confirmToken'],
  schedule: ['action', 'goal', 'intervalSeconds', 'maxRounds', 'criteria', 'scope', 'write'],
};

export function approvalDigest(name, args, session, defaults) {
  const { model, effort, ...scope } = mergeConfig(defaults, session.config);
  return digest({
    name,
    args: Object.fromEntries(approvalFields[name].map(field => [field, args[field]])),
    owner: session.id, generation: session.generation ?? 0, bindingRevision: session.bindingRevision ?? 0,
    scope: scopeKey(scope), model: model ?? null, effort: effort ?? null,
    binding: name === 'task' ? session.binding ?? null : undefined,
    plan: name === 'task' && args.usePlan ? session.plan ?? null : undefined,
  });
}

export function canonical(value, { allowRoot = false } = {}) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('Select an absolute workspace path.');
  const real = realpathSync.native(value);
  if (!statSync(real).isDirectory() || (!allowRoot && (real === path.parse(real).root || key(real) === key(homedir())))) {
    throw Error('Select an existing project directory.');
  }
  return real;
}

export function key(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

export function inside(root, candidate) {
  const relative = path.relative(key(root), key(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function openDb(folder, name) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  privateMode(folder, 0o700);
  const file = path.join(folder, name);
  const db = new DatabaseSync(file);
  privateMode(file, 0o600);
  db.exec('PRAGMA busy_timeout = 2500; PRAGMA journal_mode = WAL');
  return db;
}

function privateMode(file, mode) {
  if (process.platform === 'win32') return;
  try { chmodSync(file, mode); } catch { /* The file can be absent or managed by the host. */ }
}

function protectSidecars(folder, name) {
  for (const suffix of ['-wal', '-shm']) privateMode(path.join(folder, name + suffix), 0o600);
}

export function openTickets(folder = runtime) {
  const db = openDb(folder, 'host.sqlite');
  db.exec('CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, expires INTEGER, payload TEXT)');
  protectSidecars(folder, 'host.sqlite');
  return {
    issue(payload, ttl = 90_000) {
      const id = randomUUID();
      const now = Date.now();
      db.prepare('DELETE FROM tickets WHERE expires <= ?').run(now);
      db.prepare('INSERT INTO tickets VALUES (?, ?, ?)').run(id, now + ttl, JSON.stringify(payload));
      return id;
    },
    consume(id) {
      if (!validId(id)) throw Error('AgyDex requires the Antigravity conversation hook.');
      const row = db.prepare('DELETE FROM tickets WHERE id = ? AND expires > ? RETURNING payload').get(id, Date.now());
      if (!row) throw Error('The Antigravity session ticket is invalid or expired.');
      return JSON.parse(row.payload);
    },
    close: () => db.close(),
  };
}

export class Store {
  constructor(folder, { readOnly = false } = {}) {
    if (readOnly) {
      this.db = new DatabaseSync(path.join(folder, 'sessions.sqlite'), { readOnly: true });
      return;
    }
    this.db = openDb(folder, 'sessions.sqlite');
    this.db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, payload TEXT);' +
      'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, workspace TEXT, owner TEXT, payload TEXT);' +
      'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);');
    protectSidecars(folder, 'sessions.sqlite');
  }

  close() {
    this.db.close();
  }

  getDefaults() {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('default_config');
    return normalizeDefaults(row ? JSON.parse(row.value) : undefined);
  }

  setDefaults(config) {
    const defaults = normalizeDefaults(config);
    this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('default_config', JSON.stringify(defaults));
    return defaults;
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get(id) {
    const row = this.db.prepare('SELECT payload FROM sessions WHERE id = ?').get(id);
    if (!row) return { id, enabled: false, generation: 0, config: {}, timeline: [] };
    const session = JSON.parse(row.payload);
    delete session.pendingConfirm;
    return session;
  }

  put(session) {
    this.db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?)').run(session.id, JSON.stringify(session));
  }

  boundSessions() {
    return this.db.prepare("SELECT payload FROM sessions WHERE json_type(payload, '$.binding') = 'object'")
      .all().map(row => JSON.parse(row.payload));
  }

  active() {
    return this.db.prepare('SELECT payload FROM runs').all().map(row => JSON.parse(row.payload));
  }

  requestInterrupt(run) {
    this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM runs WHERE id = ? AND owner = ?').get(run.id, run.owner)) return;
      const session = this.get(run.owner);
      session.interruptRunId = run.id;
      this.put(session);
    });
  }

  reserve(run, expectedGeneration) {
    this.transaction(() => {
      const session = this.get(run.owner);
      if (!session.enabled || session.generation !== expectedGeneration) throw Error('Delegation ended or changed.');
      if (run.scheduleId) {
        if (session.schedule?.id !== run.scheduleId || session.schedule.status !== 'running' || session.schedule.runId) {
          throw Error('The schedule round is no longer available.');
        }
        session.schedule.runId = run.id;
        this.put(session);
      } else if (session.schedule?.status === 'running') {
        throw Error('The current schedule round owns this conversation.');
      }
      if (this.active().some(other => other.owner === run.owner || (run.threadId && other.threadId === run.threadId) ||
        (run.write && other.write && (run.roots ?? [run.cwd]).some(root =>
          (other.roots ?? [other.cwd]).some(current => inside(root, current) || inside(current, root)))))) {
        throw Error('An AgyDex task already owns this conversation or workspace.');
      }
      this.update(run);
    });
  }

  update(run) {
    this.db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?)').run(run.id, key(run.cwd), run.owner, JSON.stringify(run));
  }

  finish(run, summary, updateSession = () => {}) {
    this.transaction(() => {
      const removed = this.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
      if (!removed.changes) return;
      const session = this.get(run.owner);
      if (session.interruptRunId === run.id) delete session.interruptRunId;
      session.last = { ...summary, id: run.id, threadId: run.threadId };
      if (run.scheduleId && session.schedule?.id === run.scheduleId && session.schedule.runId === run.id &&
          session.schedule.status === 'running') {
        session.schedule.result = { status: summary.status, message: summary.message };
      }
      updateSession(session);
      this.put(session);
    });
  }
}

export function stateFolder() {
  return process.env.PLUGIN_DATA || path.join(runtime, 'data');
}
