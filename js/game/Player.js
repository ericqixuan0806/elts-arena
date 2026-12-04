/**
 * Player —— 第一人称控制器（Stage 3：行走 / 冲刺 / 跳跃 / 蹲 / 滑铲 / 翻越）
 * ------------------------------------------------------------------
 * 物理：AABB 胶囊近似 + 逐轴分离求解 + 自动上台阶 + coyote time / jump buffer。
 * 姿态状态机：
 *   stand ⇄ crouch                 （C 切换蹲，起身前查头顶净空）
 *   sprint + C → slide             （方向基本锁定、衰减滑行，可跳跃取消）
 *   双击 jump → mantle             （v0.12.40：不再自动爬，双击跳跃主动触发；
 *                                     3 道前向探测，锁输入 0.35s ease-out 上顶）
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { PlayerModelAsset } from './PlayerModel.js';

const P = CONFIG.player;
const T = P.tactical;
const EPS = 0.001;

/** ease-out 三次曲线：翻越/收镜共用，前快后慢的"拉上去"手感 */
const easeOutCubic = (t) => 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 3);

export class Player {
  constructor(camera, world, input) {
    this.camera = camera;
    this.thirdPersonModelAsset = new PlayerModelAsset({ inMatchRender: false });
    this.world = world;
    this.input = input;

    this.position = world.spawn.clone(); // 脚底坐标
    this.velocity = new THREE.Vector3();
    this.yaw = world.spawnYaw || 0;
    this.pitch = 0;

    this.height = P.heightStand;
    this.eyeHeight = P.heightStand - P.eyeOffset;
    this.eyeCur = this.eyeHeight;      // 实际渲染眼高（向 eyeHeight 平滑过渡）

    this.grounded = false;
    this.coyote = 0;
    this.jumpBuffer = 0;
    this.speed = 0;
    this.stance = 'stand';             // 展示用：stand/sprint/crouch/slide/air
    this.pose = 'stand';               // 碰撞体姿态：stand/crouch（slide 复用 crouch 高度）

    // 滑铲
    this.slide = { active: false, t: 0, speed0: 0, dir: new THREE.Vector3() };

    // 翻越（v0.12.40：双击跳跃主动触发）：active 期间锁移动输入，位置由曲线接管
    this.mantle = null;
    this.mantleCd = 0;
    // 双击跳跃检测：记录第一击的时刻与脚底高度，窗口期内再次按下即触发攀爬
    this._jumpTapTime = -Infinity;   // 上次 jump 按下时刻（秒，基于 _clock）
    this._jumpTapY = 0;              // 第一击时的脚底高度：攀爬探测基准（此时玩家尚未升空）
    this._clock = 0;                  // 本局累计时间，仅用于双击窗口计时

    // FOV 扩张（滑铲速度感，由 WeaponSystem 在腰射时叠加进相机）
    this.fovExtra = 0;

    this.sensitivity = 1;
    // v0.12.30：移动端划屏独立灵敏度（设置面板滑条，仅触控设备生效）
    this.touchSensitivity = 1;
    this.touchDevice = false;
    this.invertY = false;
    this.sprintMode = 'hold';       // 'hold' 按住冲刺 | 'toggle' 按一下切换
    this.sprintToggle = false;      // toggle 模式下的冲刺开关

    // 开镜（ADS）由 WeaponSystem 每帧写入：镜内灵敏度更低、移速更慢
    this.adsSensMul = 1;
    this.moveSpeedMul = 1;
    this.adsStrength = 0;    // 开镜插值进度 0~1（拖拽模式降敏用）

    this.bobPhase = 0;
    this.bobY = 0;
    this.bobX = 0;
    this.landDip = 0;
    this.roll = 0;

    // v0.12.30：脚步节拍器 —— 按"走过距离"触发，和帧率无关；蹲走更轻更慢
    this._stepAcc = 0;
    this.onFootstep = null;   // ({ vol, sprint, crouch }) => void

    // 后坐力：视觉回弹部分（真实抬枪直接改 pitch）
    this.recoilPitch = 0;
    this.recoilYaw = 0;

    // 受击镜头反馈（Hit Flinch）：抖动 + 朝来袭方向偏转上抬，独立衰减
    this.flinch = { t: 0, dur: 0.38, yaw: 0, pitch: 0, mag: 0, freq: 34 };
    this.hurtBloom = 0;   // 受击瞬间准星额外扩散（由 Game 读走衰减）

    // 摔落伤害：记录离地瞬间的脚底高度，落地时按落差结算
    this.fallStartY = this.position.y;
    this.wasGrounded = true;
    this.onFallDamage = null;   // (damage, dropMeters) => void

    // Stage 5：玩家血量（与敌人同为 100），受击/死亡抛给上层
    this.maxHp = P.maxHp || 100;
    this.hp = this.maxHp;
    this.alive = true;
    this.onHurt = null;   // ({ damage, point, headshot, hp }) => void
    this.onDeath = null;  // () => void
    // 回血：脱战 delay 秒后开始，按固定速率回满（CODM 式脱战回复）
    const R = CONFIG.regen || { delay: 3.0, rate: 18 };
    this.regen = { delay: R.delay ?? 3.0, rate: R.rate ?? 18, sinceHit: 99, active: false };

    this._wish = new THREE.Vector3();
    this._fwd = new THREE.Vector3();
    this._boundsTmp = { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };

    this.camera.rotation.order = 'YXZ';
    this.reset(world.spawn, world.spawnYaw || 0);
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  reset(position = this.world.spawn, yaw = this.world.spawnYaw || 0) {
    this.position.copy(position);
    this.velocity.set(0, 0, 0);    this.yaw = yaw;
    this.pitch = -0.03;
    this.height = P.heightStand;
    this.eyeHeight = P.heightStand - P.eyeOffset;
    this.eyeCur = this.eyeHeight;
    this.grounded = false;
    this.coyote = 0;
    this.jumpBuffer = 0;
    this.bobPhase = 0;
    this.bobY = 0;
    this.bobX = 0;
    this.landDip = 0;
    this.roll = 0;
    this.recoilPitch = 0;
    this.recoilYaw = 0;
    this.flinch.t = 0;
    this.flinch.yaw = 0;
    this.flinch.pitch = 0;
    this.flinch.mag = 0;
    this.hurtBloom = 0;
    this.fallStartY = this.position.y;
    this.wasGrounded = true;
    this.speed = 0;
    this.stance = 'stand';
    this.pose = 'stand';
    this.sprintToggle = false;
    this.slide.active = false;
    this.slide.t = 0;
    this.mantle = null;
    this.mantleCd = 0;
    this._jumpTapTime = -Infinity;
    this._jumpTapY = 0;
    this._clock = 0;
    this.fovExtra = 0;
    this.adsSensMul = 1;
    this.moveSpeedMul = 1;
    this.adsStrength = 0;
    this.hp = this.maxHp;
    this.alive = true;
    this.regen.sinceHit = 99;
    this.regen.active = false;
    this._stepAcc = 0;
    // v0.12.30：出生点若与实体碰撞体重叠（台地 / 掩体 / 旧地图兜底出生位），
    // 直接把胶囊挤出实体，避免"重生后原地卡死、只能看不能动"。
    this._resolveSpawnOverlap();
    this._applyCamera(0.016);
  }

  /**
   * 出生点脱困：先向上抬（最多 1.8m），再以出生点为中心螺旋找空位。
   * 全部失败时抬高 2m 交给重力落地 —— 宁可多下落半秒，也绝不能锁死。
   */
  _resolveSpawnOverlap() {
    if (!this._overlaps().length) return;
    const x0 = this.position.x;
    const z0 = this.position.z;
    const y0 = this.position.y;

    for (let dy = 0.05; dy <= 1.8; dy += 0.05) {
      this.position.y = y0 + dy;
      if (!this._overlaps().length) return;
    }
    this.position.y = y0;

    const R = P.radius * 2 + 0.15;
    for (let ring = 1; ring <= 4; ring++) {
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        this.position.x = x0 + Math.cos(a) * R * ring;
        this.position.z = z0 + Math.sin(a) * R * ring;
        if (!this._overlaps().length) return;
      }
    }
    this.position.x = x0;
    this.position.z = z0;
    this.position.y = y0 + 2;
  }

  /** 受伤：扣血并抛回调；返回是否致死。无敌/死亡时不重复触发 */
  takeDamage(amount, info = {}) {
    if (!this.alive || !Number.isFinite(amount) || amount <= 0) return false;
    this.hp = Math.max(0, this.hp - amount);
    this.regen.sinceHit = 0;   // 受击重置回血计时
    this.regen.active = false;
    // Hit Flinch：子弹命中 → 相机抖动 + 朝来袭方向偏转上抬 + 准星扩散
    if (!info.noFlinch) this._triggerFlinch(info);
    this.onHurt?.({ damage: amount, ...info, hp: this.hp });
    if (this.hp <= 0) {
      this.alive = false;
      this.onDeath?.();
      return true;
    }
    return false;
  }

  /**
   * 受击镜头反馈：根据子弹命中点相对玩家朝向，算出来袭左右，
   * 设置抖动/偏转/上抬强度（随后在 _applyCamera 逐帧叠加并衰减）。
   */
  _triggerFlinch(info = {}) {
    const F = CONFIG.hitFeedback?.flinch || {};
    const fl = this.flinch;
    const dur = F.duration ?? 0.38;
    const mag = (F.shakeAmp ?? 0.055) * (info.headshot ? (F.headshotMul ?? 1.55) : 1)
      * Math.min(1.6, 0.7 + (info.damage || 20) / 60);
    fl.t = dur;
    fl.dur = dur;
    fl.freq = F.shakeFreq ?? 34;
    fl.mag = mag;

    // 来袭方向：命中点 - 玩家位置（水平投影），投到玩家 right 轴上 → 正=右侧
    let side = 0;
    if (info.point) {
      const dx = info.point.x - this.position.x;
      const dz = info.point.z - this.position.z;
      const rightX = Math.cos(this.yaw);
      const rightZ = -Math.sin(this.yaw);
      const len = Math.hypot(dx, dz) || 1;
      side = Math.max(-1, Math.min(1, (dx * rightX + dz * rightZ) / len));
    } else if (Number.isFinite(info.side)) {
      side = Math.max(-1, Math.min(1, info.side));
    }
    // 右侧来袭 → 头往右偏（yaw 减小，视角右转取决于坐标系；正 yaw 向左）
    fl.yaw = -side * (F.yawKick ?? 0.16);
    fl.pitch = (F.pitchKick ?? 0.13) * (info.headshot ? 1.25 : 1); // 受击上抬
    this.hurtBloom = F.crosshairBloom ?? 22;
  }

  /** 摔落结算：脚底落差超过安全高度 → 抛伤害回调（不触发枪击 flinch） */
  _applyFallDamage(drop) {
    const FD = CONFIG.fallDamage || {};
    if (drop <= (FD.safeHeight ?? 3.2)) return;
    const raw = (drop - (FD.safeHeight ?? 3.2)) * (FD.perMeter ?? 16);
    const dmg = Math.max(1, Math.round(Math.min(raw, this.maxHp * (FD.maxHpFactor ?? 1.5))));
    this.onFallDamage?.(dmg, drop);
  }

  setSensitivity(v) {
    this.sensitivity = Math.max(0.05, Number(v) || 1);
  }

  /** v0.12.30：触控划屏灵敏度（0.4~2.0），与鼠标灵敏度叠乘，互不干扰 */
  setTouchSensitivity(v) {
    this.touchSensitivity = Math.max(0.2, Math.min(3, Number(v) || 1));
  }

  /** 触控设备标记：只有移动端才吃 touchSensitivity，PC 数值不受影响 */
  setTouchDevice(on) {
    this.touchDevice = Boolean(on);
  }

  setInvertY(v) {
    this.invertY = Boolean(v);
  }

  /** 冲刺触发方式：'hold' 按住 Shift | 'toggle' 按一下切换 */
  setSprintMode(mode) {
    this.sprintMode = mode === 'toggle' ? 'toggle' : 'hold';
    this.sprintToggle = false;
  }

  /**
   * 后坐力。pitch 为正 = 抬头。
   * permanentRatio 部分直接写进 pitch（需要玩家自己压枪），
   * 其余进入 recoilPitch 做视觉回弹，准星不会永久飘走。
   */
  addRecoil(pitch, yaw, permanentRatio = 0.38) {
    if (!Number.isFinite(pitch) || !Number.isFinite(yaw)) return;
    const perm = Math.max(0, Math.min(1, permanentRatio));
    const limit = Math.PI / 2 - 0.02;

    this.pitch = Math.max(-limit, Math.min(limit, this.pitch + pitch * perm));
    this.recoilPitch += pitch * (1 - perm);
    this.recoilYaw += yaw * (1 - perm);
  }

  /* -------------------------------- 主循环 ------------------------------- */

  update(dt) {
    this._clock += dt;
    this._handleLook();
    this.mantleCd = Math.max(0, this.mantleCd - dt);

    // 阵亡等待重生（TDM）：只保留视角与相机，冻结移动/物理/回血
    if (!this.alive) {
      this.speed = 0;
      this.velocity.set(0, 0, 0);
      this.regen.active = false;
      if (this.flinch.t > 0) this.flinch.t = Math.max(0, this.flinch.t - dt);
      this._applyCamera(dt);
      return;
    }

    // 回血：脱战 delay 秒后按 rate/s 回复，回满后停止
    if (this.alive && this.hp < this.maxHp) {
      this.regen.sinceHit += dt;
      const wasActive = this.regen.active;
      this.regen.active = this.regen.sinceHit >= this.regen.delay;
      if (this.regen.active) {
        this.hp = Math.min(this.maxHp, this.hp + this.regen.rate * dt);
        this.onRegen?.(this.regen.active, this.hp / this.maxHp);
      } else if (wasActive) {
        this.onRegen?.(false, this.hp / this.maxHp);
      }
    } else if (this.regen.active) {
      this.regen.active = false;
      this.onRegen?.(false, 1);
    }

    // 0) 翻越中：位置由曲线接管，跳过常规物理（视角仍可用）
    if (this.mantle) {
      this._updateMantle(dt);
      this._updateCameraExtras(dt);
      this._applyCamera(dt);
      return;
    }

    // 1) 地面检测（放在最前面，供跳跃/加速使用）
    const groundedStart = this._checkGround();
    if (groundedStart) {
      this.grounded = true;
      this.coyote = P.coyoteTime;
    } else {
      this.grounded = false;
      this.coyote = Math.max(0, this.coyote - dt);
    }

    // 摔落高度追踪：从"上一帧着地 → 本帧离地"的瞬间记录脚底高度；
    // 重新落地时（见 _moveVertical）用 fallStartY - position.y 结算落差。
    if (this.grounded) this.fallStartY = this.position.y;
    this.wasGrounded = this.grounded;

    // 2) 姿态输入（切换蹲/触发滑铲）
    this._handleStanceInput();

    // 3) 水平速度
    this._wish.copy(this._wishDirection());
    const moving = this._wish.lengthSq() > 0.0001;

    // 冲刺触发：按住 / 切换两种模式
    let sprinting;
    if (this.sprintMode === 'toggle') {
      if (this.input.wasPressed('sprint')) this.sprintToggle = !this.sprintToggle;
      if (this.sprintToggle && !moving) this.sprintToggle = false;  // 停下来自动退出冲刺
      sprinting = this.sprintToggle;
    } else {
      sprinting = this.input.isDown('sprint');
    }
    const sliding = this.slide.active;

    // 移速上限 = 基础速度 × 姿态倍率 × ADS 倍率
    const poseMul = this.pose === 'crouch' ? T.speedCrouchMul : 1;
    const maxSpeed = (sprinting ? P.sprintSpeed : P.walkSpeed) * poseMul * (this.moveSpeedMul || 1);

    // 滑铲期：方向可以小幅修正，但不能凭输入加速（速度只减不增）。
    // cap 锁定在起步速度上：用实时 speed 当 cap 会把提速瞬间拖回走跑上限。
    const rate = sliding
      ? T.slideSteerRate
      : this.grounded ? (moving ? P.groundAccel : P.groundFriction) : P.airAccel;
    const cap = sliding ? Math.max(this.slide.speed0, maxSpeed) : maxSpeed;
    const targetX = this._wish.x * cap;
    const targetZ = this._wish.z * cap;
    const k = 1 - Math.exp(-rate * dt);
    this.velocity.x += (targetX - this.velocity.x) * k;
    this.velocity.z += (targetZ - this.velocity.z) * k;

    // 滑铲摩擦（额外指数衰减，制造"先快后慢"的滑行感）
    if (sliding) {
      const f = Math.exp(-T.slideFriction * dt);
      this.velocity.x *= f;
      this.velocity.z *= f;
    }

    // 4) 跳跃：输入缓冲 + coyote time（滑铲中跳跃 = 取消滑铲起跳）
    //    v0.12.40：攀爬不再自动触发，改为「双击跳跃」。
    //    单击 = 正常起跳；窗口期内第二次按 jump = 攀爬请求，且不再当普通跳跃消费。
    let mantleRequested = false;
    if (this.input.wasPressed('jump')) {
      const gap = this._clock - this._jumpTapTime;
      if (gap <= T.mantleDoubleTapWindow) {
        // 双击：取消这次普通跳跃的缓冲，转为攀爬请求
        mantleRequested = true;
        this.jumpBuffer = 0;
        this._jumpTapTime = -Infinity;   // 消费掉，避免三连击反复触发
      } else {
        this.jumpBuffer = P.jumpBuffer;
        this._jumpTapTime = this._clock; // 记下第一击时刻，等待可能的第二击
        this._jumpTapY = this.position.y; // 记下第一击脚底高度，供攀爬探测用（避免升空后射线打空）
      }
    } else {
      this.jumpBuffer = Math.max(0, this.jumpBuffer - dt);
      // 窗口超时：把旧的第一击清掉，防止间隔很久后一次单击被误判成双击
      if (this._clock - this._jumpTapTime > T.mantleDoubleTapWindow) this._jumpTapTime = -Infinity;
    }

    if (this.jumpBuffer > 0 && this.coyote > 0) {
      if (sliding) this._endSlide();
      // 蹲下 / 滑铲中跳起 → 直接起身为站立姿态（头顶净空不足时保持蹲高起跳），
      // 落地后不再回到蹲姿，想蹲需要重新按 C
      if (this.pose === 'crouch') this._trySetPose('stand');
      this.velocity.y = P.jumpSpeed;
      this.jumpBuffer = 0;
      this.coyote = 0;
      this.grounded = false;
    }

    // 5) 滑铲推进（超时 / 减速到位 / 离地 → 收）
    if (sliding) this._updateSlide(dt);

    // 6) 重力
    if (!this.grounded) {
      this.velocity.y = Math.max(this.velocity.y - P.gravity * dt, P.terminalVelocity);
    }

    // 7) 位移（先水平后垂直，逐轴分离 → 可以贴墙滑动）
    this._moveHorizontal('x', this.velocity.x * dt);
    this._moveHorizontal('z', this.velocity.z * dt);
    this._moveVertical(this.velocity.y * dt);

    // 8) 翻越探测（v2.0.0 优化：按住/轻点跳跃靠近 0.45~1.45m 矮墙/窗台/箱沿即可顺畅自动攀爬，双击跳同样兼容）
    const holdingJumpNearLedge = this.input.isDown('jump') && (!this.grounded || this.speed > 0.35);
    if (mantleRequested || holdingJumpNearLedge) {
      this._tryMantle(true, mantleRequested ? this._jumpTapY : this.position.y);
    }

    // 9) 状态输出（HUD 展示优先级：滑铲 > 腾空 > 蹲 > 冲刺 > 站立）
    this.speed = Math.hypot(this.velocity.x, this.velocity.z);
    // v0.12.30：脚步节拍 —— 按位移距离累计，走 1.05m / 冲刺 1.45m 响一次；
    // 蹲走步子小、音量低，给"听声辨位"留出信息差。
    if (this.grounded && this.speed > 0.6) {
      const sprintStep = sprinting && this.speed > 6.2;
      const crouchStep = this.pose === 'crouch';
      const stepLen = crouchStep ? 1.25 : sprintStep ? 1.45 : 1.05;
      this._stepAcc += this.speed * dt;
      if (this._stepAcc >= stepLen) {
        this._stepAcc = 0;
        this.onFootstep?.({
          vol: crouchStep ? 0.45 : sprintStep ? 1 : 0.72,
          sprint: sprintStep,
          crouch: crouchStep,
        });
      }
    } else if (this.speed < 0.35) {
      this._stepAcc = 0;
    }
    if (this.slide.active) this.stance = 'slide';
    else if (!this.grounded) this.stance = 'air';
    else if (this.pose === 'crouch') this.stance = 'crouch';
    else if (sprinting && this.speed > 6.0) this.stance = 'sprint';
    else this.stance = 'stand';

    // 10) 后坐回弹（停火后视线自己回来）
    this.recoilPitch = THREE.MathUtils.damp(this.recoilPitch, 0, 11, dt);
    this.recoilYaw = THREE.MathUtils.damp(this.recoilYaw, 0, 11, dt);

    // 10b) 受击 flinch 衰减 + 准星扩散衰减
    if (this.flinch.t > 0) this.flinch.t = Math.max(0, this.flinch.t - dt);
    const bloomDecay = CONFIG.hitFeedback?.flinch?.bloomDecay ?? 3.2;
    this.hurtBloom = THREE.MathUtils.damp(this.hurtBloom, 0, bloomDecay, dt);

    // 11) 掉出世界的兜底
    if (this.position.y < -25) this.reset();

    this._updateCameraExtras(dt);
    this._applyCamera(dt);
  }

  /* ----------------------------- 姿态切换 ----------------------------- */

  _handleStanceInput() {
    // 滑铲优先：Shift+C 组合键会同时点亮 slide 和 crouch，这里只处理一种
    if (this.input.wasPressed('slide') && !this.slide.active
      && this.grounded && this.speed >= T.slideMinSpeed) {
      this._startSlide();
      return;
    }

    if (this.input.wasPressed('crouch')) {
      // 冲刺中按下蹲键 = 滑铲（COD 手游逻辑）。
      // 「切换冲刺」模式下 Shift 不处于按住状态，slide 组合键够不到，
      // 所以只要处于冲刺态（按住或切换开关）且速度够快，C 键直接触发滑铲。
      const sprinting = this.sprintMode === 'toggle' ? this.sprintToggle : this.input.isDown('sprint');
      if (sprinting && !this.slide.active && this.grounded && this.speed >= T.slideMinSpeed) {
        this._startSlide();
        return;
      }
      if (this.pose === 'crouch') this._trySetPose('stand');
      else this._trySetPose('crouch');
    }
  }

  /**
   * 切换碰撞体姿态。起身（目标更高）先查头顶净空，顶到东西就保持原地不动，
   * 玩家不会因此卡进天花板。
   */
  _trySetPose(next) {
    const h = next === 'crouch' ? T.heightCrouch : P.heightStand;

    if (h > this.height && this._overlapsAt(this.position.x, this.position.y, this.position.z, h).length) {
      return; // 头顶有东西，起不来
    }

    // 高度立刻生效（碰撞体），眼高在 _applyCamera 里平滑追
    this.height = h;
    this.pose = next;
    this.eyeHeight = h - P.eyeOffset;
  }

  /* ------------------------------- 滑铲 -------------------------------- */

  _startSlide() {
    const sp = Math.max(this.speed, 0.01);
    const boosted = Math.min(sp * T.slideBoost, T.slideMaxSpeed);
    this.slide.dir.set(this.velocity.x / sp, 0, this.velocity.z / sp).normalize();

    // 沿当前运动方向补偿性提速，进入滑铲的瞬间有"蹬出去"的感觉
    this.velocity.x = this.slide.dir.x * boosted;
    this.velocity.z = this.slide.dir.z * boosted;

    // 滑铲用蹲姿碰撞体（不改变 pose 语义：滑铲结束后仍是蹲）
    this._trySetPose('crouch');
    this.slide.active = true;
    this.slide.t = 0;
    this.slide.speed0 = boosted;
    this.onSlideStart?.();
  }

  _updateSlide(dt) {
    this.slide.t += dt;
    const sp = this.speed;

    const expired = this.slide.t >= T.slideDuration;
    const tooSlow = sp <= T.slideEndSpeed;
    const airborne = !this.grounded && this.velocity.y > 1.2; // 滑下台阶短暂离地不算

    if (expired || tooSlow || airborne) this._endSlide();
  }

  _endSlide() {
    if (!this.slide.active) return;
    this.slide.active = false;
    // 滑铲收尾立刻起身回站立（净空检查兜底：桌底滑铲会自动保持蹲姿）。
    // 「切换冲刺」下 sprintToggle 还开着的话，速度会自然拉回冲刺；
    // 「按住冲刺」下 Shift 还按着同理 —— 都不会卡在蹲姿。
    this._trySetPose('stand');
  }

  /* ------------------------- 翻越（双击跳跃触发） ---------------------- */

  /**
   * 从身体 3 个高度向前打射线：
   * 打到顶面在 [mantleMinHeight, mantleMaxHeight] 的矮沿、且顶上和落点净空，
   * 就锁输入 0.35s，用 ease-out 曲线把人拉到「沿顶 + 前方 0.55m」。
   *
   * v0.12.40 起只由「双击跳跃」主动触发（manual=true）：
   *   - 不再要求已在空中 / 上升速度限制 —— 站着双击也能翻，够得着就翻；
   *   - 仍保留 mantleMinSpeed：原地站桩双击不翻（贴墙乱按不触发），要先朝箱子跑起来。
   */
  _tryMantle(manual = false, baseY = null) {
    if (this.mantle || this.mantleCd > 0) return;
    if (manual) {
      // 主动攀爬：允许接地/起跳任意阶段双击触发；速度门槛保留但放宽到一半，
      // 让玩家贴近矮沿轻推就能翻，而不是必须冲刺。
      if (this.speed < T.mantleMinSpeed * 0.5) return;
    } else {
      // 兼容旧的自动调用（理论上 v0.12.40 起不会再走到）：沿用原速度/上升门槛
      if (this.velocity.y > 3.4) return;
      if (this.speed < T.mantleMinSpeed) return;
    }

    // 探测基准：双击的第一击已让玩家起跳，此时用当前升高后的脚底打射线会从
    // 矮沿上方掠过而打空。改用第一击记录的脚底高度（baseY）作探测基准，
    // 保证判定的是「相对起跳点」的矮沿高度，和站地面时一致。
    const probeY = baseY == null ? this.position.y : baseY;
    const fx = -Math.sin(this.yaw);
    const fz = -Math.cos(this.yaw);
    const o = { x: this.position.x, y: 0, z: this.position.z };

    for (const h of T.mantleProbeHeights) {
      o.y = probeY + h;
      const hit = this.world.raycast(o, { x: fx, y: 0, z: fz }, T.mantleProbeDist);
      if (!hit) continue;

      const top = hit.collider.max.y;
      const rise = top - probeY;
      if (rise < T.mantleMinHeight || rise > T.mantleMaxHeight) continue;

      // 落点：沿顶 + 前方 0.55m（中心越过沿口 0.55m，落上去稳稳站住）
      const tx = this.position.x + fx * (hit.distance + T.mantleForward);
      const tz = this.position.z + fz * (hit.distance + T.mantleForward);
      const ty = top + 0.02;

      // 净空检查：直上到沿顶、以及最终落点，都要站得下当前姿态
      if (this._overlapsAt(this.position.x, ty, this.position.z, this.height).length) continue;
      if (this._overlapsAt(tx, ty, tz, this.height).length) continue;

      this.mantle = {
        t: 0,
        dur: T.mantleDuration,
        from: { x: this.position.x, y: this.position.y, z: this.position.z },
        to: { x: tx, y: ty, z: tz },
      };
      this.velocity.set(0, 0, 0);
      this.jumpBuffer = 0;
      this.onMantleStart?.();
      return;
    }
  }

  _updateMantle(dt) {
    const m = this.mantle;
    m.t += dt;
    const kk = easeOutCubic(m.t / m.dur);

    this.position.x = m.from.x + (m.to.x - m.from.x) * kk;
    this.position.y = m.from.y + (m.to.y - m.from.y) * kk;
    this.position.z = m.from.z + (m.to.z - m.from.z) * kk;

    this.stance = 'air';
    this.speed = 0;

    if (m.t >= m.dur) {
      this.mantle = null;
      this.mantleCd = T.mantleCooldown;
      this.grounded = true;
      this.coyote = P.coyoteTime;
      this.velocity.set(0, 0, 0);
      this.landDip -= 0.06; // 上顶后的轻微下压回弹
      this.onMantleEnd?.();
    }
  }

  /* -------------------------------- 视角 -------------------------------- */

  _handleLook() {
    const { x, y } = this.input.consumeMouseDelta();
    if (!x && !y) return;

    // 灵敏度链：基础值 × 滑条系数 × 模式校准（拖拽 1:1 像素偏慢）× 开镜收束
    let modeMul = this.input.viewMode === 'drag' ? (P.dragSensMul || 1) : 1;
    // 拖拽模式下开镜自动再降敏：满开镜时额外 ×0.5，平板微调瞄准不飘
    if (this.input.viewMode === 'drag') modeMul *= 1 - 0.5 * (this.adsStrength || 0);
    // v0.12.30：触控设备再叠一层「触控灵敏度」，平板玩家可以单独调到顺手
    const touchMul = this.touchDevice ? (this.touchSensitivity || 1) : 1;
    const sens = P.mouseBaseSensitivity * this.sensitivity * modeMul * touchMul * (this.adsSensMul || 1);

    // 【防抬头到天上】单帧角度变化限幅（兜底）：输入层已丢弃 >200px 的跳变，
    // 这里再限制一帧最多转 0.4rad≈23°，避免残余异常位移把视角瞬间甩到天顶。
    // 正常快速甩枪一帧通常 <20°，不受影响。
    const MAX_STEP = 0.4;
    let dyaw = -x * sens;
    let dpitch = -y * sens * (this.invertY ? -1 : 1);
    dyaw = Math.max(-MAX_STEP, Math.min(MAX_STEP, dyaw));
    dpitch = Math.max(-MAX_STEP, Math.min(MAX_STEP, dpitch));
    this.yaw += dyaw;
    this.pitch += dpitch;

    const limit = Math.PI / 2 - 0.02;
    this.pitch = Math.max(-limit, Math.min(limit, this.pitch));

    // 保持 yaw 在 -π..π，避免长时间旋转精度下降
    if (this.yaw > Math.PI) this.yaw -= Math.PI * 2;
    else if (this.yaw < -Math.PI) this.yaw += Math.PI * 2;
  }

  _wishDirection() {
    const f = (this.input.isDown('forward') ? 1 : 0) - (this.input.isDown('back') ? 1 : 0);
    const s = (this.input.isDown('right') ? 1 : 0) - (this.input.isDown('left') ? 1 : 0);
    if (!f && !s) return new THREE.Vector3(0, 0, 0);

    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    // yaw=0 时 forward=(0,0,-1), right=(1,0,0)
    return new THREE.Vector3(-sin * f + cos * s, 0, -cos * f - sin * s).normalize();
  }

  /** 眼高过渡 / 滑铲 FOV 与侧倾，独立成步：翻越分支也要跑 */
  _updateCameraExtras(dt) {
    const lerp = Math.min(1, dt * T.stanceLerp);
    this.eyeCur += (this.eyeHeight - this.eyeCur) * lerp;

    const targetFov = this.slide.active ? T.slideFovKick : 0;
    this.fovExtra = THREE.MathUtils.damp(this.fovExtra, targetFov, 9, dt);
  }

  _applyCamera(dt) {
    // 头部摆动：速度越快幅度越大，离地则归零；蹲姿幅度减半
    this.bobPhase += dt * this.speed * 2.0;
    const amt = Math.min(this.speed / P.walkSpeed, 1.3)
      * (this.pose === 'stand' && !this.slide.active ? 1 : 0.45);
    const targetBobY = this.grounded ? Math.sin(this.bobPhase * 2) * 0.026 * amt : 0;
    const targetBobX = this.grounded ? Math.cos(this.bobPhase) * 0.018 * amt : 0;
    const bl = Math.min(1, dt * 12);
    this.bobY += (targetBobY - this.bobY) * bl;
    this.bobX += (targetBobX - this.bobX) * bl;

    // 落地下沉回弹
    this.landDip = THREE.MathUtils.damp(this.landDip, 0, 9, dt);

    // 横移轻微倾斜 + 滑铲侧倾
    const strafe = (this.input.isDown('right') ? 1 : 0) - (this.input.isDown('left') ? 1 : 0);
    const targetRoll = -strafe * 0.016 * Math.min(this.speed / P.walkSpeed, 1)
      + (this.slide.active ? T.slideRoll : 0);
    this.roll += (targetRoll - this.roll) * Math.min(1, dt * 8);

    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);

    // 受击抖动（Hit Flinch）：高频衰减震荡 + 朝来袭方向偏转 + 上抬。
    // 抖动强度随 flinch.t 线性衰减到 0，确保满血/脱战后镜头精确归位。
    let shX = 0, shY = 0, shZ = 0, flYaw = 0, flPitch = 0, flRoll = 0;
    const fl = this.flinch;
    if (fl.t > 0) {
      const k = fl.t / fl.dur;                 // 1→0
      const s = k * k;                         // 二次衰减，起手最猛、收得干净
      const now = performance.now() * 0.001;
      const f = fl.freq;
      const amp = fl.mag * s;
      shX = Math.sin(now * f * 1.00) * amp;
      shY = Math.sin(now * f * 1.37 + 1.1) * amp;
      shZ = Math.sin(now * f * 0.83 + 2.3) * amp * 0.6;
      flRoll = Math.sin(now * f * 1.13 + 0.7) * amp * 0.8;
      flYaw = fl.yaw * s + Math.sin(now * f * 1.21) * amp * 0.5;
      flPitch = fl.pitch * s + Math.sin(now * f * 1.47 + 0.4) * amp * 0.4;
    }

    this.camera.position.set(
      this.position.x + cos * this.bobX + shX,
      this.position.y + this.eyeCur + this.bobY + this.landDip + shY,
      this.position.z - sin * this.bobX + shZ
    );
    this.camera.rotation.set(
      this.pitch + this.recoilPitch + flPitch,
      this.yaw + this.recoilYaw + flYaw,
      this.roll + flRoll,
      'YXZ'
    );
  }

  /** 未来武器的枪口位置会用到：当前视线正前方 */
  getEyePosition(target = new THREE.Vector3()) {
    return target.copy(this.camera.position);
  }

  getForward(target = new THREE.Vector3()) {
    return this.camera.getWorldDirection(target);
  }

  /* ------------------------------- 碰撞 ------------------------------- */

  _boundsAt(x, y, z, h = this.height) {
    const b = this._boundsTmp;
    b.min.x = x - P.radius;
    b.min.y = y;
    b.min.z = z - P.radius;
    b.max.x = x + P.radius;
    b.max.y = y + h;
    b.max.z = z + P.radius;
    return b;
  }

  _overlapsAt(x, y, z, h = this.height) {
    const b = this._boundsAt(x, y, z, h);
    const hits = [];
    for (const c of this.world.colliders) {
      if (
        b.min.x < c.max.x - EPS && b.max.x > c.min.x + EPS &&
        b.min.y < c.max.y - EPS && b.max.y > c.min.y + EPS &&
        b.min.z < c.max.z - EPS && b.max.z > c.min.z + EPS
      ) {
        hits.push(c);
      }
    }
    return hits;
  }

  _overlaps() {
    return this._overlapsAt(this.position.x, this.position.y, this.position.z);
  }

  _checkGround() {
    if (this.velocity.y > 0.6) return false;
    const hits = this._overlapsAt(this.position.x, this.position.y - 0.05, this.position.z);
    for (const c of hits) {
      if (Math.abs(c.max.y - this.position.y) <= 0.08) return true;
    }
    return false;
  }

  _moveHorizontal(axis, delta) {
    if (!delta) return;

    this.position[axis] += delta;
    let hits = this._overlaps();
    if (!hits.length) return;

    // 台阶：脚下 0.46 以内的高度差直接抬上去，避免被小台阶卡住
    if (this._tryStepUp(hits)) return;

    const r = P.radius;
    let limit;
    if (delta > 0) {
      limit = Infinity;
      for (const h of hits) limit = Math.min(limit, h.min[axis]);
      this.position[axis] = Math.min(this.position[axis], limit - r - EPS);
    } else {
      limit = -Infinity;
      for (const h of hits) limit = Math.max(limit, h.max[axis]);
      this.position[axis] = Math.max(this.position[axis], limit + r + EPS);
    }
    // 地面上撞墙直接吃掉该轴速度；空中保留一部分，方便跳上箱子时贴边上升
    if (this.grounded) this.velocity[axis] = 0;
    else this.velocity[axis] *= 0.85;

    // 修正后可能还卡在别的盒子里（角落），再收一次
    hits = this._overlaps();
    if (hits.length && this._tryStepUp(hits)) return;
  }

  _tryStepUp(hits) {
    if (!this.grounded) return false;

    let top = -Infinity;
    for (const h of hits) {
      const rise = h.max.y - this.position.y;
      // 脚下那一级台面（高差≈0）直接忽略：连续台阶时脚底 AABB 会同时压住
      // 上一级和当前级，若因此整体放弃，上楼就会卡在第 N 级台阶上。
      if (rise <= 0.002) continue;
      if (rise > P.stepHeight + 0.02) return false;
      top = Math.max(top, h.max.y);
    }
    if (top === -Infinity) return false;

    const y0 = this.position.y;
    this.position.y = top + 0.002;
    if (this._overlaps().length) {
      this.position.y = y0;
      return false;
    }
    // 相机滞后一点，上台阶不会"瞬移抬头"
    this.landDip -= this.position.y - y0;
    return true;
  }

  _moveVertical(delta) {
    this.position.y += delta;

    const hits = this._overlaps();
    if (!hits.length) return;

    if (delta <= 0) {
      let top = -Infinity;
      for (const h of hits) top = Math.max(top, h.max.y);
      const impact = this.velocity.y;
      this.position.y = top;
      this.velocity.y = 0;

      if (!this.grounded) {
        this.grounded = true;
        this.landDip = -Math.min(0.18, Math.max(0, -impact - 4) * 0.016);
        // 摔落伤害：用离地瞬间的脚底高度与落地高度之差结算
        const drop = this.fallStartY - this.position.y;
        if (drop > 0) this._applyFallDamage(drop);
      }
    } else {
      let bottom = Infinity;
      for (const h of hits) bottom = Math.min(bottom, h.min.y);
      this.position.y = bottom - this.height - EPS;
      this.velocity.y = 0;
    }
  }
}
