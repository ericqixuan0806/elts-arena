/**
 * Weapons —— 武器数据 + 低模生成器 + 射击系统（Stage 2）
 * ------------------------------------------------------------------
 * 三段式，互相独立：
 *
 *   WEAPON_DATA     纯数值表。Stage 5 补到 20 把时只在这里加条目。
 *   buildGun/buildPistol 形状系统：每把枪一份 shape 档案，参数拼出独立外形。
 *   WeaponSystem    状态机：射速 / 弹匣 / 换弹 / 后坐力 / 扩散 / 视图模型动画。
 *
 * 渲染隔离：枪模放在独立的 gunScene 里，主场景渲染完再 clearDepth 渲染一遍，
 * 这样贴近墙壁时枪不会插进墙里，也不需要把枪缩小到穿模都看不见。
 *
 * 射线：不引物理引擎，直接对 World.colliders（数字 AABB）和 Targets 求交。
 * 每发一次 ~90 次盒测试，比 Raycaster + BVH 更轻。
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { hitNormal } from '../core/Raycast.js';
import { DEFAULT_CROSSHAIR } from '../ui/Crosshair.js';
import { resolveWeapon, SLOT_DEFS } from './Attachments.js';
import { buildWeaponModelFor as _buildWeaponModelNew, disposeModelGroup as _disposeModelNew } from './WeaponModels.js';

/* ============================== 数值表 ============================== */

/** 分类中文名（HUD / 大厅展示用） */
export const CATEGORY_LABEL = {
  AR: '突击步枪', SMG: '冲锋枪', SR: '狙击枪', LMG: '轻机枪',
  SHOTGUN: '霰弹枪', PISTOL: '手枪', MELEE: '近战武器',
};

/** 槽位：1=主武器 2=副武器(手枪) 3=近战(刀) */
export const SLOT_LABEL = { primary: '主武器', secondary: '副武器', melee: '近战' };

/** 默认扩散 / 开镜 / 后坐模板；每把枪只覆盖差异项，保证数值完全不同 */
const DEFAULTS = {
  spread: { base: 0.7, perShot: 0.3, max: 5.0, recovery: 6.0, move: 1.6, air: 3.2 },
  ads: { fov: 55, sensMul: 0.7, spreadMul: 0.35, recoilMul: 0.75, moveMul: 0.75,
         pos: [0, -0.054, -0.5], rotY: 0, roll: 0, scale: 0.58, inTime: 0.13 },
  recoil: { pitch: 1.1, yaw: 0.4, recovery: 8.0, visual: 0.6 },
  model: { receiver: 0x394452, handguard: 0x6d6152, metal: 0x7b8794, dark: 0x252d36, accent: 0xc9ff3f, kind: 'rifle' },
};

/** 有效射程（米）：超过后伤害开始衰减，最低保留 50% */
const RANGE_BY_CATEGORY = {
  AR: 45, SMG: 26, SR: 120, LMG: 60, SHOTGUN: 18, PISTOL: 30, MELEE: 2.5,
};

/**
 * 武器工厂：合并默认模板 + 每把枪的差异化参数。
 * kind 决定低模外形：rifle / pistol / sniper / lmg / shotgun / melee。
 * 枪匠配件不写在这里：每把枪的专属配件表由 Attachments.js 按需生成，
 * 结算后的 spec.attach 记录当前装了哪几个槽位。
 */
function makeSpec(id, name, category, slot, o) {
  return {
    id, name, category, slot,
    unlockPrice: o.unlockPrice ?? 0,
    melee: category === 'MELEE',
    damage: o.damage,
    headMultiplier: o.headMultiplier ?? 2.0,
    rpm: o.rpm,
    magSize: o.magSize ?? 30,
    reserveMax: o.reserveMax ?? (o.magSize ?? 30) * 4,
    reloadTime: o.reloadTime ?? 2.0,
    range: o.range ?? RANGE_BY_CATEGORY[category] ?? 40,
    killReward: o.killReward ?? 15,
    headshotBonus: o.headshotBonus ?? 5,
    ammoRefund: o.ammoRefund ?? 12,
    reserveCap: o.reserveCap ?? 240,
    // 切枪动画时长（手枪定位"近战救命"，切得明显比长枪快）
    switchTime: o.switchTime ?? 0.32,
    flashScale: o.flashScale,
    spread: { ...DEFAULTS.spread, ...(o.spread || {}) },
    ads: { ...DEFAULTS.ads, ...(o.ads || {}) },
    recoil: { ...DEFAULTS.recoil, ...(o.recoil || {}) },
    model: { ...DEFAULTS.model, ...(o.model || {}) },
  };
}

export const WEAPON_DATA = {
  // ---------- 主武器：突击步枪 AR ----------
  vk47: makeSpec('vk47', 'VK-47', 'AR', 'primary', {
    unlockPrice: 0, damage: 34, headMultiplier: 3.0, rpm: 600, magSize: 30, reserveMax: 120, reloadTime: 2.05,
    spread: { base: 0.55, perShot: 0.22, max: 4.0, recovery: 7.5, move: 1.2 },
    ads: { fov: 52, sensMul: 0.65, spreadMul: 0.3, recoilMul: 0.72, moveMul: 0.72, scale: 0.58, inTime: 0.12 },
    recoil: { pitch: 1.67, yaw: 0.60, recovery: 7.2, visual: 0.74 },  // v0.12.20：伤害34≥33，后坐力再×1.35（v0.12.16 已×1.3），明显难控
    model: { receiver: 0x2f3a46, handguard: 0x8a7a5c, metal: 0x6f7b88, dark: 0x222a33, accent: 0xc9ff3f, kind: 'rifle',
      camo: { pattern: 'wood', seed: 11, parts: ['handguard'] }, stockMat: 'handguard', shape: { recLen: 0.40, recH: 0.102, hg: 'akWood', hgLen: 0.21, barrel: 0.26, barrelR: 0.013, brake: 'slant', gasTube: 1, cleanRod: 1, mag: 'akCurved', stock: 'akFixed', sight: 'ak' },},
  }),
  m4a1: makeSpec('m4a1', 'M4A1', 'AR', 'primary', {
    unlockPrice: 1800, damage: 30, rpm: 750, magSize: 30, reloadTime: 1.95, killReward: 15,
    spread: { base: 0.42, perShot: 0.18, max: 3.2, recovery: 8.5, move: 1.0 },
    ads: { fov: 54, sensMul: 0.68, spreadMul: 0.28, recoilMul: 0.68, scale: 0.6 },
    recoil: { pitch: 0.72, yaw: 0.28, recovery: 10.0, visual: 0.5 },
    model: { receiver: 0x323a42, handguard: 0x76705a, metal: 0x8d99a6, dark: 0x1f262e, accent: 0x55d8ff, kind: 'rifle',
      camo: { pattern: 'digital', seed: 21 }, shape: { recLen: 0.42, recH: 0.104, hg: 'ribs', hgLen: 0.24, barrel: 0.30, barrelR: 0.0125, brake: 'birdcage', mag: 'straight', stock: 'tube', sight: 'carry' },},
  }),
  ak74: makeSpec('ak74', 'AK-74', 'AR', 'primary', {
    unlockPrice: 2200, damage: 38, rpm: 570, magSize: 30, reloadTime: 2.2,
    spread: { base: 0.68, perShot: 0.28, max: 4.6, recovery: 6.5, move: 1.4 },
    ads: { fov: 53, sensMul: 0.66, spreadMul: 0.34, recoilMul: 0.8, scale: 0.6 },
    recoil: { pitch: 2.37, yaw: 0.88, recovery: 5.6, visual: 0.88 },  // v0.12.20：伤害38≥33，后坐力再×1.35（v0.12.16 已×1.3），明显难控
    model: { receiver: 0x33261e, handguard: 0x7a4526, metal: 0x9a8060, dark: 0x211a15, accent: 0xff8a3d, kind: 'rifle',
      camo: { pattern: 'wood', seed: 32, parts: ['handguard'] }, stockMat: 'handguard', shape: { recLen: 0.40, recH: 0.102, hg: 'akRib', hgLen: 0.21, barrel: 0.26, barrelR: 0.013, brake: 'comp', gasTube: 1, mag: 'akCurved', stock: 'akFixed', sight: 'ak' },},
  }),
  scarh: makeSpec('scarh', 'SCAR-H', 'AR', 'primary', {
    unlockPrice: 3200, damage: 44, rpm: 500, magSize: 20, reloadTime: 2.35,
    spread: { base: 0.6, perShot: 0.3, max: 4.2, recovery: 6.2, move: 1.5 },
    ads: { fov: 51, sensMul: 0.62, spreadMul: 0.32, recoilMul: 0.85, scale: 0.57 },
    recoil: { pitch: 2.72, yaw: 0.97, recovery: 5.2, visual: 0.94 },  // v0.12.20：伤害44≥33，后坐力再×1.35（v0.12.16 已×1.3），明显难控
    model: { receiver: 0x4a4338, handguard: 0x5c5342, metal: 0x8a8276, dark: 0x242019, accent: 0xe8c14a, kind: 'rifle',
      camo: { pattern: 'camo', seed: 41 }, shape: { recLen: 0.46, recH: 0.115, hg: 'scar', hgLen: 0.24, barrel: 0.30, barrelR: 0.015, brake: 'prong', mag: 'wide', stock: 'scar', sight: 'low' },},
  }),
  type95: makeSpec('type95', 'Type-95', 'AR', 'primary', {
    unlockPrice: 2600, damage: 32, rpm: 680, magSize: 30, reloadTime: 2.1,
    spread: { base: 0.5, perShot: 0.2, max: 3.8, recovery: 7.8, move: 1.1 },
    ads: { fov: 53, sensMul: 0.67, spreadMul: 0.3, recoilMul: 0.7, scale: 0.59 },
    recoil: { pitch: 0.85, yaw: 0.3, recovery: 9.2, visual: 0.55 },
    model: { receiver: 0x2f3a46, handguard: 0x3a4754, metal: 0x717e8c, dark: 0x1e252d, accent: 0x7bd6a0, kind: 'rifle',
      camo: { pattern: 'splinter', seed: 51 }, shape: { bullpup: 1, bodyLen: 0.62, bodyH: 0.155, recW: 0.09, hg: 'slim', hgLen: 0.17, barrel: 0.20, barrelR: 0.012, brake: 'short', mag: 'bullpup', stock: 'none', sight: 'carry' },},
  }),
  hk416: makeSpec('hk416', 'HK-416', 'AR', 'primary', {
    unlockPrice: 2400, damage: 31, rpm: 720, magSize: 30, reloadTime: 1.98,
    spread: { base: 0.46, perShot: 0.19, max: 3.4, recovery: 8.2, move: 1.05 },
    ads: { fov: 54, sensMul: 0.69, spreadMul: 0.29, recoilMul: 0.7, scale: 0.6 },
    recoil: { pitch: 0.78, yaw: 0.29, recovery: 9.6, visual: 0.52 },
    model: { receiver: 0x2e3a48, handguard: 0x3d4b5c, metal: 0x8894a1, dark: 0x20272e, accent: 0x9ab0ff, kind: 'rifle',
      camo: { pattern: 'hex', seed: 61 }, shape: { recLen: 0.42, recH: 0.104, hg: 'rail', hgLen: 0.23, barrel: 0.28, barrelR: 0.0125, brake: 'short', mag: 'straight', stock: 'tube', sight: 'flip' },},
  }),
  // ---------- 主武器：冲锋枪 SMG ----------
  mp5: makeSpec('mp5', 'MP5', 'SMG', 'primary', {
    unlockPrice: 1500, damage: 24, rpm: 900, magSize: 30, reloadTime: 1.8,
    spread: { base: 0.55, perShot: 0.24, max: 4.5, recovery: 7.0, move: 0.9 },
    ads: { fov: 57, sensMul: 0.78, spreadMul: 0.4, recoilMul: 0.65, scale: 0.62, moveMul: 0.85 },
    recoil: { pitch: 0.6, yaw: 0.24, recovery: 10.5, visual: 0.45 },
    model: { receiver: 0x2b333b, handguard: 0x343d46, metal: 0x757f8a, dark: 0x1a2026, accent: 0xc9ff3f, kind: 'rifle',
      camo: { pattern: 'carbon', seed: 71 }, shape: { recLen: 0.36, recH: 0.09, hg: 'slim', hgLen: 0.20, barrel: 0.20, barrelR: 0.011, brake: 'nut', mag: 'slimCurved', stock: 'folding', sight: 'drum' },},
  }),
  uzi: makeSpec('uzi', 'Uzi', 'SMG', 'primary', {
    unlockPrice: 1200, damage: 20, rpm: 1050, magSize: 32, reloadTime: 1.7,
    spread: { base: 0.85, perShot: 0.34, max: 6.0, recovery: 6.0, move: 1.0 },
    ads: { fov: 60, sensMul: 0.82, spreadMul: 0.48, recoilMul: 0.62, scale: 0.66, moveMul: 0.88 },
    recoil: { pitch: 0.5, yaw: 0.3, recovery: 11.0, visual: 0.4 },
    model: { receiver: 0x444a50, handguard: 0x50565c, metal: 0x8a929a, dark: 0x24282c, accent: 0xffd166, kind: 'rifle',
      camo: { pattern: 'brushed', seed: 81 }, shape: { recLen: 0.28, recH: 0.10, hg: 'none', hgLen: 0, barrel: 0.13, barrelR: 0.012, brake: 'none', mag: 'inGrip', stock: 'wire', sight: 'low' },},
  }),
  p90: makeSpec('p90', 'P90', 'SMG', 'primary', {
    unlockPrice: 2800, damage: 26, rpm: 850, magSize: 50, reloadTime: 2.4,
    spread: { base: 0.62, perShot: 0.22, max: 4.0, recovery: 7.5, move: 1.0 },
    ads: { fov: 57, sensMul: 0.76, spreadMul: 0.38, recoilMul: 0.68, scale: 0.63, moveMul: 0.84 },
    recoil: { pitch: 0.66, yaw: 0.26, recovery: 9.8, visual: 0.48 },
    model: { receiver: 0x2f3a42, handguard: 0x3b4650, metal: 0x7d8894, dark: 0x1d242a, accent: 0x55d8ff, kind: 'rifle',
      camo: { pattern: 'grid', seed: 91 }, shape: { bullpup: 1, bodyLen: 0.60, bodyH: 0.16, recW: 0.095, hg: 'none', hgLen: 0, barrel: 0.10, barrelR: 0.013, brake: 'none', mag: 'topStrip', stock: 'none', sight: 'hood' },},
  }),
  // ---------- 主武器：狙击枪 SR ----------
  awp: makeSpec('awp', 'AWP', 'SR', 'primary', {
    unlockPrice: 4800, damage: 115, headMultiplier: 2.0, rpm: 45, magSize: 5, reserveMax: 30, reloadTime: 3.1,
    spread: { base: 0.05, perShot: 0.4, max: 2.0, recovery: 3.5, move: 4.0, air: 5.0 },
    ads: { fov: 18, sensMul: 0.35, spreadMul: 0.15, recoilMul: 0.9, scale: 0.72, moveMul: 0.5, inTime: 0.18, pos: [0, -0.05, -0.52] },
    recoil: { pitch: 2.6, yaw: 0.2, recovery: 4.0, visual: 0.9 },
    model: { receiver: 0x2e3d34, handguard: 0x3d4f42, metal: 0x6f7d72, dark: 0x1c2620, accent: 0x55d8ff, kind: 'sniper',
      camo: { pattern: 'camo', seed: 12 }, shape: { recLen: 0.48, recH: 0.105, hg: 'forend', hgLen: 0.26, barrel: 0.44, barrelR: 0.014, brake: 'prong', mag: 'boxShort', stock: 'skeleton', sight: 'scopeBig', bolt: 1 },},
  }),
  kar98: makeSpec('kar98', 'Kar98k', 'SR', 'primary', {
    unlockPrice: 3600, damage: 100, rpm: 40, magSize: 5, reserveMax: 30, reloadTime: 3.4,
    spread: { base: 0.08, perShot: 0.5, max: 2.4, recovery: 3.0, move: 4.2 },
    ads: { fov: 22, sensMul: 0.38, spreadMul: 0.18, recoilMul: 0.95, scale: 0.74, moveMul: 0.52, inTime: 0.2 },
    recoil: { pitch: 3.0, yaw: 0.28, recovery: 3.6, visual: 0.95 },
    model: { receiver: 0x5a4330, handguard: 0x6b5039, metal: 0x8a765c, dark: 0x2a2018, accent: 0xe8c14a, kind: 'sniper',
      camo: { pattern: 'wood', seed: 13, parts: ['handguard'] }, stockMat: 'handguard', shape: { recLen: 0.44, recH: 0.095, hg: 'forendWood', hgLen: 0.30, barrel: 0.38, barrelR: 0.013, brake: 'none', mag: 'internal', stock: 'woodFull', sight: 'scopeSmall', bolt: 1 },},
  }),
  m24: makeSpec('m24', 'M24', 'SR', 'primary', {
    unlockPrice: 4000, damage: 105, rpm: 50, magSize: 5, reserveMax: 30, reloadTime: 3.0,
    spread: { base: 0.06, perShot: 0.42, max: 2.1, recovery: 3.4, move: 4.0 },
    ads: { fov: 20, sensMul: 0.36, spreadMul: 0.16, recoilMul: 0.88, scale: 0.73, moveMul: 0.5, inTime: 0.18 },
    recoil: { pitch: 2.7, yaw: 0.22, recovery: 3.9, visual: 0.88 },
    model: { receiver: 0x38424c, handguard: 0x46515d, metal: 0x7d8996, dark: 0x212830, accent: 0x9ab0ff, kind: 'sniper',
      camo: { pattern: 'speckle', seed: 14 }, shape: { recLen: 0.46, recH: 0.10, hg: 'forend', hgLen: 0.24, barrel: 0.42, barrelR: 0.014, brake: 'crown', mag: 'boxShort', stock: 'tactical', sight: 'scopeMid', bolt: 1 },},
  }),
  // ---------- 主武器：轻机枪 LMG ----------
  m249: makeSpec('m249', 'M249', 'LMG', 'primary', {
    unlockPrice: 5200, damage: 32, rpm: 700, magSize: 100, reserveMax: 200, reloadTime: 4.2,
    spread: { base: 0.95, perShot: 0.16, max: 5.5, recovery: 5.0, move: 2.2 },
    ads: { fov: 56, sensMul: 0.72, spreadMul: 0.45, recoilMul: 0.82, scale: 0.64, moveMul: 0.62 },
    recoil: { pitch: 1.0, yaw: 0.42, recovery: 7.2, visual: 0.68 },
    model: { receiver: 0x3f4a3a, handguard: 0x4d5a44, metal: 0x808c76, dark: 0x242c1f, accent: 0xc9ff3f, kind: 'lmg',
      camo: { pattern: 'digital', seed: 15 }, shape: { recLen: 0.50, recH: 0.115, hg: 'lmg', hgLen: 0.26, barrel: 0.34, barrelR: 0.016, brake: 'short', mag: 'ammoBox', stock: 'lmgFixed', sight: 'carry', bipod: 1 },},
  }),
  // ---------- 主武器：霰弹枪 SHOTGUN ----------
  xm1014: makeSpec('xm1014', 'XM1014', 'SHOTGUN', 'primary', {
    unlockPrice: 3000, damage: 24, rpm: 180, magSize: 7, reserveMax: 35, reloadTime: 3.0, flashScale: 1.7,
    spread: { base: 2.8, perShot: 0.8, max: 6.0, recovery: 4.0, move: 2.0 },
    ads: { fov: 58, sensMul: 0.8, spreadMul: 0.6, recoilMul: 0.95, scale: 0.64, moveMul: 0.8 },
    recoil: { pitch: 2.2, yaw: 0.5, recovery: 5.0, visual: 0.85 },
    model: { receiver: 0x4a4438, handguard: 0x5c5442, metal: 0x8a8270, dark: 0x262219, accent: 0xff8a3d, kind: 'shotgun',
      camo: { pattern: 'carbon', seed: 16 }, shape: { recLen: 0.44, recH: 0.10, hg: 'pump', hgLen: 0.20, hgH: 0.07, barrel: 0.30, barrelR: 0.017, barrelY: 0.016, brake: 'crown', mag: 'internal', tubeMag: 1, heatShield: 1, stock: 'tactical', sight: 'bead' },},
  }),
  // ---------- 副武器：手枪 PISTOL ----------
  // v0.12.11：手枪定位 = 主武器打空后的救场武器 —— 切得快、射得快、后坐轻盈。
  glock: makeSpec('glock', 'Glock-18', 'PISTOL', 'secondary', {
    unlockPrice: 0, damage: 22, rpm: 540, magSize: 20, reserveMax: 80, reloadTime: 1.5, switchTime: 0.16,
    spread: { base: 0.55, perShot: 0.22, max: 4.5, recovery: 8.5, move: 1.0 },
    ads: { fov: 60, sensMul: 0.8, spreadMul: 0.42, recoilMul: 0.6, scale: 0.7, moveMul: 0.9, pos: [0, -0.06, -0.48] },
    recoil: { pitch: 0.55, yaw: 0.18, recovery: 12.0, visual: 0.4 },
    model: { receiver: 0x2b333b, handguard: 0x343d46, metal: 0x7b8590, dark: 0x1a2026, accent: 0xc9ff3f, kind: 'pistol',
      camo: { pattern: 'speckle', seed: 17 }, shape: { slideLen: 0.21, slideH: 0.06 },},
  }),
  deagle: makeSpec('deagle', 'Desert Eagle', 'PISTOL', 'secondary', {
    unlockPrice: 2000, damage: 53, headMultiplier: 2.5, rpm: 267, magSize: 7, reserveMax: 35, reloadTime: 2.1, switchTime: 0.24,
    spread: { base: 0.4, perShot: 0.7, max: 4.0, recovery: 4.5, move: 1.6 },
    ads: { fov: 56, sensMul: 0.7, spreadMul: 0.32, recoilMul: 0.9, scale: 0.68, moveMul: 0.85 },
    recoil: { pitch: 2.0, yaw: 0.6, recovery: 5.5, visual: 0.85 },
    model: { receiver: 0x8a8068, handguard: 0x9a9078, metal: 0xb0a68c, dark: 0x2e2a20, accent: 0xe8c14a, kind: 'pistol',
      camo: { pattern: 'brushed', seed: 18 }, shape: { slideLen: 0.26, slideH: 0.075, rib: 1 },},
  }),
  usp: makeSpec('usp', 'USP-S', 'PISTOL', 'secondary', {
    unlockPrice: 1400, damage: 28, rpm: 440, magSize: 12, reserveMax: 48, reloadTime: 1.7, switchTime: 0.18,
    spread: { base: 0.42, perShot: 0.24, max: 3.6, recovery: 8.5, move: 1.0 },
    ads: { fov: 58, sensMul: 0.76, spreadMul: 0.3, recoilMul: 0.62, scale: 0.7, moveMul: 0.88 },
    recoil: { pitch: 0.58, yaw: 0.2, recovery: 11.0, visual: 0.45 },
    model: { receiver: 0x2f3740, handguard: 0x39434d, metal: 0x7f8a96, dark: 0x1c2228, accent: 0x9ab0ff, kind: 'pistol',
      camo: { pattern: 'carbon', seed: 19 }, shape: { slideLen: 0.24, slideH: 0.066, thread: 1 },},
  }),
  // ---------- 近战：刀 MELEE ----------
  knife: makeSpec('knife', '战术匕首', 'MELEE', 'melee', {
    unlockPrice: 0, damage: 50, headMultiplier: 2.0, rpm: 120, magSize: 1, reserveMax: 1, reloadTime: 0.1,
    spread: { base: 0, perShot: 0, max: 0, recovery: 1, move: 0, air: 0 },
    ads: { fov: 78, sensMul: 1, spreadMul: 1, recoilMul: 0, scale: 0.8, moveMul: 1, pos: [0, -0.1, -0.4] },
    recoil: { pitch: 0, yaw: 0, recovery: 1, visual: 0.2 },
    model: { receiver: 0x4a5560, handguard: 0x5a6570, metal: 0xc0c8d0, dark: 0x222a33, accent: 0xc9ff3f, kind: 'melee', blade: 'knife' },
  }),
  karambit: makeSpec('karambit', '爪子刀', 'MELEE', 'melee', {
    unlockPrice: 1600, damage: 60, rpm: 135, magSize: 1, reserveMax: 1, reloadTime: 0.1,
    spread: { base: 0, perShot: 0, max: 0, recovery: 1, move: 0, air: 0 },
    ads: { fov: 78, sensMul: 1, spreadMul: 1, recoilMul: 0, scale: 0.8, moveMul: 1, pos: [0, -0.1, -0.4] },
    recoil: { pitch: 0, yaw: 0, recovery: 1, visual: 0.2 },
    model: { receiver: 0x5a4a3a, handguard: 0x6a5a4a, metal: 0xd0c8b8, dark: 0x2a2218, accent: 0xff8a3d, kind: 'melee', blade: 'karambit' },
  }),
  machete: makeSpec('machete', '砍刀', 'MELEE', 'melee', {
    unlockPrice: 1200, damage: 55, rpm: 110, magSize: 1, reserveMax: 1, reloadTime: 0.1,
    spread: { base: 0, perShot: 0, max: 0, recovery: 1, move: 0, air: 0 },
    ads: { fov: 78, sensMul: 1, spreadMul: 1, recoilMul: 0, scale: 0.8, moveMul: 1, pos: [0, -0.1, -0.4] },
    recoil: { pitch: 0, yaw: 0, recovery: 1, visual: 0.2 },
    model: { receiver: 0x3f4a3a, handguard: 0x4d5a44, metal: 0xb8c0a8, dark: 0x1f2618, accent: 0x7bd6a0, kind: 'melee', blade: 'machete' },
  }),
};

/** 按槽位取默认武器（新号 / 未装备时） */
export const DEFAULT_LOADOUT = { primary: 'vk47', secondary: 'glock', melee: 'knife' };

/* ============================ 低模生成器 ============================ */

/**
 * 参数化步枪：机匣 / 护木 / 枪管 / 枪托 / 弹匣 / 握把 / 瞄具 / 消焰器。
 * 所有零件都是盒子（枪管是 8 边柱），共用 4 份材质，约 300 三角面。
 */
/**
 * 五个共用材质。贴膜（model.camo）只上到"需要涂装"的零件：
 *   默认机匣 + 护木；木纹枪只上护木（机匣是钢的），枪托跟护木同材质。
 * 纹理是灰度图，真正的颜色由这里的 color 相乘得到 —— 同一张六边形
 * 贴膜可以给蓝灰的 HK-416，也可以给沙色的 SCAR-H。
 */
export function buildWeaponModelFor(spec, opts = {}) {
  return _buildWeaponModelNew(spec, opts);
}

export function disposeModelGroup(root) {
  return _disposeModelNew(root);
}

const MELEE_HOLD_ROT = { x: -0.05, y: 0.10, z: 0.68 };

/**
 * 近战专属持握位与缩放：刀比枪短，若沿用枪的 basePos（偏中、偏大），
 * 竖立的刀会顶到屏幕顶部占满画面。这里把刀整体压到右下角、并抬到
 * 刀柄也完整入画的高度，刀尖斜指画面中央偏左 —— 竞技 FPS 的标准持刀构图。
 * （0.70 rad ≈ 40° 倾角：刀身横向展开，刀柄/护手/刀尖三点全部可见）
 */
const MELEE_HOLD_POS = { x: 0.40, y: -0.12, z: -0.50 };
const MELEE_HIP_SCALE = 0.82;

/**
 * 近战连招表（Stage 9）：每把刀有自己的一套攻击动作模组，2~3 段。
 * 左键按段序连击（打完一套回到第一段），右键直接放该刀的终结段 = 重击。
 *
 * 每段字段：
 *   label  段名（调试 / HUD 用）
 *   shape  波形：swing 甩击 / slice 划割 / thrust 突刺 / heavy 蓄力重击
 *   dur    该段动画时长（秒）
 *   pos    相对持握基准的位移峰值 [x, y, z]（z 负 = 向镜头前推）
 *   rot    相对持握基准的旋转峰值 [x, y, z]（弧度）
 *   roll   刀身自身绕纵轴的额外翻转：让刀锋"划过去"而不是整只手平移
 *   dmg    伤害倍率（终结段更高）
 *   reach  判定距离（米）
 *
 * 差异化思路（参考 CS2 / 瓦罗兰特 / COD 的近战手感）：
 *   匕首 —— 轻快直刺派：斜劈 → 反撩 → 正手突刺，节奏最快
 *   爪子刀 —— 划割派：右横割 → 反手回割 → 自下上撩，刀身翻转幅度最大
 *   砍刀 —— 重型派：举高蓄力重劈 → 大范围横扫，出手慢、幅度最大
 */
const MELEE_COMBOS = {
  knife: {
    weight: 0.25,   // 刀重 0~1：影响音色厚重感与冲击位移
    moves: [
      // 刀尖朝 +Y，rotation.z 变大 = 刀尖向左倒，所以「向左下斜劈」用正的 z。
      // 横向挥动必须同时抬手（pos.y 正）：刀横躺时若不抬，一半刀身会掉到屏幕外。
      { label: '斜劈', shape: 'swing', dur: 0.24, pos: [-0.08, 0.12, -0.10], rot: [0.18, -0.28, 0.55], roll: 0.25, dmg: 1.0, reach: 2.7 },
      { label: '反撩', shape: 'swing', dur: 0.22, pos: [0.10, 0.13, -0.10], rot: [0.12, 0.26, -0.55], roll: -0.30, dmg: 1.0, reach: 2.7 },
      { label: '突刺', shape: 'thrust', dur: 0.28, pos: [0.02, 0.04, -0.30], rot: [-0.42, 0.04, 0.10], roll: 0.08, dmg: 1.35, reach: 3.2 },
    ],
  },
  karambit: {
    weight: 0.45,
    moves: [
      { label: '横割', shape: 'slice', dur: 0.22, pos: [-0.10, 0.13, -0.14], rot: [0.06, -0.32, 0.62], roll: 0.60, dmg: 1.0, reach: 2.55 },
      { label: '反割', shape: 'slice', dur: 0.22, pos: [0.11, 0.14, -0.14], rot: [0.04, 0.32, -0.58], roll: -0.68, dmg: 1.0, reach: 2.55 },
      { label: '上撩', shape: 'swing', dur: 0.26, pos: [0.03, 0.17, -0.20], rot: [-0.08, -0.18, 0.92], roll: 0.50, dmg: 1.35, reach: 2.95 },
    ],
  },
  machete: {
    weight: 1.0,
    moves: [
      // 重劈：holder 基准已经在屏幕底边附近，所以"砸下"不能靠 hand 下沉（会掉出屏幕），
      // 只能靠刀尖角度压平 —— 蓄力段 arc 为负自动反向变成反手抬刀。
      { label: '重劈', shape: 'heavy', dur: 0.46, pos: [-0.04, 0.02, -0.16], rot: [0.22, -0.22, 0.72], roll: 0.45, dmg: 1.15, reach: 2.85 },
      // 横扫：手抬到画面中央、刀面大幅转侧，形成横着扫过屏幕的观感（与贴底的重劈区分开）。
      // 用 swing 而非 heavy：heavy 的蓄力段会把位移整体反向，抬起来的刀反被压到屏幕下沿外。
      { label: '横扫', shape: 'swing', dur: 0.42, pos: [-0.20, 0.20, -0.26], rot: [0.02, -0.72, 0.86], roll: 0.35, dmg: 1.4, reach: 3.05 },
    ],
  },
};

/**
 * 连招波形：输入动作进程 p（0→1），输出叠加系数。
 * 不同 shape 用不同幂次，制造"出手快、收招慢"与"先蓄力再猛砸"的节奏差异。
 */
function meleeArc(shape, p) {
  const x = Math.max(0, Math.min(1, p));
  switch (shape) {
    case 'thrust': return Math.sin(Math.pow(x, 0.55) * Math.PI);   // 前突极快，回撤慢
    case 'slice': return Math.sin(Math.pow(x, 0.7) * Math.PI);     // 前段爆发式划过
    case 'heavy':                                                   // 先反手蓄力，再猛砸下去
      // 蓄力段返回负值：位移/翻腕整体反向 = 反手把刀抬起来，天然形成举刀弧线
      if (x < 0.34) return -Math.sin((x / 0.34) * Math.PI) * 0.55;
      return Math.sin(((x - 0.34) / 0.66) * Math.PI);
    default: return Math.sin(x * Math.PI);                          // swing：标准甩击
  }
}


const DEG = Math.PI / 180;
const BOLT_DUR = 0.78;

export class WeaponSystem {
  constructor({ camera, input, player, world, targets, effects, audio, store, hud, crosshair, onKill = null, onShoot = null }) {
    this.camera = camera;
    this.input = input;
    this.player = player;
    this.world = world;
    this.targets = targets;
    this.effects = effects;
    this.audio = audio;
    this.store = store;
    this.hud = hud;
    this.crosshair = crosshair;
    this.onShoot = onShoot;   // v2.1.2：单挑模式开火转发（{ origin, dir, category, suppressed }）
    this.onKill = onKill;

    // 背包槽位：从 Store 读取已装备武器，按槽位切换 spec / 模型
    const slots = this.store?.get('loadout.slots') || { primary: 'vk47', secondary: 'glock', melee: 'knife' };
    this.slots = { ...slots };
    this.activeSlot = this.store?.get('loadout.activeSlot') || 'primary';
    // 枪匠：每把枪的配件从 Store 读，结算成真实参数（伤害 / rpm / 扩散 / 后坐…）
    this._sig = this._attachSig(this.slots[this.activeSlot]);
    this.spec = this._resolveSpec(this.slots[this.activeSlot]);
    // 配件 / 迷彩在任何时刻被改（枪匠保存、云同步回填），都让当前武器热更新 ——
    // 不能依赖「进局时恰好读到最新值」：boot 与进局之间 store 被改写的话，
    // 旧签名短路会让局内 spec 停留在 boot 快照（面板变了、局内没变的根因）
    this._unsubAttach = this.store?.watch('loadout.attachments', () => this._syncAttachments());
    this.switchTimer = 0;   // 切枪动画（短暂收枪再抬枪）
    this.meleeSwing = 0;    // 近战动作进度：1→0 衰减；1 = 刚出手
    this.meleeMove = null;  // 当前播放的动作段（来自 MELEE_COMBOS）
    this.meleeDur = 0.3;    // 当前段动画时长
    this.meleeWeight = 0.5; // 当前刀重（0 轻 ~ 1 重），驱动音色与冲击位移
    this.meleeCombo = 0;    // 连招段序（0 起）
    this.meleeComboTimer = 0; // 连招保持窗口：超时不续段

    this.mag = this.spec.magSize;
    this.reserve = this.spec.reserveMax;
    this.state = 'idle';          // idle | reload
    this.fireTimer = 0;
    this.bloom = 0;               // 连射扩散（度）
    this.reloadTimer = 0;
    this.reloadDuration = this.spec.reloadTime;
    this.swayT = 0;
    this.sprintPoseK = 0;       // v2.1.1：冲刺单手持枪姿态混合系数（0=正常持枪 1=全冲刺姿态）
    this.kickZ = 0;
    this.kickRot = 0;
    this.boltKick = 0;

    // ADS 状态：0 = 腰射，1 = 满开镜
    this.adsT = 0;
    this.baseFov = CONFIG.player.fov;

    // 开镜触发方式与切换态（settings.adsMode）
    this.adsMode = 'hold';
    this.adsToggleOn = false;

    // 开镜全息瞄具：adsT 过阈值时把准星切成 holo 形态，收镜恢复玩家配置。
    // 颜色优先取当前皮肤 crosshairTint（皮肤系统联动）
    this._adsScopeOn = false;
    this._vignetteEl = document.getElementById('ads-vignette');
    this._scopeEl = document.getElementById('sniper-scope');  // 狙击镜遮罩（SR 专用）

    // Stage 7：狙击枪拉栓动画状态机（0=静止，>0 衰减中的拉栓抖动）
    this.boltAnim = 0;
    this.boltPending = false;

    // Stage 7：检视武器动画（0=静止，>0 衰减中的检视展示）
    this.inspectAnim = 0;
    this.inspectDir = 1;

    this._dir = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._up = new THREE.Vector3();
    this._muzzleWorld = new THREE.Vector3();
    this._endPoint = new THREE.Vector3();
    this._pelletEnd = new THREE.Vector3();   // 霰弹逐弹丸拖尾终点

    this._buildViewmodel();
    this._syncHud();
  }

  /* ---------------------------- 视图模型 ---------------------------- */

  _buildViewmodel() {
    this.scene = new THREE.Scene();

    const hemi = new THREE.HemisphereLight(0xe8f2ff, 0x354351, 1.12);
    this.scene.add(hemi);

    this.root = new THREE.Object3D();
    this.scene.add(this.root);

    const sun = new THREE.DirectionalLight(0xffefd8, 1.9);
    sun.position.set(0.7, 1.1, 0.6);
    const sunTarget = new THREE.Object3D();
    sunTarget.position.set(0, 0, -1);
    sun.target = sunTarget;
    this.root.add(sun);
    this.root.add(sunTarget);

    const rim = new THREE.DirectionalLight(0x8fc9ff, 1.2);
    rim.position.set(-0.8, 0.35, -0.7);
    this.root.add(rim);
    this.viewMuzzleLight = new THREE.PointLight(0xffb45c, 0, 2.8, 2);
    this.viewMuzzleLight.position.set(0.18, -0.08, -0.9);
    this.root.add(this.viewMuzzleLight);

    const built = buildWeaponModelFor(this.spec);
    this.model = built.group;
    this.magMesh = built.mag;   // 注意：this.mag 是弹药数，别重名
    this.stockMeshes = built.stock || [];
    this.meleeRoot = built.group.userData.meleeRoot || null;
    this.muzzle = built.muzzle;
    this.irons = built.irons || [];
    this.magBaseY = built.magBaseY;
    this.boltMeshes = built.boltMeshes || [];
    this.boltBaseZ = built.boltBaseZ || [];
    this.gripPivot = built.gripPivot || { x: 0, y: -0.11, z: 0.11 };

    this.holder = new THREE.Group();
    // 缩小到 0.86：既保证枪在画面里有存在感，又不遮住右下 1/3 的视野
    this.model.scale.setScalar(0.86);
    this.basePos = new THREE.Vector3(0.225, -0.19, -0.44);
    this.baseRotY = 0.05;
    this.holder.position.copy(this.basePos);
    this.holder.rotation.y = this.baseRotY;
    this.holder.add(this.model);
    this.root.add(this.holder);
  }

  /**
   * 按视口比例调持枪视角：竖屏（iPad 竖放 / 手机）横向视野窄，
   * 枪按桌面尺寸画会占掉半个屏幕，所以缩小并往前推。
   */
  setViewportAspect(aspect) {
    const compact = aspect < 1.15;
    this.hipScale = compact ? 0.72 : 0.86;
    this.model.scale.setScalar(this.hipScale);
    this.basePos.set(
      compact ? 0.185 : 0.225,
      compact ? -0.165 : -0.19,
      compact ? -0.5 : -0.44
    );
    this.holder.position.copy(this.basePos);
  }

  /* ------------------------------ 背包切枪 ------------------------------ */

  /** 用新 spec 重建视图模型（保留 scene/root/holder，只换枪体 mesh） */
  _swapModel(spec) {
    if (this.model) {
      this.holder.remove(this.model);
      // 贴膜纹理在 Camo 的缓存里共享，Material.dispose() 不会连带删掉它们
      disposeModelGroup(this.model);
    }
    const built = buildWeaponModelFor(spec, { withHands: true });
    this.model = built.group;
    this.magMesh = built.mag;
    this.irons = built.irons || [];
    this.stockMeshes = built.stock || [];
    this.meleeRoot = built.group.userData.meleeRoot || null;
    this.muzzle = built.muzzle;
    this.magBaseY = built.magBaseY;
    this.boltMeshes = built.boltMeshes || [];
    this.boltBaseZ = built.boltBaseZ || [];
    this.gripPivot = built.gripPivot || { x: 0, y: -0.11, z: 0.11 };
    this.boltAnim = 0;
    this.meleeSwing = 0;
    this.meleeMove = null;
    this.meleeCombo = 0;
    this.meleeComboTimer = 0;
    this.model.scale.setScalar(this.hipScale ?? 0.86);
    this.holder.add(this.model);
  }

  /** 枪匠：读取某把枪的配件签名（用于判断是否需要重建枪模 / 重算数值） */
  _attachSig(weaponId) {
    const a = this.store?.get(`loadout.attachments.${weaponId}`) || {};
    // 槽位顺序只认 SLOT_DEFS（与 Gunsmith 同一份），不另写一份数组
    return SLOT_DEFS.map((s) => a[s.id] || '-').join('|');
  }

  /** 枪匠：武器基础值 + 专属配件 + 玩家迷彩 + 商城皮肤 → 真实参数 */
  _resolveSpec(weaponId, slot = this.activeSlot) {
    const id = WEAPON_DATA[weaponId] ? weaponId : 'vk47';
    const built = resolveWeapon(
      id,
      this.store?.get(`loadout.attachments.${id}`) || {},
      this.store?.get(`loadout.camos.${id}`) || undefined,
      this.store?.get('loadout.skin') || 'default',
    );
    return built?.spec || WEAPON_DATA[id];
  }

  /** 枪匠 / 云同步改了配件：当前武器热更新（数值 + 枪模 + 弹药） */
  _syncAttachments() {
    const id = this.slots?.[this.activeSlot];
    if (!WEAPON_DATA[id]) return;
    const sig = this._attachSig(id);
    if (sig === this._sig) return;          // 与当前签名一致，无需重建
    this._sig = sig;
    this.spec = this._resolveSpec(id, this.activeSlot);
    this._swapModel(this.spec);
    this.reset();
    this.hud?.setWeapon?.(this.spec.name,
      this.spec.category === 'MELEE' ? '近战' : CATEGORY_LABEL[this.spec.category],
      this.spec.category);
  }

  /** 从 Store 同步装备（大厅改了装备后，开局进入游戏时调用） */
  setLoadout(slots, activeSlot = this.activeSlot) {
    const next = { ...this.slots, ...(slots || {}) };
    const changed = Object.keys(next).some((k) => next[k] !== this.slots[k]);
    this.slots = next;
    const targetSlot = WEAPON_DATA[next[activeSlot]] ? activeSlot : 'primary';
    const id = next[targetSlot] || DEFAULT_LOADOUT[targetSlot];
    // 数值永远取最新：旧逻辑只在签名变化时才更新 spec，boot 与进局之间
    // store 被改写（云同步回填）时局内会停留在 boot 快照
    const spec = this._resolveSpec(id, targetSlot);
    const sig = this._attachSig(id);
    const specChanged = spec.id !== this.spec.id || sig !== this._sig;
    this.activeSlot = targetSlot;
    this.store?.set('loadout.activeSlot', targetSlot);
    this.spec = spec;
    this._sig = sig;
    if (specChanged) {
      this._swapModel(spec);
      this.reset();
    }
    return changed || specChanged;
  }

  /**
   * 商城皮肤热更新（v0.12）：皮肤 / 击杀反馈在大厅购买装备后调用。
   * 皮肤变了就按新配色重建当前枪模；击杀音效切 AudioManager 皮肤配方。
   */
  refreshCosmetics() {
    const skin = this.store?.get('loadout.skin') || 'default';
    if (skin !== this.spec.skinId) {
      this.spec = this._resolveSpec(this.slots[this.activeSlot] || this.spec.id, this.activeSlot);
      this._swapModel(this.spec);
      this.hud?.setWeapon?.(this.spec.name, CATEGORY_LABEL[this.spec.category], this.spec.category);
    }
    this.audio?.setSkin?.(this.store?.get('loadout.killSound') || 'default');
  }

  /** 按槽位切枪：primary(1) / secondary(2) / melee(3) */
  switchToSlot(slot) {
    if (!['primary', 'secondary', 'melee'].includes(slot)) return false;
    if (slot === this.activeSlot && this.switchTimer <= 0) return false;
    const id = this.slots[slot] || DEFAULT_LOADOUT[slot];
    const spec = this._resolveSpec(id);
    if (!spec) return false;

    // 收镜 + 取消换弹，避免切枪后状态残留
    this.adsToggleOn = false;
    if (this._adsScopeOn) {
      this._adsScopeOn = false;
      this.crosshair.setConfig(this.store?.get('settings.crosshair') || DEFAULT_CROSSHAIR);
    }
    if (this._vignetteEl) this._vignetteEl.style.opacity = '0';
    if (this._scopeEl) { this._scopeEl.classList.remove('on', 'bolt'); this._scopeEl.style.opacity = '0'; }
    this.boltAnim = 0;
    this.state = 'idle';
    this.hud.setReload(null);

    this.activeSlot = slot;
    this.spec = spec;
    this._sig = this._attachSig(id);
    this.store?.set('loadout.activeSlot', slot);
    this._swapModel(spec);
    // 每把枪各自记弹药（切换回来时弹匣保留）
    if (!this._ammoBySlot) this._ammoBySlot = {};
    if (this._lastSlot && this._lastSlot !== slot) {
      this._ammoBySlot[this._lastSlot] = { mag: this.mag, reserve: this.reserve };
    }
    const saved = this._ammoBySlot[slot];
    this.mag = saved ? Math.min(saved.mag, spec.magSize) : spec.magSize;
    this.reserve = saved ? saved.reserve : spec.reserveMax;
    this._lastSlot = slot;
    this.bloom = 0;
    this.adsT = 0;
    this.switchTimer = spec.switchTime || 0.32;   // 切枪动画时长（手枪更快）
    this.switchDur = this.switchTimer;
    this.fireTimer = Math.max(this.fireTimer, 0.12);
    this._syncHud();
    this.hud.setWeapon(spec.name, CATEGORY_LABEL[spec.category], spec.category);
    this.onSwitch?.(slot, spec);
    return true;
  }

  /**
   * 鼠标滚轮切换武器（Stage 7）：按槽位顺序 primary → secondary → melee 循环。
   * dir>0 向下滚（下一个），dir<0 向上滚（上一个）。
   * 参考 CS/COD 的滚轮切枪：跳过当前槽，切到相邻槽位。
   */
  cycleSlot(dir) {
    const order = ['primary', 'secondary', 'melee'];
    const i = order.indexOf(this.activeSlot);
    const step = dir > 0 ? 1 : -1;
    const next = order[(i + step + order.length) % order.length];
    if (next === this.activeSlot) return false;
    return this.switchToSlot(next);
  }

  /** 触发检视武器动画（参考 CS 的 F / 瓦罗兰特的 Y） */
  inspect() {
    if (this.inspectAnim > 0.3) return false;  // 动画未过半不重复触发
    this.inspectAnim = 1;
    this.inspectDir = Math.random() > 0.5 ? 1 : -1;
    this.audio.inspect?.();
    return true;
  }

  /** 是否正在检视（检视期间禁止开火/开镜，符合"检视无法战斗"的通用规则） */
  get isInspecting() {
    return this.inspectAnim > 0.08;
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  reset() {
    this.mag = this.spec.magSize;
    this.reserve = this.spec.reserveMax;
    this.state = 'idle';
    this.fireTimer = 0;
    this.bloom = 0;
    this.reloadTimer = 0;
    this.kickZ = 0;
    this.kickRot = 0;
    this.adsT = 0;
    this.adsToggleOn = false;
    this.boltAnim = 0;
    this.meleeSwing = 0;
    this.meleeMove = null;
    this.meleeCombo = 0;
    this.meleeComboTimer = 0;
    this.player.adsSensMul = 1;
    this.player.moveSpeedMul = 1;
    if (this._vignetteEl) this._vignetteEl.style.opacity = '0';
    if (this._scopeEl) { this._scopeEl.classList.remove('on', 'bolt'); this._scopeEl.style.opacity = '0'; }
    if (this.model) this.model.visible = true;
    this.hud.setReload(null);
    this._syncHud();
  }

  /** 开镜触发方式：'hold' 按住开镜 | 'toggle' 按一下切换（Toggle ADS） */
  setAdsMode(mode) {
    const next = mode === 'toggle' ? 'toggle' : 'hold';
    // 幂等：refreshSettings 会在任何 settings 变化时被调用，
    // 模式没变就绝不清 toggle 开关（否则开镜中途改其它设置会莫名关镜）
    if (next === this.adsMode) return;
    this.adsMode = next;
    this.adsToggleOn = false;
  }

  _syncHud() {
    this.hud.setWeapon(this.spec.name, CATEGORY_LABEL[this.spec.category], this.spec.category);
    this.hud.setAmmo(this.mag, this.reserve, !!this.spec.melee);
  }

  /* -------------------------------- 更新 -------------------------------- */

  update(dt) {
    this.swayT += dt;
    if (this.scene.environment !== this.world.scene.environment) this.scene.environment = this.world.scene.environment;
    if (this.viewMuzzleLight) this.viewMuzzleLight.intensity = THREE.MathUtils.damp(this.viewMuzzleLight.intensity, 0, 38, dt);

    // 枪跟着相机走：位置 + 朝向完全复制，再在 holder 上做局部动画
    this.root.position.copy(this.camera.position);
    this.root.quaternion.copy(this.camera.quaternion);

    this.fireTimer = Math.max(0, this.fireTimer - dt);
    this.switchTimer = Math.max(0, (this.switchTimer || 0) - dt);
    this.bloom = Math.max(0, this.bloom - this.spec.spread.recovery * dt);
    this.kickZ = THREE.MathUtils.damp(this.kickZ, 0, 13, dt);
    this.kickRot = THREE.MathUtils.damp(this.kickRot, 0, 11, dt);

    // Stage 7：检视武器输入（切枪动画期间不响应，避免动作打架）
    if (this.switchTimer <= 0 && this.input.wasPressed('inspect')) this.inspect();

    // 检视期间强制收镜（枪被转出去展示，机瞄无意义）
    if (this.isInspecting && this.adsT > 0) {
      this.adsToggleOn = false;
      this.adsT = THREE.MathUtils.damp(this.adsT, 0, 14, dt);
    }

    this._updateAds(dt);

    if (this.state === 'reload') {
      this.reloadTimer += dt;
      const p = Math.min(1, this.reloadTimer / this.reloadDuration);
      this.hud.setReload(p);

      if (this.reloadTimer >= this.reloadDuration) this._finishReload();
    } else {
      this._handleTrigger();
    }

    this._animate(dt);
  }

  _handleTrigger() {
    if (this.switchTimer > 0) return;   // 切枪动画期间不能开火
    if (this.isInspecting) return;      // 检视武器期间不能开火（通用规则）

    // 近战：左键挥砍（fire），右键刺击（ads）—— 参考 CS / COD / 无畏契约的刀。
    // ADS 键在近战语义里不是开镜而是"刺击"，伤害略高、判定略远、动作不同。
    if (this.spec.melee) {
      if (this.fireTimer > 0) return;
      if (this.input.wasPressed('ads')) this.shoot('stab');
      else if (this.input.isDown('fire')) this.shoot('slash');
      return;
    }

    if (this.input.wasPressed('reload')) {
      this.startReload();
      return;
    }
    if (!this.input.isDown('fire')) return;

    if (this.mag <= 0) {
      if (this.fireTimer <= 0) {
        this.audio.dry();
        this.fireTimer = 0.2;
      }
      this.startReload();
      return;
    }

    if (this.fireTimer <= 0) this.shoot();
  }

  /* -------------------------------- 开镜 -------------------------------- */

  /**
   * 开镜更新：按住 / 切换两种触发；FOV / 灵敏度 / 移速 / 暗角 / 全息瞄具统一改写。
   * 插值用 damp：按住模式松开快速回弹（系数 8），切换模式收镜同样平滑。
   */
  _updateAds(dt) {
    // 近战武器（刀）：没有瞄准镜，右键/ADS 改为挥砍/刺击，绝不进入开镜流程。
    // 直接把开镜相关状态归零，避免切枪后 FOV / 灵敏度 / 暗角残留。
    if (this.spec.melee) {
      // 近战没有开镜：无条件把枪械留下的 FOV / 灵敏度 / 移速 / 镜面状态清干净。
      // 旧版是"有残留才清"，切枪时 adsT 已被重置为 0，导致从狙击镜切刀会保留低灵敏度。
      const hadScope = this._adsScopeOn;
      this.adsT = 0;
      this.adsToggleOn = false;
      this._adsScopeOn = false;
      this.player.adsSensMul = 1;
      this.player.moveSpeedMul = this.spec.mobilityBase || 1;
      this.player.adsStrength = 0;
      if (this._vignetteEl) this._vignetteEl.style.opacity = '0';
      if (this._scopeEl) { this._scopeEl.classList.remove('on', 'bolt'); this._scopeEl.style.opacity = '0'; }
      if (this.model) this.model.visible = true;
      if (Math.abs(this.camera.fov - this.baseFov) > 0.02) {
        this.camera.fov = this.baseFov;
        this.camera.updateProjectionMatrix();
      }
      if (hadScope) this.crosshair.setConfig(this.store.get('settings.crosshair') || DEFAULT_CROSSHAIR);
      return;
    }

    const spec = this.spec.ads;
    // 换弹时强制收镜（COD 同款规则），但 toggle 开关要保留：
    //   hold  — 松开右键自然是腰射
    //   toggle — 换弹期间临收镜，换完自动回到镜内（绝不自己关掉玩家开的镜）
    // 旧版在这里直接清 adsToggleOn，导致开镜扫射打空换弹后镜永久关掉。
    let want;
    if (this.adsMode === 'toggle') {
      if (this.input.wasPressed('ads')) this.adsToggleOn = !this.adsToggleOn;
      want = this.adsToggleOn ? 1 : 0;   // 开镜意图与换弹状态解耦
    } else {
      want = this.input.isDown('ads') ? 1 : 0;
    }
    if (this.state !== 'idle') want = 0;  // 换弹动画期间短暂收镜，开关不动
    this.adsT = THREE.MathUtils.damp(this.adsT, want, want ? 1 / spec.inTime : 8, dt);
    if (this.adsT < 0.001) this.adsT = 0;
    const a = this.adsT;

    // FOV 拉近 + 滑铲速度感（滑铲的 fovExtra 只在腰射时叠加，开镜优先）
    const kick = (1 - a) * (this.player.fovExtra || 0);
    const targetFov = this.baseFov + (spec.fov - this.baseFov) * a + kick;
    if (Math.abs(this.camera.fov - targetFov) > 0.02) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }

    // 镜内灵敏度与移速（Player 每帧读取）；开镜进度供拖拽模式降敏使用
    // 枪匠机动性：基础移速倍率（短枪管跑得快、长枪管/重枪托更沉）叠在开镜减速之上
    this.player.adsSensMul = 1 - (1 - spec.sensMul) * a;
    this.player.moveSpeedMul = (this.spec.mobilityBase || 1) * (1 - (1 - spec.moveMul) * a);
    this.player.adsStrength = a;

    // Stage 7：狙击枪（SR）与装了 4x 光学镜的枪开镜用独立的圆形狙击镜 ——
    // 隐藏枪体 + 显示镜窗，视野真正看清目标；普通枪仍用暗角 + 机瞄/红点。
    const isSR = this.spec.category === 'SR';
    const useScope = isSR || this.spec.attach?.sight === 'sightScope';
    if (this._scopeEl) {
      if (useScope) {
        // 满开镜才显示镜窗（半途不闪），暗角让位给狙击镜
        this._scopeEl.classList.toggle('on', a > 0.72);
        this._scopeEl.style.opacity = a > 0.72 ? '1' : '0';
        if (this._vignetteEl) this._vignetteEl.style.opacity = '0';
      } else {
        if (this._scopeEl.classList.contains('on')) {
          this._scopeEl.classList.remove('on');
          this._scopeEl.style.opacity = '0';
        }
        if (this._vignetteEl) this._vignetteEl.style.opacity = (a * 0.8).toFixed(3);
      }
    } else if (this._vignetteEl) {
      this._vignetteEl.style.opacity = (useScope ? 0 : a * 0.8).toFixed(3);
    }

    // 准星 ⇄ 全息瞄具切换（adsT 过半触发，避免半途闪烁）
    // SR/光学镜开镜时把 canvas 准星完全隐藏（狙击镜自带十字线，避免双重准星）
    // v0.12.6：阈值 0.5→0.32 提前隐藏腰射准星，开镜过程腰射十字不再与红点/机瞄同屏
    const wantScope = a > 0.32;
    if (wantScope !== this._adsScopeOn) {
      this._adsScopeOn = wantScope;
      if (wantScope) {
        if (useScope) {
          // 狙击镜自带十字线，canvas 准星彻底隐藏，避免双重准星糊住镜窗
          this.crosshair.setConfig({ shape: 'dot', color: 'transparent', opacity: 0, dynamic: false, spreadScale: 0 });
        } else {
          const tint = this.audio?.skin?.crosshairTint;
          if (this.spec.attach?.sight === 'sightReflex') {
            // v0.12.13：红点/全息瞄具的 3D 红点已精确对齐光轴 ——
            // canvas 准星完全隐藏（旧版中央再画一枚红点 = 双点糊屏）
            this.crosshair.setConfig({ shape: 'dot', color: 'transparent', opacity: 0, dynamic: false, spreadScale: 0 });
          } else {
            // 开镜准星只保留中心一枚小红点：旧版的大圆环 + 四向刻度 + 内环
            // 全部叠在机瞄上，糊住枪模和目标。机瞄缺口本身就在屏幕中心提供
            // 参照，红点叠进缺口 = 「红点 - 照门 - 前准星」三点一线。
            this.crosshair.setConfig({
              shape: 'dot',
              color: tint || '#ff3b30',
              opacity: 0.95,
              thickness: 2,
              dotSize: 2.6,
              dot: true,
              dynamic: false,
              spreadScale: 0,
            });
          }
        }
      } else {
        // 恢复玩家自定义准星（没自定义过用默认）
        this.crosshair.setConfig(this.store.get('settings.crosshair') || DEFAULT_CROSSHAIR);
      }
    }
  }

  /* -------------------------------- 开火 -------------------------------- */

  /**
   * 开火。mode: 'stab'(近战重击=终结段) | 'slash'(近战普通连击) | undefined(枪械)。
   * 近战不消耗子弹、不播枪声、不画弹道，但触发对应段位的攻击动画与挥刀音。
   */
  shoot(mode) {
    const spec = this.spec;

    // ---------------- 近战连招 ----------------
    if (spec.melee) {
      const kind = spec.model?.blade || spec.id || 'knife';
      const combo = MELEE_COMBOS[kind] || MELEE_COMBOS.knife;
      const moves = combo.moves;
      this.meleeWeight = combo.weight ?? 0.5;

      // 右键 = 重击：直接放该刀的终结段，并把连招打回第一段
      const heavy = mode === 'stab';
      let idx;
      if (heavy) {
        idx = moves.length - 1;
        this.meleeCombo = 0;
      } else {
        if (this.meleeComboTimer <= 0) this.meleeCombo = 0;   // 超时则从头连
        idx = Math.min(this.meleeCombo, moves.length - 1);
        this.meleeCombo = (idx + 1) % moves.length;
      }
      this.meleeComboTimer = 1.1;

      const mv = moves[idx];
      const dur = mv.dur * (heavy ? 1.1 : 1);
      this.meleeSwing = 1;
      this.meleeMove = mv;
      this.meleeDur = dur;
      // 出手间隔跟随动作时长：匕首快、砍刀慢（轻刀给 0.3s 下限防止无脑连点）
      this.fireTimer = Math.max(dur, 0.3);

      this.audio.melee?.(heavy, this.meleeWeight);

      // 判定距离与伤害：终结段打得更远更痛，慢刀每段都重
      const reach = heavy ? Math.max(mv.reach, 3.2) : mv.reach;
      const damage = spec.damage * mv.dmg * (heavy ? 1.15 : 1);
      const hit = this._trace({ damage, maxDist: reach });

      if (hit) {
        this._endPoint.set(hit.point.x, hit.point.y, hit.point.z);
        // 近战命中火花比子弹更"实"，钝击感
        if (!this.targets?.enabled || !hit.target) {
          const n = hitNormal(this._dir, hit.collider, hit.point);
          this.effects.sparks(hit.point, n || { x: 0, y: 0.3, z: 1 }, 6, 0xffd166);
        }
      }
      return;
    }

    // ---------------- 枪械 ----------------
    this.fireTimer = spec.fireInterval || 60 / spec.rpm;
    this.mag -= 1;
    this.hud.setAmmo(this.mag, this.reserve);

    // 战绩：每次扣扳机记一发（霰弹枪按扣扳机算一次）
    this.store.set('match.shotsFired', (this.store.get('match.shotsFired') || 0) + 1);

    this.audio.shoot(spec.category);   // v0.12.7：按类别触发专属枪声配方

    // v2.1.2 单挑联机：把弹道起点/方向转发给对手（渲染曳光 + 远程枪声）
    if (this.onShoot) {
      const origin = this.camera.position;
      const dir = this._aimDirection();
      this.onShoot({
        origin: { x: origin.x, y: origin.y, z: origin.z },
        dir: { x: dir.x, y: dir.y, z: dir.z },
        category: spec.category,
        suppressed: Boolean((this.store?.get(`loadout.attachments.${this.spec.id}`) || {}).muzzle === 'suppressor'),
      });
    }

    // 枪口特效（世界坐标，所以在主场景里）
    // 枪匠：消音器把火光压小，补偿器让火光更大更显眼（更容易暴露）
    // 商城皮肤：火焰颜色随皮肤（黄金龙骨金焰 / 赛博霓虹青焰 / 暗夜紫金紫焰）
    this.muzzle.getWorldPosition(this._muzzleWorld);
    this.effects.muzzle(this._muzzleWorld, spec.flashScale ?? 1, spec.flashColor, this.camera.getWorldDirection(this._dir));
    this.effects.ejectFromCamera?.(this.camera);
    if (this.viewMuzzleLight) {
      this.viewMuzzleLight.color.setHex(spec.flashColor || 0xffb45c);
      this.viewMuzzleLight.intensity = 9 * (spec.flashScale ?? 1);
    }

    let hit = null;
    if (spec.category === 'SHOTGUN') {
      // v0.12.11 霰弹枪：弹丸 8→10，特效按弹丸逐条渲染 ——
      //   · 10 颗弹丸各自随机散布探测，每颗画一条拖尾（不再"看起来只有一发"）；
      //   · 枪口追加一撮扇形火花（颗粒感）；
      //   · 单发弹丸伤害 30→24（总伤保持 240 不膨胀）；
      //   · 10m 内命中 ≥80% → 必杀（机制不变）；10m 外衰减收紧（26m 掉到 12%）。
      const pellets = 10;
      const pelletEnds = [];
      let hitCount = 0, headCount = 0, nearest = null, worldEnd = null;
      for (let i = 0; i < pellets; i++) {
        const ph = this._trace({ maxDist: 40, silent: true, probeOnly: true, noFx: true });
        if (ph && ph.point) pelletEnds.push(ph.point);
        if (ph && ph.target) {
          hitCount++;
          if (ph.part === 'head') headCount++;
          if (!nearest || ph.distance < nearest.distance) nearest = ph;
        } else if (ph && !worldEnd) {
          worldEnd = ph;
        }
      }
      // 弹丸拖尾：每颗一条（池上限 24，10 条以内安全）
      for (const p of pelletEnds) {
        this._pelletEnd.set(p.x, p.y, p.z);
        this.effects.tracer(this._muzzleWorld, this._pelletEnd);
      }
      // 全部落空（朝天开枪）：画一条主拖尾兜底
      if (!pelletEnds.length) {
        const f = this.camera.getWorldDirection(this._pelletEnd);
        this._pelletEnd.copy(this._muzzleWorld).addScaledVector(f, 40);
        this.effects.tracer(this._muzzleWorld, this._pelletEnd);
      }
      // v0.12.20：霰弹颗粒感大幅增强 —— 枪口喷 24 粒扇形火花（原 9），
      // 并在每条弹丸拖尾的近端加撒 3 粒，形成肉眼可见的"散射弹幕"，不再像单发。
      const fwd = this.camera.getWorldDirection(this._pelletEnd);
      this.effects.sparks(this._muzzleWorld, fwd, 24, 0xffc46a);
      for (const p of pelletEnds.slice(0, 8)) {
        this._pelletEnd.set(p.x, p.y, p.z);
        // 沿枪口→弹丸终点方向撒一小簇，越靠枪口颗粒越密（散射感）
        this.effects.sparks(this._pelletEnd, fwd, 3, 0xffd98a);
      }

      if (nearest) {
        const d = nearest.distance;
        const maxHp = nearest.target.maxHp ?? 100;
        let dealt;
        if (hitCount / pellets >= 0.8 && d <= 10) {
          dealt = maxHp * 1.5;                       // 近距离大规模命中 → 必杀
        } else {
          const falloff = d <= 10 ? 1 : d <= 26 ? Math.max(0.12, 1 - ((d - 10) / 16) * 0.88) : 0.12;
          dealt = spec.damage * hitCount * falloff;  // 单弹丸伤害 × 命中弹丸数 × 衰减
        }
        const part = hitCount > 0 && headCount * 2 >= hitCount ? 'head' : 'body';
        const result = this.targets.damage(nearest.target, dealt, part, nearest.point, this.spec.headMultiplier);
        this._onTargetHit(result, nearest, result.damage);
        hit = nearest;
      } else {
        hit = worldEnd;
      }
    } else {
      hit = this._trace();
    }

    // 弹道：从枪口画到命中点（没命中就打 90m）；霰弹已画逐弹丸拖尾，不重复
    if (spec.category !== 'SHOTGUN') {
      if (hit) {
        this._endPoint.set(hit.point.x, hit.point.y, hit.point.z);
      } else {
        this._endPoint.copy(this._muzzleWorld).addScaledVector(this._dir, 90);
      }
      this.effects.tracer(this._muzzleWorld, this._endPoint);
    }

    // 后坐：一部分真实抬枪（需要玩家自己压），一部分视觉回弹；开镜时更稳
    const recMul = 1 - (1 - spec.ads.recoilMul) * this.adsT;
    const pitch = spec.recoil.pitch * (0.85 + Math.random() * 0.3) * DEG * recMul;
    const yaw = (Math.random() - 0.5) * 2 * spec.recoil.yaw * DEG * recMul;
    this.player.addRecoil(pitch, yaw, 1 - spec.recoil.visual);

    // 视图模型后坐 + 扩散累积
    this.kickZ += 0.032;
    this.kickRot += 0.055;
    this.boltKick = 1.0;
    this.bloom = Math.min(spec.spread.max, this.bloom + spec.spread.perShot);

    // 栓动狙击（SR）开火后触发拉栓动画 —— 枪栓后拉→停顿→复位三段。
    // 镜头不做整体上跳（旧版 scopeBolt 会让镜面/枪屁股猛抬），只听声音 + 看局部枪栓行程。
    if (spec.category === 'SR') {
      this.boltAnim = BOLT_DUR;
      this.boltPushed = false;
      this.audio.boltPull?.();
    }

    // 空仓自动换弹
    if (this.mag === 0) setTimeout(() => this.startReload(), 120);
  }

  /** 视线 + 扩散 → 方向 */
  _aimDirection() {
    const dir = this.camera.getWorldDirection(this._dir);
    const spreadRad = Math.tan((this.spreadDeg * Math.PI) / 180);

    if (spreadRad > 1e-5) {
      this._right.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
      this._up.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
      const r = spreadRad * Math.sqrt(Math.random());
      const a = Math.random() * Math.PI * 2;
      dir.addScaledVector(this._right, Math.cos(a) * r);
      dir.addScaledVector(this._up, Math.sin(a) * r);
      dir.normalize();
    }
    return dir;
  }

  /** 世界 + 假人一起求交，取最近。opts: { damage, maxDist, silent } */
  _trace(opts = {}) {
    const origin = this.camera.position;
    const dir = this._aimDirection();
    const maxDist = opts.maxDist ?? 220;
    const damage = opts.damage ?? this.spec.damage;
    // 世界分层命中：木质掩体可穿透（对背后目标 50% 伤害），混凝土 / 金属直接挡住。
    // 只找"第一层硬遮挡"作为射击极限，木箱则记录下来判断目标是否在其背后。
    const layers = this.world.raycastAll(origin, dir, maxDist, 6);
    let wall = null;
    let wood = null;
    for (const h of layers) {
      if (h.collider.penetrate) {
        if (!wood) wood = h;
        continue;
      }
      wall = h;
      break;
    }

    const limit = wall ? wall.distance - 0.02 : maxDist;
    const targetHit = this.targets.raycast(origin, dir, limit);

    if (targetHit) {
      // 目标在木箱背后 25m 内 → 子弹穿过，伤害减半；超出则被木箱吸收
      const behindWood = wood && targetHit.distance > wood.distance + 0.02;
      const throughWood = behindWood && targetHit.distance - wood.distance < 25;

      if (behindWood && !throughWood) {
        if (!opts.noFx) {
          const n = hitNormal(dir, wood.collider, wood.point);
          this._impactFx(wood.point, n, 'wood');
        }
        return wood;
      }

      // probeOnly：只探测命中（霰弹枪合算伤害用），不结算伤害
      if (opts.probeOnly) return targetHit;

      // 枪匠：射程外伤害衰减（最远砍到 50%）。长枪管把衰减点推远，短枪管提前。
      let dealt = throughWood ? damage * 0.5 : damage;
      const range = this.spec.range || 45;
      if (!this.spec.melee && targetHit.distance > range) {
        const over = (targetHit.distance - range) / Math.max(6, range * 1.2);
        dealt *= Math.max(0.5, 1 - over * 0.5);
      }
      const result = this.targets.damage(
        targetHit.target, dealt, targetHit.part, targetHit.point, this.spec.headMultiplier
      );

      if (throughWood) {
        const n = hitNormal(dir, wood.collider, wood.point);
        this._impactFx(wood.point, n, 'wood');   // 木箱入口的碎屑 + 弹孔
        this.audio?.penetrate?.();
      }
      if (!opts.silent) this._onTargetHit(result, targetHit, result.damage);
      return targetHit;
    }

    const worldHit = layers[0] || null;
    if (worldHit) {
      // noFx：霰弹逐弹丸探测时静默（枪口统一喷一次火花，避免 10 撮乱溅）
      if (!opts.noFx) {
        const n = hitNormal(dir, worldHit.collider, worldHit.point);
        const mat = worldHit.collider.mat;
        const kind = mat === 'wood' ? 'wood' : mat === 'metal' ? 'metal' : 'concrete';
        this._impactFx(worldHit.point, n, kind);
      }
      return worldHit;
    }

    return null;
  }

  /**
   * v0.12.30：墙面命中统一出口 —— 弹孔 + 火花 + 方位化撞击声。
   * 声像用"命中点相对玩家右向量"算，戴耳机能听出子弹打在左墙还是右墙。
   */
  _impactFx(point, normal, kind = 'concrete') {
    this.effects?.impact?.(point, normal, kind);
    if (!this.audio?.impact) return;
    const cam = this.camera;
    const dx = point.x - cam.position.x;
    const dz = point.z - cam.position.z;
    const len = Math.hypot(dx, dz) || 1;
    const rightX = Math.cos(this.player.yaw);
    const rightZ = -Math.sin(this.player.yaw);
    const pan = Math.max(-1, Math.min(1, (dx * rightX + dz * rightZ) / len));
    const near = Math.max(0, Math.min(1, 1 - len / 48));
    this.audio.impact(kind, pan, near);
  }

  _onTargetHit(result, hit, amount) {
    const headshot = result.headshot;
    // 战绩：命中有效目标记一次命中（命中率 = shotsHit / shotsFired）
    if (result && (result.killed || result.damage > 0)) {
      this.store.set('match.shotsHit', (this.store.get('match.shotsHit') || 0) + 1);
    }
    // 伤害飘字：命中即给数字反馈（击杀时更醒目），这是"打赢了却没感觉"的关键修复
    this.hud?.damagePop?.(amount ?? this.spec.damage, headshot, result.killed);

    if (result.killed) {
      this.crosshair.hit('kill');
      this.audio.kill(headshot);          // 皮肤配方：爆头金属叮 / 普通厚重确认
      this.hud.showKillIcon(headshot);    // 屏幕中心骷髅头（爆头带红 X）
      this.effects.sparks(hit.point, { x: 0, y: 0.4, z: 1 }, 10, 0xff6b6b);

      const reward = this.spec.killReward + (headshot ? this.spec.headshotBonus : 0);
      this.store.addCoins(reward);
      this.store.registerKill({ headshot });

      // 枪匠：经验只加给"手里这把枪"，换枪不会把等级分给别人
      const xpGain = 30 + (headshot ? 15 : 0) + (this.spec.category === 'SR' ? 5 : 0);
      const prog = this.store.addWeaponXP?.(this.spec.id, xpGain);
      if (prog?.leveledUp) {
        this.hud.toast?.(`${this.spec.name} 升到 Lv.${prog.level} · 枪匠解锁新配件`, 2800);
      }
      // v0.12.18 账号经验：击杀也给玩家加经验，大厅左上角等级会随之增长
      const acc = this.store.addPlayerXP?.(25 + (headshot ? 15 : 0));
      if (acc?.leveledUp) {
        this.hud.toast?.(`账号升到 Lv.${acc.level}！`, 2200);
      }

      this.hud.coinPop(reward);
      this.hud.addKill();

      this.reserve = Math.min(this.spec.reserveCap, this.reserve + this.spec.ammoRefund);
      this.hud.setAmmo(this.mag, this.reserve);
      this.onKill?.({ headshot, reward });
      return;
    }

    this.crosshair.hit(headshot ? 'head' : 'body');
    this.audio.hit(headshot);
    this.effects.sparks(hit.point, { x: 0, y: 0.3, z: 1 }, 4, 0xffd166);
  }

  /**
   * v2.1.1 腰射扩散按枪种乘算（需求实机标定）：
   *   步枪 -100%（腰射激光弹道）/ 狙击 +200% / 机枪 +150% / 冲锋枪 -50% / 霰弹枪不变。
   * 只作用在腰射段；开镜弹道仍由 ads.spreadMul 收束，不受影响。
   */
  static HIP_SPREAD_MUL = {
    AR: 0.0,        // 减少 100%
    SR: 3.0,        // 增加 200%
    LMG: 2.5,       // 增加 150%
    SMG: 0.5,       // 减少 50%
    SHOTGUN: 1.0,   // 不变
    PISTOL: 1.0,
  };

  get spreadDeg() {
    const s = this.spec.spread;
    const mul = WeaponSystem.HIP_SPREAD_MUL[this.spec.category] ?? 1.0;
    const move = Math.min(1.6, this.player.speed / 5.2) * s.move;
    const air = this.player.grounded ? 0 : s.air;
    const hip = Math.min(s.max + 1.5, (s.base + this.bloom + move + air) * mul);
    // 开镜收束扩散（准星与弹道同源，所以准星也会同步收紧）
    return hip * (1 - (1 - this.spec.ads.spreadMul) * this.adsT);
  }

  /** 供准星使用：比"移动扩散"更直观的像素量 */
  get crosshairSpread() {
    return Math.max(0, this.spreadDeg - this.spec.spread.base) * 7;
  }

  /* -------------------------------- 换弹 -------------------------------- */

  startReload() {
    if (this.state === 'reload') return;
    if (this.mag >= this.spec.magSize) return;
    if (this.reserve <= 0) return;

    this.state = 'reload';
    this.reloadTimer = 0;
    this.reloadDuration = this.spec.reloadTime;
    this.hud.setReload(0);
    this.audio.reloadStart(this.spec.category);
  }

  _finishReload() {
    const need = this.spec.magSize - this.mag;
    const take = Math.min(need, this.reserve);
    this.mag += take;
    this.reserve -= take;

    // 训练场补给：备弹见底就补，避免测试手感时"弹尽人亡"
    if (this.reserve <= 30) {
      this.reserve = Math.min(this.spec.reserveCap, this.reserve + 90);
      this.hud.toast('训练场补给：+90 发备弹', 1600);
    }

    this.state = 'idle';
    this.reloadTimer = 0;
    this.hud.setReload(null);
    this._syncHud();
    this.audio.reloadEnd(this.spec.category);
  }

  /* ---------------------------- 视图模型动画 ---------------------------- */

  _animate(dt) {
    const speedK = Math.min(this.player.speed / 5.2, 1.4);
    const bob = this.player.bobPhase;

    // Stage 7：拉栓动画计时衰减（只驱动枪栓局部行程）
    if (this.boltAnim > 0) this.boltAnim = Math.max(0, this.boltAnim - dt);

    // SR 满开镜时隐藏枪体：狙击镜遮罩接管视野，枪模不再是一根"木桩子"挡在屏幕中央
    const isSR = this.spec.category === 'SR';
    // 光学镜枪与狙击枪同理：满开镜后镜窗接管画面，枪体隐藏
    if (this.model) this.model.visible = !((isSR || this.spec.attach?.sight === 'sightScope') && this.adsT > 0.72);

    let idleX = Math.sin(this.swayT * 1.55) * 0.0032;
    let idleY = Math.cos(this.swayT * 2.05) * 0.0026;
    let walkX = Math.cos(bob) * 0.013 * speedK;
    let walkY = Math.sin(bob * 2) * 0.011 * speedK;

    let dip = 0;
    let roll = 0;
    let magDrop = 0;
    let magRot = 0;

    // 切枪：枪往下沉再抬起（时长随武器 switchTime，手枪更快更利落）
    if (this.switchTimer > 0) {
      const p = 1 - this.switchTimer / (this.switchDur || 0.32);   // 0→1
      dip += Math.sin(Math.min(1, p) * Math.PI) * 0.13;
      roll += Math.sin(Math.min(1, p) * Math.PI) * 0.25;
    }

    // 开镜：呼吸/走路摆动收束，枪位从腰射位滑向机瞄位
    const a = this.adsT;
    idleX *= 1 - a * 0.85;
    idleY *= 1 - a * 0.85;
    walkX *= 1 - a * 0.9;
    walkY *= 1 - a * 0.9;

    // v2.1.1 冲刺单手持枪（CODM 式）：冲刺且非开镜/换弹时，枪下沉、上翘、
    // 向内横转，左手离枪 —— 用阻尼混合避免姿态突变；一开枪立即回位。
    const sprintingNow = this.player.stance === 'sprint';
    const sprintGoal = (sprintingNow && this.state !== 'reload' && a < 0.4) ? 1 : 0;
    this.sprintPoseK = THREE.MathUtils.damp(this.sprintPoseK, sprintGoal, 8.5, dt);
    const sp = this.sprintPoseK * (1 - a) * (this.state === 'reload' ? 0 : 1);
    if (sp > 0.001) {
      dip += 0.062 * sp;                       // 枪整体下沉
      walkX += Math.sin(bob * 0.5) * 0.012 * sp; // 冲刺特有的纵向大幅摆臂节奏
      walkY += Math.abs(Math.cos(bob * 0.5)) * 0.01 * sp;
      idleX += 0.006 * sp;
    }

    let reloadBolt = 0;
    if (this.state === 'reload') {
      // 阶段二三段式连贯换弹动画：卸弹匣(0~28%) → 装入拍实(28~74%) → 拉栓上膛复进(74~100%)
      const p = Math.min(1, this.reloadTimer / this.reloadDuration);
      if (p < 0.28) {
        const q = p / 0.28;
        const e = q * q * (3 - 2 * q);
        dip = e * 0.065;
        roll = e * 0.52;
        magDrop = Math.max(0, (q - 0.25) / 0.75) * 0.24;
        magRot = Math.max(0, (q - 0.25) / 0.75) * 0.45;
      } else if (p < 0.74) {
        const q = (p - 0.28) / 0.46;
        const insertT = Math.min(1, q / 0.78);
        const e = 1 - insertT * insertT * (3 - 2 * insertT);
        // 拍实弹匣微震（q 0.78~1.0）
        const slap = q > 0.78 ? Math.sin(((q - 0.78) / 0.22) * Math.PI) * 0.022 : 0;
        dip = 0.065 - slap;
        roll = 0.52 - q * 0.16;
        magDrop = e * 0.24;
        magRot = e * 0.45;
      } else {
        const q = (p - 0.74) / 0.26;
        const e = 1 - q * q * (3 - 2 * q);
        dip = e * 0.065;
        roll = e * 0.36;
        reloadBolt = Math.sin(q * Math.PI); // 末段拉栓/滑套后拉复进
      }
    }

    // 开火枪栓/套筒瞬时后坐复进衰减
    this.boltKick = THREE.MathUtils.damp(this.boltKick, 0, 22, dt);
    const liveBolt = this.model?.userData?.liveBolt;
    if (liveBolt && liveBolt.length) {
      const boltTravel = Math.max(this.boltKick, reloadBolt) * 0.055;
      for (const b of liveBolt) {
        b.mesh.position.z = b.baseZ + boltTravel;
      }
    }

    // 开镜时隐藏枪托与弹匣：枪托是黑色背板、弹匣挂在视线正下方，
    // 真枪贴肩时这两块都不该出现在视野里
    const hideParts = a > 0.45;
    for (const m of this.stockMeshes) m.visible = !hideParts;
    if (this.magMesh) this.magMesh.visible = !hideParts;

    // 枪口收敛：枪身偏置在右下方时让枪管指向准星（真 FPS 视图模型的标准做法）。
    // 开镜机瞄位枪身已在光轴正下方，任何收敛旋转都会把瞄具抬离光轴
    // 破坏三点一线 —— 居中瞄位（偏移足够小）收敛目标强制归零。
    const ap = this.spec.ads.pos;
    // v0.12.13：装了红点/全息瞄具时，开镜位 Y 按红点实际高度反推
    // （holder.y = -红点局部高度 × 开镜缩放），满开镜时红点精确落在屏幕正中心 ——
    // 旧版 ads.pos[1] 手调，瞄具高度随枪械/配件变化必然错位。
    let adsY = ap[1];
    const adsScaleEarly = this.spec.ads.scale ?? (this.spec.melee ? MELEE_HIP_SCALE : (this.hipScale ?? 0.86));
    const dotY = this.model?.userData?.sightDotY;
    const ironY = this.model?.userData?.ironSightY;
    if (dotY !== undefined) {
      adsY = -dotY * adsScaleEarly;
    } else if (ironY !== undefined && !this.spec.melee && this.spec.category !== 'SR' && !this.spec.attach?.sight) {
      // 阶段二机瞄精准光轴校准：按每把枪实测 ironSightY 自动对齐屏幕中心，零遮挡
      adsY = -ironY * adsScaleEarly;
    }
    // v2.0.0 彻底修复所有枪械机瞄偏移：开镜时强制消除一切收敛角，保证照门-准星-屏幕中心严格三点一线
    const isIronAds = !this.spec.melee && this.spec.category !== 'SR' && !this.spec.attach?.sight;
    const convY = isIronAds ? 0 : (Math.abs(ap[0]) > 0.02 ? Math.atan2(ap[0], -ap[2]) : 0);
    const convX = isIronAds ? 0 : (Math.abs(adsY) > 0.12 ? Math.atan2(-adsY, -ap[2]) : 0);
    this.model.rotation.y = THREE.MathUtils.lerp(0, convY, a);
    this.model.rotation.x = THREE.MathUtils.lerp(0, convX, a);

    // 开镜时整体缩小：低模枪身较厚，不缩会糊住半个屏幕
    // 近战用专属小缩放：刀竖立占屏比枪大，不缩会顶到屏幕顶部
    const melee = this.spec.melee;
    const hipScaleBase = melee ? MELEE_HIP_SCALE : (this.hipScale ?? 0.86);
    const adsScale = this.spec.ads.scale ?? hipScaleBase;
    this.model.scale.setScalar(THREE.MathUtils.lerp(hipScaleBase, adsScale, a));

    // 腰射位 → 机瞄位（ads.pos）插值；kickZ 沿视线方向保留
    // 近战用右下角专属持握位，不沿用枪的中置位
    const baseP = melee ? MELEE_HOLD_POS : this.basePos;
    const hipX = baseP.x + idleX + walkX;
    const hipY = baseP.y + idleY + walkY - dip;
    const hipZ = baseP.z + this.kickZ;
    // v0.12.13：居中瞄位（pos[0]≈0）满开镜时 rotY 归零、呼吸摆动衰减——
    // 旧版沿用腰射的 baseRotY(0.05)，整个枪身带着瞄具横偏，红点必然偏离中心
    const centered = Math.abs(ap[0]) <= 0.02;
    const adsRotY = this.spec.ads.rotY ?? (centered ? 0 : this.baseRotY);
    // v0.12.30：机瞄开镜时把枪整体再往前推 3.5cm —— 准星/照门离眼睛更远，
    // 视野四周更通透（拉长机瞄 Z 轴的第二层）。光学镜/狙击镜保持原距离。
    const hasOptic = Boolean(this.spec.attach?.sight) || isSR || melee;
    // v0.12.31：装了光学/全息瞄具时也把枪前推 16cm —— 视野里那坨枪身明显变小，
    // 只留瞄具方窗；原厂机瞄仍推 30cm（前准星要离眼更远）。
    const adsZTrim = this.spec.melee ? 0 : (this.spec.attach?.sight ? 0.14 : (isSR ? 0 : 0.06));
    const targetAdsX = (isIronAds || dotY !== undefined) ? 0 : ap[0];
    this.holder.position.set(
      THREE.MathUtils.lerp(hipX, targetAdsX, a) + 0.024 * sp,
      THREE.MathUtils.lerp(hipY, adsY, a) - 0.05 * sp,
      THREE.MathUtils.lerp(hipZ, ap[2] + adsZTrim, a) + this.kickZ * (1 - a * 0.4)
    );

    // v2.0.0 第一人称左手换弹动态跟随（卸弹匣 → 托入拍实 → 拉栓复位）
    const hands = this.model?.userData?.fpsHands;
    if (hands?.leftHand) {
      const b = hands.lhBase;
      if (this.state === 'reload') {
        const p = Math.min(1, this.reloadTimer / this.reloadDuration);
        if (p < 0.74) {
          // 跟随弹匣向下抽出再托回拍实
          hands.leftHand.position.set(b.x + 0.03, b.y - magDrop * 0.85, b.z + 0.16);
          hands.leftHand.rotation.set(magRot * 0.5, 0, 0);
        } else {
          // 末段抬手拉动枪栓/套筒上膛
          hands.leftHand.position.set(b.x + 0.07, b.y + 0.075, b.z + 0.14 + reloadBolt * 0.06);
          hands.leftHand.rotation.set(0, 0, -0.3);
        }
      } else {
        // v2.1.1：冲刺时左手离枪自然下垂（单手持枪），平时贴回护位
        if (sp > 0.05) {
          hands.leftHand.position.set(
            THREE.MathUtils.lerp(b.x + 0.05, b.x, 1 - sp),
            THREE.MathUtils.lerp(b.y - 0.1, b.y, 1 - sp),
            THREE.MathUtils.lerp(b.z + 0.12, b.z, 1 - sp)
          );
          hands.leftHand.rotation.set(0.4 * sp, 0, -0.2 * sp);
        } else {
          hands.leftHand.position.lerp(b, Math.min(1, dt * 16));
          hands.leftHand.rotation.set(0, 0, 0);
        }
      }
      // 开镜满视野时略微下压手部避免遮挡视窗
      if (hands.root) hands.root.position.y = -a * 0.015;
    }
    this.holder.rotation.set(
      this.kickRot * (1 - a * 0.5) - 0.22 * sp,
      THREE.MathUtils.lerp(this.baseRotY, adsRotY, a) + idleX * 2.5 * (1 - a) + 0.62 * sp,
      roll * (1 - a) + Math.sin(bob) * 0.01 * speedK * (1 - a) + (this.spec.ads.roll || 0) * a + 0.5 * sp
    );

    this.magMesh.position.y = this.magBaseY - magDrop;
    this.magMesh.rotation.x = 0.16 + magRot;

    // ---------------- 拉栓动画（SR）：枪栓后拉 → 停顿 → 复位三段（v0.12.16 重做）----------------
    // 镜内开火时枪体已隐藏，动作交给 CSS 的 scopeBolt 动画负责；腰射时驱动真实的枪栓部件。
    if (this.boltAnim > 0) {
      const p = 1 - this.boltAnim / BOLT_DUR;            // 0→1 进程
      // 行程曲线：0~0.42 后拉（ease-out），0.42~0.58 停顿（拉到头），0.58~1 前推复位（ease-in-out）
      let travel;                                        // 0=复位位，1=拉到头
      if (p < 0.42) {
        const q = p / 0.42;
        travel = 1 - (1 - q) * (1 - q) * (1 - q);       // 后拉缓出
      } else if (p < 0.58) {
        travel = 1;                                      // 拉到头停顿
      } else {
        const q = (p - 0.58) / 0.42;
        travel = 1 - (q * q * (3 - 2 * q));             // 前推缓入缓出复位
      }

      // 前推段起点播一记闭锁"咔哒"（只播一次）
      if (!this.boltPushed && p >= 0.58) {
        this.boltPushed = true;
        this.audio.boltPush?.();
      }

      // 只驱动枪栓组件沿 +Z（枪身后方）小幅度后拉：不抬枪屁股、不晃整枪。
      // 枪机柄/枪栓是独立 Mesh，局部行程 0.05m 在视图模型上已足够看清。
      const pullZ = travel * 0.05;
      for (let i = 0; i < this.boltMeshes.length; i++) {
        this.boltMeshes[i].position.z = this.boltBaseZ[i] + pullZ;
      }
    } else if (this.boltMeshes.length) {
      // 动画结束：枪栓精确归位（防止最后一帧残留位移）
      for (let i = 0; i < this.boltMeshes.length; i++) {
        this.boltMeshes[i].position.z = this.boltBaseZ[i];
      }
    }

    // ---------------- 检视武器动画（v0.12.20 彻底重做）----------------
    // 旧版用 model.position 做绕握把位移补偿（gz 硬编码 0.11），摆动时补偿量
    // 与真实握把轴心不符 → 枪尾/握把被甩出画面，观感像"握把飞掉"。
    // 新版原则：枪体模型本身绝不做大位移/翻滚/缩放突变，只做"端详"式微动作——
    //   · 绕自身 Y 轴小幅左右摆（±0.28rad，不翻滚、不累加）
    //   · 枪身轻微上抬下沉（holder.position，holder 每帧重设，安全）
    //   · 完全不碰 model.position（始终 0），握把永远在腰射原位。
    if (this.inspectAnim > 0) this.inspectAnim = Math.max(0, this.inspectAnim - dt / 2.8);
    if (!this.spec.melee) {
      this.model.rotation.z = 0;      // 锁死 Z 轴：绝无滚转
      this.model.position.set(0, 0, 0); // 锁死 model 位移：绝无"飞握把"
      if (this.inspectAnim > 0) {
        const smooth01 = (t) => { t = THREE.MathUtils.clamp(t, 0, 1); return t * t * (3 - 2 * t); };
        const p = 1 - this.inspectAnim;                          // 0→1 动画进程
        const arc = smooth01(p / 0.2) * (1 - smooth01((p - 0.8) / 0.2)); // 进出弧，中间保持
        // 绕自身 Y 轴小幅摆动（不翻滚）：每帧 2190 行已重设基准角，这里直接叠 offset
        const swing = Math.sin(p * Math.PI) * 0.28 * this.inspectDir;
        this.model.rotation.y -= swing;                          // 小幅左右摆，绝不累加翻滚
        this.model.rotation.x = -arc * 0.06;                     // 枪口微抬，像在端详
        // 位移只走 holder（每帧由 2210 行重设，安全）：往身前收一点、轻微上浮
        const hp = this.holder.position;
        hp.x *= (1 - arc * 0.35);
        hp.y += arc * 0.045;
        hp.z -= arc * 0.05;
      } else {
        this.model.rotation.x = 0;   // 收尾归位
      }
    } else {
      // 近战：持握基准 + 检视转刀（用 meleeRoot 独立旋转，避免与枪械收敛逻辑纠缠）
      const baseRy = MELEE_HOLD_ROT.y;
      let spinY = 0;
      if (this.inspectAnim > 0) {
        const s = this.inspectAnim;
        const p = 1 - s;                           // 0→1 动画进程
        spinY = Math.sin(p * Math.PI) * Math.PI * this.inspectDir; // 正着翻过去，反方向翻回来
        const arc = Math.sin(p * Math.PI);         // 0→1→0 的进出弧
        // 拉到画面中央并略微放大：完整展示刀型（CS / 瓦罗兰特 inspect）
        this.holder.position.x = THREE.MathUtils.lerp(this.holder.position.x, 0.05, arc);
        this.holder.position.y = THREE.MathUtils.lerp(this.holder.position.y, -0.04, arc);
        this.holder.position.z = THREE.MathUtils.lerp(this.holder.position.z, -0.56, arc);
        this.model.scale.multiplyScalar(1 + arc * 0.08);
      }
      if (this.meleeRoot) this.meleeRoot.rotation.y = baseRy + spinY;
    }

    // ---------------- 近战连招动画 ----------------
    // meleeSwing: 1→0 衰减。每段的位移/旋转来自 MELEE_COMBOS，波形由 meleeArc 决定。
    // 手部位移旋转叠在 holder 上（枪械路径完全不受影响），翻腕叠在 meleeRoot 上。
    if (this.spec.melee) {
      if (this.meleeComboTimer > 0) this.meleeComboTimer = Math.max(0, this.meleeComboTimer - dt);

      if (this.meleeSwing > 0) {
        this.meleeSwing = Math.max(0, this.meleeSwing - dt / (this.meleeDur || 0.3));
        const mv = this.meleeMove;
        if (mv) {
          const p = 1 - this.meleeSwing;             // 0→1 动作进程
          const arc = meleeArc(mv.shape, p);
          // 手部位移 + 旋转：横向甩动、下压、前突都从这里来
          this.holder.position.x += mv.pos[0] * arc;
          this.holder.position.y += mv.pos[1] * arc;
          this.holder.position.z += mv.pos[2] * arc;
          // 收招瞬间的手部前冲：重刀推得更狠，轻刀几乎察觉不到
          this.holder.position.z -= Math.max(0, arc) * 0.04 * (0.5 + this.meleeWeight);
          this.holder.rotation.x += mv.rot[0] * arc;
          this.holder.rotation.y += mv.rot[1] * arc;
          this.holder.rotation.z += mv.rot[2] * arc;
          // 刀身自身翻腕：划割类的灵魂。整只手平移做不出"刀锋掠过"的观感
          if (this.meleeRoot && mv.roll) {
            this.meleeRoot.rotation.z = MELEE_HOLD_ROT.z + mv.roll * arc;
          }
        }
      } else if (this.meleeRoot) {
        // 收招回位：缓动回持握基准，避免突然弹回
        this.meleeRoot.rotation.z = THREE.MathUtils.damp(this.meleeRoot.rotation.z, MELEE_HOLD_ROT.z, 16, dt);
        this.meleeRoot.rotation.x = THREE.MathUtils.damp(this.meleeRoot.rotation.x, MELEE_HOLD_ROT.x, 16, dt);
      }
      // 刀轻微闲置摆动：比枪械更"活"，避免一把刀死死钉在屏幕上
      this.holder.rotation.z += Math.sin(this.swayT * 1.9) * 0.035;
    }
  }

  get ammoText() {
    return `${this.mag} / ${this.reserve}`;
  }
}

export { DEG };
