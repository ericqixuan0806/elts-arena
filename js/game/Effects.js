/**
 * Effects — 电影化枪口焰 / 运动曳光 / 材质命中 / 烟尘 / 抛壳。
 * 所有短命对象均使用固定上限对象池；不开火时不产生新的几何体或 GPU 资源。
 */
import * as THREE from 'three';
import { Pool } from '../core/Pool.js';
import { CONFIG } from '../config.js';

const UP = new THREE.Vector3(0, 0, 1);
const FORWARD = new THREE.Vector3(0, 0, 1);

function canvasTexture(canvas) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeHoleTexture() {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  const cx = s / 2, cy = s / 2;
  const dust = g.createRadialGradient(cx, cy, 3, cx, cy, s * 0.5);
  dust.addColorStop(0, 'rgba(8,7,6,1)');
  dust.addColorStop(0.17, 'rgba(18,16,14,0.98)');
  dust.addColorStop(0.3, 'rgba(45,40,35,0.82)');
  dust.addColorStop(0.58, 'rgba(105,98,88,0.25)');
  dust.addColorStop(1, 'rgba(120,112,100,0)');
  g.fillStyle = dust; g.fillRect(0, 0, s, s);
  // 不规则破碎边缘。
  g.beginPath();
  for (let i = 0; i < 22; i++) {
    const a = i / 22 * Math.PI * 2;
    const r = s * (0.18 + Math.sin(i * 7.13) * 0.035 + Math.cos(i * 3.1) * 0.025);
    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.closePath(); g.fillStyle = 'rgba(5,5,4,0.96)'; g.fill();
  g.strokeStyle = 'rgba(25,22,19,0.72)'; g.lineWidth = 1.25;
  for (let i = 0; i < 11; i++) {
    const a = i / 11 * Math.PI * 2 + Math.sin(i * 2.7) * 0.2;
    const r0 = s * 0.19, r1 = s * (0.29 + (i % 3) * 0.035);
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
    g.lineTo(cx + Math.cos(a + 0.08) * r1, cy + Math.sin(a + 0.08) * r1);
    g.stroke();
  }
  return canvasTexture(c);
}

function makeFlashTexture() {
  const s = 128;
  const c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 62);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.08, 'rgba(255,250,218,1)');
  grad.addColorStop(0.23, 'rgba(255,188,72,0.88)');
  grad.addColorStop(0.48, 'rgba(255,102,20,0.25)');
  grad.addColorStop(1, 'rgba(255,70,0,0)');
  g.fillStyle = grad; g.fillRect(0, 0, s, s);
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 8; i++) {
    const a = i / 8 * Math.PI * 2;
    const long = i % 2 === 0;
    const r = long ? 61 : 42;
    g.save(); g.translate(64, 64); g.rotate(a);
    const spike = g.createLinearGradient(0, 0, r, 0);
    spike.addColorStop(0, 'rgba(255,255,240,0.95)');
    spike.addColorStop(0.35, 'rgba(255,205,115,0.72)');
    spike.addColorStop(1, 'rgba(255,105,30,0)');
    g.fillStyle = spike;
    g.beginPath(); g.moveTo(2, -4); g.lineTo(r, 0); g.lineTo(2, 4); g.closePath(); g.fill();
    g.restore();
  }
  return canvasTexture(c);
}

function makeSmokeTexture() {
  const s = 128;
  const c = document.createElement('canvas'); c.width = c.height = s;
  const g = c.getContext('2d');
  let seed = 9127;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < 22; i++) {
    const x = 35 + rnd() * 58, y = 35 + rnd() * 58, r = 15 + rnd() * 28;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(235,238,240,${0.08 + rnd() * 0.11})`);
    grad.addColorStop(0.5, 'rgba(165,172,177,0.07)');
    grad.addColorStop(1, 'rgba(100,108,114,0)');
    g.fillStyle = grad; g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  return canvasTexture(c);
}

function additiveMaterial(color, opacity = 1, map = null) {
  return new THREE.MeshBasicMaterial({
    color, map, transparent: true, opacity,
    blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
    side: THREE.DoubleSide,
  });
}

export class Effects {
  constructor(scene, camera) {
    this.scene = scene;
    this.camera = camera;
    this.quality = 'high';
    this._tmpDir = new THREE.Vector3();
    this._tmpFrom = new THREE.Vector3();
    this._tmpNormal = new THREE.Vector3();
    this._tmpRight = new THREE.Vector3();
    this._tmpUp = new THREE.Vector3();

    const geo = {
      flash: new THREE.PlaneGeometry(1, 1),
      tracer: new THREE.BoxGeometry(0.016, 0.016, 1),
      spark: new THREE.BoxGeometry(0.016, 0.016, 0.16),
      hole: new THREE.PlaneGeometry(0.29, 0.29),
      shell: new THREE.CylinderGeometry(0.014, 0.017, 0.052, 8),
    };
    this.geo = geo;
    this.holeTexture = makeHoleTexture();
    this.flashTexture = makeFlashTexture();
    this.smokeTexture = makeSmokeTexture();
    const cfg = CONFIG.performance.pools;

    this.holePool = new Pool({
      name: 'hole', initial: Math.min(32, cfg.impacts ?? 32), max: 40,
      create: () => {
        const mat = new THREE.MeshBasicMaterial({
          map: this.holeTexture, transparent: true, opacity: 1, depthWrite: false,
          polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, fog: true,
        });
        const mesh = new THREE.Mesh(geo.hole, mat);
        mesh.visible = false; mesh.renderOrder = 2; this.scene.add(mesh); return mesh;
      },
      reset: (m) => { m.visible = true; m.material.opacity = 1; },
      onRelease: (m) => { m.visible = false; },
    });

    this.muzzlePool = new Pool({
      name: 'muzzle', initial: Math.max(6, cfg.muzzle ?? 4), max: 10,
      create: () => {
        const group = new THREE.Group();
        const star = new THREE.Mesh(geo.flash, additiveMaterial(0xffd98a, 1, this.flashTexture));
        const coreMat = new THREE.SpriteMaterial({
          map: this.flashTexture, color: 0xfff3cf, transparent: true,
          blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
        });
        const core = new THREE.Sprite(coreMat);
        const light = new THREE.PointLight(0xffb45c, 0, 5.5, 2);
        group.add(star, core, light);
        group.userData.star = star; group.userData.core = core; group.userData.light = light;
        group.visible = false; this.scene.add(group); return group;
      },
      reset: (g) => { g.visible = true; },
      onRelease: (g) => { g.visible = false; g.userData.light.intensity = 0; },
    });

    this.tracerPool = new Pool({
      name: 'tracer', initial: cfg.tracers, max: Math.max(32, cfg.tracers),
      create: () => {
        const mesh = new THREE.Mesh(geo.tracer, additiveMaterial(0xffe7ae, 0.9));
        mesh.userData.from = new THREE.Vector3(); mesh.userData.dir = new THREE.Vector3();
        mesh.visible = false; this.scene.add(mesh); return mesh;
      },
      reset: (m) => { m.visible = true; m.material.opacity = 0.9; },
      onRelease: (m) => { m.visible = false; },
    });

    this.sparkPool = new Pool({
      name: 'spark', initial: cfg.sparks, max: Math.max(80, cfg.sparks),
      create: () => {
        const mesh = new THREE.Mesh(geo.spark, additiveMaterial(0xffd166, 1));
        mesh.visible = false; this.scene.add(mesh); return mesh;
      },
      reset: (m) => { m.visible = true; m.material.opacity = 1; },
      onRelease: (m) => { m.visible = false; },
    });

    this.smokePool = new Pool({
      name: 'smoke', initial: 12, max: 30,
      create: () => {
        const mat = new THREE.SpriteMaterial({
          map: this.smokeTexture, color: 0xaeb4b7, transparent: true, opacity: 0,
          depthWrite: false, fog: true, blending: THREE.NormalBlending,
        });
        const sprite = new THREE.Sprite(mat);
        sprite.visible = false; this.scene.add(sprite); return sprite;
      },
      reset: (s) => { s.visible = true; },
      onRelease: (s) => { s.visible = false; s.material.opacity = 0; },
    });

    const shellMat = new THREE.MeshStandardMaterial({ color: 0xd5a946, roughness: 0.24, metalness: 0.92, envMapIntensity: 1.2 });
    this.shellPool = new Pool({
      name: 'shell', initial: 12, max: 24,
      create: () => {
        const shell = new THREE.Mesh(geo.shell, shellMat);
        shell.visible = false; this.scene.add(shell); return shell;
      },
      reset: (s) => { s.visible = true; },
      onRelease: (s) => { s.visible = false; },
    });
  }

  setQuality(quality) { this.quality = quality || 'high'; }

  _puff(position, velocity, color = 0x9ba2a5, scale = 0.28, life = 0.7) {
    if (this.quality === 'performance') return;
    const s = this.smokePool.acquire(); if (!s) return;
    s.position.copy(position);
    s.material.color.setHex(color);
    s.material.opacity = 0;
    s.material.rotation = Math.random() * Math.PI * 2;
    s.userData.vx = velocity.x; s.userData.vy = velocity.y; s.userData.vz = velocity.z;
    s.userData.baseScale = scale;
    s.scale.setScalar(scale);
    s.__life = life; s.__maxLife = life;
  }

  /** 短促的多层热焰 + 真实点光 + 枪烟。direction 缺省时使用观察方向。 */
  muzzle(position, scale = 1, color = 0xffd98a, direction = null) {
    const g = this.muzzlePool.acquire(); if (!g) return;
    const dir = this._tmpDir;
    if (direction) dir.set(direction.x, direction.y, direction.z);
    else this.camera.getWorldDirection(dir);
    if (dir.lengthSq() < 0.001) dir.set(0, 0, -1);
    dir.normalize();
    g.position.copy(position);
    g.quaternion.setFromUnitVectors(FORWARD, dir);
    const s = (0.8 + Math.random() * 0.35) * scale;
    g.userData.star.scale.set(s * 0.85, s * 0.85, 1);
    g.userData.star.rotation.z = Math.random() * Math.PI;
    g.userData.star.material.color.setHex(color).multiplyScalar(3.4);
    g.userData.star.material.opacity = 1;
    g.userData.core.scale.set(s * 0.7, s * 0.7, 1);
    g.userData.core.material.color.setHex(0xfff7dc).multiplyScalar(3.2);
    g.userData.core.material.opacity = 1;
    g.userData.light.color.setHex(color);
    g.userData.light.intensity = 38 * scale;
    g.userData.light.distance = 5.2 + scale * 2.2;
    const flashLife = this.quality === 'cinematic' ? 0.082 : this.quality === 'performance' ? 0.052 : 0.070;
    g.__life = flashLife; g.__maxLife = flashLife; g.__flash = 38 * scale;

    const count = this.quality === 'cinematic' ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const p = this._tmpFrom.copy(position).addScaledVector(dir, 0.05 + i * 0.05);
      const v = this._tmpNormal.copy(dir).multiplyScalar(0.25 + Math.random() * 0.22);
      v.y += 0.18 + Math.random() * 0.15;
      this._puff(p, v, 0x969da0, 0.15 * scale, 0.5 + Math.random() * 0.25);
    }
  }

  /** 短亮点沿真实弹道高速飞行，不再把整条枪线画成常驻激光。 */
  tracer(from, to) {
    const dir = this._tmpDir.copy(to).sub(from);
    const len = dir.length(); if (len < 0.05) return;
    const mesh = this.tracerPool.acquire(); if (!mesh) return;
    dir.normalize();
    mesh.userData.from.copy(from); mesh.userData.dir.copy(dir);
    mesh.userData.len = len; mesh.userData.travel = 0;
    mesh.userData.streak = Math.min(2.8, Math.max(0.65, len * 0.16));
    mesh.quaternion.setFromUnitVectors(UP, dir);
    mesh.position.copy(from);
    mesh.scale.set(1.15, 1.15, 0.01);
    mesh.material.color.setHex(0xfff0c2).multiplyScalar(3.1);
    mesh.__life = len / 235 + 0.05; mesh.__maxLife = mesh.__life;
  }

  sparks(point, normal = { x: 0, y: 1, z: 0 }, count = 5, color = 0xffd166) {
    const qualityMul = this.quality === 'performance' ? 0.55 : this.quality === 'balanced' ? 0.78 : 1;
    const total = Math.max(1, Math.round(count * qualityMul));
    for (let i = 0; i < total; i++) {
      const mesh = this.sparkPool.acquire(); if (!mesh) break;
      mesh.position.set(point.x, point.y, point.z);
      mesh.material.color.setHex(color).multiplyScalar(2.6);
      mesh.material.opacity = 1;
      const spread = 0.85;
      const vx = normal.x + (Math.random() - 0.5) * 2 * spread;
      const vy = normal.y + Math.random() * spread + 0.35;
      const vz = normal.z + (Math.random() - 0.5) * 2 * spread;
      const len = Math.hypot(vx, vy, vz) || 1;
      const speed = 5 + Math.random() * 7;
      const d = mesh.userData;
      d.vx = vx / len * speed; d.vy = vy / len * speed; d.vz = vz / len * speed;
      d.spin = (Math.random() - 0.5) * 12;
      this._tmpDir.set(d.vx, d.vy, d.vz).normalize();
      mesh.quaternion.setFromUnitVectors(FORWARD, this._tmpDir);
      mesh.scale.set(0.8, 0.8, 0.6 + speed * 0.075);
      mesh.__life = 0.2 + Math.random() * 0.22; mesh.__maxLife = mesh.__life;
    }
  }

  impact(point, normal = { x: 0, y: 0, z: 1 }, kind = 'concrete') {
    const n = this._tmpNormal.set(normal.x || 0, normal.y || 0, normal.z || 0);
    if (n.lengthSq() < 1e-6) n.set(0, 0, 1);
    n.normalize();
    const hole = this.holePool.acquire();
    if (hole) {
      hole.position.set(point.x, point.y, point.z).addScaledVector(n, 0.007);
      hole.quaternion.setFromUnitVectors(FORWARD, n);
      hole.rotateZ(Math.random() * Math.PI * 2);
      hole.scale.setScalar(0.75 + Math.random() * 0.6);
      hole.material.color.setHex(kind === 'wood' ? 0x9a7752 : kind === 'metal' ? 0x87929c : 0xa09d96);
      hole.material.opacity = 1; hole.__life = 18; hole.__maxLife = 18;
    }
    const color = kind === 'wood' ? 0xd3aa72 : kind === 'metal' ? 0xffe5b6 : 0xffd2a0;
    this.sparks(point, normal, kind === 'metal' ? 11 : 7, color);
    if (this.quality !== 'performance') {
      const p = this._tmpFrom.set(point.x, point.y, point.z).addScaledVector(n, 0.04);
      const v = this._tmpDir.copy(n).multiplyScalar(0.35); v.y += 0.22;
      this._puff(p, v, kind === 'wood' ? 0x9b7957 : 0x92938f, 0.2, 0.48);
    }
  }

  /** 从第一人称抛壳窗抛出黄铜弹壳；纯视觉，不参与伤害和碰撞。 */
  ejectFromCamera(camera = this.camera) {
    if (this.quality === 'performance') return;
    const shell = this.shellPool.acquire(); if (!shell) return;
    camera.getWorldDirection(this._tmpDir);
    this._tmpRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    this._tmpUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    shell.position.copy(camera.position)
      .addScaledVector(this._tmpDir, 0.42)
      .addScaledVector(this._tmpRight, 0.22)
      .addScaledVector(this._tmpUp, -0.16);
    const d = shell.userData;
    d.vx = this._tmpRight.x * (2.0 + Math.random()) + this._tmpUp.x * 1.5 + this._tmpDir.x * 0.35;
    d.vy = this._tmpRight.y * 2.2 + this._tmpUp.y * 1.5 + 0.4;
    d.vz = this._tmpRight.z * (2.0 + Math.random()) + this._tmpUp.z * 1.5 + this._tmpDir.z * 0.35;
    d.spin = 12 + Math.random() * 14;
    shell.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    shell.__life = 1.4; shell.__maxLife = 1.4;
  }

  /** 开局 / 切图时清掉旧地图的弹孔与短命特效，保留池和 GPU 资源供下一局复用。 */
  clear() {
    for (const pool of [this.muzzlePool, this.tracerPool, this.sparkPool, this.holePool, this.smokePool, this.shellPool]) {
      pool.releaseAll();
    }
  }

  update(dt) {
    this._updateMuzzle(dt); this._updateTracers(dt); this._updateSparks(dt);
    this._updateHoles(dt); this._updateSmoke(dt); this._updateShells(dt);
  }

  _updateHoles(dt) {
    const dead = [];
    this.holePool.forEachActive((m) => {
      m.__life -= dt; m.material.opacity = Math.min(1, Math.max(0, m.__life / 1.4));
      if (m.__life <= 0) dead.push(m);
    });
    for (const m of dead) this.holePool.release(m);
  }

  _updateMuzzle(dt) {
    const dead = [];
    this.muzzlePool.forEachActive((g) => {
      g.__life -= dt;
      const t = Math.max(0, g.__life / g.__maxLife);
      g.userData.star.material.opacity = t;
      g.userData.core.material.opacity = t * t;
      g.userData.light.intensity = g.__flash * t * t;
      g.userData.star.rotation.z += dt * 9;
      if (g.__life <= 0) dead.push(g);
    });
    for (const g of dead) this.muzzlePool.release(g);
  }

  _updateTracers(dt) {
    const dead = [];
    this.tracerPool.forEachActive((m) => {
      m.__life -= dt; m.userData.travel += dt * 235;
      const d = m.userData;
      const head = Math.min(d.len, d.travel);
      const tail = Math.max(0, head - d.streak);
      const segment = Math.max(0.01, head - tail);
      m.position.copy(d.from).addScaledVector(d.dir, tail + segment * 0.5);
      m.scale.z = segment;
      m.material.opacity = Math.min(0.9, Math.max(0, m.__life / 0.05) * 0.9);
      if (m.__life <= 0) dead.push(m);
    });
    for (const m of dead) this.tracerPool.release(m);
  }

  _updateSparks(dt) {
    const dead = [];
    this.sparkPool.forEachActive((m) => {
      m.__life -= dt; const d = m.userData; d.vy -= 15 * dt;
      m.position.x += d.vx * dt; m.position.y += d.vy * dt; m.position.z += d.vz * dt;
      this._tmpDir.set(d.vx, d.vy, d.vz).normalize();
      m.quaternion.setFromUnitVectors(FORWARD, this._tmpDir);
      const t = Math.max(0, m.__life / m.__maxLife); m.material.opacity = t * t;
      if (m.__life <= 0) dead.push(m);
    });
    for (const m of dead) this.sparkPool.release(m);
  }

  _updateSmoke(dt) {
    const dead = [];
    this.smokePool.forEachActive((s) => {
      s.__life -= dt; const d = s.userData;
      s.position.x += d.vx * dt; s.position.y += d.vy * dt; s.position.z += d.vz * dt;
      d.vx *= Math.max(0, 1 - dt * 1.8); d.vz *= Math.max(0, 1 - dt * 1.8); d.vy += dt * 0.045;
      const age = 1 - Math.max(0, s.__life / s.__maxLife);
      const size = d.baseScale * (1 + age * 2.8); s.scale.setScalar(size);
      s.material.rotation += dt * 0.18;
      s.material.opacity = Math.sin(Math.min(1, age) * Math.PI) * 0.32;
      if (s.__life <= 0) dead.push(s);
    });
    for (const s of dead) this.smokePool.release(s);
  }

  _updateShells(dt) {
    const dead = [];
    this.shellPool.forEachActive((s) => {
      s.__life -= dt; const d = s.userData; d.vy -= 9.8 * dt;
      s.position.x += d.vx * dt; s.position.y += d.vy * dt; s.position.z += d.vz * dt;
      s.rotation.x += d.spin * dt; s.rotation.z += d.spin * 0.71 * dt;
      if (s.position.y < 0.035 && d.vy < 0) {
        s.position.y = 0.035; d.vy *= -0.28; d.vx *= 0.72; d.vz *= 0.72; d.spin *= 0.65;
      }
      if (s.__life <= 0) dead.push(s);
    });
    for (const s of dead) this.shellPool.release(s);
  }

  get stats() {
    return {
      muzzle: this.muzzlePool.stats, tracer: this.tracerPool.stats,
      spark: this.sparkPool.stats, hole: this.holePool.stats,
      smoke: this.smokePool.stats, shell: this.shellPool.stats,
    };
  }
}
