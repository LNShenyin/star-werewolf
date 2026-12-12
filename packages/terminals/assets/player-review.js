/* 星光狼人杀 · 玩家端复盘弹层组件（依赖 app.js 的 api / esc，依赖 player.css + player-review.css）
   用法：
     ReviewSheet.open({ roomId, token, code, myNo });
     ReviewSheet.close();
   组件自行创建全屏外壳，可在任意玩家端页面复用。 */

window.ReviewSheet = (function () {
  const CAUSE = { wolf: '狼杀', poison: '毒杀', vote: '放逐', shot: '枪击', idiot: '白痴翻牌' };
  const PHASE = { night_wolf: '狼人', night_guard: '守卫', night_witch: '女巫', night_seer: '预言家', day_speech: '发言', day_vote: '投票', last_words: '遗言', role_confirm: '准备' };

  let sheet = null;
  let body = null;
  let codeEl = null;
  let seq = 0;

  function ensure() {
    if (sheet) return;
    sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.hidden = true;
    sheet.innerHTML = `
      <div class="topbar">
        <button class="back" type="button">‹</button>
        <div class="title">对局复盘</div>
        <button class="code" type="button">—</button>
      </div>
      <div class="sheet-body"></div>`;
    document.body.appendChild(sheet);
    body = sheet.querySelector('.sheet-body');
    codeEl = sheet.querySelector('.code');
    sheet.querySelector('.back').onclick = close;
  }

  function close() {
    if (!sheet) return;
    sheet.hidden = true;
  }

  function isOpen() {
    return !!sheet && !sheet.hidden;
  }

  async function open(opts) {
    const { roomId, token, code, myNo } = opts || {};
    if (!roomId || !token) return;
    ensure();
    seq += 1;
    const mine = seq;
    sheet.hidden = false;
    body.scrollTop = 0;
    codeEl.textContent = code ? `房间 ${code}` : '—';
    body.innerHTML = '<div class="rhint">正在加载复盘…</div>';
    try {
      const r = await api(`/api/werewolf/rooms/${roomId}/review?token=${token}`);
      if (mine !== seq) return;
      codeEl.textContent = r.code ? `房间 ${r.code}` : codeEl.textContent;
      render(r, myNo);
    } catch (e) {
      if (mine !== seq) return;
      body.innerHTML = `<div class="rhint">复盘加载失败：${esc(e.message)}</div>`;
    }
  }

  function render(r, myNo) {
    const winText = r.winner === 'wolf' ? '狼人阵营获胜' : r.winner === 'good' ? '好人阵营获胜' : '对局未结束';
    const meta = [r.code, r.scriptLabel || (r.script ? r.script + ' 人局' : ''), `共 ${r.dayNo || 1} 天`, `出局 ${r.deaths.length} 人`]
      .filter(Boolean).join(' · ');

    const seatInfo = new Map(r.seats.map((st) => [st.no, st]));

    const seats = r.seats.map((st) => {
      const cls = [st.alive ? '' : 'dead', st.no === myNo ? 'me' : ''].filter(Boolean).join(' ');
      const role = !st.roleLabel ? '未公开'
        : st.classLabel && st.classLabel !== st.roleLabel ? `${st.roleLabel} · ${st.classLabel}` : st.roleLabel;
      return `<div class="rcell ${cls}">
        <div class="no">${st.no} 号</div>
        <div class="nk">${esc(st.nickname || '—')}</div>
        <div class="rl">${esc(role)}</div>
      </div>`;
    }).join('');

    const deaths = r.deaths.map((d) => {
      const info = seatInfo.get(d.seat) || {};
      const isWolf = d.role === 'wolf';
      const roleTxt = info.roleLabel || '';
      return `<div class="rrow">
        <span class="g">第 ${d.day} 天 · ${d.seat} 号${info.nickname ? ' ' + esc(info.nickname) : ''}${roleTxt ? ' · ' + esc(roleTxt) : ''}</span>
        <span class="rtag ${isWolf ? 'wolf' : ''}">${esc(CAUSE[d.cause] || d.cause || '出局')}</span>
      </div>`;
    }).join('') || '<div class="rhint">本局没有玩家出局</div>';

    const v = r.lastVote;
    const voteBlock = v ? `
      <div class="rrow"><span class="g">最后一轮放逐</span><span class="hi">${v.exiled ? `${v.exiled} 号` : '平票，无人出局'}</span></div>
      <div class="rchips">${v.ballots.map((b) => `<span class="rchip ${b.target ? 'on' : ''}">${b.seat} → ${b.target ?? '弃票'}</span>`).join('')}</div>
    ` : '<div class="rhint">本局没有投票记录</div>';

    const byDay = {};
    r.log.forEach((l) => { const d = l.day || 0; (byDay[d] ||= []).push(l); });
    const days = Object.keys(byDay).map(Number).sort((a, b) => a - b);
    const timeline = days.map((d, i) => {
      const items = byDay[d];
      const openCls = days.length <= 2 || i === days.length - 1 ? 'open' : '';
      const title = d === 0 ? '开局与准备' : `第 ${d} 天`;
      return `<div class="rday ${openCls}">
        <div class="dhead"><span class="arw">▶</span><span>${title}</span><span class="cnt">${items.length} 条</span></div>
        <div class="dbody">${items.map((l) => `<div class="ln"><span class="ph">${esc(PHASE[l.phase] || '流程')}</span> ${esc(l.text)}</div>`).join('')}</div>
      </div>`;
    }).join('') || '<div class="rhint">没有流程记录</div>';

    const myRow = r.seats.find((st) => st.no === myNo);

    body.innerHTML = `
      <div class="rhero">
        <div class="rw">${winText}</div>
        <div class="rm">${esc(meta)}</div>
      </div>

      <div class="rsec">
        <h4>身份底牌</h4>
        ${myRow && myRow.roleLabel ? `<div class="rrow"><span class="g">你的身份</span><span class="hi">${esc(myRow.roleLabel)}${myNo ? ` · ${myNo} 号` : ''}</span></div>` : ''}
        <div class="rgrid">${seats}</div>
      </div>

      <div class="rsec">
        <h4>出局记录</h4>
        ${deaths}
      </div>

      <div class="rsec">
        <h4>白天与投票</h4>
        ${voteBlock}
      </div>

      <div class="rsec">
        <h4>完整时间线</h4>
        ${timeline}
      </div>
    `;

    body.querySelectorAll('.rday .dhead').forEach((h) => {
      h.onclick = () => {
        const day = h.parentElement;
        day.classList.toggle('open');
        h.querySelector('.arw').textContent = day.classList.contains('open') ? '▼' : '▶';
      };
    });
    body.querySelectorAll('.rday.open .arw').forEach((a) => { a.textContent = '▼'; });
  }

  return { open, close, isOpen };
})();
