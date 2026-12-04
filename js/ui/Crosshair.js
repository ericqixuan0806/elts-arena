/**
 * Crosshair —— 准星组件（Canvas 绘制，独立于游戏逻辑）
 * ------------------------------------------------------------------
 * Stage 1 只用了默认的白色十字，但配置对象已经按「使命召唤手游」的
 * 自定义维度拆好：形态 / 颜色 / 长度 / 粗细 / 间隙 / 透明度 / 中心点 /
 * 动态扩散 / 命中反馈颜色。Stage 4 的准星设置界面只需要：
 *
 *     crosshair.setConfig({ shape: 'circle', color: '#00ff9d', thickness: 3 })
 *
 * 不需要改动绘制代码 —— 所有参数都在 render() 里读取。
 */

export const DEFAULT_CROSSHAIR = {
  shape: 'cross',        // 'cross' | 'dot' | 'circle' | 'crossdot' | 'holo'
  color: '#e9ffd0',
  opacity: 0.95,
  thickness: 2,
  length: 9,
  gap: 6,
  dot: false,
  dotSize: 2,
  outline: true,         // 描边，保证在亮色场景里可见
  dynamic: true,         // 移动/开火时扩散
  spreadScale: 1,
  hitmarker: {
    color: '#ffffff',
    headColor: '#ff4d5e',
    length: 7,
    thickness: 2,
    duration: 0.18,
  },
};

function mergeConfig(base, patch) {
  const out = { ...base };
  for (const key in patch || {}) {
    if (patch[key] && typeof patch[key] === 'object' && !Array.isArray(patch[key])) {
      out[key] = mergeConfig(base[key] || {}, patch[key]);
    } else if (patch[key] !== undefined) {
      out[key] = patch[key];
    }
  }
  return out;
}

export class Crosshair {
  constructor(canvas, config = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.config = mergeConfig(DEFAULT_CROSSHAIR, config);
    this.spread = 0;          // 由武器/移动注入的额外扩散（CSS px）
    this.targetSpread = 0;
    this.hits = [];
    this.visible = true;
    // v0.12.18：开镜隐藏开关（独立于 visible，避免与暂停/死亡的状态切换冲突）
    this.aimHidden = false;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.resize();
  }

  setConfig(patch) {
    this.config = mergeConfig(this.config, patch);
  }

  getConfig() {
    return JSON.parse(JSON.stringify(this.config));
  }

  /** 0 = 完全收束；数值越大准星越开（移动、连射、跳跃） */
  setSpread(px) {
    this.targetSpread = Math.max(0, px) * this.config.spreadScale;
  }

  setVisible(v) {
    this.visible = Boolean(v);
    if (!this.visible) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /** v0.12.18：开镜时彻底隐藏腰射准星（与 visible 互不干扰） */
  setAimHidden(v) {
    const next = Boolean(v);
    if (next === this.aimHidden) return;
    this.aimHidden = next;
    if (this.aimHidden) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /** 命中反馈：'body' 白 / 'head' 红 / 'kill' 红加粗 */
  hit(type = 'body') {
    this.hits.push({
      type,
      life: this.config.hitmarker.duration,
      max: this.config.hitmarker.duration,
    });
    if (this.hits.length > 6) this.hits.shift();
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = window.innerWidth;
    this.height = window.innerHeight;
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
  }

  update(dt) {
    // 扩散平滑
    const k = 1 - Math.exp(-14 * dt);
    this.spread += (this.targetSpread - this.spread) * k;

    for (const h of this.hits) h.life -= dt;
    this.hits = this.hits.filter((h) => h.life > 0);
  }

  render() {
    // v0.12.34：开镜只隐藏「腰射准星」，命中反馈必须照画。
    // 旧版这里直接 return，导致 ADS 下命中 X / 击杀 X 全部被吞掉。
    if (!this.visible) return;
    const ctx = this.ctx;
    const cfg = this.config;
    const w = this.width;
    const h = this.height;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const cx = w / 2;
    const cy = h / 2;
    const spread = this.spread;

    if (!this.aimHidden) {
      ctx.globalAlpha = cfg.opacity;
      ctx.strokeStyle = cfg.color;
      ctx.fillStyle = cfg.color;
      ctx.lineWidth = cfg.thickness;
      ctx.lineCap = 'butt';
    }

    const drawShape = (color, lw) => {
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = lw;

      const gap = cfg.gap + spread;
      const len = cfg.length;

      if (cfg.shape === 'cross' || cfg.shape === 'crossdot') {
        ctx.beginPath();
        // 上
        ctx.moveTo(cx, cy - gap);
        ctx.lineTo(cx, cy - gap - len);
        // 下
        ctx.moveTo(cx, cy + gap);
        ctx.lineTo(cx, cy + gap + len);
        // 左
        ctx.moveTo(cx - gap, cy);
        ctx.lineTo(cx - gap - len, cy);
        // 右
        ctx.moveTo(cx + gap, cy);
        ctx.lineTo(cx + gap + len, cy);
        ctx.stroke();
      }

      if (cfg.shape === 'circle') {
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(2, len + spread * 0.8), 0, Math.PI * 2);
        ctx.stroke();
      }

      // 全息瞄准镜（ADS 专用）：v0.12.35 删掉四向十字长条，只留外围圆圈 + 中心红点
      if (cfg.shape === 'holo') {
        const r = Math.max(12, len * 2.4 + spread * 0.4);
        // 外围圆圈（唯一一圈，参照用，不挡视野）
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
        // 中心红点（全息镜的核心）
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(1.6, cfg.dotSize + 0.6), 0, Math.PI * 2);
        ctx.fill();
      }

      if (cfg.dot || cfg.shape === 'dot' || cfg.shape === 'crossdot') {
        const r = cfg.shape === 'dot' ? Math.max(1.2, cfg.dotSize) : Math.max(0.8, cfg.dotSize);
        ctx.beginPath();
        ctx.arc(cx, cy, r + (cfg.shape === 'dot' ? spread * 0.15 : 0), 0, Math.PI * 2);
        ctx.fill();
      }
    };

    // 描边：先画一层深色，保证雪地/白墙也能看清
    if (!this.aimHidden) {
      if (cfg.outline) {
        ctx.globalAlpha = Math.min(0.55, cfg.opacity * 0.55);
        drawShape('rgba(0,0,0,0.85)', cfg.thickness + 2);
        ctx.globalAlpha = cfg.opacity;
      }
      drawShape(cfg.color, cfg.thickness);
    }

    // 命中反馈：'body' 白 / 'head' 红 / 'kill' 红加粗
    ctx.globalAlpha = 1;
    for (const hitInfo of this.hits) {
      const t = 1 - hitInfo.life / hitInfo.max; // 0 → 1
      const alpha = Math.max(0, 1 - t * 1.15);
      const grow = 4 + t * 9;
      const isHead = hitInfo.type === 'head' || hitInfo.type === 'kill';
      const color = isHead ? cfg.hitmarker.headColor : cfg.hitmarker.color;
      const lw = cfg.hitmarker.thickness + (hitInfo.type === 'kill' ? 1 : 0);

      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.beginPath();
      const d = cfg.hitmarker.length + grow;
      const off = 2.5;
      // 四条 45° 斜线
      for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        ctx.moveTo(cx + sx * off, cy + sy * off);
        ctx.lineTo(cx + sx * d, cy + sy * d);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
}
