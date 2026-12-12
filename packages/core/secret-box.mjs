// 落盘加密：敏感字段只以 AES-256-GCM 密文进入数据文件。
// 主密钥优先取环境变量 STARWOLF_SECRET_KEY（64 位 hex），否则使用数据目录下 .secret-key。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'enc:v1:';
const KEY_ENV = 'STARWOLF_SECRET_KEY';

// 需要落盘加密的字段名；密码本身只存 PBKDF2 哈希，不再二次加密。
const SECRET_KEYS = new Set([
  'appSecret',
  'sessionToken',
  'hostToken',
  'playerToken',
  'inviteToken',
]);

function parseKey(raw, source) {
  const value = String(raw || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${source} 不是合法的 64 位十六进制密钥`);
  }
  return Buffer.from(value, 'hex');
}

export function loadSecretKey(dataFile, hasEncryptedData = false) {
  const fromEnv = process.env[KEY_ENV];
  if (fromEnv) return parseKey(fromEnv, KEY_ENV);

  const keyFile = path.join(path.dirname(dataFile), '.secret-key');
  if (fs.existsSync(keyFile)) {
    return parseKey(fs.readFileSync(keyFile, 'utf8'), keyFile);
  }

  if (hasEncryptedData) {
    throw new Error(`数据文件含加密字段，但缺少主密钥：请配置环境变量 ${KEY_ENV} 或恢复 ${keyFile}`);
  }

  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  const key = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, key, { encoding: 'utf8', mode: 0o600 });
  return Buffer.from(key, 'hex');
}

function encryptText(text, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${body.toString('base64url')}`;
}

function decryptText(payload, key) {
  const parts = String(payload).slice(PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('加密字段格式无效');
  const [ivText, tagText, bodyText] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivText, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  const body = Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]);
  return body.toString('utf8');
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function walk(value, key, fn) {
  if (Array.isArray(value)) return value.map((item) => walk(item, key, fn));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [name, child] of Object.entries(value)) {
    if (SECRET_KEYS.has(name) && typeof child === 'string' && child) {
      out[name] = fn(child);
    } else {
      out[name] = walk(child, name, fn);
    }
  }
  return out;
}

export function protectSecrets(data, key) {
  return walk(data, '', (text) => encryptText(text, key));
}

export function revealSecrets(data, key) {
  return walk(data, '', (text) => (String(text).startsWith(PREFIX) ? decryptText(text, key) : text));
}

export function hasSecretFields(value) {
  if (Array.isArray(value)) return value.some(hasSecretFields);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([name, child]) => {
    if (SECRET_KEYS.has(name) && typeof child === 'string' && child) {
      return !child.startsWith(PREFIX);
    }
    return hasSecretFields(child);
  });
}

export function hasEncryptedFields(value) {
  if (typeof value === 'string') return value.startsWith(PREFIX);
  if (Array.isArray(value)) return value.some(hasEncryptedFields);
  if (!isPlainObject(value)) return false;
  return Object.values(value).some(hasEncryptedFields);
}
