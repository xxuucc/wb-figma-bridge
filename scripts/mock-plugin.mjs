#!/usr/bin/env node
import crypto from 'node:crypto';
import { createBridgeClient } from '../src/bridge-client.mjs';
import { loadConfig, readToken } from '../src/config.mjs';

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const name = option('--name', 'Mock Design File');

const config = loadConfig();
const token = readToken(config.home);
if (!token) {
  process.stderr.write('缺少 bridge-token，请先运行 node scripts/setup.mjs\n');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function handle(method, args = {}) {
  switch (method) {
    case 'get_metadata':
      if (args.nodeId) return { value: { id: args.nodeId, type: 'FRAME', name: 'Mock Frame', children: [] } };
      return { value: { pages: [{ id: '0:1', name: 'Page 1', type: 'PAGE' }], currentPage: { id: '0:1', name: 'Page 1', type: 'PAGE', children: [] } } };
    case 'get_selection':
      return { value: { page: { id: '0:1', name: 'Page 1', type: 'PAGE' }, selection: [{ id: '1:2', type: 'FRAME', name: 'Mock Frame' }] } };
    case 'get_screenshot':
      return {
        value: { id: args.nodeId || '1:2', name: 'Mock Frame', originalWidth: 100, originalHeight: 100, width: 100, height: 100, bytes: 70 },
        images: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG, width: 1, height: 1 }],
      };
    case 'use_figma':
      if (typeof args.code === 'string' && /\bthrow\b/.test(args.code)) throw new Error('Mock plugin failure (code contains "throw")');
      return { value: { mock: true, codeLength: String(args.code || '').length } };
    case 'batch_edit':
      return { value: { mock: true, applied: Array.isArray(args.ops) ? args.ops.length : 0 } };
    case 'rollback':
      return { value: { mock: true, rolledBack: args.operationId } };
    default:
      return { value: { mock: true, method, args } };
  }
}

async function post(pathname, body, timeout = 25_000) {
  const response = await fetch(`${config.baseUrl}${pathname}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const error = new Error(`${pathname} HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

// 和真实插件一样：按需桥未启动时进入待命，每 250ms 轻量探测一次，桥出现后自动连接
async function main() {
  const clientId = crypto.randomUUID();
  let connectionId = null;
  let announced = false;
  for (;;) {
    try {
      if (!connectionId) {
        const connected = await post('/connect', { name, editorType: 'figma', fileKey: 'mock-file-key', clientId, companionVersion: 'mock-1.1.0' });
        connectionId = connected.connectionId;
        announced = false;
        process.stdout.write(`mock plugin connected: ${connectionId}\n`);
      }
      const job = await post('/poll', { connectionId });
      if (!job.id) continue;
      let result;
      try {
        result = { id: job.id, ok: true, result: handle(job.method, job.args) };
      } catch (error) {
        result = { id: job.id, ok: false, error: String(error.message || error) };
      }
      await post('/result', { connectionId, ...result });
      process.stdout.write(`handled ${job.method} (${job.id})\n`);
    } catch {
      if (connectionId) {
        connectionId = null;
        process.stdout.write('mock plugin: bridge went idle, back to standby (no background service)\n');
      } else if (!announced) {
        announced = true;
        process.stdout.write('mock plugin: standby, waiting for an on-demand bridge from a figma_* call…\n');
      }
      await sleep(250);
    }
  }
}

process.on('SIGINT', () => process.exit(0));
main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
