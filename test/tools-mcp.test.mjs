import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createBridgeClient } from '../src/bridge-client.mjs';
import { createMcpHandler } from '../src/mcp.mjs';
import { createTools } from '../src/tools.mjs';
import { createAutoPlugin, createFakePlugin, isListening, post, sleep, startBridge, startRuntime, TOKEN } from './helpers.mjs';

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function handler(method, args) {
  switch (method) {
    case 'get_metadata':
      return { value: { pages: [{ id: '0:1', name: 'Page 1' }], currentPage: { id: '0:1', name: 'Page 1', children: [{ id: '1:2', name: 'Frame', type: 'FRAME' }] } } };
    case 'get_selection':
      return { value: { page: { id: '0:1', name: 'Page 1' }, selection: [{ id: '1:2', name: 'Frame', type: 'FRAME' }] } };
    case 'get_screenshot':
      return {
        value: { id: args.nodeId, name: 'Frame', originalWidth: 390, originalHeight: 844, width: 390, height: 844, bytes: 70 },
        images: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG }],
      };
    case 'use_figma':
      if (String(args.code || '').includes('boom')) throw new Error('script failed: boom');
      return { value: { changed: 1 }, verification: { state: 'not-requested' }, images: [] };
    case 'batch_edit':
      return { value: { applied: args.ops.length } };
    case 'rollback':
      return { value: { rolledBack: true, operationId: args.operationId } };
    case 'get_design_context':
      return { value: { huge: 'x'.repeat(80_000) } };
    default:
      return { value: { method, args } };
  }
}

test('tools: status stays standby without waking the bridge; probe/connect wakes it on demand', async () => {
  const ctx = await startRuntime({ holdMs: 120, connectWaitMs: 1_000 });
  const tools = createTools({ runtime: ctx.runtime, config: ctx.config, cwd: ctx.dir });
  assert.equal(tools.definitions.length, 9);
  try {
    const offline = JSON.parse((await tools.invoke('figma_status', {})).text);
    assert.equal(offline.ok, true);
    assert.equal(offline.mode, 'standby');
    assert.equal(offline.running, false);
    assert.equal(offline.connections.length, 0);
    // 只读状态不会唤醒按需桥：端口仍未监听
    assert.equal(await isListening(ctx.port), false);

    const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler }).start();
    const online = await tools.invoke('figma_status', { probe: true });
    assert.equal(online.isError, false);
    const data = JSON.parse(online.text);
    assert.equal(data.mode, 'owner');
    assert.equal(data.connections.length, 1);
    assert.equal(data.probe.currentPage.name, 'Page 1');

    const read = JSON.parse((await tools.invoke('figma_read', { method: 'get_metadata', args: { nodeId: '1:2' } })).text);
    assert.equal(read.ok, true);
    assert.equal(read.value.currentPage.name, 'Page 1');
    assert.match(read.operationId, /^[0-9a-f-]{36}$/);
    await plugin.stop();

    // 保持窗口到期后自动退出
    await sleep(400);
    assert.equal(await isListening(ctx.port), false);
    const idle = JSON.parse((await tools.invoke('figma_status', {})).text);
    assert.equal(idle.mode, 'standby');
    assert.equal(idle.connections.length, 0);
  } finally {
    await ctx.close();
  }
});

test('tools: figma_disconnect releases the held connection immediately; next call reconnects', async () => {
  const ctx = await startRuntime({ holdMs: 5_000, connectWaitMs: 1_000 });
  const tools = createTools({ runtime: ctx.runtime, config: ctx.config, cwd: ctx.dir });
  const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler }).start();
  try {
    const read = JSON.parse((await tools.invoke('figma_read', { method: 'get_metadata' })).text);
    assert.equal(read.ok, true);
    assert.equal(ctx.runtime.mode, 'owner');
    assert.equal(await isListening(ctx.port), true);
    const firstConnectionId = plugin.id;

    const disconnected = await tools.invoke('figma_disconnect', {});
    assert.equal(disconnected.isError, false);
    const result = JSON.parse(disconnected.text);
    assert.equal(result.ok, true);
    assert.equal(result.released, true);
    assert.equal(result.mode, 'standby');
    assert.equal(ctx.runtime.mode, 'standby');
    assert.equal(await isListening(ctx.port), false);
    await sleep(80);
    assert.equal(plugin.id, null, '插件应回到待命');

    const again = JSON.parse((await tools.invoke('figma_read', { method: 'get_metadata' })).text);
    assert.equal(again.ok, true);
    assert.equal(ctx.runtime.mode, 'owner');
    assert.notEqual(plugin.id, firstConnectionId);
    assert.equal(await isListening(ctx.port), true);
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('tools: NO_CONNECTION error carries actionable hint and leaves no background service', async () => {
  const ctx = await startRuntime({ holdMs: 100, connectWaitMs: 150 });
  const tools = createTools({ runtime: ctx.runtime, config: ctx.config, cwd: ctx.dir });
  try {
    const result = await tools.invoke('figma_read', {});
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.text);
    assert.equal(payload.code, 'NO_CONNECTION');
    assert.match(payload.hint, /WorkBuddy to Figma · Local/);
    await sleep(300);
    assert.equal(await isListening(ctx.port), false);
  } finally {
    await ctx.close();
  }
});

test('tools: use/edit/rollback/screenshot/truncation/call', async () => {
  const ctx = await startRuntime({ holdMs: 5_000 });
  const tools = createTools({ runtime: ctx.runtime, config: ctx.config, cwd: ctx.dir });
  const plugin = await createAutoPlugin({ baseUrl: ctx.baseUrl, handler }).start();
  try {
    const used = JSON.parse((await tools.invoke('figma_use', { code: 'return {ok:true}', trackCreated: true })).text);
    assert.equal(used.ok, true);
    assert.equal(used.value.changed, 1);
    assert.match(used.operationId, /^[0-9a-f-]{36}$/);

    const failed = await tools.invoke('figma_use', { code: 'throw new Error("boom")' });
    assert.equal(failed.isError, true);
    assert.equal(JSON.parse(failed.text).code, 'PLUGIN_ERROR');

    const edited = JSON.parse((await tools.invoke('figma_edit', { ops: [{ type: 'set_text', nodeId: '1:2', text: 'hi' }] })).text);
    assert.equal(edited.value.applied, 1);

    const rolled = JSON.parse((await tools.invoke('figma_rollback', { operationId: used.operationId })).text);
    assert.equal(rolled.value.rolledBack, true);
    assert.equal(rolled.value.operationId, used.operationId);

    const shot = JSON.parse((await tools.invoke('figma_screenshot', { nodeId: '1:2' })).text);
    assert.equal(shot.images.length, 1);
    assert.equal(shot.images[0].mimeType, 'image/png');
    assert.equal(fs.readFileSync(shot.images[0].path).length, Buffer.from(TINY_PNG, 'base64').length);
    assert.equal(shot.value.originalWidth, 390);

    const shotFromSelection = JSON.parse((await tools.invoke('figma_screenshot', { path: path.join(ctx.dir, 'custom', 'out.png') })).text);
    assert.equal(shotFromSelection.images[0].path, path.join(ctx.dir, 'custom', 'out.png'));
    assert.ok(fs.existsSync(shotFromSelection.images[0].path));

    const truncated = JSON.parse((await tools.invoke('figma_read', { method: 'get_design_context', args: { nodeId: '1:2' }, maxChars: 3000 })).text);
    assert.equal(truncated.truncated, true);
    assert.ok(fs.existsSync(truncated.fullResultPath));
    assert.ok(fs.statSync(truncated.fullResultPath).size > 80_000);

    const badMethod = await tools.invoke('figma_call', { method: 'nope' });
    assert.equal(badMethod.isError, true);
    assert.equal(JSON.parse(badMethod.text).code, 'BAD_METHOD');

    const generic = JSON.parse((await tools.invoke('figma_call', { method: 'resolve_fonts', args: { fonts: [] } })).text);
    assert.equal(generic.value.method, 'resolve_fonts');
  } finally {
    await plugin.stop();
    await ctx.close();
  }
});

test('client mode: second MCP process reuses the running bridge over /call', async () => {
  const ctx = await startBridge();
  const plugin = createFakePlugin({ baseUrl: ctx.baseUrl, handler });
  try {
    await plugin.start();
    const client = createBridgeClient({ baseUrl: ctx.baseUrl, token: TOKEN });
    const status = await client.verify();
    assert.equal(status.name, 'wb-figma-bridge');

    const { jobId, result } = await client.call('get_metadata', {});
    assert.match(jobId, /^[0-9a-f-]{36}$/);
    assert.equal(result.value.currentPage.name, 'Page 1');

    const selected = await client.select(plugin.id);
    assert.equal(selected.activeConnectionId, plugin.id);

    const viaHttp = await post(ctx.baseUrl, '/call', { method: 'get_metadata', args: {} });
    assert.equal(viaHttp.data.ok, true);
    assert.equal(viaHttp.data.result.value.currentPage.name, 'Page 1');

    const refused = await post(ctx.baseUrl, '/call', { method: 'get_metadata' }, 'c'.repeat(64));
    assert.equal(refused.status, 401);
    await plugin.stop();
  } finally {
    await ctx.close();
  }
});

test('MCP handler: initialize, tools/list, tools/call, unknown method', async () => {
  const ctx = await startRuntime({ holdMs: 5_000 });
  const tools = createTools({ runtime: ctx.runtime, config: ctx.config, cwd: ctx.dir });
  const mcp = createMcpHandler({ tools });
  try {
    const init = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'figma-local');
    assert.equal(init.result.capabilities.tools.listChanged, false);

    assert.equal(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

    const list = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((tool) => tool.name), [
      'figma_status',
      'figma_disconnect',
      'figma_select',
      'figma_read',
      'figma_use',
      'figma_edit',
      'figma_screenshot',
      'figma_rollback',
      'figma_call',
    ]);

    const call = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'figma_status', arguments: {} } });
    assert.equal(call.result.isError, undefined);
    assert.equal(JSON.parse(call.result.content[0].text).ok, true);

    const unknownTool = await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } });
    assert.equal(unknownTool.error.code, -32602);

    const unknownMethod = await mcp.handle({ jsonrpc: '2.0', id: 5, method: 'nope' });
    assert.equal(unknownMethod.error.code, -32601);

    const ping = await mcp.handle({ jsonrpc: '2.0', id: 6, method: 'ping' });
    assert.deepEqual(ping.result, {});
  } finally {
    await ctx.close();
  }
});

test('MCP handler: cancellation aborts in-flight tool and suppresses the response', async () => {
  let receivedSignal = null;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const tools = {
    definitions: [{ name: 'slow_tool', inputSchema: { type: 'object', properties: {} } }],
    invoke(name, args, options = {}) {
      receivedSignal = options.signal;
      return new Promise((resolve, reject) => {
        markStarted();
        receivedSignal.addEventListener(
          'abort',
          () => {
            const error = new Error('cancelled');
            error.code = 'CANCELLED';
            reject(error);
          },
          { once: true },
        );
      });
    },
  };
  const mcp = createMcpHandler({ tools });
  const pending = mcp.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } });
  await started;
  assert.ok(receivedSignal);
  const cancelled = await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'user stop' } });
  assert.equal(cancelled, null);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(await pending, null, '已取消的请求不应再回复');
});
