import fs from 'node:fs';
import path from 'node:path';

export const READ_METHODS = [
  'get_metadata',
  'get_design_context',
  'get_figjam',
  'get_variable_defs',
  'get_selection',
  'search_design_system',
  'get_component_context',
  'get_libraries',
  'list_fonts',
  'get_motion_context',
  'get_design_reference',
  'get_capabilities',
  'get_local_component_links',
];

export const ALL_METHODS = [
  ...READ_METHODS,
  'use_figma',
  'batch_edit',
  'rollback',
  'compare',
  'resolve_fonts',
  'get_screenshot',
  'set_local_component_links',
  'download_assets',
  'upload_assets',
  'export_video',
  'read_export_chunk',
  'release_export',
  'get_shaders',
  'list_file_shaders',
  'generate_diagram',
  'generate_deck',
  'import_dom_snapshot',
  'add_variable_modes',
  'set_design_reference',
  'clear_design_reference',
  'import_scene',
  'apply_shader',
  'create_variables',
];

const DEFAULT_MAX_CHARS = 60_000;
const HARD_MAX_CHARS = 200_000;

function sanitizeName(name, fallback = 'image') {
  const cleaned = String(name || '')
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

function extensionFor(mimeType) {
  if (mimeType === 'image/png') return '.png';
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return '.jpg';
  if (mimeType === 'image/svg+xml') return '.svg';
  if (mimeType === 'image/webp') return '.webp';
  return '.bin';
}

function clampChars(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_MAX_CHARS;
  return Math.min(Math.max(Math.trunc(n), 2_000), HARD_MAX_CHARS);
}

export function createTools({ runtime, config, cwd = process.cwd() }) {
  const shotsDir = config.shotsDir;
  const requestsDir = config.requestsDir;

  function saveImages(images, baseName, preferredPath, operationId = '') {
    const saved = [];
    const shortId = String(operationId).slice(0, 8);
    images.forEach((image, index) => {
      if (!image || typeof image.data !== 'string') return;
      let target;
      if (index === 0 && preferredPath) {
        target = path.resolve(cwd, preferredPath);
      } else {
        fs.mkdirSync(shotsDir, { recursive: true });
        const suffix = index === 0 ? '' : `-${index}`;
        const stamp = shortId ? `-${shortId}` : '';
        target = path.join(shotsDir, `${sanitizeName(baseName)}${stamp}${suffix}${extensionFor(image.mimeType)}`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const buffer = Buffer.from(image.data, 'base64');
      fs.writeFileSync(target, buffer);
      const entry = { path: target, mimeType: image.mimeType || 'application/octet-stream', bytes: buffer.length };
      if (Number.isFinite(image.width)) entry.width = image.width;
      if (Number.isFinite(image.height)) entry.height = image.height;
      saved.push(entry);
    });
    return saved;
  }

  function formatOutcome({ operationId, result, maxChars, preferredPath, baseName }) {
    const limit = clampChars(maxChars);
    const raw = result && typeof result === 'object' ? result : { value: result };
    const images = Array.isArray(raw.images) ? raw.images : [];
    const value = raw.value ?? null;
    const output = { ok: true, operationId };
    if (images.length) {
      const name = baseName || (value && typeof value === 'object' && (value.name || value.id)) || operationId;
      output.images = saveImages(images, name, preferredPath, operationId);
    }
    for (const key of ['verification', 'assets', 'journal', 'cleanup']) {
      if (raw[key] !== undefined && raw[key] !== null) output[key] = raw[key];
    }
    output.value = value;
    const text = JSON.stringify(output, null, 2);
    if (text.length <= limit) return text;
    fs.mkdirSync(requestsDir, { recursive: true, mode: 0o700 });
    const fullPath = path.join(requestsDir, `${operationId}.result.json`);
    fs.writeFileSync(fullPath, text, { mode: 0o600 });
    const summary = { ok: true, operationId, truncated: true, fullResultPath: fullPath, hint: '结果超过 maxChars，已完整落盘；用 Read 读取该文件，或缩小 args（如 profile:"summary"、depth、maxBytes）重试。' };
    if (output.images) summary.images = output.images;
    if (output.verification) summary.verification = output.verification;
    summary.preview = text.slice(0, Math.max(1_000, limit - 2_000));
    return JSON.stringify(summary, null, 2);
  }

  function requireMethod(method, allowed) {
    if (typeof method !== 'string' || !allowed.includes(method)) {
      const error = new Error(`不支持的方法：${method}。可用：${allowed.join('、')}`);
      error.code = 'BAD_METHOD';
      throw error;
    }
  }

  const definitions = [
    {
      name: 'figma_status',
      description:
        '查看 WorkBuddy–Figma 按需桥状态：桥是否在运行、已连接的 Figma 文件、当前活动文件、待执行任务、保持窗口与插件路径。默认只读不唤醒（未使用时不产生后台任务）；传 connect:true 会按需拉起桥并等待 Figma 插件自动重连（约 1–2 秒），probe:true 额外读取当前页名。任何 figma_* 操作本身都会自动完成按需连接，并在同一需求内复用连接。',
      inputSchema: {
        type: 'object',
        properties: {
          connect: { type: 'boolean', description: '为 true 时按需启动桥并等待 Figma 插件连接（探测 Figma 是否可用）。' },
          probe: { type: 'boolean', description: '为 true 时按需连接并通过插件读取当前文件页名（一次轻量 get_metadata）。' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'figma_disconnect',
      description:
        '主动结束本次 Figma 连接会话：立即停止按需桥并释放本地端口，Figma 插件回到“待命”。一次用户需求内首次调用 figma_* 后连接会在保持窗口内复用；需求全部完成、确定不再操作 Figma 时（如最终答复前）调用一次即可让插件立刻回待命。不要在需求中途调用，否则后续调用需要重新连接。不调用也会在最后一次调用后的保持窗口（WB_FIGMA_HOLD_MS，默认 120 秒）到期后自动释放。',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'figma_select',
      description: '当有多个 Figma 文件同时连接插件时，按 connectionId / fileKey / 文件名片段切换当前活动文件。单个文件时无需调用。',
      inputSchema: {
        type: 'object',
        properties: {
          connection: { type: 'string', description: 'connectionId、fileKey 或文件名片段（唯一匹配才生效）。' },
        },
        required: ['connection'],
        additionalProperties: false,
      },
    },
    {
      name: 'figma_read',
      description: '只读访问当前 Figma 文件。method 默认 get_metadata；支持 get_design_context、get_figjam、get_variable_defs、get_selection、search_design_system、get_component_context、get_libraries、list_fonts、get_motion_context、get_design_reference、get_capabilities。只读该节点，不整页加载；结果超限会落盘并返回路径，返回的截图自动存到本地。',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: READ_METHODS, description: '读取方法，默认 get_metadata。' },
          args: { type: 'object', description: '透传给插件方法的参数，例如 {nodeId, depth, profile:"summary", maxBytes}。' },
          maxChars: { type: 'number', description: '返回文本上限（2000–200000），默认 60000；超出则完整结果落盘。' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'figma_use',
      description: '在 Figma 插件沙箱执行 use_figma 脚本：code 是 async 函数体，可访问 figma 与 dsh（dsh.color(hex) 等）；写操作请先读后写、一次批量完成并校验；trackCreated=true 时返回的 operationId 可用于 figma_rollback。脚本内不要输出整棵节点树。',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'async 函数体脚本（1–150000 字符）。例如：const n = await figma.getNodeByIdAsync("1:2"); return {id:n.id, name:n.name};' },
          readOnlyProgram: { type: 'string', description: '可选：companion 内置只读 DSL 程序（与 code 互斥）。' },
          trackCreated: { type: 'boolean', description: '记录本次创建/修改，供 figma_rollback 回滚（不能与 readOnlyProgram 同用）。' },
          verify: { type: 'object', description: '可选校验：{nodeId?, resultPath?, layout?, scale?, maxDimension?, quality?}，写入后自动截图/布局检查。' },
          maxChars: { type: 'number', description: '返回文本上限，默认 60000。' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'figma_edit',
      description: '受控批量编辑 batch_edit：ops 支持 set_properties / set_text / set_fills，每批 1–50 条、每个节点一条；预检失败不落笔，中途失败自动还原。适合改文字、颜色、简单几何属性；结构性改动用 figma_use。',
      inputSchema: {
        type: 'object',
        properties: {
          ops: {
            type: 'array',
            description: '操作列表。例：[{"type":"set_text","nodeId":"1:2","text":"新文案"}]、[{"type":"set_fills","nodeId":"1:2","fills":[...]}]、[{"type":"set_properties","nodeId":"1:2","properties":{"x":10}}]',
            items: { type: 'object' },
          },
          maxOps: { type: 'number', description: '允许的最大操作数（默认 50）。' },
          maxChars: { type: 'number', description: '返回文本上限，默认 60000。' },
        },
        required: ['ops'],
        additionalProperties: false,
      },
    },
    {
      name: 'figma_screenshot',
      description: '导出指定节点为 PNG 并保存到本地文件，只返回路径与尺寸（不返回 base64）。不传 nodeId 时使用当前选中的单个节点；path 可指定保存路径（相对当前工作目录），默认存到 .figma/shots/。',
      inputSchema: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: '目标节点 ID（frame / scene node）。' },
          scale: { type: 'number', description: '缩放 0–4；不传按 maxDimension/quality 自动计算。' },
          maxDimension: { type: 'number', description: '最长边像素上限（默认 1600；quality=overview 时 800）。' },
          quality: { type: 'string', enum: ['overview', 'detail'], description: '预设清晰度。' },
          contentsOnly: { type: 'boolean', description: '只导出内容（默认 true）。' },
          path: { type: 'string', description: '保存路径（相对当前工作目录或绝对路径）。' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'figma_rollback',
      description: '回滚一次带 trackCreated 的 figma_use 写入，operationId 取自 figma_use 返回值。',
      inputSchema: {
        type: 'object',
        properties: { operationId: { type: 'string', description: 'figma_use 返回的 operationId。' } },
        required: ['operationId'],
        additionalProperties: false,
      },
    },
    {
      name: 'figma_call',
      description: '高级透传：调用 companion 的其它方法（compare、resolve_fonts、download_assets、upload_assets、export_video、import_scene、generate_diagram、generate_deck、create_variables、add_variable_modes、get_shaders、read_export_chunk、release_export 等）。参数不确定时先用 figma_read 查结构，不要盲传。',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ALL_METHODS, description: '插件方法名。' },
          args: { type: 'object', description: '透传给方法的参数对象。' },
          maxChars: { type: 'number', description: '返回文本上限，默认 60000。' },
        },
        required: ['method'],
        additionalProperties: false,
      },
    },
  ];

  async function invoke(name, rawArgs = {}, options = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const signal = options.signal ?? null;
    try {
      switch (name) {
        case 'figma_status': {
          const wantsConnect = args.connect === true || args.probe === true;
          const current = await runtime.status({ connect: wantsConnect, signal });
          const output = {
            bridge: {
              baseUrl: config.baseUrl,
              home: config.home,
              pluginManifest: config.pluginManifest,
              tokenPath: config.tokenPath,
              shotsDir,
              lifecycle:
                '按需桥：静默时无后台任务；一次需求内首次调用自动连接并保持（同需求多次调用复用同一连接），需求结束时 figma_disconnect 主动释放或保持窗口到期后自动退出',
            },
            ...current,
          };
          if (args.probe && current.activeConnectionId) {
            try {
              const { result } = await runtime.call('get_metadata', { depth: 0 }, { timeoutMs: 15_000, signal });
              const value = result?.value ?? {};
              output.probe = {
                currentPage: value.currentPage ? { id: value.currentPage.id, name: value.currentPage.name, type: value.currentPage.type } : null,
                pages: Array.isArray(value.pages) ? value.pages : undefined,
              };
            } catch (error) {
              if (error?.code === 'CANCELLED') throw error;
              output.probeError = error.message;
            }
          }
          return { text: JSON.stringify(output, null, 2), isError: false };
        }
        case 'figma_disconnect': {
          const result = await runtime.release({ reason: 'tool' });
          return { text: JSON.stringify(result, null, 2), isError: false };
        }
        case 'figma_select': {
          const result = await runtime.select(args.connection, { signal });
          return { text: JSON.stringify({ ok: true, ...result }, null, 2), isError: false };
        }
        case 'figma_read': {
          const method = args.method || 'get_metadata';
          requireMethod(method, READ_METHODS);
          const { jobId, result } = await runtime.call(method, args.args && typeof args.args === 'object' ? args.args : {}, { signal });
          const text = formatOutcome({ operationId: jobId, result, maxChars: args.maxChars });
          return { text, isError: false };
        }
        case 'figma_use': {
          let payload;
          if (typeof args.readOnlyProgram === 'string' && args.readOnlyProgram.trim()) {
            if (args.trackCreated) throw new Error('trackCreated 不能与 readOnlyProgram 同时使用');
            payload = { readOnly: true, readOnlyProgram: args.readOnlyProgram };
          } else {
            if (typeof args.code !== 'string' || !args.code.trim()) throw new Error('code 必填：提供 async 函数体脚本');
            payload = { code: args.code };
            if (args.trackCreated) payload.trackCreated = true;
            if (args.verify && typeof args.verify === 'object') payload.verify = args.verify;
          }
          const { jobId, result } = await runtime.call('use_figma', payload, { signal });
          return { text: formatOutcome({ operationId: jobId, result, maxChars: args.maxChars }), isError: false };
        }
        case 'figma_edit': {
          if (!Array.isArray(args.ops) || !args.ops.length) throw new Error('ops 必须是非空数组');
          const payload = { ops: args.ops };
          if (args.maxOps !== undefined) payload.maxOps = args.maxOps;
          const { jobId, result } = await runtime.call('batch_edit', payload, { signal });
          return { text: formatOutcome({ operationId: jobId, result, maxChars: args.maxChars }), isError: false };
        }
        case 'figma_screenshot': {
          let nodeId = args.nodeId;
          if (!nodeId) {
            const { result: selection } = await runtime.call('get_selection', {}, { timeoutMs: 30_000, signal });
            const picked = selection?.value?.selection;
            if (!Array.isArray(picked) || picked.length !== 1) {
              throw new Error('未传 nodeId，且当前选区不是单个节点；请先选中一个节点或显式传 nodeId');
            }
            nodeId = picked[0].id;
          }
          const payload = { nodeId };
          for (const key of ['scale', 'maxDimension', 'quality', 'contentsOnly']) {
            if (args[key] !== undefined) payload[key] = args[key];
          }
          const { jobId, result } = await runtime.call('get_screenshot', payload, { signal });
          const value = result?.value ?? {};
          const saved = formatOutcome({ operationId: jobId, result, maxChars: 20_000, preferredPath: args.path, baseName: value.name || value.id || 'shot' });
          return { text: saved, isError: false };
        }
        case 'figma_rollback': {
          if (typeof args.operationId !== 'string' || !args.operationId) throw new Error('operationId 必填');
          const { result } = await runtime.call('rollback', { operationId: args.operationId }, { signal });
          return { text: formatOutcome({ operationId: args.operationId, result, maxChars: args.maxChars }), isError: false };
        }
        case 'figma_call': {
          requireMethod(args.method, ALL_METHODS);
          const { jobId, result } = await runtime.call(args.method, args.args && typeof args.args === 'object' ? args.args : {}, { signal });
          return { text: formatOutcome({ operationId: jobId, result, maxChars: args.maxChars }), isError: false };
        }
        default: {
          return { text: JSON.stringify({ ok: false, error: `未知工具：${name}` }), isError: true };
        }
      }
    } catch (error) {
      const payload = { ok: false, error: String(error?.message || error) };
      if (error?.code) payload.code = error.code;
      if (error?.details !== undefined) payload.details = error.details;
      if (error?.code === 'NO_CONNECTION') {
        payload.hint = '按需桥已就绪；只需用户在 Figma 桌面端运行一次插件「WorkBuddy to Figma · Local」，无需保持任何后台服务，之后重试即可自动连接。';
      }
      return { text: JSON.stringify(payload, null, 2), isError: true };
    }
  }

  return { definitions, invoke };
}
