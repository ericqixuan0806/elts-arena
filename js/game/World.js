/**
 * World —— 低多边形多地图生成器（Stage 7 重构）
 * ------------------------------------------------------------------
 * 全部由「盒子 + 纯色平面材质」拼成：鲜艳纯色、无贴图、硬边阴影。
 *
 * 碰撞体与视觉分离：每个 solid box 同时生成 AABB（collider），
 * Player / Enemies 只和 AABB 打交道，加新地图不需要改物理代码。
 *
 * Stage 7 改动（针对"地图都长得一样"）：
 *   1. 场地从 ±31 扩大到 ±46（bounds=44），地面 200×200；
 *   2. 删除公共的「中央大高台 + 双侧楼梯 + 台上矮墙」——这正是五张图千篇一律的根源；
 *   3. 每张地图独立布局，参考 CS2 经典结构：
 *        arena      三路竞技场（Mirage 式 A/B 双点 + 中路通道）
 *        dust       沙漠据点（Dust2 式长 A / 中门 / B 隧道，长视线）
 *        warehouse  集装箱仓库（Train 式密集货柜立体通道）
 *        nightcity  霓虹夜城（Inferno/Nuke 式狭窄巷道，已调亮）
 *        forest     丛林哨站（不规则林地 + 木制掩体）
 *   4. 公共部分只保留地面 / 围墙 / 出生点标记；
 *   5. 夜城主题整体调亮，敌人（红色）不再淹没在黑暗里。
 *
 * 训练假人的固定靶位在 Targets.js 的 SPOTS（z 11.5 → -26，x ±16.5），
 * 各布局会避开这些坐标 radius≈1.6m 范围，保证训练场可用。
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { rayAABB } from '../core/Raycast.js';
import { buildShipment } from './Map_Shipment.js';
import { buildDust2, DUST2_SPAWNS } from './Map_Dust2.js';
import { buildAscent, ASCENT_SPAWNS } from './Map_Ascent.js';
import { RoundedBoxGeometry } from '../../vendor/RoundedBoxGeometry.js';
import { surfaceTextures, applyWorldUVs } from './VisualAssets.js';
import { Atmosphere } from './Atmosphere.js';
import { applyWorldShader, updateWorldShaderUniforms } from './WorldShaders.js';

/** 独立地图模块表：CONFIG.maps.list[].module 指定用哪个 */
const MODULES = {
  shipment: buildShipment,
  dust2: buildDust2,
  ascent: buildAscent,
};

export const COLORS = {
  sky: 0xa8dcff,
  fog: 0xb9e2ff,
  grass: 0x7db46a,
  grassDark: 0x6aa25c,
  sand: 0xf0d9a6,
  concrete: 0xcdc6b2,
  white: 0xf5f2e8,
  orange: 0xff7a45,
  teal: 0x2ec4b6,
  purple: 0x7b61ff,
  yellow: 0xffd166,
  blue: 0x4fa3ff,
  red: 0xef476f,
  wood: 0xb98a54,
  metal: 0x8d97a5,
  dark: 0x2c3440,
  accent: 0xc9ff3f,
};

/** 地图主题：环境光 / 天空 / 雾 / 地面 / 墙 的配色 */
export const MAP_THEMES = {
  // v0.12.43 / Cinematic 2.0：强冷暖对比与戏剧化光影层次
  industrial: {
    sky: 0x2d4a6e, fog: 0x243b55, fogNear: 28, fogFar: 135,
    hemiSky: 0x7aa4d4, hemiGround: 0x2d3b4d, hemiI: 1.15,
    sun: 0xc2daff, sunI: 2.15, ambient: 0.24,
    ground: 0x6b7682, groundAlt: 0x646f7b, wall: 0x4f5c69, trim: 0xb8c2cc,
  },
  desert: {
    sky: 0xdcc8a7, fog: 0xd5ba90, fogNear: 50, fogFar: 165,
    hemiSky: 0xffe8c6, hemiGround: 0x6b563e, hemiI: 0.56,
    sun: 0xffdfac, sunI: 2.35, ambient: 0.06,
    ground: 0xc8ae7f, groundAlt: 0xc1a777, wall: 0xae9164, trim: 0xdfcba7,
  },
  venice: {
    sky: 0x7cb4e2, fog: 0xa6c8de, fogNear: 56, fogFar: 185,
    hemiSky: 0xd4e8fa, hemiGround: 0x665e53, hemiI: 0.60,
    sun: 0xffefd5, sunI: 2.25, ambient: 0.055,
    ground: 0xaeb7be, groundAlt: 0xa6b0b7, wall: 0xddd4c5, trim: 0xa94e35,
  },
  town: {
    sky: 0xb5daf2, fog: 0xc9dfeb, fogNear: 70, fogFar: 215,
    hemiSky: 0xdfeff9, hemiGround: 0x747c64, hemiI: 0.64,
    sun: 0xfff0d9, sunI: 2.20, ambient: 0.065,
    ground: 0x83a56d, groundAlt: 0x7f9f69, wall: 0xafa487, trim: 0xdaceb3,
  },
};

export class World {
  constructor(scene, mapId = 'shipment', renderer = null) {
    this.scene = scene;
    this.renderer = renderer;
    this.colliders = [];
    this.meshes = [];
    this.spawn = new THREE.Vector3(0, 0.05, 20);
    this.spawnYaw = 0;
    // 场地改为矩形：X 轴宽 / Z 轴长分开描述（核弹小镇是 44×68 的长条，不是正方形）
    this.wallX = 46;
    this.wallZ = 46;
    this.boundsX = 44;         // 可行走边界（围墙内侧），供 AI / 刷怪读取
    this.boundsZ = 44;
    this.bounds = 44;          // 兼容旧引用：取两轴较小值
    this.wallAt = 46;          // 兼容旧引用
    this._materials = new Map();
    this._geo = new Map();
    this.atmosphere = new Atmosphere(this);
    this.quality = 'high';

    // 所有 world 视觉对象挂到独立 root，切图时整体清空，不碰 Targets/Enemies
    this.root = new THREE.Group();
    this.scene.add(this.root);

    // 灯光常驻场景，切图时只更新颜色 / 强度
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x888888, 1);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xffffff, 1);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 200;
    this.sun.shadow.camera.left = -64;
    this.sun.shadow.camera.right = 64;
    this.sun.shadow.camera.top = 64;
    this.sun.shadow.camera.bottom = -64;
    this.sun.shadow.bias = -0.00022;
    this.sun.shadow.normalBias = 0.022;
    this.sun.position.set(42, 62, 30);
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);
    this.ambient = new THREE.AmbientLight(0xffffff, 0.16);
    this.scene.add(this.ambient);

    this.load(mapId);
  }

  /* --------------------------- 基础工具 --------------------------- */

  material(color, opts = {}) {
    const kind = opts.surface || (opts.mat === 'metal' ? 'metal' : opts.mat === 'wood' ? 'wood' : 'concrete');
    const key = `${color}|${kind}|${opts.transparent || 0}|${opts.opacity || 1}|${opts.emissive || 0}|${opts.emissiveIntensity || 1}`;
    if (this._materials.has(key)) return this._materials.get(key);
    const textures = surfaceTextures(kind);
    const nScale = kind === 'metal' ? 0.55 : kind === 'wood' ? 0.72 : kind === 'ground' ? 0.95 : 0.78;
    const mat = new THREE.MeshStandardMaterial({
      color,
      map: textures.map,
      normalMap: textures.normalMap,
      normalScale: new THREE.Vector2(nScale, nScale),
      roughnessMap: textures.roughnessMap,
      roughness: kind === 'metal' ? 0.36 : kind === 'wood' ? 0.72 : 0.84,
      metalness: kind === 'metal' ? 0.74 : kind === 'wood' ? 0.02 : 0.04,
      envMapIntensity: kind === 'ground' && this.mapId === 'shipment' ? 2.0 : kind === 'metal' ? 1.38 : kind === 'wood' ? 0.42 : 0.45,
      flatShading: false,
      transparent: Boolean(opts.transparent),
      opacity: opts.opacity ?? 1,
    });
    if (opts.emissive) {
      mat.emissive = new THREE.Color(opts.emissive);
      mat.emissiveIntensity = opts.emissiveIntensity ?? 1;
    } else {
      applyWorldShader(mat, kind);
    }
    this._materials.set(key, mat);
    return mat;
  }

  geometry(w, h, d) {
    const key = `${w}|${h}|${d}`;
    if (!this._geo.has(key)) {
      // 微小倒角让轮廓接住真实高光；碰撞仍使用原始盒体，不改变任何掩体尺寸。
      const radius = Math.min(0.045, w * 0.2, h * 0.2, d * 0.2);
      const geo = radius > 0.002
        ? new RoundedBoxGeometry(w, h, d, 1, radius)
        : new THREE.BoxGeometry(w, h, d);
      applyWorldUVs(geo, 2.4);
      this._geo.set(key, geo);
    }
    return this._geo.get(key);
  }

  /**
   * 加一个盒子。cx/cz = 中心，by = 底面高度。solid=false 时不产生碰撞体。
   *
   * opts.mat 材质标记（默认 concrete）：
   *   concrete / metal —— 完全阻挡子弹；wood —— 可穿透，对背后目标造成 50% 伤害。
   * 这个标记同时写进 collider，Weapons._trace 靠它决定"打穿还是停下"。
   *
   * rotationY 的盒子此前不产生碰撞（怕 AABB 不准）；现在用旋转后的外接 AABB
   * 近似，斜放的卡车/栅栏也能挡人。
   */
  box(cx, by, cz, w, h, d, color, opts = {}) {
    const {
      solid = true, castShadow = true, receiveShadow = true, rotationY = 0,
      mat = 'concrete', penetrate = mat === 'wood',
      // v0.12.42：渲染网格每边内缩量（碰撞体仍用满尺寸 w/h/d）。
      // 用途：并排集装箱的渲染面轻微分离，消除共面 Z-fighting；碰撞无缝不受影响。
      inset = 0,
    } = opts;
    const mesh = new THREE.Mesh(
      this.geometry(Math.max(0.01, w - inset * 2), h, Math.max(0.01, d - inset * 2)),
      opts.material || this.material(color, opts)
    );
    mesh.position.set(cx, by + h / 2, cz);
    if (rotationY) mesh.rotation.y = rotationY;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.root.add(mesh);
    this.meshes.push(mesh);

    if (solid) {
      if (rotationY && Math.abs(rotationY) > 0.04 && Math.max(w, d) > 1.5) {
        // 阶段一精修：长条旋转体（斜放卡车/车门）沿长轴拆分为 3 段贴合 AABB，消除外扩空气墙
        const alongW = w >= d;
        const segs = 3;
        const segL = (alongW ? w : d) / segs;
        const segW = alongW ? segL : w;
        const segD = alongW ? d : segL;
        const c = Math.cos(rotationY), s = Math.sin(rotationY);
        const hw = (segW / 2) * Math.abs(c) + (segD / 2) * Math.abs(s);
        const hd = (segW / 2) * Math.abs(s) + (segD / 2) * Math.abs(c);
        for (let i = 0; i < segs; i++) {
          const off = -((segs - 1) / 2) * segL + i * segL;
          const sx = cx + (alongW ? off * c : off * s);
          const sz = cz + (alongW ? -off * s : off * c);
          this.colliders.push({
            min: { x: sx - hw, y: by, z: sz - hd },
            max: { x: sx + hw, y: by + h, z: sz + hd },
            mat,
            penetrate: Boolean(penetrate),
          });
        }
      } else {
        let hw = w / 2;
        let hd = d / 2;
        if (rotationY) {
          const c = Math.abs(Math.cos(rotationY));
          const s = Math.abs(Math.sin(rotationY));
          hw = (w / 2) * c + (d / 2) * s;
          hd = (w / 2) * s + (d / 2) * c;
        }
        this.colliders.push({
          min: { x: cx - hw, y: by, z: cz - hd },
          max: { x: cx + hw, y: by + h, z: cz + hd },
          mat,
          penetrate: Boolean(penetrate),
        });
      }
    }
    return mesh;
  }

  cylinder(x, y, z, rTop, rBottom, h, color, segments = 7, opts = {}) {
    const geo = new THREE.CylinderGeometry(rTop, rBottom, h, segments);
    const mesh = new THREE.Mesh(geo, this.material(color, opts));
    mesh.position.set(x, y + h / 2, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.root.add(mesh);
    this.meshes.push(mesh);
    if (opts.solid) {
      const r = Math.max(rTop, rBottom);
      const mat = opts.mat || 'metal';
      this.colliders.push({
        min: { x: x - r, y, z: z - r },
        max: { x: x + r, y: y + h, z: z + r },
        mat,
        penetrate: Boolean(opts.penetrate ?? (mat === 'wood')),
      });
    }
    return mesh;
  }

  cone(x, y, z, radius, h, color, segments = 6) {
    const geo = new THREE.ConeGeometry(radius, h, segments);
    const mesh = new THREE.Mesh(geo, this.material(color));
    mesh.position.set(x, y + h / 2, z);
    mesh.castShadow = true;
    this.root.add(mesh);
    this.meshes.push(mesh);
    return mesh;
  }

  /** 室内点光源（切图时随 root 一起移除）；不投影，只补亮房间 */
  pointLight(x, y, z, color = 0xffd9a8, intensity = 0.5, dist = 12) {
    const l = new THREE.PointLight(color, intensity * 12, dist, 2);
    l.position.set(x, y, z);
    this.root.add(l);
    this.meshes.push(l);
    return l;
  }

  /** 纯装饰发光块（霓虹招牌等），不受光、不投影、不碰撞 */
  neon(x, y, z, w, h, d, color, opacity = 0.92) {
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, fog: false, toneMapped: false });
    mat.color.multiplyScalar(2.2);
    const mesh = new THREE.Mesh(this.geometry(w, h, d), mat);
    mesh.position.set(x, y, z);
    this.root.add(mesh);
    this.meshes.push(mesh);
    return mesh;
  }

  /* --------------------------- 地图切换 --------------------------- */

  /**
   * 按地图 id 重建场景。清空 root 下所有视觉对象（不动 Targets/Enemies），
   * 原地清空 colliders 数组（保持引用，Player/Enemies 持有它），
   * 应用主题配色，再调用对应布局生成器。
   */
  load(mapId) {
    const def = CONFIG.maps.list.find((m) => m.id === mapId) || CONFIG.maps.list[0];
    this.mapId = def.id;
    this.mapDef = def;
    const t = MAP_THEMES[def.theme] || MAP_THEMES.town;
    this.theme = t;

    // 每张地图可自定义场地尺寸（x = 东西半宽，z = 南北半长）；不写则沿用 46 正方形
    const size = def.size || {};
    this.wallX = size.x ?? 46;
    this.wallZ = size.z ?? 46;
    this.boundsX = this.wallX - 2;
    this.boundsZ = this.wallZ - 2;
    this.bounds = Math.min(this.boundsX, this.boundsZ);
    this.wallAt = Math.max(this.wallX, this.wallZ);

    // 清理旧场景
    for (const m of this.meshes) this.root.remove(m);
    this.meshes.length = 0;
    this.colliders.length = 0;

    // 应用主题
    this.scene.background = new THREE.Color(t.sky);
    this.scene.fog = new THREE.Fog(t.fog, t.fogNear, t.fogFar);
    this.hemi.color.setHex(t.hemiSky);
    this.hemi.groundColor.setHex(t.hemiGround);
    this.hemi.intensity = t.hemiI;
    this.sun.color.setHex(t.sun);
    this.sun.intensity = t.sunI;
    this.ambient.intensity = t.ambient;

    // 公共骨架（仅地面 / 围墙 / 出生点）+ 主题布局
    this._buildBase(t);
    // v0.12.32：独立地图模块（Map_Shipment 等）——“module” 字段指向 ./Map_xxx.js
    // v0.12.43：地图只剩核弹小镇 / 装卸货场两张，不再有「竞技场」兜底布局，
    //           找不到对应生成器时退到核弹小镇（保证不会因缺函数而崩）。
    if (def.module) {
      // 同步 require：ESM 静态导入在文件底部注册，避免循环依赖
      const build = MODULES[def.module];
      if (build) build(this, t);
      else this._layout_nuketown(t);
    } else {
      const builder = this[`_layout_${def.id}`] || this._layout_nuketown;
      builder.call(this, t);
    }

    // 湿润地面 / 油膜 / 微小反射细节只影响视觉，不参与碰撞。
    this._buildGroundDetails(t);

    // 阶段六：程序化体积光柱（Volumetric Light Shafts · 加法混合光束，零碰撞、低开销、强电影光影感）
    this._buildVolumetricRays(t);
    this.atmosphere.build(t);

    // 出生点：地图可覆盖（核弹小镇在南端台地，需要抬高 + 朝向）
    const sp = def.spawn || { x: 0, y: 0.05, z: 20, yaw: 0 };
    this.spawn.set(sp.x ?? 0, sp.y ?? 0.05, sp.z ?? 20);
    this.spawnYaw = sp.yaw ?? 0;

    // v0.12.35：动态出生点候选表（按地图），供闯关 AI / TDM 双方共用
    this._spawnCandidates = this._buildSpawnCandidates();
    return this;
  }

  /* ==================== v0.12.35 动态出生点系统 ====================
   * 需求：
   *   · 核弹小镇 —— 玩家与 AI 的出生点全部在「木板后方」（|z| ≥ 29.5 的出生台地）；
   *   · 装卸货场 —— 只能在「四角」或「只开了一边门的集装箱内部」；
   *   · 动态分配 —— 根据敌人当前位置/距离，选离敌人最安全（最远）的那个点。
   */

  /** 地表的第二层细节：不规则积水薄膜，利用环境反射形成真实的高光层次。 */
  _buildGroundDetails(t) {
    if (this.mapId !== 'shipment' && this.mapId !== 'ascent') return;
    const shape = new THREE.Shape();
    const points = 22;
    for (let i = 0; i < points; i++) {
      const a = (i / points) * Math.PI * 2;
      const r = 0.76 + Math.sin(i * 4.17) * 0.13 + Math.cos(i * 2.31) * 0.09;
      const x = Math.cos(a) * r, y = Math.sin(a) * r;
      if (i === 0) shape.moveTo(x, y); else shape.lineTo(x, y);
    }
    shape.closePath();
    const geo = new THREE.ShapeGeometry(shape);
    const mat = new THREE.MeshPhysicalMaterial({
      color: this.mapId === 'shipment' ? 0x52616a : 0x71828a,
      roughness: 0.16, metalness: 0.24,
      clearcoat: 1, clearcoatRoughness: 0.08,
      envMapIntensity: 1.45, transparent: true, opacity: 0.54,
      depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const spots = this.mapId === 'shipment'
      ? [[-8.6,-10.4,2.2,1.1],[8.4,10.7,1.7,0.8],[0,-8.0,1.4,0.55],[9.0,-2.2,1.25,0.6],[-9.2,7.7,1.8,0.7],[1.4,8.2,1.1,0.5]]
      : [[-8,-4,2.1,0.8],[7,6,1.6,0.7],[0,13,1.8,0.6],[13,-9,1.3,0.65]];
    for (let i = 0; i < spots.length; i++) {
      const [x, z, sx, sz] = spots[i];
      const puddle = new THREE.Mesh(geo, mat);
      puddle.position.set(x, 0.029 + i * 0.0002, z);
      puddle.rotation.set(-Math.PI / 2, 0, i * 1.71);
      puddle.scale.set(sx, sz, 1);
      puddle.receiveShadow = true;
      puddle.renderOrder = 1;
      this.root.add(puddle);
      this.meshes.push(puddle);
    }
  }

  /** 光照画质与后期档位共用同一设置，避免 UI 出现“开了高画质却没变化”。 */
  setQuality(quality = 'high') {
    if (!['cinematic', 'high', 'balanced', 'performance'].includes(quality)) quality = 'high';
    this.quality = quality;
    const size = quality === 'cinematic' ? 4096 : quality === 'high' ? 2048 : 1024;
    if (this.sun.shadow.mapSize.x !== size) {
      this.sun.shadow.mapSize.set(size, size);
      if (this.sun.shadow.map) { this.sun.shadow.map.dispose(); this.sun.shadow.map = null; }
      this.sun.shadow.needsUpdate = true;
    }
    this.sun.shadow.radius = quality === 'cinematic' ? 3 : quality === 'high' ? 2 : 1;
    this.atmosphere?.setQuality(quality);
  }

  update(dt, camera) {
    updateWorldShaderUniforms(dt, this.mapId, this.quality);
    this.atmosphere?.update(dt, camera);
  }

  /** 阶段六：生成柔和倾斜体积光柱（随地图主题配色，仅视觉装饰） */
  _buildVolumetricRays(t) {
    if (!this._rayTex) {
      const cv = document.createElement('canvas');
      cv.width = 64; cv.height = 128;
      const ctx = cv.getContext('2d');
      const grad = ctx.createLinearGradient(0, 0, 0, 128);
      grad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
      grad.addColorStop(0.25, 'rgba(255,255,255,0.16)');
      grad.addColorStop(0.75, 'rgba(255,255,255,0.07)');
      grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 64, 128);
      // 横向边缘羽化，避免出现硬边矩形
      const hGrad = ctx.createLinearGradient(0, 0, 64, 0);
      hGrad.addColorStop(0, 'rgba(0,0,0,1)');
      hGrad.addColorStop(0.28, 'rgba(0,0,0,0)');
      hGrad.addColorStop(0.72, 'rgba(0,0,0,0)');
      hGrad.addColorStop(1, 'rgba(0,0,0,1)');
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = hGrad;
      ctx.fillRect(0, 0, 64, 128);
      this._rayTex = new THREE.CanvasTexture(cv);
    }
    const isRainPort = this.mapId === 'shipment';
    const rayColor = new THREE.Color(isRainPort ? 0xff8a2b : (t?.sun ?? 0xfff0d4));
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: rayColor },
        uOpacity: { value: isRainPort ? 0.095 : 0.085 },
      },
      vertexShader: /* glsl */`
        varying vec2 vUv;
        varying vec3 vNormalV;
        varying vec3 vViewDir;
        void main() {
          vUv = uv;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vNormalV = normalize(normalMatrix * normal);
          vViewDir = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        precision mediump float;
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec2 vUv;
        varying vec3 vNormalV;
        varying vec3 vViewDir;
        void main() {
          float fresnel = pow(abs(dot(normalize(vNormalV), normalize(vViewDir))), 2.8);
          float vFade = pow(1.0 - vUv.y, 1.6) * smoothstep(0.0, 0.16, vUv.y) * smoothstep(1.0, 0.62, vUv.y);
          float a = fresnel * vFade * uOpacity;
          if (a < 0.002) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    const spots = isRainPort
      ? [[-9.5, -9.5], [9.5, -9.5], [-9.5, 9.5], [9.5, 9.5], [0, 0]]
      : [[0, 0], [18, -15], [-18, -15], [0, 14]];
    const coneGeo = new THREE.CylinderGeometry(0.16, 3.4, 12.0, 28, 1, true);
    for (const [rx, rz] of spots) {
      if (isRainPort) {
        // 装卸货场的光锥改由场外灯杆射出（Map_Shipment.addPortFloodlight），这里只保留无形暖色补光
        this.pointLight(rx, 5.6, rz, 0xffa855, 3.0, 24);
        continue;
      }
      const m = new THREE.Mesh(coneGeo, mat);
      m.position.set(rx, 6.0, rz);
      if (!isRainPort) m.rotation.set(0.18, 0.52, 0.24);
      m.renderOrder = 3;
      this.root.add(m);
      this.meshes.push(m);
      if (isRainPort) {
        this.pointLight(rx, 5.6, rz, 0xffa855, 4.2, 28);
      }
    }
  }

  /** 构建当前地图的出生候选点（每个 {x,y,z,yaw}） */
  _buildSpawnCandidates() {
    if (this.mapId === 'nuketown') {
      // 木板墙在 z=±28.9，出生台地中心 z=±31、半径 5.1。木板后方 = |z|∈[29.6, 33.2]
      const pts = [];
      for (const s of [1, -1]) {             // +1 南(玩家/blue) / -1 北(敌方/red)
        for (const x of [-4.0, -2.0, 0, 2.0, 4.0]) {
          for (const zz of [30.0, 31.6, 33.0]) {
            pts.push({ x, y: 0.4, z: s * zz, yaw: s > 0 ? 0 : Math.PI, team: s > 0 ? 'blue' : 'red' });
          }
        }
      }
      return pts;
    }
    if (this.mapId === 'dust2') return DUST2_SPAWNS.map((p) => ({ ...p }));
    if (this.mapId === 'ascent') return ASCENT_SPAWNS.map((p) => ({ ...p }));
    if (this.mapId === 'shipment') {
      /* v0.12.44：匹配拉宽后的东西边界（内净 ±15.0 × ±13.8），四角出生点避开角落垃圾箱/叉车，
       * 东西单门蓝箱内部坐标同步到 x=±13.8, z=0，并修正 yaw 朝向各自开口门（不再面壁） */
      const pts = [];
      const corners = [
        [-13.4, -8.8, 'red'],  [13.4, -8.8, 'red'],    // 北两角空地 → 敌方
        [-6.6,  -12.2, 'red'], [6.6,  -12.2, 'red'],   // 北大道两侧空地
        [-13.4,  8.8, 'blue'], [13.4,  8.8, 'blue'],   // 南两角空地 → 玩家
        [-6.6,   12.2, 'blue'],[6.6,   12.2, 'blue'],  // 南大道两侧空地
      ];
      for (const [x, z, team] of corners) {
        pts.push({ x, y: 0.05, z, yaw: z > 0 ? 0 : Math.PI, team, kind: 'corner' });
      }
      // 单门箱内部：东蓝箱门朝北(n → yaw=0)，西蓝箱门朝南(s → yaw=Math.PI)
      pts.push({ x: 13.8,  y: 0.05, z: 0, yaw: 0,       team: 'red',  kind: 'inside' });
      pts.push({ x: -13.8, y: 0.05, z: 0, yaw: Math.PI, team: 'blue', kind: 'inside' });
      return pts;
    }
    return null; // 其余地图沿用旧逻辑
  }

  /** 取某队的候选点（无 team 概念时返回全部） */
  spawnCandidates(team = null) {
    const all = this._spawnCandidates || [];
    if (!all.length) return [];
    if (!team) return all;
    const same = all.filter((p) => p.team === team);
    return same.length ? same : all;
  }

  /**
   * 动态选点：在候选里挑「离所有敌人最远」的一个（离敌人越远越安全）。
   * @param {string} team  'blue' | 'red'（TDM），闯关传 null
   * @param {Array<{x,z}>} threats 敌人/威胁位置
   * @param {object} rng   随机源
   */
  pickSpawn(team = null, threats = [], rng = Math.random) {
    const cands = this.spawnCandidates(team);
    if (!cands.length) return null;
    // v2.1.1：单门箱内部点不再参与 AI 出生 —— AI 不会走门（会贴箱壁发呆一整局），
    // 这是热点战/TDM「出生点自闭」的直接元凶。玩家复活同样用四角空地点，体验更稳。
    // 过滤掉卡在实体里的点
    const usable = cands.filter((p) => {
      if (p.kind === 'inside') return false;
      return !this.isInsideSolid(p.x, 0.1, p.z) && !this.isInsideSolid(p.x, 1.0, p.z);
    });
    const pool = usable.length ? usable : cands;
    let best = null, bestScore = -Infinity;
    for (const p of pool) {
      let nearest = Infinity;
      for (const t of threats || []) {
        if (!t || !Number.isFinite(t.x) || !Number.isFinite(t.z)) continue;
        const d = Math.hypot(p.x - t.x, p.z - t.z);
        if (d < nearest) nearest = d;
      }
      if (!Number.isFinite(nearest)) nearest = 999;   // 无威胁：随便选
      // 主看最近敌人距离，加一点随机抖动打破平局、避免每次同一个点
      const score = nearest + rng() * 1.2;
      if (score > bestScore) { bestScore = score; best = p; }
    }
    // v2.1.1：把 kind 一并带回 —— AI 出生在「单门箱内部」时需要先走出门口
    return best ? { x: best.x, y: best.y, z: best.z, yaw: best.yaw, kind: best.kind || null } : null;
  }

  /* ---------------------- 公共碰撞骨架 ---------------------- */

  _buildBase(t) {
    const WX = this.wallX;
    const WZ = this.wallZ;
    // 地面（顶面 y = 0），范围 200×200 覆盖所有场地
    const g = this.box(0, -1, 0, 200, 1, 200, t.ground, { castShadow: false, surface: 'ground' });
    g.receiveShadow = true;

    // 棋盘分块色带（纯视觉）：按墙内范围铺满，交错铺色
    const cell = 8;
    const nx = Math.min(9, Math.ceil(WX / cell));
    const nz = Math.min(9, Math.ceil(WZ / cell));
    for (let ix = -nx; ix <= nx; ix++) {
      for (let iz = -nz; iz <= nz; iz++) {
        if ((ix + iz) % 2 === 0) continue;
        this.box(ix * cell, 0.002, iz * cell, cell - 0.6, 0.02, cell - 0.6, t.groundAlt, {
          solid: false, castShadow: false, surface: 'ground',
        });
      }
    }

    // 外围墙，高 7，带顶沿；东西墙支持门洞（sideGates），核弹小镇两翼由此外凸。
    // v0.12.8：sideGates 支持 { e: [...], w: [...] } —— 中心对称地图两墙门洞互为取负；
    // 兼容旧数组格式（两墙同门洞）。
    const H = 7;
    // v0.12.32：地图自带边界（集装箱围场）时跳过通用围墙，只留空气墙兜底
    if (this.mapDef?.openBoundary) {
      const ox = WX + 1.0;
      const oz = WZ + 1.0;
      const ih = 12;
      this._invisibleWall(ox, 0, 0, 1, ih, oz * 2 + 2);
      this._invisibleWall(-ox, 0, 0, 1, ih, oz * 2 + 2);
      this._invisibleWall(0, 0, oz, ox * 2 + 2, ih, 1);
      this._invisibleWall(0, 0, -oz, ox * 2 + 2, ih, 1);
      return;
    }
    this.box(0, 0, -WZ, WX * 2 + 2, H, 1.4, t.wall);
    this.box(0, 0, WZ, WX * 2 + 2, H, 1.4, t.wall);
    this.box(0, H, -WZ, WX * 2 + 2, 0.4, 2, t.trim);
    this.box(0, H, WZ, WX * 2 + 2, 0.4, 2, t.trim);
    const gatesDef = this.mapDef?.sideGates || null;
    for (const sx of [-1, 1]) {
      const gates = !gatesDef ? null
        : Array.isArray(gatesDef) ? gatesDef
        : (sx === 1 ? gatesDef.e : gatesDef.w);
      const wx = sx * WX;
      if (!gates) {
        this.box(wx, 0, 0, 1.4, H, WZ * 2 + 2, t.wall);
        this.box(wx, H, 0, 2, 0.4, WZ * 2 + 2, t.trim);
        continue;
      }
      let z0 = -WZ - 1;
      const segs = [];
      for (const [g0, g1] of [...gates].sort((a, b) => a[0] - b[0])) { segs.push([z0, g0]); z0 = g1; }
      segs.push([z0, WZ + 1]);
      for (const [a, b] of segs) {
        if (b - a <= 0.01) continue;
        this.box(wx, 0, (a + b) / 2, 1.4, H, b - a, t.wall);
        this.box(wx, H, (a + b) / 2, 2, 0.4, b - a, t.trim);
      }
      for (const [g0, g1, lintel] of gates) {
        if (lintel) this.box(wx, 3.4, (g0 + g1) / 2, 1.4, H - 3.4, g1 - g0, t.wall);
      }
    }

    // v0.12.6 空气墙：有侧门洞的地图（核弹小镇）围墙外是两翼凸出区，
    // 两翼外缘没有任何墙体 —— 加一圈不可见碰撞墙把外边界彻底锁死。
    if (gatesDef) {
      const ox = WX + 8.6;           // 两翼最远 ±29.3，留 1.2m 余量
      const oz = WZ + 0.8;
      const ih = 10;
      this._invisibleWall(ox, 0, 0, 1, ih, oz * 2 + 2);
      this._invisibleWall(-ox, 0, 0, 1, ih, oz * 2 + 2);
      this._invisibleWall(0, 0, oz, ox * 2 + 2, ih, 1);
      this._invisibleWall(0, 0, -oz, ox * 2 + 2, ih, 1);
    }

    // 出生点标记环（核弹小镇自己画阵营色环，跳过通用环）
    if (this.mapDef?.noSpawnRing) return;

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(1.5, 1.85, 24),
      new THREE.MeshBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.6, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, 0.03, 20);
    this.root.add(ring);
    this.meshes.push(ring);
  }

  /** v0.12.6：不可见空气墙 —— 只加碰撞体，不建网格（小地图/俯视图也不受影响）
   *  v0.12.20：加 ghost 标记 —— 空气墙只挡玩家物理移动（防坠落/防出界），
   *  但射线检测（子弹）跳过它，避免高台朝出生点方向那道墙异常挡子弹。 */
  _invisibleWall(cx, by, cz, w, h, d) {
    this.colliders.push({
      min: { x: cx - w / 2, y: by, z: cz - d / 2 },
      max: { x: cx + w / 2, y: by + h, z: cz + d / 2 },
      mat: 'concrete',
      penetrate: false,
      ghost: true,     // 物理碰撞保留，子弹射线穿过
    });
  }

  /* ------- v0.12.8：中心对称原语（造一份 → 对角自动生成 180° 旋转副本） -------
   * 核弹小镇的红蓝公平性硬需求：整图沿正中心旋转 180° 后完全重合。
   * 一侧造完，另一侧 (x, z) → (-x, -z) 数学取负复制 —— 双方在任何位置的
   * 战术优势绝对相等（我的 A 房在你的 A 房对角，而非镜像错位）。
   * 旋转后的盒子尺寸/朝向不变（180° 不交换长宽），仅中心点取负。 */
  _symBox(cx, by, cz, w, h, d, color, opts = {}) {
    const ry = opts.rotationY || 0;
    this.box(cx, by, cz, w, h, d, color, opts);
    this.box(-cx, by, -cz, w, h, d, color, { ...opts, rotationY: ry + Math.PI });
  }
  _symCylinder(x, y, z, rTop, rBottom, h, color, seg = 8, opts = {}) {
    this.cylinder(x, y, z, rTop, rBottom, h, color, seg, opts);
    this.cylinder(-x, y, -z, rTop, rBottom, h, color, seg, opts);
  }
  _symCrate(cx, by, cz, s, color = COLORS.wood) {
    this._crate(cx, by, cz, s, color);
    this._crate(-cx, by, -cz, s, color);
  }
  _symNeon(x, y, z, w, h, d, color, opacity = 0.92) {
    this.neon(x, y, z, w, h, d, color, opacity);
    this.neon(-x, y, -z, w, h, d, color, opacity);
  }
  _symPointLight(x, y, z, color, intensity, dist) {
    this.pointLight?.(x, y, z, color, intensity, dist);
    this.pointLight?.(-x, y, -z, color, intensity, dist);
  }
  _symInvisibleWall(cx, by, cz, w, h, d) {
    this._invisibleWall(cx, by, cz, w, h, d);
    this._invisibleWall(-cx, by, -cz, w, h, d);
  }

  /** 台阶：i=0 最低级，startZ 是台面边缘，dir 是向外方向 */
  _buildStairs(cx, startZ, dir, count, stepH, stepD, width, color, axis = 'z') {
    for (let i = 0; i < count; i++) {
      const top = stepH * (i + 1);
      const offset = startZ + dir * (count - i - 0.5) * stepD;
      if (axis === 'z') this.box(cx, 0, offset, width, top, stepD, color);
      else this.box(offset, 0, cx, stepD, top, width, color);
    }
  }

  _container(x, z, w, h, d, color, axis, baseY = 0) {
    this.box(x, baseY, z, w, h, d, color, { mat: 'metal' });
    for (const t of [-0.28, 0.28]) {
      if (axis === 'x') this.box(x + t * w, baseY + h, z, 0.16, 0.08, d * 0.94, COLORS.white, { solid: false });
      else this.box(x, baseY + h, z + t * d, w * 0.94, 0.08, 0.16, COLORS.white, { solid: false });
    }
    if (axis === 'x') {
      this.box(x - w / 2 - 0.01, baseY + 0.12, z, 0.02, h - 0.24, d - 0.4, COLORS.white, { solid: false, castShadow: false });
    }
  }

  _crate(cx, by, cz, s, color = COLORS.wood) {
    // 木箱统一标木质：子弹可穿透，对背后目标造成 50% 伤害
    this.box(cx, by, cz, s, s, s, color, { mat: 'wood' });
    this.box(cx, by + s * 0.45, cz, s * 1.01, 0.09, s * 1.01, COLORS.white, { solid: false, castShadow: false });
  }

  _tower(x, z, deckColor = COLORS.orange) {
    const deckTop = 3.4;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        this.box(x + sx * 2.9, 0, z + sz * 2.9, 0.5, deckTop - 0.3, 0.5, COLORS.concrete);
      }
    }
    this.box(x, deckTop - 0.3, z, 7, 0.3, 7, deckColor);
    this.box(x, deckTop, z - 3.4, 7, 0.9, 0.22, COLORS.white);
    this.box(x + 3.4, deckTop, z, 0.22, 0.9, 7, COLORS.white);
    this.box(x - 3.4, deckTop, z, 0.22, 0.9, 7, COLORS.white);
    const dir = x > 0 ? -1 : 1;
    for (let i = 0; i < 8; i++) {
      const top = (deckTop / 8) * (i + 1);
      const px = x + dir * (3.5 + 0.7 * (7 - i) + 0.35);
      this.box(px, 0, z, 0.7, top, 2.2, COLORS.concrete);
    }
  }

  /** 目标点视觉标记（地面色块 + 旗杆），提示 A/B 点位置 */
  _siteMarker(x, z, color) {
    this.box(x, 0.004, z, 6, 0.02, 6, color, { solid: false, castShadow: false, transparent: true, opacity: 0.28 });
    this.cylinder(x + 2.6, 0, z + 2.6, 0.05, 0.05, 2.6, COLORS.white, 6, { castShadow: false });
    this.box(x + 2.6 + 0.9, 2.1, z + 2.6, 1.8, 0.9, 0.06, color, { solid: false });
  }

  /* ============ 核弹小镇（Nuketown · 布局按原版方向复刻） ============ */
  /**
   * 图纸要点（使命召唤 Nuketown）：
   *   1. 两栋二层小楼压在街道南北两端，前墙面向街心 —— 正对对枪；
   *   2. 出生点在房子后面：从后院穿过自家一楼后门 / 绕两侧栅栏道进街；
   *   3. 两栋楼之间的街心里交错摆两辆侧翻卡车当中央掩体，中间留穿越缝；
   *   4. 东西两条栅栏窄道沿房子侧面贯通双方后院 —— 跑刀/冲锋枪的偷家路线。
   *   5. 每栋楼右侧贴一间单层木小屋（草图新增）：门连楼内、前后门直插街心中路。
   *   6. 出生台前一道断续木板墙（草图新增）：掩护出生点，三个缺口错位分布。
   *   7. 东西两翼各突出一组建筑（草图两侧凸块，贴建在围墙外侧 x→±29.3）：
   *      库房（围墙双门洞）+ 2.3m 高台（围墙全开口）+ 掩体群，为日后热点预留。
   * 场地 44（X）× 68（Z）：作战区就是这 44×68，围墙外不留空地。
   * 材质：房子混凝土、卡车/铁桶金属、木箱/栅栏/家具木质（可穿透）。
   */
  _layout_nuketown(t) {
    /* v0.12.24 修复：这张表里原本没有 concrete 键，而掩体 / 高台台体 / 街心矮墙
     * 共 11 处写的是 M.concrete → 取到 undefined → THREE.Color(undefined) 变成
     * 纯白 #ffffff，实机上一片"白塑料方块"。现在补上 concrete / concreteDark，
     * 并用 Proxy 兜底：以后任何键名写错都不会再静默变成白色，而是回落到水泥色
     * 并在控制台报一次警告。 */
    const PALETTE = {
      road: 0x7c8595, asphaltLine: 0xf2ecd8,
      curb: 0xa8a294,
      concrete: 0xaba797, concreteDark: 0x8f8a7c,
      house: 0xd8cbA6, houseDark: 0xb9a97f, houseTrim: 0xf0e6c8,
      roof: 0x8a5c46, roofDark: 0x6f4838,
      wood: 0xb98a54, woodDark: 0x8a6136,
      metal: 0x8d97a5, rust: 0x9c5b43, rustDark: 0x74412f,
      glass: 0x9fc3d8, fence: 0xa8845c, fenceDark: 0x7d5f3d,
      grass: 0x86ab6a,
    };
    const missingKeys = new Set();
    const M = new Proxy(PALETTE, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === 'string' && !missingKeys.has(prop)) {
          missingKeys.add(prop);
          console.warn(`[World] 配色表缺少键 "${prop}"，已回落到 concrete 灰，请修正拼写`);
        }
        return target.concrete;
      },
    });

    /**
     * 混凝土掩体（v0.12.24）：主体 + 顶部压顶条。
     * 之前掩体就是一只纯色方盒子，实机看着像没上色的白模；加一条深一档、
     * 外挑 3cm 的压顶，轮廓立刻有"水泥预制块"的边线感，且压顶 solid:false
     * 不参与碰撞，掩体高度/手感与原来完全一致。
     */
    const cover = (cx, y, cz, w, h, d, color = M.concrete) => {
      this._symBox(cx, y, cz, w, h, d, color);
      this._symBox(cx, y + h - 0.1, cz, w + 0.06, 0.1, d + 0.06, M.concreteDark, { solid: false });
    };

    const H1 = 3.1;      // 一楼净高
    const SLAB = 3.4;    // 楼板顶面
    const H2 = 6.5;      // 二楼顶
    const OFF = 2.3;     // 两楼各向外挪 2.3m：街口净宽从 15.4m 拉到 20m，卡车不再顶着房门

    /**
     * 房子图纸沿用旧版坐标（u = 进深 7.7~17.8、v = 面宽 ±8.8），
     * 落地时整体旋转 90°：(u, v) → 世界 (x=v, z=u)，再按 u 的符号向外推 OFF。
     * v0.12.8 中心对称：只造北楼（u > 0），每个原语自动在对角 (-x, -z)
     * 生成 180° 旋转副本 —— 南楼不再是北楼的镜像，而是它的旋转体，
     * 双方的门窗/阳台/室内掩体战术优势绝对对等。
     */
    const OFFU = (u) => u + Math.sign(u) * OFF;
    const PB = (u, y, v, w, h, d, color, opts = {}) => {
      const { rotationY: ry = 0, ...rest } = opts;
      this.box(v, y, OFFU(u), d, h, w, color, { ...rest, rotationY: -ry });
      this.box(-v, y, -OFFU(u), d, h, w, color, { ...rest, rotationY: -ry + Math.PI });
    };
    const PC = (u, y, v, rTop, rBottom, h, color, seg = 8, opts = {}) => {
      this.cylinder(v, y, OFFU(u), rTop, rBottom, h, color, seg, opts);
      this.cylinder(-v, y, -OFFU(u), rTop, rBottom, h, color, seg, opts);
    };
    const PN = (u, y, v, w, h, d, color, opacity = 0.92) => {
      this.neon(v, y, OFFU(u), d, h, w, color, opacity);
      this.neon(-v, y, -OFFU(u), d, h, w, color, opacity);
    };
    const PL = (u, y, v, color, intensity, dist) => {
      this.pointLight?.(v, y, OFFU(u), color, intensity, dist);
      this.pointLight?.(-v, y, -OFFU(u), color, intensity, dist);
    };
    /** 图纸坐标里"沿 v 推进"的楼梯，落地后沿世界 x 推进 */
    const stairsL = (u, v0, dir, count, stepH, stepD, width, color) => {
      for (let i = 0; i < count; i++) {
        PB(u, 0, v0 + dir * (count - i - 0.5) * stepD, width, stepH * (i + 1), stepD, color);
      }
    };
    /** 沿进深方向的墙（面宽 v 固定）→ 世界里是沿 x 的横墙 */
    const wallX = (u, v0, v1, y0, y1, thick, color, mat = 'concrete') =>
      PB(u, y0, (v0 + v1) / 2, thick, y1 - y0, Math.abs(v1 - v0), color, { mat });
    /** 沿面宽方向的墙（进深 u 固定）→ 世界里是沿 z 的纵墙 */
    const wallZ = (v, u0, u1, y0, y1, thick, color, mat = 'concrete') =>
      PB((u0 + u1) / 2, y0, v, Math.abs(u1 - u0), y1 - y0, thick, color, { mat });

    /* ---------------------- 地面：主街 + 人行道 ---------------------- */
    // 主街沥青（纯视觉）：从南墙直通北墙，两栋楼压在街道两端
    this.box(0, 0.005, 0, 14, 0.02, 68, M.road, { solid: false, castShadow: false });
    for (let z = -30; z <= 30; z += 4.4) {
      this.box(0, 0.028, z, 0.22, 0.02, 2.2, M.asphaltLine, { solid: false, castShadow: false });
    }
    // 路缘只铺三段：两楼之间、两栋楼后面 —— 楼体占用的区间不铺，免得穿过室内地板
    for (const s of [-1, 1]) {
      for (const [z0, z1] of [[-33.2, -20.9], [-9.9, 9.9], [20.9, 33.2]]) {
        this.box(s * 8.0, 0, (z0 + z1) / 2, 1.6, 0.12, z1 - z0, M.curb);
        for (let z = z0; z <= z1; z += 6) {
          this.box(s * 8.0, 0.12, z, 1.6, 0.015, 0.08, 0x8f8a7c, { solid: false, castShadow: false });
        }
      }
    }

    /* ---------------------- 两栋二层小楼（街道两端 · 中心对称） ---------------------- */
    const house = () => {
      const X = (v) => v;   // v0.12.8：恒等映射（旧版在这里做镜像翻转，现由 _sym 原语在对角复制）
      const fx = 7.7;      // 朝街外墙中心
      const bx = 17.8;     // 后墙中心（临侧道）

      /* ---- 一楼：朝街面 = 大门 + 两扇小窗 ---- */
      wallX(fx, -8.8, -6.6, 0, H1, 0.4, M.house);
      // v0.12.14：窗洞开口增高到 1.0~2.9（净高 1.9m > 站立身高 1.72），
      // 让通用「自动攀爬/翻越」模板的落点净空检查通过，冲刺撞窗即可翻进翻出。
      wallX(fx, -6.6, -4.8, 0, 1.0, 0.4, M.house);          // 窗下墙（mantle 目标，顶 y=1.0）
      wallX(fx, -6.6, -4.8, 2.9, H1, 0.4, M.house);         // 窗上墙（抬高，留净空）
      wallX(fx, -4.8, -3.0, 0, H1, 0.4, M.house);
      wallX(fx, -3.0, -1.2, 0, 1.0, 0.4, M.house);
      wallX(fx, -3.0, -1.2, 2.9, H1, 0.4, M.house);         // 窗上墙（抬高）
      wallX(fx, -1.2, 2.2, 0, H1, 0.4, M.house);
      wallX(fx, 2.2, 4.6, 2.6, H1, 0.4, M.house);           // 大门门楣
      wallX(fx, 4.6, 8.8, 0, H1, 0.4, M.house);

      // 窗框：只做四根细边框 + 一层深色玻璃，绝不能铺成一整块板（会像封死的窗）
      const winFrame = (z0, z1, y0, y1) => {
        const t = 0.08;
        const zc = (z0 + z1) / 2;
        const w = z1 - z0;
        PB(X(7.46), y0 - t, zc, 0.12, t, w + t * 2, M.houseTrim, { solid: false, castShadow: false });
        PB(X(7.46), y1, zc, 0.12, t, w + t * 2, M.houseTrim, { solid: false, castShadow: false });
        PB(X(7.46), y0, z0 - t / 2, 0.12, y1 - y0, t, M.houseTrim, { solid: false, castShadow: false });
        PB(X(7.46), y0, z1 + t / 2, 0.12, y1 - y0, t, M.houseTrim, { solid: false, castShadow: false });
        PB(X(7.5), y0, zc, 0.03, y1 - y0, w, M.glass, { solid: false, castShadow: false, transparent: true, opacity: 0.78 });
        // 中横档
        PB(X(7.44), (y0 + y1) / 2, zc, 0.1, 0.06, w, M.houseTrim, { solid: false, castShadow: false });
      };
      winFrame(-6.6, -4.8, 1.0, 2.9);
      winFrame(-3.0, -1.2, 1.0, 2.9);
      // v0.12.14：删掉旧版窗台内外四级固定踏步（外侧两级就是画面里那两个废台阶，
      // 且会挡住 mantle 前向射线导致翻窗失效）。现在窗台纯靠通用「自动攀爬/翻越」
      // 模板处理：1.0m 窗台在 mantleMaxHeight 范围内，冲刺撞窗即可顺滑翻入/翻出。
      // 大门：只做两侧门柱 + 门楣，中间留空能看进室内
      PB(X(7.44), 0, 2.14, 0.14, 2.66, 0.16, M.houseTrim, { solid: false });
      PB(X(7.44), 0, 4.66, 0.14, 2.66, 0.16, M.houseTrim, { solid: false });
      PB(X(7.44), 2.6, 3.4, 0.14, 0.14, 2.68, M.houseTrim, { solid: false });
      // v0.12.14：大门外的木色台阶方块已彻底删除（就是"前往中路那扇门地上的方块"），
      // 门口地面保持平整，不再有突兀的孤立方块

      /* ---- v0.12.13 一楼室内掩体重做：旧 L 型墙（正对进门右侧）会挡住
       * 小屋门的视野，改为两道对角的 1.15m 半高吧台 —— 不堵任何一扇门，
       * 站立可越台架枪、蹲下全掩，与中央餐桌/沙发构成交叉火力。 ---- */
      // 吧台 A：东南角（前门右手、小屋门以南）—— x 5.0~8.4，z 11.8~12.2
      PB(9.7, 0, 6.7, 0.4, 1.15, 3.4, M.house);
      // 吧台 B：西北角（后门左手）—— x -8.4~-5.0，z 17.1~17.5
      PB(15.0, 0, -6.7, 0.4, 1.15, 3.4, M.house);
      // 客厅中央长条餐桌（总高 1.04m 半身掩体，站立可架枪、蹲下全掩）
      PB(X(12.8), 0, 0.2, 1.2, 0.72, 1.8, M.woodDark);
      PB(X(12.8), 0.72, 0.2, 1.3, 0.32, 2.4, M.wood, { mat: 'wood' });
      // 角落木箱：后街角 + 朝街角，与 L 墙/餐桌构成交叉火力
      this._symCrate(6.4, 0, OFFU(16.5), 1.35, M.wood);
      this._symCrate(-6.2, 0, OFFU(16.1), 1.2, M.wood);

      /* ---- 一楼后墙：一扇后门通侧道 ---- */
      wallX(bx, -8.8, -5.4, 0, H1, 0.4, M.house);
      wallX(bx, -5.4, -3.4, 2.4, H1, 0.4, M.house);         // 后门门楣
      wallX(bx, -3.4, 8.8, 0, H1, 0.4, M.house);

      /* ---- 一楼南北实墙（东侧墙给小屋留门：z≈14.0~15.6）---- */
      wallZ(-8.8, fx, bx, 0, H1, 0.4, M.house);
      const dE0 = 11.7, dE1 = 13.3;
      wallZ(8.8, fx, dE0, 0, H1, 0.4, M.house);
      wallZ(8.8, dE1, bx, 0, H1, 0.4, M.house);
      wallZ(8.8, dE0, dE1, 2.1, H1, 0.4, M.house);        // 通小屋的门楣
      // 门框（纯装饰）
      PB(dE0, 0, 8.68, 0.18, 2.2, 0.14, M.houseTrim, { solid: false });
      PB(dE1, 0, 8.68, 0.18, 2.2, 0.14, M.houseTrim, { solid: false });
      PB(12.5, 2.1, 8.68, 1.9, 0.14, 0.14, M.houseTrim, { solid: false });

      /* ---- 二楼楼板：楼梯居中，两侧留楼板（中段开 1.9m 宽楼梯井）---- */
      PB(X(10.15), H1, 0, 4.9, SLAB - H1, 17.6, M.houseDark);
      PB(X(16.15), H1, 0, 3.3, SLAB - H1, 17.6, M.houseDark);
      // 楼梯顶端的二楼小平台：接住刚上楼的玩家，再横向走进主楼板
      PB(X(13.55), H1, -8.3, 1.9, SLAB - H1, 1.0, M.houseDark);
      // 楼梯井只保留楼梯正上方那段（x -8.8~-4.2）作为通高开口；
      // 东半段（x -4.2~8.8）补上楼板 —— 旧版这里漏了一大条 13m 的洞
      PB(X(13.55), H1, 2.3, 1.9, SLAB - H1, 13.0, M.houseDark);

      /* ---- 室内木地板（0.06m 可站立，板缝纯视觉）---- */
      PB(X(12.75), 0, 0, 10.2, 0.06, 17.6, 0x9b7a52);
      for (let i = -7; i <= 7; i++) {
        PB(X(12.75), 0.06, i * 1.15, 10.0, 0.012, 0.05, 0x7a5d3d, { solid: false, castShadow: false });
      }

      /* ---- 一楼客厅 / 厨房隔断（留通道）---- */
      wallZ(-1.2, X(8.0), X(13.4), 0, H1, 0.25, M.houseDark);
      // 厨房台面（0.9m，蹲下可藏）—— v0.12.9 挪到西侧墙：旧位挤在门口右侧
      // 且穿出前墙 0.3m，新位贴西墙整段铺开，门口/沙发区彻底腾空
      PB(10.3, 0, -8.15, 3.4, 0.9, 1.3, M.metal, { mat: 'metal' });
      PB(10.3, 0.9, -8.15, 3.5, 0.08, 1.4, 0xd7dde3, { solid: false });
      // 客厅沙发（木质，可穿透）—— v0.12.18：删除沙发前的孤立木板茶几
      //（准星常指的那块浅棕木板，观感像一块凭空立着的板，已移除）
      PB(X(10.6), 0, 2.4, 2.6, 0.62, 1.05, 0x6f7d8c, { mat: 'wood' });
      PB(X(10.6), 0.62, 2.4, 2.4, 0.42, 0.9, 0x8b98a6, { solid: false });

      /* ---- 极窄楼梯：宽 1.9m、8 级，底端朝南（客厅），顶端向北；
              二楼从楼梯两侧的楼板跨出 —— 真楼梯井的走法 ---- */
      stairsL(X(13.55), -7.8, 1, 8, 0.39, 0.45, 1.9, M.woodDark);
      // 楼梯井南缘护栏（只作用于二楼：一楼从下面穿过不受影响）
      PB(X(13.55), SLAB, -4.5, 1.9, 0.95, 0.14, M.woodDark, { mat: 'wood' });
      PB(X(13.55), SLAB + 0.95, -4.5, 1.96, 0.1, 0.2, M.wood, { solid: false });
      // 楼梯两侧的斜扶手（纯视觉，不挡路）
      for (let i = 0; i < 8; i++) {
        const z = -7.8 + (8 - i - 0.5) * 0.45;
        for (const sx of [-1, 1]) {
          PB(X(13.55) + sx * 0.99, 0, z, 0.06, 0.39 * (i + 1) + 0.6, 0.45, M.wood, { solid: false });
        }
      }

      /* ---- 二楼外墙：朝街 = 大门洞 + 大窗；朝北 = 大窗 ---- */
      // 朝街
      wallX(fx, -8.8, -6.4, SLAB, H2, 0.4, M.house);
      wallX(fx, -6.4, -3.6, SLAB, SLAB + 0.5, 0.4, M.house);
      wallX(fx, -6.4, -3.6, SLAB + 2.5, H2, 0.4, M.house);   // v0.12.19 窗楣抬高：净高 2.0m，可翻窗跳下
      wallX(fx, -3.6, -1.0, SLAB, H2, 0.4, M.house);
      wallX(fx, 1.6, 8.8, SLAB, H2, 0.4, M.house);
      // 门洞（-1.0 ~ 1.6）上方过梁
      wallX(fx, -1.0, 1.6, 5.85, H2, 0.4, M.house);
      // 二楼朝街大窗：只留外框（不加中梃，避免正对窗口时挡住准星）
      // v0.12.19：窗洞净高 1.7→2.0m（窗楣 SLAB+2.2→2.5），让 1.8m 站立玩家
      // 的 mantle 净空检查通过 —— 此前窗洞比人矮，冲刺撞窗永远翻不出去。
      PB(X(7.46), SLAB + 0.44, -5.0, 0.12, 0.08, 2.84, M.houseTrim, { solid: false });
      PB(X(7.46), SLAB + 2.46, -5.0, 0.12, 0.08, 2.84, M.houseTrim, { solid: false });
      PB(X(7.46), SLAB + 0.5, -6.4, 0.12, 2.0, 0.09, M.houseTrim, { solid: false });
      PB(X(7.46), SLAB + 0.5, -3.6, 0.12, 2.0, 0.09, M.houseTrim, { solid: false });
      PB(X(7.5), SLAB + 0.5, -5.0, 0.03, 2.0, 2.76, M.glass, { solid: false, castShadow: false, transparent: true, opacity: 0.7 });
      // 朝北（对敌方出生点）
      wallZ(-8.8, fx, X(10.2), SLAB, H2, 0.4, M.house);
      wallZ(-8.8, X(10.2), X(13.2), SLAB, SLAB + 0.5, 0.4, M.house);
      wallZ(-8.8, X(10.2), X(13.2), SLAB + 2.5, H2, 0.4, M.house);   // v0.12.19 窗楣抬高：可翻窗跳下
      wallZ(-8.8, X(13.2), bx, SLAB, H2, 0.4, M.house);
      // 朝北窗的细边框 + 玻璃
      PB(X(11.7), SLAB + 0.42, -8.5, 3.0, 0.08, 0.12, M.houseTrim, { solid: false });
      PB(X(11.7), SLAB + 2.48, -8.5, 3.0, 0.08, 0.12, M.houseTrim, { solid: false });
      PB(X(10.24), SLAB + 0.5, -8.5, 0.08, 2.0, 0.12, M.houseTrim, { solid: false });
      PB(X(13.16), SLAB + 0.5, -8.5, 0.08, 2.0, 0.12, M.houseTrim, { solid: false });
      PB(X(11.7), SLAB + 0.5, -8.5, 0.06, 2.0, 0.03, M.glass, { solid: false, transparent: true, opacity: 0.7 });
      // 朝南 / 朝后（v0.12.9：东墙中段开窗，给新房间采光与侧道视野）
      wallZ(8.8, fx, 14.2, SLAB, H2, 0.4, M.house);            // 实墙段（z 10.0~16.5）
      wallZ(8.8, 14.2, 16.2, SLAB, SLAB + 0.5, 0.4, M.house);  // 窗台（z 16.5~18.5）
      wallZ(8.8, 14.2, 16.2, SLAB + 2.5, H2, 0.4, M.house);    // 窗楣（v0.12.19 抬高：可翻窗跳下）
      wallZ(8.8, 16.2, bx, SLAB, H2, 0.4, M.house);            // 实墙段（z 18.5~20.1）
      // 东窗细边框 + 玻璃
      PB(15.2, SLAB + 0.42, 8.66, 2.0, 0.08, 0.12, M.houseTrim, { solid: false });
      PB(15.2, SLAB + 2.48, 8.66, 2.0, 0.08, 0.12, M.houseTrim, { solid: false });
      PB(14.2, SLAB + 0.5, 8.66, 0.08, 2.0, 0.12, M.houseTrim, { solid: false });
      PB(16.2, SLAB + 0.5, 8.66, 0.08, 2.0, 0.12, M.houseTrim, { solid: false });
      PB(15.2, SLAB + 0.5, 8.7, 1.9, 2.0, 0.03, M.glass, { solid: false, transparent: true, opacity: 0.7 });
      // 后墙二楼留出外置楼梯口（x -1.3 ~ 1.3）：出生点前的外置钢梯直达二楼
      wallX(bx, -8.8, -1.3, SLAB, H2, 0.4, M.house);
      wallX(bx, 1.3, 8.8, SLAB, H2, 0.4, M.house);
      wallX(bx, -1.3, 1.3, SLAB + 2.35, H2, 0.4, M.house);   // 门楣
      // 楼梯口门框 + 门口外灯（纯装饰）
      PB(bx, SLAB, -1.36, 0.12, 2.45, 0.5, M.houseTrim, { solid: false });
      PB(bx, SLAB, 1.36, 0.12, 2.45, 0.5, M.houseTrim, { solid: false });
      PB(bx, SLAB + 2.35, 0, 0.12, 0.12, 2.84, M.houseTrim, { solid: false });
      PN(bx, SLAB + 2.75, 0, 0.3, 0.08, 1.2, 0xffe6a8, 0.9);

      /* ---- v0.12.23 二楼隔断墙：挪到与东侧房间南墙同一道墙面 ----
       * 上一版隔断在世界 z=12.4，比东侧房间（x5.0~8.8）的南墙（z=15.0）
       * 向北凸出 2.6m —— 从二楼看是两截错开的墙，走位也要绕。
       * 现在整道墙南移到 z=15.0，与东侧房间南墙严丝合缝连成一条直线
       * （同 0.4m 厚度、同 z14.8~15.2 平面，接缝处不露错台）。
       * 关键：西段只从 x=-4.2 砌起 —— x -8.8~-4.2 正好是一楼→二楼
       * 室内楼梯井（洞口 z14.9~16.8、梯段 x -7.8~-4.2），这一段必须留空，
       * 否则墙会横切楼梯井、把上楼的出口堵死。楼梯上来直接落在后厅，
       * 向东走可进房间，向南穿门进前厅。 ---- */
      const PGZ = 12.7;   // 隔断进深坐标（世界 z = OFFU(12.7) = 15.0）
      wallX(PGZ, -4.2, -1.2, SLAB, H2, 0.4, M.houseDark);             // 门西段（x -4.2~-1.2，西侧留楼梯井）
      wallX(PGZ, 0.8, 5.0, SLAB, H2, 0.4, M.houseDark);               // 门东段（x 0.8~5.0，接东侧房间南墙）
      wallX(PGZ, -1.2, 0.8, SLAB + 2.3, H2, 0.4, M.houseDark);        // 门楣（门洞 x -1.2~0.8）
      // 楼梯井一侧的收口立边（把"墙到此为止"交代清楚，避免断面悬空）
      PB(PGZ, SLAB, -4.24, 0.5, H2 - SLAB, 0.16, M.houseTrim, { solid: false });
      // 门框（纯装饰，沿 z 0.4 厚、沿 x 0.14 宽）
      PB(PGZ, SLAB, -1.24, 0.5, 2.3, 0.14, M.houseTrim, { solid: false });
      PB(PGZ, SLAB, 0.84, 0.5, 2.3, 0.14, M.houseTrim, { solid: false });

      /* ---- v0.12.6 二楼室内掩体 ---- */
      // 楼梯口半高矮墙（总高 SLAB+1.0）：出门右手一道可架狙的掩体，不挡楼梯口
      PB(X(16.6), SLAB, 2.8, 0.4, 1.0, 3.0, M.house);
      // v0.12.9：楼梯旁的 1.5m 书柜已删除（挡住上楼后的转角去路）
      // 朝街大窗旁沙袋堆（0.85m，探探头对枪）
      PB(X(8.6), SLAB, -4.6, 1.0, 0.85, 2.0, 0xbfae86);
      PB(X(8.6), SLAB + 0.85, -4.6, 0.9, 0.3, 1.9, 0xcdbd97, { solid: false });

      /* ---- v0.12.9 二楼东段新房间（利用楼梯井以东的空余楼板） ----
       * x 5.2~8.8、z 15.2~19.9：两道隔墙围出 3.4×4.7m 的室内交火点，
       * 东墙新开大窗正对侧道（可探头架枪），门开在隔墙北段（1.6m 宽），
       * 楼梯上来直进大厅、左转穿门进新房间的动线。 */
      PB(13.8, SLAB, 5.0, 2.2, H2 - SLAB, 0.4, M.house);       // 隔墙西段（z 15.0~17.2）
      PB(17.15, SLAB, 5.0, 1.3, H2 - SLAB, 0.4, M.house);      // 隔墙东段（z 18.8~20.1）
      PB(15.7, SLAB + 2.3, 5.0, 1.6, 0.8, 0.4, M.house);       // 门楣（门洞 z 17.2~18.8）
      PB(12.7, SLAB, 6.9, 0.4, H2 - SLAB, 3.8, M.house);       // 南隔墙（x 5.0~8.8）
      // 房间吸顶灯
      PN(16.0, 6.35, 6.9, 1.2, 0.06, 1.2, 0xdfefff, 1);
      PL?.(16.0, 6.0, 6.9, 0xcfe4ff, 0.6, 10);

      /* ---- 出生点前直达二楼的外置钢梯（后院 → 后墙二楼门洞） ----
       * v0.12.6 重做：碰撞改为隐形「微台阶斜坡」（16 级 × 0.2125m，远低于
       * 0.46m 抬脚阈，上楼不再卡脚）；钢梯本体纯视觉（solid:false）。
       * v0.12.9：按玩家反馈把两侧扶手立柱与顶端横梁（穿模钢管）从模型里
       * 彻底删除 —— 只留踏步板与底端警示条，上楼再无任何穿模金属杆。 */
      {
        const zw0 = OFFU(bx) + 0.2;               // 后墙外侧面世界 z
        const SN = 8, SH = 0.425, SD = 0.45;
        const totalD = SN * SD;                    // 梯段总长 3.6m
        const MC = 16;                             // 碰撞微台阶数
        for (let i = 0; i < MC; i++) {
          const top = (3.4 * (i + 1)) / MC;
          const zc = zw0 + (totalD - (i + 0.5) * (totalD / MC));
          this._symInvisibleWall(0, 0, zc, 2.2, top, totalD / MC + 0.02);
        }
        // 钢梯视觉：踏步板（不参与碰撞）
        for (let i = 0; i < SN; i++) {
          const top = SH * (i + 1);
          const zc = zw0 + (SN - i - 0.5) * SD;
          this._symBox(0, 0, zc, 2.2, top, SD, M.metal, { mat: 'metal', solid: false, castShadow: false });
        }
        // 底端警示条
        this._symBox(0, 0.02, zw0 + (SN * SD + 0.25), 2.4, 0.02, 0.4, 0xe8a13a, { solid: false, castShadow: false });
      }

      /* ---- 二楼小阳台：v0.12.6 扩大 —— 外挑 2.0m、面宽 4.4m，能架两把狙 ---- */
      PB(X(6.7), H1, 0.0, 2.0, SLAB - H1, 4.4, M.houseDark);
      PB(X(5.7), SLAB, 0.0, 0.12, 0.55, 4.4, M.houseTrim, { mat: 'wood' });
      PB(X(5.7), SLAB + 0.55, 0.0, 0.16, 0.07, 4.46, M.houseTrim, { solid: false });
      // 竖条栏杆（纯视觉，让阳台不像一块板）
      for (let i = 0; i <= 14; i++) {
        PB(X(5.63), SLAB + 0.08, -2.1 + i * 0.3, 0.05, 0.45, 0.05, M.houseTrim, { solid: false });
      }

      /* ---- 屋顶 + 檐口（防高空，同时压出低多边形剪影）---- */
      PB(X(13.0), H2, 0, 10.2, 0.32, 18.2, M.roof);   // 屋顶退到外墙内侧，阳台露天
      PB(X(13.0), H2 + 0.32, 0, 9.4, 0.16, 17.4, M.roofDark, { solid: false });
      /* ---- 一楼吊顶（浅色，压住 hemi 反射出来的绿色）---- */
      PB(X(10.15), 3.0, 0, 4.9, 0.08, 17.6, 0xf2ebd8, { solid: false, castShadow: false });
      PB(X(16.15), 3.0, 0, 3.3, 0.08, 17.6, 0xf2ebd8, { solid: false, castShadow: false });
      // 二楼楼板底面刷白（从楼下抬头看不再是深色板）
      PB(X(10.15), 3.29, 0, 4.9, 0.02, 17.6, 0xf7f2e4, { solid: false, castShadow: false });
      PB(X(16.15), 3.29, 0, 3.3, 0.02, 17.6, 0xf7f2e4, { solid: false, castShadow: false });

      /* ---- 室内照明：一层暖光吸顶灯 + 二层冷白吸顶灯 ---- */
      PN(X(11.2), 3.02, 2.2, 1.4, 0.06, 1.4, 0xffe7c2, 1);
      PN(X(11.2), 6.42, -3.0, 1.4, 0.06, 1.4, 0xdfefff, 1);
      PL?.(X(11.2), 2.7, 2.2, 0xffd9a8, 0.9, 15);
      PL?.(X(11.2), 6.0, -3.0, 0xcfe4ff, 0.75, 13);

      // 屋顶水箱 + 空调外机
      PC(X(15.6), H2 + 0.32, -5.6, 0.85, 0.95, 1.5, M.metal, 8);
      PB(X(10.2), H2 + 0.32, 6.2, 1.6, 0.7, 1.0, M.metal, { mat: 'metal' });
      PB(X(10.2), H2 + 1.02, 6.2, 1.2, 0.16, 0.7, 0x5d6773, { solid: false });

      /* ---- 外墙竖管 / 落水管（立体装饰）---- */
      PC(X(7.55), 0, -8.55, 0.09, 0.09, 6.6, M.metal, 6);
      PC(X(7.55), 0, 8.55, 0.09, 0.09, 6.6, M.metal, 6);
      // v0.12.14：二楼窗台上沿的悬空遮阳板已删除（悬空木板，观感差且遮挡）
    };

    house();   // v0.12.8：只造一次，对角副本由 _sym 原语自动生成

    /* ---------------------- 每栋楼右侧贴身小屋（草图新增 · 中心对称） ---------------------- */
    /**
     * 单层木小屋 4.6×8.6，紧贴二层小楼东墙（北楼东 / 南楼西 —— 对角相等）：
     *   - 内墙 = 小楼侧墙，z≈14~15.6 开门与楼内直连；
     *   - 前后各开一门 —— 从出生区穿小屋直达地图中间；
     *   - 木质墙体可穿透，屋顶封顶但低于二楼楼板，不影响小楼二层。
     */
    const hut = () => {
      const zc = 14.5;               // 屋中心 z
      const zF = 10.2, zB = 18.8;
      const Hh = 2.8;
      /** v0.12.13 双门错开（之字形）：前门偏西（门洞 x 9.5~11.1）、
       *  后门偏东（x 11.5~13.1）—— 直线穿屋的狙线被打断，屋内有了拉扯空间 */
      const doorWall = (zWall, doorC) => {
        // 两段墙 + 门楣：门洞 doorC±0.8（宽 1.6m）
        const wL = (doorC - 0.8) - 8.9;
        const wR = 13.6 - (doorC + 0.8);
        this._symBox(8.9 + wL / 2, 0, zWall, wL, Hh, 0.28, M.wood, { mat: 'wood' });
        this._symBox(doorC + 0.8 + wR / 2, 0, zWall, wR, Hh, 0.28, M.wood, { mat: 'wood' });
        this._symBox(doorC, 2.1, zWall, 1.6, 0.7, 0.28, M.woodDark, { mat: 'wood' });
        // 门框条（纯装饰）
        this._symBox(doorC - 0.88, 0, zWall, 0.16, 2.2, 0.34, M.woodDark, { solid: false });
        this._symBox(doorC + 0.88, 0, zWall, 0.16, 2.2, 0.34, M.woodDark, { solid: false });
      };
      doorWall(zF, 10.3);
      doorWall(zB, 12.3);
      // 外侧墙（临侧道，整面实墙）
      this._symBox(13.6, 0, zc, 0.28, Hh, 8.88, M.wood, { mat: 'wood' });
      // 屋顶 + 檐口（低于小楼二楼楼板 3.4，不穿模）
      this._symBox(11.3, Hh, zc, 5.3, 0.22, 9.0, M.roofDark);
      this._symBox(11.3, Hh + 0.22, zc, 5.5, 0.1, 9.2, M.woodDark, { solid: false });
      // v0.12.13：屋内角落的木色方块货箱已删除（挡后门出口且观感差）
      this._symNeon(11.3, 2.7, zc, 0.9, 0.05, 0.9, 0xffe7c2, 1);
      this._symPointLight(11.3, 2.4, zc, 0xffd9a8, 0.7, 11);
    };
    hut();

    /* ---------------------- 出生点前断续木墙（草图新增 · 已外挪） ---------------------- */
    /**
     * 南北各一道木板墙（v0.12.8 外挪到 z≈±25.4：离房子从 3.1m 拉到 5.3m，
     * 出后门/下钢梯后有一整段缓冲再遇掩体，走位不再憋屈），出生台（±29.8）在它后面。
     * 四段墙留三个错位缺口：中央缺口（|x|<2.5）正好让开外置钢梯落点，
     * 两侧缺口（x≈±9.5）是出击通道 —— 端头立柱收边，像被炸过的木围栏。
     * v0.12.27 按黄线标注整体外移到 z=±28.9（贴出生台前缘，距台心 2.1m）：
     * 出生后几乎立刻贴到木板，中央 4.4m 缺口正对台地前沿台阶，下台阶即出击。
     * 木板底部与台地 0.36m 高的台面自然嵌合，视觉上就是立在台缘的围栏。
     */
    const plankWall = (zs) => {
      const zW = zs * 28.9;
      for (const [a, b] of [[-17.5, -11], [-8, -2.5], [2.5, 8], [11, 17.5]]) {
        this.box((a + b) / 2, 0, zW, b - a, 2.0, 0.3, M.wood, { mat: 'wood' });
        this.box((a + b) / 2, 2.0, zW, b - a, 0.14, 0.36, M.woodDark);
        for (const px of [a + 0.15, b - 0.15]) {
          this.box(px, 0, zW, 0.26, 2.24, 0.38, M.woodDark, { mat: 'wood' });
        }
      }
    };
    // v0.12.20：恢复出生点前断续木墙（玩家反馈"出生点的木板没了，加回去"）。
    // 注意：只恢复出生点这一处掩体；地图两侧木栅栏（楼侧栅栏窄道）仍保持删除，不恢复。
    plankWall(1); plankWall(-1);

    /* ---------------------- 东西两翼突出建筑群（中心对称 · 热点预留） ---------------------- */
    /**
     * 草图中路左右各向外凸出一大块 —— v0.12.8 起两翼互为 180° 旋转体
     * （东翼库房在北侧 ⇄ 西翼库房在南侧），而非镜像：从任何一侧出生，
     * 走到对面翼区的路线长度与掩体完全一致，热点争夺点位绝对公平。
     *   ① 侧翼库房（z 6~20）：带顶单层仓房，围墙开双门洞（带楣）+ 南北实墙，室内货箱堆；
     *   ② 侧翼高台（z -20~-8）：2.3m 露天平台，栅栏窄道内侧台阶上台，三面矮护栏；
     *   ③ 转角掩体群：主街与两翼入口之间的矮墙 / 木箱 / 油桶。
     */
    const wing = () => {
      /* ① 库房：x 22.4~29.3（v0.12.9 西缘嵌进围墙外皮 22.7，1m 缝隙补齐不再穿模），z 6~20 */
      const x0 = 22.4, x1 = 29.3, zA = 6, zB = 20, Wh = 3.2;
      // v0.12.20：库房前后两个小门（各 2.2m）合并为一个大门 —— 只在北墙
      // （zB=20，通后院通道）开一个 3.6m 宽的卷帘大门 x23.8~27.4，门楣离地 3.0m；
      // 南墙（zA=6，对车棚）改为整面实墙 —— 车棚区本身已通过 sideGates 门洞
      // （z0~3 / z-5.2~-2.8）连通主街，不需再穿库房，避免两个小门把库房切得零碎。
      const kA = 23.8, kB = 27.4, kH = 3.0;   // 北墙大门 x23.8~27.4（宽 3.6m，高 3.0m）
      this._symBox((x0 + kA) / 2, 0, zB, kA - x0, Wh, 0.4, M.house);
      this._symBox((kB + x1) / 2, 0, zB, x1 - kB, Wh, 0.4, M.house);
      this._symBox((kA + kB) / 2, kH, zB, kB - kA, Wh - kH, 0.4, M.house);    // 大门门楣
      // 门框装饰（深木色立边，强调"大门"）
      this._symBox(kA, 0, zB - 0.24, 0.16, kH, 0.12, M.woodDark, { solid: false });
      this._symBox(kB, 0, zB - 0.24, 0.16, kH, 0.12, M.woodDark, { solid: false });
      /* v0.12.21：南墙恢复一扇 2.6m 宽的门（x25.4~28.0）直通车棚。
       * 上一版把南墙砌成整面实墙，库房与木棚（车棚）之间的通路被堵死，
       * 实机跑图从库房出来只能原路退回北门。现在南门恢复，门洞避开
       * 西侧楼梯（x22.75~24.75），正对车棚中部，库房↔车棚重新连通。 */
      const sA = 25.4, sB = 28.0, sH = 2.8;   // 南门 x25.4~28.0（宽 2.6m，高 2.8m）
      this._symBox((x0 + sA) / 2, 0, zA, sA - x0, Wh, 0.4, M.house);
      this._symBox((sB + x1) / 2, 0, zA, x1 - sB, Wh, 0.4, M.house);
      this._symBox((sA + sB) / 2, sH, zA, sB - sA, Wh - sH, 0.4, M.house);     // 南门门楣
      this._symBox(sA, 0, zA + 0.24, 0.16, sH, 0.12, M.woodDark, { solid: false });
      this._symBox(sB, 0, zA + 0.24, 0.16, sH, 0.12, M.woodDark, { solid: false });
      this._symBox((x0 + x1) / 2, Wh - 0.35, zA - 0.24, x1 - x0 - 0.4, 0.1, 0.1, M.woodDark, { solid: false });
      this._symBox(x1, 0, (zA + zB) / 2, 0.4, Wh, zB - zA, M.house);          // 外侧长墙
      // v0.12.21：天窗随楼梯移到 z10.8~14.8（x22.35~25.15），屋顶拆三块。
      // 洞口比楼梯（x22.75~24.75 / z11.0~14.6）四周各放大 0.4m，
      // 玩家贴着扶手走、或侧身站在台阶边缘时，头顶也不会磕到屋面。
      this._symBox((x0 + x1) / 2, Wh, 17.5, x1 - x0 + 0.4, 0.28, 5.4, M.roofDark);   // 天窗以北（z14.8~20.2）
      this._symBox((x0 + x1) / 2, Wh, 8.3, x1 - x0 + 0.4, 0.28, 5.0, M.roofDark);    // 天窗以南（z5.8~10.8）
      this._symBox(27.325, Wh, 12.8, 4.35, 0.28, 4.0, M.roofDark);                   // 天窗以东（x25.15~29.5）
      this._symBox(x1, Wh + 0.28, (zA + zB) / 2, 0.55, 0.12, zB - zA + 0.4, M.woodDark, { solid: false });
      this._symCrate(26, 0, 8, 1.4, M.wood);
      this._symCrate(26, 1.4, 8, 1.1, M.wood);
      this._symCrate(27.8, 0, 17, 1.3, M.wood);
      this._symCylinder(28.5, 0, 12.8, 0.36, 0.36, 0.95, M.rust, 10, { mat: 'metal' });
      this._symNeon(26.5, 3.05, 12.5, 1.1, 0.06, 1.1, 0xffe7c2, 1);
      this._symPointLight(26.5, 2.7, 12.5, 0xffd9a8, 0.7, 12);

      /* ---- v0.12.21：楼梯按实机截图的位置重放（贴库房西墙、正对围墙中段）----
       * 上一版楼梯在 z6.6~10.2（库房西南角），玩家站在库房中部朝西看根本看不见它。
       * 现在楼梯整体北移到 z11.0~14.6 —— 就是截图准星所指的那段西墙内侧：
       *   · 底部 z11.0 正好在围墙门洞（z9~11）北沿之外，不挡侧道进库房的门；
       *   · 顶部 z14.6 恰好接上门洞 z14~16.5 的南沿，也不挡；
       *   · x 22.75~24.75 避开围墙内皮（x22.7），不再出现楼梯与围墙互相穿插。
       * 9 级实心台阶，顶面与屋面（3.48m）齐平，天窗洞压在楼梯正上方 ——
       * 台阶、天窗、屋面三者严丝合缝，无任何穿模。 ---- */
      const roofY = Wh + 0.28;         // 屋面顶 3.48m
      const stairX = 23.75;            // 楼梯横向中心（贴库房西墙内侧，避开围墙内皮）
      const stairSW = 2.0;             // 楼梯宽
      const S0 = 11.0, S1 = 14.6;      // 室内梯段 z 范围（全在库房内 z6~20）
      const SN = 9;                    // 9 级，每级抬升 3.48/9≈0.387m
      // v0.12.35：楼梯翻转 180° —— 顶端从 z=14.6 一侧改到 z=11.0 一侧。
      // 旧版 top=(i+1)：z 越大越高；新版 top=(SN-i)：z 越小越高。
      for (let i = 0; i < SN; i++) {
        const zc = S0 + (i + 0.5) * ((S1 - S0) / SN);
        const top = (roofY / SN) * (SN - i);
        this._symBox(stairX, 0, zc, stairSW, top, (S1 - S0) / SN, M.curb);
      }
      // v0.12.21：两侧细杆扶手删除（0.06m 细柱成排立在台阶上，像脚手架、
      // 观感差且最高几根会顶到天窗边缘）。楼梯改为纯水泥台阶，干净利落。
      // 屋顶女儿墙（0.6m 高，围住屋面边缘防坠落）——整圈实心，楼梯从屋内上来不需要墙洞
      const rx0 = x0 + 0.3, rx1 = x1 - 0.3, rz0 = zA + 0.3, rz1 = zB - 0.3;
      this._symBox((rx0 + rx1) / 2, roofY, rz1, rx1 - rx0, 0.6, 0.25, M.house);
      this._symBox((rx0 + rx1) / 2, roofY, rz0, rx1 - rx0, 0.6, 0.25, M.house);
      this._symBox(rx1, roofY, (rz0 + rz1) / 2, 0.25, 0.6, rz1 - rz0, M.house);
      this._symBox(rx0, roofY, (rz0 + rz1) / 2, 0.25, 0.6, rz1 - rz0, M.house);
      // 屋顶小灯 + v0.12.23 屋顶掩体群（半身掩体：蹲下全掩、站立可架枪）
      this._symNeon(26.5, roofY + 0.5, 13, 0.9, 0.05, 0.9, 0xffe6a8, 1);
      /* 上一版整片屋面只有一只 1.4×1.0 的矮箱挤在东北角，玩家顺楼梯上来后
       * 几乎等于站在空地 —— 三面都是制高点视线。现在按「南 / 东 / 北」三处
       * 补半身掩体（0.95~1.15m），全部避开天窗洞口（x22.35~25.15、z10.8~14.8）
       * 与楼梯出口（z14.6 一线），沿屋面边缘留出 ≥1.1m 的走动带：
       *   ① 南段沙袋矮墙（2.4m 长）—— 上来左转即可蹲下架枪盯南侧后院门；
       *   ② 东侧木箱堆（双层）—— 探头打东侧道 / 侧翼，跳上箱顶可视范围更高；
       *   ③ 北段沙袋 + 东北角混凝土块 —— 卡住往北后院通道的视线。 */
      this._symBox(26.0, roofY, 8.2, 2.4, 0.95, 0.8, 0xbfae86);                  // ① 南段沙袋矮墙
      this._symBox(26.0, roofY + 0.95, 8.2, 2.3, 0.24, 0.86, 0xcdbd97, { solid: false });
      this._symCrate(28.0, roofY, 12.2, 1.3, M.wood);                            // ② 东侧木箱（下）
      this._symCrate(28.0, roofY + 1.3, 12.2, 1.0, M.woodDark);                  // ② 东侧木箱（上）
      this._symBox(25.2, roofY, 17.8, 1.9, 0.95, 0.8, 0xbfae86);                 // ③ 北段沙袋
      this._symBox(25.2, roofY + 0.95, 17.8, 1.8, 0.24, 0.86, 0xcdbd97, { solid: false });
      cover(27.8, roofY, 18.6, 1.2, 1.1, 1.2);                                  // ③ 东北角混凝土块

      /* ①b 敞开车棚：x 23.7~29.3，z -3.5~4（围墙 z -5.2~-2.8 与 z 0~3 双门洞进出） */
      for (const [px, pz] of [[24.3, -3.2], [24.3, 3.7], [28.8, -3.2], [28.8, 3.7]]) {
        this._symBox(px, 0, pz, 0.35, 3.0, 0.35, M.woodDark, { mat: 'wood' });
      }
      this._symBox(26.55, 3.0, 0.25, 5.9, 0.22, 7.9, M.roofDark);
      this._symCrate(26.5, 0, 1.5, 1.4, M.wood);
      this._symCrate(26.5, 1.4, 1.5, 1.1, M.wood);
      this._symCylinder(28.0, 0, -1.5, 0.36, 0.36, 0.95, M.rust, 10, { mat: 'metal' });
      this._symCylinder(25.0, 0, -1.8, 0.36, 0.36, 0.95, M.rust, 10, { mat: 'metal' });
      this._symNeon(26.5, 2.85, 0.25, 1.0, 0.05, 1.0, 0xffe7c2, 1);
      // v0.12.20 实机反馈"图2这片区域还是没掩体"——补 CODM 式半身掩体。
      // 沿车棚内侧交错摆沙袋矮墙 / 混凝土半掩体 / 木箱：蹲下全掩、站立可架枪，
      // 错位摆放不封死车棚 ↔ 新门洞(z -5.2~-2.8) 与老门洞(z 0~3) 的通路。
      // 全部走 _symBox/_symCrate，西翼对角自动生成同一组，红蓝公平。
      this._symBox(24.6, 0, 0.3, 2.0, 0.9, 0.7, 0xbfae86);                  // 沙袋矮墙 A
      this._symBox(24.6, 0.9, 0.3, 1.9, 0.22, 0.75, 0xcdbd97, { solid: false });
      cover(28.3, 0, 2.6, 0.8, 1.1, 1.8);                                   // 混凝土半掩体 B
      this._symCrate(27.6, 0, -1.0, 1.25, M.wood);                           // 木箱 C

      /* ② 高台：x 22.4~29.3（v0.12.9 与库房同宽对齐围墙），台面 2.3 */
      const deck = 2.3;
      const dC = (x0 + x1) / 2;
      const dW = x1 - x0;
      this._symBox(dC, 0, -14, dW, deck, 12, M.concrete);
      this._symBox(dC, deck, -14, dW + 0.3, 0.18, 12.3, COLORS.teal, { mat: 'metal' });
      this._symBox(dC, deck + 0.18, -19.8, dW + 0.3, 0.55, 0.25, M.concrete);    // 背街护栏
      // v0.12.17：朝街护栏在楼梯口 x23.5~26.1 处断开，接通车棚↔高台的新楼梯
      //（旧版整条封死，从一层车棚出来只能看这堵墙，视野极窄）
      this._symBox((22.25 + 23.5) / 2, deck + 0.18, -8.2, 23.5 - 22.25, 0.55, 0.25, M.concrete);
      this._symBox((26.1 + 29.45) / 2, deck + 0.18, -8.2, 29.45 - 26.1, 0.55, 0.25, M.concrete);
      // v0.12.14：外沿护栏外移加宽，搭到 x30.3 外缘墙内侧（x29.6），封死白墙与青台间的裂隙
      this._symBox(29.5, deck + 0.18, -14, 0.5, 0.55, 12.3, M.concrete);     // 外沿护栏
      this._symCylinder(27.8, deck + 0.18, -11.5, 0.36, 0.36, 0.95, M.rust, 10, { mat: 'metal' });
      // v0.12.14：高台台面补半身掩体 —— 原来整片青色平台只有一只油桶，站上去活靶子。
      // 沿台面交错摆沙袋 + 木箱（高 0.95~1.1m，站立可架枪、蹲下全掩），
      // 错位摆放不封死走位，台面从"空旷靶场"变成有攻防节奏的制高点。
      const top = deck + 0.18;
      this._symBox(24.2, top, -17.0, 1.6, 0.95, 0.9, 0xbfae86);            // 沙袋 A
      this._symBox(24.2, top + 0.95, -17.0, 1.5, 0.26, 0.85, 0xcdbd97, { solid: false });
      this._symBox(28.2, top, -16.2, 1.1, 1.05, 1.1, M.wood, { mat: 'wood' }); // 木箱 B
      this._symBox(25.0, top, -11.2, 1.5, 0.95, 0.9, 0xbfae86);            // 沙袋 C
      this._symBox(25.0, top + 0.95, -11.2, 1.4, 0.26, 0.85, 0xcdbd97, { solid: false });
      // v0.12.14 场内台阶：起点 17.0，末级右缘恰好止于台缘 x22.4 ——
      // 旧版末级插进高台碰撞盒 0.6m，两层 solid 重叠导致上台阶时卡住/穿模。
      // 现在台阶与台面严丝合缝、顶面齐平（都是 y=deck），不再互相穿插。
      for (let i = 0; i < 9; i++) {
        this._symBox(17.0 + (i + 0.5) * 0.6, 0, -14, 0.6, (deck / 9) * (i + 1), 4, M.curb);
      }
      // v0.12.17 朝街楼梯：从车棚侧（z=-3.5）沿 -Z 方向上到台面 —— 一级级实心台阶，
      // 每级 0.5m 深、顶高按 i 递增到 deck(2.3)，末级顶正好接台面 y=2.3，不留台阶与台体的断层。
      // 台体 z 范围 -20~-8：楼梯全部落在 z>-8（台体朝街面外侧），不插进实心台体。
      for (let i = 0; i < 9; i++) {
        const zStep = -3.75 - i * 0.5;             // 底级 z=-3.75（矮）→ 顶级 z=-7.75（高），边缘 z=-8 正好贴台体
        this._symBox(24.8, 0, zStep, 2.6, (deck / 9) * (i + 1), 0.5, M.curb);
      }
      // v0.12.21：高台四周的 6 道不可见碰撞墙**全部删除**。
      // 玩家反馈"高台两侧还有挡子弹的空气墙"，上一版给它们加了 ghost 标记本意是
      // 只挡人、不挡子弹，但实机仍能感觉到高台边缘"撞墙"。既然护栏本身已经
      // 0.55m 高、台面 2.3m，掉下去也只是落回地面，没必要再包一圈空气墙。
      // 现在高台边缘只有看得见的实体护栏，射线与移动都不再有任何隐形阻挡。
      // 台下朝街小掩体：贴围墙的沙袋
      this._symBox(20.2, 0, -9.3, 1.6, 0.8, 1.0, 0xbfae86);
      this._symBox(20.2, 0.8, -9.3, 1.5, 0.32, 0.9, 0xcdbd97, { solid: false });

      /* ③ 转角掩体群：主街与两翼入口之间
       * v0.12.27：原 cover(15.5, 0, -2, 1.1, 1.15, 5) 已删除 —— 它与灰框车群
       * （x10.3~18.5、z∓3.4）完全重叠，车挪进来后会把掩体包进车厢。 */
      this._symCrate(15.2, 0, -6.5, 1.3, M.wood);
      this._symCylinder(16.5, 0, 5.2, 0.36, 0.36, 0.95, M.rust, 10, { mat: 'metal' });
      /* v0.12.27 蓝块掩体 ①：东翼围墙内侧、库房西门前空地（草图蓝色标记）
       * 位置 (20.5, 12.8)，1.6×0.95 沙袋 + 压顶；对角自动生成西翼 (-20.5,-12.8)。
       * 贴着围墙内皮的实墙段（z11~14 不是门洞），不挡库房两个西门洞（z9~11 / 14~16.5）。 */
      this._symBox(20.5, 0, 12.8, 1.6, 0.95, 0.9, 0xbfae86);
      this._symBox(20.5, 0.95, 12.8, 1.5, 0.26, 0.85, 0xcdbd97, { solid: false });
    };
    wing();

    /* ---- v0.12.20 两翼外缘实体墙 + 端墙门洞 + 门洞外"后院通道"：
     * 凸出区外缘用围墙同款实体墙封死（x=30.3, z±20.9）；端墙各开一个 2.8m 门洞
     * （x24.6~27.4）连通翼区与南北后院。此前门洞外（x22~30.6, z20.9~34.8）是只有
     * 透明空气墙收边、没有实体墙与地面装饰的空白夹缝，玩家穿出后视觉上像"地图外"。
     * v0.12.20 把这块夹缝正式建成"后院通道"：铺地面色带 + 两侧实体围墙 + 尽头实体墙
     * （替换原先那段透明空气墙），并补掩体 —— 成为正常可走、有边界的战术区域。 ---- */
    this._symBox(30.3, 0, 0, 1.4, 7, 41.8, t.wall);            // 东西外缘长墙（z ±20.9）
    this._symBox(30.3, 7, 0, 2, 0.4, 41.8, t.trim);            // 墙顶沿
    // 端墙带门洞：x 21.6~31，门洞 x 24.6~27.4（宽 2.8m，门楣离地 2.6m）
    const endWallX0 = 21.6, endWallX1 = 31, gateA = 24.6, gateB = 27.4, gateH = 2.6;
    this._symBox((endWallX0 + gateA) / 2, 0, 20.9, gateA - endWallX0, 7, 1.4, t.wall);
    this._symBox((gateB + endWallX1) / 2, 0, 20.9, endWallX1 - gateB, 7, 1.4, t.wall);
    this._symBox((gateA + gateB) / 2, gateH, 20.9, gateB - gateA, 7 - gateH, 1.4, t.wall); // 门楣
    this._symBox(26.3, 7, 20.9, 10, 0.4, 2, t.trim);
    // 门洞两侧立 0.5m 矮沿（战术踩点，不影响通行）
    this._symBox(gateA, 0, 20.9, 0.3, 0.5, 1.6, t.trim, { mat: 'metal' });
    // ---- 门洞外后院通道：x 22~30.3, z 20.9~34（对角自动复制成南北两处） ----
    // 地面色带（视觉）：把原本空白的草地标成"通道"，玩家一眼看出这是可走区域
    this._symBox(26.3, 0.006, 27.5, 8.2, 0.02, 13.0, 0x7d7a68, { solid: false, castShadow: false });
    // 两侧实体围墙：东侧 x=30.3 沿 z 20.9~34；西侧 x=22 沿 z 20.9~34（把这段空气墙换成实体）
    this._symBox(30.3, 0, 27.5, 1.4, 5, 13.0, t.wall);
    this._symBox(30.3, 5, 27.5, 2, 0.4, 13.0, t.trim);
    /* v0.12.21：「库房另一头供绕后的小路」补门 —— 西墙原来是一整面实墙，
     * 后院通道（x22~30.3, z20.9~34）只有北端一个口通库房，走到头是死胡同，
     * 绕不回去。现在西墙开一扇 3m 宽的门（z24.4~27.4），直通南北后院，
     * 形成「后院 → 通道 → 库房北门 → 库房 → 南门 → 车棚 → 主街」的完整绕后线。 */
    const CH0 = 24.4, CH1 = 27.4, CHH = 2.8;
    this._symBox(22.0, 0, (21.6 + CH0) / 2, 0.8, 5, CH0 - 21.6, t.wall);      // 门南段
    this._symBox(22.0, 0, (CH1 + 34.0) / 2, 0.8, 5, 34.0 - CH1, t.wall);      // 门北段
    this._symBox(22.0, CHH, (CH0 + CH1) / 2, 0.8, 5 - CHH, CH1 - CH0, t.wall); // 门楣
    this._symBox(22.0, 0, CH0, 1.0, 0.5, 0.3, t.trim, { mat: 'metal' });      // 门口矮沿（踩点）
    this._symBox(22.0, 0, CH1, 1.0, 0.5, 0.3, t.trim, { mat: 'metal' });
    // 尽头实体墙 z=34（封口），把原本这段透明空气墙替换成看得见的实体墙
    this._symBox(26.2, 0, 34.0, 9.4, 5, 1.0, t.wall);
    this._symBox(26.2, 5, 34.0, 9.6, 0.4, 1.6, t.trim);
    // 通道内掩体：交错半身掩体，蹲下全掩、站立架枪，成为真正的争夺点
    this._symBox(24.3, 0, 25.0, 1.6, 0.95, 0.9, 0xbfae86);       // 沙袋 A
    this._symBox(24.3, 0.95, 25.0, 1.5, 0.26, 0.85, 0xcdbd97, { solid: false });
    this._symCrate(28.3, 0, 29.5, 1.3, M.wood);                  // 木箱 B
    cover(25.8, 0, 31.8, 1.4, 1.05, 1.0);                        // 混凝土半掩体 C
    this._symNeon(26.2, 3.6, 27.5, 0.9, 0.05, 0.9, 0xffe6a8, 1); // 通道灯

    /* ---------------------- 四辆侧翻卡车作掩体（v0.12.21 重新布局） ---------------------- */
    /**
     * v0.12.21 车辆彻底重做，两处硬伤一起修：
     *
     * ① 零件错位：旧版只有「车厢」盒子的朝向随 tilt 旋转，驾驶室 / 保险杠 /
     *    车轮 / 加强筋的**位置**仍然直接按世界 x 偏移（xOff + L/2 + 1.0 这种写法），
     *    车身一斜，车头就飞到车身外面，多辆车挤在一起时互相穿模。
     *    现在所有零件先在「车身局部坐标 (lx, lz)」里摆好，再统一绕 Y 旋转 tilt，
     *    换算成世界坐标 —— 车头永远长在车身上。
     *
     * ② 间距：两辆横放的车（投影 10m × 4.6m）各自还有 180° 对角副本，
     *    在 15×20 的街心里根本排不开（数学上必然重叠，旧版就重叠了 1.0m）。
     *    现在改为「街心 2 辆 + 两侧道各 1 辆」：
     *      · 街心车 A（横断街面，经典 Nuketown 掩体）z=±5.6，车头朝东；
     *      · 侧道车 B（顺路停靠，贴围墙）x=±19，z=∓3，车头朝南；
     *    四辆互不相邻，任意两辆间隙 ≥ 1.2m，左右完全对称。
     */
    const truck = (xOff, z, tilt, len = 7.0, dir = 1) => {
      const L = len;
      const W = 2.8;          // 车厢宽
      const H = 1.32;         // 车厢顶 0.18+1.32=1.50m（蹲下全掩 / 站立越顶架枪）
      const c = Math.cos(tilt), s = Math.sin(tilt);
      /** 车身局部坐标 → 世界坐标（与 mesh.rotation.y = tilt 同一套变换） */
      const WXZ = (lx, lz = 0) => [xOff + lx * c + lz * s, z - lx * s + lz * c];
      /** 放一个跟随车身旋转的零件 */
      const put = (lx, lz, by, w, h, d, color, opts = {}) => {
        const [wx, wz] = WXZ(lx, lz);
        this._symBox(wx, by, wz, w, h, d, color, { ...opts, rotationY: tilt });
      };

      // 车架阴影层
      put(0, 0, 0, L + 0.3, 0.18, W + 0.16, 0x3a3f47, { mat: 'metal' });
      // 车厢主体
      put(0, 0, 0.18, L, H, W, M.rust, { mat: 'metal' });
      // 竖向加强筋（按车长动态铺满）
      const ribs = Math.round(L / 0.92);
      for (let i = -ribs / 2; i <= ribs / 2; i++) {
        put(i * 0.92, 0, 0.2, 0.13, H - 0.14, W + 0.06, M.rustDark, { solid: false });
      }
      // 侧面腰线 + 车门缝 + 把手
      put(0, 0, 0.9, L - 0.25, 0.17, W + 0.1, 0xd8cdb4, { solid: false });
      for (const o of [-L * 0.29, L * 0.29]) {
        put(o, 0, 0.24, 0.1, H - 0.3, W + 0.12, 0x5a3325, { solid: false });
        put(o + 0.55 * dir, 0, 0.78, 0.18, 0.1, W + 0.14, 0x2c2a28, { solid: false });
      }
      // 尾部反光条
      put(-dir * (L / 2 + 0.05), 0, 0.55, 0.1, 0.16, W - 0.2, 0xe8a13a, { solid: false });
      // 顶部边梁 + 车顶横梁
      put(0, 0, 0.18 + H, L, 0.13, W + 0.1, M.rustDark, { solid: false });
      const beams = Math.round(L / 1.3);
      for (let i = -beams / 2; i <= beams / 2; i++) {
        put(i * 1.3, 0, 0.18 + H + 0.13, 0.16, 0.1, W, 0x6c3d2c, { solid: false });
      }
      // 车头：驾驶室（2.25m 全身掩体）+ 挡风玻璃 + 顶棚 + 保险杠
      put(dir * (L / 2 + 1.0), 0, 0, 2.4, 2.25, 2.5, M.rustDark, { mat: 'metal' });
      put(dir * (L / 2 + 1.55), 0, 1.15, 0.1, 0.85, 2.1, M.glass, { solid: false });
      put(dir * (L / 2 + 1.0), 0, 2.25, 2.3, 0.14, 2.42, M.rust, { solid: false });
      put(dir * (L / 2 + 2.25), 0, 0.34, 0.28, 0.34, 2.5, 0x2c3138, { mat: 'metal' });
      // 车灯
      for (const t of [-1, 1]) {
        put(dir * (L / 2 + 2.3), t * 0.8, 0.78, 0.12, 0.28, 0.42, 0xd8d2b8, { solid: false });
      }
      // 轮子：翻倒后只剩两个露在上面
      for (const o of [-L * 0.26, L * 0.26]) {
        put(o, 0, H - 0.05, 0.95, 0.5, W + 0.22, 0x23262c, { solid: false });
        put(o, 0, H + 0.35, 0.55, 0.2, W + 0.24, 0x4a4e55, { solid: false });
      }
      // 掉落的车门（斜靠在地上，木质判定：可穿透）—— 独立朝向，不跟车身
      {
        const [wx, wz] = WXZ(-dir * (L / 2 + 0.9), 0.5);
        this._symBox(wx, 0, wz, 1.8, 0.85, 0.12, M.rust, { rotationY: tilt + 0.55, mat: 'wood' });
      }
      // 车厢尾部散落的货物（木箱，可穿透）
      {
        const [wx, wz] = WXZ(-dir * (L / 2 + 1.2), -1.1);
        this._symBox(wx, 0, wz, 1.0, 0.9, 0.9, M.wood, { rotationY: tilt + 0.2, mat: 'wood' });
      }
    };

    /* ---------------- 卡车掩体（v0.12.28：中区车原地不动） ----------------
     * 用户两次强调「中区的车别动」，所以街心那对车恢复原样，一厘米不挪：
     *   truck(0, 5.6, 0.18, 7.0, 1) —— 车身横断街面，车头朝东，对称出 z=−5.6；
     * 只有两翼（最左 / 最右）那两辆按灰色方框落位：
     *   truck(±15.5, 0, −0.08, 6.0, −1) —— 停在灰框正中，车头朝楼侧，只平移不旋转
     *   （tilt −0.08、dir −1 与历版完全一致）。
     * 两组 x 完全错开（中区车 x −3.5~3.5 / 两翼车 x 12.4~18.6），互不遮挡，
     * 中区掩体链（z=±5.6 车、z=±11.5 矮墙）保持原节拍不变。 */
    truck(0, 5.6, 0.18, 7.0, 1);
    truck(15.5, 0, -0.08, 6.0, -1);

    /* ---------------------- 街心 / 后院 / 侧道的木箱与油桶 ---------------------- */
    // v0.12.14：街心穿越缝两侧那两个孤立小木箱已删除（散落在去中路路上、观感像废方块）
    // 南北后院（出生区前沿）的掩体，避开 TDM 出生散点（x=±5, z=±23）
    // v0.12.8：中心对称成对摆放，且外挪避开新木板墙位（z≈±24.9）
    this._symCrate(-13.5, 0, 27.5, 1.35, M.wood);
    this._symCrate(11.2, 0, 26.8, 1.1, M.wood);
    // 油桶：街心缝 + 两条侧道（v0.12.9 街心桶挪到 x±4.6，不挤车缝）
    for (const [x, z] of [[-4.6, -2.4], [4.6, 2.4], [-20.1, 6], [20.1, -6]]) {
      this.cylinder(x, 0, z, 0.36, 0.36, 0.95, M.rust, 10, { mat: 'metal', solid: true });
      this.cylinder(x, 0.95, z, 0.34, 0.34, 0.06, M.rustDark, 10);
    }

    /* ---- v0.12.18 街心掩体群：参考 CODM 核弹小镇，在开阔街面补半身掩体 ----
     * 玩家反馈"准星所指区域掩体太少"。沿主街两侧人行道与街心交错摆
     * 矮墙 / 木箱 / 沙袋（0.9~1.15m，站立可架枪、蹲下全掩），
     * 全部走 _sym 原语保持 180° 中心对称，避开靶位与车缝动线。 */
    // v0.12.20：街心掩体重排 —— 车辆收回街心后，删掉紧贴车身的那几个，
    // 把掩体错开到车与车之间的空档，避免"车缝被障碍堵死、过不去"。
    // 街心两侧半身混凝土矮墙（挪到 z±11.5 的楼前空地，远离车身 z7/-3.5）
    cover(5.4, 0, 11.5, 1.3, 1.05, 2.4);
    this._symBox(6.2, 0, -11.5, 1.1, 0.92, 1.8, M.houseDark);
    // 沙袋 + 木箱组合掩体（改到街心正中 x≈0 附近、两车之间的纵向空档）
    // 阶段一精修：拉开街心沙袋与对角木箱 X 间距（原 0.5 与 -0.5 重叠 0.45m 穿模），零重叠且保留清晰掩体缝
    this._symBox(0.95, 0, 1.6, 1.5, 0.85, 0.9, 0xbfae86);
    this._symBox(0.95, 0.85, 1.6, 1.4, 0.26, 0.85, 0xcdbd97, { solid: false });
    this._symCrate(1.15, 0, -1.6, 1.3, M.wood);
    this._symCrate(1.15, 1.3, -1.6, 1.0, M.woodDark);
    // 靠街心的矮掩体（挪到侧道口 x≈7，不贴车身）
    cover(6.9, 0, 0.2, 1.2, 0.95, 1.4);
    /* v0.12.27 蓝块掩体 ②：街心东侧（草图蓝色标记，世界 x≈+7、z≈−1）
     * 1.6×0.95 沙袋 + 压顶，与上面 cover(6.9, 0.2) 错开 0.35m；
     * 对角自动生成西侧 (−7, +1.3)，正好对上草图左右两个蓝色块。 */
    this._symBox(7.0, 0, -1.3, 1.6, 0.95, 0.9, 0xbfae86);
    this._symBox(7.0, 0.95, -1.3, 1.5, 0.26, 0.85, 0xcdbd97, { solid: false });

    /* ---------------------- 楼侧栅栏窄道（沿房子侧面，偷家路线）---------------------- */
    // v0.12.8：分段改为整米对称（[-24,-10] ⇄ [10,24]），立柱两端都立 ——
    // 旧版两端起点错位 0.4m，破坏中心对称
    for (const s of [-1, 1]) {
      // v0.12.18：地图两侧木栅栏全部删除（玩家反馈"两侧木板全部删掉"）
      // 原板条/横梁/立柱整段移除，仅保留侧道地面色带与木箱掩体，动线不变、视野通透
      // 侧道里的木箱掩体（避开库房门洞 z 9~16.5 与高台台阶 z -16~-12）
      this._crate(s * 20.0, 0, s * 21.5, 1.25, M.wood);
      this._crate(s * 20.2, 0, s * -24.6, 1.25, M.wood);
      // 侧道地面：碎石色带（视觉）
      this.box(s * 20.1, 0.004, 0, 3.6, 0.02, 48, 0x7d7a68, { solid: false, castShadow: false });
    }

    /* ---------------------- 南北出生后院（房子后面） ---------------------- */
    /**
     * 房子本身就是 spawn 的正面掩体（真 Nuketown 的 backyard 开局），
     * 这里只留台地、阵营色环、前沿台阶与两侧沙袋 —— 不再设挡后路的矮墙。
     */
    const spawnPad = (z, color) => {
      // v0.12.13 出生台后移（29.8→31.0）：台缘到木板墙的缓冲从 1.1m 拉到 5.6m；
      // 圆台半径 5.5→5.1 收窄，前台阶只保留中央缺口宽度（4.6m），不再顶进木板墙
      this.cylinder(0, 0, z, 4.8, 5.1, 0.36, M.curb, 24);
      // 用三层盒子近似圆台碰撞，保证能走上去（0.36 < 0.46 台阶）
      this.box(0, 0, z, 9.6, 0.36, 5.6, M.curb);
      this.box(0, 0, z, 7.6, 0.36, 8.2, M.curb);
      this.box(0, 0, z, 4.6, 0.36, 10.2, M.curb);
      // 阵营色环
      this.cylinder(0, 0.36, z, 2.6, 2.6, 0.02, color, 26);
      // 台地朝房子一侧的前沿台阶（宽 4.6m，正对钢梯中央缺口）
      this.box(0, 0, z + (z > 0 ? -5.6 : 5.6), 4.6, 0.18, 1.2, M.curb);
      // 两侧沙袋（不挡中间去后门的路线）
      for (const s of [-1, 1]) {
        this.box(s * 6.6, 0, z + (z > 0 ? -4.2 : 4.2), 2.2, 0.8, 1.0, 0xbfae86);
        this.box(s * 6.6, 0.8, z + (z > 0 ? -4.2 : 4.2), 2.0, 0.32, 0.9, 0xcdbd97, { solid: false });
      }
    };

    spawnPad(31.0, 0x3ad07a);    // 南：玩家侧（绿）
    spawnPad(-31.0, 0xe8555f);   // 北：敌方侧（红）

    /* ---------------------- 街道装饰（路灯 / 消防栓 / 垃圾桶）---------------------- */
    // 路灯立在两楼之间与后院，避开楼体占用的 z 7.7~17.8 和四辆卡车
    for (const [x, z] of [[-8.6, 8.0], [8.6, -8.0], [-8.6, -21], [8.6, 21]]) {
      this.cylinder(x, 0, z, 0.1, 0.14, 5.0, M.metal, 6);
      this.box(x + (x > 0 ? -0.5 : 0.5), 4.85, z, 1.0, 0.14, 0.3, M.metal);
      this.neon(x + (x > 0 ? -0.95 : 0.95), 4.72, z, 0.42, 0.1, 0.24, 0xffe6a8, 1);
    }
    for (const [x, z] of [[-8.4, 6.6], [8.4, -6.6]]) {
      this.cylinder(x, 0, z, 0.16, 0.2, 0.68, 0xd94b3b, 8);
      this.box(x, 0.68, z, 0.5, 0.12, 0.16, 0xd94b3b);
    }
    for (const [x, z] of [[-8.5, -7.8], [8.5, 7.8]]) {
      this.cylinder(x, 0, z, 0.32, 0.28, 0.95, 0x4c5a4e, 8);
      this.cylinder(x, 0.95, z, 0.34, 0.34, 0.1, 0x39453b, 8);
    }

    /* ---------------------- 围墙外远景（不参与碰撞）---------------------- */
    const grass = M.grass;
    for (const [x, z, h] of [[-34, -20, 7], [-36, 6, 8.5], [34, 22, 7.5], [35, -8, 8], [-30, 30, 6]]) {
      this.cylinder(x, 0, z, 0.5, 0.7, h * 0.55, 0x7a5a3c, 6, { castShadow: false });
      this.cone(x, h * 0.5, z, 2.6, h * 0.7, grass, 6);
    }
    // 远处低矮街区剪影
    for (const [x, z, w, h] of [[-52, -34, 14, 9], [-58, 8, 12, 11], [52, -26, 15, 8], [56, 14, 13, 10]]) {
      this.box(x, 0, z, w, h, w * 0.8, 0x9aa3ad, { solid: false, castShadow: false });
    }
    this._sceneryClouds();
  }

  /* --------------------------- 远景装饰 --------------------------- */

  _sceneryClouds(color = 0xffffff) {
    const cloudMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.94, fog: false });
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.4;
      const r = 140 + (i % 3) * 12;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = 34 + (i % 3) * 6;
      for (const [ox, oy, oz, w, h, d] of [
        [0, 0, 0, 16, 3, 8], [7, 2.2, 1, 9, 2.4, 6], [-6, 1.4, -1, 8, 2.2, 6],
      ]) {
        const mesh = new THREE.Mesh(this.geometry(w, h, d), cloudMat);
        mesh.position.set(x + ox, y + oy, z + oz);
        this.root.add(mesh);
        this.meshes.push(mesh);
      }
    }
  }

  /** 简单包围盒查询：给未来子弹/敌人视线用 */
  isInsideSolid(x, y, z) {
    for (const c of this.colliders) {
      if (x > c.min.x && x < c.max.x && y > c.min.y && y < c.max.y && z > c.min.z && z < c.max.z) return true;
    }
    return false;
  }

  /** 射线打场景：返回最近命中的碰撞体。只做数字 AABB 求交。 */
  raycast(origin, dir, maxDist = 300) {
    let bestT = maxDist;
    let best = null;

    for (const c of this.colliders) {
      if (c.ghost) continue;   // v0.12.20：空气墙不挡子弹（但仍挡玩家物理移动）
      const t = rayAABB(origin, dir, c, maxDist);
      if (t !== null && t < bestT) {
        bestT = t;
        best = c;
      }
    }

    if (!best) return null;
    return {
      distance: bestT,
      point: {
        x: origin.x + dir.x * bestT,
        y: origin.y + dir.y * bestT,
        z: origin.z + dir.z * bestT,
      },
      collider: best,
    };
  }

  /**
   * 沿射线收集前 maxLayers 个命中，按距离从近到远。
   * 子弹穿透需要知道"第一层是木箱、第二层才是目标"，单次最近命中不够用。
   */
  raycastAll(origin, dir, maxDist = 300, maxLayers = 4) {
    const hits = [];
    for (const c of this.colliders) {
      const t = rayAABB(origin, dir, c, maxDist);
      if (t !== null) {
        hits.push({
          distance: t,
          collider: c,
          point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
        });
      }
    }
    hits.sort((a, b) => a.distance - b.distance);
    return hits.length > maxLayers ? hits.slice(0, maxLayers) : hits;
  }
}

/* ============================ 地图蓝图（供小地图 / 缩略图） ============================ */

/**
 * 不建 Three.js 场景，只跑一遍布局生成器，收集碰撞体与 A/B 点标记。
 * 小地图、大厅地图池缩略图都用这份数据绘制俯视图 —— 与实机地图同源，
 * 改布局时无需再单独维护一张"参考图"。
 *
 * 做法：用一个实现 box/colliders 的轻量 stub 借用 World 原型上的布局方法，
 * 装饰类调用（树/云/霓虹）全部空实现，避免创建 Mesh。
 */
export function captureMap(mapId) {
  const def = CONFIG.maps.list.find((m) => m.id === mapId) || CONFIG.maps.list[0];
  const t = MAP_THEMES[def.theme] || MAP_THEMES.town;
  const size = def.size || {};
  const wallX = size.x ?? 46;
  const wallZ = size.z ?? 46;

  const stub = {
    colliders: [],
    markers: [],

    box(cx, by, cz, w, h, d, color, opts = {}) {
      const { solid = true, rotationY = 0, mat = 'concrete', penetrate = mat === 'wood' } = opts;
      if (!solid) return;
      let hw = w / 2;
      let hd = d / 2;
      if (rotationY) {
        const c = Math.abs(Math.cos(rotationY));
        const s = Math.abs(Math.sin(rotationY));
        hw = (w / 2) * c + (d / 2) * s;
        hd = (w / 2) * s + (d / 2) * c;
      }
      this.colliders.push({
        min: { x: cx - hw, y: by, z: cz - hd },
        max: { x: cx + hw, y: by + h, z: cz + hd },
        mat,
        // v0.12.43：带上颜色，俯视图 / 小地图缩略图能画出与实机一致的配色
        color: (typeof color === 'number') ? color : null,
        penetrate: Boolean(penetrate),
      });
    },

    // 布局里的纯装饰：小地图不需要
    cylinder() {},
    cone() {},
    neon() {},
    pointLight() {},
    _sceneryTrees() {},
    _sceneryMountains() {},
    _sceneryClouds() {},

    // A/B 点：记录位置与颜色，供俯视图画点
    _siteMarker(x, z, color) {
      this.markers.push({ x, z, color });
    },

    // 公共骨架：围墙 + 侧墙门洞（与实机同源；v0.12.8 支持东西各一份门洞表）
    _buildBase() {
      const H = 7;
      if (def.openBoundary) return;   // 集装箱围场：边界由地图自己生成
      this.box(0, 0, -wallZ, wallX * 2 + 2, H, 1.4, t.wall);
      this.box(0, 0, wallZ, wallX * 2 + 2, H, 1.4, t.wall);
      const gatesDef = def.sideGates || null;
      for (const sx of [-1, 1]) {
        const gates = !gatesDef ? null
          : Array.isArray(gatesDef) ? gatesDef
          : (sx === 1 ? gatesDef.e : gatesDef.w);
        const wx = sx * wallX;
        if (!gates) {
          this.box(wx, 0, 0, 1.4, H, wallZ * 2 + 2, t.wall);
          continue;
        }
        let z0 = -wallZ - 1;
        const segs = [];
        for (const [g0, g1] of [...gates].sort((a, b) => a[0] - b[0])) { segs.push([z0, g0]); z0 = g1; }
        segs.push([z0, wallZ + 1]);
        for (const [a, b] of segs) {
          if (b - a <= 0.01) continue;
          this.box(wx, 0, (a + b) / 2, 1.4, H, b - a, t.wall);
        }
        for (const [g0, g1, lintel] of gates) {
          if (lintel) this.box(wx, 3.4, (g0 + g1) / 2, 1.4, H - 3.4, g1 - g0, t.wall);
        }
      }
    },
  };

  // 借用真实布局方法，保证缩略图与实机完全一致
  for (const name of ['_buildStairs', '_container', '_crate', '_tower', '_invisibleWall',
    '_symBox', '_symCylinder', '_symCrate', '_symNeon', '_symPointLight', '_symInvisibleWall']) {
    stub[name] = World.prototype[name];
  }

  stub._buildBase();
  // v0.12.32：独立模块地图（Map_Shipment）也要能被蓝图捕获，否则缩略图会 fallback 成核弹小镇
  if (def.module && MODULES[def.module]) {
    MODULES[def.module](stub, t);
  } else {
    // v0.12.43：地图只剩两张，兜底改为核弹小镇（_layout_arena 已随废弃地图下线）
    const builder = World.prototype[`_layout_${def.id}`] || World.prototype._layout_nuketown;
    builder.call(stub, t);
  }

  return {
    id: def.id,
    name: def.name,
    theme: def.theme,
    colliders: stub.colliders,
    markers: stub.markers,
    size: { x: wallX, z: wallZ },
    // 侧墙带门洞的地图（核弹小镇两翼外凸到 ±29.3）：绘制范围按凸出后算，俯视图才是完整十字形
    bounds: { x: def.sideGates ? wallX + 7.8 : wallX - 2, z: wallZ - 2 },
  };
}
