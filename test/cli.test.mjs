import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { freePort, isListening, sleep, TOKEN } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function waitFor(predicate, timeout = 3_000, interval = 25) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) throw new Error('waitFor timeout');
    await sleep(interval);
  }
}

function startCli(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let stderr = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name, args = {}) => {
    const response = await rpc('tools/call', { name, arguments: args });
    const text = response?.result?.content?.[0]?.text;
    return { response, data: text ? JSON.parse(text) : null };
  };
  return {
    child,
    rpc,
    call,
    get stderr() {
      return stderr;
    },
  };
}

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-figma-cli-'));
  fs.writeFileSync(path.join(home, 'bridge-token'), `${TOKEN}\n`, { mode: 0o600 });
  const port = await freePort();
  const env = {
    ...process.env,
    WB_FIGMA_HOME: home,
    WB_FIGMA_PORT: String(port),
    WB_FIGMA_HOLD_MS: '60000',
    WB_FIGMA_CONNECT_WAIT_MS: '3000',
  };
  return { home, port, env };
}

function startMock(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'mock-plugin.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  return {
    child,
    get output() {
      return output;
    },
  };
}

function exitOf(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

test('MCP stdio: one connection is held across a request, figma_disconnect releases it, next call reconnects', async () => {
  const { home, port, env } = await setup();
  const mock = startMock(env);
  const cli = startCli(env);
  try {
    const init = await cli.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(init.result.serverInfo.version, '1.2.0');

    const standby = await cli.call('figma_status', {});
    assert.equal(standby.data.mode, 'standby');
    assert.equal(await isListening(port), false, '只读 status 不应唤醒桥');

    const first = await cli.call('figma_read', { method: 'get_metadata' });
    assert.equal(first.data.ok, true);
    assert.equal(await isListening(port), true);
    await waitFor(() => /mock plugin connected/.test(mock.output));

    await sleep(250);
    const second = await cli.call('figma_read', { method: 'get_metadata' });
    assert.equal(second.data.ok, true);
    assert.equal(await isListening(port), true);
    assert.equal((mock.output.match(/mock plugin connected/g) || []).length, 1, '同一次需求内应复用连接，不应反复重连');

    const disconnected = await cli.call('figma_disconnect', {});
    assert.equal(disconnected.data.ok, true);
    assert.equal(disconnected.data.released, true);
    assert.equal(disconnected.data.mode, 'standby');
    assert.equal(await isListening(port), false);

    const third = await cli.call('figma_read', { method: 'get_metadata' });
    assert.equal(third.data.ok, true);
    assert.equal(await isListening(port), true);
    await waitFor(() => (mock.output.match(/mock plugin connected/g) || []).length === 2);

    const exited = exitOf(cli.child);
    cli.child.stdin.end();
    const { code } = await exited;
    assert.equal(code, 0);
    await waitFor(async () => !(await isListening(port)));
  } finally {
    cli.child.kill('SIGKILL');
    mock.child.kill('SIGINT');
    await exitOf(mock.child);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('MCP stdio: SIGTERM mid-request releases the bridge and port (abnormal end cleanup)', async () => {
  const { home, port, env } = await setup();
  const mock = startMock(env);
  const cli = startCli(env);
  try {
    await cli.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const read = await cli.call('figma_read', { method: 'get_metadata' });
    assert.equal(read.data.ok, true);
    assert.equal(await isListening(port), true);

    const exited = exitOf(cli.child);
    cli.child.kill('SIGTERM');
    const { code } = await exited;
    assert.equal(code, 0);
    assert.match(cli.stderr, /shutting down \(SIGTERM\)/);
    await waitFor(async () => !(await isListening(port)));
  } finally {
    cli.child.kill('SIGKILL');
    mock.child.kill('SIGINT');
    await exitOf(mock.child);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
