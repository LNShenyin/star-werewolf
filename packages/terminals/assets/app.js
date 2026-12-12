// 终端共享 SDK：取主题、调接口、读参数。十个页面共用这一份，不在端上复制规则。

async function api(path, options = {}) {
  const opts = { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } };
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

const ui = {
  toast(text, ms = 1800) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), ms);
  },
  prompt(title, { value = '', placeholder = '', type = 'text' } = {}) {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'mask';
      mask.innerHTML = `
        <div class="dialog">
          <h3>${esc(title)}</h3>
          <input class="input" id="dlgInput" type="${type}" placeholder="${esc(placeholder)}" value="${esc(value)}" />
          <div class="row" style="justify-content:flex-end;margin-top:14px">
            <button class="btn ghost" id="dlgCancel">取消</button>
            <button class="btn primary" id="dlgOk">确定</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      const input = mask.querySelector('#dlgInput');
      input.focus();
      const close = (val) => { mask.remove(); resolve(val); };
      mask.querySelector('#dlgCancel').onclick = () => close(null);
      mask.querySelector('#dlgOk').onclick = () => close(input.value.trim());
      input.onkeydown = (e) => { if (e.key === 'Enter') close(input.value.trim()); if (e.key === 'Escape') close(null); };
    });
  },
  confirm(title, text = '') {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'mask';
      mask.innerHTML = `
        <div class="dialog">
          <h3>${esc(title)}</h3>
          ${text ? `<p class="hint">${esc(text)}</p>` : ''}
          <div class="row" style="justify-content:flex-end;margin-top:14px">
            <button class="btn ghost" id="dlgNo">取消</button>
            <button class="btn primary" id="dlgYes">确定</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      mask.querySelector('#dlgNo').onclick = () => { mask.remove(); resolve(false); };
      mask.querySelector('#dlgYes').onclick = () => { mask.remove(); resolve(true); };
    });
  },
};

async function applyTheme() {
  try {
    const t = await api('/api/theme');
    const root = document.documentElement.style;
    root.setProperty('--accent', t.tokens['color.special'] || '#F0B45A');
    root.setProperty('--bg', t.tokens['color.bg.base']);
    root.setProperty('--bg-deep', t.tokens['color.bg.deep']);
    root.setProperty('--text', t.tokens['color.text.primary']);
    root.setProperty('--muted', t.tokens['color.text.muted']);
    root.setProperty('--line', t.tokens['color.accent']);
    root.setProperty('--radius', t.tokens['radius.card']);
    root.setProperty('--violet', t.tokens['color.violet'] || '#7C5CE0');
    root.setProperty('--violet-soft', t.tokens['color.violet.soft'] || '#9B85F5');
    root.setProperty('--line-soft', t.tokens['color.line.violet'] || 'rgba(124,92,224,0.45)');
    root.setProperty('--success', t.tokens['color.success'] || '#22C55E');
    root.setProperty('--font-display', t.tokens['font.display'] || 'serif');
    if (t.logo) root.setProperty('--brand-mark', `url("${t.logo}")`);
    document.querySelectorAll('[data-brand-mark]').forEach((el) => { if (t.logo) el.src = t.logo; });
    document.querySelectorAll('[data-brand]').forEach((el) => { el.textContent = t.name; });
    document.querySelectorAll('[data-subtitle]').forEach((el) => { el.textContent = t.subtitle; });
    document.querySelectorAll('[data-event-tag]').forEach((el) => { el.textContent = t.eventTag || ''; el.style.display = t.eventTag ? 'inline-block' : 'none'; });
    document.querySelectorAll('[data-site-slogan]').forEach((el) => { el.textContent = t.footerSlogan || el.textContent; });
    document.querySelectorAll('[data-copyright]').forEach((el) => { el.textContent = t.copyright || el.textContent; });
    document.querySelectorAll('[data-custom-fields]').forEach((el) => {
      el.innerHTML = (t.customFields || []).map((row) => `
        <span class="custom-field"><b>${esc(row.label)}</b><span>${esc(row.value)}</span></span>`).join('');
      el.style.display = (t.customFields || []).length ? 'flex' : 'none';
    });
    if (t.favicon) {
      let icon = document.querySelector('link[rel="icon"]');
      if (!icon) { icon = document.createElement('link'); icon.rel = 'icon'; document.head.appendChild(icon); }
      icon.href = t.favicon;
    }
    window.__swTheme = t;
    document.title = `${t.siteTitle || t.name} · ${document.body.dataset.title || '线下活动系统'}`;
    return t;
  } catch {
    return null;
  }
}

function param(name) {
  return new URLSearchParams(location.search).get(name);
}

function pathPart(index) {
  const parts = location.pathname.split('/').filter(Boolean);
  return parts[index] ?? '';
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function secLeft(deadline) {
  if (!deadline) return 0;
  return Math.max(0, Math.round((deadline - Date.now()) / 1000));
}

// 房间凭据只存本地，不写进 URL 之外的地方
const vault = {
  key: (roomId, kind) => `sw:${kind}:${roomId}`,
  get(roomId, kind) { return localStorage.getItem(this.key(roomId, kind)) || ''; },
  set(roomId, kind, value) { localStorage.setItem(this.key(roomId, kind), value); },
  del(roomId, kind) { localStorage.removeItem(this.key(roomId, kind)); },
};

const recent = {
  list() {
    try { return JSON.parse(localStorage.getItem('sw:recent') || '[]'); } catch { return []; }
  },
  add(item) {
    const list = this.list().filter((x) => x.roomId !== item.roomId);
    list.unshift(item);
    localStorage.setItem('sw:recent', JSON.stringify(list.slice(0, 10)));
  },
  remove(roomId) {
    const list = this.list().filter((x) => x.roomId !== roomId);
    localStorage.setItem('sw:recent', JSON.stringify(list));
  },
};

// 员工入口：品牌栏 logo / 开屏标识 1 秒内连点 5 次，进入员工登录页。
// 本地「测试模式」开关已下线，赛事工具的开关只由服务端 TEST_MODE 控制。
const testMode = {
  get() { return false; },
  ready() {
    this.bind('.brandbar img, .splash-mark');
  },
  bind(selector = '.brandbar img') {
    document.querySelectorAll(selector).forEach((img) => {
      let count = 0;
      let last = 0;
      img.style.cursor = 'pointer';
      img.addEventListener('click', () => {
        const t = Date.now();
        count = t - last <= 1000 ? count + 1 : 1;
        last = t;
        if (count >= 5) {
          count = 0;
          location.href = '/staff/login';
        }
      });
    });
  },
};

// 前端员工账号：只读取员工会话，不触碰后台管理员 token。
const staffAccount = {
  token() { return localStorage.getItem('sw:staff') || ''; },
  user() {
    try { return JSON.parse(localStorage.getItem('sw:staffUser') || 'null'); } catch { return null; }
  },
  headers() {
    const token = this.token();
    return token ? { 'x-staff-token': token } : {};
  },
  async logout() {
    const token = this.token();
    try {
      if (token) await api('/api/staff-auth/logout', { method: 'POST', headers: { 'x-staff-token': token } });
    } catch { /* 会话已失效也照常清理本地 */ }
    localStorage.removeItem('sw:staff');
    localStorage.removeItem('sw:staffUser');
    location.href = '/staff/login';
  },
  mount() {
    const token = this.token();
    if (!token || document.getElementById('staffAccount')) return;
    if (document.body.dataset.title === '员工登录') return;
    // 数据中心 / 系统管理自己有账号角标，别再叠一个前台员工角标。
    if (['数据中心', '系统管理'].includes(document.body.dataset.title)) return;
    const bar = document.querySelector('.brandbar');
    const splash = document.querySelector('.splash');
    if (!bar && !splash) return;
    const user = this.user() || {};
    const name = user.name || user.nickname || '员工';
    const initial = name.trim().slice(0, 1) || '员';
    const avatar = user.avatarUrl
      ? `<img class="staffavatar" src="${esc(user.avatarUrl)}" alt="" />`
      : `<span class="staffavatar fallback">${esc(initial)}</span>`;
    const el = document.createElement('div');
    el.id = 'staffAccount';
    el.className = 'staffbar';
    el.innerHTML = `${avatar}<span class="staffname">${esc(name)}</span><button class="btn sm ghost stafflogout" type="button">退出登录</button>`;
    if (bar) bar.appendChild(el);
    else { el.classList.add('stafffloat'); document.body.appendChild(el); }
    el.querySelector('.stafflogout').onclick = () => this.logout();
  },
  refresh() {
    const existing = document.getElementById('staffAccount');
    if (existing) existing.remove();
    this.mount();
  },
};

function copy(text) {
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => ui.toast('已复制'));
  else ui.toast(text, 4000);
}

function renderSeats(el, seats, opts = {}) {
  const { onClick, showRole = false, speaking = null, confirmMark = false, selected = null, bubble = null, onBubble = null } = opts;
  const selSet = new Set(Array.isArray(selected) ? selected : (selected == null ? [] : [selected]));
  el.innerHTML = seats.map((s) => {
    const b = typeof bubble === 'function' ? bubble(s) : null;
    return `
    <div class="seat ${s.claimed ? '' : 'empty'} ${s.alive ? '' : 'dead'} ${speaking === s.no ? 'speaking' : ''} ${selSet.has(s.no) ? 'sel' : ''}" data-seat="${s.no}">
      <div class="no">${s.no} 号 <span class="dot ${s.online ? 'on' : ''}"></span></div>
      <div class="nick">${esc(s.claimed ? s.nickname : '空座')}</div>
      ${showRole && s.roleLabel ? `<div class="role">${esc(s.roleLabel)}</div>` : ''}
      ${confirmMark && s.claimed && s.confirmed ? '<div class="role" style="color:var(--accent)">已确认</div>' : ''}
      ${!s.alive ? '<div class="role">已出局</div>' : ''}
      ${b ? `<div class="seat-bubble ${b.kind || ''}" data-bubble="${s.no}">${esc(b.label)}</div>` : ''}
    </div>`;
  }).join('');
  el.querySelectorAll('[data-seat]').forEach((node) => {
    node.style.cursor = onClick ? 'pointer' : 'default';
    if (onClick) node.onclick = () => onClick(Number(node.dataset.seat));
  });
  el.querySelectorAll('[data-bubble]').forEach((node) => {
    node.onclick = (e) => {
      e.stopPropagation();
      if (onBubble) onBubble(Number(node.dataset.bubble));
    };
  });
}

// 有员工会话时，所有带品牌栏的前台页右上角常驻账号与退出登录。
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => staffAccount.mount());
} else {
  staffAccount.mount();
}
// 授权状态提示：未连云控/失效 → 锁定条；试用 → 受限提示；开发豁免 → 角标。
const licenseBanner = {
  async mount() {
    // 「云控暂不可达」只在数据中心（/DB）与系统管理页提示；锁定提示仍需全站可见。
    const onDb = /^\/db\/?$/i.test(location.pathname);
    const onSys = !!document.getElementById('sysTabs');
    let gate = null;
    try {
      gate = (await (await fetch('/api/license-gate', { cache: 'no-store' })).json()).gate;
    } catch { return; }
    if (!gate) return;
    window.__licenseGate = gate;
    const mode = !gate.usable ? 'lock' : (gate.offlineGrace ? 'offline' : (gate.bypass ? 'bypass' : ''));
    if (!mode) return;
    if (mode === 'offline' && !onDb && !onSys) return;
    if (onSys && mode !== 'offline') return; // 系统管理页自带锁定条，不重复提示
    const bar = document.createElement('div');
    bar.style.cssText = [
      'position:fixed', 'z-index:9999', 'left:50%', 'bottom:18px', 'transform:translateX(-50%)',
      'max-width:min(92vw,760px)', 'padding:10px 16px', 'border-radius:12px', 'font:13px/1.55 system-ui,sans-serif',
      'display:flex', 'gap:12px', 'align-items:center', 'box-shadow:0 10px 30px rgba(0,0,0,.45)',
      mode === 'lock'
        ? 'background:rgba(92,20,32,.95);border:1px solid rgba(255,120,120,.55);color:#ffd9d9'
        : 'background:rgba(70,52,18,.94);border:1px solid rgba(240,180,90,.5);color:#ffe6b8',
    ].join(';');
    const text = document.createElement('span');
    text.textContent = mode === 'lock'
      ? `系统已锁定：${gate.reason}。连接云控并取得有效授权后自动恢复。`
      : (mode === 'offline'
        ? '云控暂不可达，已按本地缓存授权放行（宽限期内），功能不受影响。'
        : `开发豁免生效：${gate.reason || '未校验云控授权'}`);
    const close = document.createElement('button');
    close.textContent = '×';
    close.style.cssText = 'background:none;border:0;color:inherit;font-size:18px;line-height:1;cursor:pointer;padding:0 2px';
    close.onclick = () => bar.remove();
    bar.append(text, close);
    document.body.appendChild(bar);
    if (mode !== 'lock') setTimeout(() => bar.remove(), 8000);
  },
};
licenseBanner.mount();