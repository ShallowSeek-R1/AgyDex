import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { validId } from './store.mjs';

const runFile = promisify(execFile);
const cacheTtl = 120_000;
const codexTimeout = 8_000;
const antigravityTimeout = 25_000;

function percentage(part, total) {
  return Number.isFinite(part) && Number.isFinite(total) && total > 0 ? Math.round(part / total * 1000) / 10 : null;
}

export function codexUsage(usage) {
  if (!usage) return null;
  const { lastRequest, threadTotal, modelContextWindow } = usage;
  return {
    ...usage,
    contextPercent: percentage(lastRequest?.totalTokens, modelContextWindow),
    cacheHitRate: percentage(threadTotal?.cachedInputTokens, threadTotal?.inputTokens),
  };
}

export class AntigravityUsage {
  constructor(folder = process.env.AGY_DATA_DIR || path.join(homedir(), '.gemini', 'antigravity')) {
    this.folder = folder;
    this.cache = new Map();
  }

  peek(owner) {
    void this.read(owner);
    return this.cache.get(owner)?.usage ?? null;
  }

  async read(owner) {
    if (!validId(owner)) return null;
    let entry = this.cache.get(owner);
    if (!entry) {
      if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value);
      entry = { usage: null };
      this.cache.set(owner, entry);
    }
    entry.pending ??= this.refresh(owner, entry).finally(() => { entry.pending = undefined; });
    return entry.pending;
  }

  async refresh(owner, entry) {
    const file = path.join(this.folder, 'brain', owner, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const { mtimeMs, size } = await stat(file);
      if (entry.mtimeMs === mtimeMs && entry.size === size) return entry.usage;
      let last, model;
      const total = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };
      const stream = createReadStream(file, { encoding: 'utf8' });
      try {
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        for await (const line of lines) {
          if (!line.includes('PLANNER_RESPONSE')) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event?.type !== 'PLANNER_RESPONSE') continue;
          const token = value => Number.isFinite(value) && value >= 0 ? value : 0;
          const inputTokens = token(event.input_tokens);
          const cacheReadTokens = token(event.cache_read_tokens);
          const outputTokens = token(event.output_tokens);
          const totalTokens = inputTokens + cacheReadTokens + outputTokens;
          last = { inputTokens, cacheReadTokens, outputTokens, totalTokens,
            cacheHitRate: percentage(cacheReadTokens, inputTokens + cacheReadTokens) };
          total.inputTokens += inputTokens;
          total.cacheReadTokens += cacheReadTokens;
          total.outputTokens += outputTokens;
          total.totalTokens += totalTokens;
          total.turns++;
          if (typeof event.model === 'string' && event.model) model = event.model;
        }
      } finally {
        stream.destroy();
      }
      const usage = last ? { last, total: { ...total,
        cacheHitRate: percentage(total.cacheReadTokens, total.inputTokens + total.cacheReadTokens) }, model } : null;
      Object.assign(entry, { mtimeMs, size, usage });
      return usage;
    } catch {
      Object.assign(entry, { mtimeMs: undefined, size: undefined, usage: null });
      return null;
    }
  }
}

function percent(value) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

function resetDate(value) {
  const time = typeof value === 'number' ? value * 1000 : Date.parse(value);
  return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null;
}

function codexWindow(window) {
  const usedPercent = percent(window?.usedPercent);
  if (usedPercent === null) return null;
  return {
    remainingPercent: 100 - usedPercent, usedPercent,
    windowMins: window.windowDurationMins ?? null, resetsAt: resetDate(window.resetsAt),
  };
}

function codexBucket(limit, id) {
  const credits = limit?.credits;
  return {
    id: limit?.limitId ?? id ?? null, label: limit?.limitName ?? null,
    primary: codexWindow(limit?.primary), secondary: codexWindow(limit?.secondary),
    credits: credits ? {
      hasCredits: credits.hasCredits === true,
      unlimited: credits.unlimited === true,
      balance: credits.balance ?? null,
    } : null,
  };
}

export function normalizeCodexQuota(limits, account, updatedAt, error = null) {
  const { rateLimits, rateLimitsByLimitId } = limits ?? {};
  const { primary, secondary, credits } = codexBucket(rateLimits ?? rateLimitsByLimitId?.codex);
  const buckets = Object.entries(rateLimitsByLimitId ?? {}).map(([id, limit]) => codexBucket(limit, id));
  const available = Boolean(primary || secondary || credits || buckets.some(bucket => bucket.primary || bucket.secondary || bucket.credits));
  return {
    available, planType: rateLimits?.planType ?? rateLimitsByLimitId?.codex?.planType ?? account?.account?.planType ?? null,
    accountType: account?.account?.type ?? null, primary, secondary, credits, buckets,
    error: available ? null : error ?? 'Codex did not return account quota.', updatedAt,
  };
}

function quotaWindow(name) {
  return /weekly/i.test(name) ? 'weekly' : /five[\s-]*hour|5[\s-]*h(?:our)?s?/i.test(name) ? '5h' : name;
}

function bucketKeys(group, ...names) {
  const normalizedGroup = String(group ?? '').trim().toLowerCase();
  return names.filter(Boolean).map(name => normalizedGroup + '\t' + quotaWindow(String(name).trim()).toLowerCase());
}

function parseAntigravityResponseRows(response) {
  if (typeof response !== 'string' || !response.trim()) return [];
  return response.split(/\r?\n/).flatMap(line => {
    const parts = line.split('\t').map(part => part.trim());
    if (parts.length < 3 || !parts[0] || !parts[1]) return [];
    const match = /(\d+(?:\.\d+)?)\s*%/.exec(parts[2]);
    if (!match) return [];
    const remainingPercent = percent(Number(match[1]));
    if (remainingPercent === null) return [];
    const windowName = quotaWindow(parts[1]);
    return [{
      key: bucketKeys(parts[0], parts[1])[0],
      label: [parts[0], windowName].filter(Boolean).join(' · '),
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      resetsAt: resetDate(parts[3]),
      detail: null,
    }];
  });
}

export function normalizeAntigravityQuota(payload, updatedAt) {
  const data = payload?.command?.data;
  const planName = data?.plan_name ?? data?.planName ?? null;
  const fallbackRows = parseAntigravityResponseRows(payload?.response);
  const matchedRows = new Set();
  const covered = new Set();
  const groupItems = (Array.isArray(data?.groups) ? data.groups : []).flatMap(group =>
    (Array.isArray(group?.buckets) ? group.buckets : []).flatMap(bucket => {
      if (!bucket || typeof bucket !== 'object') return [];
      const windowName = bucket.window || bucket.name;
      const hasIdentity = Boolean(bucket.id || windowName || bucket.reset_time || bucket.resetTime);
      const keys = bucketKeys(group?.name, bucket.window, bucket.name, bucket.id);
      const index = fallbackRows.findIndex(row => keys.includes(row.key));
      const matched = fallbackRows[index];
      const fraction = bucket.remaining_fraction ?? bucket.remainingFraction;
      // Proto3 JSON omits 0.0 float values.
      const remainingPercent = percent(Number.isFinite(fraction) ? fraction * 100 : null) ??
        matched?.remainingPercent ?? (fraction == null && hasIdentity ? 0 : null);
      if (remainingPercent === null) return [];
      if (matched) matchedRows.add(index);
      for (const key of keys) covered.add(key);
      return [{
        label: [group.name, windowName && quotaWindow(windowName)].filter(Boolean).join(' · '),
        remainingPercent, usedPercent: 100 - remainingPercent,
        resetsAt: resetDate(bucket.reset_time ?? bucket.resetTime) ?? matched?.resetsAt ?? null,
        detail: bucket.description ?? group.description ?? null,
      }];
    }));
  const items = groupItems.concat(fallbackRows.flatMap(({ key, ...item }, index) => {
    if (matchedRows.has(index) || covered.has(key)) return [];
    covered.add(key);
    return [item];
  }));
  const available = payload?.status === 'SUCCESS' && items.length > 0;
  const reported = payload?.error?.message ?? payload?.error ?? payload?.response;
  const error = available ? null : typeof reported === 'string' && payload?.status !== 'SUCCESS'
    ? reported.trim().split(/\r?\n/, 1)[0].slice(0, 240) || 'Antigravity quota is unavailable.'
    : 'Antigravity did not return model quota.';
  return { available, planName, items: available ? items : [], error, updatedAt };
}

function bounded(work, label, timeout) {
  let timer;
  return Promise.race([
    Promise.resolve().then(work),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(label + ' quota request timed out.')), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function parseAntigravityUsage(stdout) {
  const clean = stdout.trim();
  try {
    return JSON.parse(clean);
  } catch (error) {
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start < 0 || end <= start) throw error;
    return JSON.parse(clean.slice(start, end + 1));
  }
}

async function antigravityUsage() {
  const windows = process.platform === 'win32';
  const candidates = windows
    ? [...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : []), 'agy.exe']
    : ['agy', path.join(homedir(), '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  const run = file => runFile(file, ['usage', '--json'], {
    timeout: antigravityTimeout, windowsHide: true, shell: false, maxBuffer: 1024 * 1024,
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });
  try {
    for (const candidate of candidates) {
      try {
        const { stdout } = await run(candidate);
        return parseAntigravityUsage(stdout);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    if (error.killed) throw Error('Antigravity quota request timed out.');
    if (error instanceof SyntaxError) throw Error('Antigravity CLI returned invalid quota JSON.');
    const message = /^Error:\s*([^\r\n]+)/im.exec(error.stderr ?? '')?.[1];
    throw Error(message?.slice(0, 240) || 'Antigravity CLI could not read quota.');
  }
  throw Error('Antigravity CLI (agy) could not be found.');
}

export class Quota {
  constructor(codex, { now = Date.now, readAntigravity = antigravityUsage } = {}) {
    Object.assign(this, { codex, now, readAntigravity });
    this.codexGeneration = 0;
    this.sources = {
      antigravity: { fetch: () => this.fetchAntigravity(), version: () => 0 },
      codex: { fetch: () => this.fetchCodex(), version: () => this.codexGeneration },
    };
    this.codex?.on?.('disconnected', () => {
      this.codexGeneration += 1;
      this.sources.codex.inFlight = undefined;
      this.sources.codex.expiresAt = 0;
    });
  }

  peek() {
    const { antigravity, codex } = this.sources;
    if (!antigravity.data && !codex.data && !antigravity.inFlight && !codex.inFlight) return undefined;
    return {
      antigravity: {
        ...(antigravity.data ?? { available: false, planName: null, items: [], error: null, updatedAt: null }),
        loading: Boolean(antigravity.inFlight),
      },
      codex: {
        ...(codex.data ?? { ...normalizeCodexQuota(undefined, undefined, null), error: null }),
        loading: Boolean(codex.inFlight),
      },
    };
  }

  fetchCodex() {
    const request = (method, params) => bounded(
      () => this.codex.request(method, params, { timeout: codexTimeout }), 'Codex', codexTimeout);
    return Promise.allSettled([
      request('account/rateLimits/read', {}),
      request('account/read', { refreshToken: false }),
    ]).then(([limits, account]) => normalizeCodexQuota(limits.value, account.value, this.now(),
      limits.reason?.message?.slice(0, 240)))
      .catch(() => normalizeCodexQuota(undefined, undefined, this.now(), 'Codex returned invalid quota data.'));
  }

  fetchAntigravity() {
    return bounded(this.readAntigravity, 'Antigravity', antigravityTimeout)
      .then(result => normalizeAntigravityQuota(result, this.now()))
      .catch(error => ({ available: false, planName: null, items: [], error: error.message, updatedAt: this.now() }));
  }

  async read({ forceRefresh = false, waitMs = 2_500 } = {}) {
    const pending = [];
    for (const source of Object.values(this.sources)) {
      if (!source.inFlight && (forceRefresh || !source.data || this.now() >= source.expiresAt)) {
        const version = source.version();
        const task = new Promise(resolve => setImmediate(resolve)).then(() => source.fetch()).then(data => {
          if (source.version() !== version) return;
          source.data = data;
          source.expiresAt = this.now() + cacheTtl;
        }).finally(() => {
          if (source.inFlight === task) source.inFlight = undefined;
        });
        source.inFlight = task;
      }
      if (source.inFlight) pending.push(source.inFlight);
    }
    if (pending.length && waitMs > 0) {
      let timer;
      try {
        await Promise.race([
          Promise.all(pending),
          new Promise(resolve => { timer = setTimeout(resolve, Math.min(waitMs, antigravityTimeout)); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.peek();
  }
}
