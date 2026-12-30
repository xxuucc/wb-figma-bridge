#!/usr/bin/env node
import { createBridgeClient } from './bridge-client.mjs';
import { VERSION } from './bridge.mjs';
import { ensureToken, loadConfig, readToken } from './config.mjs';
import { attachStdio, createMcpHandler } from './mcp.mjs';
import { createRuntime } from './runtime.mjs';
import { createTools } from './tools.mjs';

const log = (line) => process.stderr.write(`[figma-local] ${line}\n`);

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--version')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const config = loadConfig();

  if (argv.includes('--status')) {
    const token = readToken(config.home);
    if (!token) {
      log(`未找到令牌：${config.tokenPath}。先运行 node scripts/setup.mjs`);
      process.exitCode = 1;
      return;
    }
    const client = createBridgeClient({ baseUrl: config.baseUrl, token });
    try {
      const status = await client.verify();
      process.stdout.write(
        `${JSON.stringify({ ...status, session: 'on-demand', note: '桥正被某个会话按需保持（同一次需求内复用连接），需求结束/主动释放或保持窗口到期后自动退出' }, null, 2)}\n`,
      );
    } catch {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            mode: 'standby',
            running: false,
            baseUrl: config.baseUrl,
            note: '按需桥未运行：没有后台任务。调用任意 figma_* 工具会自动启动并连接 Figma 插件；同一次需求内保持复用，需求结束后自动退出。',
          },
          null,
          2,
        )}\n`,
      );
    }
    return;
  }

  const token = ensureToken(config.home);
  const runtime = createRuntime({ config, token, log });
  const tools = createTools({ runtime, config, cwd: process.cwd() });
  const handler = createMcpHandler({ tools });
  const rl = attachStdio(handler, { log });

  let closing = false;
  const shutdown = async (code = 0, reason = 'exit') => {
    if (closing) return;
    closing = true;
    log(`shutting down (${reason}): releasing on-demand bridge if any`);
    // 兜底：桥清理卡住时也要强制退出，避免留下后台进程；进程退出本身也会释放端口
    const force = setTimeout(() => process.exit(code), 1500);
    force.unref?.();
    try {
      await runtime.shutdown();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };
  process.on('SIGTERM', () => void shutdown(0, 'SIGTERM'));
  process.on('SIGINT', () => void shutdown(0, 'SIGINT'));
  process.on('SIGHUP', () => void shutdown(0, 'SIGHUP'));
  rl.on('close', () => void shutdown(0, 'stdin closed'));
  process.on('uncaughtException', (error) => {
    log(`uncaught exception: ${error?.stack || error}`);
    void shutdown(1, 'uncaughtException');
  });
  process.on('unhandledRejection', (error) => {
    log(`unhandled rejection: ${error?.stack || error}`);
    void shutdown(1, 'unhandledRejection');
  });
  // 其它路径直接 process.exit 时的同步兜底（closeSync 立即关闭监听与连接）
  process.on('exit', () => {
    try {
      runtime.shutdownSync();
    } catch {
      /* ignore */
    }
  });
  process.stdout.on('error', () => void shutdown(0, 'stdout closed'));
  log('mcp ready (on-demand bridge: idle until a figma tool call; one connection held per request, released on disconnect or hold timeout)');
}

main().catch((error) => {
  log(error?.stack || String(error));
  process.exit(1);
});
