/* 星光狼人杀 · 二维码弹层组件（候场页 / 主持端共用）
   依赖：qrcode-generator.js（全局 qrcode）、player.css（.sheet / .topbar / .bigbtn）、host-waiting.css（.qr-*）
   用法：
     QrSheet.open({ title: '房间码 T872', url: 'http://…/player/join?code=T872', code: 'T872' });
     QrSheet.close();
     QrSheet.save();   // 存 1080×1080 PNG
*/
(() => {
  let shell = null;
  let qrBox = null;
  let titleEl = null;
  let codeEl = null;
  let linkEl = null;
  let codeBtn = null;
  let cur = { title: '', url: '', code: '' };

  function build() {
    if (shell) return;
    shell = document.createElement('div');
    shell.className = 'sheet';
    shell.hidden = true;
    shell.innerHTML = `
      <div class="topbar">
        <button class="back" data-act="close" aria-label="返回">‹</button>
        <div class="title" data-el="title">二维码</div>
        <button class="code" data-act="copy-code">房间 —</button>
      </div>
      <div class="sheet-body">
        <div class="qr-tile"><div data-el="qr"></div></div>
        <div class="qr-cap">扫一扫加入房间</div>
        <div class="qr-info">
          <div class="m"><div class="lb">房间码</div><div class="cd" data-el="code">----</div></div>
          <button class="cp" data-act="copy-code">复制</button>
        </div>
        <div class="qr-info">
          <div class="m"><div class="lb">加入链接</div><div class="lk" data-el="link"></div></div>
          <button class="cp" data-act="copy-link">复制</button>
        </div>
        <div class="qr-acts">
          <button class="bigbtn" data-act="save">保存到手机</button>
          <button class="ghostbtn" data-act="copy-link">复制链接</button>
        </div>
        <button class="bigbtn" data-act="close" style="margin-top:12px;border-color:rgba(200,190,255,.35);background:rgba(18,10,51,.35);color:#CFC6EC">关闭</button>
      </div>`;
    document.body.appendChild(shell);
    qrBox = shell.querySelector('[data-el="qr"]');
    titleEl = shell.querySelector('[data-el="title"]');
    codeEl = shell.querySelector('[data-el="code"]');
    linkEl = shell.querySelector('[data-el="link"]');
    codeBtn = shell.querySelector('.topbar .code');

    shell.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'close') close();
      if (act === 'copy-code') { if (cur.code) copy(cur.code); }
      if (act === 'copy-link') { if (cur.url) copy(cur.url); }
      if (act === 'save') save();
    });
  }

  function open({ title, url, code }) {
    build();
    cur = { title: title || '二维码', url: url || '', code: code || '' };
    const qr = qrcode(0, 'M');
    qr.addData(cur.url);
    qr.make();
    qrBox.innerHTML = qr.createSvgTag({ cellSize: 8, margin: 8, scalable: true });
    titleEl.textContent = cur.title;
    codeEl.textContent = cur.code || '----';
    codeBtn.textContent = `房间 ${cur.code || '----'}`;
    linkEl.textContent = cur.url;
    if (shell.parentNode !== document.body) document.body.appendChild(shell);
    shell.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function close() {
    if (!shell) return;
    shell.hidden = true;
    document.body.style.overflow = '';
  }

  function save() {
    const svg = qrBox && qrBox.querySelector('svg');
    if (!svg) { ui.toast('二维码尚未生成'); return; }
    const clone = svg.cloneNode(true);
    clone.querySelectorAll('path').forEach((n) => n.setAttribute('fill', '#2A1B5E'));
    const source = new XMLSerializer().serializeToString(clone);
    const blob = new Blob([source], { type: 'image/svg+xml;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const size = 1080;
      const canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(img, 0, 0, size, size);
      URL.revokeObjectURL(objectUrl);
      const finish = (href) => {
        const a = document.createElement('a');
        a.href = href;
        a.download = `星光狼人杀-房间码-${cur.code || '邀请'}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      };
      if (canvas.toBlob) {
        canvas.toBlob((png) => {
          if (!png) return;
          const href = URL.createObjectURL(png);
          finish(href);
          setTimeout(() => URL.revokeObjectURL(href), 1200);
        }, 'image/png');
      } else {
        finish(canvas.toDataURL('image/png'));
      }
    };
    img.onerror = () => { URL.revokeObjectURL(objectUrl); ui.toast('保存失败，请长按二维码保存'); };
    img.src = objectUrl;
  }

  window.QrSheet = { open, close, save, isOpen: () => Boolean(shell && !shell.hidden) };
})();
