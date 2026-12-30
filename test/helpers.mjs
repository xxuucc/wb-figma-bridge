import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../src/bridge.mjs';
import { createRuntime } from '../src/runtime.mjs';

export const TOKEN = 'a'.repeat(64);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function isListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export async function startBridge(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-figma-test-'));
  const bridge = createBridge({ token: TOKEN, port: 0, logDir: path.join(dir, 'requests'), ...overrides });
  const port = await bridge.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    bridge,
    port,
    dir,
    baseUrl,
    token: TOKEN,
    async close() {
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function post(baseUrl, pathname, body, token = TOKEN) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${pathname}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, headers: response.headers, data };
}

export function createFakePlugin({ baseUrl, token = TOKEN, name = 'Test File', fileKey = 'file-key-1', handler }) {
  let connectionId = null;
  let stopped = false;
  let loopPromise = null;
  const received = [];
  const postJson = (pathname, body) => post(baseUrl, pathname, body, token);

  async function loop() {
    while (!stopped) {
      let job;
      try {
        job = (await postJson('/poll', { connectionId })).data;
      } catch {
        if (stopped) return;
        await sleep(20);
        continue;
      }
      if (!job || !job.id) continue;
      received.push(job);
      let result;
      try {
        result = { id: job.id, ok: true, result: await handler(job.method, job.args, job) };
      } catch (error) {
        result = { id: job.id, ok: false, error: String(error?.message || error) };
      }
      try {
        await postJson('/result', { connectionId, ...result });
      } catch {
        if (stopped) return;
      }
    }
  }

  return {
    received,
    get id() {
      return connectionId;
    },
    async start() {
      const response = await postJson('/connect', { name, editorType: 'figma', fileKey, clientId: crypto.randomUUID(), companionVersion: 'test' });
      if (response.status !== 200) throw new Error(`connect failed: ${response.status}`);
      connectionId = response.data.connectionId;
      loopPromise = loop();
      return connectionId;
    },
    async stop() {
      stopped = true;
      if (connectionId) {
        try {
          await postJson('/disconnect', { connectionId });
        } catch {
          /* ignore */
        }
      }
      await Promise.race([loopPromise, sleep(200)]);
    },
  };
}

export function makeConfig(dir, port, overrides = {}) {
  const holdMs = overrides.holdMs ?? overrides.idleMs ?? 5_000;
  return {
    home: dir,
    port,
    host: '127.0.0.1',
    holdMs,
    idleMs: holdMs,
    connectWaitMs: 1_500,
    tokenPath: path.join(dir, 'bridge-token'),
    pluginDir: path.join(dir, 'plugin'),
    pluginManifest: path.join(dir, 'plugin', 'manifest.json'),
    requestsDir: path.join(dir, 'requests'),
    shotsDir: path.join(dir, 'shots'),
    baseUrl: `http://127.0.0.1:${port}`,
    ...overrides,
  };
}

export async function startRuntime({ holdMs = 5_000, idleMs, connectWaitMs = 1_500, port: fixedPort = null } = {}) {
  const port = fixedPort ?? (await freePort());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-figma-runtime-'));
  const effectiveHoldMs = idleMs ?? holdMs;
  const config = makeConfig(dir, port, { holdMs: effectiveHoldMs, connectWaitMs });
  const runtime = createRuntime({ config, token: TOKEN, log: () => {} });
  return {
    runtime,
    config,
    port,
    dir,
    baseUrl: config.baseUrl,
    async close() {
      await runtime.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * 模拟真实 Figma 插件：按需桥不存在时进入待命并快速轮询，桥出现后自动连接；
 * 桥释放/保持窗口到期退出后回到待命，下一次桥启动再自动重连。
 */
export function createAutoPlugin({ baseUrl, token = TOKEN, name = 'Test File', fileKey = 'file-key-1', handler, retryMs = 15 }) {
  let connectionId = null;
  let stopped = false;
  let loopPromise = null;
  const received = [];

  async function connect() {
    const response = await post(baseUrl, '/connect', {
      name,
      editorType: 'figma',
      fileKey,
      clientId: crypto.randomUUID(),
      companionVersion: 'test',
    }, token);
    if (response.status !== 200) throw Object.assign(new Error(`connect failed: ${response.status}`), { status: response.status });
    connectionId = response.data.connectionId;
  }

  async function loop() {
    while (!stopped) {
      try {
        if (!connectionId) await connect();
        const response = await post(baseUrl, '/poll', { connectionId }, token);
        if (stopped) return;
        if (response.status !== 200) throw Object.assign(new Error(`poll failed: ${response.status}`), { status: response.status });
        const job = response.data;
        if (!job || !job.id) continue;
        received.push(job);
        let result;
        try {
          result = { id: job.id, ok: true, result: await handler(job.method, job.args, job) };
        } catch (error) {
          result = { id: job.id, ok: false, error: String(error?.message || error) };
        }
        await post(baseUrl, '/result', { connectionId, ...result }, token);
      } catch {
        connectionId = null;
        if (stopped) return;
        await sleep(retryMs);
      }
    }
  }

  return {
    received,
    get id() {
      return connectionId;
    },
    async start() {
      loopPromise = loop();
      return this;
    },
    async stop() {
      stopped = true;
      if (connectionId) {
        try {
          await post(baseUrl, '/disconnect', { connectionId }, token);
        } catch {
          /* ignore */
        }
      }
      await Promise.race([loopPromise, sleep(300)]);
    },
  };
}
