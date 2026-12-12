// 内核：领域定义。只描述"规则世界是什么"，不含界面、品牌与部署信息。

export const ROLE = {
  WOLF: 'wolf',
  SEER: 'seer',
  WITCH: 'witch',
  HUNTER: 'hunter',
  GUARD: 'guard',
  IDIOT: 'idiot',
  VILLAGER: 'villager',
};

export const ROLE_LABEL = {
  wolf: '狼人',
  seer: '预言家',
  witch: '女巫',
  hunter: '猎人',
  guard: '守卫',
  idiot: '白痴',
  villager: '村民',
};

// 阵营与身份类别：胜负按"屠边"判定，神全灭或民全灭即狼人胜
export const ROLE_CLASS = {
  wolf: 'wolf',
  seer: 'god',
  witch: 'god',
  hunter: 'god',
  guard: 'god',
  idiot: 'god',
  villager: 'civilian',
};

export const CAMP_LABEL = { wolf: '狼人阵营', good: '好人阵营' };
export const CLASS_LABEL = { wolf: '狼人', god: '神职', civilian: '平民' };

// 局型即配比。12i 为含白痴的 12 人局，其余与线上一致。
export const SCRIPTS = {
  '12': {
    key: '12', label: '12 人局', seats: 12, tag: '标准',
    comp: { wolf: 4, seer: 1, witch: 1, hunter: 1, guard: 1, villager: 4 },
  },
  '8': {
    key: '8', label: '8 人局', seats: 8, tag: '进阶',
    comp: { wolf: 3, seer: 1, witch: 1, hunter: 1, villager: 2 },
  },
  '6': {
    key: '6', label: '6 人局', seats: 6, tag: '新手',
    comp: { wolf: 2, seer: 1, hunter: 1, villager: 2 },
  },
  '12i': {
    key: '12i', label: '12 人局（白痴）', seats: 12, tag: '变体',
    comp: { wolf: 4, seer: 1, witch: 1, hunter: 1, idiot: 1, villager: 4 },
  },
};

export const PHASES = {
  WAITING: 'waiting',
  ROLE_CONFIRM: 'role_confirm',
  NIGHT_GUARD: 'night_guard',
  NIGHT_WOLF: 'night_wolf',
  NIGHT_WITCH: 'night_witch',
  NIGHT_SEER: 'night_seer',
  DAY_ANNOUNCE: 'day_announce',
  LAST_WORDS: 'last_words',
  DAY_SPEECH: 'day_speech',
  DAY_VOTE: 'day_vote',
  HUNTER_SHOT: 'hunter_shot',
  ENDED: 'ended',
};

export const PHASE_LABEL = {
  waiting: '等待开局',
  role_confirm: '确认身份',
  night_guard: '夜晚 · 守卫',
  night_wolf: '夜晚 · 狼人',
  night_witch: '夜晚 · 女巫',
  night_seer: '夜晚 · 预言家',
  day_announce: '白天 · 公布死讯',
  last_words: '遗言',
  day_speech: '白天 · 发言',
  day_vote: '白天 · 投票',
  hunter_shot: '猎人开枪',
  ended: '对局结束',
};

export const PHASE_HINT = {
  waiting: '等人到齐后开局',
  role_confirm: '玩家翻牌确认身份',
  night_guard: '主持人为守卫选择守护对象（可空守）',
  night_wolf: '主持人为狼人选择击杀目标',
  night_witch: '主持人为女巫决定是否用药',
  night_seer: '主持人为预言家选择查验对象',
  day_announce: '主持人公布昨夜死讯',
  last_words: '出局玩家依次留遗言',
  day_speech: '存活玩家依次发言',
  day_vote: '存活玩家投票放逐',
  hunter_shot: '猎人决定开枪目标',
  ended: '对局结束，可查看复盘',
};

export const NIGHT_PHASES = [PHASES.NIGHT_GUARD, PHASES.NIGHT_WOLF, PHASES.NIGHT_WITCH, PHASES.NIGHT_SEER];

// 该局存在哪些角色 -> 决定夜晚阶段是否出现
export function nightPhasesFor(scriptKey) {
  const comp = SCRIPTS[scriptKey]?.comp ?? {};
  return NIGHT_PHASES.filter((p) => {
    if (p === PHASES.NIGHT_GUARD) return Boolean(comp.guard);
    if (p === PHASES.NIGHT_WITCH) return Boolean(comp.witch);
    return true;
  });
}

export const PHASE_ACTOR = {
  night_guard: 'guard',
  night_wolf: 'wolf',
  night_witch: 'witch',
  night_seer: 'seer',
};

export const ROOM_CODE_LENGTH = 4;
export const ONLINE_WINDOW_MS = 60 * 1000;
export const SPEECH_DEFAULT_SECONDS = 120;
export const VOTE = { firstRoundTieToPk: true, pkTieNoElimination: true };

// 可见范围说明，供终端直接展示，避免各端自行解释规则
export const VISIBILITY_NOTE = {
  role: '身份只对本人与主持人可见，贴片仅在主持人开启后显示',
  review: '复盘仅对主持人、本局玩家与后台开放',
};
