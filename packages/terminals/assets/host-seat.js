/* 星光狼人杀 · 座位管理弹窗组件（候场页 / 主持端共用）
   依赖：app.js（api / ui / copy / esc）、host-waiting.css（.wmask / .wdialog / .shero / .s-btn）
   用法：
     SeatPanel.init({ roomId, hostToken: () => hostToken, getRoom: () => room, reload: () => load(),
                      canAssign: () => canAssignPlayer, adminToken: () => adminToken,
                      qr: () => window.QrSheet, joinLink: () => joinLink() });
     SeatPanel.open(3);
     SeatPanel.close();
*/
(() => {
  let ctx = null;
  let mask = null;
  let bodyEl = null;
  let titleEl = null;
  let cur = null;

  function init(options) {
    ctx = options;
  }

  function ensure() {
    if (mask) return;
    mask = document.createElement('div');
    mask.className = 'wmask';
    mask.hidden = true;
    mask.innerHTML = `
      <div class="wdialog" role="dialog">
        <div class="wdialog-head">
          <h3 data-el="title">座位管理</h3>
          <button class="x" data-act="close" aria-label="关闭">×</button>
        </div>
        <div data-el="body"></div>
      </div>`;
    document.body.appendChild(mask);
    bodyEl = mask.querySelector('[data-el="body"]');
    titleEl = mask.querySelector('[data-el="title"]');
    mask.addEventListener('click', (e) => {
      if (e.target === mask) close();
      const btn = e.target.closest('[data-act="close"]');
      if (btn) close();
    });
  }

  function open(seatNo) {
    const room = ctx.getRoom();
    if (!room) return;
    cur = room.seats.find((s) => s.no === Number(seatNo));
    if (!cur) return;
    ensure();
    mask.hidden = false;
    document.body.style.overflow = 'hidden';
    titleEl.textContent = `${cur.no} 号座位管理`;
    paint();
  }

  function close() {
    if (!mask) return;
    mask.hidden = true;
    document.body.style.overflow = '';
  }

  function seatBtn(label, cls, onClick) {
    const b = document.createElement('button');
    b.className = `s-btn ${cls}`;
    b.textContent = label;
    b.onclick = onClick;
    return b;
  }

  function avatarHtml(seat) {
    const initial = String(seat.nickname || '').trim().slice(0, 1);
    return seat.avatarUrl ? `<img src="${esc(seat.avatarUrl)}" alt="" />` : esc(initial || '?');
  }

  function paint() {
    if (!cur) return;
    const room = ctx.getRoom();
    bodyEl.innerHTML = '';

    const named = cur.claimed ? (cur.nickname || `玩家${cur.no}`) : '空位';
    const status = cur.claimed ? (cur.online ? '在线' : '离线') : '离线';
    const hero = document.createElement('div');
    hero.className = 'shero';
    hero.innerHTML = `
      <div class="av">${cur.claimed ? avatarHtml(cur) : '?'}</div>
      <div class="main">
        <div class="name">${esc(named)}</div>
        <div class="stat"><span class="dot ${cur.online ? 'on' : ''}"></span>${status}</div>
      </div>`;
    bodyEl.appendChild(hero);
    if (cur.claimed) {
      const rename = document.createElement('button');
      rename.className = 'rename';
      rename.textContent = '改昵称';
      rename.onclick = () => renameSeat(cur);
      hero.querySelector('.main').appendChild(rename);
    }

    if (cur.claimed && ctx.canAssign()) {
      const t = document.createElement('div');
      t.className = 's-title';
      t.textContent = '选手库';
      bodyEl.appendChild(t);
      const lib = document.createElement('div');
      lib.className = 's-lib';
      lib.textContent = cur.tournamentPlayerId
        ? `已绑定选手：${cur.tournamentPlayerName || cur.nickname}`
        : '该座位尚未绑定选手库选手';
      bodyEl.appendChild(lib);
      bodyEl.appendChild(seatBtn(cur.tournamentPlayerId ? '更换选手库选手' : '从选手库指定', '', assignPlayer));
    }

    const actions = document.createElement('div');
    actions.className = 's-actions';
    if (!cur.claimed) {
      actions.appendChild(seatBtn('生成专属邀请', 'primary', () => createSeatInvite(cur)));
      if (ctx.canAssign()) actions.appendChild(seatBtn('从选手库指定', '', assignPlayer));
    } else {
      actions.appendChild(seatBtn('一键复制邀请文字', 'primary', () => copyInviteText(cur)));
      actions.appendChild(seatBtn('踢出玩家', 'danger', async () => {
        if (!await ui.confirm(`踢出 ${cur.no} 号玩家？`)) return;
        try {
          await api(`/api/werewolf/rooms/${ctx.roomId}/players/${cur.no}/kick`, { method: 'DELETE', headers: ctx.hostHeaders() });
          close();
          ctx.reload();
        } catch (e) { ui.toast(e.message); }
      }));
      actions.appendChild(seatBtn('换座', async () => {
        const to = await ui.prompt(`把 ${cur.no} 号换到哪个座位`, { placeholder: '1-12' });
        if (!to) return;
        try {
          await api(`/api/werewolf/rooms/${ctx.roomId}/players/${cur.no}/seat`, { method: 'PATCH', headers: ctx.hostHeaders(), body: JSON.stringify({ toSeat: Number(to) }) });
          close();
          ctx.reload();
        } catch (e) { ui.toast(e.message); }
      }));
      if (!cur.hasPlayerToken) {
        actions.appendChild(seatBtn('生成专属邀请', '', () => createSeatInvite(cur)));
      }
      if (cur.tournamentPlayerId) {
        actions.appendChild(seatBtn('发飞书通知', '', async () => {
          try {
            const r = await api(`/api/werewolf/rooms/${ctx.roomId}/send-seat-notification`, { method: 'POST', headers: ctx.hostHeaders(), body: JSON.stringify({ seatNo: cur.no }) });
            ui.toast(r.status === 'sent' ? '已发送' : `发送失败：${r.error}`);
          } catch (e) { ui.toast(e.message); }
        }));
      }
      if (room.phase === 'role_confirm' && !cur.confirmed) {
        actions.appendChild(seatBtn('代确认身份', '', async () => {
          try {
            await api(`/api/werewolf/rooms/${ctx.roomId}/host-confirm-role/${cur.no}`, { method: 'POST', headers: ctx.hostHeaders() });
            ui.toast('已代确认');
            close();
            ctx.reload();
          } catch (e) { ui.toast(e.message); }
        }));
      }
    }
    bodyEl.appendChild(actions);
  }

  async function createSeatInvite(seat) {
    try {
      const inv = await api(`/api/werewolf/rooms/${ctx.roomId}/seats/${seat.no}/seat-invite`, { method: 'POST', headers: ctx.hostHeaders() });
      copy(inv.url);
      ui.toast('邀请链接已复制');
      close();
      const room = ctx.getRoom();
      ctx.qr().open({ title: `${seat.no} 号邀请`, url: inv.url, code: room ? room.code : '' });
      ctx.reload();
    } catch (e) { ui.toast(e.message); }
  }

  async function renameSeat(seat) {
    const nick = await ui.prompt(`给 ${seat.no} 号命名`, { value: seat.nickname || '', placeholder: `留空默认 玩家${seat.no}` });
    if (nick === null) return;
    const finalNick = String(nick).trim() || `玩家${seat.no}`;
    try {
      await api(`/api/werewolf/rooms/${ctx.roomId}/players/${seat.no}/nickname`, { method: 'PATCH', headers: ctx.hostHeaders(), body: JSON.stringify({ nickname: finalNick }) });
      await ctx.reload();
      open(seat.no);
    } catch (e) { ui.toast(e.message); }
  }

  function copyInviteText(seat) {
    const nick = seat.nickname || `玩家${seat.no}`;
    const room = ctx.getRoom();
    copy(`【星光狼人杀】${nick}，邀请你加入房间 ${room.code}，入座链接：${ctx.joinLink()}`);
    ui.toast('邀请文字已复制');
  }

  async function assignPlayer() {
    if (!ctx.canAssign() || !ctx.adminToken()) { ui.toast('没有赛事权限，无法从选手库指定'); return; }
    try {
      const r = await api('/api/tournament-players?page=1&pageSize=50', { headers: { 'x-admin-token': ctx.adminToken() } });
      if (!r.players.length) { ui.toast('选手库为空，请先在后台添加选手'); return; }
      const pick = document.createElement('div');
      pick.className = 'wmask';
      pick.innerHTML = `
        <div class="wdialog">
          <div class="wdialog-head"><h3>选择选手</h3><button class="x" aria-label="关闭">×</button></div>
          <div class="s-actions" style="max-height:50vh;overflow:auto;margin-top:0">
            ${r.players.map((p) => `<button class="s-btn" data-pid="${p.id}">${esc(p.nickname)} · ${esc(p.account)}</button>`).join('')}
          </div>
        </div>`;
      document.body.appendChild(pick);
      pick.querySelector('.x').onclick = () => pick.remove();
      pick.onclick = (e) => { if (e.target === pick) pick.remove(); };
      pick.querySelectorAll('[data-pid]').forEach((b) => {
        b.onclick = async () => {
          try {
            await api(`/api/werewolf/rooms/${ctx.roomId}/assign-player`, { method: 'POST', headers: ctx.hostHeaders(), body: JSON.stringify({ seatNo: cur.no, playerId: b.dataset.pid }) });
            pick.remove();
            close();
            ui.toast('已指定选手');
            ctx.reload();
          } catch (e) { ui.toast(e.message); }
        };
      });
    } catch (e) { ui.toast(e.message); }
  }

  window.SeatPanel = { init, open, close, isOpen: () => Boolean(mask && !mask.hidden) };
})();
