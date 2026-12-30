import readline from 'node:readline';

export const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'figma-local', version: '1.2.0' };
const INSTRUCTIONS = [
  'figma-local 通过按需本机桥接操作 Figma 桌面端当前打开的文档（Figma Plugin API，免费，无需 Figma 付费席位）。',
  '按需连接：没有常驻后台服务，也不需要用户先手动启动任何进程。直接调用 figma_* 工具即可——首次调用会拉起本地桥并等待插件自动重连；同一次用户需求内的后续调用复用同一连接（保持窗口默认 120 秒，每次调用续期），不会在多次工具调用之间反复断开重连。',
  '需求全部完成、确定不再操作 Figma 时，在最终答复前调用一次 figma_disconnect 可立即释放连接让插件回到待命；不调用也会在保持窗口到期后自动释放。不要在需求中途调用 figma_disconnect。',
  '使用顺序：需要探测时 figma_status({connect:true}) → 只读定位（figma_read，先钉 nodeId）→ 一次批量写入（figma_use / figma_edit）→ 校验（figma_read 或 figma_screenshot）。',
  '结果过大时工具会落盘并返回 fullResultPath；截图只返回本地文件路径。不要整页加载或返回整棵节点树。',
  '仅当返回 NO_CONNECTION 时，才需要用户在 Figma 桌面端打开目标文件并运行一次插件「WorkBuddy to Figma · Local」；不要反复重试。',
].join('\n');

function reply(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorReply(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

export function createMcpHandler({ tools, serverInfo = SERVER_INFO, instructions = INSTRUCTIONS }) {
  const toolNames = new Set(tools.definitions.map((tool) => tool.name));
  const inFlight = new Map(); // request id -> AbortController

  async function handle(message) {
    if (!message || typeof message !== 'object') return null;
    const { id, method, params } = message;
    const hasId = id !== undefined && id !== null;
    if (typeof method !== 'string') return hasId ? errorReply(id, -32600, 'Invalid Request') : null;

    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
        return reply(id, {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions,
        });
      }
      case 'notifications/initialized':
      case 'notifications/roots/list_changed':
        return null;
      case 'notifications/cancelled': {
        // 客户端取消（如用户点击停止）：中止正在等待的 Figma 调用；运行时会在调用结束后释放连接
        const controller = inFlight.get(params?.requestId);
        if (controller) controller.abort();
        return null;
      }
      case 'ping':
        return hasId ? reply(id, {}) : null;
      case 'tools/list':
        return hasId ? reply(id, { tools: tools.definitions }) : null;
      case 'tools/call': {
        const name = params?.name;
        if (!toolNames.has(name)) return hasId ? errorReply(id, -32602, `Unknown tool: ${name}`) : null;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const controller = new AbortController();
        if (hasId) inFlight.set(id, controller);
        try {
          const { text, isError } = await tools.invoke(name, args, { signal: controller.signal });
          if (controller.signal.aborted) return null; // 已取消的请求不再回复
          return hasId ? reply(id, { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }) : null;
        } catch (error) {
          if (controller.signal.aborted) return null;
          return hasId ? reply(id, { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(error?.message || error) }) }], isError: true }) : null;
        } finally {
          if (hasId && inFlight.get(id) === controller) inFlight.delete(id);
        }
      }
      case 'resources/list':
        return hasId ? reply(id, { resources: [] }) : null;
      case 'prompts/list':
        return hasId ? reply(id, { prompts: [] }) : null;
      default:
        return hasId ? errorReply(id, -32601, `Method not found: ${method}`) : null;
    }
  }

  return { handle };
}

export function attachStdio(handler, { input = process.stdin, output = process.stdout, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      log(`[figma-local] ignored non-JSON line from stdin (${trimmed.slice(0, 80)})`);
      return;
    }
    Promise.resolve(handler.handle(message))
      .then((response) => {
        if (response) output.write(`${JSON.stringify(response)}\n`);
      })
      .catch((error) => {
        log(`[figma-local] handler error: ${error.stack || error.message}`);
        if (message && message.id !== undefined && message.id !== null) {
          output.write(`${JSON.stringify(errorReply(message.id, -32603, String(error.message || error)))}\n`);
        }
      });
  });
  rl.on('close', () => {
    log('[figma-local] stdin closed');
  });
  return rl;
}
