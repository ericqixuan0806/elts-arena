/**
 * Map_Dust2 —— 严格按原版 CS 沙漠2（Dust II）标注俯视图 1:1 复刻（v2.0.0）
 * ------------------------------------------------------------------
 * 方位严格对照原图：
 *   · 底部偏西（T Start）→ 左侧 T Ramp → Outside Tunnel → Upper Tunnel → 西北 B Hole (B 包点)
 *   · Upper Tunnel → Tunnel Stairs → Lower Tunnel → 连通中路 Middle
 *   · T Start → Top of Mid → Middle → Mid Doors（经典对狙缝）→ 北中 CT Start
 *   · Middle → Catwalk（A 小道）→ Short Stairs → Extended A → 东北 A 包点
 *   · Top of Mid 东侧 → Outside Long → Long Doors → Pit（A 坑）+ Side → Long A → A Ramp → A 包点
 *   · CT Start 东侧 → Under A（A 平台下方通道）→ 连通 Long A
 */
export const DUST2_SPAWNS = [
  // CT Start（蓝队，北中警家）
  { x:  1.5, y: 0.05, z: -21.5, yaw: Math.PI, team: 'blue', kind: 'corner' },
  { x:  4.5, y: 0.05, z: -21.5, yaw: Math.PI, team: 'blue', kind: 'corner' },
  { x: -1.5, y: 0.05, z: -21.5, yaw: Math.PI, team: 'blue', kind: 'corner' },
  { x: 16.0, y: 0.05, z: -18.5, yaw: Math.PI, team: 'blue', kind: 'corner' },
  // T Start（红队，南偏西匪家）
  { x: -6.5, y: 0.05, z:  26.5, yaw: 0, team: 'red', kind: 'corner' },
  { x: -3.5, y: 0.05, z:  26.5, yaw: 0, team: 'red', kind: 'corner' },
  { x: -9.5, y: 0.05, z:  26.5, yaw: 0, team: 'red', kind: 'corner' },
  { x: -18.0, y: 0.05, z: 23.5, yaw: 0, team: 'red', kind: 'corner' },
];

export const DUST2_TARGETS = [
  { x:  19.5, z: -21.5, yaw: Math.PI },      // A 包点
  { x: -19.5, z: -22.5, yaw: Math.PI },      // B Hole 包点
  { x:  -1.5, z:  -9.0, yaw: Math.PI },      // 中门 Mid Doors
  { x:  21.5, z:  -2.0, yaw: Math.PI },      // Long A
  { x: -20.5, z:  -2.0, yaw: 0 },            // Upper Tunnel
  { x:   6.5, z: -11.0, yaw: -Math.PI / 2 }, // Short Stairs / Catwalk
];

export function buildDust2(world) {
  const SAND = 0xd9c297;
  const SAND_DARK = 0xbba072;
  const WALL = 0xe3d1ae;
  const WALL_TRIM = 0xc5ad82;
  const DOOR_WOOD = 0x7c5432;
  const CRATE = 0xa97b42;
  const CRATE_DARK = 0x875f2e;
  const H = 4.8;

  if (world.mapDef) world.mapDef.targets = DUST2_TARGETS;

  const wall = (x, z, w, d, h = H, c = WALL) => {
    world.box(x, 0, z, w, h, d, c, { mat: 'concrete' });
    world.box(x, h, z, w + 0.14, 0.18, d + 0.14, WALL_TRIM, { solid: false, castShadow: false });
  };
  const crate = (x, y, z, s = 1.45, c = CRATE) => {
    world.box(x, y, z, s, s, s, c, { mat: 'wood' });
    world.box(x, y + s * 0.46, z, s * 1.02, 0.08, s * 1.02, CRATE_DARK, { solid: false, castShadow: false });
  };

  /* 1. 外围围墙（±30 × ±30） */
  wall(0, -30.5, 62, 1.0, 5.4, SAND_DARK);
  wall(0,  30.5, 62, 1.0, 5.4, SAND_DARK);
  wall(-30.5, 0, 1.0, 60, 5.4, SAND_DARK);
  wall( 30.5, 0, 1.0, 60, 5.4, SAND_DARK);

  /* 2. 西北 B Hole（B 包点）+ B Doors + Upper/Lower Tunnel */
  // B 包点区（X:-26..-13, Z:-28..-16）
  wall(-11.8, -22.5, 1.4, 9.5, H); // B 点东侧隔墙（南侧 z=-18..-13 留出 B Doors 与窗口）
  // B Doors 双门柱 + 门楣
  world.box(-15.0, 0, -14.5, 2.2, 3.6, 0.45, DOOR_WOOD, { mat: 'wood' });
  world.box(-24.8, 0, -14.5, 6.2, H, 1.2, WALL, { mat: 'concrete' });
  // B 包点经典双层木箱与包点平台
  crate(-19.5, 0, -22.5, 1.5, CRATE);
  crate(-17.8, 0, -22.5, 1.5, CRATE);
  crate(-18.6, 1.5, -22.5, 1.4, CRATE_DARK);
  crate(-24.2, 0, -25.2, 1.45, CRATE);
  world._siteMarker(-19.5, -22.5, 0x38bdf8);

  // Upper Tunnel 与 Lower Tunnel（隔开 Outside Tunnel 与 Middle 的大型建筑块）
  wall(-12.5,  8.5, 9.0, 13.0, H);  // Outside Tunnel 东侧大建筑
  wall(-16.5, -5.5, 5.0,  2.4, H);  // Upper Tunnel 顶部通道隔墙
  wall(-11.5, -7.5, 6.0,  2.2, H);  // Lower Tunnel 北墙（z=-5..-1 留出 Lower Tunnel 直通 Middle）

  /* 3. 中路：Top of Mid → Middle → Mid Doors → CT Start + Catwalk → Short Stairs */
  // Top of Mid 东侧大建筑（隔开中路与 Outside Long / Long Doors）
  wall( 7.5, 13.5, 7.5, 11.0, H);
  // Middle 东侧与 A 小道（Catwalk）之间的斜向/错位分隔墙
  wall(12.2,  0.5, 4.2, 11.0, H);
  // 经典中门 Mid Doors（z=-12.5，留出 2.0m 狙击对枪缝）
  world.box(-6.8, 0, -12.5, 4.8, 4.2, 0.6, WALL, { mat: 'concrete' });
  world.box(-3.2, 0, -12.5, 2.0, 3.6, 0.35, DOOR_WOOD, { mat: 'wood' });
  world.box( 1.2, 0, -12.5, 2.0, 3.6, 0.35, DOOR_WOOD, { mat: 'wood' });
  world.box( 4.6, 0, -12.5, 4.0, 4.2, 0.6, WALL, { mat: 'concrete' });
  // 中路 Xbox 经典跳箱（上 Catwalk）
  crate(2.2, 0, -4.5, 1.45, CRATE);
  // Catwalk + Short Stairs（向东再向北通往 Extended A / A 包点）
  for (let i = 0; i < 4; i++) {
    world.box(7.8, 0, -10.5 - i * 0.85, 3.6, (i + 1) * 0.25, 0.85, SAND_DARK, { mat: 'concrete' });
  }

  /* 4. 东路：Outside Long → Long Doors → Pit + Side → Long A → A Ramp → A 包点 + Under A */
  // Long Doors（z=+9.5，双木门通往 A 大与 Pit）
  world.box(15.2, 0, 9.5, 3.2, 3.8, 0.5, DOOR_WOOD, { mat: 'wood' });
  world.box(25.8, 0, 9.5, 5.2, H, 1.0, WALL, { mat: 'concrete' });
  // Pit（A 坑东南侧掩体坡墙）+ A 大蓝箱
  world.box(23.5, 0, 14.5, 1.2, 1.35, 6.5, SAND_DARK, { mat: 'concrete' });
  crate(25.2, 0, 2.5, 1.55, 0x3b6ea5);
  crate(17.5, 0, -3.5, 1.45, CRATE);

  // A 包点平台（东北 X:13..25, Z:-26..-16，高 1.0m + A Ramp 坡道 + Under A 通道）
  world.box(19.0, 0, -21.0, 12.0, 1.0, 10.0, SAND, { mat: 'concrete' });
  for (let i = 0; i < 4; i++) {
    world.box(22.5, 0, -13.0 - i * 0.75, 5.2, (i + 1) * 0.25, 0.75, SAND_DARK, { mat: 'concrete' });
  }
  crate(18.5, 1.0, -21.0, 1.5, CRATE);
  crate(20.2, 1.0, -21.0, 1.5, CRATE);
  crate(19.2, 2.5, -21.0, 1.35, CRATE_DARK);
  world._siteMarker(19.5, -21.0, 0xff6b35);

  // T 匪家与 CT 警家过点低掩体
  world.box(-6.0, 0, 21.5, 3.8, 1.3, 0.9, SAND_DARK, { mat: 'concrete' });
  crate(2.5, 0, -18.5, 1.4, CRATE);
}
