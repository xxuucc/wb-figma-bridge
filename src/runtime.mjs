import { SERVER_NAME, bridgeError, createBridge } from './bridge.mjs';
import { createBridgeClient } from './bridge-client.mjs';
import { DEFAULT_CONNECT_WAIT_MS, DEFAULT_HOLD_MS } from './config.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 显式释放/取消时，若桥内仍有别的会话在排队/执行，短暂让出后重试退出
const RELEASE_DRAIN_MS = 250;

const STANDBY_NOTE =
  '按需桥未运行：没有后台任务。调用任意 figma_* 工具会自动启动桥并连接 Figma 插件；同一次需求内的多次调用会复用同一连接（保持窗口内不重连），需求结束（figma_disconnect 主动释放，或保持窗口到期）后自动退出。';

function matchesSelection(conn, preferred) {
  if (!conn || !preferred) return false;
  if (preferred.fileKey && conn.fileKey) return conn.fileKey === preferred.fileKey;
  if (preferred.name && conn.name) return conn.name === preferred.name;
  return Boolean(preferred.id) && preferred.id === conn.id;
}

/**
 * 按需桥运行时（请求级连接保持）：
 * - 静默时零监听、零定时器；
 * - 一次 AI 需求内首次 figma 调用才创建 HTTP 桥，等待插件自动重连；
 * - 同一需求内每次调用都会续期“保持窗口”（默认 120s），不会在调用之间反复断开重连；
 * - 主动释放（figma_disconnect）、取消、连接失败、保持窗口到期、进程退出时都会关闭桥并释放端口。
 */
export function createRuntime({ config, token, log = () => {}, createBridgeImpl = createBridge, createClientImpl = createBridgeClient }) {
  const holdMs = Number.isFinite(config.holdMs)
    ? config.holdMs
    : Number.isFinite(config.idleMs)
      ? config.idleMs
      : DEFAULT_HOLD_MS;
  const connectWaitMs = Number.isFinite(config.connectWaitMs) ? config.connectWaitMs : DEFAULT_CONNECT_WAIT_MS;

  let current = null; // { mode: 'owner' | 'client', bridge }
  let starting = null;
  let stopping = null;
  let idleTimer = null;
  let activeOps = 0;
  let lastActivityAt = 0;
  let holdStartedAt = 0;
  let releaseRequested = null; // 'explicit' | 'cancelled' | 'no-connection' | 'shutdown' | null
  let preferred = null; // { id, fileKey, name }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdleTimer(delay = holdMs) {
    clearIdleTimer();
    if (!current || current.mode !== 'owner' || activeOps > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      void stopIfIdle();
    }, Math.max(0, delay));
    idleTimer.unref?.();
  }

  async function stopIfIdle() {
    if (activeOps > 0 || current?.mode !== 'owner') return;
    const handle = current;
    const bridgeStatus = handle.bridge.status();
    if (releaseRequested) {
      // 主动释放/取消：先等进行中的桥接任务收尾，不打断别的会话已派发的调用
      if (bridgeStatus.pending || bridgeStatus.queueLength > 0) {
        armIdleTimer(RELEASE_DRAIN_MS);
        return;
      }
    } else {
      // 保持窗口：别的会话经 client 模式调用也会刷新桥上的 lastWorkAtMs，避免误伤
      const effective = Math.max(lastActivityAt, Number(bridgeStatus.lastWorkAtMs) || 0);
      const remaining = holdMs - (Date.now() - effective);
      if (remaining > 0) {
        armIdleTimer(remaining);
        return;
      }
      if (bridgeStatus.pending || bridgeStatus.queueLength > 0) {
        armIdleTimer(RELEASE_DRAIN_MS);
        return;
      }
    }
    const reason = releaseRequested || 'hold-window-expired';
    current = null;
    holdStartedAt = 0;
    releaseRequested = null;
    log(`on-demand bridge stopped (${reason}), port released`);
    stopping = handle.bridge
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
        holdStartedAt = Date.now();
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
        holdStartedAt = Date.now();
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

  async function restoreSelection(handle, signal) {
    const bridge = handle.bridge;
    const find = async () => {
      if (signal?.aborted) throw bridgeError('CANCELLED', '请求已取消');
      const bridgeStatus = await bridge.status({ signal });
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
      if (signal?.aborted) throw bridgeError('CANCELLED', '请求已取消');
      found = await find();
    }
    if (found && !found.active) {
      try {
        await bridge.select(found.connection.id, { signal });
      } catch {
        /* 目标文件可能已关闭，保持当前活动文件 */
      }
    }
  }

  async function ensureConnected(handle, signal) {
    const bridge = handle.bridge;
    const bridgeStatus = await bridge.status({ signal });
    if (!bridgeStatus.connections?.length) await bridge.waitForConnection(connectWaitMs, signal);
    if (preferred) await restoreSelection(handle, signal);
  }

  async function withHandle(fn, { connect = true, signal = null } = {}) {
    if (signal?.aborted) {
      // 调用开始前就已取消（例如一个工具内部连续两次桥调用之间被取消）：释放并停止保持
      if (!releaseRequested) releaseRequested = 'cancelled';
      clearIdleTimer();
      if (activeOps === 0 && current?.mode === 'owner') await stopIfIdle();
      throw bridgeError('CANCELLED', '请求已取消');
    }
    activeOps += 1;
    clearIdleTimer();
    // 新调用到来：取消尚未执行的释放标记，继续复用/重新建立同一需求内的连接
    releaseRequested = null;
    let releaseReason = null;
    try {
      const handle = await ensureStarted();
      if (signal?.aborted) throw bridgeError('CANCELLED', '请求已取消');
      if (connect) await ensureConnected(handle, signal);
      if (signal?.aborted) throw bridgeError('CANCELLED', '请求已取消');
      return await fn(handle);
    } catch (error) {
      // 另一个会话的按需桥已退出：本次报错，下一次调用重新建桥
      if (error?.code === 'BRIDGE_UNREACHABLE' && current?.mode === 'client') {
        current = null;
        holdStartedAt = 0;
      }
      if (error?.code === 'CANCELLED' || signal?.aborted) releaseReason = 'cancelled';
      else if (error?.code === 'NO_CONNECTION') releaseReason = 'no-connection';
      throw error;
    } finally {
      activeOps -= 1;
      lastActivityAt = Date.now();
      if (releaseReason && !releaseRequested) releaseRequested = releaseReason;
      if (releaseRequested) {
        // 已请求释放（取消/连接失败/显式释放）：等最后一个进行中的调用结束后立即停桥
        clearIdleTimer();
        if (activeOps === 0 && current?.mode === 'owner') await stopIfIdle();
      } else {
        // 续期保持窗口：本次需求内后续调用只要落在窗口内就复用同一连接
        armIdleTimer(holdMs);
      }
    }
  }

  async function call(method, args = {}, options = {}) {
    return withHandle((handle) => handle.bridge.call(method, args, options), { signal: options.signal });
  }

  async function select(selector, options = {}) {
    const signal = options.signal ?? null;
    return withHandle(
      async (handle) => {
        let result;
        try {
          result = await handle.bridge.select(selector, { signal });
        } catch (error) {
          if (error?.code !== 'NOT_FOUND') throw error;
          // 多文件时其它插件可能还在重连：在连接等待预算内重试
          const deadline = Date.now() + connectWaitMs;
          while (!result && Date.now() < deadline) {
            if (signal?.aborted) throw bridgeError('CANCELLED', '请求已取消');
            await sleep(120);
            try {
              result = await handle.bridge.select(selector, { signal });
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
      },
      { signal },
    );
  }

  /**
   * 主动结束本次连接会话：立即停掉自己持有的按需桥并释放端口（Figma 插件回到待命）。
   * 若当前只是复用别的会话的桥（client 模式），不越权关闭对方进程，只解除本会话保持。
   */
  async function release({ reason = 'explicit' } = {}) {
    clearIdleTimer();
    if (stopping) await stopping;
    if (!current) {
      releaseRequested = null;
      return { ok: true, released: false, mode: 'standby', note: '按需桥未运行（已处于待命），没有连接需要释放' };
    }
    const mode = current.mode;
    if (mode !== 'owner') {
      releaseRequested = reason;
      return {
        ok: true,
        released: false,
        mode,
        note: '当前按需桥由其它会话持有；已解除本会话的保持，对方会话释放或退出后桥会自动关闭',
      };
    }
    releaseRequested = reason;
    if (activeOps > 0) {
      return {
        ok: true,
        released: false,
        releasing: true,
        mode,
        note: '正在等待进行中的 Figma 调用结束，随后立即释放连接',
      };
    }
    await stopIfIdle();
    if (!current) {
      return { ok: true, released: true, mode: 'standby', note: '已释放连接并停止按需桥，Figma 插件将回到待命' };
    }
    return {
      ok: true,
      released: false,
      releasing: true,
      mode,
      note: '等待进行中的桥接任务完成后释放连接',
    };
  }

  function runtimeFields() {
    return {
      mode: current?.mode ?? 'standby',
      running: Boolean(current),
      holdMs,
      connectWaitMs,
      baseUrl: config.baseUrl,
      port: config.port,
      lastActivityAt: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
      holdStartedAt: holdStartedAt ? new Date(holdStartedAt).toISOString() : null,
      releasing: Boolean(releaseRequested),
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

  async function status({ connect = false, signal = null } = {}) {
    let connectError = null;
    if (connect) {
      try {
        await withHandle(async () => {}, { connect: true, signal });
      } catch (error) {
        connectError = { code: error?.code || 'ERROR', message: String(error?.message || error) };
      }
    }
    if (!current) return standbyStatus(connectError);
    // 只读 status 也是本次需求内的 figma_* 调用：续期保持窗口（释放进行中时不续期）
    if (!releaseRequested && activeOps === 0) {
      lastActivityAt = Date.now();
      armIdleTimer(holdMs);
    }
    let bridgeStatus;
    try {
      // client 模式调用 /status 时带上 touch：让持有方知道本会话仍在用连接，避免其保持窗口误关
      bridgeStatus = await current.bridge.status({ signal, touch: !releaseRequested && activeOps === 0 });
    } catch (error) {
      if (error?.code !== 'BRIDGE_UNREACHABLE') throw error;
      current = null;
      holdStartedAt = 0;
      releaseRequested = null;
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

  /** 进程退出/异常终止时：尽力立即关闭端口并拒绝挂起任务（不依赖事件循环继续运行）。 */
  function shutdownSync() {
    clearIdleTimer();
    const handle = current;
    current = null;
    holdStartedAt = 0;
    releaseRequested = null;
    if (handle?.mode === 'owner') {
      try {
        handle.bridge.closeSync?.();
      } catch {
        /* ignore */
      }
    }
  }

  async function shutdown() {
    clearIdleTimer();
    releaseRequested = 'shutdown';
    if (starting) {
      try {
        await starting;
      } catch {
        /* ignore */
      }
    }
    if (stopping) await stopping;
    const handle = current;
    current = null;
    holdStartedAt = 0;
    releaseRequested = null;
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
    release,
    shutdown,
    shutdownSync,
    get mode() {
      return current?.mode ?? 'standby';
    },
    get holdMs() {
      return holdMs;
    },
    get idleMs() {
      return holdMs;
    },
    get connectWaitMs() {
      return connectWaitMs;
    },
  };
}
