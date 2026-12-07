/**
 * Map_Shipment —— 装卸货场（v0.12.33 · 按参考俯视图重排）
 * ============================================================================
 * 布局依据：用户提供的官方俯视图（Shipment 平面图），已按像素比例换算成米。
 *   换算基准：20ft 集装箱长 6m ≈ 图上 20px → 1m ≈ 3.33px；场地内净 32.8 × 32.8。
 *
 * 结构（自外向内）：
 *   1. 四边红色集装箱墙 ×2 层（高 5.2m，跳不上去），每边 6 段拼接 + 四个角箱；
 *      —— 图上边界就是一整圈红箱，没有门洞，所以这里也不留任何缺口。
 *   2. 中心田字四箱（横向 6×2.4），中间留 3.0 × 3.4 的十字通道：
 *      TL 白 / TR 蓝灰（顶上一层，可跳上去）/ BL 白（东侧开门）/ BR 白。
 *   3. 北侧两箱（白箱 + 深棕门箱）贴着北墙内侧；南侧一只浅灰横箱 —— 对应图上下两条"堵口"箱。
 *   4. 东西各一只竖箱：西 = 死胡同（只开朝场内一扇），东 = 南北贯通。
 *   5. 四角头皮位（1.55m 挡身露头）+ 四组斜角矮掩体（轴对齐错位小盒，不用 rotationY）。
 *   6. 场外装饰（叉车、托盘、木箱堆、塔架、货架）—— 玩家出不去，纯做画面边界。
 *
 * 碰撞原则：所有板件都走 world.box()，mesh 与 collider 同源同尺寸，没有一处空气墙。
 */

import * as THREE from 'three';
import { surfaceTextures } from './VisualAssets.js';
import { applyWorldShader } from './WorldShaders.js';

/* ============================== 常量 ============================== */

const CW = 6.0;      // 集装箱长（20ft ≈ 6.06m）
const CD = 2.4;      // 集装箱宽
const CH = 2.6;      // 集装箱高（标准 2.59m）
const T = 0.11;      // 板厚
const DOOR_W = 1.8;  // 门洞净宽（两人并排）
const DOOR_H = 2.2;  // 门洞净高

// v0.12.42：场地收紧 —— 边界箱中心 17.6→15.0，内净 16.4→13.8（27.6m 见方）。
// 集装箱/掩体模型尺寸一律不变，只把外围箱组与角落物件往中心收，通道最窄仍有 1.5m。
// v0.12.44 Bugfix：拉宽东西大道至与南北大道严格等宽（3.05m），东西内净 ±15.0（halfX=16.2），南北内净 ±13.8（halfZ=15.0）
export const SHIPMENT_HALF_X = 16.2;
export const SHIPMENT_HALF_Z = 15.0;
export const SHIPMENT_HALF = SHIPMENT_HALF_X;

export const SHIPMENT_COLORS = {
  red: 0x93483d,        // 低饱和氧化红，保留阵营辨识度但不再像塑料
  redDark: 0x66332d,
  rust: 0x875441,
  white: 0xbcb7aa,
  pale: 0xb3afa4,
  bluegrey: 0x41566b,
  steel: 0x59636e,
  dark: 0x4a3d35,
  yellow: 0xb99b52,     // 工业安全黄 / 褪色涂层
  blue: 0x3f708b,       // 海水侵蚀蓝，保留冷暖对比
};

/**
 * v0.12.44 装卸货场精确布局表（零穿模 / 四通道等宽 / 东西南北大道等宽）：
 *   1. 田字格 4 条小通道：旧版南北 3.0m、东西 1.6m → 取均值统一为 2.30m（x=±4.15, z=±2.35/±4.75）
 *   2. 东西大道与南北大道：统一为 3.05m（北/南内缘 ±9.0 距中心 ±5.95 = 3.05m；东/西内缘 ±10.2 距中心 ±7.15 = 3.05m）
 *   3. 3 个灰色半身掩体与左下二楼踏板全部移出集装箱外侧空地，零穿模
 *   4. 4 个绿色垃圾箱与 2 台叉车全部往四角靠拢，让出宽阔中间交火区
 */
export const SHIPMENT_LAYOUT = {
  /** 边界：每边 6 段红箱、双层（矩形内净 30.0m × 27.6m，贴紧外侧箱墙零缝隙） */
  boundary: { half: SHIPMENT_HALF_X, halfX: SHIPMENT_HALF_X, halfZ: SHIPMENT_HALF_Z, segs: 6, layers: 2 },

  /* 中心田字区（x=±4.15 占 ±1.15~±7.15；z=±2.35/±4.75 占 ±1.15~±5.95 → 4 条十字通道均为 2.30m） */
  center: [
    { id: 'tl_n', x: -4.15, z: -4.75, color: 'yellow', doors: [] },                    // 左上北：黄封死
    { id: 'tl_s', x: -4.15, z: -2.35, color: 'yellow', doors: [] },                    // 左上南：黄封死（并排无缝）
    { id: 'tr_n', x: 4.15,  z: -4.75, color: 'yellow', doors: [] },                    // 右上北：黄封死
    { id: 'tr_s', x: 4.15,  z: -2.35, color: 'blue',   doors: ['w'] },                 // 右上南：蓝开门（只开西门）
    { id: 'bl_n', x: -4.15, z: 2.35,  color: 'yellow', doors: [] },                    // 左下北：黄封死
    { id: 'bl_s', x: -4.15, z: 4.75,  color: 'yellow', doors: [] },                    // 左下南：黄底座（撑二楼蓝箱）
    { id: 'bl_s2', x: -4.15, z: 4.75, color: 'blue',   doors: ['e', 'w'], baseY: 2.63 }, // 左下二楼：蓝贯通
    { id: 'br_n', x: 4.15,  z: 2.35,  color: 'yellow', doors: [] },                    // 右下北：黄封死
    { id: 'br_s', x: 4.15,  z: 4.75,  color: 'yellow', doors: [] },                    // 右下南：黄封死（并排无缝）
  ],

  /* 北侧：内缘 z=-9.0（距中心块 -5.95 → 北大道宽 3.05m），外缘贴北墙 -13.8 */
  north: [
    { x: 0, z: -12.6, color: 'blue', doors: ['e', 'w'] },
    { x: 0, z: -10.2, color: 'yellow', doors: [] },
  ],
  /* 南侧：内缘 z=+9.0（距中心块 +5.95 → 南大道宽 3.05m），外缘贴南墙 +13.8 */
  south: [
    { x: 0, z: 10.2, color: 'yellow', doors: [] },
    { x: 0, z: 12.6, color: 'blue', doors: ['e', 'w'] },
    { x: 0, z: 10.2, color: 'yellow', doors: [], baseY: 2.63 },
    { x: 0, z: 12.6, color: 'yellow', doors: [], baseY: 2.63 },
  ],
  /* 东西两侧竖箱：内缘 x=±10.2（距中心块 ±7.15 → 东西大道宽 3.05m，与南北大道完全一致！），居中 z=0 */
  sides: [
    { id: 'w_y', x: -11.4, z: 0, color: 'yellow', doors: [] },
    { id: 'w_b', x: -13.8, z: 0, color: 'blue', doors: ['s'], role: 'deadend' },
    { id: 'e_y', x: 11.4,  z: 0, color: 'yellow', doors: [] },
    { id: 'e_b', x: 13.8,  z: 0, color: 'blue', doors: ['n'], role: 'deadend' },
  ],

  /* 绿色垃圾箱 ×4（v2.0.0）：往大道对枪线适度前移，可作露头架枪掩体且绝不穿模堵路 */
  dumpsters: [
    { x: -11.8, z: -9.8,  sx: 1, sz: 1 },   // 西北大道掩体位
    { x: -7.8,  z: -11.4, sx: 1, sz: 1 },   // 北大道西北掩体位
    { x: 11.8,  z:  9.8,  sx: -1, sz: 1 },  // 东南大道掩体位
    { x: 7.8,   z:  11.4, sx: -1, sz: 1 },  // 南大道东南掩体位
  ],
  /* 黄色叉车 ×2（v2.0.0）：适度前移至东北/西南交火角，成为实用架枪掩体 */
  forklifts: [
    { x: 10.6,  z: -9.8,  sx: -1, sz: 1 },  // 东北大道掩体位
    { x: -10.6, z:  9.8,  sx: 1, sz: -1 },  // 西南大道掩体位
  ],
  /* 灰色半身掩体 ×3（1.0×1.0，顶盖 1.1×1.1）：全部移出集装箱外侧空地，距箱角保留 >0.65m 净空，彻底消除穿模 */
  /* 灰色半身掩体 ×3（1.0×1.0，顶盖 1.1×1.1 视觉外挑、不参与碰撞）：
   * v2.1.1 卡脚修复：旧位 (±8.35, ∓7.15) 与中心箱角只留 0.7m 缝 —— 而玩家胶囊
   * 直径 0.72m，贴掩体滑步正好被咬死。现外移到 (±8.75, ∓7.55)，与中心箱角净空
   * 1.1m / 与外圈箱墙净空 0.95m，所有方向均大于玩家直径，滑步顺畅零卡脚。 */
  halfCovers: [
    { x: -8.75, z: -7.55 },   // 西北空地（箱角 -7.15, -5.95 外侧）
    { x: 8.75,  z: -7.55 },   // 东北空地（箱角 +7.15, -5.95 外侧）
    { x: 8.75,  z: 7.55 },    // 东南空地（箱角 +7.15, +5.95 外侧）
  ],

  diagonals: [],
  crates: [],
  barrels: [],

  /** 训练场靶位（全部位于畅通大道空地，严格避开箱体/垃圾箱/叉车/半身掩体） */
  targets: [
    { x: 0,    z: -7.5, yaw: 0 },
    { x: -8.7, z: -3.6, yaw: Math.PI / 2 },
    { x: 8.7,  z: -3.6, yaw: -Math.PI / 2 },
    { x: 0,    z: 7.5,  yaw: Math.PI },
    { x: -8.7, z: 1.5,  yaw: Math.PI / 2 },
    { x: 8.7,  z: 3.6,  yaw: -Math.PI / 2 },
  ],
};

/* ============================== 材质：波纹钢板 ============================== */

const _texCache = new Map();
const _matCache = new Map();

/** 程序化竖向波纹贴图（纯色底 + 明暗竖条，不依赖任何图片资源） */
function ribTexture(hex) {
  if (_texCache.has(hex)) return _texCache.get(hex);
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d');
  g.scale(4, 4);
  const base = new THREE.Color(hex);
  g.fillStyle = `#${base.getHexString()}`;
  g.fillRect(0, 0, 64, 64);

  // 一个周期 = 16px（约 0.26m 一道波纹），4 个周期正好铺满
  // 亮色箱（白/浅灰）对比减半，否则远看像镀锌铁皮，反光太硬
  const lum = base.getHSL({}).l;
  const k = lum > 0.52 ? 0.66 : 1.0;
  for (let i = 0; i < 4; i++) {
    const x = i * 16;
    const light = base.clone().offsetHSL(0, 0, 0.075 * k);
    const darkC = base.clone().offsetHSL(0, 0, -0.085 * k);
    g.fillStyle = `#${light.getHexString()}`;
    g.fillRect(x, 0, 6, 64);
    g.fillStyle = `#${darkC.getHexString()}`;
    g.fillRect(x + 10, 0, 4, 64);
  }
  // 竖向钢板接缝（每 2 个周期一道浅痕），让箱面不像纯色墙纸
  g.fillStyle = 'rgba(0,0,0,0.10)';
  g.fillRect(31, 0, 1, 64);
  g.fillStyle = 'rgba(255,255,255,0.05)';
  g.fillRect(63, 0, 1, 64);
  // 顶部一点积灰渐变，避免整块太平
  const grd = g.createLinearGradient(0, 0, 0, 64);
  grd.addColorStop(0, 'rgba(0,0,0,0.22)');
  grd.addColorStop(0.4, 'rgba(0,0,0,0)');
  grd.addColorStop(1, 'rgba(0,0,0,0.14)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);

  // 高分辨率磨损层：涂层缺口、氧化点、纵向雨痕与细小擦伤。
  // 固定种子保证每次加载一致；不做随机闪烁，也不引入外部贴图请求。
  g.setTransform(1, 0, 0, 1, 0, 0);
  let seed = (hex ^ 0x5f3759df) >>> 0;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < 170; i++) {
    const x = rnd() * 256, y = rnd() * 256;
    const edge = rnd() < 0.64 ? Math.pow(rnd(), 2.2) * 42 : rnd() * 256;
    const py = rnd() < 0.5 ? edge : 256 - edge;
    const rx = 0.35 + rnd() * 2.6, ry = 0.3 + rnd() * 5.2;
    g.fillStyle = `rgba(${58 + Math.floor(rnd() * 36)},${39 + Math.floor(rnd() * 20)},${28 + Math.floor(rnd() * 14)},${0.10 + rnd() * 0.27})`;
    g.beginPath(); g.ellipse(x, py, rx, ry, rnd() * 0.6, 0, Math.PI * 2); g.fill();
  }
  for (let i = 0; i < 26; i++) {
    const x = rnd() * 256, y = rnd() * 210, len = 10 + rnd() * 44;
    const drip = g.createLinearGradient(0, y, 0, y + len);
    drip.addColorStop(0, 'rgba(58,40,29,0.20)'); drip.addColorStop(1, 'rgba(58,40,29,0)');
    g.fillStyle = drip; g.fillRect(x, y, 0.6 + rnd() * 1.8, len);
  }
  g.lineWidth = 0.55;
  for (let i = 0; i < 45; i++) {
    const x = rnd() * 256, y = rnd() * 256;
    g.strokeStyle = `rgba(225,220,199,${0.035 + rnd() * 0.12})`;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + 2 + rnd() * 19, y + (rnd() - 0.5) * 3); g.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  _texCache.set(hex, tex);
  return tex;
}

/**
 * v0.12.42 Z-fighting 根治 —— 材质深度分层：
 *   集装箱大面（波纹）offset = -1；装饰件（顶沿/角柱/加强筋/门缝线）offset = -3/-4。
 *   层与层之间用明确的 polygonOffset 差拉开深度顺序，显卡不再逐像素争夺同一深度。
 * 配合 container() 里给渲染网格的微小 inset（碰撞体保持满尺寸），
 * 并排箱的共面侧面被物理分离 0.04m —— 肉眼不可见，但足以消除闪烁。
 */
const OFFSET_FACE = -1;   // 箱体主面
const OFFSET_TRIM = -3;   // 顶沿 / 角柱 / 门框
const OFFSET_DETAIL = -4; // 加强筋 / 门缝线（最靠前）

/** 波纹材质：按（颜色 + 板长 + 板高 + 层级）缓存，条纹密度随尺寸走，不会拉花 */
function ribMaterial(hex, len, h, layer = OFFSET_FACE) {
  const key = `rib|${hex}|${Math.round(len * 4)}|${Math.round(h * 4)}|${layer}`;
  const hit = _matCache.get(key);
  if (hit) return hit;
  const tex = ribTexture(hex).clone();
  tex.needsUpdate = true;
  tex.repeat.set(Math.max(1, len / 0.95), Math.max(1, h / 1.6));
  const micro = surfaceTextures('metal');
  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    normalMap: micro.normalMap,
    normalScale: new THREE.Vector2(0.14, 0.14),
    roughnessMap: micro.roughnessMap,
    // 箱体是“带磨损的湿润喷漆钢”，叠加世界空间波纹与雨水锈迹流痕
    roughness: 0.44, metalness: 0.46,
    envMapIntensity: 1.25,
    polygonOffset: true, polygonOffsetFactor: layer, polygonOffsetUnits: layer,
  });
  applyWorldShader(mat, 'metal');
  _matCache.set(key, mat);
  return mat;
}

/* 本地生成的丝网印刷标识：给大体块增加尺度参照、工业身份与近景细节。 */
const _labelMaterials = [];
let _labelGeometry = null;
function cargoLabelMaterial(variant) {
  if (_labelMaterials[variant]) return _labelMaterials[variant];
  const c = document.createElement('canvas'); c.width = 512; c.height = 192;
  const g = c.getContext('2d');
  const codes = ['07', '22', '46', '81'];
  g.fillStyle = 'rgba(232,228,207,0.84)';
  g.font = '900 68px Arial, sans-serif'; g.letterSpacing = '5px';
  g.fillText('ELTS', 24, 76);
  g.font = '700 25px Arial, sans-serif';
  g.fillText(`CARGO // ${codes[variant]}`, 28, 115);
  g.font = '16px monospace';
  g.fillText(`22G1   MAX 30 480 KG   /   ${String(1400 + variant * 731)}`, 28, 148);
  g.strokeStyle = 'rgba(232,228,207,0.72)'; g.lineWidth = 4;
  g.strokeRect(396, 22, 82, 82);
  g.beginPath(); g.moveTo(437, 33); g.lineTo(466, 88); g.lineTo(408, 88); g.closePath(); g.stroke();
  g.fillStyle = 'rgba(232,228,207,0.76)'; g.fillRect(433, 51, 8, 20); g.fillRect(433, 77, 8, 7);
  // 油漆自身也被磨掉，避免像一张干净的 UI 贴纸浮在墙上。
  let seed = 1907 + variant * 811;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 210; i++) {
    g.fillStyle = `rgba(0,0,0,${0.3 + rnd() * 0.7})`;
    g.fillRect(rnd() * 500, 18 + rnd() * 138, 0.5 + rnd() * 5, 0.5 + rnd() * 2.2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const mat = new THREE.MeshStandardMaterial({
    map: tex, transparent: true, depthWrite: false,
    roughness: 0.78, metalness: 0.02, envMapIntensity: 0.2,
    polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -6,
  });
  _labelMaterials[variant] = mat;
  return mat;
}

function addCargoLabel(world, x, z, baseY, w, d, h, alongX) {
  // Minimap.captureMap 会用轻量代理复用地图生成器；那里只收集碰撞盒，没有 3D root。
  if (!world.root || !world.meshes) return;
  const signature = Math.abs(Math.round(x * 7 + z * 11 + baseY * 5));
  if (signature % 4 === 0 || Math.min(w, d) < 1.8 || Math.max(w, d) < 2.2) return;
  if (!_labelGeometry) _labelGeometry = new THREE.PlaneGeometry(1.7, 0.64);
  const mesh = new THREE.Mesh(_labelGeometry, cargoLabelMaterial(signature % 4));
  const side = alongX
    ? (Math.abs(z) > 8 ? -Math.sign(z) : (signature % 2 ? 1 : -1))
    : (Math.abs(x) > 8 ? -Math.sign(x) : (signature % 2 ? 1 : -1));
  if (alongX) {
    mesh.position.set(x, baseY + h * 0.54, z + side * (d / 2 + 0.034));
    mesh.rotation.y = side > 0 ? 0 : Math.PI;
  } else {
    mesh.position.set(x + side * (w / 2 + 0.034), baseY + h * 0.54, z);
    mesh.rotation.y = side > 0 ? Math.PI / 2 : -Math.PI / 2;
  }
  mesh.receiveShadow = true; mesh.castShadow = false; mesh.renderOrder = 1;
  mesh.matrixAutoUpdate = false; mesh.updateMatrix();
  world.root.add(mesh); world.meshes.push(mesh);
}

/** 木箱：程序化木纹（横板 + 板缝 + 木刺），所有木箱共用一个材质 */
let _crateMat = null;
function crateMaterial() {
  if (_crateMat) return _crateMat;
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const g = c.getContext('2d');
  g.scale(4, 4);
  g.fillStyle = '#a2763f';
  g.fillRect(0, 0, 64, 64);
  // 4 块横板 + 板缝
  for (let i = 0; i < 4; i++) {
    g.fillStyle = i % 2 ? '#9c7039' : '#a97d45';
    g.fillRect(0, i * 16, 64, 15);
    g.fillStyle = '#6f4e26';
    g.fillRect(0, i * 16 + 15, 64, 1.5);
  }
  // 木纹毛刺（固定伪随机，保证每次加载纹理一致）
  let seed = 7;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  g.strokeStyle = 'rgba(90,60,26,0.32)';
  g.lineWidth = 1;
  for (let i = 0; i < 46; i++) {
    const y = rnd() * 64;
    const x = rnd() * 56;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + 4 + rnd() * 12, y + (rnd() - 0.5) * 1.4);
    g.stroke();
  }
  // 四边包角铁皮
  g.strokeStyle = '#5d4320';
  g.lineWidth = 4;
  g.strokeRect(2, 2, 60, 60);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const woodTex = surfaceTextures('wood');
  _crateMat = new THREE.MeshStandardMaterial({
    map: tex,
    normalMap: woodTex.normalMap,
    normalScale: new THREE.Vector2(0.65, 0.65),
    roughnessMap: woodTex.roughnessMap,
    roughness: 0.72, metalness: 0.04, envMapIntensity: 0.48,
  });
  applyWorldShader(_crateMat, 'wood');
  return _crateMat;
}

/** 素色材质（顶面 / 门框 / 加强筋 / 掩体）—— 接入法线微表面与世界空间着色，彻底消除塑料感 */
function flatMaterial(hex, layer = OFFSET_FACE) {
  const key = `flat|${hex}|${layer}`;
  const hit = _matCache.get(key);
  if (hit) return hit;
  const micro = surfaceTextures('metal');
  const mat = new THREE.MeshStandardMaterial({
    color: hex,
    map: micro.map,
    normalMap: micro.normalMap,
    normalScale: new THREE.Vector2(0.16, 0.16),
    roughnessMap: micro.roughnessMap,
    roughness: 0.48, metalness: 0.42, envMapIntensity: 0.92,
    flatShading: false,
    polygonOffset: true, polygonOffsetFactor: layer, polygonOffsetUnits: layer,
  });
  applyWorldShader(mat, 'concrete');
  _matCache.set(key, mat);
  return mat;
}

/* ============================== 港口钠灯：灯头 → 体积光锥 → 投影聚光灯 ============================== */

let _floodConeMat = null;
function floodConeMaterial() {
  if (_floodConeMat) return _floodConeMat;
  _floodConeMat = new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(0xffb46e) }, uOpacity: { value: 0.13 } },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      varying vec3 vN;
      varying vec3 vV;
      varying float vDist;
      void main() {
        vUv = uv;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mv.xyz);
        vDist = -mv.z;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */`
      precision mediump float;
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vN;
      varying vec3 vV;
      varying float vDist;
      void main() {
        float t = 1.0 - vUv.y;                       // 0 = 灯头，1 = 地面
        float core = pow(abs(dot(normalize(vN), normalize(vV))), 2.2);
        float along = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.55, 1.0, t)) * (1.0 - t * 0.55);
        float nearFade = smoothstep(1.5, 9.0, vDist); // 相机进入光柱时不再糊满整屏
        float a = core * along * nearFade * uOpacity;
        if (a < 0.002) discard;
        gl_FragColor = vec4(uColor, a);
      }
    `,
    transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false, side: THREE.DoubleSide, fog: false,
  });
  return _floodConeMat;
}

function addPortFloodlight(world, px, pz) {
  if (!world.root || !world.meshes) return; // Minimap 代理只收集碰撞体
  const head = new THREE.Vector3(px, 13.15, pz);
  const target = new THREE.Vector3(px * 0.42, 0, pz * 0.42);
  const dir = target.clone().sub(head);
  const len = dir.length();
  dir.normalize();
  const radius = 5.2;

  const geo = new THREE.CylinderGeometry(0.42, radius, len, 36, 1, true);
  geo.translate(0, -len / 2, 0);
  const cone = new THREE.Mesh(geo, floodConeMaterial());
  cone.position.copy(head);
  cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir);
  cone.renderOrder = 3;
  cone.frustumCulled = false;
  world.root.add(cone);
  world.meshes.push(cone);

  const spot = new THREE.SpotLight(0xffb36a, 1150, 60, Math.atan(radius / len) * 1.25, 0.6, 2);
  spot.position.copy(head);
  spot.target.position.copy(target);
  spot.castShadow = true;
  spot.shadow.mapSize.set(1024, 1024);
  spot.shadow.bias = -0.0004;
  spot.shadow.normalBias = 0.035;
  spot.shadow.camera.near = 2;
  spot.shadow.camera.far = 60;
  world.root.add(spot, spot.target);
  world.meshes.push(spot, spot.target);
}

/* ============================== 集装箱生成器 ============================== */

/**
 * 标准集装箱（唯一入口 —— 所有箱体都走这里，保证比例/材质/碰撞一致）
 *
 * @param {World}  world
 * @param {object} o
 *   x, z        中心绝对坐标
 *   axis        'x' = 长边沿东西 | 'z' = 长边沿南北
 *   len/wide/h  默认 6.0 / 2.4 / 2.6
 *   color       SHIPMENT_COLORS 的键或十六进制
 *   baseY       底面高度（叠层用）
 *   doors       世界方向开口数组，如 ['n','s']；空数组 = 完全封死
 *   roofDoors   仅二层箱体用：顶部通道的开口
 *   plain       true = 不贴波纹（白箱用，表面更平整）
 */
export function container(world, o) {
  const {
    x, z, axis = 'x', len = CW, wide = CD, h = CH, baseY = 0,
    color = SHIPMENT_COLORS.bluegrey, ribs = true, plain = false,
  } = o;
  const doors = o.roofDoors || o.doors || [];
  const hex = typeof color === 'string' ? (SHIPMENT_COLORS[color] ?? 0x888888) : color;

  const alongX = axis === 'x';
  const w = alongX ? len : wide;   // X 向尺寸
  const d = alongX ? wide : len;   // Z 向尺寸

  // 材质分层：主面最靠后(FACE)，门楣是中景(TRIM)，装饰线最靠前(DETAIL)
  const sideMat = plain ? flatMaterial(hex, OFFSET_FACE) : ribMaterial(hex, len, h, OFFSET_FACE);
  const trimMat = flatMaterial(hex, OFFSET_TRIM);
  const darkMat = flatMaterial(0x2a2f36, OFFSET_DETAIL);

  // v0.12.42：渲染面内缩量。并排箱中心间距=箱宽，侧面原本完全共面 → 闪烁。
  // 仅让渲染网格每面退 0.02m（相邻两箱之间共 0.04m），碰撞体仍用满尺寸、无缝衔接。
  const INSET = 0.02;
  const faceOpt = (extra = {}) => ({ mat: 'metal', inset: INSET, ...extra });

  const closed = doors.length === 0;

  if (closed) {
    // 整箱一体：一个 mesh（内缩）+ 一个满尺寸 AABB，零缝隙、零空气墙
    world.box(x, baseY, z, w, h, d, hex, { material: sideMat, ...faceOpt() });
  } else {
    // 开门箱：六块板拼，门洞处留空 —— 碰撞由板块自己给出，天然与模型重合
    world.box(x, baseY + h - T, z, w, T, d, hex, { material: trimMat, ...faceOpt() });

    const sideZ = alongX ? d / 2 - T / 2 : 0;
    const sideX = alongX ? 0 : w / 2 - T / 2;
    for (const sgn of [-1, 1]) {
      // 长边也能开门：axis='x' 的箱子认 n/s，axis='z' 的箱子认 e/w
      const sideDir = alongX ? (sgn > 0 ? 's' : 'n') : (sgn > 0 ? 'e' : 'w');
      const sideDoor = doors.includes(sideDir);
      if (alongX) {
        const sz2 = z + sgn * sideZ;
        if (!sideDoor) {
          world.box(x, baseY, sz2, w, h, T, hex, { material: sideMat, ...faceOpt() });
        } else {
          const seg = (w - DOOR_W) / 2;
          for (const s2 of [-1, 1]) {
            world.box(x + s2 * (DOOR_W / 2 + seg / 2), baseY, sz2, seg, h, T, hex,
              { material: sideMat, ...faceOpt() });
          }
          world.box(x, baseY + DOOR_H, sz2, DOOR_W, h - DOOR_H, T, hex,
            { material: trimMat, ...faceOpt() });
        }
      } else {
        const sx2 = x + sgn * sideX;
        if (!sideDoor) {
          world.box(sx2, baseY, z, T, h, d, hex, { material: sideMat, ...faceOpt() });
        } else {
          const seg = (d - DOOR_W) / 2;
          for (const s2 of [-1, 1]) {
            world.box(sx2, baseY, z + s2 * (DOOR_W / 2 + seg / 2), T, h, seg, hex,
              { material: sideMat, ...faceOpt() });
          }
          world.box(sx2, baseY + DOOR_H, z, T, h - DOOR_H, DOOR_W, hex,
            { material: trimMat, ...faceOpt() });
        }
      }
    }

    const ends = alongX ? [['w', -1], ['e', 1]] : [['n', -1], ['s', 1]];
    const span = alongX ? d : w;
    const post = Math.max(0.16, (span - DOOR_W) / 2);

    for (const [dir, sgn] of ends) {
      const isDoor = doors.includes(dir);
      if (alongX) {
        const ex = x + sgn * (w / 2 - T / 2);
        if (!isDoor) {
          world.box(ex, baseY, z, T, h, d, hex, { material: sideMat, ...faceOpt() });
        } else {
          for (const s2 of [-1, 1]) {
            world.box(ex, baseY, z + s2 * (span / 2 - post / 2), T, h, post, hex,
              { material: trimMat, ...faceOpt() });
          }
          world.box(ex, baseY + DOOR_H, z, T, h - DOOR_H, d, hex,
            { material: trimMat, ...faceOpt() });
        }
      } else {
        const ez = z + sgn * (d / 2 - T / 2);
        if (!isDoor) {
          world.box(x, baseY, ez, w, h, T, hex, { material: sideMat, ...faceOpt() });
        } else {
          for (const s2 of [-1, 1]) {
            world.box(x + s2 * (span / 2 - post / 2), baseY, ez, post, h, T, hex,
              { material: trimMat, ...faceOpt() });
          }
          world.box(x, baseY + DOOR_H, ez, w, h - DOOR_H, T, hex,
            { material: trimMat, ...faceOpt() });
        }
      }
    }
  }

  // 横向加强筋（视觉，不产生碰撞）
  // v0.12.42：从箱面外移 0.02→0.05m，用 DETAIL 层材质压在最前，避免与箱面/邻箱共面
  if (ribs) {
    const railOff = h * 0.34;
    const railOut = 0.05;
    for (const sgn of [-1, 1]) {
      if (alongX) {
        for (const zs of [-1, 1]) {
          world.box(x, baseY + h / 2 + sgn * railOff, z + zs * (d / 2 + railOut),
            w - 0.2, 0.09, 0.03, hex,
            { material: darkMat, solid: false, castShadow: false });
        }
      } else {
        for (const xs of [-1, 1]) {
          world.box(x + xs * (w / 2 + railOut), baseY + h / 2 + sgn * railOff, z,
            0.03, 0.09, d - 0.2, hex,
            { material: darkMat, solid: false, castShadow: false });
        }
      }
    }
  }
  /* 结构件：角柱 / 顶沿 / 底梁 / 端面门缝 —— 全部 solid:false，只做视觉。
     没有这几条深色线，白箱在光照下就是一块石膏板，集装箱的"箱"感全靠它。

     v0.12.35 Z-fighting 根治：旧版「顶沿」是一整块 w+0.07×d+0.07 的深色盖板，
     顶面与顶板顶面同在 y=baseY+h —— 两个大面积平面完全共面，显卡逐像素争夺
     深度，屋顶疯狂闪烁（实机截图里的黑白棋盘格就是这么来的）。
     修法：① 顶面只由顶板独占；② 顶沿改成四条「凸起」边框（高出顶板 1.5cm），
     只占边缘一圈、不覆盖中间；③ 角柱同步抬到同一高度；④ 材质 polygonOffset 前置。 */
  const frameMat = flatMaterial(0x23272c, OFFSET_TRIM);
  const cs = 0.2;
  const rimTop = 0.015;             // 边框顶面高出箱体顶板的量（m）
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      world.box(x + sx * (w / 2 - cs / 2), baseY, z + sz * (d / 2 - cs / 2),
        cs, h + rimTop, cs, 0x23272c,
        { material: frameMat, solid: false, castShadow: false });
    }
  }
  // 顶沿：四条凸起边框（中间留空露出顶板），不再是整块盖板
  const rimW = 0.10;                // 边框宽
  const rimH = 0.055;               // 边框厚（底面 h+rimTop-rimH，顶面 h+rimTop）
  const rimY = baseY + h + rimTop - rimH;
  // 南北两条（沿 X）
  world.box(x, rimY, z - d / 2 + rimW / 2, w, rimH, rimW, 0x23272c,
    { material: frameMat, solid: false, castShadow: false });
  world.box(x, rimY, z + d / 2 - rimW / 2, w, rimH, rimW, 0x23272c,
    { material: frameMat, solid: false, castShadow: false });
  // 东西两条（沿 Z）
  world.box(x - w / 2 + rimW / 2, rimY, z, rimW, rimH, d, 0x23272c,
    { material: frameMat, solid: false, castShadow: false });
  world.box(x + w / 2 - rimW / 2, rimY, z, rimW, rimH, d, 0x23272c,
    { material: frameMat, solid: false, castShadow: false });
  // 底梁（朝下，与地面背面剔除，不构成闪烁）
  world.box(x, baseY, z, w + 0.05, 0.13, d + 0.05, 0x2b2f34,
    { material: frameMat, solid: false, castShadow: false });
  // 两端门缝（居中一道竖线 + 把手横杆），远看就是"这箱子有门"
  // 开门箱不画：门洞本来就是空的，挂一条线在洞口反而穿帮
  if (closed) {
    const endSgn = alongX ? [[1, 'x'], [-1, 'x']] : [[1, 'z'], [-1, 'z']];
    for (const [sgn] of endSgn) {
      if (alongX) {
        const ex = x + sgn * (w / 2 + 0.005);
        world.box(ex, baseY + 0.2, z, 0.03, h - 0.4, 0.03, 0x1c1f23,
          { material: frameMat, solid: false, castShadow: false });
        world.box(ex, baseY + h * 0.52, z, 0.04, 0.05, d * 0.55, 0x1c1f23,
          { material: frameMat, solid: false, castShadow: false });
      } else {
        const ez = z + sgn * (d / 2 + 0.005);
        world.box(x, baseY + 0.2, ez, 0.03, h - 0.4, 0.03, 0x1c1f23,
          { material: frameMat, solid: false, castShadow: false });
        world.box(x, baseY + h * 0.52, ez, w * 0.55, 0.05, 0.04, 0x1c1f23,
          { material: frameMat, solid: false, castShadow: false });
      }
    }
  }

  if (closed) addCargoLabel(world, x, z, baseY, w, d, h, alongX);

  return { w, d, h, baseY };
}

/* ============================== 边界围场 ============================== */

/**
 * 边界：四边各 6 段红箱（长边贴边）+ 四个角箱，双层堆到 5.2m。
 * 图上边界就是一整圈红箱、没有任何门洞 —— 这里也保持完全封闭。
 */
export function buildBoundary(world) {
  const { half, halfX = half, halfZ = half, segs, layers } = SHIPMENT_LAYOUT.boundary;
  const innerX = halfX - CD / 2;               // 15.0
  const innerZ = halfZ - CD / 2;               // 13.8
  const segLenX = (innerX * 2) / segs;         // 5.0
  const segLenZ = (innerZ * 2) / segs;         // 4.6
  const palette = ['red', 'redDark', 'rust'];

  for (let layer = 0; layer < layers; layer++) {
    const baseY = layer * (CH + 0.03);
    const shrink = layer === 0 ? 0 : 0.06;
    const h = CH;

    // 南北两条（长边沿 X）
    for (const sz of [-1, 1]) {
      for (let i = 0; i < segs; i++) {
        const x = -innerX + segLenX * (i + 0.5);
        container(world, {
          x, z: sz * (halfZ - shrink), axis: 'x', len: segLenX, h, baseY,
          color: palette[(i + layer + (sz > 0 ? 1 : 0)) % 3],
          ribs: layer === 0 && i % 2 === 0,
        });
      }
    }
    // 东西两条（长边沿 Z）
    for (const sx of [-1, 1]) {
      for (let i = 0; i < segs; i++) {
        const z = -innerZ + segLenZ * (i + 0.5);
        container(world, {
          x: sx * (halfX - shrink), z, axis: 'z', len: segLenZ, h, baseY,
          color: palette[(i + layer + (sx > 0 ? 2 : 1)) % 3],
          ribs: layer === 0 && i % 2 === 1,
        });
      }
    }
    // 角箱（补住两侧墙交汇处的 2.4m 方角）
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        container(world, {
          x: sx * (halfX - shrink), z: sz * (halfZ - shrink), axis: 'x',
          len: CD, h, baseY, color: 'redDark', ribs: false,
        });
      }
    }
  }
}

/* ============================== 四角头皮位 ============================== */

/**
 * 斜向掩体：主体轴对齐 + 阶梯错位小盒沿对角铺开。
 * 绝不使用 rotationY —— 旋转盒的 AABB 会外扩，那就是空气墙。
 */
function cornerCover(world, o) {
  const { x, z, kind } = o;
  /* 1.55m 高（站着露头、蹲下全遮）的低矮掩体。
   * v0.12.38：叉车用户反馈偏小，宽度单独放大到 3.0m（3 身位），垃圾箱仍 2.2m。 */
  const H = 1.55;
  const isDump = kind === 'dumpster';
  const W = isDump ? 2.2 : 3.0;
  const bodyHex = isDump ? 0x2f5a3e : 0xd9a021;   // 垃圾箱绿 / 叉车黄
  const body = flatMaterial(bodyHex);
  const topHex = isDump ? 0x24452f : 0xb8860b;
  const top = flatMaterial(topHex);

  // 主体（实心掩体）
  world.box(x, 0, z, W, H, 1.4, bodyHex, { material: body, mat: 'metal' });
  // 顶盖（视觉，略外挑）
  world.box(x, H, z, W + 0.12, 0.12, 1.52, topHex, { material: top, solid: false, castShadow: false });

  if (isDump) {
    // 垃圾箱：两道竖加强筋 + 掀开一角的上盖（纯视觉）
    for (const ox of [-0.62, 0.62]) {
      world.box(x + ox, 0.78, z + 0.72, 0.1, 1.15, 0.04, 0x24452f,
        { material: top, solid: false, castShadow: false });
    }
    world.box(x - 0.5, H + 0.14, z - 0.28, 0.9, 0.06, 1.0, 0x396a45,
      { material: flatMaterial(0x396a45), solid: false, castShadow: false });
  } else {
    // 叉车：低矮车身 + 配重块 + 短货叉（门架压到 1.55m 以内，只露头）
    // v0.12.38：门架/配重按 W 比例铺开，车身放大后方叉也跟着分开，不会挤成一坨
    const mast = W / 2 - 0.4;
    world.box(x, 0.42, z + 0.72, W * 0.42, 0.45, 0.32, 0x2a2f36,
      { material: flatMaterial(0x2a2f36), solid: false, castShadow: false });
    world.box(x, 0.34, z + 0.86, W * 0.58, 0.1, 0.12, 0x8a949f,
      { material: flatMaterial(0x8a949f), solid: false, castShadow: false });
    for (const ox of [-mast, mast]) {
      world.box(x + ox, 0.95, z - 0.72, 0.12, 1.0, 0.12, 0x6f7a86,
        { material: flatMaterial(0x6f7a86), solid: false, castShadow: false });
    }
  }
}

/**
 * 半身掩体（v0.12.38）：一个身位宽(1.0m)、半身高(1.1m)、紧挨集装箱角，不要太长。
 * 比 cornerCover（只露头 1.55m / 2.2m 宽）矮而窄，用来在田字箱角补一个小断点。
 */
function halfCover(world, o) {
  const { x, z } = o;
  const H = 1.1;
  const W = 1.0;
  const D = 1.0;
  const bodyHex = 0x59636e;
  const topHex = 0x6f7a86;
  // 主体（实心掩体，蹲下全遮、站着露半身）
  world.box(x, 0, z, W, H, D, bodyHex,
    { material: flatMaterial(bodyHex), mat: 'metal' });
  // 顶盖（视觉，略外挑）
  world.box(x, H, z, W + 0.1, 0.09, D + 0.1, topHex,
    { material: flatMaterial(topHex), solid: false, castShadow: false });
}

/* ============================== 场外装饰 ============================== */

/** 墙外的东西玩家碰不到，只负责让画面边界像"货场"而不是一块空地 */
function outsideDecor(world) {
  const wood = flatMaterial(0xa9793f);
  const woodDark = flatMaterial(0x8f6431);
  const steel = flatMaterial(0x6f7a86);

  // 南墙外：托盘 + 木箱堆 + 白桶（对应图下方那堆黄木箱和叉车）
  for (const [bx, bz, s] of [[-6.2, 21.6, 1.4], [-4.6, 22.9, 1.2], [-7.6, 23.2, 1.05]]) {
    world.box(bx, 0, bz, s, s, s, 0xa9793f, { material: wood, mat: 'wood', solid: false });
  }
  world.box(-5.4, 0, 21.2, 2.6, 0.14, 1.2, 0x8f6431, { material: woodDark, solid: false });
  for (const [px, pz] of [[7.4, 21.8], [8.6, 22.6]]) {
    world.cylinder(px, 0, pz, 0.38, 0.38, 0.95, 0xcfc9bb, 10);
  }

  // 西墙外：检修塔架（画面左侧那个钢架）
  const tx = -21.6;
  for (const [dx, dz] of [[-1.4, -1.4], [1.4, -1.4], [-1.4, 1.4], [1.4, 1.4]]) {
    world.box(tx + dx, 0, 2.0 + dz, 0.22, 8.2, 0.22, 0x6f7a86,
      { material: steel, solid: false, castShadow: false });
  }
  for (const y of [3.0, 6.0, 8.1]) {
    world.box(tx, y, 2.0, 3.2, 0.16, 0.16, 0x6f7a86, { material: steel, solid: false });
    world.box(tx, y, 2.0, 0.16, 0.16, 3.2, 0x6f7a86, { material: steel, solid: false });
  }

  // 东墙外：双层货架
  const rx = 21.4;
  for (const y of [0.9, 2.0]) {
    world.box(rx, y, -2.0, 1.0, 0.14, 10.0, 0x7a7f86, { material: steel, solid: false });
  }
  for (const z of [-6.6, -1.8, 3.0]) {
    world.box(rx, 0, z, 0.9, 2.1, 0.16, 0x6f7a86, { material: steel, solid: false });
  }
}

/* ============================== 主构建入口 ============================== */

export function buildShipment(world, theme) {
  const L = SHIPMENT_LAYOUT;

  // 阴天货场氛围：雾拉近、天空压灰，箱体不至于被天光洗白
  if (world.scene) {
    if (world.scene.fog) {
      world.scene.fog.near = 14;
      world.scene.fog.far = 58;
      world.scene.fog.color.setHex(0x8c959b);
    }
    if (world.scene.background?.setHex) world.scene.background.setHex(0x96a0a6);
    if (world.sun) world.sun.intensity *= 0.95;
  }

  // 训练场靶位随地图走（默认 SPOTS 是核弹小镇的坐标，在这张图上会嵌进箱体）
  if (world.mapDef) world.mapDef.targets = L.targets;

  /* ---------- 1. 边界集装箱围场 ---------- */
  buildBoundary(world);

  /* ---------- 2. 中心田字区（6 个色块：4 个一楼 + 右上蓝一楼 + 左下蓝二楼） ---------- */
  for (const c of L.center) {
    container(world, {
      x: c.x, z: c.z, axis: 'x', color: c.color, doors: c.doors, baseY: c.baseY || 0,
      ribs: c.baseY ? true : undefined,
    });
  }

  /* ---------- 3. 北侧黄封死 + 蓝贯通 / 南侧黄封死 + 蓝贯通(+二楼封死×2) ---------- */
  for (const b of L.north) {
    container(world, { x: b.x, z: b.z, axis: 'x', color: b.color, doors: b.doors, baseY: b.baseY || 0 });
  }
  for (const b of L.south) {
    // v0.12.42：南侧二楼叠箱必须透传 baseY，否则会掉到地上
    container(world, { x: b.x, z: b.z, axis: 'x', color: b.color, doors: b.doors, baseY: b.baseY || 0 });
  }

  /* ---------- 4. 东西竖箱（西黄贯通 / 东蓝死胡同） ---------- */
  for (const e of L.sides) {
    container(world, {
      x: e.x, z: e.z, axis: 'z', color: e.color, doors: e.doors,
    });
  }

  /* ---------- 5. 红色垃圾箱（只露头 1.55m / 3 身位宽 2.2m） ---------- */
  for (const o of L.dumpsters) cornerCover(world, { ...o, kind: 'dumpster' });

  /* ---------- 6. 绿色叉车（只露头 / 3.0m=3 身位宽） ---------- */
  for (const o of L.forklifts) cornerCover(world, { ...o, kind: 'forklift' });

  /* ---------- 6b. 半身掩体 ×3（左上/右上/右下黄箱角，一个身位宽、紧挨箱角） ---------- */
  for (const o of L.halfCovers) halfCover(world, o);

  /* ---------- 7. 上二楼踏板（集装箱材质矮箱，保证左下二楼蓝箱可达） ---------- */
  // v0.12.42：二楼蓝箱挪到 x=-4.5,z=4.4，踏板跟随到 z=4.4（箱西缘 -7.5 外侧）。
  // v0.12.44 Bugfix：踏板从 (-7.0, 4.4)（原穿入 bl_s 达 1.15m）移至 bl_s 西缘 -7.15 外侧空地 (-7.85, 4.75)，零穿模且可跳上二楼蓝箱
  const stepMat = flatMaterial(SHIPMENT_COLORS.steel);
  world.box(-7.85, 0, 4.75, 1.3, 1.3, 1.3, SHIPMENT_COLORS.steel,
    { mat: 'metal', material: stepMat });

  /* ---------- 8. COD 装卸货场（Shipment）标志性港口工业氛围（场外装饰，零空气墙、零穿模） ---------- */
  const poleMat = flatMaterial(0x3a424c);
  // 灯头为 HDR 自发光（>1.0），触发 Bloom 与变形光晕；光锥与聚光灯都从这里射出
  const lampMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffc68a).multiplyScalar(3.4) });
  for (const [px, pz] of [[-17.2, -16.0], [17.2, -16.0], [-17.2, 16.0], [17.2, 16.0]]) {
    world.box(px, 0, pz, 0.34, 13.5, 0.34, 0x3a424c, { material: poleMat, solid: false, castShadow: false });
    world.box(px, 13.5, pz, 2.2, 0.35, 0.65, 0x262c34, { material: poleMat, solid: false, castShadow: false });
    world.box(px, 13.3, pz, 1.9, 0.22, 0.72, 0xffc68a, { material: lampMat, solid: false, castShadow: false });
    addPortFloodlight(world, px, pz);
  }
  const craneMat = flatMaterial(0x9a3412);
  world.box(-14.5, 0, -22.5, 1.1, 18.0, 1.1, 0x9a3412, { material: craneMat, solid: false, castShadow: false });
  world.box( 14.5, 0, -22.5, 1.1, 18.0, 1.1, 0x9a3412, { material: craneMat, solid: false, castShadow: false });
  world.box(0, 16.8, -22.5, 34.0, 1.3, 1.4, 0x9a3412, { material: craneMat, solid: false, castShadow: false });
  const laneMat = flatMaterial(0xd8c96b, OFFSET_DETAIL);
  world.box(0, 0.006, 0, 0.14, 0.01, 15.0, 0xd8c96b, { material: laneMat, solid: false, castShadow: false });
  world.box(0, 0.006, 0, 17.0, 0.01, 0.14, 0xd8c96b, { material: laneMat, solid: false, castShadow: false });
}
