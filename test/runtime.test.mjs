import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutoPlugin, isListening, sleep, startRuntime } from './helpers.mjs';

const echoHandler = (method, args) => ({ value: { method, args } });

test('runtime: standby at rest, wakes on demand, plugin auto-reconnects, stops when idle', async () => {
  const ctx = await startRuntime({ holdMs: 120, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler: echoHandler }).start();
  try {
    const initial = await ctx.runtime.status();
    assert.equal(initial.mode, 'standby');
    assert.equal(initial.running, false);
    assert.equal(initial.connected, false);
    assert.equal(initial.connections.length, 0);

    await sleep(120);
    assert.equal(await isListening(ctx.port), false, '静默时不应监听端口');
    assert.equal(plugin.id, null);

    const { result } = await ctx.runtime.call('get_metadata', { a: 1 });
    assert.equal(result.value.method, 'get_metadata');
    assert.equal(ctx.runtime.mode, 'owner');
    assert.equal(await isListening(ctx.port), true);
    const firstConnectionId = plugin.id;
    assert.ok(firstConnectionId);

    await sleep(500);
    assert.equal(await isListening(ctx.port), false, '空闲后应停止监听');
    assert.equal(ctx.runtime.mode, 'standby');
    assert.equal(plugin.id, null, '插件应回到待命');
    const idle = await ctx.runtime.status();
    assert.equal(idle.mode, 'standby');
    assert.equal(idle.connections.length, 0);

    // 第二次唤醒：新桥、新连接，插件自动重连
    const again = await ctx.runtime.call('get_metadata', { b: 2 });
    assert.equal(again.result.value.args.b, 2);
    assert.equal(ctx.runtime.mode, 'owner');
    assert.notEqual(plugin.id, firstConnectionId);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('runtime: without plugin rejects NO_CONNECTION after connectWaitMs and releases port after idle', async () => {
  const ctx = await startRuntime({ holdMs: 80, connectWaitMs: 200 });
  try {
    await assert.rejects(
      () => ctx.runtime.call('get_metadata', {}),
      (error) => error.code === 'NO_CONNECTION' && /WorkBuddy to Figma · Local/.test(error.message),
    );
    await sleep(350);
    assert.equal(ctx.runtime.mode, 'standby');
    assert.equal(await isListening(ctx.port), false);

    const probed = await ctx.runtime.status({ connect: true });
    assert.equal(probed.connected, false);
    assert.equal(probed.connectError.code, 'NO_CONNECTION');
    await sleep(350);
    assert.equal(await isListening(ctx.port), false, '探测失败后也应自动退出');
  } finally {
    await ctx.close();
  }
});

test('runtime: remembers selected file across idle restarts', async () => {
  const ctx = await startRuntime({ holdMs: 120, connectWaitMs: 1_500 });
  const alpha = await createAutoPlugin({ baseUrl: ctx.baseUrl, name: 'Alpha Design', fileKey: 'file-a', handler: () => ({ value: { file: 'alpha' } }) }).start();
  const beta = await createAutoPlugin({ baseUrl: ctx.baseUrl, name: 'Beta Design', fileKey: 'file-b', handler: () => ({ value: { file: 'beta' } }) }).start();
  try {
    const selected = await ctx.runtime.select('file-b');
    assert.equal(selected.activeConnectionId, beta.id);
    const first = await ctx.runtime.call('get_metadata', {});
    assert.equal(first.result.value.file, 'beta');

    await sleep(500);
    assert.equal(ctx.runtime.mode, 'standby');
    assert.equal(await isListening(ctx.port), false);

    // 按需重新唤醒后，即便两个文件重连顺序不确定，也应自动切回 Beta
    const second = await ctx.runtime.call('get_metadata', {});
    assert.equal(second.result.value.file, 'beta');
    const status = await ctx.runtime.status();
    assert.equal(status.activeConnectionId, beta.id);
    assert.equal(status.preferredSelection, 'Beta Design');
  } finally {
    await alpha.stop();
    await beta.stop();
    await ctx.close();
  }
});

test('runtime: second runtime reuses the owner bridge, then takes over after owner exits', async () => {
  const owner = await startRuntime({ holdMs: 5_000, connectWaitMs: 1_500 });
  const peer = await startRuntime({ port: owner.port, holdMs: 80, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({ baseUrl: owner.baseUrl, handler: () => ({ value: { via: 'plugin' } }) }).start();
  try {
    const first = await owner.runtime.call('get_metadata', {});
    assert.equal(first.result.value.via, 'plugin');
    assert.equal(owner.runtime.mode, 'owner');

    const shared = await peer.runtime.call('get_metadata', {});
    assert.equal(shared.result.value.via, 'plugin');
    assert.equal(peer.runtime.mode, 'client');
    const peerStatus = await peer.runtime.status();
    assert.equal(peerStatus.mode, 'client');
    assert.equal(peerStatus.connections.length, 1);

    await owner.runtime.shutdown();
    assert.equal(await isListening(owner.port), false);

    const orphan = await peer.runtime.status();
    assert.equal(orphan.mode, 'standby');
    assert.equal(orphan.connections.length, 0);

    // 对端退出后，客户端下一次调用自己按需建桥
    const takeover = await peer.runtime.call('get_metadata', {});
    assert.equal(takeover.result.value.via, 'plugin');
    assert.equal(peer.runtime.mode, 'owner');

    await sleep(400);
    assert.equal(await isListening(owner.port), false, 'peer 空闲后同样释放端口');
    assert.equal(peer.runtime.mode, 'standby');
  } finally {
    await plugin.stop();
    await owner.close();
    await peer.close();
  }
});

test('runtime: keeps one connection across a request and renews the hold window on each call', async () => {
  const ctx = await startRuntime({ holdMs: 400, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler: echoHandler }).start();
  try {
    await ctx.runtime.call('get_metadata', { step: 1 });
    const firstConnectionId = plugin.id;
    const receivedAfterFirst = plugin.received.length;
    assert.ok(firstConnectionId);
    assert.equal(await isListening(ctx.port), true);

    await sleep(250);
    const second = await ctx.runtime.call('get_metadata', { step: 2 });
    assert.equal(second.result.value.args.step, 2);
    assert.equal(plugin.id, firstConnectionId, '同一需求内的多次调用应复用同一连接');
    assert.equal(plugin.received.length, receivedAfterFirst + 1, '不应出现重连抖动');

    await sleep(250); // 距首次调用 ~500ms（已超过 400ms 窗口），但距第二次调用 ~250ms
    assert.equal(await isListening(ctx.port), true, '每次调用都应续期保持窗口');
    assert.equal(ctx.runtime.mode, 'owner');

    await sleep(330); // 距第二次调用 ~580ms > 400ms
    assert.equal(await isListening(ctx.port), false, '保持窗口到期后应自动释放端口');
    assert.equal(ctx.runtime.mode, 'standby');
    await sleep(80);
    assert.equal(plugin.id, null, '释放后插件应回到待命');
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('runtime: explicit release stops the bridge immediately and next call reconnects', async () => {
  const ctx = await startRuntime({ holdMs: 60_000, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler: echoHandler }).start();
  try {
    await ctx.runtime.call('get_metadata', {});
    const firstConnectionId = plugin.id;
    assert.equal(await isListening(ctx.port), true);

    const released = await ctx.runtime.release();
    assert.equal(released.ok, true);
    assert.equal(released.released, true);
    assert.equal(released.mode, 'standby');
    assert.equal(ctx.runtime.mode, 'standby');
    assert.equal(await isListening(ctx.port), false);

    const standby = await ctx.runtime.status();
    assert.equal(standby.mode, 'standby');
    assert.equal(standby.connections.length, 0);

    const again = await ctx.runtime.call('get_metadata', {});
    assert.equal(again.result.value.method, 'get_metadata');
    assert.equal(ctx.runtime.mode, 'owner');
    assert.notEqual(plugin.id, firstConnectionId);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('runtime: peer session activity keeps the owner bridge alive without flapping', async () => {
  const owner = await startRuntime({ holdMs: 400, connectWaitMs: 1_500 });
  const peer = await startRuntime({ port: owner.port, holdMs: 5_000, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({ baseUrl: owner.baseUrl, handler: echoHandler }).start();
  try {
    await owner.runtime.call('get_metadata', { from: 'owner' });
    await sleep(250);
    const viaPeer = await peer.runtime.call('get_metadata', { from: 'peer' });
    assert.equal(viaPeer.result.value.args.from, 'peer');
    assert.equal(peer.runtime.mode, 'client');

    await sleep(250); // 距 owner 上次调用 ~500ms > 400ms，但 peer 刚调用过
    assert.equal(await isListening(owner.port), true, '另一会话的调用不应被 owner 的保持窗口误断');
    assert.equal(owner.runtime.mode, 'owner');

    await sleep(450); // 距 peer 调用 ~700ms > 400ms
    assert.equal(await isListening(owner.port), false);
    assert.equal(owner.runtime.mode, 'standby');
    const orphan = await peer.runtime.status();
    assert.equal(orphan.mode, 'standby');
  } finally {
    await plugin.stop();
    await owner.close();
    await peer.close();
  }
});

test('runtime: cancelling an in-flight call releases the connection instead of holding it', async () => {
  const ctx = await startRuntime({ holdMs: 60_000, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({
    baseUrl: ctx.baseUrl,
    handler: async (method, args) => {
      if (args.slow) await sleep(300);
      return { value: { method, args } };
    },
  }).start();
  try {
    const controller = new AbortController();
    const pending = ctx.runtime.call('get_metadata', { slow: true }, { signal: controller.signal });
    const deadline = Date.now() + 800;
    while (!plugin.received.length && Date.now() < deadline) await sleep(10);
    assert.equal(plugin.received.length, 1);

    controller.abort();
    await assert.rejects(
      () => pending,
      (error) => error.code === 'CANCELLED',
    );
    assert.equal(ctx.runtime.mode, 'standby', '取消后应立即释放连接');
    assert.equal(await isListening(ctx.port), false);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('runtime: shutdownSync closes the listening socket as an abnormal-exit fallback', async () => {
  const ctx = await startRuntime({ holdMs: 60_000, connectWaitMs: 1_500 });
  const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler: echoHandler }).start();
  try {
    await ctx.runtime.call('get_metadata', {});
    assert.equal(await isListening(ctx.port), true);
    ctx.runtime.shutdownSync();
    await sleep(30);
    assert.equal(await isListening(ctx.port), false);
    assert.equal(ctx.runtime.mode, 'standby');
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});
