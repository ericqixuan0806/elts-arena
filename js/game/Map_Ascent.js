/**
 * Map_Ascent —— 严格按原版亚海悬城（Ascent）俯视平面图 1:1 复刻（v2.0.0）
 * ------------------------------------------------------------------
 * 方位严格对照原图：
 *   · 远西（-X）：进攻方出生点（Attacker Spawn）
 *   · 远东（+X）：防守方出生点（Defender Spawn）
 *   · 北侧（-Z）：B 包点（B Site，含船屋 Boathouse + 双源能箱）← 西北 B Main 走廊 / 东侧 B Market 市场
 *   · 中央（0,0）：阳光中庭广场（Mid Courtyard + Mid Bottom 瓦片路 + Mid Top / Catwalk）
 *   · 南侧（+Z）：A 包点（A Site，含中央黑色发电机 + 骰子箱 + 北缘二楼 Heaven/Rafters）← 西南 A Main / 东侧树屋 Tree
 */
export const ASCENT_SPAWNS = [
  // 防守方（蓝队，远东 Defender Spawn）
  { x:  24.5, y: 0.05, z: -2.0, yaw: Math.PI / 2, team: 'blue', kind: 'corner' },
  { x:  25.0, y: 0.05, z:  2.0, yaw: Math.PI / 2, team: 'blue', kind: 'corner' },
  { x:  23.0, y: 0.05, z:  6.0, yaw: Math.PI / 2, team: 'blue', kind: 'corner' },
  { x:  18.0, y: 0.05, z: -12.0, yaw: Math.PI / 2, team: 'blue', kind: 'corner' },
  // 进攻方（红队，远西 Attacker Spawn）
  { x: -24.5, y: 0.05, z: -2.0, yaw: -Math.PI / 2, team: 'red', kind: 'corner' },
  { x: -25.0, y: 0.05, z:  2.0, yaw: -Math.PI / 2, team: 'red', kind: 'corner' },
  { x: -23.0, y: 0.05, z:  6.0, yaw: -Math.PI / 2, team: 'red', kind: 'corner' },
  { x: -22.5, y: 0.05, z: -8.0, yaw: -Math.PI / 2, team: 'red', kind: 'corner' },
];

export const ASCENT_TARGETS = [
  { x:  -9.0, z: -21.5, yaw: Math.PI / 2 },  // B 包点
  { x: -11.5, z:  20.5, yaw: Math.PI / 2 },  // A 包点
  { x:   1.0, z:   0.0, yaw: -Math.PI / 2 }, // 中庭广场
  { x:  -1.5, z: -16.5, yaw: Math.PI / 2 },  // B 市场
  { x:   2.5, z:  16.0, yaw: -Math.PI / 2 }, // A 树屋
  { x: -18.5, z:  12.0, yaw: 0 },            // A 大厅
];

export function buildAscent(world) {
  const STUCCO = 0xeae1cf;
  const STONE = 0x9aa4b0;
  const ROOF = 0xb85337;
  const GEN_DARK = 0x26313d;
  const RADIANITE = 0x2a9d8f;
  const OLIVE_FLOOR = 0x8f9468; // 原图 A/B 包点橄榄绿地面色块
  const H = 4.8;

  if (world.mapDef) world.mapDef.targets = ASCENT_TARGETS;

  const wall = (x, z, w, d, h = H, c = STUCCO) => {
    world.box(x, 0, z, w, h, d, c, { mat: 'concrete' });
    world.box(x, h, z, w + 0.22, 0.26, d + 0.22, ROOF, { solid: false, castShadow: false });
  };
  const radBox = (x, y, z, s = 1.45) => {
    world.box(x, y, z, s, s, s, RADIANITE, { mat: 'metal' });
    world.box(x, y + s * 0.48, z, s * 1.03, 0.09, s * 1.03, 0x1b242c, { solid: false, castShadow: false });
  };

  /* 1. 外围边界墙（±29 × ±29） */
  wall(0, -29.5, 60, 1.0, 5.2);
  wall(0,  29.5, 60, 1.0, 5.2);
  wall(-29.5, 0, 1.0, 58, 5.2);
  wall( 29.5, 0, 1.0, 58, 5.2);

  /* 2. 北侧 B 包点（X:-16..-4, Z:-28..-16，还原原图顶部绿区 + 船屋 + 市场） */
  world.box(-10.0, 0.01, -22.0, 12.0, 0.02, 11.0, OLIVE_FLOOR, { solid: false, castShadow: false });
  // B 点西侧船屋（Boathouse）半开放墙 + 中央双源能箱
  wall(-16.8, -22.5, 1.2, 9.5, 3.8);
  radBox(-10.5, 0, -23.0, 1.45);
  radBox(-10.5, 0, -21.2, 1.35);
  radBox(-10.5, 1.45, -22.6, 1.25);
  // B 点南侧低矮掩体长墙
  world.box(-9.8, 0, -17.6, 3.8, 1.25, 0.9, STONE, { mat: 'concrete' });
  world._siteMarker(-10.0, -22.0, 0x38bdf8);

  // B Main 西北走廊隔墙（连接远西进攻方出生点与 B 点）
  wall(-20.5, -13.0, 6.5, 2.0, H);
  // B Market（市场）隔墙（位于 B 点东侧 X:-2..+6, Z:-22..-14，留出门洞通向 B 点与中庭）
  wall( 5.5, -21.0, 2.2, 11.0, H);
  wall(-3.5, -13.5, 4.5, 1.4, H);

  /* 3. 中央阳光中庭广场（Mid Courtyard + Mid Bottom 瓦片路 + Catwalk） */
  // 隔开进攻方出生点与中庭的大块实心建筑（留出北侧 B 走廊、中路瓦片口、南侧 A Main）
  wall(-15.5, -5.5, 5.5, 7.5, H);
  wall(-15.5,  7.5, 5.5, 6.5, H);
  // 中路与防守方之间的建筑块（留出 Catwalk 上桥口与树屋口）
  wall( 11.5, -9.5, 8.5, 6.5, H);
  wall( 12.5,  8.5, 7.5, 7.5, H);
  // 中庭中央威尼斯石雕掩体与 Catwalk 高台台阶
  world.box(1.5, 0, -1.5, 3.2, 1.25, 3.2, STONE, { mat: 'concrete' });
  world.box(-6.5, 0, 1.2, 2.2, 1.15, 1.4, STONE, { mat: 'concrete' });
  // 中路经典拱门装饰横梁
  world.box(1.5, 3.8, -9.0, 11.0, 0.9, 1.2, STUCCO, { solid: false });
  world.box(1.5, 4.7, -9.0, 11.4, 0.24, 1.4, ROOF, { solid: false });

  /* 4. 南侧 A 包点（X:-18..-6, Z:+16..+26，还原原图底部绿区 + 发电机 + Heaven 高台） */
  world.box(-12.0, 0.01, 21.0, 12.0, 0.02, 10.5, OLIVE_FLOOR, { solid: false, castShadow: false });
  // A 包点中央标志性「黑色发电机」大型掩体
  world.box(-11.8, 0, 21.0, 2.4, 2.6, 2.4, GEN_DARK, { mat: 'metal' });
  world.box(-11.8, 2.6, 21.0, 2.2, 0.16, 2.2, 0xf4a261, { solid: false, castShadow: false });
  // A 点北侧二楼平台（Heaven / Rafters，高 1.6m + 东侧树屋上楼台阶）
  world.box(-11.5, 0, 14.5, 9.0, 1.6, 2.6, STONE, { mat: 'concrete' });
  for (let i = 0; i < 4; i++) {
    world.box(-6.2 + i * 0.8, 0, 14.5, 0.8, 1.6 - i * 0.4, 2.6, STUCCO, { mat: 'concrete' });
  }
  // A 点西南源能箱（Dice）
  radBox(-16.2, 0, 22.8, 1.45);
  world._siteMarker(-12.0, 21.0, 0xff4655);

  // 树屋（Tree）与 A Main 隔墙
  wall( 3.5, 22.0, 2.2, 10.0, H);
  wall(-21.5, 19.5, 2.2, 9.0, H);
}
