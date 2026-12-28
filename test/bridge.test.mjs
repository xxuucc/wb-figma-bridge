import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createBridgeClient } from '../src/bridge-client.mjs';
import { createFakePlugin, post, sleep, startBridge, TOKEN } from './helpers.mjs';

test('auth: missing/wrong token is 401 and CORS preflight is 204', async () => {
  const ctx = await startBridge();
  try {
    const noAuth = await post(ctx.baseUrl, '/connect', { clientId: 'x' }, null);
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.data.error, 'Pairing token required');
    assert.equal(noAuth.headers.get('access-control-allow-origin'), 'null');

    const wrong = await post(ctx.baseUrl, '/connect', { clientId: 'x' }, 'b'.repeat(64));
    assert.equal(wrong.status, 401);

    const options = await fetch(`${ctx.baseUrl}/connect`, {
      method: 'OPTIONS',
      headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' },
    });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-methods'), 'POST');
    assert.match(options.headers.get('access-control-allow-headers'), /Authorization/);
    assert.equal(options.headers.get('access-control-allow-private-network'), 'true');

    const getStatus = await fetch(`${ctx.baseUrl}/status`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(getStatus.status, 200);
    assert.equal((await getStatus.json()).name, 'wb-figma-bridge');
  } finally {
    await ctx.close();
  }
});

test('roundtrip: connect, poll, result, audit log, status', async () => {
  const ctx = await startBridge();
  const plugin = createFakePlugin({ baseUrl: ctx.baseUrl, handler: (method, args) => ({ value: { method, echo: args } }) });
  try {
    const status0 = ctx.bridge.status();
    assert.equal(status0.connections.length, 0);
    await assert.rejects(() => ctx.bridge.call('get_metadata', {}), (error) => error.code === 'NO_CONNECTION');

    await plugin.start();
    const status1 = ctx.bridge.status();
    assert.equal(status1.connections.length, 1);
    assert.equal(status1.connections[0].name, 'Test File');
    assert.equal(status1.activeConnectionId, plugin.id);

    const { jobId, result } = await ctx.bridge.call('get_metadata', { nodeId: '1:2' });
    assert.match(jobId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(result, { value: { method: 'get_metadata', echo: { nodeId: '1:2' } } });
    assert.equal(plugin.received[0].id, jobId);

    const audit = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'requests', `${jobId}.json`), 'utf8'));
    assert.equal(audit.ok, true);
    assert.equal(audit.method, 'get_metadata');
    assert.equal(audit.connection, 'Test File');

    const live = await createBridgeClient({ baseUrl: ctx.baseUrl, token: TOKEN }).verify();
    assert.equal(live.activeConnectionId, plugin.id);
    assert.equal(live.pending, null);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('unknown connection heartbeat/poll returns 404; stale result is ignored', async () => {
  const ctx = await startBridge();
  try {
    const heartbeat = await post(ctx.baseUrl, '/heartbeat', { connectionId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(heartbeat.status, 404);
    const poll = await post(ctx.baseUrl, '/poll', { connectionId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(poll.status, 404);
    const stale = await post(ctx.baseUrl, '/result', { connectionId: 'x', id: 'y', ok: true, result: null });
    assert.equal(stale.status, 200);
    assert.equal(stale.data.stale, true);
  } finally {
    await ctx.close();
  }
});

test('timeout rejects, late result is accepted as stale, bridge keeps working', async () => {
  const ctx = await startBridge();
  const plugin = createFakePlugin({
    baseUrl: ctx.baseUrl,
    handler: async (method, args) => {
      if (args.slow) await sleep(300);
      return { value: { ok: true, method } };
    },
  });
  try {
    await plugin.start();
    await assert.rejects(() => ctx.bridge.call('use_figma', { code: 'x', slow: true }, { timeoutMs: 60 }), (error) => error.code === 'TIMEOUT');
    await sleep(350);
    assert.equal(ctx.bridge.status().pending, null);
    const { result } = await ctx.bridge.call('get_metadata', {});
    assert.equal(result.value.method, 'get_metadata');
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('plugin errors keep code and details', async () => {
  const ctx = await startBridge();
  const plugin = createFakePlugin({
    baseUrl: ctx.baseUrl,
    handler: () => {
      const error = new Error('Target changed during preflight');
      error.details = { safeToRetryWithoutCanvasRead: true };
      throw error;
    },
  });
  try {
    await plugin.start();
    await assert.rejects(() => ctx.bridge.call('batch_edit', { ops: [] }), (error) => {
      assert.equal(error.code, 'PLUGIN_ERROR');
      assert.match(error.message, /Target changed/);
      return true;
    });
    assert.equal(ctx.bridge.status().pending, null);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('queue is single-flight and FIFO', async () => {
  const ctx = await startBridge();
  const order = [];
  const plugin = createFakePlugin({
    baseUrl: ctx.baseUrl,
    handler: async (method, args) => {
      order.push(args.seq);
      await sleep(args.delay ?? 10);
      return { value: { seq: args.seq } };
    },
  });
  try {
    await plugin.start();
    const first = ctx.bridge.call('get_metadata', { seq: 1, delay: 60 });
    const second = ctx.bridge.call('get_metadata', { seq: 2, delay: 5 });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(order, [1, 2]);
    assert.equal(a.result.value.seq, 1);
    assert.equal(b.result.value.seq, 2);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('multiple connections: select by id/fileKey/name, ambiguous name errors', async () => {
  const ctx = await startBridge();
  const pluginA = createFakePlugin({ baseUrl: ctx.baseUrl, name: 'Alpha Design', fileKey: 'file-a', handler: () => ({ value: { connection: pluginA.id } }) });
  const pluginB = createFakePlugin({ baseUrl: ctx.baseUrl, name: 'Beta Design', fileKey: 'file-b', handler: () => ({ value: { connection: pluginB.id } }) });
  try {
    await pluginA.start();
    await pluginB.start();
    assert.equal(ctx.bridge.status().connections.length, 2);
    assert.equal(ctx.bridge.status().activeConnectionId, pluginA.id);

    ctx.bridge.select('file-b');
    const viaB = await ctx.bridge.call('get_metadata', {});
    assert.equal(viaB.result.value.connection, pluginB.id);

    ctx.bridge.select('Alpha');
    const viaA = await ctx.bridge.call('get_metadata', {});
    assert.equal(viaA.result.value.connection, pluginA.id);

    assert.throws(() => ctx.bridge.select('Design'), (error) => error.code === 'AMBIGUOUS');
    assert.throws(() => ctx.bridge.select('nope'), (error) => error.code === 'NOT_FOUND');

    const selectResponse = await post(ctx.baseUrl, '/select', { connection: pluginB.id });
    assert.equal(selectResponse.status, 200);
    assert.equal(selectResponse.data.activeConnectionId, pluginB.id);
  } finally {
    await pluginA.stop();
    await pluginB.stop();
    await ctx.close();
  }
});

test('disconnect rejects the pending call and clears the active connection', async () => {
  const ctx = await startBridge();
  const plugin = createFakePlugin({
    baseUrl: ctx.baseUrl,
    handler: () => new Promise(() => {}),
  });
  try {
    await plugin.start();
    const pending = ctx.bridge.call('get_metadata', {});
    const expectation = assert.rejects(() => pending, (error) => error.code === 'CONNECTION_CLOSED');
    while (!plugin.received.length) await sleep(5);
    await plugin.stop();
    await expectation;
    assert.equal(ctx.bridge.status().activeConnectionId, null);
    assert.equal(ctx.bridge.status().connections.length, 0);
  } finally {
    await ctx.close();
  }
});
