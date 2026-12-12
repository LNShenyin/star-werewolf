// 内核：持久化入口。生产/生产模拟环境默认使用宝塔 MySQL；
// 本地预览可用 STORE_DRIVER=json 落 JSON 文件。

import { createMysqlStore } from './store-mysql.mjs';
import { createJsonStore } from './store-json.mjs';

export function createStore(filePath, options = {}) {
  const driver = String(options.driver || process.env.STORE_DRIVER || 'mysql').toLowerCase();
  if (driver === 'json') return createJsonStore(filePath);
  if (driver === 'mysql') return createMysqlStore(filePath);
  throw new Error(`未知存储驱动：${driver}（可选 mysql / json）`);
}
