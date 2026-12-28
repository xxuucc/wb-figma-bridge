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
const client = createBridgeClient({ baseUrl: config.baseUrl, token });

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

async function post(pathname, body) {
  const response = await fetch(`${config.baseUrl}${pathname}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${pathname} HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const clientId = crypto.randomUUID();
  const connected = await post('/connect', { name, editorType: 'figma', fileKey: 'mock-file-key', clientId, companionVersion: 'mock-1.0.0' });
  process.stdout.write(`mock plugin connected: ${connected.connectionId}\n`);
  let running = true;
  process.on('SIGINT', async () => {
    running = false;
    try {
      await post('/disconnect', { connectionId: connected.connectionId });
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
  while (running) {
    try {
      const job = await post('/poll', { connectionId: connected.connectionId });
      if (!job.id) continue;
      let result;
      try {
        result = { id: job.id, ok: true, result: handle(job.method, job.args) };
      } catch (error) {
        result = { id: job.id, ok: false, error: String(error.message || error) };
      }
      await post('/result', { connectionId: connected.connectionId, ...result });
      process.stdout.write(`handled ${job.method} (${job.id})\n`);
    } catch (error) {
      process.stderr.write(`mock plugin error: ${error.message}\n`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
