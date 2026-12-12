import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { createConnection, isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class Rpc extends EventEmitter {
  constructor(input, output, { jsonrpc = true } = {}) {
    super();
    this.output = output;
    this.jsonrpc = jsonrpc;
    this.counter = 0;
    this.pending = new Map();
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (Object.hasOwn(message, 'id') && !message.method) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (pending.expired) {
          if (!message.error) pending.onLateResult(message.result);
          return;
        }
        if (message.error) {
          pending.reject(Object.assign(Error(message.error.message || 'RPC error'), {
            code: message.error.code, details: message.error.data,
          }));
        } else {
          pending.resolve(message.result);
        }
      } else {
        this.emit('message', message);
      }
    });
    lines.on('close', () => this.close());
    output.on('error', error => this.close(error));
  }

  send(message) {
    if (this.closed || this.output.destroyed) throw Error('RPC disconnected.');
    const packet = this.jsonrpc ? { jsonrpc: '2.0', ...message } : message;
    this.output.write(JSON.stringify(packet) + '\n');
  }

  request(method, params, timeout = 30_000, prefix = '', onLateResult) {
    const sequence = ++this.counter;
    const id = prefix ? prefix + sequence : sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (onLateResult) {
          entry.expired = true;
          entry.timer = setTimeout(() => this.pending.delete(id), 120_000);
          entry.timer.unref();
        } else {
          this.pending.delete(id);
        }
        reject(Object.assign(Error('Timed out waiting for ' + method + '.'), { uncertain: true }));
      }, timeout);
      const entry = { resolve, reject, timer, onLateResult };
      this.pending.set(id, entry);
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close(error = Error('RPC disconnected.')) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(error, { uncertain: true }));
    }
    this.pending.clear();
    this.emit('closed');
  }
}

function launcher() {
  const folders = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform !== 'win32') {
    for (const folder of [...folders, '/opt/homebrew/bin', '/usr/local/bin', path.join(homedir(), '.local', 'bin')]) {
      const binary = path.resolve(folder, 'codex');
      try {
        accessSync(binary, constants.X_OK);
        if (statSync(binary).isFile()) return binary;
      } catch { /* try the next installation directory */ }
    }
    return 'codex';
  }
  // Prefer the standalone CLI earlier on PATH over a later desktop bundle.
  const triple = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
  for (const folder of folders) {
    const binary = path.join(folder, 'codex.exe');
    if (existsSync(binary)) return binary;
    if (!existsSync(path.join(folder, 'codex.cmd'))) continue;
    const scope = path.join(folder, 'node_modules', '@openai');
    const packageName = 'codex-win32-' + process.arch;
    for (const root of [path.join(scope, 'codex', 'node_modules', '@openai', packageName),
      path.join(scope, packageName), path.join(scope, 'codex')]) {
      const native = path.join(root, 'vendor', triple, 'bin', 'codex.exe');
      if (existsSync(native)) return native;
    }
  }
  return 'codex.exe';
}

const officialInference = {
  apiKey: 'https://api.openai.com/v1',
  chatgpt: 'https://chatgpt.com/backend-api/codex',
  chatgptAuthTokens: 'https://chatgpt.com/backend-api/codex',
};
const codexRpcTimeout = 8_000;

function officialEndpoint(value) {
  const url = URL.parse(value ?? '');
  if (!url) return false;
  const pathname = url.pathname.replace(/\/+$/, '');
  return (url.origin === 'https://api.openai.com' && ['', '/v1'].includes(pathname)) ||
    (url.origin === 'https://chatgpt.com' && ['', '/backend-api', '/backend-api/codex'].includes(pathname));
}

function loopbackEndpoint(value) {
  const url = URL.parse(value ?? '');
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host !== 'localhost' && host !== '::1' &&
      !(isIPv4(host) && host.startsWith('127.')) && !/^::ffff:7f[\da-f]{2}:[\da-f]{1,4}$/.test(host)) return null;
  return { host, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) };
}

function probeTcp({ host, port }) {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    const finish = reachable => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(reachable);
    };
    const timeout = setTimeout(() => finish(false), 1200);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function defaultCodexHome() {
  return process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(homedir(), '.codex');
}

function fileStamp(filePath) {
  if (!filePath) return null;
  try {
    const info = statSync(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

function defaultBinaryTargets(binary) {
  const targets = [binary];
  if (!binary) return targets;
  let real = binary;
  try {
    real = realpathSync(binary);
    if (real !== binary) targets.push(real);
  } catch { /* binary may be resolved via PATH or mocked */ }
  if (process.platform !== 'win32') {
    const platformPackage = process.platform === 'darwin'
      ? 'codex-darwin-' + process.arch
      : process.platform === 'linux' ? 'codex-linux-' + process.arch : null;
    const triple = process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin'
      : process.platform === 'linux'
        ? (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-unknown-linux-musl' : null;
    if (platformPackage && triple) {
      const packageRoot = path.dirname(path.dirname(real));
      for (const candidate of [
        path.join(packageRoot, 'node_modules', '@openai', platformPackage, 'vendor', triple, 'bin', 'codex'),
        path.join(path.dirname(packageRoot), platformPackage, 'vendor', triple, 'bin', 'codex'),
        path.join(packageRoot, 'vendor', triple, 'bin', 'codex'),
      ]) {
        if (existsSync(candidate)) {
          targets.push(candidate);
          break;
        }
      }
    }
  }
  return [...new Set(targets)];
}

export class Codex extends EventEmitter {
  constructor({ probe = probeTcp, spawnProcess = spawn, codexHome, resolveBinary, binaryTargets, statFile = fileStamp } = {}) {
    super();
    this.resolveBinary = resolveBinary ?? launcher;
    this.binaryTargets = binaryTargets ?? defaultBinaryTargets;
    this.binary = this.resolveBinary();
    this.initialBinary = this.binary;
    this.codexHome = codexHome;
    this.statFile = statFile;
    this.probe = probe;
    this.spawnProcess = spawnProcess;
    this.route = 'idle';
    this.localEndpoints = [];
    this.catalogPaths = [];
    this.catalogFingerprint = null;
    this.provisional = new Set();
    this.closedGeneration = 0;
  }

  currentBinary() {
    return this.binary !== this.initialBinary ? this.binary : this.resolveBinary();
  }

  baseCatalogPaths() {
    const home = this.codexHome ?? defaultCodexHome();
    return [path.join(home, 'config.toml'), path.join(home, 'models_cache.json')];
  }

  resolveCatalogPaths(config) {
    const home = this.codexHome ?? defaultCodexHome();
    const paths = this.baseCatalogPaths();
    const custom = typeof config?.model_catalog_json === 'string' && config.model_catalog_json.trim()
      ? config.model_catalog_json.trim() : null;
    if (custom) paths.push(path.isAbsolute(custom) ? custom : path.resolve(home, custom));
    return [...new Set(paths)];
  }

  snapshotCatalog(paths, binary, overrides) {
    const targets = this.binaryTargets(binary);
    const stampFor = file => overrides?.has(file) ? overrides.get(file) : this.statFile(file);
    return JSON.stringify([
      binary,
      ...targets.map(file => [file, stampFor(file)]),
      ...paths.map(file => [file, stampFor(file)]),
    ]);
  }

  hasCatalogChanged() {
    if (!this.rpc || this.catalogFingerprint === null) return false;
    return this.snapshotCatalog(this.catalogPaths, this.currentBinary()) !== this.catalogFingerprint;
  }

  connect() {
    if (!this.connecting) {
      const connecting = this.connectNative(this.closedGeneration).catch(error => {
        if (this.connecting === connecting) this.connecting = undefined;
        throw error;
      });
      this.connecting = connecting;
    }
    return this.connecting;
  }

  async connectNative(generation) {
    let connection;
    let inferenceUrl;
    let endpointMode = 'native';
    let route = 'official';
    const checkStartup = () => {
      if (generation !== this.closedGeneration || connection?.rpc.closed) throw Error('RPC disconnected.');
    };
    const launch = async overrides => {
      if (generation !== this.closedGeneration) throw Error('RPC disconnected.');
      connection = await this.launch(overrides);
      checkStartup();
    };
    const readAccount = () => connection.rpc.request('account/read', { refreshToken: false }, codexRpcTimeout);
    const launchOfficial = url => launch([
      'model_provider="openai"',
      'chatgpt_base_url="https://chatgpt.com/backend-api/"',
      'openai_base_url=' + JSON.stringify(url),
    ]);
    let localEndpoints;
    let catalogPaths = [];
    let catalogFingerprint = null;
    try {
      const activeBinary = this.currentBinary();
      if (this.binary === this.initialBinary) {
        this.binary = activeBinary;
        this.initialBinary = activeBinary;
      }
      const preStamps = new Map([
        ...this.binaryTargets(this.binary),
        ...this.baseCatalogPaths(),
      ].map(file => [file, this.statFile(file)]));
      await launch([]);
      const [{ config }, { account }] = await Promise.all([
        connection.rpc.request('config/read', { includeLayers: false }, codexRpcTimeout),
        readAccount(),
      ]);
      catalogPaths = this.resolveCatalogPaths(config);
      catalogFingerprint = this.snapshotCatalog(catalogPaths, this.binary, preStamps);
      const provider = config?.model_provider;
      const customProvider = provider && provider !== 'openai';
      const customBase = customProvider ? config?.model_providers?.[provider]?.base_url : undefined;
      const endpoints = (customProvider ? [customBase] : account?.type === 'apiKey'
        ? [config?.openai_base_url] : [config?.chatgpt_base_url, config?.openai_base_url]).filter(Boolean);
      const local = endpoints.map(loopbackEndpoint).filter(Boolean);
      const unique = new Map(local.map(endpoint => [JSON.stringify([endpoint.host, endpoint.port]), endpoint]));
      localEndpoints = [...unique.values()];
      const reachable = await Promise.all(localEndpoints.map(endpoint => this.probe(endpoint)));
      checkStartup();
      let officialUrl = Object.hasOwn(officialInference, account?.type) ? officialInference[account.type] : undefined;
      if (reachable.some(value => !value)) {
        connection.rpc.close();
        if (!officialUrl) {
          await launchOfficial(officialInference.apiKey);
          const { account: officialAccount } = await readAccount();
          checkStartup();
          if (!Object.hasOwn(officialInference, officialAccount?.type)) {
            throw Error('Local Codex proxy is unreachable and no official ChatGPT or OpenAI API login is available.');
          }
          officialUrl = officialInference[officialAccount.type];
          if (officialAccount.type !== 'apiKey') {
            connection.rpc.close();
            await launchOfficial(officialUrl);
          }
        } else {
          await launchOfficial(officialUrl);
        }
        inferenceUrl = officialUrl;
        endpointMode = 'official_fallback';
      } else {
        if (local.length) {
          route = 'proxy';
          inferenceUrl = endpoints.find(loopbackEndpoint);
        } else {
          if (customProvider || endpoints.some(value => !officialEndpoint(value))) route = 'custom';
          inferenceUrl = endpoints[0] || (!customProvider ? officialUrl : undefined);
        }
      }
      checkStartup();
    } catch (error) {
      connection?.rpc.close();
      throw error;
    }
    this.rpc = connection.rpc;
    this.provisional.delete(this.rpc);
    this.workerPid = connection.workerPid;
    this.inferenceUrl = inferenceUrl;
    this.endpointMode = endpointMode;
    this.route = route;
    this.localEndpoints = localEndpoints;
    this.catalogPaths = catalogPaths;
    this.catalogFingerprint = catalogFingerprint;
    this.rpc.once('closed', () => {
      this.connecting = undefined;
      this.rpc = undefined;
      this.workerPid = undefined;
      this.inferenceUrl = undefined;
      this.endpointMode = undefined;
      this.route = 'idle';
      this.localEndpoints = [];
      this.catalogPaths = [];
      this.catalogFingerprint = null;
      this.emit('disconnected');
    });
    return connection;
  }

  async refreshRoute(canReconnect = () => true, { forceRestart = false } = {}) {
    if (!this.rpc || !canReconnect()) return false;
    const rpc = this.rpc;
    const nextBinary = this.currentBinary();
    const catalogChanged = this.catalogFingerprint !== null &&
      this.snapshotCatalog(this.catalogPaths, nextBinary) !== this.catalogFingerprint;
    let routeChanged = false;
    if (!forceRestart && !catalogChanged && this.localEndpoints.length) {
      const reachable = (await Promise.all(this.localEndpoints.map(endpoint => this.probe(endpoint)))).every(Boolean);
      routeChanged = (this.route === 'proxy' && !reachable) || (this.endpointMode === 'official_fallback' && reachable);
    }
    if (this.rpc !== rpc || !canReconnect()) return false;
    if (forceRestart || catalogChanged || routeChanged) {
      if (this.binary === this.initialBinary) {
        this.binary = nextBinary;
        this.initialBinary = nextBinary;
      }
      this.close();
      await this.connect();
      return true;
    }
    return false;
  }

  async launch(overrides = []) {
    const args = ['app-server', '--listen', 'stdio://', ...overrides.flatMap(setting => ['-c', setting])];
    const child = this.spawnProcess(this.binary, args, {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const rpc = new Rpc(child.stdout, child.stdin, { jsonrpc: false });
    this.provisional.add(rpc);
    child.on('error', () => rpc.close(Error('The official Codex CLI could not be started.')));
    rpc.on('message', message => this.emit('message', message));
    rpc.once('closed', () => {
      this.provisional.delete(rpc);
      child.stdin.destroy();
      if (child.exitCode === null && !child.killed) child.kill();
    });
    try {
      const info = await rpc.request('initialize', {
        clientInfo: { name: 'agydex', title: 'AgyDex', version: '2.6.1' },
        capabilities: { experimentalApi: true },
      }, codexRpcTimeout);
      rpc.send({ method: 'initialized' });
      return { rpc, info, workerPid: child.pid };
    } catch (error) {
      rpc.close();
      throw error;
    }
  }

  async verifyWorkspace() {
    await this.connect();
  }

  async request(method, params, { timeout = codexRpcTimeout, onLateResult, beforeSend } = {}) {
    const { rpc } = await this.connect();
    beforeSend?.();
    return rpc.request(method, params, timeout, '', onLateResult);
  }

  reply(id, result) {
    if (!this.rpc) throw Error('Codex disconnected before receiving this answer.');
    this.rpc.send({ id, result });
  }

  reject(id) {
    this.rpc?.send({ id, error: { code: -32601, message: 'AgyDex does not handle this request.' } });
  }

  close() {
    this.closedGeneration += 1;
    this.connecting = undefined;
    this.rpc?.close();
    for (const rpc of this.provisional) rpc.close();
  }
}
