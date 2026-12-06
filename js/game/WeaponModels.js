/**
 * WeaponModels —— CODM 级非方块流线型 3D 枪械建模引擎（v0.16.0 推翻重写）
 * ------------------------------------------------------------------
 * 彻底抛弃旧版粗糙方块拼接，全系 20 把武器均采用：
 *   · ExtrudeGeometry 倒角挤出机匣 / 人体工学握把 / 弧形弹匣 / 流线枪托 / 锻造刀刃
 *   · 多段车削流线枪管 / 八角镂空战术护木 / 真实导气箍与制退器
 *   · 独立可动抛壳枪栓（长枪）与可动套筒（手枪），开火/换弹实时机械复进
 *   · 狙击高倍镜（蓝膜物镜+旋钮+双脚架）、轻机枪黄铜供弹链、霰弹枪侧挂红弹壳、P90 顶置半透弹匣
 *   · 全枪系薄壁高通透荧光氚光机瞄，精确记录 ironSightY / sightDotY，开镜零遮挡
 */
import * as THREE from 'three';
import { camoTexture } from './Camo.js';
import { surfaceTextures } from './VisualAssets.js';

/* ============================== PBR 材质构建 ============================== */

function buildMaterials(c = {}) {
  const camo = c.camo;
  const map = camo ? camoTexture(camo) : null;
  const mp = c.matProps || {};
  const isSpecial = Boolean(c.skinId && c.skinId !== 'default');
  const paint = (part) => (map && (isSpecial || !camo.parts || camo.parts.includes(part)) ? map : null);

  const mk = (color, part, opts = {}) => {
    const m = new THREE.MeshPhysicalMaterial({
      color: color ?? 0x444c56,
      roughness: opts.roughness ?? mp.roughness ?? 0.30,
      metalness: opts.metalness ?? mp.metalness ?? 0.64,
      clearcoat: opts.clearcoat ?? (isSpecial ? 0.58 : 0.42),
      clearcoatRoughness: opts.clearcoatRoughness ?? 0.14,
      flatShading: false,
    });
    const tex = part ? paint(part) : null;
    if (tex) {
      m.map = tex;
      m.bumpMap = tex;
      m.bumpScale = isSpecial ? 0.005 : 0.0032;
    } else {
      // 无迷彩零件使用高精度切线空间法线与粗糙度微表面，呈现真实机械加工质感
      const micro = surfaceTextures('metal');
      m.normalMap = micro.normalMap;
      m.normalScale = new THREE.Vector2(0.28, 0.28);
      m.roughnessMap = micro.roughnessMap;
    }
    m.envMapIntensity = isSpecial ? 1.85 : 1.68;
    m.customProgramCacheKey = () => 'elts_weapon_rim_v1';
    m.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        float wRim = pow(1.0 - clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0), 3.4);
        totalEmissiveRadiance += vec3(0.32, 0.55, 0.86) * wRim * 0.34;`
      );
    };
    if (opts.emissive !== undefined) {
      m.emissive = new THREE.Color(opts.emissive);
      m.emissiveIntensity = opts.emissiveIntensity ?? 0.38;
    }
    return m;
  };

  return {
    receiver: mk(c.receiver, 'receiver', isSpecial
      ? { roughness: mp.roughness ?? 0.18, metalness: mp.metalness ?? 0.88, emissive: mp.emissive ?? c.receiver, emissiveIntensity: mp.emissiveIntensity ?? 0.36 }
      : { roughness: 0.28, metalness: 0.72 }),
    handguard: mk(c.handguard, 'handguard', isSpecial
      ? { roughness: (mp.roughness ?? 0.22) + 0.06, metalness: (mp.metalness ?? 0.80) * 0.88, emissive: mp.emissive ?? c.handguard, emissiveIntensity: (mp.emissiveIntensity ?? 0.36) * 0.7 }
      : { roughness: 0.48, metalness: 0.32 }),
    metal: mk(c.metal ?? 0x8d97a4, null, { roughness: isSpecial ? 0.14 : 0.20, metalness: isSpecial ? 0.95 : 0.88 }),
    dark: mk(c.dark ?? 0x1d2229, null, { roughness: 0.56, metalness: 0.32 }),
    accent: mk(c.accent ?? 0xd8a84a, null, isSpecial
      ? { roughness: 0.14, metalness: 0.80, emissive: c.accent, emissiveIntensity: mp.accentEmissive ?? 1.4 }
      : { roughness: 0.24, metalness: 0.76 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xe6b84c, roughness: 0.22, metalness: 0.90 }),
    shellRed: new THREE.MeshStandardMaterial({ color: 0xc92a2a, roughness: 0.42, metalness: 0.15 }),
    glass: new THREE.MeshStandardMaterial({
      color: 0x7dd3fc, roughness: 0.05, metalness: 0.92,
      emissive: 0x0ea5e9, emissiveIntensity: 0.35, transparent: true, opacity: 0.48,
    }),
    smoke: new THREE.MeshStandardMaterial({
      color: 0x2a313a, roughness: 0.25, metalness: 0.2, transparent: true, opacity: 0.52,
    }),
    tritium: new THREE.MeshBasicMaterial({ color: isSpecial ? (c.accent || 0x4dff9e) : 0x5cff7a }),
  };
}

/* ============================== 流线型雕刻几何原语 ============================== */

/** 沿枪身侧面 (Z, Y) 挤出带精密倒角的 3D 零件，厚度居中于 X 轴 */
function extrudeSide(pts, width, bevel, mat, parent, pos = [0, 0, 0]) {
  const shape = new THREE.Shape();
  for (let i = 0; i < pts.length; i++) {
    const [z, y] = pts[i];
    if (i === 0) shape.moveTo(z, y);
    else shape.lineTo(z, y);
  }
  shape.closePath();
  const b = Math.min(bevel, width * 0.32);
  const depth = Math.max(0.004, width - b * 2);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: b > 0.0005,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: 1,
    curveSegments: 4,
  });
  geo.translate(0, 0, -depth / 2);
  geo.rotateY(Math.PI / 2);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(pos[0], pos[1], pos[2]);
  parent.add(mesh);
  return mesh;
}

/** 沿枪管轴向 (-Z) 放置圆柱/圆台 */
function tubeZ(rFront, rBack, len, x, y, z, mat, parent, seg = 12) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rFront, rBack, len, seg), mat);
  m.rotation.x = Math.PI / 2;
  m.position.set(x, y, z);
  parent.add(m);
  return m;
}

function partBox(w, h, d, x, y, z, mat, parent, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  if (rx || ry || rz) m.rotation.set(rx, ry, rz);
  parent.add(m);
  return m;
}

/** 人体工学斜握把（指槽 + 掌心弧度 + 底部微扩） */
function sculptGrip(x, y, z, h, mat, accentMat, parent) {
  const pts = [
    [-0.022,  0.014],
    [ 0.026,  0.014],
    [ 0.042, -h * 0.45],
    [ 0.056, -h],
    [ 0.008, -h - 0.008],
    [-0.008, -h * 0.68],
    [-0.016, -h * 0.38],
    [-0.012, -h * 0.14],
  ];
  const m = extrudeSide(pts, 0.038, 0.0055, mat, parent, [x, y, z]);
  // 握把底盖
  extrudeSide([
    [0.005, -h - 0.004], [0.058, -h + 0.003],
    [0.056, -h - 0.014], [0.004, -h - 0.016],
  ], 0.042, 0.003, accentMat, parent, [x, y, z]);
  return m;
}

/** 雕刻弯曲弧形弹匣（AK 香蕉匣 / MP5 细弧匣 / STANAG 斜底匣） */
function sculptMag(h, d, w, curve, mat, metalMat, parent) {
  const pts = [
    [-d * 0.48,  0.012],
    [ d * 0.48,  0.012],
    [ d * 0.48 + curve * 0.45, -h * 0.50],
    [ d * 0.42 + curve,        -h],
    [-d * 0.48 + curve,        -h - 0.012],
    [-d * 0.48 + curve * 0.42, -h * 0.50],
  ];
  extrudeSide(pts, w, 0.004, mat, parent);
  // 弹匣防滑加强筋
  extrudeSide([
    [-d * 0.38 + curve * 0.25, -h * 0.28],
    [ d * 0.36 + curve * 0.25, -h * 0.28],
    [ d * 0.36 + curve * 0.42, -h * 0.42],
    [-d * 0.38 + curve * 0.42, -h * 0.42],
  ], w + 0.004, 0.002, metalMat, parent);
  // 金属扩容底托
  extrudeSide([
    [-d * 0.52 + curve, -h - 0.002],
    [ d * 0.48 + curve, -h + 0.008],
    [ d * 0.48 + curve, -h - 0.018],
    [-d * 0.54 + curve, -h - 0.025],
  ], w + 0.008, 0.003, metalMat, parent);
}

/* ============================== 长枪流线型构建器 ============================== */

function buildLongGun(spec, group, mats) {
  const S = spec.model.shape || {};
  const gv = (k, d) => (S[k] !== undefined ? S[k] : d);
  const bullpup = !!gv('bullpup', 0);
  const cat = spec.category || 'AR';

  const stock = [];
  const parts = { brake: [], rods: [], stockMeshes: stock, boltMeshes: [], boltBaseZ: [] };
  const muzzle = new THREE.Object3D();

  const recLen = gv('recLen', 0.42);
  const recH = gv('recH', 0.100);
  const recW = gv('recW', 0.072);
  const stockMat = mats[spec.model.stockMat] || mats.receiver;
  const barrelY = gv('barrelY', 0.016);
  const hgH = gv('hgH', 0.074);
  let bodyLen = recLen;
  let gripZ = recLen * 0.27;
  let bodyFront = -recLen / 2;

  /* -------------------- 1. 机匣主体（完全非方块倒角挤出） -------------------- */
  if (bullpup) {
    bodyLen = gv('bodyLen', 0.60);
    const bodyH = gv('bodyH', 0.148);
    const bL = bodyLen / 2, bH = bodyH / 2;
    // 流线型无托一体枪身（带拇指孔切口轮廓）
    extrudeSide([
      [-bL, -bH * 0.25],
      [-bL + 0.03, bH * 0.92],
      [ bL - 0.04, bH * 0.96],
      [ bL, bH * 0.55],
      [ bL, -bH * 0.85],
      [ bL - 0.14, -bH * 0.92],
      [ bL - 0.18, -bH * 0.25],
      [-bL + 0.10, -bH * 0.45],
    ], recW, 0.007, mats.receiver, group);
    // 尾部橡胶垫肩（开镜隐藏）
    const butt = extrudeSide([
      [bL - 0.01, bH * 0.72], [bL + 0.032, bH * 0.65],
      [bL + 0.032, -bH * 0.84], [bL - 0.01, -bH * 0.88],
    ], recW + 0.008, 0.004, mats.dark, group);
    stock.push(butt);
    gripZ = gv('gripZ', bodyLen * 0.16);
    sculptGrip(0, -bH * 0.35, gripZ, 0.125, mats.dark, mats.metal, group);
    partBox(0.020, 0.010, 0.085, 0, -bH * 0.62, gripZ - 0.055, mats.dark, group);
    bodyFront = -bL;
    group.userData.bullpup = { bodyLen, bodyH, gripZ, buttZ: bL + 0.02 };
  } else if (cat === 'SMG' && gv('hg', '') === 'slim') {
    // MP5 经典圆筒冲压上机匣 + 斜切扳机座
    const rL = recLen / 2, rH = recH / 2;
    tubeZ(recW * 0.46, recW * 0.46, recLen, 0, rH * 0.36, 0, mats.receiver, group, 14);
    extrudeSide([
      [-rL * 0.82, 0.012], [rL * 0.92, 0.012],
      [rL * 0.86, -rH * 0.92], [0.02, -rH * 0.92],
      [-0.03, -rH * 1.15], [-rL * 0.56, -rH * 1.15],
    ], recW * 0.84, 0.005, mats.dark, group);
    gripZ = gv('gripZ', rL - 0.055);
    sculptGrip(0, -rH * 0.82, gripZ, 0.125, mats.dark, mats.metal, group);
    partBox(0.018, 0.009, 0.078, 0, -rH - 0.028, gripZ - 0.052, mats.dark, group);
    bodyFront = -rL;
  } else {
    // AR / SR / LMG / SG：多段倒角上机匣 + 流线收腰下机匣 + 弹匣井扩口 + 快慢机
    const rL = recLen / 2, rH = recH / 2;
    extrudeSide([
      [-rL, -rH * 0.10],
      [-rL + 0.022, rH],
      [ rL - 0.024, rH],
      [ rL, rH * 0.58],
      [ rL, -rH * 0.14],
    ], recW, 0.006, mats.receiver, group);
    extrudeSide([
      [-rL * 0.74, -rH * 0.08],
      [ rL * 0.88, -rH * 0.08],
      [ rL * 0.82, -rH * 0.88],
      [ 0.04,      -rH * 0.88],
      [-0.02,      -rH * 1.24],
      [-rL * 0.62, -rH * 1.24],
    ], recW * 0.88, 0.005, mats.dark, group);
    // 两侧机械装饰细节（快慢机拨片 + 弹匣释放钮 + 辅助推机柄）
    partBox(0.012, 0.014, 0.034, -recW * 0.48, -rH * 0.38, rL * 0.35, mats.metal, group, 0, 0, 0.25);
    partBox(0.012, 0.020, 0.022,  recW * 0.48, -rH * 0.45, -0.02, mats.metal, group);
    gripZ = gv('gripZ', rL - 0.058);
    sculptGrip(0, -rH * 0.82, gripZ, 0.130, mats.dark, mats.metal, group);
    partBox(0.020, 0.010, 0.084, 0, -rH - 0.030, gripZ - 0.056, mats.dark, group);
    partBox(0.007, 0.028, 0.007, 0, -rH - 0.014, gripZ - 0.046, mats.metal, group, 0.38);
    bodyFront = -rL;
  }

  const stockBack = bullpup ? 0 : recLen / 2;
  parts.stockBack = stockBack;
  parts.gripPivot = { x: 0, y: bullpup ? -gv('bodyH', recH + 0.05) / 2 - 0.035 : -0.105, z: gripZ + 0.01 };

  /* -------------------- 2. 雕塑级战术护木（八角镂空 / 圆筒散热 / 木纹流线） -------------------- */
  const hgStyle = gv('hg', 'ribs');
  const hgLen = gv('hgLen', 0.23);
  const hgW = gv('hgW', 0.068);
  let hgEnd = bodyFront;

  if (hgStyle !== 'none' && hgLen > 0) {
    const hgZ = bodyFront - hgLen / 2;
    hgEnd = bodyFront - hgLen;
    if (hgStyle === 'akWood' || hgStyle === 'forendWood') {
      // 经典流线弧形木护木 + 上导气木盖
      extrudeSide([
        [-hgLen / 2, -hgH * 0.42], [hgLen / 2, -hgH * 0.48],
        [ hgLen / 2,  hgH * 0.15], [-hgLen / 2, hgH * 0.08],
      ], hgW, 0.008, mats.handguard, group, [0, -0.004, hgZ]);
      tubeZ(hgW * 0.34, hgW * 0.36, hgLen * 0.86, 0, hgH * 0.34, hgZ, mats.handguard, group, 10);
      // 护木箍环
      tubeZ(hgW * 0.46, hgW * 0.46, 0.016, 0, 0.005, hgEnd + 0.01, mats.metal, group, 10);
    } else if (hgStyle === 'pump') {
      // 霰弹枪波纹圆柱护木 + 侧挂 4 发红弹壳
      tubeZ(hgW * 0.52, hgW * 0.52, hgLen, 0, -0.016, hgZ, mats.handguard, group, 12);
      for (let i = 0; i < 6; i++) {
        tubeZ(hgW * 0.56, hgW * 0.56, 0.009, 0, -0.016, hgZ - hgLen * 0.38 + i * (hgLen * 0.15), mats.dark, group, 12);
      }
      for (let i = 0; i < 4; i++) {
        const sz = -0.09 + i * 0.036;
        const sh = new THREE.Mesh(new THREE.CylinderGeometry(0.010, 0.010, 0.048, 8), mats.shellRed);
        sh.position.set(-recW * 0.56, -0.005, sz);
        group.add(sh);
        const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.0105, 0.0105, 0.012, 8), mats.brass);
        cap.position.set(-recW * 0.56, -0.030, sz);
        group.add(cap);
      }
    } else {
      // 八角 M-LOK 战术镂空护木（8 边圆柱体 + 上下战术导轨 + 散热孔 + 导气箍）
      tubeZ(hgW * 0.54, hgW * 0.58, hgLen, 0, 0.006, hgZ, mats.handguard, group, 8);
      partBox(0.030, 0.010, hgLen * 0.94, 0, hgH * 0.50 + 0.006, hgZ, mats.dark, group);
      partBox(0.026, 0.008, hgLen * 0.82, 0, -hgH * 0.42, hgZ, mats.dark, group);
      // 两侧 M-LOK 散热槽
      const slots = Math.max(3, Math.floor(hgLen / 0.052));
      for (let i = 0; i < slots; i++) {
        const sz = bodyFront - 0.035 - i * ((hgLen - 0.06) / Math.max(1, slots - 1));
        for (const sx of [-1, 1]) {
          partBox(0.006, 0.012, 0.026, sx * (hgW * 0.53), 0.006, sz, mats.dark, group);
        }
      }
      // 前导气箍（Gas Block）
      tubeZ(0.022, 0.022, 0.024, 0, barrelY + 0.008, hgEnd - 0.008, mats.metal, group, 10);
    }
  }

  /* -------------------- 3. 车削流线枪管 + 枪口装置 -------------------- */
  const barrelLen = gv('barrel', 0.28);
  const barrelR = gv('barrelR', 0.013);
  const barrelZ = hgEnd - barrelLen / 2;
  const barrelMesh = tubeZ(barrelR * 0.92, barrelR * 1.12, barrelLen, 0, barrelY, barrelZ, mats.metal, group, 12);
  parts.barrel = barrelMesh;

  if (gv('gasTube', 0)) {
    const gt = tubeZ(0.008, 0.008, barrelLen * 0.58, 0, barrelY + 0.022, hgEnd - barrelLen * 0.29, mats.dark, group, 8);
    parts.rods.push(gt);
  }
  if (gv('tubeMag', 0)) {
    const tm = tubeZ(0.014, 0.014, barrelLen * 0.88, 0, barrelY - 0.030, hgEnd - barrelLen * 0.44, mats.dark, group, 10);
    parts.rods.push(tm);
  }
  if (gv('heatShield', 0)) {
    const hs = tubeZ(barrelR + 0.006, barrelR + 0.006, barrelLen * 0.72, 0, barrelY + 0.003, hgEnd - barrelLen * 0.36, mats.dark, group, 10);
    parts.rods.push(hs);
  }

  const tip = hgEnd - barrelLen;
  const brake = gv('brake', 'birdcage');
  let muzzleZ = tip;
  const tagBrake = (m) => { parts.brake.push(m); return m; };
  if (brake !== 'none') {
    const bLen = brake === 'prong' || brake === 'crown' ? 0.068 : 0.048;
    tagBrake(tubeZ(barrelR * 1.48, barrelR * 1.32, bLen, 0, barrelY, tip - bLen / 2, mats.dark, group, 10));
    tagBrake(tubeZ(barrelR * 1.56, barrelR * 1.56, 0.012, 0, barrelY, tip - bLen * 0.35, mats.metal, group, 10));
    tagBrake(tubeZ(barrelR * 1.56, barrelR * 1.56, 0.010, 0, barrelY, tip - bLen * 0.75, mats.accent, group, 10));
    muzzleZ = tip - bLen;
  }
  muzzle.position.set(0, barrelY, muzzleZ - 0.02);
  group.add(muzzle);

  /* -------------------- 4. 高通透荧光氚光机瞄 + 精确光轴 ironSightY -------------------- */
  const sight = gv('sight', 'low');
  const sightZ = bullpup ? -bodyLen * 0.16 : recLen / 2 - 0.09;
  const tipZ = hgEnd - barrelLen + 0.012;
  const frontWant = tipZ + Math.min(0.075, barrelLen * 0.42);
  const frontZ = (barrelLen >= 0.16 && frontWant < hgEnd - 0.05) ? frontWant : hgEnd + 0.02;
  const topY = bullpup ? (gv('bodyH', 0.148) * 0.48 + 0.008) : (recH / 2 + 0.010);
  const sightAxisY = Math.max(topY + 0.032, barrelY + 0.042);

  // 顶部皮卡汀尼导轨齿
  for (let rz = -recLen * 0.34; rz <= recLen * 0.28; rz += 0.042) {
    partBox(0.032, 0.004, 0.016, 0, topY + 0.001, rz, mats.metal, group);
  }

  const ironsStart = group.children.length;
  const addFrontPost = (fx, fy, fz, withWings = true) => {
    const postH = Math.max(0.018, fy - (barrelY + 0.008));
    partBox(0.004, postH, 0.007, fx, barrelY + 0.008 + postH / 2, fz, mats.dark, group);
    partBox(0.0046, 0.0046, 0.008, fx, fy, fz, mats.tritium, group);
    if (withWings) {
      partBox(0.0038, postH * 0.90, 0.010, fx - 0.015, barrelY + 0.008 + postH * 0.45, fz, mats.dark, group);
      partBox(0.0038, postH * 0.90, 0.010, fx + 0.015, barrelY + 0.008 + postH * 0.45, fz, mats.dark, group);
    }
  };

  let ironSightY = sightAxisY;
  if (sight.startsWith('scope')) {
    const [r, len] = sight === 'scopeBig' ? [0.030, 0.29] : sight === 'scopeMid' ? [0.026, 0.23] : [0.023, 0.18];
    const scY = topY + 0.046;
    // 主镜筒 + 喇叭形物镜罩 + 目镜环 + 蓝膜玻璃镜片 + 归零旋钮 + 双环镜座
    tubeZ(r * 0.72, r * 0.72, len, 0, scY, sightZ + 0.01, mats.dark, group, 14);
    tubeZ(r * 1.15, r * 0.78, 0.068, 0, scY, sightZ + 0.01 - len / 2 - 0.025, mats.dark, group, 14);
    tubeZ(r * 0.92, r * 0.76, 0.052, 0, scY, sightZ + 0.01 + len / 2 + 0.020, mats.dark, group, 14);
    tubeZ(r * 0.98, r * 0.98, 0.008, 0, scY, sightZ + 0.01 - len / 2 - 0.055, mats.accent, group, 14);
    // 蓝膜物镜/目镜片
    tubeZ(r * 1.02, r * 1.02, 0.004, 0, scY, sightZ + 0.01 - len / 2 - 0.052, mats.glass, group, 14);
    tubeZ(r * 0.80, r * 0.80, 0.004, 0, scY, sightZ + 0.01 + len / 2 + 0.044, mats.glass, group, 14);
    // 顶部与右侧精密归零旋钮
    const topTurret = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.012, 0.022, 10), mats.metal);
    topTurret.position.set(0, scY + r * 0.88, sightZ + 0.01);
    group.add(topTurret);
    const sideTurret = new THREE.Mesh(new THREE.CylinderGeometry(0.010, 0.011, 0.020, 10), mats.metal);
    sideTurret.rotation.z = Math.PI / 2;
    sideTurret.position.set(r * 0.88, scY, sightZ + 0.01);
    group.add(sideTurret);
    // 双环战术镜座
    for (const mz of [sightZ + 0.075, sightZ - 0.045]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r * 0.76, 0.005, 6, 14), mats.metal);
      ring.position.set(0, scY, mz);
      group.add(ring);
      partBox(0.018, 0.036, 0.018, 0, topY + 0.018, mz, mats.dark, group);
    }
    ironSightY = scY;
  } else if (sight === 'carry') {
    // v2.1.4 机瞄糊脸修复：旧版提把壳体（y 到 topY+0.036，z 跨 sightZ±0.08）
    // 正好横跨在瞄准环（z=sightZ+0.01，环底 topY+0.024）上，环的下半圈全被
    // 黑色壳体填死 —— 开镜就是"一块黑色的东西挡住机瞄"。
    // 现做两点：① 壳体前移到 z ≤ sightZ-0.02（不再与环同 z），高度压到 0.026；
    //           ② 瞄准环抬到壳体顶面之上（topY+0.056），环底与壳体净空 4mm。
    const ringY = topY + 0.056;
    ironSightY = ringY;
    extrudeSide([
      [-0.08, 0], [-0.05, 0.026], [0.06, 0.026], [0.08, 0],
      [0.055, 0], [0.04, 0.014], [-0.035, 0.014], [-0.055, 0],
    ], 0.032, 0.003, mats.dark, group, [0, topY, sightZ - 0.075]);
    const ap = new THREE.Mesh(new THREE.TorusGeometry(0.014, 0.0026, 6, 18), mats.dark);
    ap.position.set(0, ringY, sightZ + 0.01);
    group.add(ap);
    // 环座立柱：把瞄准环从壳体顶面撑起来（避免悬空感）
    partBox(0.010, 0.024, 0.012, 0, topY + 0.020, sightZ + 0.01, mats.dark, group);
    addFrontPost(0, ringY, frontZ, true);
  } else if (sight === 'drum' || sight === 'flip' || sight === 'hood' || sight === 'bead') {
    const ry = sight === 'bead' ? (barrelY + barrelR + 0.022) : (sightAxisY + 0.005);
    ironSightY = ry;
    const rear = new THREE.Mesh(new THREE.TorusGeometry(0.015, 0.0028, 6, sight === 'flip' ? 4 : 18), mats.dark);
    rear.position.set(0, ry, sightZ);
    group.add(rear);
    if (sight === 'bead') {
      const bead = new THREE.Mesh(new THREE.SphereGeometry(0.0055, 8, 6), mats.tritium);
      bead.position.set(0, ry, tip - 0.02);
      group.add(bead);
    } else {
      if (sight === 'drum' || sight === 'hood') {
        const fRing = new THREE.Mesh(new THREE.TorusGeometry(0.016, 0.0025, 6, 18), mats.dark);
        fRing.position.set(0, ry, frontZ);
        group.add(fRing);
      }
      addFrontPost(0, ry, frontZ, sight === 'flip');
    }
  } else {
    // AK / SCAR / UZI 等开放 U 型三点氚光机瞄
    partBox(0.042, 0.006, 0.018, 0, topY + 0.006, sightZ, mats.dark, group);
    partBox(0.006, 0.022, 0.018, -0.017, topY + 0.018, sightZ, mats.dark, group);
    partBox(0.006, 0.022, 0.018,  0.017, topY + 0.018, sightZ, mats.dark, group);
    partBox(0.0036, 0.004, 0.005, -0.017, sightAxisY - 0.003, sightZ + 0.008, mats.tritium, group);
    partBox(0.0036, 0.004, 0.005,  0.017, sightAxisY - 0.003, sightZ + 0.008, mats.tritium, group);
    addFrontPost(0, sightAxisY, frontZ, true);
  }
  parts.irons = group.children.slice(ironsStart);
  parts.sightAnchor = { y: topY, z: sightZ };
  if (!sight.startsWith('scope')) group.userData.ironSightY = ironSightY;

  /* -------------------- 5. 可动枪栓/拉机柄 + 类别特色战术件 -------------------- */
  const portZ = bullpup ? bodyLen * 0.05 : -0.02;
  partBox(0.012, 0.024, 0.088, recW / 2 - 0.002, barrelY + 0.006, portZ, mats.dark, group);
  const boltCarrier = partBox(0.014, 0.020, 0.072, recW / 2 + 0.002, barrelY + 0.006, portZ, mats.metal, group);
  const boltKnob = tubeZ(0.006, 0.005, 0.028, recW / 2 + 0.016, barrelY + 0.008, portZ - 0.016, mats.dark, group, 8);
  boltKnob.rotation.z = Math.PI / 2;
  group.userData.liveBolt = [
    { mesh: boltCarrier, baseZ: portZ },
    { mesh: boltKnob, baseZ: portZ - 0.016 },
  ];
  if (gv('bolt', 0)) {
    const bStem = partBox(0.036, 0.009, 0.009, recW / 2 + 0.018, barrelY + 0.006, 0.08, mats.metal, group, 0, 0, -0.35);
    const bBall = new THREE.Mesh(new THREE.SphereGeometry(0.012, 10, 8), mats.dark);
    bBall.position.set(recW / 2 + 0.036, barrelY - 0.005, 0.08);
    group.add(bBall);
    parts.boltMeshes.push(bStem, bBall);
    parts.boltBaseZ.push(0.08, 0.08);
  }
  if (cat === 'SR' || gv('bipod', 0)) {
    // 战术折叠双脚架（圆柱腿 + 橡胶脚垫）
    for (const sx of [-1, 1]) {
      tubeZ(0.006, 0.006, 0.17, sx * 0.032, barrelY - 0.036, frontZ + 0.085, mats.metal, group, 8);
      tubeZ(0.009, 0.009, 0.018, sx * 0.032, barrelY - 0.036, frontZ + 0.17, mats.dark, group, 8);
    }
  }
  if (cat === 'LMG') {
    // 轻机枪黄铜供弹链（5 发清晰可见子弹）
    for (let i = 0; i < 5; i++) {
      tubeZ(0.0055, 0.0055, 0.034, -recW * 0.56, -0.012 - i * 0.014, -0.025 + i * 0.011, mats.brass, group, 8);
    }
  }

  /* -------------------- 6. 流线型弹匣 -------------------- */
  const mag = new THREE.Group();
  const magStyle = gv('mag', 'straight');
  if (bullpup && magStyle === 'topStrip') {
    // P90 顶置半透明弹匣 + 内部排列黄铜弹药
    const bH = gv('bodyH', 0.148);
    partBox(0.048, 0.036, bodyLen * 0.52, 0, 0, 0, mats.smoke, mag);
    for (let i = 0; i < 10; i++) {
      const r = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.036, 6), mats.brass);
      r.rotation.z = Math.PI / 2;
      r.position.set(0, -0.002, -bodyLen * 0.21 + i * (bodyLen * 0.046));
      mag.add(r);
    }
    mag.position.set(0, bH * 0.50 + 0.012, -bodyLen * 0.06);
  } else if (magStyle === 'ammoBox') {
    // 轻机枪流线斜面 100 发大容量弹链箱
    extrudeSide([
      [-0.065, 0], [0.065, 0], [0.058, -0.14], [-0.058, -0.14],
    ], 0.115, 0.008, mats.handguard, mag);
    partBox(0.120, 0.016, 0.132, 0, -0.045, 0, mats.metal, mag);
    mag.position.set(0, -recH / 2 - 0.02, -0.02);
  } else if (magStyle === 'akCurved') {
    sculptMag(0.19, 0.074, 0.046, -0.052, mats.dark, mats.metal, mag);
    mag.position.set(0, -recH / 2 - 0.01, gv('magZ', -0.02));
  } else if (magStyle === 'slimCurved') {
    sculptMag(0.175, 0.048, 0.034, -0.036, mats.dark, mats.metal, mag);
    mag.position.set(0, -recH / 2 - 0.01, gv('magZ', -0.04));
  } else if (magStyle === 'inGrip') {
    sculptMag(0.14, 0.042, 0.030, 0.018, mats.dark, mats.metal, mag);
    mag.position.set(0, -recH / 2 - 0.08, gripZ + 0.02);
  } else if (magStyle === 'internal') {
    partBox(0.036, 0.026, 0.08, 0, -recH / 2 - 0.01, -0.02, mats.dark, mag);
  } else if (bullpup) {
    sculptMag(0.165, 0.068, 0.044, -0.026, mats.dark, mats.metal, mag);
    mag.position.set(0, -gv('bodyH', 0.148) * 0.42, gripZ + 0.125);
  } else {
    // STANAG / PMAG / 狙击短弹匣
    const mh = magStyle === 'boxShort' ? 0.115 : 0.168;
    const md = magStyle === 'wide' ? 0.086 : 0.072;
    sculptMag(mh, md, 0.046, -0.018, mats.dark, mats.metal, mag);
    mag.position.set(0, -recH / 2 - 0.01, gv('magZ', -0.02));
  }
  group.add(mag);

  /* -------------------- 7. 流线型战术枪托（开镜自动隐藏） -------------------- */
  if (!bullpup) {
    const stType = gv('stock', 'tube');
    const addSt = (m) => { stock.push(m); return m; };
    if (stType === 'tube' || stType === 'tactical') {
      addSt(tubeZ(0.016, 0.016, 0.18, 0, 0.018, stockBack + 0.09, mats.metal, group, 10));
      addSt(extrudeSide([
        [0, 0.034], [0.16, 0.036], [0.175, -0.085], [0.145, -0.092], [0.03, -0.026], [0, -0.008],
      ], 0.052, 0.006, stockMat, group, [0, 0.008, stockBack + 0.055]));
      addSt(partBox(0.056, 0.122, 0.022, 0, -0.018, stockBack + 0.232, mats.dark, group));
    } else if (stType === 'akFixed' || stType === 'woodFull' || stType === 'lmgFixed') {
      const sl = stType === 'woodFull' ? 0.26 : 0.22;
      addSt(extrudeSide([
        [0, 0.028], [sl, 0.014], [sl, -0.092], [0.02, -0.032], [0, -0.028],
      ], 0.054, 0.007, stockMat, group, [0, 0.0, stockBack]));
      addSt(partBox(0.058, 0.108, 0.020, 0, -0.038, stockBack + sl + 0.008, mats.dark, group));
    } else if (stType === 'skeleton') {
      addSt(extrudeSide([
        [0, 0.030], [0.24, 0.030], [0.24, -0.085], [0.20, -0.085],
        [0.20, 0.004], [0.06, -0.035], [0, -0.035],
      ], 0.044, 0.005, stockMat, group, [0, 0, stockBack]));
      addSt(partBox(0.050, 0.118, 0.022, 0, -0.026, stockBack + 0.246, mats.dark, group));
    } else if (stType === 'folding' || stType === 'wire') {
      for (const sx of [-1, 1]) {
        addSt(tubeZ(0.0065, 0.0065, 0.19, sx * 0.036, 0.018, stockBack + 0.095, mats.metal, group, 8));
      }
      addSt(extrudeSide([
        [0, 0.034], [0.026, 0.034], [0.026, -0.058], [0, -0.058],
      ], 0.084, 0.004, mats.dark, group, [0, 0.004, stockBack + 0.19]));
    } else {
      // SCAR 可调贴腮托
      addSt(extrudeSide([
        [0, 0.032], [0.21, 0.024], [0.22, -0.085], [0.16, -0.092], [0.01, -0.028],
      ], 0.056, 0.006, stockMat, group, [0, 0, stockBack]));
      addSt(extrudeSide([
        [0.03, 0.032], [0.15, 0.034], [0.15, 0.054], [0.03, 0.050],
      ], 0.046, 0.004, mats.dark, group, [0, 0, stockBack]));
    }
  }

  group.userData.mats = mats;
  group.userData.parts = parts;
  return { mag, muzzle, stock };
}

/* ============================== 手枪流线型构建器 ============================== */

function buildPistolModel(spec, group, mats) {
  const S = spec.model.shape || {};
  const gv = (k, d) => (S[k] !== undefined ? S[k] : d);
  const slideLen = gv('slideLen', 0.23);
  const slideH = gv('slideH', 0.062);
  const gripZ = slideLen * 0.28;
  const stock = [];

  // 倒角雕塑套筒 + 抛壳窗裸露钢枪管 + 前后防滑锯齿
  extrudeSide([
    [-slideLen / 2, -slideH / 2],
    [-slideLen / 2 + 0.015, slideH / 2],
    [ slideLen / 2 - 0.012, slideH / 2],
    [ slideLen / 2, -slideH / 2],
  ], 0.064, 0.006, mats.receiver, group, [0, 0.022, -0.02]);
  for (let i = 0; i < 4; i++) {
    partBox(0.067, slideH * 0.62, 0.006, 0, 0.022, 0.032 + i * 0.014, mats.dark, group);
  }
  // 下身战术导轨 + 人体工学握把 + 弧形扳机护圈与扳机
  extrudeSide([
    [-slideLen * 0.44, -0.020], [slideLen * 0.44, -0.020],
    [ slideLen * 0.40,  0.018], [-slideLen * 0.42, 0.018],
  ], 0.056, 0.0045, mats.handguard, group, [0, -0.026, -slideLen * 0.05]);
  sculptGrip(0, -0.038, gripZ + 0.005, 0.132, mats.dark, mats.metal, group);
  partBox(0.022, 0.010, 0.066, 0, -0.070, gripZ - 0.056, mats.dark, group);
  partBox(0.007, 0.026, 0.007, 0, -0.052, gripZ - 0.048, mats.metal, group, 0.35);

  if (gv('rib', 0)) partBox(0.026, 0.016, slideLen * 0.88, 0, slideH / 2 + 0.032, -0.02, mats.metal, group);
  tubeZ(0.011, 0.011, 0.055, 0, 0.022, -slideLen / 2 - 0.025, mats.metal, group, 12);

  // 可动套筒抛壳复进块
  const pSlideRail = partBox(0.048, 0.018, slideLen * 0.40, 0, slideH / 2 + 0.010, slideLen * 0.06, mats.metal, group);
  group.userData.liveBolt = [{ mesh: pSlideRail, baseZ: slideLen * 0.06 }];

  // 三点式荧光氚光手枪机瞄
  const pSightY = slideH / 2 + 0.032;
  const irons = [
    partBox(0.0045, 0.014, 0.010, 0, slideH / 2 + 0.026, -slideLen / 2 + 0.008, mats.dark, group),
    partBox(0.0050, 0.0045, 0.011, 0, pSightY, -slideLen / 2 + 0.008, mats.tritium, group),
    partBox(0.0060, 0.014, 0.012, -0.014, slideH / 2 + 0.026, slideLen / 2 - 0.028, mats.dark, group),
    partBox(0.0060, 0.014, 0.012,  0.014, slideH / 2 + 0.026, slideLen / 2 - 0.028, mats.dark, group),
    partBox(0.0038, 0.004, 0.004, -0.014, pSightY - 0.002, slideLen / 2 - 0.022, mats.tritium, group),
    partBox(0.0038, 0.004, 0.004,  0.014, pSightY - 0.002, slideLen / 2 - 0.022, mats.tritium, group),
  ];
  group.userData.ironSightY = pSightY;

  const mag = new THREE.Group();
  sculptMag(0.115, 0.046, 0.034, 0.018, mats.dark, mats.metal, mag);
  mag.position.set(0, -0.078, gripZ + 0.012);
  group.add(mag);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.022, -slideLen / 2 - (gv('thread', 0) ? 0.095 : 0.055));
  group.add(muzzle);

  group.userData.mats = mats;
  group.userData.parts = {
    brake: [], stockMeshes: stock, barrel: null, stockBack: 0,
    irons, sightAnchor: { y: slideH / 2 + 0.022, z: -0.01 },
    gripPivot: { x: 0, y: -0.105, z: gripZ + 0.01 },
  };
  return { mag, muzzle, stock };
}

/* ============================== 近战锻造冷兵器构建器 ============================== */

function buildMeleeModel(spec, group, mats) {
  const S = spec.model.shape || {};
  const kind = S.kind || 'tactical';
  const L = S.bladeLen || 0.28;
  const W = S.bladeW || 0.042;

  if (kind === 'karambit') {
    // 爪刀：弯月倒角刀刃 + 指环握柄
    extrudeSide([
      [0, 0], [-0.05, 0.04], [-0.14, 0.02], [-0.21, -0.07],
      [-0.17, -0.085], [-0.10, -0.02], [-0.03, -0.018], [0, -0.032],
    ], 0.010, 0.0025, mats.metal, group);
    extrudeSide([
      [0, 0], [0.11, -0.015], [0.13, -0.048], [0.01, -0.036],
    ], 0.022, 0.004, mats.dark, group);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.024, 0.006, 8, 18), mats.accent);
    ring.rotation.y = Math.PI / 2;
    ring.position.set(0, -0.036, 0.145);
    group.add(ring);
  } else {
    // 战术直刀 / 砍刀：倒角锻造刃 + 血槽 + 护手 + 缠柄
    extrudeSide([
      [0, -W * 0.45], [-L * 0.82, -W * 0.42], [-L, 0.006],
      [-L * 0.78, W * 0.48], [0, W * 0.45],
    ], 0.009, 0.0022, mats.metal, group);
    partBox(0.018, W * 1.45, 0.016, 0, 0, 0.005, mats.accent, group);
    extrudeSide([
      [0.01, W * 0.36], [0.14, W * 0.30], [0.14, -W * 0.34], [0.01, -W * 0.38],
    ], 0.026, 0.005, mats.dark, group);
  }

  const mag = new THREE.Group();
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0, -L);
  group.add(mag, muzzle);
  group.userData.mats = mats;
  group.userData.parts = { irons: [], stockMeshes: [], gripPivot: { x: 0, y: 0, z: 0.06 } };
  return { mag, muzzle, stock: [] };
}

/* ============================== CODM 级全配件可视化挂载 ============================== */

function applyAttachments(spec, group, mats, muzzle, mag, kind) {
  const a = spec.attach || {};
  if (!a.muzzle && !a.barrel && !a.underbarrel && !a.magazine && !a.stock && !a.sight) return;
  const isPistol = kind === 'pistol';
  const parts = group.userData.parts || {};
  const bullpup = group.userData.bullpup || null;
  const muzzleY = muzzle.position.y;

  // 1. 枪管伸长/缩短
  const barrelMesh = parts.barrel;
  let tipNow = muzzle.position.z;
  if (barrelMesh && barrelMesh.geometry?.parameters) {
    const geoLen = barrelMesh.geometry.parameters.height;
    if (a.barrel === 'barrelLong') {
      const len = isPistol ? 0.06 : 0.14;
      barrelMesh.scale.y = (geoLen + len) / geoLen;
      barrelMesh.position.z -= len / 2;
      for (const m of parts.brake || []) m.position.z -= len;
    } else if (a.barrel === 'barrelShort') {
      const cut = isPistol ? 0.045 : Math.min(0.10, geoLen * 0.45);
      const scale = Math.max(0.42, (geoLen - cut) / geoLen);
      barrelMesh.scale.y = scale;
      barrelMesh.position.z += (geoLen * (1 - scale)) / 2;
      for (const m of parts.brake || []) m.position.z += geoLen * (1 - scale);
    }
    tipNow = barrelMesh.position.z - (geoLen * barrelMesh.scale.y) / 2;
  }

  // 2. 枪口：消音器 / 多孔战术补偿器
  const hideBrake = () => { for (const m of parts.brake || []) m.visible = false; };
  if (a.muzzle === 'suppressor') {
    hideBrake();
    const len = isPistol ? 0.15 : 0.22;
    const r = isPistol ? 0.023 : 0.031;
    tubeZ(r, r, len, 0, muzzleY, tipNow - len / 2 + 0.014, mats.dark, group, 16);
    tubeZ(r * 1.12, r * 1.12, 0.022, 0, muzzleY, tipNow - 0.004, mats.metal, group, 16);
    tubeZ(r * 1.08, r * 1.08, 0.014, 0, muzzleY, tipNow - len * 0.46, mats.accent, group, 16);
    tubeZ(r * 0.88, r * 1.04, 0.022, 0, muzzleY, tipNow - len + 0.008, mats.metal, group, 16);
    muzzle.position.z = tipNow - len - 0.005;
  } else if (a.muzzle === 'compensator') {
    hideBrake();
    const w = isPistol ? 0.036 : 0.046;
    extrudeSide([
      [-0.082, -w * 0.42], [0, -w * 0.45], [0, w * 0.45], [-0.082, w * 0.38],
    ], w, 0.004, mats.dark, group, [0, muzzleY, tipNow + 0.004]);
    for (const dz of [-0.018, -0.048]) {
      partBox(w * 1.12, 0.008, 0.014, 0, muzzleY + w * 0.44, tipNow + dz, mats.accent, group);
    }
    muzzle.position.z = tipNow - 0.072;
  }

  // 3. 下挂战术握把（垂直握把 / 弧形斜握把）
  if (a.underbarrel) {
    const zGrip = bullpup ? -bullpup.bodyLen / 2 - 0.05
      : ({ rifle: -0.31, sniper: -0.40, lmg: -0.35, shotgun: -0.34, pistol: -0.17 }[kind] ?? -0.31);
    const yGrip = isPistol ? -0.048 : -0.052;
    if (a.underbarrel === 'gripV') {
      partBox(0.042, 0.014, 0.046, 0, yGrip + 0.006, zGrip, mats.metal, group);
      const vg = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.019, 0.105, 12), mats.handguard);
      vg.position.set(0, yGrip - 0.050, zGrip);
      group.add(vg);
      const vCap = new THREE.Mesh(new THREE.CylinderGeometry(0.020, 0.020, 0.012, 12), mats.accent);
      vCap.position.set(0, yGrip - 0.102, zGrip);
      group.add(vCap);
    } else if (a.underbarrel === 'gripA') {
      extrudeSide([
        [-0.052, 0.008], [0.052, 0.008], [0.036, -0.034], [-0.020, -0.046], [-0.048, -0.016],
      ], 0.034, 0.004, mats.handguard, group, [0, yGrip, zGrip]);
    }
  }

  // 4. 扩容弹匣 / 快拔弹匣
  if (a.magazine === 'magExt') {
    if (kind === 'shotgun') {
      tubeZ(0.018, 0.018, 0.36, 0, -0.024, -0.44, mats.metal, group, 10);
      tubeZ(0.022, 0.022, 0.018, 0, -0.024, -0.60, mats.accent, group, 10);
    } else {
      extrudeSide([
        [-0.042, -0.13], [0.042, -0.13], [0.038, -0.24], [-0.046, -0.24],
      ], 0.050, 0.004, mats.dark, mag);
      partBox(0.056, 0.020, 0.092, 0, -0.242, -0.004, mats.accent, mag);
    }
  } else if (a.magazine === 'magQuick' && kind !== 'shotgun') {
    const loop = new THREE.Mesh(new THREE.TorusGeometry(0.022, 0.0045, 6, 14), mats.accent);
    loop.position.set(0, -0.195, -0.02);
    mag.add(loop);
  }

  // 5. 瞄具：CODM 开放全景红点 / 4x ACOG 战术镜
  if (a.sight === 'sightReflex' || a.sight === 'sightScope') {
    for (const m of parts.irons || []) m.visible = false;
    const anchor = parts.sightAnchor || { y: 0.052, z: 0 };
    const baseY = anchor.y + 0.008;
    if (a.sight === 'sightReflex') {
      const W = 0.046, D = 0.050;
      const y0 = baseY + 0.030;
      const DOT_Y = y0 + 0.021;
      partBox(W + 0.006, 0.010, D + 0.006, 0, baseY + 0.005, anchor.z, mats.dark, group);
      partBox(0.026, 0.020, 0.028, 0, baseY + 0.019, anchor.z, mats.dark, group);
      // 薄壁倒角全景镜框（视野极度通透）
      const frame = new THREE.Mesh(new THREE.TorusGeometry(0.022, 0.0032, 6, 20), mats.dark);
      frame.position.set(0, DOT_Y, anchor.z - 0.004);
      group.add(frame);
      const lens = new THREE.Mesh(new THREE.CircleGeometry(0.020, 20), mats.glass);
      lens.position.set(0, DOT_Y, anchor.z - 0.004);
      lens.renderOrder = 3;
      group.add(lens);
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(0.011, 0.0006, 4, 24),
        new THREE.MeshBasicMaterial({ color: 0xff3b2f, transparent: true, opacity: 0.55, depthWrite: false })
      );
      ring.position.set(0, DOT_Y, anchor.z - 0.0055);
      ring.renderOrder = 4;
      group.add(ring);
      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(0.0022, 8, 6),
        new THREE.MeshBasicMaterial({ color: 0xff2a1a })
      );
      dot.position.set(0, DOT_Y, anchor.z - 0.0055);
      dot.renderOrder = 5;
      group.add(dot);
      group.userData.sightDotY = DOT_Y;
    } else {
      const tubeY = baseY + 0.048;
      tubeZ(0.024, 0.022, 0.17, 0, tubeY, anchor.z, mats.dark, group, 14);
      tubeZ(0.032, 0.024, 0.036, 0, tubeY, anchor.z - 0.095, mats.dark, group, 14);
      tubeZ(0.028, 0.028, 0.004, 0, tubeY, anchor.z - 0.112, mats.glass, group, 14);
      tubeZ(0.026, 0.026, 0.008, 0, tubeY, anchor.z - 0.082, mats.accent, group, 14);
      partBox(0.020, 0.036, 0.022, 0, baseY + 0.018, anchor.z + 0.038, mats.metal, group);
      partBox(0.020, 0.036, 0.022, 0, baseY + 0.018, anchor.z - 0.038, mats.metal, group);
    }
  }
}

/* ============================== 对外唯一构建与释放入口 ============================== */

/** 第一人称 3D 战术手套与前臂（仅局内第一视角加载，枪匠预览不遮挡枪身） */
function attachFpsHands(group, spec) {
  const handsRoot = new THREE.Group();
  handsRoot.name = 'FpsHands';
  const gloveMat = new THREE.MeshStandardMaterial({ color: 0x202630, roughness: 0.72, metalness: 0.16 });
  const knuckleMat = new THREE.MeshStandardMaterial({ color: 0x353e4b, roughness: 0.42, metalness: 0.45 });
  const sleeveMat = new THREE.MeshStandardMaterial({ color: 0x2a3444, roughness: 0.80, metalness: 0.10 });
  const gp = group.userData.parts?.gripPivot || { x: 0, y: -0.10, z: 0.12 };
  const isPistol = spec.category === 'PISTOL';
  const isMelee = spec.category === 'MELEE' || spec.melee;

  // 右手（握持握把）+ 右前臂
  const rightHand = new THREE.Group();
  rightHand.position.set(0.022, gp.y + 0.015, gp.z + 0.015);
  const rPalm = new THREE.Mesh(new THREE.CapsuleGeometry(0.032, 0.055, 4, 8), gloveMat);
  rPalm.rotation.x = 0.35;
  const rKnuckle = new THREE.Mesh(new THREE.BoxGeometry(0.068, 0.024, 0.042), knuckleMat);
  rKnuckle.position.set(0, 0.022, -0.022);
  const rArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.036, 0.28, 4, 8), sleeveMat);
  rArm.position.set(0.075, -0.09, 0.17);
  rArm.rotation.set(1.12, 0.28, -0.22);
  rightHand.add(rPalm, rKnuckle, rArm);
  handsRoot.add(rightHand);

  // 左手（托持护木 / 换弹时独立做拆弹匣→装弹匣→拍实→拉栓动作）
  const leftHand = new THREE.Group();
  const lhBase = isMelee
    ? new THREE.Vector3(-0.18, -0.22, 0.18)
    : isPistol
      ? new THREE.Vector3(-0.026, gp.y + 0.005, gp.z - 0.01)
      : new THREE.Vector3(-0.030, -0.052, -0.22);
  leftHand.position.copy(lhBase);
  const lPalm = new THREE.Mesh(new THREE.CapsuleGeometry(0.031, 0.058, 4, 8), gloveMat);
  lPalm.rotation.z = Math.PI / 2;
  const lKnuckle = new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.022, 0.064), knuckleMat);
  lKnuckle.position.set(-0.018, 0.012, 0);
  const lArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.036, 0.32, 4, 8), sleeveMat);
  lArm.position.set(-0.12, -0.10, 0.19);
  lArm.rotation.set(1.05, -0.45, 0.32);
  leftHand.add(lPalm, lKnuckle, lArm);
  handsRoot.add(leftHand);

  group.add(handsRoot);
  group.userData.fpsHands = { root: handsRoot, rightHand, leftHand, lhBase };
}

export function buildWeaponModelFor(spec, opts = {}) {
  const group = new THREE.Group();
  const mats = buildMaterials(spec.model || {});
  const cat = spec.category || 'AR';
  let built, kind;
  if (cat === 'MELEE' || spec.melee) {
    built = buildMeleeModel(spec, group, mats);
    kind = 'melee';
  } else if (cat === 'PISTOL') {
    built = buildPistolModel(spec, group, mats);
    kind = 'pistol';
  } else {
    built = buildLongGun(spec, group, mats);
    kind = cat === 'SR' ? 'sniper' : cat === 'LMG' ? 'lmg' : cat === 'SHOTGUN' ? 'shotgun' : 'rifle';
  }
  applyAttachments(spec, group, mats, built.muzzle, built.mag, kind);
  if (opts?.withHands) attachFpsHands(group, spec);
  const parts = group.userData.parts || {};
  return {
    group,
    mag: built.mag,
    magBaseY: built.mag?.position?.y ?? 0,
    gripPivot: parts.gripPivot || { x: 0, y: -0.105, z: 0.11 },
    muzzle: built.muzzle,
    stock: built.stock || parts.stockMeshes || [],
    irons: parts.irons || [],
    sightAnchor: parts.sightAnchor || null,
    boltMeshes: parts.boltMeshes || [],
    boltBaseZ: parts.boltBaseZ || [],
  };
}

export function disposeModelGroup(root) {
  if (!root) return;
  const geos = new Set();
  const mats = new Set();
  root.traverse((o) => {
    if (o.geometry) geos.add(o.geometry);
    if (o.material) {
      if (Array.isArray(o.material)) o.material.forEach((m) => mats.add(m));
      else mats.add(o.material);
    }
  });
  for (const g of geos) g.dispose();
  for (const m of mats) m.dispose();
}
