#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createBridgeClient } from '../src/bridge-client.mjs';
import { loadConfig, readToken, isValidToken } from '../src/config.mjs';
import { createRuntime } from '../src/runtime.mjs';

const args = process.argv.slice(2);
const live = args.includes('--live');
const results = [];

function record(level, message) {
  results.push({ level, message });
  process.stdout.write(`[${level}] ${message}\n`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function portAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (error) => resolve(error.code === 'EADDRINUSE' ? 'busy' : `error:${error.code}`));
    server.once('listening', () => server.close(() => resolve('free')));
    server.listen(port, '127.0.0.1');
  });
}

async function main() {
  const [major] = process.versions.node.split('.').map(Number);
  record(major >= 20 ? 'PASS' : 'FAIL', `Node.js ${process.versions.node}（要求 >= 20）`);

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    record('FAIL', error.message);
    return;
  }

  const token = readToken(config.home);
  if (!token) {
    record('FAIL', `缺少配对令牌：${config.tokenPath}（运行 node scripts/setup.mjs）`);
  } else {
    record('PASS', `配对令牌存在：${config.tokenPath}`);
    try {
      const mode = fs.statSync(config.tokenPath).mode & 0o777;
      record(mode === 0o600 ? 'PASS' : 'WARN', `令牌权限 ${mode.toString(8)}（建议 600）`);
    } catch {
      /* ignore */
    }
  }

  const manifest = readJson(config.pluginManifest);
  if (!manifest) {
    record('FAIL', `插件副本缺失或 manifest 非法：${config.pluginManifest}（运行 node scripts/setup.mjs）`);
  } else {
    const domains = manifest?.networkAccess?.devAllowedDomains || [];
    const allowed = [`http://localhost:${config.port}`, `http://127.0.0.1:${config.port}`];
    record(allowed.some((item) => domains.includes(item)) ? 'PASS' : 'FAIL', `插件 manifest devAllowedDomains 包含 http://localhost:${config.port}`);
    record(String(manifest.name || '').includes('WorkBuddy') ? 'PASS' : 'WARN', `插件名称：${manifest.name}`);
  }

  if (token) {
    try {
      const code = fs.readFileSync(path.join(config.pluginDir, 'code.js'), 'utf8');
      const boot = /globalThis\.DSH_FIGMA_BOOTSTRAP = (\{[^\n]*\});/.exec(code);
      if (!boot) {
        record('FAIL', '插件 code.js 缺少 bootstrap 配置');
      } else {
        const parsed = JSON.parse(boot[1]);
        record(parsed.token === token ? 'PASS' : 'FAIL', '插件 bootstrap 令牌与 bridge-token 一致');
        record(parsed.port === config.port ? 'PASS' : 'FAIL', `插件 bootstrap 端口 = ${parsed.port}（期望 ${config.port}）`);
      }
      record(code.includes('__WB_FIGMA_TOKEN__') || code.includes('__WB_FIGMA_PORT__') ? 'FAIL' : 'PASS', '插件 code.js 无残留占位符');
    } catch (error) {
      record('FAIL', `读取插件 code.js 失败：${error.message}`);
    }
  }

  const workbuddyDir = path.resolve(process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), '.workbuddy'));
  const mcpConfig = readJson(path.join(workbuddyDir, 'mcp.json'));
  const entry = mcpConfig?.mcpServers?.['figma-local'];
  if (!entry) {
    record('WARN', `${path.join(workbuddyDir, 'mcp.json')} 中没有 figma-local 条目（运行 setup 或手动添加）`);
  } else {
    const entryPoint = entry.args?.[0];
    record(entryPoint && fs.existsSync(entryPoint) ? 'PASS' : 'FAIL', `MCP 入口存在：${entryPoint}`);
    const commandOk = entry.command === 'node' || fs.existsSync(entry.command || '');
    record(commandOk ? 'PASS' : 'FAIL', `MCP 启动命令：${entry.command}`);
    const envHome = entry.env?.WB_FIGMA_HOME;
    record(!envHome || path.resolve(envHome) === config.home ? 'PASS' : 'WARN', `MCP 环境 WB_FIGMA_HOME=${envHome || '(未设置)'}`);
  }

  const skillPath = path.join(workbuddyDir, 'skills', 'figma-local', 'SKILL.md');
  record(fs.existsSync(skillPath) ? 'PASS' : 'WARN', `WorkBuddy skill：${skillPath}`);

  let running = null;
  if (token) {
    const client = createBridgeClient({ baseUrl: config.baseUrl, token });
    try {
      running = await client.verify();
      record('PASS', `检测到按需桥正被其它会话按需保持中：pid ${running.pid}，端口 ${running.port}，连接 ${running.connections.length} 个（需求结束/释放后会自动退出）`);
    } catch {
      const state = await portAvailable(config.port);
      record(state === 'free' ? 'PASS' : 'FAIL', state === 'free' ? `端口 ${config.port} 空闲（按需桥未运行：没有后台任务）` : `端口 ${config.port} 被其它程序占用`);
    }
  }

  record('PASS', `按需桥参数：一次需求内连接保持窗口 ${config.holdMs}ms（相邻调用间隔小于该值则复用连接，需求结束可主动释放）；等待插件重连 ${config.connectWaitMs}ms（WB_FIGMA_HOLD_MS / WB_FIGMA_CONNECT_WAIT_MS 可调）`);

  if (live) {
    if (!token) {
      record('FAIL', '--live：缺少配对令牌，无法按需连接');
    } else {
      const runtime = createRuntime({ config, token });
      try {
        const liveStatus = await runtime.status({ connect: true });
        if (!liveStatus.connections?.length) {
          record('FAIL', `--live：${config.connectWaitMs}ms 内没有 Figma 插件连接。请在 Figma 桌面端打开目标文件并运行插件「WorkBuddy to Figma · Local」`);
        } else {
          const { result } = await runtime.call('get_metadata', { depth: 0 }, { timeoutMs: 10_000 });
          const page = result?.value?.currentPage;
          record('PASS', `--live：按需拉起桥 + 插件往返正常，当前页「${page?.name || '未知'}」`);
        }
      } catch (error) {
        record('FAIL', `--live：按需连接失败：${error.message}`);
      } finally {
        await runtime.shutdown();
      }
      if (running) {
        record('PASS', '本次按需桥已退出；另一会话保持的桥会在释放或保持窗口到期后自行退出');
      } else {
        const after = await portAvailable(config.port);
        record(after === 'free' ? 'PASS' : 'FAIL', after === 'free' ? `按需桥已退出，端口 ${config.port} 已释放（无后台任务残留）` : `按需桥退出后端口 ${config.port} 仍被占用`);
      }
    }
  }

  const failed = results.filter((item) => item.level === 'FAIL').length;
  const warned = results.filter((item) => item.level === 'WARN').length;
  process.stdout.write(`\n结果：${results.length - failed - warned} 通过，${warned} 警告，${failed} 失败\n`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`doctor 失败：${error.stack || error.message}\n`);
  process.exit(1);
});
