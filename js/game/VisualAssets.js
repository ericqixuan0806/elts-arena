/**
 * VisualAssets — 程序化微表面与环境反射
 * 所有纹理由固定随机种子生成：无需下载素材，且每次启动画面完全一致。
 */
import * as THREE from 'three';

const _surfaceCache = new Map();
const _environmentCache = new Map();

function randomFactory(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function canvasOf(size, fill = 0) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = `rgb(${fill},${fill},${fill})`;
  ctx.fillRect(0, 0, size, size);
  return { canvas, ctx };
}

function toTexture(canvas, color = false) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  tex.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function noiseField(ctx, heightCtx, roughCtx, size, rnd, base, amplitude, roughBase) {
  const image = ctx.createImageData(size, size);
  const height = heightCtx.createImageData(size, size);
  const rough = roughCtx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const broad = Math.sin(x * 0.063) * 0.8 + Math.sin(y * 0.047) * 0.7;
      const n = (rnd() - 0.5) * amplitude + broad;
      const v = Math.max(0, Math.min(255, Math.round(base + n)));
      const h = Math.max(0, Math.min(255, Math.round(128 + n * 1.8)));
      const r = Math.max(0, Math.min(255, Math.round(roughBase + (rnd() - 0.5) * 34)));
      image.data[i] = image.data[i + 1] = image.data[i + 2] = v;
      height.data[i] = height.data[i + 1] = height.data[i + 2] = h;
      rough.data[i] = rough.data[i + 1] = rough.data[i + 2] = r;
      image.data[i + 3] = height.data[i + 3] = rough.data[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  heightCtx.putImageData(height, 0, 0);
  roughCtx.putImageData(rough, 0, 0);
}

/** 返回可平铺的颜色 / 高度 / 粗糙度纹理。颜色图以中性灰承载细节，保留地图原配色。 */
export function surfaceTextures(kind = 'concrete') {
  if (_surfaceCache.has(kind)) return _surfaceCache.get(kind);
  const size = 256;
  const color = canvasOf(size, 220);
  const height = canvasOf(size, 128);
  const rough = canvasOf(size, 210);
  const rnd = randomFactory({ concrete: 7411, metal: 9817, wood: 5179, ground: 13337 }[kind] || 3319);
  const base = kind === 'metal' ? 224 : kind === 'wood' ? 218 : 222;
  const amp = kind === 'ground' ? 48 : kind === 'concrete' ? 34 : kind === 'wood' ? 20 : 14;
  noiseField(color.ctx, height.ctx, rough.ctx, size, rnd, base, amp, kind === 'metal' ? 150 : 218);

  const g = color.ctx;
  const hg = height.ctx;
  if (kind === 'concrete' || kind === 'ground') {
    // 水渍、骨料与细小气孔：低频污迹和高频颗粒同时存在，近看不再是一张平面。
    for (let i = 0; i < (kind === 'ground' ? 1500 : 720); i++) {
      const x = rnd() * size, y = rnd() * size;
      const r = 0.25 + rnd() * (kind === 'ground' ? 1.9 : 1.1);
      const shade = 70 + Math.floor(rnd() * 105);
      g.fillStyle = `rgba(${shade},${shade},${shade},${0.08 + rnd() * 0.22})`;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      hg.fillStyle = `rgba(50,50,50,${0.12 + rnd() * 0.25})`;
      hg.fillRect(x, y, Math.max(1, r), Math.max(1, r));
    }
    for (let i = 0; i < 13; i++) {
      const x = rnd() * size, y = rnd() * size;
      const radius = 12 + rnd() * 38;
      const grad = g.createRadialGradient(x, y, 0, x, y, radius);
      grad.addColorStop(0, 'rgba(45,48,46,0.13)');
      grad.addColorStop(1, 'rgba(45,48,46,0)');
      g.fillStyle = grad; g.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
    // 短而不规则的裂缝，避免夸张的“蜘蛛网墙面”。
    g.strokeStyle = 'rgba(48,46,43,0.22)';
    hg.strokeStyle = 'rgba(30,30,30,0.5)';
    g.lineWidth = hg.lineWidth = 0.7;
    for (let i = 0; i < 9; i++) {
      let x = rnd() * size, y = rnd() * size;
      g.beginPath(); hg.beginPath(); g.moveTo(x, y); hg.moveTo(x, y);
      for (let j = 0; j < 4; j++) {
        x += (rnd() - 0.5) * 16; y += 4 + rnd() * 12;
        g.lineTo(x, y); hg.lineTo(x, y);
      }
      g.stroke(); hg.stroke();
    }
  } else if (kind === 'metal') {
    // 加工拉丝 + 使用划痕 + 少量氧化点；粗糙度图负责打散完美镜面。
    for (let y = 0; y < size; y += 2) {
      const a = 0.025 + rnd() * 0.06;
      g.fillStyle = `rgba(255,255,255,${a})`; g.fillRect(0, y, size, 1);
      hg.fillStyle = `rgba(210,210,210,${a * 2})`; hg.fillRect(0, y, size, 1);
    }
    for (let i = 0; i < 120; i++) {
      const x = rnd() * size, y = rnd() * size, len = 3 + rnd() * 34;
      g.strokeStyle = `rgba(245,248,250,${0.08 + rnd() * 0.18})`;
      g.lineWidth = 0.35 + rnd() * 0.65;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + len, y + (rnd() - 0.5) * 2); g.stroke();
    }
    for (let i = 0; i < 85; i++) {
      const x = rnd() * size, y = rnd() * size, r = 0.4 + rnd() * 1.6;
      g.fillStyle = `rgba(89,64,45,${0.06 + rnd() * 0.16})`;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
  } else if (kind === 'wood') {
    for (let i = 0; i < 90; i++) {
      const y = rnd() * size;
      g.strokeStyle = `rgba(70,55,42,${0.035 + rnd() * 0.13})`;
      hg.strokeStyle = `rgba(65,65,65,${0.08 + rnd() * 0.18})`;
      g.lineWidth = hg.lineWidth = 0.5 + rnd();
      g.beginPath(); hg.beginPath();
      for (let x = 0; x <= size; x += 8) {
        const yy = y + Math.sin(x * 0.055 + i) * (0.8 + rnd() * 1.4);
        if (x === 0) { g.moveTo(x, yy); hg.moveTo(x, yy); }
        else { g.lineTo(x, yy); hg.lineTo(x, yy); }
      }
      g.stroke(); hg.stroke();
    }
    for (let y = 0; y < size; y += 64) {
      g.fillStyle = 'rgba(42,34,27,0.38)'; g.fillRect(0, y, size, 1.5);
      hg.fillStyle = 'rgba(25,25,25,0.7)'; hg.fillRect(0, y, size, 2);
    }
  }

  const set = {
    map: toTexture(color.canvas, true),
    bumpMap: toTexture(height.canvas),
    roughnessMap: toTexture(rough.canvas),
  };
  _surfaceCache.set(kind, set);
  return set;
}

/** 将盒体 UV 改为米制投影，避免同一纹理在整面墙上只拉伸一次。 */
export function applyWorldUVs(geometry, metresPerTile = 2.4) {
  const p = geometry.attributes.position;
  const n = geometry.attributes.normal;
  const uv = geometry.attributes.uv;
  if (!p || !n || !uv) return geometry;
  const inv = 1 / metresPerTile;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const nx = Math.abs(n.getX(i)), ny = Math.abs(n.getY(i)), nz = Math.abs(n.getZ(i));
    if (ny >= nx && ny >= nz) uv.setXY(i, x * inv, z * inv);
    else if (nx >= nz) uv.setXY(i, z * inv, y * inv);
    else uv.setXY(i, x * inv, y * inv);
  }
  uv.needsUpdate = true;
  return geometry;
}

/** 轻量环境立方图：天空梯度、地平线云带与柔和太阳反射，供所有 PBR 材质共享。 */
export function environmentForTheme(theme, key = 'town') {
  if (_environmentCache.has(key)) return _environmentCache.get(key);
  const faces = [];
  const rnd = randomFactory(8117 + key.length * 97);
  const sky = `#${new THREE.Color(theme.sky).getHexString()}`;
  const fog = `#${new THREE.Color(theme.fog).getHexString()}`;
  for (let face = 0; face < 6; face++) {
    const { canvas, ctx } = canvasOf(128, 0);
    const grad = ctx.createLinearGradient(0, 0, 0, 128);
    if (face === 3) {
      grad.addColorStop(0, fog); grad.addColorStop(1, '#20252a');
    } else {
      grad.addColorStop(0, face === 2 ? sky : sky);
      grad.addColorStop(0.58, fog);
      grad.addColorStop(1, '#41474b');
    }
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 128, 128);
    for (let i = 0; i < 20; i++) {
      const x = rnd() * 128, y = 24 + rnd() * 62, r = 8 + rnd() * 22;
      const cloud = ctx.createRadialGradient(x, y, 0, x, y, r);
      cloud.addColorStop(0, 'rgba(255,255,255,0.12)'); cloud.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = cloud; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    if (face === 0) {
      const sun = ctx.createRadialGradient(91, 32, 0, 91, 32, 28);
      sun.addColorStop(0, 'rgba(255,249,225,1)');
      sun.addColorStop(0.14, 'rgba(255,237,197,0.8)');
      sun.addColorStop(1, 'rgba(255,220,160,0)');
      ctx.fillStyle = sun; ctx.fillRect(60, 0, 64, 64);
    }
    faces.push(canvas);
  }
  const cube = new THREE.CubeTexture(faces);
  cube.colorSpace = THREE.SRGBColorSpace;
  cube.needsUpdate = true;
  _environmentCache.set(key, cube);
  return cube;
}
