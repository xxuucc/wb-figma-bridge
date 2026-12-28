#!/usr/bin/env node
import { createBridge, SERVER_NAME, VERSION } from './bridge.mjs';
import { createBridgeClient } from './bridge-client.mjs';
import { ensureToken, loadConfig, readToken } from './config.mjs';
import { attachStdio, createMcpHandler } from './mcp.mjs';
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
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } catch (error) {
      log(`桥接服务未运行或不可达：${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  const token = ensureToken(config.home);
  let bridge;
  const owned = createBridge({
    token,
    port: config.port,
    host: config.host,
    logDir: config.requestsDir,
    log: (line) => log(line),
  });
  try {
    await owned.start();
    bridge = owned;
    log(`bridge ready on http://${config.host}:${owned.port} (pid ${process.pid}, owner)`);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const client = createBridgeClient({ baseUrl: config.baseUrl, token });
    try {
      await client.verify();
    } catch (probeError) {
      log(`端口 ${config.port} 已被其它程序占用，且不是 ${SERVER_NAME}：${probeError.message}`);
      process.exit(1);
    }
    bridge = client;
    log(`bridge already running on port ${config.port}; reusing it as client`);
  }

  const tools = createTools({ bridge, config, cwd: process.cwd() });
  const handler = createMcpHandler({ tools });
  attachStdio(handler, { log });

  const shutdown = async () => {
    try {
      if (bridge?.mode === 'owner') await bridge.stop();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', (error) => log(`unhandled rejection: ${error?.stack || error}`));
}

main().catch((error) => {
  log(error?.stack || String(error));
  process.exit(1);
});
