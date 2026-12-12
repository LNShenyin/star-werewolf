// 内核：规则引擎。所有判定集中在此，终端与部署不得复制这里的任何一条。

import { PHASES, ROLE, ROLE_CLASS, SCRIPTS } from './domain.mjs';

export function classOf(role) {
  return ROLE_CLASS[role] ?? 'civilian';
}

export function campOf(role) {
  return classOf(role) === 'wolf' ? 'wolf' : 'good';
}

function shuffle(arr, rand = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 按配比发牌：先满足神职与狼，再补村民，最后整体洗牌
export function assignRoles(scriptKey, rand = Math.random) {
  const script = SCRIPTS[scriptKey];
  if (!script) throw new Error('未知局型');
  const deck = [];
  for (const [role, n] of Object.entries(script.comp)) {
    for (let i = 0; i < n; i += 1) deck.push(role);
  }
  if (deck.length !== script.seats) throw new Error('配比与座位数不一致');
  return shuffle(deck, rand);
}

export function livingSeats(room) {
  return room.seats.filter((s) => s.claimed && s.alive);
}

export function aliveCount(room, predicate) {
  return livingSeats(room).filter(predicate).length;
}

export const wolvesAlive = (room) => aliveCount(room, (s) => s.role === ROLE.WOLF);
export const godsAlive = (room) => aliveCount(room, (s) => classOf(s.role) === 'god');
export const civiliansAlive = (room) => aliveCount(room, (s) => classOf(s.role) === 'civilian');
export const goodAlive = (room) => aliveCount(room, (s) => classOf(s.role) !== 'wolf');

// 屠边胜负：狼全灭好人胜；神全灭或民全灭狼人胜
export function checkWinner(room) {
  const wolf = wolvesAlive(room);
  if (wolf === 0) return 'good';
  if (godsAlive(room) === 0) return 'wolf';
  if (civiliansAlive(room) === 0) return 'wolf';
  return null;
}

export function seatOfRole(room, role) {
  return room.seats.find((s) => s.claimed && s.alive && s.role === role) ?? null;
}

// 守卫连续两晚不得守同一人
export function guardRepeatForbidden(room, seatNo) {
  return (room.guardHistory?.at(-1) ?? null) === seatNo;
}

export function canVote(seat) {
  return Boolean(seat.alive && !seat.idiotFlipped);
}

export function canBeVoted(seat) {
  return Boolean(seat.claimed && seat.alive && !seat.idiotFlipped);
}

export function validateNightAction(room, phase, seat, action) {
  const target = action?.target ?? null;

  if (phase === PHASES.NIGHT_GUARD) {
    if (target !== null) {
      const t = room.seats.find((s) => s.no === target);
      if (!t || !t.claimed) throw new Error('目标座位不存在');
      if (!t.alive) throw new Error('目标已出局');
      if (guardRepeatForbidden(room, target)) throw new Error('守卫不能连续两晚守同一人');
    }
    return { target };
  }

  if (phase === PHASES.NIGHT_WOLF) {
    if (target === null) return { target: null }; // 空刀：狼队本夜不出刀
    const t = room.seats.find((s) => s.no === target);
    if (!t || !t.alive || !t.claimed) throw new Error('狼人目标无效');
    if (t.role === ROLE.WOLF) throw new Error('不能对狼队友下刀');
    return { target };
  }

  if (phase === PHASES.NIGHT_WITCH) {
    const save = Boolean(action?.save);
    const poison = action?.poison ?? null;
    if (save && poison !== null) throw new Error('女巫同一晚不能同时使用双药');
    if (save) {
      if (seat.witchAntidoteUsed) throw new Error('解药已用完');
      const victim = room.nightActions?.wolf?.target ?? null;
      if (victim === null) throw new Error('本夜无人被刀，无需使用解药');
      if (victim === seat.no && room.nightNo > 1) throw new Error('女巫仅首夜可自救');
    }
    if (poison !== null) {
      if (seat.witchPoisonUsed) throw new Error('毒药已用完');
      const t = room.seats.find((s) => s.no === poison);
      if (!t || !t.alive || !t.claimed) throw new Error('毒药目标无效');
    }
    return { save, poison };
  }

  if (phase === PHASES.NIGHT_SEER) {
    if (target === null) return { target: null }; // 空验：本夜不查验
    const t = room.seats.find((s) => s.no === target);
    if (!t || !t.claimed) throw new Error('查验目标无效');
    if (!t.alive) throw new Error('目标已出局');
    return { target };
  }

  throw new Error('当前阶段不接受夜间行动');
}

// 夜间结算：守卫只挡狼刀，同守同救仍死，被毒不可救
export function resolveNight(room) {
  const acts = room.nightActions ?? {};
  const guardTarget = acts.guard?.target ?? null;
  const wolfTarget = acts.wolf?.target ?? null;
  const saved = Boolean(acts.witch?.save);
  const poisonTarget = acts.witch?.poison ?? null;
  const deaths = [];

  if (wolfTarget !== null) {
    const guarded = guardTarget === wolfTarget;
    const rescued = saved && !guarded;
    if (!rescued) deaths.push({ seat: wolfTarget, cause: 'wolf' });
  }
  if (poisonTarget !== null) {
    deaths.push({ seat: poisonTarget, cause: 'poison' });
  }
  return deaths;
}

export function tallyVotes(ballots) {
  const counts = new Map();
  for (const b of ballots) {
    if (b.target === null || b.target === undefined) continue;
    counts.set(b.target, (counts.get(b.target) ?? 0) + 1);
  }
  let max = 0;
  for (const v of counts.values()) max = Math.max(max, v);
  const top = [...counts.entries()].filter(([, v]) => v === max && v > 0).map(([k]) => k);
  return { counts, top, tie: top.length > 1, max };
}

export function resolveVote(room, ballots, round) {
  if (ballots.length === 0) return { eliminated: null, needsPk: false, tie: false, top: [] };
  const { top, tie, max } = tallyVotes(ballots);
  if (top.length === 0) return { eliminated: null, needsPk: false, tie: false, top: [] };
  if (!tie) return { eliminated: top[0], needsPk: false, tie: false, top };
  if (round === 1) return { eliminated: null, needsPk: true, tie: true, top };
  return { eliminated: null, needsPk: false, tie: true, top };
}

// 猎人：被狼杀、被放逐、被枪带可开枪；被毒不可；可放弃
export function hunterCanShoot(deaths, hunterSeat) {
  if (!hunterSeat) return false;
  const hit = deaths.find((d) => d.seat === hunterSeat.no);
  if (!hit) return false;
  return hit.cause !== 'poison';
}

export function validateShot(room, target) {
  if (target === null || target === undefined) return { target: null };
  const t = room.seats.find((s) => s.no === target);
  if (!t || !t.alive || !t.claimed) throw new Error('开枪目标无效');
  return { target: Number(target) };
}
