/**
 * VisualAssets — 次世代程序化 PBR 微表面（Albedo / Normal / Roughness / AO）与 PMREM 环境反射
 * 所有纹理由固定随机种子生成：零外部资源依赖，每次启动画面完全一致。
 */
import * as THREE from 'three';

const _surfaceCache = new Map();
const _environmentCache = new Map();
const _pmremCache = new Map();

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

function toTexture(canvas, color = false, anisotropy = 8) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = anisotropy;
  tex.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 从高度图 Canvas 通过 Sobel 3x3 算子烘焙高精度切线空间法线贴图 */
function heightToNormalCanvas(heightCanvas, strength = 2.4) {
  const size = heightCanvas.width;
  const hCtx = heightCanvas.getContext('2d');
  const src = hCtx.getImageData(0, 0, size, size).data;
  const { canvas, ctx } = canvasOf(size, 128);
  const dst = ctx.createImageData(size, size);
  const d = dst.data;

  const sample = (x, y) => {
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return src[(wy * size + wx) * 4] / 255;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tl = sample(x - 1, y - 1);
      const t  = sample(x,     y - 1);
      const tr = sample(x + 1, y - 1);
      const l  = sample(x - 1, y);
      const r  = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b  = sample(x,     y + 1);
      const br = sample(x + 1, y + 1);

      const dx = (tr + 2 * r + br - tl - 2 * l - bl) * strength;
      const dy = (bl + 2 * b + br - tl - 2 * t - tr) * strength;
      const nz = 1.0;
      const invLen = 1.0 / Math.hypot(dx, dy, nz);

      const idx = (y * size + x) * 4;
      d[idx]     = Math.round(((-dx * invLen) * 0.5 + 0.5) * 255);
      d[idx + 1] = Math.round(((-dy * invLen) * 0.5 + 0.5) * 255);
      d[idx + 2] = Math.round(((nz * invLen) * 0.5 + 0.5) * 255);
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(dst, 0, 0);
  return canvas;
}

function noiseField(ctx, heightCtx, roughCtx, size, rnd, base, amplitude, roughBase, roughAmp = 38) {
  const image = ctx.createImageData(size, size);
  const height = heightCtx.createImageData(size, size);
  const rough = roughCtx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const broad =
        Math.sin(x * 0.0368) * 1.4 +
        Math.cos(y * 0.0491) * 1.2 +
        Math.sin((x + y) * 0.0245) * 0.9;
      const n = (rnd() - 0.5) * amplitude + broad;
      const v = Math.max(0, Math.min(255, Math.round(base + n)));
      const h = Math.max(0, Math.min(255, Math.round(128 + n * 2.1)));
      const r = Math.max(20, Math.min(255, Math.round(roughBase + broad * 4 + (rnd() - 0.5) * roughAmp)));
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

/** 返回可平铺的 Albedo / Normal / Bump / Roughness 纹理组。 */
export function surfaceTextures(kind = 'concrete') {
  if (_surfaceCache.has(kind)) return _surfaceCache.get(kind);
  const size = 512;
  const color = canvasOf(size, 222);
  const height = canvasOf(size, 128);
  const rough = canvasOf(size, 210);
  const rnd = randomFactory({ concrete: 7411, metal: 9817, wood: 5179, ground: 13337 }[kind] || 3319);
  const base = kind === 'metal' ? 226 : kind === 'wood' ? 218 : 224;
  const amp = kind === 'ground' ? 42 : kind === 'concrete' ? 30 : kind === 'wood' ? 18 : 13;
  const roughBase = kind === 'metal' ? 132 : kind === 'wood' ? 196 : 212;
  noiseField(color.ctx, height.ctx, rough.ctx, size, rnd, base, amp, roughBase, kind === 'metal' ? 46 : 36);

  const g = color.ctx;
  const hg = height.ctx;
  const rg = rough.ctx;

  if (kind === 'concrete' || kind === 'ground') {
    // 多尺度骨料、气孔与风化斑驳
    const speckCount = kind === 'ground' ? 3600 : 1800;
    for (let i = 0; i < speckCount; i++) {
      const x = rnd() * size, y = rnd() * size;
      const r = 0.35 + rnd() * (kind === 'ground' ? 2.4 : 1.4);
      const shade = 68 + Math.floor(rnd() * 115);
      g.fillStyle = `rgba(${shade},${shade},${shade},${0.07 + rnd() * 0.20})`;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      hg.fillStyle = `rgba(45,45,45,${0.12 + rnd() * 0.28})`;
      hg.beginPath(); hg.arc(x, y, r, 0, Math.PI * 2); hg.fill();
    }
    // 水渍与粗糙度变化区域（近看有潮湿/磨损的反光层次）
    for (let i = 0; i < 24; i++) {
      const x = rnd() * size, y = rnd() * size;
      const radius = 20 + rnd() * 68;
      const grad = g.createRadialGradient(x, y, 0, x, y, radius);
      grad.addColorStop(0, 'rgba(42,46,48,0.12)');
      grad.addColorStop(1, 'rgba(42,46,48,0)');
      g.fillStyle = grad; g.fillRect(x - radius, y - radius, radius * 2, radius * 2);

      const rGrad = rg.createRadialGradient(x, y, 0, x, y, radius);
      rGrad.addColorStop(0, kind === 'ground' ? 'rgba(95,95,95,0.28)' : 'rgba(130,130,130,0.22)');
      rGrad.addColorStop(1, 'rgba(130,130,130,0)');
      rg.fillStyle = rGrad; rg.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
    // 混凝土板缝（低调微凹）
    if (kind === 'concrete') {
      g.fillStyle = 'rgba(48,48,46,0.16)';
      hg.fillStyle = 'rgba(38,38,38,0.45)';
      for (let p = 0; p < size; p += 256) {
        g.fillRect(0, p, size, 1.5);
        hg.fillRect(0, p, size, 2.5);
      }
    }
    // 自然细裂纹
    g.strokeStyle = 'rgba(44,42,40,0.22)';
    hg.strokeStyle = 'rgba(22,22,22,0.58)';
    g.lineWidth = hg.lineWidth = 0.85;
    for (let i = 0; i < 14; i++) {
      let x = rnd() * size, y = rnd() * size;
      g.beginPath(); hg.beginPath(); g.moveTo(x, y); hg.moveTo(x, y);
      for (let j = 0; j < 5; j++) {
        x += (rnd() - 0.5) * 26; y += 6 + rnd() * 18;
        g.lineTo(x, y); hg.lineTo(x, y);
      }
      g.stroke(); hg.stroke();
    }
  } else if (kind === 'metal') {
    // 精密加工拉丝纹理
    for (let y = 0; y < size; y += 2) {
      const a = 0.02 + rnd() * 0.055;
      g.fillStyle = `rgba(255,255,255,${a})`; g.fillRect(0, y, size, 1);
      hg.fillStyle = `rgba(215,215,215,${a * 2.2})`; hg.fillRect(0, y, size, 1);
      rg.fillStyle = `rgba(110,110,110,${a * 1.8})`; rg.fillRect(0, y, size, 1);
    }
    // 工业接缝与铆钉凹槽
    g.fillStyle = 'rgba(35,40,46,0.22)';
    hg.fillStyle = 'rgba(30,30,30,0.6)';
    for (let p = 0; p < size; p += 256) {
      g.fillRect(0, p, size, 1.5);
      hg.fillRect(0, p, size, 2);
    }
    // 细微战斗划痕（高光亮痕 + 较低粗糙度）
    for (let i = 0; i < 200; i++) {
      const x = rnd() * size, y = rnd() * size, len = 6 + rnd() * 54;
      const dy = (rnd() - 0.5) * 4;
      g.strokeStyle = `rgba(248,250,255,${0.08 + rnd() * 0.20})`;
      g.lineWidth = 0.4 + rnd() * 0.7;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + len, y + dy); g.stroke();

      rg.strokeStyle = 'rgba(70,70,70,0.35)';
      rg.lineWidth = 0.7;
      rg.beginPath(); rg.moveTo(x, y); rg.lineTo(x + len, y + dy); rg.stroke();
    }
    // 轻微氧化与油污斑点
    for (let i = 0; i < 120; i++) {
      const x = rnd() * size, y = rnd() * size, r = 0.6 + rnd() * 2.4;
      g.fillStyle = `rgba(88,64,46,${0.05 + rnd() * 0.14})`;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
  } else if (kind === 'wood') {
    for (let i = 0; i < 160; i++) {
      const y = rnd() * size;
      g.strokeStyle = `rgba(68,52,38,${0.035 + rnd() * 0.13})`;
      hg.strokeStyle = `rgba(60,60,60,${0.10 + rnd() * 0.22})`;
      g.lineWidth = hg.lineWidth = 0.6 + rnd() * 1.2;
      g.beginPath(); hg.beginPath();
      for (let x = 0; x <= size; x += 8) {
        const yy = y + Math.sin(x * 0.036 + i * 0.7) * (1.2 + rnd() * 2.0);
        if (x === 0) { g.moveTo(x, yy); hg.moveTo(x, yy); }
        else { g.lineTo(x, yy); hg.lineTo(x, yy); }
      }
      g.stroke(); hg.stroke();
    }
    for (let y = 0; y < size; y += 128) {
      g.fillStyle = 'rgba(38,30,24,0.42)'; g.fillRect(0, y, size, 2);
      hg.fillStyle = 'rgba(20,20,20,0.75)'; hg.fillRect(0, y, size, 3);
    }
  }

  const normalStrength = kind === 'metal' ? 1.55 : kind === 'wood' ? 2.1 : kind === 'ground' ? 2.8 : 2.3;
  const normalCanvas = heightToNormalCanvas(height.canvas, normalStrength);

  const set = {
    map: toTexture(color.canvas, true),
    bumpMap: toTexture(height.canvas, false),
    normalMap: toTexture(normalCanvas, false),
    roughnessMap: toTexture(rough.canvas, false),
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

/** 高精度环境反射贴图：支持 PMREM 预过滤与多层次天空/太阳/地面反弹，供所有 PBR 材质共享。 */
export function environmentForTheme(theme, key = 'town', renderer = null) {
  const pmremKey = `${key}_pmrem`;
  if (renderer && _pmremCache.has(pmremKey)) return _pmremCache.get(pmremKey);

  let cube = _environmentCache.get(key);
  if (!cube) {
    const faces = [];
    const rnd = randomFactory(8117 + key.length * 97);
    const sky = new THREE.Color(theme.sky);
    const zenith = sky.clone().offsetHSL(0.01, 0.05, -0.14);
    const fog = new THREE.Color(theme.fog);
    const sunCol = new THREE.Color(theme.sun);
    const groundCol = new THREE.Color(theme.hemiGround || 0x3b4146).multiplyScalar(0.55);

    const zenithCss = `#${zenith.getHexString()}`;
    const skyCss = `#${sky.getHexString()}`;
    const fogCss = `#${fog.getHexString()}`;
    const groundCss = `#${groundCol.getHexString()}`;

    const sz = 256;
    for (let face = 0; face < 6; face++) {
      const { canvas, ctx } = canvasOf(sz, 0);
      const grad = ctx.createLinearGradient(0, 0, 0, sz);
      if (face === 3) {
        // -Y 地面反弹
        grad.addColorStop(0, groundCss);
        grad.addColorStop(1, '#181c20');
      } else if (face === 2) {
        // +Y 天顶
        grad.addColorStop(0, zenithCss);
        grad.addColorStop(1, skyCss);
      } else {
        grad.addColorStop(0, zenithCss);
        grad.addColorStop(0.42, skyCss);
        grad.addColorStop(0.54, fogCss);
        grad.addColorStop(0.60, groundCss);
        grad.addColorStop(1, '#1a1e22');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, sz, sz);

      if (face !== 3) {
        // 柔和云带高光
        for (let i = 0; i < 28; i++) {
          const x = rnd() * sz;
          const y = face === 2 ? rnd() * sz : 32 + rnd() * 98;
          const r = 14 + rnd() * 44;
          const cloud = ctx.createRadialGradient(x, y, 0, x, y, r);
          cloud.addColorStop(0, 'rgba(255,255,255,0.16)');
          cloud.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = cloud;
          ctx.fillRect(x - r, y - r, r * 2, r * 2);
        }
      }

      // 太阳 / 夜间港口高光反射源（让水洼和金属枪身倒映出绚丽的冷暖光影）
      if (key === 'shipment') {
        if (face !== 3) {
          // 多个高反差暖橙工业探照灯与冷青霓虹反射斑
          const spots = [
            [64, 96, 48, '255,155,60', 0.95],
            [196, 102, 44, '255,140,45', 0.90],
            [128, 118, 56, '55,185,255', 0.65],
          ];
          for (const [sx, sy, sr, rgb, alpha] of spots) {
            const sp = ctx.createRadialGradient(sx, sy, 0, sx, sy, sr);
            sp.addColorStop(0, `rgba(255,248,235,${alpha})`);
            sp.addColorStop(0.22, `rgba(${rgb},${alpha * 0.8})`);
            sp.addColorStop(1, `rgba(${rgb},0)`);
            ctx.fillStyle = sp;
            ctx.fillRect(sx - sr, sy - sr, sr * 2, sr * 2);
          }
        }
      } else if (face === 0 || face === 4) {
        const sx = face === 0 ? 172 : 190;
        const sy = 64;
        const sun = ctx.createRadialGradient(sx, sy, 0, sx, sy, 68);
        const r = Math.min(255, Math.round(sunCol.r * 255));
        const g = Math.min(255, Math.round(sunCol.g * 255));
        const b = Math.min(255, Math.round(sunCol.b * 255));
        sun.addColorStop(0, 'rgba(255,253,245,1)');
        sun.addColorStop(0.10, `rgba(${r},${g},${b},0.92)`);
        sun.addColorStop(0.35, `rgba(${r},${g},${b},0.32)`);
        sun.addColorStop(1, `rgba(${r},${g},${b},0)`);
        ctx.fillStyle = sun;
        ctx.fillRect(sx - 68, sy - 68, 136, 136);
      }
      faces.push(canvas);
    }

    cube = new THREE.CubeTexture(faces);
    cube.colorSpace = THREE.SRGBColorSpace;
    cube.needsUpdate = true;
    _environmentCache.set(key, cube);
  }

  if (renderer) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileCubemapShader();
    const rt = pmrem.fromCubemap(cube);
    pmrem.dispose();
    _pmremCache.set(pmremKey, rt.texture);
    return rt.texture;
  }

  return cube;
}
