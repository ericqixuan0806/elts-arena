/**
 * Duel —— 1v1 单挑模式（v2.1.2 新增）
 * ------------------------------------------------------------------
 * 对接 Render 部署的 ELTS 1v1 服务器（默认 https://elts-server.onrender.com）。
 * 协议（与服务器 server.js 完全一致）：
 *   room:create / room:join（ack 回调）
 *   player:state  20Hz 位置/朝向/姿态同步（volatile 转发，只丢过期包）
 *   player:fire   开火弹道转发（对手端渲染曳光 + 远程枪声）
 *   player:hit    客户端算伤害：攻击方上报 → 服务器算 nextHp → 广播双方
 *   player:hp     自身血量广播
 *   player:respawn 复活通知
 *   net:ping      延迟测速
 *
 * 架构：实现与 TeamCombat 相同的 targets 接口（raycast / damage / update），
 * WeaponSystem 无需任何改动即可命中「远程对手的镜像实体」。
 * 伤害判定：本端 raycast 打中对手镜像 → damage() → player:hit 上报；
 *           对手在他那边同样判定打中「我的镜像」→ 我收到 player:hit 扣血。
 */
import * as THREE from 'three';
import { rayAABB } from '../core/Raycast.js';
import { buildTacticalSoldier, animateSoldierStride } from './SoldierModel.js';

const STATE_HZ = 20;          // 状态发送频率
const STATE_INTERVAL = 1 / STATE_HZ;
const RESPAWN_DELAY = 3.0;    // 阵亡后自动复活秒数
const MAX_HP = 100;
const INTERP_SNAP_DIST = 6;   // 距离过大直接瞬移（防拉扯）

export class DuelCombat {
  constructor({ scene, world = null, effects = null, audio = null, serverUrl = null, onPlayerHit = null, onScore = null, onMatchReady = null, onOpponentLeft = null, onRespawnRequest = null, onToast = null, onChat = null, onOpponentJoined = null, onOpponentReady = null } = {}) {
    this.scene = scene;
    this.world = world;
    this.effects = effects;
    this.audio = audio;
    this.onPlayerHit = onPlayerHit;      // ({ damage, headshot, point }) => void（Game 扣玩家血）
    this.onScore = onScore;              // ({ my, opp }) => void
    this.onMatchReady = onMatchReady;    // ({ room }) => void（双方就绪 → 开局）
    this.onOpponentLeft = onOpponentLeft;
    this.onRespawnRequest = onRespawnRequest;   // 复活倒计时归零 → Game 重置玩家
    this.onToast = onToast;
    this.onChat = onChat;                // v2.1.3 聊天：({ name, text, self }) => void
    this.onOpponentJoined = onOpponentJoined;   // v2.1.4 准备大厅：对手入房
    this.onOpponentReady = onOpponentReady;     // v2.1.4 准备大厅：对手准备状态

    this.serverUrl = serverUrl || 'https://elts-server.onrender.com';
    this.socket = null;
    this.connected = false;
    this.inRoom = false;
    this.roomCode = null;
    this.mySlot = 0;
    this.myId = null;
    this.oppId = null;
    this.mapId = 'shipment';
    this.ping = 0;

    // 对战状态
    this.enabled = false;        // 对局进行中（targets 接口生效开关）
    this.myHp = MAX_HP;
    this.myAlive = true;
    this.kills = { my: 0, opp: 0 };
    this.respawnT = 0;           // 本地复活倒计时
    this.spawnPos = { x: 0, y: 0.05, z: 10 };   // 由 Game 在开局时按地图覆盖
    this.oppSpawnPos = { x: 0, y: 0.05, z: -10 };

    // 远程对手镜像实体
    this.opp = null;
    this._oppTarget = { pos: new THREE.Vector3(), yaw: 0, pitch: 0, pose: 'stand' };
    this._oppLastT = 0;

    this._stateAcc = 0;
    this._pingTimer = 0;
    this._pendingCreate = null;
    this._pendingJoin = null;
    this._name = '玩家';
    this._loadout = { weapon: 'vk47', skin: 'default' };

    this._v = new THREE.Vector3();
    this._lastChat = null;
  }

  /* ============================ 连接与房间 ============================ */

  /** 连接 Render 服务器（幂等：已连接直接复用） */
  connect(serverUrl = this.serverUrl) {
    if (typeof window.io !== 'function') {
      throw new Error('socket.io 客户端未加载（vendor/socket.io.min.js）');
    }
    if (this.socket?.connected) return Promise.resolve();
    const url = (serverUrl || this.serverUrl).replace(/\/$/, '');
    return new Promise((resolve, reject) => {
      // polling 起步再升级 websocket：兼容企业网关 / 代理（websocket 直接握手容易被挂起）
      const socket = window.io(url, { transports: ['polling', 'websocket'], reconnectionAttempts: 0, timeout: 12000 });
      this.socket = socket;
      let settled = false;
      socket.on('connect', () => {
        this.connected = true;
        this.myId = socket.id;
        settled = true;
        this._bindRoomEvents();
        resolve();
      });
      socket.on('connect_error', (err) => {
        if (!settled) {
          settled = true;
          socket.close();
          reject(new Error(`无法连接对战服务器：${err?.message || err}（Render 免费实例休眠时需等约 30 秒再试）`));
        }
      });
      socket.on('disconnect', () => {
        this.connected = false;
        if (this.enabled) this._resetMatch('与对战服务器断开连接');
      });
    });
  }

  /** 创建房间 → 返回 { code } */
  createRoom({ name, mapId = 'shipment', weapon = 'vk47', skin = 'default' } = {}) {
    return this._roomCall('room:create', { name, mapId, weapon, skin }, 'room:created');
  }

  /** 输入 6 位房间码加入 → 返回 { code, room } */
  joinRoom(code, { name, weapon = 'vk47', skin = 'default' } = {}) {
    return this._roomCall('room:join', { code, name, weapon, skin }, 'room:joined');
  }

  /** 从服务器 ack/回声里同步本地房间状态（slot / mapId / 房间码） */
  _applyRoomState(res) {
    if (!res?.ok) return;
    this.roomCode = res.code;
    this.mySlot = Number(res.you?.slot) || this.mySlot || 0;
    this.mapId = res.room?.mapId || this.mapId;
    this.inRoom = true;
    this.myHp = MAX_HP;
    this.myAlive = true;
    this.kills = { my: 0, opp: 0 };
    // 房里已有对手（后进房收不到 player_joined 的话 match:ready 也会兜底）
    const other = (res.room?.players || []).find((p) => p.id !== this.myId);
    if (other) { this.oppId = other.id; this._ensureOpp(other); }
  }

  _roomCall(event, payload, echoEvent) {
    if (!this.socket?.connected) throw new Error('未连接对战服务器');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('服务器响应超时，请稍后再试')), 10000);
      let settled = false;
      const done = (res, ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok && res?.ok) { this._applyRoomState(res); resolve(res); }
        else if (!ok) reject(new Error(res?.error || '服务器拒绝请求'));
      };
      this.socket.emit(event, payload, (res) => done(res, true));
      // ack 丢失时靠回声事件兜底（服务器会同时 emit 一次）
      this.socket.once(echoEvent, (res) => done(res, true));
    });
  }

  _bindRoomEvents() {
    const s = this.socket;
    s.on('room:created', (d) => { if (d?.ok) this._applyRoomState(d); });
    s.on('room:joined', (d) => { if (d?.ok) this._applyRoomState(d); });
    s.on('room:player_joined', (d) => {
      const p = d?.player;
      if (!p || p.id === this.myId) return;
      this.oppId = p.id;
      this._ensureOpp(p);
      this.onToast?.(`${p.name || '对手'} 加入了房间`, 2600);
      this.onOpponentJoined?.({ name: p.name || '对手' });   // v2.1.4 准备大厅
    });
    // v2.1.4 准备大厅：对手准备状态（服务器转发 player:ready 时生效）
    s.on('player:ready', (d) => {
      if (!d || (d.id && d.id === this.myId)) return;
      this.onOpponentReady?.(Boolean(d.ready));
    });
    s.on('match:ready', (d) => {
      const room = d?.room;
      if (!room) return;
      const opp = (room.players || []).find((p) => p.id !== this.myId);
      if (opp) { this.oppId = opp.id; this._ensureOpp(opp); }
      this.mapId = room.mapId || this.mapId;
      this.onMatchReady?.({ room });
    });
    s.on('room:player_left', (d) => {
      if (d?.playerId && d.playerId !== this.myId) {
        this._resetMatch('对手离开了房间');
        this.onOpponentLeft?.();
      }
    });

    // ---- 对局中转发事件 ----
    s.on('player:state', (d) => this._onRemoteState(d));
    s.on('player:fire', (d) => this._onRemoteFire(d));
    s.on('player:hit', (d) => this._onIncomingHit(d));
    s.on('player:hp', (d) => this._onRemoteHp(d));
    s.on('player:respawn', (d) => this._onRemoteRespawn(d));
    s.on('player:chat', (d) => this._onRemoteChat(d));
  }

  /* ============================ 对局生命周期 ============================ */

  /** 开局（Game.start 后调用）：放置自己与对手镜像到出生点 */
  startMatch({ world, spawnPos, oppSpawnPos, weapon, skin, name } = {}) {
    if (world) this.world = world;
    this.enabled = true;
    this.myHp = MAX_HP;
    this.myAlive = true;
    this.respawnT = 0;
    this.kills = { my: 0, opp: 0 };
    this.spawnPos = spawnPos || this.spawnPos;
    this.oppSpawnPos = oppSpawnPos || this.oppSpawnPos;
    this._name = name || this._name;
    if (weapon) this._loadout.weapon = weapon;
    if (skin) this._loadout.skin = skin;
    this._stateAcc = 0;
    this._sendHp();
    this.onScore?.({ my: 0, opp: 0 });
  }

  /** 对局结束 / 对手离开 / 断线：清场但不拆连接 */
  stopMatch() {
    this.enabled = false;
    if (this.opp) this.opp.group.visible = false;
    try { this.socket?.emit('room:leave'); } catch { /* ignore */ }
    this.inRoom = false;
    this.roomCode = null;
    this.oppId = null;
  }

  _resetMatch(reason) {
    const wasEnabled = this.enabled;
    this.enabled = false;
    if (this.opp) this.opp.group.visible = false;
    this.oppId = null;
    this.inRoom = false;
    this.roomCode = null;
    if (wasEnabled) {
      this.onToast?.(reason || '对手离开，单挑结束', 3600);
      this.onOpponentLeft?.();
    }
  }

  /** 本地玩家阵亡（Game 调用）：倒计时后自动复活并通知服务器 */
  onPlayerDeath() {
    if (!this.enabled) return;
    this.myAlive = false;
    this.myHp = 0;
    this.respawnT = RESPAWN_DELAY;
  }

  /** 复活（Game 重置玩家后调用） */
  playerRespawned(pos, yaw) {
    if (!this.socket?.connected) return;
    this.myAlive = true;
    this.myHp = MAX_HP;
    this.socket.emit('player:respawn', {
      pos: { x: pos?.x ?? this.spawnPos.x, y: pos?.y ?? 0, z: pos?.z ?? this.spawnPos.z },
      yaw: yaw ?? 0,
    });
    this._sendHp();
  }

  /* ============================ 每帧更新 ============================ */

  update(dt, { player = null, camera = null } = {}) {
    if (!this.enabled) return;

    // ---- 复活倒计时 ----
    if (!this.myAlive && this.respawnT > 0) {
      this.respawnT -= dt;
      if (this.respawnT <= 0) this.onRespawnRequest?.();
    }

    // ---- 20Hz 状态上报 ----
    // v2.1.3 防鞭尸：阵亡期间停发状态包（尸体不再广播），复活由 player:respawn 通知
    this._stateAcc += dt;
    if (this._stateAcc >= STATE_INTERVAL && player && this.myAlive && this.socket?.connected) {
      this._stateAcc = 0;
      this.socket.emit('player:state', {
        pos: { x: player.position.x, y: player.position.y, z: player.position.z },
        yaw: player.yaw ?? 0,
        pitch: player.pitch ?? 0,
        pose: player.crouching ? 'crouch' : (player.sprinting ? 'sprint' : 'stand'),
        weapon: this._loadout.weapon,
        skin: this._loadout.skin,
      });
    }

    // ---- 2s 一次 ping ----
    this._pingTimer += dt;
    if (this._pingTimer >= 2 && this.socket?.connected) {
      this._pingTimer = 0;
      const t0 = Date.now();
      this.socket.timeout(3000).emit('net:ping', t0, (err, ack) => {
        if (!err && Number.isFinite(ack)) this.ping = Math.max(1, Date.now() - ack);
      });
    }

    // ---- 对手镜像插值 ----
    if (this.opp && this.opp.alive) this._updateOpponent(dt);
  }

  /* ============================ 远程对手 ============================ */

  _ensureOpp(info = {}) {
    if (this.opp) {
      this.opp.group.visible = this.enabled && this.opp.alive;
      return this.opp;
    }
    const team = this.mySlot === 1 ? 'red' : 'blue';   // 对手永远用另一种队色
    const group = buildTacticalSoldier({ team, name: info.name || '对手', isPvE: false });
    group.visible = false;
    this.scene.add(group);
    const { bodyMat, headMat, head, muzzle, poseParts, muzzleBaseY } = group.userData;
    this.opp = {
      group, bodyMat, headMat, head, muzzle, poseParts, muzzleBaseY,
      name: info.name || '对手',
      alive: true, hp: MAX_HP, maxHp: MAX_HP,
      pos: new THREE.Vector3(info.pos?.x ?? 0, info.pos?.y ?? 0, info.pos?.z ?? (this.mySlot === 1 ? -10 : 10)),
      yaw: 0, pitch: 0, pose: 'stand', poseHeight: 1.72,
      flash: 0, fall: 0, fallDir: 1, stepAcc: 0, crouchVis: 0,
      boxBody: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
      boxHead: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    };
    return this.opp;
  }

  _onRemoteState(d) {
    if (!d || d.id !== this.oppId) return;
    const opp = this._ensureOpp();
    const t = d.pos || {};
    this._oppTarget.pos.set(Number(t.x) || 0, Number(t.y) || 0, Number(t.z) || 0);
    this._oppTarget.yaw = Number(d.yaw) || 0;
    this._oppTarget.pitch = Number(d.pitch) || 0;
    this._oppTarget.pose = d.pose || 'stand';
    this._oppLastT = Date.now();
    // v2.1.3 防鞭尸：状态包不再自动复活对手 —— 复活只认 player:respawn 事件；
    // 旧版这里无条件 opp.alive = true，尸体被状态包拉起来后可反复射击刷分。
    // 尸体隐藏（无倒地动画，保持 v2.1.2 的击杀即隐表现），且不可再被命中。
    if (!opp.alive && Number(d.hp) > 0) { opp.hp = Number(d.hp); }   // 只同步血量，不复活
    opp.group.visible = this.enabled && opp.alive;
  }

  _updateOpponent(dt) {
    const opp = this.opp;
    // 位置/朝向平滑逼近（远程 20Hz → 本地 60fps 视觉插值）
    const snap = opp.pos.distanceTo(this._oppTarget.pos) > INTERP_SNAP_DIST;
    if (snap) opp.pos.copy(this._oppTarget.pos);
    else opp.pos.lerp(this._oppTarget.pos, Math.min(1, dt * 12));

    let dy = this._oppTarget.yaw - opp.yaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    opp.yaw += dy * Math.min(1, dt * 12);

    // 蹲姿视觉
    const targetCrouch = this._oppTarget.pose === 'crouch' ? 1 : 0;
    opp.crouchVis += (targetCrouch - opp.crouchVis) * Math.min(1, dt * 10);
    opp.poseHeight = 1.72 - opp.crouchVis * 0.55;

    // 模型摆放 + 步态动画
    const g = opp.group;
    g.position.set(opp.pos.x, opp.pos.y, opp.pos.z);
    g.rotation.y = opp.yaw + Math.PI;
    animateSoldierStride(g, snap ? 0 : 4.5, dt, opp.crouchVis);
    if (opp.poseParts?.torso) opp.poseParts.torso.rotation.x = (this._oppTarget.pitch || 0) * 0.5;
    if (opp.crouchVis > 0.02 && opp.poseParts?.torso) {
      opp.poseParts.torso.position.y = (opp.muzzleBaseY || 1.4) - opp.crouchVis * 0.4;
    }

    // 受击红闪衰减
    if (opp.flash > 0) {
      opp.flash = Math.max(0, opp.flash - dt * 3);
      const f = opp.flash;
      opp.bodyMat.emissive.setRGB(f * 0.9, 0, 0);
      opp.headMat.emissive.setRGB(f * 0.9, 0, 0);
    }

    this._updateOppHitbox();
  }

  _updateOppHitbox() {
    const opp = this.opp;
    if (!opp) return;
    const p = opp.pos;
    const r = 0.34;
    const ph = opp.poseHeight || 1.72;
    const yBase = p.y;
    const bodyTop = yBase + 1.60 * (ph / 1.72);
    const body = opp.boxBody;
    body.min.x = p.x - r; body.max.x = p.x + r;
    body.min.y = yBase + 0.05; body.max.y = bodyTop;
    body.min.z = p.z - r; body.max.z = p.z + r;
    const h = opp.boxHead;
    h.min.x = p.x - 0.17; h.max.x = p.x + 0.17;
    h.min.y = bodyTop; h.max.y = yBase + ph;
    h.min.z = p.z - 0.17; h.max.z = p.z + 0.17;
  }

  /* ----------------------- 对手开火 / 血量 / 复活 ----------------------- */

  _onRemoteFire(d) {
    if (!d || d.id !== this.oppId || !this.enabled) return;
    const opp = this.opp;
    if (!opp || !opp.alive) return;
    // 对手枪口世界坐标（模型 muzzle）
    const from = new THREE.Vector3();
    opp.group.updateMatrixWorld(true);
    (opp.muzzle || opp.head)?.getWorldPosition(from);
    const o = d.origin || {};
    if (Number.isFinite(o.x)) from.set(o.x, o.y ?? from.y, o.z ?? from.z);
    const dir = d.dir || { x: 0, y: 0, z: -1 };
    const dist = 60;
    const to = new THREE.Vector3(from.x + dir.x * dist, from.y + dir.y * dist, from.z + dir.z * dist);
    this.effects?.tracer?.(from, to);
    // 远程枪声：HRTF 空间定位 + 距离衰减
    if (this.audio?.enemyShoot && this._playerPos) {
      const dx = from.x - this._playerPos.x;
      const dz = from.z - this._playerPos.z;
      const dist2 = Math.hypot(dx, dz);
      this.audio.enemyShoot({ pos: { x: from.x, y: from.y, z: from.z }, dist: dist2, category: d.category || 'AR' });
    }
  }

  _onRemoteHp(d) {
    if (!d || d.id !== this.oppId) return;
    const opp = this._ensureOpp();
    opp.hp = Math.max(0, Number(d.hp) || 0);
    opp.maxHp = Number(d.maxHp) || MAX_HP;
    // v2.1.3 防鞭尸：hp 归零即判死，不依赖服务器是否广播 alive 字段
    if (d.alive === false || opp.hp <= 0) this._killOpponentVisual();
  }

  _onRemoteRespawn(d) {
    if (!d || d.id !== this.oppId) return;
    const opp = this._ensureOpp();
    opp.alive = true;
    opp.hp = opp.maxHp || MAX_HP;
    opp.fall = 0;
    opp.bodyMat.emissive.setRGB(0, 0, 0);
    opp.headMat.emissive.setRGB(0, 0, 0);
    if (d.pos) this._oppTarget.pos.set(d.pos.x, d.pos.y ?? 0, d.pos.z);
    if (Number.isFinite(d.yaw)) this._oppTarget.yaw = d.yaw;
    opp.pos.copy(this._oppTarget.pos);
    opp.group.visible = this.enabled;
    this.onToast?.('对手已复活', 1600);
  }

  _killOpponentVisual() {
    const opp = this.opp;
    if (!opp) return;
    opp.alive = false;
    opp.fall = 0;
    opp.fallDir = Math.random() > 0.5 ? 1 : -1;
    opp.bodyMat.emissive.setRGB(1, 0.25, 0.2);
    opp.headMat.emissive.setRGB(1, 0.25, 0.2);
  }

  /* ============================ 命中判定（targets 接口） ============================ */

  /** WeaponSystem 调用：玩家子弹 vs 对手 hitbox */
  raycast(origin, dir, maxDist = 300) {
    if (!this.enabled || !this.opp?.alive) return null;
    let best = null;
    for (const part of ['head', 'body']) {
      const box = part === 'head' ? this.opp.boxHead : this.opp.boxBody;
      const t = rayAABB(origin, dir, box, maxDist);
      if (t === null || (best && t >= best.distance)) continue;
      best = {
        distance: t,
        part,
        target: this.opp,
        point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
      };
    }
    return best;
  }

  /**
   * WeaponSystem 调用：玩家命中对手 → 上报服务器（服务器算 nextHp 并广播）。
   * 本地立即返回 dealt 用于飘字，权威血量以 player:hit 广播为准。
   */
  damage(bot, amount, part, point, headMultiplier = 1) {
    // v2.1.3 防鞭尸：对手已死（alive=false 或血量归零）一律不结算
    if (!this.enabled || !this.opp?.alive || this.opp.hp <= 0 || bot !== this.opp) {
      return { killed: false, headshot: false, damage: 0 };
    }
    const headshot = part === 'head';
    const dealt = Math.round(amount * (headshot ? headMultiplier : 1));
    this.opp.flash = 1;
    this.opp.hp = Math.max(0, this.opp.hp - dealt);   // 本地预测，服务器广播校正

    try {
      this.socket?.emit('player:hit', {
        targetId: this.oppId,
        damage: dealt,
        headshot,
        weapon: this._loadout.weapon,
      });
    } catch { /* 断线由 disconnect 分支处理 */ }

    // 击杀视觉先本地表现（服务器广播的 player:hit 会带来权威 score）
    if (this.opp.hp <= 0) this._killOpponentVisual();
    return { killed: this.opp.hp <= 0, headshot, damage: dealt };
  }

  /* ============================ 服务器 → 我被击中 ============================ */

  _onIncomingHit(d) {
    if (!d || !this.enabled) return;
    if (d.targetId === this.myId && d.attackerId !== this.myId) {
      // v2.1.3 防鞭尸：自己已阵亡时忽略伤害（尸体免伤），只回传存活状态
      if (!this.myAlive) { this._sendHp(); return; }
      // 我被打：扣血交给 Game（红屏 / 受击音 / 死亡流程）
      const opp = this.opp;
      this.onPlayerHit?.({
        damage: d.damage,
        headshot: d.headshot,
        point: opp ? { x: opp.pos.x, y: 1.4, z: opp.pos.z } : null,
      });
      this.myHp = d.hp ?? Math.max(0, this.myHp - d.damage);
      this._sendHp();
    }
    if (d.attackerId === this.myId && d.targetId === this.oppId) {
      // 我打中了对手：服务器权威血量校正 + 比分
      const opp = this._ensureOpp();
      opp.hp = d.hp ?? opp.hp;
      if (d.killed) {
        this._killOpponentVisual();
        this.onToast?.(d.headshot ? '爆头击杀！' : '击杀！', 2000);
        this.audio?.kill?.(d.headshot);
      }
      this._applyScore(d.score);
    }
  }

  _applyScore(score) {
    if (!score) return;
    const my = Number(score[this.myId]);
    const oppK = Number(score[this.oppId]);
    if (Number.isFinite(my)) this.kills.my = my;
    if (Number.isFinite(oppK)) this.kills.opp = oppK;
    this.onScore?.({ my: this.kills.my, opp: this.kills.opp });
  }

  _sendHp() {
    try {
      this.socket?.emit('player:hp', { hp: this.myHp, maxHp: MAX_HP, alive: this.myAlive });
    } catch { /* ignore */ }
  }

  /* ============================ 外部注入 ============================ */

  /** Game 每帧注入玩家坐标（脚步/枪声测距用） */
  setPlayerRef(pos, yaw = 0) {
    this._playerPos = pos;
    this._playerYaw = yaw;
  }

  /* ============================ v2.1.4 准备大厅 ============================ */

  /** 广播我的准备状态（服务器支持 player:ready 转发时对手可见） */
  sendReady(ready) {
    try { this.socket?.emit('player:ready', { ready: Boolean(ready) }); } catch { /* ignore */ }
  }

  /* ============================ v2.1.3 聊天 ============================ */

  /** 发送聊天消息（服务器 player:chat 转发）；记录本地回显指纹用于去重 */
  sendChat(text) {
    const t = String(text || '').trim().slice(0, 80);
    if (!t || !this.socket?.connected || !this.enabled) return false;
    this._lastChat = { text: t, t: Date.now() };
    try { this.socket.emit('player:chat', { text: t }); } catch { /* ignore */ }
    return true;
  }

  _onRemoteChat(d) {
    if (!d || !this.enabled) return;
    const text = String(d.text ?? d.msg ?? '').slice(0, 120);
    if (!text) return;
    const mine = d.id === this.myId || d.playerId === this.myId;
    // 服务器把消息回显给发送方时去重（本地已 push 过）
    if (mine && this._lastChat && this._lastChat.text === text && Date.now() - this._lastChat.t < 5000) return;
    const name = mine ? this._name : (d.name || '对手');
    this.onChat?.({ name, text, self: mine });
  }

  /** 开火上报（WeaponSystem onShoot 回调接到这里） */
  onLocalShoot(info = {}) {
    if (!this.enabled || !this.socket?.connected) return;
    this.socket.emit('player:fire', {
      weapon: this._loadout.weapon,
      category: info.category || 'AR',
      suppressed: Boolean(info.suppressed),
      origin: info.origin || null,
      dir: info.dir || null,
      hitPoint: info.hitPoint || null,
    });
  }

  get opponentInfo() {
    return this.opp ? { name: this.opp.name, hp: this.opp.hp, maxHp: this.opp.maxHp, alive: this.opp.alive } : null;
  }
}
