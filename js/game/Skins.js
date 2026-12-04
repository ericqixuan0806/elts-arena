/**
 * Skins —— 商城「皮肤 / 击杀反馈」商品目录（v2.0.1 · 10 款高光金属皮肤）
 */
export const WEAPON_SKINS = {
  default: {
    id: 'default', name: '原厂', price: 0,
    desc: '出厂涂装 · 每把枪保留各自的军规配色与原厂迷彩',
    colors: {}, flash: 0xffd98a, swatch: ['#5a6757', '#2c3430'],
    matProps: { roughness: 0.42, metalness: 0.45, emissiveIntensity: 0 },
  },
  platinum: {
    id: 'platinum', name: '星际白金', price: 0,
    desc: 'CODM 铂金镜面涂装 · 冰银钛合金高光机身 + 湛蓝能量点缀（免费体验）',
    colors: { receiver: 0xe6edf5, handguard: 0xbac8d8, metal: 0xffffff, dark: 0x263242, accent: 0x38bdf8 },
    pattern: { pattern: 'brushed', seed: 19 },
    flash: 0xa5f3fc, swatch: ['#eef6ff', '#38bdf8'],
    matProps: { roughness: 0.14, metalness: 0.94, emissive: 0x38bdf8, emissiveIntensity: 0.18, accentEmissive: 1.2 },
  },
  frost: {
    id: 'frost', name: '冰霜极光', price: 600,
    desc: '极地冰晶镀膜 · 冰川蓝金属光泽 + 极光青自发光脉络，冷冽剔透',
    colors: { receiver: 0x38d9ff, handguard: 0x0ea5e9, metal: 0xe0f7ff, dark: 0x0c2742, accent: 0x7df9ff },
    pattern: { pattern: 'splinter', seed: 44 },
    flash: 0x7df9ff, swatch: ['#38d9ff', '#0c4a6e'],
    matProps: { roughness: 0.18, metalness: 0.84, emissive: 0x00c8ff, emissiveIntensity: 0.34, accentEmissive: 1.35 },
  },
  crimson: {
    id: 'crimson', name: '猩红掠夺者', price: 900,
    desc: '暗黑曜石 + 猩红掠夺金属漆面 · 强对比暗金枪管与赤红焰光',
    colors: { receiver: 0xdc2626, handguard: 0x991b1b, metal: 0xffd166, dark: 0x1a0b0e, accent: 0xff4d6d },
    pattern: { pattern: 'tiger', seed: 63 },
    flash: 0xff4d6d, swatch: ['#ef4444', '#1a0b0e'],
    matProps: { roughness: 0.22, metalness: 0.82, emissive: 0xdc2626, emissiveIntensity: 0.32, accentEmissive: 1.4 },
  },
  jade: {
    id: 'jade', name: '翡翠玉龙', price: 1200,
    desc: '东方翡翠琉璃涂装 · 祖母绿金属烤漆 + 鎏金镶边与翠焰枪口',
    colors: { receiver: 0x10b981, handguard: 0x047857, metal: 0xffdf73, dark: 0x0b2b22, accent: 0x6ee7b7 },
    pattern: { pattern: 'scales', seed: 92 },
    flash: 0x34d399, swatch: ['#10b981', '#ffdf73'],
    matProps: { roughness: 0.18, metalness: 0.86, emissive: 0x059669, emissiveIntensity: 0.30, accentEmissive: 1.3 },
  },
  magma: {
    id: 'magma', name: '烈焰熔岩', price: 1500,
    desc: '火山玄武岩裂纹 + 灼热岩浆自发光 · 炽烈橙红焰光压迫感十足',
    colors: { receiver: 0x2b1612, handguard: 0x43180f, metal: 0xff9f1c, dark: 0x140a08, accent: 0xff5400 },
    pattern: { pattern: 'chaos', seed: 27 },
    flash: 0xff6b2b, swatch: ['#ff5400', '#2b1612'],
    matProps: { roughness: 0.26, metalness: 0.74, emissive: 0xff4500, emissiveIntensity: 0.46, accentEmissive: 1.65 },
  },
  dragon: {
    id: 'dragon', name: '黄金龙骨', price: 1800,
    desc: '高饱和鎏金龙鳞 · 镜面亮金机身 + 灼热龙焰自发光，高对比排面拉满',
    colors: { receiver: 0xffc82e, handguard: 0xff9f1a, metal: 0xfff6b8, dark: 0x4a2c08, accent: 0xffe866 },
    pattern: { pattern: 'scales', seed: 71 },
    flash: 0xffe38a, swatch: ['#ffd84d', '#d97706'],
    matProps: { roughness: 0.20, metalness: 0.88, emissive: 0xff9900, emissiveIntensity: 0.28, accentEmissive: 1.25 },
  },
  neon: {
    id: 'neon', name: '赛博霓虹', price: 1800,
    desc: '高饱和电光青 + 赛博品红能量导轨 · 自发光电网纹样，暗处同样耀眼',
    colors: { receiver: 0x00f0ff, handguard: 0x00b4ff, metal: 0xe0ffff, dark: 0x081e36, accent: 0xff2ef5 },
    pattern: { pattern: 'neon', seed: 32 },
    flash: 0x4dfcff, swatch: ['#00f0ff', '#ff2ef5'],
    matProps: { roughness: 0.20, metalness: 0.76, emissive: 0x00d9ff, emissiveIntensity: 0.42, accentEmissive: 1.5 },
  },
  royal: {
    id: 'royal', name: '暗夜紫金', price: 1800,
    desc: '高饱和电光紫 + 鎏金镶边 · 紫金流光斜纹与高对比金属光泽',
    colors: { receiver: 0xb94dff, handguard: 0x7b2cbf, metal: 0xffd952, dark: 0x1e0838, accent: 0xffe878 },
    pattern: { pattern: 'royal', seed: 53 },
    flash: 0xe066ff, swatch: ['#b94dff', '#ffd952'],
    matProps: { roughness: 0.18, metalness: 0.84, emissive: 0x9b2cff, emissiveIntensity: 0.36, accentEmissive: 1.35 },
  },
  chaos: {
    id: 'chaos', name: '混沌序曲', price: 2200,
    desc: '黑曜金属机身 + 紫红混沌能量脉络 + 暗金骨架，高饱和科幻压迫感',
    colors: { receiver: 0x2a143d, handguard: 0x451a5e, metal: 0xffb84d, dark: 0x12091c, accent: 0xff2a85 },
    pattern: { pattern: 'chaos', seed: 88 },
    flash: 0xff3b9a, swatch: ['#ff2a85', '#7c2ae8'],
    matProps: { roughness: 0.22, metalness: 0.80, emissive: 0xd91c7a, emissiveIntensity: 0.48, accentEmissive: 1.65 },
  },
};

export const KILL_ICONS = {
  classic: { id: 'classic', name: '经典骷髅', price: 0, desc: '白金低模骷髅 · 爆头自动加红眼与红 X', swatch: ['#f2f6ec', '#20293a'] },
  demon:   { id: 'demon',   name: '恶魔之眼', price: 900, desc: '猩红竖瞳 · 爆头时瞳孔收缩并点燃周身魔纹', swatch: ['#ff4d5e', '#3a0a10'] },
  redx:    { id: 'redx',    name: '几何红X', price: 900, desc: '极简斜切双叉 · 爆头时外圈展开一层红色方环', swatch: ['#ff4d5e', '#1c0f12'] },
};

export const KILL_SOUNDS = {
  chaos:   { id: 'chaos',   name: '混沌序曲', price: 0,    desc: '厚重科幻能量冲击 + 连杀升调金属共鸣 · 爆头极致穿透', swatch: ['#ff2a85', '#4c1d95'] },
  default: { id: 'default', name: '标准确认', price: 0,    desc: '爆头金属叮 · 普通击杀低频厚重回馈', swatch: ['#c8d2c0', '#3a4438'] },
  prime:   { id: 'prime',   name: '紫金',     price: 1200, desc: '激光低音炮 · 50Hz 下潜 + 电音扫频，低频穿透不再单薄', swatch: ['#c9a3ff', '#3d2a5c'] },
  gaia:    { id: 'gaia',    name: '盖亚木击', price: 1200, desc: '木质低沉咚铃 · 大地系沉稳击杀回馈', swatch: ['#7dffbe', '#1d3a2a'] },
  laser:   { id: 'laser',   name: '激光滋滋', price: 1200, desc: '高能电子锯齿 zap + 重低频冲击，爆头穿透极强', swatch: ['#ff4de1', '#2a0f28'] },
};

export function catalogOf(kind) {
  return kind === 'skin' ? WEAPON_SKINS : kind === 'icon' ? KILL_ICONS : KILL_SOUNDS;
}
