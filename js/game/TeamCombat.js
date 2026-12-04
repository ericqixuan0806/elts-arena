/**
 * TeamCombat —— 团队死斗（5v5）系统（Stage 7）
 * ------------------------------------------------------------------
 * 规则：蓝队 = 玩家 + 4 名 AI 队友；红队 = 5 名 AI 敌人。
 *       任意一方击杀得分，先到 scoreLimit（默认 30）或时间耗尽分高者胜。
 *       玩家/AI 阵亡后数秒在原阵营出生点重生（死亡不结束比赛）。
 *
 * 设计约束（延续 Enemies 的轻量思路）：
 *   1. 不用 NavMesh：点对点平移 + 视线射线 + 逐轴 AABB 避障；
 *   2. 接口与 Enemies/Targets 一致（raycast / damage / update / reset），
 *      所以 WeaponSystem 的射击链路零改动；
 *   3. 10 个 bot 常驻场景，切模式时用 visible + enabled 门控，不再反复 new；
 *   4. 阵营判定统一在 _canHit(attackerTeam, target)：同队不误伤。
 *
 * AI 行为（比 PvE 敌人更"活"但没有复杂战术）：
 *   patrol → 发现最近敌方目标（玩家或敌队 bot）→ engage（保持距离 + 找掩体 + 开火）
 *   丢失目标 3s 回巡逻；阵亡 → 倒下 → 重生倒计时 → 出生点复活。
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { rayAABB } from '../core/Raycast.js';
import { pickRoute } from './AiRoutes.js';
import { buildTacticalSoldier, animateSoldierStride } from './SoldierModel.js';

const E = CONFIG.enemy;
const DEG = Math.PI / 180;
const EPS = 1e-4;

/** 阵营配置：颜色区分敌我（玩家=蓝，敌人=红） */
export const TEAMS = {
  blue: { name: '蓝队', color: 0x3fa9ff, head: 0xffe0c0, dark: 0x1b3a5c },
  red: { name: '红队', color: 0xef476f, head: 0xffd9c0, dark: 0x5c1b2c },
};

/**
 * 两翼突出部分热点（与 Enemies.js 同源）：巡逻时按比例导向，
 * 让人机不总在主街对枪，而是会去两翼库房/车棚/高台争夺点位。
 */
const WING_HOTSPOTS = [
  { x: 25.5, z: 13 }, { x: 26.5, z: 0 }, { x: 25.8, z: -14 },
  { x: -25.5, z: -13 }, { x: -26.5, z: 0 }, { x: -25.8, z: 14 },
];
const pickWingHotspot = () => {
  const h = WING_HOTSPOTS[(Math.random() * WING_HOTSPOTS.length) | 0];
  return { x: h.x + (Math.random() - 0.5) * 3, z: h.z + (Math.random() - 0.5) * 3 };
};

const TDM = {
  teamSize: 5,          // 每队人数（玩家计入蓝队）
  scoreLimit: 30,       // 击杀上限
  timeLimit: 300,       // 时间上限（秒，5 分钟）
  respawnDelay: 3.0,    // 重生倒计时（v0.12.13：死亡面板同步显示 3 秒倒计时）
  botRespawnDelay: 3.0,
  prepTime: 5,          // 开局准备（开背包配装）
  botDamage: 22,        // bot 对玩家的伤害（低于玩家对 bot，留反应余地）
  botDamageToBot: 26,   // bot 对 bot 的伤害
  fireInterval: 0.95,   // v2.1.1：1.15→0.95，交火压迫感更强（智商增强）
  firstShotDelay: 0.50, // v2.1.1：0.85→0.50，反应速度显著加快（智商增强）
  aimErrorDeg: 2.5,     // v2.1.1：3.6→2.5，预瞄精度提高，成为真正威胁
  sightRange: 58,       // v2.1.1：52→58，看得更远更早接敌
  keepDistance: 12,
  patrolSpeed: 5.2,     // 与玩家步行同速（旧版 2.2 被吐槽"人机走太慢"）
  engageSpeed: 6.9,     // v2.1.1：6.4→6.9，转移更快
  reach: 46,            // 有效射程
};
export { TDM as TDM_CONFIG };

/** 构建一个低模士兵模型（按阵营上色）—— 圆柱/球体建模 + 头盔 + 防弹衣 */
function buildSoldier(team, name = '') {
  return buildTacticalSoldier({ team, name, isPvE: false });
}

export class TeamCombat {
  constructor({ scene, world, effects = null, audio = null, onPlayerHit = null, onScore = null, onMatchEnd = null, onPlayerRespawn = null } = {}) {
    this.scene = scene;
    this.world = world;
    this.effects = effects;
    this.audio = audio;
    this.onPlayerHit = onPlayerHit;      // ({ damage, headshot, point }) => void（回调 Game 扣玩家血）
    this.onScore = onScore;              // (blue, red) => void
    this.onMatchEnd = onMatchEnd;        // (winner: 'blue'|'red'|'draw') => void
    // 玩家重生回调：必须在这里接住，否则倒计时归零后没人把玩家救回来
    this.onPlayerRespawn = onPlayerRespawn;  // () => void（Game 重置玩家位置/血量/HUD）
    this.enabled = false;
    this.hardpointMode = false;
    this.hpZones = [{x:0,z:0},{x:12,z:-12},{x:-12,z:-12},{x:0,z:12}];
    this.hpIdx = 0;
    this.hpTimer = 45;
    this.hpOwner = 'neutral';
    this.hpMesh = null;
    this.hpAccum = 0;
    this.player = null;                  // 由 Game 注入，供红队 AI 当作目标
    // v0.12.30：与闯关共用同一套难度预设（新兵/标准/老兵）
    this.diff = E.difficulty?.normal || { aimMul: 1, reactMul: 1, fireMul: 1, dmgMul: 1 };

    this.score = { blue: 0, red: 0 };
    this.timeLeft = TDM.timeLimit;
    this.finished = false;
    this.playerRespawn = 0;             // 玩家重生倒计时（>0 表示阵亡等待中）

    this._tmpA = new THREE.Vector3();
    this._tmpB = new THREE.Vector3();
    this._muzzleWorld = new THREE.Vector3();
    this._endPoint = new THREE.Vector3();

    // 常驻 10 个 bot：蓝队 4（+玩家=5），红队 5
    // 命名：按队内编号 bot1~bot5（蓝 bot1~4，红 bot1~5），记分板按队伍分列不混淆
    this.bots = [];
    for (let i = 0; i < TDM.teamSize - 1; i++) this.bots.push(this._create('blue', i));
    for (let i = 0; i < TDM.teamSize; i++) this.bots.push(this._create('red', i));

    // 记分板（v0.12.5）：玩家 + 全部 bot 的 K/D/A，长按 Tab 查看
    this.playerDamagers = [];   // 近期对玩家造成伤害的 bot（算助攻）
    this.playerName = '你';     // 由 Game 注入（昵称）
    this.board = new Map();
    this.board.set('player', { key: 'player', name: this.playerName, team: 'blue', isPlayer: true, kills: 0, deaths: 0, assists: 0 });
    for (const b of this.bots) {
      this.board.set(b.uid, { key: b.uid, name: b.name, team: b.team, isPlayer: false, kills: 0, deaths: 0, assists: 0 });
    }

    this._applyEnabled(false);
  }

  _create(team, index) {
    const name = `bot${index + 1}`;
    const uid = `${team}_${name}`;   // 记分板内部键（蓝红两队都叫 bot1，不能撞名）
    const group = buildSoldier(team, name);
    this.scene.add(group);
    const { bodyMat, headMat, head, muzzle, poseParts, muzzleBaseY } = group.userData;
    return {
      group, bodyMat, headMat, head, muzzle, poseParts, muzzleBaseY, team, index, name, uid,
      alive: false, hp: E.maxHp, maxHp: E.maxHp,
      sinceHit: 99,   // 距上次受击秒数：脱战自动回血用
      pos: new THREE.Vector3(), yaw: 0,
      state: 'patrol', flash: 0, stagger: 0,
      alertT: 0, lostT: 0, fireT: 0, firstShotT: 0,
      fall: 0, fallDir: 1, cleanup: 0, respawn: 0,
      stepAcc: 0,     // v0.12.30 脚步节拍累计距离
      damagers: [],   // 近期伤害来源 [{ name, t }]：击杀时算助攻
      // v0.12.16 战术动作状态：姿态（站/蹲）+ 滑铲 + 跳跃攀爬 + 绕行路点
      pose: 'stand', poseT: 0, poseCd: 0, poseHeight: E.heightStand, crouchVis: 0,
      slideT: 0, slideCd: 0, slideCue: false, hopT: 0, hopCd: 0, hopY: 0, lastSpeed: 0,
      detour: null, detourT: 0,
      // v0.12.34：路线巡逻（二楼 / 两翼）—— 与 Enemies 共用 AiRoutes 数据
      route: null, routeIdx: 0, routeDir: 1,
      routeStuck: 0, routeSkip: 0, routeTick: 0, routeDetour: null,
      patrolTarget: new THREE.Vector3(),
      lastSeen: new THREE.Vector3(),
      boxBody: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      boxHead: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    };
  }

  _applyEnabled(v) {
    this.enabled = !!v;
    for (const b of this.bots) b.group.visible = this.enabled && b.alive;
    if (this.hpMesh) this.hpMesh.visible = this.enabled && this.hardpointMode;
  }

  setHardpointMode(on, mapId = 'nuketown') {
    this.hardpointMode = !!on;
    this.hpIdx = 0;
    this.hpTimer = 60;
    this.hpOwner = 'neutral';
    this.hpPlayerInside = false;
    this.hpAccum = 0;
    this.hpRadius = 3.4;

    if (mapId === 'shipment') {
      // 装卸货场：4 个角落热点（循环轮换）
      this.hpZones = [
        { x: -9.6, y: 0, z: -8.6, label: 'P1 西北角' },
        { x:  9.6, y: 0, z: -8.6, label: 'P2 东北角' },
        { x:  9.6, y: 0, z:  8.6, label: 'P3 东南角' },
        { x: -9.6, y: 0, z:  8.6, label: 'P4 西南角' },
      ];
    } else if (mapId === 'dust2') {
      this.hpZones = [
        { x: -1.5, y: 0, z: -4.0,  label: 'P1 中路中门' },
        { x: 19.5, y: 1, z: -21.0, label: 'P2 A 包点' },
        { x:-19.5, y: 0, z: -22.5, label: 'P3 B 包点' },
        { x: 21.0, y: 0, z:  2.0,  label: 'P4 A 大道' },
      ];
    } else if (mapId === 'ascent') {
      this.hpZones = [
        { x:  1.5, y: 0, z:  0.0,  label: 'P1 阳光中庭' },
        { x:-10.0, y: 0, z: -22.0, label: 'P2 B 包点' },
        { x:-12.0, y: 0, z:  21.0, label: 'P3 A 包点' },
        { x: -1.0, y: 0, z: -15.0, label: 'P4 市场通道' },
      ];
    } else {
      // v2.1.3 核弹小镇点位重构：取消二楼点位，保留中路 + 南北一楼；
      // 新增两翼库房点位（180° 中心对称，红蓝绝对公平）——
      //   东翼库房 x22.4~29.3 / z6~20，室内有货箱堆(26,8) (27.8,17) + 油桶(28.5,12.8) 作掩体；
      //   西翼库房为旋转副本 (-26.4,-12.6)，掩体完全一致；
      //   两翼点位距中路街心 ~29m、距南北一楼 ~26m，绝不重叠争夺圈。
      this.hpZones = [
        { x:  0.0, y: 0.0, z:   0.0, label: 'P1 中路街心' },
        { x:  0.0, y: 0.0, z: -13.0, label: 'P2 北楼一楼' },
        { x:  0.0, y: 0.0, z:  13.0, label: 'P3 南楼一楼' },
        { x: 26.4, y: 0.0, z:  12.6, label: 'P4 东翼库房' },
        { x:-26.4, y: 0.0, z: -12.6, label: 'P5 西翼库房' },
      ];
    }

    if (this.hpMesh) {
      this.scene.remove(this.hpMesh);
      this.hpMesh = null;
    }
    if (this.hardpointMode) {
      const g = new THREE.Group();
      const r = this.hpRadius;
      // 地面醒目发光圆环 + 半透明圆柱体光柱
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(r - 0.35, r, 36),
        new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide, transparent: true, opacity: 0.88 })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.06;
      const disk = new THREE.Mesh(
        new THREE.CircleGeometry(r - 0.35, 36),
        new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide, transparent: true, opacity: 0.16, depthWrite: false })
      );
      disk.rotation.x = -Math.PI / 2;
      disk.position.y = 0.04;
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(r, r, 4.8, 28, 1, true),
        new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide, transparent: true, opacity: 0.18, depthWrite: false })
      );
      beam.position.y = 2.4;
      g.add(ring, disk, beam);
      g.userData = { ring, disk, beam };
      const z0 = this.hpZones[0];
      g.position.set(z0.x, z0.y || 0, z0.z);
      this.scene.add(g);
      this.hpMesh = g;
    }
  }

  getHardpointState() {
    if (!this.hardpointMode || !this.enabled) return null;
    const z = this.hpZones[this.hpIdx] || this.hpZones[0];
    return {
      active: true,
      index: this.hpIdx,
      label: z.label || `P${this.hpIdx + 1}`,
      timer: this.hpTimer,
      owner: this.hpOwner,
      playerInside: this.hpPlayerInside,
      x: z.x,
      y: z.y || 0,
      z: z.z,
      radius: this.hpRadius,
      scoreLimit: 200,
    };
  }

  _tickHardpoint(dt) {
    if (!this.hardpointMode || !this.enabled || this.finished) return;
    this.hpTimer -= dt;
    if (this.hpTimer <= 0) {
      this.hpTimer = 60;
      this.hpIdx = (this.hpIdx + 1) % this.hpZones.length;
      this.hpAccum = 0;
    }
    const zone = this.hpZones[this.hpIdx];
    if (this.hpMesh) {
      this.hpMesh.position.set(zone.x, zone.y || 0, zone.z);
      this.hpMesh.visible = true;
    }
    const inZone = (p) => {
      if (!p) return false;
      const dXZ = Math.hypot(p.x - zone.x, p.z - zone.z);
      const dY = Math.abs((p.y || 0) - (zone.y || 0));
      return dXZ <= this.hpRadius && dY <= 2.4;
    };
    const playerIn = Boolean(this.player?.alive && inZone(this.player.position));
    this.hpPlayerInside = playerIn;
    let blueIn = playerIn;
    let redIn = false;
    for (const b of this.bots) {
      if (!b.alive) continue;
      if (inZone(b.pos)) {
        if (b.team === 'blue') blueIn = true;
        else redIn = true;
      }
    }
    const contested = blueIn && redIn;
    this.hpOwner = contested ? 'contested' : blueIn ? 'blue' : redIn ? 'red' : 'neutral';
    const col = contested ? 0xff7b00 : blueIn ? 0x38bdf8 : redIn ? 0xff3b5c : 0xfacc15;
    if (this.hpMesh) {
      this.hpMesh.userData.ring.material.color.setHex(col);
      this.hpMesh.userData.disk.material.color.setHex(col);
      this.hpMesh.userData.beam.material.color.setHex(col);
    }
    // 计分：仅当圈内只有一方时每秒 +1 分；争夺中双方均不加分；先到 200 分获胜
    if ((blueIn && !redIn) || (redIn && !blueIn)) {
      this.hpAccum += dt;
      if (this.hpAccum >= 1.0) {
        this.hpAccum -= 1.0;
        if (blueIn) this.score.blue += 1;
        else this.score.red += 1;
        this.onScore?.(this.score.blue, this.score.red);
        if (this.score.blue >= 200 || this.score.red >= 200) {
          this._end(this.score.blue >= 200 ? 'blue' : 'red');
        }
      }
    }
  }

  setEnabled(v) {
    this._applyEnabled(v);
    if (!v) this.reset();
  }

  /** v0.12.30：AI 难度（easy/normal/hard），对在场 bot 即时生效 */
  setDifficulty(id = 'normal') {
    const d = E.difficulty?.[id] || E.difficulty?.normal;
    this.diff = d || { aimMul: 1, reactMul: 1, fireMul: 1, dmgMul: 1 };
  }

  /** 阵营出生点：蓝队在 +Z（玩家侧），红队在 -Z；横向散开 */
  _spawnPoint(team, index) {
    // v0.12.35：地图有动态候选表时，用它挑「离敌方存活单位最远」的安全点。
    // 敌方威胁：blue 躲 red、red 躲 blue（含玩家）。
    if (this.world?.pickSpawn && this.bots) {
      const foes = this.bots
        .filter((b) => b.alive && b.team !== team)
        .map((b) => ({ x: b.pos.x, z: b.pos.z }));
      if (team === 'red' && this.player?.alive) {
        foes.push({ x: this.player.position.x, z: this.player.position.z });
      }
      const dyn = this.world.pickSpawn(team, foes, Math.random);
      if (dyn) return dyn;
    }

    // 往场内退 9m：核弹小镇落在房子后面的后院里，其余图生在靠边的主街（台地顶面会把人机埋半截）
    const bz = Math.max(8, (this.world?.boundsZ ?? 44) - 9);
    const z = team === 'blue' ? bz : -bz;
    // 横向散开按街宽收窄：核弹小镇主街只有 14m，散 6m 会把人机生进楼里
    const half = Math.min(5, Math.max(2, (this.world?.boundsX ?? 44) * 0.24));
    const t = index - (TDM.teamSize - 1) / 2;
    const x = (t / ((TDM.teamSize - 1) / 2)) * half;

    // v0.12.6 出生防卡死：出生点 + 周围 2m 环上 8 个点都必须无碰撞
    // （之前只测中心 0.45m —— 贴着木墙/钢梯刷出，AI 起手就卡）
    // v0.12.8 修复：净空检查把「可行走地形」也算成了阻挡 —— 钢梯微台阶
    // （z 向厚度 <0.3m 的斜坡）和台地/路缘（顶面 ≤0.55m）都是能站上去的地面，
    // 不是墙。旧逻辑把 x=0 的中央出生位一路挤到 z=-1。
    const blocked = (px, pz) => {
      const cs = this.world?.colliders;
      if (!cs) return false;
      for (const c of cs) {
        if (px > c.min.x && px < c.max.x && pz > c.min.z && pz < c.max.z) {
          if (c.max.y <= 0.55) continue;                                   // 台地 / 路缘 / 前沿台阶
          // v0.12.13：钢梯微台阶只有「低段」豁免（顶面 ≤1.0m 才算可行走地面）——
          // 旧版整条斜坡都豁免，中央出生位 (x0, z±23) 正好落在钢梯中段，
          // bot 刷在 1~3.4m 高的台阶下方：水平被高台阶挡死、垂直被 followGround
          // 忽略 → 重生即卡在楼梯里。高段台阶现在按墙处理，出生点自动让位。
          if ((c.max.z - c.min.z) < 0.3 && c.min.y < 0.55 && c.max.y <= 1.0) continue;
          return true;
        }
      }
      return false;
    };
    const clear = (px, pz) => {
      const R = 2.0;
      const ring = [
        [0, 0], [R, 0], [-R, 0], [0, R], [0, -R],
        [R * 0.71, R * 0.71], [-R * 0.71, R * 0.71], [R * 0.71, -R * 0.71], [-R * 0.71, -R * 0.71],
      ];
      return ring.every(([ox, oz]) => !blocked(px + ox, pz + oz));
    };

    // v0.12.15 修复「开局全员瞬移到地图中心」：
    // 旧逻辑出生点被 2m 环判堵塞后，每次往「中心」挪 2m（blue -2 / red +2），
    // 12 次后一路退到 z≈±1 —— 所有人汇聚到中场。现在改为：
    //   ① 候选点只在各自阵营半场找（blue z≥8、red z≤-8，永不越中线）；
    //   ② 以出生行 (x, ±bz) 为基准做网格搜索（横向 + 纵深都试），而不是单向往中心退；
    //   ③ 先用严格的 2m 环 clear，找不到再放宽到「仅中心点」blocked，兜底才用基准点。
    // v0.12.16 追加：出生防重叠 —— 候选点若与已存活 bot 距离 <2.2m 直接跳过，
    //   保证同队开局不堆叠、不刷进楼梯模型（楼梯高段已由 blocked 判为墙）。
    const s = team === 'blue' ? 1 : -1;
    const minZ = 8;                                  // 阵营半场硬边界，绝不进中场
    const zRow = Math.abs(z);                        // 出生行（≈bz）
    // 候选纵深偏移：先在出生行左右微调，再往「远离中心」方向（后院更空）
    const zOffs = [0, 1.6, -1.6, 3.2, -3.2, 4.8, 6.4];
    const xOffs = [0, 1.6, -1.6, 3.2, -3.2, 4.4, -4.4, 6.0, -6.0];
    // 与已存活 bot 的距离检查（重生时其他 bot 已在场，避免刷到别人身上）
    const tooClose = (px, pz) => {
      for (const o of this.bots) {
        if (!o.alive) continue;
        if (Math.hypot(o.pos.x - px, o.pos.z - pz) < 2.2) return true;
      }
      return false;
    };
    let loose = null;                                // 退而求其次：仅中心点净空且不重叠
    for (const zo of zOffs) {
      const pz = s * Math.max(minZ, zRow + zo);
      for (const xo of xOffs) {
        const px = x + xo;
        if (blocked(px, pz) || tooClose(px, pz)) continue;
        if (!loose) loose = { x: px, y: 0, z: pz };  // 记下第一个「点本身能站」的
        if (clear(px, pz)) return { x: px, y: 0, z: pz };
      }
    }
    if (loose) return loose;
    // 极端兜底：仍在本阵营半场，不再退回 (0,0)
    return { x, y: 0, z: s * Math.max(minZ, zRow) };
  }

  /** 开局 / 重生：重置一个 bot 到出生点 */
  _resetBot(bot) {
    const p = this._spawnPoint(bot.team, bot.index);
    bot.pos.set(p.x, p.y, p.z);
    bot.group.position.copy(bot.pos);
    const facing = bot.team === 'blue' ? 0 : Math.PI; // 蓝队面向 -Z，红队面向 +Z
    bot.yaw = facing;
    bot.group.rotation.set(0, facing + Math.PI, 0);   // v0.12.20：模型前方在 -Z，渲染 +180° 对准目标
    bot.group.scale.set(1, 1, 1);
    bot.group.visible = this.enabled;
    bot.alive = true;
    bot.hp = bot.maxHp;
    bot.sinceHit = 0;
    bot.state = 'patrol';
    bot.flash = 0; bot.stagger = 0;
    bot.alertT = 0; bot.lostT = 0;
    bot.firstShotT = TDM.firstShotDelay * (this.diff?.reactMul ?? 1) + Math.random() * 0.6;
    bot.fireT = Math.random() * 0.5;
    bot.fall = 0; bot.cleanup = 0; bot.respawn = 0;
    // v0.12.16：重置战术动作状态，防止带着上一条命的蹲/滑铲姿态重生
    bot.pose = 'stand'; bot.poseT = 0; bot.poseCd = 0; bot.poseHeight = E.heightStand; bot.crouchVis = 0;
    bot.slideT = 0; bot.slideCd = 0; bot.slideCue = false; bot.hopT = 0; bot.hopCd = 0; bot.hopY = 0;
    bot.detour = null; bot.detourT = 0;
    // v2.1.1：脱困看门狗状态 + 出生出口点
    bot.stuckT = 0; bot.escapes = 0;
    bot.exitTarget = (p.kind === 'inside')
      ? this._findExitPoint(bot.pos.x, bot.pos.z, bot.pos.y, Number.isFinite(p.yaw) ? p.yaw : bot.yaw)
      : null;
    bot.group.rotation.z = 0;   // 清掉死亡倒下姿态
    bot.group.rotation.x = 0;   // 清掉滑铲前倾
    bot.group.scale.set(1, 1, 1);
    // 蹲下用零件位移实现，重生时把所有零件还原到站姿高度
    for (const p of bot.poseParts || []) {
      p.obj.position.y = p.baseY;
      p.obj.rotation.x = p.baseRotX;
    }
    if (bot.muzzle) bot.muzzle.position.y = bot.muzzleBaseY;
    bot.bodyMat.emissive.setRGB(0, 0, 0);
    bot.headMat.emissive.setRGB(0, 0, 0);
    this._pickPatrol(bot);
    this._assignRoute(bot);
    this._syncBoxes(bot);
  }

  /** 开始一局 */
  start() {
    this.score.blue = 0;
    this.score.red = 0;
    this.timeLeft = TDM.timeLimit;
    if (this.hpMesh) this.hpMesh.visible = false;
    this.finished = false;
    this.playerRespawn = 0;
    this.playerDamagers = [];
    for (const row of this.board.values()) { row.kills = 0; row.deaths = 0; row.assists = 0; }
    for (const b of this.bots) this._resetBot(b);
    if (this.hpMesh) this.hpMesh.visible = this.hardpointMode;
    this.onScore?.(this.score.blue, this.score.red);
  }

  reset() {
    this.playerDamagers = [];
    for (const row of this.board.values()) { row.kills = 0; row.deaths = 0; row.assists = 0; }
    for (const b of this.bots) {
      b.alive = false;
      b.group.visible = false;
    }
    this.score.blue = 0;
    this.score.red = 0;
    this.timeLeft = TDM.timeLimit;
    this.finished = false;
    this.playerRespawn = 0;
    if (this.hpMesh) this.hpMesh.visible = false;
  }

  /* ---------------------- 与武器系统同接口 ---------------------- */

  /** 玩家射线：只命中红队（敌队）bot，蓝队队友不误伤 */
  raycast(origin, dir, maxDist = 300) {
    if (!this.enabled) return null;
    return this._raycastTeam(origin, dir, maxDist, 'red');
  }

  _raycastTeam(origin, dir, maxDist, targetTeam) {
    let best = null;
    for (const b of this.bots) {
      if (!b.alive || b.team !== targetTeam) continue;
      for (const part of ['head', 'body']) {
        const t = rayAABB(origin, dir, part === 'head' ? b.boxHead : b.boxBody, maxDist);
        if (t === null || (best && t >= best.distance)) continue;
        best = {
          distance: t,
          part,
          target: b,
          point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
        };
      }
    }
    return best;
  }

  /** 玩家命中 bot：返回 { killed, headshot, damage } */
  damage(bot, amount, part, point, headMultiplier = 1) {
    return this._damageBot(bot, amount, part, headMultiplier, 'blue', point, 'player');
  }

  _damageBot(bot, amount, part, headMultiplier, attackerTeam, point, attackerName = '') {
    if (!bot || !bot.alive || bot.team === attackerTeam) return { killed: false, headshot: false, damage: 0 };
    const headshot = part === 'head'
      || (point && (point.y - bot.pos.y) > E.heightStand * E.bodyPartHeadRatio);
    const dealt = Math.round(amount * (headshot ? headMultiplier : 1));
    bot.hp -= dealt;
    bot.sinceHit = 0;   // 受击重置回血计时
    bot.flash = 1;
    bot.stagger = E.hitStaggerTime;
    // v0.12.16：受击挂起滑铲意图，是否真正触发由 _decideTactics 判定（须正在冲刺 + 冷却就绪）
    if (bot.slideCd <= 0 && bot.hopT <= 0) bot.slideCue = true;

    // 记分板：登记伤害来源（5 秒内参与击杀算助攻）
    bot.damagers.push({ name: attackerName, t: this._now() });
    if (bot.damagers.length > 10) bot.damagers.shift();

    if (bot.hp <= 0) {
      this._killBot(bot, attackerTeam, attackerName);
      return { killed: true, headshot, damage: dealt };
    }
    return { killed: false, headshot, damage: dealt };
  }

  _killBot(bot, attackerTeam, attackerName = '') {
    bot.alive = false;
    bot.hp = 0;
    bot.state = 'dead';
    bot.fall = 0;
    bot.cleanup = E.respawnCleanup;
    bot.respawn = TDM.botRespawnDelay;
    bot.fallDir = Math.random() > 0.5 ? 1 : -1;
    bot.bodyMat.emissive.setRGB(1, 0.25, 0.2);
    bot.headMat.emissive.setRGB(1, 0.25, 0.2);
    // 记分板：击杀 +1、阵亡 +1、5 秒内参与的其他人助攻 +1
    // v0.12.8 修复：victim 必须用 board 键 bot.uid（red_bot1），传 bot.name 永远查不到
    // —— 这就是 Tab 计分板里 AI 死亡数一直是 0 的根因
    this._creditKill(attackerName, bot.uid, bot.damagers, attackerName);
    bot.damagers = [];
    this._score(attackerTeam);
  }

  /** 记分板：结算一次击杀（killer 得分、victim 阵亡、近期参与者助攻） */
  _creditKill(killerName, victimName, damagers, excludeName = '') {
    if (!this.board) return;
    const t = this._now();
    const killer = this.board.get(killerName);
    if (killer) killer.kills += 1;
    const victim = this.board.get(victimName);
    if (victim) victim.deaths += 1;
    const assisted = new Set();
    for (const d of damagers || []) {
      if (!d.name || d.name === excludeName || d.name === killerName || t - d.t > 5) continue;
      if (assisted.has(d.name)) continue;
      assisted.add(d.name);
      const row = this.board.get(d.name);
      if (row) row.assists += 1;
    }
  }

  _now() { return performance.now() / 1000; }

  _score(team) {
    if (this.finished || this.hardpointMode) return;
    this.score[team] += 1;
    this.onScore?.(this.score.blue, this.score.red);
    if (this.score[team] >= TDM.scoreLimit) this._end(team);
  }

  _end(winner) {
    this.finished = true;
    this.onMatchEnd?.(winner);
  }

  /* ------------------------------ 更新 ------------------------------ */

  update(dt, ctx = {}) {
    if (!this.enabled) return;
    this.player = ctx.player || this.player;
    const player = this.player;
    if (!player) return;

    // 阶段五/热点战：每帧推进热点光柱轮换、占点检测与加分（与普通死斗严格隔离）
    if (this.hardpointMode && !this.finished && ctx.countTime !== false) {
      this._tickHardpoint(dt);
    }

    // 计时（准备期由 Game 的 prepTimer 控制，这里只在战斗期走）
    if (!this.finished && ctx.countTime !== false) {
      this.timeLeft = Math.max(0, this.timeLeft - dt);
      if (this.timeLeft <= 0) {
        const winner = this.score.blue === this.score.red ? 'draw'
          : this.score.blue > this.score.red ? 'blue' : 'red';
        this._end(winner);
      }
    }

    // 玩家阵亡重生倒计时
    if (this.playerRespawn > 0 && !this.finished) {
      this.playerRespawn = Math.max(0, this.playerRespawn - dt);
      if (this.playerRespawn <= 0) this._respawnPlayer?.();
    }

    for (const b of this.bots) {
      if (!b.alive) {
        this._updateDead(b, dt);
        continue;
      }
      if (this.finished) { this._idleBot(b, dt); continue; }

      // v0.12.30：脚步节拍基准（记录本帧起点）
      const px0 = b.pos.x;
      const pz0 = b.pos.z;

      // 命中闪红
      if (b.flash > 0) {
        b.flash = Math.max(0, b.flash - dt / E.hitFlashTime);
        const f = b.flash;
        b.bodyMat.emissive.setRGB(f, f * 0.18, f * 0.12);
        b.headMat.emissive.setRGB(f, f * 0.18, f * 0.12);
      }
      b.stagger = Math.max(0, b.stagger - dt);

      // 脱战自动回血：超 5 秒未受击 + 安全（丢失目标/掩体后）→ 回复血量
      this._updateRegen(b, dt);

      // v0.12.16 战术动作计时推进（姿态/滑铲/跳跃/绕行的冷却与持续时间）
      this._tickTactics(b, dt);

      // 找最近的敌方目标（另一队的 bot + 玩家，若玩家属于敌队）
      const target = this._findTarget(b);
      if (target) {
        b.lostT = 0;
        b.lastSeen.copy(target.pos);
        if (b.state === 'patrol') { b.state = 'alert'; b.alertT = 0; }
      } else {
        b.lostT += dt;
        if (b.lostT > 3.0 && b.state !== 'patrol') {
          b.state = 'patrol';
          this._pickPatrol(b);
        }
      }

      if (b.stagger <= 0) {
        if (b.state === 'patrol') this._doPatrol(b, dt);
        else if (b.state === 'alert') {
          b.alertT += dt;
          const reactMul = this.diff?.reactMul ?? 1;
          if (b.alertT >= E.alertDelay * reactMul) {
            b.state = 'engage';
            b.firstShotT = TDM.firstShotDelay * reactMul + Math.random() * 0.5;
          }
        } else if (b.state === 'engage') this._doEngage(b, dt, target, !!target?.visible);
      }

      // v0.12.16：根据当前战术情境决策姿态/动作（低频触发 + 冷却，避免抽搐）
      this._decideTactics(b, dt, target, !!target?.visible);

      if ((b.state === 'engage' || b.state === 'alert') && target) {
        b.yaw = Math.atan2(target.pos.x - b.pos.x, target.pos.z - b.pos.z);
      }
      this._followGround(b, dt);
      this._applyPoseVisual(b, dt);        // 姿态压低 / 跳跃抬升的视觉位移
      b.group.position.copy(b.pos);
      b.group.position.y += b.hopY;        // 跳跃/攀爬时整体抬升
      // v0.12.30 脚步：方位声像 + 距离衰减，用于听声辨位（含队友与敌人）
      const moved = Math.hypot(b.pos.x - px0, b.pos.z - pz0);
      animateSoldierStride(b.group, moved / Math.max(dt, 1e-4), dt, b.crouchVis || 0);
      b.stepAcc = (b.stepAcc || 0) + moved;
      if (moved > 0.002 && b.stepAcc >= 1.35) {
        b.stepAcc = 0;
        this._footstepFx(b);
      }
      // v2.1.1 脱困看门狗：有移动意图却连续 1.4s 几乎没位移 → 找一个可达脱困点；
      // 连续 3 次仍困死（出生进箱体、地形夹角）→ 无声重定位到安全出生点。
      if ((b.state === 'patrol' || b.state === 'engage') && b.stagger <= 0 && b.hopT <= 0) {
        if (b.lastSpeed < 0.4) b.stuckT += dt; else b.stuckT = 0;
        if (b.stuckT > 1.4) {
          b.stuckT = 0;
          b.escapes += 1;
          const esc = this._findEscape(b);
          if (esc) {
            b.detour = esc;
            b.detourT = 2.5;
            if (b.state === 'patrol' && !b.exitTarget) b.patrolTarget.set(esc.x, esc.y || 0, esc.z);
          }
          if (b.coverPoint) b.coverPoint = null;   // 掩体点选到够不着的地方 → 重找
          if (b.escapes >= 3) this._relocateBot(b);
        }
      }
      // v0.12.20 修复朝向反向：模型前方在 -Z，渲染 +180° 让身体/枪口对准射击目标
      //（yaw 的视锥/移动逻辑仍用 +Z，保持不变，避免 AI 倒着走）
      b.group.rotation.y = b.yaw + Math.PI;
      this._syncBoxes(b);
    }
  }

  /* ---------------- v0.12.16 AI 战术动作状态机 ----------------
   * 三种动作，全部低频触发 + 冷却，避免在原地疯狂切姿态（抽搐）：
   *   蹲下 crouch —— 交战中附近有半身掩体时自然降低身体换弹/对枪
   *   滑铲 slide  —— 冲刺中(startSpeed≥阈值)受击，短时间加速规避
   *   跳跃/攀爬 hop —— 前方被矮墙挡住(pos.y 抬升越过)
   * 姿态只影响「视觉高度 + 命中盒高度」，不改变底层移动坐标系，接枪链路零改动。
   */

  /** 推进所有计时器（每个 bot 每帧调用一次） */
  _tickTactics(b, dt) {
    b.poseT = Math.max(0, b.poseT - dt);
    b.poseCd = Math.max(0, b.poseCd - dt);
    b.slideT = Math.max(0, b.slideT - dt);
    b.slideCd = Math.max(0, b.slideCd - dt);
    b.hopT = Math.max(0, b.hopT - dt);
    b.hopCd = Math.max(0, b.hopCd - dt);
    b.detourT = Math.max(0, b.detourT - dt);
  }

  /** 每次进入栖体判定的共用节流：概率 + 冷却双保险 */
  _canTactic(b) {
    return b.stagger <= 0 && b.slideT <= 0 && b.hopT <= 0 && b.poseCd <= 0;
  }

  /** 探测脚下附近是否有半身掩体（顶面 0.7~1.5m 的 solid collider，且距 bot <2.6m） */
  _hasNearCover(b) {
    for (const c of this.world.colliders) {
      if (c.max.y < 0.7 || c.max.y > 1.55) continue;
      const cx = (c.min.x + c.max.x) * 0.5;
      const cz = (c.min.z + c.max.z) * 0.5;
      if (Math.hypot(cx - b.pos.x, cz - b.pos.z) < 2.6) return true;
    }
    return false;
  }

  /** 探测正前方是否有矮墙（顶面 ≤1.25m、在 bot 前方 ~1.3m 内）→ 触发跳跃/攀爬 */
  _frontLowWall(b) {
    const fx = b.pos.x + Math.sin(b.yaw) * 1.3;
    const fz = b.pos.z + Math.cos(b.yaw) * 1.3;
    for (const c of this.world.colliders) {
      if (c.max.y <= b.pos.y + 0.46 || c.max.y > b.pos.y + 1.25) continue;
      if (fx > c.min.x && fx < c.max.x && fz > c.min.z && fz < c.max.z) return true;
    }
    return false;
  }

  /** 战术决策：根据情境触发一种动作 */
  _decideTactics(b, dt, target, visible) {
    // 姿态持续时间到点 → 自动站起来（站姿是默认态）
    if (b.poseT <= 0 && b.pose !== 'stand') {
      b.pose = 'stand';
      b.poseHeight = E.heightStand;
    }

    // 滑铲：受击硬直结束的瞬间 + 正在高速冲刺 → 短促加速规避（受击来源见 _damageBot 里的 slideCue）
    if (b.slideCue && this._canTactic(b) && b.lastSpeed >= TDM.patrolSpeed * 0.9) {
      b.slideCue = false;
      b.slideT = 0.55;
      b.slideCd = 3.2 + Math.random() * 1.6;
      this.audio?.slide?.();               // 复用玩家滑铲音（低通"唰"）
    } else if (b.slideCue) {
      b.slideCue = false;                  // 没达到冲刺速度就放弃，不攒着
    }

    // 跳跃/攀爬：交战移动中撞到矮墙 → 抬升越过（有冷却，防连续抽搐）
    if (b.hopCd <= 0 && b.hopT <= 0 && b.lastSpeed > 1.0 && this._frontLowWall(b)) {
      b.hopT = 0.42;
      b.hopCd = 4.0 + Math.random() * 2.0;
    }

    // 蹲：仅在交战态、无其它动作、姿态冷却结束、且带低频概率时触发
    if (b.state !== 'engage' || !this._canTactic(b)) return;
    const dist = target ? Math.hypot(target.pos.x - b.pos.x, target.pos.z - b.pos.z) : Infinity;

    if (dist < 26 && this._hasNearCover(b) && Math.random() < 0.025) {
      // 掩体后换弹/对枪 → 蹲下（自然降低身体，不再压扁模型）
      b.pose = 'crouch'; b.poseHeight = CONFIG.player.tactical.heightCrouch;
      b.poseT = 1.8 + Math.random() * 1.6;
      b.poseCd = 4.5 + Math.random() * 3.0;
    }
  }

  /** 把姿态高度 / 跳跃抬升 / 滑铲压低落到视觉模型上（group 平滑缩放，不写回 pos.y 坐标） */
  _applyPoseVisual(b, dt) {
    // 命中盒高度由 poseHeight 提供（见 _syncBoxes）；视觉改为「上半身自然下沉 + 腿部弯曲」，
    // 不再对整组做 Scale.y 压扁（旧版会把头盔/枪管一起挤成矮胖，非常假）。
    const crouchTarget = b.pose === 'crouch' ? 1 : 0;
    b.crouchVis = THREE.MathUtils.lerp(b.crouchVis || 0, crouchTarget,
      Math.min(1, dt * CONFIG.player.tactical.stanceLerp));
    const drop = b.crouchVis * (E.heightStand - CONFIG.player.tactical.heightCrouch) * 0.68;
    for (const p of b.poseParts || []) {
      const upper = p.baseY >= 0.65;
      p.obj.position.y = p.baseY - (upper ? drop : drop * 0.1);
      if (!upper) p.obj.rotation.x = p.baseRotX - b.crouchVis * 0.38;  // 腿部前屈
    }
    if (b.muzzle) b.muzzle.position.y = b.muzzleBaseY - drop;

    // 跳跃/攀爬抬升：0→峰值→0 的正弦弧线，平滑且不改变底层 pos
    if (b.hopT > 0) {
      const p = 1 - b.hopT / 0.42;         // 0→1
      b.hopY = Math.sin(p * Math.PI) * 0.7;
    } else {
      b.hopY = 0;
    }

    // 滑铲时前倾（绕 X 轴），姿态恢复时归零；注意死亡倒下用 rotation.z，两者不冲突
    if (b.slideT > 0) b.group.rotation.x = THREE.MathUtils.lerp(b.group.rotation.x, -0.5, Math.min(1, dt * 9));
    else b.group.rotation.x = THREE.MathUtils.lerp(b.group.rotation.x, 0, Math.min(1, dt * 7));
  }

  _idleBot(b, dt) {
    b.group.position.copy(b.pos);
  }

  _updateDead(b, dt) {
    if (b.fall < 1) {
      b.fall = Math.min(1, b.fall + dt / E.fallTime);
      const t = 1 - (1 - b.fall) ** 3;
      b.group.rotation.z = b.fallDir * t * 1.5;
      b.group.position.y = b.pos.y - t * 0.15;
    }
    if (b.respawn > 0) {
      b.respawn -= dt;
      if (b.respawn <= 0 && !this.finished) this._resetBot(b);
    }
  }

  /** 找最近的敌方目标：返回 { pos, entity, isPlayer, visible } */
  _findTarget(bot) {
    let best = null;
    let bestD = Infinity;
    const eye = this._tmpA.set(bot.pos.x, bot.pos.y + 1.5, bot.pos.z);

    for (const other of this.bots) {
      if (!other.alive || other.team === bot.team) continue;
      const d = Math.hypot(other.pos.x - bot.pos.x, other.pos.z - bot.pos.z);
      if (d >= bestD || d > TDM.sightRange) continue;
      const visible = this._canSee(eye, other.pos.x, other.pos.y + 1.05, other.pos.z);
      if (visible || d < 8) {
        bestD = d;
        best = { pos: new THREE.Vector3(other.pos.x, other.pos.y, other.pos.z), entity: other, isPlayer: false, visible };
      }
    }
    // 玩家：蓝队（玩家）与红队 bot 互为敌人。玩家属于 blue。
    const player = this.player;
    if (player && player.alive && bot.team === 'red') {
      const d = Math.hypot(player.position.x - bot.pos.x, player.position.z - bot.pos.z);
      if (d < bestD && d <= TDM.sightRange) {
        const visible = this._canSee(eye, player.position.x, player.position.y + 1.0, player.position.z);
        if (visible || d < 8) {
          best = { pos: new THREE.Vector3(player.position.x, player.position.y, player.position.z), entity: player, isPlayer: true, visible };
        }
      }
    }
    return best;
  }

  _canSee(eye, tx, ty, tz) {
    const dx = tx - eye.x;
    const dy = ty - eye.y;
    const dz = tz - eye.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist > TDM.sightRange || dist < EPS) return false;
    const dir = this._tmpB.set(dx / dist, dy / dist, dz / dist);
    const hit = this.world.raycast(eye, dir, dist - 0.3);
    return !hit;
  }

  /** 脱战自动回血：超 5 秒未受击 + 安全（丢失目标/掩体后）→ 按 rate/s 回复 */
  _updateRegen(b, dt) {
    const R = CONFIG.aiRegen || {};
    const delay = R.delay ?? 5.0;
    const rate = R.rate ?? 18;
    b.sinceHit = (b.sinceHit || 0) + dt;
    if (b.hp >= b.maxHp || b.sinceHit < delay) return;
    const safe = b.state === 'patrol' || b.lostT > 0.5 || this._hasNearCover(b);
    if (!safe) return;
    b.hp = Math.min(b.maxHp, b.hp + rate * dt);
  }

  /** v0.12.34：60% 的 bot 分配一条进攻路线（上二楼 / 进两翼库房与高台） */
  _assignRoute(b) {
    b.route = null;
    b.routeIdx = 0;
    b.routeDir = 1;
    b.routeStuck = 0;
    b.routeSkip = 0;
    b.routeTick = 0;
    b.routeDetour = null;
    if (Math.random() > 0.6) return;
    const r = pickRoute(this.world?.mapId, b.pos);
    if (r) b.route = r;
  }

  /** 沿路线逐点推进，到终点折返；撞墙先侧移绕行，连续卡住再跳点/放弃 */
  _doRoute(b, dt) {
    const route = b.route;
    if (!route) return false;

    if (b.routeDetour) {
      b.routeDetour.t -= dt;
      const done = this._moveTowards(b, b.routeDetour, TDM.patrolSpeed, dt, 0.45);
      if (done || b.routeDetour.t <= 0) b.routeDetour = null;
      return true;
    }

    const p = route.points[b.routeIdx];
    if (!p) { b.route = null; return false; }
    const tgt = { x: p[0], z: p[2] };
    const before = Math.hypot(tgt.x - b.pos.x, tgt.z - b.pos.z);

    if (this._moveTowards(b, tgt, TDM.patrolSpeed, dt, 0.75)) {
      this._advanceRoute(b);
      b.routeStuck = 0;
      return true;
    }

    b.routeTick += dt;
    if (b.routeTick < 0.4) return true;
    b.routeTick = 0;
    const after = Math.hypot(tgt.x - b.pos.x, tgt.z - b.pos.z);
    if (before - after > 0.06) { b.routeStuck = 0; return true; }

    b.routeStuck++;
    if (b.routeStuck === 1) {
      b.routeDetour = this._routeDetour(b, tgt);
      if (b.routeDetour) b.routeDetour.t = 1.2;
    } else if (b.routeStuck >= 3) {
      b.routeStuck = 0;
      b.routeSkip++;
      this._advanceRoute(b);
      if (b.routeSkip >= 4) {
        b.route = null;
        this._pickPatrol(b);
        return false;
      }
    }
    return true;
  }

  _advanceRoute(b) {
    const n = b.route?.points.length || 0;
    if (!n) { b.route = null; return; }
    b.routeIdx += b.routeDir;
    if (b.routeIdx >= n) { b.routeIdx = Math.max(0, n - 2); b.routeDir = -1; b.routeSkip = 0; }
    else if (b.routeIdx < 0) { b.routeIdx = Math.min(n - 1, 1); b.routeDir = 1; b.routeSkip = 0; }
  }

  /** 垂直于目标方向的侧移点，用来绕过墙角 / 楼梯 / 门口掩体 */
  _routeDetour(b, tgt) {
    const dx = tgt.x - b.pos.x;
    const dz = tgt.z - b.pos.z;
    const len = Math.hypot(dx, dz) || 1;
    const px = -dz / len;
    const pz = dx / len;
    for (const off of [1.4, -1.4, 2.2, -2.2]) {
      for (const fwd of [0.8, 0.2]) {
        const x = b.pos.x + px * off + (dx / len) * fwd;
        const z = b.pos.z + pz * off + (dz / len) * fwd;
        if (!this._blocked(x, z, b)) return { x, z, t: 1.2 };
      }
    }
    return null;
  }

  _doPatrol(b, dt) {
    // v2.1.1：出生在单门箱内部的 bot —— 先走出门口再谈巡逻，否则一辈子贴箱壁发呆
    if (b.exitTarget) {
      const d = Math.hypot(b.exitTarget.x - b.pos.x, b.exitTarget.z - b.pos.z);
      if (d < 1.0) { b.exitTarget = null; }
      else { this._moveTowards(b, b.exitTarget, TDM.patrolSpeed, dt, 0.5); return; }
    }
    // v0.12.34：有路线的先走路线（上二楼 / 进两翼），否则退回原来的随机巡逻
    if (b.route) { this._doRoute(b, dt); return; }
    // 卡住看门狗：同一个点走太久还没到（绕掩体贴角磨蹭）就重选目标。
    // 两翼热点较远 → 10s 时限，保证 bot 能真正走到翼区争夺点位。
    const limit = b.patrolFar ? 10 : 4;
    b.patrolT = (b.patrolT || 0) + dt;
    if (b.patrolT > limit) {
      this._pickPatrol(b);
      b.patrolT = 0;
      return;
    }
    if (this._moveTowards(b, b.patrolTarget, TDM.patrolSpeed, dt, 0.8)) {
      this._pickPatrol(b);
      b.patrolT = 0;
    }
  }

  _doEngage(b, dt, target, visible) {
    if (!target) return;
    const tx = target.pos.x;
    const tz = target.pos.z;
    const dist = Math.hypot(tx - b.pos.x, tz - b.pos.z);

    // v0.12.16：用高层寻路替换「直线怼墙」——识别楼梯/门洞/绕行，主动追进二楼和室内。
    // 目标可见时压到交战距离；丢失视线（跑进屋/上楼）时推进到最后目击点，不再平地发呆。
    const pursuit = visible ? target.pos : (b.lostT < 3.0 ? b.lastSeen : null);
    if (pursuit) {
      if (visible) {
        // 保持交战距离：太远靠近、太近后撤
        if (dist > TDM.keepDistance + 4) {
          this._pathTo(b, { x: tx, y: target.pos.y, z: tz }, TDM.engageSpeed, dt, TDM.keepDistance);
        } else if (dist < TDM.keepDistance * 0.5) {
          const a = Math.atan2(b.pos.x - tx, b.pos.z - tz);
          this._pathTo(b, { x: b.pos.x + Math.sin(a) * 4, y: b.pos.y, z: b.pos.z + Math.cos(a) * 4 }, TDM.engageSpeed * 0.8, dt, 0.5);
        }
      } else {
        // 丢失视线：朝最后目击点推进（可能就在室内/楼梯口），距离够近才停
        const dd = Math.hypot(pursuit.x - b.pos.x, pursuit.z - b.pos.z);
        if (dd > 1.6) this._pathTo(b, { x: pursuit.x, y: pursuit.y, z: pursuit.z }, TDM.engageSpeed, dt, 1.4);
      }
    }

    b.fireT -= dt;
    b.firstShotT -= dt;
    if (!visible || dist > TDM.reach || b.firstShotT > 0 || b.fireT > 0) return;

    b.fireT = TDM.fireInterval * (this.diff?.fireMul ?? 1) * (0.85 + Math.random() * 0.3);
    this._fire(b, target);
  }

  /** v0.12.6：上二楼的中途点。返回 null = 已经在二楼，直接扑向目标。
   *  楼梯路径与 World 的外置钢梯对齐：底 (0, ±24.4) → 楼梯口 (0, ±20.2) → 楼内 (0, ±18.4) */
  _stairWaypoint(b, targetPos) {
    // 选离目标更近的一栋楼（南北各一栋）
    const s = Math.abs(targetPos.z) > 0 ? Math.sign(targetPos.z) : Math.sign(b.pos.z || 1);
    const base = { x: 0, z: s * 24.4 };
    const door = { x: 0, z: s * 20.2 };
    const inside = { x: 0, z: s * 18.4 };
    const d = (p) => Math.hypot(b.pos.x - p.x, b.pos.z - p.z);
    if (b.pos.y < 1.0) {
      // 在地面：还没到梯底先去梯底；到了梯底就朝楼梯口推（微台阶自动抬 y）
      if (d(base) > 1.6 && Math.abs(b.pos.x) > 2.2) return base;
      if (b.pos.y < 2.8) return door;
      return inside;
    }
    // 半路（梯中）：继续朝楼梯口走
    if (b.pos.y < 3.0) return door;
    if (d(inside) > 1.5) return inside;
    return null;   // 已在二楼 → 直接交战
  }

  _moveTowards(b, target, speed, dt, arriveDist) {
    const dx = target.x - b.pos.x;
    const dz = target.z - b.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= arriveDist) return true;
    // v0.12.16：滑铲期间加速冲刺（受击规避），姿态压低由 _updateTactics 处理
    const spd = speed * (b.slideT > 0 ? 1.45 : 1);
    const step = Math.min(spd * dt, dist);
    const mx = (dx / dist) * step;
    const mz = (dz / dist) * step;
    let moved = 0;
    if (!this._blocked(b.pos.x + mx, b.pos.z, b)) { b.pos.x += mx; moved += Math.abs(mx); }
    if (!this._blocked(b.pos.x, b.pos.z + mz, b)) { b.pos.z += mz; moved += Math.abs(mz); }
    b.lastSpeed = moved / Math.max(dt, EPS);
    return false;
  }

  /**
   * v0.12.16 高层寻路：识别楼梯 / 门洞 / 室内，主动追击多层目标。
   * ① 目标在二楼而自己在地面 → 走楼梯中途点（沿用 _stairWaypoint）；
   * ② 直线可达 → 直接过去；
   * ③ 直线被墙挡 → 采样左右绕行点，挑「可达且更接近目标」的走，等价于过门洞/绕掩体；
   * ④ 一时找不到绕行点 → 贴着目标方向缓慢推进，避免原地卡死。
   */
  _pathTo(b, dest, speed, dt, arriveDist) {
    if (!dest) return false;
    // ① 多层追击：目标明显在楼上
    if (dest.y > 1.6 && b.pos.y < dest.y - 1.0) {
      const wp = this._stairWaypoint(b, dest);
      if (wp) { this._moveTowards(b, wp, speed, dt, 0.7); return false; }
    }
    // ② 直线可达
    if (this._pathClear(b.pos.x, b.pos.z, dest.x, dest.z, b)) {
      return this._moveTowards(b, dest, speed, dt, arriveDist);
    }
    // ③ 绕行：缓存 1.5s 避免每帧重算导致左右横跳（防抽搐）
    if (b.detourT <= 0 || !b.detour) {
      b.detour = this._pickDetour(b, dest);
      b.detourT = 1.5;
    }
    b.detourT = Math.max(0, b.detourT - dt);
    if (b.detour) {
      if (this._moveTowards(b, b.detour, speed, dt, 0.9)) {
        b.detour = null; b.detourT = 0;  // 到绕行点后重新规划
      }
    } else {
      // ④ 兜底推进
      this._moveTowards(b, dest, speed * 0.7, dt, arriveDist);
    }
    return false;
  }

  /** 挑一个「从当前位置直线可达、且比现在更接近目标」的绕行点（绕过墙角/穿门洞） */
  _pickDetour(b, dest) {
    const dx = dest.x - b.pos.x;
    const dz = dest.z - b.pos.z;
    const baseA = Math.atan2(dz, dx);
    const dist = Math.hypot(dx, dz);
    const probe = Math.min(Math.max(dist * 0.55, 4), 10);
    let best = null;
    let bestGain = 0.4;   // 至少要能拉近 0.4m 才值得绕
    for (const off of [-1.15, 1.15, -0.7, 0.7, -1.6, 1.6, -0.35, 0.35]) {
      const a = baseA + off;
      const px = b.pos.x + Math.cos(a) * probe;
      const pz = b.pos.z + Math.sin(a) * probe;
      if (this._blocked(px, pz, b)) continue;
      if (!this._pathClear(b.pos.x, b.pos.z, px, pz, b)) continue;
      const gain = dist - Math.hypot(dest.x - px, dest.z - pz);
      if (gain > bestGain) { bestGain = gain; best = { x: px, y: b.pos.y, z: pz }; }
    }
    return best;
  }

  _blocked(x, z, b) {
    const r = E.radius;
    const y0 = b.pos.y + 0.05;
    const y1 = b.pos.y + E.heightStand;
    const limX = (this.world?.wallX ?? this.world?.boundsX ?? 44) - 0.45;
    const limZ = (this.world?.wallZ ?? this.world?.boundsZ ?? 44) - 0.45;
    // 若目标点比当前点更靠近中心，允许脱困（彻底杜绝出生贴边卡成木头人）
    const movingOutX = Math.abs(x) > limX && Math.abs(x) >= Math.abs(b.pos.x);
    const movingOutZ = Math.abs(z) > limZ && Math.abs(z) >= Math.abs(b.pos.z);
    if (movingOutX || movingOutZ) return true;
    for (const c of this.world.colliders) {
      if (c.max.y <= b.pos.y + 0.46) continue;   // 低台阶（台地/路缘/踏步）直接踏上，不挡路
      if (x + r > c.min.x + EPS && x - r < c.max.x - EPS &&
          z + r > c.min.z + EPS && z - r < c.max.z - EPS &&
          y1 > c.min.y + EPS && y0 < c.max.y - EPS) return true;
    }
    return false;
  }

  _pickPatrol(b) {
    // v2.1.1 热点战 AI：90% 概率主动向当前轮换热点推进争夺（还原 COD Hardpoint 团战节奏）。
    // 热点圆环上撒 8 个候选点：圆心被墙挡就换环上任意一个能站的点 —— 不再因单点被挡就放弃抢点。
    if (this.hardpointMode && this.hpZones?.length && Math.random() < 0.9) {
      const z = this.hpZones[this.hpIdx] || this.hpZones[0];
      const zoneY = z.y || 0;
      const rad = Math.max(1.2, (this.hpRadius || 3.2) * 0.75);
      for (let i = 0; i < 9; i++) {
        const ang = Math.random() * Math.PI * 2;
        const rr = i === 0 ? rad * 0.4 : rad * (0.5 + Math.random() * 0.8);
        const tx = z.x + Math.cos(ang) * rr;
        const tz = z.z + Math.sin(ang) * rr;
        if (this._blocked(tx, tz, b)) continue;
        b.patrolTarget.set(tx, zoneY, tz);
        b.patrolFar = true;
        return;
      }
      // 环上全被挡（理论罕见）：直接把目标设到热点圆心，交给 _pathTo / 脱困看门狗处理
      b.patrolTarget.set(z.x, zoneY, z.z);
      b.patrolFar = true;
      return;
    }
    if (this.hardpointMode && this.hpZones?.length) {
      const z = this.hpZones[this.hpIdx] || this.hpZones[0];
      const tx = z.x + (Math.random() - 0.5) * 3.0;
      const tz = z.z + (Math.random() - 0.5) * 3.0;
      b.patrolTarget.set(tx, z.y || 0, tz);
      b.patrolFar = true;
      return;
    }
    // v0.12.19：约 30% 概率导向两翼突出部分（库房/车棚/高台）争夺点位，
    // 让人机不总在主街对枪；绕不过去（被挡）则回落到常规就近巡逻。
    if (this.world?.mapId === 'nuketown' && Math.random() < 0.3) {
      const h = pickWingHotspot();
      if (!this._blocked(h.x, h.z, b)) {
        b.patrolTarget.set(h.x, 0, h.z);
        b.patrolFar = true;   // 翼区较远：看门狗时限延长
        return;
      }
    }
    b.patrolFar = false;
    // 选点三重校验：点本身不被挡 + 直线沿途不被挡（point-to-point 不会绕墙，
    // 选到墙后面的点会让 bot 一路贴墙磨蹭 —— 这就是旧版"人机走太慢"的根因）
    // v2.1.1：60% 概率把巡逻目标偏向「最近的敌方单位或场心」，强制向交火区推进，
    // 杜绝 bot 在出生半场瞎转发呆；其余保持随机游走增加不可预测性。
    for (let i = 0; i < 10; i++) {
      const push = i < 6 && this.bots?.length ? this._pickPushPoint(b) : null;
      const a = push !== null ? Math.atan2(push.z - b.pos.z, push.x - b.pos.x) + (Math.random() - 0.5) * 1.2
        : Math.random() * Math.PI * 2;
      const r = push !== null ? Math.hypot(push.x - b.pos.x, push.z - b.pos.z) * (0.5 + Math.random() * 0.4)
        : 6 + Math.random() * 12;
      const x = b.pos.x + Math.cos(a) * r;
      const z = b.pos.z + Math.sin(a) * r;
      if (this._blocked(x, z, b)) continue;
      if (!this._pathClear(b.pos.x, b.pos.z, x, z, b)) continue;
      b.patrolTarget.set(x, 0, z);
      return;
    }
    // 兜底：原地待选（dist 0 → 立即到点 → 下一帧重新挑，直到选出可达点）
    b.patrolTarget.copy(b.pos);
  }

  /** v2.1.1：挑一个「交火区推进点」—— 最近的存活敌方单位，没有就取场心方向 */
  _pickPushPoint(b) {    let best = null, bestD = Infinity;
    for (const o of this.bots) {
      if (!o.alive || o.team === b.team) continue;
      const d = Math.hypot(o.pos.x - b.pos.x, o.pos.z - b.pos.z);
      if (d < bestD) { bestD = d; best = { x: o.pos.x, z: o.pos.z }; }
    }
    if (b.team !== 'blue' && this.player?.alive) {
      const d = Math.hypot(this.player.position.x - b.pos.x, this.player.position.z - b.pos.z);
      if (d < bestD) best = { x: this.player.position.x, z: this.player.position.z };
    }
    if (best) return best;
    return { x: 0, z: 0 };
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
   * 16 个方向 × 递增半径采样，在「本体不被挡 + 从当前位置直线可达」的候选里，
   * 选开口度最高（贴墙最少）的点 —— 箱内点即使可达也会被更开阔的门口/箱外点压过。
   * preferYaw（出生候选点记录的门口朝向）只作平分决胜。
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

  /** v2.1.1：脱困看门狗用 —— 在可达候选里选最开阔的脱困点（找不到返回 null） */
  _findEscape(b) {
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + Math.random() * 0.3;
      for (const r of [1.4, 2.2, 3.2, 4.5, 6.0, 8.0]) {
        const px = b.pos.x + Math.sin(a) * r;
        const pz = b.pos.z + Math.cos(a) * r;
        if (this._blocked(px, pz, b)) continue;
        if (!this._pathClear(b.pos.x, b.pos.z, px, pz, b)) continue;
        const score = 8 - this._openness(px, pz, b);
        if (score > bestScore) { bestScore = score; best = { x: px, y: b.pos.y, z: pz }; }
      }
    }
    return best;
  }

  /**
   * v2.1.1：连续 3 次脱困失败 —— 无声重定位到安全出生点（不判死、不扣分、不给对手报点）。
   * 只在 bot 真被地形困死时触发，玩家几乎不可能注意到；好过一整局挂在出生点发呆。
   */
  _relocateBot(b) {
    b.escapes = 0;
    b.stuckT = 0;
    const foes = this.bots.filter((o) => o.alive && o.team !== b.team).map((o) => ({ x: o.pos.x, z: o.pos.z }));
    if (b.team === 'red' && this.player?.alive) foes.push({ x: this.player.position.x, z: this.player.position.z });
    const p = this.world?.pickSpawn?.(b.team, foes, Math.random) || this._spawnPoint(b.team, b.index);
    if (Number.isFinite(p?.x)) {
      b.pos.set(p.x, p.y || 0, p.z);
      b.group.position.copy(b.pos);
      b.detour = null; b.detourT = 0;
      b.coverPoint = null; b.coverT = 0;
      b.lastSeen.copy(b.pos);
      b.lostT = 99;
      b.exitTarget = (p.kind === 'inside')
        ? this._findExitPoint(b.pos.x, b.pos.z, b.pos.y, Number.isFinite(p.yaw) ? p.yaw : b.yaw)
        : null;
      this._pickPatrol(b);
      this._syncBoxes(b);
    }
  }

  /** 粗路径检查：直线采样 6 个中途点都未被挡，才认为可直达 */
  _pathClear(x0, z0, x1, z1, b) {
    for (let i = 1; i <= 6; i++) {
      const t = i / 7;
      if (this._blocked(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t, b)) return false;
    }
    return true;
  }

  /** v0.12.30 bot 脚步：相对玩家朝向的声像 + 距离衰减（蹲姿更轻） */
  _footstepFx(b) {
    if (!this.audio?.footstep || !this.player) return;
    const dx = b.pos.x - this.player.position.x;
    const dz = b.pos.z - this.player.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 34) return;
    const rightX = Math.cos(this.player.yaw || 0);
    const rightZ = -Math.sin(this.player.yaw || 0);
    const pan = dist < 0.01 ? 0 : Math.max(-1, Math.min(1, (dx * rightX + dz * rightZ) / dist));
    const near = Math.max(0, Math.min(1, 1 - dist / 34));
    const crouch = b.pose === 'crouch';
    // v0.12.35：传声源世界坐标走 HRTF（前后左右可辨），pan/near 作为降级
    this.audio.footstep({
      vol: crouch ? 0.42 : 0.66, sprint: b.state === 'engage', crouch, pan, near,
      pos: { x: b.pos.x, y: b.pos.y || 0, z: b.pos.z },
    });
  }

  /** 敌人开火：射线带误差 → 命中目标 bot 或玩家 */
  _fire(b, target) {
    b.muzzle.getWorldPosition(this._muzzleWorld);
    const aim = this._tmpA;
    if (target.isPlayer) {
      const ph = target.entity.height || 1.8;
      aim.set(target.pos.x, target.pos.y + ph * 0.55, target.pos.z);
    } else {
      aim.set(target.pos.x, target.pos.y + 1.05, target.pos.z);
    }
    const err = TDM.aimErrorDeg * DEG * (this.diff?.aimMul ?? 1);
    const dir = this._tmpB.set(
      aim.x - this._muzzleWorld.x + (Math.random() - 0.5) * 2 * err,
      aim.y - this._muzzleWorld.y + (Math.random() - 0.5) * 2 * err * 0.6,
      aim.z - this._muzzleWorld.z + (Math.random() - 0.5) * 2 * err
    ).normalize();

    const distToTarget = aim.distanceTo(this._muzzleWorld);
    const worldHit = this.world.raycast(this._muzzleWorld, dir, TDM.reach);
    const blocked = worldHit && worldHit.distance < distToTarget - 0.35;

    if (this.effects) {
      this._endPoint.copy(this._muzzleWorld).addScaledVector(dir,
        blocked ? worldHit.distance : Math.min(TDM.reach, distToTarget + 4));
      this.effects.tracer(this._muzzleWorld, this._endPoint);
      this.effects.muzzle(this._muzzleWorld, 0.6, 0xffd98a, dir);
    }
    // v2.1.1：bot 枪声带空间定位 + 距离衰减（远处闷雷近处脆响）
    const shotDist = this.player?.position
      ? Math.hypot(this._muzzleWorld.x - this.player.position.x, this._muzzleWorld.z - this.player.position.z)
      : null;
    this.audio?.enemyShoot?.({
      pos: { x: this._muzzleWorld.x, y: this._muzzleWorld.y, z: this._muzzleWorld.z },
      dist: shotDist,
      category: 'AR',
    });
    if (blocked) return;

    if (target.isPlayer) {
      const ph = target.entity.height || 1.8;
      const box = {
        min: { x: target.pos.x - CONFIG.player.radius, y: target.pos.y, z: target.pos.z - CONFIG.player.radius },
        max: { x: target.pos.x + CONFIG.player.radius, y: target.pos.y + ph, z: target.pos.z + CONFIG.player.radius },
      };
      const t = rayAABB(this._muzzleWorld, dir, box, TDM.reach);
      if (t === null) return;
      const hitY = this._muzzleWorld.y + dir.y * t;
      const headshot = (hitY - target.pos.y) > ph * E.bodyPartHeadRatio;
      const dealt = Math.round(TDM.botDamage * (this.diff?.dmgMul ?? 1));
      // 记分板：登记伤害来源（玩家 5 秒内被同伙消耗过 → 该 bot 算助攻）
      this.playerDamagers.push({ name: b.uid, t: this._now() });
      if (this.playerDamagers.length > 10) this.playerDamagers.shift();
      // 若这一枪打死玩家，红队得分（onPlayerHit 回调返回是否致命）
      const dead = this.onPlayerHit?.({ damage: dealt, headshot, point: {
        x: this._muzzleWorld.x + dir.x * t, y: hitY, z: this._muzzleWorld.z + dir.z * t,
      } });
      if (dead) {
        this._creditKill(b.uid, 'player', this.playerDamagers, b.uid);
        this.playerDamagers = [];
        this._score('red');
      }
    } else {
      // bot 打 bot：对目标头/身盒求交，取最近命中并结算伤害
      const other = target.entity;
      const tBody = rayAABB(this._muzzleWorld, dir, other.boxBody, TDM.reach);
      const tHead = rayAABB(this._muzzleWorld, dir, other.boxHead, TDM.reach);
      if (tHead !== null && (tBody === null || tHead <= tBody + 0.001)) {
        this._damageBot(other, TDM.botDamageToBot, 'head', 1, b.team, null, b.uid);
      } else if (tBody !== null) {
        this._damageBot(other, TDM.botDamageToBot, 'body', 1, b.team, null, b.uid);
      }
    }
  }

  /** 玩家阵亡：由 Game 调用，启动重生倒计时 */
  onPlayerDeath() {
    if (this.finished) return;
    this.playerRespawn = this.hardpointMode ? 1.5 : TDM.respawnDelay;
  }

  /** 玩家重生点：蓝队出生位里离存活敌兵最远的一个（别一睁眼就贴脸） */
  playerSpawn() {
    const reds = this.bots.filter((b) => b.alive && b.team === 'red');
    const foes = reds.map((b) => ({ x: b.pos.x, z: b.pos.z }));
    // v0.12.35：地图有动态候选表时，从蓝队候选里选离红队最安全的一个
    const dyn = this.world?.pickSpawn?.('blue', foes, Math.random);
    if (dyn) return { ...dyn, yaw: dyn.yaw ?? 0 };
    let best = null;
    let bestD = -1;
    for (let i = 0; i < TDM.teamSize; i++) {
      const p = this._spawnPoint('blue', i);
      let d = Infinity;
      for (const r of reds) d = Math.min(d, Math.hypot(r.pos.x - p.x, r.pos.z - p.z));
      if (d > bestD) { bestD = d; best = p; }
    }
    return { ...(best || this._spawnPoint('blue', 2)), yaw: 0 };
  }

  /** 由 Game 注入：玩家重生回调（重置玩家位置/血量/HUD） */
  _respawnPlayer() {
    this.onPlayerRespawn?.();
  }

  /** 查询：某队存活 bot 数（含玩家需 Game 自己加） */
  aliveCount(team) {
    let n = 0;
    for (const b of this.bots) if (b.alive && (!team || b.team === team)) n++;
    return n;
  }

  get dummies() {
    return this.bots;
  }

  /** 记分板数据：[{key,name,team,isPlayer,kills,deaths,assists}]，击杀多者在前 */
  scoreboardRows() {
    return [...this.board.values()].sort((a, b) => (b.kills - a.kills) || (a.deaths - b.deaths));
  }

  /** 地面高度跟随：走在台地 / 路缘 / 楼梯踏步上时 y 平滑贴地（否则脚会插进地里） */
  _followGround(b, dt) {
    const r = E.radius;
    const x = b.pos.x, z = b.pos.z;
    let top = 0;
    for (const c of this.world.colliders) {
      if (x + r > c.min.x && x - r < c.max.x && z + r > c.min.z && z - r < c.max.z) {
        if (c.max.y <= b.pos.y + 0.5 && c.max.y > top) top = c.max.y;
      }
    }
    b.pos.y += (top - b.pos.y) * Math.min(1, dt * 10);
  }

  _syncBoxes(b) {
    const p = b.pos;
    const r = E.radius;
    // v0.12.16：命中盒随姿态高度缩放 —— 蹲下时身体盒变矮，跳跃时整体抬升（hopY），
    //           与视觉模型保持一致，玩家打蹲姿/跳跃中的 bot 判定才准确。
    const ph = b.poseHeight || E.heightStand;
    const standScale = ph / E.heightStand;
    const yBase = p.y + b.hopY;
    const bodyTop = yBase + 1.60 * standScale;
    const body = b.boxBody;
    body.min.x = p.x - r; body.max.x = p.x + r;
    body.min.y = yBase + 0.05; body.max.y = bodyTop;
    body.min.z = p.z - r; body.max.z = p.z + r;
    const h = b.boxHead;
    h.min.x = p.x - 0.17; h.max.x = p.x + 0.17;
    h.min.y = bodyTop; h.max.y = yBase + ph;
    h.min.z = p.z - 0.17; h.max.z = p.z + 0.17;
  }
}
