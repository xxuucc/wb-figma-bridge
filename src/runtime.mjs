import { SERVER_NAME, bridgeError, createBridge } from './bridge.mjs';
import { createBridgeClient } from './bridge-client.mjs';
import { DEFAULT_CONNECT_WAIT_MS, DEFAULT_IDLE_MS } from './config.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const STANDBY_NOTE = '按需桥未运行：没有后台任务。调用任意 figma_* 工具会自动启动桥并连接 Figma 插件，空闲后自动退出。';

function matchesSelection(conn, preferred) {
  if (!conn || !preferred) return false;
  if (preferred.fileKey && conn.fileKey) return conn.fileKey === preferred.fileKey;
  if (preferred.name && conn.name) return conn.name === preferred.name;
  return Boolean(preferred.id) && preferred.id === conn.id;
}

/**
 * 按需桥运行时：静默时零监听、零定时器；第一次工具调用才创建 HTTP 桥，
 * 等插件自动重连，空闲 idleMs 后自动关闭并释放端口。
 */
export function createRuntime({ config, token, log = () => {}, createBridgeImpl = createBridge, createClientImpl = createBridgeClient }) {
  const idleMs = Number.isFinite(config.idleMs) ? config.idleMs : DEFAULT_IDLE_MS;
  const connectWaitMs = Number.isFinite(config.connectWaitMs) ? config.connectWaitMs : DEFAULT_CONNECT_WAIT_MS;

  let current = null; // { mode: 'owner' | 'client', bridge }
  let starting = null;
  let stopping = null;
  let idleTimer = null;
  let activeOps = 0;
  let lastActivityAt = 0;
  let preferred = null; // { id, fileKey, name }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (!current || current.mode !== 'owner' || activeOps > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      void stopIfIdle();
    }, idleMs);
    idleTimer.unref?.();
  }

  function touch() {
    lastActivityAt = Date.now();
    armIdleTimer();
  }

  async function stopIfIdle() {
    if (activeOps > 0 || current?.mode !== 'owner') return;
    const bridgeStatus = current.bridge.status();
    if (bridgeStatus.pending || bridgeStatus.queueLength > 0) {
      armIdleTimer();
      return;
    }
    const owned = current.bridge;
    current = null;
    log('idle: on-demand bridge stopped, port released');
    stopping = owned
      .stop()
      .catch(() => {})
      .finally(() => {
        stopping = null;
      });
    await stopping;
  }

  async function ensureStarted() {
    if (stopping) await stopping;
    if (current) return current;
    if (starting) return starting;
    starting = (async () => {
      const owned = createBridgeImpl({ token, port: config.port, host: config.host, logDir: config.requestsDir, log });
      try {
        await owned.start();
        current = { mode: 'owner', bridge: owned };
        log(`bridge started on demand on http://${config.host}:${owned.port}`);
        return current;
      } catch (error) {
        if (error?.code !== 'EADDRINUSE') throw error;
        const client = createClientImpl({ baseUrl: config.baseUrl, token });
        try {
          await client.verify();
        } catch (probeError) {
          throw bridgeError('PORT_TAKEN', `端口 ${config.port} 已被其它程序占用，且不是 ${SERVER_NAME}：${probeError.message}`);
        }
        current = { mode: 'client', bridge: client };
        log(`reusing on-demand bridge from another session on port ${config.port}`);
        return current;
      }
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  async function restoreSelection(handle) {
    const bridge = handle.bridge;
    const find = async () => {
      const bridgeStatus = await bridge.status();
      const connections = bridgeStatus.connections || [];
      const active = connections.find((conn) => conn.id === bridgeStatus.activeConnectionId);
      if (active && matchesSelection(active, preferred)) return { active: true, connection: active };
      const match = connections.find((conn) => matchesSelection(conn, preferred));
      return match ? { active: false, connection: match } : null;
    };
    let found = await find();
    // 多文件时各插件重连顺序不确定，留一小段窗口等目标文件接上
    const deadline = Date.now() + 600;
    while (!found && Date.now() < deadline) {
      await sleep(120);
      found = await find();
    }
    if (found && !found.active) {
      try {
        await bridge.select(found.connection.id);
      } catch {
        /* 目标文件可能已关闭，保持当前活动文件 */
      }
    }
  }

  async function ensureConnected(handle) {
    const bridge = handle.bridge;
    const bridgeStatus = await bridge.status();
    if (!bridgeStatus.connections?.length) await bridge.waitForConnection(connectWaitMs);
    if (preferred) await restoreSelection(handle);
  }

  async function withHandle(fn, { connect = true } = {}) {
    activeOps += 1;
    clearIdleTimer();
    try {
      const handle = await ensureStarted();
      if (connect) await ensureConnected(handle);
      return await fn(handle);
    } catch (error) {
      // 另一个会话的按需桥空闲退出了：本次报错，下一次调用重新建桥
      if (error?.code === 'BRIDGE_UNREACHABLE' && current?.mode === 'client') current = null;
      throw error;
    } finally {
      activeOps -= 1;
      touch();
    }
  }

  async function call(method, args = {}, options = {}) {
    return withHandle((handle) => handle.bridge.call(method, args, options));
  }

  async function select(selector) {
    return withHandle(async (handle) => {
      let result;
      try {
        result = await handle.bridge.select(selector);
      } catch (error) {
        if (error?.code !== 'NOT_FOUND') throw error;
        // 多文件时其它插件可能还在重连：在连接等待预算内重试
        const deadline = Date.now() + connectWaitMs;
        while (!result && Date.now() < deadline) {
          await sleep(120);
          try {
            result = await handle.bridge.select(selector);
          } catch (retryError) {
            if (retryError?.code !== 'NOT_FOUND') throw retryError;
          }
        }
        if (!result) throw error;
      }
      if (result?.connection) {
        preferred = {
          id: result.connection.id,
          fileKey: result.connection.fileKey ?? null,
          name: result.connection.name ?? null,
        };
      }
      return result;
    });
  }

  function runtimeFields() {
    return {
      mode: current?.mode ?? 'standby',
      running: Boolean(current),
      idleMs,
      connectWaitMs,
      baseUrl: config.baseUrl,
      port: config.port,
      lastActivityAt: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
      preferredSelection: preferred ? preferred.name || preferred.fileKey || null : null,
    };
  }

  function standbyStatus(connectError) {
    return {
      ok: true,
      ...runtimeFields(),
      connected: false,
      activeConnectionId: null,
      connections: [],
      pending: null,
      queueLength: 0,
      ...(connectError ? { connectError } : {}),
      note: STANDBY_NOTE,
    };
  }

  async function status({ connect = false } = {}) {
    let connectError = null;
    if (connect) {
      try {
        await withHandle(async () => {}, { connect: true });
      } catch (error) {
        connectError = { code: error?.code || 'ERROR', message: String(error?.message || error) };
      }
    }
    if (!current) return standbyStatus(connectError);
    let bridgeStatus;
    try {
      bridgeStatus = await current.bridge.status();
    } catch (error) {
      if (error?.code !== 'BRIDGE_UNREACHABLE') throw error;
      current = null;
      return standbyStatus(connectError);
    }
    return {
      ok: true,
      ...bridgeStatus,
      ...runtimeFields(),
      connected: (bridgeStatus.connections?.length ?? 0) > 0,
      ...(connectError ? { connectError } : {}),
    };
  }

  async function shutdown() {
    clearIdleTimer();
    if (stopping) await stopping;
    const handle = current;
    current = null;
    if (handle?.mode === 'owner') {
      try {
        await handle.bridge.stop();
      } catch {
        /* ignore */
      }
    }
  }

  return {
    call,
    select,
    status,
    shutdown,
    get mode() {
      return current?.mode ?? 'standby';
    },
    get idleMs() {
      return idleMs;
    },
    get connectWaitMs() {
      return connectWaitMs;
    },
  };
}
