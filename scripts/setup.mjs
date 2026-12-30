#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PORT, REPO_ROOT, RESERVED_PORTS, ensureToken, isValidToken } from '../src/config.mjs';

const PLACEHOLDER_TOKEN = '__WB_FIGMA_TOKEN__';
const PLACEHOLDER_PORT = '__WB_FIGMA_PORT__';
const PLUGIN_FILES = ['manifest.json', 'code.js', 'ui.html', 'README.txt', 'LICENSE', 'FEATHER-LICENSE'];

function parseArgs(argv) {
  const options = { port: Number(process.env.WB_FIGMA_PORT || DEFAULT_PORT), home: process.env.WB_FIGMA_HOME || path.join(os.homedir(), '.wb-figma'), mcp: true, skill: true, mcpConfig: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') options.port = Number(argv[++i]);
    else if (arg === '--home') options.home = path.resolve(argv[++i]);
    else if (arg === '--mcp-config') options.mcpConfig = path.resolve(argv[++i]);
    else if (arg === '--no-mcp') options.mcp = false;
    else if (arg === '--no-skill') options.skill = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function usage() {
  return [
    '用法：node scripts/setup.mjs [选项]',
    '',
    '选项：',
    `  --port <port>        本地桥端口，默认 ${DEFAULT_PORT}（不能是 3055 / 3845）`,
    '  --home <dir>        桥数据目录，默认 ~/.wb-figma',
    '  --mcp-config <file> WorkBuddy MCP 配置文件，默认 ~/.workbuddy/mcp.json',
    '  --no-mcp             不修改 WorkBuddy MCP 配置',
    '  --no-skill           不安装 WorkBuddy skill',
    '  --help               显示帮助',
  ].join('\n');
}

function readTemplate(relative) {
  return fs.readFileSync(path.join(REPO_ROOT, 'plugin', relative), 'utf8');
}

function materializePlugin(home, port, token) {
  const target = path.join(home, 'plugin');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const name of PLUGIN_FILES) {
    let content = readTemplate(name);
    content = content.split(PLACEHOLDER_PORT).join(String(port));
    content = content.split(PLACEHOLDER_TOKEN).join(token);
    if (content.includes(PLACEHOLDER_TOKEN) || content.includes(PLACEHOLDER_PORT)) {
      throw new Error(`插件模板 ${name} 仍残留占位符`);
    }
    const file = path.join(target, name);
    fs.writeFileSync(file, content, { mode: name === 'code.js' || name === 'ui.html' ? 0o600 : 0o644 });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  const allowed = manifest?.networkAccess?.devAllowedDomains || [];
  if (!allowed.includes(`http://localhost:${port}`)) {
    throw new Error('manifest.json 的 devAllowedDomains 未包含目标端口');
  }
  return target;
}

function updateMcpConfig(configPath, entry) {
  const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  let config = { mcpServers: {} };
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    try {
      config = raw.trim() ? JSON.parse(raw) : { mcpServers: {} };
    } catch (error) {
      throw new Error(`现有 ${configPath} 不是合法 JSON，已中止且未修改：${error.message}`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${configPath} 顶层必须是对象`);
    fs.copyFileSync(configPath, backup);
  }
  if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) config.mcpServers = {};
  const previous = config.mcpServers['figma-local'];
  config.mcpServers['figma-local'] = entry;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return { backup: fs.existsSync(backup) ? backup : null, previous: previous ? previous : null };
}

function installSkill() {
  const dir = path.join(os.homedir(), '.workbuddy', 'skills', 'figma-local');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'skill', 'SKILL.md'), path.join(dir, 'SKILL.md'));
  return dir;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw new Error(`端口不合法：${options.port}`);
  if (RESERVED_PORTS.has(options.port)) throw new Error(`端口 ${options.port} 被 DSH 桥(3055)或官方 Figma MCP(3845)占用，请换一个端口`);

  const home = options.home;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const token = ensureToken(home);
  if (!isValidToken(token)) throw new Error('令牌文件格式异常，请删除后重试');
  const pluginDir = materializePlugin(home, options.port, token);

  const workbuddyDir = path.resolve(process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), '.workbuddy'));
  const mcpConfigPath = options.mcpConfig || path.join(workbuddyDir, 'mcp.json');
  const entry = {
    type: 'stdio',
    command: process.execPath,
    args: [path.join(REPO_ROOT, 'src', 'cli.mjs')],
    env: { WB_FIGMA_HOME: home, ...(options.port !== DEFAULT_PORT ? { WB_FIGMA_PORT: String(options.port) } : {}) },
  };
  let mcpResult = null;
  if (options.mcp) mcpResult = updateMcpConfig(mcpConfigPath, entry);
  const skillDir = options.skill ? installSkill() : null;

  const lines = [
    'WorkBuddy Figma Bridge 安装完成',
    '',
    `  数据目录    ${home}`,
    `  配对令牌    ${path.join(home, 'bridge-token')}（0600，勿提交/分享）`,
    `  插件副本    ${pluginDir}`,
    `  本地端口    http://127.0.0.1:${options.port}`,
    options.mcp ? `  MCP 配置    ${mcpConfigPath}（已写入 figma-local）${mcpResult?.backup ? `，旧文件备份：${mcpResult.backup}` : ''}` : '  MCP 配置    已跳过（--no-mcp）',
    skillDir ? `  Skill       ${path.join(skillDir, 'SKILL.md')}` : '  Skill       已跳过（--no-skill）',
    '',
    '下一步：',
    '  1. 打开 Figma 桌面端 → Plugins → Development → Import plugin from manifest…',
    `     选择：${path.join(pluginDir, 'manifest.json')}`,
    '  2. 打开目标设计文件，运行一次插件「WorkBuddy to Figma · Local」。插件平时处于“待命”，',
    '     WorkBuddy 调 figma_* 时按需自动连接；同一次需求内复用连接，需求结束自动断开——无需常驻后台服务。',
    '  3. 重启 WorkBuddy（或新建会话），在连接器页对 figma-local 点“信任”。',
    '  4. 自检：node scripts/doctor.mjs --live（会按需拉起桥、完成一次往返后自动退出）',
    '',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`setup 失败：${error.message}\n`);
  process.exit(1);
}
