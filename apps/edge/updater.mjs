// 云更新 / 热更新：云控下发清单 → 本机下载校验 → 暂存 → 覆盖文件 → 按需重启。
// 只接受 apps/、packages/、VERSION 三类条目；下载地址必须是 https，内网 http 例外。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';
import { execFile } from 'node:child_process';

const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
const ALLOW_PREFIXES = ['apps/', 'packages/', 'VERSION'];
const RESTART_PREFIXES = ['apps/', 'packages/core/', 'packages/themes/'];

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  const m = /^172\.(\d+)\./.exec(h);
  return Boolean(m) && Number(m[1]) >= 16 && Number(m[1]) <= 31;
}

function allowedUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:' && isPrivateHost(u.hostname)) return true;
  return false;
}

function cmpVersion(a, b) {
  const pa = String(a || '0').split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b || '0').split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function normalizeManifest(input, { secret = '' } = {}) {
  if (!input || typeof input !== 'object') return { error: '清单为空' };
  const version = String(input.version || '').trim();
  const sha256 = String(input.sha256 || '').trim().toLowerCase();
  const url = String(input.url || '').trim();
  const size = Number(input.size || 0);
  if (!/^[\w.+-]{1,40}$/.test(version)) return { error: 'version 非法' };
  if (!/^[0-9a-f]{64}$/.test(sha256)) return { error: 'sha256 必须是 64 位十六进制' };
  if (!allowedUrl(url)) return { error: 'url 必须是 https，内网地址才允许 http' };
  if (size > MAX_PACKAGE_BYTES) return { error: '安装包超过 64MB 上限' };
  const signature = String(input.signature || '').trim();
  if (secret) {
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(`${version}.${sha256}`).digest('hex')}`;
    if (signature !== expected) return { error: '签名校验失败' };
  }
  return {
    manifest: {
      schema: String(input.schema || 'star-werewolf.cloud.update.v1'),
      version,
      channel: String(input.channel || 'stable').trim().slice(0, 20),
      url,
      sha256,
      size,
      notes: String(input.notes || '').slice(0, 500),
      mandatory: Boolean(input.mandatory),
      releasedAt: String(input.releasedAt || '').slice(0, 40),
      signature,
    },
  };
}

function extractManifest(body) {
  if (!body || typeof body !== 'object') return null;
  if (body.update && typeof body.update === 'object') return body.update;
  if (body.data && typeof body.data === 'object' && body.data.update) return body.data.update;
  return null;
}

function download(url, target, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'star-werewolf-edge-updater/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        download(new URL(res.headers.location, url).toString(), target, { timeoutMs }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`安装包下载失败：HTTP ${res.statusCode}`));
        return;
      }
      let bytes = 0;
      const out = fs.createWriteStream(target);
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_PACKAGE_BYTES) {
          req.destroy(new Error('安装包超过 64MB 上限'));
        }
      });
      res.pipe(out);
      out.on('finish', () => resolve({ bytes }));
      out.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('安装包下载超时')));
    req.on('error', reject);
  });
}

function runTar(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile('tar', args, { timeout: 60000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 300)));
      else resolve(String(stdout || ''));
    });
  });
}

export function createUpdater({
  root,
  runtimeVersion,
  dataDir,
  secret = '',
  channel = 'stable',
  auto = true,
  log = console,
  onRestart = null,
  publicState = null,
}) {
  const stateFile = path.join(dataDir, 'cloud-update.json');
  const workDir = path.join(dataDir, 'updates');
  const stagingRoot = path.join(workDir, 'staging');
  let busy = null;

  function blankState() {
    return {
      schema: 'star-werewolf.cloud.update.state.v1',
      version: runtimeVersion,
      channel,
      auto,
      pending: null,
      lastCheckAt: '',
      lastResult: '',
      lastError: '',
      applied: [],
    };
  }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return { ...blankState(), ...raw, channel, auto };
    } catch {
      return blankState();
    }
  }

  function saveState(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, stateFile);
  }

  function status() {
    const state = readState();
    return {
      ok: true,
      runtimeVersion,
      version: state.version || runtimeVersion,
      channel: state.channel,
      auto: state.auto,
      pending: state.pending,
      lastCheckAt: state.lastCheckAt || '',
      lastResult: state.lastResult || '',
      lastError: state.lastError || '',
      applied: Array.isArray(state.applied) ? state.applied.slice(0, 12) : [],
      workDir,
    };
  }

  function validateEntries(entries) {
    const list = entries.map((x) => x.replace(/^\.\//, '')).filter(Boolean);
    if (!list.length) throw new Error('安装包为空');
    for (const name of list) {
      if (name.includes('..') || name.startsWith('/')) throw new Error(`非法路径：${name}`);
      const ok = ALLOW_PREFIXES.some((p) => name === p || name.startsWith(p.endsWith('/') ? p : `${p}/`));
      if (!ok) throw new Error(`安装包含不允许的条目：${name}`);
    }
    return list;
  }

  async function stage(manifest) {
    const state = readState();
    if (cmpVersion(manifest.version, state.version) <= 0) return { ok: true, skipped: true, reason: '已是最新版本' };
    fs.mkdirSync(workDir, { recursive: true });
    const dir = path.join(stagingRoot, manifest.version);
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(workDir, `pkg-${manifest.version}.tar.gz`);
    log.log?.(`[update] 下载 ${manifest.version} ← ${manifest.url}`);
    await download(manifest.url, file);
    const hash = crypto.createHash('sha256');
    const buf = await fsp.readFile(file);
    hash.update(buf);
    const actual = hash.digest('hex');
    if (actual !== manifest.sha256) {
      await fsp.rm(file, { force: true });
      throw new Error(`sha256 不匹配（期望 ${manifest.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
    }
    const listing = await runTar(['-tzf', file]);
    const entries = validateEntries(listing.split('\n').map((s) => s.trim()).filter(Boolean));
    await runTar(['-xzf', file, '-C', dir]);
    state.pending = {
      ...manifest,
      stagedAt: new Date().toISOString(),
      size: buf.length,
      files: entries.length,
      staging: dir,
    };
    state.lastError = '';
    saveState(state);
    log.log?.(`[update] 已暂存 ${manifest.version}（${entries.length} 个条目）`);
    return { ok: true, staged: true, version: manifest.version, files: entries.length };
  }

  async function listFiles(dir, prefix = '') {
    const out = [];
    for (const ent of await fsp.readdir(path.join(dir, prefix), { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) out.push(...await listFiles(dir, rel));
      else if (ent.isFile()) out.push(rel);
    }
    return out;
  }

  async function apply(version, { dryRun = false } = {}) {
    const state = readState();
    const pending = state.pending;
    if (!pending) throw new Error('没有待应用的云更新');
    if (version && version !== pending.version) throw new Error(`待应用版本是 ${pending.version}`);
    if (cmpVersion(pending.version, state.version) <= 0) throw new Error('待应用版本不高于当前版本');
    const dir = pending.staging || path.join(stagingRoot, pending.version);
    if (!fs.existsSync(dir)) throw new Error('暂存目录已丢失，请重新检查更新');
    const files = await listFiles(dir);
    if (!files.length) throw new Error('暂存目录为空');
    if (dryRun) return { ok: true, dryRun: true, version: pending.version, files: files.slice(0, 200), total: files.length };
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
    const backupDir = path.join(workDir, `backup-${state.version}-${stamp}`);
    const touched = [];
    const changed = [];
    for (const rel of files) {
      const src = path.join(dir, rel);
      const dst = path.join(root, rel);
      const bak = path.join(backupDir, rel);
      if (fs.existsSync(dst)) {
        await fsp.mkdir(path.dirname(bak), { recursive: true });
        await fsp.copyFile(dst, bak);
      }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
      touched.push(rel);
      try {
        const a = await fsp.readFile(src);
        const b = await fsp.readFile(dst);
        if (!a.equals(b)) changed.push(rel);
      } catch { changed.push(rel); }
    }
    const needRestart = touched.some((rel) => RESTART_PREFIXES.some((p) => rel === p || rel.startsWith(p)));
    const fromVersion = state.version;
    state.pending = null;
    state.version = pending.version;
    state.lastResult = `已应用 ${pending.version}`;
    state.lastError = '';
    state.applied = [
      { version: pending.version, from: fromVersion, at: new Date().toISOString(), backup: backupDir, files: touched.length, restart: needRestart },
      ...(state.applied || []),
    ].slice(0, 12);
    saveState(state);
    log.log?.(`[update] 已应用 ${pending.version}（${touched.length} 个文件，重启=${needRestart}）`);
    if (needRestart && typeof onRestart === 'function') {
      log.log?.('[update] 需要重启服务以载入新代码');
      setTimeout(() => onRestart(), 900);
    }
    return { ok: true, applied: true, version: pending.version, files: touched.length, restart: needRestart, backup: backupDir };
  }

  async function rollback() {
    const state = readState();
    const last = (state.applied || [])[0];
    if (!last || !last.backup || !fs.existsSync(last.backup)) throw new Error('没有可回滚的备份');
    const files = await listFiles(last.backup);
    if (!files.length) throw new Error('备份为空');
    for (const rel of files) {
      const src = path.join(last.backup, rel);
      const dst = path.join(root, rel);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
    }
    state.version = last.from || state.version;
    state.lastResult = `已回滚到 ${state.version}`;
    state.applied = (state.applied || []).slice(1);
    saveState(state);
    if (typeof onRestart === 'function') setTimeout(() => onRestart(), 900);
    return { ok: true, rolledBack: last.version, files: files.length };
  }

  async function consider(body, { source = 'heartbeat' } = {}) {
    const raw = extractManifest(body);
    if (!raw) return null;
    const { manifest, error } = normalizeManifest(raw, { secret });
    if (error) {
      const state = readState();
      state.lastCheckAt = new Date().toISOString();
      state.lastResult = `清单被拒绝：${error}`;
      state.lastError = error;
      saveState(state);
      log.warn?.(`[update] 清单被拒绝（${source}）：${error}`);
      return { ok: false, error };
    }
    const state = readState();
    state.lastCheckAt = new Date().toISOString();
    if (manifest.channel && manifest.channel !== state.channel) {
      state.lastResult = `通道不匹配（${manifest.channel}）`;
      saveState(state);
      return { ok: true, skipped: true, reason: 'channel' };
    }
    if (cmpVersion(manifest.version, state.version) <= 0) {
      state.lastResult = '已是最新版本';
      saveState(state);
      return { ok: true, skipped: true, reason: 'latest' };
    }
    state.lastResult = `发现新版本 ${manifest.version}`;
    state.pending = { ...manifest, stagedAt: '', files: 0, staging: '' };
    saveState(state);
    if (busy) return busy;
    busy = (async () => {
      try {
        await stage(manifest);
        if (state.auto) await apply(manifest.version, {});
      } catch (err) {
        const s = readState();
        if (s.pending && s.pending.version === manifest.version) s.pending = null;
        s.lastError = err.message;
        s.lastResult = `云更新失败：${err.message}`;
        saveState(s);
        log.warn?.(`[update] ${err.message}`);
      } finally {
        busy = null;
      }
    })();
    return { ok: true, accepted: true, version: manifest.version };
  }

  function boot() {
    const state = readState();
    if (state.version !== runtimeVersion) {
      // 已落盘但运行时仍旧版本：通常是上次应用后没重启成功，这里补一次重启标记。
      log.warn?.(`[update] 磁盘版本 ${state.version} 与运行版本 ${runtimeVersion} 不一致`);
    }
    state.channel = channel;
    state.auto = auto;
    saveState(state);
  }

  return { boot, status, consider, stage, apply, rollback, readState, normalize: (m) => normalizeManifest(m, { secret }) };
}
