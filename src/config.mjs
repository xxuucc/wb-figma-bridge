import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PORT = 3765;
export const RESERVED_PORTS = new Set([3055, 3845]);
export const DEFAULT_IDLE_MS = 5_000;
export const DEFAULT_CONNECT_WAIT_MS = 6_000;

function parseNonNegativeInt(value, fallback, name) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} 必须是非负整数，当前为 ${value}`);
  return Math.trunc(n);
}

export function loadConfig({ env = process.env, cwd = process.cwd() } = {}) {
  const home = path.resolve(env.WB_FIGMA_HOME || path.join(os.homedir(), '.wb-figma'));
  const rawPort = env.WB_FIGMA_PORT === undefined || env.WB_FIGMA_PORT === '' ? DEFAULT_PORT : Number(env.WB_FIGMA_PORT);
  if (!Number.isInteger(rawPort) || rawPort < 1024 || rawPort > 65535) {
    throw new Error(`WB_FIGMA_PORT 必须是 1024–65535 的整数，当前为 ${env.WB_FIGMA_PORT}`);
  }
  if (RESERVED_PORTS.has(rawPort)) {
    throw new Error(`端口 ${rawPort} 被 DSH 桥(3055)或官方 Figma MCP(3845)占用，请换一个端口`);
  }
  const idleMs = parseNonNegativeInt(env.WB_FIGMA_IDLE_MS, DEFAULT_IDLE_MS, 'WB_FIGMA_IDLE_MS');
  const connectWaitMs = parseNonNegativeInt(env.WB_FIGMA_CONNECT_WAIT_MS, DEFAULT_CONNECT_WAIT_MS, 'WB_FIGMA_CONNECT_WAIT_MS');
  return {
    repoRoot: REPO_ROOT,
    home,
    port: rawPort,
    host: '127.0.0.1',
    idleMs,
    connectWaitMs,
    tokenPath: path.join(home, 'bridge-token'),
    pluginDir: path.join(home, 'plugin'),
    pluginManifest: path.join(home, 'plugin', 'manifest.json'),
    requestsDir: path.join(home, 'requests'),
    shotsDir: env.WB_FIGMA_SHOTS ? path.resolve(env.WB_FIGMA_SHOTS) : path.join(cwd, '.figma', 'shots'),
    baseUrl: `http://127.0.0.1:${rawPort}`,
  };
}

export function isValidToken(token) {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
}

export function readToken(home) {
  try {
    const token = fs.readFileSync(path.join(home, 'bridge-token'), 'utf8').trim();
    return isValidToken(token) ? token : null;
  } catch {
    return null;
  }
}

export function ensureToken(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const existing = readToken(home);
  if (existing) return existing;
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(home, 'bridge-token'), `${token}\n`, { mode: 0o600 });
  fs.chmodSync(path.join(home, 'bridge-token'), 0o600);
  return token;
}
