/**
 * Minimap —— 左上角战术俯视图（HUD）
 * ------------------------------------------------------------------
 * 数据来自 World.captureMap(mapId)：与实机布局同一套生成器，
 * 因此小地图上的墙体/货柜/木箱就是玩家真正会撞到的碰撞体。
 *
 * 绘制分两层：
 *   1. 底图（墙、掩体、A/B 点、网格）只在 build() 时画一次到离屏 canvas；
 *   2. 每帧只叠玩家箭头 + 视野扇形，按 20fps 节流，几乎不占预算。
 *
 * 坐标约定：世界 -Z = 屏幕上方（北），yaw=0 面朝 -Z，箭头旋转 -yaw。
 */
import { captureMap } from '../game/World.js';

const SIZE = 204;         // 逻辑绘制尺寸（CSS 再缩放）

// v0.12.43：地图只剩核弹小镇(town) / 装卸货场(industrial)，其余主题随地图下线
const THEME_TINT = {
  industrial: [150, 172, 190],
  town: [126, 178, 132],
  desert: [212, 184, 132],
  venice: [148, 198, 224],
};

/**
 * 世界坐标 → 画布坐标。
 * 按蓝图实际尺寸等比缩放：核弹小镇 44×68 这类长条地图会纵向撑满、左右留边，
 * 不会被硬塞进正方形画布拉扁。
 */
function projection(w, h, pad, bp) {
  const bx = bp?.bounds?.x ?? 44;
  const bz = bp?.bounds?.z ?? 44;
  const spanX = bx * 2 + 6;
  const spanZ = bz * 2 + 6;
  const s = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanZ);
  return {
    s,
    bx,
    bz,
    x: (wx) => w / 2 + wx * s,
    y: (wz) => h / 2 + wz * s,
  };
}

/**
 * 画俯视底图（大厅缩略图也复用这个函数）。
 * @param {CanvasRenderingContext2D} ctx 已按 DPR 缩放过的上下文
 * @param {{colliders:Array, markers:Array, theme:string}} bp captureMap 的返回值
 */
export function drawMapBase(ctx, bp, w, h) {
  const pad = Math.max(6, Math.round(Math.min(w, h) * 0.055));
  const p = projection(w, h, pad, bp);
  const tint = THEME_TINT[bp.theme] || THEME_TINT.town;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(7, 13, 18, 0.94)';
  ctx.fillRect(0, 0, w, h);

  // 10m 网格：让玩家能估算距离
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let v = -Math.floor(p.bx / 10) * 10; v <= p.bx; v += 10) {
    ctx.moveTo(p.x(v), p.y(-p.bz));
    ctx.lineTo(p.x(v), p.y(p.bz));
  }
  for (let v = -Math.floor(p.bz / 10) * 10; v <= p.bz; v += 10) {
    ctx.moveTo(p.x(-p.bx), p.y(v));
    ctx.lineTo(p.x(p.bx), p.y(v));
  }
  ctx.stroke();

  // 碰撞体footprint：越高越亮，矮掩体半透明
  for (const c of bp.colliders) {
    const bw = c.max.x - c.min.x;
    const bd = c.max.z - c.min.z;
    if (bw > 90 || bd > 90) continue;           // 地面
    if (bw < 0.18 || bd < 0.18) continue;       // 细到画不出来的装饰柱
    const hgt = c.max.y - c.min.y;
    const px = p.x(c.min.x);
    const py = p.y(c.min.z);
    const pw = Math.max(1, bw * p.s);
    const ph = Math.max(1, bd * p.s);
    if (px > w + 2 || py > h + 2 || px + pw < -2 || py + ph < -2) continue;

    const alpha = hgt >= 4 ? 0.74 : hgt >= 2 ? 0.56 : hgt >= 1 ? 0.4 : 0.28;
    ctx.fillStyle = `rgba(${tint[0]}, ${tint[1]}, ${tint[2]}, ${alpha})`;
    ctx.fillRect(px, py, pw, ph);

    if (hgt >= 2.2) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = 0.6;
      ctx.strokeRect(px + 0.3, py + 0.3, Math.max(1, pw - 0.6), Math.max(1, ph - 0.6));
    }
  }

  // 场地边界（按蓝图实际尺寸）
  ctx.strokeStyle = 'rgba(201, 255, 63, 0.32)';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(p.x(-p.bx), p.y(-p.bz), p.bx * 2 * p.s, p.bz * 2 * p.s);

  // A / B 点
  const s = Math.max(7, Math.min(w, h) * 0.056);
  const font = Math.max(6, Math.round(s * 0.78));
  bp.markers.forEach((m, i) => {
    const cx = p.x(m.x);
    const cy = p.y(m.z);
    const col = `#${(m.color ?? 0xef476f).toString(16).padStart(6, '0')}`;
    ctx.fillStyle = col;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(cx - s / 2, cy - s / 2, s, s);
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(6, 10, 14, 0.92)';
    ctx.font = `700 ${font}px "SF Mono", ui-monospace, Menlo, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String.fromCharCode(65 + i), cx, cy + 0.5);
  });

  // 北向标记（-Z）
  ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
  ctx.font = `700 ${Math.max(7, Math.round(Math.min(w, h) * 0.05))}px "SF Mono", ui-monospace, Menlo, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('N', w / 2, 1);
}

/** 玩家箭头 + 视野扇形（画在底图之上） */
function drawPlayer(ctx, bp, w, h, position, yaw) {
  const pad = Math.max(6, Math.round(Math.min(w, h) * 0.055));
  const p = projection(w, h, pad, bp);
  const cx = Math.max(pad, Math.min(w - pad, p.x(position.x)));
  const cy = Math.max(pad, Math.min(h - pad, p.y(position.z)));

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-yaw);   // yaw=0 朝 -Z = 屏幕上方

  // 视野扇形：55° 半角，向远端淡出
  const reach = Math.min(w, h) * 0.26;
  const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, reach);
  grad.addColorStop(0, 'rgba(201, 255, 63, 0.34)');
  grad.addColorStop(0.55, 'rgba(201, 255, 63, 0.12)');
  grad.addColorStop(1, 'rgba(201, 255, 63, 0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, reach, -Math.PI / 2 - 0.48, -Math.PI / 2 + 0.48);
  ctx.closePath();
  ctx.fill();

  // 箭头：白描边 + 荧光填充，任何地面色上都看得清
  const a = Math.max(4.5, Math.min(w, h) * 0.04);
  ctx.beginPath();
  ctx.moveTo(0, -a * 1.55);
  ctx.lineTo(a * 0.95, a * 1.1);
  ctx.lineTo(0, a * 0.62);
  ctx.lineTo(-a * 0.95, a * 1.1);
  ctx.closePath();
  ctx.fillStyle = '#c9ff3f';
  ctx.fill();
  ctx.lineWidth = Math.max(1, a * 0.22);
  ctx.strokeStyle = 'rgba(5, 9, 12, 0.9)';
  ctx.stroke();

  // 脚下定位环
  ctx.beginPath();
  ctx.arc(0, 0, a * 1.15, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(201, 255, 63, 0.35)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.restore();
}

export class Minimap {
  constructor(canvas = document.querySelector('#minimap-canvas')) {
    this.canvas = canvas;
    this.ctx = canvas?.getContext('2d') || null;
    this.base = document.createElement('canvas');
    this.ctxBase = this.base.getContext('2d');
    this.bp = null;
    this.position = { x: 0, z: 20 };
    this.yaw = 0;
    this._acc = 1;              // 首帧立即绘制
    this._dpr = Math.min(2, window.devicePixelRatio || 1);
    this._nameEl = document.querySelector('#mm-map');
    this._posEl = document.querySelector('#mm-pos');
    this._lastText = '';
    this._hotspot = null;

    if (this.canvas) {
      this.canvas.width = SIZE * this._dpr;
      this.canvas.height = SIZE * this._dpr;
      this.ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    }
    this.base.width = SIZE * this._dpr;
    this.base.height = SIZE * this._dpr;
    this.ctxBase.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
  }

  /** 换图 / 开局时重建底图（同一张图会命中缓存） */
  build(mapId) {
    if (!mapId) return;
    this.bp = getBlueprint(mapId);
    if (this._nameEl) this._nameEl.textContent = this.bp.name;
    drawMapBase(this.ctxBase, this.bp, SIZE, SIZE);
    this._acc = 1;
  }

  /** 每帧调用；内部 20fps 节流 */
  setHotspot(zone) { this._hotspot = zone || null; }

  update(position, yaw, dt = 0.016) {
    if (!this.ctx || !this.bp) return;
    this.position = position;
    this.yaw = yaw;
    this._acc += dt;
    if (this._acc < 0.05) return;
    this._acc = 0;

    this.ctx.clearRect(0, 0, SIZE, SIZE);
    this.ctx.drawImage(this.base, 0, 0, SIZE, SIZE);
    if (this._hotspot && this._hotspot.active) {
      const pad = Math.max(6, Math.round(SIZE * 0.055));
      const p = projection(SIZE, SIZE, pad, this.bp);
      const hx = p.x(this._hotspot.x);
      const hy = p.y(this._hotspot.z);
      const hr = Math.max(7, (this._hotspot.radius || 3.4) * p.s);
      const ctx = this.ctx;
      ctx.save();
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 59, 92, 0.28)';
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = '#ff3b5c';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, hy, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ff3b5c';
      ctx.fill();
      ctx.restore();
    }
    drawPlayer(this.ctx, this.bp, SIZE, SIZE, position, yaw);

    // 坐标读数：只在整数变化时写 DOM
    const txt = `X ${Math.round(position.x)} · Z ${Math.round(position.z)}`;
    if (txt !== this._lastText && this._posEl) {
      this._posEl.textContent = txt;
      this._lastText = txt;
    }
  }
}

/* ------------------------------ 蓝图缓存 ------------------------------ */

const BP_CACHE = new Map();

/** captureMap 只跑布局、不建 Three 对象；同一张图整局只算一次 */
export function getBlueprint(mapId) {
  if (!BP_CACHE.has(mapId)) BP_CACHE.set(mapId, captureMap(mapId));
  return BP_CACHE.get(mapId);
}

export function paintMapThumb(canvas, bp, px = 112) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = px * dpr;
  canvas.height = px * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawMapBase(ctx, bp, px, px);
}
