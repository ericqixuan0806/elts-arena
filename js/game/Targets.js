/**
 * Targets —— 训练假人（Stage 2）
 * ------------------------------------------------------------------
 * 只做"被打"的三件事：
 *   1. 提供 AABB 供子弹射线求交（头 / 躯干分开，爆头走 2.5 倍伤害）；
 *   2. 命中闪白 + 击杀倒下 + 3 秒后原地复活（复活有弹起动画）；
 *   3. 把击杀事件抛给上层（Game 负责加金币、写 Store、播音效）。
 *
 * 不做巡逻/寻路/开火 —— 那是 Stage 3 的 Enemies.js。
 */
import * as THREE from 'three';
import { COLORS } from './World.js';
import { rayAABB } from '../core/Raycast.js';
import { RoundedBoxGeometry } from '../../vendor/RoundedBoxGeometry.js';
import { surfaceTextures } from './VisualAssets.js';

let _targetTex = null;
function getTargetPlateTexture() {
  if (_targetTex) return _targetTex;
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#242b33';
  g.fillRect(0, 0, 256, 256);
  // 工业钢靶外框与警示斜纹
  g.strokeStyle = '#ff6b35';
  g.lineWidth = 10;
  g.strokeRect(10, 10, 236, 236);
  // 战术人形同心靶环
  const rings = [
    [92, '#323c47'],
    [72, '#e2e8f0'],
    [52, '#1e293b'],
    [32, '#ff5232'],
    [14, '#fef08a'],
  ];
  for (const [r, col] of rings) {
    g.beginPath();
    g.arc(128, 128, r, 0, Math.PI * 2);
    g.fillStyle = col;
    g.fill();
  }
  // 十字准星刻度线
  g.strokeStyle = 'rgba(15, 23, 42, 0.55)';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(128, 30); g.lineTo(128, 226);
  g.moveTo(30, 128); g.lineTo(226, 128);
  g.stroke();
  _targetTex = new THREE.CanvasTexture(c);
  _targetTex.colorSpace = THREE.SRGBColorSpace;
  _targetTex.anisotropy = 4;
  return _targetTex;
}

const RESPAWN_TIME = 3.0;
const FALL_TIME = 0.38;

/**
 * 假人点位：核弹小镇重排后（两楼在街道两端、出生点在房后），
 * 假人全部落在开阔区 —— 木墙缺口正后的后院、两楼之间的街心、东西栅栏侧道；
 * 避开两栋二层小楼与小屋（|x| ≤ 13.7 且 10 ≤ |z| ≤ 19）、
 * 断续木墙（|z| ≈ 23.2）与街心两辆车（z ≈ ±4.2）。
 */
const SPOTS = [
  { x: 0, z: 25.2, yaw: 0 },          // 南后院近靶（木墙中央缺口正后）
  { x: -9.5, z: 25.0, yaw: 0.3 },     // 南后院左（西缺口正后）
  { x: 9.5, z: 25.0, yaw: -0.3 },     // 南后院右（东缺口正后）
  { x: 20.1, z: 15.2, yaw: -1.0 },    // 东侧道（库房门洞前）
  // v0.12.20：西翼场内台阶在 x-22.4~-17 / z12~16，旧位 (-20.1,15.2) 正好压在台阶上
  //（靶子刷在楼梯里）。北移到 z=19.0 的开阔侧道，避开台阶且仍在库房区。
  { x: -20.1, z: 19.0, yaw: 1.0 },    // 西侧道（库房门洞前，避开场内台阶）
  { x: 0, z: 0.0, yaw: 0 },           // 街心（两车之间；v0.12.21 让开沙袋）
  { x: -4.8, z: -3.2, yaw: 0.25 },    // 街心左前
  { x: 4.8, z: 2.6, yaw: -0.25 },     // 街心右后（v0.12.21 让开街心卡车车头）
  { x: -20.1, z: -4.5, yaw: 1.0 },    // 北西侧道
  { x: 20.1, z: -11.5, yaw: -1.0 },   // 北东侧道（v0.12.21 让开侧道停靠的卡车）
];

export class Targets {
  constructor(scene, { onHit = null, onKill = null } = {}) {
    this.scene = scene;
    this.onHit = onHit;
    this.onKill = onKill;
    this.enabled = true;   // 闯关模式置 false：靶子隐藏且不再参与射线命中
    this.dummies = [];
    this._geo = new Map();
    this._tmpPoint = new THREE.Vector3();

    this._geoFor = (w, h, d) => {
      const key = `${w}|${h}|${d}`;
      if (!this._geo.has(key)) {
        const r = Math.min(0.028, w * 0.2, h * 0.2, d * 0.2);
        this._geo.set(key, r > 0.004 ? new RoundedBoxGeometry(w, h, d, 2, r) : new THREE.BoxGeometry(w, h, d));
      }
      return this._geo.get(key);
    };

    for (const spot of SPOTS) this._spawn(spot);
  }

  /* ------------------------------ 构建 ------------------------------ */

  _spawn(spot) {
    const baseY = spot.baseY || 0;
    const group = new THREE.Group();
    group.position.set(spot.x, baseY, spot.z);
    group.rotation.y = spot.yaw || 0;
    this.scene.add(group);

    const metalTex = surfaceTextures('metal');
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xd96b38,
      normalMap: metalTex.normalMap,
      normalScale: new THREE.Vector2(0.25, 0.25),
      roughnessMap: metalTex.roughnessMap,
      roughness: 0.45,
      metalness: 0.48,
      envMapIntensity: 1.1,
    });
    const headMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      normalMap: metalTex.normalMap,
      normalScale: new THREE.Vector2(0.2, 0.2),
      roughness: 0.36,
      metalness: 0.55,
      envMapIntensity: 1.2,
    });
    const postMat = new THREE.MeshStandardMaterial({
      color: 0x262d36,
      normalMap: metalTex.normalMap,
      normalScale: new THREE.Vector2(0.25, 0.25),
      roughness: 0.34,
      metalness: 0.85,
      envMapIntensity: 1.25,
    });
    const plateMat = new THREE.MeshStandardMaterial({
      map: getTargetPlateTexture(),
      roughness: 0.42,
      metalness: 0.35,
      envMapIntensity: 1.0,
    });
    const ledMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff5a36).multiplyScalar(2.4) });

    const add = (w, h, d, x, y, z, mat, cast = true) => {
      const mesh = new THREE.Mesh(this._geoFor(w, h, d), mat);
      mesh.position.set(x, y, z);
      mesh.castShadow = cast;
      mesh.receiveShadow = true;
      group.add(mesh);
      return mesh;
    };

    // 重型钢靶底座 + 液压立柱
    add(0.62, 0.08, 0.62, 0, 0.04, 0, postMat, false);
    add(0.14, 0.54, 0.14, 0, 0.35, 0, postMat, false);

    // 躯干战术钢靶背板 + 双面印刷靶环板
    add(0.58, 0.78, 0.22, 0, 1.03, 0, bodyMat);
    add(0.46, 0.54, 0.03, 0, 1.08, 0.12, plateMat, false);
    add(0.46, 0.54, 0.03, 0, 1.08, -0.12, plateMat, false);
    // 两侧警示灯条（提高暗夜靶位可读性）
    add(0.03, 0.44, 0.04, -0.295, 1.08, 0, ledMat, false);
    add(0.03, 0.44, 0.04, 0.295, 1.08, 0, ledMat, false);
    // 战术肩甲护翼
    add(0.12, 0.46, 0.14, -0.37, 1.02, 0, postMat, false);
    add(0.12, 0.46, 0.14, 0.37, 1.02, 0, postMat, false);

    // 头部钢靶（带前/后爆头靶心环）
    const head = add(0.25, 0.25, 0.22, 0, 1.63, 0, headMat);
    add(0.18, 0.18, 0.025, 0, 1.63, 0.115, plateMat, false);
    add(0.18, 0.18, 0.025, 0, 1.63, -0.115, plateMat, false);

    const dummy = {
      group,
      bodyMat,
      headMat,
      head,
      alive: true,
      hp: 100,
      maxHp: 100,
      respawn: 0,
      fall: 0,
      fallDir: 1,
      flash: 0,
      baseY,
      spot,
      boxes: {
        body: {
          min: { x: spot.x - 0.44, y: baseY + 0.62, z: spot.z - 0.17 },
          max: { x: spot.x + 0.44, y: baseY + 1.44, z: spot.z + 0.17 },
        },
        head: {
          min: { x: spot.x - 0.14, y: baseY + 1.5, z: spot.z - 0.14 },
          max: { x: spot.x + 0.14, y: baseY + 1.76, z: spot.z + 0.14 },
        },
      },
    };

    this.dummies.push(dummy);
    return dummy;
  }

  /* ------------------------------ 查询 ------------------------------ */

  /** 射线求交：返回最近命中的 { distance, point, part, target }，没打中返回 null */
  raycast(origin, dir, maxDist = 300) {
    if (!this.enabled) return null;
    let best = null;

    for (const d of this.dummies) {
      if (!d.alive) continue;

      for (const part of ['head', 'body']) {
        const t = rayAABB(origin, dir, d.boxes[part], maxDist);
        if (t === null) continue;
        if (best && t >= best.distance) continue;

        best = {
          distance: t,
          part,
          target: d,
          point: {
            x: origin.x + dir.x * t,
            y: origin.y + dir.y * t,
            z: origin.z + dir.z * t,
          },
        };
      }
    }

    return best;
  }

  /** 伤害入口：返回 { killed, headshot, damage }，爆头倍率在这里统一结算 */
  damage(dummy, amount, part, point, headMultiplier = 1) {
    if (!dummy.alive) return { killed: false, headshot: false, damage: 0 };

    const headshot = part === 'head';
    const dealt = Math.round(amount * (headshot ? headMultiplier : 1));
    dummy.hp -= dealt;
    dummy.flash = 1;

    if (dummy.hp <= 0) {
      this._kill(dummy, headshot, point);
      return { killed: true, headshot, damage: dealt };
    }

    return { killed: false, headshot, damage: dealt };
  }

  _kill(dummy, headshot, point) {
    dummy.alive = false;
    dummy.hp = 0;
    dummy.respawn = RESPAWN_TIME;
    dummy.fall = 0;
    dummy.fallDir = Math.random() > 0.5 ? 1 : -1;
    dummy.flash = 1;

    // 倒下瞬间给一点白色，避免"直接消失"
    dummy.bodyMat.emissive.setHex(0xffffff);
    dummy.bodyMat.emissiveIntensity = 0.9;
    dummy.headMat.emissive.setHex(0xffffff);
    dummy.headMat.emissiveIntensity = 0.9;

    this.onKill?.({ target: dummy, headshot, point });
  }

  /* ------------------------------ 更新 ------------------------------ */

  update(dt) {
    for (const d of this.dummies) {
      // 命中闪白衰减
      if (d.flash > 0) {
        d.flash = Math.max(0, d.flash - dt * 7);
        const e = d.flash * 0.8;
        d.bodyMat.emissive.setRGB(e, e, e);
        d.headMat.emissive.setRGB(e, e, e);
      }

      if (d.alive) continue;

      // 倒下
      if (d.fall < 1) {
        d.fall = Math.min(1, d.fall + dt / FALL_TIME);
        const t = 1 - (1 - d.fall) ** 3; // ease-out
        d.group.rotation.z = d.fallDir * t * 1.52;
        d.group.position.y = d.baseY - t * 0.12;
      }

      // 复活计时
      d.respawn -= dt;
      if (d.respawn <= 0) this._respawn(d);
    }
  }

  _respawn(d) {
    d.alive = true;
    d.hp = d.maxHp;
    d.fall = 0;
    d.flash = 0;
    d.group.rotation.z = 0;
    d.group.position.y = d.baseY;
    d.group.scale.set(1, 1, 1);
    d.bodyMat.emissive.setRGB(0, 0, 0);
    d.headMat.emissive.setRGB(0, 0, 0);
    d.spawnAnim = 0.35;
  }

  /** 模式切换：训练场显示靶子，闯关隐藏（group.visible + 射线门控一起切） */
  setEnabled(v) {
    this.enabled = !!v;
    for (const d of this.dummies) d.group.visible = this.enabled;
  }

  /**
   * v0.12.32：切换地图时重建靶子。
   * 每张地图的靶位不同（默认 SPOTS 是核弹小镇的），由 mapDef.targets 覆盖。
   */
  setMap(mapId, mapDef) {
    if (this.mapId === mapId) return;
    this.mapId = mapId;
    for (const d of this.dummies) this.scene.remove(d.group);
    this.dummies.length = 0;
    const spots = (Array.isArray(mapDef?.targets) && mapDef.targets.length) ? mapDef.targets : SPOTS;
    for (const spot of spots) this._spawn(spot);
    for (const d of this.dummies) d.group.visible = this.enabled;
  }

  /** 重开一局：全部立即复活 */
  reset() {
    for (const d of this.dummies) {
      d.alive = true;
      d.hp = d.maxHp;
      d.fall = 0;
      d.flash = 0;
      d.respawn = 0;
      d.group.rotation.z = 0;
      d.group.position.y = d.baseY;
      d.group.scale.set(1, 1, 1);
      d.bodyMat.emissive.setRGB(0, 0, 0);
      d.headMat.emissive.setRGB(0, 0, 0);
    }
  }

  get aliveCount() {
    let n = 0;
    for (const d of this.dummies) if (d.alive) n++;
    return n;
  }
}
