// 内核：房间聚合根。状态机与全部写操作都在这里，终端只读视图、只提交意图。

import crypto from 'node:crypto';
import {
  PHASES, PHASE_LABEL, PHASE_HINT, SCRIPTS, ROLE_LABEL, ONLINE_WINDOW_MS,
  nightPhasesFor, NIGHT_PHASES, PHASE_ACTOR, SPEECH_DEFAULT_SECONDS, CLASS_LABEL,
} from './domain.mjs';
import {
  assignRoles, checkWinner, resolveNight, resolveVote, validateNightAction,
  validateShot, hunterCanShoot, wolvesAlive, godsAlive, civiliansAlive, goodAlive,
  classOf, canVote, canBeVoted,
} from './rules.mjs';

const now = () => Date.now();
const token = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');

export function createRoom({
  script = '12', hostName = '主持人', tenantId = 'default',
  isTournament = false, isTest = false, testMode = 'real', code = '', timing = null,
} = {}) {
  const def = SCRIPTS[script];
  if (!def) throw new Error('未知局型');
  const timerSeconds = clampSeconds(timing?.seconds, SPEECH_DEFAULT_SECONDS);
  const room = {
    id: crypto.randomUUID(),
    code,
    originalCode: code,
    script,
    tenantId,
    hostName,
    hostToken: token(16),
    phase: PHASES.WAITING,
    dayNo: 0,
    nightNo: 0,
    isTournament: Boolean(isTournament),
    isTest: Boolean(isTest),
    testMode,
    codeReleased: false,
    codeReleasedAt: 0,
    // 赛事房按叫号逐位翻牌：callQueue 是叫号顺序，calledSeat 是当前被叫到的座位
    callQueue: [],
    calledSeat: null,
    seats: Array.from({ length: def.seats }, (_, i) => newSeat(i + 1)),
    nightActions: {},
    nightActionMeta: {},
    guardHistory: [],
    seerChecks: [],
    ballots: [],
    voteRound: 1,
    voteCandidates: [],
    voteFinished: false,
    pkSeats: [],
    deaths: [],
    lastDeaths: [],
    lastWordSeats: [],
    speech: { order: [], index: -1, seconds: SPEECH_DEFAULT_SECONDS, deadline: 0 },
    lastWordSeconds: LAST_WORDS_SECONDS,
    voteTimeoutSeconds: VOTE_SECONDS,
    shotPending: null,
    winner: null,
    stageSettings: { showRole: true, showVote: true, showPhase: true, theme: 'night', scale: 1 },
    timing: { enabled: Boolean(timing?.enabled), seconds: timerSeconds },
    phaseStartedAt: now(),
    phaseDeadline: 0,
    log: [],
    createdAt: now(),
    updatedAt: now(),
    lastActivityAt: now(),
    lastHeartbeatAt: now(),
  };
  return room;
}

function newSeat(no) {
  return {
    no,
    claimed: false,
    nickname: '',
    avatarUrl: '',
    role: null,
    playerToken: null,
    inviteToken: null,
    alive: true,
    confirmed: false,
    lastSeen: 0,
    hostLastSeen: 0,
    witchAntidoteUsed: false,
    witchPoisonUsed: false,
    idiotFlipped: false,
    tournamentPlayerId: null,
    seatNotifyStatus: '',
    seatNotifyError: '',
  };
}

export function touch(room) {
  room.updatedAt = now();
  room.lastActivityAt = now();
}

function log(room, text) {
  room.log.push({ at: now(), day: room.dayNo, phase: room.phase, text });
  if (room.log.length > 300) room.log.splice(0, room.log.length - 300);
}

const LAST_WORDS_SECONDS = 60;
const VOTE_SECONDS = 120;

function clampSeconds(value, fallback = SPEECH_DEFAULT_SECONDS) {  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(15, Math.min(600, Math.round(n)));
}

// 每个需要倒计时的阶段进入时统一计时；timing.enabled 为假时不自动推进。
function armPhase(room, phase = room.phase, { seconds = null, enabled = null } = {}) {
  room.phaseStartedAt = now();
  const on = enabled === null ? Boolean(room.timing?.enabled) : Boolean(enabled);
  const sec = clampSeconds(seconds ?? room.timing?.seconds, SPEECH_DEFAULT_SECONDS);
  room.phaseDeadline = on ? room.phaseStartedAt + sec * 1000 : 0;
}

function clearPhaseTimer(room) {
  room.phaseStartedAt = now();
  room.phaseDeadline = 0;
}

function phaseConflict(message) {
  const err = new Error(message);
  err.code = 409;
  return err;
}

export function findSeat(room, seatNo) {
  const seat = room.seats.find((s) => s.no === Number(seatNo));
  if (!seat) throw new Error('座位不存在');
  return seat;
}

// ——— 候场期座位操作 ———

export function claimSeat(room, seatNo, nickname, { tournamentPlayerId = null } = {}) {
  const seat = findSeat(room, seatNo);
  if (room.phase !== PHASES.WAITING) throw new Error('对局已开始，不能改动座位');
  if (seat.claimed && seat.playerToken) throw new Error('该座位已有人入座，请先踢出');
  seat.claimed = true;
  seat.nickname = String(nickname || `玩家${seatNo}`).slice(0, 16);
  seat.tournamentPlayerId = tournamentPlayerId || seat.tournamentPlayerId;
  touch(room);
  return seat;
}

export function releaseSeat(room, seatNo) {
  const seat = findSeat(room, seatNo);
  // 确认身份阶段允许主持人移出没翻牌的选手：只清空玩家身份，保留这张椅子的角色
  if (room.phase === PHASES.ROLE_CONFIRM) {
    seat.claimed = false;
    seat.nickname = '';
    seat.avatarUrl = '';
    seat.playerToken = null;
    seat.inviteToken = null;
    seat.confirmed = false;
    seat.lastSeen = 0;
    seat.tournamentPlayerId = null;
    if (room.calledSeat === seat.no) {
      room.calledSeat = room.callQueue?.find((no) => {
        const s = room.seats.find((x) => x.no === no);
        return s && s.claimed && !s.confirmed;
      }) ?? null;
    }
    touch(room);
    return seat;
  }
  if (room.phase !== PHASES.WAITING) throw new Error('对局已开始，不能改动座位');
  Object.assign(seat, newSeat(seat.no));
  touch(room);
  return seat;
}

export function renameSeat(room, seatNo, nickname) {
  const seat = findSeat(room, seatNo);
  const final = String(nickname || '').trim() || `玩家${seatNo}`;
  // 空座也允许先命名再发邀请：名字只是这张椅子的标签，不代表已有人入座
  seat.nickname = final.slice(0, 16);
  touch(room);
  return seat;
}

export function moveSeat(room, seatNo, toNo) {
  if (room.phase !== PHASES.WAITING) throw new Error('对局已开始，不能换座');
  const from = findSeat(room, seatNo);
  const to = findSeat(room, toNo);
  if (!from.claimed) throw new Error('原座位没人');
  const fields = ['claimed', 'nickname', 'avatarUrl', 'playerToken', 'inviteToken', 'tournamentPlayerId'];
  for (const f of fields) {
    const tmp = from[f];
    from[f] = to[f];
    to[f] = tmp;
  }
  touch(room);
  return [from, to];
}

export function issueInvite(room, seatNo) {
  const seat = findSeat(room, seatNo);
  if (seat.playerToken) throw new Error('该座位已绑定玩家，无需再邀请');
  seat.inviteToken = token(16);
  seat.claimed = true;
  if (!seat.nickname) seat.nickname = `玩家${seatNo}`;
  touch(room);
  return seat.inviteToken;
}

export function joinByInvite(room, inviteToken, nickname, { tournamentPlayerId = null } = {}) {
  const seat = room.seats.find((s) => s.inviteToken && s.inviteToken === inviteToken);
  if (!seat) throw new Error('邀请已失效');
  // 确认身份阶段允许替补凭专属邀请补位：座位角色已定，换人不换牌
  if (room.phase !== PHASES.WAITING && room.phase !== PHASES.ROLE_CONFIRM) throw new Error('对局已开始，不能入座');
  seat.playerToken = token(16);
  seat.inviteToken = null;
  seat.claimed = true;
  seat.confirmed = false;
  seat.nickname = String(nickname || seat.nickname || `玩家${seat.no}`).slice(0, 16);
  seat.tournamentPlayerId = tournamentPlayerId || seat.tournamentPlayerId;
  seat.lastSeen = now();
  if (room.phase === PHASES.ROLE_CONFIRM && Array.isArray(room.callQueue) && !room.callQueue.includes(seat.no)) {
    room.callQueue.push(seat.no);
  }
  touch(room);
  return seat;
}

export function joinByCode(room, nickname) {
  if (room.phase !== PHASES.WAITING) throw new Error('对局已开始，无法加入');
  const seat = room.seats.find((s) => !s.claimed);
  if (!seat) throw new Error('座位已满');
  seat.claimed = true;
  seat.nickname = String(nickname || `玩家${seat.no}`).slice(0, 16);
  seat.playerToken = token(16);
  seat.lastSeen = now();
  touch(room);
  return seat;
}

// 已有 playerToken 的玩家重新进入时按 token 回座
export function seatByPlayerToken(room, playerToken) {
  return room.seats.find((s) => s.playerToken && s.playerToken === playerToken) ?? null;
}

export function heartbeat(room, playerToken) {
  const seat = seatByPlayerToken(room, playerToken);
  if (seat) {
    seat.lastSeen = now();
    room.lastHeartbeatAt = now();
    return seat;
  }
  return null;
}

export function hostHeartbeat(room) {
  room.hostLastSeen = now();
  room.lastHeartbeatAt = now();
  touch(room);
}

// ——— 开局与身份 ———

export function startGame(room) {
  if (room.phase !== PHASES.WAITING) throw new Error('当前阶段不能开局');
  const unclaimed = room.seats.filter((s) => !s.claimed).length;
  if (unclaimed > 0) throw new Error(`还有 ${unclaimed} 个座位空着`);
  const deck = assignRoles(room.script);
  room.seats.forEach((s, i) => {
    s.role = deck[i];
    s.alive = true;
    s.confirmed = false;
    s.idiotFlipped = false;
    s.witchAntidoteUsed = false;
    s.witchPoisonUsed = false;
  });
  room.phase = PHASES.ROLE_CONFIRM;
  room.dayNo = 0;
  room.nightNo = 0;
  room.nightActionMeta = {};
  armPhase(room, PHASES.ROLE_CONFIRM, { enabled: false });
  // 赛事房：开局即锁定叫号队列，按座位号顺序逐位叫号翻牌
  room.callQueue = room.isTournament ? room.seats.filter((s) => s.claimed).map((s) => s.no) : [];
  room.calledSeat = null;
  log(room, '对局开始，身份已发放');
  touch(room);
  return room.phase;
}

export function confirmRole(room, seatNo) {
  const seat = findSeat(room, seatNo);
  if (room.isTournament && room.calledSeat === null) {
    throw new Error('赛事房按叫号翻牌，请等主持人叫号');
  }
  if (room.isTournament && seatNo !== room.calledSeat) {
    throw new Error(`当前叫到 ${room.calledSeat} 号，请等主持人叫到 ${seatNo} 号再翻牌`);
  }
  seat.confirmed = true;
  // 赛事房：本人翻牌完成后，叫号自动推进到下一位未确认座位
  if (room.isTournament && room.calledSeat === seat.no) {
    const next = room.callQueue?.find((no) => {
      const s = room.seats.find((x) => x.no === no);
      return s && !s.confirmed;
    });
    room.calledSeat = next ?? null;
  }
  touch(room);
  return seat;
}

export function hostConfirmRole(room, seatNo) {
  const seat = findSeat(room, seatNo);
  if (seat.confirmed) return seat;
  seat.confirmed = true;
  // 主持人代确认不受叫号顺序限制；若正好代确认的是当前号，把叫号推进到下一位
  if (room.calledSeat === seat.no) {
    const next = room.callQueue?.find((no) => {
      const s = room.seats.find((x) => x.no === no);
      return s && !s.confirmed;
    });
    room.calledSeat = next ?? null;
  }
  log(room, `主持人代确认 ${seat.no} 号身份`);
  touch(room);
  return seat;
}

// 叫号：赛事房主持人点「下一位」把翻牌权交给队首未确认的座位；任何人可重叫当前号
export function callNextSeat(room, seatNo = null) {
  if (!room.isTournament) throw new Error('仅赛事房需要叫号');
  if (room.phase !== PHASES.ROLE_CONFIRM) throw new Error('只有身份确认阶段需要叫号');
  const queue = room.callQueue?.length ? room.callQueue : room.seats.filter((s) => s.claimed).map((s) => s.no);
  room.callQueue = queue;
  const target = seatNo ? Number(seatNo) : queue.find((no) => {
    const seat = room.seats.find((s) => s.no === no);
    return seat && !seat.confirmed;
  });
  if (!target) throw new Error('所有座位都已确认身份');
  room.calledSeat = target;
  log(room, `叫号 ${target} 号翻牌`);
  touch(room);
  return target;
}

// 手动放行：跳过当前号直接确认，并把叫号移到下一位
export function passSeat(room, seatNo) {
  const seat = findSeat(room, seatNo);
  seat.confirmed = true;
  if (room.calledSeat === seat.no) {
    const next = room.callQueue?.find((no) => {
      const s = room.seats.find((x) => x.no === no);
      return s && !s.confirmed;
    });
    room.calledSeat = next ?? null;
  }
  log(room, `手动放行 ${seat.no} 号`);
  touch(room);
  return seat;
}

function firstNightPhase(room) {
  return nightPhasesFor(room.script)[0];
}

function enterNextNight(room) {
  room.dayNo += 1;
  room.nightNo += 1;
  room.phase = firstNightPhase(room);
  room.nightActions = {};
  room.nightActionMeta = {};
  room.ballots = [];
  room.voteRound = 1;
  room.voteCandidates = [];
  room.voteFinished = false;
  room.pkSeats = [];
  room.shotPending = null;
  room.lastDeaths = [];
  room.lastWordSeats = [];
  room.speech = { order: [], index: -1, seconds: room.speech?.seconds ?? SPEECH_DEFAULT_SECONDS, deadline: 0 };
  armPhase(room, room.phase);
  log(room, `进入第 ${room.dayNo} 夜`);
  touch(room);
}

export function enterFirstNight(room) {
  if (room.phase !== PHASES.ROLE_CONFIRM) throw new Error('当前不是确认身份阶段');
  const empty = room.seats.filter((s) => !s.claimed).length;
  if (empty && !room.isTest) throw new Error(`还有 ${empty} 个座位空着，请先用专属邀请补位`);
  const pending = room.seats.filter((s) => s.claimed && !s.confirmed);
  if (pending.length && !room.isTest) throw new Error(`还有 ${pending.length} 人未确认身份`);
  room.dayNo = 1;
  room.nightNo = 1;
  room.phase = firstNightPhase(room);
  room.nightActions = {};
  room.nightActionMeta = {};
  room.ballots = [];
  room.voteCandidates = [];
  room.voteFinished = false;
  room.speech = { order: [], index: -1, seconds: SPEECH_DEFAULT_SECONDS, deadline: 0 };
  armPhase(room, room.phase);
  log(room, '进入首夜');
  touch(room);
  return room.phase;
}

function applyDeaths(room, deaths) {
  const added = [];
  for (const d of deaths) {
    const seat = room.seats.find((s) => s.no === d.seat);
    if (!seat || !seat.alive) continue;
    seat.alive = false;
    const record = { day: room.dayNo, seat: seat.no, role: seat.role, cause: d.cause };
    room.deaths.push(record);
    added.push({ ...d, role: seat.role });
  }
  for (const a of added) log(room, `${a.seat} 号出局（${causeLabel(a.cause)}）`);
  return added;
}

function causeLabel(cause) {
  return { wolf: '狼杀', poison: '毒杀', vote: '放逐', shot: '枪击' }[cause] ?? cause;
}

// 出局结算后统一判定：先给猎人开枪机会，再判胜负
function afterDeaths(room, added) {
  const hunterSeat = room.seats.find((s) => s.role === 'hunter' && added.some((d) => d.seat === s.no));
  if (hunterSeat && hunterCanShoot(added, hunterSeat)) {
    room.shotPending = hunterSeat.no;
    room.phase = PHASES.HUNTER_SHOT;
    armPhase(room, PHASES.HUNTER_SHOT);
    log(room, `${hunterSeat.no} 号是猎人，可以开枪`);
    touch(room);
    return true;
  }
  return finishIfWin(room);
}

function finishIfWin(room) {
  const winner = checkWinner(room);
  if (winner) {
    room.winner = winner;
    room.phase = PHASES.ENDED;
    room.endedAt = now();
    clearPhaseTimer(room);
    log(room, winner === 'wolf' ? '狼人阵营获胜' : '好人阵营获胜');
    touch(room);
    return true;
  }
  return false;
}

// ——— 夜晚 ———

export function submitNight(room, seat, action, { byHost = false } = {}) {
  const expected = PHASE_ACTOR[room.phase];
  if (!expected) throw phaseConflict('当前阶段不接受夜间行动');
  if (!byHost && seat.role !== expected) throw phaseConflict('当前阶段不属于你的角色');
  if (!seat.alive) throw phaseConflict('该角色已出局，无法行动');
  const validated = validateNightAction(room, room.phase, seat, action ?? {});
  if (expected === 'wolf') room.nightActions.wolf = validated;
  else room.nightActions[expected] = validated;
  room.nightActionMeta[expected] = { byHost: Boolean(byHost), seatNo: seat.no, at: now() };
  if (byHost) log(room, `主持人代 ${seat.no} 号（${ROLE_LABEL[seat.role]}）完成夜间行动`);

  if (room.phase === PHASES.NIGHT_WITCH) {
    if (validated.save) seat.witchAntidoteUsed = true;
    if (validated.poison !== null) seat.witchPoisonUsed = true;
  }
  if (room.phase === PHASES.NIGHT_SEER) {
    const t = validated.target != null ? findSeat(room, validated.target) : null;
    if (t) room.seerChecks.push({ night: room.nightNo, seat: t.no, isWolf: classOf(t.role) === 'wolf' });
  }
  touch(room);
  return validated;
}

// 选手端夜间不再提交行动；主持人按当前子阶段找到对应角色座位代提交。
export function hostSubmitNight(room, action) {
  const role = PHASE_ACTOR[room.phase];
  if (!role) throw phaseConflict('当前阶段不接受夜间行动');
  const candidates = room.seats.filter((s) => s.role === role && s.claimed);
  const seat = candidates.find((s) => s.alive) || candidates[0];
  if (!seat || !seat.alive) {
    room.nightActions[role] = null;
    room.nightActionMeta[role] = { byHost: true, seatNo: seat?.no ?? null, at: now(), skipped: true };
    log(room, `主持人为 ${ROLE_LABEL[role]} 跳过本夜行动`);
    touch(room);
    return { skipped: true };
  }
  return submitNight(room, seat, action ?? {}, { byHost: true });
}

function settleNight(room) {
  const deaths = resolveNight(room);
  room.guardHistory.push(room.nightActions.guard?.target ?? null);
  const added = applyDeaths(room, deaths);
  room.lastDeaths = added;
  log(room, added.length ? `天亮，${added.length} 人出局` : '天亮，平安夜');
  if (afterDeaths(room, added)) return room.phase;
  room.phase = PHASES.DAY_ANNOUNCE;
  armPhase(room, PHASES.DAY_ANNOUNCE, { enabled: false });
  touch(room);
  return room.phase;
}

export function nextNightPhase(room) {
  const list = nightPhasesFor(room.script);
  const idx = list.indexOf(room.phase);
  if (idx === -1) throw phaseConflict('当前不是夜晚阶段');
  if (idx === list.length - 1) return settleNight(room);
  room.phase = list[idx + 1];
  armPhase(room, room.phase);
  touch(room);
  return room.phase;
}

// ——— 白天 ———

export function startSpeech(room, { seconds = SPEECH_DEFAULT_SECONDS, startSeat = null } = {}) {
  const living = room.seats.filter((s) => s.claimed && s.alive).map((s) => s.no);
  const order = startSeat
    ? [...living.filter((n) => n >= startSeat), ...living.filter((n) => n < startSeat)]
    : living;
  const sec = clampSeconds(seconds, SPEECH_DEFAULT_SECONDS);
  room.speech = { order, index: 0, seconds: sec, deadline: 0 };
  room.phase = PHASES.DAY_SPEECH;
  armPhase(room, PHASES.DAY_SPEECH, { seconds: sec, enabled: true });
  room.speech.deadline = room.phaseDeadline;
  log(room, `开始发言，${order[0]} 号先讲`);
  touch(room);
  return room.speech;
}

export function nextSpeech(room) {
  if (room.phase !== PHASES.DAY_SPEECH) throw phaseConflict('当前不是发言阶段');
  room.speech.index += 1;
  if (room.speech.index >= room.speech.order.length) {
    room.phase = PHASES.DAY_VOTE;
    room.ballots = [];
    room.voteRound = 1;
    room.voteFinished = false;
    room.pkSeats = [];
    room.voteCandidates = room.seats.filter(canBeVoted).map((s) => s.no);
    room.speech.deadline = 0;
    armPhase(room, PHASES.DAY_VOTE, { seconds: clampSeconds(room.voteTimeoutSeconds, VOTE_SECONDS), enabled: true });
    log(room, '发言结束，进入投票');
    touch(room);
    return room.phase;
  }
  room.speech.deadline = now() + clampSeconds(room.speech.seconds, SPEECH_DEFAULT_SECONDS) * 1000;
  room.phaseDeadline = room.speech.deadline;
  touch(room);
  return room.speech;
}

export function nextLastWords(room) {
  if (room.phase !== PHASES.LAST_WORDS) throw phaseConflict('当前不是遗言阶段');
  room.speech.index += 1;
  if (room.speech.index >= room.speech.order.length) {
    // 放逐出局的遗言讲完直接天黑，不再拉一轮白天发言
    if (room.lastWordAfterVote) {
      room.lastWordAfterVote = false;
      enterNextNight(room);
      return room.phase;
    }
    return startSpeech(room);
  }
  const sec = clampSeconds(room.speech.seconds, room.lastWordSeconds ?? LAST_WORDS_SECONDS);
  room.speech.deadline = now() + sec * 1000;
  room.phaseDeadline = room.speech.deadline;
  touch(room);
  return room.speech;
}

// 只重设「当前这一位（或本轮投票）」的秒数，绝不动阶段本身：
// 不改 phaseStartedAt、不改下一轮默认秒数；遗言默认 1 分钟、投票默认 2 分钟。
export function resetPhaseTimer(room, { seconds = null } = {}) {
  const defaults = {
    [PHASES.LAST_WORDS]: room.lastWordSeconds ?? LAST_WORDS_SECONDS,
    [PHASES.DAY_SPEECH]: room.speech?.seconds ?? SPEECH_DEFAULT_SECONDS,
    [PHASES.DAY_VOTE]: room.voteTimeoutSeconds ?? VOTE_SECONDS,
  };
  if (!(room.phase in defaults)) throw phaseConflict('当前阶段不支持重新计时');
  const sec = clampSeconds(seconds ?? defaults[room.phase], defaults[room.phase]);

  if (room.phase === PHASES.DAY_VOTE) {
    room.voteTimeoutSeconds = sec;
    room.phaseDeadline = now() + sec * 1000;
    log(room, `本轮投票重新计时 ${sec} 秒`);
  } else {
    const cur = room.speech?.order?.[room.speech?.index] ?? null;
    room.speech.deadline = now() + sec * 1000;
    room.phaseDeadline = room.speech.deadline;
    log(room, cur ? `为 ${cur} 号重新计时 ${sec} 秒` : `重新计时 ${sec} 秒`);
  }
  touch(room);
  return { seconds: sec, deadline: room.phaseDeadline };
}

function startLastWords(room, { afterVote = false } = {}) {
  const order = room.lastDeaths.map((d) => d.seat);
  room.lastWordSeats = order;
  room.lastWordAfterVote = Boolean(afterVote);
  const sec = clampSeconds(room.lastWordSeconds ?? LAST_WORDS_SECONDS, LAST_WORDS_SECONDS);
  room.speech = { order, index: 0, seconds: sec, deadline: 0 };
  room.phase = PHASES.LAST_WORDS;
  armPhase(room, PHASES.LAST_WORDS, { seconds: sec, enabled: true });
  log(room, `进入遗言，${order[0]} 号先讲`);
  touch(room);
  return room.speech;
}

// ——— 投票 ———

export function setVoteCandidates(room, seats) {
  if (room.phase !== PHASES.DAY_VOTE) throw phaseConflict('当前不是投票阶段');
  const list = seats.map(Number).filter((no) => room.seats.some((s) => s.no === no && canBeVoted(s)));
  room.voteCandidates = list;
  touch(room);
  return list;
}

export function submitVote(room, seat, target) {
  if (room.phase !== PHASES.DAY_VOTE) throw phaseConflict('当前不是投票阶段');
  if (!canVote(seat)) throw phaseConflict(seat.idiotFlipped ? '白痴翻牌后失去投票权' : '出局玩家不能投票');
  if (room.voteFinished) throw phaseConflict('本轮投票已封票');
  if (target !== null && target !== undefined) {
    const t = findSeat(room, target);
    if (!canBeVoted(t)) throw new Error('投票目标无效');
    if (t.no === seat.no) throw new Error('不能投自己');
    if (room.voteCandidates.length && !room.voteCandidates.includes(t.no)) throw new Error('该玩家不在候选名单');
  }
  room.ballots = room.ballots.filter((b) => b.seat !== seat.no);
  room.ballots.push({ seat: seat.no, target: target ?? null, at: now() });
  touch(room);
  return room.ballots;
}

export function finishVote(room) {
  if (room.phase !== PHASES.DAY_VOTE) throw phaseConflict('当前不是投票阶段');
  room.voteFinished = true;
  const round = room.voteRound;
  const result = resolveVote(room, room.ballots, round);
  room.lastVote = { round, ballots: room.ballots, ...result };

  if (result.needsPk) {
    room.voteRound = 2;
    room.pkSeats = result.top;
    room.voteCandidates = result.top;
    room.ballots = [];
    room.voteFinished = false;
    armPhase(room, PHASES.DAY_VOTE, { seconds: clampSeconds(room.voteTimeoutSeconds, VOTE_SECONDS), enabled: true });
    log(room, `平票：${result.top.join('、')} 进入 PK`);
    touch(room);
    return { ...result, phase: room.phase };
  }

  if (result.eliminated) {
    return exile(room, result.eliminated, result);
  }

  log(room, '本轮无人出局，进入夜晚');
  enterNextNight(room);
  return { ...result, phase: room.phase };
}

export function exile(room, seatNo, meta = {}) {
  const seat = findSeat(room, seatNo);
  if (!seat.alive) throw new Error('该玩家已出局');

  if (seat.role === 'idiot' && !seat.idiotFlipped) {
    seat.idiotFlipped = true;
    log(room, `${seat.no} 号是白痴，翻牌免死，此后失去投票权`);
    enterNextNight(room);
    return { eliminated: null, idiot: true, phase: room.phase };
  }

  const deaths = [{ seat: seat.no, cause: 'vote' }];
  const added = applyDeaths(room, deaths);
  room.lastDeaths = added;
  const result = { ...meta, eliminated: seat.no, phase: room.phase };
  if (afterDeaths(room, added)) return result;

  if (added.length) startLastWords(room, { afterVote: true });
  else enterNextNight(room);
  return { ...result, phase: room.phase };
}

export function submitShot(room, seat, target, { byHost = false } = {}) {
  if (room.phase !== PHASES.HUNTER_SHOT) throw phaseConflict('当前不是开枪阶段');
  if (room.shotPending !== seat.no) throw phaseConflict('不是你开枪');
  const validated = validateShot(room, target);
  if (validated.target !== null) {
    const added = applyDeaths(room, [{ seat: validated.target, cause: 'shot' }]);
    room.lastDeaths = added;
    log(room, `${byHost ? '主持人代' : ''}猎人开枪带走 ${validated.target} 号`);
  } else {
    log(room, `${byHost ? '主持人代' : ''}猎人放弃开枪`);
  }
  room.shotPending = null;
  clearPhaseTimer(room);
  touch(room);
  return validated;
}

export function hostSubmitShot(room, target) {
  if (room.phase !== PHASES.HUNTER_SHOT) throw phaseConflict('当前不是开枪阶段');
  if (!room.shotPending) throw phaseConflict('当前没有待开枪的猎人');
  const seat = room.seats.find((s) => s.no === room.shotPending);
  if (!seat) throw phaseConflict('待开枪座位不存在');
  return submitShot(room, seat, target, { byHost: true });
}

// ——— 统一推进：主持人的一个按钮 ———

export function advance(room, { force = false } = {}) {
  switch (room.phase) {
    case PHASES.WAITING:
      return startGame(room);

    case PHASES.ROLE_CONFIRM: {
      const pending = room.seats.filter((s) => s.claimed && !s.confirmed);
      if (pending.length && (force || room.isTest)) {
        pending.forEach((s) => { s.confirmed = true; });
        log(room, `主持人代确认 ${pending.length} 人身份`);
      }
      return enterFirstNight(room);
    }

    case PHASES.NIGHT_GUARD:
    case PHASES.NIGHT_WOLF:
    case PHASES.NIGHT_WITCH:
    case PHASES.NIGHT_SEER:
      return nextNightPhase(room);

    case PHASES.DAY_ANNOUNCE: {
      if (room.lastDeaths.length) {
        startLastWords(room);
        return room.phase;
      }
      startSpeech(room);
      return room.phase;
    }

    case PHASES.LAST_WORDS: {
      nextLastWords(room);
      return room.phase;
    }

    case PHASES.DAY_SPEECH:
      return nextSpeech(room);

    case PHASES.DAY_VOTE:
      return finishVote(room).phase ?? room.phase;

    case PHASES.HUNTER_SHOT: {
      room.shotPending = null;
      if (finishIfWin(room)) return room.phase;
      enterNextNight(room);
      return room.phase;
    }

    case PHASES.ENDED:
      return room.phase;

    default:
      throw phaseConflict('无法推进当前阶段');
  }
}

// 服务端计时器调用：只有开启计时且到点时才推进；返回是否发生了状态变更。
export function tickRoom(room, at = now()) {
  if (!room.timing?.enabled || !room.phaseDeadline || room.phase === PHASES.ENDED) return false;
  if (at < room.phaseDeadline) return false;
  const phase = room.phase;
  if (NIGHT_PHASES.includes(phase)) {
    log(room, '计时到点，自动进入下一夜间阶段');
    nextNightPhase(room);
    return true;
  }
  if (phase === PHASES.DAY_VOTE) {
    log(room, '计时到点，自动封票');
    finishVote(room);
    return true;
  }
  if (phase === PHASES.DAY_SPEECH || phase === PHASES.LAST_WORDS) {
    log(room, '计时到点，自动切到下一位');
    advance(room);
    return true;
  }
  if (phase === PHASES.HUNTER_SHOT) {
    log(room, '计时到点，自动跳过开枪');
    advance(room);
    return true;
  }
  return false;
}

// ——— 测试房工具 ———

export function resetTestRoom(room) {
  if (!room.isTest) throw new Error('仅测试房可重置');
  const def = SCRIPTS[room.script];
  const size = def.seats;
  const seats = room.seats.slice(0, size).map((s) => ({ ...newSeat(s.no), claimed: s.claimed, nickname: s.nickname, avatarUrl: s.avatarUrl }));
  while (seats.length < size) seats.push(newSeat(seats.length + 1));
  room.seats = seats;
  Object.assign(room, {
    phase: PHASES.WAITING, dayNo: 0, nightNo: 0, nightActions: {}, nightActionMeta: {}, guardHistory: [], seerChecks: [],
    ballots: [], voteRound: 1, voteCandidates: [], pkSeats: [], deaths: [], lastDeaths: [],
    lastWordSeats: [], shotPending: null, winner: null, endedAt: null, phaseStartedAt: now(), phaseDeadline: 0,
    speech: { order: [], index: -1, seconds: SPEECH_DEFAULT_SECONDS, deadline: 0 },
  });
  log(room, '测试房已重置');
  touch(room);
  return room.phase;
}

export function skipPhase(room) {
  if (!room.isTest) throw new Error('仅测试房可跳阶段');
  return advance(room, { force: true });
}

// ——— 视图：可见范围由内核决定，终端只能照单全收 ———

function online(seat, t = now()) {
  return Boolean(seat.playerToken) && t - seat.lastSeen < ONLINE_WINDOW_MS;
}

export function seatPublic(room, seat) {
  return {
    no: seat.no,
    nickname: seat.nickname,
    avatarUrl: seat.avatarUrl,
    claimed: seat.claimed,
    alive: seat.alive,
    online: online(seat),
    confirmed: seat.confirmed,
    idiotFlipped: seat.idiotFlipped,
    tournamentPlayerId: seat.tournamentPlayerId,
    seatNotifyStatus: seat.seatNotifyStatus,
  };
}

function commonHead(room) {
  return {
    id: room.id,
    code: room.code,
    script: room.script,
    scriptLabel: SCRIPTS[room.script].label,
    phase: room.phase,
    phaseLabel: PHASE_LABEL[room.phase],
    phaseHint: PHASE_HINT[room.phase],
    dayNo: room.dayNo,
    nightNo: room.nightNo,
    winner: room.winner,
    isTournament: room.isTournament,
    isTest: room.isTest,
    timing: { enabled: Boolean(room.timing?.enabled), seconds: clampSeconds(room.timing?.seconds) },
    phaseStartedAt: room.phaseStartedAt ?? 0,
    phaseDeadline: room.phaseDeadline ?? 0,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

// 主持台只拿到当前夜间子阶段的执行角色，不返回完整身份表。
function currentNightActor(room) {
  const role = PHASE_ACTOR[room.phase];
  if (!role) return null;
  const candidates = room.seats.filter((s) => s.role === role && s.claimed);
  const seat = candidates.find((s) => s.alive) || candidates[0];
  if (!seat) return { role, roleLabel: ROLE_LABEL[role] || '', no: null, nickname: '', alive: false };
  return { no: seat.no, nickname: seat.nickname, role, roleLabel: ROLE_LABEL[role] || '', alive: seat.alive };
}

export function hostView(room) {
  const seatMap = Object.fromEntries(room.seats.map((s) => [s.no, s]));
  return {
    ...commonHead(room),
    hostName: room.hostName,
    voteRound: room.voteRound,
    ballots: room.ballots,
    voteCandidates: room.voteCandidates,
    pkSeats: room.pkSeats,
    lastVote: room.lastVote ?? null,
    seats: room.seats.map((s) => ({
      ...seatPublic(room, s),
      // 主持台是上帝视角：座位气泡要能显示身份
      role: s.role,
      roleLabel: s.role ? ROLE_LABEL[s.role] : '',
      inviteToken: s.inviteToken,
      hasPlayerToken: Boolean(s.playerToken),
      witchAntidoteUsed: s.witchAntidoteUsed,
      witchPoisonUsed: s.witchPoisonUsed,
      seatNotifyError: s.seatNotifyError,
    })),
    currentActor: currentNightActor(room),
    nightActions: room.nightActions,
    nightActionMeta: room.nightActionMeta ?? {},
    deaths: room.deaths,
    lastDeaths: room.lastDeaths,
    speech: room.speech,
    speaker: room.speech?.order?.[room.speech.index] ?? null,
    log: room.log.slice(-30),
    counts: { wolves: wolvesAlive(room), gods: godsAlive(room), civilians: civiliansAlive(room), good: goodAlive(room) },
    stageSettings: room.stageSettings,
    calledSeat: room.calledSeat ?? null,
    callQueue: room.callQueue ?? [],
    confirmPending: room.seats.filter((s) => s.claimed && !s.confirmed).length,
    actions: nextActions(room, seatMap),
  };
}

// 主持台按当前阶段给出唯一正确动作，避免现场误操作
function nextActions(room, seatMap) {
  const list = nightPhasesFor(room.script);
  switch (room.phase) {
    case PHASES.WAITING:
      return [{ key: 'start', label: '开始游戏' }];
    case PHASES.ROLE_CONFIRM:
      return [{ key: 'enter-first-night', label: '进入首夜' }, { key: 'confirm-all', label: '代确认剩余身份' }];
    case PHASES.NIGHT_GUARD:
    case PHASES.NIGHT_WOLF:
    case PHASES.NIGHT_WITCH:
    case PHASES.NIGHT_SEER:
      return [{ key: 'next-night-phase', label: list.indexOf(room.phase) === list.length - 1 ? '结算天亮' : '下一夜间阶段' }];
    case PHASES.DAY_ANNOUNCE:
      return [{ key: 'announce', label: room.lastDeaths.length ? '进入遗言' : '开始发言' }];
    case PHASES.LAST_WORDS:
      return [{ key: 'next-last-words', label: '下一位遗言' }];
    case PHASES.DAY_SPEECH:
      return [{ key: 'next-speech', label: room.speech.index >= room.speech.order.length - 1 ? '结束发言，进入投票' : '下一位发言' }];
    case PHASES.DAY_VOTE:
      return [{ key: 'finish-vote', label: '封票并结算' }];
    case PHASES.HUNTER_SHOT:
      return [{ key: 'skip-shot', label: '跳过开枪' }];
    default:
      return [];
  }
}

export function playerView(room, seat) {
  const living = room.seats.filter((s) => s.claimed).map((s) => seatPublic(room, s));
  const me = seat;
  const killedTonight = room.lastDeaths?.some((d) => d.seat === me.no) && !me.alive;
  return {
    ...commonHead(room),
    me: {
      no: me.no,
      nickname: me.nickname,
      role: me.role,
      roleLabel: me.role ? ROLE_LABEL[me.role] : '',
      classLabel: me.role ? CLASS_LABEL[classOf(me.role)] : '',
      alive: me.alive,
      confirmed: me.confirmed,
      isWolf: me.role === 'wolf',
      idiotFlipped: me.idiotFlipped,
      witchAntidoteUsed: me.witchAntidoteUsed,
      witchPoisonUsed: me.witchPoisonUsed,
      killedTonight,
    },
    teammates: me.role === 'wolf'
      ? room.seats.filter((s) => s.role === 'wolf' && s.claimed).map((s) => ({ no: s.no, nickname: s.nickname, alive: s.alive }))
      : [],
    seerChecks: me.role === 'seer' ? room.seerChecks : [],
    players: living,
    myVote: room.ballots.find((b) => b.seat === me.no)?.target ?? null,
    voteCandidates: room.voteCandidates,
    pkSeats: room.pkSeats,
    voteFinished: room.voteFinished,
    canVote: room.phase === PHASES.DAY_VOTE && canVote(me) && !room.voteFinished,
    canShoot: room.shotPending === me.no,
    canActNight: false,
    nightWaiting: NIGHT_PHASES.includes(room.phase),
    shotPending: room.shotPending,
    speaker: room.speech?.order?.[room.speech.index] ?? null,
    speechOrder: room.speech?.order ?? [],
    speechDeadline: room.speech?.deadline ?? 0,
    lastDeaths: (room.lastDeaths ?? []).map((d) => ({ seat: d.seat, cause: d.cause })),
    votes: room.ballots,
    stageSettings: { showVote: room.stageSettings?.showVote !== false },
    calledSeat: room.calledSeat ?? null,
    myTurn: !room.isTournament || room.calledSeat === me.no,
    canConfirm: room.phase === PHASES.ROLE_CONFIRM && !me.confirmed && (!room.isTournament || room.calledSeat === me.no),
  };
}

export function stageView(room) {
  const settings = room.stageSettings ?? {};
  return {
    ...commonHead(room),
    settings,
    seats: room.seats.map((s) => {
      const revealRole = settings.showRole !== false && Boolean(s.confirmed);
      return {
        no: s.no,
        nickname: s.nickname,
        avatarUrl: s.avatarUrl,
        alive: s.alive,
        claimed: s.claimed,
        confirmed: s.confirmed,
        role: revealRole ? s.role : null,
        roleLabel: revealRole && s.role ? ROLE_LABEL[s.role] : '',
        idiotFlipped: s.idiotFlipped,
        speaker: room.speech?.order?.[room.speech.index] === s.no,
      };
    }),
    votes: settings.showVote === false ? [] : (room.ballots ?? []).map((b) => ({ seat: b.seat, target: b.target })),
    lastVote: settings.showVote === false ? null : (room.lastVote ?? null),
    speechSeat: room.speech?.order?.[room.speech.index] ?? null,
    speechDeadline: settings.showTimer === false ? null : (room.speech?.deadline ?? null),
  };
}

export function reviewView(room) {
  const ended = room.phase === PHASES.ENDED;
  return {
    id: room.id,
    code: room.code,
    script: room.script,
    scriptLabel: SCRIPTS[room.script].label,
    ended,
    winner: room.winner,
    dayNo: room.dayNo,
    isTournament: room.isTournament,
    seats: room.seats.map((s) => ({
      no: s.no,
      nickname: s.nickname,
      role: ended ? s.role : null,
      roleLabel: ended && s.role ? ROLE_LABEL[s.role] : '',
      classLabel: ended && s.role ? CLASS_LABEL[classOf(s.role)] : '',
      alive: s.alive,
      witchAntidoteUsed: s.witchAntidoteUsed,
      witchPoisonUsed: s.witchPoisonUsed,
    })),
    deaths: room.deaths,
    nightActions: room.nightActions,
    seerChecks: room.seerChecks,
    lastVote: room.lastVote ?? null,
    log: room.log,
  };
}

export function publicView(room) {
  return {
    ...commonHead(room),
    players: room.seats.filter((s) => s.claimed).length,
    seats: room.seats.length,
    hasSeatInvite: false,
  };
}

export function roomSummary(room) {
  return {
    id: room.id,
    code: room.code,
    script: room.script,
    scriptLabel: SCRIPTS[room.script].label,
    phase: room.phase,
    phaseLabel: PHASE_LABEL[room.phase],
    players: room.seats.filter((s) => s.claimed).length,
    seats: room.seats.length,
    isTournament: room.isTournament,
    isTest: room.isTest,
    winner: room.winner,
    timing: { enabled: Boolean(room.timing?.enabled), seconds: clampSeconds(room.timing?.seconds) },
    phaseDeadline: room.phaseDeadline ?? 0,
    createdAt: room.createdAt,
    lastActivityAt: room.lastActivityAt,
  };
}
