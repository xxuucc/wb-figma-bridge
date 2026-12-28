import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../src/bridge.mjs';

export const TOKEN = 'a'.repeat(64);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

export function makeConfig(dir, port) {
  return {
    home: dir,
    port,
    host: '127.0.0.1',
    tokenPath: path.join(dir, 'bridge-token'),
    pluginDir: path.join(dir, 'plugin'),
    pluginManifest: path.join(dir, 'plugin', 'manifest.json'),
    requestsDir: path.join(dir, 'requests'),
    shotsDir: path.join(dir, 'shots'),
    baseUrl: `http://127.0.0.1:${port}`,
  };
}
