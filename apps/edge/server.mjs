// 部署层：Edge 现场版。单进程 + 单文件库，一个命令开局。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createStore } from '../../packages/core/store.mjs';
import { createUpdater } from './updater.mjs';
import { loadSecretKey, protectSecrets, revealSecrets } from '../../packages/core/secret-box.mjs';
import * as D from '../../packages/core/room.mjs';
import { SCRIPTS, PHASES, ROLE_LABEL, ROLE_CLASS } from '../../packages/core/domain.mjs';
import { themeFor } from '../../packages/themes/night/tokens.mjs';
import {
  createAdmin, loginAdmin, adminByToken, logoutAdmin, hasAnyAdmin, publicAdmin,
  changeAdminPassword, setAdminStatus, setAdminRole, deleteAdmin, hashPassword,
  grantPermission, revokePermission, permissionOf,
  createPlayer, publicPlayer, loginPlayer, playerByFeishu,
  adminByFeishu, bindAdminFeishu, issueAdminSession, adminByStaffSession,
  issueStaffSession, staffByToken, logoutStaff, loginStaff, publicStaff,
} from '../../packages/core/auth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.PORT || 8080);
const BIND = process.env.BIND || '0.0.0.0';
const DATA_FILE = path.resolve(ROOT, process.env.DATA_FILE || path.join('data', 'db.json'));
const DB_CONFIG_FILE = path.resolve(ROOT, process.env.DB_CONFIG_FILE || path.join('data', 'database.json'));
const VERSION_FILE = path.resolve(ROOT, process.env.VERSION_FILE || 'VERSION');
const PRODUCT_VERSION = (() => {
  try {
    const v = fs.readFileSync(VERSION_FILE, 'utf8').trim();
    if (/^[\w.+-]{1,40}$/.test(v)) return v;
  } catch { /* 没写 VERSION 就回退内置版本 */ }
  return '0.2.0';
})();
const INSTALL_LOCK_FILE = path.resolve(ROOT, process.env.INSTALL_LOCK_FILE || path.join('data', 'install.lock'));
const INSTALL_UNLOCK_TTL = 10 * 60 * 1000;
const INSTALL_MAX_ATTEMPTS = 5;
const INSTALL_ATTEMPT_LOCK_MS = 15 * 60 * 1000;
const CLOUD_CONTROL_URL = readCloudControlUrl(process.env.CLOUD_CONTROL_URL || process.env.SW_CLOUD_URL || '');
const CLOUD_CONTROL_TOKEN = String(process.env.CLOUD_CONTROL_TOKEN || '').trim();
const CLOUD_CONTROL_INSTALL_TOKEN = String(process.env.CLOUD_CONTROL_INSTALL_TOKEN || '').trim();
const CLOUD_CONTROL_SECRET = String(process.env.CLOUD_CONTROL_SECRET || '').trim();
const CLOUD_CONTROL_INCIDENTS_URL = readCloudControlUrl(
  process.env.CLOUD_CONTROL_INCIDENTS_URL || cloudIncidentsUrlFrom(CLOUD_CONTROL_URL),
);
const CLOUD_SYNC_FILE = path.resolve(ROOT, process.env.CLOUD_SYNC_FILE || path.join('data', 'cloud-sync.json'));
const CLOUD_INCIDENT_FILE = path.resolve(ROOT, process.env.CLOUD_INCIDENT_FILE || path.join('data', 'cloud-incidents.json'));
const CLOUD_SYNC_TIMEOUT_MS = Math.min(15000, Math.max(2000, Number(process.env.CLOUD_SYNC_TIMEOUT_MS || 5000)));
const CLOUD_SYNC_RETRY_MS = 10 * 60 * 1000;
let cloudSyncFlushing = false;
let cloudIncidentFlushing = false;
const installUnlocks = new Map();
let installWriteBusy = false;
// 测试模式：默认开（开源现场版用来演示赛事链路）；正式对外时设 TEST_MODE=0 关闭
const TEST_MODE = process.env.TEST_MODE !== '0';
const DB_DEFAULTS = Object.freeze({
  host: '127.0.0.1', port: 3306, user: 'star_werewolf', password: 'star_werewolf',
  database: 'star_werewolf', prefix: 'sw_',
});
// 安装页填写的数据库连接会加密保存到 data/database.json，重启后优先使用。
let savedDbConfig = null;
try {
  savedDbConfig = readSavedDbConfig();
} catch (error) {
  console.error(`[install] 数据库配置读取失败，将回退到环境变量：${error.message}`);
}
if (savedDbConfig) applyDbConfig(savedDbConfig);
let STORE;
let SETUP_ONLY = false;
let SETUP_ERROR = '';
try {
  STORE = createStore(DATA_FILE);
} catch (error) {
  // 已安装实例不允许静默降级；首次安装时数据库还没启动，仍要能打开安装页。
  if (readInstallLock()) throw error;
  SETUP_ONLY = true;
  SETUP_ERROR = cleanText(error.message, 240);
  STORE = createStore(path.join(ROOT, 'data', '.install-bootstrap.json'), { driver: 'json' });
  console.error(`[install] 数据库不可用，已进入安装引导兼容模式：${SETUP_ERROR}`);
}
const TERMINALS = path.join(ROOT, 'packages', 'terminals');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

// ——— 基础工具 ———

function json(res, code, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

// 统一错误码：显式 code 优先；状态机/阶段冲突统一 409；参数问题 422。
function httpStatusFor(err) {
  const explicit = Number(err?.code || err?.statusCode || 0);
  if (explicit >= 400 && explicit < 600) return explicit;
  if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError) return 500;
  const message = String(err?.message || '');
  if (/当前不是|当前阶段|阶段冲突|阶段不接受|不能.*阶段|只能在.*阶段|尚未.*阶段|已封票|本轮投票已封票|对局已结束|对局已开始|房间已结束|该玩家已出局|当前叫到|所有座位都已确认/.test(message)) return 409;
  if (/不存在|已失效|没有找到/.test(message)) return 404;
  if (/不能为空|未知局型|无效|不能投自己|不在候选|目标|参数|请先|缺少/.test(message)) return 422;
  return 400;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 8_000_000) reject(Object.assign(new Error('请求体过大'), { code: 413 }));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function tokenOf(req, url, kind) {
  const header = req.headers[`x-${kind}-token`];
  if (header) return String(header);
  return String(url.searchParams.get('token') || url.searchParams.get(`${kind}Token`) || '');
}

// ——— 安装向导与安装锁 ———

function readInstallLock() {
  if (!fs.existsSync(INSTALL_LOCK_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(INSTALL_LOCK_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.locked === true) return parsed;
    return {
      locked: true, corrupted: true,
      error: '安装锁文件结构无效',
      installationId: '', installedAt: '', productVersion: PRODUCT_VERSION,
    };
  } catch (error) {
    return {
      locked: true, corrupted: true,
      error: `安装锁文件读取失败：${cleanText(error.message, 120)}`,
      installationId: '', installedAt: '', productVersion: PRODUCT_VERSION,
    };
  }
}

function writeInstallLock(lock) {
  const dir = path.dirname(INSTALL_LOCK_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${INSTALL_LOCK_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, INSTALL_LOCK_FILE);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function safeHashEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'hex');
  const b = Buffer.from(String(right || ''), 'hex');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function makeInstallKey() {
  const raw = crypto.randomBytes(20).toString('hex').toUpperCase();
  return `SW-${raw.slice(0, 8)}-${raw.slice(8, 16)}-${raw.slice(16, 24)}-${raw.slice(24, 32)}`;
}

function makeInstallationId() {
  return `sw_${crypto.randomBytes(10).toString('hex')}`;
}

function installUnlockOf(req) {
  const token = String((req && req.headers && req.headers['x-install-token']) || '').trim();
  if (!token) return null;
  const item = installUnlocks.get(token);
  if (!item) return null;
  if (item.expiresAt <= Date.now()) {
    installUnlocks.delete(token);
    return null;
  }
  return item;
}

function installIsLocked() {
  const lock = readInstallLock();
  return Boolean(lock && lock.locked === true);
}

function installMutationAllowed(req) {
  const lock = readInstallLock();
  if (!lock || lock.locked !== true) return true;
  return Boolean(installUnlockOf(req));
}

function publicInstallLock(lock) {
  if (!lock) return null;
  return {
    installed: true,
    locked: lock.locked === true,
    corrupted: lock.corrupted === true,
    error: lock.error || '',
    installationId: lock.installationId || '',
    installedAt: lock.installedAt || '',
    resealedAt: lock.resealedAt || '',
    product: lock.product || 'star-werewolf edge',
    productVersion: lock.productVersion || PRODUCT_VERSION,
    nodeVersion: lock.nodeVersion || '',
    storage: lock.storage || {},
    admin: {
      label: (lock.admin && (lock.admin.nickname || lock.admin.username)) || '',
      role: 'super',
      boundFeishu: Boolean(lock.admin && lock.admin.boundFeishu),
    },
    lockKeyHint: lock.lockKeyHint || '',
  };
}

function writableProbe(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.install-write-${process.pid}.tmp`);
    fs.writeFileSync(probe, 'ok', { encoding: 'utf8', mode: 0o600 });
    fs.unlinkSync(probe);
    return { ok: true, detail: '数据目录可写' };
  } catch (error) {
    return { ok: false, detail: `数据目录不可写：${cleanText(error.message, 120)}` };
  }
}

function normalizeDbConfig(input = {}) {
  const host = cleanText(input.host, 128) || DB_DEFAULTS.host;
  if (!/^[A-Za-z0-9._:-]+$/.test(host)) throw new Error('数据库地址只能包含字母、数字、点、下划线、短横线或冒号');
  const port = Number(input.port == null || input.port === '' ? DB_DEFAULTS.port : input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('数据库端口需为 1-65535 的整数');
  const user = cleanText(input.user, 64) || DB_DEFAULTS.user;
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(user)) throw new Error('数据库账号只能包含字母、数字、下划线、点或短横线');
  const password = String(input.password == null ? '' : input.password);
  if (!password) throw new Error('请填写数据库密码');
  if (password.length > 256) throw new Error('数据库密码过长');
  const database = cleanText(input.database, 64) || DB_DEFAULTS.database;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(database)) throw new Error('数据库名只能包含字母、数字和下划线');
  const prefix = cleanText(input.prefix, 32).replace(/[^A-Za-z0-9_]/g, '') || DB_DEFAULTS.prefix;
  if (!/^[A-Za-z0-9_]{1,32}$/.test(prefix)) throw new Error('数据表前缀只能包含字母、数字和下划线');
  return { host, port, user, password, database, prefix };
}

function applyDbConfig(config) {
  process.env.STORE_DRIVER = 'mysql';
  process.env.DB_HOST = config.host;
  process.env.DB_PORT = String(config.port);
  process.env.DB_USER = config.user;
  process.env.DB_PASSWORD = config.password;
  process.env.DB_NAME = config.database;
  process.env.DB_PREFIX = config.prefix;
}

function readSavedDbConfig() {
  if (!fs.existsSync(DB_CONFIG_FILE)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(DB_CONFIG_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`数据库配置文件损坏：${path.relative(ROOT, DB_CONFIG_FILE)}（${error.message}）`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.dbPassword) {
    throw new Error(`数据库配置文件缺少 dbPassword：${path.relative(ROOT, DB_CONFIG_FILE)}`);
  }
  const key = loadSecretKey(DATA_FILE, false);
  const revealed = revealSecrets({ dbPassword: parsed.dbPassword }, key).dbPassword;
  return normalizeDbConfig({ ...parsed, password: revealed });
}

function writeSavedDbConfig(config) {
  const key = loadSecretKey(DATA_FILE, false);
  const payload = {
    version: 1,
    host: config.host,
    port: config.port,
    user: config.user,
    database: config.database,
    prefix: config.prefix,
    dbPassword: protectSecrets({ dbPassword: config.password }, key).dbPassword,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(DB_CONFIG_FILE), { recursive: true });
  fs.writeFileSync(DB_CONFIG_FILE, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function mysqlTableSql(config, suffix, body) {
  return `CREATE TABLE IF NOT EXISTS \`${config.prefix}${suffix}\` (${body}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;
}

async function prepareMysqlDatabase(config) {
  const mysql = await import('mysql2/promise');
  const base = {
    host: config.host, port: Number(config.port), user: config.user,
    password: config.password, connectTimeout: 5000,
  };
  let databaseCreated = false;
  let connection = null;
  try {
    connection = await mysql.createConnection(base);
    await connection.query('SELECT 1');
    const [rows] = await connection.query(
      'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      [config.database],
    );
    if (!rows.length) {
      await connection.query(
        `CREATE DATABASE IF NOT EXISTS \`${config.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`,
      );
      databaseCreated = true;
    }
  } finally {
    if (connection) await connection.end().catch(() => {});
  }

  connection = null;
  try {
    connection = await mysql.createConnection({ ...base, database: config.database });
    await connection.query('SET NAMES utf8mb4');
    const tables = [
      ['rooms', '`id` VARCHAR(64) NOT NULL, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`)'],
      ['records', '`coll` VARCHAR(40) NOT NULL, `ord` INT NOT NULL, `id` VARCHAR(128) NOT NULL, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`coll`, `ord`)'],
      ['meta', '`k` VARCHAR(64) NOT NULL, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`k`)'],
      ['admins', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['admin_sessions', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['staff_sessions', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['tournament_players', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['permissions', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['stage_presets', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['schedule_events', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
      ['ops_logs', '`id` VARCHAR(128) NOT NULL, `ord` INT NOT NULL DEFAULT 0, `payload` LONGTEXT NOT NULL, PRIMARY KEY (`id`), KEY `idx_ord` (`ord`)'],
    ];
    for (const [suffix, body] of tables) await connection.query(mysqlTableSql(config, suffix, body));
    const [rows] = await connection.query(
      'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name LIKE ?',
      [config.database, `${config.prefix}%`],
    );
    return { databaseCreated, tableCount: Number(rows?.[0]?.n || 0) };
  } finally {
    if (connection) await connection.end().catch(() => {});
  }
}

async function probeDatabase() {
  const driver = String(process.env.STORE_DRIVER || 'mysql').trim().toLowerCase() === 'json' ? 'json' : 'mysql';
  if (driver === 'json') {
    const result = writableProbe(path.dirname(DATA_FILE));
    return {
      driver,
      label: 'JSON 文件存储',
      ok: result.ok,
      detail: result.ok ? '本地 JSON 存储可写' : result.detail,
      host: '',
      port: '',
      database: '',
      user: '',
      prefix: '',
      passwordSet: false,
      tableCount: 0,
    };
  }

  const host = String(process.env.DB_HOST || '127.0.0.1');
  const port = Number(process.env.DB_PORT || 3306);
  const user = String(process.env.DB_USER || 'star_werewolf');
  const database = String(process.env.DB_NAME || 'star_werewolf');
  const prefix = String(process.env.DB_PREFIX || 'sw_');
  let connection = null;
  try {
    const mysql = await import('mysql2/promise');
    connection = await mysql.createConnection({
      host, port, user, password: String(process.env.DB_PASSWORD || 'star_werewolf'),
      database, connectTimeout: 4000,
    });
    await connection.query('SELECT 1');
    let tableCount = 0;
    try {
      const [rows] = await connection.query(
        'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name LIKE ?',
        [database, `${prefix}%`],
      );
      tableCount = Number(rows?.[0]?.n || 0);
    } catch { /* 表统计失败不阻断连接检测 */ }
    return {
      driver: 'mysql', label: 'MySQL', ok: true,
      detail: `连接正常${tableCount ? ` · 已识别 ${tableCount} 张业务表` : ''}`,
      host, port, database, user, prefix,
      passwordSet: Boolean(process.env.DB_PASSWORD || 'star_werewolf'),
      tableCount,
    };
  } catch (error) {
    return {
      driver: 'mysql', label: 'MySQL', ok: false,
      detail: `连接失败：${cleanText(error.message, 180)}`,
      host, port, database, user, prefix,
      passwordSet: Boolean(process.env.DB_PASSWORD || 'star_werewolf'),
      tableCount: 0,
    };
  } finally {
    if (connection) await connection.end().catch(() => {});
  }
}

function collectionCounts() {
  const read = (name) => {
    try { return STORE.list(name).length; } catch { return 0; }
  };
  return {
    rooms: STORE.listRooms().length,
    admins: read('admins'),
    players: read('tournamentPlayers'),
    permissions: read('permissions'),
    presets: read('stagePresets'),
    schedules: read('scheduleEvents'),
    opsLogs: read('opsLogs'),
  };
}

async function installEnvironment() {
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  const nodeOk = nodeMajor >= 20;
  const dataProbe = writableProbe(path.dirname(DATA_FILE));
  const keyFile = path.join(path.dirname(DATA_FILE), '.secret-key');
  const keyFromEnv = Boolean(process.env.STARWOLF_SECRET_KEY);
  const keyOk = keyFromEnv || fs.existsSync(keyFile);
  const database = await probeDatabase();
  const tablesOk = database.driver === 'json' ? true : database.ok && database.tableCount > 0;
  const checks = [
    {
      key: 'node', label: 'Node.js 运行时', ok: nodeOk,
      value: `v${process.versions.node}`, detail: nodeOk ? '满足 Node 20+ 要求' : '版本过低，需要 Node 20 或更高版本',
    },
    {
      key: 'data', label: '数据目录写入', ok: dataProbe.ok,
      value: 'data/', detail: dataProbe.detail,
    },
    {
      key: 'secret', label: '落盘加密密钥', ok: keyOk,
      value: keyFromEnv ? '环境变量' : (keyOk ? '.secret-key' : '未配置'),
      detail: keyOk ? '敏感字段可安全加密' : '缺少 STARWOLF_SECRET_KEY 或 data/.secret-key',
    },
    {
      key: 'database', label: '数据库连接', ok: database.ok,
      value: database.label, detail: database.detail,
    },
    {
      key: 'tables', label: '业务数据表', ok: tablesOk,
      value: database.driver === 'json' ? '本地文件' : `${database.tableCount} 张`,
      detail: tablesOk ? '核心表结构与前缀已就绪' : '未发现业务表，请先完成数据库初始化',
    },
  ];
  return {
    checks,
    storage: database,
    counts: collectionCounts(),
    writable: dataProbe.ok,
    secretSource: keyFromEnv ? 'env' : (keyOk ? 'file' : 'missing'),
    dataFile: path.relative(ROOT, DATA_FILE).replace(/\\/g, '/'),
    lockFile: path.relative(ROOT, INSTALL_LOCK_FILE).replace(/\\/g, '/'),
  };
}

function installPublicStatus(req) {
  const lock = readInstallLock();
  const unlock = installUnlockOf(req);
  const activeAdmin = STORE.list('admins').find((a) => a.role === 'super' && a.status === 'active') || null;
  return {
    installed: Boolean(lock),
    locked: Boolean(lock && lock.locked === true && !unlock),
    sealed: Boolean(lock && lock.locked === true),
    unlocked: Boolean(lock && lock.locked === true && unlock),
    unlockExpiresAt: unlock?.expiresAt || 0,
    lock: publicInstallLock(lock),
    admin: {
      hasAdmin: hasAnyAdmin(STORE),
      label: activeAdmin?.nickname || activeAdmin?.username || '',
    },
    setupOnly: SETUP_ONLY,
    setupError: SETUP_ONLY ? SETUP_ERROR : '',
    links: { admin: '/DB', install: '/install' },
    product: { name: '星光狼人杀 · Edge 现场版', version: PRODUCT_VERSION, license: 'MIT' },
  };
}

// ——— 云控同步：安装完成事件先入本地队列，再异步上报 ———
// 只上报实例级最小字段，不带管理员账号、数据库地址/口令、密钥或安装锁口令。
function readCloudControlUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('仅支持 http/https');
    if (parsed.username || parsed.password) throw new Error('URL 不应包含账号密码');
    parsed.hash = '';
    return parsed.toString();
  } catch (error) {
    console.error(`[cloud-sync] 云控 URL 无效，已禁用同步：${error.message}`);
    return '';
  }
}

function cloudIncidentsUrlFrom(base) {
  const text = String(base || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (!/\/instances\/activate\/?$/.test(parsed.pathname)) return '';
    parsed.pathname = parsed.pathname.replace(/\/instances\/activate\/?$/, '/incidents/report');
    return parsed.toString();
  } catch {
    return '';
  }
}

function cloudRuntime() {
  const t = tenant();
  const c = t.cloud || {};
  const envUrl = process.env.CLOUD_CONTROL_URL || process.env.SW_CLOUD_URL || '';
  const rawUrl = envUrl || c.url || '';
  return {
    url: readCloudControlUrl(rawUrl),
    incidentsUrl: readCloudControlUrl(process.env.CLOUD_CONTROL_INCIDENTS_URL || cloudIncidentsUrlFrom(rawUrl)),
    token: String(process.env.CLOUD_CONTROL_TOKEN || c.token || '').trim(),
    installToken: String(process.env.CLOUD_CONTROL_INSTALL_TOKEN || c.installToken || '').trim(),
    secret: String(process.env.CLOUD_CONTROL_SECRET || c.secret || '').trim(),
    enabled: c.enabled !== false,
    urlFromEnv: Boolean(envUrl),
  };
}

// 云更新：清单随授权心跳回带，也支持云控直接推送；下载校验后覆盖文件，必要时重启。
const updater = createUpdater({
  root: ROOT,
  runtimeVersion: PRODUCT_VERSION,
  dataDir: path.join(ROOT, 'data'),
  secret: String(process.env.SW_UPDATE_SECRET || process.env.CLOUD_CONTROL_SECRET || '').trim(),
  channel: String(process.env.SW_UPDATE_CHANNEL || 'stable').trim(),
  auto: process.env.SW_UPDATE_AUTO !== '0',
  log: console,
  onRestart: () => process.exit(0),
});
updater.boot();

function publicLicense() {  const t = tenant();
  const l = t.license || {};
  const merged = {
    customer: '', key: '', type: 'standard', validFrom: '', validTo: '',
    rooms: 0, staff: 0, devices: 0, remark: '', disabled: false, ...l,
  };
  const now = Date.now();
  const from = merged.validFrom ? Date.parse(merged.validFrom) : 0;
  const to = merged.validTo ? Date.parse(merged.validTo) : 0;
  let status = 'unconfigured';
  if (merged.key || merged.customer) {
    if (merged.disabled) status = 'disabled';
    else if (to && to < now) status = 'expired';
    else if (from && from > now) status = 'pending';
    else status = 'valid';
  }
  const labels = { unconfigured: '未配置', valid: '有效', pending: '未生效', expired: '已过期', disabled: '已停用' };
  return {
    ...merged,
    status,
    statusLabel: labels[status],
    updatedAt: Number(l.updatedAt || 0),
    updatedBy: l.updatedBy || '',
    source: l.source || '',
    cloudAt: Number(l.cloudAt || 0),
  };
}

function buildCloudLicensePayload({ req = null, event = 'license.updated', version = 0 } = {}) {
  const lic = publicLicense();
  const lock = readInstallLock() || {};
  return {
    schema: 'star-werewolf.cloud.license.v1',
    eventId: `${lock.installationId || 'unknown'}:${event}:${version}`,
    event,
    installationId: lock.installationId || cloudInstallationCode(),
    instanceCode: cloudInstallationCode(),
    siteUrl: req ? installSiteUrl(req) : '',
    product: { name: '星光狼人杀 · Edge 现场版', version: PRODUCT_VERSION },
    license: {
      customer: lic.customer,
      key: lic.key,
      type: lic.type,
      seats: { rooms: Number(lic.rooms || 0), staff: Number(lic.staff || 0), devices: Number(lic.devices || 0) },
      validFrom: lic.validFrom,
      validTo: lic.validTo,
      status: lic.status,
      remark: lic.remark,
    },
    reportedAt: new Date().toISOString(),
  };
}

function cloudHeaders(cc, { eventId, body }) {
  const timestamp = String(Date.now());
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    // 云控前置 Cloudflare 会拦截非浏览器 UA（返回 403 Request Blocked），这里固定用浏览器 UA。
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'X-SW-Event-Id': eventId,
    'X-SW-Product': 'star-werewolf-edge',
    'X-SW-Timestamp': timestamp,
  };
  if (cc.token) headers.Authorization = `Bearer ${cc.token}`;
  if (cc.installToken) headers['X-SW-Install-Token'] = cc.installToken;
  if (cc.secret) {
    headers['X-SW-Signature'] = `sha256=${crypto.createHmac('sha256', cc.secret).update(`${timestamp}.${body}`).digest('hex')}`;
  }
  return headers;
}

async function postCloud(cc, url, payload) {
  const body = JSON.stringify(payload);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUD_SYNC_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers: cloudHeaders(cc, { eventId: payload.eventId, body }), body, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    let text = '';
    let parsed = null;
    try {
      text = await response.text();
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const detail = cleanText(parsed?.error?.message || parsed?.error || parsed?.message || text || '', 160);
    return { ok: response.ok && parsed && parsed.ok === true, status: response.status, body: parsed, detail };
  } catch (error) {
    clearTimeout(timer);
    return { ok: false, status: 0, body: null, detail: cleanText(error.message || '网络请求失败', 160) };
  }
}

async function pushCloudLicense(req, { event = 'license.updated' } = {}) {
  const cc = cloudRuntime();
  if (!cc.enabled) return { ok: false, reason: 'disabled', message: '云控上报已被关闭' };
  if (!cc.url) return { ok: false, reason: 'not_configured', message: '尚未配置云控地址' };
  const lic = publicLicense();
  const payload = buildCloudLicensePayload({ req, event, version: lic.updatedAt || Date.now() });
  const r = await postCloud(cc, cc.url, payload);
  const t = tenant();
  t.licenseSync = {
    eventId: payload.eventId,
    event,
    at: new Date().toISOString(),
    ok: Boolean(r.ok),
    status: Number(r.status || 0),
    message: r.ok ? '云控已接收' : (r.detail || `HTTP ${r.status}`),
    response: r.body ? cleanText(JSON.stringify(r.body), 300) : '',
  };
  if (!r.ok) {
    try { enqueueCloudEvent(payload); } catch (error) { console.error(`[license] 入队失败：${error.message}`); }
  }
  STORE.save({ meta: 'tenant' });
  return { ok: Boolean(r.ok), status: Number(r.status || 0), message: t.licenseSync.message, at: t.licenseSync.at };
}

// ——— 授权信息：只接收云控下发，本地不提供编辑入口 ———

function normalizeCloudLicense(input) {
  const src = input && typeof input === 'object' ? input : {};
  const lic = src.license && typeof src.license === 'object' ? src.license : src;
  const str = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);
  const num = (v) => {
    const n = Number(v || 0);
    return Number.isFinite(n) && n > 0 ? Math.min(999, Math.floor(n)) : 0;
  };
  const day = (v) => {
    const s = str(v, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
  };
  const seats = lic.seats && typeof lic.seats === 'object' ? lic.seats : {};
  const type = str(lic.type, 12);
  return {
    customer: str(lic.customer, 60),
    key: str(lic.key || lic.licenseKey, 80),
    type: ['standard', 'trial', 'custom'].includes(type) ? type : 'standard',
    validFrom: day(lic.validFrom),
    validTo: day(lic.validTo),
    rooms: num(lic.rooms !== undefined ? lic.rooms : seats.rooms),
    staff: num(lic.staff !== undefined ? lic.staff : seats.staff),
    devices: num(lic.devices !== undefined ? lic.devices : seats.devices),
    remark: str(lic.remark, 120),
    disabled: Boolean(lic.disabled),
  };
}

function applyCloudLicense(input, { source = 'cloud', at = Date.now() } = {}) {
  const t = tenant();
  const lic = normalizeCloudLicense(input);
  t.license = { ...lic, source, cloudAt: at, updatedAt: at, updatedBy: '云控下发' };
  STORE.save({ meta: 'tenant' });
  return publicLicense();
}

async function refreshFromCloud(req, { event = 'instance.ping' } = {}) {
  const cc = cloudRuntime();
  if (!cc.enabled) return { ok: false, applied: false, reason: 'disabled', message: '云控对接已被关闭' };
  if (!cc.url) return { ok: false, applied: false, reason: 'not_configured', message: '服务端未配置云控地址' };
  const payload = buildCloudLicensePayload({ req, event, version: Date.now() });
  const r = await postCloud(cc, cc.url, payload);
  const t = tenant();
  const incoming = r.body && typeof r.body === 'object'
    ? (r.body.license || (r.body.data && r.body.data.license) || null)
    : null;
  let applied = false;
  if (r.ok && incoming) {
    applyCloudLicense(incoming, { source: 'cloud' });
    applied = true;
  }
  t.licenseSync = {
    eventId: payload.eventId,
    event,
    at: new Date().toISOString(),
    ok: Boolean(r.ok),
    applied,
    status: Number(r.status || 0),
    message: r.ok ? (applied ? '云控已下发授权' : '云控已响应，但未携带授权信息') : (r.detail || `HTTP ${r.status}`),
    response: r.body ? cleanText(JSON.stringify(r.body), 300) : '',
  };
  if (!r.ok) {
    try { enqueueCloudEvent(payload); } catch (error) { console.error(`[license] 入队失败：${error.message}`); }
  }
  STORE.save({ meta: 'tenant' });
  try { void updater.consider(r.body, { source: event }); } catch (error) { console.error(`[update] 清单解析失败：${error.message}`); }
  return { ok: Boolean(r.ok), applied, status: t.licenseSync.status, message: t.licenseSync.message, at: t.licenseSync.at };
}

function cloudIngestTokenOk(req) {
  const expected = String(process.env.CLOUD_CONTROL_INSTALL_TOKEN || '').trim();
  if (!expected) return false;
  const given = String(req.headers['x-sw-install-token'] || req.headers['x-install-token'] || '').trim();
  return Boolean(given) && given === expected;
}

// ——— 授权闸门：必须连上云控 + 有效授权，试用版再按版本锁功能 ———

const CLOUD_ONLINE_TTL_MS = 15 * 60 * 1000;
// 离线宽限：云控不可达时（本地/内网测试环境常见），按最近一次下发的有效授权继续放行。
const LICENSE_GRACE_HOURS = Math.max(0, Number(process.env.SW_LICENSE_GRACE_HOURS || 168) || 0);
const LICENSE_GRACE_MS = LICENSE_GRACE_HOURS * 3600 * 1000;

function licenseGate() {
  const cc = cloudRuntime();
  const lic = publicLicense();
  const t = tenant();
  const sync = t.licenseSync || null;
  const lastOkAt = sync && sync.ok ? Date.parse(sync.at || '') : 0;
  const online = Boolean(cc.enabled && cc.url && lastOkAt && Date.now() - lastOkAt <= CLOUD_ONLINE_TTL_MS);
  const raw = [];
  if (!cc.enabled) raw.push('云控对接已关闭');
  else if (!cc.url) raw.push('未配置云控地址');
  if (!online) raw.push(lastOkAt ? '云控心跳已超时' : '尚未连接云控');
  if (lic.status === 'unconfigured') raw.push('未获得云控授权');
  if (lic.status === 'pending') raw.push('授权尚未生效');
  if (lic.status === 'expired') raw.push('授权已过期');
  if (lic.status === 'disabled') raw.push('授权已停用');
  const bypass = process.env.SW_LICENSE_BYPASS === '1';
  const licAt = Number(lic.cloudAt || 0);
  const cachedValid = lic.status === 'valid' && licAt > 0 && Date.now() - licAt <= LICENSE_GRACE_MS;
  const offlineGrace = !online && cachedValid;
  const entitled = online ? lic.status === 'valid' : cachedValid;
  const usable = bypass || entitled;
  if (offlineGrace) raw.unshift(`云控暂不可达，按本地缓存授权放行（宽限剩余 ${Math.max(0, Math.ceil((licAt + LICENSE_GRACE_MS - Date.now()) / 3600000))} 小时）`);
  const tier = lic.type === 'trial' ? 'trial' : (lic.type === 'custom' ? 'custom' : 'standard');
  return {
    bypass,
    usable,
    entitled,
    online,
    offlineGrace,
    graceHours: LICENSE_GRACE_HOURS,
    tier,
    tierLabel: { trial: '试用授权', standard: '正式授权', custom: '定制授权' }[tier],
    status: lic.status,
    statusLabel: lic.statusLabel,
    license: {
      customer: lic.customer, type: lic.type, validFrom: lic.validFrom, validTo: lic.validTo,
      rooms: lic.rooms, staff: lic.staff, devices: lic.devices, cloudAt: lic.cloudAt,
    },
    cloud: {
      enabled: cc.enabled,
      configured: Boolean(cc.url),
      lastSyncAt: sync?.at || '',
      lastSyncOk: Boolean(sync?.ok),
      ttlMinutes: CLOUD_ONLINE_TTL_MS / 60000,
    },
    reason: usable
      ? (bypass && raw.length ? `开发豁免生效（${raw.join('、')}）` : '')
      : raw.join('、'),
    features: {
      createRoom: usable,
      startGame: usable,
      settings: usable,
      testMode: usable,
      tournamentRoom: usable && tier !== 'trial',
      siteAppearance: usable && tier !== 'trial',
      feishu: usable && tier !== 'trial',
      roleArt: usable && tier !== 'trial',
      stagePreset: usable && tier !== 'trial',
      director: usable && tier !== 'trial',
      copyright: usable && tier === 'custom',
    },
  };
}

function gateDeny(res, feature) {
  const g = licenseGate();
  if (!g.usable) {
    json(res, 403, { error: `系统未授权：${g.reason}`, code: 'license_locked', gate: g });
    return true;
  }
  if (feature && !g.features[feature]) {
    json(res, 403, { error: '当前授权版本不支持该功能', code: 'license_feature', feature, gate: g });
    return true;
  }
  return false;
}

// 授权闸门状态（供前端提示条读取）

function emptyCloudSyncState() {
  return { version: 1, pending: [], last: null, updatedAt: '' };
}

function readCloudSyncState() {
  if (!fs.existsSync(CLOUD_SYNC_FILE)) return emptyCloudSyncState();
  try {
    const parsed = JSON.parse(fs.readFileSync(CLOUD_SYNC_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.pending)) return emptyCloudSyncState();
    return { version: 1, pending: parsed.pending, last: parsed.last || null, updatedAt: parsed.updatedAt || '' };
  } catch (error) {
    console.error(`[cloud-sync] 队列文件损坏，已重建：${error.message}`);
    return emptyCloudSyncState();
  }
}

function writeCloudSyncState(state) {
  const payload = {
    version: 1,
    pending: Array.isArray(state.pending) ? state.pending.slice(-50) : [],
    last: state.last || null,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(CLOUD_SYNC_FILE), { recursive: true });
  fs.writeFileSync(CLOUD_SYNC_FILE, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  return payload;
}

function installSiteUrl(req) {
  const configured = String(process.env.PUBLIC_BASE || process.env.SITE_URL || '').trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // 配置值不是合法 URL 时继续用请求头推断，避免安装完成后无法上报站点地址。
    }
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || String(req.headers.host || '').split(',')[0].trim();
  if (!host) return '';
  const proto = forwardedProto || (req.socket?.encrypted ? 'https' : 'http');
  return `${proto}://${host}`;
}

function buildCloudInstallPayload(lock, environment, siteUrl = '') {
  return {
    schema: 'star-werewolf.cloud.v1',
    eventId: `${lock.installationId}:installation.completed`,
    event: 'installation.completed',
    installationId: lock.installationId,
    siteUrl,
    product: lock.product,
    productVersion: lock.productVersion,
    installedAt: lock.installedAt,
    reportedAt: new Date().toISOString(),
    runtime: {
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    },
    storage: {
      driver: lock.storage?.driver || '',
      tableCount: Number(lock.storage?.tableCount || 0),
    },
    admin: {
      present: true,
      role: lock.admin?.role || 'super',
      boundFeishu: Boolean(lock.admin?.boundFeishu),
    },
    counts: environment?.counts || {},
  };
}

function enqueueCloudEvent(payload) {
  const state = readCloudSyncState();
  const eventId = payload.eventId;
  state.pending = state.pending.filter((item) => item.eventId !== eventId);
  state.pending.push({
    eventId,
    event: payload.event,
    payload,
    createdAt: new Date().toISOString(),
    attempts: 0,
    lastError: '',
    lastAttemptAt: '',
  });
  writeCloudSyncState(state);
  return eventId;
}

async function flushCloudSync() {
  if (cloudSyncFlushing) return { ok: false, skipped: true, reason: 'busy' };
  const cc = cloudRuntime();
  if (!cc.enabled || !cc.url) return { ok: false, skipped: true, reason: 'not_configured' };
  cloudSyncFlushing = true;
  const state = readCloudSyncState();
  let sent = 0;
  try {
    for (const item of [...state.pending]) {
      const body = JSON.stringify(item.payload);
      const headers = cloudHeaders(cc, { eventId: item.eventId, body });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CLOUD_SYNC_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(cc.url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      let bodyText = '';
      let responseBody = null;
      try {
        bodyText = await response.text();
        responseBody = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        responseBody = null;
      }
      // 只认云控开放接口的真实成功回执；避免把 SPA 404/HTML 误判为成功。
      const accepted = Boolean(
        response.ok &&
        responseBody &&
        responseBody.ok === true &&
        (responseBody.instanceCode || responseBody.updatedAt || responseBody.created !== undefined)
      ) || (response.status === 409 && responseBody && responseBody.ok === true);
      if (!accepted) {
        const detail = cleanText(responseBody?.error || responseBody?.message || bodyText || `HTTP ${response.status}`, 160);
        throw new Error(`云控返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
      }
      state.pending = state.pending.filter((row) => row.eventId !== item.eventId);
      state.last = { eventId: item.eventId, event: item.event, ok: true, status: response.status, at: new Date().toISOString() };
      writeCloudSyncState(state);
      sent += 1;
    }
    return { ok: true, sent };
  } catch (error) {
    const failed = state.pending[0];
    if (failed) {
      failed.attempts = Number(failed.attempts || 0) + 1;
      failed.lastError = cleanText(error.message, 180);
      failed.lastAttemptAt = new Date().toISOString();
    }
    state.last = {
      eventId: failed?.eventId || '',
      event: failed?.event || '',
      ok: false,
      error: cleanText(error.message, 180),
      at: new Date().toISOString(),
    };
    writeCloudSyncState(state);
    console.error(`[cloud-sync] 上报失败，已保留队列：${error.message}`);
    return { ok: false, error: error.message, sent };
  } finally {
    cloudSyncFlushing = false;
  }
}

function startCloudSyncRetry() {
  const cc = cloudRuntime();
  if (!cc.enabled || !cc.url) {
    console.log('[cloud-sync] 未配置云控地址，安装事件只保留本地队列');
    if (fs.existsSync(CLOUD_SYNC_FILE)) console.log('[cloud-sync] 已配置待上报队列，但缺少云控地址');
    return;
  }
  console.log(`[cloud-sync] 已启用，待上报 ${readCloudSyncState().pending.length} 条`);
  const kick = setTimeout(() => { void flushCloudSync(); }, 2000);
  const timer = setInterval(() => { void flushCloudSync(); }, CLOUD_SYNC_RETRY_MS);
  kick.unref?.();
  timer.unref?.();
}

function startCloudIncidentRetry() {
  const cc = cloudRuntime();
  if (!cc.enabled || !cc.incidentsUrl) {
    console.log('[cloud-incidents] 未配置云控异常接口，异常只保留本地运营日志');
    if (fs.existsSync(CLOUD_INCIDENT_FILE)) console.log('[cloud-incidents] 已有待上报异常队列，但缺少云控异常接口');
    return;
  }
  console.log(`[cloud-incidents] 已启用，待上报 ${readCloudIncidentState().pending.length} 条`);
  const kick = setTimeout(() => { void flushCloudIncidents(); }, 2000);
  const timer = setInterval(() => { void flushCloudIncidents(); }, CLOUD_SYNC_RETRY_MS);
  kick.unref?.();
  timer.unref?.();
}

function emptyCloudIncidentState() {
  return { version: 1, pending: [], last: null, updatedAt: '' };
}

function readCloudIncidentState() {
  if (!fs.existsSync(CLOUD_INCIDENT_FILE)) return emptyCloudIncidentState();
  try {
    const parsed = JSON.parse(fs.readFileSync(CLOUD_INCIDENT_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.pending)) return emptyCloudIncidentState();
    return { version: 1, pending: parsed.pending, last: parsed.last || null, updatedAt: parsed.updatedAt || '' };
  } catch (error) {
    console.error(`[cloud-incidents] 队列文件损坏，已重建：${error.message}`);
    return emptyCloudIncidentState();
  }
}

function writeCloudIncidentState(state) {
  const payload = {
    version: 1,
    pending: Array.isArray(state.pending) ? state.pending.slice(-100) : [],
    last: state.last || null,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(CLOUD_INCIDENT_FILE), { recursive: true });
  fs.writeFileSync(CLOUD_INCIDENT_FILE, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  return payload;
}

function cloudEnvironmentName() {
  const value = String(process.env.SW_ENVIRONMENT || process.env.APP_ENV || '').trim().toLowerCase();
  return ['staging', 'qa', 'demo'].includes(value) ? value : 'production';
}

function cloudInstallationCode() {
  try {
    return cleanText(readInstallLock()?.installationId || '', 64);
  } catch {
    return '';
  }
}

function enqueueCloudIncident(payload) {
  const state = readCloudIncidentState();
  const fingerprint = cleanText(payload.errorFingerprint, 128);
  if (!fingerprint) return '';
  state.pending = state.pending.filter((item) => item.fingerprint !== fingerprint);
  const eventId = `incident:${crypto.randomUUID()}`;
  state.pending.push({
    eventId,
    fingerprint,
    payload,
    createdAt: new Date().toISOString(),
    attempts: 0,
    lastError: '',
    lastAttemptAt: '',
  });
  writeCloudIncidentState(state);
  return eventId;
}

async function flushCloudIncidents() {
  if (cloudIncidentFlushing) return { ok: false, skipped: true, reason: 'busy' };
  const cc = cloudRuntime();
  if (!cc.enabled || !cc.incidentsUrl) return { ok: false, skipped: true, reason: 'not_configured' };
  cloudIncidentFlushing = true;
  const state = readCloudIncidentState();
  let sent = 0;
  try {
    for (const item of [...state.pending]) {
      const body = JSON.stringify(item.payload);
      const headers = cloudHeaders(cc, { eventId: item.eventId, body });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CLOUD_SYNC_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(cc.incidentsUrl, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      let responseBody = null;
      let bodyText = '';
      try {
        bodyText = await response.text();
        responseBody = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        responseBody = null;
      }
      const accepted = Boolean(
        response.ok &&
        responseBody &&
        responseBody.ok === true &&
        (responseBody.incidentId || responseBody.fingerprint)
      );
      if (!accepted) {
        const detail = cleanText(
          responseBody?.error?.message || responseBody?.error || responseBody?.message || bodyText || `HTTP ${response.status}`,
          160,
        );
        throw new Error(`云控异常接口返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
      }
      state.pending = state.pending.filter((row) => row.eventId !== item.eventId);
      state.last = {
        eventId: item.eventId,
        fingerprint: item.fingerprint,
        ok: true,
        status: response.status,
        repeatCount: responseBody.repeatCount,
        at: new Date().toISOString(),
      };
      writeCloudIncidentState(state);
      sent += 1;
    }
    return { ok: true, sent };
  } catch (error) {
    const failed = state.pending[0];
    if (failed) {
      failed.attempts = Number(failed.attempts || 0) + 1;
      failed.lastError = cleanText(error.message, 180);
      failed.lastAttemptAt = new Date().toISOString();
    }
    state.last = {
      eventId: failed?.eventId || '',
      fingerprint: failed?.fingerprint || '',
      ok: false,
      error: cleanText(error.message, 180),
      at: new Date().toISOString(),
    };
    writeCloudIncidentState(state);
    console.error(`[cloud-incidents] 上报失败，已保留队列：${error.message}`);
    return { ok: false, error: error.message, sent };
  } finally {
    cloudIncidentFlushing = false;
  }
}

function roomOf(id) {
  const room = STORE.getRoom(id);
  if (!room) throw Object.assign(new Error('房间不存在'), { code: 404 });
  return room;
}

function hostRoom(req, url, id) {
  const room = roomOf(id);
  if (tokenOf(req, url, 'host') !== room.hostToken) throw Object.assign(new Error('主持凭据无效'), { code: 401 });
  return room;
}

function playerSeat(req, url, room) {
  const seat = D.seatByPlayerToken(room, tokenOf(req, url, 'player'));
  if (!seat) throw Object.assign(new Error('座位凭据无效'), { code: 401 });
  return seat;
}

function adminOf(req, url) {
  const admin = adminByToken(STORE, tokenOf(req, url, 'admin'));
  if (!admin) throw Object.assign(new Error('未登录或会话已过期'), { code: 401 });
  return admin;
}

function staffOf(req, url) {
  const staff = staffByToken(STORE, tokenOf(req, url, 'staff'));
  if (!staff) throw Object.assign(new Error('员工登录已过期，请重新登录'), { code: 401 });
  return staff;
}

function tenant() {
  const all = STORE.all();
  const defaults = {
    name: '星光狼人杀', subtitle: '线下活动系统', primary: '#F0B45A', eventTag: '', mark: true,
    siteTitle: '', logoUrl: '', faviconUrl: '', footerSlogan: '一夜星光 · 一局人心',
    copyright: '© 2026 辽宁神音科技有限公司 · MIT License', customFields: [], roleAssets: {}, systemPath: '',
  };
  if (!all.tenant) {
    all.tenant = { ...defaults };
    STORE.save({ meta: 'tenant' });
  } else {
    let changed = false;
    for (const [k, v] of Object.entries(defaults)) {
      if (all.tenant[k] === undefined) { all.tenant[k] = v; changed = true; }
    }
    STORE.save({ meta: 'tenant' });
  }
  return all.tenant;
}

// 系统管理入口：只保存随机路径，不进入任何公开主题接口；只在超级管理员接口返回。
function systemEntryPath() {
  const t = tenant();
  if (!/^\/sys\/[a-f0-9]{20,40}$/.test(String(t.systemPath || ''))) {
    t.systemPath = `/sys/${crypto.randomBytes(12).toString('hex')}`;
    t.systemPathUpdatedAt = Date.now();
    STORE.save({ meta: 'tenant' });
  }
  return t.systemPath;
}

function superOf(req, url) {
  const admin = adminOf(req, url);
  if (admin.role !== 'super') throw Object.assign(new Error('仅超级管理员可访问'), { code: 403 });
  return admin;
}

const DEFAULT_ROLE_ART = Object.fromEntries(
  Object.keys(ROLE_LABEL).map((role) => [role, `/assets/brand/roles/avatars/${role}.png`]),
);

function roleArtMap() {
  const custom = tenant().roleAssets || {};
  return Object.fromEntries(Object.keys(ROLE_LABEL).map((role) => [
    role,
    String(custom[role] || DEFAULT_ROLE_ART[role] || ''),
  ]));
}

function publicRoles() {
  const art = roleArtMap();
  return Object.keys(ROLE_LABEL).map((role) => ({
    key: role,
    label: ROLE_LABEL[role],
    classKey: ROLE_CLASS[role] || 'civilian',
    artUrl: art[role],
  }));
}

function publicSite() {
  const t = tenant();
  return {
    name: t.name || '星光狼人杀',
    subtitle: t.subtitle || '线下活动系统',
    eventTag: t.eventTag || '',
    primary: t.primary || '#F0B45A',
    siteTitle: t.siteTitle || '',
    logoUrl: t.logoUrl || '',
    faviconUrl: t.faviconUrl || '',
    footerSlogan: t.footerSlogan || '',
    copyright: t.copyright || '',
    customFields: Array.isArray(t.customFields) ? t.customFields : [],
    roleAssets: publicRoles(),
  };
}

function safeAssetUrl(value, { allowEmpty = true } = {}) {
  const url = String(value || '').trim();
  if (!url && allowEmpty) return '';
  if (url.includes('..') || url.includes('\\')) throw new Error('素材地址不合法');
  if (/^\/assets\/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]+$/.test(url)) return url;
  if (/^https:\/\/[^\s"'<>]+$/i.test(url)) return url;
  throw new Error('素材地址必须是 /assets/ 站内路径或 https 图片地址');
}

function cleanCustomFields(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 12).map((row) => ({
    key: String(row?.key || '').trim().slice(0, 32),
    label: String(row?.label || '').trim().slice(0, 40),
    value: String(row?.value || '').trim().slice(0, 200),
  })).filter((row) => row.key && row.label);
}

function newCode({ isTournament = false, isTest = false } = {}) {
  // 四种房号一律 4 个字符，现场一眼可辨：普通 4 位数字、赛事 E+3、测试 T+3、赛事测试 TE+2
  const prefix = isTournament && isTest ? 'TE' : isTournament ? 'E' : isTest ? 'T' : '';
  const digits = prefix.length === 2 ? 2 : 3;
  const candidate = () => (prefix
    ? `${prefix}${String(Math.floor(10 ** (digits - 1) + Math.random() * 9 * 10 ** (digits - 1)))}`
    : String(Math.floor(1000 + Math.random() * 9000)));
  for (let i = 0; i < 80; i += 1) {
    const code = candidate();
    const clash = STORE.listRooms().some((r) => r.code === code && !r.codeReleased);
    if (!clash) return code;
  }
  return candidate();
}

// 赛事身份只由房号决定：E / TE 为赛事房，T 与纯数字为普通房。
// 新生成一律 TE+2 位；TE+3 位是上一版遗留房号，历史房间仍按赛事房识别，避免上线瞬间掉出导播台。
const TOURNAMENT_CODE_RE = /^(?:E\d{3}|TE\d{2,3})$/;
const ROOM_IDLE_MS = 30 * 60 * 1000;

function isTournamentRoom(room) {
  return TOURNAMENT_CODE_RE.test(String(room?.code || '').trim().toUpperCase());
}

function findJoinableRoomByCode(code) {
  // 房号带 E / T 前缀后大小写容易输错，入座按大写比对，纯数字不受影响。
  const value = String(code || '').trim().toUpperCase();
  return STORE.listRooms()
    .filter((r) => String(r.code || '').trim().toUpperCase() === value && !r.codeReleased && r.phase !== PHASES.ENDED)
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
}

function normalizeRoomFlags() {
  for (const room of STORE.listRooms()) {
    let changed = false;
    const expected = isTournamentRoom(room);
    if (Boolean(room.isTournament) !== expected) {
      room.isTournament = expected;
      changed = true;
    }
    if (typeof room.codeReleased !== 'boolean') {
      room.codeReleased = false;
      changed = true;
    }
    if (room.timing?.enabled || room.phaseDeadline) {
      room.timing = { enabled: false, seconds: 120 };
      room.phaseDeadline = 0;
      if (room.speech) room.speech.deadline = 0;
      changed = true;
    }
    if (changed) STORE.putRoom(room);
  }
}

function sweepRooms() {
  const now = Date.now();
  let dissolved = 0;
  let released = 0;
  for (const room of STORE.listRooms()) {
    if (room.phase === PHASES.ENDED) {
      if (room.codeReleased) continue;
      const endedAt = Number(room.endedAt || room.updatedAt || room.lastActivityAt || room.createdAt || 0);
      if (endedAt > 0 && now - endedAt >= ROOM_IDLE_MS) {
        room.codeReleased = true;
        room.codeReleasedAt = now;
        STORE.putRoom(room);
        released += 1;
      }
      continue;
    }
    const heartbeatAt = Math.max(
      Number(room.lastHeartbeatAt || 0),
      Number(room.lastActivityAt || 0),
      Number(room.createdAt || 0),
    );
    if (heartbeatAt > 0 && now - heartbeatAt >= ROOM_IDLE_MS) {
      // 超时解散是系统按规则做出的运营决策，不是技术异常；只记决策，不进异常/云控异常队列。
      autoOpsLog({
        type: 'decision',
        title: '房间超时自动解散',
        content: `房间 ${room.code}（${room.id}）超过 30 分钟无心跳，系统已自动解散并释放房间码。`,
        roomCode: room.code,
        dedupeKey: `room-sweep:${room.id}`,
      });
      STORE.dropRoom(room.id);
      dissolved += 1;
    }
  }
  if (dissolved || released) {
    console.log(`[room-sweep] 自动解散 ${dissolved} 间，释放房间码 ${released} 间`);
  }
}

function save(room, opts) {
  D.touch(room);
  collectRoomOps(room);
  STORE.putRoom(room, { beat: Boolean(opts && opts.beat) });
}

// 阶段推进由主持人手动操作，不再使用服务端自动计时。

function baseUrl(req) {
  return process.env.PUBLIC_BASE || `http://${req.headers.host}`;
}

// ——— 飞书：只做配置校验与实际发信，缺配置时明确报"未配置" ———

function feishuSettings() {
  return STORE.all().feishu ?? null;
}

async function feishuToken(settings) {
  if (!settings?.appId || !settings?.appSecret) throw new Error('飞书应用未配置');
  const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: settings.appId, app_secret: settings.appSecret }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(`飞书鉴权失败：${data.msg || data.code}`);
  return data.tenant_access_token;
}

// 把飞书返回的权限错误翻译成可直接照做的提示
function feishuApiError(data, action = '飞书请求') {
  const code = data?.code;
  const msg = data?.msg || '';
  const need = (data?.error?.permission_violations || [])
    .map((v) => v.subject).filter(Boolean).join('、');
  const link = (msg.match(/https:\/\/open\.feishu\.cn\/app\/[^\s，,）)]+/) || [])[0] || '';
  if (code === 99991672 || /Access denied|scope is required/i.test(msg)) {
    return `飞书应用缺少权限${need ? `（${need}）` : ''}：到开放平台「权限管理 → 开通权限」开通后发布版本${link ? `；开通入口：${link}` : ''}`;
  }
  if (code === 99991663 || code === 99991661 || /Invalid access token/i.test(msg)) {
    return `${action}失败：访问凭证无效。请到后台「飞书」页核对 app_id / app_secret 后重新保存`;
  }
  return `${action}失败：${msg || code}`;
}

async function feishuSendTo(settings, receiveId, text, idType = 'open_id') {
  const tk = await feishuToken(settings);
  const type = idType === 'chat_id' ? 'chat_id' : 'open_id';
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
    body: JSON.stringify({ receive_id: receiveId, msg_type: 'text', content: JSON.stringify({ text }) }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(feishuApiError(data, '飞书发信'));
  return data.data?.message_id || 'ok';
}

async function feishuSend(settings, openId, text) {
  return feishuSendTo(settings, openId, text, 'open_id');
}

// ——— 飞书网页登录（OAuth）：后台、员工、选手共用一套回调 ———

// OAuth state 也写入数据库，避免只留在进程内存里；过期项在每次创建时清理。
const FEISHU_OAUTH_TTL = 10 * 60 * 1000;

function oauthStates() {
  const root = STORE.all();
  if (!root.feishuOAuthStates || typeof root.feishuOAuthStates !== 'object' || Array.isArray(root.feishuOAuthStates)) {
    root.feishuOAuthStates = {};
  }
  return root.feishuOAuthStates;
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

function safeNext(value, fallback) {
  const text = String(value || '').trim();
  if (!text || !text.startsWith('/') || text.startsWith('//')) return fallback;
  return text;
}

async function createOAuthState(data) {
  const now = Date.now();
  const states = oauthStates();
  for (const [key, item] of Object.entries(states)) {
    if (!item || item.expiresAt < now) delete states[key];
  }
  const state = crypto.randomBytes(24).toString('hex');
  states[state] = { ...data, createdAt: now, expiresAt: now + FEISHU_OAUTH_TTL };
  STORE.save({ meta: 'feishuOAuthStates' });
  try { await STORE.flushNow(); } catch (error) {
    console.error('[oauth] 登录状态落库失败：', error.message);
  }
  return state;
}

function feishuRedirectUri(req) {
  if (process.env.FEISHU_REDIRECT_URI) return String(process.env.FEISHU_REDIRECT_URI).trim();
  return `${baseUrl(req).replace(/\/+$/, '')}/api/auth/feishu/callback`;
}

function feishuAuthUrl(req, state) {
  const settings = feishuSettings();
  if (!settings?.appId || !settings?.appSecret || settings.isActive === false) {
    throw new Error('飞书应用未配置或已停用，请先在后台「飞书」页完成配置');
  }
  const authBase = process.env.FEISHU_AUTH_BASE || 'https://open.feishu.cn/open-apis/authen/v1/index';
  const url = new URL(authBase);
  url.searchParams.set('app_id', settings.appId);
  url.searchParams.set('redirect_uri', feishuRedirectUri(req));
  url.searchParams.set('state', state);
  return url.toString();
}

async function feishuAppToken(settings) {
  if (!settings?.appId || !settings?.appSecret) throw new Error('飞书应用未配置');
  const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: settings.appId, app_secret: settings.appSecret }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(feishuApiError(data, '飞书登录鉴权'));
  return data.app_access_token;
}

async function feishuOauthIdentity(settings, code) {
  const appToken = await feishuAppToken(settings);
  const res = await fetch('https://open.feishu.cn/open-apis/authen/v1/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${appToken}` },
    body: JSON.stringify({ grant_type: 'authorization_code', code }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(feishuApiError(data, '飞书登录换取用户身份'));
  const user = data.data || {};
  const identity = {
    openId: user.open_id || '',
    unionId: user.union_id || '',
    userId: user.user_id || '',
    name: user.name || user.en_name || '',
    avatarUrl: user.avatar_url || user.avatar_thumb || '',
    email: user.email || '',
  };
  if (identity.openId && !identity.email) {
    try {
      const infoRes = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
        headers: { Authorization: `Bearer ${user.access_token || ''}` },
      });
      const info = await infoRes.json();
      if (info.code === 0) {
        identity.email = info.data?.email || identity.email;
        identity.name = info.data?.name || identity.name;
        identity.avatarUrl = info.data?.avatar_url || identity.avatarUrl;
        identity.userId = info.data?.user_id || identity.userId;
      }
    } catch { /* 用户信息补全失败不影响登录主链路 */ }
  }
  if (!identity.openId && !identity.userId) throw new Error('飞书未返回可用的用户身份');
  return identity;
}

function oauthFail(res, role, message) {
  const target = role === 'player'
    ? '/player/login'
    : role === 'admin'
      ? '/DB'
      : '/staff/login';
  redirect(res, `${target}?feishuError=${encodeURIComponent(message)}`);
}

// ——— 路由表 ———

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });
route('GET', '/api/license-gate', async (req, res) => json(res, 200, { ok: true, gate: licenseGate() }));
const seg = (s) => s.split('/').filter(Boolean);

function match(pattern, pathname) {
  const a = seg(pattern);
  const b = seg(pathname);
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].startsWith(':')) params[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

// 公开
route('GET', '/api/health', async (req, res) => json(res, 200, { ok: true, kernel: 'star-werewolf-core', version: '0.2.0' }));

// ——— 安装向导：首次安装、安装锁、临时维护解锁 ———
route('GET', '/api/install/status', async (req, res) => {
  const status = installPublicStatus(req);
  const environment = await installEnvironment();
  return json(res, 200, {
    ...status,
    ...environment,
    publicReadOnly: true,
  });
});

route('POST', '/api/install/database', async (req, res, p, body) => {
  if (!installMutationAllowed(req)) {
    return json(res, 423, { error: '系统已上安装锁。请输入安装锁口令临时解锁后再操作。' });
  }
  if (installWriteBusy) return json(res, 409, { error: '安装请求正在处理，请稍候' });
  installWriteBusy = true;
  let switched = false;
  const envKeys = ['STORE_DRIVER', 'DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'DB_PREFIX'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const restoreEnv = () => {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  };
  try {
    const dbConfig = normalizeDbConfig(body || {});
    const prepared = await prepareMysqlDatabase(dbConfig);
    if (!SETUP_ONLY && STORE?.flushNow) {
      try {
        await STORE.flushNow();
      } catch (error) {
        return json(res, 409, { error: `旧数据库保存失败，未切换连接：${cleanText(error.message, 180)}` });
      }
    }

    const oldStore = STORE;
    applyDbConfig(dbConfig);
    let nextStore;
    try {
      nextStore = createStore(DATA_FILE);
    } catch (error) {
      restoreEnv();
      throw error;
    }
    try {
      writeSavedDbConfig(dbConfig);
    } catch (error) {
      restoreEnv();
      await nextStore.close().catch(() => {});
      throw error;
    }

    STORE = nextStore;
    switched = true;
    SETUP_ONLY = false;
    SETUP_ERROR = '';
    try {
      await oldStore?.close?.();
    } catch {
      // 旧连接关闭失败不影响新连接已经生效。
    }
    let environment;
    try {
      environment = await installEnvironment();
    } catch {
      environment = { storage: null, checks: [] };
    }
    return json(res, 200, {
      ok: true,
      databaseCreated: prepared.databaseCreated,
      tableCount: prepared.tableCount,
      storage: environment.storage,
      checks: environment.checks,
    });
  } catch (error) {
    if (!switched) restoreEnv();
    return json(res, 400, { error: `数据库连接或初始化失败：${cleanText(error.message, 260)}` });
  } finally {
    installWriteBusy = false;
  }
});

route('POST', '/api/install/unlock', async (req, res, p, body) => {
  const lock = readInstallLock();
  if (!lock) return json(res, 404, { error: '系统尚未安装，无需解锁' });
  if (lock.locked !== true) return json(res, 200, { ok: true, alreadyUnlocked: true });
  if (lock.corrupted) {
    return json(res, 409, { error: '安装锁文件损坏，已按安全策略锁定。请恢复 data/install.lock 备份或联系开发者。' });
  }
  const now = Date.now();
  if (Number(lock.lockedUntil || 0) > now) {
    return json(res, 429, { error: `解锁尝试过多，请在 ${Math.ceil((Number(lock.lockedUntil) - now) / 60000)} 分钟后重试` });
  }
  const installKey = String(body.installKey || '').trim().toUpperCase();
  if (!installKey) return json(res, 400, { error: '请输入安装锁口令' });
  const hash = sha256Hex(installKey);
  if (!safeHashEqual(hash, lock.lockKeyHash)) {
    const failedAttempts = Number(lock.failedAttempts || 0) + 1;
    if (failedAttempts >= INSTALL_MAX_ATTEMPTS) {
      lock.failedAttempts = 0;
      lock.lockedUntil = now + INSTALL_ATTEMPT_LOCK_MS;
      lock.lastFailedAt = now;
      writeInstallLock(lock);
      return json(res, 429, { error: '连续 5 次口令错误，安装锁已临时封禁 15 分钟' });
    }
    lock.failedAttempts = failedAttempts;
    lock.lastFailedAt = now;
    writeInstallLock(lock);
    return json(res, 403, { error: `安装锁口令不正确，还可尝试 ${INSTALL_MAX_ATTEMPTS - failedAttempts} 次` });
  }
  lock.failedAttempts = 0;
  lock.lockedUntil = null;
  lock.lastUnlockAt = now;
  writeInstallLock(lock);
  const unlockToken = crypto.randomBytes(24).toString('hex');
  const expiresAt = now + INSTALL_UNLOCK_TTL;
  installUnlocks.set(unlockToken, { expiresAt, createdAt: now });
  return json(res, 200, {
    ok: true,
    unlockToken,
    expiresAt,
    ttlSeconds: Math.floor(INSTALL_UNLOCK_TTL / 1000),
    message: '维护模式已临时解锁，10 分钟内可重新运行安装向导。',
  });
});

route('POST', '/api/install/complete', async (req, res, p, body) => {
  if (!installMutationAllowed(req)) {
    return json(res, 423, { error: '系统已上安装锁。请输入安装锁口令临时解锁后再操作。' });
  }
  if (body.accepted !== true) return json(res, 400, { error: '请先确认 MIT License 与安装锁说明' });
  if (installWriteBusy) return json(res, 409, { error: '安装请求正在处理，请稍候' });
  installWriteBusy = true;
  try {
    const environment = await installEnvironment();
    const failed = environment.checks.filter((item) => !item.ok);
    if (failed.length) {
      return json(res, 409, {
        error: `环境检查未通过：${failed.map((item) => item.label).join('、')}`,
        checks: environment.checks,
      });
    }

    let admin = STORE.list('admins').find((a) => a.role === 'super' && a.status === 'active') || null;
    if (!admin) {
      const username = cleanText(body.username, 48);
      const password = String(body.password || '');
      if (!/^[A-Za-z0-9_.-]{3,48}$/.test(username)) {
        return json(res, 400, { error: '管理员账号需为 3-48 位字母、数字、下划线、点或短横线' });
      }
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        return json(res, 400, { error: '管理员密码至少 8 位，且必须同时包含字母与数字' });
      }
      admin = createAdmin(STORE, {
        username,
        password,
        nickname: cleanText(body.nickname, 30) || username,
        role: 'super',
      });
    }

    // 管理员必须先落盘，再写安装锁；避免“锁已写、账号却在内存里”的半安装状态。
    await STORE.flushNow();

    const previous = readInstallLock();
    const installKey = makeInstallKey();
    const now = Date.now();
    const installationId = previous?.installationId || makeInstallationId();
    const lock = {
      version: 1,
      locked: true,
      installationId,
      installedAt: previous?.installedAt || new Date(now).toISOString(),
      resealedAt: previous ? new Date(now).toISOString() : '',
      product: 'star-werewolf edge',
      productVersion: PRODUCT_VERSION,
      nodeVersion: process.versions.node,
      storage: {
        driver: environment.storage.driver,
        label: environment.storage.label,
        host: environment.storage.host || '',
        port: environment.storage.port || '',
        database: environment.storage.database || '',
        user: environment.storage.user || '',
        prefix: environment.storage.prefix || '',
        tableCount: environment.storage.tableCount || 0,
      },
      admin: {
        id: admin.id,
        username: admin.username,
        nickname: admin.nickname || '',
        role: admin.role,
        boundFeishu: Boolean(admin.feishuOpenId),
      },
      lockKeyHash: sha256Hex(installKey),
      lockKeyHint: `SW-****-****-****-${installKey.slice(-4)}`,
      failedAttempts: 0,
      lockedUntil: null,
      createdAt: now,
    };
    writeInstallLock(lock);
    installUnlocks.clear();
    try {
      enqueueCloudEvent(buildCloudInstallPayload(lock, environment, installSiteUrl(req)));
      void flushCloudSync();
    } catch (cloudError) {
      console.error(`[cloud-sync] 安装完成事件入队失败：${cloudError.message}`);
    }
    return json(res, 201, {
      ok: true,
      installationKey: installKey,
      installationId,
      installedAt: lock.installedAt,
      lock: publicInstallLock(lock),
      admin: publicAdmin(admin),
      links: { admin: '/DB' },
      message: '安装完成。安装锁口令只显示这一次，请立即保存。',
    });
  } finally {
    installWriteBusy = false;
  }
});

// 联调用：主动制造一个 500，走正式 catch → reportIncident → 飞书开发者通知链路。
// 默认口令可用环境变量 INCIDENT_TEST_KEY 覆盖；不带正确口令一律按 404 处理。
const INCIDENT_TEST_KEY = String(process.env.INCIDENT_TEST_KEY || 'star-werewolf-test');
route('GET', '/api/debug/incident-test', async (req, res, p, body, url) => {
  if (String(url.searchParams.get('key') || '') !== INCIDENT_TEST_KEY) {
    return json(res, 404, { error: '接口或页面不存在' });
  }
  throw new TypeError(`【测试异常】飞书开发者通知链路 ${new Date().toISOString()}（非真实故障，可忽略）`);
});
route('GET', '/api/theme', async (req, res) => json(res, 200, {
  ...themeFor(tenant()),
  roleArt: roleArtMap(),
  roles: publicRoles(),
  testMode: TEST_MODE,
}));
route('GET', '/api/scripts', async (req, res) => json(res, 200, {
  scripts: Object.values(SCRIPTS).map((s) => ({
    key: s.key, label: s.label, seats: s.seats, tag: s.tag,
    comp: Object.entries(s.comp).map(([role, n]) => ({ role, n })),
  })),
}));

// 房间
route('POST', '/api/werewolf/rooms', async (req, res, p, body, url) => {
  if (!SCRIPTS[String(body.script || '12')]) return json(res, 400, { error: '未知局型' });
  if (gateDeny(res, 'createRoom')) return;
  if (body.isTournament && gateDeny(res, 'tournamentRoom')) return;
  if (body.isTest && gateDeny(res, 'testMode')) return;
  if (body.presetId && gateDeny(res, 'stagePreset')) return;
  const staff = staffByToken(STORE, tokenOf(req, url, 'staff'));
  const admin = adminByToken(STORE, tokenOf(req, url, 'admin'));
  const superAdmin = admin?.role === 'super';
  if (body.isTournament) {
    // 赛事入口以登录为准：员工会话直接通过；超级管理员默认具备赛事入口。
    // 普通管理员仍按测试模式 + 赛事权限双门禁。
    if (!staff && !superAdmin) {
      if (!TEST_MODE) return json(res, 403, { error: '赛事模式未开启（当前不是测试模式）' });
      if (!permissionOf(STORE, String(body.userId || admin?.id || ''))) {
        return json(res, 403, { error: '没有赛事权限，不能创建赛事房' });
      }
    }
  }
  const isTournament = Boolean(body.isTournament);
  const code = newCode({ isTournament, isTest: Boolean(body.isTest) });
  const room = D.createRoom({
    script: String(body.script || '12'),
    hostName: body.hostName || staff?.name || (superAdmin ? '超级管理员' : '主持人'),
    isTournament: isTournamentRoom({ code }),
    isTest: Boolean(body.isTest),
    testMode: body.testMode || 'real',
    code,
  });
  if (body.presetId) {
    const preset = STORE.list('stagePresets').find((x) => x.id === String(body.presetId));
    if (preset?.settings) room.stageSettings = { ...room.stageSettings, ...preset.settings };
  }
  save(room);
  return json(res, 201, { roomId: room.id, code: room.code, hostToken: room.hostToken });
});

route('POST', '/api/werewolf/rooms/join', async (req, res, p, body) => {
  if (body.inviteToken) {
    const room = STORE.listRooms().find((r) => r.seats.some((s) => s.inviteToken === String(body.inviteToken)));
    if (!room) return json(res, 404, { error: '邀请已失效' });
    const seat = D.joinByInvite(room, String(body.inviteToken), body.nickname);
    save(room);
    return json(res, 200, { roomId: room.id, seatNo: seat.no, playerToken: seat.playerToken, nickname: seat.nickname });
  }
  const room = findJoinableRoomByCode(body.code);
  if (!room) return json(res, 404, { error: '房间号不存在' });
  // 赛事房不开放游客用房间号自助入座：选手须走员工登录，其他座位由主持人发邀请
  if (isTournamentRoom(room)) return json(res, 403, { error: '赛事房请通过员工登录进入' });
  const seat = D.joinByCode(room, body.nickname);
  if (body.tournamentPlayerId) seat.tournamentPlayerId = String(body.tournamentPlayerId);
  save(room);
  return json(res, 200, { roomId: room.id, seatNo: seat.no, playerToken: seat.playerToken, nickname: seat.nickname });
});

route('POST', '/api/werewolf/player-login', async (req, res, p, body) => {
  const { code, feishuUserId, feishuOpenId, miaodaUserId, name } = body;
  if (!feishuUserId && !miaodaUserId && !feishuOpenId) return json(res, 400, { error: '缺少飞书身份' });
  const player = playerByFeishu(STORE, { feishuUserId, feishuOpenId, miaodaUserId });
  if (!player) return json(res, 404, { error: '你的飞书账号还没有绑定赛事选手，请联系主办方' });
  const room = findJoinableRoomByCode(code);
  if (!room) return json(res, 404, { error: '赛事房间不存在' });
  const seat = D.joinByCode(room, name || player.nickname);
  seat.tournamentPlayerId = player.id;
  save(room);
  return json(res, 200, { roomId: room.id, seatNo: seat.no, playerToken: seat.playerToken, nickname: seat.nickname });
});

// 飞书网页登录入口：role=admin|staff|player；player 需带房号 code
route('GET', '/api/auth/feishu/start', async (req, res, p, body, url) => {
  const role = String(url.searchParams.get('role') || 'staff');
  try {
    if (!['admin', 'staff', 'player'].includes(role)) throw new Error('登录入口无效');
    const code = String(url.searchParams.get('code') || '').trim();
    if (role === 'player' && !code) throw new Error('请先填写房间号');
    const state = await createOAuthState({
      kind: 'login',
      role,
      code,
      next: safeNext(url.searchParams.get('next'), role === 'player' ? '/player/login' : role === 'admin' ? '/DB' : '/host/create'),
    });
    redirect(res, feishuAuthUrl(req, state));
  } catch (e) {
    oauthFail(res, role, e.message);
  }
});

route('GET', '/api/auth/feishu/callback', async (req, res, p, body, url) => {
  const state = String(url.searchParams.get('state') || '');
  const states = oauthStates();
  const entry = states[state];
  if (entry) {
    delete states[state];
    STORE.save({ meta: 'feishuOAuthStates' });
    try { await STORE.flushNow(); } catch (error) {
      console.error('[oauth] 登录状态清理落库失败：', error.message);
    }
  }
  const role = entry?.role || 'staff';
  if (!entry || entry.expiresAt < Date.now()) return oauthFail(res, role, '登录状态已过期，请重新发起登录');
  if (url.searchParams.get('error')) {
    return oauthFail(res, role, `飞书授权未完成：${url.searchParams.get('error_description') || url.searchParams.get('error')}`);
  }
  const code = String(url.searchParams.get('code') || '');
  if (!code) return oauthFail(res, role, '飞书未返回授权码');

  try {
    const identity = await feishuOauthIdentity(feishuSettings(), code);
    if (entry.kind === 'bind') {
      const target = STORE.list('admins').find((a) => a.id === entry.adminId);
      if (!target) throw new Error('要绑定的管理员不存在');
      bindAdminFeishu(STORE, target, identity);
      return redirect(res, '/DB#feishuBound=1');
    }

    if (role === 'staff') {
      // 员工验证后只进入主持前台：不绑定管理员、不签发后台 token、不跳 /DB。
      const staffToken = issueStaffSession(STORE, identity, {
        ip: req.socket?.remoteAddress || '',
        userAgent: String(req.headers['user-agent'] || ''),
      });
      const next = String(entry.next || '/host/create');
      const target = next.startsWith('/') && !next.startsWith('//') ? next : '/host/create';
      const base = target.split('#')[0];
      return redirect(res, `${base}#staffToken=${encodeURIComponent(staffToken)}`);
    }

    if (role === 'admin') {
      const admin = adminByFeishu(STORE, identity);
      if (!admin) throw new Error('该飞书账号还没有绑定后台管理员，请联系超级管理员在「管理员」页完成绑定');
      if (admin.status !== 'active') throw new Error('该管理员账号已停用');
      bindAdminFeishu(STORE, admin, identity);
      admin.lastLoginAt = Date.now();
      STORE.save({ colls: ['admins', 'adminSessions'] });
      const sessionToken = issueAdminSession(STORE, admin, {
        ip: req.socket?.remoteAddress || '',
        userAgent: String(req.headers['user-agent'] || ''),
      });
      return redirect(res, `/DB#adminToken=${encodeURIComponent(sessionToken)}`);
    }

    const player = playerByFeishu(STORE, { feishuUserId: identity.userId, feishuOpenId: identity.openId });
    if (!player) throw new Error('你的飞书账号还没有绑定赛事选手，请联系主办方');
    if (player.status && player.status !== 'active') throw new Error('该选手账号已停用');
    const room = findJoinableRoomByCode(entry.code);
    if (!room) throw new Error('赛事房间不存在');
    const seat = D.joinByCode(room, player.nickname);
    seat.tournamentPlayerId = player.id;
    save(room);
    return redirect(res, `/player/room/${encodeURIComponent(room.id)}?playerToken=${encodeURIComponent(seat.playerToken)}`);
  } catch (e) {
    return oauthFail(res, role, e.message);
  }
});

route('POST', '/api/admin-auth/feishu/bind/start', async (req, res, p, body, url) => {
  const current = await adminOf(req, url);
  const targetId = String(body.adminId || '').trim();
  const target = STORE.list('admins').find((a) => a.id === targetId);
  if (!target) return json(res, 404, { error: '管理员不存在' });
  if (current.role !== 'super' && current.id !== target.id) {
    return json(res, 403, { error: '只有超级管理员可以绑定其他账号' });
  }
  const state = createOAuthState({ kind: 'bind', role: 'admin', adminId: target.id });
  try {
    return json(res, 200, { url: feishuAuthUrl(req, state) });
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
});

route('GET', '/api/werewolf/rooms/:id/state', async (req, res, p, body, url) => {
  const room = roomOf(p.id);
  const hostTok = tokenOf(req, url, 'host');
  const playerTok = tokenOf(req, url, 'player');
  if (hostTok && hostTok === room.hostToken) return json(res, 200, { role: 'host', view: D.hostView(room) });
  const seat = playerTok ? D.seatByPlayerToken(room, playerTok) : null;
  if (seat) return json(res, 200, { role: 'player', view: D.playerView(room, seat) });
  if (!isTournamentRoom(room)) return json(res, 403, { error: '普通房间不提供直播贴片' });
  return json(res, 200, { role: 'public', view: D.publicView(room), stage: D.stageView(room) });
});

route('GET', '/api/werewolf/rooms/:id/review', async (req, res, p, body, url) => {
  const room = roomOf(p.id);
  const admin = adminByToken(STORE, tokenOf(req, url, 'admin'));
  const isHost = tokenOf(req, url, 'host') === room.hostToken;
  const isPlayer = Boolean(D.seatByPlayerToken(room, tokenOf(req, url, 'player')));
  if (!admin && !isHost && !isPlayer) return json(res, 403, { error: '复盘仅对参与方与后台开放' });
  return json(res, 200, D.reviewView(room));
});

route('POST', '/api/werewolf/rooms/:id/heartbeat', async (req, res, p, body) => {
  const room = roomOf(p.id);
  const seat = D.heartbeat(room, String(body.playerToken || ''));
  save(room, { beat: true });
  return json(res, 200, { ok: Boolean(seat) });
});

route('POST', '/api/werewolf/rooms/:id/host-heartbeat', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.hostHeartbeat(room);
  save(room, { beat: true });
  return json(res, 200, { ok: true });
});

route('POST', '/api/werewolf/rooms/:id/confirm-role', async (req, res, p, body, url) => {
  const room = roomOf(p.id);
  const seat = playerSeat(req, url, room);
  D.confirmRole(room, seat.no);
  save(room);
  return json(res, 200, { ok: true, confirmed: true });
});

route('POST', '/api/werewolf/rooms/:id/host-confirm-role/:seatNo', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.hostConfirmRole(room, Number(p.seatNo));
  save(room);
  return json(res, 200, { ok: true, calledSeat: room.calledSeat ?? null });
});

// 赛事叫号：下一位 / 手动放行当前号
route('POST', '/api/werewolf/rooms/:id/call-next', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const called = D.callNextSeat(room, body.seatNo ? Number(body.seatNo) : null);
  save(room);
  return json(res, 200, { ok: true, calledSeat: called });
});

route('POST', '/api/werewolf/rooms/:id/pass-seat/:seatNo', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const seatNo = Number(p.seatNo);
  D.passSeat(room, seatNo);
  save(room);
  logRoomDecision(room, '手动放行叫号', `赛事房 ${room.code} 的 ${seatNo} 号已由主持人手动放行。`);
  return json(res, 200, { ok: true, calledSeat: room.calledSeat ?? null });
});

route('DELETE', '/api/werewolf/rooms/:id', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  logRoomDecision(room, '房主解散房间', `赛事房 ${room.code} 已由房主解散，房间码释放。`);
  STORE.dropRoom(room.id);
  return json(res, 200, { ok: true });
});

// 座位
route('PATCH', '/api/werewolf/rooms/:id/players/:seatNo/seat', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.moveSeat(room, Number(p.seatNo), Number(body.toSeat));
  save(room);
  return json(res, 200, { ok: true });
});

route('DELETE', '/api/werewolf/rooms/:id/players/:seatNo/kick', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const seatNo = Number(p.seatNo);
  const playerName = room.seats?.[seatNo - 1]?.nickname || '';
  D.releaseSeat(room, seatNo);
  save(room);
  logRoomDecision(room, '主持人移出选手', `赛事房 ${room.code} 的 ${seatNo} 号${playerName ? `（${playerName}）` : ''}已被主持人移出座位。`);
  return json(res, 200, { ok: true });
});

route('PATCH', '/api/werewolf/rooms/:id/players/:seatNo/nickname', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.renameSeat(room, Number(p.seatNo), body.nickname);
  save(room);
  return json(res, 200, { ok: true });
});

route('POST', '/api/werewolf/rooms/:id/seats/:seatNo/seat-invite', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const inviteToken = D.issueInvite(room, Number(p.seatNo));
  save(room);
  return json(res, 200, {
    inviteToken, seatNo: Number(p.seatNo),
    url: `${baseUrl(req)}/player/join?seat=${inviteToken}`,
  });
});

route('POST', '/api/werewolf/rooms/:id/assign-player', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const player = STORE.list('tournamentPlayers').find((x) => x.id === body.playerId);
  if (!player) return json(res, 404, { error: '选手不存在' });
  const seat = D.claimSeat(room, Number(body.seatNo), player.nickname, { tournamentPlayerId: player.id });
  seat.avatarUrl = player.avatarUrl || seat.avatarUrl;
  save(room);
  return json(res, 200, { seatNo: seat.no, nickname: seat.nickname });
});

route('DELETE', '/api/werewolf/rooms/:id/seats/:seatNo/assign-player', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.releaseSeat(room, Number(p.seatNo));
  save(room);
  return json(res, 200, { ok: true });
});

route('POST', '/api/werewolf/rooms/:id/send-seat-notification', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const seat = D.findSeat(room, Number(body.seatNo));
  const player = STORE.list('tournamentPlayers').find((x) => x.id === seat.tournamentPlayerId);
  if (!seat.inviteToken) D.issueInvite(room, seat.no);
  const link = `${baseUrl(req)}/player/join?seat=${seat.inviteToken}`;
  try {
    if (!player?.feishuOpenId) throw new Error('该选手未绑定飞书 OpenID');
    await feishuSend(feishuSettings(), player.feishuOpenId, `【星光狼人杀】你的座位是 ${seat.no} 号，点此入座：${link}`);
    seat.seatNotifyStatus = 'sent';
    seat.seatNotifyError = '';
  } catch (err) {
    seat.seatNotifyStatus = 'failed';
    seat.seatNotifyError = err.message;
  }
  save(room);
  return json(res, 200, { status: seat.seatNotifyStatus, error: seat.seatNotifyError, url: link });
});

route('GET', '/api/werewolf/rooms/:id/seat-players', async (req, res, p) => {
  const room = roomOf(p.id);
  return json(res, 200, {
    seats: room.seats.map((s) => {
      const pl = STORE.list('tournamentPlayers').find((x) => x.id === s.tournamentPlayerId);
      return {
        seatNo: s.no, nickname: s.nickname, claimed: s.claimed,
        tournamentPlayerId: s.tournamentPlayerId,
        player: pl ? publicPlayer(pl) : null,
        notifyStatus: s.seatNotifyStatus,
        notifyError: s.seatNotifyError,
      };
    }),
  });
});

// 流程
route('POST', '/api/werewolf/rooms/:id/start', async (req, res, p, body, url) => {
  if (gateDeny(res, 'startGame')) return;
  const room = hostRoom(req, url, p.id);
  D.startGame(room);
  save(room);
  return json(res, 200, { phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/enter-first-night', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.enterFirstNight(room);
  save(room);
  return json(res, 200, { phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/advance', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.advance(room, { force: Boolean(body.force) });
  save(room);
  return json(res, 200, { phase: room.phase, winner: room.winner, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/night-action', async (req, res, p, body, url) => {
  const room = roomOf(p.id);
  if (tokenOf(req, url, 'host') !== room.hostToken) {
    throw Object.assign(new Error('选手端夜间为只读等待，夜间行动由主持人统一代操作'), { code: 403 });
  }
  const result = D.hostSubmitNight(room, body.action || body);
  save(room);
  return json(res, 200, { ok: true, phase: room.phase, result });
});

route('POST', '/api/werewolf/rooms/:id/resolve-night', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.nextNightPhase(room);
  save(room);
  return json(res, 200, { phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/start-speech', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.startSpeech(room, { seconds: body.seconds, startSeat: body.startSeat });
  save(room);
  return json(res, 200, { phase: room.phase, speech: room.speech });
});

route('POST', '/api/werewolf/rooms/:id/reset-timer', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const r = D.resetPhaseTimer(room, { seconds: body.seconds });
  save(room);
  return json(res, 200, { ...r, phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/next-speech', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.nextSpeech(room);
  save(room);
  return json(res, 200, { phase: room.phase, speech: room.speech });
});

route('POST', '/api/werewolf/rooms/:id/next-last-words', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.nextLastWords(room);
  save(room);
  return json(res, 200, { phase: room.phase, speech: room.speech });
});

route('PATCH', '/api/werewolf/rooms/:id/vote-candidate', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const list = D.setVoteCandidates(room, body.seats || []);
  save(room);
  return json(res, 200, { candidates: list });
});

route('POST', '/api/werewolf/rooms/:id/vote', async (req, res, p, body, url) => {
  const room = roomOf(p.id);
  const seat = playerSeat(req, url, room);
  D.submitVote(room, seat, body.target ?? null);
  save(room);
  return json(res, 200, { ok: true, voted: room.ballots.length });
});

route('POST', '/api/werewolf/rooms/:id/finish-vote', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const result = D.finishVote(room);
  save(room);
  return json(res, 200, { result, phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/proceed-after-vote', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.advance(room, { force: true });
  save(room);
  return json(res, 200, { phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/exile', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  const seatNo = Number(body.seatNo);
  const playerName = room.seats?.[seatNo - 1]?.nickname || '';
  const result = D.exile(room, seatNo);
  save(room);
  logRoomDecision(room, '强制放逐', `赛事房 ${room.code} 的 ${seatNo} 号${playerName ? `（${playerName}）` : ''}被主持人强制放逐。`);
  return json(res, 200, { result, phase: room.phase, view: D.hostView(room) });
});

route('POST', '/api/werewolf/rooms/:id/hunter-shot', async (req, res, p, body, url) => {
  const room = roomOf(p.id);
  let result;
  if (tokenOf(req, url, 'host') === room.hostToken) {
    result = D.hostSubmitShot(room, body.target ?? null);
  } else {
    const seat = playerSeat(req, url, room);
    result = D.submitShot(room, seat, body.target ?? null);
  }
  save(room);
  return json(res, 200, { ok: true, phase: room.phase, result });
});

route('POST', '/api/werewolf/rooms/:id/next-night', async (req, res, p, body, url) => {
  const room = hostRoom(req, url, p.id);
  D.advance(room, { force: true });
  save(room);
  return json(res, 200, { phase: room.phase, view: D.hostView(room) });
});

// 测试房
route('POST', '/api/werewolf/test/rooms', async (req, res, p, body) => {
  if (gateDeny(res, 'testMode')) return;
  const isTournament = Boolean(body.tournament);
  if (isTournament && gateDeny(res, 'tournamentRoom')) return;
  // allbots：12 个座位全部由虚拟玩家占位；bots：1 号座位留给真人；real：全部留给真人
  const mode = ['allbots', 'bots', 'real'].includes(String(body.mode)) ? String(body.mode) : 'real';
  const code = newCode({ isTest: true, isTournament });
  const room = D.createRoom({
    script: String(body.script || '12'), hostName: '测试房',
    isTest: true, isTournament: isTournamentRoom({ code }),
    testMode: mode === 'real' ? 'real' : 'bots',
    code,
  });
  room.seats.forEach((s, i) => {
    s.claimed = mode === 'allbots' ? true : (mode === 'bots' && i > 0);
    s.nickname = s.claimed ? `机器人${i + 1}` : '';
  });
  save(room);
  return json(res, 201, { roomId: room.id, code: room.code, hostToken: room.hostToken, isTest: true });
});

route('POST', '/api/werewolf/test/rooms/:id/reset', async (req, res, p, body, url) => {
  if (gateDeny(res, 'testMode')) return;
  const room = hostRoom(req, url, p.id);
  D.resetTestRoom(room);
  save(room);
  return json(res, 200, { phase: room.phase });
});

route('POST', '/api/werewolf/test/rooms/:id/skip-phase', async (req, res, p, body, url) => {
  if (gateDeny(res, 'testMode')) return;
  const room = hostRoom(req, url, p.id);
  D.skipPhase(room);
  save(room);
  return json(res, 200, { phase: room.phase, view: D.hostView(room) });
});

route('DELETE', '/api/werewolf/test/rooms/:id', async (req, res, p, body, url) => {
  if (gateDeny(res, 'testMode')) return;
  const room = hostRoom(req, url, p.id);
  STORE.dropRoom(room.id);
  return json(res, 200, { ok: true });
});

// 后台：房间
route('GET', '/api/werewolf/admin/rooms', async (req, res, p, body, url) => {
  adminOf(req, url);
  const status = url.searchParams.get('status') || '';
  const keyword = (url.searchParams.get('keyword') || '').trim();
  const code = (url.searchParams.get('code') || '').trim();
  const gameId = (url.searchParams.get('gameId') || '').trim();
  const from = (url.searchParams.get('from') || '').trim();
  const to = (url.searchParams.get('to') || '').trim();
  const page = Math.max(1, Number(url.searchParams.get('page') || 1));
  const pageSize = Math.min(50, Math.max(5, Number(url.searchParams.get('pageSize') || 20)));
  let list = STORE.listRooms().slice().sort((a, b) => b.createdAt - a.createdAt);
  if (status) list = list.filter((r) => r.phase === status);
  if (keyword) list = list.filter((r) => [r.code, r.id, r.hostName].filter(Boolean).some((v) => String(v).includes(keyword)));
  if (code) list = list.filter((r) => r.code.includes(code));
  if (gameId) list = list.filter((r) => r.id.includes(gameId));
  if (from) {
    const t = Date.parse(`${from}T00:00:00`);
    if (!Number.isNaN(t)) list = list.filter((r) => r.createdAt >= t);
  }
  if (to) {
    const t = Date.parse(`${to}T23:59:59`);
    if (!Number.isNaN(t)) list = list.filter((r) => r.createdAt <= t);
  }
  const total = list.length;
  return json(res, 200, {
    total, page, pageSize,
    rooms: list.slice((page - 1) * pageSize, page * pageSize).map((r) => ({
      ...D.roomSummary(r),
      hostName: r.hostName,
      isTournament: isTournamentRoom(r),
      isTest: Boolean(r.isTest),
      codeReleased: Boolean(r.codeReleased),
      tournamentPlayers: r.seats.filter((s) => s.tournamentPlayerId).length,
    })),
  });
});

route('GET', '/api/werewolf/admin/rooms/:id/review', async (req, res, p, body, url) => {
  adminOf(req, url);
  return json(res, 200, D.reviewView(roomOf(p.id)));
});

route('DELETE', '/api/werewolf/admin/rooms/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  const room = roomOf(p.id);
  const code = room.code;
  logRoomDecision(room, '后台解散房间', `赛事房 ${code} 已由后台解散，房间码释放。`);
  STORE.dropRoom(room.id);
  return json(res, 200, { ok: true, code, released: true });
});

route('GET', '/api/werewolf/admin/rooms/:id/stage-settings', async (req, res, p, body, url) => {
  adminOf(req, url);
  return json(res, 200, roomOf(p.id).stageSettings);
});

route('PATCH', '/api/werewolf/admin/rooms/:id/stage-settings', async (req, res, p, body, url) => {
  adminOf(req, url);
  const room = roomOf(p.id);
  room.stageSettings = { ...room.stageSettings, ...body };
  save(room);
  return json(res, 200, room.stageSettings);
});

route('GET', '/api/werewolf/admin/stage-presets', async (req, res, p, body, url) => {
  // 贴片预设只读列表：已验证员工在前台建房时也需要选预设；写入仍只认后台管理员。
  if (!staffByToken(STORE, tokenOf(req, url, 'staff'))) adminOf(req, url);
  return json(res, 200, { presets: STORE.list('stagePresets') });
});

route('POST', '/api/werewolf/admin/stage-presets', async (req, res, p, body, url) => {
  if (gateDeny(res, 'stagePreset')) return;
  adminOf(req, url);
  const preset = {
    id: crypto.randomUUID(),
    name: String(body.name || '未命名预设').slice(0, 40),
    settings: body.settings || {},
    createdAt: Date.now(),
  };
  STORE.add('stagePresets', preset);
  return json(res, 201, preset);
});

route('PATCH', '/api/werewolf/admin/stage-presets/:id', async (req, res, p, body, url) => {
  if (gateDeny(res, 'stagePreset')) return;
  adminOf(req, url);
  const preset = STORE.list('stagePresets').find((x) => x.id === p.id);
  if (!preset) return json(res, 404, { error: '预设不存在' });
  if (body.name) preset.name = String(body.name).slice(0, 40);
  if (body.settings) preset.settings = body.settings;
  STORE.save({ coll: 'stagePresets' });
  return json(res, 200, preset);
});

route('DELETE', '/api/werewolf/admin/stage-presets/:id', async (req, res, p, body, url) => {
  if (gateDeny(res, 'stagePreset')) return;
  adminOf(req, url);
  STORE.remove('stagePresets', (x) => x.id === p.id);
  return json(res, 200, { ok: true });
});

// 飞书设置
route('GET', '/api/werewolf/settings/feishu', async (req, res, p, body, url) => {
  superOf(req, url);
  const s = feishuSettings();
  return json(res, 200, {
    provider: s?.provider || 'custom',
    appId: s?.appId || '',
    hasSecret: Boolean(s?.appSecret),
    isActive: Boolean(s?.isActive),
    configured: Boolean(s?.appId && s?.appSecret),
  });
});

route('POST', '/api/werewolf/settings/feishu', async (req, res, p, body, url) => {
  if (gateDeny(res, 'feishu')) return;
  superOf(req, url);
  const all = STORE.all();
  all.feishu = {
    provider: body.provider || 'custom',
    appId: String(body.appId || '').trim(),
    appSecret: String(body.appSecret || all.feishu?.appSecret || '').trim(),
    isActive: Boolean(body.isActive),
  };
  STORE.save({ meta: 'feishu' });
  return json(res, 200, { ok: true, configured: Boolean(all.feishu.appId && all.feishu.appSecret) });
});

route('POST', '/api/werewolf/settings/feishu/validate', async (req, res, p, body, url) => {
  if (gateDeny(res, 'feishu')) return;
  superOf(req, url);
  try {
    await feishuToken(feishuSettings());
    return json(res, 200, { ok: true, message: '飞书应用鉴权通过' });
  } catch (err) {
    return json(res, 400, { ok: false, message: err.message });
  }
});

route('POST', '/api/werewolf/settings/feishu/test/:playerId', async (req, res, p, body, url) => {
  superOf(req, url);
  const player = STORE.list('tournamentPlayers').find((x) => x.id === p.playerId);
  if (!player) return json(res, 404, { error: '选手不存在' });
  try {
    if (!player.feishuOpenId) throw new Error('该选手没有飞书 OpenID');
    await feishuSend(feishuSettings(), player.feishuOpenId, '这是一条来自星光狼人杀后台的测试消息。');
    return json(res, 200, { ok: true });
  } catch (err) {
    return json(res, 400, { ok: false, message: err.message });
  }
});

// 赛事权限
route('GET', '/api/werewolf/admin/tournament-permissions/check', async (req, res, p, body, url) => {
  const admin = adminOf(req, url);
  return json(res, 200, { granted: Boolean(permissionOf(STORE, admin.id)) });
});

route('GET', '/api/werewolf/admin/tournament-permissions', async (req, res, p, body, url) => {
  adminOf(req, url);
  return json(res, 200, { permissions: STORE.list('permissions') });
});

route('POST', '/api/werewolf/admin/tournament-permissions', async (req, res, p, body, url) => {
  const admin = adminOf(req, url);
  return json(res, 201, grantPermission(STORE, { ...body, grantedBy: admin.username }));
});

route('DELETE', '/api/werewolf/admin/tournament-permissions/:userId', async (req, res, p, body, url) => {
  adminOf(req, url);
  revokePermission(STORE, p.userId);
  return json(res, 200, { ok: true });
});

// 选手库
route('GET', '/api/tournament-players', async (req, res, p, body, url) => {
  adminOf(req, url);
  const keyword = (url.searchParams.get('keyword') || '').trim();
  const page = Math.max(1, Number(url.searchParams.get('page') || 1));
  const pageSize = Math.min(100, Math.max(5, Number(url.searchParams.get('pageSize') || 20)));
  let list = STORE.list('tournamentPlayers').slice().sort((a, b) => b.createdAt - a.createdAt);
  if (keyword) list = list.filter((x) => x.account.includes(keyword) || x.nickname.includes(keyword) || (x.feishuName || '').includes(keyword));
  const total = list.length;
  const rooms = Object.values(STORE.list('rooms') || {});
  const played = new Map();
  for (const r of rooms) {
    const seats = Array.isArray(r?.seats) ? r.seats : [];
    for (const s of seats) {
      if (s && s.claimed && s.tournamentPlayerId) played.set(s.tournamentPlayerId, (played.get(s.tournamentPlayerId) || 0) + 1);
    }
  }
  return json(res, 200, {
    total, page, pageSize,
    players: list.slice((page - 1) * pageSize, page * pageSize).map((pl) => ({
      ...publicPlayer(pl),
      bound: Boolean(pl.feishuUserId || pl.feishuOpenId || pl.miaodaUserId),
      gamesPlayed: played.get(pl.id) || 0,
      avatarUrl: pl.avatarUrl || '',
      feishuAvatarUrl: pl.feishuAvatarUrl || '',
    })),
  });
});

route('POST', '/api/tournament-players', async (req, res, p, body, url) => {
  adminOf(req, url);
  return json(res, 201, publicPlayer(createPlayer(STORE, body)));
});

route('PATCH', '/api/tournament-players/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  for (const k of ['nickname', 'avatarUrl', 'remark']) if (body[k] !== undefined) pl[k] = String(body[k]);
  if (body.status) pl.status = body.status === 'disabled' ? 'disabled' : 'active';
  STORE.save({ coll: 'tournamentPlayers' });
  return json(res, 200, publicPlayer(pl));
});

route('DELETE', '/api/tournament-players/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  STORE.remove('tournamentPlayers', (x) => x.id === p.id);
  return json(res, 200, { ok: true });
});

route('POST', '/api/tournament-players/:id/reset-password', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  pl.passwordHash = hashPassword(body.password || '888888');
  STORE.save({ coll: 'tournamentPlayers' });
  return json(res, 200, { ok: true });
});

route('POST', '/api/tournament-players/batch-import', async (req, res, p, body, url) => {
  adminOf(req, url);
  const rows = Array.isArray(body.players) ? body.players : [];
  const created = [];
  const failed = [];
  for (const row of rows) {
    try {
      created.push(publicPlayer(createPlayer(STORE, { password: '888888', ...row })));
    } catch (err) {
      failed.push({ account: row.account, reason: err.message });
    }
  }
  return json(res, 200, { created, failed });
});

route('POST', '/api/tournament-players/resolve-feishu-user', async (req, res, p, body, url) => {
  adminOf(req, url);
  const player = STORE.list('tournamentPlayers').find((x) => x.account === body.account);
  if (!player) return json(res, 404, { error: '账号不存在' });
  return json(res, 200, {
    account: player.account, nickname: player.nickname,
    feishuUserId: player.feishuUserId, bound: Boolean(player.feishuUserId),
    hint: player.feishuUserId ? '已绑定' : '需在飞书通讯录确认后绑定',
  });
});

// 飞书成员搜索：姓名走 directory 搜索，手机号 / 邮箱走 batch_get_id 精确查
route('POST', '/api/tournament-players/:id/search-feishu', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  const keyword = String(body.keyword || '').trim();
  if (!keyword) return json(res, 400, { error: '请输入姓名、手机号或邮箱' });
  const settings = feishuSettings();
  if (!settings?.appId || !settings?.appSecret) return json(res, 400, { error: '飞书应用未配置，请先在「飞书」页填写 App ID / App Secret' });
  let tk;
  try { tk = await feishuToken(settings); } catch (e) { return json(res, 400, { error: e.message }); }

  const pickName = (n) => n?.default_value || n?.value || n?.i18n_value?.zh_cn || n?.i18n_value?.value || '';

  // A) 邮箱 / 手机号：精确查 open_id 再补详情
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(keyword) || /^\+?[0-9]{6,15}$/.test(keyword)) {
    const isEmail = keyword.includes('@');
    try {
      const r = await fetch('https://open.feishu.cn/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
        body: JSON.stringify(isEmail ? { emails: [keyword] } : { mobiles: [keyword] }),
      });
      const data = await r.json();
      if (data.code !== 0) return json(res, 400, { error: feishuApiError(data, '通讯录查询') });
      const ids = (data.data?.user_list || []).map((x) => x.user_id || x.open_id).filter(Boolean);
      if (!ids.length) return json(res, 200, { users: [] });
      const users = [];
      for (const oid of ids.slice(0, 5)) {
        const r2 = await fetch(`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(oid)}?user_id_type=open_id&department_id_type=open_department_id`, {
          headers: { Authorization: `Bearer ${tk}` },
        });
        const d2 = await r2.json();
        const u = d2.code === 0 ? (d2.data?.user || {}) : {};
        users.push({
          openId: oid,
          userId: u.user_id || '',
          name: u.name || '',
          avatar: u.avatar?.avatar_240 || '',
          department: '',
          mobile: u.mobile || (isEmail ? '' : keyword),
          email: u.email || (isEmail ? keyword : ''),
        });
      }
      return json(res, 200, { users, source: 'batch_get_id' });
    } catch (e) {
      return json(res, 502, { error: `通讯录查询异常：${e.message}` });
    }
  }

  // B) 姓名 / 关键词：directory 员工搜索（需 directory:employee:search）
  const baseFields = ['base_info.name.name', 'base_info.employee_id', 'base_info.mobile', 'base_info.email', 'base_info.departments.name'];
  const call = async (fields) => {
    const r = await fetch('https://open.feishu.cn/open-apis/directory/v1/employees/search?department_id_type=open_department_id&employee_id_type=open_id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify({ query: keyword, page_request: { page_size: 10 }, required_fields: fields }),
    });
    return r.json();
  };
  try {
    let data = await call(baseFields);
    if (data.code === 2220001) data = await call(['base_info.name.name', 'base_info.employee_id']);
    if (data.code !== 0) {
      if (data.code === 2220001) return json(res, 400, { error: '飞书员工搜索字段不被支持，请改用手机号或邮箱搜索' });
      return json(res, 400, { error: feishuApiError(data, '飞书员工搜索') });
    }
    const users = (data.data?.employees || []).map((e) => {
      const b = e.base_info || {};
      const n = b.name || {};
      const dept = b.departments?.[0];
      return {
        openId: b.open_id || b.employee_id || '',
        userId: b.user_id || '',
        name: pickName(n.name) || pickName(n),
        avatar: '',
        department: pickName(dept?.name) || '',
        mobile: b.mobile || '',
        email: b.email || b.enterprise_email || '',
      };
    }).filter((u) => u.openId);
    return json(res, 200, { users, source: 'directory-search' });
  } catch (e) {
    return json(res, 502, { error: `飞书员工搜索异常：${e.message}` });
  }
});

route('POST', '/api/tournament-players/:id/lookup-feishu', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  const mobile = String(body.mobile || '').trim();
  const email = String(body.email || '').trim();
  if (!mobile && !email) return json(res, 400, { error: '请填写飞书手机号或邮箱' });
  const settings = feishuSettings();
  if (!settings?.appId || !settings?.appSecret) return json(res, 400, { error: '飞书应用未配置，请先在「飞书」页填写 App ID / App Secret' });
  let tk;
  try { tk = await feishuToken(settings); } catch (e) { return json(res, 400, { error: e.message }); }

  // 1) 手机号/邮箱 → open_id
  const payload = mobile ? { mobiles: [mobile] } : { emails: [email] };
  let openId = '';
  try {
    const r = await fetch('https://open.feishu.cn/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (data.code !== 0) return json(res, 400, { error: feishuApiError(data, '通讯录查询') });
    openId = data.data?.user_list?.find((x) => x.user_id)?.user_id || '';
    if (!openId) return json(res, 404, { error: '通讯录未找到该手机号/邮箱，请确认账号在应用可用范围内' });
  } catch (e) { return json(res, 502, { error: `飞书通讯录请求异常：${e.message}` }); }

  // 2) open_id → user_id + 姓名/头像
  let userId = '';
  let name = '';
  let avatar = '';
  try {
    const r = await fetch(`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=user_id&department_id_type=open_department_id`, {
      headers: { Authorization: `Bearer ${tk}` },
    });
    const data = await r.json();
    if (data.code === 0) {
      const u = data.data?.user || {};
      userId = u.user_id || '';
      name = u.name || '';
      avatar = u.avatar?.avatar_240 || u.avatar?.avatar_origin || '';
    }
  } catch { /* 拿不到 user_id 时仍保留 open_id 绑定 */ }

  pl.feishuOpenId = openId;
  pl.feishuUserId = userId || pl.feishuUserId || null;
  pl.feishuName = name || pl.feishuName || '';
  pl.feishuAvatarUrl = avatar || pl.feishuAvatarUrl || '';
  if (mobile) pl.feishuMobile = mobile;
  if (email) pl.feishuEmail = email;
  STORE.save({ coll: 'tournamentPlayers' });
  return json(res, 200, {
    ...publicPlayer(pl),
    feishuOpenId: pl.feishuOpenId,
    feishuUserId: pl.feishuUserId,
    feishuName: pl.feishuName,
    source: 'contact-api',
  });
});

route('POST', '/api/tournament-players/:id/bind-feishu', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  const { feishuUserId = '', feishuName = '', feishuOpenId = '', miaodaUserId = '', feishuAvatarUrl = '', feishuMobile = '', feishuEmail = '' } = body;
  if (!feishuUserId && !miaodaUserId && !feishuOpenId) return json(res, 400, { error: '缺少飞书用户标识（open_id 或 user_id）' });
  pl.feishuUserId = feishuUserId || pl.feishuUserId;
  pl.miaodaUserId = miaodaUserId || pl.miaodaUserId;
  pl.feishuName = feishuName || pl.feishuName;
  pl.feishuOpenId = feishuOpenId || pl.feishuOpenId;
  if (feishuAvatarUrl) pl.feishuAvatarUrl = feishuAvatarUrl;
  if (feishuMobile) pl.feishuMobile = feishuMobile;
  if (feishuEmail) pl.feishuEmail = feishuEmail;
  STORE.save({ coll: 'tournamentPlayers' });
  return json(res, 200, publicPlayer(pl));
});

route('POST', '/api/tournament-players/:id/unbind-feishu', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  pl.feishuUserId = null;
  pl.miaodaUserId = null;
  pl.feishuOpenId = '';
  pl.feishuName = '';
  pl.feishuMobile = '';
  pl.feishuEmail = '';
  STORE.save({ coll: 'tournamentPlayers' });
  return json(res, 200, publicPlayer(pl));
});

route('GET', '/api/tournament-players/:id/feishu-identity', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  const bound = Boolean(pl.feishuUserId || pl.feishuOpenId || pl.miaodaUserId);
  let resolved = null;
  let error = '';
  const settings = feishuSettings();
  if (bound && settings?.appId) {
    try {
      const tk = await feishuToken(settings);
      const idType = pl.feishuOpenId ? 'open_id' : 'user_id';
      const idValue = pl.feishuOpenId || pl.feishuUserId;
      const r = await fetch(`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(idValue)}?user_id_type=${idType}&department_id_type=open_department_id`, {
        headers: { Authorization: `Bearer ${tk}` },
      });
      const data = await r.json();
      if (data.code === 0) {
        const u = data.data?.user || {};
        resolved = u.name || '';
        // 按应用设置补齐另一个标识：缺 open_id 用它取，缺 user_id 用它补
        if (idType === 'open_id' && !pl.feishuUserId && u.user_id) pl.feishuUserId = u.user_id;
        if (idType === 'user_id' && !pl.feishuOpenId) {
          const r2 = await fetch(`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(idValue)}?user_id_type=open_id&department_id_type=open_department_id`, {
            headers: { Authorization: `Bearer ${tk}` },
          });
          const d2 = await r2.json();
          if (d2.code === 0) pl.feishuOpenId = d2.data?.user?.open_id || '';
        }
        if (u.name) pl.feishuName = u.name;
        if (u.avatar?.avatar_240) pl.feishuAvatarUrl = u.avatar.avatar_240;
        STORE.save({ coll: 'tournamentPlayers' });
      } else error = feishuApiError(data, '通讯录读取');
    } catch (e) { error = e.message; }
  } else if (bound) {
    error = '飞书应用未配置，无法核对通讯录';
  }
  return json(res, 200, {
    bound,
    feishuUserId: pl.feishuUserId || '',
    feishuOpenId: pl.feishuOpenId || '',
    feishuName: pl.feishuName || '',
    feishuMobile: pl.feishuMobile || '',
    feishuEmail: pl.feishuEmail || '',
    contactName: resolved,
    avatarUrl: pl.avatarUrl || '',
    feishuAvatarUrl: pl.feishuAvatarUrl || '',
    error,
    hint: !bound ? '该选手还没有绑定飞书身份'
      : (resolved ? '通讯录可见，绑定有效'
        : (error ? '核对失败，请检查应用权限'
          : '已绑定，但应用缺少 contact:user.base:readonly，读不到姓名与头像；开通并发布版本后会显示')),
  });
});

route('POST', '/api/tournament-players/:id/sync-feishu-avatar', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  if (!(pl.feishuOpenId || pl.feishuUserId)) return json(res, 400, { error: '该选手还没有绑定飞书身份' });
  const settings = feishuSettings();
  if (!settings?.appId || !settings?.appSecret) return json(res, 400, { error: '飞书应用未配置，无法同步头像' });
  try {
    const tk = await feishuToken(settings);
    const idType = pl.feishuOpenId ? 'open_id' : 'user_id';
    const idValue = pl.feishuOpenId || pl.feishuUserId;
    const r = await fetch(`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(idValue)}?user_id_type=${idType}`, {
      headers: { Authorization: `Bearer ${tk}` },
    });
    const data = await r.json();
    if (data.code !== 0) return json(res, 400, { error: feishuApiError(data, '飞书读取头像') });
    const avatar = data.data?.user?.avatar?.avatar_240 || data.data?.user?.avatar?.avatar_origin || '';
    if (!avatar) return json(res, 400, { error: '飞书未返回头像：应用缺少 contact:user.base:readonly（通讯录用户基本信息），开通并发布版本后再试' });
    if (!pl.originalAvatarUrl) pl.originalAvatarUrl = pl.avatarUrl || '';
    pl.feishuAvatarUrl = avatar;
    pl.avatarUrl = avatar;
    STORE.save({ coll: 'tournamentPlayers' });
    return json(res, 200, { ok: true, avatarUrl: avatar, player: publicPlayer(pl) });
  } catch (e) {
    return json(res, 400, { error: `同步失败：${e.message}` });
  }
});

route('POST', '/api/tournament-players/:id/restore-avatar', async (req, res, p, body, url) => {
  adminOf(req, url);
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.id);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  pl.avatarUrl = pl.originalAvatarUrl || '';
  pl.originalAvatarUrl = '';
  pl.feishuAvatarUrl = '';
  STORE.save({ coll: 'tournamentPlayers' });
  return json(res, 200, { ok: true, avatarUrl: pl.avatarUrl, player: publicPlayer(pl) });
});

route('POST', '/api/tournament-players/login', async (req, res, p, body) => {
  const pl = loginPlayer(STORE, body.account, body.password);
  return json(res, 200, { player: publicPlayer(pl) });
});

route('GET', '/api/tournament-players/me/:playerId', async (req, res, p) => {
  const pl = STORE.list('tournamentPlayers').find((x) => x.id === p.playerId);
  if (!pl) return json(res, 404, { error: '选手不存在' });
  return json(res, 200, publicPlayer(pl));
});

// 前台员工会话
route('POST', '/api/staff-auth/login', async (req, res, p, body) => {
  const { staffToken, staff } = loginStaff(STORE, body.username, body.password, {
    ip: req.socket.remoteAddress, userAgent: req.headers['user-agent'] || '',
  });
  return json(res, 200, { staffToken, staff });
});

route('GET', '/api/staff-auth/me', async (req, res, p, body, url) => json(res, 200, { staff: publicStaff(staffOf(req, url)) }));

route('POST', '/api/staff-auth/logout', async (req, res, p, body, url) => {
  staffOf(req, url);
  logoutStaff(STORE, tokenOf(req, url, 'staff'));
  return json(res, 200, { ok: true });
});

// 后台账号
route('GET', '/api/admin-auth/setup/status', async (req, res, p, body, url) => json(res, 200, {
  hasAdmin: hasAnyAdmin(STORE),
  canSetup: !hasAnyAdmin(STORE) || Boolean(adminByToken(STORE, tokenOf(req, url, 'admin'))),
}));

route('POST', '/api/admin-auth/setup/first-admin', async (req, res, p, body, url) => {
  if (installIsLocked() && !installUnlockOf(req)) {
    return json(res, 403, { error: '系统已上安装锁，请从安装页临时解锁后再初始化管理员' });
  }
  if (hasAnyAdmin(STORE) && !adminByToken(STORE, tokenOf(req, url, 'admin'))) {
    return json(res, 403, { error: '已有管理员，不能重复初始化' });
  }
  return json(res, 201, publicAdmin(createAdmin(STORE, { ...body, role: 'super' })));
});

route('POST', '/api/admin-auth/login', async (req, res, p, body) => {
  const { admin, sessionToken } = loginAdmin(STORE, body.username, body.password, {
    ip: req.socket.remoteAddress, userAgent: req.headers['user-agent'] || '',
  });
  return json(res, 200, { adminToken: sessionToken, admin: publicAdmin(admin) });
});

route('GET', '/api/admin-auth/me', async (req, res, p, body, url) => {
  const admin = adminByToken(STORE, tokenOf(req, url, 'admin'));
  if (admin) return json(res, 200, { admin: publicAdmin(admin) });
  // 员工入口登录过（前台账号角标可见）时，/DB 直接复用这份会话，不再要求二次登录。
  const fromStaff = adminByStaffSession(STORE, staffByToken(STORE, tokenOf(req, url, 'staff')));
  if (fromStaff) {
    const adminToken = issueAdminSession(STORE, fromStaff, {
      ip: req.socket.remoteAddress, userAgent: req.headers['user-agent'] || '', fromStaff: true,
    });
    return json(res, 200, { admin: publicAdmin(fromStaff), adminToken, fromStaff: true });
  }
  throw Object.assign(new Error('未登录或会话已过期'), { code: 401 });
});

route('POST', '/api/admin-auth/logout', async (req, res, p, body, url) => {
  adminOf(req, url);
  logoutAdmin(STORE, tokenOf(req, url, 'admin'));
  return json(res, 200, { ok: true });
});

// ——— 赛事运营工作台：账号选择、总览、赛程、导播台、运营日志 ———

const SCHEDULE_STATUS = ['planned', 'ready', 'live', 'done', 'cancelled'];
const OPS_LOG_TYPES = ['handover', 'incident', 'decision', 'result', 'note'];
const OPS_LOG_LABELS = { handover: '交接', incident: '异常', decision: '判罚 / 决策', result: '赛后结果', note: '备注' };
const OPS_MANUAL_TYPES = ['handover', 'decision', 'note'];

function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function cleanScheduleInput(body = {}, base = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || base.date || ''))
    ? String(body.date || base.date)
    : localDateKey();
  const time = (v, fallback = '') => (/^\d{2}:\d{2}$/.test(String(v || '')) ? String(v) : fallback);
  const endRaw = body.end != null ? String(body.end) : (base.end || '');
  const end = endRaw === '' ? '' : time(endRaw, base.end || '');
  const status = SCHEDULE_STATUS.includes(body.status) ? body.status : (base.status || 'planned');
  return {
    title: cleanText(body.title != null ? body.title : base.title, 50) || '未命名场次',
    date,
    start: time(body.start, base.start || '19:00'),
    end,
    roomCode: cleanText(body.roomCode != null ? body.roomCode : base.roomCode, 20),
    roomId: cleanText(body.roomId != null ? body.roomId : base.roomId, 80),
    owner: cleanText(body.owner != null ? body.owner : base.owner, 30),
    note: cleanText(body.note != null ? body.note : base.note, 300),
    status,
  };
}

function cleanOpsLogInput(body = {}, base = {}, manualOnly = false) {
  const type = OPS_LOG_TYPES.includes(body.type) ? body.type : (base.type || 'note');
  if (manualOnly && !OPS_MANUAL_TYPES.includes(type)) {
    throw Object.assign(new Error('运营日志只能手动填写「交接」「判罚 / 决策」或「备注」；异常、赛后结果由系统自动收录'), { code: 400 });
  }
  const content = cleanText(body.content != null ? body.content : base.content, 800);
  if (!content) throw Object.assign(new Error('记录内容不能为空'), { code: 400 });
  return {
    type,
    title: cleanText(body.title != null ? body.title : base.title, 60),
    roomCode: cleanText(body.roomCode != null ? body.roomCode : base.roomCode, 20),
    content,
  };
}

function autoOpsLog({ type, title, content, roomCode = '', operator = '系统自动', dedupeKey = '' }) {
  if (!OPS_LOG_TYPES.includes(type)) return null;
  const text = cleanText(content, 800);
  if (!text) return null;
  const list = STORE.list('opsLogs');
  if (dedupeKey && list.some((x) => x.dedupeKey === dedupeKey)) return null;
  const now = Date.now();
  const item = {
    id: crypto.randomUUID(),
    type,
    title: cleanText(title, 60),
    roomCode: cleanText(roomCode, 20),
    content: text,
    operator: cleanText(operator, 30) || '系统自动',
    source: 'auto',
    dedupeKey: cleanText(dedupeKey, 120),
    createdAt: now,
    updatedAt: now,
  };
  STORE.add('opsLogs', item);
  return item;
}

function reportIncident({ title, content, roomCode = '', dedupeKey = '', detail = {}, level = 'serious' }) {
  const levelName = ['fatal', 'serious', 'general', 'minor'].includes(String(level))
    ? String(level)
    : 'serious';
  const occurredAt = new Date().toISOString();
  const stackLines = detail.stack
    ? String(detail.stack).split(/\r?\n/).slice(0, 8).map((line) => cleanText(line, 240)).filter(Boolean)
    : [];
  const fingerprintBase = [
    detail.errorName || title || 'incident',
    detail.method || '',
    detail.path || '',
    detail.errorMessage || content || '',
  ].join('|');
  const errorFingerprint = cleanText(
    detail.errorFingerprint || `edge:${sha256Hex(fingerprintBase).slice(0, 48)}`,
    128,
  );
  const cloudPayload = {
    schema: 'star-werewolf.cloud.incident.v1',
    event: 'incident.reported',
    title: cleanText(title || '接口异常', 200),
    level: levelName,
    source: cleanText(detail.source || 'edge-server', 64),
    errorFingerprint,
    environment: cloudEnvironmentName(),
    instanceCode: cloudInstallationCode(),
    serviceVersion: PRODUCT_VERSION,
    requestId: cleanText(detail.requestId || '', 80) || null,
    requestMethod: cleanText(detail.method || '', 12) || null,
    requestPath: cleanText(detail.path || '', 240) || null,
    httpStatus: detail.status == null ? null : Number(detail.status),
    durationMs: detail.durationMs == null ? null : Number(detail.durationMs),
    errorType: cleanText(detail.errorName || 'Error', 80),
    errorMessage: cleanText(detail.errorMessage || content || '', 500),
    stackDigest: cleanText(stackLines.join(' ← '), 2000) || null,
    clientIp: cleanText(detail.ip || '', 80) || null,
    userAgent: cleanText(detail.userAgent || '', 200) || null,
    occurredAt,
  };
  // 所有异常都以云控为唯一外部上报；本地运营日志仍保留明细，便于后台复盘。
  try {
    enqueueCloudIncident(cloudPayload);
    void flushCloudIncidents();
  } catch (cloudError) {
    console.error(`[cloud-incidents] 异常入队失败：${cloudError.message}`);
  }

  const item = autoOpsLog({ type: 'incident', title, content, roomCode, dedupeKey });
  if (!item) return null;
  const detailLines = [
    detail.requestId ? `请求 ID：${cleanText(detail.requestId, 80)}` : '',
    (detail.method || detail.path) ? `请求：${cleanText(detail.method, 12) || '-'} ${cleanText(detail.path, 240) || '-'}` : '',
    detail.status != null ? `状态码：HTTP ${detail.status}` : '',
    detail.durationMs != null ? `耗时：${detail.durationMs} ms` : '',
    detail.errorName ? `错误类型：${cleanText(detail.errorName, 80)}` : '',
    detail.errorMessage ? `错误消息：${cleanText(detail.errorMessage, 500)}` : '',
    detail.ip ? `客户端：${cleanText(detail.ip, 80)}` : '',
    detail.userAgent ? `User-Agent：${cleanText(detail.userAgent, 200)}` : '',
    detail.operator ? `操作人：${cleanText(detail.operator, 60)}` : '',
    `服务：star-werewolf-core ${process.env.APP_VERSION || '0.2.0'} · 端口 ${PORT}`,
    `进程：PID ${process.pid} · ${os.hostname()} · Node ${process.version}`,
    `环境：${process.env.NODE_ENV || 'production'}`,
    item.id ? `运营日志：${item.id}` : '',
  ].filter(Boolean);
  // 运营日志保留结构化细节，方便后台复盘；异常外部上报只走云控，不再发飞书消息。
  item.content = cleanText([item.content, ...detailLines].join('\n'), 800);
  item.updatedAt = Date.now();
  STORE.save({ coll: 'opsLogs' });
  return item;
}

function collectRoomOps(room) {
  if (!room || room.isTest || !isTournamentRoom(room)) return;
  if (!room.opsCreatedLogged) {
    room.opsCreatedLogged = true;
    autoOpsLog({
      type: 'decision',
      title: '赛事房创建',
      content: `赛事房 ${room.code}（对局 ID ${room.id}）已创建。`,
      roomCode: room.code,
      dedupeKey: `room-created:${room.id}`,
    });
  }
  if (room.phase !== PHASES.WAITING && room.phase !== PHASES.ENDED && !room.opsStartLogged) {
    room.opsStartLogged = true;
    autoOpsLog({
      type: 'decision',
      title: '赛事开局',
      content: `赛事房 ${room.code} 已进入${D.roomSummary(room).phaseLabel}，比赛开始。`,
      roomCode: room.code,
      dedupeKey: `room-start:${room.id}`,
    });
  }
  if (room.phase === PHASES.ENDED && !room.opsResultLogged) {
    room.opsResultLogged = true;
    const winner = room.winner === 'wolf' ? '狼人阵营获胜' : room.winner === 'good' ? '好人阵营获胜' : '比赛结束';
    autoOpsLog({
      type: 'result',
      title: '赛事完赛',
      content: `赛事房 ${room.code} 已结束：${winner}。`,
      roomCode: room.code,
      dedupeKey: `room-result:${room.id}`,
    });
  }
}

function logRoomDecision(room, title, content, dedupeKey) {
  if (!room || room.isTest || !isTournamentRoom(room)) return null;
  return autoOpsLog({ type: 'decision', title, content, roomCode: room.code, dedupeKey });
}

route('GET', '/api/werewolf/admin/accounts', async (req, res, p, body, url) => {
  adminOf(req, url);
  const accounts = STORE.list('admins')
    .filter((a) => a.status === 'active')
    .map((a) => ({ id: a.id, username: a.username, nickname: a.nickname || '', role: a.role, status: a.status }))
    .sort((a, b) => String(a.username).localeCompare(String(b.username), 'zh-CN'));
  return json(res, 200, { accounts });
});

route('GET', '/api/werewolf/admin/schedule', async (req, res, p, body, url) => {
  adminOf(req, url);
  const date = cleanText(url.searchParams.get('date'), 10);
  const from = cleanText(url.searchParams.get('from'), 10);
  const to = cleanText(url.searchParams.get('to'), 10);
  const status = cleanText(url.searchParams.get('status'), 20);
  let list = STORE.list('scheduleEvents').slice();
  if (date) list = list.filter((x) => x.date === date);
  if (from) list = list.filter((x) => String(x.date) >= from);
  if (to) list = list.filter((x) => String(x.date) <= to);
  if (status) list = list.filter((x) => x.status === status);
  list.sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
  return json(res, 200, { events: list.slice(0, 300) });
});

route('POST', '/api/werewolf/admin/schedule', async (req, res, p, body, url) => {
  const admin = adminOf(req, url);
  const item = {
    id: crypto.randomUUID(),
    ...cleanScheduleInput(body),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    createdBy: admin.nickname || admin.username || '管理员',
  };
  STORE.add('scheduleEvents', item);
  return json(res, 201, { event: item });
});

route('PATCH', '/api/werewolf/admin/schedule/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  const item = STORE.list('scheduleEvents').find((x) => x.id === p.id);
  if (!item) return json(res, 404, { error: '赛程不存在' });
  Object.assign(item, cleanScheduleInput(body, item), { updatedAt: Date.now() });
  STORE.save({ coll: 'scheduleEvents' });
  return json(res, 200, { event: item });
});

route('DELETE', '/api/werewolf/admin/schedule/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  STORE.remove('scheduleEvents', (x) => x.id === p.id);
  return json(res, 200, { ok: true });
});

route('GET', '/api/werewolf/admin/ops-logs', async (req, res, p, body, url) => {
  adminOf(req, url);
  const type = cleanText(url.searchParams.get('type'), 20);
  const keyword = cleanText(url.searchParams.get('keyword') || url.searchParams.get('q'), 80).toLowerCase();
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 60)));
  let list = STORE.list('opsLogs').slice();
  if (type) list = list.filter((x) => x.type === type);
  if (keyword) {
    list = list.filter((x) => {
      const hay = [
        x.title,
        x.content,
        x.roomCode,
        x.operator,
        OPS_LOG_LABELS[x.type] || x.type,
        x.source === 'auto' ? '自动收录 系统' : '手动填写',
      ].join(' ').toLowerCase();
      return hay.includes(keyword);
    });
  }
  list.sort((a, b) => b.createdAt - a.createdAt);
  return json(res, 200, { logs: list.slice(0, limit), total: list.length, keyword });
});

async function persistOpsLog() {
  try {
    await STORE.flushNow();
  } catch (err) {
    throw Object.assign(new Error(`运营日志落库失败：${err.message || '数据库写入失败'}`), { code: 500 });
  }
}

route('POST', '/api/werewolf/admin/ops-logs', async (req, res, p, body, url) => {
  const admin = adminOf(req, url);
  const item = {
    id: crypto.randomUUID(),
    ...cleanOpsLogInput(body, {}, true),
    source: 'manual',
    operator: admin.nickname || admin.username || '管理员',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  STORE.add('opsLogs', item);
  await persistOpsLog();
  return json(res, 201, { log: item });
});

route('PATCH', '/api/werewolf/admin/ops-logs/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  const item = STORE.list('opsLogs').find((x) => x.id === p.id);
  if (!item) return json(res, 404, { error: '记录不存在' });
  if (item.source === 'auto') return json(res, 400, { error: '系统自动收录的记录不可编辑' });
  Object.assign(item, cleanOpsLogInput(body, item, item.source === 'manual'), { updatedAt: Date.now() });
  STORE.save({ coll: 'opsLogs' });
  await persistOpsLog();
  return json(res, 200, { log: item });
});

route('DELETE', '/api/werewolf/admin/ops-logs/:id', async (req, res, p, body, url) => {
  adminOf(req, url);
  STORE.remove('opsLogs', (x) => x.id === p.id);
  await persistOpsLog();
  return json(res, 200, { ok: true });
});

route('GET', '/api/werewolf/admin/dashboard', async (req, res, p, body, url) => {
  adminOf(req, url);
  const now = Date.now();
  const today = localDateKey(now);
  const rooms = STORE.listRooms();
  const active = rooms.filter((r) => r.phase !== PHASES.ENDED);
  const tournamentActive = active.filter((r) => isTournamentRoom(r));
  const todayRooms = rooms.filter((r) => localDateKey(r.createdAt) === today);
  const schedule = STORE.list('scheduleEvents').slice().sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
  const todaySchedule = schedule.filter((x) => x.date === today && x.status !== 'cancelled');
  const logs = STORE.list('opsLogs').slice().sort((a, b) => b.createdAt - a.createdAt);
  const presets = STORE.list('stagePresets');

  const liveRooms = active
    .slice()
    .sort((a, b) => Number(isTournamentRoom(b)) - Number(isTournamentRoom(a)) || b.lastActivityAt - a.lastActivityAt)
    .slice(0, 8)
    .map((r) => {
      const seats = Array.isArray(r.seats) ? r.seats : [];
      const claimed = seats.filter((s) => s.claimed);
      const deadline = Number(r.speech?.deadline || 0);
      return {
        id: r.id, code: r.code, scriptLabel: SCRIPTS[r.script]?.label || r.script,
        phase: r.phase, phaseLabel: D.roomSummary(r).phaseLabel,
        players: claimed.length, seats: seats.length,
        isTournament: isTournamentRoom(r), hostName: r.hostName || '',
        tournamentPlayers: seats.filter((s) => s.tournamentPlayerId).length,
        confirmed: seats.filter((s) => s.claimed && s.confirmed).length,
        timerSeconds: deadline > 0 ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0,
        lastActivityAt: r.lastActivityAt || r.updatedAt || r.createdAt,
      };
    });

  const alerts = [];
  for (const r of active) {
    const idleMin = Math.floor((now - Number(r.lastActivityAt || r.updatedAt || r.createdAt || now)) / 60000);
    if (idleMin >= 20) alerts.push({ level: 'warn', text: `房间 ${r.code} 已 ${idleMin} 分钟无活动` });
    if (r.phase === PHASES.WAITING && now - Number(r.createdAt || now) >= 30 * 60000) {
      alerts.push({ level: 'warn', text: `房间 ${r.code} 候场超过 30 分钟` });
    }
  }
  for (const x of schedule.filter((e) => e.status === 'live')) {
    if (!x.roomCode && !x.roomId) alerts.push({ level: 'warn', text: `赛程「${x.title}」已标记进行中，但没有关联房间` });
  }
  if (!presets.length) alerts.push({ level: 'info', text: '还没有贴片预设，导播开播前建议先创建一套' });
  const uniqueAlerts = alerts.filter((a, i) => alerts.findIndex((b) => b.text === a.text) === i).slice(0, 6);

  return json(res, 200, {
    today,
    totals: {
      rooms: rooms.length,
      active: active.length,
      tournament: rooms.filter((r) => isTournamentRoom(r)).length,
      tournamentActive: tournamentActive.length,
      players: STORE.list('tournamentPlayers').length,
      permissions: STORE.list('permissions').length,
      presets: presets.length,
      todayRooms: todayRooms.length,
      todayEnded: todayRooms.filter((r) => r.phase === PHASES.ENDED).length,
    },
    liveRooms,
    todaySchedule,
    recentLogs: logs.slice(0, 6),
    alerts: uniqueAlerts,
  });
});

route('GET', '/api/werewolf/admin/director', async (req, res, p, body, url) => {
  if (gateDeny(res, 'director')) return;
  adminOf(req, url);
  const now = Date.now();
  const rooms = STORE.listRooms();
  const active = rooms.filter((r) => r.phase !== PHASES.ENDED && isTournamentRoom(r))
    .slice()
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, 24);
  const directorRooms = active.map((r) => {
    const seats = Array.isArray(r.seats) ? r.seats : [];
    const claimed = seats.filter((s) => s.claimed);
    const alive = claimed.filter((s) => s.alive);
    const deadline = Number(r.speech?.deadline || 0);
    const ballots = Array.isArray(r.ballots) ? r.ballots : [];
    const voteCounts = {};
    for (const b of ballots) voteCounts[b.target] = (voteCounts[b.target] || 0) + 1;
    return {
      id: r.id,
      code: r.code,
      scriptLabel: SCRIPTS[r.script]?.label || r.script,
      phase: r.phase,
      phaseLabel: D.roomSummary(r).phaseLabel,
      players: claimed.length,
      seats: seats.length,
      alive: alive.length,
      confirmed: claimed.filter((s) => s.confirmed).length,
      isTournament: isTournamentRoom(r),
      hostName: r.hostName || '',
      dayNo: r.dayNo || 0,
      nightNo: r.nightNo || 0,
      calledSeat: r.calledSeat,
      timerSeconds: deadline > 0 ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0,
      ballotCount: ballots.length,
      voterCount: alive.length,
      voteFinished: Boolean(r.voteFinished),
      voteRound: r.voteRound || 1,
      voteTarget: Object.entries(voteCounts).sort((a, b) => b[1] - a[1])[0] || null,
      stageSettings: r.stageSettings || {},
      lastActivityAt: r.lastActivityAt || r.updatedAt || r.createdAt,
    };
  });
  return json(res, 200, {
    total: active.length,
    rooms: directorRooms,
    totals: {
      active: active.length,
      tournament: active.filter((r) => isTournamentRoom(r)).length,
      waiting: active.filter((r) => r.phase === PHASES.WAITING).length,
    },
  });
});

route('GET', '/api/admin-auth/users', async (req, res, p, body, url) => {
  superOf(req, url);
  return json(res, 200, { users: STORE.list('admins').map(publicAdmin) });
});

route('POST', '/api/admin-auth/users', async (req, res, p, body, url) => {
  superOf(req, url);
  return json(res, 201, publicAdmin(createAdmin(STORE, body)));
});

route('PATCH', '/api/admin-auth/users/:id/password', async (req, res, p, body, url) => {
  superOf(req, url);
  changeAdminPassword(STORE, p.id, body.password);
  return json(res, 200, { ok: true });
});

route('PATCH', '/api/admin-auth/users/:id/status', async (req, res, p, body, url) => {
  superOf(req, url);
  setAdminStatus(STORE, p.id, body.status);
  return json(res, 200, { ok: true });
});

route('DELETE', '/api/admin-auth/users/:id', async (req, res, p, body, url) => {
  superOf(req, url);
  deleteAdmin(STORE, p.id);
  return json(res, 200, { ok: true });
});

// ——— 超级管理员：随机地址系统管理 ———
route('GET', '/api/system/settings', async (req, res, p, body, url) => {
  const admin = superOf(req, url);
  const rooms = STORE.listRooms();
  const feishu = feishuSettings();
  return json(res, 200, {
    admin: publicAdmin(admin),
    entryPath: systemEntryPath(),
    site: publicSite(),
    feishu: {
      provider: feishu?.provider || 'custom',
      appId: feishu?.appId || '',
      hasSecret: Boolean(feishu?.appSecret),
      isActive: feishu?.isActive !== false,
      configured: Boolean(feishu?.appId && feishu?.appSecret),
    },
    admins: STORE.list('admins').map(publicAdmin),
    overview: {
      rooms: rooms.length,
      activeRooms: rooms.filter((r) => r.phase !== PHASES.ENDED).length,
      tournamentRooms: rooms.filter((r) => isTournamentRoom(r)).length,
      players: STORE.list('tournamentPlayers').length,
      admins: STORE.list('admins').length,
      permissions: STORE.list('permissions').length,
      staffSessions: STORE.list('staffSessions').length,
    },
  });
});

route('GET', '/api/system/authz', async (req, res, p, body, url) => {
  superOf(req, url);
  const cc = cloudRuntime();
  const t = tenant();
  return json(res, 200, {
    license: publicLicense(),
    cloud: {
      url: cc.url,
      urlFromEnv: cc.urlFromEnv,
      enabled: cc.enabled,
      hasToken: Boolean(cc.token),
      hasInstallToken: Boolean(cc.installToken),
      hasSecret: Boolean(cc.secret),
    },
    instance: {
      installationId: cloudInstallationCode(),
      product: '星光狼人杀 · Edge 现场版',
      version: PRODUCT_VERSION,
      siteUrl: installSiteUrl(req),
    },
    sync: t.licenseSync || null,
    queue: {
      sync: readCloudSyncState().pending.length,
      incidents: readCloudIncidentState().pending.length,
    },
  });
});

route('POST', '/api/system/authz', async (req, res, p, body, url) => {
  superOf(req, url);
  return json(res, 403, { error: '授权信息由云控下发，本地不可编辑' });
});

route('POST', '/api/system/authz/refresh', async (req, res, p, body, url) => {
  superOf(req, url);
  const sync = await refreshFromCloud(req, { event: 'instance.ping' });
  return json(res, 200, { ok: true, sync, license: publicLicense() });
});

route('POST', '/api/system/authz/sync', async (req, res, p, body, url) => {
  superOf(req, url);
  const sync = await refreshFromCloud(req, { event: 'instance.ping' });
  return json(res, 200, { ok: true, sync, license: publicLicense() });
});

// 云控下发入口：云端主动推送授权，需 CLOUD_CONTROL_INSTALL_TOKEN 安装令牌。
route('POST', '/api/cloud/authz', async (req, res, p, body, url) => {
  if (!cloudIngestTokenOk(req)) return json(res, 401, { error: '安装令牌无效' });
  if (String(body.event || '') === 'license.revoked') {
    const t = tenant();
    t.license = { ...(t.license || {}), disabled: true, source: 'cloud', cloudAt: Date.now(), updatedAt: Date.now(), updatedBy: '云控下发' };
    STORE.save({ meta: 'tenant' });
    return json(res, 200, { ok: true, license: publicLicense() });
  }
  const license = applyCloudLicense(body, { source: 'cloud' });
  return json(res, 200, { ok: true, license });
});

// ——— 云更新：清单由云控随心跳回带或直接推送，本机下载校验后热应用 ———
route('GET', '/api/system/update', async (req, res, p, body, url) => {
  superOf(req, url);
  return json(res, 200, { ok: true, update: updater.status() });
});

route('POST', '/api/system/update/check', async (req, res, p, body, url) => {
  superOf(req, url);
  const sync = await refreshFromCloud(req, { event: 'instance.ping' });
  return json(res, 200, { ok: true, sync, update: updater.status() });
});

route('POST', '/api/system/update/apply', async (req, res, p, body, url) => {
  superOf(req, url);
  try {
    const out = await updater.apply(body.version || '', { dryRun: Boolean(body.dryRun) });
    return json(res, 200, { ok: true, result: out, update: updater.status() });
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message, update: updater.status() });
  }
});

route('POST', '/api/system/update/rollback', async (req, res, p, body, url) => {
  superOf(req, url);
  try {
    const out = await updater.rollback();
    return json(res, 200, { ok: true, result: out, update: updater.status() });
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message, update: updater.status() });
  }
});

// 云控推送入口：云端直接把 update 清单打进来，鉴权同上（安装令牌）。
route('POST', '/api/cloud/update', async (req, res, p, body) => {
  if (!cloudIngestTokenOk(req)) return json(res, 401, { error: '安装令牌无效' });
  const manifest = body.update || body;
  const accepted = await updater.consider({ update: manifest }, { source: 'push' });
  if (body.applyNow && manifest?.version) {
    try { await updater.apply(manifest.version, {}); } catch (error) {
      return json(res, 400, { ok: false, error: error.message, accepted, update: updater.status() });
    }
  }
  return json(res, 200, { ok: true, accepted, update: updater.status() });
});

route('PATCH', '/api/system/site', async (req, res, p, body, url) => {
  if (gateDeny(res, 'siteAppearance')) return;
  if (body.copyright !== undefined && !licenseGate().features.copyright) {
    return json(res, 403, { error: '版权信息仅定制授权可修改', code: 'license_feature', feature: 'copyright' });
  }
  superOf(req, url);
  const t = tenant();
  const text = (key, max) => {
    if (body[key] !== undefined) t[key] = String(body[key] || '').trim().slice(0, max);
  };
  if (body.name !== undefined && !String(body.name || '').trim()) return json(res, 400, { error: '网页名不能为空' });
  text('name', 40);
  text('subtitle', 60);
  text('eventTag', 30);
  text('siteTitle', 80);
  text('footerSlogan', 80);
  text('copyright', 120);
  if (body.primary !== undefined) {
    const color = String(body.primary || '').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return json(res, 400, { error: '主题色必须是 6 位 HEX' });
    t.primary = color;
  }
  if (body.logoUrl !== undefined) t.logoUrl = safeAssetUrl(body.logoUrl);
  if (body.faviconUrl !== undefined) t.faviconUrl = safeAssetUrl(body.faviconUrl);
  if (body.customFields !== undefined) t.customFields = cleanCustomFields(body.customFields);
  STORE.save({ meta: 'tenant' });
  return json(res, 200, { ok: true, site: publicSite() });
});

route('POST', '/api/system/roles', async (req, res, p, body, url) => {
  if (gateDeny(res, 'roleArt')) return;
  superOf(req, url);
  const role = String(body.role || '');
  if (!ROLE_LABEL[role]) return json(res, 400, { error: '未知角色' });
  const t = tenant();
  const next = { ...(t.roleAssets || {}) };
  const artUrl = String(body.artUrl || '').trim();
  if (artUrl) next[role] = safeAssetUrl(artUrl); else delete next[role];
  t.roleAssets = next;
  STORE.save({ meta: 'tenant' });
  return json(res, 200, { ok: true, roles: publicRoles() });
});

route('POST', '/api/system/upload', async (req, res, p, body, url) => {
  if (gateDeny(res, 'siteAppearance')) return;
  superOf(req, url);
  const dataUrl = String(body.dataUrl || '');
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!match) return json(res, 400, { error: '仅支持 PNG / JPG / WEBP 图片' });
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length || buf.length > 3_000_000) return json(res, 400, { error: '图片不能超过 3MB' });
  const kind = ext === 'png'
    ? buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : ext === 'jpg'
      ? buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
      : buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!kind) return json(res, 400, { error: '文件内容不是有效图片' });
  const dir = path.join(TERMINALS, 'assets', 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  const file = `${crypto.randomBytes(10).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(dir, file), buf);
  return json(res, 201, { url: `/assets/uploads/${file}` });
});

route('POST', '/api/system/entry/rotate', async (req, res, p, body, url) => {
  superOf(req, url);
  const t = tenant();
  t.systemPath = `/sys/${crypto.randomBytes(12).toString('hex')}`;
  t.systemPathUpdatedAt = Date.now();
  STORE.save({ meta: 'tenant' });
  return json(res, 200, { ok: true, path: t.systemPath });
});

route('GET', '/api/system/admins', async (req, res, p, body, url) => {
  superOf(req, url);
  return json(res, 200, { admins: STORE.list('admins').map(publicAdmin) });
});

route('POST', '/api/system/admins', async (req, res, p, body, url) => {
  superOf(req, url);
  return json(res, 201, publicAdmin(createAdmin(STORE, body)));
});

route('PATCH', '/api/system/admins/:id', async (req, res, p, body, url) => {
  superOf(req, url);
  let admin = STORE.list('admins').find((a) => a.id === p.id);
  if (!admin) return json(res, 404, { error: '账号不存在' });
  if (body.role !== undefined) admin = setAdminRole(STORE, p.id, body.role);
  if (body.status !== undefined) admin = setAdminStatus(STORE, p.id, body.status);
  return json(res, 200, publicAdmin(admin));
});

route('POST', '/api/system/admins/:id/password', async (req, res, p, body, url) => {
  superOf(req, url);
  changeAdminPassword(STORE, p.id, body.password);
  return json(res, 200, { ok: true });
});

route('DELETE', '/api/system/admins/:id', async (req, res, p, body, url) => {
  superOf(req, url);
  deleteAdmin(STORE, p.id);
  return json(res, 200, { ok: true });
});

// ——— 页面与静态资源 ———

const PAGES = {
  '/': 'index.html',
  '/host/create': 'create.html',
  '/host/room': 'waiting.html',
  '/host/game': 'game.html',
  '/player/join': 'join.html',
  '/player/login': 'login.html',
  '/staff/login': 'staff.html',
  '/player/room': 'room.html',
  '/review': 'review.html',
  '/stage': 'stage.html',
  '/DB': 'admin.html',
  '/db': 'admin.html',
  '/install': 'install.html',
  '/INSTALL': 'install.html',
};

function serveFile(res, absPath) {
  fs.readFile(absPath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('页面不存在');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(absPath)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

function pageFor(pathname) {
  if (pathname === systemEntryPath()) return 'system.html';
  if (PAGES[pathname]) return PAGES[pathname];
  if (pathname.startsWith('/host/room/')) return 'waiting.html';
  if (pathname.startsWith('/host/game/')) return 'game.html';
  if (pathname.startsWith('/player/room/')) return 'room.html';
  if (pathname.startsWith('/review/')) return 'review.html';
  if (pathname.startsWith('/stage/')) return 'stage.html';
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const startedAt = Date.now();

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'content-type,x-admin-token,x-host-token,x-player-token,x-install-token',
        'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      });
      return res.end();
    }

    if (SETUP_ONLY) {
      const allowed = pathname === '/install' || pathname === '/INSTALL'
        || pathname === '/api/install/status' || pathname === '/api/install/database'
        || pathname === '/api/health'
        || pathname === '/favicon.ico' || pathname.startsWith('/assets/');
      if (!allowed) {
        if (pathname.startsWith('/api/')) {
          return json(res, 503, { error: '数据库尚未就绪，当前仅开放安装向导。请先启动 MySQL，再重启服务。', setupOnly: true });
        }
        return redirect(res, '/install');
      }
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const params = match(r.pattern, pathname);
      if (!params) continue;
      const body = (req.method === 'POST' || req.method === 'PATCH') ? await readBody(req) : {};
      await r.handler(req, res, params, body, url);
      return;
    }

    if (req.method === 'GET') {
      if (pathname.startsWith('/assets/')) {
        const safe = path.join(TERMINALS, pathname.slice(1));
        if (!safe.startsWith(TERMINALS)) return json(res, 403, { error: '禁止访问' });
        return serveFile(res, safe);
      }
      const page = pageFor(pathname);
      if (page) return serveFile(res, path.join(TERMINALS, page));
      if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    }

    json(res, 404, { error: '接口或页面不存在' });
  } catch (err) {
    const requestId = crypto.randomUUID();
    const status = httpStatusFor(err);
    const shouldReport = pathname.startsWith('/api/') && status >= 400;
    if (shouldReport) {
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const clientIp = forwarded || req.socket?.remoteAddress || '';
      reportIncident({
        title: status >= 500 ? '接口异常' : '接口错误',
        content: `${req.method} ${pathname}（${status}）：${err.message || '请求失败'}`,
        roomCode: '',
        detail: {
          requestId,
          method: req.method,
          path: pathname,
          status,
          durationMs: Date.now() - startedAt,
          errorName: err.name || 'Error',
          errorMessage: err.message || '请求失败',
          stack: err.stack || '',
          ip: clientIp,
          userAgent: req.headers['user-agent'] || '',
        },
        dedupeKey: `api-error:${req.method}:${pathname}:${status}:${err.message || ''}:${pathname === '/api/debug/incident-test' ? requestId : Math.floor(Date.now() / 600000)}`,
      });
    }
    json(res, status, {
      error: err.message || '请求失败',
      reason: err.message || '请求失败',
      ...(status >= 500 ? { requestId } : {}),
    }, status >= 500 ? { 'X-Request-Id': requestId } : {});
  }
});

normalizeRoomFlags();
sweepRooms();
setInterval(sweepRooms, 60 * 1000).unref?.();
// 授权心跳：定期向云控 ping，避免闸门 15 分钟无心跳被判定离线。
if (String(process.env.SW_LICENSE_HEARTBEAT || '1') !== '0') {
  const hb = setInterval(() => { void refreshFromCloud(null, { event: 'instance.ping' }); }, 5 * 60 * 1000);
  hb.unref?.();
}

server.listen(PORT, BIND, () => {
  const t = tenant();
  console.log('star-werewolf edge 已启动');
  console.log(`  入口      http://localhost:${PORT}/`);
  console.log(`  建房      http://localhost:${PORT}/host/create`);
  console.log(`  后台      http://localhost:${PORT}/DB`);
  console.log(`  租户      ${t.name}`);
  if (!hasAnyAdmin(STORE)) console.log('  首次使用：打开 /DB 初始化第一个管理员');
  startCloudSyncRetry();
  startCloudIncidentRetry();
});

process.on('uncaughtException', (error) => {
  console.error('[process] 未捕获异常：', error);
  try {
    reportIncident({
      title: '进程未捕获异常',
      content: error?.message || String(error),
      level: 'fatal',
      dedupeKey: `process:uncaught:${error?.name || 'Error'}:${sha256Hex(error?.message || String(error)).slice(0, 12)}`,
      detail: {
        source: 'process',
        errorName: error?.name || 'Error',
        errorMessage: error?.message || String(error),
        stack: error?.stack || '',
      },
    });
  } catch (reportError) {
    console.error(`[process] 异常上报失败：${reportError.message}`);
  }
  setTimeout(() => process.exit(1), 200).unref?.();
});

process.on('unhandledRejection', (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  console.error('[process] 未处理 Promise 拒绝：', error);
  try {
    reportIncident({
      title: '未处理 Promise 拒绝',
      content: error.message || String(reason),
      level: 'serious',
      dedupeKey: `process:rejection:${sha256Hex(error.message || String(reason)).slice(0, 12)}`,
      detail: {
        source: 'process',
        errorName: error.name || 'Error',
        errorMessage: error.message || String(reason),
        stack: error.stack || '',
      },
    });
  } catch (reportError) {
    console.error(`[process] 拒绝上报失败：${reportError.message}`);
  }
  setTimeout(() => process.exit(1), 200).unref?.();
});

process.on('SIGINT', async () => { await STORE.flushNow(); process.exit(0); });
process.on('SIGTERM', async () => { await STORE.flushNow(); process.exit(0); });