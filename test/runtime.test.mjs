import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutoPlugin, isListening, sleep, startRuntime } from './helpers.mjs';

const echoHandler = (method, args) => ({ value: { method, args } });

test('runtime: standby at rest, wakes on demand, plugin auto-reconnects, stops when idle', async () => {
  const ctx = await startRuntime({ idleMs: 120, connectWaitMs: 1_500 });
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
  const ctx = await startRuntime({ idleMs: 80, connectWaitMs: 200 });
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
  const ctx = await startRuntime({ idleMs: 120, connectWaitMs: 1_500 });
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
  const owner = await startRuntime({ idleMs: 5_000, connectWaitMs: 1_500 });
  const peer = await startRuntime({ port: owner.port, idleMs: 80, connectWaitMs: 1_500 });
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
