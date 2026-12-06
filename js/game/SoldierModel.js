/**
 * SoldierModel —— 3D 战术特种兵角色模型生成器（v0.13.0）
 * ------------------------------------------------------------------
 * 替换旧版纯色方块/圆柱"火柴人"，为 PvE 敌人与 TDM 双方士兵提供统一的
 * 高细节 3D 特种兵模型：
 *   · FAST 战术头盔 + 护目镜反光面罩 + 夜视仪支架 + 战术耳机
 *   · 战术防弹背心（前后插板 + MOLLE 弹匣袋 + 胸挂电台 + 肩甲 + 战术腰带 + 背包）
 *   · 清晰关节四肢（大腿/护膝/小腿/军靴 + 上臂/护肘/前臂/战术手套），支持奔跑摆腿动画
 *   · 高精细度战术步枪 + 精确枪口锚点（muzzle）
 *   · 头部与身体受击判定边界清晰，并保留独立材质实例以支持受击红闪
 */
import * as THREE from 'three';
import { surfaceTextures } from './VisualAssets.js';

function applySoldierDetail(mat, rimHex, kind = 'concrete', strength = 0.36) {
  const tex = surfaceTextures(kind);
  mat.normalMap = tex.normalMap;
  mat.normalScale = new THREE.Vector2(0.32, 0.32);
  mat.roughnessMap = tex.roughnessMap;
  const rimCol = new THREE.Color(rimHex);
  mat.customProgramCacheKey = () => `elts_soldier_rim_${rimHex}_${strength}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = { value: rimCol };
    shader.uniforms.uRimStrength = { value: strength };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRimColor;\nuniform float uRimStrength;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        float eltsRim = pow(1.0 - clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0), 3.2);
        totalEmissiveRadiance += uRimColor * eltsRim * uRimStrength;
      `);
  };
  return mat;
}

const TEAM_PALETTES = {
  red: {
    uniform: 0x6b222c,
    armor: 0x262930,
    vest: 0x34282b,
    accent: 0xff3b5c,
    visor: 0xff4655,
    skin: 0xe8bfa3,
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
    skin: 0xedd0b5,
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
    skin: 0xe6bc9e,
    helmet: 0x292d34,
    boots: 0x181a1e,
    tagStroke: 'rgba(60,10,20,0.92)',
    tagFill: '#ff9fb0',
  },
};

export function buildTacticalSoldier({ team = 'red', name = '', isPvE = false } = {}) {
  const pal = isPvE ? TEAM_PALETTES.pve : (TEAM_PALETTES[team] || TEAM_PALETTES.red);
  const group = new THREE.Group();

  // 独立材质实例：支持单兵受击红闪而不串色，并注入微表面法线与 Fresnel 轮廓光
  const bodyMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.uniform, roughness: 0.72, metalness: 0.12,
  }), pal.accent, 'concrete', 0.34);
  const vestMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.vest, roughness: 0.62, metalness: 0.25,
  }), pal.accent, 'concrete', 0.30);
  const armorMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.armor, roughness: 0.44, metalness: 0.48,
  }), pal.accent, 'metal', 0.38);
  const helmMat = applySoldierDetail(new THREE.MeshStandardMaterial({
    color: pal.helmet, roughness: 0.42, metalness: 0.38,
  }), pal.accent, 'metal', 0.42);
  const headMat = new THREE.MeshStandardMaterial({
    color: pal.skin, roughness: 0.75, metalness: 0.05,
  });
  const darkMat = new THREE.MeshStandardMaterial({
    color: pal.boots, roughness: 0.78, metalness: 0.18,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: pal.accent, emissive: pal.accent, emissiveIntensity: 0.55,
    roughness: 0.3, metalness: 0.5,
  });
  const visorMat = new THREE.MeshStandardMaterial({
    color: pal.visor, emissive: pal.visor, emissiveIntensity: 0.45,
    roughness: 0.12, metalness: 0.88,
  });
  const gunMat = new THREE.MeshStandardMaterial({
    color: 0x2b313a, roughness: 0.42, metalness: 0.68,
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

  /* ==================== 1. 躯干 + 战术防弹背心 ==================== */
  // 作战服内衬躯干
  add(new THREE.BoxGeometry(0.42, 0.58, 0.24), bodyMat, 0, 1.07, 0);
  // 骨盆与战术腰带
  add(new THREE.BoxGeometry(0.40, 0.14, 0.24), armorMat, 0, 0.75, 0);
  add(new THREE.BoxGeometry(0.44, 0.07, 0.28), darkMat, 0, 0.80, 0);
  // 腰带侧挂杂物包与手枪套
  add(new THREE.BoxGeometry(0.08, 0.11, 0.10), vestMat, -0.24, 0.79, 0.02);
  add(new THREE.BoxGeometry(0.07, 0.13, 0.09), darkMat, 0.24, 0.75, -0.02);

  // 防弹插板背心（前后护板 + 侧围）
  add(new THREE.BoxGeometry(0.36, 0.42, 0.07), vestMat, 0, 1.12, -0.14);
  add(new THREE.BoxGeometry(0.36, 0.42, 0.07), vestMat, 0, 1.12, 0.14);
  add(new THREE.BoxGeometry(0.44, 0.30, 0.22), vestMat, 0, 1.08, 0);
  // 胸前 3 个步枪弹匣袋 + 战术电台
  for (const px of [-0.11, 0, 0.11]) {
    add(new THREE.BoxGeometry(0.085, 0.15, 0.055), armorMat, px, 1.04, -0.19);
    add(new THREE.BoxGeometry(0.075, 0.025, 0.06), accentMat, px, 1.10, -0.195);
  }
  // 胸挂对讲机 + 天线
  add(new THREE.BoxGeometry(0.06, 0.11, 0.045), darkMat, -0.15, 1.24, -0.18);
  add(new THREE.CylinderGeometry(0.005, 0.005, 0.22, 6), darkMat, -0.17, 1.38, -0.18);
  // 背后战术小背包
  add(new THREE.BoxGeometry(0.28, 0.36, 0.13), armorMat, 0, 1.13, 0.21);
  add(new THREE.BoxGeometry(0.24, 0.04, 0.02), accentMat, 0, 1.24, 0.28);

  // 左右肩甲（含阵营识别发光条）
  for (const sx of [-1, 1]) {
    add(new THREE.BoxGeometry(0.13, 0.15, 0.22), armorMat, sx * 0.26, 1.29, 0, 0, 0, sx * -0.18);
    add(new THREE.BoxGeometry(0.03, 0.08, 0.14), accentMat, sx * 0.32, 1.29, 0);
  }

  // 战术护颈与脖颈
  add(new THREE.CylinderGeometry(0.085, 0.10, 0.10, 10), darkMat, 0, 1.41, 0);

  /* ==================== 2. 头部 + FAST 战术头盔（清晰爆头判定区） ==================== */
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 1.56, 0);
  group.add(headGroup);

  // 头部与战术面罩下颌
  const head = add(new THREE.SphereGeometry(0.145, 14, 12), headMat, 0, 0, 0, 0, 0, 0, headGroup);
  add(new THREE.CylinderGeometry(0.132, 0.115, 0.10, 12), darkMat, 0, -0.06, -0.015, 0, 0, 0, headGroup);

  // FAST 战术头盔主壳（高切耳部设计）
  add(new THREE.SphereGeometry(0.168, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.56), helmMat, 0, 0.025, 0.005, 0, 0, 0, headGroup);
  // 头盔前檐 + 夜视仪金属支架（NVG Shroud）
  add(new THREE.BoxGeometry(0.22, 0.024, 0.09), helmMat, 0, 0.085, -0.145, 0.12, 0, 0, headGroup);
  add(new THREE.BoxGeometry(0.065, 0.065, 0.035), armorMat, 0, 0.115, -0.165, -0.15, 0, 0, headGroup);
  // 反光战术护目镜（高饱和阵营光感）
  add(new THREE.BoxGeometry(0.23, 0.072, 0.055), visorMat, 0, 0.025, -0.138, 0, 0, 0, headGroup);
  add(new THREE.BoxGeometry(0.245, 0.084, 0.035), armorMat, 0, 0.025, -0.122, 0, 0, 0, headGroup);
  // 双侧战术降噪耳机（ComTac）+ 头顶阵营 IFF 识别灯
  for (const sx of [-1, 1]) {
    add(new THREE.CylinderGeometry(0.048, 0.048, 0.04, 10), armorMat, sx * 0.165, 0.0, 0.01, 0, 0, Math.PI / 2, headGroup);
  }
  add(new THREE.BoxGeometry(0.11, 0.032, 0.13), accentMat, 0, 0.195, 0.01, 0, 0, 0, headGroup);

  /* ==================== 3. 关节双腿（大腿 + 护膝 + 小腿 + 军靴） ==================== */
  const buildLeg = (side) => {
    const leg = new THREE.Group();
    leg.position.set(side * 0.135, 0.72, 0);
    // 髋关节球
    add(new THREE.SphereGeometry(0.085, 8, 8), bodyMat, 0, -0.02, 0, 0, 0, 0, leg);
    // 大腿
    add(new THREE.CylinderGeometry(0.085, 0.072, 0.34, 10), bodyMat, 0, -0.19, 0, 0, 0, 0, leg);
    // 膝关节护膝（立体硬壳）
    add(new THREE.BoxGeometry(0.10, 0.11, 0.065), armorMat, 0, -0.37, -0.055, 0, 0, 0, leg);
    add(new THREE.SphereGeometry(0.068, 8, 8), darkMat, 0, -0.37, 0, 0, 0, 0, leg);
    // 小腿
    add(new THREE.CylinderGeometry(0.068, 0.058, 0.28, 10), bodyMat, 0, -0.52, 0, 0, 0, 0, leg);
    // 战术军靴（鞋帮 + 鞋底前伸）
    add(new THREE.BoxGeometry(0.125, 0.11, 0.22), darkMat, 0, -0.665, -0.045, 0, 0, 0, leg);
    group.add(leg);
    return leg;
  };
  const legL = buildLeg(-1);
  const legR = buildLeg(1);

  /* ==================== 4. 关节双臂（上臂 + 护肘 + 前臂 + 战术手套） ==================== */
  const armL = new THREE.Group();
  armL.position.set(-0.27, 1.26, -0.02);
  add(new THREE.SphereGeometry(0.068, 8, 8), bodyMat, 0, 0, 0, 0, 0, 0, armL);
  add(new THREE.CylinderGeometry(0.062, 0.054, 0.26, 8), bodyMat, 0.02, -0.11, -0.08, -0.62, 0, 0.18, armL);
  add(new THREE.BoxGeometry(0.08, 0.085, 0.08), armorMat, 0.06, -0.20, -0.17, 0, 0, 0, armL);
  add(new THREE.CylinderGeometry(0.052, 0.045, 0.24, 8), bodyMat, 0.16, -0.20, -0.30, -1.35, 0, -0.52, armL);
  add(new THREE.BoxGeometry(0.075, 0.075, 0.09), darkMat, 0.27, -0.20, -0.40, 0, 0, 0, armL);
  group.add(armL);

  const armR = new THREE.Group();
  armR.position.set(0.27, 1.26, -0.02);
  add(new THREE.SphereGeometry(0.068, 8, 8), bodyMat, 0, 0, 0, 0, 0, 0, armR);
  add(new THREE.CylinderGeometry(0.062, 0.054, 0.26, 8), bodyMat, -0.02, -0.12, -0.07, -0.55, 0, -0.12, armR);
  add(new THREE.BoxGeometry(0.08, 0.085, 0.08), armorMat, -0.04, -0.21, -0.15, 0, 0, 0, armR);
  add(new THREE.CylinderGeometry(0.052, 0.045, 0.22, 8), bodyMat, -0.09, -0.20, -0.25, -1.25, 0, 0.28, armR);
  add(new THREE.BoxGeometry(0.075, 0.075, 0.085), darkMat, -0.14, -0.19, -0.32, 0, 0, 0, armR);
  group.add(armR);

  /* ==================== 5. 战术步枪 + 枪口挂点 ==================== */
  const gun = new THREE.Group();
  gun.position.set(0.11, 1.09, -0.34);
  add(new THREE.BoxGeometry(0.068, 0.095, 0.36), gunMat, 0, 0, 0, 0, 0, 0, gun);
  add(new THREE.BoxGeometry(0.058, 0.072, 0.24), armorMat, 0, 0.005, -0.28, 0, 0, 0, gun);
  add(new THREE.CylinderGeometry(0.015, 0.015, 0.26, 8), gunMat, 0, 0.01, -0.48, Math.PI / 2, 0, 0, gun);
  add(new THREE.BoxGeometry(0.044, 0.14, 0.068), darkMat, 0, -0.10, -0.06, 0.22, 0, 0, gun);
  add(new THREE.BoxGeometry(0.052, 0.085, 0.18), darkMat, 0, -0.01, 0.24, 0, 0, 0, gun);
  add(new THREE.BoxGeometry(0.042, 0.048, 0.075), armorMat, 0, 0.072, -0.02, 0, 0, 0, gun);
  group.add(gun);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0.11, 1.10, -0.96);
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

  // 姿态动画与受击闪烁兼容结构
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
  };
  return group;
}

/** 驱动特种兵迈步摆腿动画（在 Enemies / TeamCombat update 中调用） */
export function animateSoldierStride(group, speed, dt, crouchVis = 0) {
  const limbs = group?.userData?.limbs;
  if (!limbs) return;
  const moving = speed > 0.35;
  if (moving) {
    group.userData.walkPhase = (group.userData.walkPhase || 0) + dt * Math.min(13, speed * 1.9);
  }
  const amp = moving ? (0.48 * (1 - crouchVis * 0.45)) : 0;
  const targetL = Math.sin(group.userData.walkPhase || 0) * amp;
  const targetR = -targetL;
  const k = Math.min(1, dt * 14);
  limbs.legL.rotation.x += (targetL - limbs.legL.rotation.x) * k;
  limbs.legR.rotation.x += (targetR - limbs.legR.rotation.x) * k;
}
