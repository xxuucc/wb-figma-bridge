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
        `${JSON.stringify({ ...status, session: 'on-demand', note: '桥正按需运行（某个会话的 figma 工具调用唤醒），空闲后会自动退出' }, null, 2)}\n`,
      );
    } catch {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            mode: 'standby',
            running: false,
            baseUrl: config.baseUrl,
            note: '按需桥未运行：没有后台任务。调用任意 figma_* 工具会自动启动并连接 Figma 插件，空闲后自动退出。',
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
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    try {
      await runtime.shutdown();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));
  rl.on('close', () => void shutdown(0));
  process.on('unhandledRejection', (error) => log(`unhandled rejection: ${error?.stack || error}`));
  log('mcp ready (on-demand bridge: idle until a figma tool call, no background service)');
}

main().catch((error) => {
  log(error?.stack || String(error));
  process.exit(1);
});
