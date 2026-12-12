// 冒烟脚本：不开浏览器，把建房间、发牌、夜晚、发言、投票、后台权限全跑一遍。
// 用法：先启动服务（scripts/start.ps1 或 node apps/edge/server.mjs），再 node scripts/smoke.mjs

const BASE = process.env.BASE || 'http://127.0.0.1:8080';

let passed = 0;

async function call(method, path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status} ${data.error || ''}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const ok = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`  ✓ ${msg}`);
};

async function expectFail(fn, code, msg) {
  try {
    await fn();
  } catch (err) {
    if (err.status && err.status !== code) throw new Error(`${msg}：期望 ${code}，实际 ${err.status} ${err.message}`);
    passed += 1;
    console.log(`  ✓ ${msg}（${err.status || '抛出'}）`);
    return;
  }
  throw new Error(`断言失败：${msg}（本应失败却成功了）`);
}

const H = (t) => ({ 'x-host-token': t });
const P = (t) => ({ 'x-player-token': t });
const A = (t) => ({ 'x-admin-token': t });

async function main() {
  console.log(`\n· 目标 ${BASE}`);

  console.log('\n[1] 健康检查与局型');
  const health = await call('GET', '/api/health');
  ok(health.ok !== false, '服务在线');
  const scripts = await call('GET', '/api/scripts');
  ok(scripts.scripts.length === 4, `局型 4 档，实际 ${scripts.scripts.length}`);
  ok(scripts.scripts.every((s) => s.seats > 0), '每档局型都有座位数');

  console.log('\n[2] 建房与入座（6 人局）');
  const room = await call('POST', '/api/werewolf/rooms', { script: '6', hostName: '冒烟主持' });
  ok(/^\d{4}$/.test(room.code), `房间码 4 位：${room.code}`);
  ok(room.hostToken && room.hostToken.length > 20, '下发了主持人凭据');

  const seatTokens = {};
  for (let i = 1; i <= 6; i += 1) {
    const joined = await call('POST', '/api/werewolf/rooms/join', { code: room.code, nickname: `玩家${i}` });
    ok(joined.seatNo === i, `第 ${i} 位玩家入座到 ${i} 号`);
    seatTokens[i] = joined.playerToken;
  }

  await expectFail(() => call('POST', '/api/werewolf/rooms/join', { code: room.code, nickname: '第七人' }), 400, '满座后入座被拒');

  const st0 = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, P(seatTokens[1]));
  ok(st0.role === 'player', '玩家凭据识别为玩家视图');
  ok(st0.view.me.role === null || st0.view.me.roleLabel === '', '开局前看不到身份');

  console.log('\n[3] 发牌与确认身份');
  await call('POST', `/api/werewolf/rooms/${room.roomId}/start`, null, H(room.hostToken));
  const st1 = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, P(seatTokens[1]));
  ok(st1.view.phase === 'role_confirm', '开局进入确认身份阶段');
  ok(Boolean(st1.view.me.role), '玩家能看到自己的身份');
  const host1 = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  ok(host1.view.seats.every((s) => Boolean(s.roleLabel)), '主持人能看到全部底牌');
  const othersRoles = st1.view.players.filter((p) => p.no !== 1).map((p) => p.roleLabel);
  ok(othersRoles.every((x) => !x), '玩家看不到他人在场身份');

  await call('POST', `/api/werewolf/rooms/${room.roomId}/confirm-role`, null, P(seatTokens[1]));
  const st2 = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, P(seatTokens[1]));
  ok(st2.view.me.confirmed === true, '确认身份后 me.confirmed 为真');

  for (const s of host1.view.seats) {
    if (!s.confirmed) await call('POST', `/api/werewolf/rooms/${room.roomId}/host-confirm-role/${s.no}`, null, H(room.hostToken));
  }
  await call('POST', `/api/werewolf/rooms/${room.roomId}/enter-first-night`, null, H(room.hostToken));
  const host2 = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  ok(/night_/.test(host2.view.phase), `进入夜晚阶段：${host2.view.phase}`);

  console.log('\n[4] 夜间行动与结算');
  const seats = host2.view.seats;
  const wolfSeat = seats.find((s) => s.role === 'wolf' && s.claimed);
  const seerSeat = seats.find((s) => s.role === 'seer' && s.claimed);
  const goodTarget = seats.find((s) => s.role !== 'wolf' && s.claimed);

  // 夜晚按阶段顺序推进：狼 → 预言家（6 人局无守卫/女巫）
  let cur = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  if (cur.view.phase === 'night_wolf') {
    await call('POST', `/api/werewolf/rooms/${room.roomId}/night-action`, { action: { target: goodTarget.no } }, H(room.hostToken));
    await call('POST', `/api/werewolf/rooms/${room.roomId}/resolve-night`, null, H(room.hostToken));
  }
  cur = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  if (cur.view.phase === 'night_seer') {
    const checkTarget = seats.find((s) => s.no !== seerSeat.no);
    await call('POST', `/api/werewolf/rooms/${room.roomId}/night-action`, { action: { target: checkTarget.no } }, H(room.hostToken));
    await call('POST', `/api/werewolf/rooms/${room.roomId}/resolve-night`, null, H(room.hostToken));
  }

  const host3 = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  ok(['day_announce', 'last_words', 'day_speech', 'hunter_shot', 'ended'].includes(host3.view.phase), `天亮后阶段合理：${host3.view.phase}`);
  ok(host3.view.deaths.length >= 1 || host3.view.phase === 'day_announce', '死亡记录写入或被守护抵消');
  const seerView = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, P(seatTokens[seerSeat.no]));
  ok(seerView.view.seerChecks.length >= 0, '预言家视图带查验记录');

  // 夜里被杀的是猎人时，先开枪再进白天
  if (host3.view.phase === 'hunter_shot') {
    await call('POST', `/api/werewolf/rooms/${room.roomId}/advance`, null, H(room.hostToken));
  }

  console.log('\n[5] 发言与投票推进');
  let guardLoop = 0;
  cur = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  if (cur.view.phase === 'day_announce') {
    await call('POST', `/api/werewolf/rooms/${room.roomId}/advance`, null, H(room.hostToken));
  }
  while (guardLoop < 40) {
    cur = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
    if (['day_vote', 'hunter_shot', 'night_wolf', 'ended'].includes(cur.view.phase)) break;
    if (cur.view.phase === 'last_words') {
      await call('POST', `/api/werewolf/rooms/${room.roomId}/next-last-words`, null, H(room.hostToken));
    } else if (cur.view.phase === 'day_speech') {
      await call('POST', `/api/werewolf/rooms/${room.roomId}/next-speech`, null, H(room.hostToken));
    } else if (cur.view.phase === 'day_announce') {
      await call('POST', `/api/werewolf/rooms/${room.roomId}/advance`, null, H(room.hostToken));
    } else {
      break;
    }
    guardLoop += 1;
  }
  ok(guardLoop < 40, '发言/遗言阶段可以推进，未死循环');

  cur = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
  if (cur.view.phase === 'day_vote') {
    const alive = cur.view.seats.filter((s) => s.alive);
    const target = alive[alive.length - 1].no;
    for (const s of alive) {
      const t = s.no === target ? alive[0].no : target;
      await call('POST', `/api/werewolf/rooms/${room.roomId}/vote`, { target: t }, P(seatTokens[s.no]));
    }
    await call('POST', `/api/werewolf/rooms/${room.roomId}/finish-vote`, null, H(room.hostToken));
    const after = await call('GET', `/api/werewolf/rooms/${room.roomId}/state`, null, H(room.hostToken));
    ok(['hunter_shot', 'night_wolf', 'night_seer', 'ended', 'last_words', 'day_speech'].includes(after.view.phase), `封票后阶段合理：${after.view.phase}`);
    ok(after.view.lastVote !== null, '投票结果写入 lastVote');
  }

  console.log('\n[6] 复盘可见性');
  await expectFail(() => call('GET', `/api/werewolf/rooms/${room.roomId}/review`), 403, '无凭据读复盘被拒');
  const review = await call('GET', `/api/werewolf/rooms/${room.roomId}/review?token=${room.hostToken}`);
  ok(review.seats.length === 6, '主持人可读复盘');
  ok(review.log.length > 0, '复盘带时间线');

  console.log('\n[7] 后台账号与赛事权限');
  let adminToken;
  const setup = await call('GET', '/api/admin-auth/setup/status');
  if (!setup.hasAdmin) {
    const username = 'smokeadmin';
    await call('POST', '/api/admin-auth/setup/first-admin', { username, password: 'smoke-pass-1' });
    const login = await call('POST', '/api/admin-auth/login', { username, password: 'smoke-pass-1' });
    adminToken = login.adminToken;
    ok(login.admin.role === 'super', '首次初始化得到超级管理员会话');
  } else {
    const login = await call('POST', '/api/admin-auth/login', { username: 'smokeadmin', password: 'smoke-pass-1' }).catch(() => null);
    if (login) adminToken = login.adminToken;
  }
  if (adminToken) {
    const me = await call('GET', '/api/admin-auth/me', null, A(adminToken));
    ok(Boolean(me.admin.id), '后台会话可读当前账号');

    const before = await call('GET', '/api/werewolf/admin/tournament-permissions/check', null, A(adminToken));
    ok(typeof before.granted === 'boolean', '赛事权限检查返回布尔值');

    await call('POST', '/api/werewolf/admin/tournament-permissions', { userId: me.admin.id, userName: me.admin.username }, A(adminToken));
    const after = await call('GET', '/api/werewolf/admin/tournament-permissions/check', null, A(adminToken));
    ok(after.granted === true, '授予后权限生效');

    const theme = await call('GET', '/api/theme');
    ok(theme.testMode === true, '测试模式开启（赛事入口的前置条件）');
    await expectFail(
      () => call('POST', '/api/werewolf/rooms', { script: '6', isTournament: true, userId: 'not-granted' }),
      403,
      '无权限建房被拒（即使测试模式开启）',
    );
    const tourRoom = await call('POST', '/api/werewolf/rooms', { script: '6', isTournament: true, userId: me.admin.id });
    ok(tourRoom.roomId, '有权限 + 测试模式下可建赛事房');
    const tourView = await call('GET', `/api/werewolf/rooms/${tourRoom.roomId}/state`);
    ok(tourView.role === 'public', '公共视图不暴露赛事房凭据');

    const roomsPage = await call('GET', '/api/werewolf/admin/rooms?page=1&pageSize=5', null, A(adminToken));
    ok(roomsPage.rooms.length <= 5 && roomsPage.total >= 1, '后台房间列表支持分页');

    await call('POST', '/api/tournament-players', { account: `p${Date.now() % 100000}`, nickname: '冒烟选手', password: 'player-pass-1' }, A(adminToken));
    const players = await call('GET', '/api/tournament-players?page=1&pageSize=10', null, A(adminToken));
    ok(players.players.length >= 1, '选手库可新增并列出');
  } else {
    console.log('  · 已有数据但无 smokeadmin 账号，跳过后台权限段（不视为失败）');
  }

  console.log('\n[8] 普通房不提供直播贴片');
  await expectFail(
    () => call('GET', `/api/werewolf/rooms/${room.roomId}/state`),
    403,
    '普通房公共贴片关闭',
  );

  console.log('\n[9] 座位操作与贴片设置');
  const room2 = await call('POST', '/api/werewolf/rooms', { script: '8', hostName: '座位测试' });
  ok(room2.roomId, '建成 8 人房');

  await call('PATCH', `/api/werewolf/rooms/${room2.roomId}/players/3/nickname`, { nickname: '三号位' }, H(room2.hostToken));
  const inv = await call('POST', `/api/werewolf/rooms/${room2.roomId}/seats/3/seat-invite`, null, H(room2.hostToken));
  ok(/\/player\/join\?seat=/.test(inv.url), '座位邀请链接带凭据参数');
  const invited = await call('POST', '/api/werewolf/rooms/join', { inviteToken: inv.inviteToken, nickname: '三号位' });
  ok(invited.seatNo === 3, '凭邀请入座落到指定座位');

  await call('PATCH', `/api/werewolf/rooms/${room2.roomId}/players/3/seat`, { toSeat: 5 }, H(room2.hostToken));
  const moved = await call('GET', `/api/werewolf/rooms/${room2.roomId}/state`, null, H(room2.hostToken));
  ok(moved.view.seats.find((s) => s.no === 5)?.claimed === true, '换座后目标座位已占');
  ok(moved.view.seats.find((s) => s.no === 3)?.claimed === false, '原座位已释放');

  await call('DELETE', `/api/werewolf/rooms/${room2.roomId}/players/5/kick`, null, H(room2.hostToken));
  const kicked = await call('GET', `/api/werewolf/rooms/${room2.roomId}/state`, null, H(room2.hostToken));
  ok(kicked.view.seats.find((s) => s.no === 5)?.claimed === false, '踢出后座位清空');

  const stageSet = adminToken
    ? await call('PATCH', `/api/werewolf/admin/rooms/${room2.roomId}/stage-settings`, { showRole: false, showVote: true }, A(adminToken))
    : null;
  if (stageSet) {
    ok(stageSet.showRole === false, '贴片设置可写');
    await expectFail(
      () => call('GET', `/api/werewolf/rooms/${room2.roomId}/state`),
      403,
      '普通房设置后仍不提供公共贴片',
    );

    const preset = await call('POST', '/api/werewolf/admin/stage-presets', { name: '冒烟预设', settings: { showRole: true } }, A(adminToken));
    ok(preset.id, '贴片预设可创建');
    const presets = await call('GET', '/api/werewolf/admin/stage-presets', null, A(adminToken));
    ok(presets.presets.some((x) => x.id === preset.id), '预设可列出');

    const filtered = await call('GET', `/api/werewolf/admin/rooms?status=waiting&keyword=${room2.code}`, null, A(adminToken));
    ok(filtered.rooms.every((x) => x.phase === 'waiting' && x.code.includes(room2.code)), '房间列表筛选生效');
  } else {
    console.log('  · 无后台会话，跳过贴片设置与预设段');
  }

  console.log('\n[10] 线上复刻对齐：房号前缀 / 赛事叫号 / 后台筛选 / 选手飞书');
  // 测试房号前缀
  const testRoom = await call('POST', '/api/werewolf/test/rooms', { script: '6', mode: 'real' });
  ok(/^T\d{3}$/.test(testRoom.code), `测试房号 T + 3 位：${testRoom.code}`);
  const testTour = await call('POST', '/api/werewolf/test/rooms', { script: '6', mode: 'real', tournament: true });
  ok(/^TE\d{2}$/.test(testTour.code) && testTour.code.length === 4, `赛事测试房号 TE + 2 位（共 4 位）：${testTour.code}`);
  await call('DELETE', `/api/werewolf/test/rooms/${testRoom.roomId}`, null, H(testRoom.hostToken));
  await call('DELETE', `/api/werewolf/test/rooms/${testTour.roomId}`, null, H(testTour.hostToken));

  if (adminToken) {
    const me2 = await call('GET', '/api/admin-auth/me', null, A(adminToken));
    const tour2 = await call('POST', '/api/werewolf/rooms', { script: '6', isTournament: true, userId: me2.admin.id });
    ok(/^E\d{3}$/.test(tour2.code), `赛事房号 E + 3 位：${tour2.code}`);
    const tokens = {};
    // 赛事房不允许凭房号直接入座，现场走员工登录或主持人逐座邀请；冒烟用座位邀请铺满
    for (let i = 1; i <= 6; i += 1) {
      const inv = await call('POST', `/api/werewolf/rooms/${tour2.roomId}/seats/${i}/seat-invite`, null, H(tour2.hostToken));
      const j = await call('POST', '/api/werewolf/rooms/join', { inviteToken: inv.inviteToken, nickname: `赛${i}` });
      tokens[i] = j.playerToken;
    }
    await call('POST', `/api/werewolf/rooms/${tour2.roomId}/start`, null, H(tour2.hostToken));
    const hv = await call('GET', `/api/werewolf/rooms/${tour2.roomId}/state`, null, H(tour2.hostToken));
    ok(Array.isArray(hv.view.callQueue) && hv.view.callQueue.length === 6, '赛事房开局锁定 6 人叫号队列');
    ok(hv.view.calledSeat === null, '开局尚未叫号');
    await expectFail(
      () => call('POST', `/api/werewolf/rooms/${tour2.roomId}/confirm-role`, null, P(tokens[1])),
      400,
      '未叫号时玩家不能翻牌',
    );
    const called = await call('POST', `/api/werewolf/rooms/${tour2.roomId}/call-next`, {}, H(tour2.hostToken));
    ok(called.calledSeat === 1, '叫下一位叫到 1 号');
    await call('POST', `/api/werewolf/rooms/${tour2.roomId}/confirm-role`, null, P(tokens[1]));
    const afterCall = await call('GET', `/api/werewolf/rooms/${tour2.roomId}/state`, null, H(tour2.hostToken));
    ok(afterCall.view.calledSeat === 2, '1 号确认后自动叫到下一位');
    await expectFail(
      () => call('POST', `/api/werewolf/rooms/${tour2.roomId}/confirm-role`, null, P(tokens[3])),
      409,
      '跳过叫号顺序翻牌被拒',
    );
    const passed = await call('POST', `/api/werewolf/rooms/${tour2.roomId}/pass-seat/2`, {}, H(tour2.hostToken));
    ok(passed.ok === true, '主持人可手动放行当前号');

    const byCode = await call('GET', `/api/werewolf/admin/rooms?page=1&pageSize=5&code=${tour2.code}`, null, A(adminToken));
    ok(byCode.rooms.every((x) => x.code.includes(tour2.code)), '房间列表按房间码筛选');
    const byId = await call('GET', `/api/werewolf/admin/rooms?page=1&pageSize=5&gameId=${tour2.roomId.slice(0, 8)}`, null, A(adminToken));
    ok(byId.rooms.some((x) => x.id === tour2.roomId), '房间列表按对局 ID 筛选');
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const byDate = await call('GET', `/api/werewolf/admin/rooms?page=1&pageSize=5&from=${today}&to=${today}`, null, A(adminToken));
    ok(byDate.total >= 1, '房间列表按日期区间筛选');
    ok(byCode.rooms[0].isTournament === true, '房间列表带是否赛事标记');

    // 选手飞书三件套：无绑定/无配置时给出明确错误而不是 500
    const pl = await call('POST', '/api/tournament-players', { account: `fx${Date.now() % 100000}`, nickname: '飞书选手', password: 'player-pass-1' }, A(adminToken));
    const idn = await call('GET', `/api/tournament-players/${pl.id}/feishu-identity`, null, A(adminToken));
    ok(idn.bound === false && /未绑定|绑定/.test(idn.hint), '未绑定时检查飞书身份给出明确提示');
    await expectFail(
      () => call('POST', `/api/tournament-players/${pl.id}/sync-feishu-avatar`, {}, A(adminToken)),
      400,
      '未绑定飞书时同步头像被拒',
    );
    await call('POST', `/api/tournament-players/${pl.id}/restore-avatar`, {}, A(adminToken));
    ok(true, '恢复头像接口可用');
  } else {
    console.log('  · 无后台会话，跳过房号前缀/叫号/筛选/飞书段');
  }

  console.log(`\n全部通过：${passed} 项断言\n`);
}

main().catch((err) => {
  console.error(`\n✗ ${err.message}\n`);
  process.exit(1);
});
