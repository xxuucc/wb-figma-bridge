import { NO_CONNECTION_MESSAGE, SERVER_NAME } from './bridge.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createBridgeClient({ baseUrl, token, timeoutMs = 30_000 }) {
  async function post(pathname, body, { timeout = timeoutMs, signal = null } = {}) {
    if (signal?.aborted) {
      const error = new Error('请求已取消');
      error.code = 'CANCELLED';
      throw error;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let response;
    try {
      response = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        const cancelled = new Error('请求已取消');
        cancelled.code = 'CANCELLED';
        throw cancelled;
      }
      const wrapped = new Error(`无法连接本地桥接服务（${baseUrl}）：${error.message}`);
      wrapped.code = 'BRIDGE_UNREACHABLE';
      throw wrapped;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const wrapped = new Error(data?.error || `桥接服务返回 HTTP ${response.status}`);
      wrapped.code = response.status === 401 ? 'AUTH' : 'BRIDGE_HTTP';
      throw wrapped;
    }
    return data;
  }

  async function verify() {
    const data = await post('/status', {}, { timeout: 5000 });
    if (!data || data.name !== SERVER_NAME) {
      const error = new Error(`${baseUrl} 上运行的不是 ${SERVER_NAME}`);
      error.code = 'PORT_TAKEN';
      throw error;
    }
    return data;
  }

  return {
    mode: 'client',
    async call(method, args = {}, options = {}) {
      const timeout = (options.timeoutMs ?? 0) || 60_000;
      const data = await post(
        '/call',
        { method, args, timeoutMs: options.timeoutMs, connectionId: options.connectionId },
        { timeout: timeout + 15_000, signal: options.signal },
      );
      if (!data?.ok) {
        const error = new Error(data?.error || '桥接调用失败');
        error.code = data?.code || 'BRIDGE_ERROR';
        if (data?.details !== undefined) error.details = data.details;
        throw error;
      }
      return { jobId: data.jobId, result: data.result };
    },
    status(options = {}) {
      return post('/status', options.touch ? { touch: true } : {}, { signal: options.signal });
    },
    async select(selector, options = {}) {
      const data = await post('/select', { connection: selector }, { signal: options.signal });
      if (!data?.ok) {
        const error = new Error(data?.error || '选择连接失败');
        error.code = data?.code || 'SELECT_FAILED';
        throw error;
      }
      return data;
    },
    verify,
    async waitForConnection(timeoutMs = 6000, signal = null) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      for (;;) {
        if (signal?.aborted) {
          const error = new Error('请求已取消');
          error.code = 'CANCELLED';
          throw error;
        }
        const data = await post('/status', {}, { timeout: 5000, signal });
        if (Array.isArray(data?.connections) && data.connections.length) return data.connections;
        const left = deadline - Date.now();
        if (left <= 0) {
          const error = new Error(NO_CONNECTION_MESSAGE);
          error.code = 'NO_CONNECTION';
          throw error;
        }
        await sleep(Math.min(200, left));
      }
    },
  };
}
