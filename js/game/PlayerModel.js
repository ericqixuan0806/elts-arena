/**
 * PlayerModel —— 推翻重做的高精度第三人称特勤干员 3D 模型（v2.0.0）
 * ------------------------------------------------------------------
 * 彻底告别方块人：采用流线倒角护甲、曲面战术头盔与全景反光面罩、
 * 雕塑级胸挂防弹插板、弧形肩甲、腿挂枪套、关节护膝与军靴，
 * 并直接挂载当前装备的 WeaponModels 3D 枪械用于大厅主舞台展示（局内不渲染）。
 */
import * as THREE from 'three';
import { surfaceTextures } from './VisualAssets.js';

function applyOperatorRim(mat, rimHex, texKind = null, strength = 0.42) {
  if (texKind) {
    const tex = surfaceTextures(texKind);
    mat.normalMap = tex.normalMap;
    mat.normalScale = new THREE.Vector2(texKind === 'metal' ? 0.22 : 0.34, texKind === 'metal' ? 0.22 : 0.34);
    mat.roughnessMap = tex.roughnessMap;
  }
  const rimCol = new THREE.Color(rimHex);
  mat.customProgramCacheKey = () => `elts_op_rim_${rimHex}_${strength}_${mat.isMeshPhysicalMaterial ? 'p' : 's'}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uOpRimColor = { value: rimCol };
    shader.uniforms.uOpRimStrength = { value: strength };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uOpRimColor;\nuniform float uOpRimStrength;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        float opRim = pow(1.0 - clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0), 3.0);
        totalEmissiveRadiance += uOpRimColor * opRim * uOpRimStrength;
      `);
  };
  return mat;
}

const SKIN_THEMES = {
  default: { suit: 0x1c2533, armor: 0x334155, plate: 0x111827, accent: 0xc9ff3f, visor: 0x38bdf8, metal: 0x94a3b8 },
  neon:    { suit: 0x0a192f, armor: 0x112d4e, plate: 0x071324, accent: 0x00f5ff, visor: 0x00ffc8, metal: 0xd6ffff },
  royal:   { suit: 0x24123b, armor: 0x3e1f68, plate: 0x160a26, accent: 0xffd86b, visor: 0xc46bff, metal: 0xffe89e },
  dragon:  { suit: 0x2d1d0c, armor: 0x5c3a12, plate: 0x1c1207, accent: 0xffc83d, visor: 0xff9d2e, metal: 0xfff0a8 },
  chaos:   { suit: 0x181122, armor: 0x2e1a44, plate: 0x0d0814, accent: 0xff2a85, visor: 0xc04dff, metal: 0xffc266 },
};

function beveledPlate(w, h, d, r, mat) {
  const s = new THREE.Shape();
  const hw = w / 2 - r, hh = h / 2 - r;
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
    depth: Math.max(0.01, d - 0.016),
    bevelEnabled: true,
    bevelThickness: 0.008,
    bevelSize: 0.008,
    bevelSegments: 2,
    curveSegments: 6,
  });
  geo.center();
  return new THREE.Mesh(geo, mat);
}

export function createPlayerThirdPersonModel({ skinTheme = 'default', withPedestal = true } = {}) {
  const theme = SKIN_THEMES[skinTheme] || SKIN_THEMES.default;
  const root = new THREE.Group();
  root.name = 'EliteOperatorV2';

  const character = new THREE.Group();
  root.add(character);

  const mats = {
    suit: applyOperatorRim(new THREE.MeshStandardMaterial({
      color: theme.suit, roughness: 0.68, metalness: 0.16, envMapIntensity: 0.75,
    }), theme.accent, 'concrete', 0.28),
    armor: applyOperatorRim(new THREE.MeshPhysicalMaterial({
      color: theme.armor, roughness: 0.26, metalness: 0.72,
      clearcoat: 0.48, clearcoatRoughness: 0.20, envMapIntensity: 1.35,
    }), theme.accent, 'metal', 0.42),
    plate: applyOperatorRim(new THREE.MeshPhysicalMaterial({
      color: theme.plate, roughness: 0.38, metalness: 0.56,
      clearcoat: 0.32, clearcoatRoughness: 0.26, envMapIntensity: 1.15,
    }), theme.accent, 'metal', 0.34),
    metal: applyOperatorRim(new THREE.MeshPhysicalMaterial({
      color: theme.metal, roughness: 0.16, metalness: 0.92,
      clearcoat: 0.55, clearcoatRoughness: 0.14, envMapIntensity: 1.55,
    }), theme.visor, 'metal', 0.38),
    accent: new THREE.MeshStandardMaterial({
      color: theme.accent, emissive: theme.accent, emissiveIntensity: 1.45, roughness: 0.18, metalness: 0.70,
    }),
    visor: new THREE.MeshPhysicalMaterial({
      color: theme.visor, emissive: theme.visor, emissiveIntensity: 0.95,
      roughness: 0.04, metalness: 0.96, clearcoat: 1.0, clearcoatRoughness: 0.04,
      iridescence: 0.9, iridescenceIOR: 1.33, envMapIntensity: 1.9,
    }),
  };

  const place = (mesh, x, y, z, rx = 0, ry = 0, rz = 0, parent = character) => {
    mesh.position.set(x, y, z);
    if (rx || ry || rz) mesh.rotation.set(rx, ry, rz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };

  /* -------------------- 1. 雕塑级上半身战甲 -------------------- */
  const upperBody = new THREE.Group();
  upperBody.position.set(0, 0.92, 0);
  character.add(upperBody);

  // 流线型倒角胸甲 + 腹肌分段护甲 + 背部动力包
  place(new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.16, 0.48, 14), mats.suit), 0, 0.22, 0, 0, 0, 0, upperBody);
  place(beveledPlate(0.36, 0.34, 0.12, 0.05, mats.armor), 0, 0.28, -0.10, -0.06, 0, 0, upperBody);
  place(beveledPlate(0.34, 0.36, 0.12, 0.05, mats.armor), 0, 0.27,  0.10,  0.05, 0, 0, upperBody);
  // 胸口 V 型高饱和战术能量条 + 3 联装弹匣袋
  place(beveledPlate(0.24, 0.032, 0.03, 0.01, mats.accent), 0, 0.37, -0.168, 0, 0, 0, upperBody);
  for (const px of [-0.10, 0, 0.10]) {
    place(beveledPlate(0.078, 0.135, 0.055, 0.014, mats.plate), px, 0.13, -0.168, 0, 0, 0, upperBody);
    place(beveledPlate(0.055, 0.018, 0.062, 0.005, mats.metal), px, 0.18, -0.172, 0, 0, 0, upperBody);
  }
  // 背后紧凑战术背包 + 双能量散热条 + 通讯天线
  place(beveledPlate(0.26, 0.34, 0.13, 0.04, mats.plate), 0, 0.26, 0.19, 0, 0, 0, upperBody);
  place(beveledPlate(0.035, 0.22, 0.03, 0.01, mats.accent), -0.08, 0.26, 0.26, 0, 0, 0, upperBody);
  place(beveledPlate(0.035, 0.22, 0.03, 0.01, mats.accent),  0.08, 0.26, 0.26, 0, 0, 0, upperBody);
  place(new THREE.Mesh(new THREE.CylinderGeometry(0.005, 0.006, 0.26, 6), mats.metal), -0.12, 0.50, 0.18, -0.12, 0, 0.08, upperBody);

  // 曲面弧形肩甲（多层斜切）
  for (const sx of [-1, 1]) {
    place(new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 10, 0, Math.PI * 2, 0, Math.PI * 0.6), mats.armor), sx * 0.25, 0.41, 0, 0, 0, sx * -0.45, upperBody);
    place(beveledPlate(0.028, 0.09, 0.12, 0.008, mats.accent), sx * 0.33, 0.39, 0, 0, 0, sx * -0.25, upperBody);
  }

  /* -------------------- 2. 流线型特勤头盔 + 全景反光面罩 -------------------- */
  const headRig = new THREE.Group();
  headRig.position.set(0, 0.64, 0);
  upperBody.add(headRig);

  place(new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.092, 0.10, 12), mats.plate), 0, -0.11, 0, 0, 0, 0, headRig);
  place(new THREE.Mesh(new THREE.SphereGeometry(0.148, 20, 16), mats.armor), 0, 0.02, 0, 0, 0, 0, headRig);
  // 曲面全景反光 HUD 面罩
  place(new THREE.Mesh(new THREE.SphereGeometry(0.153, 18, 12, -Math.PI * 0.36, Math.PI * 0.72, Math.PI * 0.28, Math.PI * 0.36), mats.visor), 0, 0.02, -0.008, 0, Math.PI, 0, headRig);
  // 下颌战术呼吸护面 + 头顶导轨与光带 + 降噪耳机
  place(beveledPlate(0.15, 0.075, 0.11, 0.02, mats.plate), 0, -0.06, -0.095, 0.18, 0, 0, headRig);
  place(beveledPlate(0.055, 0.026, 0.22, 0.01, mats.metal), 0, 0.165, -0.01, 0, 0, 0, headRig);
  place(beveledPlate(0.026, 0.014, 0.15, 0.005, mats.accent), 0, 0.182, -0.01, 0, 0, 0, headRig);
  for (const sx of [-1, 1]) {
    place(new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.048, 0.042, 12), mats.plate), sx * 0.155, 0.0, 0.01, 0, 0, Math.PI / 2, headRig);
    place(new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.048, 10), mats.accent), sx * 0.160, 0.0, 0.01, 0, 0, Math.PI / 2, headRig);
  }

  /* -------------------- 3. 骨盆、雕塑关节四肢、腿挂枪套与战术军靴 -------------------- */
  place(beveledPlate(0.38, 0.13, 0.22, 0.035, mats.plate), 0, 0.85, 0);
  place(beveledPlate(0.41, 0.055, 0.25, 0.015, mats.metal), 0, 0.89, 0);

  for (const sx of [-1, 1]) {
    const leg = new THREE.Group();
    leg.position.set(sx * 0.13, 0.80, 0);
    leg.rotation.z = sx * 0.045;
    place(new THREE.Mesh(new THREE.CapsuleGeometry(0.072, 0.24, 6, 12), mats.suit), 0, -0.18, 0, 0, 0, 0, leg);
    if (sx > 0) {
      // 右大腿战术快拔手枪套
      place(beveledPlate(0.07, 0.15, 0.10, 0.015, mats.plate), 0.085, -0.18, -0.01, 0, 0, 0, leg);
    }
    place(beveledPlate(0.095, 0.115, 0.07, 0.022, mats.armor), 0, -0.37, -0.06, 0, 0, 0, leg);
    place(beveledPlate(0.06, 0.02, 0.075, 0.006, mats.accent), 0, -0.37, -0.066, 0, 0, 0, leg);
    place(new THREE.Mesh(new THREE.CapsuleGeometry(0.060, 0.22, 6, 12), mats.suit), 0, -0.54, 0, 0, 0, 0, leg);
    place(beveledPlate(0.12, 0.11, 0.23, 0.028, mats.plate), 0, -0.73, -0.045, 0, 0, 0, leg);
    character.add(leg);
  }

  // 双臂（持枪战斗戒备姿态）
  const leftArm = new THREE.Group();
  leftArm.position.set(-0.27, 0.37, 0);
  place(new THREE.Mesh(new THREE.CapsuleGeometry(0.054, 0.18, 6, 10), mats.suit), 0.01, -0.11, -0.06, -0.55, 0, 0.16, leftArm);
  place(beveledPlate(0.078, 0.085, 0.08, 0.02, mats.armor), 0.05, -0.22, -0.15, 0, 0, 0, leftArm);
  place(new THREE.Mesh(new THREE.CapsuleGeometry(0.046, 0.17, 6, 10), mats.suit), 0.16, -0.22, -0.28, -1.35, 0, -0.55, leftArm);
  place(beveledPlate(0.072, 0.072, 0.09, 0.02, mats.plate), 0.26, -0.22, -0.38, 0, 0, 0, leftArm);
  upperBody.add(leftArm);

  const rightArm = new THREE.Group();
  rightArm.position.set(0.27, 0.37, 0);
  place(new THREE.Mesh(new THREE.CapsuleGeometry(0.054, 0.18, 6, 10), mats.suit), -0.01, -0.12, -0.05, -0.50, 0, -0.12, rightArm);
  place(beveledPlate(0.078, 0.085, 0.08, 0.02, mats.armor), -0.04, -0.23, -0.14, 0, 0, 0, rightArm);
  place(new THREE.Mesh(new THREE.CapsuleGeometry(0.046, 0.16, 6, 10), mats.suit), -0.09, -0.22, -0.24, -1.25, 0, 0.24, rightArm);
  place(beveledPlate(0.072, 0.072, 0.085, 0.02, mats.plate), -0.14, -0.21, -0.31, 0, 0, 0, rightArm);
  upperBody.add(rightArm);

  // 武器挂点（大厅直接挂载玩家主武器 3D 模型）
  const weaponSocket = new THREE.Group();
  weaponSocket.name = 'WeaponSocket';
  weaponSocket.position.set(0.11, 0.16, -0.36);
  weaponSocket.rotation.set(0.05, 0.32, 0.02);
  upperBody.add(weaponSocket);

  /* -------------------- 4. 大厅全息展示底座 -------------------- */
  let pedestal = null;
  if (withPedestal) {
    pedestal = new THREE.Group();
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.84, 0.10, 32), mats.plate);
    base.position.y = -0.05;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.75, 0.018, 8, 40), mats.accent);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.005;
    pedestal.add(base, ring);
    root.add(pedestal);
  }

  root.userData = {
    rig: { character, upperBody, headRig, leftArm, rightArm, weaponSocket, pedestal },
    mats,
    skinTheme,
    inMatchRender: false,
  };
  return root;
}

export class PlayerModelAsset {
  constructor(options = {}) {
    this.options = { skinTheme: 'default', withPedestal: true, ...options };
    this.root = null;
    this.attachedWeapon = null;
    this._t = 0;
    this.inMatchRender = false;
  }

  load(overrideOptions = {}) {
    if (this.root) return this.root;
    this.root = createPlayerThirdPersonModel({ ...this.options, ...overrideOptions });
    return this.root;
  }

  setSkinTheme(skinId = 'default') {
    const theme = SKIN_THEMES[skinId] || SKIN_THEMES.default;
    this.options.skinTheme = skinId;
    if (!this.root) return;
    const { mats } = this.root.userData;
    mats.suit.color.setHex(theme.suit);
    mats.armor.color.setHex(theme.armor);
    mats.plate.color.setHex(theme.plate);
    mats.metal.color.setHex(theme.metal);
    mats.accent.color.setHex(theme.accent);
    mats.accent.emissive.setHex(theme.accent);
    mats.visor.color.setHex(theme.visor);
    mats.visor.emissive.setHex(theme.visor);
  }

  attachWeapon(weaponGroup) {
    if (!this.root) this.load();
    const { weaponSocket } = this.root.userData.rig;
    if (this.attachedWeapon) weaponSocket.remove(this.attachedWeapon);
    this.attachedWeapon = weaponGroup || null;
    if (weaponGroup) weaponSocket.add(weaponGroup);
  }

  updateIdle(dt = 0.016) {
    if (!this.root) return;
    this._t += dt;
    const { upperBody, headRig } = this.root.userData.rig;
    const { visor } = this.root.userData.mats;
    upperBody.position.y = 0.92 + Math.sin(this._t * 1.9) * 0.012;
    headRig.rotation.y = Math.sin(this._t * 0.85) * 0.14;
    visor.emissiveIntensity = 0.72 + Math.sin(this._t * 2.5) * 0.22;
  }

  dispose() {
    if (!this.root) return;
    this.root.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
    this.root = null;
    this.attachedWeapon = null;
  }
}

if (typeof window !== 'undefined') {
  window.ELTS_PLAYER_MODEL_ASSET = {
    PlayerModelAsset,
    createPlayerThirdPersonModel,
    SKIN_THEMES: Object.keys(SKIN_THEMES),
  };
}
