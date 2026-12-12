// 内核：身份与权限。管理员账号、会话、赛事权限都在这里判定，接口层只做转发。

import crypto from 'node:crypto';

const ITER = 10000;
const KEYLEN = 32;
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(password), salt, ITER, KEYLEN, 'sha256').toString('hex');
  return `pbkdf2$${ITER}$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored) return false;
  const [scheme, iter, salt, hash] = String(stored).split('$');
  if (scheme !== 'pbkdf2' || !salt || !hash) return false;
  const calc = crypto.pbkdf2Sync(String(password), salt, Number(iter), hash.length / 2, 'sha256').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'));
}

const uuid = () => crypto.randomUUID();
const token = () => crypto.randomBytes(32).toString('hex');

export function hasAnyAdmin(store) {
  return store.list('admins').length > 0;
}

export function createAdmin(store, { username, nickname = '', password, role = 'admin' }) {
  const name = String(username || '').trim();
  if (!name) throw new Error('用户名不能为空');
  if (String(password || '').length < 6) throw new Error('密码至少 6 位');
  if (store.list('admins').some((a) => a.username === name)) throw new Error('用户名已存在');
  const admin = {
    id: uuid(),
    username: name,
    nickname: String(nickname || '').trim(),
    passwordHash: hashPassword(password),
    role: role === 'super' ? 'super' : 'admin',
    status: 'active',
    lastLoginAt: null,
    failedAttempts: 0,
    lockedUntil: null,
    createdAt: Date.now(),
    feishuUserId: null,
    feishuOpenId: null,
    feishuUnionId: null,
    feishuEmail: null,
    feishuName: '',
    feishuAvatarUrl: '',
  };
  store.add('admins', admin);
  return admin;
}

export function publicAdmin(admin) {
  return {
    id: admin.id,
    username: admin.username,
    nickname: admin.nickname || '',
    role: admin.role,
    status: admin.status,
    lastLoginAt: admin.lastLoginAt,
    createdAt: admin.createdAt,
    feishuBound: Boolean(admin.feishuOpenId || admin.feishuUnionId || admin.feishuUserId),
    feishuName: admin.feishuName || '',
    feishuAvatarUrl: admin.feishuAvatarUrl || '',
  };
}

export function issueAdminSession(store, admin, meta = {}) {
  const session = {
    id: uuid(),
    adminUserId: admin.id,
    sessionToken: token(),
    ipAddress: meta.ip || '',
    userAgent: meta.userAgent || '',
    expiresAt: Date.now() + SESSION_TTL,
  };
  store.add('adminSessions', session);
  store.save();
  return session.sessionToken;
}

// ——— 前端员工会话：验证后只进入主持前台，不签发后台管理员凭据 ———

export function publicStaff(staff) {
  return {
    id: staff.id,
    name: staff.name || '',
    avatarUrl: staff.avatarUrl || '',
    email: staff.email || '',
    openId: staff.feishuOpenId || '',
    userId: staff.feishuUserId || '',
    role: 'staff',
  };
}

export function issueStaffSession(store, identity = {}, meta = {}) {
  const session = {
    id: uuid(),
    sessionToken: token(),
    name: String(identity.name || '').trim(),
    avatarUrl: String(identity.avatarUrl || ''),
    email: String(identity.email || ''),
    feishuOpenId: String(identity.openId || ''),
    feishuUserId: String(identity.userId || ''),
    feishuUnionId: String(identity.unionId || ''),
    // 若员工会话由后台账号口令建立，记下来源管理员，便于 /DB 直接复用登录态。
    adminUserId: identity.adminUserId || null,
    ipAddress: meta.ip || '',
    userAgent: meta.userAgent || '',
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_TTL,
  };
  store.add('staffSessions', session);
  store.save();
  return session.sessionToken;
}

export function staffByToken(store, tokenValue) {
  if (!tokenValue) return null;
  const session = store.list('staffSessions').find((s) => s.sessionToken === tokenValue);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    store.remove('staffSessions', (s) => s.sessionToken === tokenValue);
    return null;
  }
  return session;
}

export function logoutStaff(store, tokenValue) {
  store.remove('staffSessions', (s) => s.sessionToken === tokenValue);
}

export function loginStaff(store, username, password, meta = {}) {
  const { admin, sessionToken } = loginAdmin(store, username, password, meta);
  // 员工入口只保留前台会话，不把后台管理员会话交给前端。
  logoutAdmin(store, sessionToken);
  const staffToken = issueStaffSession(store, {
    adminUserId: admin.id,
    name: admin.nickname || admin.username,
    avatarUrl: admin.feishuAvatarUrl || '',
    email: admin.feishuEmail || '',
    openId: admin.feishuOpenId || '',
    userId: admin.feishuUserId || '',
  }, meta);
  return { staffToken, staff: publicStaff(staffByToken(store, staffToken)) };
}

export function loginAdmin(store, username, password, meta = {}) {
  const name = String(username || '').trim();
  const admin = store.list('admins').find((a) => a.username === name);
  if (!admin) throw new Error('账号或密码错误');
  if (admin.status !== 'active') throw new Error('账号已停用');
  if (admin.lockedUntil && admin.lockedUntil > Date.now()) {
    const mins = Math.ceil((admin.lockedUntil - Date.now()) / 60000);
    throw new Error(`连续失败次数过多，${mins} 分钟后重试`);
  }
  if (!verifyPassword(password, admin.passwordHash)) {
    admin.failedAttempts = (admin.failedAttempts ?? 0) + 1;
    if (admin.failedAttempts >= MAX_FAILS) {
      admin.lockedUntil = Date.now() + LOCK_MS;
      admin.failedAttempts = 0;
    }
    store.save();
    throw new Error('账号或密码错误');
  }
  admin.failedAttempts = 0;
  admin.lockedUntil = null;
  admin.lastLoginAt = Date.now();
  const sessionToken = issueAdminSession(store, admin, meta);
  return { admin, sessionToken };
}

export function adminByFeishu(store, identity = {}) {
  const openId = String(identity.openId || '');
  const unionId = String(identity.unionId || '');
  const userId = String(identity.userId || '');
  const email = String(identity.email || '').trim().toLowerCase();
  const admins = store.list('admins');
  const bound = admins.find((a) =>
    (openId && a.feishuOpenId === openId) ||
    (unionId && a.feishuUnionId === unionId) ||
    (userId && a.feishuUserId === userId));
  if (bound) return bound;
  // 仅允许用企业邮箱精确匹配已存在的管理员账号，避免把任意员工提权成后台账号。
  if (email) return admins.find((a) => String(a.username || '').trim().toLowerCase() === email) ?? null;
  return null;
}

export function bindAdminFeishu(store, admin, identity = {}) {
  if (!admin) throw new Error('管理员账号不存在');
  admin.feishuOpenId = identity.openId || admin.feishuOpenId || null;
  admin.feishuUnionId = identity.unionId || admin.feishuUnionId || null;
  admin.feishuUserId = identity.userId || admin.feishuUserId || null;
  admin.feishuEmail = identity.email || admin.feishuEmail || null;
  admin.feishuName = identity.name || admin.feishuName || '';
  admin.feishuAvatarUrl = identity.avatarUrl || admin.feishuAvatarUrl || '';
  admin.feishuBoundAt = Date.now();
  store.save();
  return admin;
}

export function adminByToken(store, tokenValue) {  if (!tokenValue) return null;
  const session = store.list('adminSessions').find((s) => s.sessionToken === tokenValue);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    store.remove('adminSessions', (s) => s.sessionToken === tokenValue);
    return null;
  }
  const admin = store.list('admins').find((a) => a.id === session.adminUserId);
  if (!admin || admin.status !== 'active') return null;
  return admin;
}

// 员工会话（口令登录或飞书员工登录）对应的有效管理员账号。
// 仅认可三种强绑定：来源管理员 id、飞书 openId/unionId/userId、企业邮箱；
// 老会话（早于 adminUserId 上线）如果是口令登录而来，退化为「昵称/用户名精确匹配」。
export function adminByStaffSession(store, session) {
  if (!session) return null;
  const admins = store.list('admins').filter((a) => a.status === 'active');
  if (session.adminUserId) return admins.find((a) => a.id === session.adminUserId) ?? null;
  const openId = String(session.feishuOpenId || '');
  const unionId = String(session.feishuUnionId || '');
  const userId = String(session.feishuUserId || '');
  const email = String(session.email || '').trim().toLowerCase();
  const bound = admins.find((a) =>
    (openId && a.feishuOpenId === openId) ||
    (unionId && a.feishuUnionId === unionId) ||
    (userId && a.feishuUserId === userId) ||
    (email && (
      String(a.username || '').trim().toLowerCase() === email ||
      String(a.feishuEmail || '').trim().toLowerCase() === email)));
  if (bound) return bound;
  if (openId || unionId || userId) return null;
  const name = String(session.name || '').trim();
  if (!name) return null;
  return admins.find((a) =>
    String(a.nickname || '').trim() === name || String(a.username || '').trim() === name) ?? null;
}

export function logoutAdmin(store, tokenValue) {
  store.remove('adminSessions', (s) => s.sessionToken === tokenValue);
}

export function changeAdminPassword(store, id, password) {
  if (String(password || '').length < 6) throw new Error('密码至少 6 位');
  const admin = store.list('admins').find((a) => a.id === id);
  if (!admin) throw new Error('账号不存在');
  admin.passwordHash = hashPassword(password);
  store.save();
  return admin;
}

export function setAdminStatus(store, id, status) {
  const admin = store.list('admins').find((a) => a.id === id);
  if (!admin) throw new Error('账号不存在');
  const next = status === 'disabled' ? 'disabled' : 'active';
  if (next === 'disabled' && admin.role === 'super') {
    const activeSupers = store.list('admins').filter((a) => a.role === 'super' && a.status === 'active');
    if (activeSupers.length <= 1) throw new Error('至少保留一个启用的超级管理员');
  }
  admin.status = next;
  if (admin.status === 'disabled') {
    store.remove('adminSessions', (s) => s.adminUserId === id);
  }
  store.save();
  return admin;
}

export function setAdminRole(store, id, role) {
  const admin = store.list('admins').find((a) => a.id === id);
  if (!admin) throw new Error('账号不存在');
  const next = role === 'super' ? 'super' : 'admin';
  if (admin.role === 'super' && next !== 'super') {
    const activeSupers = store.list('admins').filter((a) => a.role === 'super' && a.status === 'active');
    if (activeSupers.length <= 1) throw new Error('至少保留一个启用的超级管理员');
  }
  admin.role = next;
  store.save();
  return admin;
}

export function deleteAdmin(store, id) {
  const admins = store.list('admins');
  if (admins.length <= 1) throw new Error('至少保留一个管理员');
  const target = admins.find((a) => a.id === id);
  if (target?.role === 'super') {
    const remainingSupers = admins.filter((a) => a.id !== id && a.role === 'super' && a.status === 'active');
    if (!remainingSupers.length) throw new Error('至少保留一个启用的超级管理员');
  }
  store.remove('admins', (a) => a.id === id);
  store.remove('adminSessions', (s) => s.adminUserId === id);
}

// ——— 赛事权限：内部员工直通，其余按白名单 ———

export function permissionOf(store, userId) {
  if (!userId) return null;
  return store.list('permissions').find((p) => p.userId === userId) ?? null;
}

export function hasTournamentPermission(store, userId) {
  return Boolean(permissionOf(store, userId));
}

export function grantPermission(store, { userId, userName = '', grantedBy = '', remark = '' }) {
  const id = String(userId || '').trim();
  if (!id) throw new Error('用户 ID 不能为空');
  const exist = permissionOf(store, id);
  if (exist) {
    exist.userName = userName || exist.userName;
    if (remark !== undefined) exist.remark = remark;
    store.save();
    return exist;
  }
  return store.add('permissions', { id: uuid(), userId: id, userName, grantedBy, remark, createdAt: Date.now() });
}

export function revokePermission(store, userId) {
  store.remove('permissions', (p) => p.userId === userId);
}

// ——— 赛事选手：账号密码 + 飞书绑定 ———

export function createPlayer(store, { account, password, nickname, avatarUrl = '', remark = '' }) {
  const acc = String(account || '').trim();
  if (!acc) throw new Error('账号不能为空');
  if (String(password || '').length < 6) throw new Error('密码至少 6 位');
  if (store.list('tournamentPlayers').some((p) => p.account === acc)) throw new Error('账号已存在');
  const player = {
    id: uuid(),
    account: acc,
    passwordHash: hashPassword(password),
    nickname: nickname || acc,
    avatarUrl,
    status: 'active',
    miaodaUserId: null,
    feishuUserId: null,
    feishuName: '',
    feishuAvatarUrl: '',
    feishuOpenId: '',
    remark,
    createdAt: Date.now(),
  };
  store.add('tournamentPlayers', player);
  return player;
}

export function publicPlayer(p) {
  return {
    id: p.id,
    account: p.account,
    nickname: p.nickname,
    avatarUrl: p.avatarUrl,
    status: p.status,
    feishuUserId: p.feishuUserId,
    feishuOpenId: p.feishuOpenId || '',
    feishuName: p.feishuName,
    feishuAvatarUrl: p.feishuAvatarUrl,
    remark: p.remark,
    createdAt: p.createdAt,
  };
}

export function loginPlayer(store, account, password) {
  const p = store.list('tournamentPlayers').find((x) => x.account === String(account || '').trim());
  if (!p || !verifyPassword(password, p.passwordHash)) throw new Error('账号或密码错误');
  if (p.status !== 'active') throw new Error('账号已停用');
  return p;
}

export function playerByFeishu(store, { feishuUserId, miaodaUserId, feishuOpenId }) {
  return store.list('tournamentPlayers').find((p) => (
    (feishuUserId && p.feishuUserId === feishuUserId) ||
    (miaodaUserId && p.miaodaUserId === miaodaUserId) ||
    (feishuOpenId && p.feishuOpenId === feishuOpenId)
  )) ?? null;
}
