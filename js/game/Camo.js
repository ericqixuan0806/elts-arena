/**
 * Camo —— 程序化枪械贴膜（零图片资源）
 * ------------------------------------------------------------------
 * 为什么要贴膜：
 *   20 把枪共用一套低模几何（步枪 / 狙击 / 机枪 / 霰弹 / 手枪各一份），
 *   只靠 5 个纯色材质区分，同类枪在游戏里几乎是同一把。贴膜给每把枪
 *   一张独立的花纹，M4A1 是数码、HK-416 是六边形、VK-47 是木纹。
 *
 * 为什么不用图片：
 *   和音效、枪模一样，纹理也在运行时用 Canvas 画出来：不新增请求、
 *   不占仓库体积，离线 / 加主屏幕都能用；换花纹只改一行 pattern 名。
 *
 * 画的是灰度图：
 *   纹理只提供明暗（0.55~1.0），真正的颜色由材质的 color 决定。
 *   这样同一张「六边形」既能给蓝灰的 HK-416，也能给沙色的 SCAR-H，
 *   而且不会把机匣的金属感涂成塑料。
 *
 * 缓存：
 *   按 pattern + seed 缓存 CanvasTexture，20 把枪最多 20 张 128² 纹理，
 *   换枪 / 开关枪匠不会重复生成。
 */
import * as THREE from 'three';

const SIZE = 256;
const CACHE = new Map();

/** 固定种子的伪随机：同一把枪每次生成的贴膜完全一致 */
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 灰度刻意压在 0.66~0.95：贴膜是"涂装"，不是黑白迷彩。
// 再深就会把机匣的金属感盖掉，看起来像包了一层布。
const LIGHT = '#f2f2f2';
const G1 = '#dedede';
const G2 = '#cccccc';
const G3 = '#b0b0b0';
const G4 = '#949494';

/** 不规则色块：木纹的结疤、迷彩的斑块都用它 */
function blob(ctx, x, y, r, rnd, points = 8) {
  ctx.beginPath();
  for (let i = 0; i < points; i++) {
    const ang = (i / points) * Math.PI * 2;
    const rr = r * (0.62 + rnd() * 0.62);
    const px = x + Math.cos(ang) * rr;
    const py = y + Math.sin(ang) * rr * (0.55 + rnd() * 0.5);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

/* ============================== 花纹 ============================== */

const PAINTERS = {
  /** 木纹：横向波浪年轮 + 结疤，给 VK-47 / Kar98k 的木质护木与枪托 */
  wood(ctx, rnd) {
    ctx.fillStyle = LIGHT;
    ctx.fillRect(0, 0, SIZE, SIZE);
    for (let y = -4; y < SIZE + 4; y += 3 + rnd() * 5) {
      const amp = 1.5 + rnd() * 4.5;
      const phase = rnd() * Math.PI * 2;
      const freq = 0.8 + rnd() * 1.4;
      ctx.strokeStyle = `rgba(70,70,70,${0.10 + rnd() * 0.20})`;
      ctx.lineWidth = 0.7 + rnd() * 2.4;
      ctx.beginPath();
      for (let x = 0; x <= SIZE; x += 6) {
        const yy = y + Math.sin((x / SIZE) * Math.PI * 2 * freq + phase) * amp;
        if (x === 0) ctx.moveTo(x, yy);
        else ctx.lineTo(x, yy);
      }
      ctx.stroke();
    }
    // 结疤：几圈同心椭圆，木纹绕过去的感觉
    for (let i = 0; i < 3; i++) {
      const cx = 18 + rnd() * (SIZE - 36);
      const cy = 18 + rnd() * (SIZE - 36);
      for (let k = 3; k >= 1; k--) {
        ctx.strokeStyle = `rgba(60,60,60,${0.1 + k * 0.05})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(cx, cy, k * (3 + rnd() * 2), k * 1.8, 0.3, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  },

  /** 数码迷彩：8px 方块聚成小簇，给 M4A1 / M249 */
  digital(ctx, rnd) {
    ctx.fillStyle = '#ececec';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const levels = [G1, G2, G3, G4];
    const cell = 8;
    for (let i = 0; i < 210; i++) {
      const gx = Math.floor((rnd() * SIZE) / cell) * cell;
      const gy = Math.floor((rnd() * SIZE) / cell) * cell;
      const w = cell * (1 + Math.floor(rnd() * 2));
      const h = cell * (1 + Math.floor(rnd() * 2));
      ctx.fillStyle = levels[Math.floor(rnd() * levels.length)];
      ctx.fillRect(gx, gy, w, h);
    }
  },

  /** 磨损金属：大面积淡斑 + 细划痕，给 AK-74 / 老枪 */
  worn(ctx, rnd) {
    ctx.fillStyle = '#e9e9e9';
    ctx.fillRect(0, 0, SIZE, SIZE);
    for (let i = 0; i < 14; i++) {
      ctx.fillStyle = `rgba(110,110,110,${0.04 + rnd() * 0.06})`;
      blob(ctx, rnd() * SIZE, rnd() * SIZE, 12 + rnd() * 26, rnd, 7);
    }
    for (let i = 0; i < 120; i++) {
      const x = rnd() * SIZE;
      const y = rnd() * SIZE;
      const len = 3 + rnd() * 26;
      const ang = rnd() * Math.PI * 2;
      ctx.strokeStyle = `rgba(${90 + rnd() * 70 | 0},${90 + rnd() * 70 | 0},${90 + rnd() * 70 | 0},${0.12 + rnd() * 0.22})`;
      ctx.lineWidth = 0.6 + rnd() * 1.4;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      ctx.stroke();
    }
  },

  /** 丛林迷彩：重叠色块，给 SCAR-H / AWP */
  camo(ctx, rnd) {
    ctx.fillStyle = G1;
    ctx.fillRect(0, 0, SIZE, SIZE);
    const levels = ['#e8e8e8', G2, G3, G4];
    for (let i = 0; i < 54; i++) {
      ctx.fillStyle = levels[Math.floor(rnd() * levels.length)];
      blob(ctx, rnd() * SIZE, rnd() * SIZE, 7 + rnd() * 18, rnd, 7 + Math.floor(rnd() * 4));
    }
  },

  /** 碎片迷彩：锐角多边形，给 Type-95 */
  splinter(ctx, rnd) {
    ctx.fillStyle = '#e6e6e6';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const levels = [G1, G2, G3, G4];
    for (let i = 0; i < 70; i++) {
      const x = rnd() * SIZE;
      const y = rnd() * SIZE;
      const w = 8 + rnd() * 26;
      const h = 5 + rnd() * 18;
      ctx.fillStyle = levels[Math.floor(rnd() * levels.length)];
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + w, y + rnd() * 6);
      ctx.lineTo(x + w * (0.5 + rnd() * 0.5), y + h);
      ctx.closePath();
      ctx.fill();
    }
  },

  /** 六边形蜂窝：给 HK-416 */
  hex(ctx, rnd) {
    ctx.fillStyle = '#eaeaea';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const r = 15;
    const w = Math.sqrt(3) * r;
    const levels = [G3, G4];
    for (let row = -1; row * 1.5 * r < SIZE + r * 2; row++) {
      for (let col = -1; col * w < SIZE + w; col++) {
        const cx = col * w + (row % 2 ? w / 2 : 0);
        const cy = row * 1.5 * r;
        ctx.beginPath();
        for (let i = 0; i < 6; i++) {
          const ang = (Math.PI / 3) * i + Math.PI / 6;
          const px = cx + Math.cos(ang) * r;
          const py = cy + Math.sin(ang) * r;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        if (rnd() < 0.2) {
          ctx.fillStyle = levels[Math.floor(rnd() * levels.length)];
          ctx.fill();
        }
        ctx.strokeStyle = 'rgba(105,105,105,0.34)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }
  },

  /** 碳纤维：45° 斜纹，给 MP5 / USP-S / XM1014 */
  carbon(ctx, rnd) {
    ctx.fillStyle = '#dedede';
    ctx.fillRect(0, 0, SIZE, SIZE);
    ctx.lineWidth = 2;
    for (let i = -SIZE; i < SIZE * 2; i += 4) {
      ctx.strokeStyle = (i / 4) % 2 === 0 ? '#d0d0d0' : '#f0f0f0';
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i - SIZE, SIZE);
      ctx.stroke();
    }
    // 交错的深色纤维束，避免看起来只是斜条纹
    for (let i = 0; i < 40; i++) {
      ctx.strokeStyle = `rgba(90,90,90,${0.06 + rnd() * 0.08})`;
      ctx.lineWidth = 1;
      const x = rnd() * SIZE;
      const y = rnd() * SIZE;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + 10, y + 10);
      ctx.stroke();
    }
  },

  /** 老虎纹：斜向波浪粗条，给 Uzi 的橙色涂装 */
  tiger(ctx, rnd) {
    ctx.fillStyle = '#e8e8e8';
    ctx.fillRect(0, 0, SIZE, SIZE);
    for (let i = -SIZE; i < SIZE * 2; i += 11 + rnd() * 6) {
      const amp = 4 + rnd() * 6;
      const phase = rnd() * Math.PI * 2;
      ctx.strokeStyle = `rgba(${70 + rnd() * 40 | 0},${70 + rnd() * 40 | 0},${70 + rnd() * 40 | 0},${0.35 + rnd() * 0.3})`;
      ctx.lineWidth = 3 + rnd() * 4;
      ctx.beginPath();
      for (let y = 0; y <= SIZE; y += 6) {
        const x = i + Math.sin((y / SIZE) * Math.PI * 2 + phase) * amp;
        if (y === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  },

  /** 颗粒防滑纹：细密沙点，给 Glock / M24 的哑光表面 */
  speckle(ctx, rnd) {
    ctx.fillStyle = '#e2e2e2';
    ctx.fillRect(0, 0, SIZE, SIZE);
    for (let i = 0; i < 2600; i++) {
      const g = 90 + rnd() * 110;
      ctx.fillStyle = `rgba(${g | 0},${g | 0},${g | 0},${0.2 + rnd() * 0.55})`;
      const s = rnd() < 0.82 ? 1 : 2;
      ctx.fillRect(rnd() * SIZE, rnd() * SIZE, s, s);
    }
  },

  /** 拉丝金属：横向细纹，给 Desert Eagle / Uzi */
  brushed(ctx, rnd) {
    ctx.fillStyle = '#e9e9e9';
    ctx.fillRect(0, 0, SIZE, SIZE);
    for (let i = 0; i < 320; i++) {
      const y = rnd() * SIZE;
      const x = rnd() * SIZE;
      const len = 6 + rnd() * 46;
      const g = 90 + rnd() * 120;
      ctx.strokeStyle = `rgba(${g | 0},${g | 0},${g | 0},${0.04 + rnd() * 0.14})`;
      ctx.lineWidth = 0.6 + rnd() * 0.8;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + len, y + (rnd() - 0.5) * 0.8);
      ctx.stroke();
    }
  },

  /** 科技网格：细线 + 小刻度，给 P90 的聚合物外壳 */
  grid(ctx, rnd) {
    ctx.fillStyle = '#e6e6e6';
    ctx.fillRect(0, 0, SIZE, SIZE);
    ctx.strokeStyle = 'rgba(120,120,120,0.35)';
    ctx.lineWidth = 1;
    for (let p = 0; p <= SIZE; p += 16) {
      ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, SIZE); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(SIZE, p); ctx.stroke();
    }
    for (let i = 0; i < 60; i++) {
      const x = Math.floor(rnd() * (SIZE / 16)) * 16;
      const y = Math.floor(rnd() * (SIZE / 16)) * 16;
      ctx.fillStyle = rnd() < 0.5 ? G2 : G4;
      ctx.fillRect(x + 4, y + 4, 8, 8);
    }
  },

  /* ==================== 皮肤专属纹样（v0.12 商城皮肤） ==================== */

  /** 龙鳞纹（黄金龙骨）：交错扇形鳞片 + 鳞缘高光，鎏金感 */
  scales(ctx, rnd) {
    ctx.fillStyle = '#fff8dc';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const r = 11;
    for (let row = 0; row * r * 0.9 < SIZE + r; row++) {
      for (let col = -1; col * r * 1.7 < SIZE + r; col++) {
        const cx = col * r * 1.7 + (row % 2 ? r * 0.85 : 0);
        const cy = row * r * 0.9;
        // 每片鳞：亮度整体抬高，保留明暗错落但不吃掉材质本色
        const g = 232 + Math.floor(rnd() * 23);
        ctx.fillStyle = `rgb(${g},${g},${Math.floor(g * 0.92)})`;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(150,112,30,0.3)';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
    }
    // 龙脊：两道斜向高光带
    ctx.strokeStyle = 'rgba(255,252,230,0.75)';
    ctx.lineWidth = 3;
    for (const off of [0.28, 0.68]) {
      ctx.beginPath();
      ctx.moveTo(0, SIZE * off);
      ctx.lineTo(SIZE, SIZE * (off - 0.18));
      ctx.stroke();
    }
  },

  /** 霓虹纹（赛博霓虹）：亮底 + 高对比电路条 + 接口节点，瓦罗兰特式高饱和配色 */
  neon(ctx, rnd) {
    ctx.fillStyle = '#eef9ff';
    ctx.fillRect(0, 0, SIZE, SIZE);
    // 电路走线：横竖折线，青白亮带 + 浅蓝影错开
    for (let i = 0; i < 22; i++) {
      const horizontal = rnd() < 0.5;
      const p = rnd() * SIZE;
      const len = 30 + rnd() * 70;
      const from = rnd() * SIZE;
      ctx.strokeStyle = `rgba(${140 + rnd() * 80 | 0},${220 + rnd() * 35 | 0},255,0.72)`;
      ctx.lineWidth = 1.6 + rnd() * 2.4;
      ctx.beginPath();
      if (horizontal) { ctx.moveTo(from, p); ctx.lineTo(from + len, p); }
      else { ctx.moveTo(p, from); ctx.lineTo(p, from + len); }
      ctx.stroke();
    }
    // 节点：小方块焊点
    for (let i = 0; i < 26; i++) {
      const g = 200 + rnd() * 55;
      ctx.fillStyle = `rgba(${g},${g},255,0.85)`;
      ctx.fillRect(rnd() * SIZE, rnd() * SIZE, 5, 5);
    }
    // 大面积亮块：机甲分件（保留轮廓但不再压暗整体）
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = 'rgba(120,200,255,0.22)';
      blob(ctx, rnd() * SIZE, rnd() * SIZE, 14 + rnd() * 24, rnd, 6);
    }
  },

  /** 紫金斜纹（暗夜紫金）：亮紫底 + 流光金缎带，高饱和高对比 */
  royal(ctx, rnd) {
    ctx.fillStyle = '#fff0ff';
    ctx.fillRect(0, 0, SIZE, SIZE);
    // 宽缎带：提亮紫色，保留斜纹节奏
    for (let i = -SIZE; i < SIZE * 2; i += 26) {
      ctx.fillStyle = 'rgba(190,130,255,0.38)';
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + 16, 0);
      ctx.lineTo(i + 16 - SIZE, SIZE);
      ctx.lineTo(i - SIZE, SIZE);
      ctx.closePath();
      ctx.fill();
    }
    // 细金线：更亮、对比更强
    for (let i = -SIZE; i < SIZE * 2; i += 26) {
      ctx.strokeStyle = 'rgba(255,224,130,0.85)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(i + 20, 0);
      ctx.lineTo(i + 20 - SIZE, SIZE);
      ctx.stroke();
    }
    // 高对比流光金丝 + 织物微粒
    for (let i = 0; i < 260; i++) {
      const g = 220 + rnd() * 35;
      ctx.fillStyle = `rgba(${g},${g},${g},${0.16 + rnd() * 0.24})`;
      ctx.fillRect(rnd() * SIZE, rnd() * SIZE, 2.0, 2.0);
    }
  },

  /** 混沌序曲（v0.13）：黑曜石机甲分块 + 高饱和紫红能量裂纹 + 金色铆钉节点 */
  chaos(ctx, rnd) {
    ctx.fillStyle = '#d8d0e8';
    ctx.fillRect(0, 0, SIZE, SIZE);
    // 暗色装甲板几何切块
    for (let i = 0; i < 18; i++) {
      const x = rnd() * SIZE, y = rnd() * SIZE;
      const w = 26 + rnd() * 64, h = 18 + rnd() * 44;
      ctx.fillStyle = rnd() < 0.5 ? 'rgba(95,60,135,0.42)' : 'rgba(55,35,85,0.36)';
      ctx.fillRect(x, y, w, h);
    }
    // 高亮混沌能量脉络（撕裂感折线）
    for (let i = 0; i < 14; i++) {
      let x = rnd() * SIZE, y = rnd() * SIZE;
      ctx.strokeStyle = i % 3 === 0 ? 'rgba(255,235,140,0.92)' : 'rgba(255,110,210,0.95)';
      ctx.lineWidth = i % 3 === 0 ? 1.8 : 2.8;
      ctx.beginPath();
      ctx.moveTo(x, y);
      for (let s = 0; s < 5; s++) {
        x += (rnd() - 0.5) * 62;
        y += (rnd() - 0.5) * 62;
        ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    // 能量核心光点
    for (let i = 0; i < 24; i++) {
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.fillRect(rnd() * SIZE, rnd() * SIZE, 4, 4);
    }
  },
};

/**
 * 取一张贴膜纹理（按 pattern + seed 缓存）。
 * @param {{pattern?: string, seed?: number}} camo
 * @returns {THREE.CanvasTexture}
 */
export function camoTexture(camo = {}) {
  const pattern = PAINTERS[camo.pattern] ? camo.pattern : 'worn';
  const seed = (camo.seed ?? 1) | 0;
  const key = `${pattern}:${seed}`;
  const hit = CACHE.get(key);
  if (hit) return hit;

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d');
  PAINTERS[pattern](ctx, mulberry32(seed));

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  CACHE.set(key, tex);
  return tex;
}

/** 贴膜中文名：枪匠标题与大厅卡片用同一份，避免两处各写一套 */
export const CAMO_NAME = {
  wood: '胡桃木纹',
  digital: '数码迷彩',
  worn: '战损钢纹',
  camo: '丛林迷彩',
  splinter: '碎片迷彩',
  hex: '蜂巢格',
  carbon: '碳纤维',
  tiger: '虎纹',
  speckle: '颗粒防滑',
  brushed: '拉丝金属',
  grid: '科技网格',
  scales: '龙鳞纹',
  neon: '霓虹电路',
  royal: '紫金斜纹',
  chaos: '混沌脉络',
};

const THUMB_CACHE = new Map();

/**
 * 贴膜缩略图（dataURL）：大厅卡片 / 枪匠列表的小色块用。
 * 从 128² 画布缩到 32² JPEG，一张约 1~2KB，17 把枪一起渲染也不拖慢面板。
 */
export function camoChipStyle(camo, color) {
  if (!camo) return '';
  const hex = `#${(Number(color) >>> 0).toString(16).padStart(6, '0')}`;
  return `background-image:url(${camoPreviewURL(camo)});background-color:${hex};`;
}

export function camoPreviewURL(camo = {}) {
  const pattern = PAINTERS[camo.pattern] ? camo.pattern : 'worn';
  const seed = (camo.seed ?? 1) | 0;
  const key = `${pattern}:${seed}`;
  const hit = THUMB_CACHE.get(key);
  if (hit) return hit;

  const src = camoTexture(camo).image;
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const ctx = c.getContext('2d');
  ctx.drawImage(src, 0, 0, 32, 32);
  const url = c.toDataURL('image/jpeg', 0.72);
  THUMB_CACHE.set(key, url);
  return url;
}
