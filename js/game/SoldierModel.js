/**
 * SoldierModel —— 次世代 3D 战术特种兵角色模型生成器
 * ------------------------------------------------------------------
 * 全面重塑几何与材质：
 *   · 倒角防弹插板、弧形肩甲、护膝/护肘硬壳（beveledBox 缓存复用）
 *   · CapsuleGeometry 肌肉线条四肢与关节球过渡
 *   · FAST 战术头盔 + 双筒全景夜视仪(NVG) + 虹彩光学护目镜 + 战术透气面罩 + ComTac 耳机麦克风
 *   · 高细节战术步枪（倒角机匣 + 战术护木 + 消音器 + 全息红点瞄具 + 弧形弹匣）
 *   · 凯夫拉织物/拉丝金属法线 + Fresnel 阵营轮廓光 + 全身呼吸与端枪迈步律动动画
 */
import * as THREE from 'three';
import { surfaceTextures } from './VisualAssets.js';

const TEAM_PALETTES = {
  red: {
    uniform: 0x6b222c,
    armor: 0x262930,
    vest: 0x34282b,
    accent: 0xff3b5c,
    visor: 0xff4655,
    skin: 0xdcb094,
    helmet: 0x2d3138,
    boots: 0x1a1c20,
    tagStroke: 'rgba(60,10,20,0.92)',
    tagFill: '#ff9fb0',
  },
  blue: {
    uniform: 0x1e4b7a,
    armor: 0x252c36,
    vest: 0x273545,
    accent: 0x38bdf8,
    visor: 0x00e5ff,
    skin: 0xe3be9f,
    helmet: 0x2a3442,
    boots: 0x191d24,
    tagStroke: 'rgba(10,30,55,0.92)',
    tagFill: '#8fd0ff',
  },
  pve: {
    uniform: 0x7c1d2a,
    armor: 0x23262c,
    vest: 0x3a2626,
    accent: 0xff4655,
    visor: 0xff5a36,
    skin: 0xd9ac8e,
    helmet: 0x292d34,
    boots: 0x181a1e,
    tagStroke: 'rgba(60,10,20,0.92)',
    tagFill: '#ff9fb0',
  },
};

const _bevelGeoCache = new Map();
function beveledBox(w, h, d, r = 0.012) {
  const key = `${w}|${h}|${d}|${r}`;
  if (_bevelGeoCache.has(key)) return _bevelGeoCache.get(key);
  const cr = Math.min(r, w * 0.35, h * 0.35, d * 0.35);
  const s = new THREE.Shape();
  const hw = w / 2 - cr;
  const hh = h / 2 - cr;
  s.moveTo(-hw, -h / 2);
  s.lineTo(hw, -h / 2);
  s.quadraticCurveTo(w / 2, -h / 2, w / 2, -hh);
  s.lineTo(w / 2, hh);
  s.quadraticCurveTo(w / 2, h / 2, hw, h / 2);
  s.lineTo(-hw, h / 2);
  s.quadraticCurveTo(-w / 2, h / 2, -w / 2, hh);
  s.lineTo(-w / 2, -hh);
  s.quadraticCurveTo(-w / 2, -h / 2, -hw, -h / 2);
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: Math.max(0.006, d - cr * 2),
    bevelEnabled: cr > 0.002,
    bevelThickness: cr,
    bevelSize: cr,
    bevelSegments: 2,
    curveSegments: 4,
  });
  geo.center();
  _bevelGeoCache.set(key, geo);
  return geo;
}

function applySoldierDetail(mat, rimHex, kind = 'concrete', strength = 0.36) {
  const tex = surfaceTextures(kind);
  mat.normalMap = tex.normalMap;
  mat.normalScale = new THREE.Vector2(kind === 'metal' ? 0.24 : 0.36, kind === 'metal' ? 0.24 : 0.36);
  mat.roughnessMap = tex.roughnessMap;
  const rimCol = new THREE.Color(rimHex);
  mat.customProgramCacheKey = () => `elts_soldier_rim_${rimHex}_${strength}_${mat.isMeshPhysicalMaterial ? 'p' : 's'}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = { value: rimCol };
    shader.uniforms.uRimStrength = { value: strength };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRimColor;\nuniform float uRimStrength;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        float eltsRim = pow(1.0 - clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0), 3.0);
        totalEmissiveRadiance += uRimColor * eltsRim * uRimStrength;
      `);
  };
  return mat;
}

export function buildTacticalSoldier({ team = 'red', name = '', isPvE = false } = {}) {
  const pal = isPvE ? TEAM_PALETTES.pve : (TEAM_PALETTES[team] || TEAM_PALETTES.red);
  const group = new THREE.Group();

  // 独立材质实例：支持单兵受击红闪而不串色，同时融合微表面与物理光学反射
  const bodyMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.uniform, roughness: 0.76, metalness: 0.08, envMapIntensity: 0.65,
  }), pal.accent, 'concrete', 0.32);

  const vestMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.vest, roughness: 0.64, metalness: 0.22, envMapIntensity: 0.78,
  }), pal.accent, 'concrete', 0.30);

  const armorMat = applySoldierDetail(new THREE.MeshPhysicalMaterial({
    color: pal.armor, roughness: 0.36, metalness: 0.56,
    clearcoat: 0.35, clearcoatRoughness: 0.28, envMapIntensity: 1.15,
  }), pal.accent, 'metal', 0.40);

  const helmMat = applySoldierDetail(new THREE.MeshPhysicalMaterial({
    color: pal.helmet, roughness: 0.34, metalness: 0.42,
    clearcoat: 0.42, clearcoatRoughness: 0.24, envMapIntensity: 1.2,
  }), pal.accent, 'metal', 0.44);

  const headMat = new THREE.MeshStandardMaterial({
    color: pal.skin, roughness: 0.62, metalness: 0.02, envMapIntensity: 0.55,
  });

  const darkMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.boots, roughness: 0.70, metalness: 0.22, envMapIntensity: 0.72,
  }), pal.accent, 'concrete', 0.18);

  const accentMat = new THREE.MeshStandardMaterial({
    color: pal.accent, emissive: pal.accent, emissiveIntensity: 1.35,
    roughness: 0.22, metalness: 0.6,
  });

  const visorMat = new THREE.MeshPhysicalMaterial({
    color: pal.visor, emissive: pal.visor, emissiveIntensity: 0.75,
    roughness: 0.04, metalness: 0.94, clearcoat: 1.0, clearcoatRoughness: 0.05,
    iridescence: 0.85, iridescenceIOR: 1.3, envMapIntensity: 1.8,
  });

  const nvgLensMat = new THREE.MeshPhysicalMaterial({
    color: 0x10b981, emissive: 0x34d399, emissiveIntensity: 1.5,
    roughness: 0.04, metalness: 0.9, clearcoat: 1.0,
  });

  const gunMat = new THREE.MeshPhysicalMaterial({
    color: 0x222730, roughness: 0.28, metalness: 0.82,
    clearcoat: 0.35, clearcoatRoughness: 0.22, envMapIntensity: 1.35,
  });

  const add = (geo, mat, x, y, z, rx = 0, ry = 0, rz = 0, parent = group) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rx || ry || rz) m.rotation.set(rx, ry, rz);
    m.castShadow = true;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  /* ==================== 1. 躯干 + 战术防弹插板背心 ==================== */
  add(beveledBox(0.40, 0.56, 0.23, 0.03), bodyMat, 0, 1.07, 0);
  // 骨盆护裆与战术腰封
  add(beveledBox(0.39, 0.14, 0.23, 0.025), armorMat, 0, 0.75, 0);
  add(beveledBox(0.43, 0.075, 0.27, 0.015), darkMat, 0, 0.80, 0);
  // 腿挂战术快拔枪套与腰侧杂物包
  add(beveledBox(0.085, 0.12, 0.10, 0.014), vestMat, -0.235, 0.79, 0.02);
  add(beveledBox(0.075, 0.15, 0.095, 0.014), armorMat, 0.235, 0.73, -0.02);

  // 雕塑感前/后防弹插板（带切角斜肩）
  add(beveledBox(0.35, 0.42, 0.065, 0.02), vestMat, 0, 1.12, -0.145);
  add(beveledBox(0.35, 0.42, 0.065, 0.02), vestMat, 0, 1.12, 0.145);
  add(beveledBox(0.43, 0.30, 0.21, 0.02), vestMat, 0, 1.08, 0);
  // 胸前 3 个倒角步枪弹匣袋 + 战术荧光标识条
  for (const px of [-0.105, 0, 0.105]) {
    add(beveledBox(0.082, 0.145, 0.055, 0.01), armorMat, px, 1.03, -0.195);
    add(beveledBox(0.068, 0.020, 0.06, 0.004), accentMat, px, 1.095, -0.20);
  }
  // 胸挂战术电台 + 软鞭天线
  add(beveledBox(0.06, 0.11, 0.045, 0.008), darkMat, -0.15, 1.24, -0.185);
  add(new THREE.CylinderGeometry(0.004, 0.006, 0.24, 6), darkMat, -0.17, 1.38, -0.185);
  // 背后战术突击背包 + 识别荧光条
  add(beveledBox(0.28, 0.36, 0.13, 0.025), armorMat, 0, 1.13, 0.21);
  add(beveledBox(0.22, 0.032, 0.024, 0.006), accentMat, 0, 1.24, 0.28);

  // 弧形复合肩甲 + 阵营肩灯
  for (const sx of [-1, 1]) {
    add(beveledBox(0.13, 0.155, 0.21, 0.025), armorMat, sx * 0.26, 1.29, 0, 0, 0, sx * -0.22);
    add(beveledBox(0.026, 0.085, 0.13, 0.006), accentMat, sx * 0.322, 1.29, 0, 0, 0, sx * -0.22);
  }

  // 战术护颈
  add(new THREE.CylinderGeometry(0.085, 0.105, 0.10, 12), darkMat, 0, 1.41, 0);

  /* ==================== 2. 头部 + FAST 战术头盔 + 双筒夜视仪 ==================== */
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 1.56, 0);
  group.add(headGroup);

  const head = add(new THREE.SphereGeometry(0.145, 16, 14), headMat, 0, 0, 0, 0, 0, 0, headGroup);
  // 战术透气面罩（包裹下半脸）
  add(new THREE.CylinderGeometry(0.134, 0.116, 0.105, 14), darkMat, 0, -0.058, -0.015, 0, 0, 0, headGroup);
  add(beveledBox(0.09, 0.055, 0.04, 0.01), armorMat, 0, -0.055, -0.13, 0.15, 0, 0, headGroup);

  // FAST 战术头盔主壳 + 导轨
  add(new THREE.SphereGeometry(0.170, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.56), helmMat, 0, 0.025, 0.005, 0, 0, 0, headGroup);
  add(beveledBox(0.21, 0.026, 0.09, 0.008), helmMat, 0, 0.088, -0.142, 0.12, 0, 0, headGroup);
  // NVG 金属支架 + 双筒夜视仪（微微上扬的战术戒备姿态）
  add(beveledBox(0.068, 0.068, 0.036, 0.008), armorMat, 0, 0.118, -0.165, -0.15, 0, 0, headGroup);
  add(beveledBox(0.13, 0.024, 0.045, 0.006), armorMat, 0, 0.155, -0.185, 0.25, 0, 0, headGroup);
  for (const nx of [-0.036, 0.036]) {
    add(new THREE.CylinderGeometry(0.022, 0.025, 0.095, 10), armorMat, nx, 0.145, -0.215, Math.PI / 2 - 0.22, 0, 0, headGroup);
    add(new THREE.CylinderGeometry(0.018, 0.018, 0.012, 10), nvgLensMat, nx, 0.135, -0.262, Math.PI / 2 - 0.22, 0, 0, headGroup);
  }

  // 全景虹彩反光护目镜 + 镜框
  add(beveledBox(0.228, 0.068, 0.052, 0.012), visorMat, 0, 0.025, -0.138, 0, 0, 0, headGroup);
  add(beveledBox(0.244, 0.082, 0.036, 0.012), armorMat, 0, 0.025, -0.122, 0, 0, 0, headGroup);

  // 双侧 ComTac 降噪耳机 + 麦克风杆 + 头顶 IFF 频闪灯
  for (const sx of [-1, 1]) {
    add(new THREE.CylinderGeometry(0.048, 0.048, 0.042, 12), armorMat, sx * 0.165, 0.0, 0.01, 0, 0, Math.PI / 2, headGroup);
  }
  add(new THREE.CylinderGeometry(0.004, 0.004, 0.11, 6), darkMat, -0.15, -0.04, -0.06, 1.35, 0, 0.45, headGroup);
  add(beveledBox(0.09, 0.026, 0.11, 0.006), accentMat, 0, 0.195, 0.01, 0, 0, 0, headGroup);

  /* ==================== 3. 胶囊体关节双腿（肌肉感大腿/小腿 + 护膝 + 军靴） ==================== */
  const buildLeg = (side) => {
    const leg = new THREE.Group();
    leg.position.set(side * 0.135, 0.72, 0);
    add(new THREE.SphereGeometry(0.086, 10, 10), bodyMat, 0, -0.02, 0, 0, 0, 0, leg);
    add(new THREE.CapsuleGeometry(0.074, 0.20, 6, 10), bodyMat, 0, -0.19, 0, 0, 0, 0, leg);
    // 立体倒角护膝
    add(beveledBox(0.105, 0.115, 0.065, 0.018), armorMat, 0, -0.37, -0.058, 0, 0, 0, leg);
    add(new THREE.SphereGeometry(0.068, 10, 10), darkMat, 0, -0.37, 0, 0, 0, 0, leg);
    add(new THREE.CapsuleGeometry(0.060, 0.18, 6, 10), bodyMat, 0, -0.52, 0, 0, 0, 0, leg);
    // 战术军靴（鞋帮 + 鞋底前伸）
    add(beveledBox(0.124, 0.105, 0.22, 0.02), darkMat, 0, -0.665, -0.045, 0, 0, 0, leg);
    group.add(leg);
    return leg;
  };
  const legL = buildLeg(-1);
  const legR = buildLeg(1);

  /* ==================== 4. 胶囊体关节双臂 ==================== */
  const armL = new THREE.Group();
  armL.position.set(-0.27, 1.26, -0.02);
  add(new THREE.SphereGeometry(0.068, 10, 10), bodyMat, 0, 0, 0, 0, 0, 0, armL);
  add(new THREE.CapsuleGeometry(0.056, 0.16, 6, 10), bodyMat, 0.02, -0.11, -0.08, -0.62, 0, 0.18, armL);
  add(beveledBox(0.082, 0.088, 0.082, 0.016), armorMat, 0.06, -0.20, -0.17, 0, 0, 0, armL);
  add(new THREE.CapsuleGeometry(0.048, 0.15, 6, 10), bodyMat, 0.16, -0.20, -0.30, -1.35, 0, -0.52, armL);
  add(beveledBox(0.075, 0.075, 0.09, 0.014), darkMat, 0.27, -0.20, -0.40, 0, 0, 0, armL);
  group.add(armL);

  const armR = new THREE.Group();
  armR.position.set(0.27, 1.26, -0.02);
  add(new THREE.SphereGeometry(0.068, 10, 10), bodyMat, 0, 0, 0, 0, 0, 0, armR);
  add(new THREE.CapsuleGeometry(0.056, 0.16, 6, 10), bodyMat, -0.02, -0.12, -0.07, -0.55, 0, -0.12, armR);
  add(beveledBox(0.082, 0.088, 0.082, 0.016), armorMat, -0.04, -0.21, -0.15, 0, 0, 0, armR);
  add(new THREE.CapsuleGeometry(0.048, 0.14, 6, 10), bodyMat, -0.09, -0.20, -0.25, -1.25, 0, 0.28, armR);
  add(beveledBox(0.075, 0.075, 0.085, 0.014), darkMat, -0.14, -0.19, -0.32, 0, 0, 0, armR);
  group.add(armR);

  /* ==================== 5. 高精战术步枪 + 消音器 + 全息瞄具 ==================== */
  const gun = new THREE.Group();
  gun.position.set(0.11, 1.09, -0.34);
  add(beveledBox(0.068, 0.094, 0.36, 0.01), gunMat, 0, 0, 0, 0, 0, 0, gun);
  add(beveledBox(0.056, 0.070, 0.24, 0.008), armorMat, 0, 0.005, -0.28, 0, 0, 0, gun);
  // 枪管 + 战术消音器
  add(new THREE.CylinderGeometry(0.014, 0.014, 0.18, 10), gunMat, 0, 0.01, -0.44, Math.PI / 2, 0, 0, gun);
  add(new THREE.CylinderGeometry(0.022, 0.022, 0.16, 12), darkMat, 0, 0.01, -0.57, Math.PI / 2, 0, 0, gun);
  // 弧形弹匣 + 枪托 + 全息瞄准镜框
  add(beveledBox(0.042, 0.15, 0.068, 0.008), darkMat, 0, -0.10, -0.06, 0.22, 0, 0, gun);
  add(beveledBox(0.052, 0.085, 0.18, 0.012), darkMat, 0, -0.01, 0.24, 0, 0, 0, gun);
  add(beveledBox(0.044, 0.050, 0.078, 0.008), armorMat, 0, 0.072, -0.02, 0, 0, 0, gun);
  add(new THREE.BoxGeometry(0.026, 0.024, 0.008), visorMat, 0, 0.075, -0.02, 0, 0, 0, gun);
  group.add(gun);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0.11, 1.10, -1.00);
  group.add(muzzle);

  /* ==================== 6. 头顶名牌（TDM 模式） ==================== */
  if (name) {
    const cv = document.createElement('canvas');
    cv.width = 256;
    cv.height = 64;
    const ctx = cv.getContext('2d');
    ctx.font = 'bold 40px "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 7;
    ctx.strokeStyle = pal.tagStroke;
    ctx.fillStyle = pal.tagFill;
    ctx.strokeText(name, 128, 34);
    ctx.fillText(name, 128, 34);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: true, transparent: true }));
    tag.scale.set(0.9, 0.225, 1);
    tag.position.set(0, 2.04, 0);
    group.add(tag);
  }

  const poseParts = group.children
    .filter((o) => o !== muzzle && o !== legL && o !== legR)
    .map((o) => ({ obj: o, baseY: o.position.y, baseRotX: o.rotation.x }));

  group.userData = {
    bodyMat,
    headMat,
    vestMat,
    armorMat,
    darkMat,
    gunMat,
    head,
    headGroup,
    muzzle,
    poseParts,
    muzzleBaseY: muzzle.position.y,
    limbs: { legL, legR, armL, armR, gun },
    walkPhase: 0,
    idlePhase: Math.random() * Math.PI * 2,
  };
  return group;
}

/** 驱动特种兵全身动画：迈步摆腿 + 端枪手臂微晃 + 待机战术呼吸起伏 */
export function animateSoldierStride(group, speed, dt, crouchVis = 0) {
  const ud = group?.userData;
  const limbs = ud?.limbs;
  if (!limbs) return;
  const moving = speed > 0.35;
  ud.idlePhase = (ud.idlePhase || 0) + dt * 2.2;

  if (moving) {
    ud.walkPhase = (ud.walkPhase || 0) + dt * Math.min(13, speed * 1.9);
  }

  const phase = ud.walkPhase || 0;
  const amp = moving ? (0.48 * (1 - crouchVis * 0.45)) : 0;
  const targetL = Math.sin(phase) * amp;
  const targetR = -targetL;
  const k = Math.min(1, dt * 14);

  limbs.legL.rotation.x += (targetL - limbs.legL.rotation.x) * k;
  limbs.legR.rotation.x += (targetR - limbs.legR.rotation.x) * k;

  // 端枪双臂与步枪随步伐律动 + 静止时呼吸微起伏
  const breath = Math.sin(ud.idlePhase) * 0.012;
  const gunBobY = moving ? Math.abs(Math.sin(phase)) * 0.022 : breath;
  const gunSwayZ = moving ? Math.cos(phase) * 0.028 : 0;
  const armSwing = moving ? Math.sin(phase) * 0.08 : breath * 1.5;

  limbs.gun.position.y += ((1.09 + gunBobY - crouchVis * 0.35) - limbs.gun.position.y) * k;
  limbs.gun.rotation.z += (gunSwayZ - limbs.gun.rotation.z) * k;
  limbs.armL.rotation.x += (armSwing - limbs.armL.rotation.x) * k;
  limbs.armR.rotation.x += (-armSwing * 0.7 - limbs.armR.rotation.x) * k;
}
