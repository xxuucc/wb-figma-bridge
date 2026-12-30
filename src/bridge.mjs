import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const LONG_POLL_MS = 20_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_QUEUE = 8;
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
export const STALE_CONNECTION_MS = 10 * 60_000;
export const SERVER_NAME = 'wb-figma-bridge';
export const VERSION = '1.2.0';
export const NO_CONNECTION_MESSAGE =
  'Figma 插件未连接：请在 Figma 桌面端打开目标文件，运行一次插件「Plugins → Development → WorkBuddy to Figma · Local」（面板可保持打开，待命时会自动重连）。';

export const METHOD_TIMEOUTS = {
  use_figma: 180_000,
  batch_edit: 120_000,
  get_screenshot: 120_000,
  get_design_context: 120_000,
  get_figjam: 120_000,
  compare: 180_000,
  download_assets: 180_000,
  upload_assets: 180_000,
  export_video: 300_000,
};

export function bridgeError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) if (source && source[key] !== undefined) out[key] = source[key];
  return out;
}

export function createBridge({ token, port = 3765, host = '127.0.0.1', logDir = null, log = () => {} }) {
  if (typeof token !== 'string' || !token) throw new Error('token is required');

  const connections = new Map();
  const waiters = [];
  const queue = [];
  const connectionWaiters = new Set();
  let pending = null;
  let activeConnectionId = null;
  let lastWorkAt = 0;
  const startedAt = Date.now();
  let server = null;

  function markWork() {
    lastWorkAt = Date.now();
  }

  function audit(job, ok, error, resultBytes) {
    if (!logDir) return;
    try {
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      const record = {
        operationId: job.id,
        method: job.method,
        ok,
        ...(error ? { error: String(error.message ?? error).slice(0, 2000) } : {}),
        connection: connections.get(job.connectionId)?.name ?? null,
        startedAt: new Date(job.createdAt).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - job.createdAt,
        argsBytes: Buffer.byteLength(JSON.stringify(job.args ?? {})),
        resultBytes: resultBytes ?? 0,
      };
      fs.writeFileSync(path.join(logDir, `${job.id}.json`), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      log(`audit write failed: ${error.message}`);
    }
  }

  function settle(job, error, result) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.timer);
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
    let resultBytes = 0;
    try {
      resultBytes = result === undefined ? 0 : Buffer.byteLength(JSON.stringify(result));
    } catch {
      resultBytes = 0;
    }
    audit(job, !error, error, resultBytes);
    if (error) job.reject(error);
    else job.resolve({ jobId: job.id, result });
  }

  function dropWaiters(connectionId, payload = {}) {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (connectionId && waiter.connectionId !== connectionId) continue;
      waiters.splice(i, 1);
      waiter.settled = true;
      clearTimeout(waiter.timer);
      if (!waiter.res.writableEnded && !waiter.res.destroyed) send(waiter.res, 200, payload);
    }
  }

  function removeConnection(id, reason) {
    const conn = connections.get(id);
    if (!conn) return;
    connections.delete(id);
    dropWaiters(id);
    if (activeConnectionId === id) {
      const next = [...connections.values()].sort((a, b) => b.lastSeen - a.lastSeen)[0];
      activeConnectionId = next ? next.id : null;
    }
    if (pending && pending.connectionId === id) {
      const job = pending;
      pending = null;
      settle(job, bridgeError('CONNECTION_CLOSED', `${reason}：Figma 插件已断开（${conn.name || conn.id}）`));
    }
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].connectionId === id) {
        const [job] = queue.splice(i, 1);
        settle(job, bridgeError('CONNECTION_CLOSED', `${reason}：Figma 插件已断开（${conn.name || conn.id}）`));
      }
    }
    pump();
  }

  function pruneStale() {
    const now = Date.now();
    for (const [id, conn] of [...connections]) {
      if (now - conn.lastSeen > STALE_CONNECTION_MS) removeConnection(id, '超时未心跳');
    }
  }

  function notifyConnectionWaiters() {
    for (const waiter of [...connectionWaiters]) waiter.onConnect();
  }

  function waitForConnection(timeoutMs = DEFAULT_TIMEOUT_MS, signal = null) {
    if (signal?.aborted) return Promise.reject(bridgeError('CANCELLED', '请求已取消'));
    if (connections.size) return Promise.resolve(listConnections());
    return new Promise((resolve, reject) => {
      const onAbort = () => waiter.onFail(bridgeError('CANCELLED', '请求已取消'));
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        connectionWaiters.delete(waiter);
      };
      const waiter = {
        onConnect: () => {
          cleanup();
          resolve(listConnections());
        },
        onFail: (error) => {
          cleanup();
          reject(error);
        },
      };
      const timer = setTimeout(() => waiter.onFail(bridgeError('NO_CONNECTION', NO_CONNECTION_MESSAGE)), timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      connectionWaiters.add(waiter);
    });
  }

  function pump() {
    while (!pending && queue.length) {
      const job = queue[0];
      const conn = connections.get(job.connectionId);
      if (!conn) {
        queue.shift();
        settle(job, bridgeError('CONNECTION_CLOSED', 'Figma 插件已断开'));
        continue;
      }
      const index = waiters.findIndex((waiter) => waiter.connectionId === job.connectionId && !waiter.settled && !waiter.res.writableEnded && !waiter.res.destroyed);
      if (index < 0) return;
      const [waiter] = waiters.splice(index, 1);
      queue.shift();
      clearTimeout(waiter.timer);
      waiter.settled = true;
      pending = job;
      job.dispatchedAt = Date.now();
      send(waiter.res, 200, { id: job.id, method: job.method, args: job.args });
    }
  }

  function call(method, args = {}, options = {}) {
    return new Promise((resolve, reject) => {
      if (typeof method !== 'string' || !method) {
        reject(bridgeError('BAD_REQUEST', 'method 必填'));
        return;
      }
      const signal = options.signal ?? null;
      if (signal?.aborted) {
        reject(bridgeError('CANCELLED', '请求已取消'));
        return;
      }
      const connectionId = options.connectionId || activeConnectionId;
      const conn = connectionId ? connections.get(connectionId) : null;
      if (!conn) {
        reject(bridgeError('NO_CONNECTION', NO_CONNECTION_MESSAGE));
        return;
      }
      if (queue.length + (pending ? 1 : 0) >= MAX_QUEUE) {
        reject(bridgeError('BUSY', '桥接队列已满，请等当前任务完成后再试'));
        return;
      }
      markWork();
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : (METHOD_TIMEOUTS[method] ?? DEFAULT_TIMEOUT_MS);
      const job = {
        id: crypto.randomUUID(),
        method,
        args: args ?? {},
        connectionId,
        createdAt: Date.now(),
        timeoutMs,
        settled: false,
        timer: null,
        signal,
        onAbort: null,
        resolve,
        reject,
      };
      job.timer = setTimeout(() => {
        const qi = queue.indexOf(job);
        if (qi >= 0) queue.splice(qi, 1);
        if (pending === job) pending = null;
        settle(job, bridgeError('TIMEOUT', `Figma 插件在 ${Math.round(timeoutMs / 1000)} 秒内没有返回结果（${method}）。检查 Figma 是否卡住、节点是否过大后重试。`));
        pump();
      }, timeoutMs);
      job.timer.unref?.();
      if (signal) {
        job.onAbort = () => {
          const qi = queue.indexOf(job);
          if (qi >= 0) queue.splice(qi, 1);
          if (pending === job) pending = null;
          settle(job, bridgeError('CANCELLED', '请求已取消，操作不会重放'));
          pump();
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
  }

  function listConnections() {
    return [...connections.values()].map((conn) => ({
      id: conn.id,
      name: conn.name ?? null,
      editorType: conn.editorType ?? null,
      fileKey: conn.fileKey ?? null,
      companionVersion: conn.companionVersion ?? null,
      connectedAt: new Date(conn.connectedAt).toISOString(),
      lastSeen: new Date(conn.lastSeen).toISOString(),
      active: conn.id === activeConnectionId,
    }));
  }

  function status() {
    return {
      ok: true,
      name: SERVER_NAME,
      version: VERSION,
      pid: process.pid,
      port: server?.address()?.port ?? port,
      startedAt: new Date(startedAt).toISOString(),
      activeConnectionId,
      connections: listConnections(),
      pending: pending ? { id: pending.id, method: pending.method, startedAt: new Date(pending.createdAt).toISOString() } : null,
      queueLength: queue.length,
      lastWorkAtMs: lastWorkAt,
    };
  }

  function select(selector) {
    const query = String(selector ?? '').trim();
    if (!query) throw bridgeError('BAD_REQUEST', 'connection 必填（connectionId / fileKey / 文件名片段）');
    const all = [...connections.values()];
    let matches = all.filter((conn) => conn.id === query);
    if (!matches.length) matches = all.filter((conn) => conn.fileKey && conn.fileKey === query);
    if (!matches.length) {
      const lower = query.toLowerCase();
      matches = all.filter((conn) => (conn.name || '').toLowerCase().includes(lower));
    }
    if (!matches.length) {
      throw bridgeError('NOT_FOUND', `未找到匹配的 Figma 连接：${query}。当前连接：${all.map((c) => `${c.name || '未命名'}(${c.id})`).join('、') || '无'}`);
    }
    if (matches.length > 1) {
      throw bridgeError('AMBIGUOUS', `匹配到多个 Figma 连接，请用 connectionId 指定：${matches.map((c) => `${c.name || '未命名'}(${c.id})`).join('、')}`);
    }
    activeConnectionId = matches[0].id;
    markWork();
    return { ok: true, activeConnectionId, connection: listConnections().find((c) => c.id === activeConnectionId) };
  }

  function cors(req, res) {
    res.setHeader('access-control-allow-origin', req.headers.origin || 'null');
    res.setHeader('vary', 'Origin');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('access-control-allow-private-network', 'true');
  }

  function send(res, code, payload) {
    if (res.writableEnded || res.destroyed) return;
    const body = payload === undefined ? '' : JSON.stringify(payload);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }

  function authorized(req) {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return false;
    const given = Buffer.from(match[1]);
    const expected = Buffer.from(token);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(bridgeError('PAYLOAD_TOO_LARGE', '请求体超过 32 MiB'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) {
          resolve({});
          return;
        }
        try {
          const value = JSON.parse(raw);
          resolve(value && typeof value === 'object' ? value : {});
        } catch {
          reject(bridgeError('BAD_JSON', '请求体不是合法 JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  async function handle(req, res) {
    cors(req, res);
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'Authorization, Content-Type',
      });
      res.end();
      return;
    }
    if (pathname !== '/status' && req.method !== 'POST') {
      send(res, 405, { error: 'POST required' });
      return;
    }
    if (!authorized(req)) {
      send(res, 401, { error: 'Pairing token required' });
      return;
    }

    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      send(res, error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: error.message });
      return;
    }

    if (pathname === '/status') {
      if (body?.touch === true) markWork();
      send(res, 200, status());
      return;
    }

    switch (pathname) {
      case '/connect': {
        pruneStale();
        const clientId = typeof body.clientId === 'string' ? body.clientId : '';
        let conn = clientId ? [...connections.values()].find((item) => item.clientId === clientId) : null;
        if (conn) {
          conn.name = body.name ?? conn.name;
          conn.editorType = body.editorType ?? conn.editorType;
          conn.fileKey = body.fileKey ?? conn.fileKey;
          conn.companionVersion = body.companionVersion ?? conn.companionVersion;
          conn.lastSeen = Date.now();
        } else {
          if (connections.size >= 8) {
            const oldest = [...connections.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
            removeConnection(oldest.id, '连接数超限');
          }
          conn = {
            id: crypto.randomUUID(),
            clientId,
            name: body.name ?? null,
            editorType: body.editorType ?? null,
            fileKey: body.fileKey ?? null,
            companionVersion: body.companionVersion ?? null,
            connectedAt: Date.now(),
            lastSeen: Date.now(),
          };
          connections.set(conn.id, conn);
          if (!activeConnectionId) activeConnectionId = conn.id;
          log(`connected: ${conn.name || '未命名'} (${conn.editorType || 'unknown'}) ${conn.fileKey || ''}`);
          notifyConnectionWaiters();
        }
        send(res, 200, { connectionId: conn.id });
        return;
      }
      case '/heartbeat': {
        const conn = connections.get(body.connectionId);
        if (!conn) {
          send(res, 404, { error: 'Unknown connection' });
          return;
        }
        conn.lastSeen = Date.now();
        send(res, 200, { ok: true, active: conn.id === activeConnectionId });
        return;
      }
      case '/poll': {
        const conn = connections.get(body.connectionId);
        if (!conn) {
          send(res, 404, { error: 'Unknown connection' });
          return;
        }
        conn.lastSeen = Date.now();
        const waiter = { connectionId: conn.id, res, timer: null, settled: false };
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          waiter.settled = true;
          send(res, 200, {});
        }, LONG_POLL_MS);
        res.on('close', () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.settled = true;
        });
        waiters.push(waiter);
        pump();
        return;
      }
      case '/result': {
        const job = pending;
        if (!job || job.id !== body.id || job.connectionId !== body.connectionId) {
          send(res, 200, { ok: true, stale: true });
          return;
        }
        pending = null;
        markWork();
        if (body.ok) {
          settle(job, null, body.result ?? null);
        } else {
          const details = pick(body, ['safeToRetryWithoutCanvasRead', 'executionState', 'cleanup', 'batchResult', 'createdNodeIds', 'journal', 'affected', 'failureClass', 'verification']);
          settle(job, bridgeError('PLUGIN_ERROR', String(body.error || 'Figma 插件执行失败'), Object.keys(details).length ? details : undefined));
        }
        send(res, 200, { ok: true });
        pump();
        return;
      }
      case '/reference': {
        send(res, 200, { ok: true });
        return;
      }
      case '/disconnect': {
        removeConnection(body.connectionId, '插件主动断开');
        send(res, 200, { ok: true });
        return;
      }
      case '/select': {
        try {
          send(res, 200, select(body.connection));
        } catch (error) {
          send(res, error.code === 'NOT_FOUND' ? 404 : 400, { error: error.message, code: error.code });
        }
        return;
      }
      case '/call': {
        try {
          const { jobId, result } = await call(body.method, body.args ?? {}, { timeoutMs: body.timeoutMs, connectionId: body.connectionId });
          send(res, 200, { ok: true, jobId, result });
        } catch (error) {
          send(res, 200, { ok: false, code: error.code || 'BRIDGE_ERROR', error: error.message, details: error.details });
        }
        return;
      }
      default:
        send(res, 404, { error: 'Not found' });
    }
  }

  function start() {
    return new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
          log(`request failed: ${error.stack || error.message}`);
          send(res, 500, { error: 'Bridge internal error' });
        });
      });
      server.requestTimeout = 400_000;
      server.headersTimeout = 60_000;
      server.keepAliveTimeout = 65_000;
      server.once('error', (error) => {
        server = null;
        reject(error);
      });
      server.listen(port, host, () => {
        const address = server.address();
        log(`listening on http://${host}:${address.port}`);
        resolve(address.port);
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      for (const waiter of [...waiters]) {
        clearTimeout(waiter.timer);
        waiter.settled = true;
        if (!waiter.res.writableEnded && !waiter.res.destroyed) {
          try {
            send(waiter.res, 503, { error: 'Bridge stopping' });
          } catch {
            /* ignore */
          }
        }
      }
      waiters.length = 0;
      for (const waiter of [...connectionWaiters]) waiter.onFail(bridgeError('BRIDGE_STOPPED', '桥接服务已停止（按需桥已释放或保持窗口到期）'));
      connectionWaiters.clear();
      if (pending) {
        const job = pending;
        pending = null;
        settle(job, bridgeError('BRIDGE_STOPPED', '桥接服务已停止'));
      }
      for (const job of queue.splice(0)) settle(job, bridgeError('BRIDGE_STOPPED', '桥接服务已停止'));
      if (!server) {
        resolve();
        return;
      }
      const closing = server;
      server = null;
      closing.close(() => resolve());
      closing.closeAllConnections?.();
    });
  }

  function closeSync() {
    const closing = server;
    if (!closing) return;
    server = null;
    try {
      closing.close();
      closing.closeAllConnections?.();
    } catch {
      /* ignore */
    }
  }

  return { mode: 'owner', call, status, select, waitForConnection, start, stop, closeSync, connections, get port() { return server?.address()?.port ?? port; } };
}
