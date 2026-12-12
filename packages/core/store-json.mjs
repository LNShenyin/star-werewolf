// 内核：JSON 文件持久化驱动（本地预览/离线备用）。
// 敏感字段落盘前统一加密。生产默认走 MySQL，见 store.mjs。

import fs from 'node:fs';
import path from 'node:path';
import {
  hasEncryptedFields,
  hasSecretFields,
  loadSecretKey,
  protectSecrets,
  revealSecrets,
} from './secret-box.mjs';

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

export function createJsonStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let data = DEFAULTS();
  let legacyPlaintext = false;
  let key = null;

  if (fs.existsSync(filePath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      throw new Error(`数据文件损坏：${filePath}`);
    }
    key = loadSecretKey(filePath, hasEncryptedFields(parsed));
    data = { ...DEFAULTS(), ...revealSecrets(parsed, key) };
    legacyPlaintext = hasSecretFields(parsed);
  } else {
    key = loadSecretKey(filePath, false);
  }

  const flush = () => {
    const encrypted = protectSecrets(data, key);
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(encrypted, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  };

  const store = {
    all() { return data; },
    save() { flush(); },
    flushNow() { flush(); },
    getRoom(id) { return data.rooms[id] ?? null; },
    putRoom(room) { data.rooms[room.id] = room; this.save(); },
    listRooms() { return Object.values(data.rooms); },
    dropRoom(id) { delete data.rooms[id]; this.save(); },
    list(k) { return data[k] ?? []; },
    add(k, item) {
      data[k] = data[k] ?? [];
      data[k].push(item);
      this.save();
      return item;
    },
    remove(k, predicate) {
      data[k] = (data[k] ?? []).filter((x) => !predicate(x));
      this.save();
    },
    nextSeq() { const n = data.seq++; this.save(); return n; },
  };

  if (legacyPlaintext) {
    flush();
    console.log('[store:json] 已将历史明文敏感字段迁移为落盘加密');
  }
  return store;
}
