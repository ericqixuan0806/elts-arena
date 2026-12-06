/**
 * Game —— 组装层
 * ------------------------------------------------------------------
 * 职责：Three.js 渲染器 / 主循环 / 状态机（menu · playing · paused）/ 指针锁定。
 * 不包含：登录逻辑（AuthManager）、状态定义（Store）、输入细节（InputManager）、
 *         HUD 样式（HUD）、以及后续的 WeaponSystem / EnemyManager。
 *
 * 数据流（单向）：
 *   Store ──订阅──▶ Game（相机/玩家）→ HUD / Crosshair（只读展示）
 *   Player/输入 ──写入──▶ Store ──防抖──▶ AuthManager（落盘）
 * 所以 Game 不再自己持有 profile，金币一律读 store.get('player.coins')。
 */
import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { InputManager } from '../core/InputManager.js';
import { PoolGroup } from '../core/Pool.js';
import { AudioManager } from '../core/Audio.js';
import { World } from '../game/World.js';
import { Player } from '../game/Player.js';
import { Effects } from '../game/Effects.js';
import { Enemies, WaveManager } from '../game/Enemies.js';
import { TeamCombat, TDM_CONFIG } from '../game/TeamCombat.js';
import { DuelCombat } from '../game/Duel.js';
import { Targets } from '../game/Targets.js';
import { WeaponSystem, WEAPON_DATA, CATEGORY_LABEL } from '../game/Weapons.js';
import { Crosshair, DEFAULT_CROSSHAIR } from '../ui/Crosshair.js';
import { HUD } from '../ui/HUD.js';
import { Minimap } from '../ui/Minimap.js';
import { TouchControls } from '../ui/TouchControls.js';
import { weaponThumbURL } from '../ui/WeaponThumb.js';
import { CinematicRenderer } from './PostProcessing.js';

export class Game {
  constructor({ canvas, store, onPauseChange, onDeath, onTdmEnd }) {
    this.canvas = canvas;
    this.store = store;
    this.onPauseChange = onPauseChange || (() => {});
    this.onDeath = onDeath || (() => {});
    this.onTdmEnd = onTdmEnd || (() => {});
    this.state = 'menu';
    this.elapsed = 0;

    // Stage 8：受击反馈计时（低血心跳 / 濒死耳鸣），开局时重置
    this._heartTimer = 0;
    this._tinnitusTimer = 0;

    // 视角控制模式：settings.viewMode 没存时按设备自动选默认
    //   触屏 / 平板（iPad + 妙控键盘、安卓平板）→ drag（拖拽转视角）
    //   桌面鼠标 → lock（Pointer Lock）
    this.autoViewMode =
      (window.matchMedia?.('(pointer: coarse)').matches ||
        /iPad|iPhone|Android|Mobile/i.test(navigator.userAgent || ''))
        ? 'drag'
        : 'lock';
    this.viewMode = this.autoViewMode;

    this.fps = 0;
    this._fpsAcc = 0;
    this._fpsFrames = 0;

    this.input = new InputManager();
    this.hud = new HUD();
    this.minimap = new Minimap();
    this.crosshair = new Crosshair(document.getElementById('crosshair-canvas'));

    // v0.12：移动端 / 平板触控层（body.touch-mode 时才显示，由 refreshSettings 分流）
    // v0.12.7：传入 game 引用 —— 切枪排直接调用 weapon.switchToSlot
    this.touch = new TouchControls({
      input: this.input,
      store: this.store,
      toast: (msg, ms) => this.hud.toast(msg, ms),
      game: this,
    });
    this.touch.mount(document.getElementById('hud'));

    // v0.12：死亡观战相机（上帝视角）与重新部署
    this.deathCam = null;
    this.deploySlot = 'primary';

    /** 对象池总入口：阶段 2 起把子弹/火花/敌人池注册进来 */
    this.pools = new PoolGroup();

    this._initRenderer();
    this._initScene();
    this._bindStore();

    this.input.attach();
    this._bindEvents();

    this.clock = new THREE.Clock();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  /* ------------------------------ 初始化 ------------------------------ */

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this._dprMax = Math.min(window.devicePixelRatio || 1, CONFIG.performance.maxPixelRatio);
    this._pixelRatio = this._dprMax;
    this.renderer.setPixelRatio(this._pixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // 枪模单独一遍渲染（先清深度），主场景与枪模共享同一套 HDR 后期。
    this.renderer.autoClear = false;
    this.cinematic = new CinematicRenderer(this.renderer);
    this.cinematic.setEnabled(this.store?.get('settings.postFx') !== false);
    this.cinematic.setQuality(this.store?.get('settings.visualQuality') || 'cinematic');
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.05, 320);
    this.camera.rotation.order = 'YXZ';

    this.world = new World(this.scene, 'shipment', this.renderer);
    this.player = new Player(this.camera, this.world, this.input);

    // ---------------- Stage 2：战斗层 ----------------
    this.audio = new AudioManager();
    // v0.12.25：击杀瞬间再核对一次"当前装备的击杀音效"，
    // 避免出现"商城刚买完这局还是旧音"或换装后串味。
    this.audio.skinProvider = () => this.store?.get('loadout.killSound') || 'default';
    // 自动化验证用：仅在 URL 带 ?audit=1 时把音频引擎挂出来（正常游戏不暴露）
    if (typeof location !== 'undefined' && /(?:^|[?&])audit=1/.test(location.search)) {
      window.__gameAudit = { audio: this.audio, store: this.store, game: this };
    }
    this.effects = new Effects(this.scene, this.camera);

    // ---------------- 目标系统：训练场靶子 / 闯关机器人 ----------------
    // 两套系统接口一致（raycast / damage / update / reset），WeaponSystem 射击链路无需改动。
    // 训练场 → dummyTargets（只挨打、会复活）；闯关 → enemies（会动/开火+波次）。
    this.dummyTargets = new Targets(this.scene);
    this.enemies = new Enemies({
      scene: this.scene,
      world: this.world,
      effects: this.effects,
      audio: this.audio,
      onPlayerHit: (info) => this._onPlayerHit(info),
    });
    this.enemies.setEnabled?.(false); // 闯关才启用（Enemies 若有该接口）
    this.dummyTargets.setEnabled(true);
    // 兼容别名：WeaponSystem 内部用 this.targets.raycast/damage，按模式切换指向
    this.targets = this.dummyTargets;
    this.gameMode = 'training';

    this.player.onSlideStart = () => this.audio.slide();
    this.player.onMantleStart = () => this.audio.vault();
    // v0.12.30：脚步——玩家自己的脚步居中；AI 脚步在 Enemies/TeamCombat 里按方位声像
    this.player.onFootstep = (info) => this.audio.footstep?.({ ...info, pan: 0, near: 1 });
    this.player.onHurt = (info) => this._onPlayerHurt(info);
    this.player.onDeath = () => this._onPlayerDeath();
    this.player.onRegen = (active, ratio) => {
      this.hud.setRegen(active);
      this.hud.setHp(this.player.hp, this.player.maxHp);
    };
    // 摔落伤害：走与枪击一致的扣血/红屏/方向反馈链路，但不触发枪击 flinch
    this.player.onFallDamage = (damage, drop) => {
      const died = this.player.takeDamage(damage, { noFlinch: true, fall: true, damage });
      if (CONFIG.fallDamage?.sound) this.audio.hurt?.(Math.min(1, damage / 60), 0);
      this.hud.toast?.(`高处坠落 -${damage}`, 1400);
      void died;
    };

    // 战前准备 / 游戏内背包
    this.prepTimer = 0;          // 闯关开局准备倒计时（秒），>0 时不刷敌人
    this.inventoryOpen = false;
    this.inventoryEl = document.getElementById('loadout-overlay');
    this.inventoryBody = document.getElementById('loadout-body');
    document.getElementById('loadout-close')?.addEventListener('click', () => this.toggleInventory(false));
    // 卡片点击用事件委托：面板每次选枪后整体重渲染，委托不会被重渲染丢掉
    this.inventoryBody?.addEventListener('click', (e) => this._onInventoryClick(e));

    this.weapon = new WeaponSystem({
      camera: this.camera,
      input: this.input,
      player: this.player,
      world: this.world,
      targets: this.enemies,
      effects: this.effects,
      audio: this.audio,
      store: this.store,
      hud: this.hud,
      crosshair: this.crosshair,
      onKill: () => {},
      // v2.1.2 单挑联机：开火弹道转发给对手（Duel 内部节流直发服务器）
      onShoot: (info) => this.duel?.onLocalShoot(info),
    });
    // 切枪回调：同步 HUD 槽位高亮 + 近战/枪械提示切换
    this.weapon.onSwitch = (slot, spec) => {
      this.hud.setActiveSlot(slot);
      this._syncWeaponHint(!!spec?.melee);
    };
    this.weapon.setViewportAspect(this.camera.aspect);
    // 开局按 Store 装备同步武器 + 槽位高亮
    this.weapon.setLoadout(this.store.get('loadout.slots'), this.store.get('loadout.activeSlot') || 'primary');

    // 波次：敌人全灭 → 清空提示 + 加金币 → 下一波
    this.waves = new WaveManager({
      enemies: this.enemies,
      player: this.player,
      hud: this.hud,
      audio: this.audio,
      onPlayerHit: (info) => this.player.takeDamage(info.damage, info),
      onWaveClear: (waveIndex, reward) => {
        this.store.addCoins(reward);
        this.store.set('match.wave', waveIndex + 1);
      },
    });

    // Stage 7：团队死斗（5v5）—— 玩家+4 蓝队 AI vs 5 红队 AI
    this.tdm = new TeamCombat({
      scene: this.scene,
      world: this.world,
      effects: this.effects,
      audio: this.audio,
      onPlayerHit: (info) => this.player.takeDamage(info.damage, info),
      onScore: (blue, red) => this.hud.setTDM(blue, red, this.tdm?.timeLeft ?? TDM_CONFIG.timeLimit),
      onMatchEnd: (winner) => this._onTdmEnd(winner),
      onPlayerRespawn: () => this._respawnTdmPlayer(),
    });
    this.tdm.setEnabled(false);

    // v2.1.2：1v1 单挑 —— 远程真人对战（Render 服务器转发，客户端算伤害）
    this.duel = new DuelCombat({
      scene: this.scene,
      effects: this.effects,
      audio: this.audio,
      serverUrl: CONFIG.duel?.serverUrl,
      onPlayerHit: (info) => this.player.takeDamage(info.damage, info),
      onScore: ({ my, opp }) => {
        if (this.gameMode === 'duel') this.hud.setTDM(my, opp, 0);
        this._duelCheckWin();
      },
      onMatchReady: ({ room }) => this.onDuelMatchReady?.({ room }),
      onOpponentLeft: () => this.onDuelOpponentLeft?.(),
      onRespawnRequest: () => this._duelDeploy(this.deploySlot, true),
      onToast: (msg, ms) => this.hud.toast(msg, ms),
      onChat: (d) => this.onDuelChat?.(d),   // v2.1.3 聊天转发
      onOpponentJoined: (info) => this.onDuelOpponentJoined?.(info),   // v2.1.4 准备大厅
      onOpponentReady: (ready) => this.onDuelOpponentReady?.(ready),   // v2.1.4 准备大厅
    });

    // 菜单里的相机从场地外慢慢环绕，让登录页背后是活的
    this.camera.position.set(34, 17, 34);
    this.camera.lookAt(0, 3, 0);
  }

  /** Store → 视图：只在这里把状态变化接到 DOM / 相机上 */
  _bindStore() {
    this._unsubs = [
      this.store.watch('player.coins', (v) => this.hud.setCoins(v ?? 0)),
      this.store.watch('settings', () => this.refreshSettings()),
      // v0.12：商城皮肤 / 击杀图标 / 击杀音效热更新（大厅购买装备后立即生效）
      this.store.watch('loadout.skin', () => this._applyCosmetics()),
      this.store.watch('loadout.killIcon', (v) => this.hud.setKillIcon(v)),
      this.store.watch('loadout.killSound', () => this._applyCosmetics()),
    ];
  }

  /** 商城装备应用到运行时：击杀图标款式 + 击杀音效配方 + 枪模皮肤重建 */
  _applyCosmetics() {
    this.hud.setKillIcon(this.store.get('loadout.killIcon'));
    // 击杀音效直接打在音频引擎上（武器还没建好时也必须生效）
    this.audio?.setSkin?.(this.store.get('loadout.killSound') || 'default');
    this.weapon?.refreshCosmetics?.();
  }

  _bindEvents() {
    window.addEventListener('resize', () => this._onResize());

    this.canvas.addEventListener('click', () => {
      // 音频解锁由 AudioManager 自己在 window 捕获阶段统一处理，这里不重复调
      // 背包打开时光标必须可用：绝不重新申请指针锁
      if (this.state === 'playing' && !this.inventoryOpen && this.viewMode === 'lock' && !this.input.pointerLocked) this._requestLock();
    });

    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === this.canvas;
      this.input.setPointerLock(locked);
      // 打开背包时会主动释放指针锁，这种"有意释放"不能触发暂停
      // v0.12.7：触屏模式（drag 视角）从不持有指针锁，失锁不等于想暂停
      // v0.12.8：TDM 阵亡观战也会主动退锁 —— 玩家已死（alive=false）同样跳过暂停，
      // 否则死亡俯视刚切过去就被「pointerlock-lost」暂停掉（俯视卡死 + 部署 UI 点不动的根因）
      if (!locked && this.state === 'playing' && !this.inventoryOpen
        && this.viewMode === 'lock' && this.player?.alive) {
        this.pause('pointerlock-lost');
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.state === 'playing') this.pause('hidden');
    });

    // 固定功能键：1/2/3 切枪，B 打开战前背包（准备阶段）
    document.addEventListener('keydown', (e) => {
      if (this.state !== 'playing') return;
      if (e.repeat) return;
      const code = e.code;
      const slotByKey = { Digit1: 'primary', Digit2: 'secondary', Digit3: 'melee' };
      if (slotByKey[code]) {
        e.preventDefault();
        // 背包打开时也允许 1/2/3：直接切枪，面板保持展开（badge 下一帧刷新）
        this.weapon.switchToSlot(slotByKey[code]);
        return;
      }
      if (code === 'KeyB') {
        e.preventDefault();
        this.toggleInventory();
        return;
      }
      if (code === 'Escape' && this.inventoryOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.toggleInventory(false);
      }
    });

    // 记分板（v0.12.5）：长按 Tab 打开、松手关闭（仅 TDM 局内生效）
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'Tab' || e.repeat) return;
      if (this.state === 'playing' && this._isTeamMode()) {
        e.preventDefault();
        this.showScoreboard();
      }
    });
    document.addEventListener('keyup', (e) => {
      if (e.code === 'Tab') this.hideScoreboard();
    });
    window.addEventListener('blur', () => this.hideScoreboard());

    // 浏览器不允许网页拦截 Ctrl+W / Ctrl+T / Ctrl+N，只能在按下时明确告知玩家
    this.input.onBlockedShortcut = (code) => {
      const map = {
        KeyW: 'Ctrl/⌘+W 会直接关闭标签页，网页无法拦截；蹲下请按 C',
        KeyT: 'Ctrl/⌘+T 会打开新标签页，网页无法拦截',
        KeyN: 'Ctrl/⌘+N 会打开新窗口，网页无法拦截',
      };
      this.hud.toast(map[code] || '该组合键被浏览器占用，无法拦截', 4200);
    };
  }

  /* ---------------------- 记分板：长按 Tab（v0.12.5） ---------------------- */

  showScoreboard() {
    const el = document.getElementById('scoreboard');
    if (!el || !this.tdm) return;
    this.tdm.playerName = this.store.get('player.nickname') || '你';
    const rows = this.tdm.scoreboardRows();
    const html = ['blue', 'red'].map((team) => {
      const teamRows = rows.filter((r) => r.team === team);
      const alive = team === 'blue'
        ? (this.player.alive ? 1 : 0) + this.tdm.aliveCount('blue')
        : this.tdm.aliveCount('red');
      const body = teamRows.map((r) => `
        <div class="sb-row${r.isPlayer ? ' me' : ''}${(!r.isPlayer && this._sbAlive(r)) ? '' : (r.isPlayer && this.player.alive ? '' : ' dead')}">
          <span class="sb-name">${r.name}</span>
          <span class="sb-kda"><b>${r.kills}</b><b>${r.deaths}</b><span>${r.assists}</span></span>
        </div>`).join('');
      return `
        <div class="sb-team sb-team-${team}">
          <div class="sb-team-head"><span>${team === 'blue' ? '蓝队' : '红队'}</span><small>存活 ${alive}/${this.tdm.teamSize ?? 5}</small></div>
          <div class="sb-head-labels"><span class="sb-name">.</span><span class="sb-kda"><span>杀</span><span>死</span><span>助</span></span></div>
          ${body}
        </div>`;
    }).join('');
    document.getElementById('sb-cols').innerHTML = html;
    el.classList.remove('hidden');
    el.setAttribute('aria-hidden', 'false');
  }

  _sbAlive(row) {
    const b = this.tdm.bots?.find((x) => x.uid === row.key);
    return b ? b.alive : true;
  }

  hideScoreboard() {
    const el = document.getElementById('scoreboard');
    if (!el || el.classList.contains('hidden')) return;
    el.classList.add('hidden');
    el.setAttribute('aria-hidden', 'true');
  }

  _onResize() {
    const w = window.innerWidth;
    const h = window.innerHeight;    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this._dprMax = Math.min(window.devicePixelRatio || 1, CONFIG.performance.maxPixelRatio);
    this._pixelRatio = Math.min(this._pixelRatio, this._dprMax);
    this.renderer.setPixelRatio(this._pixelRatio);
    this.renderer.setSize(w, h, false);
    this.cinematic?.resize();
    this.crosshair.resize();
    this.weapon?.setViewportAspect(this.camera.aspect);
  }

  /* -------------------------- Stage 5：玩家受击 -------------------------- */

  /** 敌人子弹命中玩家：扣血 + 屏幕红边 + 受击音 */
  _onPlayerHit(info) {
    if (this.state !== 'playing') return;
    this.player.takeDamage(info.damage, info);
  }

  _onPlayerHurt(info) {
    const hp = info.hp ?? this.player.hp;
    const maxHp = this.player.maxHp;
    const HF = CONFIG.hitFeedback || {};

    // 血量越低 → intensity 越大（满血 0，空血 1）
    const intensity = Math.max(0, Math.min(1, 1 - hp / maxHp));

    // 来袭方向 → 左右声像：从命中点相对玩家朝向算出左右偏移（-1 左 / +1 右）
    // 玩家 forward=(-sin(yaw),0,-cos(yaw))，right=(cos(yaw),0,-sin(yaw))
    let pan = 0;
    if (info.point) {
      const dx = info.point.x - this.player.position.x;
      const dz = info.point.z - this.player.position.z;
      const rightX = Math.cos(this.player.yaw);
      const rightZ = -Math.sin(this.player.yaw);
      const side = dx * rightX + dz * rightZ;
      const dist = Math.hypot(dx, dz) || 1;
      pan = Math.max(-1, Math.min(1, (side / dist) * 1.1));
    }

    this.hud.setHp(hp, maxHp);
    this.hud.setBloodVignette(hp, maxHp);
    // 红屏随血量增强，爆头再乘系数
    const flash = ((HF.flashBase ?? 0.5) + (HF.flashGain ?? 0.45) * intensity)
      * (info.headshot ? (HF.headshotFlashMul ?? 1.5) : 1);
    this.hud.flashDamage(flash);
    this.audio.hurt?.(intensity, pan);

    // 受击方向指示器：来袭点相对玩家朝向的水平夹角 → 屏幕角度（0=正前，顺时针）
    if (info.point) {
      const dx = info.point.x - this.player.position.x;
      const dz = info.point.z - this.player.position.z;
      // 玩家 forward=(-sin(yaw),-cos(yaw))：正前方夹角
      const fwdX = -Math.sin(this.player.yaw);
      const fwdZ = -Math.cos(this.player.yaw);
      const rightX = Math.cos(this.player.yaw);
      const rightZ = -Math.sin(this.player.yaw);
      const fwd = dx * fwdX + dz * fwdZ;
      const side = dx * rightX + dz * rightZ;
      // atan2(side, fwd)：正前=0，右侧=+90°，与 CSS 顺时针角度一致
      const angleDeg = Math.atan2(side, fwd) * 180 / Math.PI;
      this.hud.showDamageDirection(angleDeg);
    }

    // 每次挨打重置心跳节奏，让玩家重新"屏息"后再起跳
    this._heartTimer = 0;
  }

  /**
   * 低血心跳：血量越低，心跳越急促越响，营造 CODM 式压迫感。
   * v0.12.35：按用户要求彻底删除「叮叮」耳鸣（tinnitus），只保留沉重心跳。
   * 脱战回血到安全线以上、或玩家死亡后自动停止。
   */
  _updateHurtFeedback(dt) {
    const HF = CONFIG.hitFeedback || {};
    const H = HF.heartbeat || {};
    const p = this.player;
    const ratio = p.maxHp ? p.hp / p.maxHp : 1;

    // 死亡 / 满血安全：停止并归零计时
    if (!p.alive || ratio >= (H.triggerRatio ?? 0.4)) {
      this._heartTimer = 0;
      this._tinnitusTimer = 0;
      return;
    }

    // danger: 0（刚进危险区=triggerRatio）→ 1（濒死/空血）
    const trigger = H.triggerRatio ?? 0.4;
    const danger = Math.max(0, Math.min(1, (trigger - ratio) / (trigger || 1)));

    // 心跳：间隔随 danger 线性缩短，音量随 danger 增大
    const interval = (H.intervalMax ?? 1.05) + ((H.intervalMin ?? 0.52) - (H.intervalMax ?? 1.05)) * danger;
    this._heartTimer -= dt;
    if (this._heartTimer <= 0) {
      this.audio.heartbeat?.(danger);
      this._heartTimer = interval;
    }
    // v0.12.35：不再触发 tinnitus（残血「叮叮」已删除）
    this._tinnitusTimer = 0;
  }

  /** 死亡：暂停输入、显示阵亡面板（由 main.js 订阅 state 弹出重开 UI） */
  _onPlayerDeath() {
    if (this.state !== 'playing') return;
    this.hud.setHp(0, this.player.maxHp);
    this.audio.death?.();
    this.store.set('match.deaths', (this.store.get('match.deaths') || 0) + 1);

    // 团队死斗：同样进入观战（上帝视角 + 部署面板），倒计时归零或点「重新部署」复活
    // v0.12.12：与闯关模式共用 _enterDeathVisuals —— 旧版只启动倒计时就 return，
    // 相机被 player.update 拉回第一人称（卡原地）、部署面板也从未弹出。
    if (this._isTeamMode()) {
      this.tdm.onPlayerDeath();
      this._enterDeathVisuals();
      this.onDeath?.(true);   // 弹出部署面板（左下武器槽 + 右下重新部署）
      this.hud.setRespawn(this.tdm.playerRespawn);
      return;
    }

    // v2.1.2 单挑：同 TDM 观战流程，倒计时由 Duel 内部驱动自动复活
    if (this.gameMode === 'duel') {
      this.duel.onPlayerDeath();
      this._enterDeathVisuals();
      this.onDeath?.(true);
      this.hud.setRespawn(this.duel.respawnT);
      return;
    }

    this.hud.setRespawn(0);
    this.state = 'dead';
    this._enterDeathVisuals();
    this.onDeath?.(true);
    this.hud.toast('你已阵亡 · 点击「重新部署」返回战场', 3200);
  }

  /**
   * v0.12.12 阵亡观战公共入口（闯关 / 团队死斗共用）：
   * 隐藏 HUD 战斗元素 → 解除第一人称锁 → 枪模藏起 → 锁死移动/开火（视角保留环绕）
   * → 进入上帝视角相机。
   */
  _enterDeathVisuals() {
    this.crosshair.setVisible(false);
    this.touch?.setVisible(false);          // 观战期隐藏触控按钮，让位给部署 UI
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.weapon.model.visible = false;      // 藏枪模
    this.input.lockCombat = true;           // 锁死移动/跳跃/开火（视角不受限）
    document.getElementById('slot-bar')?.classList.add('hidden');
    this._enterDeathCam();
  }

  /**
   * v0.12 死亡观战：初始化上帝视角相机状态。
   * 从第一人称平滑升空到阵亡点上空，缓慢环绕；鼠标 / 触摸拖动可调整环绕角度。
   */
  _enterDeathCam() {
    const p = this.player.position;
    this.deathCam = {
      t: 0,
      yaw: this.player.yaw + Math.PI * 0.72,
      pitch: -0.92,
      dist: 17,
      target: { x: p.x, y: p.y, z: p.z },
    };
    // 从当前视角高度起步，避免相机瞬跳
    this.camera.fov = this.weapon?.baseFov || 62;
    this.camera.updateProjectionMatrix();
  }

  /** 死亡 / 阵亡观战相机：平滑升空 + 缓慢环绕，输入可微调角度 */
  _updateDeathCamera(dt) {
    const dc = this.deathCam;
    if (!dc) return;
    dc.t = Math.min(1, dc.t + dt * 0.9);

    // 环绕自动旋转 + 玩家输入微调（死亡期间输入层保持开启）
    dc.yaw += dt * 0.22;
    const d = this.input.consumeMouseDelta();
    if (d.x) dc.yaw += d.x * 0.0028;
    if (d.y) dc.pitch = Math.max(-1.38, Math.min(-0.42, dc.pitch + d.y * 0.0022));

    const t = dc.t * dc.t * (3 - 2 * dc.t);   // smoothstep 升空曲线
    const dist = 6 + (dc.dist - 6) * t;
    const cp = Math.cos(dc.pitch);
    const sp = Math.sin(dc.pitch);
    const gx = dc.target.x + Math.sin(dc.yaw) * dist * cp;
    const gy = dc.target.y + 1.2 - sp * dist;
    const gz = dc.target.z + Math.cos(dc.yaw) * dist * cp;

    const k = 1 - Math.exp(-2.6 * dt);
    this.camera.position.x += (gx - this.camera.position.x) * k;
    this.camera.position.y += (gy - this.camera.position.y) * k;
    this.camera.position.z += (gz - this.camera.position.z) * k;
    this.camera.lookAt(dc.target.x, dc.target.y + 1.1, dc.target.z);
  }

  /**
   * v0.12 重新部署：黑屏淡入淡出一秒，切回第一人称，
   * 出生点满血复活并手持玩家在观战界面选定的武器。
   */
  deploy(slot = this.deploySlot || 'primary') {
    // v0.12.12：团队死斗的重新部署 —— state 仍是 playing，走 TDM 专属分支
    if (this._isTeamMode() && this.state === 'playing' && !this.player.alive) {
      this._tdmDeploy(slot);
      return;
    }
    // v2.1.2：单挑的重新部署
    if (this.gameMode === 'duel' && this.state === 'playing' && !this.player.alive) {
      this._duelDeploy(slot);
      return;
    }
    if (this.state !== 'dead') return;
    this.deploySlot = ['primary', 'secondary', 'melee'].includes(slot) ? slot : 'primary';
    const fade = document.getElementById('fade-layer');
    if (fade) fade.classList.add('on');
    setTimeout(() => {
      this.restart(this.deploySlot);
      // 黑屏再淡出，露出第一人称
      setTimeout(() => { if (fade) fade.classList.remove('on'); }, 480);
    }, 520);
  }

  /** TDM 重新部署：黑屏过渡 → 立即满血复活（手持观战面板选定的武器槽） */
  _tdmDeploy(slot) {
    if (this.player.alive || this.state !== 'playing') return;
    this.deploySlot = ['primary', 'secondary', 'melee'].includes(slot) ? slot : 'primary';
    const fade = document.getElementById('fade-layer');
    if (fade) fade.classList.add('on');
    setTimeout(() => {
      if (this.tdm) this.tdm.playerRespawn = 0;   // 清掉倒计时，避免复活后再触发一次
      this._respawnTdmPlayer();
      setTimeout(() => { if (fade) fade.classList.remove('on'); }, 480);
    }, 520);
  }

  /** TDM 玩家重生：满血满弹回到蓝队出生点 */
  _respawnTdmPlayer() {
    if (this.state !== 'playing') return;
    // 出生点优先用死斗的蓝队出生位（会挑离敌兵最远的那个），没有就退回通用出生点
    const sp = this.tdm?.playerSpawn?.();
    const pos = sp ? new THREE.Vector3(sp.x, sp.y, sp.z) : this.world.spawn;
    this.player.reset(pos, sp?.yaw ?? (this.world.spawnYaw || 0));
    this.hud.setHp(this.player.maxHp, this.player.maxHp);
    this.hud.setBloodVignette(this.player.maxHp, this.player.maxHp);
    this.hud.clearDamageDirections();
    this.weapon.reset();
    // v0.12.12：手持观战面板选定的出生武器槽
    if (['primary', 'secondary', 'melee'].includes(this.deploySlot)) {
      this.weapon.switchToSlot(this.deploySlot);
    }
    this.weapon.model.visible = true;   // 死亡时藏了枪模，复活恢复
    this.deathCam = null;               // 退出上帝视角，回到第一人称
    this.input.lockCombat = false;      // 解除阵亡期的战斗锁
    this.onDeath?.(false);              // 收起部署面板
    document.getElementById('slot-bar')?.classList.remove('hidden');   // 恢复切枪 UI
    this.crosshair.setVisible(true);
    this.touch?.setVisible(this.deviceMode === 'touch');   // 恢复触控层
    this.hud.setActiveSlot(this.weapon.activeSlot);
    this.hud.setRespawn(0);
    this.hud.toast('已重生 · 继续战斗', 1400);
    if (this.viewMode === 'lock' && !this.inventoryOpen && !this.input.pointerLocked) this._requestLock();
  }

  /* ===================== v2.1.2：1v1 单挑 ===================== */

  /**
   * 单挑出生点：slot1 用地图默认出生点，slot2 取离它最远的候选点，
   * 保证双方不会同点出生、也不会贴脸开局。
   */
  _duelSpawns() {
    const base = { x: this.world.spawn?.x ?? 0, y: this.world.spawn?.y ?? 0, z: this.world.spawn?.z ?? 0, yaw: this.world.spawnYaw ?? 0 };
    let far = null, farD = -1;
    for (const c of (this.world.spawnCandidates?.() || this.world.spawnCandidates?.(null) || [])) {
      const d = Math.hypot(c.x - base.x, c.z - base.z);
      if (d > farD) { farD = d; far = c; }
    }
    return far
      ? { s1: base, s2: { x: far.x, y: far.y ?? 0, z: far.z, yaw: far.yaw ?? 0 } }
      : { s1: base, s2: { x: base.x, y: base.y, z: -base.z, yaw: base.yaw + Math.PI } };
  }

  /** 单挑重新部署：slot='auto' 表示倒计时自动复活 */
  _duelDeploy(slot = 'primary', auto = false) {
    if (this.gameMode !== 'duel' || this.player.alive || this.state !== 'playing') return;
    const doRespawn = () => {
      if (!this.duel.enabled) return;
      this.duel.respawnT = 0;
      const mine = this.duel.mySlot === 2 ? this._duelSpawns().s2 : this._duelSpawns().s1;
      const pos = new THREE.Vector3(mine.x, mine.y, mine.z);
      this.player.reset(pos, mine.yaw ?? 0);
      this.duel.playerRespawned({ x: pos.x, y: pos.y, z: pos.z }, mine.yaw ?? 0);
      this.hud.setHp(this.player.maxHp, this.player.maxHp);
      this.hud.setBloodVignette(this.player.maxHp, this.player.maxHp);
      this.hud.clearDamageDirections();
      this.weapon.reset();
      if (['primary', 'secondary', 'melee'].includes(slot)) this.weapon.switchToSlot(slot);
      this.weapon.model.visible = true;
      this.deathCam = null;
      this.input.lockCombat = false;
      this.onDeath?.(false);
      document.getElementById('slot-bar')?.classList.remove('hidden');
      this.crosshair.setVisible(true);
      this.touch?.setVisible(this.deviceMode === 'touch');
      this.hud.setActiveSlot(this.weapon.activeSlot);
      this.hud.setRespawn(0);
      if (!auto) this.hud.toast('已重新部署 · 继续单挑', 1400);
      if (this.viewMode === 'lock' && !this.inventoryOpen && !this.input.pointerLocked) this._requestLock();
    };
    if (auto) { doRespawn(); return; }
    const fade = document.getElementById('fade-layer');
    if (fade) fade.classList.add('on');
    setTimeout(() => {
      doRespawn();
      setTimeout(() => { if (fade) fade.classList.remove('on'); }, 480);
    }, 520);
  }

  /**
   * v2.1.3 局内打字：发送一条聊天消息。
   * 单挑模式经服务器 player:chat 转发给对手；PvE/训练场无接收方，仅本地记录。
   */
  sendChat(text) {
    const t = String(text || '').trim().slice(0, 80);
    if (!t) return false;
    if (this.gameMode === 'duel' && this.duel?.enabled) {
      return this.duel.sendChat(t);
    }
    return false;   // 无联机接收方：调用方自行本地回显
  }

  /** 单挑胜利判定：先到 DUEL_KILL_TARGET 分者胜 */
  _duelCheckWin() {
    if (this.gameMode !== 'duel' || this.duel.matchEnded) return;
    const target = CONFIG.duel?.killTarget ?? 10;
    if (this.duel.kills.my >= target || this.duel.kills.opp >= target) {
      this.duel.matchEnded = true;
      const win = this.duel.kills.my >= target;
      this.hud.toast(win ? `单挑胜利 ${this.duel.kills.my} : ${this.duel.kills.opp}` : `单挑落败 ${this.duel.kills.my} : ${this.duel.kills.opp}`, 4000);
      this.audio?.matchEnd?.();
      this.onDuelEnd?.(win, { my: this.duel.kills.my, opp: this.duel.kills.opp });
    }
  }

  /** TDM 比赛结束：暂停输入，弹提示，由 main.js 订阅显示结算 */
  _onTdmEnd(winner) {
    if (this.state !== 'playing') return;
    this.state = 'tdm-end';
    this.hud.setRespawn(0);
    this.input.setEnabled(false);
    this.crosshair.setVisible(false);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.onTdmEnd?.(winner, { ...this.tdm.score });
  }

  /**
   * 死亡后重开：玩家满血 + 当前模式的目标系统全部重置。
   * v0.12：可带出生武器槽位（观战界面左下角选的主/副/近战）。
   */
  restart(deploySlot = null) {
    if (this.state !== 'dead') return;
    this.waves.stop();
    this.deathCam = null;
    // v0.12.30 关键修复：闯关重生后必须解除阵亡期的战斗锁。
    // 旧版只有 TDM 的 _respawnTdmPlayer 会清 lockCombat，闯关 restart() 后
    // lockCombat 仍为 true → 人站在出生点完全动不了，看起来像"卡在模型里"。
    this.input.lockCombat = false;
    this.player.reset(this.world.spawn, this.world.spawnYaw || 0);
    this.hud.setHp(this.player.maxHp, this.player.maxHp);
    this.hud.setBloodVignette(this.player.maxHp, this.player.maxHp);
    this.hud.clearDamageDirections();
    this.hud.setVisible(true);
    this.weapon.reset();
    if (deploySlot && ['primary', 'secondary', 'melee'].includes(deploySlot)) {
      this.weapon.switchToSlot(deploySlot);
    }
    this.dummyTargets.reset();
    this.enemies.reset();
    this.hud.setActiveSlot(this.weapon.activeSlot);
    this.crosshair.setVisible(true);
    this.input.setEnabled(true);
    this.touch?.setVisible(this.deviceMode === 'touch');   // v0.12：复活后恢复触控层
    this.state = 'playing';
    this.store.set('session.paused', false);
    if (this.gameMode === 'campaign') {
      this.prepTimer = CONFIG.wave.prepTime ?? 10;
      this._updatePrepUI();
      this.hud.setWave(1, CONFIG.wave.counts[0]);
    } else {
      this.prepTimer = 0;
      this.hud.hideWave();
    }
    this.onDeath?.(false);
    if (this.viewMode === 'lock') this._requestLock();
  }

  /* ------------------------------ 状态机 ------------------------------ */

  /** 游戏内背包：准备阶段按 B 打开，选武器立即装备；不影响战斗输入之外的逻辑 */
  toggleInventory(force) {
    if (this.state !== 'playing') return;
    const open = typeof force === 'boolean' ? force : !this.inventoryOpen;
    this.inventoryOpen = open;
    if (!this.inventoryEl) return;
    this.inventoryEl.classList.toggle('hidden', !open);
    if (open) {
      // 先置标志再退锁：pointerlockchange 回调据此跳过「失锁即暂停」
      this._renderInventory();
      // 取消任何待执行的延迟指针锁，避免它稍后把光标又锁上
      if (this._lockRetry) { clearTimeout(this._lockRetry); this._lockRetry = null; }
      if (document.pointerLockElement === this.canvas) document.exitPointerLock();
      // setEnabled(false) → _updateCursor() 移除 body.cursor-hidden，光标恢复可见可点
      this.input.setEnabled(false);
    } else {
      this.input.setEnabled(true);
      if (this.viewMode === 'lock' && this.prepTimer <= 0) this._requestLock();
    }
  }

  /** 渲染背包里的已解锁武器（按槽位分组，点击即装备到对应槽） */
  _renderInventory() {
    if (!this.inventoryBody) return;
    const slots = this.store.get('loadout.slots') || {};
    const unlocked = this.store.get('loadout.unlocked') || [];
    const groups = [
      ['primary', '主武器', ['AR', 'SMG', 'SR', 'LMG', 'SHOTGUN']],
      ['secondary', '副武器', ['PISTOL']],
      ['melee', '近战', ['MELEE']],
    ];
    let html = '';
    for (const [slot, label, cats] of groups) {
      html += `<div style="grid-column:1/-1;font-size:11px;letter-spacing:.18em;color:var(--muted);margin:6px 0 2px;text-transform:uppercase">${label}</div>`;
      for (const spec of Object.values(WEAPON_DATA)) {
        if (!cats.includes(spec.category)) continue;
        const owned = unlocked.includes(spec.id) || spec.unlockPrice === 0;
        const equipped = slots[slot] === spec.id;
        const cls = equipped ? 'lo-card equipped' : (owned ? 'lo-card' : 'lo-card locked');
        const badge = equipped ? '已装备' : (owned ? '' : `${spec.unlockPrice}币`);
        const param = `${slot}:${spec.id}`;
        // 已拥有的卡片用 <button>：InputManager 的鼠标/触摸 UI 白名单只认 button，
        // div 卡片在手机（触屏拖拽）与拖拽视角下会被当成"开始拖拽转视角"，
        // 手指一动 click 被吞掉 —— 这就是局内背包"点了没反应/无法换枪"的根因
        // v0.12.8：未解锁卡片同样用 button + data-buy —— 局内点卡片直接金币购买，
        // 扣钱 → 解锁 → 装备 → 切枪 → 刷新 UI 一条龙（旧版 locked 卡是死 div，点了没反应）
        const tag = 'button';
        const extra = ' type="button"';
        const attr = owned ? `data-equip="${param}"` : `data-buy="${param}"`;
        html += `<${tag} class="${cls}" ${attr}${extra} style="${owned ? '' : 'opacity:.45'}">
          <span class="lo-cat">${spec.category}</span>
          <img class="lo-thumb" src="${weaponThumbURL(spec)}" alt="">
          <b>${spec.name}</b>
          <small>${CATEGORY_LABEL[spec.category] || spec.category}${equipped ? ' · 当前' : ''}</small>
          <div class="lo-stat">伤 ${spec.damage} · ${spec.rpm}RPM</div>
          ${badge ? `<div class="lo-stat" style="color:${equipped ? 'var(--accent)' : 'var(--warn)'}">${badge}</div>` : ''}
        </${tag}>`;
      }
    }
    this.inventoryBody.innerHTML = html;
  }

  /** 背包卡片点击（事件委托，挂在 loadout-body 上，重渲染不丢监听）
   *  v0.12.8：data-buy 卡片 = 局内金币购枪 —— 扣钱、解锁、装备、切枪、刷新 UI */
  _onInventoryClick(e) {
    const buyCard = e.target.closest('[data-buy]');
    if (buyCard && this.inventoryOpen) {
      const [slot, id] = buyCard.dataset.buy.split(':');
      const spec = WEAPON_DATA[id];
      const price = spec?.unlockPrice ?? Infinity;
      const coins = this.store.get('player.coins') || 0;
      if (coins < price) {
        this.hud.toast(`金币不足：还差 ${price - coins} 币才能解锁 ${spec?.name || '该武器'}`, 2400);
        return;
      }
      this.store.addCoins(-price);
      this.store.set('loadout.unlocked', [...(this.store.get('loadout.unlocked') || []), id]);
      this.store.equipWeapon(slot, id);
      this.weapon.setLoadout(this.store.get('loadout.slots'), slot);
      this.weapon.switchToSlot(slot);
      this.hud.setActiveSlot(slot);
      this._renderInventory();
      this.hud.toast(`已解锁并装备 ${spec?.name || ''}（-${price} 币）`, 2400);
      return;
    }
    const card = e.target.closest('[data-equip]');
    if (!card || !this.inventoryOpen) return;
    const [slot, id] = card.dataset.equip.split(':');
    this.store.equipWeapon(slot, id);
    this.weapon.setLoadout(this.store.get('loadout.slots'), slot);
    this.weapon.switchToSlot(slot);
    this.hud.setActiveSlot(slot);
    this._renderInventory();
  }

  /**
   * 按模式激活目标系统：
   *   training → 假人靶（无机器人、无波次、无受击）
   *   campaign → 机器人 + 波次
   */
  _isTeamMode() {
    return this.gameMode === 'tdm' || this.gameMode === 'hotspot';
  }

  _activateMode(mode) {
    // 严格隔离 5 个模式：training / campaign / tdm / hotspot / duel（1v1 单挑）
    this.gameMode = ['training', 'campaign', 'tdm', 'hotspot', 'duel'].includes(mode) ? mode : 'training';
    const campaign = this.gameMode === 'campaign';
    const hotspot = this.gameMode === 'hotspot';
    const duel = this.gameMode === 'duel';
    const teamMode = this._isTeamMode() || hotspot;

    // 1. 彻底关闭非当前模式系统，杜绝串扰
    this.dummyTargets.setEnabled(!campaign && !teamMode && !duel);
    this.enemies.setEnabled(campaign);
    this.tdm.setHardpointMode(hotspot, this.world?.mapId || 'nuketown');
    this.tdm.setEnabled(teamMode);

    this.targets = duel ? this.duel : (teamMode ? this.tdm : (campaign ? this.enemies : this.dummyTargets));
    this.weapon.targets = this.targets;

    if (duel) {
      this.waves.stop();
      this.hud.hideWave();
      this.hud.hideTDM();
      this.prepTimer = 0;   // 单挑无准备期（双方就绪后直接开打）
    } else if (teamMode) {
      this.waves.stop();
      this.hud.hideWave();
      const hp = hotspot ? this.tdm.getHardpointState() : null;
      this.hud.showTDM(0, 0, hp ? hp.timer : TDM_CONFIG.timeLimit);
      this.hud.setHardpoint?.(hp);
      this.minimap?.setHotspot?.(hp);
      this.prepTimer = TDM_CONFIG.prepTime ?? 5;
    } else {
      this.hud.hideTDM();
      this.hud.setHardpoint?.(null);
      this.minimap?.setHotspot?.(null);
      if (campaign) {
        this.dummyTargets.reset();
        this.prepTimer = CONFIG.wave.prepTime ?? 10;   // 闯关：10 秒准备后由 WaveManager 刷波
      } else {
        this.waves.stop();
        this.hud.hideWave();
        this.prepTimer = 0;                            // 训练场：直接开打
      }
    }
    this._updatePrepUI();
  }

  /** 准备倒计时 UI 显隐；TDM 最后 3 秒切大数字读秒样式 */
  _updatePrepUI() {
    const banner = document.getElementById('prep-banner');
    const num = document.getElementById('prep-num');
    if (!banner) return;
    const on = this.prepTimer > 0;
    banner.classList.toggle('show', on);
    // TDM 最后 3 秒：读秒变大 + 提示"锁定移动"
    const final = this._isTeamMode() && this.prepTimer > 0 && this.prepTimer <= 3;
    banner.classList.toggle('final', final);
    const label = banner.querySelector('.prep-title');
    if (label) label.textContent = final ? '战斗即将开始' : '准备阶段';
    const hint = banner.querySelector('.prep-hint');
    if (hint) hint.textContent = final ? '移动与开火已锁定' : '按 <b>B</b> 打开背包调整装备';
    if (on && num) num.textContent = String(Math.ceil(this.prepTimer));
  }

  /** GO 闪现大字（0.9s） */
  _showGoFlash() {
    const el = document.getElementById('go-flash');
    if (!el) return;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 900);
  }

  start({ autoLock = true, mode = 'training', mapId = null } = {}) {
    this.refreshSettings();
    // 弹孔和短命粒子属于上一局的空间坐标；切图时回收对象，但不销毁池。
    this.effects.clear();
    if (this.weapon?.viewMuzzleLight) this.weapon.viewMuzzleLight.intensity = 0;

    // Stage 6：按传入地图 id 重建场景（地图池选图由 main.js 决定）
    const targetMap = mapId || this.store.get('settings.lastMap') || 'nuketown';
    if (!this.world.mapId || this.world.mapId !== targetMap) this.world.load(targetMap);
    this.store.set('settings.lastMap', this.world.mapId);

    // 小地图底图：与刚加载的地图同源，开局/换图重建一次
    this.minimap?.build(this.world.mapId);

    // 靶位随地图走（不同地图的靶子坐标不同，否则会嵌进掩体里）
    this.dummyTargets.setMap?.(this.world.mapId, this.world.mapDef);

    this._activateMode(mode);
    // v2.1.2 单挑：按 slot 把双方放到对角出生点，并通知服务器对局开始
    if (this.gameMode === 'duel') {
      const { s1, s2 } = this._duelSpawns();
      const mine = this.duel.mySlot === 2 ? s2 : s1;
      const oppSpawn = this.duel.mySlot === 2 ? s1 : s2;
      this.player.reset(new THREE.Vector3(mine.x, mine.y, mine.z), mine.yaw ?? 0);
      this.duel.matchEnded = false;
      this.duel.startMatch({
        world: this.world,
        spawnPos: mine,
        oppSpawnPos: oppSpawn,
        name: this.store.get('player.nickname') || '玩家',
      });
      if (this.duel.opp) {
        this.duel.opp.pos.set(oppSpawn.x, oppSpawn.y ?? 0, oppSpawn.z);
        this.duel.opp.alive = true;
        this.duel.opp.hp = this.duel.opp.maxHp = 100;
        this.duel.opp.group.visible = true;
      }
      this.hud.showTDM?.(0, 0, 0);   // 复用团队死斗比分条：蓝=我 红=对手
    } else {
      this.player.reset(this.world.spawn, this.world.spawnYaw || 0);
    }

    this.state = 'playing';
    this.deathCam = null;
    this.input.lockCombat = false;
    if (this.weapon?.model) this.weapon.model.visible = true;
    this.deploySlot = 'primary';
    this.store.batch((s) => {
      s.set('session.inGame', true);
      s.set('session.paused', false);
    });

    this.hud.setVisible(true);
    this.hud.setCoins(this.store.get('player.coins') ?? 0);
    this.hud.resetKills();
    this.hud.setHp(this.player.maxHp, this.player.maxHp);
    this.hud.setBloodVignette(this.player.maxHp, this.player.maxHp);
    this.hud.clearDamageDirections();
    this.crosshair.setVisible(true);
    this.input.setEnabled(true);
    this.syncHintBar();

    // 开局按大厅装备同步武器（狙击/冲锋枪数值与模型会完全不同）
    this.weapon.setLoadout(this.store.get('loadout.slots'), this.store.get('loadout.activeSlot') || 'primary');
    this.weapon.reset();
    this._applyCosmetics();   // v0.12：商城皮肤 / 击杀反馈在开局生效
    this.dummyTargets.reset();
    this.hud.setActiveSlot(this.weapon.activeSlot);
    if (this.gameMode === 'campaign') {
      // 准备倒计时结束后由主循环调用 waves.start()；这里只把波次条显示为第 1 波
      this.waves.stop();
      this.hud.setWave(1, CONFIG.wave.counts[0]);
    } else {
      this.hud.hideWave();
    }

    const toasts = {
      lock: '点击画面锁定指针，鼠标移动直接转视角',
      drag: '按住左键（或触摸屏幕）拖拽转视角 · 开火 = F / 右键',
      hover: '鼠标在窗口内移动即可转视角',
    };
    if (this.viewMode === 'lock' && autoLock) {
      this._requestLock();
    } else {
      // 刷新后自动进入时 Pointer Lock 需用户手势触发，其余模式本来就不需要锁
      this.hud.toast(toasts[this.viewMode], 4200);
    }
  }

  pause() {
    if (this.state !== 'playing') return;
    this.state = 'paused';
    this.input.setEnabled(false);
    this.crosshair.setVisible(false);
    this.store.set('session.paused', true);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.onPauseChange(true);
  }

  resume() {
    if (this.state !== 'paused') return;
    this.state = 'playing';
    this.input.setEnabled(true);
    this.crosshair.setVisible(true);
    this.store.set('session.paused', false);
    this.onPauseChange(false);
    if (this.viewMode === 'lock') this._requestLock();
  }

  quitToMenu() {
    this.state = 'menu';
    this.hideScoreboard();
    this.waves?.stop();
    this.enemies.reset();
    this.tdm?.reset();
    this.hud.hideWave();
    this.hud.hideTDM();
    this.prepTimer = 0;
    this.deathCam = null;
    this.input.lockCombat = false;
    if (this.weapon?.model) this.weapon.model.visible = true;
    this._updatePrepUI();
    if (this.inventoryOpen) this.toggleInventory(false);
    this.input.setEnabled(false);
    this.crosshair.setVisible(false);
    this.hud.setVisible(false);
    this.store.batch((s) => {
      s.set('session.inGame', false);
      s.set('session.paused', false);
    });
    this.onPauseChange(false);
    this.camera.fov = this.weapon?.baseFov || 62;
    this.camera.updateProjectionMatrix();
    if (this.weapon?._vignetteEl) this.weapon._vignetteEl.style.opacity = '0';
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  /** 设置面板改动后由 Store 订阅触发；也可手动调用 */
  refreshSettings() {
    const s = this.store.get('settings') || {};
    this.player.setSensitivity(s.sensitivity ?? 1);
    this.player.setTouchSensitivity(s.touchSensitivity ?? 1);
    this.player.setInvertY(Boolean(s.invertY));
    this.player.setSprintMode(s.sprintMode || 'hold');

    // v0.12 设备平台分流：settings.device = auto | pc | touch（云同步，可手动覆盖）
    // auto = 按触屏能力自动推荐（iPad / 手机 → touch，键鼠桌面 → pc）
    const detectTouch = Boolean(
      (window.matchMedia?.('(pointer: coarse)').matches && !window.matchMedia?.('(pointer: fine)').matches)
      || (!window.matchMedia?.('(pointer: fine)').matches
        && /iPad|iPhone|Android|Mobile/i.test(navigator.userAgent || ''))
    );
    const device = s.device === 'pc' || s.device === 'touch' ? s.device : (detectTouch ? 'touch' : 'pc');
    this.deviceMode = device;
    // v0.12.30：触控灵敏度只对触控设备生效，PC 端读同一份存档也不受影响
    this.player.setTouchDevice(device === 'touch');
    // v0.12.30：AI 难度预设（新兵 / 标准 / 老兵）真正作用到人机
    this.enemies?.setDifficulty?.(s.aiDifficulty || 'normal');
    this.tdm?.setDifficulty?.(s.aiDifficulty || 'normal');
    document.body.classList.toggle('touch-mode', device === 'touch');
    this.touch?.setVisible(device === 'touch');

    // 视角控制模式：null = 按设备自动选择（电脑 lock / 平板 drag）
    // 设备分流同步改写默认值：选了 touch 但没手动定过视角模式 → 拖拽
    // v0.12.6 修复：触屏设备强制 drag——桌面端存档里的 viewMode='lock'
    // 曾把移动端的触摸视角整个关掉（这就是「无法搓屏幕」的根因）
    this.autoViewMode = device === 'touch' ? 'drag' : 'lock';
    this.viewMode = device === 'touch' ? 'drag' : (s.viewMode || this.autoViewMode);
    if (device === 'touch' && s.viewMode && s.viewMode !== 'drag') {
      this.store.set('settings.viewMode', null);   // 清掉从桌面同步来的 lock，避免下次又坏
    }
    this.input.setViewMode(this.viewMode);
    if (this.viewMode !== 'lock' && document.pointerLockElement === this.canvas) {
      document.exitPointerLock();  // 从锁定切到拖拽/悬停时立即松开指针
    }

    // FOV 的实际写相机由 WeaponSystem 的开镜插值负责（腰射 fov = baseFov）
    if (this.weapon) {
      this.weapon.baseFov = s.fov || CONFIG.player.fov;
      this.weapon.setAdsMode(s.adsMode || 'hold');
    }

    // Stage 4：键位与准星。null = 回到默认值（默认键位随视角模式重映射）
    if (s.bindings) {
      // 老存档修复：旧版「抢键位」逻辑会把某个动作清成空数组（典型是开镜），
      // 那个动作从此按不动。读档时用默认键补回，并写回存档。
      const fixed = InputManager.fillEmptyActions(s.bindings);
      if (fixed.changed) this.store.set('settings.bindings', fixed.bindings);

      if (this.viewMode === 'drag') {
        // 拖拽模式接管左键：剔除自定义键位里的 Mouse0，fire 空了补 F
        const r = InputManager.sanitizeForDrag(fixed.bindings);
        this.input.setBindings(r.bindings);
        if (r.changed && this.state === 'playing' && !this._dragToastShown) {
          this._dragToastShown = true;
          this.hud.toast('拖拽模式接管了左键：开火改用 F / 右键（可在键位设置自定义）', 4200);
        }
      } else {
        this.input.setBindings(fixed.bindings);
      }
    } else {
      this.input.resetBindings(this.viewMode);
    }
    this.cinematic?.setEnabled(s.postFx !== false);
    this.cinematic?.setQuality(s.visualQuality || 'high');
    this.world?.setQuality?.(s.visualQuality || 'high');
    this.effects?.setQuality?.(s.visualQuality || 'high');
    this.crosshair.setConfig(s.crosshair || DEFAULT_CROSSHAIR);
  }

  /** 顶部提示条按当前视角模式显示对应的操作说明 */
  syncHintBar() {
    const fire = document.getElementById('hint-fire');
    const ads = document.getElementById('hint-ads');
    if (!fire || !ads) return;
    if (this.viewMode === 'drag') {
      fire.innerHTML = '<b>F/右键</b> 开火';
      ads.innerHTML = '<b>中键/V</b> 开镜';
    } else {
      fire.innerHTML = '<b>左键</b> 开火';
      ads.innerHTML = '<b>右键</b> 开镜';
    }
    // 近战武器：右键不是开镜而是重击（直接放该刀的终结段）
    this._syncWeaponHint(!!this.weapon?.spec?.melee);
  }

  /** 近战武器把"开镜"提示改为"重击"，切回枪械恢复 */
  _syncWeaponHint(melee) {
    const ads = document.getElementById('hint-ads');
    if (!ads) return;
    if (melee) {
      if (this.viewMode === 'drag') ads.innerHTML = '<b>V</b> 重击';
      else ads.innerHTML = '<b>右键</b> 重击';
    } else {
      if (this.viewMode === 'drag') ads.innerHTML = '<b>中键/V</b> 开镜';
      else ads.innerHTML = '<b>右键</b> 开镜';
    }
  }

  /* ------------------------------ 指针锁定 ------------------------------ */

  /**
   * Pointer Lock 只是增强（隐藏光标、鼠标滑出窗口也不丢视角），
   * 失败完全不影响游戏 —— 悬停视角兜底，所以这里不再弹任何提示。
   */
  _requestLock() {
    const el = this.canvas;
    if (!el.requestPointerLock) return;
    // 背包打开时绝不锁指针（光标要能点选武器）
    if (this.inventoryOpen || this.state !== 'playing') return;

    const attempt = (opts) => {
      // 每次真正 attempt 前再确认一次：延迟重试期间玩家可能已按 B 开了背包
      if (this.inventoryOpen || this.state !== 'playing') return;
      try {
        const p = opts ? el.requestPointerLock(opts) : el.requestPointerLock();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* 悬停视角兜底 */ }
    };

    if (this._lockRetry) clearTimeout(this._lockRetry);
    attempt({ unadjustedMovement: true });
    this._lockRetry = setTimeout(() => {
      this._lockRetry = null;
      if (document.pointerLockElement !== el) attempt();
    }, 80);
  }

  /* -------------------------------- 主循环 ------------------------------- */

  _loop() {
    requestAnimationFrame(this._loop);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsed += dt;

    this._fpsAcc += dt;
    this._fpsFrames++;
    if (this._fpsAcc >= 0.5) {
      this.fps = Math.round(this._fpsFrames / this._fpsAcc);
      this._fpsAcc = 0;
      this._fpsFrames = 0;
      this._adaptResolution();
    }

    this.input.update();

    if (this.state === 'playing') {
      // 游玩时长（v0.12.5）：逐秒累计进 match.playSeconds，随战绩落盘
      this._playAcc = (this._playAcc || 0) + dt;
      if (this._playAcc >= 1) {
        const sec = Math.floor(this._playAcc);
        this._playAcc -= sec;
        this.store.set('match.playSeconds', (this.store.get('match.playSeconds') || 0) + sec);
      }
      // 背包面板 / 触控编辑模式冻结战斗输入（视角/移动/开火），但仍渲染场景
      if (!this.inventoryOpen && !this.touch?.editing) {
        // Stage 7：鼠标滚轮切换上下武器（一次滚动只切一把）
        const wheel = this.input.consumeWheel();
        if (wheel && this.player.alive) this.weapon.cycleSlot(wheel);
        // v0.12.12：TDM 阵亡观战 —— 完全跳过 player.update：
        // 其 _applyCamera 每帧把相机拉回第一人称头部（上帝视角升不上去的根因），
        // 其 _handleLook 还会先吃掉鼠标增量（环绕观察失灵）。相机交给 deathCam 独占。
        // v2.1.3：单挑同样进观战分支（修复死亡后视角不升空）。
        if ((this._isTeamMode() || this.gameMode === 'duel') && !this.player.alive) {
          if (!this.deathCam) this._enterDeathVisuals();   // 兜底：死亡发生在冻结期
          this._updateDeathCamera(dt);
        } else {
          this.player.update(dt);
          if (!(this._isTeamMode() || this.gameMode === 'duel') || this.player.alive) this.weapon.update(dt);
          // v0.12.30：只要人是活的且不在准备读秒，就必须解除战斗锁。
          // 旧版只在 TDM 分支解锁，闯关重生后 lockCombat 永远为 true（卡死根因之一）。
          if (this.player.alive && this.prepTimer <= 0) this.input.lockCombat = false;
        }
      } else {
        // 背包打开时清掉滚轮，避免关背包后瞬间连切
        this.input.consumeWheel();
      }

      // 左上角俯视图：玩家位置 + 朝向（20fps 节流，背包打开时也保持更新）
      this.minimap?.update(this.player.position, this.player.yaw, dt);

      // v0.12.35：每帧同步 Web Audio 听者（玩家耳朵位置 + 朝向），脚步 HRTF 定位基准
      if (this.audio?.setListener) {
        const pe = this.player.position;
        this.audio.setListener(pe.x, pe.y + 1.6, pe.z, this.player.yaw);
      }

      // 闯关 / 死斗准备倒计时：期间不刷敌人，可按 B 开背包调装备
      // v0.12.7：触控编辑模式同样冻结（游戏静止，专心摆按键）
      if (this.prepTimer > 0 && !this.inventoryOpen && !this.touch?.editing) {
        const prev = this.prepTimer;
        this.prepTimer = Math.max(0, this.prepTimer - dt);
        this._updatePrepUI();

        // v0.12：TDM 开局 3-2-1 读秒 —— 最后 3 秒锁死移动/跳跃/开火，每秒"滴"一声
        if (this._isTeamMode()) {
          const locked = this.prepTimer <= 3 && this.prepTimer > 0;
          this.input.lockCombat = locked;
          const nPrev = Math.ceil(prev);
          const nNow = Math.ceil(this.prepTimer);
          if (locked && nNow < nPrev && nNow >= 1) this.audio.countdownTick?.();
        }

        if (this.prepTimer <= 0) {
          this._updatePrepUI();
          if (this._isTeamMode()) {
            // GO！解锁输入 + 长重音 + 拉栓"嘎啦"配极短后坐
            this.input.lockCombat = false;
            this.audio.countdownGo?.();
            this.audio.deployBolt?.();
            this.weapon.kickZ += 0.055;
            this.weapon.kickRot += 0.1;
            this._showGoFlash();
            this.tdm.start();
            // 准备期被误伤（bot 误开火 / 调试）也要保证开打时是活的
            if (!this.player.alive) this._respawnTdmPlayer();
            this.hud.toast(this.gameMode === 'hotspot' ? '热点战开始 · 占领金色光柱区域每秒 +1 分' : '团队死斗开始 · 击杀敌方得分', 2200);
          } else {
            this.waves.start();          // 倒计时结束才开始刷第一波
            this.hud.toast('准备结束 · 敌人来袭', 1800);
          }
          if (this.viewMode === 'lock' && !this.inventoryOpen) this._requestLock();
        }
      }

      // 只更新当前模式激活的目标系统：训练场跑靶子复活，闯关跑敌人 AI + 波次，死斗跑多阵营 AI
      // v0.12.7：触控编辑模式时 AI 也静止（防止摆按键时被 bot 击杀）
      const aiFrozen = this.touch?.editing;
      if (this.gameMode === 'campaign') {
        if (!aiFrozen) {
          this.enemies.update(dt, { player: this.player, camera: this.camera });
          if (this.prepTimer <= 0) this.waves.update(dt);
        }
      } else if (this._isTeamMode()) {
        // 准备期 bot 已在 start 摆位，不移动/不计时；倒计时结束后正式开打
        if (this.prepTimer <= 0 && !aiFrozen) {
          this.tdm.update(dt, { player: this.player, countTime: true });
          if (!this.tdm.finished) {
      const hp = this.tdm.getHardpointState?.();
      this.hud.setTDM(this.tdm.score.blue, this.tdm.score.red, hp ? hp.timer : this.tdm.timeLeft);
      this.hud.setHardpoint?.(hp);
      this.minimap?.setHotspot?.(hp);
    }
          // 阵亡等待：把剩余秒数同步到 HUD，重生瞬间自动隐藏
          this.hud.setRespawn(this.player.alive ? 0 : this.tdm.playerRespawn);
          // v0.12.13：死亡面板上的重生倒计时（倒计时期间可点武器槽换出生枪）
          const cd = document.getElementById('deploy-countdown');
          if (cd) {
            cd.hidden = this.player.alive;
            if (!this.player.alive) cd.textContent = `重生倒计时 ${Math.ceil(this.tdm.playerRespawn)}s · 点击上方槽位换枪`;
          }
        }
      } else if (this.gameMode === 'duel') {
        // v2.1.2 单挑：状态上报 + 对手镜像插值 + 复活倒计时 HUD
        if (!aiFrozen) {
          this.duel.setPlayerRef(this.player.position, this.player.yaw);
          this.duel.update(dt, { player: this.player, camera: this.camera });
        }
        this.hud.setRespawn(this.player.alive ? 0 : this.duel.respawnT);
        const cd = document.getElementById('deploy-countdown');
        if (cd) {
          cd.hidden = this.player.alive;
          if (!this.player.alive) {
            cd.textContent = `重生倒计时 ${Math.ceil(Math.max(0, this.duel.respawnT))}s · 点击上方槽位换枪`;
          }
        }
      } else if (!aiFrozen) {
        this.dummyTargets.update(dt);
      }
      this.effects.update(dt);

      // Stage 8：低血心跳 / 濒死耳鸣（CODM 式持续压迫感）
      this._updateHurtFeedback(dt);
      // 低血红晕：每帧同步血量比值，回血时平滑消退、满血完全消失
      this.hud.setBloodVignette(this.player.hp, this.player.maxHp);

      // 准星扩散：移动 + 腾空 + 连射 bloom + 受击扩散，取最大者
      const moveSpread = Math.min(18, this.player.speed * 1.15 + (this.player.grounded ? 0 : 6));
      const spread = Math.max(moveSpread, this.weapon.crosshairSpread, this.player.hurtBloom || 0);
      this.crosshair.setSpread(spread);
      // v0.12.18：开镜后腰射准星一律隐藏。以 adsT 为准（覆盖所有枪械/近战/装瞄具的枪），
      // 不再依赖武器内部 _adsScopeOn 状态机的翻转，避免状态残留导致的"开镜还留十字"。
      this.crosshair.setAimHidden((this.weapon.adsT || 0) > 0.32 && !this.weapon.spec?.melee);

      if (this.input.wasPressed('pause')) this.pause();
    } else if (this.state === 'dead') {
      // v0.12：阵亡观战 —— 上帝视角环绕 + 特效继续跑
      this._updateDeathCamera(dt);
      this.effects.update(dt);
      if (this.gameMode === 'campaign') this.enemies.update(dt, { player: this.player, camera: this.camera });
      this.minimap?.update(this.player.position, this.player.yaw, dt);
    } else if (this.state === 'menu') {
      this._updateMenuCamera();
    }

    this.world?.update?.(dt, this.camera);
    if (this.weapon?.scene && this.scene.environment && this.weapon.scene.environment !== this.scene.environment) {
      this.weapon.scene.environment = this.scene.environment;
    }
    if (this.world?.sun) {
      this.cinematic.setSun?.(this.world.sun.position, this.world.sun.color);
    }
    this.crosshair.update(dt);
    this.crosshair.render();

    // 主场景与第一人称武器在同一 HDR 目标中合成，避免枪模与场景色调割裂。
    this.cinematic.render(this.scene, this.camera, this.weapon.scene, this.state === 'playing', dt);
  }

  /**
   * 自适应分辨率：帧率掉到 50 以下就降渲染倍率，稳定后再慢慢升回来。
   * 低模场景本身很轻，掉帧通常来自高 DPI 屏的像素填充（iPad / 4K 屏），
   * 降 0.15 的 pixelRatio 几乎看不出画质差别，但帧率能立刻回来。
   */
  _adaptResolution() {
    if (this.state !== 'playing' || !this.fps) return;

    const now = performance.now();
    if (now - (this._lastAdapt || 0) < 1500) return;
    this._lastAdapt = now;

    const minRatio = Math.min(0.8, this._dprMax);
    let next = this._pixelRatio;

    if (this.fps < 50) next = Math.max(minRatio, this._pixelRatio - 0.15);
    else if (this.fps >= 58) next = Math.min(this._dprMax, this._pixelRatio + 0.1);

    next = Math.round(next * 100) / 100;
    if (Math.abs(next - this._pixelRatio) < 0.01) return;

    this._pixelRatio = next;
    this.renderer.setPixelRatio(next);
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.cinematic?.resize();
  }

  _updateMenuCamera() {    const t = this.elapsed * 0.055;
    const r = 40;
    this.camera.position.set(
      Math.cos(t) * r,
      16 + Math.sin(this.elapsed * 0.35) * 1.2,
      Math.sin(t) * r
    );
    this.camera.lookAt(0, 2.6, 0);
    if (Math.abs(this.camera.fov - 62) > 0.01) {
      this.camera.fov = 62;
      this.camera.updateProjectionMatrix();
    }
  }
}
