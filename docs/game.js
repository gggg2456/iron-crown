/* 铁与王冠 · 简易中世纪 RTS
   采金、造兵、建塔、守住主堡并摧毁黑鸦主堡。 */
(() => {
'use strict';

const TOUCH_UI = (window.matchMedia && matchMedia('(pointer: coarse)').matches)
  || /[?&]mobile=1/.test(location.search)
  || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const lerp = (a, b, t) => a + (b - a) * t;
const rnd = (a, b) => a + Math.random() * (b - a);

/* ===== 确定性随机：模拟流 / 表现流 分离 =====
   锁步要求「同 seed 同结果」，而渲染帧率会浮动并消耗随机数；
   所以模拟与视觉必须用互不干扰的两条流。这里直接接管 Math.random，
   调用点无需改动：update() 期间走模拟流，其余时间走表现流。 */
function makeRng(seed) {
  let a = seed | 0;
  return {
    next() {
      a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    },
    state() { return a >>> 0; },
    reset(v) { a = v | 0; }
  };
}
let simRng = makeRng(0xC0FFEE);
let visRng = makeRng(0xBEEF11);
let __rngMode = 'vis';
let __rngStream = null;      // 某个指挥官独占的随机流（AI 之间互不抢流）
const __origRandom = Math.random.bind(Math);
Math.random = function () {
  if (__rngStream) return __rngStream.next();
  return __rngMode === 'sim' ? simRng.next() : visRng.next();
};
function seedRngs(seed) {
  const sd = (seed | 0) || 0xC0FFEE;
  simRng = makeRng(sd);
  visRng = makeRng(sd ^ 0x9E3779B9);
  __rngMode = 'vis';
}
function rngState() { return { sim: simRng.state(), vis: visRng.state(), mode: __rngMode }; }

const TILE_W = 64, TILE_H = 32, HW = 32, HH = 16;
const MAP = 56;
const MAP_PX_W = MAP * 2 * HW, MAP_PX_H = MAP * 2 * HH;
const ORIGIN = MAP * HW;
const PLAYER = 'player', ENEMY = 'enemy', ALLY = 'ally', NEUTRAL = 'neutral';

const CAMPAIGN_GOLD = 1200;
// AI 进度表：AI 没有金币经济，只用时间门槛控制发育节奏（三档难度可再分档）
// trainMul 是「训练间隔倍率」：1.0 = 与玩家同速；>1 = 更慢。先保持 1.0，只靠建筑延迟控制节奏。
// superDelay 是「工坊建成后再等多少秒」才允许造超武，而不是从开局算。
// ===== 槽位 + 队伍编号（阶段 1 架构）=====
// 规则：队伍编号相同 = 盟友，不同 = 敌对；不做两两外交。
// 每个槽位：{ owner: 'player'|'ai'|'empty', faction, team }，最多 4 个，可 JSON 序列化。
function defaultSlots(playerFaction) {
  return [
    { owner: 'player', faction: playerFaction || 'rose', team: 1, difficulty: 'knight' },
    { owner: 'ai', faction: 'raven', team: 2, difficulty: 'knight' },
    { owner: 'empty', faction: 'raven', team: null, difficulty: 'knight' },
    { owner: 'empty', faction: 'raven', team: null, difficulty: 'knight' }
  ];
}
function slotTeams() {
  return (S.slots || []).map(x => x.team);
}
function isHostileTeam(a, b) {
  if (a == null || b == null) return false; // 空槽位不参与敌对判定
  return a !== b;
}
function validateSlots(slots) {
  const errors = [];
  const filled = (slots || []).filter(x => x && x.owner !== 'empty');
  if (!filled.some(x => x.owner === 'player')) errors.push('至少需要 1 个玩家槽位');
  const teams = new Set(filled.map(x => x.team));
  if (teams.size < 2) errors.push('至少需要 1 个敌对队伍');
  for (const x of filled) if (!(x.team >= 1 && x.team <= 4)) errors.push('队伍编号必须在 1-4');
  return errors;
}
const SLOT_PRESETS = {
  '1v1': [
    { owner: 'player', faction: 'rose', team: 1, difficulty: 'knight' },
    { owner: 'ai', faction: 'raven', team: 2, difficulty: 'knight' },
    { owner: 'empty', faction: 'raven', team: null, difficulty: 'knight' },
    { owner: 'empty', faction: 'raven', team: null, difficulty: 'knight' }
  ],
  '1v2': [
    { owner: 'player', faction: 'rose', team: 1, difficulty: 'knight' },
    { owner: 'ai', faction: 'raven', team: 2, difficulty: 'knight' },
    { owner: 'ai', faction: 'raven', team: 2, difficulty: 'knight' },
    { owner: 'empty', faction: 'raven', team: null, difficulty: 'knight' }
  ],
  '2v2': [
    { owner: 'player', faction: 'rose', team: 1, difficulty: 'knight' },
    { owner: 'ai', faction: 'raven', team: 2, difficulty: 'knight' },
    { owner: 'ai', faction: 'raven', team: 2, difficulty: 'knight' },
    { owner: 'ai', faction: 'pine', team: 1, difficulty: 'knight' }
  ]
};
function playerTeamOf(slots) {
  const p = (slots || []).find(x => x && x.owner === 'player');
  return p && p.team != null ? p.team : 1;
}
/* Every rule that must hold before a match may start. Empty slots are forced to
   team: null here so no downstream code ever sees a phantom team id. */
function rosterIssues(slots) {
  const list = (slots || []).slice(0, 4);
  for (const x of list) if (x.owner === 'empty') x.team = null;
  const errors = [];
  const filled = list.filter(x => x.owner !== 'empty');
  if (!filled.some(x => x.owner === 'player')) errors.push('至少需要 1 个玩家槽位');
  const teams = new Set(filled.map(x => x.team));
  if (teams.size < 2) errors.push('至少需要 2 个不同队伍编号');
  for (const x of filled) if (!(x.team >= 1 && x.team <= 4)) errors.push('队伍编号必须在 1-4');
  const pt = playerTeamOf(list);
  const hostile = filled.filter(x => x.owner === 'ai' && x.team !== pt).length;
  const allies = filled.filter(x => x.owner === 'ai' && x.team === pt).length;
  if (hostile > 2) errors.push('敌对电脑最多 2 个');
  if (allies > 1) errors.push('己方电脑盟友最多 1 个');
  return errors;
}
function activePreset() {
  for (const name of Object.keys(SLOT_PRESETS)) {
    const want = SLOT_PRESETS[name];
    if (want.every((w, i) => {
      const a = S.slots[i];
      // 仅比较控制方/阵营/队伍：难度是每槽独立设置，不参与预设匹配
      return a && a.owner === w.owner && a.faction === w.faction
        && (w.team === null ? a.team === null : a.team === w.team);
    })) return name;
  }
  return null;
}
function applyPreset(name) {
  const preset = SLOT_PRESETS[name];
  if (!preset) return;
  S.slots = preset.map(x => ({ ...x }));
  renderSlotTable();
  Sound.play('ui');
}
function renderSlotTable() {
  const host = document.getElementById('slot-table');
  if (!host) return;
  if (!S.slots || S.slots.length !== 4) S.slots = defaultSlots(S.faction);
  const pt = playerTeamOf(S.slots);
  host.innerHTML = '<div class="slot-row head"><span class="slot-no">槽位</span><span>控制方</span><span>阵营</span><span>队伍</span><span>AI难度</span></div>';
  S.slots.forEach((slot, i) => {
    const row = document.createElement('div');
    const feel = slot.owner === 'empty' ? 'is-empty' : slot.owner === 'player' ? 'is-player'
      : (slot.team === pt ? 'is-ally' : 'is-enemy');
    row.className = 'slot-row ' + feel;
    const no = document.createElement('span');
    no.className = 'slot-no';
    no.textContent = String(i + 1);
    row.appendChild(no);
    const picker = (entries, value, onPick, disabled) => {
      const sel = document.createElement('select');
      for (const [v, label] of entries) {
        const o = document.createElement('option');
        o.value = String(v);
        o.textContent = label;
        if (String(v) === String(value)) o.selected = true;
        sel.appendChild(o);
      }
      sel.disabled = !!disabled;
      sel.addEventListener('change', () => onPick(sel.value));
      return sel;
    };
    row.appendChild(picker([['player', '玩家'], ['ai', '电脑'], ['empty', '空']], slot.owner, v => {
      slot.owner = v;
      if (v === 'empty') slot.team = null;
      else if (slot.team == null) slot.team = v === 'player' ? 1 : (pt === 1 ? 2 : 1);
      renderSlotTable();
      Sound.play('ui');
    }));
    row.appendChild(picker(Object.keys(FACTIONS).map(k => [k, FACTIONS[k].name]), slot.faction, v => {
      slot.faction = v;
      if (slot.owner === 'player') {
        if (!S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true, faction: v, map: 'random' };
        S.skirmish.faction = v;
        updateCampaignUI();          // 右侧战旗跟随玩家阵营
      }
      renderSlotTable();
      Sound.play('ui');
    }));
    row.appendChild(picker([['1', '1'], ['2', '2'], ['3', '3'], ['4', '4']],
      slot.team == null ? 1 : slot.team, v => {
        slot.team = parseInt(v, 10);
        renderSlotTable();
        Sound.play('ui');
      }, slot.owner === 'empty'));
    // AI 难度：玩家槽禁用；电脑/空槽可选（默认骑士）
    row.appendChild(picker(
      [['squire', '侍从'], ['knight', '骑士'], ['king', '国王']],
      slot.difficulty || 'knight',
      v => { slot.difficulty = v; Sound.play('ui'); },
      slot.owner === 'player'));
    host.appendChild(row);
  });
  const issues = rosterIssues(S.slots);
  const hint = document.getElementById('slot-hint');
  if (hint) {
    hint.textContent = issues.length ? '⚠ ' + issues[0]
      : '至少 1 个玩家、至少 2 个不同队伍编号；空槽位的队伍编号记为 null。';
    hint.classList.toggle('bad', issues.length > 0);
  }
  const preset = activePreset();
  for (const btn of document.querySelectorAll('#sk-presets button')) {
    btn.classList.toggle('active', btn.dataset.preset === preset);
  }
}
/* v2.0.0 AI 性格：默认 classic 完全走原逻辑，只有 ?aipersonality=smart 才启用。 */
const AI_PROFILES = {
  rose: {
    kind: 'push',
    label: '赤蔷薇 · 正面推进',
    waveMul: 1.35, waveEvery: 1.0, requireTowers: 0,
    waveUnits: [['knight', .45], ['swordsman', .35], ['archer', .12], ['lancer', .08]],
    target: 'keep', assaultNeed: 7,
    build: [['barracks', 6], ['workshop', 50], ['fountain', 0], ['barracks', 75], ['tower', 95]],
    trainEvery: 13, trainMax: 22,
    trainUnits: [['knight', .4], ['swordsman', .4], ['archer', .2]]
  },
  pine: {
    kind: 'turtle',
    label: '青杉 · 防守反击',
    waveMul: .7, waveEvery: .6, requireTowers: 2,
    waveUnits: [['archer', .45], ['crossbowman', .3], ['swordsman', .25]],
    target: 'keep', assaultNeed: 10, holdUntilTowers: 2, preferHighland: true,
    build: [['tower', 0], ['barracks', 22], ['tower', 38], ['ballista', 58], ['fountain', 0],
            ['workshop', 115], ['tower', 135]],
    trainEvery: 11, trainMax: 16,
    trainUnits: [['archer', .5], ['crossbowman', .3], ['swordsman', .2]]
  },
  raven: {
    kind: 'harass',
    label: '黑鸦 · 多线骚扰',
    waveMul: .9, waveEvery: .8, requireTowers: 0,
    waveUnits: [['dog', .38], ['lancer', .3], ['shaman', .16], ['assassin', .16]],
    target: 'raid', assaultNeed: 9, raidSquads: 2,
    build: [['barracks', 8], ['workshop', 65], ['tower', 105], ['fountain', 0]],
    trainEvery: 10, trainMax: 18,
    trainUnits: [['dog', .35], ['lancer', .3], ['shaman', .2], ['assassin', .15]],
    raidTargets: ['peasant', 'market', 'mill', 'crate']
  }
};
function pickWeighted(list) {
  let r = Math.random();
  for (const [type, w] of list) { r -= w; if (r <= 0) return type; }
  return list[list.length - 1][0];
}
function smartProfileOf(ai) {
  return (ai && ai.prof) || null;
}
function aiFactionOfSlot(slot) {
  return (slot && slot.faction) || 'raven';
}
const AI_PACE = { barracksAt: 10, workshopAt: 90, superDelay: 90, trainMul: 1.0 };
// 农民征召：临时民兵（不花金币，征召期不产金，20 秒后自动复原，最多同时 3 个）
const MILITIA = { dmg: 8, hp: 100, range: 1.2, time: 20, max: 3 };
/* ===== 1. DATA TABLES ===== */
const DIFFS = {
  squire: { first: 80, every: 65, base: 2, grow: 1.0, train: 19, max: 14 },   // 新手：首波 +10s
  knight: { first: 55, every: 50, base: 3, grow: 1.3, train: 16, max: 18 },
  king:   { first: 45, every: 40, base: 4, grow: 1.6, train: 13, max: 22 }
};

const TECH_BUILDINGS = {
  oilWell:    { name: '废弃油井',   icon: 'coin',       w: 2, d: 2, h: 30, hp: 800,  desc: '占领后每 10 秒提供 100 金币。' },
  hospital:   { name: '战地医院',   icon: 'crest',      w: 2, d: 2, h: 34, hp: 900,  desc: '占领后每 2 秒治疗周围 6 格内的己方步兵。' },
  smithy:     { name: '古代铁匠铺', icon: 'workshop',   w: 2, d: 2, h: 30, hp: 1000, desc: '占领后全军近战 +10% 伤害，受到的伤害 −10%。', guarded: true },
  watchTower: { name: '瞭望高塔',   icon: 'watchtower', w: 1, d: 1, h: 46, hp: 700,  desc: '占领后获得周围 14 格永久真实视野。' }
};

const B = {
  griffinTower: {
    name: '狮鹫塔', w: 2, d: 2, h: 40, hp: 850, cost: 260, pop: 2,
    produces: ['scoutBalloon', 'griffinKnight', 'bomber'],
    desc: '训练空军：侦察飞艇、狮鹫骑士、热气球轰炸机。'
  },
  aaBallista: {
    name: '防空弩炮', w: 2, d: 2, h: 30, hp: 620, cost: 180, pop: 1,
    attack: { dmg: 40, range: 9, cd: 1.1 }, antiAirOnly: true,
    desc: '只能攻击空军。'
  },
  dock: {
    name: '码头', w: 3, d: 3, h: 26, hp: 900, cost: 220, pop: 2,
    produces: ['transport', 'ballistaShip', 'ramShip'],
    desc: '必须建在海岸线。生产运兵船、弩炮战舰与冲角快船，提供 2 点人口。'
  },
  keep: {
    faithProd: 2,
    name: '赤蔷薇主堡', enemyName: '黑鸦主堡', w: 3, d: 3, hp: 2600, h: 126,
    attack: { range: 6.4, dmg: 9, cd: 1.45 }, dropoff: true, produces: ['peasant'],
    desc: '王国的心脏。自动向附近敌人射箭，也是农民存放金币的地方。'
  },
  house: {
    name: '农舍', enemyName: '黑鸦农舍', w: 2, d: 2, hp: 480, h: 58, pop: 6, garrison: 4,
    cost: 80, desc: '增加 6 点人口上限。可驻守 4 名步兵，驻军中的弓手会从窗口射击。'
  },
  barracks: {
    faithCost: 2,
    name: '兵营', enemyName: '黑鸦兵营', w: 2, d: 2, hp: 820, h: 80,
    cost: 120, produces: ['spearman', 'swordsman', 'crossbowman', 'archer', 'knight', 'halberdier', 'priest'],
    desc: '训练长矛兵、剑士、重弩手、长弓手、骑士、戟兵与祭司。每多一座兵营，训练速度额外 +50%（可叠加）。'
  },
  tower: {
    antiAir: true,
    faithCost: 2,
    name: '箭塔', enemyName: '黑鸦箭塔', w: 2, d: 2, hp: 620, h: 108,
    cost: 100, attack: { range: 6.8, dmg: 11, cd: 1.15 },
    desc: '自动射击射程内的敌人。建在矿脉或主堡前方，能拖住一整波攻势。'
  },
  watchtower: {
    name: '瞭望塔', enemyName: '黑鸦瞭望塔', w: 2, d: 2, hp: 540, h: 100, icon: 'tower',
    cost: 300, radar: true,
    desc: 'T2 雷达建筑。提供全场雷达视野，移除战争迷雾，并显示敌方建筑与部队。'
  },
  wall: {
    name: '城墙', enemyName: '黑鸦城墙', w: 1, d: 1, hp: 420, h: 40,
    cost: 30, desc: '便宜的石头墙段，可阻挡并拖延敌军，为箭塔争取射击时间。'
  },
  fountain: {
    faithProd: 4,
    name: '圣泉', enemyName: '圣泉', w: 2, d: 2, hp: 440, h: 56, icon: 'store',
    cost: 110, heal: { range: 4.3, amount: 4, cd: .8 },
    desc: '持续治疗周围的友军。放置在主堡或箭塔后方，让防线更持久。'
  },
  armory: {
    name: '军械库', enemyName: '黑鸦军械库', w: 2, d: 2, hp: 560, h: 64, icon: 'store',
    cost: 160, pop: 8,
    desc: '增加 8 点人口上限，并让全军训练速度额外 +15%。'
  },
  workshop: {
    faithCost: 3,
    name: '车厂', enemyName: '黑鸦车厂', w: 3, d: 3, hp: 900, h: 78, icon: 'workshop',
    cost: 220, produces: ['ram', 'catapult', 'scorpion'],
    desc: '制造中世纪攻城车辆：冲车、投石车与弩车。车辆缓慢，但能撕开城墙与密集阵型。'
  },
  market: {
    name: '市场', enemyName: '黑鸦市集', w: 2, d: 2, hp: 620, h: 64, icon: 'store',
    cost: 160, income: { amount: 7, cd: 6 },
    desc: '每 6 秒带来 7 金币的贸易收入。越早建造，后期经济越稳。'
  },
  cathedral: {
    faithProd: 8,
    name: '大教堂', enemyName: '黑鸦大教堂', w: 3, d: 3, hp: 1100, h: 118, icon: 'castle',
    cost: 320, pop: 10, bless: { amount: 6, cd: 6 }, garrison: 6,
    desc: '主要建筑。增加 10 点人口上限，每 6 秒为全场友军恢复 6 点生命。可驻守 6 名步兵，弓手会从塔楼射击。'
  },
  ballista: {
    faithCost: 3,
    name: '弩炮塔', enemyName: '黑鸦弩炮塔', w: 2, d: 2, hp: 700, h: 104, icon: 'catapult',
    cost: 180, attack: { range: 9.2, dmg: 34, cd: 2.2 },
    desc: '射程极远的重型弩炮，专门撕开重甲单位与攻城部队。'
  },
  mill: {
    name: '磨坊', enemyName: '黑鸦磨坊', w: 2, d: 2, hp: 500, h: 72, icon: 'house',
    cost: 90, pop: 4, income: { amount: 4, cd: 7 },
    desc: 'T1 经济建筑。增加 4 点人口，并每 7 秒带来 4 金币收入。'
  },
  forge: {
    name: '铁匠铺', enemyName: '黑鸦铁匠铺', w: 2, d: 2, hp: 680, h: 68, icon: 'workshop',
    cost: 180, pop: 4,
    desc: 'T2 后勤建筑。增加 4 点人口，并提高车厂与兵营的训练效率。'
  },
  sunAltar: {
    faithCost: 5,
    name: '天火祭坛', enemyName: '黑鸦天火祭坛', w: 2, d: 2, hp: 880, h: 112, icon: 'catapult',
    cost: 360, superBuilding: 'fire',
    desc: 'T3 超武建筑。建成后才能选择并建造「天火圣裁」。'
  },
  stormSpire: {
    faithCost: 5,
    name: '雷霆尖塔', enemyName: '黑鸦雷霆尖塔', w: 2, d: 2, hp: 820, h: 116, icon: 'tower',
    cost: 340, superBuilding: 'storm',
    desc: 'T3 超武建筑。建成后才能选择「雷霆审判」。'
  },
  plagueWell: {
    faithCost: 5,
    name: '瘟疫之井', enemyName: '黑鸦瘟疫之井', w: 2, d: 2, hp: 760, h: 86, icon: 'store',
    cost: 320, superBuilding: 'plague',
    desc: 'T3 超武建筑。建成后才能选择「瘟疫之息」。'
  },
  drumTower: {
    name: '战鼓台', enemyName: '黑鸦战鼓台', w: 2, d: 2, hp: 700, h: 88, icon: 'flag',
    cost: 260, mini: true, miniRadius: 5.5, miniCd: 45,
    desc: '小超武建筑：每 45 秒可敲响战鼓，范围内友军 +30% 移速 / +20% 伤害，敌军 −30% 移速 / −20% 伤害，持续 12 秒。'
  }
};

const U = {
  peasant: {
    name: '农民', enemyName: '黑鸦农奴', hp: 60, speed: 2.45, dmg: 3, range: .9,
    cd: 1.3, aggro: 0, pop: 1, cost: 50, time: 3, h: 22, producer: 'keep', icon: 'peasant',
    role: '经济单位', desc: '采集金矿并运回主堡。左键点击金矿即可指派，自动往返。'
  },
  swordsman: {
    name: '剑士', enemyName: '黑鸦剑士', hp: 125, speed: 1.9, dmg: 12, range: 1.05,
    cd: 1.0, aggro: 5.5, pop: 1, cost: 80, time: 5, h: 27, producer: 'barracks', icon: 'sword',
    role: '近战步兵', desc: '能扛能打的剑盾步兵，适合顶在阵线最前方。'
  },
  archer: {
    antiAir: true,
    name: '长弓手', enemyName: '黑鸦长弓手', hp: 78, speed: 2.0, dmg: 8, range: 5.6,
    cd: 1.3, aggro: 6.2, pop: 1, cost: 70, time: 5, h: 25, producer: 'barracks', icon: 'archer',
    role: '远程步兵', desc: '射程很远但怕近身。让剑士挡在前面，弓手在后方输出。'
  },
  knight: {
    name: '骑士', enemyName: '黑鸦骑士', hp: 230, speed: 2.8, dmg: 20, range: 1.15,
    cd: 1.1, aggro: 6, pop: 2, cost: 150, time: 8, h: 36, producer: 'barracks', icon: 'knight',
    role: '重装骑兵', desc: '昂贵但强壮的骑兵，冲锋时能迅速撕开敌方弓手。'
  },
  hero: {
    name: '狮心英雄', enemyName: '黑鸦冠军', hp: 820, speed: 2.65, dmg: 44, range: 1.25,
    cd: 1.05, aggro: 7.2, pop: 3, cost: 280, time: 18, h: 46, producer: 'keep', icon: 'hero',
    req: 'cathedral',
    role: '英雄单位（唯一）',
    desc: '需要先建成大教堂（T3）才能受封。全场只能拥有一名；普攻每 8 秒触发「裂地斩」，脱战 5 秒后持续自愈。'
  },
  spearman: {
    name: '长矛兵', enemyName: '黑鸦长矛兵', hp: 140, speed: 1.85, dmg: 14, range: 1.3,
    cd: 1.15, aggro: 5.5, pop: 1, cost: 75, time: 5, h: 28, producer: 'barracks', icon: 'sword',
    role: '反骑步兵', desc: '长矛对骑兵造成 1.6 倍伤害，是阻挡黑鸦骑士冲锋的中坚。'
  },
  crossbowman: {
    antiAir: true,
    name: '重弩手', enemyName: '黑鸦重弩手', hp: 90, speed: 1.8, dmg: 18, range: 5.0,
    cd: 2.0, aggro: 6, pop: 1, cost: 85, time: 6, h: 26, producer: 'barracks', icon: 'archer',
    role: '重弩步兵', desc: '射速较慢但单发威力高，对建筑额外造成 15% 伤害。'
  },
  halberdier: {
    name: '长戟兵', enemyName: '黑鸦长戟兵', hp: 210, speed: 1.7, dmg: 28, range: 1.45,
    cd: 1.25, aggro: 6, pop: 2, cost: 130, time: 9, h: 32, producer: 'barracks', icon: 'sword',
    role: '重装戟兵', desc: '身披重甲的精锐步兵。对骑兵与建筑造成 1.4 倍伤害。'
  },
  priest: {
    name: '战地祭司', enemyName: '黑鸦祭司', hp: 100, speed: 2.1, dmg: 8, range: 4.8,
    cd: 1.6, aggro: 5.5, pop: 2, cost: 140, time: 9, h: 28, producer: 'barracks', icon: 'scroll',
    role: '战地祭司', desc: '发射圣光弹，并持续治疗周围的友军。英雄最好的搭档。'
  },
  ram: {
    name: '冲车', enemyName: '黑鸦冲车', hp: 480, speed: 1.05, dmg: 55, range: 1.4,
    cd: 2.4, aggro: 6, pop: 3, cost: 180, time: 12, h: 44, producer: 'workshop', icon: 'catapult',
    role: '攻城车', desc: '笨重的木制冲车，对建筑造成 2.6 倍伤害，但几乎追不上步兵。'
  },
  catapult: {
    name: '投石车', enemyName: '黑鸦投石车', hp: 240, speed: .95, dmg: 46, range: 7.5,
    cd: 4.0, aggro: 7, pop: 3, cost: 240, time: 15, h: 42, producer: 'workshop', icon: 'catapult',
    role: '攻城器械', desc: '抛射巨石，落点周围敌军受到 55% 溅射伤害；对建筑伤害更高。'
  },
  scorpion: {
    name: '弩车', enemyName: '黑鸦弩车', hp: 210, speed: 1.3, dmg: 32, range: 6.6,
    cd: 2.3, aggro: 6.5, pop: 2, cost: 190, time: 11, h: 36, producer: 'workshop', icon: 'archer',
    role: '弩车', desc: '装在木车上的重型弩，射程远、单发高，适合掩护冲车推进。'
  },
  transport: {
    name: '运兵船', hp: 700, speed: 1.2, dmg: 0, range: .9, cd: 1.5, aggro: 0,
    pop: 0, cost: 180, time: 10, h: 34, producer: 'dock', naval: true, cargoCap: 5,
    role: '运输船', desc: '可装载最多 5 名步兵，开到浅水或岸边卸载。被击沉时乘员全部阵亡。'
  },
  ballistaShip: {
    name: '弩炮战舰', hp: 420, speed: 1.4, dmg: 30, range: 12, cd: 2.2, aggro: 10,
    pop: 0, cost: 240, time: 12, h: 36, producer: 'dock', naval: true,
    role: '远程战舰', desc: '射程极远，可轰击岸边目标；无法攻击内陆。'
  },
  ramShip: {
    name: '冲角快船', hp: 300, speed: 3.2, dmg: 45, range: .95, cd: 1.2, aggro: 8,
    pop: 0, cost: 150, time: 8, h: 26, producer: 'dock', naval: true,
    role: '突击快船', desc: '速度极快，专用于撞击敌方运兵船与战舰。'
  },
  scoutBalloon: {
    name: '侦察飞艇', hp: 120, speed: 3.6, dmg: 0, range: .9, cd: 1, aggro: 0,
    pop: 0, cost: 90, time: 6, h: 30, producer: 'griffinTower', air: true, vision: 16,
    role: '侦察', desc: '无攻击力，视野极大。'
  },
  griffinKnight: {
    name: '狮鹫骑士', hp: 220, speed: 2.8, dmg: 26, range: 1.1, cd: 1.2, aggro: 8,
    pop: 2, cost: 170, time: 10, h: 38, producer: 'griffinTower', air: true,
    role: '空中近战', desc: '扑杀地面单位，但怕防空。'
  },
  bomber: {
    name: '热气球轰炸机', hp: 320, speed: .9, dmg: 45, range: 4.5, cd: 3.2, aggro: 7,
    pop: 3, cost: 240, time: 14, h: 44, producer: 'griffinTower', air: true,
    aoe: 2.2, groundOnly: true,
    role: '轰炸', desc: '投弹造成范围伤害。'
  },
  seaMonster: {
    name: '深渊巨型海怪', hp: 15000, speed: .55, dmg: 60, range: 3, cd: 1.6, aggro: 12,
    pop: 0, cost: 0, time: 1, h: 60, producer: null, naval: true, boss: true,
    noArmor: true, role: '海怪', desc: '缠绕船只吸取生命，触手横扫水面单位；无法攻击飞行单位。'
  },
  seaSpawn: {
    name: '幼体海怪', hp: 2000, speed: 1.1, dmg: 25, range: 1.2, cd: 1.4, aggro: 9,
    pop: 0, cost: 0, time: 1, h: 34, producer: null, naval: true, bossMinion: true,
    role: '海怪幼体', desc: '由深海巨兽召唤。'
  },
  dragonKing: {
    name: '黑鸦之王', hp: 12000, speed: 1.15, dmg: 70, range: 2.6, cd: 1.5, aggro: 10,
    pop: 0, cost: 0, time: 1, h: 52, producer: null, boss: true,
    role: '终局 Boss', desc: '血量降至 30% 时骑乘巨龙升空，进入飞行阶段。'
  },
  baseVehicle: {
    name: '基地车', enemyName: '黑鸦基地车', hp: 420, speed: 1.35, dmg: 0, range: .9,
    cd: 1.5, aggro: 0, pop: 0, cost: 300, time: 12, h: 44, producer: 'workshop', icon: 'workshop',
    role: '移动基地', deployable: true,
    desc: '无武装的移动基地。开到空地后部署，可展开成一座新的赤蔷薇主堡，重新获得存兵、采金与建造能力。'
  },
  assassin: {
    name: '黑鸦刺客', enemyName: '黑鸦刺客', hp: 90, speed: 3.55, dmg: 16, range: .95,
    cd: .72, aggro: 7, pop: 1, cost: 0, time: 1, h: 25, producer: 'barracks', icon: 'sword',
    role: '疾袭单位', desc: '披着黑兜帽的快速刺客，会从侧翼扑向落单的部队。'
  },
  shaman: {
    name: '黑鸦巫师', enemyName: '黑鸦巫师', hp: 115, speed: 1.9, dmg: 12, range: 5.2,
    cd: 1.5, aggro: 6, pop: 1, cost: 0, time: 1, h: 28, producer: 'barracks', icon: 'scroll',
    role: '施法单位', desc: '投掷腐蚀魔弹，并持续治疗周围的黑鸦部队。'
  },
  dog: {
    name: '猎犬', enemyName: '黑鸦猎犬', hp: 45, speed: 3.5, dmg: 4, range: .9,
    cd: 1.2, aggro: 0, pop: 0, cost: 25, time: 2, h: 16, producer: 'barracks', icon: 'peasant',
    role: '侦察单位', desc: '跑得最快、视野最远（10 格），不主动交战。便宜，用来探路和开视野。'
  },
  lancer: {
    name: '枪骑兵', enemyName: '黑鸦枪骑兵', hp: 190, speed: 3.0, dmg: 18, range: 1.2,
    cd: 1.05, aggro: 6.2, pop: 2, cost: 120, time: 7, h: 34, producer: 'barracks', icon: 'knight',
    role: '轻装骑兵', desc: '比重装骑士便宜，冲锋快，专门追杀弓手与农民。'
  },
  fanatic: {
    name: '狂信徒', enemyName: '黑鸦狂信徒', hp: 50, speed: 2.2, dmg: 0, range: 1,
    cd: 1, aggro: 6, pop: 1, cost: 40, time: 8, h: 24, producer: 'barracks', icon: 'shield',
    factionOnly: 'raven',
    role: '自爆单位', desc: '抱着火药桶冲向敌群，进入 1 格后 0.5 秒引爆：对单位 60、对建筑 30（减半）。引线期间被击杀则不会爆炸；只有下达攻击移动（Q/右键敌人）时才会主动索敌自爆。'
  },
  spy: {
    name: '密探', enemyName: '黑鸦密探', hp: 60, speed: 2.0, dmg: 0, range: 1,
    cd: 1, aggro: 4, pop: 1, cost: 100, time: 12, h: 24, producer: 'barracks', icon: 'scroll',
    role: '渗透单位', desc: '走到敌方建筑 2 格内右键潜入：偷取金币后自身消失。建筑 2 格内有敌方士兵或箭塔则会被识破并当场死亡。'
  },
  javelineer: {
    name: '掷矛手', enemyName: '黑鸦掷矛手', hp: 70, speed: 2.2, dmg: 9, range: 3.6,
    cd: 1.5, aggro: 5.5, pop: 1, cost: 55, time: 3, h: 24, producer: 'barracks', icon: 'archer',
    role: '廉价远程', desc: '射程短、伤害低，但开局面便宜好用，适合前期骚扰。'
  }
};

// 战斗加成表：数值全部集中在这里，逻辑只读字段，不写死兵种类型判断。
// ===== 阵营系数（FACTION_MODS） =====
// 数值规则（写死，不要再改）：
//   最终值 = 基础兵种表 × UNIT_BONUS（兵种特性） × FACTION_MODS（阵营系数）
//   · 同类百分比相乘：长戟反骑 1.4 × 青杉伤害 1.1 = 1.54（不是 1.5）
//   · 固定值（如射程 +1）在乘法链之后相加
//   · 未写的字段按 1.0（固定值按 0）处理
// 只在遭遇战生效；战役固定赤蔷薇、不吃阵营系数。
const FACTION_MODS = {
  rose:  {
    meleeHpMul: 1.10, meleeDmgMul: 1.05,
    gatherMul: 1.05
  },
  pine:  {
    rangedRangeAdd: 1, dmgMul: 1.10,
    towerHpMul: 1.20, buildSpeedMul: 1.10,
    speedMul: 0.95, cavalrySpeedMul: 0.90
  },
  raven: {
    meleeHpMul: 0.90, speedMul: 1.15, cavalrySpeedMul: 1.20,
    trainSpeedMul: 1.10, gatherMul: 0.90,
    typeCost: { javelineer: 0.80 }
  }
};
function factionMods() {
  return (S.run === 'skirmish' && S.faction && FACTION_MODS[S.faction]) ? FACTION_MODS[S.faction] : {};
}
function modVal(key, def) {
  const v = factionMods()[key];
  return typeof v === 'number' ? v : (def === undefined ? 1 : def);
}
// 近战加成只覆盖正面战线（剑士/骑士）；长矛、长戟、英雄不吃，反骑线保持原样。
const FRONTLINE_TYPES = new Set(['swordsman', 'knight']);
function isMeleeType(type) { return U[type] ? U[type].range <= 2 : false; }
function unitHpFactionMul(type) {
  return modVal('hpMul') * (FRONTLINE_TYPES.has(type) ? modVal('meleeHpMul') : 1);
}
function unitDmgFactionMul(type) {
  return modVal('dmgMul') * (FRONTLINE_TYPES.has(type) ? modVal('meleeDmgMul') : 1);
}
function unitSpeedFactionMul(type) {
  return modVal('speedMul') * (CAVALRY_TYPES.has(type) ? modVal('cavalrySpeedMul') : 1);
}
function unitRangeFactionAdd(type) {
  // 射程加值只作用于单位，不作用于箭塔/城墙等建筑（建筑射程仍读 B[type].attack.range）。
  return isMeleeType(type) ? 0 : modVal('rangedRangeAdd', 0);
}
function unitCostFaction(type) {
  const base = U[type] ? U[type].cost : (B[type] ? B[type].cost : 0);
  const per = (factionMods().typeCost || {})[type] || 1;
  return Math.round(base * modVal('costMul') * per);
}
function buildingCostFaction(type) {
  return Math.round((B[type] ? B[type].cost : 0) * modVal('buildCostMul'));
}
function superKeyOfBuilding(type) {
  return Object.keys(SUPERS).find(k => SUPERS[k].building === type) || null;
}
function armSuperForBuilding(type) {
  const key = superKeyOfBuilding(type);
  if (!key) return null;
  const sup = SUPERS[key];
  // 只装备本阵营的超武（阵营已锁死唯一超武，不再要求额外点一次科技卡）
  const mine = factionOf().super;
  if (mine && mine !== key) return sup;
  if (!S.superKey) {
    S.superKey = key;
    S.superCd = 0;
    const techKey = 'super_' + key;
    if (TECH[techKey]) S.tech[techKey] = true;
  }
  updateSuperUI();
  return sup;
}
function superHintOnce(type) {
  const sup = armSuperForBuilding(type);
  if (!sup) return;
  if (S.superHinted) return;
  S.superHinted = true;
  toast('超级武器已装备：点击右下角面板，再点地图目标位置释放（Esc / 右键取消）', '', sup.icon);
  Sound.play('horn');
}
function buildSecondsFaction(type) {
  return (BUILD_TIME[type] || 4) / modVal('buildSpeedMul');
}
function trainSecondsFaction(type) {
  return (U[type] ? U[type].time : 1) / modVal('trainSpeedMul');
}
function gatherFactionMul() { return modVal('gatherMul'); }

const UNIT_BONUS = {
  crossbowman: { vsBuilding: 1.15 },
  catapult:    { vsBuilding: 1.8 },
  scorpion:    { vsUnit: 1.2 },
  spearman:    { vsCavalry: 1.6 },
  halberdier:  { vsCavalry: 1.4, vsBuilding: 1.4 },
  ram:         { vsBuilding: 2.6 },
  knight:      { vsBuilding: 1.25 }
};
const CAVALRY_TYPES = new Set(['knight', 'lancer']);
const TABS = {
  build: ['house', 'barracks', 'market', 'mill', 'armory', 'workshop', 'forge', 'cathedral', 'sunAltar', 'stormSpire', 'plagueWell', 'drumTower'],
  units: ['peasant', 'spearman', 'swordsman', 'crossbowman', 'archer', 'knight', 'hero', 'halberdier', 'priest', 'dog', 'lancer', 'javelineer', 'fanatic', 'spy'],
  siege: ['ram', 'catapult', 'scorpion', 'baseVehicle', 'super_entry'],
  defense: ['tower', 'watchtower', 'wall', 'fountain', 'ballista', 'super_fire', 'super_storm', 'super_plague'],
  tech: ['logistics', 'drill', 'steel', 'plate', 'royal', 'strategy_banner', 'strategy_march', 'strategy_siege']
};
const BUILD_TIER = {
  house: 1, barracks: 1, tower: 1, wall: 1, fountain: 1, market: 1, mill: 1,
  armory: 2, workshop: 2, ballista: 2, forge: 2, watchtower: 2,
  cathedral: 3, sunAltar: 3, stormSpire: 3, plagueWell: 3, drumTower: 2
};
const TIER_REQ = { 2: 'barracks', 3: 'workshop' };
const SUPERS = {
  fire: {
    name: '天火圣裁', icon: 'catapult', cost: 900, tier: 'T3', cd: 90, building: 'sunAltar',
    radius: 4.6, unitDmg: 180, buildDmg: 420, color: '#ffcf72',
    desc: '在指定区域降下天火，对范围内敌军和建筑造成巨额伤害。'
  },
  storm: {
    name: '雷霆审判', icon: 'scroll', cost: 800, tier: 'T3', cd: 75, building: 'stormSpire',
    radius: 3.8, unitDmg: 260, buildDmg: 300, color: '#9fd8ff',
    desc: '召来雷霆轰击一小片区域，命中单位会被短暂麻痹。'
  },
  plague: {
    name: '瘟疫之息', icon: 'shield', cost: 700, tier: 'T3', cd: 60, building: 'plagueWell',
    radius: 6.4, unitDmg: 110, buildDmg: 240, color: '#b7d98a',
    desc: '释放大范围毒雾，伤害较弱，但会让敌军大幅减速。'
  }
};
// 遭遇战三阵营：每个阵营只拥有一种超级武器。
const FACTIONS = {
  rose:  { name: '赤蔷薇', super: 'fire',   tag: '王座正统' },
  pine:  { name: '青杉',   super: 'storm',  tag: '山林盟约' },
  raven: { name: '黑鸦',   super: 'plague', tag: '铁鸦军团' }
};
function factionOf() { return FACTIONS[S.faction] || FACTIONS.rose; }
function factionSuperOf(key) {
  if (TECH[key] && TECH[key].isSuper) return TECH[key].superKey;
  const found = Object.keys(SUPERS).find(k => SUPERS[k].building === key);
  return found || null;
}
function factionSuperMatch(key) {
  return factionSuperOf(key) === factionOf().super;
}
const TECH = {
  logistics: { tier: 'T1', name: '后勤学', cost: 240, icon: 'coin', building: 'mill', desc: '农民每次运回的金币 +20%。需要先建造「磨坊」。', req: null },
  drill: { tier: 'T1', name: '征兵令', cost: 280, icon: 'flag', building: 'barracks', desc: '全军训练速度 +15%。需要先建造「兵营」。', req: null },
  steel: { tier: 'T2', name: '精钢锻造', cost: 420, icon: 'sword', building: 'forge', desc: '全军伤害 +15%。需要先建造「锻造坊」。', req: null },
  plate: { tier: 'T2', name: '板甲工坊', cost: 460, icon: 'shield', building: 'armory', desc: '全军生命上限 +20%，并立即补满新增生命。需要先建造「军械库」。', req: null },
  royal: { tier: 'T3', name: '皇家卫队', cost: 680, icon: 'hero', building: 'cathedral', desc: '骑士与英雄伤害 +25%、生命 +20%。需要先建造「大教堂」。', req: 'steel' },
  strategy_banner: { tier: 'T2', name: '军旗号令', cost: 500, icon: 'flag', building: 'barracks', desc: '策略：全军伤害 +10%，移动速度 +8%。需要先建造「兵营」。', req: null },
  strategy_march: { tier: 'T1', name: '急行军', cost: 420, icon: 'scroll', building: 'market', desc: '策略：全军移动速度再 +12%。需要先建造「市集」。', req: null },
  strategy_siege: { tier: 'T2', name: '攻城工程学', cost: 580, icon: 'catapult', building: 'workshop', desc: '策略：攻城车伤害 +25%，车厂训练速度 +20%。需要先建造「工程作坊」。', req: null },
  super_fire: { tier: 'T3', name: '天火圣裁', cost: SUPERS.fire.cost, icon: SUPERS.fire.icon, desc: SUPERS.fire.desc + ' 需要先建成「天火祭坛」。', req: null, isSuper: true, superKey: 'fire', superBuilding: SUPERS.fire.building, building: SUPERS.fire.building },
  super_storm: { tier: 'T3', name: '雷霆审判', cost: SUPERS.storm.cost, icon: SUPERS.storm.icon, desc: SUPERS.storm.desc + ' 需要先建成「雷霆尖塔」。', req: null, isSuper: true, superKey: 'storm', superBuilding: SUPERS.storm.building, building: SUPERS.storm.building },
  super_plague: { tier: 'T3', name: '瘟疫之息', cost: SUPERS.plague.cost, icon: SUPERS.plague.icon, desc: SUPERS.plague.desc + ' 需要先建成「瘟疫之井」。', req: null, isSuper: true, superKey: 'plague', superBuilding: SUPERS.plague.building, building: SUPERS.plague.building }
};
const GARRISON_TYPES = new Set(['peasant', 'spearman', 'swordsman', 'crossbowman', 'archer', 'halberdier', 'priest']);
const RANKS = ['', '新兵', '老兵', '精锐'];
const BUILD_TIME = {
  keep: 10, house: 3.5, barracks: 5, workshop: 8, market: 5, cathedral: 12,
  armory: 6, tower: 4, wall: 1.5, fountain: 5, ballista: 6, watchtower: 6.5,
  mill: 4, forge: 7, sunAltar: 16, stormSpire: 14, plagueWell: 15, drumTower: 8
};
const BUILD_RADIUS = 9.5;
const VISION_U = {
  peasant: 6, spearman: 6.5, swordsman: 6.5, crossbowman: 7.5, archer: 8,
  knight: 8.5, hero: 9.5, halberdier: 6.5, priest: 7, ram: 7,
  catapult: 8.5, scorpion: 7.5, baseVehicle: 7.5, assassin: 7, shaman: 7,
  dog: 10, lancer: 8.5, javelineer: 6.5
};
const VISION_B = {
  keep: 12, house: 7, barracks: 8, workshop: 8, market: 8, cathedral: 11,
  armory: 7, fountain: 6, tower: 10, wall: 2, ballista: 10, watchtower: 16,
  mill: 7, forge: 8, sunAltar: 9, stormSpire: 10, plagueWell: 9, drumTower: 9
};

const BASE_UNLOCKED = ['house', 'barracks', 'workshop', 'market', 'cathedral', 'tower', 'wall', 'fountain', 'peasant', 'spearman', 'swordsman', 'crossbowman', 'archer', 'knight', 'hero', 'ram', 'catapult', 'scorpion', 'baseVehicle', 'mill', 'forge', 'sunAltar', 'stormSpire', 'plagueWell', 'watchtower', 'drumTower', 'dog', 'lancer', 'javelineer', 'fanatic', 'spy'];
const LEVELS = [
  // ===== 第一幕：王国之泪（纯陆战） =====
  { act: 1, name: '边境的余烬', trait: '掠夺成性', brief: '用步兵守住营地，打退第一波黑鸦掠夺者。',
    desc: '黑鸦掠夺者成群结队，但甲胄单薄。第一波攻势来得稍晚。',
    firstAdd: 15, everyAdd: 15, extra: 0, trainMul: 1.15,
    mods: { hp: 1, dmg: 1, speed: 1 }, reward: 'halberdier', rewardName: '长戟兵', map: 'border' },
  { act: 1, name: '铁鸦重甲', trait: '重甲', brief: '造出车厂，用攻城器械撕开重甲。',
    desc: '黑鸦铁卫换上厚甲，生命 +35%、伤害 +5%，但行进迟缓。',
    firstAdd: 10, everyAdd: 8, extra: 1, trainMul: 1.05,
    mods: { hp: 1.35, dmg: 1.05, speed: .9 }, reward: 'priest', rewardName: '战地祭司', map: 'highland' },
  { act: 1, name: '群鸦奔袭', trait: '疾行', brief: '守住高地与沼泽两条战线。',
    desc: '敌军移速 +25%，出兵间隔更短，波次规模增加。',
    firstAdd: 0, everyAdd: 0, extra: 2, trainMul: .78,
    mods: { hp: 1.08, dmg: 1, speed: 1.25 }, reward: 'armory', rewardName: '军械库', map: 'marsh' },
  { act: 1, name: '瘟疫投石', trait: '淬毒', brief: '抢下中立医院与铁匠铺，扛住毒雾。',
    desc: '黑鸦攻城队淬毒箭矢，伤害 +30%，生命 +20%。',
    firstAdd: -5, everyAdd: -5, extra: 3, trainMul: .9,
    mods: { hp: 1.2, dmg: 1.3, speed: 1 }, reward: 'ballista', rewardName: '弩炮塔', map: 'ash' },
  // ===== 第二幕：怒海狂涛（海军） =====
  { act: 2, name: '跨海远征', trait: '远洋舰队', brief: '建码头，造运兵船，把部队送到对岸。',
    desc: '全图皆为海岛，唯有码头能带你渡过这片海。',
    firstAdd: 0, everyAdd: 6, extra: 2, trainMul: 1.0,
    mods: { hp: 1.15, dmg: 1.1, speed: 1 }, reward: null, rewardName: '', map: 'ocean' },
  { act: 2, name: '夺岛战役', trait: '制海权', brief: '夺取制海权：冲角船撞沉敌舰，弩炮舰轰岸。',
    desc: '黑鸦舰队盘踞岛链，必须先打掉他们的船。',
    firstAdd: -5, everyAdd: 4, extra: 3, trainMul: .95,
    mods: { hp: 1.2, dmg: 1.15, speed: 1.05 }, reward: null, rewardName: '', map: 'islands' },
  { act: 2, name: '滩头血战', trait: '滩头要塞', brief: '用舰炮压制岸防，掩护运兵船卸载。',
    desc: '敌军在浅水区沿岸布防大量箭塔，抢滩即是血战。',
    firstAdd: -8, everyAdd: 2, extra: 4, trainMul: .92,
    mods: { hp: 1.25, dmg: 1.2, speed: 1 }, reward: null, rewardName: '', map: 'beach' },
  { act: 2, name: '深海巨兽', trait: '海怪', brief: '避开或击杀深海巨兽，保住舰队。',
    desc: '航行途中，海面下有东西跟着你们。',
    firstAdd: -10, everyAdd: 0, extra: 5, trainMul: .9,
    mods: { hp: 1.3, dmg: 1.25, speed: 1.05 }, reward: null, rewardName: '', map: 'islands' },
  // ===== 第三幕：苍穹之怒（空军与终局） =====
  { act: 3, name: '鹰击长空', trait: '制空', brief: '建狮鹫塔，用空军越过高山打击敌军后方。',
    desc: '敌军占据峡谷高地，陆军无法突破，只有天空是空路。',
    firstAdd: -8, everyAdd: -2, extra: 4, trainMul: .9,
    mods: { hp: 1.3, dmg: 1.25, speed: 1.05 }, reward: null, rewardName: '', map: 'canyon' },
  { act: 3, name: '防空警报', trait: '空袭', brief: '大量建造防空弩炮，击落轰炸机群。',
    desc: '黑鸦开始空袭你的主堡，天空不再安全。',
    firstAdd: -10, everyAdd: -2, extra: 5, trainMul: .88,
    mods: { hp: 1.35, dmg: 1.3, speed: 1.05 }, reward: null, rewardName: '', map: 'canyon' },
  { act: 3, name: '浮空要塞', trait: '要塞', brief: '海陆空三军协同：舰炮轰外围、陆军登陆、空军点杀防空。',
    desc: '要塞四周环水，防空火力密布，任何单一兵种都无法取胜。',
    firstAdd: -12, everyAdd: -4, extra: 6, trainMul: .85,
    mods: { hp: 1.4, dmg: 1.35, speed: 1.05 }, reward: null, rewardName: '', map: 'skyfort' },
  { act: 3, name: '黑鸦之王·终局', trait: '龙焰', brief: '击溃王座守军，并在黑鸦之王骑龙升空后将他击落。',
    desc: '黑鸦之王退守王座。当他的血量跌至 30%，巨龙将载着他升空。',
    firstAdd: -15, everyAdd: -6, extra: 8, trainMul: .82,
    mods: { hp: 1.55, dmg: 1.45, speed: 1.1 }, reward: null, rewardName: '', map: 'throne' }
];
/* ------------- main storyline ------------- */
const STORY = [
  {
    from: '溃军残部 · 传令兵',
    signal: '信号 · 断续 · 背景有火声',
    intro: [
      '火光吞噬了王城，昔日的盟友黑鸦撕毁了盟约。',
      '听着，指挥官——王座已经陨落，我们只剩这一支残军。',
      '在这片焦土扎营，收拢溃军。让这片土地，成为黑鸦的第一座坟墓！'
    ],
    objective: '救下被追杀的农民，展开基地车，守住营地并摧毁黑鸦前哨。',
    outro: '火还没熄。你把战旗插在焦土上，旗面还在冒烟——但它是立着的。'
  },
  {
    from: '军械官 · 玛尔达',
    signal: '信号 · 稳定 · 铁器碰撞声',
    intro: [
      '敌人的铁浮屠像一堵黑色的铁墙压了过来。',
      '我们的刀剑卷刃了，尸体堆积如山。',
      '去向神明祈祷吧，指挥官。建造大教堂，召唤战地祭司——唯有圣光能烧穿他们的重甲！'
    ],
    objective: '击溃黑鸦铁卫，摧毁他们的前沿要塞。',
    outro: '重甲倒下时，声音像一座小塔塌了。你的长戟兵把断戟插在路口，作为给下一个路过的黑鸦人的告示。'
  },
  {
    from: '斥候队长 · 凯',
    signal: '信号 · 移动中 · 喘息',
    intro: [
      '狡猾的乌鸦切断了我们的补给线。',
      '他们在夜里突袭，像疯狗一样撕咬我们。',
      '放弃外围阵地，退守高地！用弓弩和高地优势，把这些杂碎射成筛子！'
    ],
    objective: '在高地挡住黑鸦的连续奔袭，反攻并摧毁他们的主堡。',
    outro: '沼泽吞掉了太多马蹄。最后一批奔袭者没有再回来，他们的马在泥里站了一夜，第二天被你的农民牵了回来。'
  },
  {
    from: '大教堂祭司 · 赛琳娜',
    signal: '信号 · 混杂噪音 · 咳嗽',
    intro: [
      '死人的尸体被他们用投石机抛进军营。',
      '营地里到处都是瘟疫的哀嚎。',
      '戴上你的面罩，指挥官。竖起弩炮，把天上的石头砸下来——让他们血债血偿！'
    ],
    objective: '摧毁黑鸦的攻城队与主堡，保住营地不被瘟疫拖垮。',
    outro: '石灰撒过的地方，第二年春天长出了很密的草。祭司说那是死者的谢意，也说那是活人的。'
  },
  {
    from: '全军 · 阵前',
    signal: '信号 · 极强 · 万人屏息',
    intro: [
      '前面就是黑鸦的王座了。那个暴君就在那里，看着我们。',
      '点燃天火祭坛吧！让所有的仇恨化作怒火。',
      '全军出击——为了铁与王冠，今天，不是他死，就是我们亡！'
    ],
    objective: '攻入王座厅，击溃黑鸦之王，夺回铁与王冠。',
    outro: '铁冠从台阶上滚下来，停在你脚边。你没有立刻捡起来——你先把它擦干净了。'
  }
];
const FINALE = '赤蔷薇的旗帜重新挂上城墙那天，下了很久的雨。人们说，铁会生锈，王冠会蒙尘，但只要还有人愿意为一袋麦种打仗，这个国家就还没有结束。';

const HOTKEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const ENEMY_SITES = [
  { x: 34, y: 8 },   // 东北旧营地
  { x: 8, y: 7 },    // 西北林间
  { x: 38, y: 30 },  // 东侧隘口
  { x: 20, y: 6 },   // 北境荒原
  { x: 34, y: 38 },  // 东南丘陵
  { x: 46, y: 8 },   // 东北远哨
  { x: 44, y: 30 },  // 东境荒堡
  { x: 16, y: 46 },  // 南境旧寨
  { x: 40, y: 46 },  // 东南海岸
  { x: 26, y: 10 }   // 北岭石堡
];
const ALLY_SITES = [
  { x: 44, y: 38 },  // 东南高地
  { x: 48, y: 30 },  // 东境丘陵
  { x: 40, y: 46 },  // 东南海岸
  { x: 48, y: 44 }   // 东南远哨
];
/* Four symmetric starting positions used when a skirmish has 3-4 bases.
   SW / NE mirror the two curated bases; NW / SE keep every team the same
   distance from the central gold. */
const SKIRMISH_SPAWNS = [
  { x: 8.5, y: 32.5 },   // SW  (curated player base)
  { x: 35.5, y: 9.5 },   // NE  (curated enemy base)
  { x: 10, y: 12 },     // NW (kept clear of the north-west woods)
  { x: 35, y: 31 }      // SE (gap between the eastern and southern groves)
];
function skirmishSpawnSites() {
  if (S.run !== 'skirmish') return null;
  const filled = (S.slots || []).filter(x => x && x.owner !== 'empty');
  if (filled.length <= 2) return null;   // 1v1 keeps the curated map layout
  const theme = MAP_THEMES[S.mapTheme] || MAP_THEMES.border;
  const base = (theme.spawns && theme.spawns.length >= 4) ? theme.spawns : SKIRMISH_SPAWNS;
  let k = 0;
  return filled.map(slot => {
    const site = base[k % base.length];
    k++;
    return { x: site.x, y: site.y, slot: S.slots.indexOf(slot), team: slot.team };
  });
}
function hostileAICount() {
  const pt = playerTeamOf(S.slots);
  return (S.slots || []).filter(x => x && x.owner === 'ai' && x.team !== pt).length;
}
function teamIdForTeam(team) {
  if (team === PLAYER || team === ALLY) return playerTeamOf(S.slots);
  return (S.aiPrimary && S.aiPrimary.teamId != null) ? S.aiPrimary.teamId : 2;
}
function teamColorOf(o, kind) {
  const pt = playerTeamOf(S.slots);
  const t = (o && o.teamId != null) ? o.teamId
    : (o && (o.team === PLAYER || o.team === ALLY) ? pt : 2);
  if (t === pt) return kind === 'b' ? '#79c979' : '#c8ffb2';
  if (t === 2) return kind === 'b' ? '#d8503f' : '#ff8a72';
  if (t === 3) return kind === 'b' ? '#8459cf' : '#b98cff';
  return kind === 'b' ? '#c99240' : '#f0c98a';
}

const MAP_THEMES = {
  ocean: {
    name: '远洋航道',
    greens: ['#3d4a3a', '#46543f', '#4f5d46', '#354132', '#414e38'],
    grassA: 'rgba(104,120,80,.38)', grassB: 'rgba(40,52,36,.5)',
    water: 'rgba(34,74,96,.92)', marsh: 'rgba(52,64,48,.55)', road: 'rgba(140,120,80,.14)',
    clearing: ['rgba(110,96,64,.45)', 'rgba(88,76,52,.22)', 'rgba(88,76,52,0)'],
    waterAreas: [[24, 24, 34, 34]], marshAreas: [],
    roads: [[[8, 32], [16, 28], [24, 24]]],
    forests: [[6, 12, 3], [10, 42, 3], [44, 10, 3], [40, 44, 3]],
    gold: [[12, 32], [10, 16], [46, 12], [44, 34], [30, 8], [26, 46]],
    clearings: [[9, 32, 7], [44, 12, 7]],
    tech: [{ type: 'oilWell', at: [[16, 20]] }, { type: 'watchTower', at: [[40, 30]] }]
  },
  islands: {
    name: '群岛链',
    greens: ['#3f4d3e', '#485743', '#51604a', '#37442f', '#43513b'],
    grassA: 'rgba(108,126,82,.38)', grassB: 'rgba(42,56,38,.5)',
    water: 'rgba(36,78,98,.92)', marsh: 'rgba(54,66,50,.55)', road: 'rgba(142,122,82,.12)',
    clearing: ['rgba(112,98,66,.45)', 'rgba(88,76,52,.22)', 'rgba(88,76,52,0)'],
    waterAreas: [[18, 18, 14, 14], [40, 34, 12, 12]], marshAreas: [],
    roads: [[[6, 30], [14, 24], [22, 18]]],
    forests: [[6, 12, 2], [12, 44, 2], [44, 12, 2]],
    gold: [[10, 30], [14, 20], [44, 14], [40, 38], [26, 44]],
    clearings: [[9, 30, 6], [44, 14, 6]],
    tech: [{ type: 'hospital', at: [[24, 40]] }, { type: 'oilWell', at: [[38, 20]] }]
  },
  beach: {
    name: '血沙滩头',
    greens: ['#4a4a3a', '#535243', '#5c5b4a', '#42412f', '#4e4d3c'],
    grassA: 'rgba(120,116,88,.34)', grassB: 'rgba(44,48,38,.5)',
    water: 'rgba(38,84,104,.92)', marsh: 'rgba(58,66,50,.5)', road: 'rgba(150,130,92,.12)',
    clearing: ['rgba(126,108,76,.45)', 'rgba(92,80,56,.22)', 'rgba(92,80,56,0)'],
    waterAreas: [[6, 26, 42, 10]], marshAreas: [[6, 24, 42, 4]],
    roads: [[[8, 34], [22, 32], [36, 34]]],
    forests: [[4, 10, 2], [16, 8, 2], [38, 10, 2]],
    gold: [[10, 34], [14, 40], [36, 34], [40, 40]],
    clearings: [[10, 36, 8], [36, 36, 8]],
    tech: [{ type: 'hospital', at: [[24, 38]] }, { type: 'smithy', at: [[30, 8]] }]
  },
  canyon: {
    name: '风啸峡谷',
    greens: ['#4b4636', '#554f3d', '#5e5745', '#423d2e', '#4f493a'],
    grassA: 'rgba(132,118,84,.34)', grassB: 'rgba(48,44,32,.5)',
    water: 'rgba(44,80,92,.82)', marsh: 'rgba(60,56,42,.5)', road: 'rgba(152,130,90,.14)',
    clearing: ['rgba(126,110,76,.45)', 'rgba(92,80,56,.22)', 'rgba(92,80,56,0)'],
    waterAreas: [[28, 28, 6, 4]], marshAreas: [[14, 14, 5, 3]],
    roads: [[[8, 34], [20, 26], [34, 14]]],
    forests: [[6, 8, 3], [40, 40, 3], [12, 40, 2], [40, 8, 2]],
    gold: [[12, 32], [34, 12], [10, 16], [36, 34], [22, 8], [24, 40]],
    clearings: [[9, 32, 7], [34, 12, 7], [22, 22, 3]],
    tech: [{ type: 'smithy', at: [[22, 22]] }, { type: 'watchTower', at: [[30, 30]] }]
  },
  skyfort: {
    name: '浮空要塞',
    greens: ['#41473f', '#4a5148', '#535a51', '#363c35', '#454c44'],
    grassA: 'rgba(116,126,106,.3)', grassB: 'rgba(40,46,40,.5)',
    water: 'rgba(32,70,94,.94)', marsh: 'rgba(52,60,50,.5)', road: 'rgba(146,140,120,.14)',
    clearing: ['rgba(118,110,92,.4)', 'rgba(86,80,66,.2)', 'rgba(86,80,66,0)'],
    waterAreas: [[20, 20, 10, 10]], marshAreas: [],
    roads: [[[22, 22], [32, 32], [42, 42]]],
    forests: [[6, 12, 3], [12, 42, 3], [40, 10, 3], [44, 40, 3]],
    gold: [[12, 32], [10, 14], [44, 12], [42, 36]],
    clearings: [[9, 32, 7], [44, 12, 7]],
    tech: [{ type: 'watchTower', at: [[24, 24]] }, { type: 'hospital', at: [[30, 30]] }]
  },
  border: {
    name: '边境河谷',
    greens: ['#485a34', '#50643a', '#586e3f', '#42532f', '#4d6036'],
    grassA: 'rgba(111,130,69,.44)', grassB: 'rgba(48,66,33,.45)',
    water: 'rgba(46,92,100,.82)', marsh: 'rgba(57,67,41,.62)', road: 'rgba(146,119,76,.14)',
    clearing: ['rgba(123,103,67,.55)', 'rgba(106,88,58,.3)', 'rgba(106,88,58,0)'],
    waterAreas: [[5.5, 17.5, 5.2, 4.1]],
    marshAreas: [[18.5, 34.5, 4.4, 2.8], [28.5, 31.5, 3.7, 2.6]],
    roads: [[[9, 34.5], [15, 29.5], [22, 23], [28.5, 16.5], [35.5, 11.5]]],
    forests: [[3, 38, 4], [4, 24, 4], [13, 40, 3], [2, 13, 4], [14, 14, 3], [20, 31, 2], [26, 27, 2], [19, 6, 4], [9, 6, 3], [26, 3, 3], [39, 20, 4], [41, 29, 4], [33, 37, 4], [25, 38, 3], [41, 4, 3], [17, 22, 2], [40, 38, 3]],
    gold: [[13, 31], [10, 36], [16, 26], [28, 6], [33, 15], [27, 12], [21, 21], [24, 17]],
    clearings: [[8.5, 32.5, 7.5], [35.5, 9.5, 7.8], [22, 22, 3.4]],
    farm: true, ruin: true,
    tech: [{ type: 'oilWell', at: [[22, 21], [24, 23]] }, { type: 'hospital', at: [[27, 12], [25, 14]] }]
  },
  highland: {
    name: '风啸高地',
    greens: ['#3f5032', '#475a38', '#51653e', '#39482d', '#425634'],
    grassA: 'rgba(120,135,78,.42)', grassB: 'rgba(44,59,34,.48)',
    water: 'rgba(38,79,92,.8)', marsh: 'rgba(50,63,42,.55)', road: 'rgba(154,124,78,.17)',
    clearing: ['rgba(132,113,77,.5)', 'rgba(98,85,60,.28)', 'rgba(98,85,60,0)'],
    waterAreas: [], marshAreas: [[24.5, 10.5, 3.2, 2.2]],
    roads: [[[8, 34], [20, 24], [34, 12]]],
    forests: [[4, 12, 3], [12, 40, 3], [38, 30, 3], [40, 8, 2]],
    gold: [[12, 32], [34, 12], [10, 16], [36, 34], [22, 30], [26, 14]],
    clearings: [[9, 32, 7], [34, 12, 7], [22, 22, 3.2]],
    tech: [{ type: 'watchTower', at: [[22, 20], [20, 24]] }, { type: 'smithy', at: [[14, 26], [26, 14]] }]
  },
  marsh: {
    name: '腐沼低地',
    greens: ['#3f4a33', '#46523a', '#4e5a40', '#37422d', '#43502f'],
    grassA: 'rgba(104,124,72,.4)', grassB: 'rgba(42,56,34,.5)',
    water: 'rgba(40,84,92,.86)', marsh: 'rgba(52,64,40,.7)', road: 'rgba(140,116,74,.12)',
    clearing: ['rgba(112,96,62,.5)', 'rgba(96,82,54,.26)', 'rgba(96,82,54,0)'],
    waterAreas: [[20, 26, 9, 6]], marshAreas: [[8, 14, 5, 3], [30, 34, 5, 3]],
    roads: [[[8, 34], [22, 24], [36, 12]]],
    forests: [[5, 30, 3], [12, 8, 3], [38, 24, 3], [30, 40, 2]],
    gold: [[12, 32], [34, 12], [10, 18], [36, 32], [22, 8], [26, 38]],
    clearings: [[9, 32, 7], [34, 12, 7], [22, 22, 3.1]],
    tech: [{ type: 'oilWell', at: [[18, 20], [24, 26]] }, { type: 'hospital', at: [[22, 30], [26, 12]] }]
  },
  ash: {
    name: '灰烬荒原',
    greens: ['#4a4238', '#544a3d', '#5d5243', '#413a31', '#4f463a'],
    grassA: 'rgba(126,110,88,.34)', grassB: 'rgba(48,42,34,.5)',
    water: 'rgba(46,80,86,.78)', marsh: 'rgba(60,52,40,.5)', road: 'rgba(150,128,92,.14)',
    clearing: ['rgba(118,102,74,.45)', 'rgba(90,78,58,.24)', 'rgba(90,78,58,0)'],
    waterAreas: [], marshAreas: [[22, 22, 4, 3]],
    roads: [[[10, 32], [22, 22], [34, 12]]],
    forests: [[6, 12, 2], [38, 34, 2], [12, 38, 2]],
    gold: [[12, 32], [34, 12], [10, 16], [36, 34], [22, 8]],
    clearings: [[9, 32, 7.5], [34, 12, 7.5], [22, 22, 3.2]],
    tech: [{ type: 'smithy', at: [[22, 22]] }, { type: 'watchTower', at: [[16, 28]] }]
  },
  throne: {
    name: '王座厅',
    greens: ['#3d3a33', '#46423a', '#4f4a41', '#36332d', '#423e36'],
    grassA: 'rgba(120,112,92,.32)', grassB: 'rgba(40,38,33,.52)',
    water: 'rgba(42,74,86,.8)', marsh: 'rgba(56,50,40,.5)', road: 'rgba(168,146,102,.2)',
    clearing: ['rgba(130,112,78,.48)', 'rgba(96,84,60,.26)', 'rgba(96,84,60,0)'],
    waterAreas: [], marshAreas: [],
    roads: [[[8, 36], [22, 22], [36, 8]], [[8, 8], [22, 22], [36, 36]]],
    forests: [[4, 20, 2], [40, 20, 2]],
    gold: [[12, 32], [34, 12], [10, 14], [36, 34], [22, 8], [24, 38]],
    clearings: [[8.5, 32.5, 7.5], [35.5, 9.5, 7.8], [22, 22, 4.2]],
    tech: [{ type: 'smithy', at: [[22, 22]] }, { type: 'oilWell', at: [[14, 30]] }]
  },
  urban: {
    name: '城市废墟',
    greens: ['#4a4740', '#534f47', '#5b574e', '#413e37', '#4f4b43'],
    grassA: 'rgba(120,112,96,.30)', grassB: 'rgba(40,38,33,.45)',
    water: 'rgba(46,92,100,.82)', marsh: 'rgba(70,66,58,.55)', road: 'rgba(170,160,140,.22)',
    clearing: ['rgba(120,112,96,.35)', 'rgba(90,84,72,.2)', 'rgba(90,84,72,0)'],
    waterAreas: [], marshAreas: [], roads: [[[6, 34], [18, 26], [30, 18], [42, 10]]],
    forests: [[6, 10, 3], [12, 38, 3], [36, 36, 3], [40, 20, 2]],
    gold: [[12, 32], [34, 12], [30, 34], [12, 14]],
    clearings: [[9, 32, 7], [34, 12, 7], [22, 22, 4]],
    tech: [{ type: 'smithy', at: [[22, 22], [20, 24]] }, { type: 'hospital', at: [[24, 20], [26, 22]] }]
  },
  snow: {
    name: '冰封峡谷',
    greens: ['#8f9ba6', '#9aa7b2', '#a6b2bc', '#87939e', '#94a0ab'],
    grassA: 'rgba(206,222,236,.35)', grassB: 'rgba(126,146,164,.35)',
    water: 'rgba(120,180,205,.92)', marsh: 'rgba(150,170,186,.5)', road: 'rgba(210,220,232,.18)',
    clearing: ['rgba(206,222,236,.4)', 'rgba(170,190,208,.2)', 'rgba(170,190,208,0)'],
    waterAreas: [[22, 22, 12, 9]], marshAreas: [], roads: [[[8, 32], [22, 26], [36, 12]]],
    forests: [[5, 10, 3], [10, 40, 3], [38, 34, 3], [40, 8, 3]],
    gold: [[12, 32], [34, 12], [10, 14], [36, 34], [16, 8], [30, 40]],
    clearings: [[9, 32, 7], [34, 12, 7]],
    bridges: [[18.5, 26.5], [27.5, 18.5]],
    tech: [{ type: 'watchTower', at: [[22, 14], [22, 30]] }, { type: 'oilWell', at: [[12, 22], [32, 22]] }]
  },
  desolate: {
    name: '资源枯竭区',
    greens: ['#4a3f30', '#544736', '#5d4f3c', '#413629', '#4f4331'],
    grassA: 'rgba(140,110,70,.30)', grassB: 'rgba(60,48,34,.5)',
    water: 'rgba(46,92,100,.82)', marsh: 'rgba(70,58,42,.5)', road: 'rgba(160,120,80,.16)',
    clearing: ['rgba(120,96,64,.45)', 'rgba(90,72,48,.2)', 'rgba(90,72,48,0)'],
    waterAreas: [], marshAreas: [[16.5, 30.5, 3.4, 2.4]],
    roads: [[[10, 32], [22, 22], [34, 12]]],
    forests: [[6, 12, 2], [38, 34, 2]],
    gold: [[22, 22], [24, 24]], noOuterGold: true, richGold: true,
    clearings: [[22, 22, 8]],
    tech: [{ type: 'oilWell', at: [[14, 30], [30, 14]] }, { type: 'smithy', at: [[20, 30], [26, 14]] }]
  }
};
const TAB_KEYS = { z: 'build', x: 'units', c: 'defense', b: 'tech' };
const TAB_ORDER = ['build', 'units', 'defense', 'siege', 'tech'];
const TAB_LABELS = { build: '建造', units: '兵种', defense: '防御', siege: '攻城', tech: '科技' };
// The original road network stops near the old center. These outer roads,
// forests and mines keep the expanded map worth exploring.
const OUTER_ROADS = [
  [[9, 34.5], [16, 38], [24, 36], [32, 38], [40, 36], [48, 34], [53, 30]],
  [[22, 2], [24, 10], [22, 18], [24, 26], [22, 34], [24, 42], [22, 50], [24, 54]]
];
const OUTER_FORESTS = [[46, 16, 3], [49, 42, 3], [16, 48, 3], [32, 49, 3], [50, 6, 2], [6, 48, 3], [44, 48, 2]];
/* 战术地形：高地 / 沼泽（沿用 marsh 键）/ 灰烬 / 王座。
   每张地图都至少有一块高地与一块灰烬，沼泽来自 theme.marshAreas，王座只在王座地图。 */
const TERRAIN_PATCHES = {
  border:   { highland: [[24, 21, 2.6]], ash: [[42, 44, 2.4]] },
  highland: { highland: [[20, 20, 3.4], [36, 32, 2.6]], ash: [[10, 44, 2.2]] },
  marsh:    { highland: [[30, 10, 2.6]], ash: [[45, 20, 2.2]] },
  ash:      { highland: [[20, 30, 2.6]], ash: [[12, 20, 3.4], [30, 40, 2.6]] },
  throne:   { highland: [[16, 16, 2.6], [40, 40, 2.6]], ash: [[40, 16, 2.2]], throne: [27, 27] }
};
/* 可炸桥梁：只有沼泽图有，横跨中央水塘 */
const TERRAIN_BRIDGES = {
  marsh: [{ x1: 26, x2: 36, y1: 27, y2: 27, hp: 620 }],
  snow: [
    { x1: 23, x2: 24, y1: 21, y2: 31, hp: 700 },
    { x1: 30, x2: 31, y1: 21, y2: 31, hp: 700 }
  ]
};
const HEAVY_TERRAIN_UNITS = new Set(['knight', 'ram', 'catapult', 'scorpion', 'baseVehicle']);
function terrainSpeedAt(u, terr) {
  const t = terr === undefined ? terrainAt(u.x, u.y) : terr;
  if (t === 'shallow') return u.naval ? 1 : .6;    // 浅水：陆军涉水减速
  if (t === 'marsh') return HEAVY_TERRAIN_UNITS.has(u.type) ? .6 : .8;   // 沼泽：轻装 -20%，重甲 -40%
  if (t === 'road') return 1.25;
  return 1;
}
function onHighland(o) { return terrainAt(o.x, o.y) === 'highland'; }
function isRangedType(type) { return !!(U[type] && U[type].range > 2); }
function updateTerrain(dt) {
  // 灰烬：每秒 1 点灼烧，但不会直接烧死（保底 1 点血）
  for (const u of S.units) {
    if (u.hp <= 0 || u.garrisoned) continue;
    if (terrainAt(u.x, u.y) === 'ash' && u.hp > 1) u.hp = Math.max(1, u.hp - dt);
  }
  // 王座：占据中央阵的单位/建筑，其队伍全军每 5 秒回 2 点血
  if (!S.throneTiles || !S.throneTiles.length) return;
  S.throneT = (S.throneT || 0) + dt;
  if (S.throneT < 5) return;
  S.throneT -= 5;
  const onThrone = o => S.throneTiles.some(([x, y]) => Math.floor(o.x) === x && Math.floor(o.y) === y);
  const teams = new Set();
  for (const u of S.units) if (u.hp > 0 && onThrone(u)) teams.add(teamIdForTeam(u.team));
  for (const b of S.buildings) if (b.hp > 0 && !b.dead && onThrone(b)) teams.add(teamIdForTeam(b.team));
  if (!teams.size) return;
  for (const u of S.units) {
    if (u.hp <= 0 || u.hp >= u.maxHp) continue;
    if (!teams.has(teamIdForTeam(u.team))) continue;
    u.hp = Math.min(u.maxHp, u.hp + 2);
  }
}
const OUTER_GOLD = [[46, 12], [48, 26], [48, 42], [20, 48], [34, 48], [8, 46]];
for (const theme of Object.values(MAP_THEMES)) {
  theme.roads.push(...OUTER_ROADS);
  theme.forests.push(...OUTER_FORESTS);
  // 资源枯竭区：不追加外圈矿（只有中央富矿）
  if (!theme.noOuterGold) theme.gold.push(...OUTER_GOLD);
}
const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

const canvas = $('#game-canvas');
const ctx = canvas.getContext('2d');
const mini = $('#minimap');
const mctx = mini.getContext('2d');
const fogCanvas = document.createElement('canvas');
const fogCtx = fogCanvas.getContext('2d');
let DPR = Math.min(TOUCH_UI ? 1.5 : 2, window.devicePixelRatio || 1);
let VW = innerWidth, VH = innerHeight;

/* ===== 2. GAME STATE ===== */
const S = {
  mode: 'menu', paused: false, diffKey: 'knight', time: 0,
  gold: 400, uid: 1,
  units: [], buildings: [], goldNodes: [], trees: [], props: [],
  projs: [], particles: [], floats: [], superFx: [],
  selected: [], selectedBuilding: null, inspect: null,
  groups: {},
  placing: null, drag: null, panning: null,
  mouse: { x: 0, y: 0, wx: 0, wy: 0, inside: false },
  keys: {},
  prod: { keep: { cur: null, queue: [] }, barracks: { cur: null, queue: [] }, workshop: { cur: null, queue: [] } },
  buildQ: { cur: null, queue: [] },
  faction: 'rose', tutorial: false, tutStep: 0, miniCd: 0, miniAim: false, perf: { path: 0, sep: 0, pathReq: 0, pathDef: 0, pathCool: 0, pushChecks: 0, sepMs: 0, pushMs: 0, frames: 0 }, pathBudget: 4, aiTimes: {}, aiTrace: [], crateStats: { scans: 0, dispatches: 0, aborts: 0, picksPlayer: 0, picksEnemy: 0, picksAlly: 0, picksDispatched: 0, picksFree: 0, riskSpawns: 0, riskPicks: 0, dogPicks: 0 }, milStats: { calls: 0, made: 0 }, crateAborts: { combat: 0, gone: 0, timeout: 0 }, lastWin: false, tech: {}, superCd: 0, superKey: null, superAim: false, forceAim: false, enemySuper: null, shakeOn: false, shake: 0,
  radar: false,
  campaignLevel: 0, enemyMods: { hp: 1, dmg: 1, speed: 1 },
  run: 'campaign', supersEnabled: true, skirmish: null,
  crates: [], crateTimer: 25,
  unlocked: new Set(BASE_UNLOCKED),
  wave: { n: 0, timer: 55 },
  enemy: { nextTrain: 10 },
  cam: { x: 0, y: 0, z: 1 },
  stats: { kills: 0, losses: 0, gathered: 0 },
  tab: 'build', hover: null, lastUnderAttack: -99,
  audio: false, muted: false, ambient: 0,
  toastTimer: null, bannerTimer: null,
  mapCanvas: null, miniBase: null, miniInfo: null,
  terrain: {},
  mapTheme: 'border',
  enemySite: { x: 34, y: 8 },
  allySite: { x: 44, y: 38 },
  allyEnabled: false,
  aiPersonality: 'classic',
  spyMission: 'gold',
  tour: null
};

/* ===== 3. UTILITIES ===== */
/* ------------- utility ------------- */
function hash(x, y) {
  let h = x * 374761393 + y * 668265263;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function seeded(seed) {
  let a = seed | 0;
  return () => {
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function mapPos(x, y) { return { x: ORIGIN + (x - y) * HW, y: (x + y) * HH }; }
function worldToScreen(x, y) {
  const p = mapPos(x, y);
  return { x: p.x * S.cam.z + S.cam.x, y: p.y * S.cam.z + S.cam.y };
}
function screenToWorld(sx, sy) {
  const mx = (sx - S.cam.x) / S.cam.z, my = (sy - S.cam.y) / S.cam.z;
  const u = (mx - ORIGIN) / HW, v = my / HH;
  return { x: (u + v) / 2, y: (v - u) / 2 };
}
function rel(u, v) { return { x: (u - v) * HW, y: (u + v) * HH }; }
function inMap(x, y) { return x >= 0 && y >= 0 && x < MAP && y < MAP; }
function terrainAt(x, y) { return (S.terrain && S.terrain[Math.floor(x) + ',' + Math.floor(y)]) || null; }
function setTerrain(x, y, type) {
  const ix = Math.floor(x), iy = Math.floor(y);
  if (!inMap(ix, iy)) return;
  if (S.buildings.some(b => ix >= b.tx && ix < b.tx + b.w && iy >= b.ty && iy < b.ty + b.d)) return;
  if (S.goldNodes.some(g => Math.hypot(ix + .5 - g.x, iy + .5 - g.y) < 1.9)) return;
  S.terrain[ix + ',' + iy] = type;
}
function generateTerrain() {
  S.terrain = {};
  const theme = MAP_THEMES[S.mapTheme] || MAP_THEMES.border;
  for (const [cx, cy, rx, ry] of theme.waterAreas) {
    for (let y = 0; y < MAP; y++) {
      for (let x = 0; x < MAP; x++) {
        if (((x + .5 - cx) / rx) ** 2 + ((y + .5 - cy) / ry) ** 2 < 1) setTerrain(x, y, 'water');
      }
    }
  }
  for (const [cx, cy, rx, ry] of theme.marshAreas) {
    for (let y = 0; y < MAP; y++) {
      for (let x = 0; x < MAP; x++) {
        if (S.terrain[x + ',' + y]) continue;
        if (((x + .5 - cx) / rx) ** 2 + ((y + .5 - cy) / ry) ** 2 < 1) setTerrain(x, y, 'marsh');
      }
    }
  }
  for (const road of theme.roads) {
    for (let i = 0; i < road.length - 1; i++) {
      const [ax, ay] = road[i], [bx, by] = road[i + 1];
      const steps = Math.ceil(Math.hypot(bx - ax, by - ay) / .35);
      for (let s = 0; s <= steps; s++) {
        const x = Math.floor(lerp(ax, bx, s / steps)), y = Math.floor(lerp(ay, by, s / steps));
        for (let oy = 0; oy <= 1; oy++) if (!S.terrain[x + ',' + (y + oy)]) setTerrain(x, y + oy, 'road');
      }
    }
  }
  // 战术地形（高地 / 灰烬 / 王座）；沼泽仍由 theme.marshAreas 生成
  const patch = TERRAIN_PATCHES[S.mapTheme] || TERRAIN_PATCHES.border;
  const stamp = (type, cx, cy, r) => {
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        if (!inMap(x, y)) continue;
        if (S.terrain[x + ',' + y]) continue;
        if (Math.hypot(x + .5 - cx, y + .5 - cy) <= r) S.terrain[x + ',' + y] = type;
      }
    }
  };
  for (const [cx, cy, r] of (patch.highland || [])) stamp('highland', cx, cy, r);
  for (const [cx, cy, r] of (patch.ash || [])) stamp('ash', cx, cy, r);
  // 兜底：某些地图的预设位置可能已经被水/沼泽占满，保证每张图至少各有一块
  const ensure = (type, seedX, seedY) => {
    if (Object.values(S.terrain).includes(type)) return;
    for (let r = 0; r < MAP && !Object.values(S.terrain).includes(type); r++) {
      for (let a = 0; a < 24; a++) {
        const cx = clamp(seedX + Math.cos(a * Math.PI / 12) * r, 2, MAP - 4);
        const cy = clamp(seedY + Math.sin(a * Math.PI / 12) * r, 2, MAP - 4);
        stamp(type, Math.round(cx), Math.round(cy), 1.6);
        if (Object.values(S.terrain).includes(type)) break;
      }
    }
  };
  ensure('highland', MAP / 2 - 6, MAP / 2);
  ensure('ash', MAP / 2 + 6, MAP / 2);
  S.throneTiles = [];
  if (patch.throne) {
    const [tx, ty] = patch.throne;
    for (let oy = 0; oy <= 1; oy++) {
      for (let ox = 0; ox <= 1; ox++) {
        const x = tx + ox, y = ty + oy;
        if (!inMap(x, y)) continue;
        S.terrain[x + ',' + y] = 'throne';
        S.throneTiles.push([x, y]);
      }
    }
  }
  S.throneT = 0;
  // 桥梁：把水面改成可通行的桥面，并登记可摧毁属性
  S.bridges = [];
  for (const def of (TERRAIN_BRIDGES[S.mapTheme] || [])) {
    const tiles = [];
    for (let x = def.x1; x <= def.x2; x++) {
      for (let y = def.y1; y <= def.y2; y++) {
        if (S.terrain[x + ',' + y] !== 'water') continue;
        S.terrain[x + ',' + y] = 'bridge';
        tiles.push([x, y]);
      }
    }
    if (tiles.length) {
      S.bridges.push({ tiles, hp: def.hp, maxHp: def.hp,
        x: tiles[0][0], y: tiles[0][1],
        cx: tiles.reduce((n, t) => n + t[0] + .5, 0) / tiles.length,
        cy: tiles.reduce((n, t) => n + t[1] + .5, 0) / tiles.length });
    }
  }
  // 浅水过渡带：与陆地正交相邻的水面改为 shallow（只处理一圈，湖心仍是深水）
  const shallowAdd = [];
  for (const k of Object.keys(S.terrain)) {
    if (S.terrain[k] !== 'water') continue;
    const [x, y] = k.split(',').map(Number);
    const nbr = [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]];
    for (const [nx, ny] of nbr) {
      const nt = S.terrain[nx + ',' + ny];
      if (nx >= 0 && ny >= 0 && nx < MAP && ny < MAP && nt !== 'water' && nt !== 'shallow') {
        shallowAdd.push(k); break;
      }
    }
  }
  for (const k of shallowAdd) S.terrain[k] = 'shallow';
  S.terrainList = Object.keys(S.terrain).map(k => {
    const [x, y] = k.split(',').map(Number);
    return [x, y, S.terrain[k]];
  });

  // Keep base areas buildable regardless of the chosen map.
  const bases = [[8.5, 32.5, 5.8], [S.enemySite.x + 1.5, S.enemySite.y + 1.5, 6.4]];
  if (S.allyEnabled) bases.push([S.allySite.x + 1.5, S.allySite.y + 1.5, 5.2]);
  for (const [cx, cy, r] of bases) {
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        if (Math.hypot(x + .5 - cx, y + .5 - cy) <= r) delete S.terrain[x + ',' + y];
      }
    }
  }
}
function enemyFactionName() {
  const slot = (S.slots || []).find(x => x && x.owner === 'ai');
  const f = slot && FACTIONS[slot.faction];
  return f ? f.name : '敌方';
}
function teamName(t) { return t === PLAYER ? factionOf().name : t === ALLY ? '青杉盟军' : '黑鸦'; }
function bname(b) { return b.team === ENEMY ? B[b.type].enemyName : (b.team === ALLY ? '盟军·' : '') + B[b.type].name; }
function uname(u) { return u.team === ENEMY ? U[u.type].enemyName : (u.team === ALLY ? '盟军·' : '') + U[u.type].name; }
function isFriendlyTeam(a, b) {
  if (a === NEUTRAL || b === NEUTRAL) return false;
  return a === b || (a !== ENEMY && b !== ENEMY);
}
// ===== 民心（faith）=====
// 产出 = 主堡 +2 / 圣泉 +4 / 大教堂 +8；消耗 = 箭塔 2 / 弩炮塔 3 / 兵营 2 / 车厂 3 / 超武建筑 5
// ratio = clamp(prod / max(cost,1), 0, 1)；系数写死在这三个函数里，别散落
const FAITH_RATE = {
  defense: r => 0.5 + 0.5 * r,
  train: r => 0.8 + 0.2 * r,
  super: r => 0.7 + 0.3 * r
};
function faithOf(team) {
  let prod = 0, cost = 0;
  for (const b of S.buildings) {
    if (b.team !== team || b.constructed === false || b.hp <= 0) continue;
    const d = B[b.type];
    if (!d) continue;
    prod += d.faithProd || 0;
    cost += d.faithCost || 0;
  }
  if (team === PLAYER && S.devFaithBonus) prod += S.devFaithBonus;   // dev: +民心
  const ratio = cost > 0 ? Math.min(1, prod / Math.max(cost, 1)) : 1;
  return { prod, cost, ratio, gap: Math.max(0, cost - prod) };
}
function faithRefresh() {
  S.faith = faithOf(PLAYER);
  S.enemyFaith = faithOf(ENEMY);
}
function faithRatio() {
  if (!S.faith) faithRefresh();
  return S.faith ? S.faith.ratio : 1;
}
function popCap() {
  return 10 + S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'house').length * 6
    + S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'armory').length * 8
    + S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'cathedral').length * 10;
}
function popUsed() { return S.units.filter(u => u.team === PLAYER).reduce((n, u) => n + U[u.type].pop, 0); }
function armyCount() {
  return S.units.filter(u => u.team === PLAYER && u.type !== 'peasant').length;
}
function heroAlive() {
  return S.units.some(u => u.team === PLAYER && u.type === 'hero' && u.hp > 0);
}
// 遭遇战使用一张中性“关卡”，不带战役加成，也不出现在战役进度里。
const SKIRMISH_LEVEL = {
  name: '遭遇战', trait: '人机对战', desc: '自定义起始资源的自由对局。',
  firstAdd: 0, everyAdd: 0, extra: 0, trainMul: 1,
  mods: { hp: 1, dmg: 1, speed: 1 }, reward: null, rewardName: '', map: 'border'
};
function currentLevel() {
  if (S.run === 'skirmish') return SKIRMISH_LEVEL;
  return LEVELS[S.campaignLevel] || LEVELS[0];
}
function isUnlocked(key) { return S.unlocked.has(key); }
/* 主线科技树：按章节累计解锁（遭遇战仍全解锁） */
const CHAPTER_TECHS = [
  // 1 步兵防守
  { b: ['keep', 'house', 'barracks', 'tower'], u: ['peasant', 'spearman', 'swordsman'] },
  // 2 车厂 / 攻城
  { b: ['workshop'], u: ['ram', 'baseVehicle'] },
  // 3 远程与高地
  { b: ['armory'], u: ['archer', 'crossbowman'] },
  // 4 中立争夺
  { b: ['market', 'fountain'], u: ['priest'] },
  // 5 海军：码头 + 运兵船
  { b: ['dock'], u: ['transport', 'ramShip'] },
  // 6 制海权
  { b: [], u: ['ballistaShip'] },
  // 7 滩头工事
  { b: ['wall', 'watchtower'], u: ['halberdier'] },
  // 8 深海
  { b: ['cathedral'], u: [] },
  // 9 空军：狮鹫塔
  { b: ['griffinTower'], u: ['scoutBalloon', 'griffinKnight'] },
  // 10 防空
  { b: ['aaBallista'], u: ['bomber'] },
  // 11 要塞
  { b: ['mill', 'forge'], u: ['hero'] },
  // 12 终局全解锁
  { b: ['sunAltar', 'stormSpire', 'plagueWell', 'drumTower', 'ballista', 'cathedral'],
    u: ['fanatic', 'lancer', 'knight', 'javelineer', 'catapult', 'scorpion'] }
];
function refreshUnlocked() {
  S.unlocked = new Set(BASE_UNLOCKED);
  if (S.run === 'skirmish') {
    for (const L of LEVELS) if (L.reward) S.unlocked.add(L.reward);
    return;
  }
  // 战役：从第一章白名单开始，逐章累加
  const upTo = Math.min(CHAPTER_TECHS.length - 1, S.campaignLevel || 0);
  const set = new Set();
  for (let i = 0; i <= upTo; i++) {
    const ch = CHAPTER_TECHS[i];
    for (const k of ch.b) set.add(k);
    for (const k of ch.u) set.add(k);
  }
  for (let i = 0; i < (S.campaignLevel || 0); i++) {
    const r = LEVELS[i] && LEVELS[i].reward;
    if (r) set.add(r);
  }
  S.unlocked = set;
}
function chapterUnlockAt(key) {
  for (let i = 0; i < CHAPTER_TECHS.length; i++) {
    const ch = CHAPTER_TECHS[i];
    if (ch.b.includes(key) || ch.u.includes(key)) return i + 1;
  }
  return 0;
}
function trainingSpeedFor(cat) {
  let sp = 1;
  if (cat === 'barracks') {
    const n = S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'barracks').length;
    sp += Math.max(0, n - 1) * .5;
  }
  if (cat === 'workshop') {
    const n = S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'workshop').length;
    sp += Math.max(0, n - 1) * .35;
  }
  const armories = S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'armory').length;
  const forges = S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && b.type === 'forge').length;
  const siegeBonus = S.tech.strategy_siege && cat === 'workshop' ? 1.2 : 1;
  return sp * (1 + armories * .15 + forges * .08) * (1 + (S.tech.drill ? .15 : 0)) * siegeBonus * (cat === 'barracks' || cat === 'workshop' ? FAITH_RATE.train(faithRatio()) : 1);
}
function techDmgMul(u) {
  let m = 1;
  if (S.tech.steel) m *= 1.15;
  if (S.tech.royal && (u.type === 'knight' || u.type === 'hero')) m *= 1.25;
  if (S.tech.strategy_banner) m *= 1.10;
  if (S.tech.strategy_siege && (u.type === 'ram' || u.type === 'catapult' || u.type === 'scorpion')) m *= 1.25;
  if (u.rank > 1) m *= 1 + (u.rank - 1) * .15;
  return m;
}
function techSpeedMul(u) {
  let m = 1;
  if (S.tech.strategy_banner) m *= 1.08;
  if (S.tech.strategy_march) m *= 1.12;
  return m;
}
function playerHpMul(type) {
  let m = 1;
  if (S.tech.plate) m *= 1.2;
  if (S.tech.royal && (type === 'knight' || type === 'hero')) m *= 1.2;
  return m;
}
function scalePlayerHp(mul, filter) {
  for (const u of S.units) {
    if (u.team !== PLAYER || u.hp <= 0 || (filter && !filter(u))) continue;
    const before = u.maxHp;
    u.maxHp = Math.round(u.maxHp * mul);
    u.hp = Math.min(u.maxHp, u.hp + (u.maxHp - before));
  }
}
/* ===== 12 章列表 UI ===== */
function campaignProgress() {
  const v = parseInt(localStorage.getItem('ic.campaignProgress') || '0', 10);
  return isNaN(v) ? 0 : Math.max(0, Math.min(12, v));
}
function setCampaignProgress(n) {
  const v = Math.max(0, Math.min(12, n | 0));
  try { localStorage.setItem('ic.campaignProgress', String(v)); } catch (_) {}
  return v;
}
function renderChapterGrid() {
  const grid = document.getElementById('chapter-grid');
  if (!grid) return;
  const act = S.actTab || 1;
  const prog = campaignProgress();
  const list = LEVELS.map((l, i) => ({ l, i })).filter(o => (o.l.act || 1) === act);
  grid.innerHTML = list.map(({ l, i }) => {
    const cleared = i < prog, current = i === prog, locked = i > prog;
    const theme = MAP_THEMES[l.map] || {};
    const color = (theme.greens && theme.greens[0]) || '#3b4034';
    const state = cleared ? '已通关' : current ? '可挑战' : `第 ${i + 1} 章解锁`;
    return `<button class="chapter-card ${cleared ? 'cleared' : ''} ${current ? 'current' : ''} ${locked ? 'locked' : ''}"
      data-ch="${i}" ${locked ? 'disabled' : ''} type="button">
      <span class="cc-thumb" style="background:${color}"></span>
      <span><span class="cc-name">${i + 1}. ${l.name}</span><br><span class="cc-state">${state}</span></span>
    </button>`;
  }).join('');
  const devBtn = document.getElementById('dev-skip');
  if (devBtn) devBtn.hidden = !/[?&]debug=1/.test(location.search);
  $$('#act-tabs button').forEach(b => b.classList.toggle('active', +b.dataset.act === act));
}
function syncStartUI() {
  const mode = S.tutorial ? 'tutorial' : (S.run === 'skirmish' ? 'skirmish' : 'campaign');
  $$('#mode-tabs .mode-tab').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  const cfg = $('#skirmish-config');
  if (cfg) cfg.hidden = mode !== 'skirmish';
  // 战役章节列表只在战役页签出现，遭遇战必须彻底隐藏
  const chapterSel = $('#chapter-select');
  if (chapterSel) chapterSel.hidden = mode !== 'campaign';
  const codexBtn = $('#btn-codex');
  if (codexBtn) codexBtn.hidden = false;
  if (mode === 'skirmish') renderSlotTable();
  if (mode === 'campaign') renderChapterGrid();
  $$('#sk-aipersonality button').forEach(b =>
    b.classList.toggle('active', b.dataset.personality === (S.aiPersonality || 'classic')));
  if (S.skirmish) {
    $$('#sk-gold button').forEach(b => b.classList.toggle('active', +b.dataset.gold === S.skirmish.gold));
    $$('#sk-inf button').forEach(b => b.classList.toggle('active', +b.dataset.inf === S.skirmish.inf));
    $$('#sk-faction button').forEach(b => b.classList.toggle('active', b.dataset.faction === (S.skirmish.faction || 'rose')));
    $$('#sk-map button').forEach(b => b.classList.toggle('active', b.dataset.map === (S.skirmish.map || 'random')));
    const t = $('#sk-super');
    if (t) t.classList.toggle('active', !!S.skirmish.supers);
  }
  updateCampaignUI();
}
function updateCampaignUI() {
  if (S.tutorial) {
    const kickerT = $$('.mission-kicker')[0];
    const objT = $$('.mission-objective')[0];
    if (kickerT) kickerT.textContent = '新手教学 · 边境营地';
    if (objT) objT.innerHTML = `<i></i>按左侧步骤完成教学`;
    const scT = $('#start-campaign');
    if (scT) scT.textContent = '新手教学 · 从农民开始，学会采集、建造与进攻';
    const loreT = $('.start-lore');
    if (loreT) loreT.innerHTML = `新手教学<br>跟着左侧步骤走，一步一步学会这座战场`;
    const mainT = $('#btn-start .start-btn-main');
    if (mainT) mainT.textContent = '开 始 教 学';
    return;
  }
  if (S.run === 'skirmish') {
    const theme = (MAP_THEMES[S.mapTheme] || MAP_THEMES.border).name;
    const kickerS = $$('.mission-kicker')[0];
    const objS = $$('.mission-objective')[0];
    if (kickerS) kickerS.textContent = `遭遇战 · ${theme}`;
    if (objS) objS.innerHTML = `<i></i>摧毁黑鸦主堡 · 人机对战`;
    const scS = $('#start-campaign');
    if (scS) scS.textContent = `遭遇战 · ${theme}　起始金币 ${(S.skirmish && S.skirmish.gold) || 2000}　初始步兵 ${(S.skirmish && S.skirmish.inf) || 0}`;
    const loreS = $('.start-lore');
    if (loreS) loreS.innerHTML = `遭遇战 · ${theme}<br>摧毁黑鸦主堡即可获胜 · 地图上会刷新奖励箱`;
    const mainS = $('#btn-start .start-btn-main');
    if (mainS) mainS.textContent = '开 始 遭 遇 战';
    return;
  }
  const L = currentLevel(), n = S.campaignLevel + 1;
  const kicker = $$('.mission-kicker')[0];
  const obj = $$('.mission-objective')[0];
  if (kicker) kicker.textContent = `第${CN_NUM[n] || n}章 · ${L.name}`;
  if (obj) obj.innerHTML = `<i></i>摧毁黑鸦主堡 · 敌军特质：${L.trait}`;
  const sc = $('#start-campaign');
  if (sc) sc.textContent = `第 ${n} 章 · ${L.name}　敌军特质：${L.trait}　${L.reward ? `通关解锁：${L.rewardName}` : '最终决战'}`;
  const lore = $('.start-lore');
  if (lore) lore.innerHTML = `第 ${n} 章 · ${L.name}<br>敌军特质：${L.trait}${L.reward ? `　·　通关解锁：${L.rewardName}` : '　·　最终决战'}<br>固定资金 ${CAMPAIGN_GOLD}（主线不可调整）`;
  const main = $('#btn-start .start-btn-main');
  if (main) main.textContent = `开 始 第 ${n} 章`;
}
/* ===== 新手教程：事件驱动状态机（v2.1.6）=====
   设计原则：
   - 判定只看「动作/支出」，不看金币数量这类会与资源上限打架的条件；
   - 每个事件只触发一次求值，不轮询；
   - 每步都有 45 秒强制通过 + 手动「跳过此步」，绝不卡关；
   - check() 读的是当前世界状态（已建成/已训练/已击杀），
     所以玩家中途用上帝面板刷资源、提前造好建筑也不会崩，进入步骤时立刻判过。 */
/* 战役第一章专用引导：从「基地车」开始，最后并入战役自己的胜利结算 */
const TUT_STEPS_CH1 = [
  {
    id: 'rescue',
    text: '保护平民！消灭那 2 名黑鸦掠夺者。',
    tip: '选中长矛兵，右键点掠夺者；农民死光也算过关（会自动跳过）',
    check: () => (S.tutKills || 0) >= 2 || tutRaidersLeft() === 0,
    assist: () => Speech.say('保护平民！', { urgent: true })
  },
  {
    id: 'deploy',
    text: '这里已经暴露，展开基地车，建立防线。',
    tip: '选中基地车 → 点屏幕下方【展开基地】',
    check: () => playerHasBuilding('keep'),
    assist: () => Speech.say('这里已经暴露，展开基地车，建立防线。', { urgent: true })
  },
  {
    id: 'army',
    text: '建一座兵营，训练 2 名长矛兵。',
    tip: '农民已在采矿；兵营要靠主堡旁的空地',
    check: () => playerHasBuilding('barracks') && tutArmy().length >= 2,
    assist: () => { if (S.gold < 300) S.gold = 300; }
  },
  {
    id: 'repel',
    text: '黑鸦的反扑来了，把他们全部打倒。',
    tip: '按 Q 攻击移动，或用右键点敌人',
    check: () => (S.tutKills || 0) >= 2 + 3,
    assist: tutSpawnChapterWave
  },
  {
    id: 'airstrike',
    text: '空投已到位：点右下角天火图标，砸向敌方阵地。',
    tip: '第一章无法自建祭坛——这一发是指挥部直接给的',
    check: () => !!S.tutSeen.superCast,
    assist: tutGrantAirstrike
  }
];function tutRaidersLeft() {
  return S.units.filter(u => u.team === ENEMY && u.tutRaider && u.hp > 0 && !u.dead).length;
}
/* 第一章：直接空投一次天火（不要求建祭坛） */
function tutGrantAirstrike() {
  S.supersEnabled = true;
  S.superKey = 'fire';
  S.superCd = 0;
  updateSuperUI();
  Speech.say('指挥部空投了天火坐标——点右下角图标，砸向他们！', { urgent: true });
  toast('天火已空投：点右下角图标释放', 'warn', 'catapult');
  Sound.play('horn');
  const hud = document.getElementById('super-hud');
  if (hud) hud.classList.add('ready-pulse');
}
function tutSpawnChapterWave() {
  const spot = tutNearBase(7.5, -3.5);
  for (let i = 0; i < 3; i++) {
    const u = addUnit(i === 0 ? 'swordsman' : 'spearman', ENEMY,
      clamp(spot.x + i * 1.5, 1, MAP - 2), clamp(spot.y + i * 1.1, 1, MAP - 2));
    u.hp = u.maxHp * .5;
    u.tutProbe = true;
    const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
    if (keep) u.order = { type: 'attackMove', x: keep.x, y: keep.y };
  }
  Speech.say('他们又来了——顶住！', { urgent: true });
  toast('黑鸦反扑：3 名敌兵正在逼近', 'warn', 'sword');
}
function tutPeasantCount() {
  return S.units.filter(u => u.team === PLAYER && u.type === 'peasant' && u.hp > 0).length
    + (S.prod.keep.cur && S.prod.keep.cur.type === 'peasant' ? 1 : 0)
    + S.prod.keep.queue.filter(i => i.type === 'peasant').length;
}
function tutSteps() {
  return S.tutPlan === 'campaign' ? TUT_STEPS_CH1 : TUT_STEPS;
}
/* 独立教学局才会关掉 AI；战役第一章的引导不改变对局规则 */
function tutStandalone() {
  return !!S.tutorial && S.tutPlan !== 'campaign';
}
const TUT_STEP_SECONDS = 45;
const TUT_STEPS = [
  {
    id: 'move',
    text: '框选任意部队，然后点一下地面让他们前进。',
    tip: '左键拖框选中 · 点地面即前进（右键是攻击移动）',
    // 放宽：框选过 + 点过地面就算过；右键攻击移动同样算
    check: () => !!S.tutSeen.moveOrder || (!!S.tutSeen.selectAny && !!S.tutSeen.groundClick)
  },
  {
    id: 'gather',
    text: '选中农民，右键点一下金矿，他会自动往返采矿。',
    tip: '打仗需要钱：农民是唯一的稳定收入',
    need: ['gather'],
    check: () => !!S.tutSeen.gather
      || S.units.some(u => u.team === PLAYER && u.type === 'peasant' && u.order && u.order.type === 'gather')
  },
  {
    id: 'build',
    text: '【建造】页造农舍，【工事】页造圣泉。',
    tip: '农舍 +6 人口（建造页），圣泉 +4 民心（工事页）；没民心箭塔会哑火',
    need: ['buildDone'],
    check: () => playerHasBuilding('house') && playerHasBuilding('fountain')
  },
  {
    id: 'army',
    text: '造一座兵营，再训练 2 名长矛兵。',
    tip: '长矛兵克制骑兵，是前期主力',
    need: ['unitTrained'],
    check: () => playerHasBuilding('barracks') && tutArmy().length >= 2,
    assist: () => {
      // 人口/资源不够时给一点启动资金，避免「差 5 块钱」卡住
      if (S.gold < 400) S.gold = 400;
    }
  },
  {
    id: 'fight',
    text: '敌人来试探了！选中部队按 Q 攻击移动，消灭他们。',
    tip: 'Q = 攻击移动；右键点敌人也能直接下令',
    need: ['kill'],
    check: () => (S.tutKills || 0) >= 2,
    assist: tutSpawnProbes
  },
  {
    id: 'hero',
    text: '选中英雄看看技能，然后放一次超级武器。',
    tip: '点【科技】建祭坛 → 选天火 → 等冷却好点右下角图标',
    need: ['superCast'],
    check: () => !!S.tutSeen.superCast,
    assist: tutPrepHeroAndSuper
  },
  {
    id: 'victory',
    text: '推平那座黑鸦哨站，迎接最后的胜利！',
    tip: '全军压上，摧毁它就通关',
    need: ['kill'],
    check: () => tutOutpostDown(),
    assist: tutSpawnOutpost
  }
];
/* ---- 每一幕的舞台布置 ---- */
function tutNearBase(dx, dy) {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  const cx = keep ? keep.x : 9.65, cy = keep ? keep.y : 36.35;
  return { x: cx + dx, y: cy + dy };
}
function tutSpawnProbes() {
  // 两只残血敌军主动送上门，确保新手能打赢
  const spot = tutNearBase(6.5, 2.5);
  for (let i = 0; i < 2; i++) {
    const u = addUnit(i ? 'swordsman' : 'spearman', ENEMY,
      clamp(spot.x + i * 1.6, 1, MAP - 2), clamp(spot.y + i * 1.1, 1, MAP - 2));
    u.hp = 34; u.maxHp = u.maxHp;
    u.tutProbe = true;
    const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
    if (keep) u.order = { type: 'attackMove', x: keep.x, y: keep.y };
  }
  toast('两名残血敌军正在逼近，消灭他们！', 'warn', 'sword');
}
function tutPrepHeroAndSuper() {
  // 保证有英雄可看、有超武可放：缺什么补什么（不消耗玩家资源）
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  if (!keep) return;
  if (!S.units.some(u => u.team === PLAYER && u.type === 'hero' && u.hp > 0)) {
    addUnit('hero', PLAYER, keep.x + 2.2, keep.y + 2.6);
  }
  if (!S.supersEnabled) S.supersEnabled = true;
  if (!S.superKey) {
    S.superKey = (FACTIONS[S.faction] || FACTIONS.rose).super;
  }
  // 直接把超武建筑放到主堡旁（教程里不逼玩家再攒 300 金）
  const sup = SUPERS[S.superKey];
  if (sup && !playerHasBuilding(sup.building)) {
    for (let r = 3; r <= 8; r++) {
      let placed = false;
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(keep.x + Math.cos(a * Math.PI / 8) * r - 1), 0, MAP - 3);
        const ty = clamp(Math.round(keep.y + Math.sin(a * Math.PI / 8) * r - 1), 0, MAP - 3);
        if (!canPlace(sup.building, tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        const b = addBuilding(sup.building, tx, ty, PLAYER);
        b.constructed = true; b.progress = 1;
        placed = true; break;
      }
      if (placed) break;
    }
  }
  S.superCd = 0;
  updateSuperUI();
  toast('英雄与超武已就绪：选中英雄看技能，点右下角图标释放', 'warn', 'hero');
}
function tutSpawnOutpost() {
  const spot = tutNearBase(12, -4);
  for (let r = 0; r < 8; r++) {
    for (let a = 0; a < 12; a++) {
      const tx = clamp(Math.round(spot.x + Math.cos(a * Math.PI / 6) * r), 0, MAP - 2);
      const ty = clamp(Math.round(spot.y + Math.sin(a * Math.PI / 6) * r), 0, MAP - 2);
      if (!canPlace('tower', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
      const b = addBuilding('tower', tx, ty, ENEMY);
      b.constructed = true; b.progress = 1;
      b.hp = 260; b.maxHp = 260;
      b.tutOutpost = true;
      S.tutOutpostId = b.id;
      toast('黑鸦哨站已现身，推平它！', 'warn', 'castle');
      return;
    }
  }
}
function tutOutpostDown() {
  if (!S.tutOutpostId) return false;
  return !S.buildings.some(b => b.id === S.tutOutpostId && b.hp > 0 && !b.dead);
}
function tutArmy() {
  return S.units.filter(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned
    && u.type !== 'peasant' && u.type !== 'baseVehicle');
}
function tutReset() {
  if (!S.tutPlan) S.tutPlan = S.run === 'campaign' ? 'campaign' : 'skirmish';
  S.tutStep = 0;
  S.tutT = 0;
  S.tutSeen = {};
  S.tutKills = 0;
  S.tutTrained = {};
  S.tutFlags = {};
}
function tutEmit(name, data) {
  if (!S.tutorial) return;
  S.tutSeen = S.tutSeen || {};
  S.tutSeen[name] = true;
  if (name === 'unitTrained' && data && data.type) {
    S.tutTrained = S.tutTrained || {};
    S.tutTrained[data.type] = (S.tutTrained[data.type] || 0) + 1;
  }
  if (name === 'kill') S.tutKills = (S.tutKills || 0) + 1;
  tutEvaluate();
}
function tutStepDone(st) {
  if (!st) return true;
  try {
    if (st.need && !st.need.every(n => S.tutSeen && S.tutSeen[n])) return false;
    return st.check ? !!st.check() : true;
  } catch (_) { return false; }
}
function tutEvaluate() {
  if (!S.tutorial || S.mode !== 'playing') return;
  const STEPS = tutSteps();
  let guard = 0;
  while (guard++ < 16) {
    const st = STEPS[S.tutStep];
    if (!st) { tutFinish(); return; }
    if (!tutStepDone(st)) return;
    tutAdvance('done');
  }
}
function tutAdvance(reason) {
  if (!S.tutorial) return;
  const STEPS = tutSteps();
  const st = STEPS[S.tutStep];
  if (reason === 'skip') toast('已跳过这一步', '', 'scroll');
  else if (reason === 'timeout') toast('这一步停留太久，自动进入下一步', 'warn', 'scroll');
  S.tutStep++;
  S.tutT = 0;
  renderTutorial();
  const next = STEPS[S.tutStep];
  if (!next) { tutFinish(); return; }
  if (next.assist) { try { next.assist(); } catch (_) {} }
  toast(`教学 · ${next.text}`, '', 'scroll');
  Sound.play('ui');
  tutEvaluate();          // 新步骤若已满足（例如提前造好了）立即通过
}
function tutSkip() {
  if (!S.tutorial) return;
  tutAdvance('skip');
}
function tutFinish() {
  if (!S.tutorial || S.mode !== 'playing') return;
  S.tutorial = false;
  renderTutorial();
  if (S.tutPlan === 'campaign') {
    // 战役引导不自带结算：交给章节自己的胜负逻辑
    try { localStorage.setItem('ic.ch1guide', '1'); } catch (_) {}
    toast('引导结束！接下来就按自己的节奏打吧。', '', 'crest');
    Sound.play('horn');
    return;
  }
  toast('教学完成！你已经掌握采集、建造、出兵与进攻。', '', 'crest');
  Sound.play('horn');
  endGame(true);
}
/* 顶部常驻一行：当前任务 */
function renderTutTask(st) {
  const bar = document.getElementById('tut-task');
  if (!bar) return;
  const show = !!S.tutorial && !!st;
  bar.hidden = !show;
  if (!show) return;
  const idx = Math.min(S.tutStep + 1, tutSteps().length);
  const short = String(st.text || '').replace(/^[①②③④⑤⑥⑦]\s*/, '');
  bar.innerHTML = `<i>任务 ${idx}/${tutSteps().length}</i><span>${short}</span>`;
}
function tutDismissGuide() {
  if (!S.tutorial) return;
  S.tutorial = false;
  try { localStorage.setItem('ic.ch1guide', '1'); } catch (_) {}
  renderTutorial();
  toast('已关闭新手引导（可在开局菜单重新打开「教学」）', '', 'scroll');
}
function tutorialTick(dt) {
  if (!S.tutorial) return;
  if (S.mode !== 'playing') return;
  S.tutT = (S.tutT || 0) + dt;
  const st = tutSteps()[S.tutStep];
  const limit = (st && st.timeout) || TUT_STEP_SECONDS;
  if (S.tutT >= limit) tutAdvance('timeout');
  renderTutorial();
}
function renderTutorial() {
  const el = $('#tutorial-panel');
  if (!el) return;
  el.hidden = !S.tutorial;
  if (!S.tutorial) return;
  const STEPS = tutSteps();
  const total = STEPS.length;
  const st = STEPS[S.tutStep];
  const limit = (st && st.timeout) || TUT_STEP_SECONDS;
  const left = Math.max(0, Math.ceil(limit - (S.tutT || 0)));
  const collapsed = !!S.tutCollapsed && TOUCH_UI;
  if (collapsed) {
    el.classList.add('is-collapsed');
    el.innerHTML = `<div class="tut-mini"><b>当前任务</b><span>${st ? st.text : ''}</span>`
      + `<button id="tut-expand" type="button" class="tut-mini-btn">展开</button></div>`;
    renderTutTask(st);
    return;
  }
  el.classList.remove('is-collapsed');
  const rows = STEPS.map((x, i) =>
    `<div class="tut-step ${i < S.tutStep ? 'done' : i === S.tutStep ? 'now' : ''}"><span>${i < S.tutStep ? '✔' : i + 1}</span>${x.text}</div>`).join('');
  el.innerHTML = `<b>新手教学 <i class="tut-count">${Math.min(S.tutStep + 1, total)}/${total}</i></b>`
    + rows
    + (st ? `<div class="tut-tip">${st.tip || ''}</div>` : '')
    + `<div class="tut-foot"><span class="tut-timer">${left}s 后自动进入下一步</span>`
    + (TOUCH_UI
      ? `<button id="tut-collapse" type="button" class="tut-skip">收起</button>`
      : `<button id="tut-skip" type="button" class="tut-skip">跳过此步</button>`)
    + (S.tutPlan === 'campaign' ? `<button id="tut-dismiss" type="button" class="tut-skip tut-dismiss">关闭引导</button>` : '')
    + `</div>`;
  renderTutTask(st);
}
function fmtTime(s) {
  s = Math.max(0, Math.ceil(s));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/* ------------- audio ------------- */
/* ===== 战地播报（TTS）：分句给不同语速/音高，制造情绪起伏 ===== */
const Speech = {
  on: (() => { try { return localStorage.getItem('ic.tts') !== '0'; } catch (_) { return true; } })(),
  supported: (typeof window !== 'undefined') && 'speechSynthesis' in window,
  voice: null,
  pick() {
    if (!this.supported) return null;
    try {
      const vs = window.speechSynthesis.getVoices() || [];
      const zh = vs.filter(v => /zh|Chinese|中文|国/i.test(v.lang + ' ' + v.name));
      // 优先男声（战场指挥感），退回第一个中文声
      this.voice = zh.find(v => /male|男|Yun|Kai|Liang/i.test(v.name)) || zh[0] || null;
    } catch (_) { this.voice = null; }
    return this.voice;
  },
  cancel() { if (this.supported) { try { window.speechSynthesis.cancel(); } catch (_) {} } },
  /* text: 字符串；opts.urgent = 命令句（更快更高） */
  say(text, opts = {}) {
    if (!this.on || !this.supported || !text) return false;
    if (!this.voice) this.pick();
    // 按标点切句：让每句有自己的语气
    const parts = String(text).split(/(?<=[。！？!?；;])/).map(x => x.trim()).filter(Boolean);
    const list = parts.length ? parts : [String(text)];
    try {
      list.forEach((line, i) => {
        const u = new SpeechSynthesisUtterance(line);
        const bang = /[！!]/.test(line);
        const urgent = opts.urgent || bang;
        u.lang = 'zh-CN';
        u.rate = urgent ? 1.08 : .9;          // 命令句快，叙述句慢
        u.pitch = urgent ? 1.02 : .86;        // 命令句提亮，绝望句压低
        u.volume = 1;
        if (this.voice) u.voice = this.voice;
        if (i) u.text = '…' + line;            // 句间留一点停顿感
        window.speechSynthesis.speak(u);
      });
      return true;
    } catch (_) { return false; }
  }
};

/* ===== 程序化 BGM：简报低音号角 / 战斗战鼓（零素材、可随时停） ===== */
/* ===== 动态音乐系统（纯 WebAudio 合成，零外部文件）=====
   三条轨道：menu（史诗压迫）/ peace（凯尔特拨弦 + 管风琴）/ battle（军鼓 + 铜管）
   切换一律 1.2-1.8s 淡入淡出；阵营决定音色与和声（赤蔷薇亮、青杉圣咏、黑鸦三全音）。 */
const Music = {
  mode: null,
  cur: null,
  faction: 'rose',
  vol: (() => { try { const v = parseFloat(localStorage.getItem('ic.bgmVol')); return isNaN(v) ? .5 : v; } catch (_) { return .5; } })(),
  ac() { return Sound.ac; },
  setVolume(v) {
    this.vol = clamp(v, 0, 1);
    try { localStorage.setItem('ic.bgmVol', String(this.vol)); } catch (_) {}
    if (this.cur) this.cur.vol = this.vol;
  },
  /* 一条音轨的总线：音量 + 短延迟做空间感 */
  makeBus() {
    const ac = this.ac();
    const bus = ac.createGain();
    bus.gain.value = 0;
    const dry = ac.createGain(); dry.gain.value = .82;
    const d = ac.createDelay(.6); d.delayTime.value = .27;
    const fb = ac.createGain(); fb.gain.value = .2;
    const wet = ac.createGain(); wet.gain.value = .22;
    bus.connect(dry); dry.connect(ac.destination);
    bus.connect(d); d.connect(fb); fb.connect(d); d.connect(wet); wet.connect(ac.destination);
    return bus;
  },
  note(bus, f, t, dur, opts = {}) {
    const ac = this.ac(); if (!ac) return null;
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = opts.type || 'triangle';
    o.frequency.setValueAtTime(f, t);
    const fl = ac.createBiquadFilter();
    fl.type = 'lowpass';
    fl.frequency.setValueAtTime(opts.cutoff || 1800, t);
    if (opts.drop) fl.frequency.exponentialRampToValueAtTime(opts.cutoff * .45, t + dur);
    const v = opts.gain === undefined ? .12 : opts.gain;
    const atk = opts.attack === undefined ? .012 : opts.attack;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(v, t + atk);
    g.gain.exponentialRampToValueAtTime(.0008, t + dur);
    o.connect(fl); fl.connect(g); g.connect(bus);
    o.start(t); o.stop(t + dur + .05);
    return o;
  },
  noiseHit(bus, t, v, freq, dur) {
    const ac = this.ac(); if (!ac) return;
    const len = Math.max(1, Math.floor(ac.sampleRate * dur));
    const buf = ac.createBuffer(1, len, ac.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = ac.createBufferSource(); src.buffer = buf;
    const f = ac.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq;
    const g = ac.createGain(); g.gain.value = v;
    src.connect(f); f.connect(g); g.connect(bus); src.start(t);
  },
  stop(fade = 1.4) {
    const c = this.cur, ac = this.ac();
    this.cur = null; this.mode = null;
    if (!c || !ac) return;
    try {
      c.bus.gain.cancelScheduledValues(ac.currentTime);
      c.bus.gain.setValueAtTime(c.bus.gain.value, ac.currentTime);
      c.bus.gain.linearRampToValueAtTime(0, ac.currentTime + fade);
    } catch (_) {}
    clearInterval(c.timer);
    setTimeout(() => { try { c.bus.disconnect(); } catch (_) {} }, fade * 1000 + 120);
  },
  start(kind) {
    const ac = this.ac();
    if (!ac) return null;
    if (this.mode === kind && this.cur) return this.cur;
    this.stop(1.4);
    const bus = this.makeBus();
    const st = { kind, bus, timer: null, vol: this.vol };
    this.cur = st; this.mode = kind;
    bus.gain.setValueAtTime(0, ac.currentTime);
    bus.gain.linearRampToValueAtTime(this.vol * .055, ac.currentTime + 1.6);
    const f = this.faction;
    // 阵营音色
    const bright = f === 'rose' ? 1.25 : 1;
    const ominous = f === 'raven';
    const organish = f === 'pine';

    if (kind === 'menu') {
      // 主菜单：小调和弦 + 低音管风琴 + 心跳鼓
      const prog = [[146.83, 174.61, 220], [116.54, 146.83, 174.61], [130.81, 164.81, 196], [110, 130.81, 164.81]];
      let k = 0;
      const tick = () => {
        const t = ac.currentTime + .05;
        const ch = prog[k++ % prog.length];
        for (const f0 of ch) {
          this.note(bus, f0, t, 2.2, { type: organish ? 'sine' : 'sawtooth', gain: .1 * bright, attack: .5, cutoff: 900 });
          if (ominous) this.note(bus, f0 * 1.4142, t, 2.0, { type: 'sine', gain: .05, attack: .6, cutoff: 700 });
        }
        this.note(bus, 55, t, 2.4, { type: 'sine', gain: .09, attack: .4, cutoff: 300 });
        this.noiseHit(bus, t, .05, 300, .12);
      };
      tick();
      st.timer = setInterval(tick, 2100);
    } else if (kind === 'peace') {
      // 和平：凯尔特拨弦（竖琴/鲁特琴）+ 大提琴长音
      const scale = [293.66, 329.63, 392.0, 440.0, 493.88, 587.33];
      const drone = [73.42, 110];
      let k = 0;
      const tick = () => {
        const t = ac.currentTime + .03;
        // 每拍两下拨弦
        for (let b = 0; b < 2; b++) {
          const f0 = scale[(k * 2 + b * 3) % scale.length];
          this.note(bus, f0, t + b * .34, .5, { type: 'triangle', gain: .075, attack: .008, cutoff: 3200, drop: true });
        }
        k++;
        if (k % 4 === 0) {
          for (const f0 of drone) this.note(bus, f0, t, 2.6, { type: organish ? 'sine' : 'sawtooth', gain: .06, attack: .8, cutoff: 420 });
        }
        if (ominous && k % 8 === 0) this.note(bus, 103.83, t, 2.2, { type: 'sine', gain: .05, attack: .7, cutoff: 500 }); // 三全音阴影
      };
      tick();
      st.timer = setInterval(tick, 700);
    } else {
      // 交战：军鼓 + 铜管固定音型 + 定音鼓
      const scale = [146.83, 174.61, 220.0, 293.66, 349.23];
      let n = 0;
      const tick = () => {
        const t = ac.currentTime + .02;
        const I = Music.intensity || .5;
        const step = n++ % 16;
        if (step === 0 || step === 8) this.noiseHit(bus, t, .11, 900, .16);         // 定音鼓感
        if (step % 2 === 0) this.noiseHit(bus, t, .05 + I * .04, 2200, .09);        // 军鼓
        if (step % 2 === 0) {
          const f0 = scale[(step / 2) % scale.length] * (organish ? 1 : 1) * (ominous ? .5 : 1);
          this.note(bus, f0, t, .16, { type: organish ? 'sine' : 'sawtooth', gain: (.085 + I * .05) * bright, attack: .01, cutoff: 2400 });
          if (ominous) this.note(bus, f0 * 1.4142, t, .14, { type: 'sine', gain: .04, attack: .01, cutoff: 1600 });
        }
        if (I > .7 && step % 4 === 2) this.noiseHit(bus, t, .06, 1600, .07);
      };
      tick();
      st.timer = setInterval(tick, 150);
    }
    return st;
  },
  setIntensity(k) { this.intensity = clamp(k, 0, 1); },
  /* —— 兼容旧调用点 —— */
  menu() { return this.start('menu'); },
  peace() { return this.start('peace'); },
  battle() { return this.start('battle'); },
  horn() { return this.start('menu'); },
  epic(k) { this.setIntensity(k === undefined ? .6 : k); return this.start('battle'); },
  drums(k) { this.setIntensity(k === undefined ? .5 : k); return this.start('battle'); },
  organ() { return this.start('peace'); },
  pause() { if (this.mode) { this.saved = this.mode; this.stop(.5); } },
  resume() { if (this.saved) { const m = this.saved; this.saved = null; this.start(m); } }
};

const Sound = {
  volume: (() => { try { const v = parseFloat(localStorage.getItem('ic.sfxVol')); return isNaN(v) ? .7 : v; } catch (_) { return .7; } })(),
  ac: null, master: null, enabled: true, droneGain: null, last: {},
  init() {
    if (this.ac) { if (this.ac.state === 'suspended') this.ac.resume(); return; }
    try {
      this.ac = new (window.AudioContext || window.webkitAudioContext)();
      this.master = this.ac.createGain();
      try { this.master.gain.value = this.volume; } catch (_) {}
      this.master.gain.value = this.enabled ? .45 : 0;
      this.master.connect(this.ac.destination);
      const drone = this.ac.createGain(); drone.gain.value = .022; drone.connect(this.master);
      [73.42, 110, 146.83].forEach((f, i) => {
        const o = this.ac.createOscillator(), g = this.ac.createGain();
        o.type = i === 1 ? 'sine' : 'triangle';
        o.frequency.value = f; o.detune.value = i * 3 - 3; g.gain.value = i === 1 ? .5 : .3;
        o.connect(g); g.connect(drone); o.start();
      });
      this.droneGain = drone;
    } catch (e) { this.ac = null; }
  },
  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    try { localStorage.setItem('ic.sfxVol', String(this.volume)); } catch (_) {}
    if (this.master) this.master.gain.value = this.volume;
  },
  tone(f, d = .18, type = 'sine', v = .12, slide = 0, delay = 0) {
    if (!this.ac || !this.enabled) return;
    const t = this.ac.currentTime + delay;
    const o = this.ac.createOscillator(), g = this.ac.createGain();
    o.type = type; o.frequency.setValueAtTime(f, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(30, f + slide), t + d);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + .01);
    g.gain.exponentialRampToValueAtTime(.0001, t + d);
    o.connect(g); g.connect(this.master); o.start(t); o.stop(t + d + .03);
  },
  noise(d = .2, v = .15, freq = 1200, delay = 0) {
    if (!this.ac || !this.enabled) return;
    const t = this.ac.currentTime + delay;
    const len = Math.floor(this.ac.sampleRate * d);
    const buf = this.ac.createBuffer(1, len, this.ac.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = this.ac.createBufferSource(); src.buffer = buf;
    const f = this.ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = freq;
    const g = this.ac.createGain(); g.gain.value = v;
    src.connect(f); f.connect(g); g.connect(this.master); src.start(t);
  },
  play(name) {
    if (!this.enabled) return;
    const now = performance.now();
    // 硬节流：同名音效 50ms 内只响一次
    if (now - (this.last[name] || 0) < 50) return;
    this.last[name] = now;
    switch (name) {
      case 'ui': this.tone(520, .05, 'sine', .035); break;
      case 'metal': this.tone(1860, .07, 'square', .028, -260); this.tone(2480, .05, 'triangle', .02, -400, .012); this.noise(.05, .05, 4200); break;
      case 'flesh': this.tone(150, .1, 'sine', .07, -60); this.noise(.07, .05, 700); break;
      case 'bow': this.noise(.09, .06, 2600); this.tone(760, .06, 'sine', .02, -420); break;
      case 'crossbow': this.tone(1200, .03, 'square', .03, -300); this.noise(.05, .05, 3200, .01); break;
      case 'death': this.tone(320, .16, 'sawtooth', .05, -180); this.noise(.12, .04, 1500, .05); break;
      case 'crack': this.noise(.08, .05, 1100); this.tone(240, .06, 'square', .02, -60); break;
      case 'collapse': this.tone(70, .55, 'sine', .11, -34); this.noise(.5, .09, 900); this.noise(.3, .05, 2400, .12); break;
      case 'slam': this.tone(52, .3, 'sine', .13, -18); this.noise(.18, .08, 420); break;
      case 'coin': this.tone(1580, .05, 'triangle', .035); this.tone(2120, .07, 'triangle', .028, 0, .045); break;
      case 'built': this.tone(392, .12, 'triangle', .05); this.tone(523, .16, 'triangle', .05, 0, .1); this.tone(659, .22, 'triangle', .045, 0, .2); break;
      case 'siren':                       // 空袭/警报：两声下滑长音
        this.tone(880, .5, 'sawtooth', .05, -420);
        this.tone(660, .55, 'sawtooth', .045, -300, .5);
        this.noise(.35, .05, 900, .1);
        break;
      case 'report': this.tone(1320, .04, 'square', .025); this.tone(1760, .06, 'square', .022, 0, .04); break;
      case 'radioOpen':
        this.noise(.22, .05, 2600);
        this.tone(880, .09, 'sine', .05);
        this.tone(1320, .12, 'sine', .04, 0, .07);
        break;
      case 'radioClose':
        this.tone(660, .1, 'sine', .04, -180);
        this.noise(.14, .035, 1800);
        break;
      case 'type':
        this.tone(1800 + Math.random() * 400, .012, 'square', .012);
        break;
      case 'coin': this.tone(1046, .09, 'sine', .045); this.tone(1568, .12, 'sine', .03, 0, .05); break;
      case 'sword': this.noise(.08, .045, 2400); this.tone(190, .1, 'triangle', .02, -40); break;
      case 'bow': this.tone(360, .08, 'triangle', .012, -100); this.noise(.1, .012, 2800); break;
      case 'hit': this.noise(.06, .03, 1100); break;
      case 'build': this.tone(392, .09, 'triangle', .05); this.tone(523, .14, 'triangle', .045, 0, .08); break;
      case 'buildStart':
        this.noise(.07, .045, 1900);
        this.tone(330, .1, 'triangle', .04);
        this.tone(440, .16, 'triangle', .035, 0, .07);
        break;
      case 'buildCancel':
        this.tone(294, .16, 'triangle', .05, -120);
        this.noise(.12, .04, 650);
        break;
      case 'buildPlace':
        this.noise(.2, .13, 700);
        this.tone(104, .24, 'sine', .1, -24);
        this.tone(392, .28, 'triangle', .05);
        this.tone(523, .36, 'triangle', .045, 0, .08);
        this.tone(659, .48, 'triangle', .04, 0, .16);
        break;
      case 'horn':
        [196, 246.94, 293.66].forEach((f, i) => {
          this.tone(f, 1.2, 'sawtooth', .025, 0, i * .13);
          this.tone(f / 2, 1.4, 'triangle', .02, 0, i * .13);
        });
        break;
      case 'boom': this.noise(.5, .24, 500); this.tone(65, .4, 'sine', .12, -20); break;
      case 'victory':
        [392, 493.88, 587.33, 783.99].forEach((f, i) => this.tone(f, .9, 'triangle', .06, 0, i * .16));
        break;
      case 'defeat':
        [196, 174.61, 146.83, 110].forEach((f, i) => this.tone(f, 1.1, 'triangle', .055, -8, i * .2));
        break;
      case 'hornlow': this.tone(98, .5, 'triangle', .06, 0); break;
    }
  },
  ambient(dt) {
    if (!this.ac || !this.enabled || this.muted) return;
    S.ambient -= dt;
    if (S.ambient <= 0) {
      S.ambient = rnd(5, 9);
      const scale = [146.83, 174.61, 196, 220, 261.63, 293.66];
      const f = scale[Math.floor(Math.random() * scale.length)];
      this.tone(f, rnd(1.3, 2.2), 'sine', .025);
    }
  }
};

/* ------------- unit voices ------------- */
const Voice = {
  base: 'audio/voices/',
  files: {
    select: ['select_01.wav', 'select_02.wav', 'select_03.wav'],
    move: ['move_01.wav', 'move_02.wav', 'move_03.wav'],
    attack: ['attack_01.wav', 'attack_02.wav', 'attack_03.wav'],
    hit: ['hit_01.wav', 'hit_02.wav', 'hit_03.wav']
  },
  pitch: {
    peasant: 1.12, spearman: .98, swordsman: .94, crossbowman: 1.0,
    archer: 1.04, knight: .86, hero: .78, halberdier: .9,
    priest: 1.06, assassin: .92, shaman: .88,
    ram: .72, catapult: .7, scorpion: .82
  },
  cache: {}, playing: new Set(), active: 0, last: {}, lastPick: {},
  preload() {
    for (const cat in this.files) {
      for (const file of this.files[cat]) {
        const path = this.base + cat + '/' + file;
        if (this.cache[path]) continue;
        const a = new Audio(path);
        a.preload = 'auto';
        a.load();
        this.cache[path] = a;
      }
    }
  },
  play(cat, unit, opts = {}) {
    if (!Sound.enabled || S.muted) return;
    const list = this.files[cat];
    if (!list) return;
    const now = performance.now();
    const cooldown = { hit: 2.2, attack: 4.0, move: .34, select: .3 }[cat] || .4;
    if (now - (this.last[cat] || 0) < cooldown) return;
    if (this.active >= 2) return;
    if (unit && Number.isFinite(unit.x)) {
      const sp = worldToScreen(unit.x, unit.y);
      if (sp.x < -120 || sp.x > VW + 120 || sp.y < -120 || sp.y > VH + 120) return;
      const screenDist = Math.hypot(sp.x - VW / 2, sp.y - VH / 2);
      opts.screenDist = screenDist;
    }
    this.last[cat] = now;

    let idx = Math.floor(Math.random() * list.length);
    if (list.length > 1 && idx === this.lastPick[cat]) idx = (idx + 1) % list.length;
    this.lastPick[cat] = idx;

    const path = this.base + cat + '/' + list[idx];
    const a = new Audio(path);
    a.preload = 'auto';
    let vol = .5;
    if (opts.screenDist != null) vol *= clamp(1.12 - opts.screenDist / Math.max(620, Math.max(VW, VH) * .82), .22, 1);
    if (unit && unit.team === ENEMY) vol *= .7;
    a.volume = clamp(vol, 0, 1);

    let rate = (this.pitch[unit?.type] || 1) * (opts.rate || 1);
    if (unit && unit.team === ENEMY) rate *= .9;
    a.playbackRate = clamp(rate, .6, 1.5);
    a.preservesPitch = false;
    if ('webkitPreservesPitch' in a) a.webkitPreservesPitch = false;

    this.active++;
    this.playing.add(a);
    const done = () => {
      this.active = Math.max(0, this.active - 1);
      this.playing.delete(a);
      a.onended = null;
      a.onerror = null;
    };
    a.onended = done;
    a.onerror = done;
    const promise = a.play();
    if (promise && promise.catch) promise.catch(err => {
      this.lastError = (err && (err.name + ': ' + err.message)) || String(err);
      done();
    });
  },
  stopAll() {
    for (const a of this.playing) {
      try { a.pause(); } catch (e) {}
    }
    this.playing.clear();
    this.active = 0;
  }
};

/* ------------- world ------------- */
let seed = seeded(1337);

function addBuilding(type, tx, ty, team, opts = {}) {
  const d = B[type];
  let hp = team === ENEMY ? Math.round(d.hp * (1 + ((S.enemyMods?.hp || 1) - 1) * .55)) : d.hp;
  if (team === PLAYER && ['tower', 'wall', 'ballista', 'watchtower'].includes(type)) hp = Math.round(hp * modVal('towerHpMul'));
  const b = {
    id: S.uid++, kind: 'building', type, team, tx, ty, w: d.w, d: d.d,
    x: tx + d.w / 2, y: ty + d.d / 2, hp, maxHp: hp, rally: null,
    attackCd: rnd(0, .8), healCd: rnd(0, .5), scan: 0, target: null, flash: 0, phase: rnd(0, 6),
    incomeCd: rnd(.2, 1), blessCd: rnd(.5, 1.5),
    garrison: [], garrisonCd: rnd(0, .6),
    constructed: !opts.underConstruction, progress: opts.underConstruction ? 0 : 1,
    dead: false
  };
  S.buildings.push(b);
  // 建筑已经进入碰撞表，此时推人才能找到真正的空地
  if (S.units && S.units.length) nudgeUnitsOut(tx, ty, d.w, d.d);
  if (team === ENEMY) {
    S.aiTimes = S.aiTimes || {};
    if (!S.aiTimes[type]) S.aiTimes[type] = Math.round(S.time);
  }
  if (team === PLAYER && !opts.underConstruction) armSuperForBuilding(type);
  return b;
}
function addUnit(type, team, x, y) {
  const _naval = !!(U[type] && U[type].naval);
  const d = U[type];
  let hp = team === ENEMY ? Math.round(d.hp * (S.enemyMods?.hp || 1)) : team === ALLY ? d.hp : Math.round(d.hp * playerHpMul(type) * unitHpFactionMul(type));
  const u = {
    id: S.uid++, kind: 'unit', type, team, x, y,
    hp, maxHp: hp, order: null, target: null,
    attackCd: rnd(0, .45), attackAnim: 0, gather: null, carrying: 0,
    gatherTimer: 0, moving: false, facing: 1, flash: 0, phase: rnd(0, 9),
    cleaveCd: 0, lastHurt: -99, healTimer: rnd(0, 1.2),
    rank: 1, xp: 0, kills: 0, garrisoned: null,
    scan: 0, home: { x, y }, dead: false, teamId: teamIdForTeam(team)
  };
  u.naval = _naval;
  u.air = !!(U[type] && U[type].air);
  u.boss = !!(U[type] && U[type].boss);
  u.bossMinion = !!(U[type] && U[type].bossMinion);
  if (u.boss) { u.maxHp = U[type].hp; u.hp = u.maxHp; }   // Boss 血量不吃章节加成
  if (u.naval) u.cargo = [];
  S.units.push(u);
  pushOutOfBuildings(u);
  return u;
}
function addGold(tx, ty) {
  S.goldNodes.push({
    id: S.uid++, kind: 'gold', x: tx + 1, y: ty + 1, tx, ty,
    amount: 1500, max: 1500, phase: rnd(0, 9)
  });
}
function addTree(x, y, variant) {
  S.trees.push({ x, y, variant, size: rnd(.75, 1.2), phase: rnd(0, 9) });
}

/* ------------- skirmish setup ------------- */
function findKeepSpot(cx, cy) {
  for (let r = 0; r <= 10; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const tx = clamp(Math.round(cx + dx - 1.5), 0, MAP - 3);
        const ty = clamp(Math.round(cy + dy - 1.5), 0, MAP - 3);
        if (canPlace('keep', tx, ty, { ignoreBuildRadius: true })) return { tx, ty };
      }
    }
  }
  return null;
}
function clearKeepArea(tx, ty) {
  const w = B.keep.w, d = B.keep.d;
  S.trees = S.trees.filter(t => !(t.x > tx - .8 && t.x < tx + w + .8 && t.y > ty - .8 && t.y < ty + d + .8));
  S.props = S.props.filter(p => !(p.x > tx - .8 && p.x < tx + w + .8 && p.y > ty - .8 && p.y < ty + d + .8));
}
function spawnSkirmishStart() {
  const cfg = S.skirmish || { gold: 2000, inf: 4, supers: true };
  if (S.spawnSites) return spawnSkirmishRoster(cfg);
  const pSpot = findKeepSpot(8.5, 32.5);
  const eSpot = findKeepSpot(S.enemySite.x + 1.5, S.enemySite.y + 1.5);
  if (pSpot) { clearKeepArea(pSpot.tx, pSpot.ty); addBuilding('keep', pSpot.tx, pSpot.ty, PLAYER); }
  else addUnit('baseVehicle', PLAYER, 9.65, 36.35);
  if (eSpot) { clearKeepArea(eSpot.tx, eSpot.ty); addBuilding('keep', eSpot.tx, eSpot.ty, ENEMY); }
  else addUnit('baseVehicle', ENEMY, S.enemySite.x + 2.55, S.enemySite.y + 5.8);

  const roster = ['spearman', 'swordsman', 'archer', 'crossbowman'];
  const n = clamp(cfg.inf | 0, 0, 12);
  for (const team of [PLAYER, ENEMY]) {
    const keep = S.buildings.find(b => b.team === team && b.type === 'keep');
    const cx = keep ? keep.x : (team === PLAYER ? 9.65 : S.enemySite.x + 1.5);
    const cy = keep ? keep.y + 1.6 : (team === PLAYER ? 36.35 : S.enemySite.y + 4);
    for (let i = 0; i < n; i++) {
      const a = (i / Math.max(1, n)) * Math.PI * 2 + (team === ENEMY ? .45 : 0);
      const rr = 2.3 + (i % 2) * .8;
      const type = roster[i % roster.length];
      const u = addUnit(type, team, cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
      u.order = { type: 'move', x: cx + Math.cos(a) * (rr + 1.5), y: cy + Math.sin(a) * (rr + 1.5) };
    }
  }
  if (S.tutorial) {
    const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
    const cx = keep ? keep.x : 9.65, cy = keep ? keep.y : 36.35;
    for (let i = 0; i < 2; i++) addUnit('peasant', PLAYER, cx - 1.4 + i * 1.2, cy + 2.4);
    // 第一步要「框选初始部队」：给一支能立刻指挥的小队
    const starter = ['spearman', 'spearman', 'swordsman', 'archer'];
    starter.forEach((type, i) => {
      const a = (i / starter.length) * Math.PI * 2;
      addUnit(type, PLAYER, cx + Math.cos(a) * 2.6, cy + 2.6 + Math.sin(a) * 2.0);
    });
    // 教程不预置兵营：第 4 步要求玩家自己造一座
  }
  if (!S.buildings.some(b => b.type === 'keep')) {
    setTimeout(() => toast('开局落位失败，已退化为基地车开局：请先展开基地。', 'warn', 'workshop'), 1200);
  }
}

/* Multi-base start: one keep (or base vehicle) per filled slot, placed on the
   symmetric sites, with the same number of starting troops for every side. */
function spawnSkirmishRoster(cfg) {
  const pt = playerTeamOf(S.slots);
  const roster = ['spearman', 'swordsman', 'archer', 'crossbowman'];
  const n = clamp(cfg.inf | 0, 0, 12);
  for (const site of S.spawnSites) {
    const slot = S.slots[site.slot];
    if (!slot || slot.owner === 'empty') continue;
    const team = slot.owner === 'player' ? PLAYER : (slot.team === pt ? ALLY : ENEMY);
    const spot = findKeepSpot(site.x, site.y);
    if (spot) {
      clearKeepArea(spot.tx, spot.ty);
      const b = addBuilding('keep', spot.tx, spot.ty, team);
      b.teamId = slot.team;
      if (team === ENEMY && slot.ai && slot.ai.ai2) b.ai2 = true;
    } else {
      const u = addUnit('baseVehicle', team, site.x + .5, site.y + 2.5);
      u.teamId = slot.team;
      if (team === ENEMY && slot.ai && slot.ai.ai2) u.ai2 = true;
    }
    const keep = S.buildings.find(b => b.team === team && b.type === 'keep' && Math.hypot(b.x - site.x, b.y - site.y) < 12);
    const cx = keep ? keep.x : site.x, cy = keep ? keep.y + 1.6 : site.y + 2;
    for (let i = 0; i < n; i++) {
      const a = (i / Math.max(1, n)) * Math.PI * 2 + (team === PLAYER ? 0 : .45);
      const rr = 2.3 + (i % 2) * .8;
      const u = addUnit(roster[i % roster.length], team, cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
      u.teamId = slot.team;
      if (team === ENEMY && slot.ai && slot.ai.ai2) u.ai2 = true;
      u.order = { type: 'move', x: cx + Math.cos(a) * (rr + 1.5), y: cy + Math.sin(a) * (rr + 1.5) };
    }
  }
  if (!S.buildings.some(b => b.type === 'keep')) {
    setTimeout(() => toast('开局落位失败，已退化为基地车开局：请先展开基地。', 'warn', 'workshop'), 1200);
  }
}

/* ===== 6. ECONOMY & BUILD ===== */
function resetWorld() {
  try { ensureTechInB(); } catch (e) { console.warn('[tech] ensureTechInB failed', e); }
  seed = seeded(0x51C0FFEE + S.diffKey.length * 7717 + S.campaignLevel * 104729);
  refreshUnlocked();
  S.units = []; S.buildings = []; S.goldNodes = []; S.trees = []; S.props = [];
  S.projs = []; S.particles = []; S.floats = []; S.superFx = []; S.corpses = [];
  S.selected = []; S.selectedBuilding = null; S.inspect = null;
  S.groups = {};
  Voice.stopAll();
  S.placing = null; S.drag = null; S.time = 0;
  S.gold = S.run === 'skirmish' && S.skirmish ? S.skirmish.gold : CAMPAIGN_GOLD;
  if (S.diffKey === 'squire') S.gold = Math.round(S.gold * 1.2);   // 新手：起手资金 +20%
  S.prod = { keep: { cur: null, queue: [] }, barracks: { cur: null, queue: [] }, workshop: { cur: null, queue: [] } };
  S.perf = { path: 0, sep: 0, pathReq: 0, pathDef: 0, pathCool: 0, pushChecks: 0, sepMs: 0, pushMs: 0, frames: 0 };
  S.aiTimes = {}; S.aiTrace = [];
  S.crateStats = { scans: 0, dispatches: 0, aborts: 0, picksPlayer: 0, picksEnemy: 0, picksAlly: 0, picksDispatched: 0, picksFree: 0, riskSpawns: 0, riskPicks: 0, dogPicks: 0 };
  S.milStats = { calls: 0, made: 0 };
  S.smartStats = { peasantKills: 0, playerBuildingsLost: 0 };
  S.crateAborts = { combat: 0, gone: 0, timeout: 0 };
  S.pathBudget = 4;
  S.buildQ = { cur: null, queue: [] };
  S.faith = { prod: 0, cost: 0, ratio: 1, gap: 0 }; S.faithT = 0;
  S.enemyChest = 600;
  S.tech = {}; S.superCd = 0; S.superKey = null; S.superAim = false; S.forceAim = false; S.aiPrimary = null; S.radar = false; S.helpMark = null;
  S.stats = { kills: 0, losses: 0, gathered: 0 };
  seedRngs(S.seed || 0xC0FFEE);
  S.tick = 0;
  S.mvp = { kills: 0, dmgB: 0, gold: 0 };
  S.campFired = {};
  S.campCd = null;
  S.poison = false;
  S.lastKiller = null;
  const L = currentLevel();
  S.faction = (S.run === 'skirmish' && S.skirmish && FACTIONS[S.skirmish.faction]) ? S.skirmish.faction : 'rose';
  // A skirmish keeps the roster the player configured; campaign always uses the default.
  if (S.run !== 'skirmish' || !S.slots || S.slots.length !== 4) S.slots = defaultSlots(S.faction);
  S.slotErrors = validateSlots(S.slots);
  if (S.seed === undefined) {
    const qs = new URLSearchParams(location.search).get('seed');
    S.seed = qs ? (parseInt(qs, 10) | 0) : 0xC0FFEE;
  }
  S.supersEnabled = !(S.run === 'skirmish' && S.skirmish) || !!S.skirmish.supers;
  if (S.run === 'skirmish') {
    const pick = S.skirmish && S.skirmish.map;
    if (pick && pick !== 'random' && MAP_THEMES[pick]) S.mapTheme = pick;
    else {
      const themes = Object.keys(MAP_THEMES);
      S.mapTheme = themes[Math.floor(Math.random() * themes.length)];
    }
  } else {
    S.mapTheme = L.map || 'border';
  }
  // 3-4 个基地时改用对称出生点；1v1（默认）仍走原来的单点布局。
  S.spawnSites = skirmishSpawnSites();
  // 每局从几个远处营地中抽取一个，避免黑鸦主堡永远出现在同一个角落。
  S.enemySite = ENEMY_SITES[Math.floor(Math.random() * ENEMY_SITES.length)];
  S.secondSite = null;
  S.aiSecond = null;
  const allyChoices = ALLY_SITES.filter(s =>
    Math.hypot(s.x - S.enemySite.x, s.y - S.enemySite.y) > 13
    && Math.hypot(s.x - 7, s.y - 31) > 18);
  S.allySite = allyChoices.length
    ? allyChoices[Math.floor(Math.random() * allyChoices.length)]
    : ALLY_SITES[0];
  // After the third map, a second Black Raven commander enters the field.
  if (S.run === 'campaign' && S.campaignLevel >= 3) {
    const choices = ENEMY_SITES.filter(s =>
      Math.hypot(s.x - 7, s.y - 31) > 22
      && Math.hypot(s.x - S.enemySite.x, s.y - S.enemySite.y) > 14
      && (!S.allyEnabled || Math.hypot(s.x - S.allySite.x, s.y - S.allySite.y) > 12));
    S.secondSite = choices.length ? choices[Math.floor(Math.random() * choices.length)]
      : (ENEMY_SITES.find(s => Math.hypot(s.x - S.enemySite.x, s.y - S.enemySite.y) > 12) || ENEMY_SITES[0]);
    S.aiSecond = new AIPlayer({ slot: 2, team: ENEMY, ai2: true, kind: 'second', teamId: 3, difficulty: 'knight' });
  }
  S.enemyMods = { ...L.mods };
  S.wave = { n: 0, timer: Math.max(30, enemyWaveDiff().first + L.firstAdd) };
  // 战术模式下，两个敌对 AI 强制不同阵营：一攻一守 / 一正一奇
  if (S.run === 'skirmish' && S.aiPersonality === 'smart') {
    const pt = playerTeamOf(S.slots);
    const hostiles = S.slots.filter(x => x && x.owner === 'ai' && x.team !== pt);
    if (hostiles.length > 1) {
      const first = hostiles[0].faction;
      const rotate = { rose: 'pine', pine: 'raven', raven: 'rose' };
      for (let i = 1; i < hostiles.length; i++) {
        if (hostiles[i].faction === hostiles[i - 1].faction) {
          hostiles[i].faction = rotate[hostiles[i - 1].faction] || 'pine';
        }
      }
    }
  }
  // One AIPlayer instance per roster slot that is run by a computer.
  for (const slot of S.slots) slot.ai = null;
  S.aiPrimary = null; S.aiAlly = null;
  if (S.run === 'skirmish') {
    const pt = playerTeamOf(S.slots);
    let hostile = 0;
    S.slots.forEach((slot, idx) => {
      if (!slot || slot.owner !== 'ai') return;
      if (slot.team === pt) {
        S.aiAlly = new AIPlayer({ slot: idx, team: ALLY, kind: 'ally', teamId: slot.team, faction: slot.faction, difficulty: slot.difficulty });
        slot.ai = S.aiAlly;
      } else if (hostile++ === 0) {
        S.aiPrimary = new AIPlayer({ slot: idx, team: ENEMY, kind: 'primary', teamId: slot.team, faction: slot.faction, difficulty: slot.difficulty });
        slot.ai = S.aiPrimary;
      } else {
        S.aiSecond = new AIPlayer({ slot: idx, team: ENEMY, ai2: true, kind: 'second', teamId: slot.team, faction: slot.faction, difficulty: slot.difficulty });
        slot.ai = S.aiSecond;
      }
    });
    S.allyEnabled = !!S.aiAlly;
  } else {
    S.aiPrimary = new AIPlayer({ slot: 1, team: ENEMY, kind: 'primary', faction: (S.slots[1] && S.slots[1].faction) || 'raven', difficulty: (S.slots[1] && S.slots[1].difficulty) || 'knight' });
    S.slots[1].ai = S.aiPrimary;
    if (S.allyEnabled) {
      S.aiAlly = new AIPlayer({ slot: 3, team: ALLY, kind: 'ally' });
      S.slots[3].ai = S.aiAlly;
    }
  }
  if (!S.aiPrimary) S.aiPrimary = new AIPlayer({ slot: -1, team: ENEMY, kind: 'primary', difficulty: 'knight' });
  S.aiPrimary.super = (S.run === 'skirmish' && S.supersEnabled)
    ? (S.aiPersonality === 'smart'
      ? { key: (FACTIONS[S.aiPrimary.faction] || FACTIONS.raven).super, timer: 90, built: false }
      : { key: ['fire', 'storm', 'plague'][Math.floor(Math.random() * 3)], timer: 90, built: false })
    : null;
  // S.teams is the runtime roster: config slots plus the commander driving each of them.
  S.teams = S.slots;
  if (S.aiSecond) {
    const slot = S.slots.find(x => x.ai === S.aiSecond);
    if (!slot) { S.slots[2] = { owner: 'ai', faction: 'raven', team: 3, ai: S.aiSecond }; }
  }
  S.slots[0].ai = null;
  S.lastUnderAttack = -99;
  S.tour = null; S.keys = {}; S.hover = null;
  S.uid = 1;
  S.crates = []; S.crateTimer = 22 + rnd(0, 8);
  S.props = S.props.filter(p => p.kind !== 'rubble');

  // Both sides start bare: one mobile base vehicle, no pre-built structures or army.
  const eb = S.enemySite;
  // The campaign ally column spawns here; in skirmish the ally comes from the roster.
  if (S.allyEnabled && S.run !== 'skirmish') {
    const ab = S.allySite;
    addBuilding('keep', ab.x, ab.y, ALLY);
    addBuilding('barracks', ab.x, ab.y + 3, ALLY);
    addBuilding('house', ab.x + 4, ab.y + 2, ALLY);
    addBuilding('tower', ab.x + 4, ab.y + 6, ALLY);
    addUnit('spearman', ALLY, ab.x + 2.2, ab.y - 1.2);
    addUnit('archer', ALLY, ab.x + 3.1, ab.y - 0.4);
    addUnit('swordsman', ALLY, ab.x - 1.4, ab.y + 2.2);
  }

  // gold veins
  const theme = MAP_THEMES[S.mapTheme] || MAP_THEMES.border;
  for (const [gx, gy] of theme.gold) addGold(gx, gy);
  if (theme.richGold) {
    for (const g of S.goldNodes) { g.amount = Math.round(g.amount * 2.5); g.max = Math.round((g.max || g.amount) * 2.5); }
  }
  // 多出生点：给每个新基地补齐同等数量的近矿，避免位置差异变成经济差异。
  if (S.spawnSites && !theme.noOuterGold) {
    for (const site of S.spawnSites) {
      const near = S.goldNodes.filter(g => Math.hypot(g.x - site.x, g.y - site.y) < 9).length;
      const offsets = [[4, -1], [1, 4], [-3, 3]];
      for (let k = near; k < 2; k++) {
        const off = offsets[k % offsets.length];
        const tx = Math.round(site.x + off[0]), ty = Math.round(site.y + off[1]);
        if (!inMap(tx, ty)) continue;
        if (S.goldNodes.some(g => Math.abs(g.tx - tx) < 3 && Math.abs(g.ty - ty) < 3)) continue;
        addGold(tx, ty);
      }
    }
  }

  generateTerrain();

  // forests and rocks
  const clusters = theme.forests;
  for (const [cx, cy, count] of clusters) {
    for (let i = 0; i < count * 4; i++) {
      const x = cx + rnd(-3.4, 3.4), y = cy + rnd(-3.4, 3.4);
      if (!inMap(x, y)) continue;
      if (Math.hypot(x - 8.5, y - 32.5) < 5.3) continue;
      if (S.allyEnabled && Math.hypot(x - (S.allySite.x + 1.5), y - (S.allySite.y + 1.5)) < 4.8) continue;
      if (Math.hypot(x - (S.enemySite.x + 1.5), y - (S.enemySite.y + 1.5)) < 6.2) continue;
      if (Math.hypot(x - 22, y - 22) < 2.3) continue;
      if (S.goldNodes.some(g => Math.hypot(x - g.x, y - g.y) < 2.1)) continue;
      if (terrainAt(x, y)) continue;
      addTree(x, y, Math.floor(seed() * 3));
    }
  }
  for (let i = 0; i < Math.floor(MAP * 2); i++) {
    const edge = Math.floor(seed() * 4);
    let x, y;
    if (edge === 0) { x = rnd(0, 5); y = rnd(0, MAP); }
    else if (edge === 1) { x = rnd(MAP - 5, MAP); y = rnd(0, MAP); }
    else if (edge === 2) { x = rnd(0, MAP); y = rnd(0, 4); }
    else { x = rnd(0, MAP); y = rnd(MAP - 4, MAP); }
    addTree(x, y, Math.floor(seed() * 3));
  }
  for (let i = 0; i < Math.floor(MAP * .85); i++) {
    const x = rnd(3, MAP - 3), y = rnd(3, MAP - 3);
    if (S.buildings.some(b => x > b.tx - 1 && x < b.tx + b.w + 1 && y > b.ty - 1 && y < b.ty + b.d + 1)) continue;
    if (S.goldNodes.some(g => Math.hypot(x - g.x, y - g.y) < 2.2)) continue;
    if (terrainAt(x, y)) continue;
    S.props.push({ kind: 'prop', type: seed() < .65 ? 'rock' : 'shrub', x, y, size: rnd(.6, 1.15) });
  }
  if (theme.ruin) {
    S.props.push({ kind: 'ruin', type: 'ruin', x: 22, y: 22, size: 1 });
    S.props.push({ kind: 'column', type: 'column', x: 20.3, y: 23.2, size: .95 });
    S.props.push({ kind: 'column', type: 'column', x: 23.7, y: 20.4, size: .8 });
  }
  if (S.mapTheme === 'highland' || S.mapTheme === 'throne') {
    for (const [x, y] of [[14.2, 25.2], [30.2, 19.2], [27.4, 28.6], [18.4, 8.2]]) {
      if (!terrainAt(x, y)) S.props.push({ kind: 'column', type: 'column', x, y, size: rnd(.72, 1.05) });
    }
  }

  // 中立科技建筑：代码已就位，但渲染层仍有未处理的 B[type] 兜底，本轮先关闭开关
  const TECH_ENABLED = true;
  if (TECH_ENABLED) {
    try { spawnTechBuildings(MAP_THEMES[S.mapTheme] || MAP_THEMES.border); } catch (e) { console.warn('[tech] spawn failed', e); }
    try { spawnTechGuards(); } catch (e) { console.warn('[tech] guards failed', e); }
  }

  // 战役：双方各只有一辆基地车；遭遇战：双方各有一座已完工主堡 + 设定数量的初始步兵。
  if (S.run === 'skirmish') {
    spawnSkirmishStart();
  } else {
    if (S.campaignLevel === 0 && S.run === 'campaign') setupChapterOneOpening();
    else addUnit('baseVehicle', PLAYER, 9.65, 36.35);
    addUnit('baseVehicle', ENEMY, eb.x + 2.55, eb.y + 5.8);
    if (S.aiSecond && S.secondSite) {
      const u = addUnit('baseVehicle', ENEMY, S.secondSite.x + 2.55, S.secondSite.y + 5.8);
      u.ai2 = true;
    }
  }

  paintMap();
  updateHud(true);
}
/* ===== P2P 联机（第一阶段：手动信令 + Lockstep） ===== */
let NET_DELAY = 3;            // 输入缓冲：指令提前 N tick 下发（房主下发，双方一致）
const NET_DIGEST_EVERY = 100; // 每 100 tick 交换一次状态摘要
const ROOM_ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_PREFIX = 'ic-';
const PEER_CFG = {
  debug: 0,
  config: { iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ] }
};
function makeRoomCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += ROOM_ABC[Math.floor(Math.random() * ROOM_ABC.length)];
  return out;
}
function loadPeerLib() {
  if (window.Peer) return Promise.resolve(window.Peer);
  if (window.__PEER_MOCK) return Promise.resolve(window.__PEER_MOCK);
  if (loadPeerLib._p) return loadPeerLib._p;
  loadPeerLib._p = new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = 'vendor/peerjs.min.js';
    sc.async = true;
    const timer = setTimeout(() => reject(new Error('peerjs-load-timeout')), 12000);
    sc.onload = () => { clearTimeout(timer); window.Peer ? resolve(window.Peer) : reject(new Error('peerjs-missing')); };
    sc.onerror = () => { clearTimeout(timer); reject(new Error('peerjs-load-failed')); };
    document.head.appendChild(sc);
  });
  return loadPeerLib._p;
}
function waitPeerOpen(peer, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish('timeout'), ms);
    peer.on('open', () => finish(true));
    peer.on('error', (e) => {
      const t = (e && (e.type || e.message)) || 'peer-error';
      finish(t === 'unavailable-id' || t === 'unavailable_id' ? 'unavailable-id' : t);
    });
  });
}
function waitConnOpen(conn, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish('timeout'), ms);
    conn.on('open', () => finish(true));
    conn.on('error', (e) => finish((e && (e.type || e.message)) || 'conn-error'));
  });
}
/* PeerJS 的 DataConnection 适配成 Net 认识的 DataChannel 形状 */
function adaptPeerConn(conn) {
  const ad = {
    readyState: 'connecting',
    send(d) { try { conn.send(d); } catch (_) {} },
    onopen: null, onmessage: null, onclose: null
  };
  const fireOpen = () => { ad.readyState = 'open'; ad.onopen && ad.onopen(); };
  conn.on('open', fireOpen);
  // 拨号方可能在适配器挂上之前就已 open（PeerJS 很快）→ 用 conn.open 补一次
  if (conn.open) setTimeout(fireOpen, 0);
  conn.on('data', (d) => {
    ad.onmessage && ad.onmessage({ data: typeof d === 'string' ? d : JSON.stringify(d) });
  });
  conn.on('close', () => { ad.readyState = 'closed'; ad.onclose && ad.onclose(); });
  conn.on('error', () => { ad.readyState = 'closed'; ad.onclose && ad.onclose(); });
  return ad;
}
function netDegrade(reason) {
  console.warn('[net] degrade:', reason);
  S.netDegraded = reason || 'unknown';
  const box = document.getElementById('net-degrade');
  if (box) { box.hidden = false; box.textContent = '云信令暂时不可用，请使用备用的『复制战书』方式联机。'; }
  netStatus('云信令不可用，已切换到战书模式', true);
  toast('云信令暂时不可用，已切到战书模式', 'warn', 'scroll');
  const war = document.getElementById('net-war');
  if (war) war.hidden = false;
}

const Net = {
  online: false, applying: false, id: 1, pc: null, dc: null, role: null,
  tick: 0, pending: [], inbox: {}, seq: 0, peerDigest: {},
  send(o) { try { if (this.dc && this.dc.readyState === 'open') { this.dc.send(JSON.stringify(o)); this.sent = (this.sent || 0) + 1; } } catch (_) {} },
  encode(obj) { return btoa(unescape(encodeURIComponent(JSON.stringify(obj)))); },
  /* 发给微信/QQ 群的“战书”：代码前后带人话 */
  warText(code, kind) {
    const tail = kind === 'answer' ? '回传给房主完成连接。' : '进入联机大厅「加入房间」应战。';
    return '【铁与王冠】指挥官，我向你发起决斗！\n'
      + '请复制以下整段代码，' + tail + '\n\n' + String(code || '');
  },
  /* 对手会把中文一起复制过来：这里只捞出那段长代码 */
  looksLikeCode(str) {
    try {
      const obj = JSON.parse(decodeURIComponent(escape(atob(str))));
      return !!(obj && typeof obj.sdp === 'string');
    } catch (_) { return false; }
  },
  extractCode(text) {
    let raw = String(text == null ? '' : text);
    if (!raw) return '';
    raw = raw.replace(/[\r\n\t ]+/g, '')
             .replace(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g, '');
    const cands = (raw.match(/[A-Za-z0-9+/=]{60,}/g) || []).sort((a, b) => b.length - a.length);
    for (const c of cands) {
      if (this.looksLikeCode(c)) return c;
      // 前缀被英文粘连时，逐位尝试后缀
      for (let i = 1; i < Math.min(32, c.length - 40); i++) {
        const sub = c.slice(i);
        if (this.looksLikeCode(sub)) return sub;
      }
    }
    // 都不是合法 SDP：退化为最长 base64 段
    if (cands.length) return cands[0];
    const cleaned = raw.replace(/[^A-Za-z0-9+/=]/g, '');
    return cleaned.length >= 20 ? cleaned : '';
  },
  decode(str) { return JSON.parse(decodeURIComponent(escape(atob(String(str).trim())))); },
  makePc() {
    const pc = new RTCPeerConnection({ iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ] });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') netStatus('连接中断：' + pc.connectionState, true);
    };
    return pc;
  },
  waitIce(pc) {
    return new Promise(res => {
      if (pc.iceGatheringState === 'complete') return res();
      const done = () => { pc.removeEventListener('icegatheringstatechange', chk); res(); };
      const chk = () => { if (pc.iceGatheringState === 'complete') done(); };
      pc.addEventListener('icegatheringstatechange', chk);
      setTimeout(done, 3000);
    });
  },
  setupDc(dc) {
    this.dc = dc;
    dc.onopen = () => {
      this.online = true;
      this.send({ type: 'hello', id: this.id, delay: NET_DELAY, host: this.role === 'host' });
      netStatus('已连接（P2P）', false);
      Sound.play('built');
      startOnlineMatch();
    };
    dc.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch (_) { return; }
      if (m.type === 'hello') {
        if (m.id === this.id) this.id = this.id === 1 ? 2 : 1;
        // 房主下发输入延迟，双方必须一致，否则帧不同步
        if (!m.host && m.delay) { NET_DELAY = m.delay; toast('输入延迟 ' + NET_DELAY + ' tick', '', 'shield'); }
      }
      else if (m.type === 'input') {
        this.recv = (this.recv || 0) + 1;
        this.peerTick = Math.max(this.peerTick || 0, m.senderTick || 0);
        (this.inbox[m.t] = this.inbox[m.t] || []).push(...(m.cmds || []));
      }
      else if (m.type === 'digest') { this.onPeerDigest(m); }
      else if (m.type === 'bye') netStatus('对手已断开', true);
    };
    dc.onclose = () => { this.online = false; netStatus('连接已关闭', true); };
  },
  /* ---- 房间号模式（PeerJS 公共云信令；失败即降级） ---- */
  async hostRoom() {
    const Peer = await loadPeerLib();
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = makeRoomCode();
      const peer = new Peer(ROOM_PREFIX + code, PEER_CFG);
      const ok = await waitPeerOpen(peer, 9000);
      if (ok === 'unavailable-id') { try { peer.destroy(); } catch (_) {} continue; }
      if (ok !== true) { try { peer.destroy(); } catch (_) {} throw new Error(String(ok)); }
      this.peer = peer;
      this.role = 'host'; this.id = 1; this.peerBusy = false;
      peer.on('connection', conn => {
        if (this.peerBusy) { try { conn.close(); } catch (_) {} return; }
        this.peerBusy = true;
        this.setupDc(adaptPeerConn(conn));
      });
      peer.on('error', (e) => { if (e && e.type === 'network') netDegrade('network'); });
      return code;
    }
    throw new Error('room-collision');
  },
  async joinRoom(code) {
    const clean = String(code || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    if (clean.length !== 6) throw new Error('bad-code');
    const Peer = await loadPeerLib();
    const peer = new Peer(PEER_CFG);
    const ok = await waitPeerOpen(peer, 9000);
    if (ok !== true) { try { peer.destroy(); } catch (_) {} throw new Error(String(ok)); }
    this.peer = peer;
    this.role = 'guest'; this.id = 2;
    const conn = peer.connect(ROOM_PREFIX + clean, { reliable: true });
    const cok = await waitConnOpen(conn, 12000);
    if (cok !== true) {
      try { peer.destroy(); } catch (_) {}
      throw new Error(cok === 'peer-unavailable' ? 'room-not-found' : String(cok));
    }
    this.peerBusy = true;
    this.setupDc(adaptPeerConn(conn));
    return true;
  },
  destroyRoom() {
    try { this.peer && this.peer.destroy(); } catch (_) {}
    this.peer = null; this.peerBusy = false;
  },
  async createOffer() {
    this.role = 'host'; this.id = 1;
    this.pc = this.makePc();
    this.setupDc(this.pc.createDataChannel('ic'));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this.waitIce(this.pc);
    return this.encode({ t: 'offer', sdp: this.pc.localDescription.sdp });
  },
  async acceptOffer(code) {
    code = this.extractCode(code);
    if (!code) throw new Error('BAD_CODE');
    this.role = 'guest'; this.id = 2;
    this.pc = this.makePc();
    this.pc.ondatachannel = ev => this.setupDc(ev.channel);
    const obj = this.decode(code);
    await this.pc.setRemoteDescription({ type: 'offer', sdp: obj.sdp });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this.waitIce(this.pc);
    return this.encode({ t: 'answer', sdp: this.pc.localDescription.sdp });
  },
  async acceptAnswer(code) {
    if (!this.pc) throw new Error('NO_PC');
    code = this.extractCode(code);
    if (!code) throw new Error('BAD_CODE');
    const obj = this.decode(code);
    await this.pc.setRemoteDescription({ type: 'answer', sdp: obj.sdp });
    return true;
  },
  /* 本地指令：入队并延后执行 */
  issue(cmd) {
    if (!this.online) return false;
    cmd.p = this.id; cmd.s = ++this.seq; cmd.t = this.tick + NET_DELAY;
    this.pending.push(cmd);
    return true;
  },
  /* 每个 tick：发包 + 屏障 + 执行 */
  step() {
    if (!this.online) return false;
    const t = this.tick;
    // 1) 发出本段指令（带真实 senderTick；空则心跳）
    const out = this.pending.filter(c => c.t === t + NET_DELAY);
    this.pending = this.pending.filter(c => c.t > t + NET_DELAY);
    this.send({ type: 'input', senderTick: t, t: t + NET_DELAY, cmds: out });

    // 2) 时间锁（行军营帐）：本地不得比对手快过 NET_DELAY
    //    对手只有跑到 (T - NET_DELAY) 时才会发出 T 的指令包
    if (t >= NET_DELAY) {
      const need = t - NET_DELAY;
      if ((this.peerTick || 0) < need) {
        this.stall = (this.stall || 0) + 1;
        if (this.stall > 30) netStatus('等待对手…（本端 t=' + t + ' 对端 t=' + (this.peerTick || 0) + '）', false);
        return false;
      }
    }
    // 首段允许空跑（双方首包都发往 t+delay）
    if (t < NET_DELAY && !(t in this.inbox)) this.inbox[t] = [];
    if (!(t in this.inbox)) {
      this.stall = (this.stall || 0) + 1;
      if (this.stall > 30) netStatus('等待对手指令包…（tick ' + t + '）', false);
      return false;
    }
    this.stall = 0;
    const peer = this.inbox[t].filter(c => c.p !== this.id);
    delete this.inbox[t];
    const mine = (this.execQueue && this.execQueue[t]) || [];
    if (this.execQueue) delete this.execQueue[t];
    // 两端必须是同一个集合、同一个顺序
    const all = [...peer, ...mine].sort((a, b) => (a.p - b.p) || (a.s - b.s));
    for (const c of all) applyNetCmd(c);
    try { update(TICK); } catch (e) { console.warn('[NET] update error', e && e.message); }
    this.tick++;
    // 3) digest 对账
    if (this.tick % NET_DIGEST_EVERY === 0) {
      const d = (window.IronCrown && IronCrown.digest) ? IronCrown.digest() : { hash: 'n/a' };
      this.send({ type: 'digest', t: this.tick, hash: d.hash });
      (this.log = this.log || {})[this.tick] = d.hash;
      this.checkDigest(this.tick, d.hash);
    }
    return true;
  },
  execQueue: {},
  /* 本地指令在 T 被自己执行：登记到 execQueue[T] */
  stageLocal(cmd) { (this.execQueue[cmd.t] = this.execQueue[cmd.t] || []).push(cmd); },
  checkDigest(t, mine) {
    this.peerDigest[t] = this.peerDigest[t] || { mine };
    this.peerDigest[t].mine = mine;
    const peer = this.peerDigest[t].peer;
    if (peer && peer !== mine) netDesync(t, mine, peer);
  },
  onPeerDigest(m) {
    const slot = this.peerDigest[m.t] = this.peerDigest[m.t] || {};
    slot.peer = m.hash;
    if (slot.mine && slot.mine !== m.hash) netDesync(m.t, slot.mine, m.hash);
    console.log('[NET] digest tick', m.t, 'local', slot.mine || '(pending)', 'peer', m.hash,
      slot.mine === m.hash ? 'EQUAL' : 'DIFF');
  },
  reset() { this.online = false; this.tick = 0; this.pending = []; this.inbox = {}; this.execQueue = {}; this.seq = 0; this.peerDigest = {}; }
};
window.__net = Net;

function netStatus(msg, bad) {
  const el = document.getElementById('net-status');
  if (!el) return;
  el.hidden = !msg;
  el.textContent = msg || '';
  el.classList.toggle('bad', !!bad);
}
function netDesync(t, mine, peer) {
  S.paused = true;
  Net.online = false;
  const el = document.getElementById('net-desync');
  if (el) {
    el.hidden = false;
    el.innerHTML = `<b>联机不同步！请重新开局</b><span>tick ${t} · 本端 ${mine} · 对端 ${peer}</span>`;
  }
  console.error('[NET] DESYNC at tick', t, 'local', mine, 'peer', peer);
}
/* 执行远端指令（applying 期间原函数不再二次入队） */
function applyNetCmd(cmd) {
  Net.applying = true;
  try {
    if (cmd.a === 'move') {
      S.selected = selUnitsByIds(cmd.ids);
      runWheelCommand('move', { x: cmd.x, y: cmd.y });
    } else if (cmd.a === 'attack') {
      S.selected = selUnitsByIds(cmd.ids);
      runWheelCommand('attack', { x: cmd.x, y: cmd.y });
    } else if (cmd.a === 'train') {
      tryTrain(cmd.type, cmd.n || 1);
    } else if (cmd.a === 'build') {
      queueBuilding(cmd.type);
    }
  } catch (e) { console.warn('[NET] applyCmd failed', cmd, e); }
  Net.applying = false;
}
function selUnitsByIds(ids) {
  if (!ids || !ids.length) return S.selected.slice();
  return S.units.filter(u => u.team === PLAYER && u.hp > 0 && ids.includes(u.id));
}
function startOnlineMatch() {
  try { startOnlineMatchInner(); } catch (e) { console.warn('[NET] startOnlineMatch failed', e && e.message); Net.online = true; }
}
function startOnlineMatchInner() {
  S.run = 'skirmish';
  S.tutorial = false;
  S.slots = defaultSlots('rose');
  S.slots[0].owner = 'player'; S.slots[0].faction = 'rose'; S.slots[0].team = 1;
  S.slots[1].owner = 'ai'; S.slots[1].faction = 'raven'; S.slots[1].team = 2;
  S.slots[2].owner = 'empty'; S.slots[3].owner = 'empty';
  S.skirmish = { gold: 2000, inf: 4, supers: true, faction: 'rose', map: 'border' };
  S.aiPersonality = 'classic';
  startGame();
  Net.tick = 0; Net.seq = 0; Net.pending = []; Net.inbox = {}; Net.execQueue = {}; Net.peerDigest = {}; Net.peerTick = 0;
  Net.online = true;
  // 预置前 NET_DELAY 个 tick 的空包：否则双方都在等对方的首包 → 死锁
  for (let i = 0; i < NET_DELAY; i++) Net.inbox[i] = [];
  toast('联机对局开始：输入延迟 ' + NET_DELAY + ' tick', '', 'shield');
}
/* 指令打包用的本地出口 */
function netIssueMove(kind, sx, sy) {
  const w = screenToWorld(sx, sy);
  const ids = S.selected.filter(u => u.hp > 0).map(u => u.id);
  const cmd = { a: kind, x: Math.round(w.x * 100) / 100, y: Math.round(w.y * 100) / 100, ids };
  if (!Net.issue(cmd)) return false;
  Net.stageLocal(cmd);
  return true;
}

/* ===== 12 章突发事件表（每章 2 条，数据驱动） ===== */
const CHAPTER_EVENTS = [
  { c: 1, at: 100, t: '黑鸦斥候逼近', s: '发现敌军斥候！', u: 'spearman', n: 3 },
  { c: 1, at: 220, t: '掠夺者突袭', s: '他们冲营地来了，顶住！', u: 'swordsman', n: 4 },
  { c: 2, at: 120, t: '铁鸦重甲压境', s: '重甲部队正在推进！', u: 'knight', n: 3 },
  { c: 2, at: 260, t: '攻城锤出阵', s: '他们带了攻城锤！', u: 'ram', n: 2 },
  { c: 3, at: 110, t: '两翼包抄', s: '敌军从两翼包过来了！', u: 'spearman', n: 5 },
  { c: 3, at: 240, t: '疾行突袭', s: '他们跑得很快，注意侧翼！', u: 'swordsman', n: 5 },
  { c: 4, at: 130, t: '毒雾投石', s: '检测到毒雾，准备承受持续伤害！', u: 'catapult', n: 2 },
  { c: 4, at: 270, t: '瘟疫扩散', s: '瘟疫在扩散，拿下医院！', u: 'priest', n: 3 },
  { c: 5, at: 120, t: '黑鸦舰队逼近', s: '警告！黑鸦舰队正在逼近！', u: 'ramShip', n: 2 },
  { c: 5, at: 280, t: '登陆点暴露', s: '他们发现了我们的登陆点！', u: 'spearman', n: 5 },
  { c: 6, at: 120, t: '敌舰出击', s: '敌舰队离开港口了！', u: 'ballistaShip', n: 2 },
  { c: 6, at: 260, t: '冲角船突袭', s: '小心冲角船撞击！', u: 'ramShip', n: 3 },
  { c: 7, at: 110, t: '岸防炮火', s: '岸防箭塔开火了！', u: 'archer', n: 5 },
  { c: 7, at: 250, t: '滩头增援', s: '他们在滩头增兵了！', u: 'knight', n: 4 },
  { c: 8, at: 150, t: '深海巨兽', s: '海面下有东西……小心舰队！', u: 'ramShip', n: 2 },
  { c: 8, at: 300, t: '海怪撞击', s: '船体受损，快修！', u: 'ballistaShip', n: 2 },
  { c: 9, at: 120, t: '高地守军', s: '常规部队上不去，用空军！', u: 'archer', n: 5 },
  { c: 9, at: 260, t: '峡谷伏击', s: '峡谷里有伏兵！', u: 'swordsman', n: 5 },
  { c: 10, at: 110, t: '空袭警报', s: '防空火力不足！轰炸机来了！', u: 'bomber', n: 2 },
  { c: 10, at: 250, t: '第二波空袭', s: '又有轰炸机群！', u: 'bomber', n: 3 },
  { c: 11, at: 120, t: '要塞炮击', s: '要塞开始炮击，舰队散开！', u: 'ballistaShip', n: 2 },
  { c: 11, at: 280, t: '防空火力', s: '注意要塞防空，空军绕行！', u: 'griffinKnight', n: 3 },
  { c: 12, at: 140, t: '王座守卫', s: '王座守卫出动了！', u: 'knight', n: 5 },
  { c: 12, at: 300, t: '龙焰降临', s: '黑鸦之王升空了！', u: 'bomber', n: 2 }
];

/* ===== 战役突发事件（警报 / 红光 / TTS / 任务条） ===== */
const CAMP_EVENTS = [];
function campEvent(def) { CAMP_EVENTS.push(def); }
function campFired(id) { return !!(S.campFired && S.campFired[id]); }
function campMark(id) { (S.campFired = S.campFired || {})[id] = Math.round(S.time); }
/* 统一表现：警报 + 红光 3 秒 + TTS + 任务条 */
function campAlarm(title, speech, opts = {}) {
  Sound.play('siren');
  const flash = document.getElementById('alarm-flash');
  if (flash) {
    flash.hidden = false;
    flash.classList.remove('on');
    void flash.offsetWidth;
    flash.classList.add('on');
    clearTimeout(campAlarm._t);
    campAlarm._t = setTimeout(() => { flash.hidden = true; flash.classList.remove('on'); }, opts.flashMs || 3000);
  }
  campTask(title, opts.sub || '');
  if (speech) Speech.say(speech, { urgent: true });
  if (opts.toast !== false) toast(title, 'warn', 'shield');
  buzz(60);
}
function campTask(main, sub) {
  const el = document.getElementById('camp-task');
  if (!el) return;
  el.hidden = false;
  el.innerHTML = `<b>⚠ ${main}</b>${sub ? `<span>${sub}</span>` : ''}`;
  clearTimeout(campTask._t);
  campTask._t = setTimeout(() => { el.hidden = true; }, 12000);
}
function campCountdown(seconds, label, onZero) {
  S.campCd = { left: seconds, label, onZero };
  const el = document.getElementById('camp-countdown');
  if (el) el.hidden = false;
}
function campTick(dt) {
  if (S.mode !== 'playing') return;
  // 倒计时
  if (S.campCd) {
    S.campCd.left -= dt;
    const el = document.getElementById('camp-countdown');
    if (el) el.innerHTML = `<b>${Math.max(0, Math.ceil(S.campCd.left))}</b><span>${S.campCd.label}</span>`;
    if (S.campCd.left <= 0) {
      const z = S.campCd.onZero;
      S.campCd = null;
      if (el) el.hidden = true;
      if (z) { try { z(); } catch (_) {} }
    }
  }
  // 毒雾持续伤害
  if (S.poison) {
    S.poisonTick = (S.poisonTick || 0) - dt;
    if (S.poisonTick <= 0) {
      S.poisonTick = 3;
      for (const u of S.units) {
        if (u.team !== PLAYER || u.hp <= 0 || u.garrisoned) continue;
        damage(u, 6, null);
      }
    }
    // 敌方投石车定期往我军头上砸毒
    S.poisonBombT = (S.poisonBombT || 8) - dt;
    if (S.poisonBombT <= 0) {
      S.poisonBombT = 8;
      const alive = (S.poisonSrcs || []).filter(c => c.hp > 0 && S.units.includes(c));
      const army = S.units.filter(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned);
      if (alive.length && army.length) {
        const ax = army.reduce((n, u) => n + u.x, 0) / army.length;
        const ay = army.reduce((n, u) => n + u.y, 0) / army.length;
        applySuperAt('plague', ax, ay, ENEMY);
      }
    }
    const npc = (S.poisonSrcs || []).filter(c => c.hp > 0 && S.units.includes(c)).length;
    if (npc === 0 && S.poisonEndT && S.time >= S.poisonEndT) {
      S.poison = false;
      const g = document.getElementById('poison-tint');
      if (g) g.hidden = true;
      campTask('瘟疫消散', '投石车阵地已被摧毁');
    }
  }
  if (S.run !== 'campaign') return;
  S.campCheckT = (S.campCheckT || 0) - dt;
  if (S.campCheckT > 0) return;
  S.campCheckT = .5;
  // 第 8 章：深海巨兽出场（进入 12 秒后，放在玩家舰队前方水域）
  if (S.campaignLevel === 7 && !campFired('boss-sea') && S.time >= 12) {
    campMark('boss-sea');
    let sp = null;
    for (const t of S.terrainList) {
      if (t[2] === 'water' && !S.units.some(u => u.x === t[0] + .5 && u.y === t[1] + .5)) {
        if (!sp || (t[0] > 20 && t[1] > 20)) sp = { x: t[0] + .5, y: t[1] + .5 };
      }
    }
    if (sp) {
      const m = addUnit('seaMonster', ENEMY, sp.x, sp.y);
      if (m) { m.techGuard = false; }
      campAlarm('深海巨兽', '海面下有东西——它缠住船了！', { flashMs: 2600 });
    }
  }
  // 第 12 章：敌方主堡血量 30% 时，黑鸦之王骑龙登场
  if (S.campaignLevel === 11 && !campFired('boss-king')) {
    const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep' && b.hp > 0);
    if (ek && ek.hp <= ek.maxHp * .3) {
      campMark('boss-king');
      const k = addUnit('dragonKing', ENEMY, clamp(ek.x + 2, 1, MAP - 2), clamp(ek.y + 2, 1, MAP - 2));
      if (k) { k.maxHp = 12000; k.hp = 12000; }
      campAlarm('黑鸦之王', '他就在那里——终结这一切！', { flashMs: 3000 });
    }
  }
  for (const ce of CHAPTER_EVENTS) {
    if (ce.c !== (S.campaignLevel + 1)) continue;
    const key = 'ce' + ce.c + '_' + ce.at;
    if (campFired(key)) continue;
    if (S.time < ce.at) continue;
    campMark(key);
    campAlarm(ce.t, ce.s);
    const base = S.buildings.find(b => b.team === ENEMY && b.type === 'keep')
      || S.units.find(u => u.team === ENEMY && u.hp > 0);
    if (base) {
      for (let i = 0; i < ce.n; i++) {
        const a = i * .9;
        const u = addUnit(ce.u, ENEMY,
          clamp(base.x + Math.cos(a) * 4, 1, MAP - 2),
          clamp(base.y + Math.sin(a) * 4, 1, MAP - 2));
        if (u) u.order = { type: 'attackMove', x: base.x, y: base.y };
      }
    }
  }
  for (const ev of CAMP_EVENTS) {
    if (ev.chapter !== (S.campaignLevel + 1)) continue;
    if (campFired(ev.id)) continue;
    let ok = false;
    try { ok = ev.when(); } catch (_) { ok = false; }
    if (!ok) continue;
    campMark(ev.id);
    try { ev.fire(); } catch (e) { /* 不让事件崩掉主循环 */ }
  }
}

/* ===== 第一章开局：绝地反击 =====
   没有主堡、没有满血部队：只有 3 名残血长矛兵、一辆冒烟的基地车，
   和两个正在被黑鸦掠夺者追杀的农民。 */
function setupChapterOneOpening() {
  const cx = 9.65, cy = 36.35;
  // 残血基地车
  const bv = addUnit('baseVehicle', PLAYER, cx, cy);
  bv.hp = bv.maxHp * .4;
  // 3 名残血长矛兵
  for (let i = 0; i < 3; i++) {
    const a = i * 2.1;
    const u = addUnit('spearman', PLAYER, cx + 1.6 + Math.cos(a) * 1.2, cy + 1.4 + Math.sin(a) * 1.2);
    u.hp = u.maxHp * .3;
  }
  // 2 名农民正在被追杀
  const peas = [];
  for (let i = 0; i < 2; i++) {
    const p = addUnit('peasant', PLAYER, cx + 5.2 + i * .9, cy + 3.4 + i * .5);
    p.hp = p.maxHp * .5;
    p.fleeing = true;
    p.order = { type: 'move', x: cx + 2.2, y: cy + 2.4 };
    peas.push(p);
  }
  // 2 名掠夺者在追
  for (let i = 0; i < 2; i++) {
    const r = addUnit(i ? 'swordsman' : 'spearman', ENEMY, cx + 7.2 + i * .8, cy + 4.2 + i * .6);
    r.hp = r.maxHp * .55;
    r.tutRaider = true;
    if (peas[i]) r.order = { type: 'attack', target: peas[i], x: peas[i].x, y: peas[i].y };
  }
  S.gold = 600;
  // 战火：燃烧点 + 断裂栅栏
  S.warFx = [];
  const spots = [[cx - 3.2, cy - 2.4], [cx + 4.6, cy - 3.1], [cx - 2.4, cy + 4.6], [cx + 6.2, cy + 1.2]];
  for (let i = 0; i < spots.length; i++) {
    const [x, y] = spots[i];
    if (terrainAt(Math.round(x), Math.round(y))) continue;
    S.warFx.push({ x, y, t: rnd(0, .5) });
    if (i % 2 === 0) S.props.push({ kind: 'prop', type: 'tree', x, y, size: rnd(.9, 1.2) });
    else S.props.push({ kind: 'prop', type: 'fence', x, y, size: rnd(.85, 1.1) });
  }
  S.warDark = 1;                     // 暗红天空叠加强度
  S.warT = 0;
  S.pressureT = 16;
  // 镜头推进到遭遇点（开局流程还会重置一次镜头，所以稍后再压一次）
  centerCamera(cx + 4, cy + 2, 1.22);
  setTimeout(() => centerCamera(cx + 4, cy + 2, 1.22), 180);
  paintMap();
  setTimeout(() => {
    Speech.say('指挥官，平民快撑不住了——保护他们！', { urgent: true });
    toast('保护平民！长矛兵：右键点掠夺者', 'warn', 'sword');
    Sound.play('hornlow');
  }, 700);
}
/* 玩家主堡附近的防御建筑数量（供 AI 决定是否上攻城单位） */
function playerDefenseCount() {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0);
  const ax = keep ? keep.x : 12, ay = keep ? keep.y : 36;
  let n = 0;
  for (const b of S.buildings) {
    if (b.team !== PLAYER || b.hp <= 0) continue;
    if (!['tower', 'watchtower', 'ballista', 'wall'].includes(b.type)) continue;
    if (Math.hypot(b.x - ax, b.y - ay) < 14) n++;
  }
  return n;
}
/* —— 第一章：绝境逢生 —— */
campEvent({
  id: 'ch1-counter', chapter: 1,
  when: () => (S.stats.enemyBuildingsKilled || 0) >= 1 || S.time >= 240,
  fire: () => {
    campAlarm('黑鸦主力反扑', '警告！黑鸦主力反扑！立刻撤退！');
    const keep = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
    const base = keep || S.units.find(u => u.team === ENEMY);
    if (base) {
      for (let i = 0; i < 8; i++) {
        const a = i * .78;
        const u = addUnit(i % 3 === 0 ? 'swordsman' : 'spearman', ENEMY,
          clamp(base.x + Math.cos(a) * 4, 1, MAP - 2), clamp(base.y + Math.sin(a) * 4, 1, MAP - 2));
        const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
        if (pk) u.order = { type: 'attackMove', x: pk.x, y: pk.y };
      }
    }
    setTimeout(() => {
      if (S.mode !== 'playing') return;
      Speech.say('青杉盟友空投物资！', { urgent: true });
      campTask('盟友空投物资', '补给箱已落地，派兵去捡');
      const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
      const cx = pk ? pk.x : 12, cy = pk ? pk.y : 36;
      for (let i = 0; i < 3; i++) {
        S.crates.push({ x: clamp(cx + rnd(-5, 5), 2, MAP - 2), y: clamp(cy + rnd(-4, 4), 2, MAP - 2),
          kind: 'gold', curse: false, phase: i, life: 120 });
      }
      Sound.play('horn');
    }, 6000);
  }
});

/* —— 第二章：空降斩首 —— */
campEvent({
  id: 'ch2-assassin', chapter: 2,
  when: () => S.time >= 300,
  fire: () => {
    campAlarm('敌方刺客空降', '警告，侦测到敌方刺客空降！他们直奔你的主堡！');
    const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
    const cx = pk ? pk.x : 12, cy = pk ? pk.y : 36;
    for (let i = 0; i < 3; i++) {
      const u = addUnit('assassin', ENEMY, clamp(cx + 4 + i * 1.2, 1, MAP - 2), clamp(cy + 4.5, 1, MAP - 2));
      if (pk) u.order = { type: 'attack', target: pk, x: pk.x, y: pk.y };
      burst(u.x, u.y, 'dust', 10);
    }
  }
});

/* —— 第三章：后方起火 —— */
campEvent({
  id: 'ch3-raid', chapter: 3,
  when: () => S.buildings.some(b => b.team === PLAYER && b.type === 'tower' && b.hp > 0
    && terrainAt(Math.floor(b.x), Math.floor(b.y)) === 'highland'),
  fire: () => {
    campAlarm('矿点遭到偷袭', '长官，我们的矿点遭到偷袭，农民正在被屠杀！');
    const gnode = S.goldNodes.find(g => g.amount > 0);
    const gx = gnode ? gnode.x : 20, gy = gnode ? gnode.y : 20;
    for (let i = 0; i < 4; i++) {
      const u = addUnit('dog', ENEMY, clamp(gx + rnd(-2, 2), 1, MAP - 2), clamp(gy + rnd(-2, 2), 1, MAP - 2));
      u.order = { type: 'attackMove', x: gx, y: gy };
    }
  }
});

/* —— 第四章：生化危机 —— */
campEvent({
  id: 'ch4-plague', chapter: 4,
  when: () => S.units.some(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned
    && Math.hypot(u.x - MAP / 2, u.y - MAP / 2) < 8),
  fire: () => {
    S.poison = true;
    S.poisonEndT = S.time + 1;
    const tint = document.getElementById('poison-tint');
    if (tint) tint.hidden = false;
    campAlarm('检测到致命瘟疫', '检测到致命瘟疫！全军缓慢掉血！快摧毁敌方的投石车阵地！');
    // 敌方阵地开始无限投毒
    const base = S.buildings.find(b => b.team === ENEMY && b.type === 'keep')
      || S.units.find(u => u.team === ENEMY && u.hp > 0);
    S.poisonSrcs = [];
    if (base) {
      for (let i = 0; i < 2; i++) {
        const c = addUnit('catapult', ENEMY,
          clamp(base.x + 3 + i * 2, 1, MAP - 2), clamp(base.y + 3, 1, MAP - 2));
        c.hp = c.maxHp; c.poisonSrc = true;
        S.poisonSrcs.push(c);
      }
    }
  }
});

/* —— 第五章：超武对决 —— */
campEvent({
  id: 'ch5-final', chapter: 5,
  when: () => {
    const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep' && b.hp > 0);
    return !!ek && ek.hp <= ek.maxHp * .5;
  },
  fire: () => {
    Speech.say('你以为这就赢了？让一切化为灰烬！', { urgent: true });
    campAlarm('黑鸦之王暴怒', '敌方超级武器已启动，60 秒内拆掉它！', { flashMs: 2500 });
    const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep')
      || S.units.find(u => u.team === ENEMY && u.hp > 0);
    if (ek) {
      const sup = addBuilding('plagueWell', clamp(Math.round(ek.x + 3), 0, MAP - 3), clamp(Math.round(ek.y - 2), 0, MAP - 3), ENEMY);
      sup.constructed = true; sup.progress = 1;
      S.finalSuper = sup;
    }
    campCountdown(60, '黑鸦超武充能', () => {
      if (S.mode !== 'playing') return;
      const sup = S.finalSuper;
      if (sup && sup.hp > 0 && !sup.dead) {
        const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep')
          || S.units.find(u => u.team === PLAYER && u.hp > 0);
        if (pk) {
          applySuperAt('plague', pk.x, pk.y, ENEMY);
          // 瘟疫之息：对主堡造成 30% 上限的实打实伤害（超武本身的建筑伤害偏低）
          if (pk.kind === 'building') damage(pk, (pk.maxHp || 2000) * .3, null);
        }
        Speech.say('太迟了。', { urgent: true });
        campTask('瘟疫之息降临', '主堡遭到重创');
      } else {
        campTask('超武已拆除', '干得漂亮，指挥官');
      }
    });
  }
});

/* ===== 中立科技建筑 ===== */
/* 把科技建筑并入 B，让所有 B[type] 读取（绘制/血条/面板）都有兜底 */
function ensureTechInB() {
  for (const k of Object.keys(TECH_BUILDINGS)) {
    const t = TECH_BUILDINGS[k];
    B[k] = Object.assign({ cost: 0, hp: t.hp, w: t.w, d: t.d, h: t.h, name: t.name, desc: t.desc }, t);
  }
}
function spawnTechBuildings(theme) {
  ensureTechInB();
  for (const item of ((theme && theme.tech) || [])) {
    const def = TECH_BUILDINGS[item.type];
    if (!def) continue;
    if (S.buildings.some(b => b.tech && b.techType === item.type)) continue;
    for (const [cx, cy] of (item.at || [])) {
      let spot = findTechSpot(def, cx, cy);
      if (!spot) {
        // 兜底：全图行优先扫描（仍完全确定）
        for (let ty = 1; ty < MAP - 2 && !spot; ty += 2) {
          for (let tx = 1; tx < MAP - 2; tx += 2) {
            if (terrainAt(tx, ty)) continue;
            if (S.buildings.some(b => tx < b.tx + b.w && tx + def.w > b.tx && ty < b.ty + b.d && ty + def.d > b.ty)) continue;
            if (S.goldNodes.some(g => Math.abs(g.x - (tx + 1)) < 2.2 && Math.abs(g.y - (ty + 1)) < 2.2)) continue;
            spot = { tx, ty }; break;
          }
        }
      }
      if (spot && addTechBuilding(item.type, spot.tx, spot.ty)) break;
    }
  }
}
/* 确定性螺旋找地：不消耗随机数，同样的地图永远落在同一格 */
function findTechSpot(def, cx, cy) {
  for (let r = 0; r <= 9; r++) {
    for (let a = 0; a < 12; a++) {
      const tx = clamp(Math.round(cx + Math.cos(a * Math.PI / 6) * r - def.w / 2), 0, MAP - 3);
      const ty = clamp(Math.round(cy + Math.sin(a * Math.PI / 6) * r - def.d / 2), 0, MAP - 3);
      if (terrainAt(tx, ty) || terrainAt(tx + def.w - 1, ty + def.d - 1)) continue;
      if (S.buildings.some(b => tx < b.tx + b.w && tx + def.w > b.tx && ty < b.ty + b.d && ty + def.d > b.ty)) continue;
      if (S.goldNodes.some(g => tx < g.tx + 2 && tx + def.w > g.tx && ty < g.ty + 2 && ty + def.d > g.ty)) continue;
      if (S.units.some(u => u.hp > 0 && !u.garrisoned
        && u.x > tx - .4 && u.x < tx + def.w + .4 && u.y > ty - .4 && u.y < ty + def.d + .4)) continue;
      return { tx, ty };
    }
  }
  return null;
}
function addTechBuilding(type, tx, ty) {
  const def = TECH_BUILDINGS[type];
  if (!def) return null;
  const b = {
    kind: 'building', type, tech: true, techType: type, team: NEUTRAL,
    tx, ty, w: def.w, d: def.d,
    x: tx + def.w / 2, y: ty + def.d / 2, cx: tx + def.w / 2, cy: ty + def.d / 2,
    hp: def.hp, maxHp: def.hp, constructed: true, progress: 1,
    owner: null, capProgress: 0, effectT: 0, ai2: false, phase: 0
  };
  S.buildings.push(b);
  try { nudgeUnitsOut(tx, ty, def.w, def.d); } catch (_) {}
  return b;
}
/* 铁匠铺守卫：固定三点巡逻，不消耗随机数 */
function spawnTechGuards() {
  const sm = S.buildings.find(b => b.tech && b.techType === 'smithy');
  if (!sm) return;
  const offsets = [[2.4, 1.6], [-2.6, 1.2], [0.4, -2.6]];
  offsets.forEach(([dx, dy], i) => {
    const u = addUnit('swordsman', NEUTRAL, clamp(sm.x + dx, 1, MAP - 2), clamp(sm.y + dy, 1, MAP - 2));
    u.techGuard = true;
    u.hp = u.maxHp * 1.6; u.maxHp = u.hp;
    u.guardHome = { x: sm.x, y: sm.y };
    u.order = { type: 'patrol', x: clamp(sm.x + dx, 1, MAP - 2), y: clamp(sm.y + dy, 1, MAP - 2) };
    u.patrol = { ax: clamp(sm.x + dx, 1, MAP - 2), ay: clamp(sm.y + dy, 1, MAP - 2),
                 bx: clamp(sm.x - dx * .6, 1, MAP - 2), by: clamp(sm.y - dy * .6, 1, MAP - 2) };
  });
}
/* 防空：箭塔与防空弩炮只打空军；伤害固定、顺序固定 */
/* ===== 章节 Boss：确定性机制 ===== */
function updateBosses(dt) {
  // 深海巨兽：缠绕 + 召唤
  const sea = S.units.find(u => u.boss && u.type === 'seaMonster' && u.hp > 0);
  if (sea) {
    sea.summonT = (sea.summonT || 30) - dt;
    if (sea.summonT <= 0) {
      sea.summonT = 30;
      for (let i = 0; i < 2; i++) {
        const a = i * Math.PI;
        const m = addUnit('seaSpawn', sea.team, clamp(sea.x + Math.cos(a) * 2, 1, MAP - 2), clamp(sea.y + Math.sin(a) * 2, 1, MAP - 2));
        if (m) m.bossMinion = true;
      }
      floatText(sea.x, sea.y - 2, '海怪召唤幼体', '#9ad0ff');
    }
    // 缠绕最近的海军单位
    if (!sea.wrapTarget) {
      let best = null, bd = 1e9;
      for (const u of S.units) {
        if (!u.naval || u.hp <= 0 || u.team === sea.team || u.wrappedBy) continue;
        const d = Math.hypot(u.x - sea.x, u.y - sea.y);
        if (d <= 2.0 && d < bd) { bd = d; best = u; }
      }
      if (best) { sea.wrapTarget = best.id; best.wrappedBy = sea.id; }
    }
    if (sea.wrapTarget) {
      const t = S.units.find(u => u.id === sea.wrapTarget);
      if (!t || t.hp <= 0) { sea.wrapTarget = null; }
      else {
        t.x = sea.x + Math.cos(S.tick * .05) * 1.2;
        t.y = sea.y + Math.sin(S.tick * .05) * 1.2;
        t.path = null; t.pathGoal = null;
        sea.drainT = (sea.drainT || 0) + dt;
        if (sea.drainT >= .5) {
          sea.drainT = 0;
          damage(t, 12, null);
          sea.hp = Math.min(sea.maxHp, sea.hp + 12);
        }
      }
    }
    // 触手横扫
    sea.sweepT = (sea.sweepT || 6) - dt;
    if (sea.sweepT <= 0) {
      sea.sweepT = 9;
      for (const u of S.units) {
        if (!u.naval || u.hp <= 0) continue;
        if (u.team === sea.team) continue;
        const d = Math.hypot(u.x - sea.x, u.y - sea.y);
        if (d > 3) continue;
        damage(u, 35, null);
        const a = Math.atan2(u.y - sea.y, u.x - sea.x);
        u.x = clamp(u.x + Math.cos(a) * .8, 1, MAP - 2);
        u.y = clamp(u.y + Math.sin(a) * .8, 1, MAP - 2);
      }
      floatText(sea.x, sea.y - 2, '触手横扫', '#9ad0ff');
      Sound.play('siren');
    }
  }

  // 黑鸦之王：多阶段
  const king = S.units.find(u => u.boss && u.type === 'dragonKing' && !u.dead);
  if (king) {
    const hpK = king.hp / king.maxHp;
    if (hpK <= .3 && !king.air) {
      king.air = true; king.phase = 2;
      king.h = 76; king.speed = 1.6;
      campAlarm('黑鸦之王升空', '他骑上了巨龙——防空火力，全力开火！', { flashMs: 2600 });
      Speech.say('你以为这就赢了？让天空也燃烧！', { urgent: true });
    }
    if (king.air) {
      // 酸液喷吐：随机区域（用 tick 决定，确定性）
      king.acidT = (king.acidT || 8) - dt;
      if (king.acidT <= 0) {
        king.acidT = 8;
        const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
        const cx = pk ? pk.x + ((S.tick % 7) - 3) : MAP / 2;
        const cy = pk ? pk.y + ((S.tick % 5) - 2) : MAP / 2;
        S.acidZones = S.acidZones || [];
        S.acidZones.push({ x: cx, y: cy, t: 5, tick: S.tick });
        for (const u of S.units) {
          if (u.team !== PLAYER || u.hp <= 0 || u.air) continue;
          if (Math.hypot(u.x - cx, u.y - cy) <= 2.4) damage(u, 45, null);
        }
        burst(cx, cy, 'poison', 16);
      }
      // 召唤护卫
      king.summonT2 = (king.summonT2 || 20) - dt;
      if (king.summonT2 <= 0) {
        king.summonT2 = 20;
        for (let i = 0; i < 2; i++) {
          const g = addUnit('griffinKnight', king.team,
            clamp(king.x + (i ? 1.6 : -1.6), 1, MAP - 2), clamp(king.y + 1.2, 1, MAP - 2));
          if (g) g.bossMinion = true;
        }
        floatText(king.x, king.y - 2, '召唤狮鹫护卫', '#ffb3a0');
      }
      // 狂暴
      if (hpK <= .1 && !king.enraged) {
        king.enraged = true;
        king.cdBase = U.dragonKing.cd;
        floatText(king.x, king.y - 2, '狂暴！攻速翻倍', '#ff6a4a');
        Speech.say('那就一起坠入深渊！', { urgent: true });
      }
      if (king.enraged) king.cdMul = .5; else king.cdMul = 1;
    }
    // 坠地濒死
    if (king.hp <= 0 && king.air && !king.downed) {
      king.hp = 1; king.downed = 10; king.air = false;
      campTask('巨龙坠地', '10 秒内处决黑鸦之王');
    }
    if (king.downed) {
      king.downed -= dt;
      if (king.downed <= 0) { king.dead = true; king.hp = 0; }
    }
  }
  // 酸液毒雾持续伤害
  if (S.acidZones && S.acidZones.length) {
    for (const z of S.acidZones) {
      z.t -= dt;
      z.dmgT = (z.dmgT || 0) + dt;
      if (z.dmgT >= .5) {
        z.dmgT = 0;
        for (const u of S.units) {
          if (u.team !== PLAYER || u.hp <= 0 || u.air) continue;
          if (Math.hypot(u.x - z.x, u.y - z.y) <= 2.2) damage(u, 6, null);
        }
      }
    }
    S.acidZones = S.acidZones.filter(z => z.t > 0);
  }
}
function updateAirDefense(dt) {
  for (const b of S.buildings) {
    if (b.hp <= 0) continue;
    const isAA = b.type === 'aaBallista';
    const isTower = b.type === 'tower';
    if (!isAA && !isTower) continue;
    if (b.constructed === false) continue;
    b.atkCd = (b.atkCd || 0) - dt;
    if (b.atkCd > 0) continue;
    const range = isAA ? 9 : 6.5;
    const dmg = isAA ? 40 : 12;
    let best = null, bd = 1e9;
    for (const u of S.units) {
      if (!u.air || u.hp <= 0 || u.dead) continue;
      if (u.team === b.team || isFriendlyTeam(u.team, b.team)) continue;
      const d = Math.hypot(u.x - b.x, u.y - b.y);
      if (d <= range && d < bd) { bd = d; best = u; }
    }
    if (best) {
      b.atkCd = isAA ? 1.1 : 1.6;
      damage(best, dmg, null);
      burst(best.x, best.y, 'spark', 3);
    }
  }
}
function updateTechBuildings(dt) {
  for (const b of S.buildings) {
    if (!b.tech || b.hp <= 0) continue;
    if (b.team === NEUTRAL) {
      let ally = 0, foe = 0, side = null;
      for (const u of S.units) {
        if (u.hp <= 0 || u.garrisoned || u.team === NEUTRAL) continue;
        if (u.type === 'peasant' || u.type === 'baseVehicle') continue;
        if (Math.hypot(u.x - b.x, u.y - b.y) > 1.6) continue;
        if (side === null) side = u.team;
        if (u.team === side) ally++; else foe++;
      }
      const guards = S.units.filter(u => u.team === NEUTRAL && u.techGuard && u.hp > 0
        && Math.hypot(u.x - b.x, u.y - b.y) < 4).length;
      if (side !== null && ally > 0 && foe === 0 && guards === 0) {
        b.capSide = side;
        b.capProgress = (b.capProgress || 0) + dt;
        if (b.capProgress >= 3) {
          b.team = side; b.owner = side; b.capProgress = 0; b.flagT = S.time;
          floatText(b.x, b.y - 1, '已占领', side === PLAYER ? '#f0d18a' : '#ff9d8f');
          Sound.play('built'); buzz(30);
        }
      }
      continue;
    }
    b.effectT = (b.effectT || 0) + dt;
    if (b.techType === 'oilWell' && b.effectT >= 10) {
      b.effectT = 0;
      if (b.owner === PLAYER) S.gold += 100;
      floatText(b.x, b.y - 1, '+100 金', '#f0d18a');
      Sound.play('coin');
    } else if (b.techType === 'hospital' && b.effectT >= 2) {
      b.effectT = 0;
      for (const u of S.units) {
        if (u.team !== b.owner || u.hp <= 0 || u.garrisoned) continue;
        if (!['spearman','swordsman','archer','crossbowman','knight','halberdier'].includes(u.type)) continue;
        if (Math.hypot(u.x - b.x, u.y - b.y) > 6) continue;
        if (u.hp < u.maxHp) u.hp = Math.min(u.maxHp, u.hp + 3);
      }
    }
  }
}
function techDamageMul(team, isMelee) {
  if (!isMelee) return 1;
  return S.buildings.some(b => b.tech && b.techType === 'smithy' && b.team === team && b.hp > 0) ? 1.1 : 1;
}
function techArmorMul(team) {
  if (!team || team === NEUTRAL) return 1;
  return S.buildings.some(b => b.tech && b.techType === 'smithy' && b.team === team && b.hp > 0) ? 0.9 : 1;
}
function nearestGold(u) {
  let best = null, bd = Infinity;
  for (const g of S.goldNodes) {
    if (g.amount <= 0) continue;
    const d = Math.hypot(g.x - u.x, g.y - u.y);
    if (d < bd) { bd = d; best = g; }
  }
  return best;
}

function paintMap() {
  const c = document.createElement('canvas');
  c.width = MAP_PX_W; c.height = MAP_PX_H;
  const g = c.getContext('2d');
  const theme = MAP_THEMES[S.mapTheme] || MAP_THEMES.border;
  const greens = theme.greens;
  for (let y = 0; y < MAP; y++) {
    for (let x = 0; x < MAP; x++) {
      const p = mapPos(x, y), n = hash(x, y);
      g.fillStyle = greens[Math.floor(n * greens.length)];
      g.beginPath();
      g.moveTo(p.x, p.y);
      g.lineTo(p.x + HW + .4, p.y + HH);
      g.lineTo(p.x, p.y + TILE_H + .4);
      g.lineTo(p.x - HW - .4, p.y + HH);
      g.closePath(); g.fill();
      g.fillStyle = n > .5 ? 'rgba(255,232,160,.025)' : 'rgba(0,0,0,.03)';
      g.fill();
      const terr = terrainAt(x, y);
      if (terr === 'water') {
        g.fillStyle = theme.water;
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
        if (n > .62) {
          g.strokeStyle = 'rgba(154,211,206,.25)'; g.lineWidth = 1;
          g.beginPath(); g.moveTo(p.x - 11, p.y + 7); g.quadraticCurveTo(p.x, p.y + 4, p.x + 12, p.y + 8); g.stroke();
        }
      } else if (terr === 'marsh') {
        g.fillStyle = theme.marsh;
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
        g.fillStyle = 'rgba(118,130,75,.2)';
        g.beginPath(); g.ellipse(p.x + (n - .5) * 20, p.y + 8, rnd(2, 6), rnd(1, 2.5), 0, 0, 7); g.fill();
      } else if (terr === 'highland') {
        // 高地：抬升的地块 + 左上高光 / 右下阴影，形成台阶感
        g.fillStyle = 'rgba(126,140,88,.55)';
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
        g.strokeStyle = 'rgba(232,222,170,.5)'; g.lineWidth = 1.4;
        g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(p.x - HW, p.y + HH); g.stroke();
        g.strokeStyle = 'rgba(20,18,12,.55)'; g.lineWidth = 2;
        g.beginPath(); g.moveTo(p.x - HW, p.y + HH); g.lineTo(p.x, p.y + TILE_H); g.lineTo(p.x + HW, p.y + HH); g.stroke();
        g.strokeStyle = 'rgba(240,230,180,.18)'; g.lineWidth = 1;
        g.beginPath(); g.moveTo(p.x + 6, p.y + HH * .5); g.lineTo(p.x + HW * .5, p.y + HH * 1.2); g.stroke();
      } else if (terr === 'ash') {
        g.fillStyle = 'rgba(34,28,24,.82)';
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
        for (let i = 0; i < 3; i++) {
          const a = hash(x * 7 + i, y * 3 + i);
          g.fillStyle = a > .55 ? 'rgba(120,36,26,.5)' : 'rgba(70,64,58,.55)';
          g.beginPath();
          g.ellipse(p.x + (a - .5) * 26, p.y + 6 + (a - .5) * 12, 2 + a * 4, 1.2 + a * 2, 0, 0, 7);
          g.fill();
        }
      } else if (terr === 'throne') {
        g.fillStyle = 'rgba(96,76,32,.6)';
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
        g.strokeStyle = 'rgba(246,222,150,.75)'; g.lineWidth = 1.6;
        g.beginPath();
        g.moveTo(p.x, p.y + 4); g.lineTo(p.x + HW - 4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H - 4); g.lineTo(p.x - HW + 4, p.y + HH);
        g.closePath(); g.stroke();
      } else if (terr === 'bridge') {
        g.fillStyle = 'rgba(96,74,44,.95)';
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
        g.strokeStyle = 'rgba(52,38,22,.9)'; g.lineWidth = 1.4;
        for (let i = 1; i < 4; i++) {
          const q = i / 4;
          g.beginPath();
          g.moveTo(p.x - HW + HW * q * 2, p.y + HH * q);
          g.lineTo(p.x + HW * q * 2, p.y + HH + HH * q);
          g.stroke();
        }
        g.strokeStyle = 'rgba(214,186,132,.55)'; g.lineWidth = 2;
        g.beginPath(); g.moveTo(p.x - HW + 2, p.y + HH); g.lineTo(p.x, p.y + TILE_H - 2); g.stroke();
      } else if (terr === 'road') {
        g.fillStyle = theme.road;
        g.beginPath();
        g.moveTo(p.x, p.y); g.lineTo(p.x + HW + .4, p.y + HH);
        g.lineTo(p.x, p.y + TILE_H + .4); g.lineTo(p.x - HW - .4, p.y + HH);
        g.closePath(); g.fill();
      }
    }
  }
  // clearings (the old fixed enemy clearing is intentionally removed)
  const baseClearings = theme.clearings.filter(([x, y]) => !(x === 35.5 && y === 9.5));
  const clearings = S.allyEnabled ? [...baseClearings, [S.allySite.x + 1.5, S.allySite.y + 1.5, 5.4]] : baseClearings;
  for (const [x, y, r] of clearings) {
    const p = mapPos(x, y);
    const gr = g.createRadialGradient(p.x, p.y, 8, p.x, p.y, r * 58);
    gr.addColorStop(0, theme.clearing[0]);
    gr.addColorStop(.62, theme.clearing[1]);
    gr.addColorStop(1, theme.clearing[2]);
    g.save(); g.translate(p.x, p.y); g.scale(1, .5); g.fillStyle = gr;
    g.beginPath(); g.arc(0, 0, r * 58, 0, 7); g.fill(); g.restore();
  }
  // roads
  const drawRoad = (road, w, col, alpha) => {
    g.save(); g.lineCap = 'round'; g.lineJoin = 'round'; g.globalAlpha = alpha;
    g.strokeStyle = col; g.lineWidth = w; g.beginPath();
    const p0 = mapPos(road[0][0], road[0][1]); g.moveTo(p0.x, p0.y);
    for (let i = 1; i < road.length - 1; i++) {
      const p = mapPos(road[i][0], road[i][1]), n = mapPos(road[i + 1][0], road[i + 1][1]);
      g.quadraticCurveTo(p.x, p.y, (p.x + n.x) / 2, (p.y + n.y) / 2);
    }
    const pl = mapPos(road[road.length - 1][0], road[road.length - 1][1]); g.lineTo(pl.x, pl.y);
    g.stroke(); g.restore();
  };
  for (const road of theme.roads) {
    drawRoad(road, 84, '#5a4932', .5);
    drawRoad(road, 58, '#7a6546', .65);
    drawRoad(road, 30, '#8b7650', .16);
  }

  // farm field
  if (theme.farm) {
    g.save();
    const fp = mapPos(12.2, 36.3);
    g.translate(fp.x, fp.y); g.scale(1, .5); g.rotate(-.45);
    g.fillStyle = 'rgba(108,91,55,.38)'; g.fillRect(-90, -55, 180, 110);
    g.strokeStyle = 'rgba(78,67,43,.35)'; g.lineWidth = 2;
    for (let i = -84; i < 86; i += 11) { g.beginPath(); g.moveTo(i, -55); g.lineTo(i, 55); g.stroke(); }
    g.strokeStyle = 'rgba(178,151,89,.2)';
    for (let i = -80; i < 86; i += 12) { g.beginPath(); g.moveTo(i, -55); g.lineTo(i, 55); g.stroke(); }
    g.restore();
  }

  // grass and flowers
  for (let i = 0; i < Math.floor(MAP * MAP * 1.34); i++) {
    const x = rnd(1, MAP - 1), y = rnd(1, MAP - 1);
    if (Math.hypot(x - 8.5, y - 32.5) < 2.3) continue;
    if (S.allyEnabled && Math.hypot(x - (S.allySite.x + 1.5), y - (S.allySite.y + 1.5)) < 2.2) continue;
    const p = mapPos(x, y);
    g.strokeStyle = seed() < .5 ? theme.grassA : theme.grassB;
    g.lineWidth = .8; g.beginPath(); g.moveTo(p.x, p.y);
    g.quadraticCurveTo(p.x + rnd(-2, 2), p.y - 3, p.x + rnd(-3, 3), p.y - rnd(2, 6));
    g.stroke();
    if (seed() < .055) {
      g.fillStyle = seed() < .5 ? 'rgba(211,195,135,.65)' : 'rgba(180,152,180,.5)';
      g.beginPath(); g.arc(p.x + rnd(-2, 2), p.y - 4, rnd(.6, 1.3), 0, 7); g.fill();
    }
  }
  // stones near road
  const mainRoad = theme.roads[0];
  for (let i = 0; i < 170; i++) {
    const t = seed(), idx = Math.min(mainRoad.length - 2, Math.floor(t * (mainRoad.length - 1)));
    const f = t * (mainRoad.length - 1) - idx;
    const x = lerp(mainRoad[idx][0], mainRoad[idx + 1][0], f) + rnd(-1.8, 1.8);
    const y = lerp(mainRoad[idx][1], mainRoad[idx + 1][1], f) + rnd(-1.8, 1.8);
    const p = mapPos(x, y);
    g.fillStyle = `rgba(${seed() < .5 ? '93,84,67' : '151,139,113'},${rnd(.12, .3)})`;
    g.beginPath(); g.ellipse(p.x, p.y, rnd(1, 2.9), rnd(.6, 1.4), 0, 0, 7); g.fill();
  }
  // ruined circle
  if (theme.ruin) {
    const rp = mapPos(22, 22);
    g.save(); g.translate(rp.x, rp.y); g.scale(1, .5);
    g.strokeStyle = 'rgba(171,157,126,.22)'; g.lineWidth = 6;
    g.beginPath(); g.arc(0, 0, 70, 0, 7); g.stroke();
    g.fillStyle = 'rgba(113,104,84,.14)'; g.beginPath(); g.arc(0, 0, 60, 0, 7); g.fill();
    g.restore();
  }

  S.mapCanvas = c;
  buildMiniBase();
}

function buildMiniBase() {
  const c = document.createElement('canvas');
  c.width = mini.width; c.height = mini.height;
  const g = c.getContext('2d');
  const s = Math.min(mini.width / MAP_PX_W, mini.height / MAP_PX_H) * .94;
  const w = MAP_PX_W * s, h = MAP_PX_H * s;
  const ox = (mini.width - w) / 2, oy = (mini.height - h) / 2;
  g.fillStyle = '#12170f'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(S.mapCanvas, ox, oy, w, h);
  S.miniBase = c;
  S.miniInfo = { s, ox, oy };
}

function miniPoint(x, y) {
  const m = mapPos(x, y), i = S.miniInfo;
  return { x: i.ox + m.x * i.s, y: i.oy + m.y * i.s };
}

/* ------------- camera ------------- */
function sidebarWidth() {
  const el = $('#sidebar');
  return el ? el.getBoundingClientRect().width + 36 : 340;
}
function viewCenter() {
  // Centre of the actually playable area: the touch layout docks #sidebar to the
  // bottom, so a right-column deduction would push the centre off-screen.
  const b = panBounds();
  return { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 };
}
function centerCamera(x, y, z = S.cam.z, instant = true) {
  S.cam.z = clamp(z, .62, 1.55);
  const p = mapPos(x, y), c = viewCenter();
  const tx = c.x - p.x * S.cam.z, ty = c.y - p.y * S.cam.z;
  if (instant) { S.cam.x = tx; S.cam.y = ty; clampCamera(); }
  else S.tour = { x: tx, y: ty, t: 0 };
}
function menuCamera() {
  const p = mapPos(MAP / 2, MAP / 2);
  S.cam.z = .74;
  S.cam.x = VW / 2 - p.x * S.cam.z;
  S.cam.y = VH / 2 - p.y * S.cam.z;
  clampCamera();
}
function clampCamera() {
  const pad = 110;
  S.cam.x = clamp(S.cam.x, pad - MAP_PX_W * S.cam.z, VW - pad);
  S.cam.y = clamp(S.cam.y, pad - MAP_PX_H * S.cam.z, VH - pad);
}
const EDGE_ZONE = 36, EDGE_MAX = 1.3;
function panBounds() {
  const b = { left: 0, top: 0, right: VW, bottom: VH };
  const top = document.getElementById('topbar');
  if (top) { const r = top.getBoundingClientRect(); if (r.height > 4) b.top = Math.max(b.top, r.bottom + 2); }
  const side = document.getElementById('sidebar');
  if (side && S.mode !== 'menu') {
    const r = side.getBoundingClientRect();
    if (r.width > 4 && r.height > 4) {
      // touch layout docks the sidebar to the bottom edge (full-width bar);
      // the desktop one is a right-hand column. Deduct whichever edge it covers.
      if (r.top > VH * 0.5) b.bottom = Math.min(b.bottom, r.top - 2);
      else b.right = Math.min(b.right, r.left - 2);
    }
  }
  const hint = document.getElementById('hintbar');
  if (hint && !hint.hidden) {
    const r = hint.getBoundingClientRect();
    if (r.height > 4) b.bottom = Math.min(b.bottom, r.top - 2);
  }
  return b;
}
function edgePan(dt) {
  if (!S.mouse.inside) return;
  const b = panBounds();
  const m = S.mouse;
  if (m.x >= b.right || m.y >= b.bottom || m.x <= b.left || m.y <= b.top) return;
  const ramp = (dist) => clamp((EDGE_ZONE - dist) / EDGE_ZONE, 0, 1);
  const fx = ramp(b.right - m.x) - ramp(m.x - b.left);
  const fy = ramp(b.bottom - m.y) - ramp(m.y - b.top);
  if (!fx && !fy) return;
  const sp = 520 * dt / S.cam.z * EDGE_MAX;
  S.cam.x -= sp * fx;
  S.cam.y -= sp * fy;
}
function updateCamera(dt) {
  if (S.mode === 'menu' || S.mode === 'ended' || S.paused) return;
  if (S.mode === 'spectating') {
    // keep the camera on a living ally; re-target when the watched one dies
    let f = S.spectateFocus;
    if (!f || f.hp <= 0 || f.dead) {
      f = S.buildings.find(b => b.team === ALLY && b.type === 'keep' && b.hp > 0)
        || S.units.find(u => u.team === ALLY && u.hp > 0 && !u.garrisoned)
        || S.buildings.find(b => b.team === ALLY && b.hp > 0) || null;
      S.spectateFocus = f;
    }
    if (f) {
      const c = viewCenter();
      S.cam.x = lerp(S.cam.x, c.x - mapPos(f.x, f.y).x * S.cam.z, Math.min(1, dt * 2.2));
      S.cam.y = lerp(S.cam.y, c.y - mapPos(f.x, f.y).y * S.cam.z, Math.min(1, dt * 2.2));
      clampCamera();
      return;
    }
    return;
  }
  if (S.mode === 'playing') edgePan(dt);
  if (S.tour) {
    S.tour.t += dt / .65;
    const t = Math.min(1, S.tour.t), e = 1 - Math.pow(1 - t, 3);
    S.cam.x = lerp(S.cam.x, S.tour.x, e * .12);
    S.cam.y = lerp(S.cam.y, S.tour.y, e * .12);
    if (t >= 1) S.tour = null;
  }
  const sp = 520 * dt / S.cam.z;
  if (S.keys.w || S.keys.arrowup) S.cam.y += sp;
  if (S.keys.s || S.keys.arrowdown) S.cam.y -= sp;
  if (S.keys.a || S.keys.arrowleft) S.cam.x += sp;
  if (S.keys.d || S.keys.arrowright) S.cam.x -= sp;
  clampCamera();
}

/* ------------- effects ------------- */
function particle(wx, wy, opt) {
  const p = mapPos(wx, wy);
  S.particles.push({
    x: p.x + (opt.dx || 0), y: p.y + (opt.dy || 0),
    vx: opt.vx || 0, vy: opt.vy || 0, z: opt.z || 0, vz: opt.vz || 0,
    g: opt.g || 0, life: opt.life || .6, max: opt.life || .6,
    size: opt.size || 2, color: opt.color || '#fff', type: opt.type || 'dot',
    grow: opt.grow || 0, text: opt.text || ''
  });
}
function burst(wx, wy, type, n = 8) {
  for (let i = 0; i < n; i++) {
    const a = rnd(0, Math.PI * 2), s = rnd(8, 55);
    if (type === 'blood') particle(wx, wy, { vx: Math.cos(a) * s, vy: Math.sin(a) * s * .5, z: rnd(8, 25), vz: rnd(5, 20), g: 65, life: rnd(.3, .7), size: rnd(.8, 2.2), color: Math.random() < .5 ? '#8d312a' : '#b34b38', type: 'blood' });
    else if (type === 'gold') particle(wx, wy, { vx: rnd(-20, 20), vy: rnd(-14, 8), z: rnd(8, 30), vz: rnd(8, 30), g: 60, life: rnd(.4, .9), size: rnd(1, 2.5), color: Math.random() < .5 ? '#f4d37b' : '#c99a44', type: 'chip' });
    else if (type === 'dust') particle(wx, wy, { vx: rnd(-24, 24), vy: rnd(-10, 10), z: rnd(0, 10), vz: rnd(2, 14), g: 10, life: rnd(.5, 1.1), size: rnd(3, 7), color: 'rgba(170,152,116,.26)', type: 'smoke', grow: 13 });
    else if (type === 'fire') particle(wx, wy, { vx: rnd(-12, 12), vy: rnd(-18, -4), z: rnd(10, 40), vz: rnd(10, 30), g: -4, life: rnd(.3, .7), size: rnd(2, 5), color: Math.random() < .5 ? '#eb8b36' : '#e1b654', type: 'fire' });
    else if (type === 'spark') particle(wx, wy, { vx: rnd(-30, 30), vy: rnd(-26, 12), z: rnd(8, 30), vz: rnd(10, 35), g: 80, life: rnd(.16, .4), size: rnd(.8, 2), color: Math.random() < .5 ? '#ffe6a0' : '#e7b960', type: 'spark' });
    else if (type === 'rubble') particle(wx, wy, { vx: rnd(-30, 30), vy: rnd(-20, 15), z: rnd(5, 35), vz: rnd(20, 60), g: 100, life: rnd(.5, 1.1), size: rnd(1.5, 4), color: Math.random() < .5 ? '#877b65' : '#5e584a', type: 'chip' });
  }
}
function flashCard(type) {
  const el = document.querySelector('#cards [data-card="' + type + '"]');
  if (!el) return;
  el.classList.remove('done');
  void el.offsetWidth;
  el.classList.add('done');
  setTimeout(() => el.classList.remove('done'), 750);
}
function floatText(wx, wy, text, color) {
  const p = mapPos(wx, wy);
  S.floats.push({ x: p.x, y: p.y - 24, text, color: color || '#e8cc90', life: 1.25 });
}
function expireRubble() {
  if (!S.props || !S.props.length) return;
  let changed = false;
  for (let i = S.props.length - 1; i >= 0; i--) {
    const p = S.props[i];
    if (p.kind !== 'rubble' || !p.life) continue;
    if (S.time - (p.born || 0) > p.life + .6) { S.props.splice(i, 1); changed = true; }
  }
  if (changed) paintMap();
}
/* 渲染层只做“看不看得见”，绝不删数据（锁步要求 update 之外不改状态） */
function rubbleVisible(p) {
  if (!p.life) return true;
  const age = S.time - (p.born || 0);
  return age <= p.life + .6;
}
function updateParticles(dt) {
  for (const p of S.particles) {
    p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt;
    p.vz -= p.g * dt; p.z += p.vz * dt;
    if (p.type === 'smoke') { p.size += p.grow * dt; p.vx *= .98; p.vy *= .98; }
  }
  S.particles = S.particles.filter(p => p.life > 0);
  for (const f of S.floats) { f.life -= dt; f.y -= 16 * dt; }
  S.floats = S.floats.filter(f => f.life > 0);
}

/* ------------- gathering ------------- */
function assignGather(u, node) {
  if (!u || !node || u.team !== PLAYER) return;
  u.order = { type: 'gather', node };
  u.gather = node; u.target = null; u.carrying = 0; u.gatherTimer = 0;
}
function nearestDropoff(u) {
  let best = null, bd = Infinity;
  for (const b of S.buildings) {
    if (b.team !== PLAYER || !B[b.type].dropoff || b.constructed === false) continue;
    const d = Math.hypot(b.x - u.x, b.y - u.y);
    if (d < bd) { bd = d; best = b; }
  }
  return best;
}
function updateGather(u, dt) {
  let node = u.gather;
  if (!node || node.amount <= 0) {
    node = nearestGold(u);
    if (!node) { u.order = null; u.gather = null; return; }
    u.gather = node;
  }
  if (u.carrying >= 10) {
    const drop = nearestDropoff(u);
    if (!drop) return;
    const p = approachPoint(u, drop, 1.15);
    if (Math.hypot(p.x - u.x, p.y - u.y) < 1.35) {
      const gain = Math.round(u.carrying * (1 + (S.tech.logistics ? .2 : 0)));
      const gGain = Math.round(gain * gatherFactionMul());
  S.gold += gGain; S.stats.gathered += gGain; S.mvp.gold += gGain;
  const kp = S.buildings.find(bb => bb.team === PLAYER && bb.type === 'keep' && bb.hp > 0);
  if (kp) floatText(kp.x, kp.y - 1.2, '+' + gGain + ' 金', '#f0d18a');
  Sound.play('coin');
      floatText(drop.x, drop.y, `+${gain}`, '#f4d37b');
      u.carrying = 0; Sound.play('coin'); updateHud(true);
    } else {
      moveTowards(u, p.x, p.y, dt, .02);
    }
    return;
  }
  if (Math.hypot(node.x - u.x, node.y - u.y) < 1.55) {
    u.moving = false; u.gatherTimer += dt;
    if (u.gatherTimer >= 1.7) {
      u.gatherTimer = 0;
      const take = Math.min(10 - u.carrying, node.amount);
      node.amount -= take; u.carrying = take;
      burst(node.x, node.y, 'gold', 4); Sound.play('coin');
      if (node.amount <= 0) {
        S.goldNodes = S.goldNodes.filter(g => g !== node);
        u.gather = nearestGold(u);
      }
    }
  } else {
    moveTowards(u, node.x, node.y, dt, .05);
  }
}

/* ------------- movement & combat ------------- */
function unitRadius(u) {
  if (!u) return .2;
  if (u.type === 'baseVehicle') return .62;
  if (u.type === 'hero' || u.type === 'knight') return .3;
  if (u.type === 'ram' || u.type === 'catapult' || u.type === 'scorpion') return .34;
  return .21;
}
function blockedAt(x, y, u = null) {
  if (terrainAt(x, y) === 'water') return true;
  const r = u ? unitRadius(u) : 0;
  if (r > 0 && narrowSlitAt(Math.floor(x), Math.floor(y), r)) return true;
  for (const b of S.buildings) {
    if (x > b.tx - .24 - r && x < b.tx + b.w + .24 + r
      && y > b.ty - .24 - r && y < b.ty + b.d + .24 + r) return true;
  }
  return false;
}
function pushStuckLog(u, free, before) {
  S.pushLog = S.pushLog || [];
  if (S.pushLog.length > 12) S.pushLog.shift();
  S.pushLog.push({
    type: u.type,
    tile: [Math.floor(u.x), Math.floor(u.y)],
    blocked: true,
    from: before || [Math.round(u.x * 100) / 100, Math.round(u.y * 100) / 100],
    to: [Math.round(free.x * 100) / 100, Math.round(free.y * 100) / 100]
  });
}
function pushOutOfBuildings(u) {
  if (u.garrisoned) return;
  const r = unitRadius(u) + .08;
  for (const b of S.buildings) {
    S.perf.pushChecks++;
    const x1 = b.tx - r, x2 = b.tx + b.w + r, y1 = b.ty - r, y2 = b.ty + b.d + r;
    if (u.x <= x1 || u.x >= x2 || u.y <= y1 || u.y >= y2) continue;
    // 四边候选落点，优先选真正空出来的那一侧，避免被推进另一栋建筑
    const cands = [
      { x: x1, y: u.y }, { x: x2, y: u.y },
      { x: u.x, y: y1 }, { x: u.x, y: y2 }
    ];
    cands.sort((a, c) => Math.hypot(a.x - u.x, a.y - u.y) - Math.hypot(c.x - u.x, c.y - u.y));
    const ok = cands.find(c => !walkBlocked(Math.floor(c.x), Math.floor(c.y), r));
    if (ok) { u.x = ok.x; u.y = ok.y; }
    else { u.x = cands[0].x; u.y = cands[0].y; }
  }
  // 推完仍在阻挡格（用小容差判定，避免把「刚好贴边」误判成卡住）：直接弹到最近空地
  if (walkBlocked(Math.floor(u.x), Math.floor(u.y), .05) || narrowSlitAt(Math.floor(u.x), Math.floor(u.y), .05)) {
    const free = nearestFreeSpot(u.x, u.y, 5, .05);
    if (free) {
      pushStuckLog(u, free);
      u.x = free.x; u.y = free.y; u.path = null;
      S.stuckTeleports = (S.stuckTeleports || 0) + 1;
    }
  }
}
/* ===== 4. PATHFINDING ===== */
function nearestFreeSpot(x, y, r, rad) {
  const radius = rad === undefined ? .34 : rad;
  for (let ring = 1; ring <= (r || 4); ring++) {
    for (let a = 0; a < 16; a++) {
      const ang = a * Math.PI / 8;
      const nx = x + Math.cos(ang) * ring * .9;
      const ny = y + Math.sin(ang) * ring * .9;
      if (nx < .4 || ny < .4 || nx > MAP - .4 || ny > MAP - .4) continue;
      const gx = Math.floor(nx), gy = Math.floor(ny);
      if (walkBlocked(gx, gy, radius) || narrowSlitAt(gx, gy, radius)) continue;
      return { x: nx, y: ny };
    }
  }
  return null;
}
function buildingBlocksPoint(x, y, r) {
  for (const b of S.buildings) {
    if (x > b.tx - .24 - r && x < b.tx + b.w + .24 + r
      && y > b.ty - .24 - r && y < b.ty + b.d + .24 + r) return true;
  }
  return false;
}
/* 一格的「夹缝」：左右皆建筑、或上下皆建筑。单位进得去出不来的就是这种格子。 */
function narrowSlitAt(tx, ty, r) {
  const B = (x, y) => (x < 0 || y < 0 || x >= MAP || y >= MAP)
    ? true : buildingBlocksPoint(x + .5, y + .5, r);
  return (B(tx - 1, ty) && B(tx + 1, ty)) || (B(tx, ty - 1) && B(tx, ty + 1));
}
function walkBlocked(tx, ty, r) {
  const x = tx + .5, y = ty + .5;
  const t = terrainAt(x, y);
  if (t === 'water') return true;          // 深水：陆军禁行；浅水/桥可走
  if (t === 'bridge') return false;
  for (const b of S.buildings) {
    if (x > b.tx - .24 - r && x < b.tx + b.w + .24 + r
      && y > b.ty - .24 - r && y < b.ty + b.d + .24 + r) return true;
  }
  return false;
}
/* 海军：只能走深水/浅水/桥；陆地与建筑都阻挡 */
function navalBlocked(tx, ty, r) {
  const x = tx + .5, y = ty + .5;
  const t = terrainAt(x, y);
  if (t !== 'water' && t !== 'shallow' && t !== 'bridge') return true;
  for (const b of S.buildings) {
    if (x > b.tx - .24 - r && x < b.tx + b.w + .24 + r
      && y > b.ty - .24 - r && y < b.ty + b.d + .24 + r) return true;
  }
  return false;
}
function blockedForUnit(u, tx, ty, r) {
  if (u && u.air) return false;
  return (u && u.naval) ? navalBlocked(tx, ty, r) : walkBlocked(tx, ty, r);
}
function canTarget(attacker, target) {
  if (!attacker || !target) return true;
  const tAir = !!target.air;
  if (tAir && !attacker.antiAir && !attacker.air) return false;
  if (attacker.type === 'aaBallista' && !tAir) return false;
  if (attacker.air && tAir) return false;
  return true;
}
function segBlocked(ax, ay, bx, by, r) {
  const d = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(d / .3));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (walkBlocked(Math.floor(ax + (bx - ax) * t), Math.floor(ay + (by - ay) * t), r)) return true;
  }
  return false;
}
function lineBlocked(u, tx, ty) {
  const d = Math.hypot(tx - u.x, ty - u.y);
  if (d < .15) return false;
  const steps = Math.ceil(d / .35);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (blockedAt(u.x + (tx - u.x) * t, u.y + (ty - u.y) * t, u)) return true;
  }
  return false;
}
// 网格 A*：绕开建筑与水面。失败返回 null，调用方回退到直线移动。
/* 雏形：从某个被挡住的格子向外 BFS，找最近的可站立格（3-6 格内）。 */
function bfsFreeTile(tx, ty, r, maxR) {
  const limit = maxR === undefined ? 5 : maxR;
  const seen = new Set([tx + ',' + ty]);
  const q = [[tx, ty, 0]];
  while (q.length) {
    const [x, y, d] = q.shift();
    if (x >= 0 && y >= 0 && x < MAP && y < MAP
      && !walkBlocked(x, y, r) && !narrowSlitAt(x, y, r)) return { x: x + .5, y: y + .5 };
    if (d >= limit) continue;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= MAP || ny >= MAP) continue;
      const key = nx + ',' + ny;
      if (seen.has(key)) continue;
      seen.add(key);
      q.push([nx, ny, d + 1]);
    }
  }
  return null;
}
/* 起点脱困：单位卡在阻挡格时，先瞬移到附近空地再寻路。 */
function unstickUnitAt(unit, sx, sy, r) {
  if (!unit) return { x: sx, y: sy };
  const tx = Math.floor(sx), ty = Math.floor(sy);
  // 只有「真的在建筑体内 / 水里 / 窄缝」才救：用半径余量判定会把贴墙也当成卡住，
  // 于是每次寻路都传送一次，stuckTeleports 会飙到四位数。
  const buried = terrainAt(sx, sy) === 'water' || insideBuildingAt(sx, sy, .01)
    || narrowSlitAt(tx, ty, Math.min(r, .05));
  if (!buried) return { x: sx, y: sy };
  if (unit && S.time - (unit.lastEscape || -9) < 1.0) return { x: sx, y: sy };
  const free = bfsFreeTile(tx, ty, r, 5);
  if (!free) return { x: sx, y: sy };
  if (unit) unit.lastEscape = S.time;
  pushStuckLog(unit, free, [sx, sy]);
  unit.x = free.x; unit.y = free.y;
  unit.path = null; unit.pathGoal = null;
  S.stuckTeleports = (S.stuckTeleports || 0) + 1;
  return { x: unit.x, y: unit.y };
}
/* 真正卡住：中心已经在建筑体内，或整个格子不可站立（水/被建筑覆盖/窄缝）。
   只是贴着墙皮（半径余量）不算，避免把正常贴墙当成卡死反复传送。 */
function insideBuildingAt(x, y, pad = .01) {
  for (const b of S.buildings) {
    if (x > b.tx + pad && x < b.tx + b.w - pad
      && y > b.ty + pad && y < b.ty + b.d - pad) return true;
  }
  return false;
}
function trulyStuck(u) {
  if (!u) return false;
  if (terrainAt(u.x, u.y) === 'water') return true;
  return insideBuildingAt(u.x, u.y, .01);
}
/* 站进「只能进不能出」的窄缝也算需要救援，但这条只在 2 秒规则里用：
   密集建筑群里正常站位常常就落在 1 格缝里，逐帧判定会疯狂来回传送。 */
function slitStuck(u) {
  if (!u) return false;
  return trulyStuck(u) || narrowSlitAt(Math.floor(u.x), Math.floor(u.y), .05);
}
/* 兜底不变式：任何时刻，单位都不允许停在阻挡格上。
   一旦发现（分离力、推挤、建筑落成都可能造成），立刻送到最近的空地。 */
function ensureNotBlocked(u) {
  if (!u || u.hp <= 0 || u.garrisoned) return false;
  if (!trulyStuck(u)) return false;
  if (S.time - (u.lastEscape || -9) < 1.0) return false;   // 防抖：同一单位 1 秒内只救一次
  const free = bfsFreeTile(Math.floor(u.x), Math.floor(u.y), unitRadius(u), 6)
    || nearestFreeSpot(u.x, u.y, 8, unitRadius(u));
  if (!free) return false;
  u.lastEscape = S.time;
  pushStuckLog(u, free);
  u.x = free.x; u.y = free.y;
  u.path = null; u.pathGoal = null;
  u.dbgBlocked = false;
  S.stuckTeleports = (S.stuckTeleports || 0) + 1;
  return true;
}
function findPath(sx, sy, tx, ty, r, unit) {
  const started = unstickUnitAt(unit, sx, sy, r);
  sx = started.x; sy = started.y;
  const W = MAP, N = W * W;
  const blocked = new Uint8Array(N);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) if (blockedForUnit(unit, x, y, r)) blocked[y * W + x] = 1;
  }
  // 通路网格后处理：把两侧都被挡住的窄缝也标成不可通行，杜绝「进得去出不来」
  const baseBlocked = blocked.slice();
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (baseBlocked[i]) continue;
      const l = x > 0 ? baseBlocked[i - 1] : 1;
      const rt = x < W - 1 ? baseBlocked[i + 1] : 1;
      const up = y > 0 ? baseBlocked[i - W] : 1;
      const dn = y < W - 1 ? baseBlocked[i + W] : 1;
      if ((l && rt) || (up && dn)) blocked[i] = 1;
    }
  }
  const svx = clamp(Math.floor(sx), 0, W - 1), svy = clamp(Math.floor(sy), 0, W - 1);
  const s = svy * W + svx;
  let gx = clamp(Math.floor(tx), 0, W - 1), gy = clamp(Math.floor(ty), 0, W - 1);
  if (blocked[gy * W + gx]) {
    let best = -1, bd = Infinity;
    for (let y = 0; y < W; y++) {
      for (let x = 0; x < W; x++) {
        if (blocked[y * W + x]) continue;
        const dd = Math.hypot(x - gx, y - gy);
        if (dd < bd) { bd = dd; best = y * W + x; }
      }
    }
    if (best < 0) return null;
    gx = best % W; gy = (best / W) | 0;
  }
  const goal = gy * W + gx;
  if (s === goal) return [{ x: tx, y: ty }];

  const gScore = new Float32Array(N).fill(Infinity);
  const from = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const open = [];
  const push = (i, fv) => {
    open.push([fv, i]);
    let k = open.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (open[p][0] <= open[k][0]) break;
      const t = open[p]; open[p] = open[k]; open[k] = t; k = p;
    }
  };
  const pop = () => {
    const top = open[0], last = open.pop();
    if (open.length) {
      open[0] = last;
      let k = 0;
      for (;;) {
        const l = k * 2 + 1, rr = l + 1;
        let m = k;
        if (l < open.length && open[l][0] < open[m][0]) m = l;
        if (rr < open.length && open[rr][0] < open[m][0]) m = rr;
        if (m === k) break;
        const t = open[m]; open[m] = open[k]; open[k] = t; k = m;
      }
    }
    return top[1];
  };
  gScore[s] = 0;
  push(s, 0);
  let iter = 0;
  while (open.length && iter < 4000) {
    iter++;
    const cur = pop();
    if (cur === goal) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    const cx = cur % W, cy = (cur / W) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= W) continue;
        const ni = ny * W + nx;
        if (blocked[ni] || closed[ni]) continue;
        if (dx && dy && (blocked[cy * W + nx] || blocked[ny * W + cx])) continue;
        const ng = gScore[cur] + (dx && dy ? 1.4142 : 1);
        if (ng < gScore[ni]) {
          gScore[ni] = ng;
          from[ni] = cur;
          push(ni, ng + Math.hypot(nx - gx, ny - gy));
        }
      }
    }
  }
  if (from[goal] < 0) return null;
  const pts = [];
  let n = goal, guard = 0;
  while (n !== s && n >= 0 && guard++ < 4000) {
    pts.push({ x: (n % W) + .5, y: ((n / W) | 0) + .5 });
    n = from[n];
  }
  if (!pts.length) return [{ x: tx, y: ty }];
  pts.reverse();
  // 拉直：能直视的中间点全部跳过
  const out = [];
  let curX = sx, curY = sy, i = 0;
  while (i < pts.length - 1) {
    let k = pts.length - 1;
    while (k > i && segBlocked(curX, curY, pts[k].x, pts[k].y, r)) k--;
    out.push(pts[k]);
    curX = pts[k].x; curY = pts[k].y;
    if (k >= pts.length - 1) break;
    i = k + 1;
  }
  if (!out.length) out.push(pts[pts.length - 1]);
  out[out.length - 1] = { x: tx, y: ty };
  return out;
}
function separateUnits() {
  const list = S.units.filter(u => u.hp > 0 && !u.garrisoned && u.type !== 'baseVehicle');
  const CELL = 2, grid = new Map();
  for (const u of list) {
    const k = ((u.x / CELL) | 0) + ',' + ((u.y / CELL) | 0);
    let cell = grid.get(k);
    if (!cell) { cell = []; grid.set(k, cell); }
    cell.push(u);
  }
  const fanatics = S.units.filter(u => u.type === 'fanatic' && u.hp > 0 && !u.garrisoned);
  const offsets = [[0, 0], [1, 0], [1, 1], [0, 1], [-1, 1]];
  for (const [key, cell] of grid) {
    const parts = key.split(',');
    const cx = +parts[0], cy = +parts[1];
    for (const [ox, oy] of offsets) {
      const same = ox === 0 && oy === 0;
      const other = same ? cell : grid.get((cx + ox) + ',' + (cy + oy));
      if (!other) continue;
      for (let i = 0; i < cell.length; i++) {
        const a = cell[i];
        for (let j = same ? i + 1 : 0; j < other.length; j++) {
          const b = other[j];
          S.perf.sep++;
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          const min = unitRadius(a) + unitRadius(b);
          if (d >= min) continue;
          if (d < .0001) { a.x -= .02; b.x += .02; continue; }
          let push = (min - d) * .55;
      if (!isFriendlyTeam(a.team, b.team)) {
        const foe = a.team === ENEMY ? a : b;
        const runner = b.team === ENEMY ? b : a;
        if (fanatics.length && fanatics.some(f => !isFriendlyTeam(f.team, foe.team) && Math.hypot(f.x - foe.x, f.y - foe.y) < 2)) push *= 3;
      }
          const nx = dx / d, ny = dy / d;
          const ax = a.x - nx * push, ay = a.y - ny * push;
          const bx2 = b.x + nx * push, by2 = b.y + ny * push;
          if (!blockedAt(ax, ay, a)) { a.x = ax; a.y = ay; }
          if (!blockedAt(bx2, by2, b)) { b.x = bx2; b.y = by2; }
        }
      }
    }
  }
  for (const u of list) {
    u.x = clamp(u.x, .3, MAP - .3); u.y = clamp(u.y, .3, MAP - .3);
    pushOutOfBuildings(u);
    ensureNotBlocked(u);      // 最终不变式：本帧结束时不允许有人卡在建筑/窄缝里
  }
}
function moveTowards(u, tx, ty, dt, stop = 0) {
  if (!u.pathGoal || Math.hypot(tx - u.pathGoal.x, ty - u.pathGoal.y) > 1.2) {
    u.path = null; u.pathGoal = null; u.pathRepath = 0; u.stuck = 0;
  }
  let gx = tx, gy = ty;
  if (u.path && u.path.length) {
    while (u.path.length > 1 && Math.hypot(u.x - u.path[0].x, u.y - u.path[0].y) < .5) u.path.shift();
    gx = u.path[0].x; gy = u.path[0].y;
  } else if (!u.path) {
    if (blockedForUnit(u, Math.floor(u.x), Math.floor(u.y), unitRadius(u))) {
      const free = nearestFreeSpot(u.x, u.y, 4, unitRadius(u));
      if (free) {
        u.x = free.x; u.y = free.y; u.path = null;
        S.stuckTeleports = (S.stuckTeleports || 0) + 1;
      }
    }
    if (S.time < (u.pathRetryAt || 0)) {
      // 重算冷却中：这一帧不做直线检测，直接沿旧方向走
      S.perf.pathCool++;
    } else if (lineBlocked(u, tx, ty)) {
      S.perf.pathReq++;
      if (S.pathBudget > 0) {
        S.pathBudget--;
        S.perf.path++;
        const p = findPath(u.x, u.y, tx, ty, unitRadius(u), u);
        if (p && p.length) {
          u.path = p; u.pathGoal = { x: tx, y: ty };
          gx = p[0].x; gy = p[0].y;
        } else {
          u.pathRetryAt = S.time + .4;
        }
      } else {
        S.perf.pathDef++;
        u.pathRetryAt = S.time + .4;
      }
    }
  }
  const dx = gx - u.x, dy = gy - u.y, d = Math.hypot(dx, dy);
  const terr = terrainAt(u.x, u.y);
  const terrainSpeed = terrainSpeedAt(u, terr);
  const step = d > .0001 ? Math.min(d, U[u.type].speed * terrainSpeed * (u.slowT > 0 ? .55 : 1) * (u.buffSpd || 1)
    * (u.team === ENEMY ? (S.enemyMods?.speed || 1) : (u.team === PLAYER ? techSpeedMul(u) * unitSpeedFactionMul(u.type) * (u.buffT > 0 ? 1 : (u.fatigueT > 0 ? .9 : 1)) : 1)) * dt) : 0;
  let moved = false;
  if (step > .0001) {
    const nx = u.x + dx / d * step, ny = u.y + dy / d * step;
    if (!blockedAt(nx, ny, u)) { u.x = nx; u.y = ny; moved = true; }
    else if (!blockedAt(nx, u.y, u)) { u.x = nx; moved = true; }
    else if (!blockedAt(u.x, ny, u)) { u.y = ny; moved = true; }
  }
  if (!moved) {
    u.stuck = (u.stuck || 0) + 1;
    if (u.stuck > 2 && (u.pathRepath || 0) < 6) {
      u.path = null; u.pathGoal = null;
      u.pathRepath = (u.pathRepath || 0) + 1;
      u.stuck = 0;
    }
  } else {
    u.stuck = 0;
    if (Math.abs(dx - dy) > .01) u.facing = (dx - dy) >= 0 ? 1 : -1;
  }
  u.x = clamp(u.x, .3, MAP - .3);
  u.y = clamp(u.y, .3, MAP - .3);
  u.moving = moved;
  if (u.path && u.path.length === 1 && Math.hypot(u.x - u.path[0].x, u.y - u.path[0].y) < .45) u.path = null;
  if (Math.hypot(tx - u.x, ty - u.y) <= Math.max(stop, .05) + .05) {
    u.path = null; u.pathGoal = null; u.moving = false;
    return true;
  }
  return false;
}
function approachPoint(u, target, pad = .8) {
  if (target.kind === 'building') {
    const cx = clamp(u.x, target.tx, target.tx + target.w);
    const cy = clamp(u.y, target.ty, target.ty + target.d);
    let dx = u.x - cx, dy = u.y - cy;
    if (dx === 0 && dy === 0) { dx = u.x - target.x; dy = u.y - target.y; }
    const d = Math.hypot(dx, dy) || 1;
    return { x: cx + dx / d * pad, y: cy + dy / d * pad };
  }
  return { x: target.x, y: target.y };
}
function distanceTo(u, target) {
  if (target.kind === 'building') {
    const cx = clamp(u.x, target.tx, target.tx + target.w);
    const cy = clamp(u.y, target.ty, target.ty + target.d);
    return Math.hypot(u.x - cx, u.y - cy);
  }
  return Math.hypot(u.x - target.x, u.y - target.y);
}
function findEnemyNear(u, radius) {
  let best = null, bd = Infinity;
  for (const e of S.units) {
    if (isFriendlyTeam(e.team, u.team) || e.hp <= 0 || e.garrisoned) continue;
    if (!canTarget(u, e)) continue;
    if (u.team !== ENEMY && !isVisibleToPlayer(e.x, e.y)) continue;
    const d = Math.hypot(e.x - u.x, e.y - u.y);
    if (d < bd && d <= radius) { bd = d; best = e; }
  }
  if (best) return best;
  for (const b of S.buildings) {
    if (isFriendlyTeam(b.team, u.team) || b.hp <= 0) continue;
    if (u.team !== ENEMY && !isVisibleToPlayer(b.x, b.y)) continue;
    const d = distanceTo(u, b);
    if (d < bd && d <= radius + .5) { bd = d; best = b; }
  }
  return best;
}
function targetPriority(target) {
  if (target.kind === 'building') {
    if (target.type === 'keep') return 52;
    if (target.type === 'barracks' || target.type === 'workshop') return 44;
    if (target.type === 'tower' || target.type === 'ballista') return 16;
    if (target.type === 'farm') return 22;
    return 32;
  }
  if (target.type === 'peasant') return 58;
  if (target.type === 'hero') return 54;
  if (target.type === 'ram' || target.type === 'catapult' || target.type === 'scorpion') return 40;
  if (target.type === 'shaman' || target.type === 'priest') return 36;
  if (target.type === 'archer' || target.type === 'crossbowman') return 28;
  if (target.type === 'knight') return 20;
  return 24;
}
function findSmartTarget(u, radius) {
  let best = null, bestScore = -Infinity;
  const consider = (e, d) => {
    if (e.hp <= 0 || e.garrisoned || isFriendlyTeam(e.team, u.team)) return;
    if (!canTarget(u, e)) return;
    if (u.team !== ENEMY && !isVisibleToPlayer(e.x, e.y)) return;
    if (d > radius) return;
    const lowHp = e.maxHp ? clamp((e.maxHp - e.hp) / e.maxHp, 0, 1) * 12 : 0;
    const score = targetPriority(e) + lowHp - d * 2.2;
    if (score > bestScore) { bestScore = score; best = e; }
  };
  for (const e of S.units) consider(e, Math.hypot(e.x - u.x, e.y - u.y));
  for (const b of S.buildings) consider(b, distanceTo(u, b));
  return best;
}
function orderMove(u, x, y) {
  if (u.team === PLAYER) u.manualUntil = S.time + 6;
  u.order = { type: 'move', x, y }; u.target = null; u.gather = null; u.crateRun = null;
}
function orderAttack(u, target) {
  u.order = { type: 'attack', target }; u.target = target; u.gather = null; u.crateRun = null;
}
/* ===== 5. COMBAT ===== */
function damageLayers(type, targetType) {
  const base = U[type] ? U[type].dmg : 0;
  const bonus = UNIT_BONUS[type] || {};
  let bMul = 1;
  if (bonus.vsCavalry && CAVALRY_TYPES.has(targetType)) bMul *= bonus.vsCavalry;
  const fMul = unitDmgFactionMul(type);
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return { base, unitBonus: r3(bMul), factionMul: r3(fMul), total: r3(base * bMul * fMul) };
}
function faceUnit(u, target) {
  const p1 = mapPos(u.x, u.y), p2 = mapPos(target.x, target.y);
  if (Math.abs(p2.x - p1.x) > .01) u.facing = p2.x >= p1.x ? 1 : -1;
}
function shoot(u, target, dmg, team) {
  let power = (dmg || U[u.type].dmg) * (team === ENEMY ? (S.enemyMods?.dmg || 1) : 1) * (u.buffDmg || 1);
  const bonus = UNIT_BONUS[u.type] || {};
  if (target.kind === 'building' && bonus.vsBuilding) power *= bonus.vsBuilding;
  if (target.kind === 'unit' && bonus.vsUnit) power *= bonus.vsUnit;
  if (team === PLAYER) power *= techDmgMul(u) * unitDmgFactionMul(u.type);
  if (u.type === 'catapult') {
    spawnBoulder(u.x, u.y, U[u.type].h * .72, target, power, team, u);
    Sound.play('boom');
    return;
  }
  if (u.type === 'shaman' || u.type === 'priest') spawnBolt(u.x, u.y, U[u.type].h * .65, target, power, team, u.type === 'priest', u);
  else spawnArrow(u.x, u.y, u.kind === 'building' ? B[u.type].h * .7 : U[u.type].h * .65, target, power, team, u);
  Sound.play('bow');
}
// 狂信徒自爆：半径 1.5 格，对单位 60、对建筑 30（减半）
function explodeAt(x, y, team, radius, unitDmg, buildDmg) {
  burst(x, y, 'dust', 18);
  burst(x, y, 'fire', 14);
  burst(x, y, 'spark', 10);
  floatText(x, y - .6, '自爆', '#ff9b5a');
  if (S.shakeOn) S.shake = Math.min(2.4, (S.shake || 0) + 1.2);
  for (const e of [...S.units]) {
    if (e.hp <= 0 || e.garrisoned || isFriendlyTeam(e.team, team)) continue;
    if (!canTarget({ team, antiAir: false }, e)) continue;
    if (Math.hypot(e.x - x, e.y - y) > radius) continue;
    damage(e, unitDmg, null);
  }
  for (const b of [...S.buildings]) {
    if (b.hp <= 0 || isFriendlyTeam(b.team, team)) continue;
    if (distanceTo({ x, y }, b) > radius + Math.max(b.w, b.d) * .5) continue;
    damage(b, buildDmg, null);
  }
  Sound.play('boom');
}
function heroCleave(u, target) {
  const radius = 2.1;
  burst(target.x, target.y, 'dust', 16);
  burst(target.x, target.y, 'spark', 12);
  floatText(target.x, target.y - .7, '裂地斩', '#ffd77a');
  for (const e of [...S.units]) {
    if (isFriendlyTeam(e.team, u.team) || e.hp <= 0 || e === target) continue;
    if (Math.hypot(e.x - target.x, e.y - target.y) > radius) continue;
    damage(e, U.hero.dmg * .62 * (u.team === PLAYER ? techDmgMul(u) : 1), u);
  }
  Sound.play('boom');
}
function engage(u, target, dt) {
  if (u.type === 'fanatic') {
    const d0 = Math.hypot(target.x - u.x, target.y - u.y);
    if (d0 > 1) moveTowards(u, target.x, target.y, dt);
    u.moving = d0 > 1;
    return;
  }
  if (!target || target.hp <= 0) { u.target = null; return; }
  const range = (u.militiaT > 0 ? MILITIA.range : U[u.type].range) + (u.team === PLAYER ? unitRangeFactionAdd(u.type) : 0) + (target.kind === 'building' ? .8 : 0) + (isRangedType(u.type) && onHighland(u) ? 1 : 0);
  const d = distanceTo(u, target);
  faceUnit(u, target);
  if (d <= range) {
    u.moving = false;
    if (u.attackCd <= 0) {
      u.attackCd = u.militiaT > 0 ? 1.1 : U[u.type].cd;
      u.attackAnim = .32;
      if (u.type === 'archer' || u.type === 'crossbowman' || u.type === 'scorpion' || u.type === 'catapult' || u.type === 'priest' || u.type === 'shaman' || u.type === 'tower' || u.type === 'keep') shoot(u, target, U[u.type] ? U[u.type].dmg : B[u.type].attack.dmg, u.team);
      else {
        const mBonus = UNIT_BONUS[u.type] || {};
        let mul = 1;
        if (mBonus.vsCavalry && target.kind === 'unit' && CAVALRY_TYPES.has(target.type)) mul *= mBonus.vsCavalry;
        if (target.kind === 'building' && mBonus.vsBuilding) mul *= mBonus.vsBuilding;
        if (u.team === PLAYER) mul *= techDmgMul(u) * unitDmgFactionMul(u.type);
        mul *= techDamageMul(u.team, true);
        damage(target, (u.militiaT > 0 ? MILITIA.dmg : U[u.type].dmg) * mul * (u.team === ENEMY ? (S.enemyMods?.dmg || 1) : 1), u);
        if (u.type === 'hero' && u.cleaveCd <= 0) {
          u.cleaveCd = U.hero.cleaveEvery || 8;
          heroCleave(u, target);
        }
        Sound.play('sword');
      }
      Voice.play('attack', u);
    }
  } else {
    const p = approachPoint(u, target, U[u.type].range > 2 ? U[u.type].range * .8 : 1.0);
    moveTowards(u, p.x, p.y, dt, .02);
  }
}
function updateUnit(u, dt) {
  if (u.wrappedBy) {
    const m = S.units.find(x => x.id === u.wrappedBy && x.hp > 0);
    if (m) return;                 // 被缠绕：完全瘫痪
    u.wrappedBy = null;
  }
  u.dbgBlocked = trulyStuck(u);
  // 锚点式卡死检测：每 0.5 秒和锚点比位移，避免「被推挤来回抖动」时逐帧位移过大而漏判
  if (!u.stuckAnchor) u.stuckAnchor = { x: u.x, y: u.y, t: 0 };
  u.stuckAnchor.t += dt;
  if (u.stuckAnchor.t >= .5) {
    const moved = Math.hypot(u.x - u.stuckAnchor.x, u.y - u.stuckAnchor.y);
    const wantsMove = !!(u.order || u.target);
    if (wantsMove && moved < .15) u.stillT = (u.stillT || 0) + u.stuckAnchor.t;
    else u.stillT = 0;
    u.stuckAnchor = { x: u.x, y: u.y, t: 0 };
  }
  // 强制位移：2 秒没动且脚下是阻挡格 -> 无视碰撞，直接送到空地
  if ((u.stillT || 0) >= 2 && slitStuck(u)) {
    u.stillT = 0;
    if (trulyStuck(u)) { ensureNotBlocked(u); }
    else {
      const free = bfsFreeTile(Math.floor(u.x), Math.floor(u.y), unitRadius(u), 6);
      if (free && S.time - (u.lastEscape || -9) > 1.2) {
        u.lastEscape = S.time;
        pushStuckLog(u, free);
        u.x = free.x; u.y = free.y; u.path = null; u.pathGoal = null;
        S.stuckTeleports = (S.stuckTeleports || 0) + 1;
      }
    }
  } else if ((u.stillT || 0) >= 3) {
    u.stillT = 0;
    const free = nearestFreeSpot(u.x, u.y, 5, unitRadius(u));
    if (free) {
      pushStuckLog(u, free);
      u.x = free.x; u.y = free.y; u.path = null; u.pathGoal = null;
      S.stuckTeleports = (S.stuckTeleports || 0) + 1;
    }
  }
  if (u.type === 'fanatic') {
    if (u.fuseT > 0) {
      u.fuseT -= dt;
      if (u.fuseT <= 0) {
        explodeAt(u.x, u.y, u.team, 1.5, 80, 30);
        u.hp = 0;
        kill(u);
        return;
      }
    } else {
      // 只有「攻击移动 / 攻击」指令才索敌；普通移动与闲置绝不会路过就炸
      const hunting = !!u.order && (u.order.type === 'attackMove' || u.order.type === 'attack');
      if (!hunting) {
        if (u.target) u.target = null;
      } else {
        let nd = Infinity, nearest = null;
        for (const e of S.units) {
          if (e.hp <= 0 || e.garrisoned || isFriendlyTeam(e.team, u.team)) continue;
          const d = Math.hypot(e.x - u.x, e.y - u.y);
          if (d < nd) { nd = d; nearest = e; }
        }
        for (const b of S.buildings) {
          if (b.hp <= 0 || b.dead || isFriendlyTeam(b.team, u.team)) continue;
          const d = distanceTo(u, b);
          if (d < nd) { nd = d; nearest = b; }
        }
        if (nearest && !u.target) u.target = nearest;
        if (nd <= 1) {
          u.fuseT = .5;
          Sound.play('ui');
          floatText(u.x, u.y - .8, '引线！', '#ff6a4a');
        }
      }
    }
  }
  u.attackCd -= dt;  u.flash = Math.max(0, u.flash - dt);
  u._movedThisFrame = Math.hypot(u.x - (u._fx === undefined ? u.x : u._fx), u.y - (u._fy === undefined ? u.y : u._fy));
  u._fx = u.x; u._fy = u.y;
  if (u.fatigueT > 0) u.fatigueT -= dt;
  if (S.shake > 0) S.shake = Math.max(0, S.shake - dt * 9);
  if (u.militiaT > 0) {
    u.militiaT -= dt;
    if (u.militiaT <= 0) revertMilitia(u);
  }
  if (u.buffT > 0) {
    u.buffT -= dt;
    if (u.buffT <= 0) { u.buffT = 0; u.buffSpd = 1; u.buffDmg = 1; }
  }
  u.attackAnim = Math.max(0, u.attackAnim - dt);
  u.scan -= dt;
  u.moving = false;
  if (u.hp <= 0 || u.garrisoned) return;
  if (u.stunT > 0) { u.stunT -= dt; u.moving = false; return; }
  if (u.slowT > 0) u.slowT -= dt;
  if (u.type === 'hero') {
    if (u.cleaveCd > 0) u.cleaveCd -= dt;
    if (S.time - u.lastHurt > 5 && u.hp < u.maxHp) {
      u.hp = Math.min(u.maxHp, u.hp + 7 * dt);
      if (Math.random() < dt * 3) particle(u.x + rnd(-.3, .3), u.y, { vx: rnd(-3, 3), vy: rnd(-5, -1), z: rnd(10, 28), vz: rnd(6, 14), g: -2, life: rnd(.4, .8), size: rnd(.8, 1.6), color: '#9fe0b8', type: 'spark' });
    }
  }
  if (u.type === 'shaman' || u.type === 'priest') {
    u.healTimer -= dt;
    if (u.healTimer <= 0) {
      u.healTimer = 1.4;
      const holy = u.type === 'priest';
      for (const e of S.units) {
        if (e.team !== u.team || e.hp <= 0 || e.hp >= e.maxHp) continue;
        if (Math.hypot(e.x - u.x, e.y - u.y) > 4.2) continue;
        e.hp = Math.min(e.maxHp, e.hp + 8);
        particle(e.x, e.y, { vx: rnd(-4, 4), vy: rnd(-7, -1), z: rnd(10, 28), vz: rnd(6, 16), g: -2, life: rnd(.4, .8), size: rnd(1, 2), color: holy ? '#ffe3a0' : '#9ee5a8', type: 'spark' });
      }
    }
  }

  if (u.order && u.order.type === 'gather' && u.team === PLAYER) {
    updateGather(u, dt);
    return;
  }
  if (u.order && u.order.type === 'attack') {
    if (!u.target || u.target.hp <= 0) { u.order = null; u.target = null; }
    else { engage(u, u.target, dt); return; }
  }
  if (u.order && u.order.type === 'attackMove') {
    if (u.target && u.target.hp > 0) { engage(u, u.target, dt); return; }
    u.target = null;
    if (u.scan <= 0) {
      u.scan = .35;
      const found = findEnemyNear(u, 6.2);
      if (found) { u.target = found; return; }
    }
    const done = moveTowards(u, u.order.x, u.order.y, dt, .05);
    if (done) {
      u.order = null;
      const found = findEnemyNear(u, 7);
      if (found) u.target = found;
    }
    return;
  }
  if (u.order && u.order.type === 'patrol') {
    const done = moveTowards(u, u.order.x, u.order.y, dt, .04);
    if (done) {
      const p = u.patrol || { ax: u.x, ay: u.y };
      const back = Math.hypot(u.x - p.ax, u.y - p.ay) > 1.2;
      u.order = back ? { type: 'patrol', x: p.ax, y: p.ay } : { type: 'patrol', x: p.bx, y: p.by };
      u.patrol = p;
    }
    return;
  }
  if (u.order && u.order.type === 'move') {
    if (u.target && u.target.hp > 0) { engage(u, u.target, dt); return; }
    if (u.crateRun) {
      // 箱子没了（被捡/到期）、超时没走到、或进入交火距离：立刻放弃拾箱
      if (!S.crates.includes(u.crateRun)) {
        u.crateRun = null; u.order = null;
        S.crateStats.aborts++; S.crateAborts.gone++;
        return;
      }
      if (u.crateRunT != null && S.time - u.crateRunT > (u.crateRunLimit || 20)) {
        u.crateRun = null; u.order = null;
        S.crateStats.aborts++; S.crateAborts.timeout++;
        return;
      }
      if (u.team === ENEMY && u.scan <= 0) {
        u.scan = .35;
        // 交火距离 = 武器射程 + 1.2 格（不是 aggro、也不是视野）
        const foe = findSmartTarget(u, (U[u.type].range || 1) + 1.2);
        if (foe) {
          u.crateRun = null; u.order = null; u.target = foe;
          S.crateStats.aborts++; S.crateAborts.combat++;
          return;
        }
      }
    }
    const done = moveTowards(u, u.order.x, u.order.y, dt, .04);
    if (done) { u.order = null; u.crateRun = null; }
    return;
  }
  // idle
  if (u.target && u.target.hp > 0) { engage(u, u.target, dt); return; }
  u.target = null;
  if (u.team === PLAYER || u.team === ENEMY || u.team === ALLY) {
    if (u.scan <= 0) {
      u.scan = .55;
      const found = u.team === ENEMY || u.team === ALLY
        ? findSmartTarget(u, U[u.type].aggro || 0)
        : findEnemyNear(u, U[u.type].aggro || 0);
      if (found) { u.target = found; return; }
    }
  }
}
function solveOverlap() {
  const arr = S.units;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i].garrisoned) continue;
    for (let j = i + 1; j < arr.length; j++) {
      if (arr[j].garrisoned) continue;
      const a = arr[i], b = arr[j];
      if (!!a.naval !== !!b.naval) continue;
      if (!!a.air !== !!b.air) continue;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
      const min = .54;
      if (d > .001 && d < min) {
        const push = (min - d) * .5;
        a.x -= dx / d * push; a.y -= dy / d * push;
        b.x += dx / d * push; b.y += dy / d * push;
      }
    }
  }
}
function gainXp(u, amount) {
  if (!u || u.team !== PLAYER || u.rank >= 3 || u.hp <= 0) return;
  u.xp += amount;
  const need = u.rank === 1 ? 100 : 260;
  if (u.xp < need) return;
  u.xp -= need;
  u.rank++;
  const oldMax = u.maxHp;
  u.maxHp = Math.round(u.maxHp * 1.15);
  u.hp += u.maxHp - oldMax;
  floatText(u.x, u.y, `晋升 · ${RANKS[u.rank]}`, '#ffd77a');
  burst(u.x, u.y, 'spark', 14);
  Sound.play(u.rank === 3 ? 'horn' : 'ui');
}
function damage(target, amount, source) {
  if (!target || target.hp <= 0 || target.garrisoned) return;
  if (!S.mvp) S.mvp = { kills: 0, dmgB: 0, gold: 0 };
  if (S.devGod && (target.team === PLAYER || target.team === ALLY)) return;   // dev: god mode
  // 灰烬：站在焦土上的攻击者伤害 +10%
  if (source && source.kind === 'unit' && source.hp > 0 && terrainAt(source.x, source.y) === 'ash') amount *= 1.1;
  amount *= techArmorMul(target.team);
  target.hp -= amount;
  target.flash = .14;
  target.lastHurt = S.time;
  if (target.kind === 'unit' && S.shakeOn) S.shake = Math.min(2.2, (S.shake || 0) + .5);
  if (target.kind === 'unit' && amount >= 1 && S.floats.length < 26 && S.time - (target.lastDmgText || 0) > .5) {
    target.lastDmgText = S.time;
    floatText(target.x, target.y - .6, String(Math.max(1, Math.round(amount))), target.team === PLAYER ? '#ff9d8f' : '#ffe39a');
  }
  if (target.kind === 'unit' && amount > 0 && Math.random() < .34) Voice.play('hit', target);
  if (amount > 0) {
    if (source && source.kind === 'unit' && isRangedType(source.type))
      Sound.play(source.type === 'crossbowman' || source.type === 'scorpion' ? 'crossbow' : 'bow');
    else Sound.play(Math.random() < .5 ? 'metal' : 'flesh');
  }
  if (target.kind === 'building' && amount > 0) Sound.play('crack');
  if (source && source.kind === 'unit' && target.kind === 'building' && source.team === PLAYER) S.mvp.dmgB += amount;
  const p = mapPos(target.x, target.y);
  burst(target.x, target.y, 'spark', 4);
  if (target === undefined) return;
  if (target.team === PLAYER) {
    if (S.time - S.lastUnderAttack > 8) {
      S.lastUnderAttack = S.time;
      toast(target.kind === 'building' ? `${bname(target)}正遭受攻击！` : '我军正遭受攻击！', 'warn', 'shield');
    }
  }
  if (target.hp <= 0) {
    if (source && source.kind === 'unit' && source.team === PLAYER && target.team === ENEMY) {
      S.lastKiller = PLAYER;
      source.kills = (source.kills || 0) + 1;
      gainXp(source, Math.max(10, Math.round((target.maxHp || 100) * .35)));
    }
    kill(target);
  }
  else if (target.kind === 'building' && target.hp < target.maxHp * .45 && Math.random() < .12) burst(target.x, target.y, 'fire', 2);
}
function playerHasBase() {
  return S.buildings.some(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0)
    || S.units.some(u => u.team === PLAYER && u.type === 'baseVehicle' && u.hp > 0);
}
function playerHasKeep() {
  return S.buildings.some(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0);
}
function playerHasBuilding(type) {
  return S.buildings.some(b => b.team === PLAYER && b.type === type && b.hp > 0 && b.constructed !== false);
}
function buildingTier(type) { return BUILD_TIER[type] || 1; }
function tierRequirement(type) {
  const tier = buildingTier(type);
  return tier <= 1 ? null : (TIER_REQ[tier] || null);
}
function buildingTierUnlocked(type) {
  const req = tierRequirement(type);
  return !req || playerHasBuilding(req);
}
function techBuildingKey(t) {
  return (t && (t.building || t.superBuilding)) || null;
}
function techBuildingReady(t) {
  const key = techBuildingKey(t);
  return !key || playerHasBuilding(key);
}
function selectedSuper() {
  return S.superKey ? SUPERS[S.superKey] : null;
}
function enemyHasKeep() {
  return S.buildings.some(b => b.team === ENEMY && b.type === 'keep' && b.hp > 0);
}
/* The whole friendly team (player + same-team allies) still has a base? */
function friendlyHasBase() {
  return playerHasBase()
    || S.buildings.some(b => b.team === ALLY && b.type === 'keep' && b.hp > 0)
    || S.units.some(u => u.team === ALLY && u.type === 'baseVehicle' && u.hp > 0);
}
/* Player lost their base but a teammate is still fighting: watch instead of losing. */
function enterSpectate() {
  if (S.mode === 'spectating' || S.mode === 'ended') return;
  S.mode = 'spectating';
  S.paused = false;
  S.placing = null; S.superAim = false; S.miniAim = false; S.forceAim = false; S.drag = null;
  S.selected = []; S.selectedBuilding = null;
  clearSelection();
  S.spectateFocus = S.buildings.find(b => b.team === ALLY && b.type === 'keep' && b.hp > 0)
    || S.units.find(u => u.team === ALLY && u.type === 'baseVehicle' && u.hp > 0)
    || S.units.find(u => u.team === ALLY && u.hp > 0);
  if (S.spectateFocus) centerCamera(S.spectateFocus.x, S.spectateFocus.y, Math.max(.95, S.cam.z), true);
  toast('我方主堡陷落 —— 转入观战：盟友仍在战斗，他们取胜你同样算赢。', 'warn', 'shield');
  Sound.play('hornlow');
  updateHud(true);
}
function enemyHasBase() {
  return enemyHasKeep() || S.units.some(u => u.team === ENEMY && u.type === 'baseVehicle' && u.hp > 0);
}
function kill(target) {
  if (target.dead) return;
  if (target.air) { try { burst(target.x, target.y, 'dust', 14); } catch (_) {} }
  if (!S.mvp) S.mvp = { kills: 0, dmgB: 0, gold: 0 };
  if (target.naval && target.cargo && target.cargo.length) {
    const ids = target.cargo.slice();
    target.cargo = [];
    for (const id of ids) {
      const cu = S.units.find(x => x.id === id);
      if (cu) { cu.garrisoned = null; kill(cu); }
    }
  }
  target.dead = true;
  if (target.team === ENEMY) tutEmit('kill', { kind: target.kind, type: target.type });
  Sound.play('death');
  if (target.team === ENEMY && S.lastKiller === PLAYER) { S.mvp.kills++; pushKillFeed('长矛兵', target.type); }
  if (target.kind === 'unit') {
    S.units = S.units.filter(u => u !== target);
    if (S.corpses && S.corpses.length < 80) {
      S.corpses.push({ x: target.x, y: target.y, type: target.type, team: target.team,
        facing: target.facing || 1, t0: S.time });
    }
    if (target.team === PLAYER) S.stats.losses++;
    if (target.team === PLAYER && target.type === 'peasant' && S.smartStats) S.smartStats.peasantKills++;
    else if (target.team === ENEMY) S.stats.kills++;
    burst(target.x, target.y, 'blood', 12);
    burst(target.x, target.y, 'dust', 4);
    S.selected = S.selected.filter(u => u !== target);
    if (target.type === 'baseVehicle') {
      if (target.team === PLAYER && !playerHasBase()) {
        if (friendlyHasBase()) enterSpectate(); else endGame(false);
      }
      if (target.team === ALLY && !friendlyHasBase()) endGame(false);
      if (target.team === ENEMY && !enemyHasBase()) endGame(true);
    }
  } else {
    if (target.team === PLAYER && S.smartStats) S.smartStats.playerBuildingsLost++;
    if (target.team === ENEMY) S.stats.enemyBuildingsKilled = (S.stats.enemyBuildingsKilled || 0) + 1;
    S.buildings = S.buildings.filter(b => b !== target);
    tutEmit('killSettled', { kind: target.kind, type: target.type });
    if (S.selectedBuilding === target) S.selectedBuilding = null;
    if (S.inspect === target) S.inspect = null;
    for (const u of S.units.filter(x => x.garrisoned === target.id)) {
      u.garrisoned = null;
      kill(u);
    }
    burst(target.x, target.y, 'rubble', 22);
    burst(target.x, target.y, 'fire', 12);
    S.props.push({ kind: 'rubble', type: 'rubble', x: target.x, y: target.y, size: 1,
      w: target.w, d: target.d, born: S.time, bornAt: performance.now(), life: 4.6,
      seed: (target.id || 7) * 13.7 });
    Sound.play('boom');
    if (target.team === ENEMY) floatText(target.x, target.y, '建筑被摧毁', '#e1b654');
    if (target.type === 'keep') {
      if (target.team === PLAYER && !playerHasBase()) {
        if (friendlyHasBase()) enterSpectate(); else endGame(false);
      } else if (target.team === ALLY && !friendlyHasBase()) {
        endGame(false);
      } else if (target.team === ENEMY && !enemyHasBase()) {
        endGame(true);
      }
      return;
    }
    if (target.team === PLAYER || target.team === ALLY) toast(`${bname(target)}被摧毁！`, 'warn', 'castle');
    if (target.team === PLAYER && !playerHasBase()) {
      if (friendlyHasBase()) enterSpectate(); else endGame(false);
    }
  }
  updateHud(true);
}

/* ------------- projectiles & buildings ------------- */
function spawnArrow(sx, sy, sz, target, dmg, team, source = null) {
  S.projs.push({
    sx, sy, sz, target, dmg, team, source, t: 0,
    dur: clamp(Math.hypot(target.x - sx, target.y - sy) * .06, .28, .7),
    tx: target.x, ty: target.y, arc: 34
  });
}
function spawnBolt(sx, sy, sz, target, dmg, team, holy = false, source = null) {
  S.projs.push({
    sx, sy, sz, target, dmg, team, source, t: 0, magic: true, holy,
    dur: clamp(Math.hypot(target.x - sx, target.y - sy) * .07, .32, .78),
    tx: target.x, ty: target.y, arc: 22
  });
}
function spawnBoulder(sx, sy, sz, target, dmg, team, source = null) {
  S.projs.push({
    sx, sy, sz, target, dmg, team, source, t: 0, boulder: true, splash: 1.9,
    dur: clamp(Math.hypot(target.x - sx, target.y - sy) * .085, .55, 1.15),
    tx: target.x, ty: target.y, arc: 78
  });
}
function updateProjectiles(dt) {
  for (const p of S.projs) {
    p.t += dt / p.dur;
    if (p.target && p.target.hp > 0) { p.tx = p.target.x; p.ty = p.target.y; }
    if (p.t >= 1) {
      p.done = true;
      if (p.target && p.target.hp > 0) {
        damage(p.target, p.dmg, p.source);
        if (!p.boulder) Sound.play('hit');
      }
      if (p.splash) {
        for (const e of [...S.units]) {
          if (isFriendlyTeam(e.team, p.team) || e === p.target || e.hp <= 0) continue;
          if (Math.hypot(e.x - p.tx, e.y - p.ty) > p.splash) continue;
          damage(e, p.dmg * .55, p.source);
        }
        for (const br of (S.bridges || [])) {
          if (Math.hypot(br.cx - p.tx, br.cy - p.ty) > p.splash + 1.6) continue;
          damageBridge(br, p.dmg * .8, p.source);
        }
        burst(p.tx, p.ty, 'dust', 18);
        Sound.play('boom');
      } else burst(p.tx, p.ty, 'spark', 3);
    }
  }
  S.projs = S.projs.filter(p => !p.done);
}
function updateBuildings(dt) {
  for (const b of S.buildings) {
    b.flash = Math.max(0, b.flash - dt);
    if (b.tech) continue;               // 中立科技建筑由 updateTechBuildings 单独处理
    // 受损起火：<60% 冒黑烟，<30% 浓烟 + 明火
    if (b.constructed !== false && b.hp > 0) {
      const st = damageStageOf(b);
      if (st >= 1) {
        b.smokeT = (b.smokeT || 0) - dt;
        if (b.smokeT <= 0) {
          const heavy = st >= 2;
          b.smokeT = heavy ? .16 : .42;
          const half = (b.w || 2) * .5;
          const def = B[b.type];
          particle(b.x + rnd(-half, half), b.y + rnd(-.2, .2), {
            vx: rnd(-3, 3), vy: rnd(-4, 0),
            z: def.h * rnd(.66, 1), vz: rnd(7, 15), g: -2,
            life: heavy ? rnd(1.2, 2.0) : rnd(.9, 1.5),
            size: heavy ? rnd(5, 9) : rnd(3.5, 6.5),
            color: heavy ? 'rgba(46,42,38,.44)' : 'rgba(74,70,64,.32)',
            type: 'smoke', grow: heavy ? 16 : 11
          });
          if (heavy && Math.random() < .72) {
            particle(b.x + rnd(-half, half), b.y + rnd(-.2, .2), {
              vx: rnd(-5, 5), vy: rnd(-3, 1),
              z: def.h * rnd(.4, .9), vz: rnd(9, 18), g: -6,
              life: rnd(.28, .62), size: rnd(2.4, 4.8),
              color: Math.random() < .5 ? '#f2a03c' : '#e8c25a', type: 'fire'
            });
          }
        }
      }
    }
    if (b.constructed === false) {
      const total = BUILD_TIME[b.type] || 4;
      b.progress = Math.min(1, (b.progress || 0) + dt / total);
      b.hp = Math.min(b.maxHp, b.hp + b.maxHp * .85 * dt / total);
      if (b.progress >= 1) {
        b.constructed = true;
        b.progress = 1;
        if (b.team === PLAYER) {
          tutEmit('buildDone', { type: b.type });
          Sound.play('built');
          floatText(b.x, b.y, '建造完成', '#f0d18a');
          toast(`${bname(b)}建造完成`, '', 'castle');
          Sound.play('buildPlace');
          armSuperForBuilding(b.type);
          superHintOnce(b.type);
          flashCard(b.type);
          burst(b.x, b.y, 'gold', 10);
        }
        updateHud(true);
      }
      continue;
    }
    if (b.tech) continue;              // 中立科技建筑由 updateTechBuildings 处理
    if (!B[b.type]) continue;
    const heal = B[b.type].heal;
    if (heal) {
      b.healCd -= dt;
      if (b.healCd <= 0) {
        b.healCd = heal.cd;
        for (const u of S.units) {
          if (u.team !== b.team || u.hp <= 0 || u.hp >= u.maxHp) continue;
          if (Math.hypot(u.x - b.x, u.y - b.y) > heal.range) continue;
          u.hp = Math.min(u.maxHp, u.hp + heal.amount);
          particle(u.x, u.y, { vx: rnd(-4, 4), vy: rnd(-8, -2), z: rnd(8, 24), vz: rnd(8, 18), g: -2, life: rnd(.4, .8), size: rnd(1, 2), color: '#8fd6ae', type: 'spark' });
        }
      }
    }
    if (B[b.type].income && b.team === PLAYER) {
      b.incomeCd -= dt;
      if (b.incomeCd <= 0) {
        b.incomeCd = B[b.type].income.cd;
        S.gold += B[b.type].income.amount;
        floatText(b.x, b.y - .8, `+${B[b.type].income.amount} 金币`, '#e8c86a');
        updateHud(true);
      }
    }
    if (B[b.type].bless && b.team === PLAYER) {
      b.blessCd -= dt;
      if (b.blessCd <= 0) {
        b.blessCd = B[b.type].bless.cd;
        for (const u of S.units) {
          if (u.team !== PLAYER || u.hp <= 0 || u.hp >= u.maxHp) continue;
          u.hp = Math.min(u.maxHp, u.hp + B[b.type].bless.amount);
          particle(u.x, u.y, { vx: rnd(-4, 4), vy: rnd(-8, -2), z: rnd(10, 28), vz: rnd(8, 18), g: -2, life: rnd(.4, .8), size: rnd(1, 2), color: '#ffe3a0', type: 'spark' });
        }
      }
    }
    if (b.garrison && b.garrison.length) {
      b.garrisonCd -= dt;
      if (b.garrisonCd <= 0) {
        const shooters = b.garrison.filter(u => u.type === 'archer' || u.type === 'crossbowman' || u.type === 'priest');
        if (shooters.length) {
          let target = null, bd = Infinity;
          for (const e of S.units) {
            if (isFriendlyTeam(e.team, b.team) || e.hp <= 0 || e.garrisoned) continue;
            if (b.team !== ENEMY && !isVisibleToPlayer(e.x, e.y)) continue;
            const d = Math.hypot(e.x - b.x, e.y - b.y);
            if (d <= 6 && d < bd) { bd = d; target = e; }
          }
          if (target) {
            b.garrisonCd = 1.6;
            spawnArrow(b.x, b.y, B[b.type].h * .62, target, 5 + shooters.length * 3, PLAYER, shooters[0]);
            Sound.play('bow');
          } else b.garrisonCd = .25;
        }
      }
    }
    if (!B[b.type].attack) continue;
    b.attackCd -= dt; b.scan -= dt;
    if (b.scan <= 0) {
      b.scan = .4;
      b.target = null;
      let bd = Infinity;
      for (const u of S.units) {
        if (isFriendlyTeam(u.team, b.team) || u.hp <= 0 || u.garrisoned) continue;
        if (b.team !== ENEMY && !isVisibleToPlayer(u.x, u.y)) continue;
        const d = distanceTo(u, b);
        const bRange = B[b.type].attack.range + (onHighland(b) && B[b.type].attack.range > 2 ? 1 : 0);
        if (d <= bRange && d < bd) { bd = d; b.target = u; }
      }
    }
    const bRange2 = B[b.type].attack.range + (onHighland(b) && B[b.type].attack.range > 2 ? 1 : 0);
    if (b.target && b.target.hp > 0 && b.attackCd <= 0 && distanceTo(b.target, b) <= bRange2) {
      b.attackCd = B[b.type].attack.cd / ((b.team === PLAYER && (b.type === 'tower' || b.type === 'ballista')) ? FAITH_RATE.defense(faithRatio()) : 1);
      spawnArrow(b.x, b.y, B[b.type].h * .72, b.target, B[b.type].attack.dmg * (b.team === ENEMY ? (S.enemyMods?.dmg || 1) : 1), b.team);
      Sound.play('bow');
    }
  }
}

/* ------------- production ------------- */
function producerFor(type) {
  const def = U[type];
  if (!def || !def.producer) return null;
  return S.buildings.find(b => b.team === PLAYER && b.type === def.producer && b.constructed !== false) || null;
}
function spawnPointFor(b) {
  const p = { x: b.x + rnd(-.7, .7), y: b.ty + b.d + .95 };
  return p;
}
function prodReservedPop(cat) {
  const line = S.prod[cat];
  if (!line) return 0;
  let pop = 0;
  if (line.cur) pop += U[line.cur.type].pop;
  for (const it of line.queue) pop += U[it.type].pop;
  return pop;
}
function heroInProduction() {
  for (const cat of ['keep', 'barracks', 'workshop']) {
    const line = S.prod[cat];
    if (!line) continue;
    if (line.cur && line.cur.type === 'hero') return true;
    if (line.queue.some(it => it.type === 'hero')) return true;
  }
  return false;
}
function unloadTransport(ship, wx, wy) {
  if (!ship || !ship.cargo || !ship.cargo.length) { toast('船上没有部队', 'warn', 'workshop'); return; }
  let landed = 0;
  for (const id of ship.cargo.slice()) {
    const u = S.units.find(x => x.id === id);
    if (!u) { ship.cargo = ship.cargo.filter(x => x !== id); continue; }
    let spot = null;
    for (let r = 0; r <= 3 && !spot; r++) {
      for (let a = 0; a < 12; a++) {
        const tx = Math.round(wx + Math.cos(a * Math.PI / 6) * r);
        const ty = Math.round(wy + Math.sin(a * Math.PI / 6) * r);
        if (!inMap(tx, ty)) continue;
        if (!inMap(tx, ty)) continue;
        const t = terrainAt(tx + .5, ty + .5);
        if (t === 'water' || t === 'shallow') continue;
        if (walkBlocked(tx, ty, .34)) continue;
        spot = { x: tx + .5, y: ty + .5 };
        break;
      }
    }
    if (!spot) continue;
    u.garrisoned = null;
    u.x = spot.x; u.y = spot.y; u.path = null; u.pathGoal = null;
    ship.cargo = ship.cargo.filter(x => x !== id);
    landed++;
  }
  toast(landed ? ('已登陆 ' + landed + ' 人') : '附近没有可用登陆点', landed ? '' : 'warn', 'shield');
  if (landed) Sound.play('built');
}
function tryTrain(type, n = 1) {
  if (Net.online && !Net.applying) { const c = { a: 'train', type, n }; Net.issue(c); Net.stageLocal(c); return; }
  if (S.mode !== 'playing' || S.paused || S.ended) return 0;
  const def = U[type];
  if (!def) return 0;
  if (def.factionOnly && def.factionOnly !== S.faction) { toast('该单位只属于特定阵营', 'warn', 'sword'); Sound.play('ui'); return 0; }
  const cat = def.producer;
  const line = S.prod[cat];
  if (!line) return 0;
  const pro = producerFor(type);
  if (!pro) { toast(`需要先建造${B[cat].name}`, 'warn', 'castle'); Sound.play('ui'); return 0; }
  if (def.req && !playerHasBuilding(def.req)) {
    toast(`需要先建成「${B[def.req].name}」才能受封英雄`, 'warn', 'castle');
    Sound.play('ui');
    return 0;
  }
  const cap = 12;
  const cost = unitCostFaction(type);
  let added = 0;
  for (let i = 0; i < n; i++) {
    if (line.queue.length + (line.cur ? 1 : 0) >= cap) break;
    if (def.hero && (heroAlive() || heroInProduction())) break;
    if (S.gold < cost) break;
    if (popUsed() + prodReservedPop(cat) + def.pop > popCap()) break;
    S.gold -= cost;
    line.queue.push({ type, elapsed: 0, total: trainSecondsFaction(type), producer: pro.id });
    added++;
    if (!tryTrain._pending) tryTrain._pending = 0;
    tryTrain._pending += cost;
  }
  if (tryTrain._pending) { goldFeedback(-tryTrain._pending); tryTrain._pending = 0; }
  if (!added) {
    if (line.queue.length + (line.cur ? 1 : 0) >= cap) toast('该产线已排满，等待出兵后再排', 'warn', 'sword');
    else if (def.hero && (heroAlive() || heroInProduction())) toast('英雄已在场或正在受封', 'warn', 'hero');
    else if (S.gold < def.cost) toast('金币不足', 'warn', 'coin');
    else toast('人口已满，请建造农舍', 'warn', 'house');
    Sound.play('ui');
    return 0;
  }
  if (!line.cur) line.cur = line.queue.shift();
  if (added < n) toast(`只排入 ${added} 个 ${def.name}（金币/人口/队列限制）`, 'warn', 'sword');
  else if (added > 1) toast(`已排队 ${added} 个 ${def.name}`, '', 'sword');
  Sound.play('ui');
  updateHud(true); renderQueue(); updateCards();
  return added;
}
function updateTraining(dt) {
  let changed = false;
  for (const cat of ['keep', 'barracks', 'workshop']) {
    const line = S.prod[cat];
    if (!line || !line.cur) continue;
    line.cur.elapsed += dt * trainingSpeedFor(cat) * (S.devInstant ? 60 : 1);
    if (line.cur.elapsed < line.cur.total) continue;
    const t = line.cur;
    line.cur = null;
    let b = S.buildings.find(x => x.id === t.producer && x.team === PLAYER);
    if (!b) b = producerFor(t.type) || S.buildings.find(x => x.team === PLAYER && x.type === 'keep');
    if (b) {
      const p = spawnPointFor(b);
      const u = addUnit(t.type, PLAYER, p.x, p.y);
      tutEmit('unitTrained', { type: t.type });
      u.home = { x: p.x, y: p.y };
      if (u.type === 'peasant') {
        u.autoGather = true;
        const gnode = nearestGold(u);
        if (gnode) assignGather(u, gnode);        // 农民出厂直接上岗
      } else if (b.rally) {
        orderMove(u, b.rally.x + rnd(-.8, .8), b.rally.y + rnd(-.8, .8));
      }
      if (t.type === 'hero') {
        u.lastHurt = S.time;
        floatText(p.x, p.y, '狮心英雄', '#ffd77a');
        toast('狮心英雄响应号召，加入战场！', '', 'hero');
        Sound.play('horn');
      } else {
        floatText(p.x, p.y, U[t.type].name, '#ecd28b');
        flashCard(t.type);
        Sound.play('build');
      }
    }
    if (line.queue.length) line.cur = line.queue.shift();
    changed = true;
  }
  if (changed) { updateHud(true); renderQueue(); updateCards(); }
}

/* ------------- building placement ------------- */
function militiaCount() {
  return S.units.filter(u => u.team === PLAYER && u.militiaT > 0).length;
}
function spyLootFor(b) {
  if (b.type === 'market' || b.type === 'mill') return 150;
  if (b.type === 'keep') return 120;
  return 80;
}
function spyDetected(b) {
  for (const u of S.units) {
    if (u.team !== ENEMY || u.hp <= 0 || u.garrisoned || u.type === 'peasant') continue;
    if (distanceTo(u, b) <= 2.2) return true;
  }
  for (const t of S.buildings) {
    if (t.team !== ENEMY || t.hp <= 0) continue;
    if (t.type !== 'tower' && t.type !== 'ballista') continue;
    if (distanceTo({ x: t.x, y: t.y }, b) <= 3.2) return true;
  }
  return false;
}
const SPY_MISSIONS = {
  gold: { label: '偷金币', tip: '潜入敌方金库，偷走金币' },
  tech: { label: '偷科技', tip: '窃取一项尚未研究的科技（免费获得）' },
  super: { label: '干扰超武', tip: '让敌方超武冷却延长 45 秒' }
};
function spyStealTech() {
  const pool = Object.keys(TECH).filter(k => !S.tech[k] && (!TECH[k].req || S.tech[TECH[k].req]));
  if (!pool.length) return null;
  const key = pool[Math.floor(Math.random() * pool.length)];
  S.tech[key] = true;
  if (TECH[key].isSuper) { S.superKey = TECH[key].superKey; S.superCd = 0; updateSuperUI(); }
  if (key === 'plate') scalePlayerHp(1.2);
  if (key === 'royal') scalePlayerHp(1.2, u => u.type === 'knight' || u.type === 'hero');
  return key;
}
function spySabotageSuper() {
  let hit = 0;
  for (const ai of [S.aiPrimary, S.aiSecond]) {
    if (!ai) continue;
    if (!ai.super) ai.super = { key: (FACTIONS[ai.faction] || FACTIONS.raven).super, timer: 90, built: false, retry: 6 };
    ai.super.timer = (ai.super.timer || 0) + 45;
    hit++;
  }
  return hit;
}
function attemptInfiltrate(spy, b) {
  if (!spy || !b || b.team !== ENEMY || b.hp <= 0) return false;
  if (distanceTo(spy, b) > 2) {
    toast('密探离目标太远：先走到敌方建筑 2 格内', 'warn', 'scroll');
    Sound.play('ui');
    return true;
  }
  if (spyDetected(b)) {
    toast('密探被识破，当场阵亡', 'warn', 'scroll');
    floatText(spy.x, spy.y - .6, '被识破', '#e0664f');
    Sound.play('hornlow');
    kill(spy);
    updateHud(true);
    return true;
  }
  const mission = S.spyMission || 'gold';
  if (mission === 'tech') {
    const stolen = spyStealTech();
    if (stolen) {
      floatText(b.x, b.y - 1, '窃得 ' + TECH[stolen].name, '#a9d6ff');
      toast('密探窃得科技 · ' + TECH[stolen].name, '', 'scroll');
      Sound.play('horn');
      S.units = S.units.filter(u => u !== spy);
      S.selected = S.selected.filter(u => u !== spy);
      updateHud(true); updateSelectionPanel(true); renderCards();
      return true;
    }
    toast('没有可窃取的科技，密探改为搜刮金币', 'warn', 'scroll');
  } else if (mission === 'super') {
    const n = spySabotageSuper();
    if (n) {
      floatText(b.x, b.y - 1, '超武干扰', '#c9a6ff');
      toast('密探破坏了敌方超武法阵：冷却 +45 秒', '', 'scroll');
      Sound.play('hornlow');
      S.units = S.units.filter(u => u !== spy);
      S.selected = S.selected.filter(u => u !== spy);
      updateHud(true); updateSelectionPanel(true);
      return true;
    }
    toast('敌方没有可干扰的超武，密探改为搜刮金币', 'warn', 'scroll');
  }
  const want = spyLootFor(b);
  const chest = Math.max(0, Math.round(S.enemyChest || 0));
  const loot = Math.min(want, chest);
  S.enemyChest = Math.max(0, chest - loot);
  S.gold += loot;
  if (S.enemyChest < 50) S.enemyNextTrainPenalty = (S.enemyNextTrainPenalty || 0) + 3;
  floatText(b.x, b.y - 1, '密探得手 +' + loot, '#a9d6ff');
  toast(loot > 0 ? '密探得手：偷取 ' + loot + ' 金' : '密探潜入成功，但敌方金库已空', loot > 0 ? '' : 'warn', 'scroll');
  Sound.play('ui');
  S.units = S.units.filter(u => u !== spy);
  S.selected = S.selected.filter(u => u !== spy);
  updateHud(true); updateSelectionPanel(true);
  return true;
}
function tryMilitia() {
  if (S.mode !== 'playing' || S.paused) return;
  S.milStats.calls++;
  if (S.selectedBuilding) return;
  const peasants = S.selected.filter(u => u.type === 'peasant' && u.team === PLAYER && u.hp > 0 && !u.garrisoned && !(u.militiaT > 0));
  if (!peasants.length) { toast('选中农民后按 V 征召民兵', 'warn', 'peasant'); Sound.play('ui'); return; }
  let room = MILITIA.max - militiaCount();
  if (room <= 0) { toast('同时最多征召 ' + MILITIA.max + ' 个民兵', 'warn', 'sword'); Sound.play('ui'); return; }
  let made = 0;
  for (const u of peasants) {
    if (room <= 0) break;
    u.militiaT = MILITIA.time;
    u.militiaOldMax = u.maxHp;
    u.maxHp = MILITIA.hp;
    u.hp = MILITIA.hp;
    u.gatherOrder = (u.order && u.order.type === 'gather') ? u.order : null;
    u.order = null; u.target = null; u.gather = null;
    made++; room--;
    S.milStats.made++;
  }
  if (made) {
    toast(made + ' 名农民临时征召为民兵（' + MILITIA.time + ' 秒后复原，期间不产金）', 'warn', 'sword');
    Sound.play('horn');
  }
}
function revertMilitia(u) {
  u.militiaT = 0;
  const oldMax = u.militiaOldMax || U.peasant.hp;
  u.maxHp = oldMax;
  u.hp = Math.min(u.hp, oldMax);
  u.militiaOldMax = 0;
  if (u.gatherOrder) { u.order = u.gatherOrder; u.gatherOrder = null; }
}
/* 红警式资金反馈：顶部金币同时飘字 + 抖一下，让「钱花出去/退回来」看得见 */
function goldFeedback(delta) {
  if (!delta) return;
  const el = document.getElementById('gold-value');
  if (!el) return;
  const chip = el.closest('.resource') || el;
  const r = chip.getBoundingClientRect();
  const span = document.createElement('span');
  const pos = delta > 0;
  span.className = 'gold-float ' + (pos ? 'pos' : 'neg');
  span.textContent = (pos ? '+' : '-') + Math.abs(Math.round(delta));
  span.style.left = (r.left + r.width / 2) + 'px';
  span.style.top = (r.top + r.height * .55) + 'px';
  document.body.appendChild(span);
  setTimeout(() => span.remove(), 950);
  chip.classList.remove('gold-hit-neg', 'gold-hit-pos');
  void chip.offsetWidth;                    // 重启抖动动画
  chip.classList.add(pos ? 'gold-hit-pos' : 'gold-hit-neg');
  clearTimeout(goldFeedback._t);
  goldFeedback._t = setTimeout(() => chip.classList.remove('gold-hit-neg', 'gold-hit-pos'), 420);
}
function blockIfLocked(type, def) {
  if (S.run !== 'campaign' || isUnlocked(type)) return false;
  const ch = chapterUnlockAt(type);
  toast(`${def && def.name ? def.name : type} 当前章节未解锁${ch ? `（第 ${ch} 章开放）` : ''}`, 'warn', 'scroll');
  Sound.play('ui');
  return true;
}
function queueBuilding(type) {
  if (Net.online && !Net.applying) { const c = { a: 'build', type }; Net.issue(c); Net.stageLocal(c); return; }
  if (S.mode !== 'playing' || S.paused) return;
  if (isSuperKey(type) && !factionSuperMatch(type)) {
    toast(`本阵营不能建造该超级武器建筑（${factionOf().name} 专属：${SUPERS[factionOf().super].name}）`, 'warn', 'castle');
    Sound.play('ui');
    return;
  }
  if (blockIfLocked(type, B[type])) return;
  const q = S.buildQ;
  if (q.cur && q.cur.ready && q.cur.type === type) { startPlacement(type); return; }
  if (!playerHasKeep()) {
    toast('请先展开基地车，建立主堡后才能建造建筑', 'warn', 'workshop');
    Sound.play('ui');
    return;
  }
  if (!buildingTierUnlocked(type)) {
    const req = tierRequirement(type);
    toast(`需要先建造 T${buildingTier(type) - 1}「${B[req].name}」`, 'warn', 'wall');
    Sound.play('ui');
    return;
  }
  if (q.queue.length + (q.cur ? 1 : 0) >= 9) { toast('建造队列已满，等前面几座完工', 'warn', 'wall'); Sound.play('ui'); return; }
  const def = B[type];
  const bCost = buildingCostFaction(type);
  if (S.gold < bCost) { toast('金币不足', 'warn', 'coin'); Sound.play('ui'); return; }
  S.gold -= bCost;
  goldFeedback(-bCost);
  const item = { type, elapsed: 0, total: buildSecondsFaction(type), ready: false };
  if (!q.cur) q.cur = item; else q.queue.push(item);
  toast(`${def.name}进入建造队列 · ${item.total} 秒`, '', 'wall');
  Sound.play('buildStart');
  updateHud(true); renderQueue(); updateCards();
}
function cancelBuild(type) {
  if (S.mode !== 'playing' || S.paused) return false;
  const q = S.buildQ;
  if (!q || !B[type]) return false;
  const cost = B[type].cost;
  if (q.cur && q.cur.type === type) {
    S.gold += cost;
    goldFeedback(cost);
    q.cur = q.queue.length ? q.queue.shift() : null;
    toast(`${B[type].name}已取消建造，退回 ${cost} 金币`, '', 'coin');
    Sound.play('ui');
    updateHud(true); renderQueue(); updateCards();
    return true;
  }
  const idx = q.queue.findIndex(it => it.type === type);
  if (idx >= 0) {
    S.gold += cost;
    goldFeedback(cost);
    q.queue.splice(idx, 1);
    toast(`${B[type].name}已移出建造队列，退回 ${cost} 金币`, '', 'coin');
    Sound.play('ui');
    updateHud(true); renderQueue(); updateCards();
    return true;
  }
  return false;
}
function cancelTrain(type) {
  if (S.mode !== 'playing' || S.paused) return false;
  const def = U[type];
  if (!def) return false;
  const line = S.prod[def.producer];
  if (!line) return false;
  const cost = def.cost;
  if (line.cur && line.cur.type === type) {
    S.gold += cost;
    goldFeedback(cost);
    line.cur = line.queue.length ? line.queue.shift() : null;
    toast(`${def.name}已取消训练，退回 ${cost} 金币`, '', 'coin');
    Sound.play('ui'); updateHud(true); renderQueue(); updateCards();
    return true;
  }
  const idx = line.queue.findIndex(it => it.type === type);
  if (idx >= 0) {
    S.gold += cost;
    goldFeedback(cost);
    line.queue.splice(idx, 1);
    toast(`${def.name}已移出训练队列，退回 ${cost} 金币`, '', 'coin');
    Sound.play('ui'); updateHud(true); renderQueue(); updateCards();
    return true;
  }
  return false;
}
function updateConstruction(dt) {
  const q = S.buildQ;
  if (!q || !q.cur || q.cur.ready) return;
  q.cur.elapsed += dt * (S.devInstant ? 60 : 1);
  if (q.cur.elapsed < q.cur.total) return;
  q.cur.elapsed = q.cur.total;
  q.cur.ready = true;
  toast(`${B[q.cur.type].name}建造完成 · 点击卡片放置`, '', 'castle');
  Sound.play('buildPlace');
  renderQueue(); updateCards();
}
function startPlacement(type) {
  if (S.mode !== 'playing' || S.paused) return;
  const q = S.buildQ.cur;
  if (!q || q.type !== type || !q.ready) {
    toast('该建筑尚未就绪：先排队，等施工完成后再点卡片放置', 'warn', 'wall');
    Sound.play('ui');
    return;
  }
  if (!playerHasKeep()) {
    toast('请先展开基地车，建立主堡后才能建造建筑', 'warn', 'workshop');
    Sound.play('ui');
    return;
  }
  if (!buildingTierUnlocked(type)) {
    const req = tierRequirement(type);
    toast(`需要先建造 T${buildingTier(type) - 1}「${B[req].name}」`, 'warn', 'wall');
    Sound.play('ui');
    return;
  }
  S.placing = { type, tx: 0, ty: 0, valid: false };
  hideTooltip();
  $('#placement-hint').hidden = false;
  canvas.style.cursor = 'crosshair';
  Sound.play('buildStart');
  updateCards();
  if (TOUCH_UI) setDrawer(false);   // 进入放置态：先收起抽屉，把整块画布让出来
}
function withinBuildRadius(type, tx, ty) {
  const d = B[type];
  const cx = tx + d.w / 2, cy = ty + d.d / 2;
  return S.buildings.some(b => b.team === PLAYER && b.constructed !== false && b.hp > 0
    && Math.hypot(b.x - cx, b.y - cy) <= BUILD_RADIUS + Math.max(b.w, b.d) * .25);
}
function canPlace(type, tx, ty, opts = {}) {
  if (type === 'dock') {
    const d = B.dock;
    let coast = false;
    for (let y = ty - 1; y <= ty + d.d && !coast; y++) {
      for (let x = tx - 1; x <= tx + d.w; x++) {
        const t = terrainAt(x, y);
        if (t === 'water' || t === 'shallow') { coast = true; break; }
      }
    }
    if (!coast) return false;
  }
  const d = B[type];
  if (tx < 0 || ty < 0 || tx + d.w > MAP || ty + d.d > MAP) return false;
  if (!opts.ignoreBuildRadius && !playerHasKeep()) return false;
  if (!opts.ignoreBuildRadius && B[type] && !buildingTierUnlocked(type)) return false;
  for (const b of S.buildings) {
    if (tx < b.tx + b.w && tx + d.w > b.tx && ty < b.ty + b.d && ty + d.d > b.ty) return false;
  }
  for (const g of S.goldNodes) {
    if (tx < g.tx + 2 && tx + d.w > g.tx && ty < g.ty + 2 && ty + d.d > g.ty) return false;
  }
  for (let y = ty; y < ty + d.d; y++) {
    for (let x = tx; x < tx + d.w; x++) {
      if (terrainAt(x, y)) return false;
    }
  }
  if (!opts.ignoreBuildRadius && !withinBuildRadius(type, tx, ty)) return false;
  if (!opts.ignoreUnits) {
    for (const u of S.units) {
      if (u.hp <= 0 || u.garrisoned) continue;
      if (u.x > tx - .3 && u.x < tx + d.w + .3 && u.y > ty - .3 && u.y < ty + d.d + .3) return false;
    }
  }
  return true;
}
function placeBuilding() {
  if (!S.placing) return;
  const { type, tx, ty, valid } = S.placing;
  if (!valid) {
    const d = B[type];
    const unitInWay = d && S.units.some(u => u.hp > 0 && !u.garrisoned
      && u.x > tx - .3 && u.x < tx + d.w + .3 && u.y > ty - .3 && u.y < ty + d.d + .3);
    if (unitInWay) {
      toast('有单位阻挡：先让部队走开再放下建筑', 'warn', 'wall');
      Sound.play('ui');
      return;
    }
    if (!playerHasKeep()) toast('请先展开基地车，建立主堡后才能建造建筑', 'warn', 'workshop');
    else if (B[type] && !buildingTierUnlocked(type)) {
      const req = tierRequirement(type);
      toast(`需要先建造 T${buildingTier(type) - 1}「${B[req].name}」`, 'warn', 'wall');
    }
    else toast(withinBuildRadius(type, tx, ty) ? '此处无法建造' : '必须在己方建筑附近建造', 'warn', 'wall');
    Sound.play('ui');
    return;
  }
  const def = B[type];
  S.trees = S.trees.filter(t => !(t.x > tx - .8 && t.x < tx + def.w + .8 && t.y > ty - .8 && t.y < ty + def.d + .8));
  S.props = S.props.filter(p => !(p.x > tx - .8 && p.x < tx + def.w + .8 && p.y > ty - .8 && p.y < ty + def.d + .8));
  // 排队阶段已经等于建造阶段：落地即满血、立即生效，只保留 0.5 秒「拔地而起」的观感
  const b = addBuilding(type, tx, ty, PLAYER);
  b.constructed = true;
  b.progress = 1;
  b.rise = performance.now();
  // 落地即完工，施工完成事件不会再来，这里补发一次（教程第 3/4 步依赖它）
  tutEmit('buildDone', { type });
  buzz(50);
  burst(b.x, b.y, 'dust', 20);
  burst(b.x, b.y, 'gold', 6);
  Sound.play('buildPlace');
  floatText(b.x, b.y, `${def.name}已建成`, '#f0d18a');
  toast(`${def.name}落成 · 立即生效`, '', 'castle');
  cancelPlacement(true);
  if (S.buildQ.cur) S.buildQ.cur = null;
  if (S.buildQ.queue.length) S.buildQ.cur = S.buildQ.queue.shift();
  if (TOUCH_UI) setDrawer(false);        // 造完自动收回抽屉，把视野还给战场
  updateHud(true); updateCards(); renderQueue();
}
function deployBaseVehicle(u) {
  if (!u || u.type !== 'baseVehicle' || u.team !== PLAYER || u.hp <= 0 || u.garrisoned) return;
  let spot = null;
  for (let r = 0; r <= 8 && !spot; r++) {
    for (let dy = -r; dy <= r && !spot; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const tx = clamp(Math.round(u.x + dx - 1.5), 0, MAP - 3);
        const ty = clamp(Math.round(u.y + dy - 1.5), 0, MAP - 3);
        if (canPlace('keep', tx, ty, { ignoreBuildRadius: true })) { spot = { tx, ty }; break; }
      }
    }
  }
  if (!spot) {
    toast('周围没有足够的 3×3 空地：基地车需要避开矿脉、水面和建筑', 'warn', 'workshop');
    Sound.play('ui');
    return;
  }
  const { tx, ty } = spot;
  const def = B.keep;
  S.trees = S.trees.filter(t => !(t.x > tx - .8 && t.x < tx + def.w + .8 && t.y > ty - .8 && t.y < ty + def.d + .8));
  S.props = S.props.filter(p => !(p.x > tx - .8 && p.x < tx + def.w + .8 && p.y > ty - .8 && p.y < ty + def.d + .8));
  S.units = S.units.filter(x => x !== u);
  S.selected = S.selected.filter(x => x !== u);
  const b = addBuilding('keep', tx, ty, PLAYER);
  b.constructed = true;
  b.progress = 1;
  burst(b.x, b.y, 'dust', 22);
  burst(b.x, b.y, 'gold', 8);
  tutEmit('buildDone', { type: 'keep' });
  tutEmit('deploy', {});
  // 第一章：救下的农民自动回到金矿，玩家只负责下命令
  const peas = S.units.filter(u => u.team === PLAYER && u.type === 'peasant' && u.hp > 0);
  for (const p of peas) {
    p.fleeing = false;
    const g = nearestGold(p);
    if (g) assignGather(p, g);
  }
  floatText(b.x, b.y, '基地展开', '#f0d18a');
  S.selectedBuilding = b;
  S.inspect = null;
  Sound.play('buildPlace');
  toast('基地车已展开为一座新的赤蔷薇主堡！', '', 'castle');
  updateHud(true); updateCards(); updateSelectionPanel(true);
}
function cancelPlacement(silent = false) {
  const wasPlacing = !!S.placing;
  S.placing = null;
  if (wasPlacing && !silent) Sound.play('buildCancel');
  $('#placement-hint').hidden = true;
  canvas.style.cursor = 'default';
  updateCards();
}

/* ------------- AI & waves ------------- */
function enemyUnits() { return S.units.filter(u => u.team === ENEMY); }
function pickEnemyType(roll) {
  const lvl = S.campaignLevel;
  if (S.run === 'skirmish' && roll < .12) return 'dog';
  if (S.run === 'skirmish' && roll < .22) return 'lancer';
  if (lvl >= 2 && roll < .14) return 'shaman';
  if (lvl >= 1 && roll < .32) return 'assassin';
  if (lvl >= 3 && roll < .42) return 'knight';
  if (roll < .68) return 'swordsman';
  if (roll < .89) return 'archer';
  return 'knight';
}
function enemyWarTarget(kind, army) {
  if (kind === 'keep') {
    return S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0) || null;
  }
  // raid: 优先经济建筑，别直接撞主堡
  const eco = S.buildings.filter(b => b.team === PLAYER && b.hp > 0
    && ['market', 'mill', 'house', 'forge'].includes(b.type));
  if (eco.length && Math.random() < .7) {
    eco.sort((a, b) => Math.hypot(a.x - (army[0] || {}).x, a.y - (army[0] || {}).y)
      - Math.hypot(b.x - (army[0] || {}).x, b.y - (army[0] || {}).y));
    return eco[0];
  }
  const peas = S.units.filter(u => u.team === PLAYER && u.type === 'peasant' && u.hp > 0);
  if (peas.length) return peas[Math.floor(Math.random() * peas.length)];
  return S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0) || null;
}
function enemyRaidTarget(kind, sample) {
  const from = sample || { x: MAP / 2, y: MAP / 2 };
  if (kind === 'crate' && S.crates.length) {
    const c = S.crates[Math.floor(Math.random() * S.crates.length)];
    return { x: c.x, y: c.y };
  }
  if (kind === 'peasant') {
    const peas = S.units.filter(u => u.team === PLAYER && u.type === 'peasant' && u.hp > 0 && !u.garrisoned);
    if (peas.length) {
      peas.sort((a, b) => Math.hypot(a.x - from.x, a.y - from.y) - Math.hypot(b.x - from.x, b.y - from.y));
      return peas[0];
    }
  }
  const map = { market: ['market'], mill: ['mill'], house: ['house'] };
  const kinds = map[kind] || ['market', 'mill'];
  const list = S.buildings.filter(b => b.team === PLAYER && b.hp > 0 && kinds.includes(b.type));
  if (list.length) {
    list.sort((a, b) => Math.hypot(a.x - from.x, a.y - from.y) - Math.hypot(b.x - from.x, b.y - from.y));
    return list[0];
  }
  const anyB = S.buildings.filter(b => b.team === PLAYER && b.hp > 0 && b.type !== 'keep');
  return anyB[0] || null;
}
function launchWaveSmart() {
  const diff = enemyWaveDiff();
  const L = currentLevel();
  const ai = (S.aiPrimary && S.aiPrimary.prof) ? S.aiPrimary : null;
  const prof = ai ? ai.prof : AI_PROFILES.raven;
  const keep = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (!keep) { S.wave.timer = 3; return; }
  if (prof.requireTowers && ai && ai.towersOf() < prof.requireTowers) {
    S.wave.timer = 18; return;      // 青杉：塔没成型不出门
  }
  S.wave.n++;
  if (!S.aiTimes.firstWave) S.aiTimes.firstWave = Math.round(S.time);
  const share = hostileAICount() > 1 ? 1.5 : 1;
  let size = Math.round((diff.base + Math.floor(S.wave.n * diff.grow) + (L.extra || 0)) * share * prof.waveMul);
  // 黑鸦（骚扰）保底 6 个编成，不参与平均分摊；其余人分剩下的池子
  const harassFloor = 6;
  const harassAlive = S.slots.some(sl => sl && sl.owner === 'ai' && sl.ai
    && sl.ai !== (S.aiPrimary || null) && sl.ai.prof && sl.ai.prof.kind === 'harass');
  if (prof.kind === 'harass') size = Math.max(size, harassFloor);
  else if (harassAlive) size = Math.max(0, size - harassFloor);
  const barracks = S.buildings.find(b => b.team === ENEMY && b.type === 'barracks');
  // 侦察：玩家主堡周围防御塔多 -> 用攻城单位破防，不再无脑送步兵
  const ptk = playerDefenseCount();
  const units = [];
  if (ptk >= 3 && prof.kind !== 'harass') {
    const siegeType = (S.faction === 'pine') ? 'catapult' : 'ram';
    const n = Math.min(3, 1 + Math.floor(ptk / 3));
    for (let i = 0; i < n; i++) {
      const p = spawnPointFor(barracks || keep);
      const u = addUnit(siegeType, ENEMY, p.x + rnd(-1, 1), p.y + rnd(-.6, .6));
      units.push(u);
    }
    if (!S.siegeWarned || S.time - S.siegeWarned > 30) {
      S.siegeWarned = S.time;
      toast(`黑鸦发现了我方工事：派出 ${n} 台${siegeType === 'ram' ? '冲车' : '投石车'}`, 'warn', 'catapult');
    }
  }
  for (let i = 0; i < Math.max(1, size); i++) {
    const p = spawnPointFor(barracks || keep);
    units.push(addUnit(pickWeighted(prof.waveUnits), ENEMY, p.x + rnd(-1.1, 1.1), p.y + rnd(-.6, .6)));
  }
  if (prof.target === 'raid') {
    const squads = Math.max(2, prof.raidSquads || 2);
    const per = Math.max(1, Math.floor(units.length / squads));
    for (let i = 0; i < squads; i++) {
      const t = enemyRaidTarget(prof.raidTargets[i % prof.raidTargets.length], units[i * per]);
      if (!t) continue;
      for (const u of units.slice(i * per, i * per + per)) {
        u.order = { type: 'attackMove', x: t.x + rnd(-1.5, 1.5), y: t.y + rnd(-1.5, 1.5) };
        u.target = null;
      }
    }
  } else {
    const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0);
    if (pk) for (const u of units) {
      u.order = { type: 'attackMove', x: pk.x + rnd(-2, 2), y: pk.y + rnd(-2, 2) };
      u.target = null;
    }
  }
  showBanner(S.wave.n);
  Sound.play('horn');
  const who = (FACTIONS[ai && ai.faction] || FACTIONS.raven).name;
  toast(`${who} 第 ${S.wave.n} 波：${size} 名敌军（${prof.label}）`, 'warn', 'shield');
  S.wave.timer = Math.max(18, Math.round((diff.every + (L.everyAdd || 0)) * prof.waveEvery - S.wave.n * 1.5));
}
/* 敌方波次强度取敌方 AI 槽里的最高难度（单 AI 时等价于它自己的难度） */
function enemyWaveDiff() {
  let best = null, bestKey = S.diffKey;
  for (const sl of (S.slots || [])) {
    if (!sl || sl.owner !== 'ai') continue;
    if (playerTeamOf(S.slots) === sl.team) continue;    // 盟友不算
    const d = DIFFS[sl.difficulty] || DIFFS.knight;
    if (!best || d.first < best.first) { best = d; bestKey = sl.difficulty; }
  }
  return DIFFS[bestKey] || DIFFS.knight;
}
function launchWave() {
  if (tutStandalone()) return;
  if (S.mode !== 'playing') return;
  if (S.aiPersonality === 'smart') return launchWaveSmart();
  const diff = enemyWaveDiff();
  const L = currentLevel();
  const keep = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (!keep) { S.wave.timer = 3; return; }
  S.wave.n++;
  if (!S.aiTimes.firstWave) S.aiTimes.firstWave = Math.round(S.time);
  const share = hostileAICount() > 1 ? 1.5 : 1;   // 同队多指挥官的波次共享兵池
  const desired = Math.round((diff.base + Math.floor(S.wave.n * diff.grow) + (L.extra || 0)) * share);
  const barracks = S.buildings.find(b => b.team === ENEMY && b.type === 'barracks');
  const waveUnits = [];
  for (let i = 0; i < desired; i++) {
    const roll = seed();
    const type = pickEnemyType(roll);
    const base = barracks || keep;
    const p = spawnPointFor(base);
    waveUnits.push(addUnit(type, ENEMY, p.x + rnd(-1.1, 1.1), p.y + rnd(-.6, .6)));
  }
  // 经典 AI 同样会看防御工事：塔多就补攻城单位
  const ptk = playerDefenseCount();
  if (ptk >= 3) {
    const siegeType = (S.faction === 'pine') ? 'catapult' : 'ram';
    const sn = Math.min(3, 1 + Math.floor(ptk / 3));
    for (let i = 0; i < sn; i++) {
      const p = spawnPointFor(barracks || keep);
      waveUnits.push(addUnit(siegeType, ENEMY, p.x + rnd(-1, 1), p.y + rnd(-.6, .6)));
    }
    if (!S.siegeWarned || S.time - S.siegeWarned > 30) {
      S.siegeWarned = S.time;
      toast(`黑鸦发现了我方工事：派出 ${sn} 台${siegeType === 'ram' ? '冲车' : '投石车'}`, 'warn', 'catapult');
    }
  }
  const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  if (pk) {
    for (const u of waveUnits) {
      u.order = { type: 'attackMove', x: pk.x, y: pk.y };
      u.target = null;
    }
  }
  showBanner(S.wave.n);
  Sound.play('horn');
  if (!S.waveHinted) { S.waveHinted = true; toast('敌方第一波进攻即将到来', 'warn', 'shield'); }
  else if (S.wave.n % 3 === 0) toast(enemyFactionName() + '第 ' + S.wave.n + ' 波攻势：' + desired + ' 名敌军离开要塞', 'warn', 'shield');
  S.wave.timer = Math.max(26, diff.every + (L.everyAdd || 0) - S.wave.n * 1.5);
}
/* ===== 7. AI ===== */
/* One AIPlayer instance drives one AI commander. Everything that used to live on
   S.enemy (timers, super-weapon state) belongs to the instance now, so S.teams can
   host several commanders without them sharing globals. */
class AIPlayer {
  constructor(opts = {}) {
    this.slot = (opts.slot === undefined) ? -1 : opts.slot;
    this.team = opts.team || ENEMY;      // unit team this commander controls
    this.ai2 = !!opts.ai2;               // second legion: owns only the units tagged ai2
    this.kind = opts.kind || 'primary';  // primary | second | ally
    this.teamId = (opts.teamId === undefined) ? 2 : opts.teamId;
    this.faction = opts.faction || 'raven';
    // 每个指挥官自己的难度（侍从/骑士/国王），不再读全局 S.diffKey
    this.diffKey = DIFFS[opts.difficulty] ? opts.difficulty : 'knight';
    this.diff = DIFFS[this.diffKey];
    // 每个指挥官一条独立随机流：主 AI / 第二军团 / 盟友互不干扰
    const slotSeed = 0x51ED ^ ((opts.slot === undefined ? -1 : opts.slot) * 0x9E3779B1);
    this.rng = makeRng((S.seed | 0) ^ (slotSeed | 0) ^ (opts.team === ALLY ? 0x7777 : 0));
    // 只有遭遇战 + smart 开关才启用性格，经典模式 prof 恒为 null
    this.prof = (S.run === 'skirmish' && S.aiPersonality === 'smart') ? (AI_PROFILES[this.faction] || null) : null;
    this.enabled = opts.enabled !== false;
    this.super = null;
    this.reset();
  }
  reset() {
    if (this.kind === 'second') {
      this.nextSpawn = 12;
      this.attackTimer = 55;
      this.baseVehicleTimer = 25;
      this.retry = 0;
      return;
    }
    if (this.kind === 'ally') {
      this.timer = 5;
      this.orderTimer = 3;
      return;
    }
    this.nextTrain = 12;
    this.tacticTimer = 0;
    this.baseVehicleTimer = 18;
    this.attackTimer = 40;
    this.buildRetry = 0;
  }
  /* ---- board queries ---------------------------------------------------- */
  allTeamUnits() { return S.units.filter(u => u.team === this.team); }
  units() {
    return S.units.filter(u => u.team === this.team && (this.ai2 ? !!u.ai2 : !u.ai2));
  }
  structures(type) {
    return S.buildings.find(b => b.team === this.team && b.type === type && b.hp > 0 && !b.dead);
  }
  /* ---- tick ------------------------------------------------------------- */
  update(dt) {
    if (tutStandalone() || !this.enabled) return;
    // 本指挥官执行期间独占自己的随机流（锁步要求：AI 之间的随机数绝不互相踩踏）
    const prevStream = __rngStream;
    __rngStream = this.rng;
    try {
      if (this.kind === 'second') return this.updateSecond(dt);
      if (this.kind === 'ally') return this.updateAlly(dt);
      return this.updatePrimary(dt);
    } finally {
      __rngStream = prevStream;
    }
  }
  updatePrimary(dt) {
    if (this.prof) return this.updateSmart(dt);
    const diff = this.diff;
    const L = currentLevel();
    this.buildRetry -= dt;
    if (this.buildRetry <= 0) {
      this.buildRetry = 5;
      this.tryBuildFountain();
      this.tryBuildBarracks();
      this.tryBuildWorkshop();
    }
    this.nextTrain -= dt;
    if (this.nextTrain <= 0) {
      this.nextTrain = diff.train * (L.trainMul || 1) * rnd(.85, 1.2) * AI_PACE.trainMul;
      // 用「本指挥官自己的兵」判定上限：多 AI 共用队伍时，难度差异才不会被平均掉
      if (this.units().length < diff.max + (L.extra || 0)) {
        const base = this.structures('barracks');
        if (base) {
          const type = pickEnemyType(Math.random());
          const p = spawnPointFor(base);
          const u = addUnit(type, this.team, p.x + rnd(-.8, .8), p.y);
          u.teamId = this.teamId;
          if (this.ai2) u.ai2 = true;
          u.order = { type: 'move', x: base.x + rnd(-2, 2), y: base.y + rnd(1.5, 3) };
        }
      }
    }
    this.tacticTimer -= dt;
    if (this.tacticTimer <= 0) {
      this.tacticTimer = Math.max(.8, 1.5 - S.campaignLevel * .1);
      this.updateTactics();
    }
    if (this.baseVehicleTimer > 0) {
      this.baseVehicleTimer -= dt;
      if (this.baseVehicleTimer <= 0) {
        const bv = this.units().find(u => u.type === 'baseVehicle' && u.hp > 0 && !u.garrisoned);
        if (bv && !this.deployBaseVehicle(bv)) this.baseVehicleTimer = 8;
      }
    }
    this.attackTimer -= dt;
    if (this.attackTimer <= 0) this.assault();
    this.updateSuper(dt);
  }
  /* ---- smart personality tick ------------------------------------------ */
  tryBuildAny(type, atTime = 0) {
    if (S.time < atTime) return false;
    if (this.structures(type)) return true;
    const keep = this.structures('keep');
    if (!keep) return false;
    for (let r = 3; r <= 11; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(keep.x + Math.cos(a * Math.PI / 8) * r - 1), 0, MAP - 3);
        const ty = clamp(Math.round(keep.y + Math.sin(a * Math.PI / 8) * r - 1), 0, MAP - 3);
        if (!canPlace(type, tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        if (B[type].w) nudgeUnitsOut(tx, ty, B[type].w, B[type].d);
        const b = addBuilding(type, tx, ty, this.team);
        b.teamId = this.teamId;
        if (this.ai2) b.ai2 = true;
        b.constructed = true; b.progress = 1; b.builtAt = S.time;
        burst(b.x, b.y, 'dust', 14);
        return true;
      }
    }
    return false;
  }
  towersOf() {
    return S.buildings.filter(b => b.team === this.team && (b.type === 'tower' || b.type === 'ballista')
      && b.hp > 0 && !b.dead && (this.ai2 ? b.ai2 : !b.ai2)).length;
  }
  updateSmart(dt) {
    const prof = this.prof;
    const diff = this.diff;
    this.buildRetry -= dt;
    if (this.buildRetry <= 0) {
      this.buildRetry = 3;
      for (const [type, at] of prof.build) this.tryBuildAny(type, at);
    }
    this.nextTrain = (this.nextTrain === undefined ? 8 : this.nextTrain) - dt;
    if (this.nextTrain <= 0) {
      this.nextTrain = prof.trainEvery * rnd(.85, 1.15);
      const ownCount = this.units().length;
      const underCap = this.allTeamUnits().length < prof.trainMax;
      const floorOk = prof.kind === 'harass' && ownCount < 6;   // 骚扰保底编成
      if (underCap || floorOk) {
        const base = this.structures('barracks');
        if (base) {
          const type = pickWeighted(prof.trainUnits);
          const p = spawnPointFor(base);
          const u = addUnit(type, this.team, p.x + rnd(-.8, .8), p.y);
          u.teamId = this.teamId;
          if (this.ai2) u.ai2 = true;
          u.order = { type: 'move', x: base.x + rnd(-2, 2), y: base.y + rnd(1.5, 3) };
        }
      }
    }
    this.tacticTimer -= dt;
    if (this.tacticTimer <= 0) {
      this.tacticTimer = 1.2;
      this.updateTactics();
      if (prof.preferHighland) this.parkOnHighland();
    }
    if (this.baseVehicleTimer > 0) {
      this.baseVehicleTimer -= dt;
      if (this.baseVehicleTimer <= 0) {
        const bv = this.units().find(u => u.type === 'baseVehicle' && u.hp > 0 && !u.garrisoned);
        if (bv && !this.deployBaseVehicle(bv)) this.baseVehicleTimer = 8;
      }
    }
    this.attackTimer -= dt;
    if (this.attackTimer <= 0) {
      this.attackTimer = prof.target === 'raid' ? 16 : 12;
      this.smartAssault(prof);
    }
    this.raidTimer = (this.raidTimer || 0) - dt;
    if (prof.target === 'raid' && this.raidTimer <= 0) {
      this.raidTimer = 26;
      this.raidOnce(prof);
    }
    this.super = this.super || ((S.supersEnabled && S.run === 'skirmish')
      ? { key: (FACTIONS[this.faction] || FACTIONS.raven).super, timer: 100, built: false, retry: 6 } : null);
    this.updateSuper(dt);
  }
  parkOnHighland() {
    const hl = [];
    for (const [x, y, type] of (S.terrainList || [])) if (type === 'highland') hl.push([x, y]);
    if (!hl.length) return;
    for (const u of this.units()) {
      if (u.hp <= 0 || u.garrisoned || u.type === 'baseVehicle' || u.order || u.target) continue;
      if (terrainAt(u.x, u.y) === 'highland') continue;
      let best = null, bd = 1e9;
      for (const [x, y] of hl) {
        const d = Math.hypot(x - u.x, y - u.y);
        if (d < bd) { bd = d; best = [x, y]; }
      }
      if (best && bd < 16) u.order = { type: 'move', x: best[0] + .5, y: best[1] + .5 };
    }
  }
  smartAssault(prof) {
    const army = this.units().filter(u => u.hp > 0 && !u.garrisoned && u.type !== 'baseVehicle');
    if (prof.requireTowers && this.towersOf() < prof.requireTowers) return;   // 龟缩期不出门
    if (army.length < prof.assaultNeed) return;
    const target = enemyWarTarget(prof.target, army);
    if (!target) return;
    for (const u of army.slice(0, Math.min(army.length, 14))) {
      u.order = { type: 'attackMove', x: target.x + rnd(-2, 2), y: target.y + rnd(-2, 2) };
      u.target = null;
    }
    Sound.play('hornlow');
  }
  raidOnce(prof) {
    const idle = this.units().filter(u => u.hp > 0 && !u.garrisoned && !u.target && !u.order
      && u.type !== 'peasant' && u.type !== 'baseVehicle');
    if (idle.length < 4) return;
    const squads = prof.raidSquads || 2;
    const per = Math.min(4, Math.floor(idle.length / squads));
    for (let i = 0; i < squads; i++) {
      const type = prof.raidTargets[i % prof.raidTargets.length];
      const t = enemyRaidTarget(type, idle[i * per]);
      if (!t) continue;
      for (const u of idle.slice(i * per, i * per + per)) {
        u.order = { type: 'attackMove', x: t.x + rnd(-1.5, 1.5), y: t.y + rnd(-1.5, 1.5) };
        u.target = null;
      }
    }
  }
  /* ---- offence ---------------------------------------------------------- */
  assault() {
    if (tutStandalone()) return;
    const diff = this.diff;
    const target = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0)
      || S.units.find(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned);
    if (!target) { this.attackTimer = 8; return; }
    const army = this.units().filter(u => u.hp > 0 && !u.garrisoned && u.type !== 'baseVehicle');
    const need = Math.max(3, Math.min(9, 3 + S.campaignLevel));
    if (army.length < need) { this.attackTimer = 6; return; }
    for (const u of army) {
      u.order = { type: 'attackMove', x: target.x + rnd(-2.2, 2.2), y: target.y + rnd(-2.2, 2.2) };
      u.target = null;
    }
    this.attackTimer = Math.max(14, diff.every * .55) + rnd(0, 7);
    Sound.play('hornlow');
  }
  /* ---- super weapon ----------------------------------------------------- */
  updateSuper(dt) {
    if (tutStandalone()) return;
    if (!S.supersEnabled) return;
    if (!this.super) return;
    const sup = SUPERS[this.super.key];
    if (!sup) return;
    const building = this.structures(sup.building);
    if (building) this.super.built = true;
    if (!this.super.built) {
      this.super.retry = (this.super.retry || 0) - dt;
      if (this.super.retry <= 0) {
        this.super.retry = 5;
        this.tryBuildSuperBuilding();
      }
      return;
    }
    if (!building) {
      // 超武建筑被拆掉后，黑鸦必须重新建造才能再次使用。
      this.super.built = false;
      this.super.timer = 90;
      this.super.retry = 8;
      return;
    }
    this.super.timer -= dt;
    if (this.super.timer <= 0) this.castSuper();
  }
  castSuper() {
    const sup = SUPERS[this.super && this.super.key];
    if (!sup) return;
    const target = enemySuperTarget();
    if (!target) { this.super.timer = 15; return; }
    const hits = applySuperAt(this.super.key, target.x, target.y, this.team);
    toast(`${enemyFactionName()}发动「${sup.name}」！${hits ? `命中 ${hits} 个目标` : '落点偏移'}`, 'warn', sup.icon);
    floatText(target.x, target.y - 1, `${enemyFactionName()} · ${sup.name}`, '#ff9b8a');
    Sound.play('hornlow'); Sound.play('boom');
    this.super.timer = sup.cd + 25;
  }
  /* ---- construction (per-type loops kept identical to the 1v1 baseline) -- */
  tryBuildBarracks() {
    if (S.time < AI_PACE.barracksAt) return false;
    if (this.structures('barracks')) return true;
    const keep = this.structures('keep');
    if (!keep) return false;
    for (let r = 3; r <= 10; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(keep.x + Math.cos(a * Math.PI / 8) * r - 1), 0, MAP - 2);
        const ty = clamp(Math.round(keep.y + Math.sin(a * Math.PI / 8) * r - 1), 0, MAP - 2);
        if (!canPlace('barracks', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        nudgeUnitsOut(tx, ty, 2, 2);
        const b = addBuilding('barracks', tx, ty, this.team);
        b.teamId = this.teamId;
        b.constructed = true; b.progress = 1;
        if (this.ai2) b.ai2 = true;
        burst(b.x, b.y, 'dust', 14);
        return true;
      }
    }
    return false;
  }
  tryBuildFountain() {
    if (this.structures('fountain')) return false;
    if (faithOf(this.team).gap <= 5) return false;
    const keep = this.structures('keep');
    if (!keep) return false;
    for (let r = 3; r <= 10; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(keep.x + Math.cos(a * Math.PI / 8) * r - 1), 0, MAP - 3);
        const ty = clamp(Math.round(keep.y + Math.sin(a * Math.PI / 8) * r - 1), 0, MAP - 3);
        if (!canPlace('fountain', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        const b = addBuilding('fountain', tx, ty, this.team);
        b.teamId = this.teamId;
        b.constructed = true; b.progress = 1;
        if (this.ai2) b.ai2 = true;
        burst(b.x, b.y, 'dust', 14);
        return true;
      }
    }
    return false;
  }
  tryBuildWorkshop() {
    if (S.time < AI_PACE.workshopAt) return false;
    if (this.structures('workshop')) return true;
    const keep = this.structures('keep');
    if (!keep) return false;
    for (let r = 3; r <= 10; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(keep.x + Math.cos(a * Math.PI / 8) * r - 2), 0, MAP - 3);
        const ty = clamp(Math.round(keep.y + Math.sin(a * Math.PI / 8) * r - 2), 0, MAP - 3);
        if (!canPlace('workshop', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        nudgeUnitsOut(tx, ty, 3, 3);
        const b = addBuilding('workshop', tx, ty, this.team);
        b.teamId = this.teamId;
        b.constructed = true; b.progress = 1;
        b.builtAt = S.time;
        if (this.ai2) b.ai2 = true;
        burst(b.x, b.y, 'dust', 18);
        return true;
      }
    }
    return false;
  }
  tryBuildSuperBuilding() {
    if (S.run !== 'skirmish') return false;
    const ws = this.structures('workshop');
    if (!ws) return false;
    if (S.time < (ws.builtAt || 0) + AI_PACE.superDelay) return false;
    if (!S.supersEnabled) return false;
    if (!this.super || this.super.built) return false;
    const sup = SUPERS[this.super.key];
    if (!sup) return false;
    const type = sup.building;
    if (this.structures(type)) { this.super.built = true; return true; }
    const anchor = S.buildings.find(b => b.team === this.team && b.type === 'keep' && b.hp > 0);
    if (!anchor) return false;
    for (let r = 3; r <= 10; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(anchor.x + Math.cos(a * Math.PI / 8) * r - 1), 0, MAP - 2);
        const ty = clamp(Math.round(anchor.y + Math.sin(a * Math.PI / 8) * r - 1), 0, MAP - 2);
        if (!canPlace(type, tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        nudgeUnitsOut(tx, ty, B[type].w, B[type].d);
        const b = addBuilding(type, tx, ty, this.team);
        b.teamId = this.teamId;
        b.constructed = true; b.progress = 1;
        if (this.ai2) b.ai2 = true;
        burst(b.x, b.y, 'dust', 14);
        this.super.built = true;
        this.super.timer = 45;
        return true;
      }
    }
    return false;
  }
  deployBaseVehicle(u) {
    if (!u || u.team !== this.team || u.type !== 'baseVehicle' || u.hp <= 0) return false;
    const keep = this.structures('keep');
    // 开局没有主堡时，基地车就是临时基地，直接原地找空地展开。
    const anchor = keep || u;
    if (keep && S.units.some(p => p.team === PLAYER && p.hp > 0 && !p.garrisoned
      && Math.hypot(p.x - keep.x, p.y - keep.y) < 12)) return false;
    for (let r = 3; r <= 11; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(anchor.x + Math.cos(a * Math.PI / 8) * r - 1.5), 0, MAP - 3);
        const ty = clamp(Math.round(anchor.y + Math.sin(a * Math.PI / 8) * r - 1.5), 0, MAP - 3);
        if (!canPlace('keep', tx, ty, { ignoreBuildRadius: true })) continue;
        S.units = S.units.filter(x => x !== u);
        const b = addBuilding('keep', tx, ty, this.team);
        b.teamId = this.teamId;
        b.constructed = true; b.progress = 1;
        if (this.ai2) b.ai2 = true;
        burst(b.x, b.y, 'dust', 20);
        this.tryBuildBarracks();
        this.tryBuildSuperBuilding();
        return true;
      }
    }
    return false;
  }
  /* ---- second legion (campaign level 3+) -------------------------------- */
  updateSecond(dt) {
    if (this.baseVehicleTimer > 0) {
      this.baseVehicleTimer -= dt;
      if (this.baseVehicleTimer <= 0) {
        const bv = S.units.find(u => u.ai2 && u.team === this.team && u.type === 'baseVehicle' && u.hp > 0);
        if (bv && !this.deploySecondBaseVehicle(bv)) this.baseVehicleTimer = 8;
      }
    }
    const keep = S.buildings.find(b => b.team === this.team && b.type === 'keep' && b.ai2 && b.hp > 0);
    if (!keep) return;
    this.nextSpawn -= dt;
    if (this.nextSpawn <= 0) {
      // 第二军团也按自己的难度走：国王更快更多，侍从更慢更少
      const dk = this.diffKey;
      const baseEvery = Math.max(14, 22 - S.campaignLevel * 1.5);
      const mul = dk === 'king' ? .72 : dk === 'squire' ? 1.35 : 1;
      this.nextSpawn = Math.max(10, baseEvery * mul);
      const pool = S.campaignLevel >= 4
        ? ['swordsman', 'archer', 'crossbowman', 'knight']
        : ['spearman', 'swordsman', 'archer'];
      let count = 2 + Math.min(2, Math.floor(S.campaignLevel / 3));
      if (dk === 'king') count += 1;
      else if (dk === 'squire') count = Math.max(1, count - 1);
      // 纯确定性：兵种与落点都由 (tick, 序号) 决定，不消耗任何随机数
      this.spawnNo = (this.spawnNo || 0);
      for (let i = 0; i < count; i++) {
        const n = this.spawnNo++;
        const type = pool[(n + S.tick) % pool.length];
        const ang = (n * 2.399963 + S.tick * 0.013) % (Math.PI * 2);
        const rad = 1.2 + (n % 3) * 0.55;
        const u = addUnit(type, ENEMY,
          clamp(keep.x + Math.cos(ang) * rad, 1, MAP - 2),
          clamp(keep.y + Math.sin(ang) * rad, 1, MAP - 2));
        u.teamId = this.teamId;
        u.ai2 = true;
        u.order = { type: 'move', x: keep.x + Math.cos(ang) * 2.2, y: keep.y + Math.sin(ang) * 2.2 };
      }
      floatText(keep.x, keep.y - 1, '第二军团集结', '#d7a0ff');
    }
    this.attackTimer -= dt;
    if (this.attackTimer > 0) return;
    const army = S.units.filter(u => u.team === ENEMY && u.ai2 && u.hp > 0 && !u.garrisoned && u.type !== 'baseVehicle');
    const target = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0)
      || S.units.find(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned);
    if (!target || army.length < 3) { this.attackTimer = 10; return; }
    for (const u of army) {
      u.order = { type: 'attackMove', x: target.x + rnd(-2, 2), y: target.y + rnd(-2, 2) };
      u.target = null;
    }
    this.attackTimer = 24;
    toast(enemyFactionName() + '第二军团发起进攻', 'warn', 'shield');
    Sound.play('hornlow');
  }
  deploySecondBaseVehicle(u) {
    if (!u || !u.ai2 || u.team !== ENEMY || u.type !== 'baseVehicle' || u.hp <= 0) return false;
    if (S.buildings.some(b => b.team === ENEMY && b.type === 'keep' && b.ai2 && b.hp > 0)) return false;
    // 纯确定性落点：按 (半径, 角度) 固定顺序扫描，忽略单位遮挡（部署瞬间会挤开）
    for (let r = 3; r <= 11; r++) {
      for (let a = 0; a < 16; a++) {
        const tx = clamp(Math.round(u.x + Math.cos(a * Math.PI / 8) * r - 1.5), 0, MAP - 3);
        const ty = clamp(Math.round(u.y + Math.sin(a * Math.PI / 8) * r - 1.5), 0, MAP - 3);
        if (!canPlace('keep', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        S.units = S.units.filter(x => x !== u);
        const b = addBuilding('keep', tx, ty, ENEMY);
        b.teamId = this.teamId;
        b.constructed = true; b.progress = 1; b.ai2 = true;
        burst(b.x, b.y, 'dust', 20);
        return true;
      }
    }
    return false;
  }
  /* ---- ally column ------------------------------------------------------ */
  updateAlly(dt) {
    if (!S.allyEnabled) return;
    const base = allyBase();
    if (!base) return;
    this.timer -= dt;
    if (this.timer <= 0) {
      this.timer = Math.max(7, 12 - S.campaignLevel * .7);
      const army = S.units.filter(u => u.team === ALLY && u.type !== 'peasant' && u.hp > 0);
      if (army.length < 10 + S.campaignLevel * 2) {
        const pool = S.campaignLevel >= 2
          ? ['swordsman', 'archer', 'crossbowman', 'knight']
          : ['spearman', 'swordsman', 'archer'];
        const type = pool[Math.floor(Math.random() * pool.length)];
        const p = spawnPointFor(base);
        const u = addUnit(type, ALLY, p.x + rnd(-.8, .8), p.y);
        u.teamId = this.teamId;
        u.order = { type: 'move', x: base.x + rnd(-2.5, 2.5), y: base.y + rnd(1.5, 3.5) };
        floatText(u.x, u.y, '盟军援兵', '#9de0bd');
      }
    }
    // 求援：不在苦战时，派一小队闲置兵力赶去标记点
    const mark = S.helpMark;
    if (mark && !mark.done && S.time - mark.t < HELP.life) {
      const idle = S.units.filter(u => u.team === ALLY && u.hp > 0 && !u.garrisoned
        && !u.target && !u.order && u.type !== 'peasant' && u.type !== 'baseVehicle');
      const engaged = S.units.filter(u => u.team === ALLY && u.hp > 0 && u.target).length;
      if (engaged <= 1 && idle.length >= HELP.minIdle) {
        idle.sort((a, b) => Math.hypot(a.x - mark.x, a.y - mark.y) - Math.hypot(b.x - mark.x, b.y - mark.y));
        for (const u of idle.slice(0, Math.min(HELP.squad, idle.length))) {
          u.order = { type: 'attackMove', x: mark.x + rnd(-1.5, 1.5), y: mark.y + rnd(-1.5, 1.5) };
          u.target = null;
        }
        mark.done = true;
        floatText(mark.x, mark.y - 1, '盟军驰援', '#9de0bd');
        toast('盟军回应求援，正在赶往标记点', '', 'shield');
        Sound.play('hornlow');
      }
    }
    this.orderTimer -= dt;
    if (this.orderTimer > 0) return;
    this.orderTimer = 5;
    const enemyKeep = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
    for (const u of S.units) {
      if (u.team !== ALLY || u.hp <= 0 || u.garrisoned) continue;
      const near = findSmartTarget(u, 11);
      if (near) { orderAttack(u, near); continue; }
      if (!u.order && !u.target && enemyKeep) {
        u.order = { type: 'attackMove', x: enemyKeep.x, y: enemyKeep.y };
      }
    }
  }
  /* ---- unit-level tactics ----------------------------------------------- */
  updateTactics() {
    const keep = this.structures('keep');
    if (!keep) return;
    const threats = S.units.filter(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned
      && Math.hypot(u.x - keep.x, u.y - keep.y) < 13);
    for (const u of this.units()) {
      if (u.hp <= 0 || u.garrisoned || u.type === 'baseVehicle') continue;
      const dKeep = Math.hypot(u.x - keep.x, u.y - keep.y);
      // 残血部队回主堡和箭塔下，而不是继续送死。
      if (u.hp < u.maxHp * .32 && dKeep > 5) {
        u.order = { type: 'move', x: keep.x, y: keep.y + 2 };
        u.target = null;
        continue;
      }
      // 主堡被围攻时，附近部队优先回防，并集火最脆弱/最有价值的目标。
      if (threats.length && dKeep < 15) {
        const threat = findSmartTarget(u, 12);
        if (threat) { orderAttack(u, threat); continue; }
      }
      // 空闲部队不再只集火最近目标，而是优先农民、攻城车和远程单位。
      if (!u.target && !u.order) {
        const target = findSmartTarget(u, 9);
        if (target) orderAttack(u, target);
      }
    }
  }
}
function bridgeAt(x, y) {
  return (S.bridges || []).find(b => b.tiles.some(([tx, ty]) => tx === Math.floor(x) && ty === Math.floor(y))) || null;
}
function damageBridge(b, amount, source) {
  if (!b || b.hp <= 0) return;
  b.hp -= amount;
  burst(b.cx, b.cy, 'dust', 10);
  Sound.play('hit');
  if (b.hp <= 0) collapseBridge(b);
}
function collapseBridge(b) {
  for (const [x, y] of b.tiles) S.terrain[x + ',' + y] = 'water';
  for (const u of S.units) {
    if (u.hp <= 0 || u.garrisoned) continue;
    if (!b.tiles.some(([x, y]) => Math.floor(u.x) === x && Math.floor(u.y) === y)) continue;
    const free = nearestFreeSpot(u.x, u.y, 5, unitRadius(u));
    if (free) { u.x = free.x; u.y = free.y; u.path = null; u.pathGoal = null; }
  }
  S.bridges = (S.bridges || []).filter(x => x !== b);
  S.terrainList = Object.keys(S.terrain).map(k => {
    const [x, y] = k.split(',').map(Number);
    return [x, y, S.terrain[k]];
  });
  paintMap();
  toast('桥梁被摧毁！这条通路断了', 'warn', 'wall');
  Sound.play('boom');
  burst(b.cx, b.cy, 'rubble', 18);
}
function nudgeUnitsOut(tx, ty, w, d) {
  for (const u of S.units) {
    if (u.hp <= 0 || u.garrisoned) continue;
    if (!(u.x > tx - .4 && u.x < tx + w + .4 && u.y > ty - .4 && u.y < ty + d + .4)) continue;
    const free = nearestFreeSpot(u.x, u.y, 4);
    if (free) { u.x = free.x; u.y = free.y; u.path = null; u.pathGoal = null; }
  }
}
function enemySuperTarget() {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0 && !b.dead);
  if (keep) return keep;
  const army = S.units.filter(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned);
  if (army.length) {
    return {
      x: army.reduce((n, u) => n + u.x, 0) / army.length,
      y: army.reduce((n, u) => n + u.y, 0) / army.length
    };
  }
  return S.units.find(u => u.team === PLAYER && u.hp > 0) || null;
}
function updateAI(dt) {
  if (tutStandalone()) return;
  for (const slot of (S.teams || [])) {
    if (slot && slot.ai) slot.ai.update(dt);
  }
}

function allyBase() {
  return S.buildings.find(b => b.team === ALLY && b.type === 'keep')
    || S.buildings.find(b => b.team === ALLY && b.type === 'barracks');
}
/* ------------- game update ------------- */
function update(dt) {
  S.tick = (S.tick || 0) + 1;
  S.time += dt;
  if (S.mode !== 'playing' && Music.mode) Music.pause();
  S.pathBudget = 4;
  if (S.run === 'skirmish') {
    S.wave.timer -= dt;
    if (S.wave.timer <= 0) launchWave();
  }
  updateAdaptiveMusic(dt);
  updateBosses(dt);
  updateAirDefense(dt);
  updateTechBuildings(dt);
  campTick(dt);
  autoGatherTick(dt);
  updateWarFx(dt);
  updateCrates(dt);
  aiCrateTick(dt);
  S.radar = playerHasBuilding('watchtower');
  S.enemyChest = Math.min(900, (S.enemyChest === undefined ? 600 : S.enemyChest) + dt * 1.2);
  if (!S.faithT || S.time >= S.faithT) { S.faithT = (S.time || 0) + .5; faithRefresh(); }
  updateTerrain(dt);
  expireRubble();
  if (S.corpses && S.corpses.length) S.corpses = S.corpses.filter(c => S.time - c.t0 < .9);
  if (!S.aiTraceT || S.time >= S.aiTraceT) {
    S.aiTraceT = (S.time || 0) + 10;
    if (S.aiTrace.length < 40) S.aiTrace.push({ t: Math.round(S.time), u: S.units.filter(x => x.team === ENEMY).length });
  }
  S.superCd = Math.max(0, S.superCd - dt * FAITH_RATE.super(faithRatio()));
  S.miniCd = Math.max(0, S.miniCd - dt);
  for (const f of S.superFx) f.t += dt;
  S.superFx = S.superFx.filter(f => f.t < f.dur);
  updateCamera(dt);
  updateAI(dt);
  for (const u of [...S.units]) updateUnit(u, dt);
  updateBuildings(dt);
  updateProjectiles(dt);
  updateParticles(dt);
  solveOverlap();
  const _t0 = performance.now();
  separateUnits();
  const _t1 = performance.now();
  for (const u of S.units) if (u.type === 'baseVehicle') pushOutOfBuildings(u);
  const _t2 = performance.now();
  const _sepDt = _t1 - _t0;
  S.perf.sepMs += _sepDt;
  S.perf.sepMsMax = Math.max(S.perf.sepMsMax || 0, _sepDt);
  if (S.units.some(u => u.team === PLAYER && u.militiaT > 0)) {
    S.perf.sepMsMilMax = Math.max(S.perf.sepMsMilMax || 0, _sepDt);
    S.perf.sepMilFrames = (S.perf.sepMilFrames || 0) + 1;
  }
  S.perf.pushMs += _t2 - _t1;
  S.perf.frames++;
  // 同时卡住峰值：所在格 blocked 或本帧几乎没动（覆盖「建筑夹缝里位置合法但被推挤抵消」）
  let _stuckNow = 0;
  for (const u of S.units) {
    if (u.hp <= 0 || u.garrisoned) continue;
    if (!u.order && !u.target) continue;
    if ((u.stillT || 0) <= 1.5) continue;
    if (u.dbgBlocked || (u._movedThisFrame || 0) < .05) _stuckNow++;
  }
  if (_stuckNow > (S.stuckPeak || 0)) {
    S.stuckPeak = _stuckNow;
    const stuckUnits = [];
    for (const u of S.units) {
      if (u.hp <= 0 || u.garrisoned) continue;
      if (!u.order && !u.target) continue;
      if ((u.stillT || 0) <= 1.5) continue;
      if (!(u.dbgBlocked || (u._movedThisFrame || 0) < .05)) continue;
      stuckUnits.push({ t: u.type, team: u.team, tile: [Math.floor(u.x), Math.floor(u.y)] });
    }
    S.stuckPeakInfo = {
      t: Math.round(S.time),
      peak: _stuckNow,
      units: stuckUnits.slice(0, 12),
      near: S.buildings.filter(b => stuckUnits.some(su => Math.hypot(b.x - (su.tile[0] + .5), b.y - (su.tile[1] + .5)) < 5))
        .map(b => ({ t: b.type, team: b.team, at: [b.tx, b.ty], size: [b.w, b.d] }))
    };
  }
  updateTraining(dt);
  updateConstruction(dt);
  tutorialTick(dt);
  if (window.__dbgHud) window.__dbgHud();
  Sound.ambient(dt);
  updateHud();
  if (S.time - (S.lastQueue || 0) > .15) {
    S.lastQueue = S.time;
    renderQueue();
    updateCards();
    updateSelectionPanel();
    updateSuperUI();          // 超武冷却数字/进度条要持续跳动
  }
  if (S.hover && S.hover.type !== 'unit') S.hover = null;
}
/* ------------- rendering ------------- */
/* ===== 8. RENDERING ===== */
function drawPoly(g, pts, fill, stroke = null, lw = 1) {
  g.beginPath(); g.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
  g.closePath();
  if (fill) { g.fillStyle = fill; g.fill(); }
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw; g.stroke(); }
}
function prism(g, w, d, h, cTop, cLeft, cRight, stroke) {
  const A = rel(-w / 2, -d / 2), Bp = rel(w / 2, -d / 2), C = rel(w / 2, d / 2), D = rel(-w / 2, d / 2);
  const t = p => ({ x: p.x, y: p.y - h });
  const A2 = t(A), B2 = t(Bp), C2 = t(C), D2 = t(D);
  drawPoly(g, [D, C, C2, D2], cLeft, stroke, .7);
  drawPoly(g, [Bp, C, C2, B2], cRight, stroke, .7);
  drawPoly(g, [A2, B2, C2, D2], cTop, stroke, .7);
  return { A, B: Bp, C, D, A2, B2, C2, D2 };
}
function teamColors(team) {
  if (team === ALLY) return { stone: '#71857a', stoneL: '#9db2a4', stoneD: '#46574e', roof: '#2e5b4a', roofL: '#437d66', wood: '#3e4e3c', woodL: '#688064', trim: '#b9d6b3', cloth: '#3d7a5e', clothD: '#214b37', metal: '#b3cab8' };
  return team === PLAYER
    ? { stone: '#8f8777', stoneL: '#b6ac98', stoneD: '#5f594e', roof: '#87362d', roofL: '#ad5140', wood: '#5a4028', woodL: '#8a6742', trim: '#e1bd78', cloth: '#a3372e', clothD: '#6e211c', metal: '#ccc4b3' }
    : { stone: '#6c6875', stoneL: '#928d9d', stoneD: '#45424e', roof: '#2d2a36', roofL: '#4e4a5d', wood: '#3f3428', woodL: '#655441', trim: '#b8b1c0', cloth: '#3c394b', clothD: '#211f2b', metal: '#908b9c' };
}
function shadow(g, rx, ry, alpha = .22) {
  g.fillStyle = `rgba(0,0,0,${alpha})`;
  g.beginPath(); g.ellipse(0, 2, rx, ry, 0, 0, 7); g.fill();
}
function roof(g, w, d, baseY, peakY, cA, cB, cC) {
  const A = rel(-w / 2, -d / 2), Bp = rel(w / 2, -d / 2), C = rel(w / 2, d / 2), D = rel(-w / 2, d / 2);
  const A2 = { x: A.x, y: A.y - baseY }, B2 = { x: Bp.x, y: Bp.y - baseY }, C2 = { x: C.x, y: C.y - baseY }, D2 = { x: D.x, y: D.y - baseY };
  const peak = { x: 0, y: -peakY };
  drawPoly(g, [A2, B2, peak], cA);
  drawPoly(g, [B2, C2, peak], cB);
  drawPoly(g, [D2, C2, peak], cC);
  drawPoly(g, [A2, D2, peak], cA);
  g.strokeStyle = 'rgba(35,24,15,.4)'; g.lineWidth = 1;
  g.beginPath(); g.moveTo(peak.x, peak.y); g.lineTo(C2.x, C2.y); g.stroke();
  return { A2, B2, C2, D2, peak };
}
function banner(g, x, y, color, trim, now, len = 18) {
  g.strokeStyle = '#3b2b1b'; g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(x, y); g.lineTo(x, y - 30); g.stroke();
  const wave = Math.sin(now * 3 + x * .1) * 2.2;
  g.fillStyle = color;
  g.beginPath(); g.moveTo(x, y - 30); g.quadraticCurveTo(x + len * .55, y - 30 + wave, x + len, y - 27); g.lineTo(x + len * .83, y - 20); g.quadraticCurveTo(x + len * .4, y - 19 + wave, x, y - 19); g.closePath(); g.fill();
  g.strokeStyle = trim; g.lineWidth = .8; g.stroke();
}

function drawKeep(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 105, 46, .3);
  prism(ctx, 3, 3, 16, c.stoneL, c.stoneD, c.stone, 'rgba(35,32,25,.5)');
  prism(ctx, 2.15, 2.15, 65, c.stoneL, c.stoneD, c.stone, 'rgba(35,32,25,.55)');
  // crenellations on central keep
  const topY = -65;
  for (let i = -2; i <= 2; i++) {
    const p = rel(i * .38, -1.075);
    ctx.fillStyle = c.stone; ctx.fillRect(p.x - 5, p.y + topY - 10, 10, 11);
    ctx.strokeStyle = 'rgba(35,32,25,.5)'; ctx.strokeRect(p.x - 5, p.y + topY - 10, 10, 11);
  }
  for (let i = -2; i <= 2; i++) {
    const p = rel(1.075, i * .38);
    ctx.fillStyle = c.stoneL; ctx.fillRect(p.x - 4, p.y + topY - 9, 9, 10);
  }
  // gate
  const gate = rel(0, .82);
  ctx.fillStyle = '#241a15';
  ctx.beginPath();
  ctx.moveTo(gate.x - 16, gate.y + 22);
  ctx.lineTo(gate.x - 16, gate.y - 4);
  ctx.arc(gate.x, gate.y - 4, 16, Math.PI, 0);
  ctx.lineTo(gate.x + 16, gate.y + 22);
  ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(190,177,148,.28)'; ctx.lineWidth = 1;
  for (let i = -1; i <= 1; i++) { ctx.beginPath(); ctx.moveTo(gate.x + i * 9, gate.y - 17); ctx.lineTo(gate.x + i * 9, gate.y + 21); ctx.stroke(); }
  // steps
  ctx.fillStyle = 'rgba(116,108,91,.8)';
  ctx.beginPath(); ctx.ellipse(0, 46, 48, 12, 0, 0, 7); ctx.fill();
  // side towers
  drawRoundTower(-58, 6, 34, 78, 34, c, b.team, now);
  drawRoundTower(58, -5, 32, 70, 31, c, b.team, now);
  // banners
  banner(ctx, -13, -72, c.cloth, c.trim, now + b.phase, 20);
  banner(ctx, 20, -70, c.cloth, c.trim, now + b.phase + 1, 16);
  // windows
  ctx.fillStyle = 'rgba(255,200,105,.4)';
  for (const x of [-24, 0, 24]) { ctx.fillRect(x - 3, -46, 6, 10); }
}
function drawRoundTower(x, y, w, h, roofH, c, team, now) {
  ctx.save(); ctx.translate(x, y);
  ctx.fillStyle = c.stoneD; ctx.beginPath(); ctx.ellipse(0, 2, w * .7, 10, 0, 0, 7); ctx.fill();
  const grd = ctx.createLinearGradient(-w / 2, 0, w / 2, 0);
  grd.addColorStop(0, c.stoneD); grd.addColorStop(.5, c.stone); grd.addColorStop(1, c.stoneL);
  ctx.fillStyle = grd;
  roundRect(ctx, -w / 2, -h, w, h, 6); ctx.fill();
  ctx.strokeStyle = 'rgba(35,31,25,.5)'; ctx.lineWidth = 1; ctx.stroke();
  for (let i = 1; i < 3; i++) { ctx.strokeStyle = 'rgba(38,34,28,.26)'; ctx.beginPath(); ctx.moveTo(-w / 2 + 2, -h + h * i / 3); ctx.lineTo(w / 2 - 2, -h + h * i / 3); ctx.stroke(); }
  ctx.fillStyle = c.roof;
  ctx.beginPath(); ctx.moveTo(-w / 2 - 5, -h + 2); ctx.lineTo(w / 2 + 5, -h + 2); ctx.lineTo(0, -h - roofH); ctx.closePath(); ctx.fill();
  ctx.fillStyle = c.roofL; ctx.beginPath(); ctx.moveTo(-w / 2 - 5, -h + 2); ctx.lineTo(0, -h + 2); ctx.lineTo(0, -h - roofH); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(30,23,18,.45)'; ctx.beginPath(); ctx.moveTo(-w / 2 - 5, -h + 2); ctx.lineTo(0, -h - roofH); ctx.stroke();
  ctx.fillStyle = 'rgba(255,213,120,.42)';
  ctx.fillRect(-3, -h * .62, 6, 9);
  banner(ctx, 0, -h - roofH + 4, c.cloth, c.trim, now + x, 13);
  ctx.restore();
}
function drawHouse(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 62, 28, .22);
  prism(ctx, 1.9, 1.9, 26, '#c7b48b', '#86724f', '#b09b73', 'rgba(67,50,30,.4)');
  // timber beams
  ctx.strokeStyle = '#5c4027'; ctx.lineWidth = 2;
  const A = rel(-.95, .95), C = rel(.95, .95), R = rel(.95, -.95);
  for (const [p1, p2] of [[{ x: A.x, y: A.y - 26 }, { x: A.x, y: A.y }], [{ x: C.x, y: C.y - 26 }, { x: C.x, y: C.y }], [{ x: R.x, y: R.y - 26 }, { x: R.x, y: R.y }]]) {
    ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
  }
  ctx.beginPath(); ctx.moveTo(A.x, A.y - 13); ctx.lineTo(C.x, C.y - 13); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(C.x, C.y - 26); ctx.lineTo(R.x, R.y); ctx.stroke();
  // door
  const door = rel(0.28, .86);
  ctx.fillStyle = '#3a2817'; ctx.fillRect(door.x - 9, door.y - 20, 18, 20);
  ctx.fillStyle = 'rgba(255,210,120,.3)'; ctx.fillRect(door.x + 9, door.y - 13, 5, 5);
  // roof
  roof(ctx, 2.15, 2.15, 27, 58, c.wood, c.woodL, c.roof);
  ctx.fillStyle = '#6e5430'; ctx.fillRect(-30, -62, 9, 20);
  // chimney smoke
  if (Math.random() < .012) particle(b.x + .25, b.y - .2, { vx: rnd(-3, 3), vy: rnd(-7, -2), z: 60, vz: rnd(4, 9), g: -2, life: rnd(1, 2), size: rnd(2, 4), color: 'rgba(175,170,155,.22)', type: 'smoke', grow: 10 });
}
function drawBarracks(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 70, 30, .24);
  prism(ctx, 2, 2, 9, c.stoneL, c.stoneD, c.stone, 'rgba(35,32,25,.4)');
  prism(ctx, 1.8, 1.8, 30, '#a98d62', c.wood, '#8e744e', 'rgba(50,36,22,.45)');
  roof(ctx, 2.1, 2.1, 31, 64, c.roof, c.roofL, c.woodL);
  // door and sign
  const door = rel(.12, .88);
  ctx.fillStyle = '#271b12'; ctx.beginPath(); ctx.moveTo(door.x - 10, door.y + 5); ctx.lineTo(door.x - 10, door.y - 14); ctx.arc(door.x, door.y - 14, 10, Math.PI, 0); ctx.lineTo(door.x + 10, door.y + 5); ctx.closePath(); ctx.fill();
  ctx.fillStyle = c.trim; ctx.beginPath(); ctx.arc(door.x, door.y - 30, 7, 0, 7); ctx.fill();
  ctx.fillStyle = c.cloth; ctx.beginPath(); ctx.moveTo(door.x, door.y - 34); ctx.lineTo(door.x + 6, door.y - 30); ctx.lineTo(door.x, door.y - 26); ctx.lineTo(door.x - 6, door.y - 30); ctx.closePath(); ctx.fill();
  banner(ctx, -47, -20, c.cloth, c.trim, now + b.phase, 18);
  // rack / barrels
  ctx.strokeStyle = '#4b3520'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(34, 8); ctx.lineTo(48, -18); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(40, 10); ctx.lineTo(54, -24); ctx.stroke();
  ctx.fillStyle = '#6b4f2d'; ctx.beginPath(); ctx.ellipse(38, 12, 7, 4, 0, 0, 7); ctx.fill();
}
function drawTower(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 54, 24, .24);
  prism(ctx, 2, 2, 10, c.stoneL, c.stoneD, c.stone, 'rgba(35,31,25,.4)');
  drawRoundTower(0, 0, 40, 82, 32, c, b.team, now);
  // side stones
  ctx.fillStyle = 'rgba(44,39,31,.35)'; ctx.fillRect(-37, -8, 10, 7); ctx.fillRect(28, -5, 9, 6);
}
function drawWatchtower(b, now) {
  drawTower(b, now);
  ctx.save(); ctx.translate(0, -88);
  ctx.strokeStyle = '#c9b37a'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(0, 12); ctx.lineTo(0, -5); ctx.stroke();
  const a = Math.sin(now * 1.2 + b.phase) * .35;
  ctx.rotate(a);
  ctx.strokeStyle = '#9fb8bd'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(0, -8, 10, Math.PI * .15, Math.PI * .85); ctx.stroke();
  ctx.fillStyle = 'rgba(159,216,255,.8)';
  ctx.beginPath(); ctx.arc(0, -8, 2.5, 0, 7); ctx.fill();
  ctx.restore();
}
function drawArmory(b, now) {
  drawBarracks(b, now);
  ctx.fillStyle = '#3c4042';
  ctx.fillRect(-16, 2, 20, 7);
  ctx.fillStyle = '#6d7374'; ctx.fillRect(-12, -1, 12, 4);
  ctx.strokeStyle = '#c7a55a'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(14, 2); ctx.lineTo(22, -8); ctx.stroke();
  ctx.fillStyle = '#d8b568'; ctx.fillRect(21, -11, 6, 4);
}
function drawBallista(b, now) {
  drawTower(b, now);
  const sway = Math.sin(now * 1.5 + b.phase) * 1.2;
  ctx.strokeStyle = '#6d4f2d'; ctx.lineWidth = 5;
  ctx.beginPath(); ctx.moveTo(-27, -62 + sway); ctx.lineTo(27, -62 + sway); ctx.stroke();
  ctx.strokeStyle = '#d7d0ba'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(20, -62 + sway); ctx.lineTo(34, -62 + sway); ctx.stroke();
  ctx.fillStyle = '#d7d0ba';
  ctx.beginPath(); ctx.moveTo(34, -62 + sway); ctx.lineTo(29, -66 + sway); ctx.lineTo(29, -58 + sway); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#8a2f2a'; ctx.fillRect(-24, -66 + sway, 10, 8);
}
function drawWall(b) {
  const c = teamColors(b.team);
  shadow(ctx, 34, 16, .18);
  prism(ctx, 1, 1, 32, c.stoneL, c.stoneD, c.stone, 'rgba(35,31,25,.4)');
  for (let i = -1; i <= 1; i++) {
    const p = rel(i * .3, -.5);
    ctx.fillStyle = c.stone; ctx.fillRect(p.x - 4, p.y - 42, 8, 10);
  }
}
function drawFountain(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 60, 26, .2);
  prism(ctx, 2, 2, 9, c.stoneL, c.stoneD, c.stone, 'rgba(35,31,25,.4)');
  ctx.fillStyle = '#566156'; ctx.beginPath(); ctx.ellipse(0, -10, 44, 20, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = '#9fa58f'; ctx.lineWidth = 4; ctx.beginPath(); ctx.ellipse(0, -12, 44, 20, 0, 0, 7); ctx.stroke();
  const water = ctx.createRadialGradient(-8, -16, 2, 0, -12, 38);
  water.addColorStop(0, 'rgba(168,226,214,.95)');
  water.addColorStop(.55, 'rgba(76,151,150,.9)');
  water.addColorStop(1, 'rgba(34,83,88,.9)');
  ctx.fillStyle = water; ctx.beginPath(); ctx.ellipse(0, -12, 37, 15, 0, 0, 7); ctx.fill();
  ctx.fillStyle = c.stone; ctx.fillRect(-6, -48, 12, 34);
  ctx.fillStyle = c.stoneL; ctx.beginPath(); ctx.ellipse(0, -50, 15, 6, 0, 0, 7); ctx.fill();
  ctx.fillStyle = 'rgba(159,224,206,.8)';
  const pulse = (Math.sin(now * 2 + b.phase) + 1) / 2;
  ctx.beginPath(); ctx.ellipse(0, -52, 8 + pulse * 4, 3 + pulse * 2, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = 'rgba(190,238,220,.55)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, -58); ctx.lineTo(0, -76); ctx.moveTo(-6, -69); ctx.lineTo(6, -69); ctx.stroke();
  for (let i = 0; i < 3; i++) {
    const a = now * 1.4 + i * 2.1 + b.phase;
    ctx.fillStyle = 'rgba(180,236,214,.55)';
    ctx.beginPath(); ctx.arc(Math.cos(a) * 22, -20 + Math.sin(a) * 7, 1.5, 0, 7); ctx.fill();
  }
}
function drawWorkshop(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 86, 36, .24);
  prism(ctx, 3, 3, 9, c.stoneL, c.stoneD, c.stone, 'rgba(35,31,25,.4)');
  prism(ctx, 2.8, 2.8, 28, '#9f8359', c.wood, '#806341', 'rgba(50,36,22,.45)');
  roof(ctx, 3.1, 3.1, 30, 70, c.roof, c.roofL, c.woodL);
  // big wheel
  ctx.fillStyle = '#3d2b1a'; ctx.beginPath(); ctx.arc(-22, -8, 16, 0, 7); ctx.fill();
  ctx.strokeStyle = '#a17c4d'; ctx.lineWidth = 2;
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    ctx.beginPath(); ctx.moveTo(-22, -8); ctx.lineTo(-22 + Math.cos(a) * 14, -8 + Math.sin(a) * 14); ctx.stroke();
  }
  ctx.fillStyle = '#c9a15f'; ctx.beginPath(); ctx.arc(-22, -8, 4, 0, 7); ctx.fill();
  // crane and timber
  ctx.strokeStyle = '#5a3e24'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(27, 2); ctx.lineTo(27, -41); ctx.lineTo(42, -41); ctx.stroke();
  ctx.strokeStyle = '#b9a377'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(42, -41); ctx.lineTo(42, -29); ctx.stroke();
  ctx.fillStyle = '#6d5a3e'; ctx.fillRect(35, -31, 14, 5);
  banner(ctx, -49, -22, c.cloth, c.trim, now + b.phase, 20);
}
function drawMarket(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 68, 30, .22);
  prism(ctx, 2, 2, 9, c.stoneL, c.stoneD, c.stone, 'rgba(35,31,25,.4)');
  prism(ctx, 2, 2, 24, '#a88d62', c.wood, '#876b48', 'rgba(50,36,22,.4)');
  // striped awning
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = i % 2 ? '#e1d2ac' : c.cloth;
    ctx.beginPath();
    const x = -38 + i * 19;
    ctx.moveTo(x, -44); ctx.lineTo(x + 19, -44); ctx.lineTo(x + 16, -32); ctx.lineTo(x + 3, -32); ctx.closePath(); ctx.fill();
  }
  ctx.fillStyle = '#4d3721'; ctx.fillRect(-38, -46, 76, 3);
  // counter and wares
  ctx.fillStyle = '#7b5b37'; ctx.fillRect(-32, -20, 24, 12);
  ctx.fillStyle = '#d2b06b'; ctx.beginPath(); ctx.arc(-26, -22, 4, 0, 7); ctx.arc(-16, -22, 4, 0, 7); ctx.fill();
  ctx.fillStyle = '#6a4b2c'; ctx.beginPath(); ctx.ellipse(24, -5, 8, 5, 0, 0, 7); ctx.fill();
  ctx.fillStyle = c.trim; ctx.fillRect(21, -11, 6, 6);
  banner(ctx, 0, -50, c.cloth, c.trim, now + b.phase, 17);
}
function drawCathedral(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 78, 34, .25);
  prism(ctx, 3, 3, 10, c.stoneL, c.stoneD, c.stone, 'rgba(35,31,25,.4)');
  prism(ctx, 2.8, 2.8, 38, '#b7a98d', '#7f7461', '#a99a7f', 'rgba(40,36,28,.4)');
  roof(ctx, 2.9, 2.9, 39, 54, '#574f45', '#71675a', '#403a33');
  // central tower and spire
  prism(ctx, 1.1, 1.1, 68, '#c2b396', '#80745f', '#b2a286', 'rgba(40,36,28,.4)');
  ctx.fillStyle = '#5b5146'; ctx.beginPath();
  ctx.moveTo(-15, -92); ctx.lineTo(15, -92); ctx.lineTo(0, -126); ctx.closePath(); ctx.fill();
  ctx.fillStyle = c.trim; ctx.fillRect(-2, -137, 4, 13);
  ctx.strokeStyle = 'rgba(240,214,160,.65)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(0, -62, 8, 0, 7); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, -70); ctx.lineTo(0, -54); ctx.moveTo(-8, -62); ctx.lineTo(8, -62); ctx.stroke();
  // rose window and door
  ctx.fillStyle = 'rgba(243,201,113,.55)'; ctx.beginPath(); ctx.arc(0, -39, 5, 0, 7); ctx.fill();
  ctx.fillStyle = '#3b2b1d'; ctx.beginPath(); ctx.arc(0, -12, 8, Math.PI, 0); ctx.fill(); ctx.fillRect(-8, -12, 16, 9);
  banner(ctx, -38, -20, c.cloth, c.trim, now + b.phase, 22);
  banner(ctx, 38, -20, c.cloth, c.trim, now + b.phase + 1, 22);
}
function drawMill(b, now) {
  drawHouse(b, now);
  const sway = Math.sin(now * 1.7 + b.phase) * .35;
  ctx.save(); ctx.translate(0, -52); ctx.rotate(sway);
  ctx.strokeStyle = '#e6d3a2'; ctx.lineWidth = 3;
  for (let i = 0; i < 4; i++) {
    ctx.rotate(Math.PI / 2);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -19); ctx.stroke();
    ctx.fillStyle = 'rgba(235,215,166,.65)'; ctx.fillRect(-2, -19, 7, 12);
  }
  ctx.restore();
}
function drawForge(b, now) {
  drawArmory(b, now);
  const glow = .5 + Math.sin(now * 4 + b.phase) * .25;
  ctx.fillStyle = `rgba(255,154,62,${glow})`;
  ctx.beginPath(); ctx.ellipse(-18, -38, 7, 9, 0, 0, 7); ctx.fill();
  ctx.fillStyle = 'rgba(255,226,151,.7)';
  ctx.beginPath(); ctx.ellipse(-18, -41, 3, 5, 0, 0, 7); ctx.fill();
}
function drawSunAltar(b, now) {
  drawFountain(b, now);
  const k = .55 + Math.sin(now * 3 + b.phase) * .25;
  ctx.fillStyle = `rgba(255,188,83,${k})`;
  ctx.beginPath(); ctx.ellipse(0, -46, 14, 7, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = 'rgba(255,234,170,.8)'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(0, -46, 22 + Math.sin(now * 2 + b.phase) * 3, 0, 7); ctx.stroke();
}
function drawStormSpire(b, now) {
  drawTower(b, now);
  ctx.strokeStyle = `rgba(159,216,255,${.45 + Math.sin(now * 6 + b.phase) * .25})`;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(-13, -84); ctx.lineTo(-4, -72); ctx.lineTo(-10, -61); ctx.lineTo(2, -50); ctx.stroke();
  ctx.fillStyle = 'rgba(159,216,255,.8)';
  ctx.beginPath(); ctx.arc(2, -50, 2.5, 0, 7); ctx.fill();
}
function drawPlagueWell(b, now) {
  drawFountain(b, now);
  for (let i = 0; i < 3; i++) {
    const a = now * .8 + b.phase + i * 2.1;
    const x = Math.cos(a) * (14 + i * 3), y = -26 + Math.sin(a) * 6;
    ctx.fillStyle = `rgba(151,201,105,${.25 + .2 * Math.sin(a * 2)})`;
    ctx.beginPath(); ctx.arc(x, y, 3 + i, 0, 7); ctx.fill();
  }
}
function drawDrumTower(b, now) {
  const c = teamColors(b.team);
  shadow(ctx, 30, 13, .24);
  // 木台
  ctx.fillStyle = '#4a3a28';
  ctx.beginPath();
  ctx.moveTo(-20, -4); ctx.lineTo(0, 4); ctx.lineTo(20, -4); ctx.lineTo(0, -12);
  ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#6b5337';
  ctx.beginPath();
  ctx.moveTo(-20, -4); ctx.lineTo(0, 4); ctx.lineTo(0, 7); ctx.lineTo(-20, -1);
  ctx.closePath(); ctx.fill();
  // 两侧立柱
  ctx.strokeStyle = '#3a2c1d'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(-13, -8); ctx.lineTo(-13, -26); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(13, -8); ctx.lineTo(13, -26); ctx.stroke();
  // 大鼓
  const beat = Math.max(0, Math.sin(now * 2.4)) * 1.6;
  ctx.fillStyle = c.wood || '#8d5a3c';
  ctx.beginPath(); ctx.ellipse(0, -20 - beat, 12, 13, 0, 0, 7); ctx.fill();
  ctx.fillStyle = 'rgba(238,222,190,.92)';
  ctx.beginPath(); ctx.ellipse(0, -20 - beat, 8.5, 10, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = 'rgba(90,60,40,.55)'; ctx.lineWidth = 1.2;
  ctx.beginPath(); ctx.ellipse(0, -20 - beat, 8.5, 10, 0, 0, 7); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(-8, -24 - beat); ctx.lineTo(8, -24 - beat); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(-8, -16 - beat); ctx.lineTo(8, -16 - beat); ctx.stroke();
  // 阵营色旗
  const wave = Math.sin(now * 3) * 2;
  ctx.fillStyle = c.cloth || '#b9483a';
  ctx.beginPath();
  ctx.moveTo(-13, -26); ctx.lineTo(-13, -38);
  ctx.lineTo(-2 + wave, -35); ctx.lineTo(-13, -31);
  ctx.closePath(); ctx.fill();
  // 顶部横梁
  ctx.strokeStyle = '#3a2c1d'; ctx.lineWidth = 2.4;
  ctx.beginPath(); ctx.moveTo(-15, -27); ctx.lineTo(15, -27); ctx.stroke();
}
function drawConstruction(b, now) {
  const p = clamp(b.progress || 0, 0, 1);
  const def = B[b.type];
  const w = def.w, d = def.d, h = def.h;
  // 石质地基
  ctx.fillStyle = 'rgba(58,54,48,.92)';
  ctx.beginPath();
  ctx.moveTo(-w * HW * .5, 2);
  ctx.lineTo(0, d * HH * .5 + 2);
  ctx.lineTo(w * HW * .5, 2);
  ctx.lineTo(0, -d * HH * .5 + 2);
  ctx.closePath(); ctx.fill();
  // 脚手架：4 竖柱 + 2 横杆，颜色随进度由木色转石色
  const mix = Math.round(p * 255);
  ctx.strokeStyle = 'rgb(' + (139 - Math.round(p * 17)) + ',' + (111 - Math.round(p * 9)) + ',' + (71 + Math.round(p * 51)) + ')';
  ctx.lineWidth = 1.6;
  const spread = Math.max(10, w * HW * .34);
  for (const sx of [-spread, spread]) {
    ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, -h * .92); ctx.stroke();
  }
  const bar = (yy) => {
    ctx.beginPath(); ctx.moveTo(-spread, yy); ctx.lineTo(spread, yy); ctx.stroke();
  };
  bar(-h * .34); bar(-h * .68);
  // 墙体从下往上长：裁剪出从地面往上 frac 高度的区域，再调用原绘制
  const frac = clamp((p - .25) / .75, 0, 1);
  if (window.__ctestOn) {
    S.clipTrace = S.clipTrace || [];
    if (S.clipTrace.length < 60) S.clipTrace.push({ p: Math.round(p * 100), frac: Math.round(frac * 1000) / 1000, flag: p > .85 });
  }
  if (frac > 0.01) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(-w * HW, -h * frac + 6, w * HW * 2, h * frac + 40);
    ctx.clip();
    if (b.type === 'keep') drawKeep(b, now);
    else if (b.type === 'house') drawHouse(b, now);
    else if (b.type === 'barracks') drawBarracks(b, now);
    else if (b.type === 'tower') drawTower(b, now);
    else if (b.type === 'wall') drawWall(b);
    else if (b.type === 'fountain') drawFountain(b, now);
    else if (b.type === 'workshop') drawWorkshop(b, now);
    else if (b.type === 'market') drawMarket(b, now);
    else if (b.type === 'cathedral') drawCathedral(b, now);
    else if (b.type === 'armory') drawArmory(b, now);
    else if (b.type === 'ballista') drawBallista(b, now);
    else if (b.type === 'watchtower') drawWatchtower(b, now);
    else if (b.type === 'mill') drawMill(b, now);
    else if (b.type === 'forge') drawForge(b, now);
    else if (b.type === 'sunAltar') drawSunAltar(b, now);
    else if (b.type === 'stormSpire') drawStormSpire(b, now);
    else if (b.type === 'plagueWell') drawPlagueWell(b, now);
    else if (b.type === 'drumTower') drawDrumTower(b, now);
  else if (b.tech) drawTechBuilding(b, now);
    ctx.restore();
  }
  // 旗帜：进度 > 0.85 后从旗杆升起
  if (p > .85) {
    const up = clamp((p - .85) / .15, 0, 1) * (h * .18);
    const fx = spread * .62;
    ctx.strokeStyle = '#3a2c1d'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(fx, -h * .92); ctx.lineTo(fx, -h * .92 - up); ctx.stroke();
    if (up > 3) {
      const c = teamColors(b.team);
      ctx.fillStyle = c.cloth || '#a3372e';
      ctx.beginPath();
      ctx.moveTo(fx, -h * .92 - up);
      ctx.lineTo(fx + 9, -h * .92 - up + 3);
      ctx.lineTo(fx, -h * .92 - up + 6);
      ctx.closePath(); ctx.fill();
    }
  }
  // 建筑本体上的进度条
  const bw = Math.max(20, w * 12);
  const by = -h - 8;
  ctx.fillStyle = 'rgba(8,10,8,.82)'; ctx.fillRect(-bw / 2 - 1, by - 1, bw + 2, 5);
  ctx.fillStyle = '#4a7a3a'; ctx.fillRect(-bw / 2, by, bw * p, 3);
  ctx.fillStyle = 'rgba(190,230,170,.55)'; ctx.fillRect(-bw / 2, by, bw * p, 1);
}
/* 受击阶段：0 完好 / 1 受损(<60%) / 2 重创(<30%) / 3 已毁 */
function damageStageOf(b) {
  if (!b || b.hp <= 0) return 3;
  const r = b.maxHp ? b.hp / b.maxHp : 1;
  if (r < .3) return 2;
  if (r <= .6) return 1;
  return 0;
}
/* 建筑的粗略剪影：底座矩形 + 屋顶三角，用来叠加变暗/高光而不污染地面 */
function buildingSilhouette(b) {
  const def = B[b.type];
  const hw = (def.w + def.d) * HW * .5;
  const h = def.h;
  ctx.beginPath();
  ctx.moveTo(-hw * .82, 0);
  ctx.lineTo(0, hw * .42);
  ctx.lineTo(hw * .82, 0);
  ctx.lineTo(hw * .82, -h * .82);
  ctx.lineTo(0, -h);
  ctx.lineTo(-hw * .82, -h * .82);
  ctx.closePath();
}
function drawBuilding(b, now, ghost = false) {
  const p = mapPos(b.x, b.y);
  const stage = ghost ? 0 : damageStageOf(b);
  // 受击抖动：1-2px，按 flash 衰减
  let jx = 0, jy = 0;
  if (!ghost && b.flash > 0) {
    const k = b.flash / .14;
    jx = (Math.random() * 2 - 1) * 2 * k;
    jy = (Math.random() * 2 - 1) * 1.4 * k;
  }
  // 重创时偶发「嘎吱」微缩
  let creak = 1;
  if (!ghost && stage >= 2 && Math.sin(now * 1.6 + (b.phase || 0)) > .93) creak = .98;
  ctx.save();
  ctx.translate(p.x + jx, p.y + jy);
  if (creak !== 1) {
    ctx.translate(0, -B[b.type].h * .35);
    ctx.scale(creak, creak);
    ctx.translate(0, B[b.type].h * .35);
  }
  if (ghost) ctx.globalAlpha = .5;
  if (!ghost && b.constructed === false) {
    drawConstruction(b, now);
    ctx.restore();
    return;
  }
  // 落成动画：0.5 秒内从地面"长"出来，纯视觉，功能早已生效
  if (!ghost && b.rise) {
    const k = (performance.now() - b.rise) / 500;
    if (k >= 1) b.rise = 0;
    else {
      const e = k * (2 - k);          // ease-out
      ctx.translate(0, 0);
      ctx.scale(1, .18 + .82 * e);
      ctx.globalAlpha *= .55 + .45 * e;
    }
  }
  if (b.type === 'keep') drawKeep(b, now);
  else if (b.type === 'house') drawHouse(b, now);
  else if (b.type === 'barracks') drawBarracks(b, now);
  else if (b.type === 'tower') drawTower(b, now);
  else if (b.type === 'wall') drawWall(b);
  else if (b.type === 'fountain') drawFountain(b, now);
  else if (b.type === 'workshop') drawWorkshop(b, now);
  else if (b.type === 'market') drawMarket(b, now);
  else if (b.type === 'cathedral') drawCathedral(b, now);
  else if (b.type === 'armory') drawArmory(b, now);
  else if (b.type === 'ballista') drawBallista(b, now);
  else if (b.type === 'watchtower') drawWatchtower(b, now);
  else if (b.type === 'mill') drawMill(b, now);
  else if (b.type === 'forge') drawForge(b, now);
  else if (b.type === 'sunAltar') drawSunAltar(b, now);
  else if (b.type === 'stormSpire') drawStormSpire(b, now);
  else if (b.type === 'plagueWell') drawPlagueWell(b, now);
  else if (b.type === 'drumTower') drawDrumTower(b, now);

  // ---- 阶段化受击叠加 ----
  if (!ghost) {
    if (stage >= 1) {
      // 变暗 / 焦黑：multiply 叠一层，只填建筑剪影
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = stage >= 2 ? 'rgba(96,88,80,.95)' : 'rgba(140,132,120,.8)';
      buildingSilhouette(b);
      ctx.fill();
      ctx.restore();
      // 焦痕：越往后越多
      ctx.save();
      ctx.globalAlpha = stage >= 2 ? .5 : .26;
      ctx.fillStyle = '#14100d';
      const hw = (B[b.type].w + B[b.type].d) * HW * .5;
      const n = stage >= 2 ? 5 : 2;
      for (let i = 0; i < n; i++) {
        const a = (i * 2.4 + (b.phase || 0));
        ctx.beginPath();
        ctx.ellipse(Math.cos(a) * hw * .3, -B[b.type].h * (.2 + (i % 3) * .2),
          hw * .22, B[b.type].h * .1, a * .4, 0, 7);
        ctx.fill();
      }
      ctx.restore();
    }
    if (b.flash > 0) {
      // 受击高光：白→红，瞬间闪一下
      const k = clamp(b.flash / .14, 0, 1);
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = .55 * k;
      ctx.fillStyle = b.team === PLAYER ? '#ffd9c6' : '#ffb3a0';
      buildingSilhouette(b);
      ctx.fill();
      ctx.restore();
    }
  }
  ctx.restore();

  // health bar in world coords
  if (b.hp < b.maxHp || S.selectedBuilding === b) {
    const _tdef = TECH_BUILDINGS[b.techType] || null;
    const sx = p.x, sy = p.y - (_tdef ? _tdef.h : B[b.type].h) - 16;
    const w = (_tdef ? _tdef.w : B[b.type].w) * 24;
    ctx.fillStyle = 'rgba(10,8,6,.8)'; ctx.fillRect(sx - w / 2, sy, w, 4);
    ctx.fillStyle = b.team === PLAYER ? '#c05a43' : b.team === ALLY ? '#5f9e7f' : '#807a94';
    ctx.fillRect(sx - w / 2 + 1, sy + 1, (w - 2) * clamp(b.hp / b.maxHp, 0, 1), 2);
  }
  if (!ghost && b.team === ENEMY && S.units.some(u => u.type === 'spy' && u.team === PLAYER && u.hp > 0 && !u.garrisoned && Math.hypot(u.x - b.x, u.y - b.y) < 3)) {
    const ey = p.y - B[b.type].h - 26;
    const pulse = .55 + .45 * Math.sin(now * 4);
    ctx.strokeStyle = 'rgba(190,220,255,' + pulse + ')'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.ellipse(p.x, ey, 7, 4, 0, 0, 7); ctx.stroke();
    ctx.fillStyle = 'rgba(190,220,255,' + pulse + ')';
    ctx.beginPath(); ctx.arc(p.x, ey, 1.8, 0, 7); ctx.fill();
  }
  if (b.constructed === false && !ghost) {
    const sx = p.x, sy = p.y - B[b.type].h - 26;
    const w = B[b.type].w * 24;
    const prog = clamp(b.progress || 0, 0, 1);
    ctx.fillStyle = 'rgba(7,9,10,.9)'; ctx.fillRect(sx - w / 2 - 1, sy - 1, w + 2, 7);
    ctx.fillStyle = 'rgba(213,179,110,.18)'; ctx.fillRect(sx - w / 2, sy, w, 5);
    ctx.fillStyle = '#d9b65f'; ctx.fillRect(sx - w / 2, sy, w * prog, 5);
    ctx.fillStyle = 'rgba(255,239,197,.28)'; ctx.fillRect(sx - w / 2, sy, w * prog, 1.5);
    ctx.font = '8px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#f0dcb0';
    ctx.fillText(`${Math.round(prog * 100)}%`, sx, sy - 3);
    ctx.textAlign = 'left';
  }
}
function drawTechBuilding(b, now) {
  const def = TECH_BUILDINGS[b.techType] || { h: 30 };
  const h = def.h || 30;
  shadow(ctx, 26, 12, .22);
  // 主体
  ctx.fillStyle = b.techType === 'hospital' ? '#8f9aa0' : '#7d7466';
  roundRect(ctx, -14, -h, 28, h, 3); ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,.25)';
  ctx.fillRect(-14, -h * .55, 28, 3);
  // 顶盖
  ctx.fillStyle = '#5d554a';
  ctx.beginPath();
  ctx.moveTo(-17, -h); ctx.lineTo(0, -h - 10); ctx.lineTo(17, -h); ctx.closePath(); ctx.fill();
  // 图标
  const teamColor = b.team === PLAYER ? '#d9a05c' : b.team === ENEMY ? '#8f6a9c'
    : b.team === ALLY ? '#7fbfa0' : '#9aa39a';
  ctx.fillStyle = teamColor;
  if (b.techType === 'oilWell') {
    ctx.fillRect(-4, -h - 4, 8, 4);
    ctx.fillStyle = 'rgba(240,209,138,.9)';
    ctx.fillRect(-2, -h - 18, 4, 14);
  } else if (b.techType === 'hospital') {
    ctx.fillRect(-9, -h * .72, 18, 4);
    ctx.fillRect(-2, -h * .82, 4, 14);
  } else if (b.techType === 'smithy') {
    ctx.beginPath(); ctx.moveTo(-8, -h * .6); ctx.lineTo(8, -h * .6); ctx.lineTo(4, -h * .35); ctx.lineTo(-4, -h * .35); ctx.closePath(); ctx.fill();
  } else {
    ctx.fillRect(-6, -h - 14, 12, 8);
  }
  // 旗杆 + 旗
  const fy = -h - 16;
  ctx.strokeStyle = '#4a4238'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(16, -h); ctx.lineTo(16, fy - 12); ctx.stroke();
  ctx.fillStyle = teamColor;
  ctx.beginPath();
  ctx.moveTo(16, fy - 12); ctx.lineTo(30, fy - 9); ctx.lineTo(16, fy - 5); ctx.closePath(); ctx.fill();
  // 占领进度
  if (b.team === NEUTRAL && b.capProgress > 0) {
    const k = clamp(b.capProgress / 3, 0, 1);
    ctx.fillStyle = 'rgba(8,10,8,.8)'; ctx.fillRect(-14, fy - 22, 28, 4);
    ctx.fillStyle = '#e8c76e'; ctx.fillRect(-14, fy - 22, 28 * k, 4);
  }
}
function drawGold(g, now) {
  const p = mapPos(g.x, g.y);
  ctx.save(); ctx.translate(p.x, p.y);
  shadow(ctx, 52, 22, .2);
  const count = Math.max(2, Math.round(g.amount / g.max * 6));
  for (let i = 0; i < count; i++) {
    const a = i * 2.4 + .3, rx = Math.cos(a) * (10 + i * 3), ry = Math.sin(a) * (5 + i * 2);
    ctx.fillStyle = i % 2 ? '#7d7666' : '#918877';
    ctx.beginPath(); ctx.ellipse(rx, ry - 6, 15 - i, 9 - i * .5, a * .3, 0, 7); ctx.fill();
    ctx.strokeStyle = 'rgba(38,35,29,.35)'; ctx.lineWidth = 1; ctx.stroke();
  }
  ctx.strokeStyle = '#d7b25c'; ctx.lineWidth = 1.4;
  for (let i = 0; i < 4; i++) {
    const a = i * 1.7;
    ctx.beginPath(); ctx.moveTo(Math.cos(a) * 7, Math.sin(a) * 4 - 8); ctx.lineTo(Math.cos(a + .4) * 14, Math.sin(a + .4) * 7 - 15); ctx.stroke();
  }
  const tw = Math.sin(now * 2.4 + g.phase);
  if (tw > .65) {
    ctx.fillStyle = 'rgba(255,235,160,.85)';
    ctx.beginPath(); ctx.arc(-8, -17, 1.6, 0, 7); ctx.fill();
  }
  ctx.restore();
}
function drawCrate(c, now) {
  const p = mapPos(c.x, c.y);
  const bob = Math.sin(now * 2.1 + c.phase) * 2.2;
  ctx.save();
  ctx.translate(p.x, p.y + bob * .3);
  shadow(ctx, 17, 7, .26);
  const fade = c.life < 10 ? Math.max(.22, c.life / 10) : 1;
  ctx.globalAlpha = fade;
  const glow = ctx.createRadialGradient(0, -18, 2, 0, -18, 30);
  glow.addColorStop(0, c.curse ? 'rgba(210,70,60,.34)' : 'rgba(240,205,120,.3)');
  glow.addColorStop(1, 'rgba(240,205,120,0)');
  ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(0, -18, 30, 0, 7); ctx.fill();
  const top = { x: 0, y: -32 }, right = { x: 14, y: -24 }, bot = { x: 0, y: -16 }, left = { x: -14, y: -24 };
  drawPoly(ctx, [top, right, bot, left], '#7a5730', 'rgba(26,18,10,.65)', 1);
  drawPoly(ctx, [left, bot, { x: 0, y: -2 }, { x: -14, y: -10 }], '#4a3218', 'rgba(26,18,10,.65)', 1);
  drawPoly(ctx, [right, bot, { x: 0, y: -2 }, { x: 14, y: -10 }], '#5c3d1f', 'rgba(26,18,10,.65)', 1);
  ctx.strokeStyle = c.curse ? '#e05a4a' : '#e6c67e'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(left.x, left.y); ctx.lineTo(bot.x, bot.y); ctx.lineTo(right.x, right.y); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, -16); ctx.lineTo(0, -2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(-5, -27); ctx.lineTo(5, -27); ctx.stroke();
  if (c.curse) {
    ctx.fillStyle = '#f0d6c8';
    ctx.beginPath(); ctx.arc(0, -20, 3.4, 0, 7); ctx.fill();
    ctx.fillStyle = '#2a1210';
    ctx.beginPath(); ctx.arc(-1.2, -21, .9, 0, 7); ctx.arc(1.2, -21, .9, 0, 7); ctx.fill();
  }
  const tw = Math.sin(now * 3 + c.phase);
  if (tw > .35) {
    ctx.fillStyle = 'rgba(255,242,196,.9)';
    ctx.beginPath(); ctx.arc(7, -35, 1.9, 0, 7); ctx.fill();
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}
const CRATE_KINDS = ['gold', 'troops', 'supply', 'super'];
function spawnCrate() {
  for (let i = 0; i < 80; i++) {
    const x = rnd(6, MAP - 6), y = rnd(6, MAP - 6);
    if (terrainAt(x, y)) continue;
    if (S.buildings.some(b => Math.hypot(x - b.x, y - b.y) < 5)) continue;
    if (S.goldNodes.some(g => Math.hypot(x - g.x, y - g.y) < 2.5)) continue;
    if (S.crates.some(c => Math.hypot(x - c.x, y - c.y) < 6)) continue;
    const kind = CRATE_KINDS[Math.floor(Math.random() * CRATE_KINDS.length)];
    const risk = !S.crates.some(c => c.curse) && Math.random() < 0.25;
    S.crates.push({ x, y, kind, curse: risk, phase: rnd(0, 9), life: 75 });
    if (risk) S.crateStats.riskSpawns++;
    burst(x, y, 'gold', 6);
    return true;
  }
  return false;
}
function spawnRaidAt(x, y, count) {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  for (let i = 0; i < count; i++) {
    const type = pickEnemyType(Math.random());
    const a = (i / count) * Math.PI * 2;
    const u = addUnit(type, ENEMY, x + Math.cos(a) * 1.7, y + Math.sin(a) * 1.7);
    if (keep) { u.order = { type: 'attackMove', x: keep.x, y: keep.y }; u.target = null; }
  }
  burst(x, y, 'fire', 26);
  toast('风险箱炸开：' + enemyFactionName() + '伏兵从四周涌出！', 'warn', 'shield');
  Sound.play('boom');
}
function grantCrate(c) {
  if (!c.curse && c.dogBonus) {
    S.gold += c.dogBonus;
    S.crateStats.dogPicks++;
    floatText(c.x, c.y, '+' + c.dogBonus + ' 金币（猎犬）', '#f0d18a');
  }
  if (c.curse) {
    S.crateStats.riskPicks++;
    S.gold += 800;
    floatText(c.x, c.y, '+800 金币 · 伏兵！', '#e05a4a');
    toast('风险箱：获得 800 金币，但附近刷出了' + enemyFactionName() + '伏兵', 'warn', 'coin');
    spawnRaidAt(c.x, c.y, Math.min(8, 4 + S.wave.n));
    S.crateStats.aborts = S.crateStats.aborts;
    burst(c.x, c.y, 'gold', 14);
    Sound.play('ui');
    updateHud(true);
    return;
  }
  if (c.kind === 'gold') {
    const amount = 200 + Math.floor(Math.random() * 200);
    S.gold += amount;
    floatText(c.x, c.y, `+${amount} 金币`, '#f0d18a');
    toast(`奖励箱：获得 ${amount} 金币`, '', 'coin');
  } else if (c.kind === 'troops') {
    const pool = [...S.unlocked].filter(k => U[k] && U[k].producer && k !== 'hero' && k !== 'baseVehicle' && U[k].cost > 0);
    const n = 2 + (Math.random() < .5 ? 1 : 0);
    for (let i = 0; i < n; i++) {
      const type = pool.length ? pool[Math.floor(Math.random() * pool.length)] : 'spearman';
      const a = i / n * Math.PI * 2;
      const u = addUnit(type, PLAYER, c.x + Math.cos(a) * 1.4, c.y + Math.sin(a) * 1.4);
      u.order = { type: 'move', x: c.x + Math.cos(a) * 3, y: c.y + Math.sin(a) * 3 };
      burst(u.x, u.y, 'dust', 5);
    }
    floatText(c.x, c.y, `援军 ×${n}`, '#9ac4ff');
    toast(`奖励箱：${n} 名援军加入队伍`, '', 'sword');
  } else if (c.kind === 'supply') {
    for (const u of S.units) {
      if (u.team !== PLAYER || u.garrisoned || u.hp <= 0) continue;
      u.hp = Math.min(u.maxHp, u.hp + u.maxHp * .25);
    }
    floatText(c.x, c.y, '全军补给 +25%', '#9fd39a');
    toast('奖励箱：全军回复 25% 生命', '', 'shield');
  } else {
    if (S.supersEnabled && S.superKey) {
      S.superCd = 0;
      floatText(c.x, c.y, '超级武器就绪', '#a9d6ff');
      toast('奖励箱：超级武器冷却清零', '', 'scroll');
    } else {
      S.gold += 300;
      floatText(c.x, c.y, '+300 金币', '#f0d18a');
      toast('奖励箱：获得 300 金币', '', 'coin');
    }
  }
  Sound.play('ui');
  burst(c.x, c.y, 'gold', 16);
  updateHud(true);
}
function nearestCrate(u, radius) {
  let best = null, bd = Infinity;
  if (S.helpMark && S.time - S.helpMark.t < HELP.life) {
    const p = miniPoint(S.helpMark.x, S.helpMark.y);
    mctx.strokeStyle = 'rgba(157,224,189,.95)'; mctx.lineWidth = 2;
    mctx.beginPath(); mctx.arc(p.x, p.y, 5, 0, 7); mctx.stroke();
  }
  for (const c of S.crates) {
    const d = Math.hypot(u.x - c.x, u.y - c.y);
    if (d > radius || d >= bd) continue;
    bd = d; best = c;
  }
  return best;
}
function grantCrateAlly(c) {
  let healed = 0;
  for (const u of S.units) {
    if (u.team !== ALLY || u.hp <= 0 || u.garrisoned) continue;
    if (Math.hypot(u.x - c.x, u.y - c.y) > 7) continue;
    if (u.hp >= u.maxHp) continue;
    u.hp = Math.min(u.maxHp, u.hp + u.maxHp * .2);
    healed++;
  }
  floatText(c.x, c.y, '盟军拾取补给', '#9de0bd');
  toast('青杉盟军捡走了奖励箱，治疗了周围友军', '', 'shield');
  Sound.play('ui');
  return healed;
}
function grantCrateEnemy(c) {
  let healed = 0;
  for (const u of S.units) {
    if (u.team !== ENEMY || u.hp <= 0 || u.garrisoned) continue;
    if (Math.hypot(u.x - c.x, u.y - c.y) > 7) continue;
    if (u.hp >= u.maxHp) continue;
    u.hp = Math.min(u.maxHp, u.hp + u.maxHp * .2);
    healed++;
  }
  floatText(c.x, c.y, enemyFactionName() + '拾取补给', '#c9a0a0');
  toast(enemyFactionName() + '部队抢先捡走了一个奖励箱', 'warn', 'shield');
  Sound.play('ui');
  burst(c.x, c.y, 'dust', 10);
  return healed;
}
// AI 决策优先级（写死，不要再改顺序）：
//   交战 > 防守 > 建造/训练 > 拾取宝箱 > 闲逛
// 宝箱只在「AI 决策 tick」里扫一次（默认 1 秒），不随单位数量增长；一次只派一个单位。
function aiCrateTick(dt) {
  S.aiCrateT = (S.aiCrateT || 0) - dt;
  if (S.aiCrateT > 0) return;
  S.aiCrateT = 1;
  S.crateStats.scans++;
  if (tutStandalone() || S.run !== 'skirmish') return;
  if (!S.crates.length) return;
  // 已经有人在捡就不要再派人
  if (S.units.some(u => u.team === ENEMY && u.crateRun && S.crates.includes(u.crateRun))) return;
  let best = null, bestD = Infinity;
  for (const c of S.crates) {
    if (c.curse) continue; // AI 不捡风险箱
    for (const u of S.units) {
      if (u.team !== ENEMY || u.hp <= 0 || u.garrisoned) continue;
      if (u.order || u.target) continue;      // 闲置：无指令、无攻击目标
      if (u.type === 'peasant') continue;      // 采集单位不派
      const vision = VISION_U[u.type] || 7;    // 只用 AI 自己的视野
      const d = Math.hypot(u.x - c.x, u.y - c.y);
      if (d > vision) continue;
      if (d < bestD) { bestD = d; best = { u, c }; }
    }
  }
  if (best) {
    best.u.order = { type: 'move', x: best.c.x, y: best.c.y };
    best.u.crateRun = best.c;
    best.u.crateRunT = S.time;
    const spd = Math.max(.6, U[best.u.type].speed);
    best.u.crateRunLimit = (Math.hypot(best.u.x - best.c.x, best.u.y - best.c.y) / spd) * 2;
    S.crateStats.dispatches++;(S.crateLog = S.crateLog || []).push({ t: Math.round(S.time), id: best.u.id, type: best.u.type, idle: true });
    if (S.crateLog.length > 12) S.crateLog.shift();
  }
}
/* 玩家农民闲置就自动回矿（玩家手动下令后 6 秒内不接管） */
function autoGatherTick(dt) {
  S.autoGatherT = (S.autoGatherT || 0) - dt;
  if (S.autoGatherT > 0) return;
  S.autoGatherT = .8;
  for (const u of S.units) {
    if (u.team !== PLAYER || u.type !== 'peasant' || u.hp <= 0 || u.garrisoned) continue;
    if (u.order) continue;                                  // 已有指令：不抢
    if (u.manualUntil && S.time < u.manualUntil) continue;   // 玩家刚下过令
    const gnode = nearestGold(u);
    if (gnode) { assignGather(u, gnode); u.autoGather = true; }
  }
}
/* 第一章战火：燃烧点冒火星 + 暗红天空随时间衰减；引导期敌人持续徘徊施压 */
/* 战场状态 -> 音乐状态（0.5s 采样，切换自带淡入淡出） */
function updateAdaptiveMusic(dt) {
  if (S.mode !== 'playing' || !Sound.ac) return;
  S.musicT = (S.musicT || 0) - dt;
  if (S.musicT > 0) return;
  S.musicT = .5;
  if (S.run === 'skirmish') Music.faction = S.faction || 'rose';
  // 没有主堡时（第一章开局）用我方任一单位当作锚点
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep')
    || S.units.find(u => u.team === PLAYER && u.hp > 0 && !u.garrisoned)
    || null;
  const near = keep ? 16 : 12;
  let combat = false;
  if (S.run === 'skirmish' && S.wave.timer <= 12) combat = true;
  if (keep) {
    for (const u of S.units) {
      if (u.team !== ENEMY || u.hp <= 0 || u.garrisoned) continue;
      if (Math.hypot(u.x - keep.x, u.y - keep.y) < near) { combat = true; break; }
    }
  }
  // 只用「敌人是否逼近」判定交战：敌方在远处行军不该让音乐一直紧张

  if (combat) {
    Music.setIntensity(S.wave.timer <= 10 ? 1 - S.wave.timer / 10 : .5);
    Music.battle();
  } else {
    Music.peace();
  }
}
function updateWarFx(dt) {
  if (!S.warFx || !S.warFx.length) return;
  S.warT = (S.warT || 0) + dt;
  S.warDark = Math.max(.35, 1 - S.warT / 25);        // 25 秒后减弱，避免长时间压暗
  const cap = 60;
  const live = S.particles.length;
  if (live < cap) {
    for (const f of S.warFx) {
      if (Math.random() < .28) {
        particle(f.x + rnd(-.5, .5), f.y + rnd(-.35, .35), {
          vx: rnd(-6, 6), vy: rnd(-18, -6), z: rnd(4, 18), vz: rnd(6, 16), g: -3,
          life: rnd(.5, 1.1), size: rnd(1.6, 3.6),
          color: Math.random() < .5 ? '#e8892f' : '#e0b34a', type: 'fire'
        });
      }
      if (Math.random() < .16) {
        particle(f.x + rnd(-.7, .7), f.y + rnd(-.7, .7), {
          vx: rnd(-8, 8), vy: rnd(-10, 4), z: rnd(10, 34), vz: rnd(4, 10), g: 4,
          life: rnd(1.2, 2.2), size: rnd(1, 2), color: 'rgba(255,180,90,.7)', type: 'spark'
        });
      }
    }
  }
  // 引导阶段的持续施压
  if (S.tutorial && S.run === 'campaign' && S.mode === 'playing') {
    S.pressureT = (S.pressureT || 0) - dt;
    const alive = S.units.filter(u => u.team === ENEMY && u.hp > 0 && !u.garrisoned).length;
    if (S.pressureT <= 0) {
      S.pressureT = 22;
      if (alive < 2) {
        const k = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
        const cx = k ? k.x : 9.65, cy = k ? k.y : 36.35;
        const u = addUnit('spearman', ENEMY, clamp(cx + rnd(6, 8), 1, MAP - 2), clamp(cy + rnd(-4, 4), 1, MAP - 2));
        u.hp = u.maxHp * .5;
        u.tutRaider = false;
        toast('有黑鸦巡逻兵在营地外围徘徊', 'warn', 'sword');
      }
    }
  }
}
function updateCrates(dt) {
  // 猎犬首见宝箱：第一个进入视野的玩家单位决定是否有额外金币
  for (const c of S.crates) {
    if (c.seenBy || c.curse) continue;
    for (const u of S.units) {
      if (u.team !== PLAYER || u.hp <= 0 || u.garrisoned) continue;
      const vision = VISION_U[u.type] || 6;
      if (Math.hypot(u.x - c.x, u.y - c.y) > vision) continue;
      c.seenBy = u.type;
      if (u.type === 'dog') {
        c.dogBonus = 50;
        floatText(c.x, c.y, '猎犬嗅到额外金币', '#f0d18a');
      }
      break;
    }
  }
  S.crateTimer -= dt;
  if (S.crateTimer <= 0) {
    S.crateTimer = 45 + rnd(0, 25);
    if (S.crates.length < 3) spawnCrate();
  }
  for (const c of [...S.crates]) {
    c.life -= dt;
    if (c.life <= 0) { S.crates = S.crates.filter(x => x !== c); continue; }
    for (const u of S.units) {
      if (u.garrisoned || u.hp <= 0) continue;
      if (Math.hypot(u.x - c.x, u.y - c.y) > 1.0) continue;
      if (c.curse && u.team !== PLAYER) continue; // 风险箱只有玩家能开
      if (u.crateRun) { S.crateStats.picksDispatched++; u.crateRun = null; } else { S.crateStats.picksFree++; }
      if (u.team === PLAYER) { grantCrate(c); S.crateStats.picksPlayer++; }
      else if (u.team === ENEMY) { grantCrateEnemy(c); S.crateStats.picksEnemy++; }
      else if (u.team === ALLY) { grantCrateAlly(c); S.crateStats.picksAlly++; }
      else continue;
      S.crates = S.crates.filter(x => x !== c);
      break;
    }
  }
}
function drawTree(t, now) {
  const p = mapPos(t.x, t.y);
  const sway = Math.sin(now * 1.3 + t.phase) * 1.8;
  ctx.save(); ctx.translate(p.x, p.y);
  ctx.scale(t.size, t.size);
  shadow(ctx, 20, 8, .17);
  ctx.strokeStyle = '#4a3622'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(sway * .4, -22); ctx.stroke();
  if (t.variant === 2) {
    ctx.fillStyle = '#2b4430';
    for (let i = 0; i < 3; i++) {
      const y = -18 - i * 12;
      ctx.beginPath(); ctx.moveTo(-15 + i * 3 + sway, y); ctx.lineTo(15 - i * 3 + sway, y); ctx.lineTo(sway, y - 24); ctx.closePath(); ctx.fill();
      ctx.fillStyle = i % 2 ? '#385339' : '#2b4430';
    }
  } else {
    const blobs = [[-7, -28, 13], [7, -32, 14], [0, -42, 16], [-12, -37, 10], [12, -22, 9]];
    for (const [x, y, r] of blobs) {
      ctx.fillStyle = t.variant === 1 ? '#3a5735' : '#33502f';
      ctx.beginPath(); ctx.arc(x + sway, y, r, 0, 7); ctx.fill();
      ctx.fillStyle = t.variant === 1 ? '#4c6c40' : '#436039';
      ctx.beginPath(); ctx.arc(x + sway - r * .25, y - r * .25, r * .58, 0, 7); ctx.fill();
    }
  }
  ctx.restore();
}
function drawProp(pr, now) {
  const p = mapPos(pr.x, pr.y);
  ctx.save(); ctx.translate(p.x, p.y);
  if (pr.type === 'rock') {
    shadow(ctx, 17, 7, .17);
    ctx.fillStyle = '#7e7768';
    ctx.beginPath(); ctx.ellipse(0, -7, 15, 10, -.2, 0, 7); ctx.fill();
    ctx.fillStyle = '#958d7b'; ctx.beginPath(); ctx.ellipse(-3, -11, 8, 5, -.2, 0, 7); ctx.fill();
    ctx.fillStyle = '#52613e'; ctx.beginPath(); ctx.ellipse(-5, -6, 5, 2.5, -.3, 0, 7); ctx.fill();
  } else if (pr.type === 'shrub') {
    ctx.fillStyle = '#31492e';
    for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.arc((i - 1) * 8, -5 - (i % 2) * 3, 8, 0, 7); ctx.fill(); }
  } else if (pr.type === 'ruin') {
    shadow(ctx, 42, 16, .2);
    ctx.strokeStyle = 'rgba(152,143,122,.65)'; ctx.lineWidth = 7;
    ctx.beginPath(); ctx.arc(0, 0, 34, Math.PI * 1.08, Math.PI * 1.72); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 0, 34, Math.PI * 1.86, Math.PI * 2.45); ctx.stroke();
    ctx.fillStyle = '#8d8572'; ctx.fillRect(-38, -6, 12, 10); ctx.fillRect(26, -4, 13, 8);
  } else if (pr.type === 'column') {
    shadow(ctx, 15, 6, .2);
    ctx.fillStyle = '#938a76'; ctx.fillRect(-5, -38, 10, 38);
    ctx.fillStyle = '#b0a58d'; ctx.fillRect(-9, -42, 18, 6);
    ctx.fillStyle = '#6e6758'; ctx.fillRect(-9, -3, 18, 5);
  } else if (pr.type === 'rubble') {
    if (!rubbleVisible(pr)) { ctx.restore(); return; }
    const age = pr.bornAt ? (performance.now() - pr.bornAt) / 1000 : (S.time - (pr.born || 0));
    const fade = pr.life ? clamp(1 - (age - pr.life * .7) / (pr.life * .3), 0, 1) : 1;
    const seed = pr.seed || 7;
    const hw = ((pr.w || 2) + (pr.d || 2)) * HW * .5;
    ctx.globalAlpha = fade;
    shadow(ctx, hw * 1.15, hw * .45, .22);
    // 碎石块：多边形组合
    for (let i = 0; i < 9; i++) {
      const a = (seed + i * 2.31) % 6.283;
      const rr = hw * (.18 + ((i * 37) % 100) / 100 * .62);
      const cx = Math.cos(a) * rr, cy = Math.sin(a) * rr * .5;
      const s2 = 4 + ((i * 17) % 7);
      ctx.fillStyle = i % 3 === 0 ? '#4d4740' : i % 3 === 1 ? '#6b6459' : '#847c6d';
      ctx.beginPath();
      ctx.moveTo(cx - s2, cy);
      ctx.lineTo(cx - s2 * .3, cy - s2 * .8);
      ctx.lineTo(cx + s2 * .9, cy - s2 * .4);
      ctx.lineTo(cx + s2 * .5, cy + s2 * .5);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(24,20,16,.4)'; ctx.lineWidth = .8; ctx.stroke();
    }
    // 断梁
    ctx.strokeStyle = '#3f3327'; ctx.lineWidth = 3.4; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-hw * .56, -2); ctx.lineTo(hw * .12, -11 - Math.sin(seed) * 3);
    ctx.moveTo(-hw * .2, -4); ctx.lineTo(hw * .58, -4 - Math.cos(seed) * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(122,104,80,.5)'; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(-hw * .56, -3.4); ctx.lineTo(hw * .12, -12.4 - Math.sin(seed) * 3);
    ctx.stroke();
    // 残余青烟
    if (age < (pr.life || 4.6)) {
      const smokeA = clamp(1 - age / (pr.life || 4.6), 0, 1);
      for (let i = 0; i < 3; i++) {
        const t = (S.time * .5 + i * .37) % 1;
        ctx.globalAlpha = fade * smokeA * (1 - t) * .5;
        ctx.fillStyle = 'rgba(120,124,116,1)';
        ctx.beginPath();
        ctx.ellipse(Math.sin(seed + i * 2 + S.time * .8) * hw * .28,
          -6 - t * 26, 4 + t * 9, 3 + t * 7, 0, 0, 7);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}
function drawHero(u, now, swing, bob) {
  const pulse = (Math.sin(now * 2.6 + u.phase) + 1) / 2;
  ctx.strokeStyle = `rgba(232,196,106,${.16 + pulse * .14})`;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.ellipse(0, 0, 18 + pulse * 3, 7 + pulse * 1.5, 0, 0, 7); ctx.stroke();
  // cape
  ctx.fillStyle = '#6c2025';
  ctx.beginPath(); ctx.moveTo(-10, -33 - bob); ctx.lineTo(-19, -3); ctx.lineTo(0, -8); ctx.lineTo(18, -4); ctx.lineTo(10, -33 - bob); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = 'rgba(226,187,104,.45)'; ctx.lineWidth = 1; ctx.stroke();
  // legs
  ctx.strokeStyle = '#4a3727'; ctx.lineWidth = 2.8;
  ctx.beginPath(); ctx.moveTo(-4, -11); ctx.lineTo(-4 + swing, -2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(4, -11); ctx.lineTo(4 - swing, -2); ctx.stroke();
  // armored body
  ctx.fillStyle = '#9ca3a0';
  roundRect(ctx, -9, -33 - bob, 18, 22, 4); ctx.fill();
  ctx.fillStyle = '#6d7675'; ctx.fillRect(-9, -18 - bob, 18, 3);
  ctx.fillStyle = '#c7a451';
  ctx.fillRect(-3, -32 - bob, 6, 19);
  ctx.fillStyle = '#e2c175';
  ctx.beginPath(); ctx.arc(0, -25 - bob, 3.2, 0, 7); ctx.fill();
  // pauldrons
  ctx.fillStyle = '#c9a85a';
  ctx.beginPath(); ctx.ellipse(-10, -31 - bob, 5.2, 4.2, -.2, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.ellipse(10, -31 - bob, 5.2, 4.2, .2, 0, 7); ctx.fill();
  // shield
  ctx.fillStyle = '#782d2b';
  ctx.beginPath(); ctx.ellipse(-14, -22 - bob, 7, 9.5, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = '#d6b36a'; ctx.lineWidth = 1.6; ctx.stroke();
  ctx.fillStyle = '#e7c77e';
  ctx.beginPath(); ctx.arc(-14, -22 - bob, 2.2, 0, 7); ctx.fill();
  // head + crowned helm
  ctx.fillStyle = '#d8ab7e';
  ctx.beginPath(); ctx.arc(0, -41 - bob, 6, 0, 7); ctx.fill();
  ctx.fillStyle = '#aeb5ae';
  ctx.beginPath(); ctx.arc(0, -43 - bob, 6.6, Math.PI, 0); ctx.fill();
  ctx.fillStyle = '#d9b563';
  ctx.fillRect(-6, -46 - bob, 12, 2.5);
  ctx.beginPath();
  ctx.moveTo(-7, -46 - bob); ctx.lineTo(-8, -53 - bob); ctx.lineTo(-3.5, -49 - bob);
  ctx.lineTo(0, -55 - bob); ctx.lineTo(3.5, -49 - bob); ctx.lineTo(8, -53 - bob);
  ctx.lineTo(7, -46 - bob); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#a52f2b';
  ctx.beginPath(); ctx.moveTo(-1, -52 - bob); ctx.quadraticCurveTo(-12, -58 - bob, -16, -48 - bob); ctx.quadraticCurveTo(-7, -50 - bob, -2, -47 - bob); ctx.fill();
  // greatsword
  const ang = u.attackAnim > 0 ? -1.15 : -.4;
  ctx.save(); ctx.translate(10, -24 - bob); ctx.rotate(ang);
  ctx.shadowColor = 'rgba(245,210,125,.65)'; ctx.shadowBlur = 7;
  ctx.strokeStyle = '#ece3cc'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(25, -15); ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = '#d5b15d'; ctx.lineWidth = 3.5;
  ctx.beginPath(); ctx.moveTo(-4, 3); ctx.lineTo(3, -3); ctx.stroke();
  ctx.restore();
}
function drawSiege(u, now, swing) {
  const c = teamColors(u.team);
  // wheels
  for (const x of [-14, 14]) {
    ctx.fillStyle = '#33261a'; ctx.beginPath(); ctx.arc(x, -4, 7, 0, 7); ctx.fill();
    ctx.strokeStyle = '#7a5a36'; ctx.lineWidth = 1.4;
    for (let a = 0; a < 6; a++) {
      ctx.beginPath(); ctx.moveTo(x, -4); ctx.lineTo(x + Math.cos(a * 1.047) * 6, -4 + Math.sin(a * 1.047) * 6); ctx.stroke();
    }
    ctx.fillStyle = '#a98652'; ctx.beginPath(); ctx.arc(x, -4, 2, 0, 7); ctx.fill();
  }
  // chassis
  ctx.fillStyle = '#6c4c2c'; roundRect(ctx, -23, -15, 46, 13, 3); ctx.fill();
  ctx.fillStyle = '#8a663c'; ctx.fillRect(-20, -13, 40, 3);
  ctx.fillStyle = c.cloth; ctx.fillRect(-23, -10, 46, 3);

  if (u.type === 'ram') {
    ctx.fillStyle = '#4e3822';
    ctx.fillRect(-19, -28, 3, 14); ctx.fillRect(16, -28, 3, 14);
    ctx.fillStyle = c.roof; ctx.beginPath();
    ctx.moveTo(-24, -27); ctx.lineTo(24, -27); ctx.lineTo(18, -17); ctx.lineTo(-18, -17); ctx.closePath(); ctx.fill();
    ctx.fillStyle = c.cloth; ctx.fillRect(-24, -28, 48, 3);
    ctx.strokeStyle = '#4b321d'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(-27, -13); ctx.lineTo(21, -13); ctx.stroke();
    ctx.fillStyle = '#5f6364'; roundRect(ctx, 20, -20, 10, 13, 2); ctx.fill();
    ctx.fillStyle = '#8f9291'; ctx.fillRect(23, -17, 5, 2);
    ctx.strokeStyle = '#2c2118'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(-15, -17); ctx.lineTo(-12, -10); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(11, -17); ctx.lineTo(14, -10); ctx.stroke();
  } else if (u.type === 'catapult') {
    const fire = u.attackAnim > 0 ? 1 : 0;
    const arm = fire ? -.55 : -1.15;
    ctx.save(); ctx.translate(-1, -16); ctx.rotate(arm);
    ctx.strokeStyle = '#5a3f25'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(-8, 0); ctx.lineTo(30, 0); ctx.stroke();
    ctx.fillStyle = '#3e2c1c'; ctx.beginPath(); ctx.arc(-7, 0, 5, 0, 7); ctx.fill();
    ctx.fillStyle = '#6d6250'; ctx.beginPath(); ctx.arc(30, 0, 4.5, 0, 7); ctx.fill();
    ctx.strokeStyle = '#b09a70'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(30, 0); ctx.lineTo(36, 6); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = c.metal; ctx.fillRect(-6, -22, 12, 3);
    ctx.fillStyle = c.cloth; ctx.beginPath();
    ctx.moveTo(-18, -29); ctx.lineTo(-18, -38); ctx.lineTo(-4, -34); ctx.closePath(); ctx.fill();
  } else {
    ctx.strokeStyle = '#5a3f25'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(13, -20, 10, -1.35, 1.35); ctx.stroke();
    ctx.strokeStyle = '#d9cba8'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(16, -30); ctx.lineTo(16, -10); ctx.stroke();
    ctx.strokeStyle = '#4b321d'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(-20, -18); ctx.lineTo(22, -18); ctx.stroke();
    ctx.fillStyle = '#c8c1aa'; ctx.beginPath();
    ctx.moveTo(24, -18); ctx.lineTo(17, -21); ctx.lineTo(17, -15); ctx.closePath(); ctx.fill();
    ctx.fillStyle = c.cloth; ctx.fillRect(-8, -24, 12, 6);
  }
}
function drawBaseVehicle(u, now) {
  const c = teamColors(u.team);
  // wheels
  for (const x of [-18, 18]) {
    ctx.fillStyle = '#2d2117'; ctx.beginPath(); ctx.arc(x, -5, 8, 0, 7); ctx.fill();
    ctx.strokeStyle = '#765333'; ctx.lineWidth = 2;
    for (let a = 0; a < 6; a++) {
      ctx.beginPath(); ctx.moveTo(x, -5);
      ctx.lineTo(x + Math.cos(a * 1.047) * 7, -5 + Math.sin(a * 1.047) * 7); ctx.stroke();
    }
    ctx.fillStyle = '#b08b55'; ctx.beginPath(); ctx.arc(x, -5, 2.4, 0, 7); ctx.fill();
  }
  // chassis
  ctx.fillStyle = '#563b23'; roundRect(ctx, -25, -15, 50, 13, 4); ctx.fill();
  ctx.fillStyle = '#85603a'; ctx.fillRect(-22, -13, 44, 3);
  ctx.fillStyle = c.cloth; ctx.fillRect(-25, -8, 50, 2);
  // wooden base cabin
  ctx.fillStyle = '#6d4a2a'; roundRect(ctx, -21, -37, 42, 23, 4); ctx.fill();
  ctx.fillStyle = c.wood; roundRect(ctx, -19, -35, 38, 17, 3); ctx.fill();
  ctx.strokeStyle = 'rgba(42,28,16,.65)'; ctx.lineWidth = 1.2;
  for (let x = -14; x <= 14; x += 7) { ctx.beginPath(); ctx.moveTo(x, -34); ctx.lineTo(x, -19); ctx.stroke(); }
  // canvas roof
  ctx.fillStyle = c.cloth; roundRect(ctx, -21, -48, 42, 15, 7); ctx.fill();
  ctx.fillStyle = c.clothD; ctx.fillRect(-21, -38, 42, 3);
  ctx.strokeStyle = c.trim; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(-18, -46); ctx.quadraticCurveTo(0, -51, 18, -46); ctx.stroke();
  // poles and pennant
  ctx.strokeStyle = '#4b321d'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(-15, -48); ctx.lineTo(-15, -58); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(15, -48); ctx.lineTo(15, -58); ctx.stroke();
  ctx.fillStyle = c.cloth;
  ctx.beginPath(); ctx.moveTo(-15, -58); ctx.lineTo(-2, -54); ctx.lineTo(-15, -51); ctx.closePath(); ctx.fill();
  ctx.fillStyle = c.metal;
  roundRect(ctx, -6, -43, 12, 7, 2); ctx.fill();
  banner(ctx, 18, -44, c.cloth, c.trim, now + u.phase, 11);
}
/* 阵亡倒地：0.9 秒内下沉并淡出，替代原来的瞬间消失 */
function drawCorpses() {
  if (!S.corpses || !S.corpses.length) return;
  for (const c of S.corpses) {
    const k = Math.min(1, (S.time - c.t0) / .9);
    const p = mapPos(c.x, c.y);
    ctx.save();
    ctx.globalAlpha = (1 - k) * .75;
    ctx.translate(p.x, p.y + k * 3);
    ctx.scale(c.facing || 1, 1);
    ctx.rotate((Math.PI / 2.4) * Math.min(1, k * 1.6));   // tips over as it falls
    const col = teamColors(c.team);
    ctx.fillStyle = col.body || col.unit || '#8a7b5f';
    ctx.beginPath();
    ctx.ellipse(0, -3, 3.2, 8, 0, 0, 7);
    ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,.35)';
    ctx.beginPath();
    ctx.ellipse(0, 1, 7, 2.6, 0, 0, 7);
    ctx.fill();
    ctx.restore();
  }
}
function drawUnit(u, now) {
  if (u.garrisoned) return;
  const p = mapPos(u.x, u.y);
  ctx.save(); ctx.translate(p.x, p.y);

  // 农民背上的金子
  if (u.type === 'peasant' && u.carrying > 0) {
    const bobG = Math.sin(now * 6 + u.phase) * .6;
    ctx.fillStyle = '#7a5a1e';
    roundRect(ctx, -7, -20 - bobG, 9, 8, 2); ctx.fill();
    ctx.fillStyle = '#e8c76e';
    roundRect(ctx, -6, -19 - bobG, 7, 5, 1.5); ctx.fill();
    ctx.fillStyle = 'rgba(255,240,190,.85)';
    ctx.fillRect(-5, -18 - bobG, 2, 1.5);
  }  ctx.scale(u.facing, 1);
  const moving = u.moving;
  const swing = moving ? Math.sin(now * 10 + u.phase) * 3.2 : Math.sin(now * 1.6 + u.phase) * 0.6;
  const bob = moving
    ? Math.abs(Math.sin(now * 10 + u.phase)) * 1.7
    : Math.sin(now * 1.6 + u.phase) * 0.35;          // idle breathing
  const c = teamColors(u.team);
  const siege = u.type === 'ram' || u.type === 'catapult' || u.type === 'scorpion';
  const baseVehicle = u.type === 'baseVehicle';
  ctx.fillStyle = 'rgba(0,0,0,.22)';
  const sw = baseVehicle ? 27 : siege ? 24 : u.type === 'knight' ? 19 : u.type === 'hero' ? 14 : 9;
  const shy = baseVehicle ? 8 : siege ? 7 : u.type === 'knight' ? 6 : u.type === 'hero' ? 4.6 : 3.4;
  ctx.beginPath(); ctx.ellipse(0, 1, sw, shy, 0, 0, 7); ctx.fill();
  const sel = S.selected.includes(u);
  const ring = u.team === PLAYER ? '214,110,90' : u.team === ALLY ? '110,180,140' : '150,140,170';
  ctx.strokeStyle = 'rgba(' + ring + ',' + (sel ? '.95' : '.4') + ')';
  ctx.lineWidth = sel ? 1.8 : .8;
  ctx.beginPath(); ctx.ellipse(0, 1, sw + (sel ? 3.5 : 2.2), shy + (sel ? 2 : 1.2), 0, 0, 7); ctx.stroke();

  if (u.militiaT > 0) {
    ctx.fillStyle = '#d9503f';
    ctx.beginPath();
    ctx.moveTo(0, -U[u.type].h - 10);
    ctx.lineTo(6, -U[u.type].h - 4);
    ctx.lineTo(0, -U[u.type].h + 2);
    ctx.closePath(); ctx.fill();
  }
  if (baseVehicle) {
    drawBaseVehicle(u, now);
  } else if (siege) {
    drawSiege(u, now, swing);
  } else if (u.type === 'hero') {
    drawHero(u, now, swing, bob);
  } else if (u.type === 'knight') {
    // horse
    ctx.strokeStyle = '#3b2b1f'; ctx.lineWidth = 2;
    for (const [x, s] of [[-10, swing], [10, -swing]]) { ctx.beginPath(); ctx.moveTo(x, -6); ctx.lineTo(x + s * .5, 0); ctx.stroke(); }
    ctx.fillStyle = '#5b4631';
    ctx.beginPath(); ctx.ellipse(0, -15, 20, 10, -.05, 0, 7); ctx.fill();
    ctx.fillStyle = c.cloth;
    ctx.beginPath(); ctx.moveTo(-17, -17); ctx.lineTo(17, -17); ctx.lineTo(11, -5); ctx.lineTo(-11, -5); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#5b4631';
    ctx.beginPath(); ctx.moveTo(15, -20); ctx.lineTo(25, -33); ctx.lineTo(30, -28); ctx.lineTo(22, -13); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.ellipse(28, -34, 9, 5, -.2, 0, 7); ctx.fill();
    ctx.fillStyle = c.metal;
    roundRect(ctx, -8, -37, 14, 16, 4); ctx.fill();
    ctx.fillStyle = c.skin || '#d1a276'; ctx.beginPath(); ctx.arc(-1, -41, 5, 0, 7); ctx.fill();
    ctx.fillStyle = c.metal; ctx.beginPath(); ctx.arc(-1, -43, 5.5, Math.PI, 0); ctx.fill();
    ctx.strokeStyle = c.trim; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(-7, -35); ctx.lineTo(7, -35); ctx.stroke();
    // lance
    ctx.strokeStyle = '#8b6b44'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(10, -24); ctx.lineTo(38, -44); ctx.stroke();
    ctx.fillStyle = c.metal;
    ctx.beginPath(); ctx.moveTo(38, -44); ctx.lineTo(31, -44); ctx.lineTo(36, -48); ctx.closePath(); ctx.fill();
  } else {
    // legs
    ctx.strokeStyle = '#3c2c1f'; ctx.lineWidth = 2.2;
    ctx.beginPath(); ctx.moveTo(-3, -9); ctx.lineTo(-3 + swing, -2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(3, -9); ctx.lineTo(3 - swing, -2); ctx.stroke();
    // body
    ctx.fillStyle = c.cloth;
    roundRect(ctx, -6, -22 - bob, 12, 15, 3); ctx.fill();
    ctx.fillStyle = c.clothD;
    ctx.fillRect(-6, -12 - bob, 12, 3);
    // arms
    ctx.strokeStyle = c.skin || '#d0a276'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(-5, -18 - bob); ctx.lineTo(-9, -12 - bob); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(5, -18 - bob); ctx.lineTo(9, -13 - bob); ctx.stroke();
    // head
    ctx.fillStyle = u.team === PLAYER ? '#d7aa7d' : '#b98f73';
    ctx.beginPath(); ctx.arc(0, -28 - bob, 5, 0, 7); ctx.fill();
    if (u.type === 'peasant') {
      ctx.fillStyle = '#b59758';
      ctx.beginPath(); ctx.ellipse(0, -32 - bob, 8, 3, 0, 0, 7); ctx.fill();
      ctx.strokeStyle = '#6d4f2d'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(6, -20 - bob); ctx.lineTo(13, -34 - bob); ctx.stroke();
      if (u.carrying > 0) {
        ctx.fillStyle = '#b18b54';
        ctx.beginPath(); ctx.ellipse(-7, -14 - bob, 4, 5, -.2, 0, 7); ctx.fill();
      }
    } else if (u.type === 'spy') {
      // 深色斗篷 + 兜帽，体型与农民接近
      ctx.fillStyle = '#2b2b36';
      ctx.beginPath();
      ctx.moveTo(-6, -6 - bob); ctx.lineTo(-7, -26 - bob); ctx.lineTo(7, -26 - bob); ctx.lineTo(6, -6 - bob);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#3a3a48';
      ctx.beginPath(); ctx.arc(0, -27 - bob, 4.2, Math.PI, 0); ctx.fill();
      ctx.fillStyle = '#191922';
      ctx.fillRect(-4.2, -27 - bob, 8.4, 3);
      ctx.fillStyle = '#c9b48d';
      ctx.beginPath(); ctx.arc(-1.6, -25.4 - bob, .8, 0, 7); ctx.arc(1.6, -25.4 - bob, .8, 0, 7); ctx.fill();
      ctx.strokeStyle = 'rgba(180,170,140,.55)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(-5, -14 - bob); ctx.lineTo(5, -14 - bob); ctx.stroke();
    } else if (u.type === 'fanatic') {
      const fuse = u.fuseT > 0;
      const blink = (Math.sin(now * (fuse ? 30 : 12)) + 1) * .5;
      // 火药桶
      ctx.fillStyle = '#4a3826';
      ctx.fillRect(-7, -16 - bob, 14, 13);
      ctx.fillStyle = '#6b5133';
      ctx.fillRect(-7, -16 - bob, 14, 4);
      ctx.strokeStyle = '#2b2016'; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(-7, -11 - bob); ctx.lineTo(7, -11 - bob); ctx.stroke();
      // 身体（瘦小）
      ctx.fillStyle = '#3a3a44';
      ctx.beginPath(); ctx.arc(0, -22 - bob, 4.6, 0, 7); ctx.fill();
      ctx.fillStyle = '#b08968';
      ctx.beginPath(); ctx.arc(0, -25 - bob, 3.2, 0, 7); ctx.fill();
      // 引线火花
      ctx.fillStyle = 'rgba(255,' + Math.round(120 + 100 * blink) + ',60,' + (0.55 + 0.45 * blink) + ')';
      ctx.beginPath(); ctx.arc(0, -30 - bob, fuse ? 3.2 : 2, 0, 7); ctx.fill();
      if (blink > .6) {
        ctx.strokeStyle = 'rgba(255,200,120,.8)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, -33 - bob); ctx.lineTo(-2, -36 - bob); ctx.moveTo(0, -33 - bob); ctx.lineTo(2, -37 - bob); ctx.stroke();
      }
    } else if (u.type === 'assassin') {
      ctx.fillStyle = '#23212c';
      ctx.beginPath(); ctx.arc(0, -29 - bob, 6.4, Math.PI, 0); ctx.fill();
      ctx.fillStyle = '#121118'; ctx.fillRect(-5.5, -29 - bob, 11, 5);
      ctx.fillStyle = '#d95645';
      ctx.beginPath(); ctx.arc(-2.2, -28 - bob, .9, 0, 7); ctx.arc(2.2, -28 - bob, .9, 0, 7); ctx.fill();
      const da = u.attackAnim > 0 ? -.9 : -.3;
      for (const s of [-1, 1]) {
        ctx.save(); ctx.translate(s * 8, -16 - bob); ctx.rotate(da * s);
        ctx.strokeStyle = '#d9d2bd'; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(9, -7); ctx.stroke();
        ctx.strokeStyle = '#6d4e37'; ctx.beginPath(); ctx.moveTo(-2, 2); ctx.lineTo(1, 0); ctx.stroke();
        ctx.restore();
      }
    } else if (u.type === 'shaman') {
      ctx.fillStyle = '#3d5545';
      ctx.beginPath(); ctx.arc(0, -30 - bob, 7, Math.PI, 0); ctx.fill();
      ctx.fillStyle = '#b9b28f'; ctx.beginPath(); ctx.arc(0, -28 - bob, 4.8, 0, 7); ctx.fill();
      ctx.fillStyle = '#29392e'; ctx.beginPath(); ctx.arc(-1.6, -28 - bob, .9, 0, 7); ctx.arc(1.6, -28 - bob, .9, 0, 7); ctx.fill();
      ctx.strokeStyle = '#73552f'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(9, -5 - bob); ctx.lineTo(12, -37 - bob); ctx.stroke();
      ctx.shadowColor = 'rgba(118,230,145,.8)'; ctx.shadowBlur = 10;
      ctx.fillStyle = '#8ce79c'; ctx.beginPath(); ctx.arc(12, -39 - bob, 4, 0, 7); ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(67,151,83,.45)'; ctx.beginPath(); ctx.arc(12, -39 - bob, 6.5, 0, 7); ctx.fill();
    } else if (u.type === 'spearman') {
      ctx.strokeStyle = '#7b5a36'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(6, -12 - bob); ctx.lineTo(18, -43 - bob); ctx.stroke();
      ctx.fillStyle = '#d9d2bd';
      ctx.beginPath(); ctx.moveTo(18, -43 - bob); ctx.lineTo(14, -38 - bob); ctx.lineTo(20, -39 - bob); ctx.closePath(); ctx.fill();
    } else if (u.type === 'crossbowman') {
      ctx.strokeStyle = '#6b4d2e'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-10, -19 - bob); ctx.lineTo(13, -19 - bob); ctx.stroke();
      ctx.strokeStyle = '#9b7b4d'; ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.arc(12, -19 - bob, 8, -1.2, 1.2); ctx.stroke();
      ctx.strokeStyle = 'rgba(225,215,188,.7)'; ctx.lineWidth = .8;
      ctx.beginPath(); ctx.moveTo(15, -26 - bob); ctx.lineTo(15, -12 - bob); ctx.stroke();
    } else if (u.type === 'halberdier') {
      ctx.fillStyle = '#c6a052';
      ctx.beginPath(); ctx.ellipse(-8, -29 - bob, 5, 4, -.2, 0, 7); ctx.fill();
      ctx.strokeStyle = '#6f5232'; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(8, -7 - bob); ctx.lineTo(19, -41 - bob); ctx.stroke();
      ctx.fillStyle = '#d7d1bd';
      ctx.beginPath(); ctx.moveTo(19, -41 - bob); ctx.lineTo(12, -35 - bob); ctx.lineTo(20, -37 - bob); ctx.lineTo(25, -31 - bob); ctx.lineTo(22, -41 - bob); ctx.closePath(); ctx.fill();
    } else if (u.type === 'priest') {
      ctx.fillStyle = '#e3d8bb';
      roundRect(ctx, -7, -23 - bob, 14, 17, 4); ctx.fill();
      ctx.fillStyle = '#c9a85a'; ctx.fillRect(-7, -12 - bob, 14, 3);
      ctx.fillStyle = '#efe6ce'; ctx.beginPath(); ctx.arc(0, -30 - bob, 6.5, Math.PI, 0); ctx.fill();
      ctx.strokeStyle = '#8a6737'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(9, -5 - bob); ctx.lineTo(12, -38 - bob); ctx.stroke();
      ctx.shadowColor = 'rgba(255,220,130,.85)'; ctx.shadowBlur = 10;
      ctx.fillStyle = '#ffe3a0'; ctx.beginPath(); ctx.arc(12, -40 - bob, 4, 0, 7); ctx.fill();
      ctx.shadowBlur = 0;
    } else if (u.type === 'archer') {
      ctx.fillStyle = '#4d6238';
      ctx.beginPath(); ctx.arc(0, -29 - bob, 6, Math.PI, 0); ctx.fill();
      ctx.strokeStyle = '#80603c'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(8, -20 - bob, 9, -1.2, 1.2); ctx.stroke();
      ctx.strokeStyle = 'rgba(225,215,188,.7)'; ctx.lineWidth = .8;
      ctx.beginPath(); ctx.moveTo(11, -27 - bob); ctx.lineTo(11, -13 - bob); ctx.stroke();
    } else {
      ctx.fillStyle = c.metal;
      ctx.beginPath(); ctx.arc(0, -29 - bob, 5.7, Math.PI, 0); ctx.fill();
      ctx.fillStyle = c.metal; ctx.fillRect(-5, -31 - bob, 10, 2);
      // shield
      ctx.fillStyle = c.clothD;
      ctx.beginPath(); ctx.ellipse(-8, -17 - bob, 5.5, 7.5, 0, 0, 7); ctx.fill();
      ctx.strokeStyle = c.trim; ctx.lineWidth = 1; ctx.stroke();
      // sword
      const ang = u.attackAnim > 0 ? -.9 : -.35;
      ctx.save(); ctx.translate(8, -18 - bob); ctx.rotate(ang);
      ctx.strokeStyle = '#d9d1bd'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(12, -8); ctx.stroke();
      ctx.strokeStyle = '#8a6a42'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-2, 1); ctx.lineTo(2, -2); ctx.stroke();
      ctx.restore();
    }
  }
  if (u.flash > 0) {
    ctx.fillStyle = `rgba(255,240,210,${u.flash * 2})`;
    ctx.beginPath(); ctx.arc(0, -20, 12, 0, 7); ctx.fill();
  }
  ctx.restore();

  if (u.hp < u.maxHp || S.selected.includes(u)) {
    const sx = p.x, sy = p.y - U[u.type].h - 10;
    const w = u.type === 'knight' || u.type === 'baseVehicle' ? 30 : 20;
    ctx.fillStyle = 'rgba(10,8,6,.82)'; ctx.fillRect(sx - w / 2, sy, w, 3);
    ctx.fillStyle = u.team === PLAYER ? '#cf634b' : u.team === ALLY ? '#5f9e7f' : '#8d87a3';
    ctx.fillRect(sx - w / 2 + 1, sy + 1, (w - 2) * clamp(u.hp / u.maxHp, 0, 1), 1.5);
  }
  if (u.team === PLAYER && u.rank > 1) {
    const bx = p.x, by = p.y - U[u.type].h - 15;
    ctx.strokeStyle = '#f2cf7d'; ctx.lineWidth = 1.4;
    for (let i = 0; i < u.rank - 1; i++) {
      ctx.beginPath();
      ctx.moveTo(bx - 4 + i * 5, by); ctx.lineTo(bx, by + 3); ctx.lineTo(bx + 4 + i * 5, by);
      ctx.stroke();
    }
  }
}
function drawBuildRadius() {
  if (!S.placing) return;
  const d = B[S.placing.type];
  const cx = S.placing.tx + d.w / 2, cy = S.placing.ty + d.d / 2;
  let near = null, nd = Infinity;
  for (const b of S.buildings) {
    if (b.team !== PLAYER || b.constructed === false || b.hp <= 0) continue;
    const dist2 = Math.hypot(b.x - cx, b.y - cy);
    if (dist2 < nd) { nd = dist2; near = b; }
  }
  if (!near) return;
  const p = mapPos(near.x, near.y);
  ctx.save();
  ctx.setLineDash([7, 7]);
  ctx.strokeStyle = S.placing.valid ? 'rgba(232,205,139,.5)' : 'rgba(220,124,99,.55)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.ellipse(p.x, p.y, BUILD_RADIUS * HW, BUILD_RADIUS * HH, 0, 0, 7);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(232,205,139,.55)';
  ctx.font = '10px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('建造范围', p.x, p.y + 4);
  ctx.restore();
}
function drawRings(now) {
  for (const u of S.selected) {
    if (u.hp <= 0) continue;
    const p = mapPos(u.x, u.y);
    ctx.strokeStyle = 'rgba(241,207,130,.9)'; ctx.lineWidth = 1.2;
    const rw = u.type === 'baseVehicle' ? 23 : 13;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.ellipse(p.x, p.y, rw, u.type === 'baseVehicle' ? 11 : 6.5, 0, 0, 7); ctx.stroke();
    ctx.setLineDash([]);
  }
  if (S.selectedBuilding) {
    const b = S.selectedBuilding;
    const p = mapPos(b.x, b.y);
    ctx.strokeStyle = 'rgba(241,207,130,.85)'; ctx.lineWidth = 1.4;
    ctx.setLineDash([6, 4]);
    const A = mapPos(b.tx, b.ty), Bp = mapPos(b.tx + b.w, b.ty), C = mapPos(b.tx + b.w, b.ty + b.d), D = mapPos(b.tx, b.ty + b.d);
    ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.lineTo(Bp.x, Bp.y); ctx.lineTo(C.x, C.y); ctx.lineTo(D.x, D.y); ctx.closePath(); ctx.stroke();
    ctx.setLineDash([]);
    if (B[b.type].attack) {
      ctx.strokeStyle = 'rgba(219,184,111,.18)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(p.x, p.y, B[b.type].attack.range * HW * 1.25, B[b.type].attack.range * HH * 1.25, 0, 0, 7); ctx.stroke();
    }
  }
  if (S.superAim && S.mouse.inside) {
    const w = screenToWorld(S.mouse.x, S.mouse.y);
    const p = mapPos(w.x, w.y);
    ctx.fillStyle = 'rgba(240,150,63,.12)';
    ctx.strokeStyle = 'rgba(255,203,112,.85)';
    ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
    ctx.beginPath(); ctx.ellipse(p.x, p.y, 4.6 * HW, 4.6 * HH, 0, 0, 7); ctx.fill(); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(255,214,128,.8)';
    ctx.beginPath(); ctx.arc(p.x, p.y, 3, 0, 7); ctx.fill();
  }
}
function drawRallyPoints() {
  for (const b of S.buildings) {
    if (!isProducer(b) || !b.rally) continue;
    const p = mapPos(b.rally.x, b.rally.y);
    const q = mapPos(b.x, b.y);
    ctx.save();
    ctx.globalAlpha = S.selectedBuilding === b ? 1 : .45;
    ctx.strokeStyle = 'rgba(240,204,128,.65)'; ctx.lineWidth = 1;
    ctx.setLineDash([5, 5]);
    ctx.beginPath(); ctx.moveTo(q.x, q.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(0,0,0,.28)';
    ctx.beginPath(); ctx.ellipse(p.x, p.y, 8, 4, 0, 0, 7); ctx.fill();
    ctx.strokeStyle = '#5a4128'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x, p.y - 27); ctx.stroke();
    ctx.fillStyle = '#c6533d'; ctx.beginPath();
    ctx.moveTo(p.x + 1, p.y - 27); ctx.lineTo(p.x + 17, p.y - 22); ctx.lineTo(p.x + 1, p.y - 17); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#f2d391'; ctx.beginPath(); ctx.arc(p.x, p.y - 28, 2, 0, 7); ctx.fill();
    ctx.restore();
  }
}
function drawSuperFx() {
  for (const f of S.superFx) {
    const k = clamp(f.t / f.dur, 0, 1);
    const p = mapPos(f.x, f.y);
    ctx.save();
    ctx.globalAlpha = 1 - k;
    const beam = ctx.createLinearGradient(0, p.y - 250, 0, p.y + 6);
    beam.addColorStop(0, 'rgba(255,226,150,0)');
    beam.addColorStop(.55, 'rgba(255,190,91,.32)');
    beam.addColorStop(1, 'rgba(255,235,179,.7)');
    ctx.fillStyle = beam; ctx.fillRect(p.x - 16, p.y - 250, 32, 256);
    ctx.strokeStyle = 'rgba(255,201,106,.9)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.ellipse(p.x, p.y, 4.6 * HW * (.2 + k * 1.2), 4.6 * HH * (.2 + k * 1.2), 0, 0, 7); ctx.stroke();
    ctx.strokeStyle = 'rgba(255,236,184,.55)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.ellipse(p.x, p.y, 4.6 * HW * (.1 + k * .7), 4.6 * HH * (.1 + k * .7), 0, 0, 7); ctx.stroke();
    ctx.restore();
  }
}
function drawProjectiles() {
  for (const p of S.projs) {
    const s = mapPos(p.sx, p.sy), e = mapPos(p.tx, p.ty);
    const t = clamp(p.t, 0, 1);
    const x = lerp(s.x, e.x, t), y = lerp(s.y, e.y, t) - Math.sin(Math.PI * t) * p.arc - p.sz * (1 - t);
    const t2 = clamp(t - .04, 0, 1);
    const x2 = lerp(s.x, e.x, t2), y2 = lerp(s.y, e.y, t2) - Math.sin(Math.PI * t2) * p.arc - p.sz * (1 - t2);
    const ang = Math.atan2(y - y2, x - x2);
    if (p.boulder) {
      ctx.save(); ctx.translate(x, y);
      ctx.fillStyle = 'rgba(0,0,0,.18)';
      ctx.beginPath(); ctx.ellipse(0, p.sz * .85 + 8, 7, 3, 0, 0, 7); ctx.fill();
      ctx.fillStyle = '#6d6250'; ctx.strokeStyle = '#463d31'; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(0, 0, 5.5, 0, 7); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#8b7d65'; ctx.beginPath(); ctx.arc(-1.5, -1.5, 2, 0, 7); ctx.fill();
      ctx.restore();
      continue;
    }
    if (p.magic) {
      const holy = p.holy;
      ctx.save(); ctx.translate(x, y);
      ctx.shadowColor = holy ? 'rgba(255,224,140,.9)' : 'rgba(125,235,154,.85)'; ctx.shadowBlur = 10;
      ctx.fillStyle = holy ? '#ffe7a6' : '#9bea9f'; ctx.beginPath(); ctx.arc(0, 0, 3.2, 0, 7); ctx.fill();
      ctx.fillStyle = holy ? 'rgba(219,172,75,.5)' : 'rgba(63,155,83,.55)'; ctx.beginPath(); ctx.arc(0, 0, 5.5, 0, 7); ctx.fill();
      ctx.restore();
      continue;
    }
    ctx.save(); ctx.translate(x, y); ctx.rotate(ang);
    ctx.strokeStyle = '#d9c79e'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(-7, 0); ctx.lineTo(5, 0); ctx.stroke();
    ctx.fillStyle = '#efe1bf'; ctx.beginPath(); ctx.moveTo(5, 0); ctx.lineTo(1, -2); ctx.lineTo(1, 2); ctx.closePath(); ctx.fill();
    ctx.restore();
  }
}
function drawParticles() {
  for (const p of S.particles) {
    const a = clamp(p.life / p.max, 0, 1);
    if (p.type === 'smoke') {
      ctx.fillStyle = p.color.replace(/[\d.]+\)$/, `${.24 * a})`);
      ctx.beginPath(); ctx.arc(p.x, p.y - p.z, p.size, 0, 7); ctx.fill();
    } else if (p.type === 'fire') {
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y - p.z, p.size * (.5 + a * .5), 0, 7); ctx.fill();
      ctx.globalAlpha = 1;
    } else {
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y - p.z, p.size, 0, 7); ctx.fill();
      ctx.globalAlpha = 1;
    }
  }
  for (const f of S.floats) {
    const a = clamp(f.life / 1.25, 0, 1);
    ctx.globalAlpha = a;
    ctx.fillStyle = f.color;
    ctx.font = '600 11px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(f.text, f.x, f.y - 16);
    ctx.globalAlpha = 1;
  }
}
function visionRadiusOf(o) {
  return o.kind === 'building' ? (VISION_B[o.type] || 8) : (VISION_U[o.type] || 6.5);
}
/* Fog is shared across the friendly team: every player *and ally* unit/building
   contributes vision, so an ally's scouting lights the player's map and vice versa. */
function playerVisionSources() {
  const out = [];
  for (const u of S.units) {
    if (u.team !== ENEMY && u.hp > 0 && !u.garrisoned) out.push(u);
  }
  for (const b of S.buildings) {
    if (b.team === ENEMY || b.hp <= 0) continue;
    if (b.tech && b.techType === 'watchTower') { out.push({ x: b.x, y: b.y, vision: 14, team: b.team }); continue; }
    out.push(b);
  }
  return out;
}
function isVisibleToPlayer(x, y) {
  if (S.revealAll) return true;   // ?reveal=1 debug hook (automation / spectating)
  if (S.radar) return true;
  for (const s of playerVisionSources()) {
    const r = visionRadiusOf(s);
    if (Math.hypot(x - s.x, y - s.y) <= r) return true;
  }
  return false;
}
function drawFog() {
  if (S.mode === 'menu' || !S.mapCanvas) return;
  const fw = Math.max(1, Math.floor(VW * DPR)), fh = Math.max(1, Math.floor(VH * DPR));
  if (fogCanvas.width !== fw || fogCanvas.height !== fh) {
    fogCanvas.width = fw; fogCanvas.height = fh;
  }
  fogCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
  fogCtx.globalCompositeOperation = 'source-over';
  fogCtx.clearRect(0, 0, VW, VH);
  if (S.radar) return;
  fogCtx.fillStyle = 'rgba(4,6,9,.94)';
  fogCtx.fillRect(0, 0, VW, VH);
  fogCtx.globalCompositeOperation = 'destination-out';
  for (const s of playerVisionSources()) {
    const p = worldToScreen(s.x, s.y);
    const r = visionRadiusOf(s) * 32 * S.cam.z;
    if (p.x < -r || p.x > VW + r || p.y < -r || p.y > VH + r) continue;
    const g = fogCtx.createRadialGradient(p.x, p.y, r * .22, p.x, p.y, r);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(.68, 'rgba(0,0,0,.98)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    fogCtx.fillStyle = g;
    fogCtx.beginPath(); fogCtx.arc(p.x, p.y, r, 0, 7); fogCtx.fill();
  }
  fogCtx.globalCompositeOperation = 'source-over';
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.drawImage(fogCanvas, 0, 0, VW, VH);
}
function render(now) {
  if (!S.mapCanvas) return;
  const t = now / 1000;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, VW, VH);
  ctx.fillStyle = '#0a0c08'; ctx.fillRect(0, 0, VW, VH);
  const _shx = S.shake > 0 ? (Math.random() * 2 - 1) * S.shake : 0;
  const _shy = S.shake > 0 ? (Math.random() * 2 - 1) * S.shake : 0;
  ctx.setTransform(DPR * S.cam.z, 0, 0, DPR * S.cam.z, DPR * (S.cam.x + _shx), DPR * (S.cam.y + _shy));
  // 只绘制视口覆盖的地面区域，避免每帧缩放整张地图
  const wx1 = clamp((-S.cam.x) / S.cam.z - 4, 0, MAP_PX_W);
  const wy1 = clamp((-S.cam.y) / S.cam.z - 4, 0, MAP_PX_H);
  const wx2 = clamp((VW - S.cam.x) / S.cam.z + 4, 0, MAP_PX_W);
  const wy2 = clamp((VH - S.cam.y) / S.cam.z + 4, 0, MAP_PX_H);
  if (wx2 > wx1 && wy2 > wy1) {
    ctx.drawImage(S.mapCanvas, wx1, wy1, wx2 - wx1, wy2 - wy1, wx1, wy1, wx2 - wx1, wy2 - wy1);
  }

  // ambient light patches
  const gp = mapPos(24, 24);
  const grd = ctx.createRadialGradient(gp.x, gp.y, 30, gp.x, gp.y, 650);
  grd.addColorStop(0, 'rgba(248,220,150,.07)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grd; ctx.fillRect(gp.x - 700, gp.y - 700, 1400, 1400);

  drawRings(t);

  const list = [];
  for (const tr of S.trees) list.push({ sort: tr.y, draw: () => drawTree(tr, t), x: tr.x, y: tr.y });
  for (const pr of S.props) list.push({ sort: pr.y, draw: () => drawProp(pr, t), x: pr.x, y: pr.y });
  for (const g of S.goldNodes) list.push({ sort: g.y, draw: () => drawGold(g, t), x: g.x, y: g.y });
  for (const c of S.crates) list.push({ sort: c.y, draw: () => drawCrate(c, t), x: c.x, y: c.y });
  for (const b of S.buildings) {
    if (b.team === ENEMY && !isVisibleToPlayer(b.x, b.y)) continue;
    list.push({ sort: b.ty + b.d, draw: () => drawBuilding(b, t), x: b.x, y: b.y });
  }
  for (const u of S.units) {
    if (u.garrisoned) continue;
    if (u.team === ENEMY && !isVisibleToPlayer(u.x, u.y)) continue;
    list.push({ sort: u.y + .25, draw: () => drawUnit(u, t), x: u.x, y: u.y });
  }
  list.sort((a, b) => a.sort - b.sort);
  for (const o of list) {
    const p = worldToScreen(o.x, o.y);
    if (p.x < -240 || p.x > VW + 240 || p.y < -260 || p.y > VH + 280) continue;
    o.draw();
  }

  // building placement ghost
  if (S.placing) {
    drawBuildRadius();
    const d = B[S.placing.type];
    const fake = { type: S.placing.type, team: PLAYER, x: S.placing.tx + d.w / 2, y: S.placing.ty + d.d / 2, phase: 0, hp: 1, maxHp: 1 };
    drawBuilding(fake, t, true);
  }

  drawRallyPoints();
  drawSuperFx();
  drawProjectiles();
  drawParticles();
  drawTerrainFx();
  drawCorpses();
  drawHelpMark();
  drawFog();
  // 第一章：暗红天空 + 火光边缘（画面越暗，火星越亮）
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  if (S.warDark > .02) {
    const a = S.warDark;
    const g2 = ctx.createRadialGradient(VW * .5, VH * .42, Math.min(VW, VH) * .18,
      VW * .5, VH * .42, Math.max(VW, VH) * .78);
    g2.addColorStop(0, 'rgba(120, 24, 10, 0)');
    g2.addColorStop(.62, `rgba(96, 18, 8, ${.10 * a})`);
    g2.addColorStop(1, `rgba(46, 6, 3, ${.30 * a})`);
    ctx.fillStyle = g2; ctx.fillRect(0, 0, VW, VH);
  }
  // selection rectangle
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  if (S.drag && S.drag.active) {
    const r = canvas.getBoundingClientRect();
    const bx = S.drag.touch ? S.drag.sx - r.left : S.drag.sx;
    const by = S.drag.touch ? S.drag.sy - r.top : S.drag.sy;
    const x = Math.min(bx, S.mouse.x), y = Math.min(by, S.mouse.y);
    const w = Math.abs(S.mouse.x - bx), h = Math.abs(S.mouse.y - by);
    if (S.drag.touch) {
      // 触屏：绿色选框，中间十字手把更好看
      ctx.fillStyle = 'rgba(120,230,150,.10)'; ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(140,240,170,.9)'; ctx.lineWidth = 1.4;
      ctx.strokeRect(x + .5, y + .5, w, h);
      ctx.fillStyle = 'rgba(160,255,190,.75)';
      for (const [cx, cy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
        ctx.fillRect(cx - 2, cy - 2, 4, 4);
      }
    } else {
      ctx.fillStyle = 'rgba(223,193,123,.08)'; ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(231,203,139,.7)'; ctx.lineWidth = 1; ctx.strokeRect(x + .5, y + .5, w, h);
    }
  }
}

/* ---- 求援标记（v1.5.2）---- */
const HELP = { life: 25, minIdle: 3, squad: 4, cooldown: 12 };
function requestSupport() {
  if (S.mode !== 'playing') return;
  if (!S.aiAlly) { toast('本局没有盟友，无法请求支援', 'warn', 'shield'); return; }
  if (S.helpMark && S.time - S.helpMark.t < HELP.cooldown) {
    toast('求援信号刚发出，稍等片刻', 'warn', 'shield');
    return;
  }
  const w = S.mouse.inside ? screenToWorld(S.mouse.x, S.mouse.y) : viewCenterWorld();
  S.helpMark = { x: clamp(w.x, 0, MAP - 1), y: clamp(w.y, 0, MAP - 1), t: S.time, done: false };
  floatText(S.helpMark.x, S.helpMark.y - 1, '求援信号', '#9de0bd');
  toast('已发出求援信号：盟友若有余力会赶来', '', 'shield');
  Sound.play('horn');
}
function viewCenterWorld() {
  const c = viewCenter();
  return screenToWorld(c.x, c.y);
}
/* 地形动态反馈：沼泽气泡、灰烬余烬、王座光环。只画视野内的格子。 */
function drawTerrainFx() {
  if (!S.terrainList || !S.terrainList.length) return;
  const t = S.time;
  for (const [tx, ty, type] of S.terrainList) {
    if (type !== 'marsh' && type !== 'ash' && type !== 'throne') continue;
    const p = worldToScreen(tx + .5, ty + .5);
    if (p.x < -80 || p.x > VW + 80 || p.y < -80 || p.y > VH + 80) continue;
    const seed = hash(tx, ty);
    if (type === 'marsh') {
      const ph = (t * .55 + seed * 7) % 1;
      ctx.globalAlpha = (1 - ph) * .45;
      ctx.fillStyle = 'rgba(186,214,160,.85)';
      ctx.beginPath();
      ctx.ellipse(p.x + Math.sin(ph * 5 + seed * 9) * 7, p.y + HH * .55 - ph * 9,
        2 + ph * 3, 1 + ph * 1.6, 0, 0, 7);
      ctx.fill();
      ctx.globalAlpha = 1;
    } else if (type === 'ash') {
      const ph = (t * .8 + seed * 5) % 1;
      ctx.globalAlpha = (1 - ph) * .6;
      ctx.fillStyle = ph < .5 ? 'rgba(226,96,52,.9)' : 'rgba(240,180,90,.8)';
      ctx.beginPath();
      ctx.arc(p.x + Math.sin(seed * 21 + ph * 4) * 10, p.y + HH * .5 - ph * 18, 1.2 + (1 - ph), 0, 7);
      ctx.fill();
      ctx.globalAlpha = 1;
    } else {
      const pulse = .5 + .5 * Math.sin(t * 2.2 + seed * 3);
      ctx.strokeStyle = 'rgba(246,222,150,' + (.25 + .4 * pulse).toFixed(3) + ')';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.ellipse(p.x, p.y + HH * .5, HW * (.55 + .12 * pulse), HH * (.55 + .12 * pulse), 0, 0, 7);
      ctx.stroke();
    }
  }
}
function drawHelpMark() {
  const m = S.helpMark;
  if (!m || S.time - m.t > HELP.life) return;
  const p = worldToScreen(m.x, m.y);
  const age = S.time - m.t;
  const pulse = .5 + .5 * Math.sin(age * 6);
  ctx.save();
  ctx.globalAlpha = Math.max(0, 1 - age / HELP.life) * (.55 + .35 * pulse);
  ctx.strokeStyle = m.done ? 'rgba(157,224,189,.9)' : 'rgba(157,224,189,.65)';
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(p.x, p.y, 14 + pulse * 6, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = 'rgba(157,224,189,.9)';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('求援', p.x, p.y - 22);
  ctx.restore();
}

/* ------------- UI ------------- */
/* ===== 9. UI & INPUT ===== */
const els = {
  gold: $('#gold-value'), pop: $('#pop-value'), army: $('#army-value'),
  faith: $('#faith-value'), faithChip: $('#faith-chip'),
  wave: $('#wave-timer'), waveChip: $('#wave-chip'),
  tabs: $('#command-tabs'), grid: $('#command-grid'), queue: $('#command-queue'),
  selEmpty: $('#selection-empty'), selContent: $('#selection-content'),
  tip: $('#tooltip'), cursorTip: $('#cursor-tip'),
  superBtn: $('#btn-super'), superCd: $('#super-cd'),
  toasts: $('#toasts'), banner: $('#wave-banner'), bannerTitle: $('#wave-banner-title')
};
function icon(id) { return `<svg><use href="#i-${id}"></use></svg>`; }

/* ===== v2.3.0 竖屏：底部指令抽屉 / 小地图折叠 ===== */
function drawerEl() { return document.getElementById('sidebar'); }
function drawerIsOpen() { const sb = drawerEl(); return !!(sb && sb.classList.contains('drawer-open')); }
function setDrawer(open) {
  const sb = drawerEl();
  if (!sb) return;
  sb.classList.toggle('drawer-open', !!open);
  const btn = document.getElementById('drawer-close');
  if (btn) btn.textContent = open ? '收起' : '展开';
}
function minimapEl() { return document.querySelector('.minimap-panel'); }
function minimapIsOpen() { const mp = minimapEl(); return !!(mp && mp.classList.contains('mini-open')); }
function setMiniMap(open) {
  const mp = minimapEl();
  if (!mp) return;
  mp.classList.toggle('mini-open', !!open);
}
function collapseTouchPanels() { setDrawer(false); setMiniMap(false); hideCardHint(); }
function syncBoxBarWithSelection() {
  if (!TOUCH_UI) return;
  if (!S.selected.length) { S.touchCmd = null; hideBoxBar(); }
}

/* 整条指令栏收起成一颗小悬浮球：把视野完全让出来 */
function tabsFolded() { return document.body.classList.contains('tabs-collapsed'); }
function setTabsFolded(fold, save = true) {
  const on = !!fold;
  document.body.classList.toggle('tabs-collapsed', on);
  const sb = drawerEl();
  if (sb) sb.classList.toggle('tabs-folded', on);
  const ball = document.getElementById('drawer-ball');
  if (ball) ball.hidden = !on;
  if (on) { setDrawer(false); setMiniMap(false); hideCardHint(); }
  if (save) { try { localStorage.setItem('ic.tabsFolded', on ? '1' : '0'); } catch (_) {} }
  Sound.play('ui');
}

/* 基地车选中时，底部弹出一个显眼的「展开基地」大按钮 */
function selectedBaseVehicle() {
  return (S.selected || []).find(u => u && u.type === 'baseVehicle' && u.hp > 0 && !u.garrisoned) || null;
}
function updateDeployFab() {
  const fab = document.getElementById('deploy-fab');
  if (!fab) return;
  const bv = S.mode === 'playing' && !S.paused && !S.placing && !S.superAim ? selectedBaseVehicle() : null;
  const show = !!(bv && TOUCH_UI);
  if (fab.hidden === !show) return;      // 无变化不碰 DOM
  fab.hidden = !show;
  document.body.classList.toggle('deploy-open', show);
}

function renderTabs() {
  $$('#command-tabs .tab').forEach(tab => tab.classList.toggle('active', tab.dataset.tab === S.tab));
}
function cardDef(key) {
  if (key === 'super_entry') {
    const sup = selectedSuper() || SUPERS[factionOf().super] || SUPERS.fire;
    return { type: 'super', def: { name: sup.name, icon: sup.icon, cost: 0 }, key };
  }
  if (B[key]) return { type: 'building', def: B[key], key };
  if (TECH[key]) return { type: 'tech', def: TECH[key], key };
  return { type: 'unit', def: U[key], key };
}
const SUPER_BUILDINGS = new Set(['sunAltar', 'stormSpire', 'plagueWell']);
function isSuperKey(key) {
  return (TECH[key] && TECH[key].isSuper) || SUPER_BUILDINGS.has(key);
}
function renderCards() {
  const all = TABS[S.tab];
  const keys = all.filter(k => {
    if (k === 'super_entry') return !!S.supersEnabled;
    if (isSuperKey(k)) {
      if (!S.supersEnabled) return false;
      // 超武【建筑】卡必须保留，否则玩家永远造不出 T3 超武建筑（图标也就永远不出现）；
      // 只有旧的超武【科技】卡不再作为入口。
      if (SUPER_BUILDINGS.has(k)) return factionSuperMatch(k);
      return false;
    }
    if (k === 'fanatic' && S.faction !== 'raven') return false;
    return TECH[k] ? true : isUnlocked(k);
  });
  if (!keys.length) {
    const next = currentLevel().rewardName;
    els.grid.innerHTML = `<div class="cmd-locked"><b>工事尚未解锁</b><span>${next ? `通关本章解锁：${next}` : '继续推进战役'}</span></div>`;
    updateCards();
    return;
  }
  els.grid.innerHTML = keys.map((key, i) => {
    const c = cardDef(key);
    const def = c.def;
    const cost = def.cost;
    const hi = all.indexOf(key);
    const fw = (c.type === 'building' && (def.faithCost || 0) > 0 && S.faith) ? (S.faith.prod / Math.max(1, S.faith.cost + def.faithCost) < 1) : false;
    const fwTitle = fw ? ` title="将导致民心不足：消耗 ${S.faith.cost} → ${S.faith.cost + def.faithCost}，产出 ${S.faith.prod}"` : '';
    return `<button class="cmd-card${fw ? ' warn-faith' : ''}" data-key="${key}" data-index="${i}"${fwTitle}>
      <span class="hotkey">${HOTKEYS[hi] || ''}</span>
      ${c.type === 'tech' ? `<span class="cmd-tier">${def.tier}</span>` : (c.type === 'building' ? `<span class="cmd-tier">T${buildingTier(key)}</span>` : '')}
      <svg class="cmd-icon"><use href="#i-${def.icon || key}"></use></svg>
      <span class="cmd-name">${def.name}</span>
      ${c.type === 'super' ? `<span class="cmd-cost">${S.superKey ? (S.superCd > 0 ? Math.ceil(S.superCd) + 's' : '就绪') : '未装备'}</span>` : `<span class="cmd-cost cost-gold"><i></i>${cost}</span>`}
      ${c.type === 'unit' && def.pop > 0 ? `<span class="queue-badge" style="display:none">${def.pop}</span>` : ''}
    </button>`;
  }).join('');
  els.grid.style.gridTemplateColumns = `repeat(${Math.min(4, keys.length)}, 1fr)`;
  $$('.cmd-card', els.grid).forEach(btn => {
    const key = btn.dataset.key;
    btn.addEventListener('click', (e) => onCard(key, e));
    btn.addEventListener('contextmenu', (e) => {
      if (B[key]) { e.preventDefault(); cancelBuild(key); }
      else if (U[key]) { e.preventDefault(); cancelTrain(key); }
    });
    btn.addEventListener('pointerdown', () => showCardHint(key));
    btn.addEventListener('mouseenter', () => showTooltip(key, btn));
    btn.addEventListener('mouseleave', hideTooltip);
  });
  updateCards();
}
function updateCards() {
  if (!els.grid) return;
  $$('.cmd-card', els.grid).forEach(btn => {
    const key = btn.dataset.key;
    let unavailable = false;
    if (TECH[key]) {
      const t = TECH[key];
      const noTechBuilding = !techBuildingReady(t);
      const otherSuper = t.isSuper && S.superKey && S.superKey !== t.superKey;
      unavailable = !!S.tech[key] || S.gold < t.cost || !!(t.req && !S.tech[t.req]) || noTechBuilding || otherSuper;
      btn.classList.toggle('researched', !!S.tech[key]);
    } else if (B[key]) {
      const q = S.buildQ;
      const isReady = !!(q && q.cur && q.cur.ready && q.cur.type === key);
      unavailable = !isReady && (S.gold < B[key].cost || !buildingTierUnlocked(key));
      btn.classList.toggle('ready', isReady);
      btn.classList.toggle('active', !!(S.placing && S.placing.type === key));
    } else {
      if (key === 'super_entry') return;               // 超武入口由 armSuper() 处理，没有产线
      if (!U[key]) { btn.classList.add('unavailable'); return; }
      const pro = producerFor(key);
      unavailable = !pro || S.gold < U[key].cost || popUsed() + U[key].pop > popCap();
      if (U[key].req && !playerHasBuilding(U[key].req)) unavailable = true;
      if (U[key].hero && (heroAlive() || heroInProduction())) unavailable = true;
    }
    btn.classList.toggle('unavailable', unavailable && !btn.classList.contains('active'));
  });
}
function showTooltip(key, btn) {
  if (!els.tip) return;
  // 触屏没有真正的悬停：点按会被合成为 mouseenter，弹出来只会糊住战场
  if (TOUCH_UI) return;
  const c = cardDef(key), def = c.def;
  const hotkey = HOTKEYS[TABS[S.tab].indexOf(key)];
  if (c.type === 'tech') {
    const req = def.req && !S.tech[def.req] ? `需要先研究：${TECH[def.req].name}` : '';
    const buildKey = techBuildingKey(def);
    const buildReq = buildKey && !playerHasBuilding(buildKey)
      ? `需要先建造${def.isSuper ? ' T3 ' : ' '}「${B[buildKey].name}」`
      : '';
    const superReq = def.isSuper && S.superKey && S.superKey !== def.superKey ? '已选择其他超级武器' : '';
    els.tip.innerHTML = `<h4>${def.tier} · ${def.name}</h4>
      <div class="tt-sub">${def.isSuper ? '超级武器 · 选择后本局固定' : '科技研究 · 永久生效'}</div>
      <p>${def.desc}</p>
      <div class="tt-cost"><span class="${S.gold < def.cost ? 'lack' : ''}">◈ ${def.cost} 金币</span></div>
      ${req ? `<div class="tt-warn">● ${req}</div>` : ''}
      ${buildReq ? `<div class="tt-warn">● ${buildReq}</div>` : ''}
      ${superReq ? `<div class="tt-warn">● ${superReq}</div>` : ''}
      <div class="tt-hotkey">快捷键 ${hotkey}</div>`;
    els.tip.hidden = false;
    const r = btn.getBoundingClientRect();
    let left = r.left - 250, top = r.top - 20;
    if (left < 10) left = r.right + 12;
    top = clamp(top, 84, VH - 220);
    els.tip.style.left = left + 'px'; els.tip.style.top = top + 'px';
    return;
  }
  const cost = def.cost;
  const req = c.type === 'unit' && !producerFor(key) ? `需要${B[U[key].producer].name}` : '';
  const heroReq = c.type === 'unit' && U[key].req && !playerHasBuilding(U[key].req) ? `需要先建成「${B[U[key].req].name}」（T3）` : '';
  const buildHint = c.type === 'building' ? '点击加入建造队列，完成后点击卡片放置' : '';
  const tierReq = c.type === 'building' && !buildingTierUnlocked(key)
    ? `需要先建造 T${buildingTier(key) - 1}「${B[tierRequirement(key)].name}」` : '';
  const tierLabel = c.type === 'building' ? `T${buildingTier(key)} 建筑` : def.role;
  els.tip.innerHTML = `<h4>${def.name}</h4>
    <div class="tt-sub">${tierLabel} · ${c.type === 'building' ? `占地 ${def.w}×${def.d}` : def.pop ? `人口 ${def.pop}` : '不占人口'}</div>
    <p>${def.desc}</p>
    <div class="tt-cost"><span class="${S.gold < cost ? 'lack' : ''}">◈ ${cost} 金币</span>${c.type === 'unit' ? `<span>训练 ${def.time}s</span>` : ''}</div>
    ${req ? `<div class="tt-warn">● ${req}</div>` : ''}
    ${tierReq ? `<div class="tt-warn">● ${tierReq}</div>` : ''}
    ${heroReq ? `<div class="tt-warn">● ${heroReq}</div>` : ''}
    ${buildHint ? `<div class="tt-sub" style="margin-top:6px">${buildHint}</div>` : ''}
    <div class="tt-hotkey">快捷键 ${hotkey}</div>`;
  els.tip.hidden = false;
  const r = btn.getBoundingClientRect();
  let left = r.left - 250, top = r.top - 20;
  if (left < 10) left = r.right + 12;
  top = clamp(top, 84, VH - 220);
  els.tip.style.left = left + 'px'; els.tip.style.top = top + 'px';
}
function hideTooltip() { if (els.tip) els.tip.hidden = true; }

/* ===== 右键环形指令盘 ===== */
const WHEEL_CMDS = [
  { k: 'move', label: '移动', icon: 'sword' },
  { k: 'attack', label: '攻击移动', icon: 'i-sword' },
  { k: 'stop', label: '停止', icon: 'i-shield' },
  { k: 'patrol', label: '巡逻', icon: 'i-flag' }
];
function openWheelSoon() {
  clearTimeout(S.wheelTimer);
  S.wheelTimer = setTimeout(() => {
    if (!S.rmb || !S.selected.length) return;
    showWheel(S.rmb.cx, S.rmb.cy);
  }, 300);
}
function showWheel(cx, cy) {
  const el = document.getElementById('cmd-wheel');
  if (!el) return;
  el.hidden = false;
  el.style.left = cx + 'px';
  el.style.top = cy + 'px';
  S.wheelOpen = true;
  S.wheelPick = -1;
  S.wheelCenter = { x: cx, y: cy };
  Sound.play('ui');
  buzz(18);
}
function hideWheel() {
  clearTimeout(S.wheelTimer);
  const el = document.getElementById('cmd-wheel');
  if (el) el.hidden = true;
  S.wheelOpen = false;
  S.rmb = null;
}
function wheelPickAt(cx, cy) {
  const c = S.wheelCenter;
  if (!c) return -1;
  const dx = cx - c.x, dy = cy - c.y;
  if (Math.hypot(dx, dy) < 16) return -1;
  const a = Math.atan2(dy, dx);                 // -PI..PI，0 = 右
  const idx = ((Math.round((a + Math.PI / 2) / (Math.PI / 2)) + 4) % 4);  // 上=0, 右=1, 下=2, 左=3
  return idx;
}
function runWheelCommand(kind, worldPt) {
  const sel = S.selected.filter(u => u.hp > 0);
  if (!sel.length) return;
  if (kind === 'stop') { stopSelected(); return; }
  const n = sel.length;
  sel.forEach((u, i) => {
    const { ox, oy } = formationOffset(i);
    const tx = clamp(worldPt.x + ox, .4, MAP - .4), ty = clamp(worldPt.y + oy, .4, MAP - .4);
    if (kind === 'move') { u.order = { type: 'move', x: tx, y: ty }; u.target = null; u.gather = null; }
    else if (kind === 'patrol') {
      u.order = { type: 'patrol', x: tx, y: ty };
      u.patrol = { ax: u.x, ay: u.y, bx: tx, by: ty };
      u.target = null;
    } else { u.order = { type: 'attackMove', x: tx, y: ty }; u.target = null; }
  });
  floatText(worldPt.x, worldPt.y, kind === 'move' ? '移动' : kind === 'patrol' ? '巡逻' : '攻击移动', '#e3b27a');
  Voice.play('move', sel[0]);
  Sound.play('ui');
}

/* 轻微震动（移动端；不支持就静默） */
function buzz(ms = 50) {
  try {
    if (!navigator.vibrate) return;
    // 没有用户手势时调用会被浏览器拒绝并打 console.error，先自查
    if (!navigator.userActivation || !navigator.userActivation.hasBeenActive) return;
    navigator.vibrate(ms);
  } catch (_) {}
}

/* 右上角击杀播报 */
const KILL_FEED_MAX = 5;
function pushKillFeed(attacker, victimType) {
  const box = document.getElementById('kill-feed');
  if (!box) return;
  const name = (U[victimType] && (U[victimType].enemyName || U[victimType].name)) || '敌军';
  const row = document.createElement('div');
  row.className = 'kf-row';
  row.innerHTML = `<b>赤蔷薇</b><span>${attacker}</span><i>击杀了</i><em>${name}</em>`;
  box.appendChild(row);
  Sound.play('report');
  while (box.children.length > KILL_FEED_MAX) box.removeChild(box.firstChild);
  setTimeout(() => row.classList.add('out'), 3600);
  setTimeout(() => row.remove(), 4200);
}

/* 触屏：把卡牌介绍压成抽屉里的一行，900ms 自动消失，点别处立刻消失 */
let cardHintTimer = null;
function hideCardHint() {
  clearTimeout(cardHintTimer);
  cardHintTimer = null;
  const el = document.getElementById('card-hint');
  if (el) el.hidden = true;
}
function showCardHint(key) {
  if (!TOUCH_UI) return;
  const el = document.getElementById('card-hint');
  if (!el || !key) return;
  let text = '';
  try {
    const c = cardDef(key);
    const d = c.def || {};
    const bits = [];
    if (d.name) bits.push(d.name);
    if (c.type === 'tech') bits.push('研究 ' + (d.cost || 0) + ' 金');
    else if (c.type === 'super') bits.push('点击进入瞄准');
    else bits.push((d.cost || 0) + ' 金');
    if (d.faithCost) bits.push('民心 -' + d.faithCost);
    const short = String(d.desc || '').replace(/\s+/g, ' ');
    if (short) bits.push(short);
    text = bits.join(' · ');
  } catch (_) {
    text = '';
  }
  if (!text) { hideCardHint(); return; }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(cardHintTimer);
  cardHintTimer = setTimeout(hideCardHint, 900);
}
function onCard(key, ev) {
  if (S.mode !== 'playing' || S.paused) return;
  if (S.run === 'campaign' && !isUnlocked(key)) { blockIfLocked(key, B[key] || U[key]); return; }
  if (performance.now() - (S.startedAt || 0) < 350) return;   // 开局幽灵 click
  if (key === 'super_entry') { armSuper(); return; }
  if (TECH[key]) { researchTech(key); return; }
  if (!isUnlocked(key)) { toast('该军备尚未解锁，通关章节后获得', 'warn', 'scroll'); Sound.play('ui'); return; }
  if (B[key]) queueBuilding(key);
  else tryTrain(key, ev && ev.shiftKey ? 5 : 1);
}
function researchTech(key) {
  if (S.mode !== 'playing' || S.paused) return;
  const t = TECH[key];
if (t && t.isSuper && !factionSuperMatch(key)) {
    toast(`本阵营没有该超级武器（${factionOf().name} 专属：${SUPERS[factionOf().super].name}）`, 'warn', 'scroll');
    Sound.play('ui');
    return;
  }
  if (!t || S.tech[key]) { toast('该科技已完成', '', 'scroll'); return; }
  const buildKey = techBuildingKey(t);
  if (buildKey && !playerHasBuilding(buildKey)) {
    toast(`需要先建造${t.isSuper ? ' T3 ' : ' '}「${B[buildKey].name}」才能${t.isSuper ? '选择该超级武器' : '研究该科技'}`, 'warn', 'castle');
    Sound.play('ui'); return;
  }
  if (t.isSuper) {
    if (S.superKey && S.superKey !== t.superKey) {
      toast('本局已经选择另一种超级武器；超武只能选择一种', 'warn', 'scroll');
      Sound.play('ui'); return;
    }
  }
  if (t.req && !S.tech[t.req]) {
    toast(`需要先研究「${TECH[t.req].name}」`, 'warn', 'scroll'); Sound.play('ui'); return;
  }
  if (S.gold < t.cost) { toast('金币不足', 'warn', 'coin'); Sound.play('ui'); return; }
  S.gold -= t.cost;
  goldFeedback(-t.cost);
  S.tech[key] = true;
  if (t.isSuper) {
    S.superKey = t.superKey;
    S.superCd = 0;
    updateSuperUI();
    toast(`超级武器已选定 · ${t.name}：点击右下角面板释放`, 'warn', t.icon);
  }
  if (key === 'plate') scalePlayerHp(1.2);
  if (key === 'royal') scalePlayerHp(1.2, u => u.type === 'knight' || u.type === 'hero');
  toast(`科技完成 · ${t.name}`, '', 'scroll');
  Sound.play('horn');
  updateHud(true); renderCards(); updateSelectionPanel(true);
}
function armMini() {
  if (S.mode !== 'playing' || S.paused) return;
  if (!playerHasBuilding('drumTower')) { toast('需要先建造战鼓台（T2）', 'warn', 'flag'); Sound.play('ui'); return; }
  if (S.miniCd > 0) { toast(`战鼓冷却中：${Math.ceil(S.miniCd)} 秒`, 'warn', 'flag'); Sound.play('ui'); return; }
  S.placing = null; S.superAim = false;
  S.miniAim = !S.miniAim;
  canvas.style.cursor = S.miniAim ? 'crosshair' : 'default';
  updateSuperUI();
  toast(S.miniAim ? '战鼓号令：左键选择范围（右键取消）' : '已取消战鼓号令', '', 'flag');
}
function applyMiniAt(x, y) {
  const radius = B.drumTower.miniRadius;
  let allies = 0, enemies = 0;
  for (const u of S.units) {
    if (u.hp <= 0 || u.garrisoned) continue;
    if (Math.hypot(u.x - x, u.y - y) > radius) continue;
    if (u.team === PLAYER) {
      u.buffT = 12; u.buffSpd = 1.3; u.buffDmg = 1.2; allies++;
      particle(u.x, u.y, { vx: rnd(-3, 3), vy: -12, z: 18, vz: 12, g: -2, life: .7, size: 2.2, color: '#ffd77a', type: 'spark' });
    } else if (u.team === ENEMY) {
      u.buffT = 12; u.buffSpd = .7; u.buffDmg = .8; enemies++;
      particle(u.x, u.y, { vx: rnd(-3, 3), vy: 10, z: 18, vz: -4, g: 2, life: .7, size: 2.2, color: '#8f7bd6', type: 'spark' });
    }
  }
  S.miniCd = B.drumTower.miniCd;
  S.miniAim = false;
  canvas.style.cursor = 'default';
  burst(x, y, 'gold', 18);
  toast(`战鼓号令：${allies} 名友军增益${enemies ? `，${enemies} 名敌军减益` : ''}`, '', 'flag');
  Sound.play('horn');
  updateSuperUI();
}
function updateMiniUI() {
  const hud = document.getElementById('mini-hud');
  if (!hud) return;
  const has = playerHasBuilding('drumTower');
  hud.hidden = !has;
  if (!has) return;
  hud.classList.toggle('cooling', S.miniCd > 0);
  hud.classList.toggle('ready', S.miniCd <= 0);
  const v = hud.querySelector('.sh-val');
  if (v) v.textContent = S.miniCd > 0 ? Math.ceil(S.miniCd) + 's' : (S.miniAim ? '选点' : '就绪');
  const bar = hud.querySelector('.sh-bar i');
  if (bar) bar.style.width = S.miniCd > 0 ? clamp((1 - S.miniCd / B.drumTower.miniCd) * 100, 0, 100) + '%' : '100%';
}
function updateSuperUI() {
  const btn = els.superBtn;
  if (btn) btn.hidden = true;
  updateMiniUI();
  const hud = $('#super-hud');
  // 自愈：只要有本阵营超武建筑，就补装备一次（覆盖旧存档、AI/开发钩子等所有建造路径）
  if (!S.superKey && S.supersEnabled) {
    const mine = factionOf().super;
    const need = mine && SUPERS[mine] && SUPERS[mine].building;
    if (need && S.buildings.some(b => b.team === PLAYER && b.type === need && b.hp > 0 && b.constructed !== false)) {
      S.superKey = mine;
      S.superCd = S.superCd || 0;
      const techKey = 'super_' + mine;
      if (TECH[techKey]) S.tech[techKey] = true;
    }
  }
  const sup = selectedSuper();
  const show = !!sup && S.supersEnabled;
  if (!hud) return;
  hud.hidden = !show;
  if (!show) return;
  const cooling = S.superCd > 0;
  hud.classList.toggle('cooling', cooling);
  hud.classList.toggle('ready', !cooling);
  hud.classList.toggle('aiming', !!S.superAim);
  const useEl = hud.querySelector('use');
  if (useEl) useEl.setAttribute('href', `#i-${sup.icon}`);
  const nameEl = hud.querySelector('.sh-name');
  if (nameEl) nameEl.textContent = sup.name;
  const valEl = hud.querySelector('.sh-val');
  if (valEl) valEl.textContent = cooling ? Math.ceil(S.superCd) + 's' : (S.superAim ? '选点' : '就绪');
  const barEl = hud.querySelector('.sh-bar i');
  if (barEl) {
    const total = Math.max(1, sup.cd || 60);
    barEl.style.width = cooling ? clamp((1 - S.superCd / total) * 100, 0, 100) + '%' : '100%';
  }
  const hintEl = hud.querySelector('.sh-hint');
  if (hintEl) hintEl.textContent = cooling ? '充能中' : (S.superAim ? '左键选点 · 右键取消' : '点击释放');
  const supCardEl = document.querySelector('#cards [data-key="super_entry"] .cmd-cost');
  if (supCardEl) supCardEl.textContent = S.superKey ? (cooling ? Math.ceil(S.superCd) + 's' : '就绪') : '未装备';
  updateMiniUI();
}
function armSuper() {
  if (S.mode !== 'playing' || S.paused) return;
  const sup = selectedSuper();
  if (!sup) { toast('尚未装备超级武器：先建成本阵营的 T3 超武建筑（落成即自动装备）', 'warn', 'scroll'); Sound.play('ui'); return; }
  if (S.superCd > 0) { toast(`${sup.name}冷却中：${Math.ceil(S.superCd)} 秒`, 'warn', sup.icon); Sound.play('ui'); return; }
  S.placing = null; S.drag = null;
  S.superAim = !S.superAim;
  canvas.style.cursor = S.superAim ? 'crosshair' : 'default';
  updateSuperUI();
  toast(S.superAim ? `${sup.name}：左键选择落点（右键取消）` : `已取消${sup.name}瞄准`, '', sup.icon);
  Sound.play('ui');
}
function applySuperAt(key, x, y, caster) {
  const sup = SUPERS[key];
  if (!sup) return 0;
  let hits = 0;
  for (const e of [...S.units]) {
    if (e.hp <= 0 || e.garrisoned || isFriendlyTeam(e.team, caster)) continue;
    if (Math.hypot(e.x - x, e.y - y) > sup.radius) continue;
    damage(e, sup.unitDmg, null);
    if (key === 'storm') e.stunT = 1.5;
    if (key === 'plague') e.slowT = 6;
    hits++;
  }
  for (const b of [...S.buildings]) {
    if (b.hp <= 0 || b.dead || isFriendlyTeam(b.team, caster)) continue;
    if (Math.hypot(b.x - x, b.y - y) > sup.radius + 1) continue;
    damage(b, sup.buildDmg, null); hits++;
  }
  for (const br of (S.bridges || [])) {
    if (Math.hypot(br.cx - x, br.cy - y) > sup.radius + 2) continue;
    damageBridge(br, sup.buildDmg * .5, null);
  }
  burst(x, y, 'fire', 36); burst(x, y, 'dust', 30); burst(x, y, 'spark', 26);
  S.superFx.push({ x, y, t: 0, dur: 1.8, kind: key });
  return hits;
}
function castSuperAt(sx, sy) {
  const sup = selectedSuper();
  if (!sup) return;
  const w = screenToWorld(sx, sy);
  S.superAim = false; S.superCd = sup.cd;
  const hits = applySuperAt(S.superKey, w.x, w.y, PLAYER);
  buzz(50);
  tutEmit('superCast', { key: S.superKey });
  floatText(w.x, w.y - 1, sup.name, sup.color);
  Sound.play('boom'); Sound.play('horn');
  canvas.style.cursor = 'default';
  updateSuperUI(); updateHud(true);
  toast(hits ? `${sup.name}命中 ${hits} 个目标` : `${sup.name}落下，但未命中目标`, 'warn', sup.icon);
}
function renderQueue() {
  if (!els.queue) return;
  const labels = { keep: '主堡', barracks: '兵营', workshop: '车厂' };
  const rows = [];
  for (const cat of ['barracks', 'workshop', 'keep']) {
    const line = S.prod[cat];
    if (!line || !line.cur) continue;
    const pct = clamp(line.cur.elapsed / line.cur.total, 0, 1) * 100;
    const sp = trainingSpeedFor(cat);
    const q = line.queue.length;
    rows.push(`<div class="queue-line"><span class="queue-label">${labels[cat]} · ${U[line.cur.type].name}${q ? ` +${q}` : ''}${sp > 1 ? ` · ×${sp.toFixed(1)}` : ''}</span><div class="queue-pip"><i style="width:${pct}%"></i></div><span class="queue-pct">${Math.floor(pct)}%</span></div>`);
  }
  const bq = S.buildQ && S.buildQ.cur;
  if (bq) {
    const pct = clamp(bq.elapsed / bq.total, 0, 1) * 100;
    const more = S.buildQ.queue.length;
    rows.unshift(`<div class="queue-line"><span class="queue-label">建造 · ${B[bq.type].name}${bq.ready ? ' · 就绪' : ''}${more ? ` +${more}` : ''}</span><div class="queue-pip"><i style="width:${pct}%"></i></div><span class="queue-pct">${bq.ready ? '就绪' : Math.floor(pct) + '%'}</span></div>`);
  }
  els.queue.innerHTML = rows.length ? rows.join('') : `<div class="queue-line"><span class="queue-label">产线空闲</span></div>`;
}
/* 首次点击后起主菜单 BGM（浏览器要求用户手势才能播音频） */
(() => {
  let started = false;
  const kick = () => {
    if (started) return; started = true;
    try { Sound.init && Sound.init(); } catch (_) {}
    if (S.mode === 'menu' || S.mode === 'briefing') Music.menu();
    window.removeEventListener('pointerdown', kick, true);
    window.removeEventListener('keydown', kick, true);
  };
  window.addEventListener('pointerdown', kick, true);
  window.addEventListener('keydown', kick, true);
})();
if (TOUCH_UI) {
  document.body.classList.add('touch-ui');
  try {
    if (localStorage.getItem('ic.tabsFolded') === '1') {
      document.body.classList.add('tabs-collapsed');
      const _sb = document.getElementById('sidebar');
      if (_sb) _sb.classList.add('tabs-folded');
      const _ball = document.getElementById('drawer-ball');
      if (_ball) _ball.hidden = false;
    }
  } catch (_) {}
}
function updateHud(force = false) {
  const helpBtn = document.getElementById('btn-help');
  if (helpBtn) helpBtn.hidden = !S.aiAlly;
  if (!els.gold) return;
  const g = Math.floor(S.gold), p = popUsed(), cap = popCap(), a = armyCount();
  if (force || els.gold.textContent != g) els.gold.textContent = g;
  if (force || els.pop.textContent != `${p}/${cap}`) els.pop.textContent = `${p}/${cap}`;
  if (force || els.army.textContent != a) els.army.textContent = a;
  updateDeployFab();
  if (els.faith && S.faith) {
    const f = S.faith;
    const txt = f.cost > 0 ? (f.prod + '/' + f.cost) : String(f.prod);
    if (force || els.faith.textContent !== txt) els.faith.textContent = txt;
    const cls = f.ratio >= 1 ? 'ok' : f.ratio >= .7 ? 'warn' : 'bad';
    if (els.faithChip) {
      els.faithChip.classList.toggle('f-ok', cls === 'ok');
      els.faithChip.classList.toggle('f-warn', cls === 'warn');
      els.faithChip.classList.toggle('f-bad', cls === 'bad');
      const d = Math.round(FAITH_RATE.defense(f.ratio) * 100), t = Math.round(FAITH_RATE.train(f.ratio) * 100), sp = Math.round(FAITH_RATE.super(f.ratio) * 100);
      els.faithChip.title = f.gap > 0
        ? '军事建筑消耗 ' + f.cost + '，圣泉与大教堂提供 ' + f.prod + '，缺口 ' + f.gap
          + ' —— 箭塔射速 ' + d + '%、训练 ' + t + '%、超武冷却 ' + sp + '%'
        : '民心充足：产出 ' + f.prod + ' ≥ 消耗 ' + f.cost + '，全部满速';
    }
  }
  if (els.wave) {
    els.wave.textContent = fmtTime(S.wave.timer);
    els.waveChip.classList.toggle('urgent', S.wave.timer < 12);
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
function selectionSignature() {
  const hero = S.selected.length === 1 && S.selected[0].type === 'hero' ? ':' + Math.ceil(S.selected[0].cleaveCd || 0) : '';
  return S.selected.map(u => `${u.id}:${Math.ceil(u.hp)}:${u.rank}:${Math.ceil(u.xp)}`).join(',')
    + '|' + (S.selectedBuilding ? `${S.selectedBuilding.id}:${Math.ceil(S.selectedBuilding.hp)}:${S.selectedBuilding.garrison?.length || 0}:${S.selectedBuilding.constructed === false ? Math.round((S.selectedBuilding.progress || 0) * 100) : 'done'}` : '')
    + '|' + (S.inspect ? (S.inspect.id + ':' + Math.ceil(S.inspect.hp || 0)) : '') + hero;
}
function updateSelectionPanel(force = false) {
  if (!els.selEmpty) return;
  const sb = drawerEl();
  if (sb) sb.classList.toggle('has-selection', !!(S.selected.length || S.selectedBuilding || S.inspect));
  const sig = selectionSignature();
  if (!force && sig === S.selSig) return;
  S.selSig = sig;
  if (!S.selected.length && !S.selectedBuilding && !S.inspect) {
    els.selEmpty.hidden = false; els.selContent.hidden = true;
    return;
  }
  els.selEmpty.hidden = true; els.selContent.hidden = false;
  if (S.selected.length) {
    const units = S.selected.filter(u => u.hp > 0);
    if (!units.length) { S.selected = []; updateSelectionPanel(true); return; }
    if (units.length === 1) {
      const u = units[0], def = U[u.type];
      const hp = Math.ceil(u.hp / u.maxHp * 100);
      const status = u.order?.type === 'gather' ? (u.carrying ? '运送金币' : '采集金币') : u.target ? '交战中' : u.moving ? '行军中' : '待命';
      els.selContent.innerHTML = `<div class="sel-top">
        <div class="sel-icon">${icon(def.icon)}</div>
        <div class="sel-title"><strong>${uname(u)}</strong><span>${def.role} · ${status}</span></div>
      </div>
      <div class="sel-hp"><i style="width:${hp}%"></i><span>${Math.ceil(u.hp)} / ${u.maxHp}</span></div>
      <div class="sel-meta"><em>攻击 ${def.dmg}</em><em>射程 ${def.range}</em><em>速度 ${def.speed}</em>${u.type === 'peasant' ? `<em>${u.carrying ? '携带 ' + u.carrying + ' 金币' : '采集中'}</em>` : ''}</div>${u.buffT > 0 ? `<div class="sel-extra"><b>伏击</b><span>剩余 ${u.buffT.toFixed(1)} 秒 · 移速 +20% / 伤害 +15%</span></div>` : (u.fatigueT > 0 ? `<div class="sel-extra"><b>疲惫</b><span>剩余 ${u.fatigueT.toFixed(1)} 秒 · 移速 −10%</span></div>` : '')}${u.type === 'spy' ? `<div class="sel-extra"><b>渗透 · ${SPY_MISSIONS[S.spyMission || 'gold'].label}</b><span>走到敌方建筑 2 格内右键潜入；周围有敌兵/箭塔会被识破</span></div><div class="sel-actions">${Object.entries(SPY_MISSIONS).map(([k, m]) => `<button class="sel-act${(S.spyMission || 'gold') === k ? ' active' : ''}" data-unit-action="spy:${k}">${m.label}</button>`).join('')}</div>` : ''}${u.type === 'fanatic' ? `<div class="sel-extra"><b>自爆</b><span>${u.fuseT > 0 ? '引线中 ' + u.fuseT.toFixed(1) + ' 秒' : '下达攻击移动（Q）后靠近敌人 1 格自动引爆 · 普通移动不炸'}</span></div>` : ''}${u.militiaT > 0 ? `<div class="sel-extra"><b>民兵</b><span>剩余 ${Math.ceil(u.militiaT)} 秒 · 征召期间不采集</span></div>` : ''}${u.type === 'hero' ? `<div class="sel-extra"><b>裂地斩</b><span>${u.cleaveCd > 0 ? `冷却 ${u.cleaveCd.toFixed(1)}s` : '就绪'} · 脱战 5 秒后自愈</span></div>` : ''}${u.type === 'baseVehicle' ? `<div class="sel-extra"><b>移动基地</b><span>开到 3×3 的空地，点击下方按钮展开为主堡</span></div><div class="sel-actions"><button class="sel-act" data-unit-action="deploy">部署为基地</button></div>` : ''}
      <div class="sel-extra"><b>战功 · ${RANKS[u.rank]}</b><span>${u.kills} 次击杀${u.rank < 3 ? ` · ${Math.ceil(u.xp)}/${u.rank === 1 ? 100 : 260} 经验` : ' · 已达最高军衔'}</span></div>`;
    } else {
      const groups = {};
      for (const u of units) groups[u.type] = (groups[u.type] || 0) + 1;
      const chips = Object.entries(groups).map(([type, n]) => `<span class="group-chip" title="${U[type].name}">${icon(U[type].icon)}<b>${n}</b></span>`).join('');
      const avg = Math.round(units.reduce((s, u) => s + u.hp / u.maxHp, 0) / units.length * 100);
      els.selContent.innerHTML = `<div class="sel-top">
        <div class="sel-icon">${icon('shield')}</div>
        <div class="sel-title"><strong>赤蔷薇军团</strong><span>${units.length} 支部队 · 左键指挥</span></div>
      </div>
      <div class="sel-hp"><i style="width:${avg}%"></i><span>平均 ${avg}%</span></div>
      <div class="sel-group">${chips}</div>`;
    }
  } else if (S.selectedBuilding) {
    const b = S.selectedBuilding;
    const def = B[b.type];
    const repairCost = Math.ceil((b.maxHp - b.hp) * .6);
    const sellValue = Math.round((def.cost || 0) * .6);
    els.selContent.innerHTML = `<div class="sel-top">
      <div class="sel-icon">${icon(def.icon || b.type)}</div>
      <div class="sel-title"><strong>${bname(b)}</strong><span>我方建筑 · ${b.constructed === false ? '建造中' : def.attack ? '自动射击' : def.dropoff ? '资源存放点' : def.produces ? '训练建筑' : def.pop ? '人口与后勤' : '防御工事'}</span></div>
    </div>
    <div class="sel-hp"><i style="width:${clamp(b.hp / b.maxHp * 100, 0, 100)}%"></i><span>${Math.ceil(b.hp)} / ${b.maxHp}</span></div>
    ${b.constructed === false ? `<div class="sel-extra"><b>建造进度</b><span>${Math.round((b.progress || 0) * 100)}% · 剩余约 ${Math.max(1, Math.ceil((1 - (b.progress || 0)) * (BUILD_TIME[b.type] || 4)))} 秒</span></div>` : ''}
    <div class="sel-meta">${b.constructed === false ? '<em>建造中 · 功能未启用</em>' : `${def.attack ? `<em>射程 ${def.attack.range}</em><em>伤害 ${def.attack.dmg}</em>` : ''}${def.produces ? `<em>可训练 ${def.produces.slice(0, 3).map(t => U[t].name).join(' · ')} 等 ${def.produces.length} 种</em>` : ''}${def.pop ? `<em>人口 +${def.pop}</em>` : ''}${def.dropoff ? '<em>金币交付点</em>' : ''}`}</div>
    ${(b.team === PLAYER && b.constructed !== false && (b.type === 'tower' || b.type === 'ballista') && faithRatio() < 1) ? `<div class="sel-extra"><b>民心不足</b><span>射速 ${Math.round(FAITH_RATE.defense(faithRatio()) * 100)}%（基础 ${def.attack ? Math.round(1000 / def.attack.cd) / 10 : '-'} 次/秒）</span></div>` : ''}
    ${(b.team === PLAYER && b.constructed !== false && (b.type === 'barracks' || b.type === 'workshop') && faithRatio() < 1) ? `<div class="sel-extra"><b>民心不足</b><span>训练速度 ${Math.round(FAITH_RATE.train(faithRatio()) * 100)}%</span></div>` : ''}
    ${def.garrison ? `<div class="sel-extra"><b>驻军</b><span>${b.garrison.length}/${def.garrison} 名步兵 · 弓手会从窗口射击</span></div>` : ''}
    ${isProducer(b) ? `<div class="sel-extra"><b>集结点</b><span>${b.rally ? `已设置 · (${Math.round(b.rally.x)}, ${Math.round(b.rally.y)})` : '左键点击地面设置新兵集合点'}</span></div>` : ''}
    <div class="sel-actions">
      <button class="sel-act" data-building-action="repair" ${b.constructed === false || b.hp >= b.maxHp ? 'disabled' : ''}>维修 ${repairCost}</button>
      <button class="sel-act danger" data-building-action="sell" ${b.type === 'keep' ? 'disabled' : ''}>拆除 +${sellValue}</button>
      ${b.garrison.length ? `<button class="sel-act" data-building-action="ungarrison">放出驻军 ${b.garrison.length}</button>` : ''}
    </div>`;
  } else if (S.inspect) {
    const e = S.inspect;
    if (e.kind === 'gold') {
      els.selContent.innerHTML = `<div class="sel-top">
        <div class="sel-icon">${icon('coin')}</div>
        <div class="sel-title"><strong>金矿脉</strong><span>资源 · 农民可采集</span></div>
      </div>
      <div class="sel-hp"><i style="width:${e.amount / e.max * 100}%"></i><span>${Math.ceil(e.amount)} / ${e.max}</span></div>
      <div class="sel-meta"><em>左键点击金矿指派农民</em></div>`;
    } else if (e.kind === 'unit') {
      els.selContent.innerHTML = `<div class="sel-top">
        <div class="sel-icon">${icon(U[e.type].icon)}</div>
        <div class="sel-title"><strong>${uname(e)}</strong><span>${e.team === ALLY ? '盟军单位' : '敌方单位'} · ${U[e.type].role}</span></div>
      </div>
      <div class="sel-hp"><i style="width:${e.hp / e.maxHp * 100}%"></i><span>${Math.ceil(e.hp)} / ${e.maxHp}</span></div>`;
    } else {
      els.selContent.innerHTML = `<div class="sel-top">
        <div class="sel-icon">${icon('castle')}</div>
        <div class="sel-title"><strong>${bname(e)}</strong><span>${e.team === ALLY ? '盟军建筑' : '敌方建筑'}</span></div>
      </div>
      <div class="sel-hp"><i style="width:${e.hp / e.maxHp * 100}%"></i><span>${Math.ceil(e.hp)} / ${e.maxHp}</span></div>`;
    }
  }
}
function toast(msg, type = '', iconName = 'scroll') {
  if (!els.toasts) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(iconName)}<span>${msg}</span>`;
  els.toasts.appendChild(el);
  while (els.toasts.children.length > 4) els.toasts.firstChild.remove();
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400); }, 3400);
}
function showBanner(n) {
  if (!els.banner) return;
  els.bannerTitle.textContent = `第 ${CN_NUM[n] || n} 波`;
  els.banner.classList.add('show');
  clearTimeout(S.bannerTimer);
  S.bannerTimer = setTimeout(() => els.banner.classList.remove('show'), 3000);
}
function battleRating() {
  let score = 100;
  score -= Math.min(40, S.time / 15);
  score -= Math.min(30, S.stats.losses * 2);
  score += Math.min(20, S.stats.kills / 10);
  if (score >= 85) return 'S';
  if (score >= 70) return 'A';
  if (score >= 55) return 'B';
  if (score >= 40) return 'C';
  return 'D';
}
function showEndScreen(win) {
  S.lastWin = win;
  const end = $('#end-screen');
  end.hidden = false;
  end.querySelector('.end-modal').classList.toggle('defeat', !win);
  const L = currentLevel();
  const next = LEVELS[S.campaignLevel + 1];
  const hasNext = win && S.run === 'campaign' && !!next;
  const n = S.campaignLevel + 1;
  const cn = CN_NUM[n] || n;
  if (S.run === 'skirmish') {
    $('#end-kicker').textContent = win ? '遭遇战 · 大捷' : '遭遇战 · 失利';
    $('#end-title').textContent = win ? '胜 利' : '失 败';
  } else {
    $('#end-kicker').textContent = win ? `第 ${cn} 章 · ${L.name} · 告捷` : `第 ${cn} 章 · ${L.name} · 沦陷`;
    $('#end-title').textContent = win ? '胜 利' : '失 败';
  }
  if (win) {
    $('#end-lore').innerHTML = `${L.rewardName ? `新军备已解锁：<b style="color:#f0d09a">${L.rewardName}</b><br>` : ''}${hasNext ? `下一章：${next.name} · 敌军特质：${next.trait}` : (S.run === 'campaign' ? '黑鸦之王已经倒下，铁与王冠重归赤蔷薇。' : '黑鸦主堡已被踏平，战场归你所有。')}`;
    if (S.run === 'campaign') {
      const st = STORY[S.campaignLevel];
      if (st && st.outro) $('#end-lore').innerHTML += `<br><br><span class="end-outro">${st.outro}</span>`;
      if (!hasNext) $('#end-lore').innerHTML += `<br><br><b class="end-finale">${FINALE}</b>`;
    }
  } else {
    $('#end-lore').innerHTML = S.run === 'campaign'
      ? `败于「${L.name}」。赤蔷薇需要一位新的统帅——整顿残部，再战一次。`
      : '主堡陷落，部队星散。调整开局资源与阵容，再来一场。';
  }
  $('#btn-restart').textContent = win ? (hasNext ? '进入下一章' : (S.run === 'campaign' ? '再战终章' : '再战一场')) : '重新挑战';
  const rating = win ? battleRating() : '—';
  $('#battle-stats').innerHTML = [
    `<div><b>${fmtTime(S.time)}</b><span>用时</span></div>`,
    `<div><b>${S.stats.kills}</b><span>歼灭</span></div>`,
    `<div><b>${S.stats.losses}</b><span>损失</span></div>`,
    `<div><b>${S.stats.gathered}</b><span>采集</span></div>`,
    `<div class="rating rating-${rating}"><b>${rating}</b><span>评价</span></div>`
  ].join('');
  renderMvp();
  Sound.play(win ? 'victory' : 'defeat');
}
/* 本局头衔：击杀王 / 拆迁办 / 财阀 */
function renderMvp() {
  const box = document.getElementById('mvp-row');
  if (!box) return;
  const m = S.mvp || { kills: 0, dmgB: 0, gold: 0 };
  const cards = [
    { k: '击杀王', v: m.kills, unit: '杀', tip: '击杀敌军数量' },
    { k: '拆迁办', v: Math.round(m.dmgB), unit: '伤', tip: '对建筑造成的伤害' },
    { k: '财阀', v: Math.round(m.gold), unit: '金', tip: '累计采集金币' }
  ];
  let best = 0, bestIdx = 0;
  cards.forEach((c, i) => { if (c.v > best) { best = c.v; bestIdx = i; } });
  box.innerHTML = '<div class="mvp-head">本局头衔</div>' + cards.map((c, i) =>
    `<div class="mvp-card${i === bestIdx && best > 0 ? ' top' : ''}" title="${c.tip}">
       <b>${c.k}</b><span>${c.v}${c.unit}</span>
     </div>`).join('');
}
function hideEndScreen() { $('#end-screen').hidden = true; }

/* ===== 图鉴 ===== */
const CODEX_TERRAIN = [
  ['高地', '远程单位站在高地上射程 +1，是守家的最佳地形。'],
  ['沼泽', '移动速度 ×0.8（重甲单位 ×0.6），骑兵在这里几乎失去优势。'],
  ['灰烬', '站在焦土上的攻击者伤害 +10%，但每秒损失 1 点生命。'],
  ['王座', '王座范围内的友军每 5 秒恢复 2 点生命。'],
  ['桥梁', '沼泽地图特有的可破坏地形，摧毁后变成水域。']
];
function codexUnits() {
  const out = [];
  for (const k of Object.keys(U)) {
    const d = U[k];
    if (!d || !d.name || d.producer === 'campaign') continue;
    const bonus = UNIT_BONUS[k] || {};
    const tags = [];
    if (bonus.vsCavalry) tags.push('克骑兵 +' + Math.round((bonus.vsCavalry - 1) * 100) + '%');
    if (bonus.vsBuilding) tags.push('攻坚 +' + Math.round((bonus.vsBuilding - 1) * 100) + '%');
    if (d.deployable) tags.push('可展开');
    out.push({ name: d.name, cost: d.cost || 0, hp: d.hp || 0, dmg: d.dmg || 0,
      range: d.range || 0, pop: d.pop || 0, tags: tags.join(' · '), desc: d.desc || '' });
  }
  return out;
}
function codexBuildings() {
  const out = [];
  for (const k of Object.keys(B)) {
    const d = B[k];
    if (!d || !d.name) continue;
    out.push({ name: d.name, cost: d.cost || 0, hp: d.hp || 0, size: `${d.w}×${d.d}`,
      attack: d.attack ? `${d.attack.dmg} / 射程 ${d.attack.range}` : '—',
      desc: d.desc || '' });
  }
  return out;
}
function renderCodex(tab) {
  const body = document.getElementById('codex-body');
  if (!body) return;
  if (tab === 'unit') {
    body.innerHTML = codexUnits().map(u => `
      <div class="cx-row">
        <div class="cx-name">${u.name}<i>${u.tags || ''}</i></div>
        <div class="cx-num"><b>${u.cost}</b>金 · ${u.hp}血 · ${u.dmg}攻 · ${u.range}程</div>
        <div class="cx-desc">${u.desc}</div>
      </div>`).join('');
  } else if (tab === 'building') {
    body.innerHTML = codexBuildings().map(b => `
      <div class="cx-row">
        <div class="cx-name">${b.name}<i>${b.size}</i></div>
        <div class="cx-num"><b>${b.cost}</b>金 · ${b.hp}血 · 攻击 ${b.attack}</div>
        <div class="cx-desc">${b.desc}</div>
      </div>`).join('');
  } else if (tab === 'terrain') {
    body.innerHTML = CODEX_TERRAIN.map(([n, d]) => `
      <div class="cx-row"><div class="cx-name">${n}</div><div class="cx-desc">${d}</div></div>`).join('');
  } else {
    body.innerHTML = `
      <div class="cx-row"><div class="cx-name">民心<i>军事建筑消耗</i></div>
      <div class="cx-desc">兵营、箭塔等军事建筑会持续消耗民心；民心不足时训练速度下降、箭塔会哑火。</div></div>
      <div class="cx-row"><div class="cx-name">圣泉 / 大教堂<i>产出</i></div>
      <div class="cx-desc">圣泉提供少量民心，大教堂提供大量民心。产出 ≥ 消耗时进入「充足」状态。</div></div>
      <div class="cx-row"><div class="cx-name">超级武器<i>充能</i></div>
      <div class="cx-desc">超武建筑落成即装备；冷却随民心比例变化，民心越高充能越快。</div></div>`;
  }
}
function openCodex() {
  const scr = document.getElementById('codex-screen');
  if (!scr) return;
  scr.hidden = false;
  requestAnimationFrame(() => scr.classList.add('show'));
  renderCodex('unit');
  Sound.play('ui');
}
function closeCodex() {
  const scr = document.getElementById('codex-screen');
  if (!scr) return;
  scr.classList.remove('show');
  setTimeout(() => { scr.hidden = true; }, 260);
}
function advanceFromEnd() {
  const win = S.lastWin;
  hideEndScreen();
  if (S.run === 'skirmish') { restartGame(); return; }
  if (win && S.campaignLevel < LEVELS.length - 1) {
    S.campaignLevel++;
    startGame();
  } else restartGame();
}

/* ------------- minimap ------------- */
function renderMinimap() {
  if (!S.miniBase) return;
  mctx.clearRect(0, 0, mini.width, mini.height);
  mctx.drawImage(S.miniBase, 0, 0);
  for (const g of S.goldNodes) {
    if (!isVisibleToPlayer(g.x, g.y)) continue;
    const p = miniPoint(g.x, g.y);
    mctx.fillStyle = '#e0bb62'; mctx.beginPath(); mctx.arc(p.x, p.y, 3, 0, 7); mctx.fill();
  }
  for (const c of S.crates) {
    if (!isVisibleToPlayer(c.x, c.y)) continue;
    const p = miniPoint(c.x, c.y);
    if (c.curse) {
      mctx.fillStyle = '#e05a4a';
      mctx.beginPath(); mctx.moveTo(p.x, p.y - 3); mctx.lineTo(p.x + 3, p.y); mctx.lineTo(p.x, p.y + 3); mctx.lineTo(p.x - 3, p.y); mctx.closePath(); mctx.fill();
    } else {
      mctx.fillStyle = '#f6dd9b'; mctx.beginPath(); mctx.arc(p.x, p.y, 2.4, 0, 7); mctx.fill();
    }
  }
  for (const b of S.buildings) {
    if (b.team === ENEMY && !isVisibleToPlayer(b.x, b.y)) continue;
    const p = miniPoint(b.x, b.y);
    mctx.fillStyle = teamColorOf(b, 'b');
    mctx.fillRect(p.x - 3, p.y - 3, 7, 7);
    mctx.strokeStyle = 'rgba(10,8,6,.6)'; mctx.lineWidth = 1; mctx.strokeRect(p.x - 3, p.y - 3, 7, 7);
  }
  for (const u of S.units) {
    if (u.garrisoned) continue;
    if (u.team === ENEMY && !isVisibleToPlayer(u.x, u.y)) continue;
    const p = miniPoint(u.x, u.y);
    mctx.fillStyle = teamColorOf(u, 'u');
    mctx.beginPath(); mctx.arc(p.x, p.y, 1.7, 0, 7); mctx.fill();
  }
  // camera rect
  const i = S.miniInfo;
  const x1 = (-S.cam.x) / S.cam.z, y1 = (-S.cam.y) / S.cam.z;
  const x2 = (VW - S.cam.x) / S.cam.z, y2 = (VH - S.cam.y) / S.cam.z;
  mctx.strokeStyle = 'rgba(240,215,158,.9)'; mctx.lineWidth = 1.5;
  mctx.strokeRect(i.ox + x1 * i.s, i.oy + y1 * i.s, (x2 - x1) * i.s, (y2 - y1) * i.s);
}
function minimapClick(e) {
  if (S.mode !== 'playing') return;
  const r = mini.getBoundingClientRect();
  const mx = (e.clientX - r.left) * (mini.width / r.width);
  const my = (e.clientY - r.top) * (mini.height / r.height);
  const i = S.miniInfo;
  const mapX = (mx - i.ox) / i.s, mapY = (my - i.oy) / i.s;
  const u = (mapX - ORIGIN) / HW, v = mapY / HH;
  centerCamera((u + v) / 2, (v - u) / 2, S.cam.z, false);
  Sound.play('ui');
}

/* ------------- selection/input ------------- */
function pickAt(sx, sy) {
  let best = null;
  for (const u of [...S.units].sort((a, b) => b.y - a.y)) {
    if (u.garrisoned) continue;
    if (u.team === ENEMY && !isVisibleToPlayer(u.x, u.y)) continue;
    const p = worldToScreen(u.x, u.y);
    const h = U[u.type].h * S.cam.z;
    if (Math.abs(sx - p.x) < 15 * S.cam.z && sy > p.y - h - 8 && sy < p.y + 8 * S.cam.z) { best = { type: 'unit', ref: u }; break; }
  }
  if (best) return best;
  for (const b of [...S.buildings].sort((a, b) => (b.ty + b.d) - (a.ty + a.d))) {
    if (b.team === ENEMY && !isVisibleToPlayer(b.x, b.y)) continue;
    const p = worldToScreen(b.x, b.y);
    const hw = (b.w + b.d) * HW * .5 * S.cam.z;
    const h = B[b.type].h * S.cam.z;
    if (sx > p.x - hw && sx < p.x + hw && sy > p.y - h - 20 && sy < p.y + hw * .55) { best = { type: 'building', ref: b }; break; }
  }
  if (best) return best;
  for (const g of S.goldNodes) {
    if (!isVisibleToPlayer(g.x, g.y)) continue;
    const p = worldToScreen(g.x, g.y);
    if (Math.hypot(sx - p.x, sy - (p.y - 8)) < 28 * S.cam.z) return { type: 'gold', ref: g };
  }
  return null;
}
function clearSelection() {
  S.selected = []; S.selectedBuilding = null; S.inspect = null;
  updateSelectionPanel(true);
}
function selectAllArmy() {
  const units = S.units.filter(u => u.team === PLAYER && u.hp > 0 && u.type !== 'peasant');
  if (!units.length) { toast('当前没有可集结的部队', 'warn', 'sword'); return; }
  S.selected = units; S.selectedBuilding = null; S.inspect = null;
  updateSelectionPanel(true);
  announceSelection();
  const ax = units.reduce((s, u) => s + u.x, 0) / units.length;
  const ay = units.reduce((s, u) => s + u.y, 0) / units.length;
  floatText(ax, ay, `全军集结 · ${units.length}`, '#e3c88a');
}
function assignControlGroup(n, add = false) {
  const picked = S.selected.filter(u => u.team === PLAYER && u.hp > 0);
  if (!picked.length) { toast('先选择要编队的部队', 'warn', 'sword'); return; }
  const old = add && S.groups[n] ? S.groups[n] : [];
  S.groups[n] = [...new Set([...old, ...picked.map(u => u.id)])];
  toast(`第 ${n} 队已编入 ${S.groups[n].length} 支部队（Alt+${n} 呼叫）`, '', 'shield');
  Sound.play('ui');
}
function recallControlGroup(n) {
  const ids = S.groups[n];
  if (!ids || !ids.length) { toast(`第 ${n} 队为空`, 'warn', 'shield'); return; }
  const units = S.units.filter(u => u.team === PLAYER && u.hp > 0 && ids.includes(u.id));
  if (!units.length) { toast(`第 ${n} 队已全部阵亡`, 'warn', 'shield'); return; }
  S.selected = units; S.selectedBuilding = null; S.inspect = null;
  updateSelectionPanel(true);
  announceSelection();
}
function centerMainKeep() {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0);
  const focus = keep || S.units.find(u => u.team === PLAYER && u.type === 'baseVehicle' && u.hp > 0);
  if (focus) centerCamera(focus.x, focus.y, Math.max(.95, S.cam.z));
}
function zoomCamera(factor) {
  const old = S.cam.z;
  const z = clamp(old * factor, .62, 1.55);
  if (Math.abs(z - old) < .001) return;
  const c = viewCenter();
  S.cam.x = c.x - (c.x - S.cam.x) * (z / old);
  S.cam.y = c.y - (c.y - S.cam.y) * (z / old);
  S.cam.z = z; clampCamera();
}
function tutHeroTouched() {
  if (S.tutorial) tutEmit('heroSelect', {});
}
function announceSelection() {
  const u = S.selected.find(x => x.team === PLAYER && x.hp > 0);
  if (u) Voice.play('select', u);
}
function selectAt(sx, sy, add) {
  const hit = pickAt(sx, sy);
  if (!hit) { clearSelection(); return; }
  S.inspect = null; S.selectedBuilding = null;
  if (hit.type === 'unit') {
    const u = hit.ref;
    if (u.team === PLAYER) {
      if (add) {
        if (S.selected.includes(u)) S.selected = S.selected.filter(x => x !== u);
        else S.selected.push(u);
      } else S.selected = [u];
    } else {
      S.selected = []; S.inspect = u;
    }
  } else if (hit.type === 'building') {
    const b = hit.ref;
    if (b.team === PLAYER) { S.selected = []; S.selectedBuilding = b; }
    else { S.selected = []; S.inspect = b; }
  } else {
    S.selected = []; S.inspect = hit.ref;
  }
  updateSelectionPanel(true);
  announceSelection();
  if (S.selected.length) tutEmit('selectAny', {});
  Sound.play('ui');
}
function dragSelect(d) {
  const r = {
    x1: Math.min(d.sx, S.mouse.x), y1: Math.min(d.sy, S.mouse.y),
    x2: Math.max(d.sx, S.mouse.x), y2: Math.max(d.sy, S.mouse.y)
  };
  const picked = [];
  for (const u of S.units) {
    if (u.team !== PLAYER) continue;
    const p = worldToScreen(u.x, u.y);
    if (p.x >= r.x1 && p.x <= r.x2 && p.y >= r.y1 - 20 && p.y <= r.y2 + 8) picked.push(u);
  }
  if (d.add) {
    for (const u of picked) if (!S.selected.includes(u)) S.selected.push(u);
  } else S.selected = picked;
  S.selectedBuilding = null; S.inspect = null;
  updateSelectionPanel(true);
  announceSelection();
  if (S.selected.length) tutEmit('selectAny', {});
}
function showBoxBar() {
  if (!TOUCH_UI) return;
  const el = document.getElementById('box-bar');
  if (!el) return;
  el.hidden = false;                       // 位置由 CSS 固定在屏幕右缘
  el.classList.toggle('armed', !!S.touchCmd);
  clearTimeout(S.boxBarTimer);             // 不再自动消失：只由玩家主动关闭
}
function hideBoxBar() {
  clearTimeout(S.boxBarTimer);
  const el = document.getElementById('box-bar');
  if (el) el.hidden = true;
}
function commandAt(sx, sy) {
  if (S.placing) { cancelPlacement(); return; }
  {
    const ship = S.selected.find(u => u.naval && u.type === 'transport' && u.hp > 0);
    if (ship) {
      const hit = pickAt(sx, sy);
      if (hit && hit.type === 'unit' && hit.ref.team === PLAYER && !hit.ref.naval && !hit.ref.garrisoned) {
        const tgt = hit.ref;
        if (Math.hypot(tgt.x - ship.x, tgt.y - ship.y) > 2.2) { toast('运兵船离目标太远', 'warn', 'workshop'); return; }
        ship.cargo = ship.cargo || [];
        if (ship.cargo.length >= 5) { toast('运兵船已满（5/5）', 'warn', 'workshop'); return; }
        ship.cargo.push(tgt.id);
        tgt.garrisoned = ship.id;
        tgt.x = ship.x; tgt.y = ship.y;
        toast('已装载 ' + ship.cargo.length + '/5', '', 'scroll');
        Sound.play('ui');
        return;
      }
      const w = screenToWorld(sx, sy);
      if (terrainAt(w.x, w.y) !== 'water') { unloadTransport(ship, w.x, w.y); return; }
    }
  }
  if (Net.online && !Net.applying && S.selected.length) {
    // 用世界坐标打包，避免两端镜头不同导致目标偏移
    const hit0 = pickAt(sx, sy);
    const kind = hit0 && (hit0.type === 'unit' || hit0.type === 'building') && hit0.ref.team === ENEMY ? 'attack' : 'move';
    netIssueMove(kind, sx, sy);
    return;
  }
  if (!S.selected.length) return;
  const hit = pickAt(sx, sy);
  const w = screenToWorld(sx, sy);
  if (hit && (hit.type === 'unit' || hit.type === 'building') && hit.ref.team === ENEMY) {
    for (const u of S.selected) orderAttack(u, hit.ref);
    tutEmit('moveOrder', { units: S.selected.length, attack: true });
    floatText(hit.ref.x, hit.ref.y, '进攻', '#e3b27a');
    Voice.play('attack', S.selected[0]);
    Sound.play('ui');
    return;
  }
  if (hit && hit.type === 'gold') {
    let any = false;
    for (const u of S.selected) {
      if (u.type === 'peasant') { assignGather(u, hit.ref); any = true; }
      else orderMove(u, hit.ref.x + rnd(-1.2, 1.2), hit.ref.y + 1.7);
    }
    Voice.play('move', S.selected[0]);
    if (any) { tutEmit('gather', {}); toast('农民开始采金', '', 'coin'); Sound.play('ui'); }
    return;
  }
  const n = S.selected.length;
  tutEmit('groundClick', {});
  tutEmit('moveOrder', { units: S.selected.length });
  S.selected.forEach((u, i) => {
    const { ox, oy } = formationOffset(i);
    orderMove(u, clamp(w.x + ox, .4, MAP - .4), clamp(w.y + oy, .4, MAP - .4));
  });
  Voice.play('move', S.selected[0]);
  Sound.play('ui');
  if (S.placing) cancelPlacement();
}
function attackMoveAt(sx, sy) {
  if (S.superAim) {
    S.superAim = false; canvas.style.cursor = 'default'; updateSuperUI();
    toast('已取消天火瞄准', '', 'catapult'); Sound.play('ui');
    return;
  }
  if (S.placing) { cancelPlacement(); return; }
  if (!S.selected.length) { clearSelection(); return; }
  const hit = pickAt(sx, sy);
  // 右键点金矿 = 指派农民采矿（教程与 RTS 习惯都要求这个手感）
  if (hit && hit.type === 'gold') {
    let any = false;
    for (const u of S.selected) {
      if (u.type === 'peasant') { assignGather(u, hit.ref); any = true; }
      else orderMove(u, hit.ref.x + rnd(-1.2, 1.2), hit.ref.y + 1.7);
    }
    if (any) { tutEmit('gather', {}); toast('农民开始采金', '', 'coin'); }
    Voice.play('move', S.selected[0]);
    Sound.play('ui');
    return;
  }
  const spies = S.selected.filter(u => u.type === 'spy' && u.hp > 0 && !u.garrisoned);
  if (spies.length && hit && hit.type === 'building' && hit.ref.team === ENEMY) {
    if (attemptInfiltrate(spies[0], hit.ref)) return;
  }
  if (hit && (hit.type === 'unit' || hit.type === 'building') && hit.ref.team === ENEMY) {
    for (const u of S.selected) orderAttack(u, hit.ref);
    floatText(hit.ref.x, hit.ref.y, '进攻', '#e3b27a');
    Voice.play('attack', S.selected[0]);
    Sound.play('ui');
    return;
  }
  const w = screenToWorld(sx, sy);
  const n = S.selected.length;
  S.selected.forEach((u, i) => {
    const { ox, oy } = formationOffset(i);
    u.order = {
      type: 'attackMove',
      x: clamp(w.x + ox, .4, MAP - .4),
      y: clamp(w.y + oy, .4, MAP - .4)
    };
    u.target = null; u.gather = null;
  });
  tutEmit('moveOrder', { units: n, attackMove: true });
  floatText(w.x, w.y, '攻击移动', '#e3b27a');
  Voice.play('move', S.selected[0]);
  Sound.play('ui');
}
function forceAttackAt(sx, sy) {
  if (!S.selected.length) { S.forceAim = false; canvas.style.cursor = 'default'; return; }
  const hit = pickAt(sx, sy);
  if (!hit || (hit.type !== 'unit' && hit.type !== 'building')) {
    toast('强制攻击需要选择单位或建筑目标', 'warn', 'sword');
    return;
  }
  const target = hit.ref;
  for (const u of S.selected) orderAttack(u, target);
  S.forceAim = false;
  canvas.style.cursor = 'default';
  els.cursorTip.classList.remove('show');
  floatText(target.x, target.y, '强制攻击', '#e38163');
  Voice.play('attack', S.selected[0]);
  Sound.play('ui');
}
/* 黄金角螺旋阵位：大队人马散成扇面，不会挤成一条线互相卡位 */
function formationOffset(i) {
  const GA = 2.399963;                 // 黄金角
  const r = .62 * Math.sqrt(i + .6);
  return { ox: Math.cos(i * GA) * r, oy: Math.sin(i * GA) * r * .85 };
}
function stopSelected() {
  if (!S.selected.length) { clearSelection(); return; }
  for (const u of S.selected) {
    u.order = null; u.target = null; u.gather = null; u.moving = false;
  }
  toast('部队停止', '', 'shield');
  Sound.play('ui');
}
function isProducer(b) {
  return !!b && b.team === PLAYER && b.constructed !== false && (b.type === 'barracks' || b.type === 'workshop');
}
function setRally(b, sx, sy) {
  const w = screenToWorld(sx, sy);
  if (terrainAt(w.x, w.y) === 'water') {
    toast('集结点不能设在水面上', 'warn', 'flag'); Sound.play('ui'); return;
  }
  b.rally = { x: clamp(w.x, .4, MAP - .4), y: clamp(w.y, .4, MAP - .4) };
  floatText(b.rally.x, b.rally.y, '集结点', '#f0d18a');
  toast(`${bname(b)}集结点已设置，新兵将到此集合`, '', 'flag');
  Sound.play('ui');
  updateSelectionPanel(true);
}
function canGarrisonBuilding(b) {
  return !!b && b.team === PLAYER && b.constructed !== false && !!B[b.type].garrison && B[b.type].garrison > 0;
}
function tryGarrison(units, b) {
  if (!canGarrisonBuilding(b) || !units.length || !units.every(u => GARRISON_TYPES.has(u.type))) return false;
  const space = B[b.type].garrison - b.garrison.length;
  if (space <= 0) {
    toast(`${bname(b)}驻军已满`, 'warn', 'shield'); Sound.play('ui'); return true;
  }
  const take = units.filter(u => u.hp > 0).slice(0, space);
  for (const u of take) {
    u.garrisoned = b.id;
    u.order = null; u.target = null; u.gather = null; u.moving = false;
    b.garrison.push(u);
  }
  S.selected = S.selected.filter(u => !take.includes(u));
  S.selectedBuilding = b; S.inspect = null;
  floatText(b.x, b.y, `驻军 +${take.length}`, '#f0d18a');
  toast(`${take.length} 名步兵进驻${bname(b)}`, '', 'shield');
  Sound.play('ui');
  updateSelectionPanel(true);
  return true;
}
function evacuateGarrison(b) {
  const units = b.garrison ? b.garrison.splice(0) : [];
  const p = spawnPointFor(b);
  for (const u of units) {
    u.garrisoned = null;
    u.x = p.x + rnd(-1.2, 1.2); u.y = p.y + rnd(-.4, .7);
    u.order = null; u.target = null; u.gather = null; u.moving = false;
  }
  return units;
}
function ungarrison(b) {
  const units = evacuateGarrison(b);
  if (!units.length) return;
  // 驻军出击：出城 3 秒伏击加成（+20% 移速 / +15% 伤害），随后 10 秒疲惫（−10% 移速）
  for (const u of units) {
    u.buffT = 3;
    u.buffSpd = 1.2;
    u.buffDmg = 1.15;
    u.fatigueT = 13;
  }
  S.selected = units;
  S.selectedBuilding = null; S.inspect = null;
  toast('驻军出击：3 秒伏击加成（+20% 移速 / +15% 伤害），之后 10 秒疲惫', '', 'sword');
  Sound.play('ui');
  updateSelectionPanel(true);
}
function repairBuilding(b) {
  if (!b || b.team !== PLAYER) return;
  if (b.constructed === false) { toast('建筑尚未完工，无法维修', 'warn', 'wall'); Sound.play('ui'); return; }
  const missing = b.maxHp - b.hp;
  if (missing <= 0) { toast('该建筑无需维修', '', 'shield'); return; }
  const cost = Math.ceil(missing * .6);
  if (S.gold < cost) { toast(`维修需要 ${cost} 金币`, 'warn', 'coin'); Sound.play('ui'); return; }
  S.gold -= cost; b.hp = b.maxHp;
  goldFeedback(-cost);
  floatText(b.x, b.y, `维修 -${cost}`, '#e7c982');
  Sound.play('buildPlace');
  updateHud(true); updateSelectionPanel(true);
}
function sellBuilding(b) {
  if (!b || b.team !== PLAYER) return;
  if (b.type === 'keep') { toast('主堡不能拆除', 'warn', 'castle'); Sound.play('ui'); return; }
  const refund = Math.round((B[b.type].cost || 0) * .6);
  const units = evacuateGarrison(b);
  S.buildings = S.buildings.filter(x => x !== b);
  if (S.selectedBuilding === b) S.selectedBuilding = null;
  if (S.inspect === b) S.inspect = null;
  S.selected = units;
  S.gold += refund;
  goldFeedback(refund);
  floatText(b.x, b.y, `拆除 +${refund}`, '#e7c982');
  toast(`已拆除${bname(b)}，回收 ${refund} 金币`, '', 'coin');
  Sound.play('buildCancel');
  updateHud(true); updateSelectionPanel(true); updateCards();
}

/* ------------- events ------------- */
function resize() {
  DPR = Math.min(TOUCH_UI ? 1.5 : 2, window.devicePixelRatio || 1);
  VW = innerWidth; VH = innerHeight;
  canvas.width = Math.floor(VW * DPR); canvas.height = Math.floor(VH * DPR);
  canvas.style.width = VW + 'px'; canvas.style.height = VH + 'px';
  clampCamera();
}
function bindUI() {
  $('#btn-start').addEventListener('pointerdown', startGame);
  $$('.diff-option').forEach(b => b.addEventListener('pointerdown', () => {
    S.diffKey = b.dataset.diff;
    $$('.diff-option').forEach(x => x.classList.toggle('active', x === b));
    Sound.play('ui');
  }));
  $('#ally-toggle')?.addEventListener('pointerdown', e => {
    e.currentTarget.classList.toggle('active');
    S.allyEnabled = e.currentTarget.classList.contains('active');
    Sound.play('ui');
  });
  $$('#act-tabs button').forEach(btn => btn.addEventListener('pointerdown', e => {
    e.preventDefault(); S.actTab = +btn.dataset.act; renderChapterGrid(); Sound.play('ui');
  }));
  const gridEl = document.getElementById('chapter-grid');
  if (gridEl) gridEl.addEventListener('pointerdown', e => {
    const card = e.target.closest('.chapter-card');
    if (!card || card.disabled) return;
    e.preventDefault();
    const i = +card.dataset.ch;
    IronCrown.startChapter(i);
    Sound.play('ui');
  });
  const devSkip = document.getElementById('dev-skip');
  if (devSkip) devSkip.addEventListener('pointerdown', e => {
    e.preventDefault();
    setCampaignProgress(campaignProgress() + 1);
    renderChapterGrid();
    toast('已跳关：当前进度 ' + campaignProgress() + '/12', '', 'scroll');
  });
  $$('#mode-tabs .mode-tab').forEach(btn => btn.addEventListener('pointerdown', () => {
    const mode = btn.dataset.mode;
    S.tutorial = mode === 'tutorial';
    S.tutPlan = S.tutorial ? 'skirmish' : null;
    S.run = (mode === 'skirmish' || mode === 'tutorial') ? 'skirmish' : 'campaign';
    if (S.tutorial) S.skirmish = { gold: 1200, inf: 0, supers: false, faction: 'rose', map: 'border' };
    else if (S.run === 'skirmish' && !S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true, faction: 'rose', map: 'random' };
    else if (S.run === 'campaign') S.skirmish = null;
    syncStartUI();
    Sound.play('ui');
  }));
  $$('#sk-gold button').forEach(btn => btn.addEventListener('pointerdown', () => {
    if (!S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true };
    S.skirmish.gold = parseInt(btn.dataset.gold, 10);
    $$('#sk-gold button').forEach(b => b.classList.toggle('active', b === btn));
    updateCampaignUI();
    Sound.play('ui');
  }));
  $$('#sk-presets button').forEach(btn => btn.addEventListener('pointerdown', () => applyPreset(btn.dataset.preset)));
  $$('#sk-aipersonality button').forEach(btn => btn.addEventListener('pointerdown', () => {
    S.aiPersonality = btn.dataset.personality === 'smart' ? 'smart' : 'classic';
    $$('#sk-aipersonality button').forEach(b => b.classList.toggle('active', b === btn));
    Sound.play('ui');
  }));
  $$('#sk-inf button').forEach(btn => btn.addEventListener('pointerdown', () => {
    if (!S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true };
    S.skirmish.inf = parseInt(btn.dataset.inf, 10);
    $$('#sk-inf button').forEach(b => b.classList.toggle('active', b === btn));
    updateCampaignUI();
    Sound.play('ui');
  }));
  $$('#sk-faction button').forEach(btn => btn.addEventListener('pointerdown', () => {
    if (!S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true };
    S.skirmish.faction = btn.dataset.faction;
    $$('#sk-faction button').forEach(b => b.classList.toggle('active', b === btn));
    updateCampaignUI();
    Sound.play('ui');
  }));
  $$('#sk-map button').forEach(btn => btn.addEventListener('pointerdown', () => {
    if (!S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true };
    S.skirmish.map = btn.dataset.map;
    $$('#sk-map button').forEach(b => b.classList.toggle('active', b === btn));
    updateCampaignUI();
    Sound.play('ui');
  }));
  $('#sk-super')?.addEventListener('pointerdown', e => {
    if (!S.skirmish) S.skirmish = { gold: 2000, inf: 4, supers: true };
    S.skirmish.supers = !S.skirmish.supers;
    e.currentTarget.classList.toggle('active', S.skirmish.supers);
    updateCampaignUI();
    Sound.play('ui');
  });
  document.getElementById('tutorial-panel')?.addEventListener('pointerdown', e => {
    if (e.target && e.target.id === 'tut-skip') { e.preventDefault(); tutSkip(); return; }
    if (e.target && e.target.id === 'tut-collapse') {
      e.preventDefault(); S.tutCollapsed = true; renderTutorial();
      Sound.play('ui'); return;
    }
    if (e.target && e.target.id === 'tut-expand') {
      e.preventDefault(); S.tutCollapsed = false; renderTutorial();
      Sound.play('ui'); return;
    }
    if (e.target && e.target.id === 'tut-dismiss') { e.preventDefault(); tutDismissGuide(); }
  });
  $$('#command-tabs .tab').forEach(tab => tab.addEventListener('click', () => {
    S.tab = tab.dataset.tab; renderTabs(); renderCards(); hideTooltip(); hideCardHint(); Sound.play('ui');
    // 触屏：点页签只负责展开，永不自动收起（收起只能靠【收起】按钮或点战场）
    if (TOUCH_UI) {
      if (performance.now() - (S.startedAt || 0) < 350) return;   // 开局幽灵 click
      setDrawer(true);
    }
  }));
  if (els.selContent) els.selContent.addEventListener('click', e => {
    const unitBtn = e.target.closest('[data-unit-action]');
    if (unitBtn) {
      const act = unitBtn.dataset.unitAction;
      if (act.startsWith('spy:')) {
        S.spyMission = act.slice(4);
        toast('密探任务切换为：' + SPY_MISSIONS[S.spyMission].label + '（' + SPY_MISSIONS[S.spyMission].tip + '）', '', 'scroll');
        Sound.play('ui');
      }
      else if (act === 'deploy' && S.selected.length === 1) deployBaseVehicle(S.selected[0]);
      else if (act === 'militia') tryMilitia();
      else if (act === 'stop') stopSelected();
      updateSelectionPanel(true);
      return;
    }
    const btn = e.target.closest('[data-building-action]');
    if (!btn || !S.selectedBuilding) return;
    const b = S.selectedBuilding;
    if (btn.dataset.buildingAction === 'repair') repairBuilding(b);
    else if (btn.dataset.buildingAction === 'sell') sellBuilding(b);
    else if (btn.dataset.buildingAction === 'ungarrison') ungarrison(b);
  });
  $('#btn-sound').addEventListener('click', toggleMute);
  $('#btn-help').addEventListener('click', () => requestSupport());
  $('#btn-pause').addEventListener('click', togglePause);
  $('#btn-exit')?.addEventListener('click', () => goMenu());
  $('#btn-quit')?.addEventListener('click', () => { hidePause(); goMenu(); });
  const volBox = $('#opt-vol');
  if (volBox) {
    volBox.value = String(Math.round(Sound.volume * 100));
    volBox.addEventListener('input', () => Sound.setVolume(parseInt(volBox.value, 10) / 100));
  }
  const bgmBox = $('#opt-bgm');
  if (bgmBox) {
    bgmBox.value = String(Math.round(Music.vol * 100));
    bgmBox.addEventListener('input', () => Music.setVolume(parseInt(bgmBox.value, 10) / 100));
  }
  const shakeBox = $('#opt-shake');
  if (shakeBox) shakeBox.addEventListener('change', e => { S.shakeOn = e.target.checked; });
  $('#btn-resume').addEventListener('click', togglePause);
  // 真实鼠标的 click 会被上层输入处理吞掉，所以主通道是 pointerdown；
  // 再用 bindPress 保留 click，键盘与自动化脚本同样能触发。
  bindPress(els.superBtn, () => armSuper());
  bindPress($('#deploy-fab'), () => {
    const bv = selectedBaseVehicle();
    if (bv) deployBaseVehicle(bv);
  });
  bindPress($('#super-hud'), () => armSuper());
  bindPress($('#mini-hud'), () => armMini());
  setInterval(updateSuperUI, 250);
  updateSuperUI();
  $('#btn-pause').innerHTML = icon('pause');
  $('#btn-fullscreen').addEventListener('click', () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
    else document.exitFullscreen?.();
  });
  $('#btn-restart-pause').addEventListener('click', () => { hidePause(); restartGame(); });
  $('#btn-restart').addEventListener('click', advanceFromEnd);
  $('#btn-menu').addEventListener('click', () => { hideEndScreen(); goMenu(); });
  bindBriefingOnce();
  bindPress($('#btn-story-start'), () => hideStoryBriefing());
  bindPress($('#btn-story-skip'), () => hideStoryBriefing());
  mini.addEventListener('pointerdown', minimapClick);
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  // 点战场 = 收起面板，但这一下照常生效（选兵 / 下达移动指令）
  canvas.addEventListener('touchstart', e => {
    if (!TOUCH_UI) return;
    hideCardHint();
    if (S.placing || S.superAim || S.miniAim || S.forceAim) return;
    if (drawerIsOpen() || minimapIsOpen()) collapseTouchPanels();
  }, { capture: true, passive: true });

  // 抽屉自己的【收起】【隐藏】按钮 + 悬浮球
  bindPress($('#drawer-close'), () => { setDrawer(false); Sound.play('ui'); });
  bindPress($('#drawer-fold'), () => setTabsFolded(true));
  bindPress($('#btn-codex'), () => openCodex());
  /* —— P2P 联机大厅 —— */
  const netModal = $('#net-modal');
  const openNet = () => { if (netModal) { netModal.hidden = false; rAF2(() => netModal.classList.add('show')); } };
  const closeNet = () => { if (netModal) { netModal.classList.remove('show'); setTimeout(() => netModal.hidden = true, 240); } };
  bindPress($('#btn-net'), openNet);
  bindPress($('#net-close'), closeNet);
  $$('#net-tabs [data-nt]').forEach(t => t.addEventListener('pointerdown', e => {
    e.preventDefault();
    $$('#net-tabs [data-nt]').forEach(x => x.classList.toggle('active', x === t));
    const host = t.dataset.nt === 'host';
    const hb = $('#net-host-pane'); const gb = $('#net-guest-pane');
    if (hb) hb.hidden = !host; if (gb) gb.hidden = host;
  }));
  const delaySel = $('#net-delay');
  if (delaySel) delaySel.addEventListener('change', () => IronCrown.net.setDelay(parseInt(delaySel.value, 10)));
  /* —— 房间号联机 —— */
  bindPress($('#room-create'), async () => {
    $('#room-host-pane').hidden = true; $('#room-join-pane').hidden = true;
    netStatus('正在连接云信令…', false);
    try {
      const code = await IronCrown.net.hostRoom();
      const el = $('#room-code'); if (el) el.textContent = code;
      $('#room-host-pane').hidden = false;
      netStatus('房间已创建：把房间号发给朋友', false);
      Sound.play('ui');
    } catch (e) {
      netDegrade(e.message);
    }
  });
  bindPress($('#room-join-btn'), () => {
    $('#room-join-pane').hidden = false;
    $('#room-host-pane').hidden = true;
    const inp = $('#room-input'); if (inp) inp.focus();
  });
  bindPress($('#room-connect'), async () => {
    const inp = $('#room-input');
    const code = (inp && inp.value || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    if (code.length !== 6) { netStatus('房间号是 6 位，请检查', true); return; }
    netStatus('正在连接房间 ' + code + '…', false);
    try {
      await IronCrown.net.joinRoom(code);
      netStatus('已连接，等待对手开局…', false);
    } catch (e) {
      const m = e.message === 'room-not-found' ? '房间不存在或已满'
        : e.message === 'bad-code' ? '房间号格式不对'
        : e.message === 'peerjs-load-failed' ? '云信令组件加载失败'
        : '云信令暂时不可用';
      netStatus(m, true);
      toast(m, 'warn', 'scroll');
      if (e.message !== 'room-not-found') netDegrade(e.message);
    }
  });
  bindPress($('#room-copy'), () => {
    const code = ($('#room-code') || {}).textContent || '';
    if (!code || code === '------') return;
    const text = `【铁与王冠】联机房间号：${code}\n进入【联机 → 加入房间】输入即可开战。`;
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
    try { document.execCommand('copy'); } catch (_) {}
    toast('房间号已复制，去群里发吧', '', 'scroll');
  });
  bindPress($('#net-make-offer'), async () => {
    try {
      netStatus('正在收集网络候选…', false);
      const code = await IronCrown.net.createOffer();
      const ta = $('#net-offer'); if (ta) ta.value = code;
      netStatus('邀请码已生成：复制发给对手', false);
      Sound.play('ui');
    } catch (e) { netStatus('生成失败：' + (e.message === 'BAD_CODE' ? '代码识别失败' : e.message), true); }
  });
  bindPress($('#net-take-offer'), async () => {
    try {
      const code = ($('#net-peer-offer') || {}).value || '';
      if (!code.trim()) { netStatus('先粘贴对手的邀请码', true); return; }
      netStatus('正在生成应答码…', false);
      const ans = await IronCrown.net.acceptOffer(code);
      const ta = $('#net-answer'); if (ta) ta.value = ans;
      netStatus('应答码已生成：复制回传给对手', false);
    } catch (e) {
      const m = e.message === 'BAD_CODE' ? '没识别到有效代码，请把整段复制进来'
        : e.message === 'NO_PC' ? '请先点击「生成邀请码」或「加入房间」' : e.message;
      netStatus(m, true);
      toast(m, 'warn', 'scroll');
    }
  });
  bindPress($('#net-take-answer'), async () => {
    try {
      const code = ($('#net-peer-answer') || {}).value || '';
      if (!code.trim()) { netStatus('先粘贴对手的应答码', true); return; }
      await IronCrown.net.acceptAnswer(code);
      netStatus('已提交应答，等待连接建立…', false);
    } catch (e) {
      const m = e.message === 'NO_PC' ? '请先点击「生成邀请码」或「加入房间」'
        : e.message === 'BAD_CODE' ? '没识别到有效代码，请把整段复制进来' : e.message;
      netStatus(m, true);
      toast(m, 'warn', 'scroll');
    }
  });
  $$('.net-copy').forEach(btn => btn.addEventListener('pointerdown', e => {
    e.preventDefault();
    const ta = $(btn.dataset.copy);
    if (!ta || !ta.value) return;
    const kind = btn.dataset.copy === '#net-answer' ? 'answer' : 'offer';
    const text = Net.warText(ta.value, kind);
    ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
    toast(kind === 'answer' ? '应答码已复制（含战书）' : '战书已复制，去群里发吧', '', 'scroll');
  }));

  bindPress($('#btn-codex-close'), () => closeCodex());
  $$('#codex-tabs [data-cx]').forEach(t => t.addEventListener('pointerdown', e => {
    e.preventDefault();
    $$('#codex-tabs [data-cx]').forEach(x => x.classList.toggle('active', x === t));
    renderCodex(t.dataset.cx); Sound.play('ui');
  }));
  const bb = $('#box-bar');
  if (bb) bb.addEventListener('pointerdown', e => {
    const btn = e.target.closest('[data-cmd]');
    if (!btn) return;
    e.preventDefault(); e.stopPropagation();
    const k = btn.dataset.cmd;
    if (k === 'stop') { stopSelected(); S.touchCmd = null; hideBoxBar(); buzz(25); return; }
    if (k === 'cancel') { S.touchCmd = null; hideBoxBar(); Sound.play('ui'); return; }
    if (S.touchCmd === k) { S.touchCmd = null; hideBoxBar(); Sound.play('ui'); return; }  // 再点同键=取消
    S.touchCmd = k;                    // 'move' | 'attack'，保持到主动取消
    showBoxBar();
    toast(k === 'move' ? '连续走位：点地图移动，再点【移动】取消' : '连续攻击移动：点地图指定，再点【攻击】取消', '', 'sword');
    Sound.play('ui');
  }, true);
  bindPress($('#drawer-ball'), () => setTabsFolded(false));
  const mpEl = minimapEl();
  if (mpEl) mpEl.addEventListener('pointerdown', e => {
    if (!TOUCH_UI) return;
    const open = minimapIsOpen();
    if (!open) {
      // 折叠态：整个小方块都是「展开」热区
      e.preventDefault(); e.stopPropagation();
      setMiniMap(true);
      return;
    }
    if (e.target.closest && e.target.closest('.minimap-head')) {
      e.preventDefault(); e.stopPropagation();
      setMiniMap(false);
    }
  }, true);
  canvas.addEventListener('touchstart', e => { if (TOUCH_UI) { e.preventDefault(); onTouchStart(e); } }, { passive: false });
  canvas.addEventListener('touchmove', e => { if (TOUCH_UI) { e.preventDefault(); onTouchMove(e); } }, { passive: false });
  canvas.addEventListener('touchend', e => { if (TOUCH_UI) { e.preventDefault(); onTouchEnd(e); } }, { passive: false });
  canvas.addEventListener('touchcancel', () => { touchPts.clear(); pinchStart = null; S.panning = null; touchHold = null; S.drag = null; clearTimeout(longPressTimer); });
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointerleave', () => { S.mouse.inside = false;
    const tt = document.getElementById('terrain-tip'); if (tt) tt.hidden = true; els.cursorTip.classList.remove('show'); });
  canvas.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('contextmenu', e => e.preventDefault());
  window.addEventListener('resize', resize);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', e => { S.keys[e.key.toLowerCase()] = false; });
  window.addEventListener('blur', () => { S.keys = {}; S.mouse.inside = false; });
}
const touchPts = new Map();
let pinchStart = null, longPressTimer = null;
/* 触屏长按框选：按住空地 0.3 秒进入框选态，拖动画绿框，松手选中 */
const TOUCH_HOLD_MS = 300;
const TOUCH_SLOP_PX = 8;
let touchHold = null;          // {x, y, id, armed}
function touchMid() {
  const a = [...touchPts.values()];
  if (!a.length) return { x: 0, y: 0, d: 0 };
  const x = a.reduce((n, q) => n + q.x, 0) / a.length;
  const y = a.reduce((n, q) => n + q.y, 0) / a.length;
  const d = a.length > 1 ? Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) : 0;
  return { x, y, d };
}
function onTouchStart(e) {
  if (S.mode !== 'playing') return;
  for (const t of e.changedTouches) touchPts.set(t.identifier, { x: t.clientX, y: t.clientY });
  if (touchPts.size === 2) {
    S.drag = null;
    touchHold = null;
    clearTimeout(longPressTimer);
    const m = touchMid();
    pinchStart = { d: m.d, z: S.cam.z, cx: m.x, cy: m.y };
    return;
  }
  if (touchPts.size > 2) return;
  const t = e.changedTouches[0];
  S.panning = { x: t.clientX, y: t.clientY, moved: false };
  clearTimeout(longPressTimer);
  touchHold = null;
  // 放置/瞄准/抽屉展开时不抢手势
  if (S.placing || S.superAim || S.miniAim || S.forceAim) return;
  if (drawerIsOpen() || minimapIsOpen()) return;
  const cr = canvas.getBoundingClientRect();
  // 只认「真的落在画布上」的起手：抽屉/小地图上的长按绝不能被当成框选
  if (document.elementFromPoint(t.clientX, t.clientY) !== canvas) return;
  const lx = t.clientX - cr.left, ly = t.clientY - cr.top;
  const hit = pickAt(lx, ly);
  // 只有按在空地上才可能是框选；按到单位/建筑/金矿保持点选手感
  if (hit) return;
  touchHold = { x: t.clientX, y: t.clientY, id: t.identifier, armed: false };
  longPressTimer = setTimeout(() => {
    if (!touchHold || !S.panning || S.panning.moved) return;
    touchHold.armed = true;
    S.panning = null;                       // 交给框选，期间绝不平移
    S.drag = { sx: touchHold.x, sy: touchHold.y, active: false, touch: true, add: false };
    S.mouse.x = touchHold.x - cr.left;
    S.mouse.y = touchHold.y - cr.top;
    Sound.play('ui');
  }, TOUCH_HOLD_MS);
}
function onTouchMove(e) {
  if (S.mode !== 'playing') return;
  for (const t of e.changedTouches) if (touchPts.has(t.identifier)) touchPts.set(t.identifier, { x: t.clientX, y: t.clientY });
  if (pinchStart && touchPts.size >= 2) {
    const m = touchMid();
    if (pinchStart.d > 4) {
      const z = clamp(pinchStart.z * (m.d / pinchStart.d), .62, 1.55);
      S.cam.x = m.x - (m.x - S.cam.x) * (z / S.cam.z);
      S.cam.y = m.y - (m.y - S.cam.y) * (z / S.cam.z);
      S.cam.z = z; clampCamera();
    }
    return;
  }
  // 长按框选态：只拉框，不动镜头
  if (S.drag && S.drag.touch && touchPts.size === 1) {
    const t = e.changedTouches[0];
    const cr = canvas.getBoundingClientRect();
    S.mouse.x = t.clientX - cr.left;
    S.mouse.y = t.clientY - cr.top;
    if (Math.hypot(t.clientX - S.drag.sx, t.clientY - S.drag.sy) > TOUCH_SLOP_PX) S.drag.active = true;
    return;
  }
  // 还没到 0.3 秒就明显位移 = 玩家在平移，取消框选待定
  if (touchHold && !touchHold.armed) {
    const t = e.changedTouches[0];
    if (Math.hypot(t.clientX - touchHold.x, t.clientY - touchHold.y) > TOUCH_SLOP_PX) {
      clearTimeout(longPressTimer);
      touchHold = null;
    }
  }
  if (S.panning && touchPts.size === 1) {
    const t = e.changedTouches[0];
    const dx = t.clientX - S.panning.x, dy = t.clientY - S.panning.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) S.panning.moved = true;
    S.cam.x += dx; S.cam.y += dy;
    S.panning.x = t.clientX; S.panning.y = t.clientY;
    clampCamera();
  }
}
function onTouchEnd(e) {
  const wasSingle = touchPts.size === 1;
  for (const t of e.changedTouches) touchPts.delete(t.identifier);
  clearTimeout(longPressTimer);
  // 松手：框选结算
  if (S.drag && S.drag.touch) {
    const d = S.drag;
    S.drag = null;
    touchHold = null;
    S.panning = null;
    if (d.active) {
      dragSelect({ sx: d.sx, sy: d.sy, add: false });
      const n = S.selected.length;
      if (n) {
        toast('已选中 ' + n + ' 个单位', '', 'sword');
        showBoxBar();
        buzz(30);
      }
      Sound.play('ui');
    }
    return;
  }
  touchHold = null;
  if (touchPts.size === 0) pinchStart = null;
  if (!wasSingle || !S.panning || S.panning.moved) { S.panning = null; return; }
  // tap
  const t = e.changedTouches[0];
  S.panning = null;
  const r = canvas.getBoundingClientRect();
  const sx = t.clientX - r.left, sy = t.clientY - r.top;
  S.mouse.x = sx; S.mouse.y = sy;
  const hit = pickAt(sx, sy);
  if (S.placing) {
    // onPointerMove normally tracks the placement tile, but it ignores touch,
    // so derive the tile from the tap before placing.
    const d = B[S.placing.type];
    const w = screenToWorld(sx, sy);
    S.placing.tx = Math.round(w.x - d.w / 2);
    S.placing.ty = Math.round(w.y - d.d / 2);
    S.placing.valid = canPlace(S.placing.type, S.placing.tx, S.placing.ty);
    placeBuilding();
    return;
  }
  if (S.superAim) { castSuperAt(t.clientX, t.clientY); return; }
  if (S.miniAim) { const w = screenToWorld(sx, sy); applyMiniAt(w.x, w.y); return; }
  // 框选后按下的「移动 / 攻击」：下一次点地图执行
  if (S.touchCmd && S.selected.length) {
    const mode = S.touchCmd;     // 保持模式：可以连续点地图走位
    const w = screenToWorld(sx, sy);
    runWheelCommand(mode === 'attack' ? 'attack' : 'move', w);
    showBoxBar();
    return;
  }
  const spies = S.selected.filter(u => u.type === 'spy' && u.hp > 0 && !u.garrisoned);
  if (spies.length && hit && hit.type === 'building' && hit.ref.team === ENEMY) { attemptInfiltrate(spies[0], hit.ref); return; }
  if (hit && hit.type === 'unit' && hit.ref.team === PLAYER) { selectAt(sx, sy, false); return; }
  if (hit && hit.type === 'building' && hit.ref.team === PLAYER) { selectAt(sx, sy, false); return; }
  if (hit && (hit.type === 'gold' || (hit.ref && hit.ref.team !== PLAYER))) { commandAt(sx, sy); return; }
  if (S.selected.length) {
    commandAt(sx, sy);          // 空地 = 攻击移动指令
    clearSelection();           // 随后立刻收起选中信息，把画面还给战场
    return;
  }
  clearSelection();
}
function onPointerDown(e) {
  // Touch is handled end-to-end by onTouchStart/onTouchMove/onTouchEnd. Chromium fires
  // pointerup *before* touchend, so letting the pointer handlers touch S.panning here
  // would clear it and make onTouchEnd skip every tap (no select, no command).
  if (e.pointerType === 'touch') return;
  if (S.mode !== 'playing' || S.paused) return;
  if (e.button === 1) {
    e.preventDefault();
    S.panning = { x: e.clientX, y: e.clientY };
    canvas.style.cursor = 'grabbing';
    return;
  }
  if (e.button === 2) {
    S.drag = null;
    if (S.superAim) { S.superAim = false; canvas.style.cursor = 'default'; updateSuperUI(); return; }
    if (S.miniAim) { S.miniAim = false; canvas.style.cursor = 'default'; updateSuperUI(); return; }
    if (S.forceAim) { S.forceAim = false; canvas.style.cursor = 'default'; return; }
    const r = canvas.getBoundingClientRect();
    // 右键短按 = 攻击移动（原行为）；长按 0.3s = 环形指令盘
    S.rmb = { sx: e.clientX - r.left, sy: e.clientY - r.top, cx: e.clientX, cy: e.clientY, t: performance.now() };
    openWheelSoon();
    return;
  }
  if (e.button !== 0) return;
  if (S.miniAim) {
    const r = canvas.getBoundingClientRect();
    const w = screenToWorld(e.clientX - r.left, e.clientY - r.top);
    applyMiniAt(w.x, w.y);
    return;
  }
  if (S.forceAim) {
    const r = canvas.getBoundingClientRect();
    forceAttackAt(e.clientX - r.left, e.clientY - r.top);
    return;
  }
  if (S.superAim) { castSuperAt(e.clientX, e.clientY); return; }
  if (S.placing) { placeBuilding(); return; }
  if (!S.mouse.inside) {
    const r = canvas.getBoundingClientRect();
    S.mouse.x = e.clientX - r.left; S.mouse.y = e.clientY - r.top;
  }
  S.drag = { sx: e.clientX, sy: e.clientY, active: false, add: e.shiftKey };
}
const TERRAIN_TIPS = {
  highland: '高地：远程射程 +1',
  marsh: '沼泽：移速 -20%（重甲 -40%）',
  ash: '灰烬：伤害 +10%，每秒 -1 生命',
  throne: '王座：全队每 5 秒回 2 生命'
};
function updateTerrainTip(w, cx, cy) {
  const el = document.getElementById('terrain-tip');
  if (!el) return;
  const tip = (S.selected.length || S.selectedBuilding) ? TERRAIN_TIPS[terrainAt(w.x, w.y)] : null;
  if (!tip) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = tip;
  el.style.left = (cx + 16) + 'px';
  el.style.top = (cy + 18) + 'px';
}
function onPointerMove(e) {
  if (TOUCH_UI && e.pointerType === 'touch') return;
  const r = canvas.getBoundingClientRect();
  S.mouse.x = e.clientX - r.left; S.mouse.y = e.clientY - r.top; S.mouse.inside = true;
  const w = screenToWorld(S.mouse.x, S.mouse.y);
  S.mouse.wx = w.x; S.mouse.wy = w.y;
  if (!S.placing) updateTerrainTip(w, e.clientX, e.clientY);
  if (S.panning) {
    S.cam.x += e.clientX - S.panning.x; S.cam.y += e.clientY - S.panning.y;
    S.panning.x = e.clientX; S.panning.y = e.clientY; clampCamera();
    return;
  }
  if (S.drag) {
    if (Math.hypot(e.clientX - S.drag.sx, e.clientY - S.drag.sy) > 5) S.drag.active = true;
  }
  if (S.placing) {
    const d = B[S.placing.type];
    S.placing.tx = Math.round(w.x - d.w / 2);
    S.placing.ty = Math.round(w.y - d.d / 2);
    S.placing.valid = canPlace(S.placing.type, S.placing.tx, S.placing.ty);
    els.cursorTip.textContent = S.placing.valid
      ? `${d.name} · 左键建造`
      : (!playerHasKeep() ? '先展开基地车' : (withinBuildRadius(S.placing.type, S.placing.tx, S.placing.ty) ? '无法在此建造' : '需靠近己方建筑'));
    els.cursorTip.classList.add('show');
    els.cursorTip.style.left = (e.clientX + 16) + 'px';
    els.cursorTip.style.top = (e.clientY + 18) + 'px';
    canvas.style.cursor = 'crosshair';
    return;
  }
  if (S.superAim) {
    els.cursorTip.textContent = '天火圣裁 · 左键落下';
    els.cursorTip.classList.add('show');
    els.cursorTip.style.left = (e.clientX + 16) + 'px';
    els.cursorTip.style.top = (e.clientY + 18) + 'px';
    canvas.style.cursor = 'crosshair';
    return;
  }
  if (S.forceAim) {
    els.cursorTip.textContent = '强制攻击 · 左键选择目标（含友军）';
    els.cursorTip.classList.add('show');
    els.cursorTip.style.left = (e.clientX + 16) + 'px';
    els.cursorTip.style.top = (e.clientY + 18) + 'px';
    canvas.style.cursor = 'crosshair';
    return;
  }
  // hover info
  const hit = pickAt(S.mouse.x, S.mouse.y);
  if (hit) {
    let txt = '';
    const hasSpy = S.selected.some(u => u.type === 'spy');
    if (hasSpy && hit.type === 'building' && hit.ref.team === ENEMY) {
      const m = S.spyMission || 'gold';
      txt = '可潜入 · ' + SPY_MISSIONS[m].label
        + (m === 'gold' ? '（+' + Math.min(spyLootFor(hit.ref), Math.round(S.enemyChest || 0)) + '）' : '');
    }
    else if (hit.type === 'unit') txt = `${uname(hit.ref)} · ${Math.ceil(hit.ref.hp)} HP`;
    else if (hit.type === 'building') txt = `${bname(hit.ref)} · ${Math.ceil(hit.ref.hp)} HP`;
    else txt = `金矿 · 剩余 ${Math.ceil(hit.ref.amount)}`;
    els.cursorTip.textContent = txt;
    els.cursorTip.classList.add('show');
    els.cursorTip.style.left = (e.clientX + 16) + 'px';
    els.cursorTip.style.top = (e.clientY + 18) + 'px';
    canvas.style.cursor = hit.ref.team === ENEMY ? 'crosshair' : 'pointer';
    S.hover = hit;
  } else {
    els.cursorTip.classList.remove('show');
    canvas.style.cursor = 'default';
    S.hover = null;
  }
}
function onPointerUp(e) {
  if (e.button === 2 && S.rmb) {
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    // 面板已弹出：按松开位置执行
    if (S.wheelOpen) {
      const idx = wheelPickAt(e.clientX, e.clientY);
      hideWheel();
      if (idx >= 0 && WHEEL_CMDS[idx]) {
        const w = screenToWorld(sx, sy);
        runWheelCommand(WHEEL_CMDS[idx].k, w);
      }
      return;
    }
    hideWheel();
    attackMoveAt(sx, sy);          // 短按：保持原行为
    return;
  }
  if (e.pointerType === 'touch') return;   // onTouchEnd finishes touch taps; keep S.panning for it
  if (S.superAim || S.miniAim || S.forceAim) { S.drag = null; return; }
  if (S.panning) { S.panning = null; canvas.style.cursor = 'default'; return; }
  if (!S.drag) return;
  const d = S.drag;
  S.drag = null;
  if (S.mode !== 'playing' || S.paused) return;
  if (d.active) { dragSelect(d); return; }
  const r = canvas.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  const hit = pickAt(sx, sy);
  if (hit && hit.type === 'building' && S.selected.length && canGarrisonBuilding(hit.ref)) {
    if (tryGarrison(S.selected, hit.ref)) return;
  }
  if (S.selectedBuilding && isProducer(S.selectedBuilding) && !S.selected.length && !hit) {
    setRally(S.selectedBuilding, sx, sy);
    return;
  }
  if (hit && hit.type === 'unit' && hit.ref.team === PLAYER) selectAt(sx, sy, e.shiftKey);
  else if (hit && hit.type === 'building' && hit.ref.team === PLAYER) selectAt(sx, sy, false);
  else if (hit && (hit.type === 'gold' || (hit.ref && hit.ref.team !== PLAYER))) commandAt(sx, sy);
  else if (S.selected.length) { tutEmit('groundClick', {}); clearSelection(); }
  else selectAt(sx, sy, e.shiftKey);
}
function onWheel(e) {
  if (S.mode !== 'playing') return;
  e.preventDefault();
  const old = S.cam.z;
  const z = clamp(old * (e.deltaY < 0 ? 1.1 : .9), .62, 1.55);
  const mx = e.clientX, my = e.clientY;
  S.cam.x = mx - (mx - S.cam.x) * (z / old);
  S.cam.y = my - (my - S.cam.y) * (z / old);
  S.cam.z = z; clampCamera();
}
function toggleMute() {
  S.muted = !S.muted;
  Sound.enabled = !S.muted;
  Voice.stopAll();
  if (Sound.master) Sound.master.gain.value = Sound.enabled ? .45 : 0;
  $('#btn-sound').classList.toggle('muted', S.muted);
  $('#btn-sound use').setAttribute('href', S.muted ? '#i-mute' : '#i-sound');
  if (!S.muted) { Sound.init(); Sound.master && (Sound.master.gain.value = .45); Sound.play('ui'); }
}
function onKeyDown(e) {
  const k = e.key.toLowerCase();
  if (k === 'enter' && S.mode === 'menu') { startGame(); return; }
  if (k === 'p') { togglePause(); return; }
  if (k === 'm') { toggleMute(); return; }
  if (k === 'e') { if (S.mode === 'playing' && !S.paused) stopSelected(); return; }
  if (k === 'y') { if (!S.paused) requestSupport(); return; }
  if (k === 'escape') {
    if (S.forceAim) { S.forceAim = false; canvas.style.cursor = 'default'; return; }
    if (S.superAim) { S.superAim = false; canvas.style.cursor = 'default'; updateSuperUI(); return; }
    if (S.placing) { cancelPlacement(); return; }
    if (S.drag) { S.drag = null; return; }
    if (S.mode === 'ended') return;
    if (S.selected.length || S.selectedBuilding || S.inspect) { clearSelection(); return; }
    return;
  }
  if (S.mode !== 'playing' || S.paused) return;
  if (k === 'tab' && !e.ctrlKey) {
    e.preventDefault();
    const order = ['build', 'units', 'defense', 'siege', 'tech'];
    S.tab = order[(order.indexOf(S.tab) + 1) % order.length];
    renderTabs(); renderCards(); hideTooltip(); Sound.play('ui');
    return;
  }
  if (/^[1-9]$/.test(k) && (e.ctrlKey || e.altKey || e.shiftKey)) {
    e.preventDefault();
    const n = parseInt(k);
    if (e.ctrlKey && e.shiftKey) assignControlGroup(n, true);
    else if (e.ctrlKey) assignControlGroup(n);
    else if (e.altKey) recallControlGroup(n);
    else if (e.shiftKey) { const key = TABS[S.tab][n - 1]; if (key) onCard(key); }
    return;
  }
  if (e.ctrlKey && k === 'a') {
    e.preventDefault();
    selectAllArmy();
    return;
  }
  if (k === 'f') { selectAllArmy(); return; }
  if (k === 'q') {
    if (!S.selected.length) return;
    const c = viewCenter();
    if (S.mouse.inside) attackMoveAt(S.mouse.x, S.mouse.y);
    else attackMoveAt(c.x, c.y);
    return;
  }
  if (k === 'h' || k === 'home') { centerMainKeep(); return; }
  if (k === 't') {
    if (!S.selected.length) { toast('先选择部队再使用强制攻击', 'warn', 'sword'); return; }
    S.forceAim = !S.forceAim;
    canvas.style.cursor = S.forceAim ? 'crosshair' : 'default';
    toast(S.forceAim ? '强制攻击：左键选择任意单位或建筑（包括友军），右键取消' : '已取消强制攻击', '', 'sword');
    return;
  }
  if (k === 'v') { tryMilitia(); return; }
  if (k === 'r' && S.selectedBuilding) { repairBuilding(S.selectedBuilding); return; }
  if (k === 'g' && S.selectedBuilding) { ungarrison(S.selectedBuilding); return; }
  if (k === 'delete' && S.selectedBuilding) {
    e.preventDefault();
    sellBuilding(S.selectedBuilding);
    return;
  }
  if (k === '+' || k === '=' || k === '-' || k === '_') {
    e.preventDefault();
    zoomCamera(k === '+' || k === '=' ? 1.12 : .89);
    return;
  }
  if (k === ' ') {
    e.preventDefault();
    centerMainKeep();
    return;
  }
  if (k in TAB_KEYS) { S.tab = TAB_KEYS[k]; renderTabs(); renderCards(); return; }
  if (/^[1-5]$/.test(k)) {
    const tab = TAB_ORDER[parseInt(k, 10) - 1];
    if (tab && tab !== S.tab) {
      S.tab = tab;
      renderTabs(); renderCards(); hideTooltip();
      toast('页签：' + TAB_LABELS[tab], '', 'scroll');
      Sound.play('ui');
    }
    return;
  }
  if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
    S.keys[k] = true;
    e.preventDefault();
  }
}

/* ------------- flow ------------- */
function playIntroToasts() {
  const L = currentLevel();
  // 竖屏第一次开局用轻量 Toast 替代原来的中央大黑框
  if (TOUCH_UI) {
    let shown = false;
    try { shown = sessionStorage.getItem('ic.touchTip') === '1'; } catch (_) {}
    if (!shown) {
      try { sessionStorage.setItem('ic.touchTip', '1'); } catch (_) {}
      setTimeout(() => toast('横屏视野更宽 · 单指拖动移动视角 · 双指缩放', '', 'scroll'), 320);
    }
  }
  if (S.run === 'skirmish') {
    setTimeout(() => toast(`遭遇战 · ${(MAP_THEMES[S.mapTheme] || MAP_THEMES.border).name}｜起始金币 ${S.gold}｜初始步兵 ${(S.skirmish && S.skirmish.inf) || 0}｜超级武器${S.supersEnabled ? '启用' : '禁用'}`, 'warn', 'shield'), 700);
    setTimeout(() => toast('摧毁敌方主堡即可取胜；地图上会刷新奖励箱，派兵去捡。', '', 'scroll'), 1700);
    if (S.allyEnabled) setTimeout(() => toast('青杉盟军已在远处建立营地：他们会自行出兵、进攻黑鸦，并共享视野。', '', 'shield'), 3200);
    return;
  }
  setTimeout(() => toast(`第${CN_NUM[S.campaignLevel + 1]}章 · ${L.name}｜地图：${(MAP_THEMES[S.mapTheme] || MAP_THEMES.border).name}｜敌军特质：${L.trait}`, 'warn', 'shield'), 600);
  setTimeout(() => toast('地形：水域不可通行，沼泽减速，道路加速；建造需靠近己方建筑。', '', 'scroll'), 1700);
  setTimeout(() => toast('开局没有主堡和农民，金币 1200：先选基地车展开主堡，再从主堡训练农民。', '', 'coin'), 2800);
  setTimeout(() => toast('步兵可进驻农舍/大教堂；驻军弓手会从窗口射击。', '', 'shield'), 3800);
  setTimeout(() => toast('战争迷雾已笼罩战场：只有我军视野内可见，派兵侦察。', '', 'scroll'), 4700);
  setTimeout(() => toast('基地车已就绪：选中后点击「部署为基地」，可在远处展开新主堡；工坊也能继续制造。', '', 'workshop'), 5600);
  if (S.allyEnabled) setTimeout(() => toast('青杉盟军已在远处建立营地：他们会自行出兵、进攻黑鸦，并共享视野。', '', 'shield'), 6400);
}
let briefTyper = null;
function typeBriefing(paras) {
  const host = $('#story-body');
  if (!host) return;
  host.innerHTML = paras.map(() => '<p></p>').join('');
  const nodes = [...host.querySelectorAll('p')];
  if (briefTyper) { clearInterval(briefTyper); briefTyper = null; }
  let pi = 0, ci = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    nodes.forEach((n, i) => { n.textContent = paras[i]; });
    const caret = host.querySelector('.caret');
    if (caret) caret.remove();
    if (briefTyper) { clearInterval(briefTyper); briefTyper = null; }
    S.briefDone = true;
  };
  S.briefDone = false;
  S.briefFinish = finish;
  const allDone = () => nodes.every((n, i) => n.textContent.length >= paras[i].length);
  briefTyper = setInterval(() => {
    if (finished) return;
    if (allDone()) { finish(); return; }        // 看门狗：全部打完就一定收尾
    if (pi >= paras.length) { finish(); return; }
    const text = paras[pi];
    if (ci < text.length) {
      ci = Math.min(text.length, ci + 2);
      nodes[pi].textContent = text.slice(0, ci);
      if (ci % 6 === 0) Sound.play('type');
      if (ci >= text.length) { pi++; ci = 0; }
    } else { pi++; ci = 0; }
    if (allDone()) finish();
  }, 34);
}
function briefComplete() {
  if (S.briefFinish) S.briefFinish();
}
function showStoryBriefing() {
  const st = STORY[S.campaignLevel];
  if (!st) { S.mode = 'playing'; return; }
  S.mode = 'briefing';
  const n = S.campaignLevel + 1;
  const scr = $('#story-screen');
  if (!scr) { S.mode = 'playing'; playIntroToasts(); return; }
  const L = currentLevel();
  $('#story-kicker').textContent = `第 ${CN_NUM[n] || n} 章 · 赤蔷薇纪年 · 加密传输`;
  $('#story-title').textContent = L.name;
  $('#brief-trait').textContent = `敌军特质 · ${L.trait}`;
  const fromEl = $('#brief-from');
  const sigEl = $('#brief-signal');
  if (fromEl) fromEl.textContent = st.from || '前线指挥部';
  if (sigEl) sigEl.textContent = st.signal || '信号 · 稳定';
  $('#story-objective').textContent = st.objective;
  scr.hidden = false;
  scr.classList.remove('show');
  requestAnimationFrame(() => scr.classList.add('show'));
  typeBriefing(st.intro);
  Sound.play('radioOpen');
  Music.horn();                       // 简报：沉重的低音号角
  Speech.say(st.intro.join(''));      // 分句播报（带情绪起伏）
  S.briefQuake = true;
  const bx = document.querySelector('.briefing');
  if (bx) bx.classList.add('quake');
}
/* pointerdown 给手感，click 给键盘与自动化；两者只触发一次 */
function bindPress(el, fn) {
  if (!el) return;
  let lastPointer = 0;
  el.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    lastPointer = performance.now();
    fn(e);
  });
  el.addEventListener('click', e => {
    if (performance.now() - lastPointer < 500) return;
    fn(e);
  });
}
/* 燃烧的赤蔷薇战旗特写：淡入 → 停留 → 淡出 → 进战场 */
function playBannerWipe() {
  const el = document.getElementById('banner-wipe');
  if (!el) { Music.drums(); return; }
  el.hidden = false;
  el.classList.remove('out');
  void el.offsetWidth;
  el.classList.add('in');
  Sound.play('horn');
  setTimeout(() => {
    el.classList.add('out');
    Music.battle();                   // 进战场：军鼓 + 铜管
    setTimeout(() => { el.hidden = true; el.classList.remove('in', 'out'); }, 620);
  }, 1050);
}
function bindBriefingOnce() {
  if (bindBriefingOnce._done) return;
  bindBriefingOnce._done = true;
  const scr = $('#story-screen');
  if (!scr) return;
  // 点击任意处：没打完就立刻打完，打完了就不再拦截（按钮各管各的）
  scr.addEventListener('pointerdown', e => {
    if (S.mode !== 'briefing') return;
    if (e.target.closest && e.target.closest('button')) return;
    if (S.briefDone) return;
    e.preventDefault();
    briefComplete();
    Sound.play('radioClose');
  }, true);
  window.addEventListener('keydown', e => {
    if (S.mode !== 'briefing') return;
    if (e.key === 'Escape') { e.preventDefault(); hideStoryBriefing(); return; }
    if (e.key === 'Enter') { e.preventDefault(); hideStoryBriefing(); return; }
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      if (!S.briefDone) { briefComplete(); Sound.play('radioClose'); }
      return;
    }
    if (!S.briefDone) { briefComplete(); }
  }, true);
}
function hideStoryBriefing() {
  if (briefTyper) { clearInterval(briefTyper); briefTyper = null; }
  Speech.cancel();
  Music.stop();
  S.briefQuake = false;
  const bx = document.querySelector('.briefing');
  if (bx) bx.classList.remove('quake');
  playBannerWipe();
  Sound.play('radioClose');
  const scr = $('#story-screen');
  if (scr) {
    scr.classList.remove('show');
    setTimeout(() => { scr.hidden = true; }, 320);
  }
  S.mode = 'playing';
  playIntroToasts();
}
function startGame() {
  S.startedAt = performance.now();     // 触屏上「开始」那一下的合成 click 会落到战场 UI 上
  Sound.init(); Sound.play('horn');
  clearToasts();
  // 全局难度已移除：改用每槽位难度；S.diffKey 仅作战役/兜底
  S.diffKey = S.diffKey || 'knight';
  S.allyEnabled = (S.slots || []).some(sl => sl && sl.owner === 'ai'
    && sl.team === playerTeamOf(S.slots));
  const modeTab = $$('#mode-tabs .mode-tab').find(b => b.classList.contains('active'));
  // 菜单里已没有「教学」页签；URL ?mode=tutorial 仍要在 autostart 时生效（自动化与回归用）
  const modeSel = modeTab ? modeTab.dataset.mode : (S.tutorial ? 'tutorial' : 'campaign');
  S.tutorial = modeSel === 'tutorial';
  S.tutPlan = S.tutorial ? 'skirmish' : null;
  S.tutStep = 0;
  S.run = (modeSel === 'skirmish' || modeSel === 'tutorial') ? 'skirmish' : 'campaign';
  if (S.run === 'skirmish' && !S.tutorial) {
    // Roster is validated before the world is thrown away, so a bad table never
    // costs the player their match.
    const issues = rosterIssues(S.slots);
    if (issues.length) {
      toast(issues[0], 'warn', 'shield');
      Sound.play('ui');
      return;
    }
  }
  if (S.run === 'skirmish') {
    const gb = $$('#sk-gold button').find(b => b.classList.contains('active'));
    const ib = $$('#sk-inf button').find(b => b.classList.contains('active'));
    const st = $('#sk-super');
    const ps = (S.slots || []).find(sl => sl && sl.owner === 'player');
    const mb = $$('#sk-map button').find(b => b.classList.contains('active'));
    S.skirmish = {
      gold: gb ? parseInt(gb.dataset.gold, 10) : 2000,
      inf: ib ? parseInt(ib.dataset.inf, 10) : 4,
      supers: st ? st.classList.contains('active') : true,   // 无开关时默认启用
      faction: (ps && ps.faction) || 'rose',
      map: mb ? mb.dataset.map : 'random'
    };
  } else S.skirmish = null;
  if (S.tutorial) S.skirmish = { gold: 1200, inf: 0, supers: false, faction: 'rose', map: 'border' };
  updateCampaignUI();
  resetWorld();
  if (S.tutorial) { tutReset(); renderTutorial(); }
  S.mode = 'playing'; S.paused = false;
  document.body.classList.remove('menu-mode');
  const st = $('#start-screen');
  st.classList.add('hidden-screen');
  setTimeout(() => { st.hidden = true; }, 560);
  renderTabs(); renderCards(); renderQueue(); updateSelectionPanel(true); updateHud(true);
  updateSuperUI();
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0);
  const focus = keep || S.units.find(u => u.team === PLAYER && u.type === 'baseVehicle' && u.hp > 0);
  if (focus) centerCamera(focus.x, focus.y, 1.04, true);
  // 战役第一章：第一次进入时自动挂上新手引导（完成后记在本地，不再打扰）
  if (S.run === 'campaign' && S.campaignLevel === 0) {
    let seen = false;
    try { seen = localStorage.getItem('ic.ch1guide') === '1'; } catch (_) {}
    if (!seen) {
      S.tutorial = true;
      S.tutPlan = 'campaign';
      tutReset();
      renderTutorial();
      toast('新手引导已开启：跟着左上角的任务走，随时可「关闭引导」', '', 'scroll');
    }
  }
  if (S.run === 'campaign') showStoryBriefing();
  else playIntroToasts();
  if (window.__dbgUpdate) window.__dbgUpdate();
}
function restartGame() {
  hidePause(); hideEndScreen();
  clearToasts();
  updateCampaignUI();
  const st = $('#start-screen'); st.hidden = true; st.classList.add('hidden-screen');
  Sound.play('horn');
  resetWorld();
  S.mode = 'playing'; S.paused = false;
  document.body.classList.remove('menu-mode');
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep' && b.hp > 0);
  const focus = keep || S.units.find(u => u.team === PLAYER && u.type === 'baseVehicle' && u.hp > 0);
  if (focus) centerCamera(focus.x, focus.y, 1.04, true);
  renderTabs(); renderCards(); renderQueue(); updateSelectionPanel(true); updateHud(true);
  updateSuperUI();
  toast(`重新挑战 · ${currentLevel().name}`, '', 'castle');
}
function goMenu() {
  Sound.init && Sound.play('ui');
  Music.stop(.4);
  setTimeout(() => { if (S.mode === 'menu' || S.mode === 'briefing') Music.menu(); }, 200);
  hidePause(); hideEndScreen();
  clearToasts();
  S.mode = 'menu'; S.paused = false;
  updateCampaignUI();
  resetWorld(); menuCamera();
  document.body.classList.add('menu-mode');
  const st = $('#start-screen');
  st.hidden = false; st.classList.remove('hidden-screen');
  updateHud(true);
}
function togglePause() {
  if (S.mode !== 'playing') return;
  S.paused = !S.paused;
  $('#pause-screen').hidden = !S.paused;
  $('#btn-pause').innerHTML = icon(S.paused ? 'play' : 'pause');
  if (!S.paused) Sound.play('ui');
}
function hidePause() { S.paused = false; $('#pause-screen').hidden = true; $('#btn-pause').innerHTML = icon('pause'); }
function clearToasts() { if (els.toasts) els.toasts.innerHTML = ''; hideTooltip(); els.cursorTip.classList.remove('show'); }
function endGame(win) {
  try { Music.stop(1.4); } catch (_) {}
  if (S.tutorial) {
    S.tutorial = false;
    try { localStorage.setItem('ic.ch1guide', '1'); } catch (_) {}
    renderTutorial();
  }
  if (S.mode === 'ended') return;
  S.mode = 'ended'; S.paused = false; S.placing = null; S.forceAim = false; S.lastWin = !!win;
  $('#placement-hint').hidden = true;
  canvas.style.cursor = 'default';
  clearTimeout(S.bannerTimer);
  if (els.banner) els.banner.classList.remove('show');
  setTimeout(() => showEndScreen(win), 850);
}

/* ------------- loop ------------- */
let last = performance.now();
let miniLast = 0;
const TICK = 1 / 20;          // 逻辑固定 20Hz
const MAX_STEPS = 5;          // 单帧最多补 5 步，防止卡顿后的死亡螺旋
let __acc = 0;
function loop(now) {
  const dt = Math.min(.25, (now - last) / 1000);
  last = now;
  if (Net.online) {
    // 联机：完全由 Net.step() 驱动，rAF 只负责渲染
    __rngMode = 'sim';
    let guard = 0;
    try {
      while (Net.step() && guard++ < 2) { /* 屏障不满足即停 */ }
    } catch (e) { console.warn('[NET] step error', e && e.message); }
    __rngMode = 'vis';
  } else if ((S.mode === 'playing' || S.mode === 'spectating') && !S.paused) {
    __acc += dt;
    const speed = S.devSpeed || 1;
    let steps = 0;
    while (__acc >= TICK && steps < MAX_STEPS * speed) {
      __rngMode = 'sim';          // 只有模拟期间消耗模拟流
      update(TICK);
      __rngMode = 'vis';
      __acc -= TICK;
      steps++;
    }
    if (steps >= MAX_STEPS * speed) __acc = 0;
  } else {
    __rngMode = 'vis';
    updateParticles(dt);
    updateCamera(dt);
  }
  render(now);
  if (now - miniLast > 70) { miniLast = now; renderMinimap(); }
  requestAnimationFrame(loop);
}

/* ===== 10. BOOT & DEBUG ===== */
/* ------------- boot ------------- */
document.body.classList.add('menu-mode');
resize();
resetWorld();
menuCamera();
updateCampaignUI();
bindUI();
renderTabs(); renderCards(); renderQueue(); updateSelectionPanel(true); updateHud(true);
$('#pause-screen').hidden = true;
$('#end-screen').hidden = true;
$('#placement-hint').hidden = true;
$('#btn-pause').innerHTML = icon('pause');
requestAnimationFrame(loop);

// 轻量调试接口（也方便自动化验收）
window.IronCrown = {
  state: S,
  start: startGame,
  restart: restartGame,
  end: endGame,
  add: (type, team, x, y) => team === PLAYER ? addUnit(type, team, x, y) : addUnit(type, team, x, y),
  build: (type, x, y, team = PLAYER) => addBuilding(type, x, y, team),
  voice: Voice,
  sound: Sound,
  center: centerCamera,
  toWorld: (x, y) => screenToWorld(x, y),
  toScreen: (x, y) => worldToScreen(x, y),
  visible: (x, y) => isVisibleToPlayer(x, y),
  canPlace: (type, tx, ty, opts) => canPlace(type, tx, ty, opts),
  deployBase: (u) => deployBaseVehicle(u),
  soundState: () => (Sound.ac ? Sound.ac.state : 'none'),
  tutorial: () => ({
    active: !!S.tutorial, step: S.tutStep, total: tutSteps().length, plan: S.tutPlan || null,
    id: (tutSteps()[S.tutStep] || {}).id || null,
    elapsed: Math.round((S.tutT || 0) * 10) / 10,
    seen: Object.keys(S.tutSeen || {}), kills: S.tutKills || 0
  }),
  tutSkip: () => tutSkip(),
  superBuilding: () => (S.superKey && SUPERS[S.superKey]) ? SUPERS[S.superKey].building : null,
  damageStage: (b) => damageStageOf(b),
  music: () => Music.mode,
  audio: {
    play: (n) => Sound.play(n),
    volume: (v) => { if (v === undefined) return Sound.volume; Sound.setVolume(v); return Sound.volume; },
    mode: () => Music.mode,
    epic: (k) => Music.epic(k === undefined ? .5 : k),
    organ: () => Music.organ(),
    stop: () => Music.stop(),
    pitchCheck: () => Sound.master ? Math.round(Sound.master.gain.value * 100) / 100 : null,
    bgmVolume: (v) => { if (v === undefined) return Music.vol; Music.setVolume(v); return Music.vol; },
    battle: () => Music.battle(), peace: () => Music.peace(), menu: () => Music.menu(),
    intensity: (k) => Music.setIntensity(k)
  },
  hitTarget: (t, amount, src) => damage(t, amount, src),
  commandAt: (sx, sy) => commandAt(sx, sy),
  unload: (ship, x, y) => unloadTransport(ship, x, y),
  navalBlocked: (x, y, r) => navalBlocked(x, y, r === undefined ? .34 : r),
  terrainAt: (x, y) => terrainAt(x, y),
  canTarget: (a, t) => canTarget(a, t),
  airDefenseTick: (n) => { for (let i=0;i<n;i++) updateAirDefense(1/20); return true; },
  walkBlocked: (x, y, r) => walkBlocked(x, y, r === undefined ? .34 : r),
  tick: (n) => { const k = n === undefined ? 1 : n; for (let i = 0; i < k; i++) { __rngMode = 'sim'; update(1/20); } __rngMode = 'vis'; return S.tick; },
  seed: (n) => { if (n !== undefined) { S.seed = n | 0; seedRngs(S.seed); } return S.seed; },
  net: {
    warText: (code, kind) => Net.warText(code, kind),
    hostRoom: () => Net.hostRoom(),
    joinRoom: (c) => Net.joinRoom(c),
    makeRoomCode: () => makeRoomCode(),
    degradeReason: () => window.__ic && window.__ic.netDegraded || null,
    degradeTest: (r) => { netDegrade(r || 'test'); return true; },
    encode: (o) => Net.encode(o),
    extractCode: (t) => Net.extractCode(t),
    acceptAnswerRaw: (c) => Net.acceptAnswer(c),
    setDelay: (n) => { NET_DELAY = Math.max(1, Math.min(8, n | 0)); return NET_DELAY; },
    createOffer: () => Net.createOffer(),
    acceptOffer: (c) => Net.acceptOffer(c),
    acceptAnswer: (c) => Net.acceptAnswer(c),
    state: () => ({ online: Net.online, id: Net.id, tick: Net.tick, stall: Net.stall || 0, recv: Net.recv || 0, sent: Net.sent || 0, inbox: Object.keys(Net.inbox || {}).slice(0,8) }),
    log: () => Net.log || {},
    issueTrain: (t, n) => { const c = { a: 'train', type: t, n: n || 1 }; Net.issue(c); Net.stageLocal(c); return Net.tick + NET_DELAY; },
    issueMove: (x, y) => { const c = { a: 'move', x, y, ids: S.selected.map(u => u.id) }; Net.issue(c); Net.stageLocal(c); return Net.tick + NET_DELAY; },
    step: () => Net.step(),
    reset: () => Net.reset()
  },
  camp: {
    fire: (id) => { const ev = CAMP_EVENTS.find(e => e.id === id); if (!ev) return 'no-event'; campMark(id); ev.fire(); return 'ok'; },
    state: () => ({ fired: Object.keys(S.campFired || {}), poison: !!S.poison, cd: S.campCd ? Math.ceil(S.campCd.left) : 0 })
  },
  digest: () => {
    const q = (v) => Math.round(v * 100) / 100;
    const parts = [`t${S.tick || 0}`, `g${Math.round(S.gold)}`, `f${S.wave ? Math.round(S.wave.timer * 100) : 0}`];
    for (const u of [...S.units].sort((a, b) => (a.id || 0) - (b.id || 0)))
      parts.push(`u${u.id || 0}:${u.type}:${u.team}:${q(u.x)}:${q(u.y)}:${Math.round(u.hp)}:${(u.cargo || []).join('.')}`);
    for (const b of [...S.buildings].sort((a, b) => (a.id || 0) - (b.id || 0)))
      parts.push(`b${b.id || 0}:${b.type}:${b.team}:${q(b.x)}:${q(b.y)}:${Math.round(b.hp)}:${q(b.capProgress || 0)}`);
    const str = parts.join('|');
    let h = 0x811C9DC5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return { tick: S.tick || 0, hash: (h >>> 0).toString(16), len: str.length, rng: rngState() };
  },
  isUnlocked: (k) => isUnlocked(k),
  levels: () => LEVELS.map(l => ({ act: l.act, name: l.name, map: l.map })),
  renderChapters: (act) => { if (act) S.actTab = act; renderChapterGrid(); return document.querySelectorAll('#chapter-grid .chapter-card').length; },
  progress: () => campaignProgress(),
  setProgress: (n) => { setCampaignProgress(n); renderChapterGrid(); return campaignProgress(); },
  devSkip: () => { setCampaignProgress(campaignProgress() + 1); renderChapterGrid(); return campaignProgress(); },
  chapterEvents: () => CHAPTER_EVENTS.map(e => ({ c: e.c, at: e.at, t: e.t })),
  setChapter: (lv) => {
    S.campaignLevel = Math.max(0, Math.min(11, lv | 0));
    refreshUnlocked();
    return S.campaignLevel;
  },
  unlockAt: (lv, k) => {
    const old = S.campaignLevel; S.campaignLevel = lv; refreshUnlocked();
    const r = isUnlocked(k); S.campaignLevel = old; refreshUnlocked(); return r;
  },
  startChapter: (lv) => { IronCrown.setChapter(lv); S.run = 'campaign'; S.tutorial = false; startGame(); return S.mode; },
  tutGrant: () => { tutGrantAirstrike(); return S.superKey; },
  renderSlots: () => { try { renderSlotTable(); return 'ok'; } catch (e) { return 'ERR ' + e.message; } },
  tutDebug: () => { const st = tutSteps()[S.tutStep]; let done = null, err = null;
    try { done = tutStepDone(st); } catch (e) { err = String(e); }
    return { step: S.tutStep, id: st && st.id, kills: S.tutKills || 0,
      raiders: tutRaidersLeft(), done, err, mode: S.mode, active: !!S.tutorial }; },
  ttsOn: () => Speech.on,
  warFx: () => ({ spots: (S.warFx || []).length, dark: S.warDark || 0 }),
  buildingSize: (t) => (B[t] ? { w: B[t].w, d: B[t].d } : null),
  economy: {
    hud: () => updateHud(true),
    queue: (t) => queueBuilding(t),
    cancel: (t) => cancelBuild(t),
    train: (t, n) => tryTrain(t, n === undefined ? 1 : n),
    cancelTrain: (t) => cancelTrain(t),
    startPlacement: (t) => startPlacement(t),
    place: () => placeBuilding(),
    placing: () => (S.placing ? { tx: S.placing.tx, ty: S.placing.ty, type: S.placing.type } : null),
    setPlacing: (tx, ty, valid) => { if (!S.placing) return false; S.placing.tx = tx; S.placing.ty = ty; S.placing.valid = valid; return true; }
  },
  rubbleCount: () => (S.props || []).filter(p => p.kind === 'rubble').length,
  tutEmit: (n, d) => tutEmit(n, d),
  orderMove: (u, x, y) => orderMove(u, x, y),
  selectUnits: (list) => { S.selected = list.slice(); updateSelectionPanel(true); },
  fog: fogCanvas,
  // automation / debugging: drive the real death rules (spectate, team victory)
  kill: (t) => kill(t),
  spectate: () => enterSpectate(),
  superAt: (key, x, y, team) => applySuperAt(key, x, y, team),
  bridges: () => (S.bridges || []).map(b => ({ hp: b.hp, maxHp: b.maxHp, tiles: b.tiles.length, cx: b.cx, cy: b.cy })),
  damageBridge: (i, amount) => { const b = (S.bridges || [])[i]; if (b) damageBridge(b, amount, null); },
  walkBlocked: (tx, ty, r) => walkBlocked(tx, ty, r === undefined ? .34 : r),
  terrainAt: (x, y) => terrainAt(x, y),
  requestSupport: () => requestSupport(),
  infiltrate: (spy, b) => attemptInfiltrate(spy, b),
  narrowSlit: (x, y, r) => narrowSlitAt(x, y, r === undefined ? .34 : r),
  blockedAtPoint: (x, y) => blockedAt(x, y, { type: 'spearman' }),
  trulyStuckAt: (x, y) => insideBuildingAt(x, y, .01)
    || terrainAt(x, y) === 'water' || narrowSlitAt(Math.floor(x), Math.floor(y), .05),
};

const params = new URLSearchParams(location.search);
Voice.preload();
if (params.get('mode') === 'skirmish') {
  S.run = 'skirmish';
  const g = parseInt(params.get('gold'), 10);
  const inf = parseInt(params.get('inf'), 10);
  const fac = params.get('faction');
  const mp = params.get('map');
  S.skirmish = {
    gold: Number.isFinite(g) ? clamp(g, 200, 20000) : 2000,
    inf: Number.isFinite(inf) ? clamp(inf, 0, 12) : 4,
    supers: params.get('super') !== '0',
    faction: FACTIONS[fac] ? fac : 'rose',
    map: mp || 'random'
  };
}
if (params.get('mode') === 'tutorial' || params.get('tutorial') === '1') {
  S.tutorial = true;
  S.tutPlan = 'skirmish';
  S.run = 'skirmish';
  S.skirmish = { gold: 1200, inf: 0, supers: false, faction: 'rose', map: 'border' };
}
if (params.get('debug') === '1') {
  window.__ic = S;
  const dbgHud = document.createElement('div');
  dbgHud.id = 'debug-hud';
  dbgHud.style.cssText = 'position:fixed;right:10px;top:10px;z-index:9999;pointer-events:none;'
    + 'will-change:transform;font:11px/1.5 Consolas,monospace;color:#e8e0c8;'
    + 'background:rgba(10,12,10,.72);border:1px solid rgba(220,200,140,.35);border-radius:6px;'
    + 'padding:6px 8px;white-space:pre;text-align:left';
  document.body.appendChild(dbgHud);
  let dbgTick = 0;
  window.__dbgHud = () => {
    if (++dbgTick % 5) return;
    const sepMs = S.perf && S.perf.frames ? (S.perf.sepMs / S.perf.frames).toFixed(3) : '0';
    const defPct = S.perf && S.perf.pathReq ? ((S.perf.pathDef / S.perf.pathReq) * 100).toFixed(1) : '0';
    const at = S.aiTimes || {};
    dbgHud.textContent = [
      'stuck ' + (S.stuckTeleports || 0) + '  peak ' + (S.stuckPeak || 0),
      'sep ' + sepMs + 'ms/f  pathDef ' + defPct + '%',
      'units ' + S.units.filter(u => u.team === PLAYER).length + '/' + S.units.filter(u => u.team === ENEMY).length,
      'ai ' + (at.barracks === undefined ? '-' : at.barracks) + 's/' + (at.workshop === undefined ? '-' : at.workshop) + 's/' + (at.firstWave === undefined ? '-' : at.firstWave) + 's',
      'foe ' + enemyFactionName()
    ].join('\n');
  };
  const dbg = document.createElement('pre');
  dbg.id = 'debug-state';
  dbg.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden';
  document.body.appendChild(dbg);
  window.__dbg = dbg;
  window.__dbgUpdate = () => {
    dbg.textContent = JSON.stringify({
      run: S.run, mode: S.mode, gold: S.gold, supers: S.supersEnabled,
      units: S.units.length,
      playerUnits: S.units.filter(u => u.team === PLAYER).length,
      enemyUnits: S.units.filter(u => u.team === ENEMY).length,
      buildings: S.buildings.length,
      keeps: S.buildings.filter(b => b.type === 'keep').length,
      crates: S.crates.length,
      theme: S.mapTheme,
      wave: Math.round(S.wave.timer),
      enemySuperBuilding: S.buildings.some(b => b.team === ENEMY && SUPER_BUILDINGS.has(b.type)),
      unlocked: S.unlocked.size,
      sidebar: Math.round(sidebarWidth()),
      cam: [Math.round(S.cam.x), Math.round(S.cam.y)],
      prod: {
        keep: (S.prod.keep.cur ? S.prod.keep.cur.type : '-') + '/' + S.prod.keep.queue.length,
        barracks: (S.prod.barracks.cur ? S.prod.barracks.cur.type : '-') + '/' + S.prod.barracks.queue.length,
        workshop: (S.prod.workshop.cur ? S.prod.workshop.cur.type : '-') + '/' + S.prod.workshop.queue.length
      },
      edgeDelta: window.__edgeDelta || 0,
      tutorial: S.tutorial, tutStep: S.tutStep, faction: S.faction, miniCd: Math.round(S.miniCd),
      superKey: S.superKey,
      tab: S.tab,
      perfPath: S.perf ? S.perf.path : 0,
      cratePicks: S.crateStats ? (S.crateStats.picksPlayer + '/' + S.crateStats.picksEnemy) : '0/0',
      crateScan: S.crateStats ? S.crateStats.scans : 0,
      crateDispatch: S.crateStats ? S.crateStats.dispatches : 0,
      crateAborts: S.crateStats ? S.crateStats.aborts : 0,
      cratePicksDisp: S.crateStats ? S.crateStats.picksDispatched : 0,
      cratePicksAlly: S.crateStats ? S.crateStats.picksAlly : 0,
      militia: S.units.filter(u => u.team === PLAYER && u.militiaT > 0).length,
      ambush: S.units.filter(u => u.team === PLAYER && u.buffT > 0).length,
      fatigued: S.units.filter(u => u.team === PLAYER && u.fatigueT > 0 && !(u.buffT > 0)).length,
      milCalls: S.milStats ? S.milStats.calls : 0,
      milMade: S.milStats ? S.milStats.made : 0,
      sepMsMax: S.perf ? Math.round((S.perf.sepMsMax || 0) * 1000) / 1000 : 0,
      sepMsMilMax: S.perf ? Math.round((S.perf.sepMsMilMax || 0) * 1000) / 1000 : 0,
      riskPicks: S.crateStats ? S.crateStats.riskPicks : 0,
      dogPicks: S.crateStats ? S.crateStats.dogPicks : 0,
      stuckTeleports: S.stuckTeleports || 0,
      stuckPeak: S.stuckPeak || 0,
      stuckPeakInfo: S.stuckPeakInfo || null,
      faith: S.faith || null,
      explodeTest: window.__before === undefined ? null : { before: window.__before, after: window.__after, hp: window.__hp, keep: [window.__bhp0, window.__bhp1] },
      spyTest: window.__spyGold0 === undefined ? null : { gold: [window.__spyGold0, window.__spyGold1], chest: [window.__spyChest0, window.__spyChest1], alive: window.__spyAlive },
      spies: S.units.filter(u => u.type === 'spy').length,
      touch: window.__touch || null,
      touchUI: TOUCH_UI,
      bodyClass: document.body.className,
      fanatics: S.units.filter(u => u.type === 'fanatic').map(u => ({ team: u.team, hp: Math.round(u.hp), fuse: Math.round((u.fuseT || 0) * 100) / 100 })),
      faithEff: { def: Math.round(FAITH_RATE.defense(faithRatio()) * 1000) / 1000, train: Math.round(FAITH_RATE.train(faithRatio()) * 1000) / 1000, sup: Math.round(FAITH_RATE.super(faithRatio()) * 1000) / 1000 },
      ctest: window.__ctest || null,
      building: S.buildings.filter(b => b.team === PLAYER && b.type !== 'keep').map(b => ({ t: b.type, done: b.constructed !== false, p: Math.round((b.progress || 0) * 100) })),
      producers: S.buildings.filter(b => b.team === PLAYER && b.constructed !== false && ['barracks', 'workshop', 'keep'].includes(b.type)).map(b => b.type),
      warpStats: window.__warpStats || null,
      enemyTypes: S.units.filter(u => u.team === ENEMY).reduce((m, u) => (m[u.type] = (m[u.type] || 0) + 1, m), {}),
      pushLog: S.pushLog || [],
      slots: (S.slots || []).map(x => ({ owner: x.owner, faction: x.faction, team: x.team, ai: x.ai ? x.ai.kind : null })),
      slotErrors: S.slotErrors || [],
      uiLog: S.uiLog || null,
      superHits: window.__superHits || 0,
      armLog: S.armLog || [],
      superHinted: !!S.superHinted,
      superCd: Math.round((S.superCd || 0) * 100) / 100,
      enemyName: enemyFactionName(),
      stuckList: S.units.filter(u => u.team === PLAYER && u.order && (u.stillT || 0) > 1.5 && u.dbgBlocked).map(u => ({ type: u.type, still: Math.round((u.stillT || 0) * 10) / 10, blocked: !!u.dbgBlocked, order: u.order && u.order.type })),
      aiTimes: S.aiTimes || {},
      aiTrace: S.aiTrace || [],
      dogBonusCrates: S.crates.filter(c => c.dogBonus).length,
      riskSpawns: S.crateStats ? S.crateStats.riskSpawns : 0,
      militiaHp: (S.units.find(u => u.team === PLAYER && u.militiaT > 0) || {}).hp || 0,
      cratePicksFree: S.crateStats ? S.crateStats.picksFree : 0,
      cursedCrates: S.crates.filter(c => c.curse).length,
      crateInFlight: S.units.filter(u => u.team === ENEMY && u.crateRun && S.crates.includes(u.crateRun)).length,
      crateBalanceOk: S.crateStats ? (S.crateStats.dispatches === S.crateStats.picksDispatched + S.crateStats.aborts + S.units.filter(u => u.team === ENEMY && u.crateRun && S.crates.includes(u.crateRun)).length) : true,
      crateAbortWhy: S.crateAborts || {},
      crateLog: S.crateLog || [],
      pathReq: S.perf ? S.perf.pathReq : 0,
      pathDef: S.perf ? S.perf.pathDef : 0,
      pathDefPct: S.perf && S.perf.pathReq ? Math.round(S.perf.pathDef / S.perf.pathReq * 1000) / 10 : 0,
      pathCool: S.perf ? S.perf.pathCool : 0,
      dmgLog: window.__dmgLog || null,
      fstat: window.__fstat || null,
      pathEffPct: S.perf && (S.perf.pathReq + S.perf.pathCool) ? Math.round(S.perf.pathDef / (S.perf.pathReq + S.perf.pathCool) * 1000) / 10 : 0,
      pushChecks: S.perf ? S.perf.pushChecks : 0,
      sepMsPerFrame: S.perf && S.perf.frames ? Math.round(S.perf.sepMs / S.perf.frames * 1000) / 1000 : 0,
      pushMsPerFrame: S.perf && S.perf.frames ? Math.round(S.perf.pushMs / S.perf.frames * 1000) / 1000 : 0,
      perfSep: S.perf ? S.perf.sep : 0,
      keyLog: window.__keyLog || [],
      buildQ: (S.buildQ.cur ? S.buildQ.cur.type + ':' + (S.buildQ.cur.ready ? 'ready' : Math.round(100 * S.buildQ.cur.elapsed / S.buildQ.cur.total)) : '-') + '/' + S.buildQ.queue.length,
      enemySuper: !!(S.aiPrimary && S.aiPrimary.super),
      superHud: (() => {
        const h = document.getElementById('super-hud');
        if (!h) return 'none';
        if (h.hidden) return 'hidden';
        const v = h.querySelector('.sh-val');
        return v ? v.textContent : 'shown';
      })(),
      playerBuildings: S.buildings.filter(b => b.team === PLAYER && b.constructed !== false).length,
      heroes: S.units.filter(u => u.type === 'hero').length,
      moveDist: (() => {
        if (!window.__moveGoal) return -1;
        let best = 999;
        for (const u of S.units) {
          if (u.team !== PLAYER || u.garrisoned) continue;
          const d = Math.hypot(u.x - window.__moveGoal.x, u.y - window.__moveGoal.y);
          if (d < best) best = d;
        }
        return Math.round(best * 10) / 10;
      })()
    });
  };
  window.__dbgUpdate();
}
if (params.has('diff') && DIFFS[params.get('diff')]) {
  S.diffKey = params.get('diff');
  $$('.diff-option').forEach(b => b.classList.toggle('active', b.dataset.diff === S.diffKey));
}
if (params.get('ally') === '1') {
  S.allyEnabled = true;
  $('#ally-toggle')?.classList.add('active');
  // the roster is the single source of truth now: give the ally column a slot
  if (S.slots && S.slots.length === 4) {
    const pt = playerTeamOf(S.slots);
    const hasAlly = S.slots.some(x => x.owner === 'ai' && x.team === pt);
    if (!hasAlly) S.slots[3] = { owner: 'ai', faction: 'pine', team: pt, ai: null };
  }
}
// 调试用：?slots=player,rose,1;ai,raven,2;ai,raven,2;empty,raven, 直接写入名册再开局
const slotsSpec = params.get('slots');
if (slotsSpec && S.slots && S.slots.length === 4) {
  const parts = slotsSpec.split(';').slice(0, 4);
  parts.forEach((part, i) => {
    const bits = part.split(',');
    if (!bits[0]) return;
    const owner = bits[0] === 'player' || bits[0] === 'ai' ? bits[0] : 'empty';
    S.slots[i] = {
      owner,
      faction: FACTIONS[bits[1]] ? bits[1] : 'raven',
      team: owner === 'empty' || bits[2] === undefined || bits[2] === '' ? null : clamp(parseInt(bits[2], 10) || 1, 1, 4),
      ai: null
    };
  });
}
if (params.get('reveal') === '1') S.revealAll = true;
if (params.get('aipersonality') === 'smart') S.aiPersonality = 'smart';
syncStartUI();
if (params.has('autostart')) {
  startGame();
}
/* ===== Dev console (?dev=1 only) =====
   没有 ?dev=1 时这段整块不执行：不建 DOM、不绑按键、不设任何状态。 */
if (params.get('dev') === '1') (function initDevConsole() {
  const wrap = document.createElement('div');
  wrap.id = 'dev-console';
  wrap.style.cssText = [
    'position:fixed', 'right:12px', 'top:64px', 'z-index:99999', 'display:none',
    'width:236px', 'padding:10px 12px', 'border:1px solid rgba(120,220,170,.45)',
    'border-radius:6px', 'background:rgba(8,14,10,.86)', 'color:#cfead9',
    'font:11px/1.55 Consolas,monospace', 'box-shadow:0 8px 30px rgba(0,0,0,.55)',
    'user-select:none', 'backdrop-filter:blur(3px)'
  ].join(';');
  wrap.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">'
    + '<b style="letter-spacing:.1em;color:#8fe6b8">DEV CONSOLE</b>'
    + '<span style="opacity:.5">` 关闭</span></div>';

  const row = () => { const d = document.createElement('div'); d.style.cssText = 'display:flex;gap:6px;margin:4px 0'; wrap.appendChild(d); return d; };
  const btn = (host, label, fn) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'flex:1;cursor:pointer;padding:4px 6px;border:1px solid rgba(120,220,170,.4);'
      + 'background:rgba(20,40,28,.8);color:#bfe9d2;font:11px Consolas,monospace;border-radius:4px';
    b.addEventListener('click', ev => { ev.preventDefault(); fn(); });
    host.appendChild(b);
    return b;
  };
  const toggle = (label, onChange) => {
    const host = row();
    host.style.alignItems = 'center'; host.style.justifyContent = 'space-between';
    const span = document.createElement('span'); span.textContent = label;
    const box = document.createElement('input'); box.type = 'checkbox';
    box.style.cssText = 'cursor:pointer;accent-color:#57c98a';
    box.addEventListener('change', () => onChange(box.checked));
    host.appendChild(span); host.appendChild(box);
    return box;
  };

  const r1 = row();
  btn(r1, '+10000 金币', () => { S.gold += 10000; updateHud(true); });
  btn(r1, '+50 民心', () => { S.devFaithBonus = (S.devFaithBonus || 0) + 50; faithRefresh(); updateHud(true); });

  toggle('瞬间完成（建造/训练）', v => { S.devInstant = v; });
  toggle('无敌模式', v => { S.devGod = v; });
  const fogBox = toggle('关闭战争迷雾', v => { S.revealAll = v; });
  fogBox.checked = !!S.revealAll;

  const r3 = row();
  r3.style.alignItems = 'center'; r3.style.justifyContent = 'space-between';
  const lab = document.createElement('span'); lab.textContent = '时间流速';
  const sel = document.createElement('select');
  sel.style.cssText = 'background:rgba(20,40,28,.9);color:#bfe9d2;border:1px solid rgba(120,220,170,.4);padding:2px 4px;border-radius:4px';
  for (const v of [1, 2, 5]) { const o = document.createElement('option'); o.value = v; o.textContent = v + 'x'; sel.appendChild(o); }
  sel.addEventListener('change', () => { S.devSpeed = parseFloat(sel.value) || 1; });
  r3.appendChild(lab); r3.appendChild(sel);

  const rFill = row();
  btn(rFill, '一键铺满测试环境', () => {
    S.gold += 50000;
    S.devFaithBonus = (S.devFaithBonus || 0) + 100;
    S.revealAll = true;
    if (fogBox) fogBox.checked = true;
    faithRefresh();
    const keep = S.buildings.find(b => b.team === 'player' && b.type === 'keep');
    const cx = keep ? keep.x : 9.65, cy = keep ? keep.y : 36.35;
    const squad = ['knight', 'knight', 'swordsman', 'swordsman', 'archer', 'archer',
                   'crossbowman', 'crossbowman', 'catapult', 'peasant', 'peasant'];
    squad.forEach((type, i) => {
      if (!U[type]) return;
      const a = (i / squad.length) * Math.PI * 2;
      const u = addUnit(type, PLAYER, cx + Math.cos(a) * 3.4, cy + 2.2 + Math.sin(a) * 2.2);
      u.order = { type: 'move', x: cx + Math.cos(a) * 5.5, y: cy + 4.2 + Math.sin(a) * 3.2 };
    });
    updateHud(true);
    toast('测试环境已就绪：5 万金 / +100 民心 / 全图视野 / 满编小队', '', 'hero');
  });

  const r4 = row();
  btn(r4, '秒杀全图（清屏）', () => {
    for (const u of [...S.units]) if (u.team === 'enemy') kill(u);
    for (const b of [...S.buildings]) if (b.team === 'enemy') kill(b);
    updateHud(true);
  });

  const r5 = row();
  const typeIn = document.createElement('input');
  typeIn.type = 'text';
  typeIn.value = 'knight';
  typeIn.placeholder = '单位类型';
  typeIn.style.cssText = 'flex:1;min-width:0;background:rgba(20,40,28,.9);color:#bfe9d2;'
    + 'border:1px solid rgba(120,220,170,.4);padding:3px 5px;border-radius:4px;font:11px Consolas,monospace';
  // typing in the panel must not reach the game's hotkeys
  typeIn.addEventListener('keydown', e => e.stopPropagation());
  const spawnBtn = btn(r5, '鼠标处刷兵', () => {
    const type = typeIn.value.trim();
    if (!U[type]) { toast('未知单位：' + type, 'warn', 'sword'); return; }
    const w = S.mouse.inside ? screenToWorld(S.mouse.x, S.mouse.y) : viewCenterWorld();
    const u = addUnit(type, PLAYER, clamp(w.x, 1, MAP - 2), clamp(w.y, 1, MAP - 2));
    if (S.selected.length < 8) S.selected.push(u);
    updateHud(true);
  });
  r5.insertBefore(typeIn, spawnBtn);

  const hint = document.createElement('div');
  hint.style.cssText = 'margin-top:6px;opacity:.45;font-size:10px';
  hint.textContent = '~ / ` 唤出 · 仅 ?dev=1 生效';
  wrap.appendChild(hint);

  document.body.appendChild(wrap);

  let open = false;
  const show = v => { open = v; wrap.style.display = v ? 'block' : 'none'; };
  window.addEventListener('keydown', e => {
    if (e.code !== 'Backquote' && e.key !== '`' && e.key !== '~') return;
    e.preventDefault();
    show(!open);
  }, true);
  window.__devConsole = { show, isOpen: () => open };
})();

/* ===== v2.1.4 主菜单视效：等距网格 / 战争迷雾 / 余烬 / 流星 / 阵营战旗 ===== */
(function initMenuFx() {
  const bg = document.getElementById('menu-bg');
  const stage = document.getElementById('faction-stage');
  const screen = document.getElementById('start-screen');
  if (!bg || !screen) return;
  const bctx = bg.getContext('2d', { alpha: false });
  const sctx = stage ? stage.getContext('2d') : null;

  const FACTION_ART = {
    rose:  { name: '赤蔷薇', tag: '王座正统 · 天火', cloth: '#7f2d28', trim: '#e6c078', bright: '#f2d792', emblem: 'rose' },
    pine:  { name: '青杉',   tag: '山林盟约 · 雷霆', cloth: '#2a5c42', trim: '#bfe3c6', bright: '#cde8cf', emblem: 'pine' },
    raven: { name: '黑鸦',   tag: '铁鸦军团 · 瘟疫', cloth: '#3e3050', trim: '#c6b0e6', bright: '#d9c6f2', emblem: 'raven' }
  };
  function currentFaction() {
    const sk = S.skirmish && S.skirmish.faction;
    if (FACTION_ART[sk]) return sk;
    if (FACTION_ART[S.faction]) return S.faction;
    return 'rose';
  }
  let lastFaction = null;
  function syncFaction(f) {
    if (f === lastFaction) return;
    lastFaction = f;
    document.body.dataset.faction = f;
    const n = document.getElementById('faction-name');
    const t = document.getElementById('faction-tag');
    if (n) n.textContent = FACTION_ART[f].name;
    if (t) t.textContent = FACTION_ART[f].tag;
  }

  let W = 1, H = 1, dpr = 1;
  // 背景只有雾和网格，半分辨率渲染再拉伸几乎看不出差别，像素量却降到 1/4
  const BG_SCALE = .45;
  function resize() {
    dpr = BG_SCALE;
    W = bg.clientWidth || window.innerWidth;
    H = bg.clientHeight || window.innerHeight;
    bg.width = Math.max(1, Math.round(W * dpr));
    bg.height = Math.max(1, Math.round(H * dpr));
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', resize);
  resize();

  const embers = [];
  for (let i = 0; i < 26; i++) {
    embers.push({ x: Math.random(), y: Math.random(), s: .5 + Math.random() * 1.4,
      vy: .012 + Math.random() * .03, drift: Math.random() * 6.28, a: .25 + Math.random() * .5 });
  }
  const fogs = [];
  for (let i = 0; i < 3; i++) {
    fogs.push({ x: Math.random(), y: .2 + Math.random() * .6, r: .14 + Math.random() * .1,
      vx: (.004 + Math.random() * .008) * (Math.random() < .5 ? -1 : 1), a: .05 + Math.random() * .05 });
  }
  let meteor = null, meteorIn = 2.5 + Math.random() * 4;

  // AudioContext 在启动时就建好（此时可能 suspended），首次交互立刻 resume，
  // 这样第一次点击的声音不会因为「创建上下文」而迟到。
  try { Sound.init(); } catch (_) {}
  const unlock = () => {
    try {
      Sound.init();
      if (Sound.ac && Sound.ac.state === 'suspended') Sound.ac.resume().catch(() => {});
    } catch (_) {}
  };
  window.addEventListener('pointerdown', unlock, { capture: true, passive: true });
  window.addEventListener('keydown', unlock, { capture: true, passive: true });

  // 控件改绑 pointerdown 后，键盘 Enter/Space 只会产生 click。
  // 这里把键盘激活翻译成一次合成 pointerdown，保证无鼠标也能操作。
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = document.activeElement;
    if (!el || !el.matches) return;
    if (!el.matches('#start-screen button, #start-screen .cfg-toggle, #start-screen .ally-toggle')) return;
    e.preventDefault();
    unlock();
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
    }));
  });

  const HOVER_SEL = '#start-screen button, #start-screen .cfg-toggle, #start-screen .ally-toggle';
  let actx = null, lastBlip = 0;
  function hoverBlip() {
    const now = performance.now();
    if (now - lastBlip < 70) return;
    lastBlip = now;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      actx = actx || new AC();
      if (actx.state === 'suspended') actx.resume().catch(() => {});
      const t = actx.currentTime;
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(1720, t);
      o.frequency.exponentialRampToValueAtTime(2480, t + .035);
      g.gain.setValueAtTime(.0001, t);
      g.gain.exponentialRampToValueAtTime(.05, t + .008);
      g.gain.exponentialRampToValueAtTime(.0001, t + .085);
      o.connect(g).connect(actx.destination);
      o.start(t); o.stop(t + .1);
    } catch (_) {}
  }
  screen.addEventListener('pointerover', e => {
    const el = e.target.closest && e.target.closest(HOVER_SEL);
    if (!el) return;
    hoverBlip();
    spawnEdgeSparks(el);          // 悬停时按钮边缘蹦出的金色火星
  });
  screen.addEventListener('pointerdown', e => {
    const el = e.target.closest && e.target.closest(HOVER_SEL);
    if (!el) return;
    unlock();
    clickBurst(e.clientX, e.clientY);
    shakeScreen();
  }, { capture: true });

  function drawGrid(t, faction) {
    const shift = (t * 14) % 64;
    bctx.save();
    bctx.globalAlpha = .16;
    bctx.strokeStyle = 'rgba(196,161,96,.55)';
    bctx.lineWidth = 1;
    const stepX = 64, stepY = 32;
    for (let i = -H; i < W + H; i += stepX) {
      bctx.beginPath();
      bctx.moveTo(i + shift, 0);
      bctx.lineTo(i + shift + H, H);
      bctx.stroke();
    }
    for (let j = -W; j < H + W; j += stepY) {
      bctx.beginPath();
      bctx.moveTo(0, j + shift * .5);
      bctx.lineTo(W, j + shift * .5 + W * .5);
      bctx.stroke();
    }
    bctx.restore();
  }

  function drawFog(t) {
    for (const f of fogs) {
      const x = ((f.x + t * f.vx) % 1.4) * W - W * .2;
      const y = f.y * H;
      const g = bctx.createRadialGradient(x, y, 10, x, y, f.r * W);
      g.addColorStop(0, 'rgba(150,160,140,' + f.a + ')');
      g.addColorStop(.55, 'rgba(110,120,105,' + (f.a * .5) + ')');
      g.addColorStop(1, 'rgba(80,90,80,0)');
      bctx.fillStyle = g;
      bctx.fillRect(0, 0, W, H);
    }
  }

  function drawEmbers(dt, t) {
    for (const e of embers) {
      e.y -= e.vy * dt;
      e.drift += dt * .8;
      if (e.y < -.03) { e.y = 1.03; e.x = Math.random(); }
      const px = (e.x + Math.sin(e.drift) * .012) * W;
      const py = e.y * H;
      const flick = .65 + .35 * Math.sin(t * 4 + e.drift);
      bctx.globalAlpha = e.a * flick;
      bctx.fillStyle = '#e7a95f';
      bctx.beginPath();
      bctx.arc(px, py, e.s, 0, 7);
      bctx.fill();
      bctx.globalAlpha = e.a * flick * .35;
      bctx.beginPath();
      bctx.arc(px, py, e.s * 3.2, 0, 7);
      bctx.fill();
    }
    bctx.globalAlpha = 1;
  }

  function drawMeteor(dt) {
    meteorIn -= dt;
    if (!meteor && meteorIn <= 0) {
      meteorIn = 7 + Math.random() * 8;
      const fromLeft = Math.random() < .5;
      meteor = { x: fromLeft ? -40 : W + 40, y: H * (.05 + Math.random() * .35),
        vx: (fromLeft ? 1 : -1) * (420 + Math.random() * 180), vy: 150 + Math.random() * 90,
        t: 0, dur: 1.5 };
    }
    if (!meteor) return;
    meteor.t += dt;
    meteor.x += meteor.vx * dt;
    meteor.y += meteor.vy * dt;
    const k = meteor.t / meteor.dur;
    if (k > 1) { meteor = null; return; }
    const alpha = Math.sin(Math.min(1, k) * Math.PI) * .85;
    const tailX = meteor.x - meteor.vx * .07, tailY = meteor.y - meteor.vy * .07;
    const g = bctx.createLinearGradient(tailX, tailY, meteor.x, meteor.y);
    g.addColorStop(0, 'rgba(255,180,90,0)');
    g.addColorStop(.7, 'rgba(255,150,70,' + (alpha * .55) + ')');
    g.addColorStop(1, 'rgba(255,235,190,' + alpha + ')');
    bctx.strokeStyle = g; bctx.lineWidth = 2.4; bctx.lineCap = 'round';
    bctx.beginPath(); bctx.moveTo(tailX, tailY); bctx.lineTo(meteor.x, meteor.y); bctx.stroke();
    bctx.fillStyle = 'rgba(255,232,180,' + alpha + ')';
    bctx.beginPath(); bctx.arc(meteor.x, meteor.y, 2.6, 0, 7); bctx.fill();
  }

  function drawStage(t, faction) {
    if (!sctx || !stage) return;
    const art = FACTION_ART[faction];
    const w = stage.width, h = stage.height;
    sctx.clearRect(0, 0, w, h);
    const sway = Math.sin(t * .9) * 3;
    // backing glow
    const glow = sctx.createRadialGradient(w / 2, h * .34, 8, w / 2, h * .34, w * .62);
    glow.addColorStop(0, art.cloth + '66');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    sctx.fillStyle = glow;
    sctx.fillRect(0, 0, w, h);
    // banner cloth
    sctx.save();
    sctx.translate(w / 2 + sway * .4, h * .12);
    const bw = w * .52, bh = h * .56;
    sctx.beginPath();
    sctx.moveTo(-bw / 2, 0);
    sctx.lineTo(bw / 2, 0);
    sctx.lineTo(bw / 2, bh * .72);
    sctx.quadraticCurveTo(bw * .28 + sway, bh * .9, 0, bh);
    sctx.quadraticCurveTo(-bw * .28 - sway, bh * .9, -bw / 2, bh * .72);
    sctx.closePath();
    const cloth = sctx.createLinearGradient(-bw / 2, 0, bw / 2, bh);
    cloth.addColorStop(0, art.cloth);
    cloth.addColorStop(.5, art.cloth + 'dd');
    cloth.addColorStop(1, '#12100c');
    sctx.fillStyle = cloth;
    sctx.fill();
    sctx.strokeStyle = art.trim; sctx.lineWidth = 1.6; sctx.globalAlpha = .8;
    sctx.stroke();
    sctx.globalAlpha = 1;
    // emblem
    sctx.translate(0, bh * .36);
    sctx.strokeStyle = art.trim; sctx.lineWidth = 2;
    sctx.beginPath(); sctx.arc(0, 0, bw * .2, 0, 7); sctx.stroke();
    sctx.beginPath();
    if (art.emblem === 'rose') {
      for (let i = 0; i < 5; i++) {
        const a = -Math.PI / 2 + i * Math.PI * 2 / 5;
        const r = i % 2 ? bw * .07 : bw * .17;
        sctx[i ? 'lineTo' : 'moveTo'](Math.cos(a) * r, Math.sin(a) * r);
      }
      sctx.closePath();
    } else if (art.emblem === 'pine') {
      sctx.moveTo(0, -bw * .18);
      sctx.lineTo(bw * .13, bw * .1);
      sctx.lineTo(-bw * .13, bw * .1);
      sctx.closePath();
    } else {
      sctx.moveTo(-bw * .16, -bw * .1);
      sctx.lineTo(0, bw * .05);
      sctx.lineTo(bw * .16, -bw * .1);
      sctx.moveTo(0, bw * .05);
      sctx.lineTo(0, bw * .16);
    }
    sctx.stroke();
    // hanging rod + tassels
    sctx.restore();
    sctx.strokeStyle = 'rgba(196,161,96,.75)'; sctx.lineWidth = 3;
    sctx.beginPath(); sctx.moveTo(w * .16, h * .12); sctx.lineTo(w * .84, h * .12); sctx.stroke();
    sctx.fillStyle = art.trim;
    for (const side of [-1, 1]) {
      sctx.beginPath();
      sctx.arc(w / 2 + side * w * .26, h * .12, 3.2, 0, 7);
      sctx.fill();
    }
    // drifting sparks above the banner
    for (let i = 0; i < 8; i++) {
      const a = (t * .4 + i * .7) % 1;
      const px = w * .5 + Math.sin(i * 2.1 + t) * w * .3;
      const py = h * .72 + a * h * .2;
      sctx.globalAlpha = (1 - a) * .35;
      sctx.fillStyle = art.bright;
      sctx.beginPath(); sctx.arc(px, py, 1.1, 0, 7); sctx.fill();
    }
    sctx.globalAlpha = 1;
  }

  /* ---- 静态层缓存：天空渐变与两种网格线各预渲染一次，每帧只做 pattern 平铺 ---- */
  const skyCache = document.createElement('canvas');
  const gridDiag = document.createElement('canvas');
  const gridShallow = document.createElement('canvas');
  const fogBlob = document.createElement('canvas');
  (function bakeStatic() {
    gridDiag.width = 64; gridDiag.height = 64;
    const g1 = gridDiag.getContext('2d');
    g1.strokeStyle = 'rgba(196,161,96,.55)'; g1.lineWidth = 1;
    g1.beginPath(); g1.moveTo(0, 0); g1.lineTo(64, 64); g1.stroke();
    g1.beginPath(); g1.moveTo(0, 64); g1.lineTo(64, 128); g1.stroke();

    gridShallow.width = 64; gridShallow.height = 32;
    const g2 = gridShallow.getContext('2d');
    g2.strokeStyle = 'rgba(196,161,96,.55)'; g2.lineWidth = 1;
    g2.beginPath(); g2.moveTo(0, 16); g2.lineTo(64, 48); g2.stroke();

    fogBlob.width = 256; fogBlob.height = 256;
    const fg = fogBlob.getContext('2d');
    const rg = fg.createRadialGradient(128, 128, 6, 128, 128, 128);
    rg.addColorStop(0, 'rgba(150,160,140,1)');
    rg.addColorStop(.55, 'rgba(110,120,105,.5)');
    rg.addColorStop(1, 'rgba(80,90,80,0)');
    fg.fillStyle = rg;
    fg.fillRect(0, 0, 256, 256);
  })();
  let skyReady = false;
  function bakeSky() {
    skyCache.width = bg.width; skyCache.height = bg.height;
    const sc = skyCache.getContext('2d');
    sc.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sky = sc.createLinearGradient(0, 0, W * .4, H);
    sky.addColorStop(0, '#0a0b08');
    sky.addColorStop(.55, '#0d0f0a');
    sky.addColorStop(1, '#070806');
    sc.fillStyle = sky;
    sc.fillRect(0, 0, W, H);
    skyReady = true;
  }
  const oldResize = resize;
  resize = function () {
    oldResize();
    bakeSky();
  };
  window.removeEventListener('resize', oldResize);   // 换成带天空重烘焙的新版本
  window.addEventListener('resize', resize);
  resize();

  let patDiag = null, patShallow = null, patFog = null;
  function ensurePatterns() {
    if (!patDiag) patDiag = bctx.createPattern(gridDiag, 'repeat');
    if (!patShallow) patShallow = bctx.createPattern(gridShallow, 'repeat');
    if (!patFog) patFog = bctx.createPattern(fogBlob, 'repeat');
  }

  /* ---- 粒子覆盖层（火星）：独立 canvas，pointer-events:none ---- */
  // 只在一个跟手的 360×260 小画布上画火星：全屏覆盖层本身就要吃掉约 40fps
  const fx = document.createElement('canvas');
  fx.id = 'ui-fx';
  fx.setAttribute('aria-hidden', 'true');
  fx.style.display = 'none';
  document.body.appendChild(fx);
  const fxc = fx.getContext('2d');
  const FXD = 2, FXW = 360, FXH = 260;
  fx.width = FXW * FXD; fx.height = FXH * FXD;
  fx.style.width = FXW + 'px'; fx.style.height = FXH + 'px';
  fxc.setTransform(FXD, 0, 0, FXD, 0, 0);
  let fxOx = 0, fxOy = 0;                     // 画布左上角在视口中的位置
  function placeFx(cx, cy) {
    const vw = window.innerWidth, vh = window.innerHeight;
    fxOx = Math.max(0, Math.min(vw - FXW, Math.round(cx - FXW / 2)));
    fxOy = Math.max(0, Math.min(vh - FXH, Math.round(cy - FXH / 2)));
    fx.style.left = fxOx + 'px';
    fx.style.top = fxOy + 'px';
  }
  placeFx(window.innerWidth / 2, window.innerHeight / 2);
  const sparks = [];
  function pushSpark(x, y, ang, spd, life, size, tone) {
    if (sparks.length > 160) sparks.shift();
    // 若爆点跑出当前小画布，就整体搬过去（旧火星已很淡，直接丢弃）
    if (x < fxOx + 10 || x > fxOx + FXW - 10 || y < fxOy + 10 || y > fxOy + FXH - 10) {
      sparks.length = 0;
      placeFx(x, y);
      fxc.clearRect(0, 0, FXW, FXH);
    }
    sparks.push({ x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd - .35,
      life, t: 0, size, tone });
    fx.style.display = 'block';
  }
  function spawnEdgeSparks(el) {
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const n = 3;
    for (let i = 0; i < n; i++) {
      const edge = Math.floor(Math.random() * 4);
      const x = edge === 0 ? r.left : edge === 1 ? r.right : r.left + Math.random() * r.width;
      const y = edge === 2 ? r.top : edge === 3 ? r.bottom : r.top + Math.random() * r.height;
      pushSpark(x, y, Math.random() * Math.PI * 2, .6 + Math.random() * 1.1, .45 + Math.random() * .3,
        1 + Math.random() * 1.4, '#f0c98a');
    }
  }
  function clickBurst(x, y) {
    for (let i = 0; i < 28; i++) {
      const a = (i / 28) * Math.PI * 2 + Math.random() * .25;
      pushSpark(x, y, a, 1.8 + Math.random() * 3.0, .45 + Math.random() * .4,
        1.8 + Math.random() * 2.2, i % 3 ? '#ffe6b0' : '#f0783c');
    }
  }
  function shakeScreen() {
    screen.classList.remove('fx-shake');
    void screen.offsetWidth;              // 重启动画
    screen.classList.add('fx-shake');
    clearTimeout(shakeScreen._t);
    shakeScreen._t = setTimeout(() => screen.classList.remove('fx-shake'), 130);
  }
  function drawSparks(dt) {
    if (!sparks.length) {
      if (fx._dirty) {
        fxc.clearRect(0, 0, FXW, FXH);
        fx.style.display = 'none';      // 空闲时整层隐藏，零合成开销
        fx._dirty = false;
      }
      return;
    }
    fx._dirty = true;
    fxc.clearRect(0, 0, FXW, FXH);
    for (let i = sparks.length - 1; i >= 0; i--) {
      const p = sparks[i];
      p.t += dt;
      if (p.t >= p.life) { sparks.splice(i, 1); continue; }
      p.vy += 2.6 * dt;
      p.x += p.vx * 60 * dt;
      p.y += p.vy * 60 * dt;
      const k = 1 - p.t / p.life;
      fxc.globalAlpha = k * .95;
      fxc.fillStyle = p.tone;
      const sz = Math.max(1, p.size * k);
      fxc.fillRect(Math.round(p.x - fxOx), Math.round(p.y - fxOy), sz, sz);
    }
    fxc.globalAlpha = 1;
  }

  let last = performance.now();
  let stageClock = 0;
  let bgClock = 1;          // 首帧立刻画一次背景
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(.05, (now - last) / 1000);
    last = now;
    const visible = document.body.classList.contains('menu-mode') && !screen.hidden;
    if (!visible) { drawSparks(dt); return; }   // 对局中：背景完全不画，只把残余火星收尾
    // 背景层（天空/网格/云雾/余烬/流星）30fps 足够：都是缓慢移动的元素，
    // 60fps 重画整屏要吃掉约 46fps，而火星与按钮动效仍保持 60fps。
    bgClock += dt;
    if (bgClock < 1 / 30) { drawSparks(dt); return; }
    bgClock = 0;
    ensurePatterns();
    const f = currentFaction();
    syncFaction(f);
    const t = now / 1000;

    // 天空：一次 drawImage
    if (skyReady) bctx.drawImage(skyCache, 0, 0, W, H);
    else { bctx.fillStyle = '#090a07'; bctx.fillRect(0, 0, W, H); }

    // 网格：两次 pattern 填充代替上百条 stroke
    const shift = (t * 14) % 64;
    bctx.save();
    bctx.globalAlpha = .16;
    bctx.translate(-shift, -shift);
    bctx.fillStyle = patDiag;
    bctx.fillRect(0, 0, W + shift + 64, H + shift + 64);
    bctx.restore();
    bctx.save();
    bctx.globalAlpha = .13;
    const vShift = (t * 7) % 32;
    bctx.translate(0, -vShift);
    bctx.fillStyle = patShallow;
    bctx.fillRect(0, 0, W, H + vShift + 32);
    bctx.restore();

    // 云雾：贴预渲染的 blob，不再每帧构造 radialGradient
    for (const fog of fogs) {
      const x = ((fog.x + t * fog.vx) % 1.4) * W - W * .2;
      const y = fog.y * H;
      const rr = fog.r * W;
      bctx.globalAlpha = fog.a * 1.9;
      bctx.drawImage(fogBlob, x - rr, y - rr, rr * 2, rr * 2);
    }
    bctx.globalAlpha = 1;

    drawMeteor(dt);
    drawEmbers(dt, t);
    stageClock += dt;
    if (stageClock >= 1 / 30) {          // 战旗 30fps 足够，省一半重绘
      stageClock = 0;
      drawStage(t, f);
    }
    drawSparks(dt);
  }
  requestAnimationFrame(frame);
})();
// 调试用：?build=house:3 直接排入建筑队列，?move=x,y 让全部我方单位前往该点。
const buildSpec = params.get('build');
if (buildSpec && S.mode === 'playing') {
  for (const part of buildSpec.split(',')) {
    const bits = part.split(':');
    if (B[bits[0]]) { const n = parseInt(bits[1] || '1', 10); for (let i = 0; i < n; i++) queueBuilding(bits[0]); }
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
// 调试用：?cancel=house 取消建造并退款；?superselect=fire 选中超武并进入冷却，验证右下角面板。
const cancelSpec = params.get('cancel');
if (cancelSpec && S.mode === 'playing') { cancelBuild(cancelSpec); if (window.__dbgUpdate) window.__dbgUpdate(); }
const supSelSpec = params.get('superselect');
if (supSelSpec && SUPERS[supSelSpec]) {
  S.superKey = supSelSpec;
  S.superCd = 12;
  updateSuperUI();
  if (window.__dbgUpdate) window.__dbgUpdate();
}
// 调试用：?castmini=1 在主堡旁施放战鼓，验证增益/减益。
const castMiniSpec = params.get('castmini');
// 调试用：?cancelunit=spearman 取消兵种训练并退款。
const cancelUnitSpec = params.get('cancelunit');
const moveSpec = params.get('move');
if (moveSpec && S.mode === 'playing') {
  const bits = moveSpec.split(',').map(Number);
  for (const u of S.units.filter(x => x.team === PLAYER && x.hp > 0)) orderMove(u, bits[0], bits[1]);
  window.__moveGoal = { x: bits[0], y: bits[1] };
  if (window.__dbgUpdate) window.__dbgUpdate();
}
// 调试用：?warp=秒数 直接把模拟推进若干秒，便于无头测试检查奖励箱、波次等随时间发生的行为。
const edgeTest = params.get('edgepan');
if (edgeTest && S.mode === 'playing') {
  const x0 = S.cam.x;
  S.mouse.inside = true;
  S.mouse.x = edgeTest === 'far' ? VW - 100 : (panBounds().right - 4);
  S.mouse.y = VH / 2;
  for (let i = 0; i < 30; i++) updateCamera(1 / 30);
  window.__edgeDelta = Math.round(S.cam.x - x0);
  if (window.__dbgUpdate) window.__dbgUpdate();
}
// 调试用：?give=barracks,workshop 在开局主堡旁直接补齐生产建筑，便于无头测试队列。
const giveSpec = params.get('give');
if (giveSpec && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  let kx = keep ? keep.x : 9, ky = keep ? keep.y : 35;
  for (const t of giveSpec.split(',')) {
    if (!B[t]) continue;
    const spot = findKeepSpot(kx + 5, ky + 3);
    if (spot) {
      clearKeepArea(spot.tx, spot.ty);
      const b = addBuilding(t, spot.tx, spot.ty, PLAYER);
      b.constructed = true; b.progress = 1;
      kx = b.x + 4;
    }
  }
}
// 调试用：?train=spearman:3,archer:2 直接向对应产线排队，便于无头测试。
const trainSpec = params.get('train');
if (trainSpec && S.mode === 'playing') {
  for (const part of trainSpec.split(',')) {
    const bits = part.split(':');
    if (U[bits[0]]) tryTrain(bits[0], parseInt(bits[1] || '1', 10));
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
if (cancelUnitSpec && S.mode === 'playing') { cancelTrain(cancelUnitSpec); if (window.__dbgUpdate) window.__dbgUpdate(); }
const crateTimeoutSpec = params.get('crateTimeout');
if (crateTimeoutSpec === '1' && S.mode === 'playing') {
  for (const u of S.units) if (u.crateRun) u.crateRunLimit = 0.2;
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const cursedSpec = params.get('cursed');
if (cursedSpec === '1' && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  if (keep) S.crates.push({ x: keep.x + 2, y: keep.y + 2, kind: 'gold', curse: true, phase: 0, life: 120 });
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const crateSpec = params.get('crate');
if (crateSpec && S.mode === 'playing') {
  const n = Math.max(1, Math.min(6, parseInt(crateSpec, 10) || 1));
  const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (ek) {
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2;
      S.crates.push({ x: ek.x + Math.cos(ang) * 3, y: ek.y + Math.sin(ang) * 3, kind: 'gold', phase: i, life: 120 });
    }
    if (window.__dbgUpdate) window.__dbgUpdate();
  }
}
const spawnPlayerSpec = params.get('spawnplayer');
if (spawnPlayerSpec && S.mode === 'playing') {
  // debug only: dx,dy offsets from the ENEMY keep
  const bits = spawnPlayerSpec.split(',').map(Number);
  const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (ek && isFinite(bits[0]) && isFinite(bits[1])) addUnit('spearman', PLAYER, ek.x + bits[0], ek.y + bits[1]);
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const dmgLogSpec = params.get('dmglog');
if (dmgLogSpec && S.mode === 'playing') {
  const bits = dmgLogSpec.split(':');
  window.__dmgLog = damageLayers(bits[0], bits[1] || 'knight');
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const fstatSpec = params.get('fstat');
if (fstatSpec && U[fstatSpec]) {
  window.__fstat = {
    type: fstatSpec,
    hp: Math.round(U[fstatSpec].hp * playerHpMul(fstatSpec) * unitHpFactionMul(fstatSpec)),
    cost: unitCostFaction(fstatSpec),
    range: U[fstatSpec].range + unitRangeFactionAdd(fstatSpec),
    speed: Math.round(U[fstatSpec].speed * unitSpeedFactionMul(fstatSpec) * 100) / 100
  };
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const peasantSpec = params.get('peasants');
if (peasantSpec && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  const cx = keep ? keep.x : 9.65, cy = keep ? keep.y : 36.35;
  const pn = Math.min(8, parseInt(peasantSpec, 10) || 1);
  for (let i = 0; i < pn; i++) addUnit('peasant', PLAYER, cx + Math.cos(i * 1.6) * 2, cy + Math.sin(i * 1.6) * 2 + 1.5);
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const militiaSpec = params.get('militia');
if (militiaSpec && S.mode === 'playing') {
  for (const u of S.units.filter(x => x.team === PLAYER && x.type === 'peasant')) S.selected.push(u);
  tryMilitia();
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const garrisonTest = params.get('garrisontest');
if (garrisonTest && S.mode === 'playing') {
  const house = S.buildings.find(b => b.team === PLAYER && (b.type === 'house' || b.type === 'cathedral'));
  const list = S.units.filter(u => u.team === PLAYER && ['spearman', 'swordsman', 'archer'].includes(u.type)).slice(0, 3);
  if (house && list.length) {
    house.garrison = list.slice();
    for (const u of list) u.garrisoned = house.id;
    ungarrison(house);
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const dogTest = params.get('dogtest');
if (dogTest === '1' && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  if (keep) {
    addUnit('dog', PLAYER, keep.x + 9, keep.y + 9);
    S.crates.push({ x: keep.x + 9, y: keep.y + 9, kind: 'gold', phase: 0, life: 60 });
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const burySpec = params.get('bury');
if (burySpec === '1' && S.mode === 'playing') {
  const u = S.units.find(x => x.team === PLAYER && x.type !== 'peasant');
  if (u) {
    const tx = Math.max(0, Math.floor(u.x) - 1), ty = Math.max(0, Math.floor(u.y) - 1);
    // 调试：强制埋人，跳过放置校验
    const hb = addBuilding('house', tx, ty, PLAYER);
    hb.constructed = true; hb.progress = 1;
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const uiTest = params.get('uitest');
if (uiTest === '1' && S.mode === 'playing') {
  const rect = canvas.getBoundingClientRect();
  let emptyPt = null;
  for (let yy = 40; yy < 300 && !emptyPt; yy += 20) {
    for (let xx = 40; xx < 500; xx += 20) {
      if (!pickAt(xx, yy)) { emptyPt = { x: xx, y: yy }; break; }
    }
  }
  S.uiLog = {};
  if (emptyPt) {
    S.selected = S.units.filter(u => u.team === PLAYER).slice(0, 3);
    S.selectedBuilding = null;
    S.drag = { sx: rect.left + emptyPt.x, sy: rect.top + emptyPt.y, active: false, add: false };
    onPointerUp({ clientX: rect.left + emptyPt.x, clientY: rect.top + emptyPt.y, shiftKey: false });
    S.uiLog.deselect = S.selected.length === 0;
    S.selected = S.units.filter(u => u.team === PLAYER).slice(0, 3);
    const before = S.selected.length;
    S.superKey = 'fire'; S.superCd = 0; S.superAim = true;
    onPointerDown({ button: 0, clientX: rect.left + emptyPt.x, clientY: rect.top + emptyPt.y, shiftKey: false, preventDefault() {} });
    S.uiLog.superReleased = S.superCd > 0;
    S.uiLog.selectionKept = S.selected.length === before;
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const castSuperSpec = params.get('castsuper');
if (castSuperSpec === '1' && S.mode === 'playing') {
  if (!S.superKey) S.superKey = (FACTIONS[S.faction] || FACTIONS.rose).super;
  S.superCd = 0;
  S.superAim = false;
  const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (ek && S.superKey) {
    window.__superHits = applySuperAt(S.superKey, ek.x, ek.y, PLAYER);
    S.superCd = SUPERS[S.superKey].cd;
  }
  updateSuperUI();
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const denseSpec = params.get('dense');
if (denseSpec === '1' && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  if (keep) {
    const types = ['house', 'house', 'house', 'house', 'house', 'house', 'tower', 'tower', 'tower', 'tower'];
    types.forEach((t, i) => {
      const ang = i * 1.7;
      for (let r = 3; r <= 8; r++) {
        const tx = Math.round(keep.x + Math.cos(ang) * r);
        const ty = Math.round(keep.y + Math.sin(ang) * r);
        if (canPlace(t, tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) {
          const b = addBuilding(t, tx, ty, PLAYER);
          b.constructed = true; b.progress = 1;
          break;
        }
      }
    });
    for (let k = 0; k < 10; k++) {
      const a = k / 10 * Math.PI * 2;
      const u = addUnit('spearman', PLAYER, keep.x + Math.cos(a) * 5.5, keep.y + Math.sin(a) * 5.5);
      u.order = { type: 'move', x: keep.x - Math.cos(a) * 5.5, y: keep.y - Math.sin(a) * 5.5 };
    }
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const tabSpec = params.get('tab');
if (tabSpec && TABS[tabSpec] && S.mode === 'playing') {
  S.tab = tabSpec;
  renderTabs(); renderCards();
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const aiFactionSpec = params.get('aifaction');
if (aiFactionSpec && FACTIONS[aiFactionSpec] && S.mode === 'playing') {
  const slot = (S.slots || []).find(x => x && x.owner === 'ai');
  if (slot) slot.faction = aiFactionSpec;
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const explodeTest = params.get('explodetest');
if (explodeTest === '1' && S.mode === 'playing') {
  const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (ek) {
    const ax = ek.x + 4, ay = ek.y + 4;
    for (let i = 0; i < 3; i++) addUnit('archer', ENEMY, ax + i * .6, ay);
    window.__before = S.units.filter(u => u.team === ENEMY).length;
    explodeAt(ax + .6, ay, PLAYER, 1.5, 80, 30);
    window.__after = S.units.filter(u => u.team === ENEMY).length;
    window.__hp = S.units.filter(u => u.team === ENEMY && u.type === 'archer').map(u => Math.round(u.hp));
    window.__bhp0 = Math.round(ek.hp);
    explodeAt(ek.x, ek.y, PLAYER, 1.5, 80, 30);
    window.__bhp1 = Math.round(ek.hp);
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const spyTest = params.get('spytest');
if (spyTest && S.mode === 'playing') {
  const pk = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  let target = null;
  if (spyTest === 'fail' && ek) target = ek;
  else if (pk) {
    // 在玩家基地旁边放一座敌方磨坊，远离敌方部队，用来验证「无人看守 → 潜入成功」
    for (let r = 4; r <= 8 && !target; r++) {
      for (let a = 0; a < 16 && !target; a++) {
        const tx = Math.round(pk.x + Math.cos(a * Math.PI / 8) * r);
        const ty = Math.round(pk.y + Math.sin(a * Math.PI / 8) * r);
        if (!canPlace('mill', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        const mb = addBuilding('mill', tx, ty, ENEMY);
        mb.constructed = true; mb.progress = 1;
        target = mb;
      }
    }
  }
  if (target) {
    const spy = addUnit('spy', PLAYER, target.x + 1.6, target.y + 1.6);
    window.__spyGold0 = Math.round(S.gold);
    window.__spyChest0 = Math.round(S.enemyChest || 0);
    if (spyTest === 'fail') { addUnit('archer', ENEMY, target.x + 1.8, target.y + 1.2); }
    attemptInfiltrate(spy, target);
    window.__spyGold1 = Math.round(S.gold);
    window.__spyChest1 = Math.round(S.enemyChest || 0);
    window.__spyAlive = S.units.includes(spy);
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const fanaticTest = params.get('fanatictest');
if (fanaticTest && S.mode === 'playing') {
  const ek = S.buildings.find(b => b.team === ENEMY && b.type === 'keep');
  if (ek) {
    const ax = ek.x + 4, ay = ek.y + 4;
    for (let i = 0; i < 3; i++) addUnit('archer', ENEMY, ax + i * .8, ay);
    const f = addUnit('fanatic', PLAYER, ax + 2.2, ay + .4);
    f.order = { type: 'move', x: ax, y: ay };
    if (fanaticTest === 'building') f.order = { type: 'move', x: ek.x, y: ek.y };
    if (fanaticTest === 'fuse') { f.fuseT = .5; f.hp = 0; kill(f); }
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const touchTest = params.get('touchtest');
if (touchTest === '1' && S.mode === 'playing') {
  const r = canvas.getBoundingClientRect();
  const mk = (id, x, y) => ({ identifier: id, clientX: r.left + x, clientY: r.top + y, pageX: x, pageY: y });
  const ev = (type, touches) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    e.changedTouches = touches; e.touches = touches;
    e.preventDefault = () => {};
    return e;
  };
  const out = {};
  // tap own unit
  const u = S.units.find(x => x.team === PLAYER);
  if (u) {
    const sp = worldToScreen(u.x, u.y);
    canvas.dispatchEvent(ev('touchstart', [mk(1, sp.x, sp.y)]));
    canvas.dispatchEvent(ev('touchend', [mk(1, sp.x, sp.y)]));
    out.tapSelect = S.selected.length;
    // tap ground far away -> move order
    canvas.dispatchEvent(ev('touchstart', [mk(2, 120, 200)]));
    canvas.dispatchEvent(ev('touchend', [mk(2, 120, 200)]));
    out.hasOrder = !!(u.order || u.target);
  }
  // pinch
  const z0 = S.cam.z;
  canvas.dispatchEvent(ev('touchstart', [mk(3, 300, 300), mk(4, 400, 300)]));
  canvas.dispatchEvent(ev('touchmove', [mk(3, 260, 300), mk(4, 440, 300)]));
  canvas.dispatchEvent(ev('touchend', [mk(3, 260, 300), mk(4, 440, 300)]));
  out.zoom = Math.round((S.cam.z - z0) * 1000) / 1000;
  const cs = el => el ? getComputedStyle(el) : null;
  const sb = cs(document.getElementById('sidebar'));
  const card = document.querySelector('.cmd-card');
  const hb = cs(document.getElementById('hintbar'));
  out.css = {
    sidebarTop: sb ? sb.top : null,
    sidebarBottom: sb ? sb.bottom : null,
    cardMinH: card ? Math.round(card.getBoundingClientRect().height) : 0,
    hintbar: hb ? hb.display : null,
    vw: innerWidth, vh: innerHeight
  };
  window.__touch = out;
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const researchSpec = params.get('research');
if (researchSpec && S.mode === 'playing') { researchTech(researchSpec); if (window.__dbgUpdate) window.__dbgUpdate(); }
const keysSpec = params.get('keys');
if (keysSpec === '1' && S.mode === 'playing') {
  window.__keyLog = [];
  const fireKey = (key, opts) => {
    window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key, bubbles: true }, opts || {})));
    window.__keyLog.push(S.tab);
  };
  for (const kk of ['1', '2', '3', '4', '5']) fireKey(kk);
  fireKey('3', { shiftKey: true });
  if (window.__dbgUpdate) window.__dbgUpdate();
}
if (castMiniSpec && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  if (keep) applyMiniAt(keep.x, keep.y + 2);
  if (window.__dbgUpdate) window.__dbgUpdate();
}
// 调试用：?end=win|lose 直接触发结算画面，便于无头测试结算 UI。
const endSpec = params.get('end');
if (endSpec && S.mode === 'playing') {
  S.stats.kills = 42; S.stats.losses = 3; S.stats.gathered = 2600;
  endGame(endSpec === 'win');
}
const constructSpec = params.get('construct');
if (constructSpec && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  const kx = keep ? keep.x : 9, ky = keep ? keep.y : 36;
  for (const t of constructSpec.split(',')) {
    if (!B[t]) continue;
    for (let r = 3; r <= 9; r++) {
      let done = false;
      for (let a = 0; a < 16 && !done; a++) {
        const tx = Math.round(kx + Math.cos(a * Math.PI / 8) * r);
        const ty = Math.round(ky + Math.sin(a * Math.PI / 8) * r);
        if (!canPlace(t, tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        addBuilding(t, tx, ty, PLAYER, { underConstruction: true });
        done = true;
      }
      if (done) break;
    }
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const ctestSpec = params.get('ctest');
if (ctestSpec === '1' && S.mode === 'playing') {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  let target = null;
  if (keep) {
    for (let r = 3; r <= 8 && !target; r++) {
      for (let a = 0; a < 16 && !target; a++) {
        const tx = Math.round(keep.x + Math.cos(a * Math.PI / 8) * r);
        const ty = Math.round(keep.y + Math.sin(a * Math.PI / 8) * r);
        if (!canPlace('barracks', tx, ty, { ignoreBuildRadius: true, ignoreUnits: true })) continue;
        target = addBuilding('barracks', tx, ty, PLAYER, { underConstruction: true });
      }
    }
  }
  window.__ctestOn = true;
  if (target) {
    S.clipTrace = [];
    for (const pr of [0.1, 0.35, 0.6, 0.85, 1]) {
      target.progress = pr;
      target.constructed = pr >= 1 ? true : false;
      render(5000);
    }
    target.progress = 0; target.constructed = false;
    window.__ctest = S.clipTrace.slice();
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
const warpSec = parseFloat(params.get('warp') || '0');
if (Number.isFinite(warpSec) && warpSec > 0 && S.mode === 'playing') {
  const steps = Math.min(30000, Math.round(warpSec * 20));
  const t0 = performance.now();
  let last = t0;
  const segs = [];
  for (let i = 0; i < steps; i++) {
    update(1 / 20);
    if ((i + 1) % 1000 === 0) { const now = performance.now(); segs.push(Math.round(now - last)); last = now; }
  }
  window.__warpStats = { steps, ms: Math.round(performance.now() - t0), segs };
  if (window.__dbgUpdate) window.__dbgUpdate();
}
// 调试用：?place=1 把已就绪的建筑直接放到主堡旁（在 warp 之后执行），验证「就绪→放置」流程。
const placeSpec = params.get('place');
if (placeSpec && S.mode === 'playing' && S.buildQ.cur && S.buildQ.cur.ready) {
  const keep = S.buildings.find(b => b.team === PLAYER && b.type === 'keep');
  const spot = findKeepSpot((keep ? keep.x : 9) + 4, (keep ? keep.y : 34) + 4);
  if (spot) {
    startPlacement(S.buildQ.cur.type);
    if (S.placing) {
      S.placing.tx = spot.tx; S.placing.ty = spot.ty;
      S.placing.valid = canPlace(S.buildQ.cur.type, spot.tx, spot.ty);
      if (S.placing.valid) placeBuilding();
    }
  }
  if (window.__dbgUpdate) window.__dbgUpdate();
}
if (params.has('t')) {
  setTimeout(() => { S.time = 0; }, 50);
}
})();
