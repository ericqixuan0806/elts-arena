/**
 * Attachments —— 枪匠系统底层（每把枪独立的配件表 + 属性结算）
 * ------------------------------------------------------------------
 * 设计原则（按需求）：
 *   1. 没有"全局通用配件池"。每把枪在启动时生成自己的一份配件字典，
 *      名字里带枪名（VK-47 突击长枪管 / AWM 高精度狙击枪管），数值也按
 *      武器定位（步枪 / 狙击 / 霰弹 / 冲锋枪 / 机枪 / 手枪）单独调过。
 *   2. 每个槽位只有两个选项：一个偏"正向"、一个偏"负向"，互相权衡。
 *      玩家不需要在几十个配件里挑，只需要决定这把枪要"稳"还是"快"。
 *   3. 5 个基础属性（伤害 / 射速 / 精准 / 机动 / 控制）+ 一条辅助射程条，
 *      改装后的数值由 calculateStats 实时结算，底层再映射成真实的
 *      rpm / 扩散 / 后坐力 / 换弹 / 开镜时间 / 移速倍率。
 *   4. 每把枪独立等级（1–20），击杀只给当前手里这把枪加经验。
 *
 * 依赖关系：本文件只"读"WEAPON_DATA，WEAPON_DATA 在 Weapons.js 里定义。
 * 两边是循环引用，但本文件顶层不访问 WEAPON_DATA（全部延迟到函数调用），
 * 因此模块初始化顺序不会出问题。
 */
import { WEAPON_DATA } from './Weapons.js';
import { WEAPON_SKINS as SKIN_TABLE } from './Skins.js';

export const MAX_WEAPON_LEVEL = 20;

/* ============================== 等级与经验 ============================== */

/** 升到下一级所需经验：Lv.1→2 40，之后每级 +25（Lv.19→20 需要 490） */
export function xpNeed(level) {
  return 40 + Math.max(0, Math.min(MAX_WEAPON_LEVEL - 1, level) - 1) * 25;
}

/** 总经验 → 等级（1–20，满级后不再溢出） */
export function levelFromXP(xp) {
  let level = 1;
  let rest = Math.max(0, Math.floor(Number(xp) || 0));
  while (level < MAX_WEAPON_LEVEL && rest >= xpNeed(level)) {
    rest -= xpNeed(level);
    level++;
  }
  return level;
}

/** 当前等级进度：{ level, cur, need, ratio, total, max } */
export function xpProgress(xp) {
  const total = Math.max(0, Math.floor(Number(xp) || 0));
  let level = 1;
  let rest = total;
  while (level < MAX_WEAPON_LEVEL && rest >= xpNeed(level)) {
    rest -= xpNeed(level);
    level++;
  }
  const max = level >= MAX_WEAPON_LEVEL;
  const need = max ? 1 : xpNeed(level);
  return { level, cur: max ? need : rest, need, ratio: max ? 1 : rest / need, total, max };
}

/** 距离某等级还差多少经验（UI 提示用） */
export function xpToLevel(xp, target) {
  let total = 0;
  for (let lv = 1; lv < target; lv++) total += xpNeed(lv);
  return Math.max(0, total - Math.max(0, xp));
}

/* ============================== 槽位 ============================== */

/** 6 个槽位：名字 / 图标 / 解锁等级 / 一句话说明 */
export const SLOT_DEFS = [
  { id: 'muzzle', name: '枪口', icon: '⌁', unlockLevel: 2, hint: '火光与后坐，暴露还是压制' },
  { id: 'barrel', name: '枪管', icon: '▭', unlockLevel: 5, hint: '射程精度 ⇄ 抬枪机动' },
  { id: 'underbarrel', name: '握把', icon: '⌐', unlockLevel: 7, hint: '压枪稳定性 ⇄ 抬枪速度' },
  { id: 'magazine', name: '弹匣', icon: '▮', unlockLevel: 10, hint: '载弹量 ⇄ 换弹速度' },
  { id: 'stock', name: '枪托', icon: '◣', unlockLevel: 13, hint: '稳定性 ⇄ 跑动与抬枪' },
  { id: 'sight', name: '瞄具', icon: '◎', unlockLevel: 16, hint: '开镜放大 ⇄ 举枪速度' },
];

/** 槽位里第二个（更偏"负向/极端"）选项比槽位本身晚 4 级解锁 */
const OPTION_LEVEL_GAP = 4;

/* ============================== 配件原型 ============================== */

/**
 * 所有武器的配件都从这份原型派生，再由 tuneMods() 按武器定位改数值。
 * mods 里的百分比同时驱动两件事：
 *   ① 面板上 5 条属性条的变化（伤害 / 射速 / 精准 / 机动 / 控制）
 *   ② 真实手感（伤害、rpm、扩散、后坐、换弹、开镜、移速）
 * 这样"面板涨了但手感没变"的情况不会出现。
 */
const OPTION_BASE = {
  muzzle: {
    suppressor: {
      name: '消音器',
      flavor: '把枪声与火光压到最低，开火不再暴露位置',
      mods: { range: -0.10, acc: 0.03, ctrl: 0.06, mob: -0.04 },
      flash: 0.30, silenced: true,
    },
    compensator: {
      name: '补偿器',
      flavor: '把后坐力往下压，但枪口火光更大、更容易暴露',
      mods: { ctrl: 0.16, acc: 0.06, mob: -0.02 },
      flash: 1.85,
    },
  },
  barrel: {
    long: {
      name: '长枪管',
      flavor: '更长膛线：射程与精度大涨，抬枪变慢、跑动更沉',
      mods: { range: 0.20, acc: 0.15, mob: -0.10, ctrl: 0.04 },
    },
    short: {
      name: '短枪管',
      flavor: '短管：抬枪极快、跑得更快，但射程与控制下降',
      mods: { mob: 0.20, range: -0.15, acc: -0.08, ctrl: -0.10, fire: 0.03 },
    },
  },
  underbarrel: {
    vertical: {
      name: '垂直握把',
      flavor: '把枪口按死，连射更容易压住',
      mods: { ctrl: 0.22, mob: -0.04, spread: -0.04 },
    },
    angled: {
      name: '轻型握把',
      flavor: '轻量握把：抬枪更快、跑动更顺',
      mods: { mob: 0.10, ctrl: 0.03 },
    },
  },
  magazine: {
    extended: {
      name: '扩容弹匣',
      flavor: '更多子弹，但换弹更慢、枪更沉',
      mods: { magAdd: 15, reload: -0.15, mob: -0.03 },
    },
    quick: {
      name: '快速弹匣',
      flavor: '换弹更快，但载弹量减少',
      mods: { reload: 0.22, magAdd: -10, mob: 0.02 },
    },
  },
  stock: {
    heavy: {
      name: '重型枪托',
      flavor: '重枪托压住后坐，连续点射更稳',
      mods: { acc: 0.15, ctrl: 0.10, mob: -0.08 },
    },
    light: {
      name: '轻型枪托',
      flavor: '轻枪托：跑动与抬枪更快，稳定性下降',
      mods: { mob: 0.12, fire: 0.02, acc: -0.05, ctrl: -0.05 },
    },
  },
  sight: {
    reflex: {
      name: '红点瞄镜',
      flavor: '1 倍红点：开镜更快、视野更宽，贴脸有底气',
      mods: { acc: 0.05, mob: -0.02, adsIn: 0.10, fovMul: 0.94 },
    },
    scope: {
      name: '4x 光学镜',
      flavor: '4 倍放大看清中远距离，但举枪更慢、枪头更沉',
      mods: { acc: 0.12, range: 0.08, mob: -0.06, ctrl: -0.02, adsIn: -0.18, fovMul: 0.72 },
    },
  },
};

/** 每把枪的配件名字：同一槽位在不同枪上有不同的叫法 */
const NAMES = {
  muzzle: {
    AR: { suppressor: '战术消音器', compensator: '制退补偿器' },
    SMG: { suppressor: '微声消音器', compensator: '枪口补偿器' },
    SR: { suppressor: '低语消音器', compensator: '高精度制退器' },
    LMG: { suppressor: '重型消音器', compensator: '重型制退器' },
    SHOTGUN: { suppressor: '短管消音器', compensator: '鸭嘴收束器' },
    PISTOL: { suppressor: '紧凑消音器', compensator: '手枪补偿器' },
  },
  barrel: {
    AR: { long: '突击长枪管', short: '突击短枪管' },
    SMG: { long: '加长枪管', short: '紧凑短枪管' },
    SR: { long: '高精度狙击枪管', short: '短截枪管' },
    LMG: { long: '重型长枪管', short: '突击短管' },
    SHOTGUN: { long: '收束长枪管', short: '短管霰弹枪管' },
    PISTOL: { long: '加长枪管', short: '短滑套' },
  },
  underbarrel: {
    AR: { vertical: '垂直握把', angled: '轻型握把' },
    SMG: { vertical: '战术垂直握把', angled: '轻型握把' },
    SR: { vertical: '战术两脚架', angled: '轻型握把' },
    LMG: { vertical: '重型垂直握把', angled: '折叠两脚架' },
    SHOTGUN: { vertical: '前垂直握把', angled: '轻型护木握把' },
    PISTOL: { vertical: '激光指示器', angled: '战术配重导轨' },
  },
  magazine: {
    AR: { extended: '扩容弹匣', quick: '快速弹匣' },
    SMG: { extended: '大容量弹匣', quick: '快速弹匣' },
    SR: { extended: '重弹口径套件', quick: '快速弹匣' },
    LMG: { extended: '扩容弹链箱', quick: '快速弹链' },
    SHOTGUN: { extended: '扩容弹仓', quick: '快速装填器' },
    PISTOL: { extended: '扩容弹匣', quick: '快速弹匣' },
  },
  stock: {
    AR: { heavy: '重型枪托', light: '轻型枪托' },
    SMG: { heavy: '稳定枪托', light: '折叠轻枪托' },
    SR: { heavy: '精确枪托', light: '轻型枪托' },
    LMG: { heavy: '重型枪托', light: '轻型枪托' },
    SHOTGUN: { heavy: '后坐缓冲枪托', light: '轻量枪托' },
    PISTOL: { heavy: '配重握把', light: '轻量套筒' },
  },
  sight: {
    AR: { reflex: '全息瞄镜', scope: '4x 精准瞄镜' },
    SMG: { reflex: '微型红点', scope: '紧凑 4x 镜' },
    SR: { reflex: '近战红点镜', scope: '6x 高倍瞄准镜' },
    LMG: { reflex: '战斗红点', scope: '重型 4x 镜' },
    SHOTGUN: { reflex: '鬼环瞄镜', scope: '收束瞄准镜' },
    PISTOL: { reflex: '微型红点', scope: '竞赛光学镜' },
  },
};

/** 弹匣容量增减：按武器定位给绝对发数，而不是统一 +15 */
const MAG_ADD = {
  AR: [15, -10],
  SMG: [20, -12],
  SR: [2, -1],
  LMG: [40, -30],
  SHOTGUN: [3, -1],
  PISTOL: [6, -4],
};

/**
 * 按武器定位微调配件数值：这是"每把枪配件不一样"的核心。
 * 例：狙击枪的长枪管射程/精度加得更狠；冲锋枪短管机动加得更多；
 *     霰弹枪的长枪管本质是"收束器"（加精准）；手枪的下挂是激光。
 */
function tuneMods(cat, slot, opt, weapon) {
  const base = OPTION_BASE[slot][opt];
  const m = { ...base.mods };

  // 弹匣：先按定位写死发数
  if (slot === 'magazine') {
    const pair = MAG_ADD[cat] || [10, -8];
    m.magAdd = opt === 'extended' ? pair[0] : pair[1];
  }

  // 狙击：重弹口径替代扩容弹匣（提升躯干伤害）
  if (cat === 'SR' && slot === 'magazine' && opt === 'extended') {
    return { dmg: 0.12, acc: 0.05, range: 0.08, magAdd: -1, reload: -0.06, ctrl: -0.10 };
  }

  if (cat === 'SR') {
    if (slot === 'barrel' && opt === 'long') { m.acc += 0.06; m.range += 0.10; m.mob -= 0.04; }
    if (slot === 'barrel' && opt === 'short') { m.acc -= 0.06; m.range -= 0.05; }
    if (slot === 'muzzle' && opt === 'compensator') { m.ctrl += 0.10; }
    if (slot === 'underbarrel' && opt === 'vertical') { m.ctrl += 0.12; m.mob -= 0.05; }
    if (slot === 'stock' && opt === 'heavy') { m.acc += 0.05; m.ctrl += 0.05; }
    // 狙击自带高倍镜：红点 = 快瞄近战取向（视野更宽、举枪更快），
    // 6x 高倍镜继续压 fov 但举枪更慢
    if (slot === 'sight' && opt === 'reflex') {
      return { acc: 0.04, adsIn: 0.16, fovMul: 1.2, mob: -0.01, ctrl: -0.03 };
    }
    if (slot === 'sight' && opt === 'scope') {
      return { acc: 0.10, range: 0.06, adsIn: -0.24, fovMul: 0.82, mob: -0.05 };
    }
  } else if (cat === 'SMG') {
    if (slot === 'barrel' && opt === 'short') { m.mob += 0.08; m.range -= 0.05; }
    if (slot === 'barrel' && opt === 'long') { m.range += 0.05; }
    if (slot === 'stock' && opt === 'light') { m.mob += 0.04; }
  } else if (cat === 'SHOTGUN') {
    if (slot === 'barrel' && opt === 'long') { m.acc += 0.20; m.range += 0.12; m.mob -= 0.02; }
    // 霰弹枪的“短管 / 轻枪托”同时加快循环，对应需求里的“增加射速”
    if (slot === 'barrel' && opt === 'short') { m.mob += 0.06; m.acc -= 0.10; m.fire += 0.06; }
    if (slot === 'stock' && opt === 'light') { m.fire += 0.08; m.mob += 0.03; }
    if (slot === 'muzzle' && opt === 'compensator') { m.acc += 0.12; m.range += 0.06; }
  } else if (cat === 'LMG') {
    if (slot === 'barrel' && opt === 'long') { m.ctrl += 0.06; m.mob -= 0.06; }
    if (slot === 'stock' && opt === 'heavy') { m.ctrl += 0.08; }
  } else if (cat === 'PISTOL') {
    if (slot === 'barrel' && opt === 'long') { m.mob -= 0.06; m.range += 0.06; }
    if (slot === 'barrel' && opt === 'short') { m.mob += 0.06; }
    if (slot === 'stock' && opt === 'heavy') { m.ctrl += 0.05; }
    // 手枪瞄具：竞赛光学镜本身就是手枪的“重装”取向
    if (slot === 'sight') {
      return opt === 'reflex'
        ? { acc: 0.08, adsIn: 0.10, fovMul: 0.92, mob: -0.01 }
        : { acc: 0.06, fovMul: 0.80, adsIn: -0.14, mob: -0.05, ctrl: 0.03 };
    }
    // 手枪没有护木：下挂位改成激光 / 配重
    if (slot === 'underbarrel') {
      return opt === 'vertical'
        ? { acc: 0.10, spread: -0.08, mob: 0.02 }
        : { ctrl: 0.10, acc: 0.02, mob: -0.02 };
    }
  }

  // 每把枪再按"重量"微调一点：同样的长枪管，装在 M4 上和装在 SCAR-H 上
  // 机动惩罚不同。这样即便同属 AR，配件数值也不是复制粘贴。
  const weight = 1 - (baseStats(weapon.id).mobility / 100);
  if (slot === 'barrel' || slot === 'stock' || slot === 'underbarrel') {
    m.mob = (m.mob || 0) * (1 - weight * 0.16);
    if (m.acc) m.acc *= (1 + weight * 0.08);
  }
  return m;
}

/** 配件带来的视觉标记（枪模上真的会长出消音器 / 长枪管 / 弹匣 / 瞄具） */
function visualOf(slot, opt) {
  return {
    muzzle: { suppressor: 'suppressor', compensator: 'compensator' },
    barrel: { long: 'barrelLong', short: 'barrelShort' },
    underbarrel: { vertical: 'gripV', angled: 'gripA' },
    magazine: { extended: 'magExt', quick: 'magQuick' },
    stock: { heavy: 'stockH', light: 'stockL' },
    sight: { reflex: 'sightReflex', scope: 'sightScope' },
  }[slot]?.[opt] || null;
}

/** 配件效果 → 面板上的小标签（+ 绿 / − 红），文案自动生成，永远和数值一致 */
const EFFECT_LABEL = {
  dmg: '伤害', fire: '射速', acc: '精准', mob: '机动', ctrl: '控制',
  range: '射程', reload: '换弹', spread: '扩散',
};

function chipsOf(mods, extra = {}) {
  const chips = [];
  for (const [key, label] of Object.entries(EFFECT_LABEL)) {
    const v = mods[key];
    if (!v) continue;
    // 换弹 / 扩散：数值为负 = 更慢/更散，显示时按"玩家感知"翻转
    const positiveGood = key === 'reload' || key === 'spread' ? false : true;
    const good = positiveGood ? v > 0 : v < 0;
    chips.push({ key, label, value: v, pct: Math.round(Math.abs(v) * 100), good });
  }
  if (mods.magAdd) chips.push({ key: 'mag', label: '载弹', text: `${mods.magAdd > 0 ? '+' : ''}${mods.magAdd}`, good: mods.magAdd > 0 });
  if (mods.fovMul && mods.fovMul !== 1) {
    // fov 越低 = 放大越强：换算成倍率展示（0.72 → 约 1.4x）
    const zoom = Math.round((1 / mods.fovMul) * 10) / 10;
    chips.push({ key: 'zoom', label: '开镜倍率', text: `${zoom}x`, good: mods.fovMul < 1 });
  }
  if (mods.adsIn) {
    chips.push({ key: 'adsIn', label: '开镜速度', text: `${mods.adsIn > 0 ? '+' : ''}${Math.round(mods.adsIn * 100)}%`, good: mods.adsIn > 0 });
  }
  if (extra.flash && extra.flash !== 1) {
    chips.push({ key: 'flash', label: '火光', text: extra.flash < 1 ? '隐蔽' : '暴露', good: extra.flash < 1 });
  }
  return chips;
}

/* ============================== 目录（每把枪一份） ============================== */

const CATALOG = new Map();

function buildCatalog(weapon) {
  const cat = weapon.category;
  const slots = {};
  if (cat === 'MELEE') return { weapon, slots };

  for (const slot of SLOT_DEFS) {
    const options = {};
    for (const optId of Object.keys(OPTION_BASE[slot.id])) {
      const base = OPTION_BASE[slot.id][optId];
      const mods = tuneMods(cat, slot.id, optId, weapon);
      let flavor = base.flavor;
      let label = NAMES[slot.id]?.[cat]?.[optId] || base.name;
      // 枪械专属叫法（需求里的"AK-47 突击长枪管"）
      if (cat === 'SR' && slot.id === 'magazine' && optId === 'extended') {
        flavor = '换用更大口径重弹：躯干伤害提升，但后坐更猛、弹匣少一发';
      }
      if (cat === 'PISTOL' && slot.id === 'underbarrel' && optId === 'vertical') {
        flavor = '激光指示器收紧腰射散布，跑动开火更有底气';
      }
      if (cat === 'SHOTGUN' && slot.id === 'barrel' && optId === 'long') {
        flavor = '收束枪管把 8 枚弹丸压成一团，中距离也能打满伤害';
      }
      options[optId] = {
        id: optId,
        slot: slot.id,
        label,
        name: `${weapon.name} ${label}`,
        flavor,
        mods,
        chips: chipsOf(mods, { flash: base.flash }),
        flash: base.flash ?? 1,
        silenced: !!base.silenced,
        visual: visualOf(slot.id, optId),
        unlockLevel: slot.unlockLevel + (Object.keys(OPTION_BASE[slot.id]).indexOf(optId) === 0 ? 0 : OPTION_LEVEL_GAP),
      };
    }
    slots[slot.id] = { ...slot, options };
  }
  return { weapon, slots };
}

/** 取某把枪的专属配件字典（懒构建 + 缓存，保证"枪枪不同"） */
export function getWeaponCatalog(weaponId) {
  if (CATALOG.has(weaponId)) return CATALOG.get(weaponId);
  const weapon = WEAPON_DATA[weaponId];
  if (!weapon) return null;
  const entry = buildCatalog(weapon);
  CATALOG.set(weaponId, entry);
  return entry;
}

/* ============================== 基础属性 ============================== */

/**
 * 5 项基础属性（0–100，人工标定）。
 * 面板用它们做底，配件在百分比上做增减；这样每把枪的性格一眼能看出来：
 *   AWP 伤害/精准爆表、射速/机动极低；Uzi 射速极高、伤害低。
 */
const BASE_STATS = {
  vk47: { damage: 52, fireRate: 62, accuracy: 63, mobility: 58, control: 55 },
  m4a1: { damage: 44, fireRate: 73, accuracy: 72, mobility: 64, control: 66 },
  ak74: { damage: 57, fireRate: 60, accuracy: 55, mobility: 55, control: 47 },
  scarh: { damage: 66, fireRate: 53, accuracy: 63, mobility: 48, control: 41 },
  type95: { damage: 48, fireRate: 67, accuracy: 68, mobility: 62, control: 60 },
  hk416: { damage: 46, fireRate: 71, accuracy: 71, mobility: 65, control: 64 },

  mp5: { damage: 34, fireRate: 84, accuracy: 62, mobility: 74, control: 72 },
  uzi: { damage: 28, fireRate: 92, accuracy: 48, mobility: 80, control: 64 },
  p90: { damage: 36, fireRate: 81, accuracy: 65, mobility: 76, control: 70 },

  awp: { damage: 96, fireRate: 8, accuracy: 95, mobility: 30, control: 22 },
  kar98: { damage: 90, fireRate: 6, accuracy: 92, mobility: 32, control: 18 },
  m24: { damage: 92, fireRate: 9, accuracy: 94, mobility: 31, control: 25 },

  m249: { damage: 50, fireRate: 66, accuracy: 45, mobility: 25, control: 38 },
  xm1014: { damage: 74, fireRate: 36, accuracy: 28, mobility: 52, control: 30 },

  glock: { damage: 30, fireRate: 40, accuracy: 58, mobility: 82, control: 70 },
  deagle: { damage: 62, fireRate: 26, accuracy: 60, mobility: 66, control: 35 },
  usp: { damage: 36, fireRate: 35, accuracy: 68, mobility: 84, control: 75 },

  knife: { damage: 55, fireRate: 20, accuracy: 0, mobility: 95, control: 90 },
  karambit: { damage: 62, fireRate: 24, accuracy: 0, mobility: 97, control: 92 },
  machete: { damage: 58, fireRate: 16, accuracy: 0, mobility: 88, control: 85 },
};

export function baseStats(weaponId) {
  const s = BASE_STATS[weaponId] || { damage: 50, fireRate: 50, accuracy: 50, mobility: 50, control: 50 };
  return { ...s };
}

const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function mergeMods(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    if (typeof v !== 'number') continue;
    // fovMul 是乘法语义（开镜视野倍率），不能累加
    if (k === 'fovMul') target[k] = (target[k] ?? 1) * v;
    else target[k] += v;
  }
}

/* ============================== 结算 ============================== */

/**
 * 核心：把「武器基础数值 + 已装配件」算成一份可直接上战场的 spec。
 *
 * 返回：
 *   spec      真实武器参数（rpm / 扩散 / 后坐 / 弹匣 / 换弹 / 开镜 / 移速）
 *   stats     5 项面板属性（value 已 clamp 到 100，raw 可 > 100 = 爆表）
 *   mods      本次改装的合计修正
 *   options   已装配件对象数组
 *   baseStats 未改装前的面板值
 */
export function resolveWeapon(weaponId, attachments = {}, camoOverride, skinId = 'default') {
  const base = WEAPON_DATA[weaponId];
  if (!base) return null;
  const catalog = getWeaponCatalog(weaponId);
  const picked = attachments && typeof attachments === 'object' ? attachments : {};

  const mods = {
    dmg: 0, fire: 0, acc: 0, mob: 0, ctrl: 0,
    range: 0, reload: 0, magAdd: 0, spread: 0,
    adsIn: 0, fovMul: 1,
    flash: 1, silenced: false,
  };
  const options = [];
  const attach = {};
  let flashSet = false;

  if (catalog && base.category !== 'MELEE') {
    for (const slot of SLOT_DEFS) {
      const optId = picked[slot.id];
      const opt = optId ? catalog.slots[slot.id]?.options?.[optId] : null;
      // 写入视觉映射名（barrelLong / gripV / magExt / stockH…），
      // 枪模外观系统按这个名字加零件；原始 optId 存档里不受影响
      attach[slot.id] = opt ? (opt.visual || opt.id) : null;
      if (!opt) continue;
      options.push(opt);
      mergeMods(mods, opt.mods);
      if (!flashSet && opt.flash !== 1) { mods.flash = opt.flash; flashSet = true; }
      if (opt.silenced) mods.silenced = true;
    }
  }

  // ---------- 真实手感 ----------
  const b = baseStats(weaponId);
  // 基础机动性也真的影响移速：狙击 / 机枪更沉，冲锋枪更轻快，
  // 再叠加配件带来的百分比。这样面板上的"机动性"不是装饰数字。
  const weaponMove = 0.86 + (b.mobility / 100) * 0.26;

  // 商城皮肤（v0.12）：覆盖枪模材质颜色 + 专属纹样 + 枪口火焰色。
  // 颜色 undefined 的部件保留原厂军规配色；纹样与迷彩共用 Camo 管线。
  let skin = null;
  let skinModel = null;
  try {
    // 延迟 import 会破坏打包，这里用静态导入的表（文件顶部已 import）
    skin = SKIN_TABLE?.[skinId] || null;
  } catch { /* 表缺失时静默回退原厂 */ }
  if (skin && skin.colors && Object.keys(skin.colors).length) {
    // 皮肤与迷彩完美融合：保留特殊皮肤的高饱和配色与 PBR 发光属性，
    // 若玩家选了自定义迷彩则叠加自定义迷彩纹样，否则使用皮肤专属高对比纹样。
    skinModel = {
      ...base.model,
      ...skin.colors,
      skinId: skin.id,
      matProps: skin.matProps || null,
      camo: camoOverride ? { ...camoOverride } : (skin.pattern ? { ...skin.pattern } : base.model.camo),
    };
  }

  const spec = {
    ...base,
    spread: { ...base.spread },
    ads: { ...base.ads },
    recoil: { ...base.recoil },
    attach,
    mods,
    model: skinModel
      ? skinModel
      : (camoOverride
          ? { ...base.model, camo: camoOverride, matProps: skin?.matProps || null }
          : { ...base.model, matProps: skin?.matProps || null }),
    // 换弹 / 开镜 / 移速的最终倍率（视图模型与 Player 直接读）
    mobilityBase: round2(weaponMove * (1 + mods.mob * 0.6)),
    flashScale: mods.flash,
    silenced: mods.silenced,
    // 皮肤枪口火焰色（未装备皮肤 = 默认暖黄火光）
    skinId: skin ? skin.id : 'default',
    flashColor: skin?.flash ?? 0xffd98a,
  };

  if (base.category !== 'MELEE') {
    spec.damage = round1(base.damage * (1 + mods.dmg));
    spec.rpm = Math.max(10, Math.round(base.rpm * (1 + mods.fire)));
    spec.fireInterval = round2(60 / spec.rpm);   // 开火间隔（秒），射击系统直接读它
    spec.magSize = Math.max(1, Math.round(base.magSize + mods.magAdd));
    spec.reserveMax = Math.max(spec.magSize, Math.round(base.reserveMax + mods.magAdd * 3));
    spec.reserveCap = Math.max(spec.reserveMax, Math.round(base.reserveCap + mods.magAdd * 3));
    spec.reloadTime = round2(base.reloadTime / (1 + mods.reload));
    spec.range = Math.round(base.range * (1 + mods.range));

    // 精准：扩散收束；控制：后坐与连射扩散增长
    spec.spread.base = round2((base.spread.base / (1 + mods.acc * 1.25)) * (1 + mods.spread));
    spec.spread.move = round2(base.spread.move / (1 + mods.acc * 1.1));
    spec.spread.max = round2(base.spread.max / (1 + mods.ctrl * 0.8));
    spec.spread.perShot = round2(base.spread.perShot / (1 + mods.ctrl * 1.2));
    spec.recoil.pitch = round2(base.recoil.pitch / (1 + mods.ctrl * 1.35));
    spec.recoil.yaw = round2(base.recoil.yaw / (1 + mods.ctrl * 1.35));
    spec.recoil.visual = round2(base.recoil.visual / (1 + mods.ctrl * 0.6));
    spec.ads.inTime = round2(base.ads.inTime / (1 + mods.mob * 1.15));
    spec.ads.spreadMul = round2(base.ads.spreadMul / (1 + mods.acc * 0.5));
    spec.ads.recoilMul = round2(base.ads.recoilMul / (1 + mods.ctrl * 0.6));

    // 瞄具：fovMul 直接改开镜放大（fov 越低越近），adsIn 改举枪速度
    if (mods.fovMul !== 1) spec.ads.fov = round2(base.ads.fov * mods.fovMul);
    if (mods.adsIn) spec.ads.inTime = round2(base.ads.inTime / ((1 + mods.mob * 1.15) * (1 + mods.adsIn)));
  }

  // ---------- 面板属性 ----------
  const raw = {
    damage: round1(b.damage * (1 + mods.dmg)),
    fireRate: round1(b.fireRate * (1 + mods.fire)),
    accuracy: round1(b.accuracy * (1 + mods.acc - mods.spread)),
    mobility: round1(b.mobility * (1 + mods.mob)),
    control: round1(b.control * (1 + mods.ctrl)),
    range: round1(clamp((spec.range / 1.3), 0, 130)),
  };
  const stats = {
    damage: clamp(Math.round(raw.damage), 0, 100),
    fireRate: clamp(Math.round(raw.fireRate), 0, 100),
    accuracy: clamp(Math.round(raw.accuracy), 0, 100),
    mobility: clamp(Math.round(raw.mobility), 0, 100),
    control: clamp(Math.round(raw.control), 0, 100),
    range: clamp(Math.round(raw.range), 0, 100),
  };
  const rawStats = {
    damage: raw.damage, fireRate: raw.fireRate, accuracy: raw.accuracy,
    mobility: raw.mobility, control: raw.control, range: raw.range,
  };

  return { spec, stats, rawStats, mods, options, baseStats: b, catalog };
}

/** 单条属性变化（带符号，保留 1 位小数），UI 显示 +2.4 / −8.0 */
export function statDelta(raw, base) {
  const d = round1(raw - base);
  return d === 0 ? 0 : d;
}


/**
 * 需求里点名的结算函数：calculateStats(weapon, attachments)。
 * 传武器 id 或 spec 都可以，返回与 resolveWeapon 相同的结构。
 * 面板、进游戏前的参数重建、调试台都走同一个入口，避免两套算法漂移。
 */
export function calculateStats(weapon, attachments = {}) {
  const id = typeof weapon === 'string' ? weapon : weapon?.id;
  return resolveWeapon(id, attachments);
}
