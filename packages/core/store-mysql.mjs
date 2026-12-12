// 内核：MySQL 持久化驱动。生产/生产模拟环境使用宝塔 MySQL。
// 库名、用户名、密码默认均为 star_werewolf，可用 DB_* 环境变量覆盖。
// 房间、集合记录、元数据分表存储；集合按业务域拆成独立表，敏感字段入库前加密。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import mysql from 'mysql2/promise';
import { loadSecretKey, protectSecrets, revealSecrets } from './secret-box.mjs';

// 每个集合一张表，不再共用 sw_records 的 coll/ord 堆叠结构。
const COLLECTION_TABLES = {
  admins: 'admins',
  adminSessions: 'admin_sessions',
  staffSessions: 'staff_sessions',
  tournamentPlayers: 'tournament_players',
  permissions: 'permissions',
  stagePresets: 'stage_presets',
  scheduleEvents: 'schedule_events',
  opsLogs: 'ops_logs',
};
const COLLECTIONS = Object.keys(COLLECTION_TABLES);

const DEFAULTS = () => ({
  rooms: {},
  tenant: null,
  admins: [],
  adminSessions: [],
  staffSessions: [],
  tournamentPlayers: [],
  permissions: [],
  stagePresets: [],
  scheduleEvents: [],
  opsLogs: [],
  feishu: null,
  feishuOAuthStates: {},
  seq: 1,
});

function config() {
  const prefix = String(process.env.DB_PREFIX || 'sw_').replace(/[^a-zA-Z0-9_]/g, '') || 'sw_';
  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: String(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'star_werewolf',
    password: process.env.DB_PASSWORD || 'star_werewolf',
    database: process.env.DB_NAME || 'star_werewolf',
    prefix,
  };
}

function mysqlBin() {
  const candidates = [
    process.env.MYSQL_BIN,
    'D:\\BtSoft\\mysql\\MySQL5.5\\bin\\mysql.exe',
    'D:\\BtSoft\\mysql\\bin\\mysql.exe',
    '/usr/bin/mysql',
    '/usr/local/bin/mysql',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate !== 'mysql' && fs.existsSync(candidate)) return candidate;
  }
  return 'mysql';
}

function runSql(sql, db = config()) {
  const bin = mysqlBin();
  const result = spawnSync(
    bin,
    ['-h', db.host, '-P', db.port, '-u', db.user, '-N', '-B', '--default-character-set=utf8mb4', db.database],
    {
      input: sql,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, MYSQL_PWD: db.password },
      windowsHide: true,
    },
  );
  if (result.error) throw new Error(`无法调用 MySQL 客户端：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`MySQL 操作失败（${result.status}）：${(result.stderr || '').trim()}`);
  }
  return result.stdout || '';
}

const q = (value) => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const hex = (text) => Buffer.from(String(text), 'utf8').toString('hex').toUpperCase();

function table(db, name) { return `${db.prefix}${name}`; }
function collectionTable(db, coll) { return table(db, COLLECTION_TABLES[coll]); }

function ensureSchema(db = config()) {
  const collectionTables = COLLECTIONS.map((coll) => `
CREATE TABLE IF NOT EXISTS \`${collectionTable(db, coll)}\` (
  \`id\` VARCHAR(128) NOT NULL,
  \`ord\` INT NOT NULL DEFAULT 0,
  \`payload\` LONGTEXT NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`idx_ord\` (\`ord\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`).join('\n');

  runSql(`
SET NAMES utf8mb4;
CREATE TABLE IF NOT EXISTS \`${table(db, 'rooms')}\` (
  \`id\` VARCHAR(64) NOT NULL,
  \`payload\` LONGTEXT NOT NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS \`${table(db, 'records')}\` (
  \`coll\` VARCHAR(40) NOT NULL,
  \`ord\` INT NOT NULL,
  \`id\` VARCHAR(128) NOT NULL,
  \`payload\` LONGTEXT NOT NULL,
  PRIMARY KEY (\`coll\`, \`ord\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS \`${table(db, 'meta')}\` (
  \`k\` VARCHAR(64) NOT NULL,
  \`payload\` LONGTEXT NOT NULL,
  PRIMARY KEY (\`k\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
${collectionTables}
`, db);
}

function queryRows(selectSql, db = config()) {
  const out = runSql(`SET NAMES utf8mb4;\n${selectSql}\n`, db);
  return out.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'));
}

function decodeRow(hexText, key) {
  return revealSecrets(JSON.parse(Buffer.from(hexText, 'hex').toString('utf8')), key);
}

// 旧版 sw_records 使用 coll/ord 堆叠所有集合；首次启动时按业务域拆到独立表。
// 先 INSERT IGNORE 再 DELETE，放在同一事务里；任何一步失败都会回滚，旧表保持原样。
function migrateLegacyCollections(db) {
  const legacyTable = table(db, 'records');
  const rows = queryRows(
    `SELECT coll, COUNT(*) FROM \`${legacyTable}\` WHERE coll IN (${COLLECTIONS.map(q).join(', ')}) GROUP BY coll;`,
    db,
  );
  if (!rows.length) return;

  console.log(`[store:mysql] 拆分 ${legacyTable} 到独立表：${rows.map(([coll, count]) => `${coll}:${count}`).join(', ')}`);
  const lines = ['SET NAMES utf8mb4;', 'START TRANSACTION;'];
  for (const [coll] of rows) {
    if (!COLLECTION_TABLES[coll]) continue;
    lines.push(
      `INSERT INTO \`${collectionTable(db, coll)}\` (id, ord, payload) SELECT id, ord, payload FROM \`${legacyTable}\` WHERE coll = ${q(coll)} ON DUPLICATE KEY UPDATE payload = VALUES(payload), ord = VALUES(ord);`,
    );
    lines.push(`DELETE FROM \`${legacyTable}\` WHERE coll = ${q(coll)};`);
  }
  lines.push('COMMIT;');
  runSql(`${lines.join('\n')}\n`, db);
}

function loadState(key, db = config()) {
  const state = DEFAULTS();
  for (const [id, payload] of queryRows(`SELECT id, HEX(payload) FROM \`${table(db, 'rooms')}\`;`, db)) {
    state.rooms[id] = decodeRow(payload, key);
  }
  for (const coll of COLLECTIONS) {
    const rows = queryRows(`SELECT HEX(payload) FROM \`${collectionTable(db, coll)}\` ORDER BY ord;`, db);
    state[coll] = rows.map(([payload]) => decodeRow(payload, key));
  }
  for (const [k, payload] of queryRows(`SELECT k, HEX(payload) FROM \`${table(db, 'meta')}\`;`, db)) {
    state[k] = decodeRow(payload, key);
  }
  return state;
}

function persist(state, key, db = config()) {
  const lines = ['SET NAMES utf8mb4;', 'START TRANSACTION;'];
  lines.push(`DELETE FROM \`${table(db, 'rooms')}\`;`);
  lines.push(`DELETE FROM \`${table(db, 'meta')}\`;`);
  for (const coll of COLLECTIONS) {
    lines.push(`DELETE FROM \`${collectionTable(db, coll)}\`;`);
  }

  for (const [id, room] of Object.entries(state.rooms || {})) {
    const payload = JSON.stringify(protectSecrets(room, key));
    lines.push(`INSERT INTO \`${table(db, 'rooms')}\` (id, payload) VALUES (${q(id)}, CONVERT(UNHEX('${hex(payload)}') USING utf8mb4));`);
  }

  for (const coll of COLLECTIONS) {
    const items = Array.isArray(state[coll]) ? state[coll] : [];
    items.forEach((item, index) => {
      const payload = JSON.stringify(protectSecrets(item, key));
      const id = String(item && item.id ? item.id : `${coll}-${index}`);
      lines.push(`INSERT INTO \`${collectionTable(db, coll)}\` (id, ord, payload) VALUES (${q(id)}, ${index}, CONVERT(UNHEX('${hex(payload)}') USING utf8mb4));`);
    });
  }

  const metaKeys = Object.keys(state).filter((k) => k !== 'rooms' && !COLLECTIONS.includes(k));
  for (const k of metaKeys) {
    const payload = JSON.stringify(protectSecrets(state[k], key));
    lines.push(`INSERT INTO \`${table(db, 'meta')}\` (k, payload) VALUES (${q(k)}, CONVERT(UNHEX('${hex(payload)}') USING utf8mb4));`);
  }

  lines.push('COMMIT;');
  runSql(`${lines.join('\n')}\n`, db);
}

// ——— 异步写库：请求线程只改内存，落库在后台串行合并，避免每次操作阻塞 200ms ———
function createWriter(state, key, db) {
  let conn = null;
  let timer = null;
  let beatTimer = null;
  let writing = null;
  let dirty = false;
  const DEBUG = process.env.STORE_DEBUG === '1';

  async function connection() {
    if (conn) return conn;
    conn = await mysql.createConnection({
      host: db.host,
      port: Number(db.port),
      user: db.user,
      password: db.password,
      database: db.database,
      charset: 'utf8mb4',
    });
    return conn;
  }

  async function writeSnapshot() {
    const c = await connection();
    await c.beginTransaction();
    try {
      await c.query(`DELETE FROM \`${table(db, 'rooms')}\``);
      await c.query(`DELETE FROM \`${table(db, 'meta')}\``);
      for (const coll of COLLECTIONS) {
        await c.query(`DELETE FROM \`${collectionTable(db, coll)}\``);
      }

      for (const [id, room] of Object.entries(state.rooms || {})) {
        await c.query(
          `INSERT INTO \`${table(db, 'rooms')}\` (id, payload) VALUES (?, ?)`,
          [id, JSON.stringify(protectSecrets(room, key))],
        );
      }
      for (const coll of COLLECTIONS) {
        const items = Array.isArray(state[coll]) ? state[coll] : [];
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index];
          const id = String(item && item.id ? item.id : `${coll}-${index}`);
          await c.query(
            `INSERT INTO \`${collectionTable(db, coll)}\` (id, ord, payload) VALUES (?, ?, ?)`,
            [id, index, JSON.stringify(protectSecrets(item, key))],
          );
        }
      }
      const metaKeys = Object.keys(state).filter((k) => k !== 'rooms' && !COLLECTIONS.includes(k));
      for (const k of metaKeys) {
        await c.query(
          `INSERT INTO \`${table(db, 'meta')}\` (k, payload) VALUES (?, ?)`,
          [k, JSON.stringify(protectSecrets(state[k], key))],
        );
      }
      await c.commit();
    } catch (error) {
      try { await c.rollback(); } catch { /* 忽略回滚失败 */ }
      throw error;
    }
  }

  // ——— 增量写库：只落盘本次变动的行，避免心跳/单房操作触发整库 DELETE + 全量 INSERT ———
  const dirtyRooms = new Set();
  const deletedRooms = new Set();
  const dirtyColls = new Set();
  const dirtyMeta = new Set();
  const addedItems = new Map();
  let needFull = false;

  function snapshotPlan() {
    const plan = {
      full: needFull,
      rooms: [...dirtyRooms],
      deleted: [...deletedRooms],
      colls: [...dirtyColls],
      adds: [...addedItems.entries()].map(([coll, items]) => [coll, items.slice()]),
      metas: [...dirtyMeta],
    };
    dirtyRooms.clear();
    deletedRooms.clear();
    dirtyColls.clear();
    dirtyMeta.clear();
    addedItems.clear();
    needFull = false;
    return plan;
  }

  async function applyPlan(plan) {
    if (plan.full) {
      await writeSnapshot();
      return;
    }
    const c = await connection();
    await c.beginTransaction();
    try {
      if (plan.rooms.length) {
        const rows = [];
        for (const id of plan.rooms) {
          const room = state.rooms[id];
          if (room) rows.push([id, JSON.stringify(protectSecrets(room, key))]);
        }
        await upsertRows(c, table(db, 'rooms'), ['id', 'payload'], rows);
      }
      for (const id of plan.deleted) {
        await c.query(`DELETE FROM \`${table(db, 'rooms')}\` WHERE id = ?`, [id]);
      }
      for (const coll of plan.colls) {
        const t = collectionTable(db, coll);
        const items = Array.isArray(state[coll]) ? state[coll] : [];
        const rows = items.map((item, index) => [
          String(item && item.id ? item.id : `${coll}-${index}`),
          index,
          JSON.stringify(protectSecrets(item, key)),
        ]);
        await c.query(`DELETE FROM \`${t}\``);
        await upsertRows(c, t, ['id', 'ord', 'payload'], rows);
      }
      for (const [coll, items] of plan.adds) {
        if (plan.colls.includes(coll)) continue;
        const arr = Array.isArray(state[coll]) ? state[coll] : [];
        const rows = [];
        for (const item of items) {
          const index = arr.indexOf(item);
          if (index < 0) continue;
          rows.push([
            String(item && item.id ? item.id : `${coll}-${index}`),
            index,
            JSON.stringify(protectSecrets(item, key)),
          ]);
        }
        await upsertRows(c, collectionTable(db, coll), ['id', 'ord', 'payload'], rows);
      }
      for (const k of plan.metas) {
        if (state[k] === undefined) {
          await c.query(`DELETE FROM \`${table(db, 'meta')}\` WHERE k = ?`, [k]);
          continue;
        }
        await c.query(
          `INSERT INTO \`${table(db, 'meta')}\` (k, payload) VALUES (?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
          [k, JSON.stringify(protectSecrets(state[k], key))],
        );
      }
      await c.commit();
    } catch (error) {
      try { await c.rollback(); } catch { /* 忽略回滚失败 */ }
      throw error;
    }
  }

  function clearTimers() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (beatTimer) { clearTimeout(beatTimer); beatTimer = null; }
  }

  async function run() {
    if (writing) return;
    if (!dirty) return;
    const plan = snapshotPlan();
    dirty = false;
    const startedAt = Date.now();
    writing = applyPlan(plan);
    try {
      await writing;
      if (DEBUG) {
        console.log(
          `[store:mysql] ${plan.full ? 'full' : 'incr'} write ${Date.now() - startedAt}ms`,
          `rooms=${plan.rooms.length} del=${plan.deleted.length} colls=${plan.colls.length} adds=${plan.adds.length} metas=${plan.metas.length}`,
        );
      }
    } catch (error) {
      // 失败时把本批变更退回内存队列，并把下一次写升级为全量，避免漏写
      for (const id of plan.rooms) dirtyRooms.add(id);
      for (const id of plan.deleted) deletedRooms.add(id);
      for (const coll of plan.colls) dirtyColls.add(coll);
      for (const [coll, items] of plan.adds) {
        const list = addedItems.get(coll) || [];
        addedItems.set(coll, list.concat(items));
      }
      for (const k of plan.metas) dirtyMeta.add(k);
      dirty = true;
      needFull = true;
      conn = null;
      console.error('[store:mysql] 写库失败，下一次改为全量重试：', error.message);
    } finally {
      writing = null;
      if (dirty && !timer) timer = setTimeout(() => { timer = null; run(); }, 200);
    }
  }

  function schedule(hint = {}) {
    dirty = true;
    if (hint.beat) {
      // 心跳只是“在线状态”，合并到 3s 一次的后台写，不参与实时变更队列
      if (!beatTimer && !timer) beatTimer = setTimeout(() => { beatTimer = null; run(); }, 3000);
      return;
    }
    if (timer) return;
    timer = setTimeout(() => { timer = null; run(); }, 200);
  }

  function save(hint) {
    if (!hint) {
      // 未声明改动范围（旧调用点）：走全量快照，语义与旧版一致
      needFull = true;
      schedule({ real: true });
      return;
    }
    const beatOnly = Boolean(hint.beat);
    if (hint.room) dirtyRooms.add(hint.room);
    for (const coll of Array.isArray(hint.colls) ? hint.colls : (hint.coll ? [hint.coll] : [])) {
      dirtyColls.add(coll);
      addedItems.delete(coll);
    }
    for (const k of Array.isArray(hint.metas) ? hint.metas : (hint.meta ? [hint.meta] : [])) dirtyMeta.add(k);
    schedule({ beat: beatOnly });
  }

  async function flushNow() {
    clearTimers();
    if (writing) {
      try { await writing; } catch { /* run 已记录失败 */ }
    }
    let guard = 0;
    while (dirty && guard < 8) {
      guard += 1;
      await run();
    }
    if (dirty) throw new Error('写库仍有未落盘的变更，请检查数据库连接');
  }

  return {
    save,
    markRoom: (id, beat) => save({ room: id, beat: Boolean(beat) }),
    dropRoom: (id) => {
      dirtyRooms.delete(id);
      deletedRooms.add(id);
      schedule({ real: true });
    },
    addItem: (coll, item) => {
      const list = addedItems.get(coll) || [];
      list.push(item);
      addedItems.set(coll, list);
      schedule({ real: true });
    },
    markColl: (coll) => {
      dirtyColls.add(coll);
      addedItems.delete(coll);
      schedule({ real: true });
    },
    markFull: () => {
      needFull = true;
      schedule({ real: true });
    },
    flushNow,
    close: async () => {
      // 退出前做一次全量快照：增量写只跟踪显式声明的改动，
      // 兜一层“就地改内存但没声明范围”的漏网情况，保证停机时磁盘与内存一致。
      needFull = true;
      try { await flushNow(); } catch (error) { console.error('[store:mysql] 关闭前落盘失败：', error.message); }
      if (conn) { const c = conn; conn = null; await c.end().catch(() => {}); }
    },
  };
}

// 多行 upsert：按载荷大小分片，避免超过 max_allowed_packet
async function upsertRows(c, tableName, columns, rows) {
  if (!rows || !rows.length) return;
  const CHUNK = 256 * 1024;
  const head = `INSERT INTO \`${tableName}\` (${columns.map((x) => `\`${x}\``).join(', ')}) VALUES `;
  const tail = columns.length > 1
    ? ` ON DUPLICATE KEY UPDATE ${columns.slice(1).map((x) => `\`${x}\` = VALUES(\`${x}\`)`).join(', ')}`
    : ' ON DUPLICATE KEY UPDATE `payload` = VALUES(`payload`)';
  const placeholder = `(${columns.map(() => '?').join(', ')})`;
  let batch = [];
  let size = 0;
  const flushBatch = async () => {
    if (!batch.length) return;
    await c.query(head + batch.map(() => placeholder).join(', ') + tail, batch.flat());
    batch = [];
    size = 0;
  };
  for (const row of rows) {
    batch.push(row);
    const last = row[row.length - 1];
    size += (typeof last === 'string' ? last.length : 8) + 32;
    if (size >= CHUNK) await flushBatch();
  }
  await flushBatch();
}

function isMarkerFile(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && parsed.storage === 'mysql';
  } catch {
    return false;
  }
}

function markMigrated(filePath) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify({ storage: 'mysql', migratedAt: new Date().toISOString() }, null, 2),
    'utf8',
  );
  fs.renameSync(tmp, filePath);
}

export function createMysqlStore(legacyFilePath) {
  const db = config();
  ensureSchema(db);
  migrateLegacyCollections(db);

  const countSql = [
    `(SELECT COUNT(*) FROM \`${table(db, 'rooms')}\`)`,
    `(SELECT COUNT(*) FROM \`${table(db, 'records')}\`)`,
    `(SELECT COUNT(*) FROM \`${table(db, 'meta')}\`)`,
    ...COLLECTIONS.map((coll) => `(SELECT COUNT(*) FROM \`${collectionTable(db, coll)}\`)`),
  ].join(' + ');
  const countRows = queryRows(`SELECT ${countSql};`, db);
  const existingRows = Number(countRows[0]?.[0] || 0) > 0;

  // 主密钥沿用 JSON 时代的密钥：数据目录 .secret-key 或 STARWOLF_SECRET_KEY。
  const key = loadSecretKey(legacyFilePath, existingRows);

  let state = loadState(key, db);
  const empty = !existingRows
    && Object.keys(state.rooms || {}).length === 0
    && COLLECTIONS.every((k) => (state[k] || []).length === 0)
    && !state.tenant && !state.feishu;

  if (empty && fs.existsSync(legacyFilePath) && !isMarkerFile(legacyFilePath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(legacyFilePath, 'utf8'));
    } catch {
      throw new Error(`旧数据文件损坏，无法迁移到 MySQL：${legacyFilePath}`);
    }
    const migrated = { ...DEFAULTS(), ...parsed };
    // 迁移前留一份加密备份：即使数据库迁移或回滚出问题，也不会丢原始数据；
    // 备份里敏感字段仍是密文，不会在服务器上留下明文副本。
    const backupPath = legacyFilePath.replace(/\.json$/i, '.enc-backup.json');
    fs.writeFileSync(backupPath, JSON.stringify(protectSecrets(migrated, key), null, 2), { encoding: 'utf8', mode: 0o600 });
    persist(migrated, key, db);
    const check = loadState(key, db);
    const roomCount = Object.keys(migrated.rooms || {}).length;
    if (Object.keys(check.rooms || {}).length !== roomCount) {
      throw new Error('迁移到 MySQL 后校验失败，旧数据文件保持原样');
    }
    state = check;
    markMigrated(legacyFilePath);
    console.log(`[store:mysql] 已迁移 ${roomCount} 个房间到 ${db.database}`);
  }

  if (empty && !fs.existsSync(legacyFilePath)) {
    persist(state, key, db);
  }

  // 数据库已有数据但旧 JSON 仍是明文（例如迁移后旧进程又写回过）：确认库内数据不缺后清除明文。
  if (!empty && fs.existsSync(legacyFilePath) && !isMarkerFile(legacyFilePath)) {
    let legacyRooms = 0;
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyFilePath, 'utf8'));
      legacyRooms = Object.keys(parsed.rooms || {}).length;
    } catch {
      legacyRooms = Number.POSITIVE_INFINITY;
    }
    if (Object.keys(state.rooms || {}).length >= legacyRooms) {
      markMigrated(legacyFilePath);
      console.log('[store:mysql] 数据库已接管数据，旧 JSON 明文文件已置为迁移标记');
    } else {
      console.error('[store:mysql] 数据库房间数少于旧 JSON，保留明文文件待人工核对');
    }
  }

  const writer = createWriter(state, key, db);

  // 兜底：每 5 分钟做一次全量对齐，即使有调用点没声明改动范围也不会长期漂移
  const reconcile = setInterval(() => writer.markFull(), 5 * 60 * 1000);
  if (typeof reconcile.unref === 'function') reconcile.unref();

  const store = {
    all() { return state; },
    save(hint) { writer.save(hint); },
    flushNow() { return writer.flushNow(); },
    getRoom(id) { return state.rooms[id] ?? null; },
    putRoom(room, hint) { state.rooms[room.id] = room; writer.markRoom(room.id, hint && hint.beat); },
    listRooms() { return Object.values(state.rooms); },
    dropRoom(id) { delete state.rooms[id]; writer.dropRoom(id); },
    list(k) { return state[k] ?? []; },
    add(k, item) {
      state[k] = state[k] ?? [];
      state[k].push(item);
      writer.addItem(k, item);
      return item;
    },
    remove(k, predicate) {
      state[k] = (state[k] ?? []).filter((x) => !predicate(x));
      writer.markColl(k);
    },
    nextSeq() { const n = state.seq++; writer.save({ meta: 'seq' }); return n; },
    close() { return writer.close(); },
  };

  return store;
}

export { COLLECTION_TABLES, COLLECTIONS };
