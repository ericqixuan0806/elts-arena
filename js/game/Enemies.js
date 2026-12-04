/**
 * Enemies —— 会动的敌人 + 波次系统（Stage 5 第一步）
 * ------------------------------------------------------------------
 * 设计约束（来自需求）：
 *   1. 不用 NavMesh / 复杂寻路 —— 一律「点对点平移 + 射线视线 + AABB 避障」，
 *      撞墙就沿另一轴滑，绝不卡墙角、不穿模。
 *   2. 接口与 Targets 完全一致（raycast / damage / update / aliveCount / reset /
 *      dummies），所以 WeaponSystem 的射击 → 金币 → 击杀图标 → 音效链路零改动。
 *   3. 敌人与玩家同为 100 血、同一把 VK-47（伤害 34 / 爆头×3）；靠"射速慢 +
 *      瞄准误差 + 首发预警"给玩家反应时间，而不是靠削弱数值。
 *   4. 敌人实体走 Pool，超上限直接放弃生成，绝不无限增长。
 *
 * AI 状态机：
 *   patrol ──看见玩家──▶ alert(停顿预警) ──▶ engage(找掩体/保持距离/开火)
 *     ▲                                              │
 *     └──────────── 丢失视界 4s ──────────────────────┘
 *   任意状态受击 → 变红闪烁 + 硬直；血量归零 → dead(倒下) → 回收。
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { Pool } from '../core/Pool.js';
import { rayAABB } from '../core/Raycast.js';
import { COLORS } from './World.js';
import { pickRoute } from './AiRoutes.js';
import { buildTacticalSoldier, animateSoldierStride } from './SoldierModel.js';

const E = CONFIG.enemy;
const W = CONFIG.wave;
const DEG = Math.PI / 180;
const EPS = 1e-4;

/** 可行走边界（跟随地图大小）：Stage 7 场地扩大到 ±44，不再写死 ±27 */
// 矩形边界：核弹小镇 44×68，不能再用单一半径卡死长边
const fieldLimit = (world) => ({
  x: (world?.wallX ?? world?.boundsX ?? 44) - 0.6,
  z: (world?.wallZ ?? world?.boundsZ ?? 44) - 0.6,
});

/**
 * 两翼突出部分热点（核弹小镇东西两翼：库房 z≈+13 / 车棚 z≈0 / 高台 z≈-14）。
 * 巡逻时按一定概率把敌人/人机的目标点导向这些热点，避免全员挤在主街。
 * 中心对称：每点同时给出 (x,z) 与对角 (-x,-z) 两个变体。
 */
const WING_HOTSPOTS = [
  { x: 25.5, z: 13 },    // 东翼库房
  { x: 26.5, z: 0 },     // 东翼车棚
  { x: 25.8, z: -14 },   // 东翼高台
  { x: -25.5, z: -13 },  // 西翼库房（对角）
  { x: -26.5, z: 0 },    // 西翼车棚
  { x: -25.8, z: 14 },   // 西翼高台
];
const pickWingHotspot = () => {
  const h = WING_HOTSPOTS[(Math.random() * WING_HOTSPOTS.length) | 0];
  // 落点加 ±1.5m 抖动，避免每次都停在完全相同的点
  return { x: h.x + (Math.random() - 0.5) * 3, z: h.z + (Math.random() - 0.5) * 3 };
};

/* ============================== 几何/材质缓存 ============================== */

/** 同类敌人共享几何体（Pool 复用时只改 position/rotation，不重建 mesh） */
function buildEnemyModel() {
  return buildTacticalSoldier({ team: 'red', isPvE: true });
}

/* ================================ 敌人 ================================ */

export class Enemies {
  constructor({ scene, world, effects = null, audio = null, onPlayerHit = null, onKill = null } = {}) {
    this.scene = scene;
    this.world = world;
    this.effects = effects;
    this.audio = audio;
    this.onPlayerHit = onPlayerHit;   // ({ damage, point, headshot }) => void
    this.onKill = onKill;             // 与 Targets 一致：({ target, headshot, point }) => void
    this.enabled = true;              // 训练场模式置 false：不刷怪、不参与射线命中
    // v0.12.30：AI 难度（新兵/标准/老兵）—— 从大厅选择，Game.refreshSettings 下发
    this.diff = E.difficulty?.normal || { aimMul: 1, reactMul: 1, fireMul: 1, dmgMul: 1 };

    this._tmpPoint = new THREE.Vector3();
    this._tmpDir = new THREE.Vector3();
    this._muzzleWorld = new THREE.Vector3();
    this._endPoint = new THREE.Vector3();

    /** 对象池：池满时 acquire 返回 null，直接放弃这次生成 */
    this.pool = new Pool({
      name: 'enemies',
      initial: 6,
      max: CONFIG.performance.pools.enemies,
      create: () => this._create(),
      reset: (enemy, spawn) => this._reset(enemy, spawn),
      onRelease: (enemy) => { enemy.group.visible = false; },
    });
  }

  /* ---------------------------- 创建 / 复用 ---------------------------- */

  _create() {
    const group = buildEnemyModel();
    // 池预热（prewarm）只调 create、不调 reset：这里必须先隐藏，
    // 否则 6 个未激活的红色敌人会叠在原点 (0,0)，每张图中央都立着一个"打不死的红人"。
    group.visible = false;
    this.scene.add(group);
    const { bodyMat, headMat, head, muzzle } = group.userData;
    return {
      group, bodyMat, headMat, head, muzzle,
      alive: false,
      hp: E.maxHp,
      maxHp: E.maxHp,
      sinceHit: 99,         // 距上次受击时间（秒）：AI 脱战自动回血用
      state: 'patrol',      // patrol | alert | engage | dead
      pos: new THREE.Vector3(),
      yaw: 0,
      flash: 0,
      stagger: 0,
      alertT: 0,
      lostT: 0,
      fireT: 0,
      firstShotT: 0,
      fall: 0,
      fallDir: 1,
      cleanup: 0,
      patrolTarget: new THREE.Vector3(),
      // v0.12.34：巡逻路线（二楼 / 两翼）。route 为空 = 老式就近随机巡逻
      route: null,
      routeIdx: 0,
      routeDir: 1,
      routeStuck: 0,
      routeSkip: 0,
      routeTick: 0,
      detour: null,
      coverPoint: null,
      coverT: 0,
      stepAcc: 0,           // v0.12.30 脚步节拍累计距离
      lastSeen: new THREE.Vector3(),
      boxBody: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      boxHead: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      spawnPoint: new THREE.Vector3(),
    };
  }

  _reset(enemy, spawn) {
    const p = spawn?.position || (Number.isFinite(spawn?.x) ? spawn : { x: 0, y: 0, z: 0 });
    enemy.pos.set(p.x, p.y || 0, p.z);
    enemy.spawnPoint.copy(enemy.pos);
    enemy.yaw = spawn?.yaw || 0;
    enemy.group.position.copy(enemy.pos);
    enemy.group.rotation.set(0, enemy.yaw + Math.PI, 0);   // v0.12.20：模型前方在 -Z，渲染 +180° 对准目标
    enemy.group.scale.set(1, 1, 1);
    enemy.group.visible = true;

    enemy.alive = true;
    enemy.hp = E.maxHp + (spawn?.hpBonus || 0);
    enemy.maxHp = enemy.hp;
    enemy.sinceHit = 0;
    enemy.state = 'patrol';
    enemy.flash = 0;
    enemy.stagger = 0;
    enemy.alertT = 0;
    enemy.lostT = 0;
    enemy.firstShotT = E.firstShotDelay * (this.diff?.reactMul ?? 1) + Math.random() * 0.5;
    enemy.fireT = Math.random() * 0.4;
    enemy.fall = 0;
    enemy.cleanup = 0;
    enemy.coverPoint = null;
    enemy.coverT = 0;
    enemy.lastSeen.copy(enemy.pos);
    // v2.1.1：脱困看门狗状态 + 单门箱出生出口点（先走出门口再巡逻）
    enemy.stuckT = 0; enemy.escapes = 0;
    enemy.exitTarget = (spawn?.kind === 'inside' || spawn?.position?.kind === 'inside')
      ? this._findExitPoint(enemy.pos.x, enemy.pos.z, enemy.pos.y, enemy.yaw)
      : null;
    if (enemy.exitTarget) {
      enemy.patrolTarget.set(enemy.exitTarget.x, enemy.exitTarget.y || 0, enemy.exitTarget.z);
    } else {
      this._pickPatrolTarget(enemy);
    }
    this._assignRoute(enemy);
    this._syncBoxes(enemy);
    enemy.bodyMat.emissive.setRGB(0, 0, 0);
    enemy.headMat.emissive.setRGB(0, 0, 0);
  }

  /** 找一个合法的出生点：离玩家足够远、不在实体内、尽量有掩体 */
  findSpawn(playerPos, rng = Math.random) {
    // v0.12.35：地图有动态候选表时优先用它（核弹小镇→木板后方、装卸货场→四角/单门箱），
    // 并选离玩家最安全(最远)的点。其余地图沿用下面的随机撒点逻辑。
    const dyn = this.world?.pickSpawn?.(null, [playerPos], rng);
    if (dyn) return { position: { x: dyn.x, y: dyn.y ?? 0, z: dyn.z, kind: dyn.kind ?? null }, yaw: dyn.yaw ?? 0 };

    const lim = fieldLimit(this.world);
    for (let attempt = 0; attempt < 24; attempt++) {
      const angle = rng() * Math.PI * 2;
      const dist = E.sightRange * (0.55 + rng() * 0.45);
      const x = playerPos.x + Math.cos(angle) * dist;
      const z = playerPos.z + Math.sin(angle) * dist;
      // 跟随地图边界，留 3m 边距
      if (Math.abs(x) > lim.x || Math.abs(z) > lim.z) continue;
      if (this.world.isInsideSolid(x, 0.1, z)) continue;
      if (this.world.isInsideSolid(x, 1.0, z)) continue;
      // 离玩家太近不要（防止背后贴脸刷）
      const minDist = Math.min(W.spawnMinDist, Math.max(8, Math.min(lim.x, lim.z) * 0.85));
      if (Math.hypot(x - playerPos.x, z - playerPos.z) < minDist) continue;
      return { position: { x, y: 0, z }, yaw: Math.atan2(playerPos.x - x, playerPos.z - z) };
    }
    // 兜底：固定远角（跟随边界，一定在场地内）
    const cx = lim.x - 8;
    const cz = lim.z - 8;
    const corners = [[-cx, -cz], [cx, -cz], [-cx, cz], [cx, cz]];
    const p = corners[Math.floor(rng() * corners.length)];
    return {
      position: { x: p[0], y: 0, z: p[1] },
      yaw: Math.atan2(playerPos.x - p[0], playerPos.z - p[1]),
    };
  }

  /** 生成一个敌人（池满返回 null） */
  spawn(spawn, hpBonus = 0) {
    return this.pool.acquire({ ...spawn, hpBonus });
  }

  /* -------------------------- 与 Targets 同接口 -------------------------- */

  /** 射线求交：返回最近命中的 { distance, point, part, target } */
  raycast(origin, dir, maxDist = 300) {
    if (!this.enabled) return null;
    let best = null;
    this.pool.forEachActive((enemy) => {
      if (!enemy.alive) return;
      for (const part of ['head', 'body']) {
        const t = rayAABB(origin, dir, part === 'head' ? enemy.boxHead : enemy.boxBody, maxDist);
        if (t === null || (best && t >= best.distance)) continue;
        best = {
          distance: t,
          part,
          target: enemy,
          point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
        };
      }
    });
    return best;
  }

  /**
   * 伤害入口：返回 { killed, headshot, damage }。
   * 爆头判定与伤害倍率都在这一处完成，保证扣血 / 飘字 / 金币完全一致。
   * headMultiplier 由武器传入（默认 1，兼容旧调用）。
   */
  damage(enemy, amount, part, point, headMultiplier = 1) {
    if (!enemy || !enemy.alive) return { killed: false, headshot: false, damage: 0 };

    // 双保险：命中 head 盒，或命中点高度 > 身高 80%（需求指定的规则）
    const headshot = part === 'head'
      || (point && (point.y - enemy.pos.y) > E.heightStand * E.bodyPartHeadRatio);
    const dealt = Math.round(amount * (headshot ? headMultiplier : 1));

    enemy.hp -= dealt;
    enemy.sinceHit = 0;   // 受击重置回血计时
    enemy.flash = 1;
    enemy.stagger = E.hitStaggerTime;

    if (enemy.hp <= 0) {
      this._kill(enemy, headshot, point);
      return { killed: true, headshot, damage: dealt };
    }
    return { killed: false, headshot, damage: dealt };
  }

  _kill(enemy, headshot, point) {
    enemy.alive = false;
    enemy.hp = 0;
    enemy.state = 'dead';
    enemy.fall = 0;
    enemy.cleanup = E.respawnCleanup;
    enemy.fallDir = Math.random() > 0.5 ? 1 : -1;
    enemy.flash = 1;
    enemy.bodyMat.emissive.setRGB(1, 0.25, 0.2);
    enemy.headMat.emissive.setRGB(1, 0.25, 0.2);
    this.onKill?.({ target: enemy, headshot, point });
  }

  /* -------------------------------- 更新 -------------------------------- */

  /**
   * @param {number} dt
   * @param {{ player: object, camera: THREE.Camera, waveActive: boolean }} ctx
   */
  update(dt, ctx = {}) {
    const player = ctx.player;
    if (!player) return;

    this.pool.forEachActive((enemy) => {
      if (!enemy.alive) {
        this._updateDead(enemy, dt);
        return;
      }
      // v0.12.30：脚步节拍基准 —— 记录本帧起点，移动距离累计到 stepAcc
      const px0 = enemy.pos.x;
      const pz0 = enemy.pos.z;

      // 命中闪红 + 受击硬直
      if (enemy.flash > 0) {
        enemy.flash = Math.max(0, enemy.flash - dt / E.hitFlashTime);
        const f = enemy.flash;
        enemy.bodyMat.emissive.setRGB(f, f * 0.18, f * 0.12);
        enemy.headMat.emissive.setRGB(f, f * 0.18, f * 0.12);
      }
      enemy.stagger = Math.max(0, enemy.stagger - dt);

      // 脱战自动回血：距上次受击 > delay 且安全（丢失玩家视线或在掩体后）时回复
      this._updateRegen(enemy, dt);

      // 视线判定（视野锥 + 距离 + 场景遮挡）
      const eye = this._tmpPoint.set(enemy.pos.x, enemy.pos.y + 1.5, enemy.pos.z);
      const pEye = player.position;
      const pY = pEye.y + (player.eyeCur || 1.68);
      const visible = this._canSee(enemy, eye, pEye.x, pY, pEye.z);

      if (visible) {
        enemy.lostT = 0;
        enemy.lastSeen.set(pEye.x, 0, pEye.z);
        if (enemy.state === 'patrol') {
          enemy.state = 'alert';
          enemy.alertT = 0;
        }
      } else {
        enemy.lostT += dt;
        if (enemy.lostT > E.loseSightTime && enemy.state !== 'patrol') {
          enemy.state = 'patrol';
          enemy.coverPoint = null;
          this._pickPatrolTarget(enemy);
        }
      }

      // 状态机推进
      if (enemy.stagger <= 0) {
        if (enemy.state === 'patrol') this._doPatrol(enemy, dt);
        else if (enemy.state === 'alert') this._doAlert(enemy, dt);
        else if (enemy.state === 'engage') this._doEngage(enemy, dt, player, visible);
      }

      // 朝向：交战时面向玩家；巡逻时面向移动方向
      if (enemy.state === 'engage' || enemy.state === 'alert') {
        enemy.yaw = Math.atan2(pEye.x - enemy.pos.x, pEye.z - enemy.pos.z);
      }
      this._followGround(enemy, dt);
      enemy.group.position.copy(enemy.pos);
      // v0.12.30 敌人脚步：按位移距离触发，声像/音量随方位与距离衰减，
      // 戴耳机可以靠脚步判断"左边还是右边有人绕后"。
      const moved = Math.hypot(enemy.pos.x - px0, enemy.pos.z - pz0);
      animateSoldierStride(enemy.group, moved / Math.max(dt, 1e-4), dt, 0);
      enemy.stepAcc = (enemy.stepAcc || 0) + moved;
      if (moved > 0.002 && enemy.stepAcc >= 1.35) {
        enemy.stepAcc = 0;
        this._footstepFx(enemy, player);
      }
      // v2.1.1 脱困看门狗：有移动意图却连续 1.6s 几乎没位移 → 找可达脱困点；
      // 连续 3 次仍困死 → 无声重定位到离玩家安全的新出生点。
      // （原地架枪射击不算困死：只在巡逻、或交战中需要转移/找掩体时才计时）
      const wantMove = enemy.state === 'patrol'
        || (enemy.state === 'engage'
          && (enemy.coverPoint != null
            || Math.hypot(player.position.x - enemy.pos.x, player.position.z - enemy.pos.z) > E.keepDistance + 3));
      if (wantMove && enemy.stagger <= 0) {
        if (moved < 0.006) enemy.stuckT += dt; else enemy.stuckT = 0;
        if (enemy.stuckT > 1.6) {
          enemy.stuckT = 0;
          enemy.escapes += 1;
          const esc = this._findEscape(enemy);
          if (esc) enemy.patrolTarget.set(esc.x, enemy.pos.y, esc.z);
          if (enemy.coverPoint) enemy.coverPoint = null;   // 掩体选到够不着的地方 → 重找
          enemy.patrolT = 0;
          if (enemy.escapes >= 3) this._relocateEnemy(enemy, player);
        }
      }
      // v0.12.20 修复 AI 朝向反向：模型枪口/脸建在局部 -Z（muzzle z=-0.84），
      // 而 yaw=atan2(dx,dz) 是让 +Z 对准目标（视锥/移动逻辑仍用 +Z，保持不变）。
      // 渲染时 +180° 让模型前方(-Z)对准射击方向，身体与枪口朝向玩家。
      enemy.group.rotation.y = enemy.yaw + Math.PI;
      this._syncBoxes(enemy);
    });
  }

  _updateDead(enemy, dt) {
    if (enemy.fall < 1) {
      enemy.fall = Math.min(1, enemy.fall + dt / E.fallTime);
      const t = 1 - (1 - enemy.fall) ** 3;
      enemy.group.rotation.z = enemy.fallDir * t * 1.5;
      enemy.group.position.y = enemy.pos.y - t * 0.15;
    }
    enemy.cleanup -= dt;
    if (enemy.cleanup <= 0) this.pool.release(enemy);
  }

  /* -------------------------------- AI -------------------------------- */

  /** 视线：距离 + 视锥 + 场景遮挡（从敌人眼睛打一条射线到玩家眼睛） */
  _canSee(enemy, eye, px, py, pz) {
    const dx = px - eye.x;
    const dz = pz - eye.z;
    const dist = Math.hypot(dx, dz);
    if (dist > E.sightRange || dist < EPS) return false;

    // 视锥：朝 player 方向与自身 yaw 的夹角
    const fx = Math.sin(enemy.yaw);
    const fz = Math.cos(enemy.yaw);
    const cos = (fx * dx + fz * dz) / dist;
    if (cos < E.fovCos) return false;

    const dy = py - eye.y;
    const len = Math.hypot(dx, dy, dz);
    const dir = this._tmpDir.set(dx / len, dy / len, dz / len);
    const hit = this.world.raycast(eye, dir, len - 0.25);
    return !hit;
  }

  /**
   * v0.12.34：给 60% 的人机分配一条「进攻路线」，强制它们上二楼 / 进两翼。
   * 只在这张图配了路线时才生效（目前是核弹小镇）；其余图保持原逻辑。
   */
  _assignRoute(enemy) {
    enemy.route = null;
    enemy.routeIdx = 0;
    enemy.routeDir = 1;
    enemy.routeStuck = 0;
    enemy.routeSkip = 0;
    enemy.routeTick = 0;
    enemy.detour = null;
    if (Math.random() > 0.6) return;
    const r = pickRoute(this.world?.mapId, enemy.pos);
    if (r) enemy.route = r;
  }

  /** 沿路线逐点推进；到终点后原路折返（ping-pong），撞墙先横向绕、再跳点 */
  _doRoute(enemy, dt) {
    const route = enemy.route;
    if (!route) return false;

    if (enemy.detour) {
      enemy.detour.t -= dt;
      const done = this._moveTowards(enemy, enemy.detour, E.patrolSpeed, dt, 0.45);
      if (done || enemy.detour.t <= 0) enemy.detour = null;
      return true;
    }

    const p = route.points[enemy.routeIdx];
    if (!p) { enemy.route = null; return false; }
    const tgt = { x: p[0], z: p[2] };
    const before = Math.hypot(tgt.x - enemy.pos.x, tgt.z - enemy.pos.z);

    if (this._moveTowards(enemy, tgt, E.patrolSpeed, dt, 0.7)) {
      this._advanceRoute(enemy);
      enemy.routeStuck = 0;
      return true;
    }

    // 每 0.4s 采样一次「有没有靠近」，没靠近就开始绕 / 跳点
    enemy.routeTick += dt;
    if (enemy.routeTick < 0.4) return true;
    enemy.routeTick = 0;
    const after = Math.hypot(tgt.x - enemy.pos.x, tgt.z - enemy.pos.z);
    if (before - after > 0.06) { enemy.routeStuck = 0; return true; }

    enemy.routeStuck++;
    if (enemy.routeStuck === 1) {
      // 第一步：挑一个横向可达点侧移（绕过墙角 / 楼梯扶手 / 门口家具）
      enemy.detour = this._routeDetour(enemy, tgt);
      if (enemy.detour) enemy.detour.t = 1.2;
    } else if (enemy.routeStuck >= 3) {
      enemy.routeStuck = 0;
      enemy.routeSkip++;
      this._advanceRoute(enemy);
      if (enemy.routeSkip >= 4) {
        // 连续 4 个点都绕不过去（换图/被玩家堵住）→ 放弃路线，回到普通巡逻
        enemy.route = null;
        this._pickPatrolTarget(enemy);
        return false;
      }
    }
    return true;
  }

  _advanceRoute(enemy) {
    const n = enemy.route?.points.length || 0;
    if (!n) { enemy.route = null; return; }
    enemy.routeIdx += enemy.routeDir;
    if (enemy.routeIdx >= n) { enemy.routeIdx = Math.max(0, n - 2); enemy.routeDir = -1; enemy.routeSkip = 0; }
    else if (enemy.routeIdx < 0) { enemy.routeIdx = Math.min(n - 1, 1); enemy.routeDir = 1; enemy.routeSkip = 0; }
  }

  /** 横向绕行点：垂直于目标方向的 ±1.2 / ±2.0m，取第一个不被挡的 */
  _routeDetour(enemy, tgt) {
    const dx = tgt.x - enemy.pos.x;
    const dz = tgt.z - enemy.pos.z;
    const len = Math.hypot(dx, dz) || 1;
    const px = -dz / len;
    const pz = dx / len;
    for (const off of [1.4, -1.4, 2.2, -2.2]) {
      for (const fwd of [0.8, 0.2]) {
        const x = enemy.pos.x + px * off + (dx / len) * fwd;
        const z = enemy.pos.z + pz * off + (dz / len) * fwd;
        if (!this._blocked(x, z, enemy)) return { x, z, t: 1.2 };
      }
    }
    return null;
  }

  _doPatrol(enemy, dt) {
    // v2.1.1：出生在单门箱内部 —— 先走出门口，否则一辈子贴箱壁发呆
    if (enemy.exitTarget) {
      const d = Math.hypot(enemy.exitTarget.x - enemy.pos.x, enemy.exitTarget.z - enemy.pos.z);
      if (d < 1.0) { enemy.exitTarget = null; this._pickPatrolTarget(enemy); }
      else { this._moveTowards(enemy, enemy.exitTarget, E.patrolSpeed, dt, 0.5); return; }
    }
    // v0.12.34：有路线的优先走路线（二楼 / 两翼）
    if (enemy.route) { this._doRoute(enemy, dt); return; }
    // 卡住看门狗：同一个点走太久还没到（绕掩体贴角磨蹭）就重选目标。
    // 两翼热点较远，给更长的 10s 时限，避免还没走到就被重选。
    const limit = enemy.patrolFar ? 10 : 4;
    enemy.patrolT = (enemy.patrolT || 0) + dt;
    if (enemy.patrolT > limit) {
      this._pickPatrolTarget(enemy);
      enemy.patrolT = 0;
      return;
    }
    if (this._moveTowards(enemy, enemy.patrolTarget, E.patrolSpeed, dt, E.patrolPickMin)) {
      this._pickPatrolTarget(enemy);
      enemy.patrolT = 0;
    }
  }

  _doAlert(enemy, dt) {
    // 发现玩家后先停步预警，给玩家反应时间（也是"寻找掩体"的决策窗口）
    enemy.alertT += dt;
    if (enemy.alertT >= E.alertDelay * (this.diff?.reactMul ?? 1)) {
      enemy.state = 'engage';
      enemy.coverT = 0;
      enemy.coverPoint = this._findCover(enemy);
    }
  }

  _doEngage(enemy, dt, player, visible) {
    const px = player.position.x;
    const pz = player.position.z;
    const dist = Math.hypot(px - enemy.pos.x, pz - enemy.pos.z);

    // 掩体失效/超时 → 重找（每 2.6s 一次，避免每帧 O(n) 遍历碰撞体）
    enemy.coverT -= dt;
    if (enemy.coverT <= 0 || !enemy.coverPoint) {
      enemy.coverPoint = this._findCover(enemy);
      enemy.coverT = E.coverRepathTime;
    }

    // 移动决策：优先去掩体；没掩体就维持理想交战距离
    if (enemy.coverPoint) {
      this._moveTowards(enemy, enemy.coverPoint, E.engageSpeed, dt, 0.7);
    } else if (dist > E.keepDistance + 3) {
      this._moveTowards(enemy, { x: px, y: 0, z: pz }, E.engageSpeed, dt, E.keepDistance);
    } else if (dist < E.keepDistance * 0.55) {
      // 太近则后撤（点对点背离）
      const a = Math.atan2(enemy.pos.x - px, enemy.pos.z - pz);
      this._moveTowards(enemy, {
        x: enemy.pos.x + Math.sin(a) * 4,
        y: 0,
        z: enemy.pos.z + Math.cos(a) * 4,
      }, E.engageSpeed * 0.8, dt, 0.5);
    }

    // 开火：有视线 + 射程内 + 首发预警结束
    enemy.fireT -= dt;
    enemy.firstShotT -= dt;
    if (!visible || dist > E.maxRange || enemy.firstShotT > 0 || enemy.fireT > 0) return;

    enemy.fireT = E.fireInterval * (this.diff?.fireMul ?? 1) * (0.85 + Math.random() * 0.3);
    this._fire(enemy, player);
  }

  /** 点对点平移 + 逐轴 AABB 避障；返回是否已到达目标 */
  _moveTowards(enemy, target, speed, dt, arriveDist) {
    const dx = target.x - enemy.pos.x;
    const dz = target.z - enemy.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= arriveDist) return true;

    const step = Math.min(speed * dt, dist);
    const mx = (dx / dist) * step;
    const mz = (dz / dist) * step;

    // 逐轴分离：撞墙就沿另一轴滑（不寻路，但不会卡死）
    if (!this._blocked(enemy.pos.x + mx, enemy.pos.z, enemy)) enemy.pos.x += mx;
    if (!this._blocked(enemy.pos.x, enemy.pos.z + mz, enemy)) enemy.pos.z += mz;
    return false;
  }

  /** 敌人胶囊近似 AABB 与场景碰撞体重叠？ */
  _blocked(x, z, enemy) {
    const r = E.radius;
    const y0 = enemy.pos.y + 0.05;
    const y1 = enemy.pos.y + E.heightStand;
    for (const c of this.world.colliders) {
      if (c.max.y <= enemy.pos.y + 0.46) continue;   // 低台阶（台地/路缘/踏步）直接踏上
      if (
        x + r > c.min.x + EPS && x - r < c.max.x - EPS &&
        z + r > c.min.z + EPS && z - r < c.max.z - EPS &&
        y1 > c.min.y + EPS && y0 < c.max.y - EPS
      ) return true;
    }
    return false;
  }

  /** 地面高度跟随：走在台地 / 路缘 / 楼梯踏步上时 y 平滑贴地 */
  _followGround(enemy, dt) {
    const r = E.radius;
    const x = enemy.pos.x, z = enemy.pos.z;
    let top = 0;
    for (const c of this.world.colliders) {
      if (x + r > c.min.x && x - r < c.max.x && z + r > c.min.z && z - r < c.max.z) {
        if (c.max.y <= enemy.pos.y + 0.5 && c.max.y > top) top = c.max.y;
      }
    }
    enemy.pos.y += (top - enemy.pos.y) * Math.min(1, dt * 10);
  }

  /** 脱战自动回血：超 5 秒未受击 + 安全（不在交战视线内）→ 按 rate/s 回复 */
  _updateRegen(enemy, dt) {
    const R = CONFIG.aiRegen || {};
    const delay = R.delay ?? 5.0;
    const rate = R.rate ?? 18;
    enemy.sinceHit = (enemy.sinceHit || 0) + dt;
    if (enemy.hp >= enemy.maxHp || enemy.sinceHit < delay) return;
    // 安全判定：非交战态，或虽交战但已丢失目标视线（lostT>0）—— 不做残血靶子
    const safe = enemy.state === 'patrol' || enemy.lostT > 0.5 || !!enemy.coverPoint;
    if (!safe) return;
    enemy.hp = Math.min(enemy.maxHp, enemy.hp + rate * dt);
  }

  _pickPatrolTarget(enemy) {
    // v0.12.19：约 30% 概率把巡逻目标导向两翼突出部分（库房/车棚/高台），
    // 让敌人不总挤在主街 —— 其余情况沿用出生点附近的常规巡逻。
    if (this.world?.mapId === 'nuketown' && Math.random() < 0.3) {
      const h = pickWingHotspot();
      if (!this._blocked(h.x, h.z, enemy)) {
        enemy.patrolTarget.set(h.x, 0, h.z);
        enemy.patrolFar = true;   // 翼区较远：交给看门狗延长时限
        return;
      }
    }
    enemy.patrolFar = false;
    // 三重校验：点不被挡 + 直线沿途不被挡（选到墙后的点会让敌人贴墙磨蹭）
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = E.patrolRadius * (0.35 + Math.random() * 0.65);
      const x = enemy.spawnPoint.x + Math.cos(a) * r;
      const z = enemy.spawnPoint.z + Math.sin(a) * r;
      const lim = fieldLimit(this.world);
      if (Math.abs(x) > lim.x || Math.abs(z) > lim.z || this._blocked(x, z, enemy)) continue;
      if (!this._pathClear(enemy.spawnPoint.x, enemy.spawnPoint.z, x, z, enemy)) continue;
      enemy.patrolTarget.set(x, 0, z);
      return;
    }
    enemy.patrolTarget.set(enemy.spawnPoint.x, 0, enemy.spawnPoint.z);
  }

  /** v2.1.1：采样点周围 0.9m 环 8 个方向的阻挡数 —— 越少越开阔（箱内点必然贴墙多） */
  _openness(x, z, ref) {
    let blocked = 0;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      if (this._blocked(x + Math.sin(a) * 0.9, z + Math.cos(a) * 0.9, ref)) blocked++;
    }
    return blocked;
  }

  /**
   * v2.1.1：从被围死的位置（单门箱内部 / 地形夹角）找出口。
   * 16 方向 × 递增半径采样，在可达候选里选开口度最高（贴墙最少）的点；
   * 箱内点即使可达也会被更开阔的门口/箱外点压过。preferYaw（门口朝向）只作平分决胜。
   */
  _findExitPoint(x, z, y, preferYaw = null) {
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      for (const r of [1.4, 2.2, 3.2, 4.5, 6.0, 8.0]) {
        const px = x + Math.sin(a) * r;
        const pz = z + Math.cos(a) * r;
        const probe = { pos: { x, y, z } };
        if (this._blocked(px, pz, probe)) continue;
        if (!this._pathClear(x, z, px, pz, probe)) continue;
        const score = 8 - this._openness(px, pz, probe)
          + (Number.isFinite(preferYaw) && Math.abs(Math.atan2(Math.sin(a - preferYaw), Math.cos(a - preferYaw))) < 0.6 ? 0.5 : 0);
        if (score > bestScore) { bestScore = score; best = { x: px, y: y || 0, z: pz }; }
      }
    }
    return best;
  }

  /** v2.1.1：脱困看门狗用 —— 在可达候选里选最开阔的脱困点 */
  _findEscape(enemy) {
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + Math.random() * 0.3;
      for (const r of [1.4, 2.2, 3.2, 4.5, 6.0, 8.0]) {
        const px = enemy.pos.x + Math.sin(a) * r;
        const pz = enemy.pos.z + Math.cos(a) * r;
        if (this._blocked(px, pz, enemy)) continue;
        if (!this._pathClear(enemy.pos.x, enemy.pos.z, px, pz, enemy)) continue;
        const score = 8 - this._openness(px, pz, enemy);
        if (score > bestScore) { bestScore = score; best = { x: px, y: enemy.pos.y, z: pz }; }
      }
    }
    return best;
  }

  /**
   * v2.1.1：连续 3 次脱困失败 —— 无声重定位到离玩家安全的新出生点
   * （不判死、不掉奖励；好过一整局挂在出生点发呆）。
   */
  _relocateEnemy(enemy, player) {
    enemy.escapes = 0;
    enemy.stuckT = 0;
    const ns = this.findSpawn(player.position);
    if (ns?.position) {
      enemy.pos.set(ns.position.x, ns.position.y || 0, ns.position.z);
      enemy.spawnPoint.copy(enemy.pos);
      enemy.group.position.copy(enemy.pos);
      enemy.yaw = ns.yaw || 0;
      enemy.lastSeen.copy(enemy.pos);
      enemy.lostT = 99;
      enemy.coverPoint = null; enemy.coverT = 0;
      enemy.exitTarget = this._findExitPoint(enemy.pos.x, enemy.pos.z, enemy.pos.y, enemy.yaw);
      if (enemy.exitTarget) enemy.patrolTarget.set(enemy.exitTarget.x, enemy.exitTarget.y || 0, enemy.exitTarget.z);
      else this._pickPatrolTarget(enemy);
      this._syncBoxes(enemy);
    }
  }

  /** 粗路径检查：直线采样 6 个中途点都未被挡，才认为可直达 */  _pathClear(x0, z0, x1, z1, enemy) {
    for (let i = 1; i <= 6; i++) {
      const t = i / 7;
      if (this._blocked(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t, enemy)) return false;
    }
    return true;
  }

  /**
   * 找掩体：从场景碰撞体里挑一个「能挡住玩家视线、且离自己近」的，
   * 站到它的背侧（掩体中心 → 远离玩家方向，偏移半个厚度 + 0.6m）。
   * 找不到就返回 null（退化为保持距离射击）。
   */
  _findCover(enemy) {
    const px = enemy.lastSeen.x;
    const pz = enemy.lastSeen.z;
    let best = null;
    let bestScore = Infinity;

    for (const c of this.world.colliders) {
      const top = c.max.y;
      const cx = (c.min.x + c.max.x) / 2;
      const cz = (c.min.z + c.max.z) / 2;
      const w = c.max.x - c.min.x;
      const d = c.max.z - c.min.z;
      // 只要能半身掩护的矮掩体（0.7~1.8m），太高的墙不算"掩体点"
      if (top < 0.7 || top > 1.8) continue;
      if (w < 0.3 || d < 0.3) continue;
      const distC = Math.hypot(cx - px, cz - pz);
      if (distC > E.coverSearchRange) continue;

      // 掩体背侧：以玩家→掩体方向继续延伸，站到掩体后面
      const a = Math.atan2(cx - px, cz - pz);
      const offX = Math.abs(Math.sin(a)) * w * 0.5 + Math.abs(Math.cos(a)) * d * 0.5 + 0.65;
      const offZ = Math.abs(Math.cos(a)) * w * 0.5 + Math.abs(Math.sin(a)) * d * 0.5 + 0.65;
      const sx = cx + Math.sin(a) * offX;
      const sz = cz + Math.cos(a) * offZ;
      const lim = fieldLimit(this.world);
      if (Math.abs(sx) > lim.x || Math.abs(sz) > lim.z) continue;
      if (this._blockedAt(sx, sz, enemy.pos.y)) continue;

      const score = Math.hypot(sx - enemy.pos.x, sz - enemy.pos.z) + distC * 0.35;
      if (score < bestScore) {
        bestScore = score;
        best = { x: sx, y: 0, z: sz };
      }
    }
    return best;
  }

  _blockedAt(x, z, y) {
    const r = E.radius;
    for (const c of this.world.colliders) {
      if (
        x + r > c.min.x + EPS && x - r < c.max.x - EPS &&
        z + r > c.min.z + EPS && z - r < c.max.z - EPS &&
        y + E.heightStand > c.min.y + EPS && y + 0.05 < c.max.y - EPS
      ) return true;
    }
    return false;
  }

  /** 敌人脚步（v0.12.30）：按玩家朝向算声像，30m 外快速衰减 */
  _footstepFx(enemy, player) {
    if (!this.audio?.footstep) return;
    const dx = enemy.pos.x - player.position.x;
    const dz = enemy.pos.z - player.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 34) return;
    const rightX = Math.cos(player.yaw || 0);
    const rightZ = -Math.sin(player.yaw || 0);
    const pan = dist < 0.01 ? 0 : Math.max(-1, Math.min(1, (dx * rightX + dz * rightZ) / dist));
    const near = Math.max(0, Math.min(1, 1 - dist / 34));
    // v0.12.35：传声源世界坐标走 HRTF（前后左右可辨），pan/near 作为降级
    this.audio.footstep({
      vol: 0.62, sprint: enemy.state === 'engage', pan, near,
      pos: { x: enemy.pos.x, y: enemy.pos.y || 0, z: enemy.pos.z },
    });
  }

  /** 敌人开火：射线带瞄准误差 → 场景遮挡判定 → 命中玩家则回调扣血 */
  _fire(enemy, player) {
    enemy.muzzle.getWorldPosition(this._muzzleWorld);
    const px = player.position.x;
    // 瞄准玩家躯干中心（约身高 55%），而不是头部 —— 敌人很难打出爆头，
    // 保证"100 血 vs 34 伤害"有足够反应余地（需求：伤害不要太高）
    const ph = player.height || 1.8;
    const py = player.position.y + ph * 0.55;
    const pz = player.position.z;

    // 瞄准误差：基础 + 玩家移动附加；每波略微收紧
    const wave = this.waveIndex || 0;
    const aimMul = this.diff?.aimMul ?? 1;
    const errDeg = Math.max(0.5,
      (E.aimErrorDeg - wave * W.aimBonusPerWave + (player.speed > 3 ? E.aimErrorMove : 0)) * aimMul);
    const err = errDeg * DEG;
    const dir = this._tmpDir.set(
      px - this._muzzleWorld.x + (Math.random() - 0.5) * 2 * err,
      py - this._muzzleWorld.y + (Math.random() - 0.5) * 2 * err * 0.6,
      pz - this._muzzleWorld.z + (Math.random() - 0.5) * 2 * err
    ).normalize();

    const distToPlayer = Math.hypot(
      px - this._muzzleWorld.x, py - this._muzzleWorld.y, pz - this._muzzleWorld.z);
    const worldHit = this.world.raycast(this._muzzleWorld, dir, E.maxRange);
    const blocked = worldHit && worldHit.distance < distToPlayer - 0.35;

    // 拖尾：从枪口画到命中点或最大射程
    if (this.effects) {
      this._endPoint.copy(this._muzzleWorld).addScaledVector(dir,
        blocked ? worldHit.distance : Math.min(E.maxRange, distToPlayer + 4));
      this.effects.tracer(this._muzzleWorld, this._endPoint);
      this.effects.muzzle(this._muzzleWorld, 0.65, 0xffd98a, dir);
    }
    // 敌人枪声（v2.1.1：空间定位 + 距离衰减回响，远处闷雷近处脆响）
    this.audio?.enemyShoot?.({
      pos: { x: this._muzzleWorld.x, y: this._muzzleWorld.y, z: this._muzzleWorld.z },
      dist: distToPlayer,
      category: 'AR',
    });

    if (blocked) return;

    // 玩家命中盒（胶囊近似 AABB，含蹲姿高度）
    const playerBox = {
      min: { x: px - CONFIG.player.radius, y: player.position.y, z: pz - CONFIG.player.radius },
      max: { x: px + CONFIG.player.radius, y: player.position.y + ph, z: pz + CONFIG.player.radius },
    };
    const t = rayAABB(this._muzzleWorld, dir, playerBox, E.maxRange);
    if (t === null) return;

    const hitY = this._muzzleWorld.y + dir.y * t;
    // 识别爆头仅用于"红屏更强"的反馈层；伤害固定为基础值，不吃 ×3 秒杀
    const headshot = (hitY - player.position.y) > ph * E.bodyPartHeadRatio;
    this.onPlayerHit?.({
      damage: Math.round(E.damage * (this.diff?.dmgMul ?? 1)), headshot,
      point: {
        x: this._muzzleWorld.x + dir.x * t,
        y: hitY,
        z: this._muzzleWorld.z + dir.z * t,
      },
    });
  }

  /* ------------------------------ 辅助 ------------------------------ */

  _syncBoxes(enemy) {
    const p = enemy.pos;
    const r = E.radius;
    const b = enemy.boxBody;
    b.min.x = p.x - r; b.max.x = p.x + r;
    // 躯干盒顶抬到 1.60（模型肩线 ~1.42 上方留余量）：玩家站立眼高约 1.73m，
    // 远处平视时射线落点在 1.5~1.7m，旧版 1.44 顶会让这些射击全部落空。
    b.min.y = p.y + 0.05; b.max.y = p.y + 1.60;
    b.min.z = p.z - r; b.max.z = p.z + r;
    const h = enemy.boxHead;
    h.min.x = p.x - 0.17; h.max.x = p.x + 0.17;
    h.min.y = p.y + 1.60; h.max.y = p.y + E.heightStand;
    h.min.z = p.z - 0.17; h.max.z = p.z + 0.17;
  }

  /** 兼容旧测试脚本：暴露活跃敌人数组快照 */
  get dummies() {
    const out = [];
    this.pool.forEachActive((e) => out.push(e));
    return out;
  }

  get aliveCount() {
    let n = 0;
    this.pool.forEachActive((e) => { if (e.alive) n++; });
    return n;
  }

  get activeCount() {
    return this.pool.activeCount;
  }

  get stats() {
    return this.pool.stats;
  }

  /** 模式切换：闯关显示机器人，训练场隐藏并全部回收 */
  setEnabled(v) {
    this.enabled = !!v;
    if (!this.enabled) this.reset();
  }

  /** v0.12.30：切换 AI 难度（easy / normal / hard），对已在场的敌人即时生效 */
  setDifficulty(id = 'normal') {
    const d = E.difficulty?.[id] || E.difficulty?.normal;
    this.diff = d || { aimMul: 1, reactMul: 1, fireMul: 1, dmgMul: 1 };
  }

  /** 重开一局：全部敌人立刻回收 */
  reset() {
    this.pool.releaseAll();
    this.waveIndex = 0;
  }
}

/* ============================== 波次系统 ============================== */

/**
 * WaveManager —— 3 → 5 → 8 递增，全灭后休整再刷下一波。
 * 只持有"逻辑"，生成交给 Enemies（走对象池），显示交给 HUD（回调）。
 */
export class WaveManager {
  constructor({ enemies, player, hud, audio = null, onPlayerHit = null } = {}) {
    this.enemies = enemies;
    this.player = player;
    this.hud = hud;
    this.audio = audio;
    this.onPlayerHit = onPlayerHit;

    this.waveIndex = 0;         // 当前波次（0 基）
    this.state = 'idle';        // idle | spawning | fighting | intermission | cleared
    this.timer = 0;
    this.toSpawn = 0;
    this.spawned = 0;
    this.totalKills = 0;

    // 敌人击杀 → 波次进度（金币仍由 WeaponSystem 走 Store 加）
    this.enemies.onKill = (info) => {
      this.totalKills++;
      this.hud?.setWaveProgress?.(this.enemies.aliveCount, this.toSpawn);
      // 允许上层扩展击杀回调（击杀图标/音效在 WeaponSystem 里已经做了）
      this.onKill?.(info);
    };
  }

  /** 开始第一波 */
  start() {
    this.waveIndex = 0;
    this.totalKills = 0;
    this.enemies.reset();
    this.enemies.waveIndex = 0;
    this.state = 'intermission';
    this.timer = 1.2;   // 开局短暂准备时间
    this.hud?.setWave?.(1, W.counts[0]);
  }

  /** 当前波应有的敌人数 */
  countForWave(index) {
    if (index < W.counts.length) return W.counts[index];
    return W.counts[W.counts.length - 1] + (index - W.counts.length + 1);
  }

  update(dt) {
    if (this.state === 'idle' || this.state === 'cleared') return;

    if (this.state === 'intermission') {
      this.timer -= dt;
      if (this.timer <= 0) this._beginWave();
      return;
    }

    if (this.state === 'spawning') {
      this.timer -= dt;
      if (this.timer <= 0 && this.spawned < this.toSpawn) {
        const spawn = this.enemies.findSpawn(this.player.position);
        const hpBonus = this.waveIndex * W.hpPerWave;
        if (this.enemies.spawn(spawn, hpBonus)) this.spawned++;
        this.timer = W.spawnStagger;
        if (this.spawned >= this.toSpawn) this.state = 'fighting';
      }
      return;
    }

    if (this.state === 'fighting') {
      this.hud?.setWaveProgress?.(this.enemies.aliveCount, this.toSpawn);
      if (this.enemies.aliveCount === 0) {
        this.hud?.toast?.(`第 ${this.waveIndex + 1} 波清空 · +${W.rewardPerWave} 金币`, 2200);
        this.onWaveClear?.(this.waveIndex, W.rewardPerWave);
        this.waveIndex++;
        this.enemies.waveIndex = this.waveIndex;
        this.state = 'intermission';
        this.timer = W.intermission;
        this.hud?.setWave?.(this.waveIndex + 1, this.countForWave(this.waveIndex));
      }
    }
  }

  _beginWave() {
    this.toSpawn = this.countForWave(this.waveIndex);
    this.spawned = 0;
    this.timer = 0;
    this.state = 'spawning';
    this.enemies.waveIndex = this.waveIndex;
    this.hud?.setWave?.(this.waveIndex + 1, this.toSpawn);
    this.hud?.toast?.(`第 ${this.waveIndex + 1} 波 · ${this.toSpawn} 名敌人`, 1800);
  }

  stop() {
    this.state = 'idle';
    this.enemies.reset();
  }
}
