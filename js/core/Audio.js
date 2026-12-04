/**
 * AudioManager —— 配置驱动的程序化音效系统（4.5 版）
 * ------------------------------------------------------------------
 * 设计目标：零音频资源 + 数据驱动 + 皮肤可扩展。
 *
 * 架构分三层：
 *   1. SOUND_SKINS   皮肤表（数据）：每个皮肤定义自己专属的击杀/爆头
 *                    音色配方（tones/noise 层）与准星色调。以后加
 *                    「紫金/盖亚」这类皮肤，只需要在这里加一个对象，
 *                    不改任何核心代码。
 *   2. AudioManager  合成引擎：_tone() / _noiseHit() 两个通用基元，
 *                    按配方现场合成。枪声/换弹/滑铲等基础音效保留
 *                    手写方法（它们与皮肤无关）。
 *   3. 业务调用      Weapons 击杀时调 audio.kill(headshot)，皮肤由
 *                    setSkin('prime') 一键切换。
 *
 * 皮肤配方结构（每个 layer 都是可调参数，不是代码）：
 *   headshot / kill: {
 *     tones: [ { freq, freqEnd?, wave, dur, vol, delay? } ],  // 振荡器层
 *     noise: { type, freq, dur, vol, delay? } | null,          // 噪声层
 *   }
 *
 * 浏览器要求音频必须由用户手势解锁。这里不靠单点触发，而是：
 *   · 捕获阶段监听 pointerdown / touchstart / keydown / click，任何输入都能解锁；
 *   · 监听 visibilitychange / pageshow / focus，切后台回来自动唤醒；
 *   · 1 秒一次的看门狗兜底被系统静默挂起的上下文。
 * 状态只认 ctx.state === 'running'（iOS 的 interrupted 也走同一套恢复路径）。
 */
import { CONFIG } from '../config.js';

/**
 * 皮肤表：击杀反馈音色 + 准星色调（v0.12.25 按无畏契约的思路重做）。
 * ------------------------------------------------------------------
 * 每个皮肤多了三项混音参数：
 *   reverb   击杀音的混响送出量（0~1）。紫金这类"排面"皮肤给满，标准包给一点点。
 *   duck     触发时把环境音 / 枪声压低多少（1 = 不压，0.12 ≈ −18dB）。
 *   duckHold 压住多久（秒），之后用 0.45s 抬回来。
 * 音色层面统一遵守频段分工：
 *   普通枪声走 gun 总线（2.4kHz 低通，只在中低频），
 *   击杀 / 爆头音走 kill 总线（不被闪避、可送混响），基频全部落在 2.6~6.3kHz，
 *   所以哪怕同时开枪，击杀那一下也是"跳出来"的。
 * 爆头一律比普通击杀高一个大三度以上、峰值大 1.6~1.8 倍、衰减更短（更"尖"）。
 */
export const SOUND_SKINS = {
  /* ---------------- 混沌序曲（v0.13 新增：参考无畏契约混沌序曲狂徒） ----------------
   * 厚重未来科技感 + 能量冲击波 + 金属共鸣尾音：
   *   ① 135→34Hz 重型能量下潜（带饱和驱动，胸口重击感）
   *   ② 锯齿能量撕裂扫频（420→90Hz）
   *   ③ 金属能量谐波钟鸣（1480Hz + 2960Hz + 4440Hz，穿透枪声）
   *   ④ 爆头额外增加 5.8kHz 晶体破甲高能瞬态，辨识度拉满。 */
  chaos: {
    id: 'chaos',
    name: '混沌序曲',
    crosshairTint: '#ff3b9a',
    reverb: 0.42,
    duck: 0.08,
    duckHold: 0.46,
    headshot: {
      tones: [
        { freq: 148, freqEnd: 36, wave: 'sine', dur: 0.46, vol: 0.62, drive: 0.45 },
        { freq: 440, freqEnd: 92, wave: 'sawtooth', dur: 0.30, vol: 0.26, lp: 2600, lpEnd: 260, drive: 0.72 },
        { freq: 1480, freqEnd: 1460, wave: 'triangle', dur: 0.36, vol: 0.24, delay: 0.004 },
        { freq: 2960, wave: 'sine', dur: 0.28, vol: 0.22, delay: 0.008 },
        { freq: 4440, wave: 'sine', dur: 0.20, vol: 0.14, delay: 0.014, detune: 8 },
        { freq: 5920, freqEnd: 3800, wave: 'sawtooth', dur: 0.11, vol: 0.11, delay: 0.002, lp: 7200, lpEnd: 1800 },
      ],
      noise: { type: 'bandpass', freq: 5600, dur: 0.065, vol: 0.13 },
    },
    kill: {
      tones: [
        { freq: 122, freqEnd: 32, wave: 'sine', dur: 0.52, vol: 0.58, drive: 0.40 },
        { freq: 340, freqEnd: 74, wave: 'sawtooth', dur: 0.34, vol: 0.24, lp: 1900, lpEnd: 190, drive: 0.65 },
        { freq: 1108, wave: 'triangle', dur: 0.34, vol: 0.20, delay: 0.008 },
        { freq: 2217, wave: 'sine', dur: 0.24, vol: 0.14, delay: 0.015 },
      ],
      noise: { type: 'lowpass', freq: 1800, dur: 0.085, vol: 0.11 },
    },
  },

  default: {
    id: 'default',
    name: '标准',
    crosshairTint: null, // null = ADS 瞄具用默认红点色
    reverb: 0.22,
    duck: 0.18,
    duckHold: 0.34,
    // 爆头：清脆金属"叮"，三个正弦泛音叠出金属感
    headshot: {
      tones: [
        { freq: 2637, wave: 'sine', dur: 0.22, vol: 0.30 },
        { freq: 3951, wave: 'sine', dur: 0.16, vol: 0.16, delay: 0.006 },
        { freq: 5274, wave: 'sine', dur: 0.10, vol: 0.08, delay: 0.015 },
      ],
      noise: { type: 'highpass', freq: 7200, dur: 0.03, vol: 0.08 },
    },
    // 普通击杀：中低频的厚重确认
    kill: {
      tones: [
        { freq: 470, freqEnd: 150, wave: 'triangle', dur: 0.20, vol: 0.30 },
        { freq: 940, wave: 'sine', dur: 0.12, vol: 0.11, delay: 0.05 },
      ],
      noise: null,
    },
  },

  /* ---------------- 紫金：激光低音炮（v0.12.34 按反馈重做） ----------------
   * 旧版是 E7/G7/D8 的纯正弦玻璃叮 —— 单薄、像手机通知音。
   * 新版三层结构：① 50~120Hz 的次低频下潜（"炮"的身体，tanh 饱和加密度）
   *            ② 240→60Hz 的锯齿扫频 + 低通收口（电音的"哇"）
   *            ③ 1.8kHz 激光 zap + 2.6kHz 紫金泛音（穿透感，小喇叭也听得到）
   * 混响从 0.62 降到 0.45：低频给太多混响会糊成一团轰，反而失去"炮"的边界。 */

  prime: {
    id: 'prime',
    name: '紫金',
    crosshairTint: '#c9a3ff',
    reverb: 0.45,
    duck: 0.10,
    duckHold: 0.50,
    headshot: {
      tones: [
        { freq: 156, freqEnd: 44, wave: 'sine', dur: 0.40, vol: 0.58, drive: 0.34 },          // 次低频（爆头更短更紧）
        { freq: 78, freqEnd: 36, wave: 'sine', dur: 0.20, vol: 0.30, delay: 0.002, drive: 0.3 },   // 胸口"咚"
        { freq: 318, freqEnd: 70, wave: 'sawtooth', dur: 0.34, vol: 0.26, lp: 2200, lpEnd: 240, drive: 0.68 },
        { freq: 2640, freqEnd: 720, wave: 'square', dur: 0.12, vol: 0.12, delay: 0.004, lp: 5400, lpEnd: 1400 },
        { freq: 3136, wave: 'sine', dur: 0.18, vol: 0.07, delay: 0.02 },                        // 紫金高频点缀
        { freq: 1568, wave: 'sine', dur: 0.26, vol: 0.04, delay: 0.012, detune: 7 },
      ],
      noise: { type: 'lowpass', freq: 1700, dur: 0.06, vol: 0.11 },
    },
    kill: {
      tones: [
        { freq: 118, freqEnd: 36, wave: 'sine', dur: 0.60, vol: 0.58, drive: 0.25 },          // ① 低音炮下潜
        { freq: 64, freqEnd: 32, wave: 'sine', dur: 0.22, vol: 0.28, delay: 0.002, drive: 0.3 },   // 胸口冲击
        { freq: 92, freqEnd: 28, wave: 'triangle', dur: 0.52, vol: 0.24, delay: 0.008, detune: -14, drive: 0.32 },
        { freq: 242, freqEnd: 55, wave: 'sawtooth', dur: 0.42, vol: 0.23, lp: 1600, lpEnd: 170, drive: 0.6 }, // ② 电音扫频
        { freq: 1820, freqEnd: 420, wave: 'square', dur: 0.13, vol: 0.11, delay: 0.004, lp: 4600, lpEnd: 900 }, // ③ 激光
        { freq: 2637, wave: 'sine', dur: 0.22, vol: 0.06, delay: 0.02 },                       // 紫金余韵
      ],
      noise: { type: 'lowpass', freq: 1250, dur: 0.10, vol: 0.10 },                            // 起音冲击
    },
  },

  /* ---------------- 盖亚：木质闷击打底 + 中高频铃音 ---------------- */

  gaia: {
    id: 'gaia',
    name: '盖亚',
    crosshairTint: '#7dffbe',
    reverb: 0.34,
    duck: 0.16,
    duckHold: 0.40,
    headshot: {
      tones: [
        { freq: 1760, wave: 'sine', dur: 0.20, vol: 0.30 },   // A6
        { freq: 2640, wave: 'triangle', dur: 0.14, vol: 0.14, delay: 0.01 },
        { freq: 3520, wave: 'sine', dur: 0.09, vol: 0.07, delay: 0.02 },
      ],
      noise: { type: 'bandpass', freq: 5200, dur: 0.04, vol: 0.07 },
    },
    kill: {
      tones: [
        { freq: 132, freqEnd: 62, wave: 'sine', dur: 0.24, vol: 0.34 },   // 木质"咚"
        { freq: 1046, wave: 'sine', dur: 0.30, vol: 0.16, delay: 0.02 },  // C6 铃
        { freq: 1568, wave: 'sine', dur: 0.16, vol: 0.07, delay: 0.03 },
      ],
      noise: null,
    },
  },

  /* ---------------- 激光：锯齿电弧 zap + 电子尾音 ---------------- */

  laser: {
    id: 'laser',
    name: '激光滋滋',
    crosshairTint: '#ff4de1',
    reverb: 0.38,
    duck: 0.06,
    duckHold: 0.46,
    headshot: {
      tones: [
        { freq: 180, freqEnd: 46, wave: 'sine', dur: 0.28, vol: 0.56, drive: 0.45 },
        { freq: 4400, freqEnd: 980, wave: 'sawtooth', dur: 0.22, vol: 0.42, drive: 0.75 },
        { freq: 6800, freqEnd: 2200, wave: 'sawtooth', dur: 0.18, vol: 0.34, delay: 0.01, detune: 18 },
        { freq: 3100, freqEnd: 1100, wave: 'square', dur: 0.16, vol: 0.26, delay: 0.025 },
        { freq: 8600, wave: 'sine', dur: 0.14, vol: 0.18, delay: 0.02 },
      ],
      noise: { type: 'bandpass', freq: 5800, dur: 0.14, vol: 0.32 },
    },
    kill: {
      tones: [
        { freq: 150, freqEnd: 40, wave: 'sine', dur: 0.30, vol: 0.52, drive: 0.4 },
        { freq: 2900, freqEnd: 520, wave: 'sawtooth', dur: 0.24, vol: 0.40, drive: 0.68 },
        { freq: 4200, freqEnd: 1200, wave: 'square', dur: 0.18, vol: 0.28, delay: 0.018, detune: -14 },
      ],
      noise: { type: 'highpass', freq: 4600, dur: 0.12, vol: 0.26 },
    },
  },
};

export class AudioManager {
  /** v2.1.3：HRTF Panner 对象池大小与占用时长（秒） */
  static PANNER_POOL_SIZE = 24;
  static PANNER_HOLD = 2.4;

  constructor({ volume = 0.42, skin = 'default', autoUnlock = true } = {}) {
    this.volume = volume;
    this.killVolume = 1.0;
    this._killStreak = 0;
    this._lastKillTime = 0;
    this.ctx = null;
    this.master = null;
    this._noise = null;
    this._pannerPool = null;   // v2.1.3：HRTF Panner 对象池（惰性建池）

    /* v0.12.25 混音总线：
     *   master → compressor → destination
     *     ├─ sfxBus（换弹/脚步/受击/环境…）—— 击杀时被闪避压低
     *     │    └─ gunBus（低通 2.4kHz）—— 玩家/敌人枪声，只占中低频
     *     └─ killBus（不被闪避）+ convolver 混响 → master
     * 击杀音因此永远"浮"在枪声之上。 */
    this.sfxBus = null;
    this.gunBus = null;
    this.killBus = null;
    this.comp = null;
    this.verb = null;          // ConvolverNode（混响）
    this.skinProvider = null;  // () => 'prime' | ... ，击杀瞬间再核对一次装备，杜绝串味
    this._duckUntil = 0;

    this.enabled = true;
    this.running = false;      // 输出通路是否真的在跑（running 才算有声）
    this.needsGesture = false; // 被系统挂起且自动恢复失败：等下一次用户手势
    /** 状态变化回调：(running, needsGesture) => void，main.js 用来显示提示条 */
    this.onStateChange = null;

    this._buildFails = 0;      // 连续构建失败次数，超过 3 次才彻底放弃
    this._resumeStartedAt = 0;
    this._resuming = null;
    this._lastResumeAt = 0;
    this._retryCount = 0;
    this._retryTimer = 0;
    this._retryTimer2 = 0;
    this._lastWatchdog = 0;

    this.setSkin(skin);
    if (autoUnlock) this._bindLifecycle();
    // 看门狗：切后台 / 来电 / 锁屏后 iOS 会把 ctx 挂起（状态是 interrupted，
    // 不是 suspended），回来时若没人重新 resume，整局都会静音。
    this._watchdog = setInterval(() => this.tick(), 1000);
  }

  /* ------------------------------ 皮肤 ------------------------------ */

  /** 切换皮肤：击杀/爆头音色与 ADS 瞄具色调随之切换 */
  setSkin(id) {
    this.skinId = SOUND_SKINS[id] ? id : 'default';
    this.skin = SOUND_SKINS[this.skinId];
  }

  /** 独立击杀音效音量（0~1.5），不影响背景音乐与枪声 */
  setKillVolume(v = 1.0) {
    const clamped = Math.max(0, Math.min(1.5, Number(v)));
    this.killVolume = Number.isFinite(clamped) ? clamped : 1.0;
    if (this.killBus && this.ctx) {
      this.killBus.gain.setTargetAtTime(this.killVolume, this._t(), 0.02);
    }
  }

  static listSkins() {
    return Object.values(SOUND_SKINS).map((s) => ({ id: s.id, name: s.name, crosshairTint: s.crosshairTint }));
  }

  /* ---------------------------- 解锁与底噪 ---------------------------- */

  /**
   * 绑定全局用户手势来解锁 / 唤醒音频。
   *
   * 为什么不能只绑 canvas 的 click：
   *   · 移动端加到主屏幕后，玩家可能全程只点 HUD 和面板按钮，一次都不点画布；
   *   · iOS 在触摸拖拽（我们的视角转动会吞 touchmove）之后常常不派发 click；
   *   · 从后台切回来时，系统把 ctx 挂起，只有"新的用户手势"能真正恢复。
   * 所以用捕获阶段的 pointerdown / touchstart 兜住所有输入，且不注销。
   */
  _bindLifecycle() {
    this._onGesture = () => {
      this._retryCount = 0;
      // 上一次（无手势的）resume 可能还挂在路上；手势来了就丢弃它重新发一次，
      // 否则会复用一个注定失败的 Promise，白等 500ms 才能再解锁。
      if (this.ctx && this.ctx.state !== 'running') this._resuming = null;
      this.ensureRunning();
    };
    const opts = { capture: true, passive: true };
    for (const ev of ['pointerdown', 'touchstart', 'touchend', 'mousedown', 'keydown', 'click']) {
      window.addEventListener(ev, this._onGesture, opts);
    }

    this._onVisible = () => {
      if (document.hidden) return;
      // 首次创建只交给用户手势：页面加载时的 pageshow / focus 不该凭空造出
      // 一个没有手势授权的 suspended 上下文（部分 iOS 版本会一直醒不过来）
      if (!this.ctx) return;
      // 回前台：先试一次，再补两次（iOS 需要等页面真正激活）
      this.ensureRunning();
      clearTimeout(this._retryTimer);
      clearTimeout(this._retryTimer2);
      this._retryTimer = setTimeout(() => this.ensureRunning(), 320);
      this._retryTimer2 = setTimeout(() => this.ensureRunning(), 1200);
    };
    document.addEventListener('visibilitychange', this._onVisible);
    window.addEventListener('pageshow', this._onVisible);
    window.addEventListener('focus', this._onVisible);
  }

  /**
   * 确保输出通路在跑。幂等：已 running 立即返回，正在 resume 就复用同一个 Promise。
   * 处理 suspended / interrupted / closed 三种状态（旧实现只处理了 suspended，
   * 而 iOS 切后台给出的正是 interrupted —— 这就是"有时没声音"的主因）。
   */
  ensureRunning() {
    if (!this.enabled) return Promise.resolve(false);
    if (!this.ctx || this.ctx.state === 'closed') {
      if (!this._build()) return Promise.resolve(false);
    }
    if (this.ctx.state === 'running') {
      this._retryCount = 0;
      this._sync(true);
      return Promise.resolve(true);
    }
    if (this._resuming) return this._resuming;
    // _doResume() 第一行就会写 _resumeStartedAt，这里不再重复赋值
    this._resuming = this._doResume().finally(() => { this._resuming = null; });
    return this._resuming;
  }

  async _doResume() {
    const ctx = this.ctx;
    if (!ctx) return false;
    this._resumeStartedAt = performance.now();
    try {
      // iOS 上 resume() 的 Promise 偶尔永不 settle，加超时兜底，不然会一直卡住
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 500))]);
    } catch {
      /* 没有用户手势：留给下一次 pointerdown */
    }
    const ok = this.ctx === ctx && ctx.state === 'running';
    this._sync(ok);
    if (ok) this._retryCount = 0;
    else this._scheduleRetry();
    return ok;
  }

  /** 自动恢复失败后小步重试（不依赖手势的部分浏览器会在 1 秒内自己好） */
  _scheduleRetry() {
    if (document.hidden || this._retryCount >= 3) return;
    this._retryCount += 1;
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      if (!document.hidden) this.ensureRunning();
    }, 400 * this._retryCount);
  }

  /** 看门狗：游戏进行中被系统静默挂起时兜底拉起来 */
  tick() {
    const now = performance.now();
    if (now - this._lastWatchdog < 900) return;
    this._lastWatchdog = now;
    if (!this.enabled || !this.ctx || document.hidden) return;
    if (this.ctx.state === 'running') {
      if (this.needsGesture) this._sync(true);
      return;
    }
    if (now - this._lastResumeAt < 2000) return;
    this._lastResumeAt = now;
    this.ensureRunning();
  }

  _sync(running) {
    const ok = !!running;
    // 恢复途中的 500ms 超时不算"需要手势"：否则设备慢一点就会闪一下提示条
    const settled = performance.now() - this._resumeStartedAt > 1200;
    const needs = !ok && !!this.ctx && !document.hidden && settled;
    if (this.running === ok && this.needsGesture === needs) return;
    this.running = ok;
    this.needsGesture = needs;
    try { this.onStateChange?.(ok, needs); } catch { /* 回调异常不能影响音效 */ }
  }

  /** 所有发声方法的统一闸门 */
  _ready() {
    if (!this.enabled) return false;
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ensureRunning();
      return false;
    }
    if (this.ctx.state === 'running') return true;
    this.ensureRunning();
    // resume 正在途中（<700ms）：允许照常排程，恢复瞬间补放，
    // 避免"点下开火的第一枪是哑的"
    return performance.now() - this._resumeStartedAt < 700;
  }

  _build() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { this.enabled = false; return false; }
    if (this._buildFails >= 3) { this.enabled = false; return false; }

    // iOS 16.4+：把音频会话声明为 playback，绕过侧边静音键（静音键开着时
    // WebAudio 默认也被静音，这是"插着耳机/外放却完全没声"的另一半原因）
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch { /* 旧系统没有这个 API，忽略 */ }

    try {
      const ctx = new AC();
      // 先挂上 ctx：_makeIR / 各节点构建都要读 sampleRate，晚赋值会整块抛错
      this.ctx = ctx;
      const master = ctx.createGain();
      master.gain.value = this.volume;

      // 总线母线的压缩器：把枪声这种瞬态压平一点，击杀音才有力气"顶"出来
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -20;
      comp.knee.value = 16;
      comp.ratio.value = 3.2;
      comp.attack.value = 0.004;
      comp.release.value = 0.22;
      master.connect(comp);
      comp.connect(ctx.destination);

      // 环境 / 动作音总线（可被闪避）
      const sfxBus = ctx.createGain();
      sfxBus.gain.value = 1;
      sfxBus.connect(master);

      // 枪声支线：低通 5.6kHz —— v0.12.31 从 2.6kHz 抬高，
      // 否则机枪的低频厚度、狙击的空间尾音会被这层滤成一样的闷响。
      // 高频击杀音走 killBus，不经过这里，仍然能"顶"出来。
      // 枪声支线（v0.13）：加入温和软削波饱和器（WaveShaper），彻底消除 Web Audio 塑料感
      const gunSat = ctx.createWaveShaper();
      const curve = new Float32Array(1024);
      for (let i = 0; i < 1024; i++) {
        const x = (i * 2) / 1024 - 1;
        curve[i] = Math.tanh(x * 2.15) / Math.tanh(2.15);
      }
      gunSat.curve = curve;
      gunSat.oversample = '2x';

      const gunFilter = ctx.createBiquadFilter();
      gunFilter.type = 'lowpass';
      gunFilter.frequency.value = 6400;
      gunFilter.Q.value = 0.65;
      const gunBus = ctx.createGain();
      gunBus.gain.value = 1;
      gunBus.connect(gunSat);
      gunSat.connect(gunFilter);
      gunFilter.connect(sfxBus);

      // 击杀音总线：不进闪避，独立音量控制（settings.killVolume），单独送一路混响
      const killBus = ctx.createGain();
      killBus.gain.value = this.killVolume;
      killBus.connect(master);

      const verb = ctx.createConvolver();
      verb.buffer = this._makeIR(2.0, 2.8);
      verb.connect(master);

      this.ctx = ctx;
      this.master = master;
      this.comp = comp;
      this.sfxBus = sfxBus;
      this.gunBus = gunBus;
      this.killBus = killBus;
      this.verb = verb;
      this._noise = this._makeNoise(0.4);

      // 状态被动变化（系统挂起 / 恢复）时同步标志位
      if (ctx.addEventListener) {
        ctx.addEventListener('statechange', () => {
          if (this.ctx === ctx) this._sync(ctx.state === 'running');
        });
      }

      this._prime();
      // resume 交给调用方 ensureRunning() 统一做，这里不再重复发一次
      return true;
    } catch {
      this._buildFails += 1;
      this.ctx = null;
      this.master = null;
      this.sfxBus = null;
      this.gunBus = null;
      this.killBus = null;
      this.verb = null;
      return false;
    }
  }

  /** 播一个 1 sample 的静音 buffer：iOS 上能把输出通路真正"点亮"的经典手法 */
  _prime() {
    try {
      const buf = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch { /* 忽略 */ }
  }

  _makeNoise(seconds) {
    const rate = this.ctx.sampleRate;
    const buffer = this.ctx.createBuffer(1, Math.floor(rate * seconds), rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  _t() { return this.ctx.currentTime; }

  /** 取总线：gun（低通枪声） / kill（击杀音，不闪避） / sfx（其余） */
  _out(bus) {
    if (!this.ctx) return this.master;
    if (bus === 'kill') return this.killBus || this.master;
    if (bus === 'gun') return this.gunBus || this.sfxBus || this.master;
    return this.sfxBus || this.master;
  }

  /**
   * v0.12.35：更新 Web Audio 听者（玩家）的位置与朝向 —— HRTF 空间音效的基准。
   * 由 Game 主循环每帧调用，坐标/前向与世界坐标一致。
   * @param {number} x,y,z   玩家世界坐标
   * @param {number} yaw     玩家朝向（弧度，0 指向 -Z；forward=(-sin yaw, 0, -cos yaw)）
   */
  setListener(x, y, z, yaw = 0) {
    if (!this._ready()) return;
    // v2.1.1：缓存听者位置，供远距枪声/脚步做距离衰减兜底（未显式传 dist 时）
    this._lisX = x; this._lisY = y; this._lisZ = z;
    const L = this.ctx.listener;
    const t = this._t();
    const fx = -Math.sin(yaw || 0), fz = -Math.cos(yaw || 0);
    try {
      // 现代 API：AudioParam（可平滑），旧 API：setPosition/setOrientation
      if (L.positionX) {
        L.positionX.setValueAtTime(x, t);
        L.positionY.setValueAtTime(y, t);
        L.positionZ.setValueAtTime(z, t);
        L.forwardX.setValueAtTime(fx, t);
        L.forwardY.setValueAtTime(0, t);
        L.forwardZ.setValueAtTime(fz, t);
        L.upX.setValueAtTime(0, t);
        L.upY.setValueAtTime(1, t);
        L.upZ.setValueAtTime(0, t);
      } else if (L.setPosition) {
        L.setPosition(x, y, z);
        L.setOrientation(fx, 0, fz, 0, 1, 0);
      }
    } catch { /* 某些 WebView 只实现一半 API，忽略即可 */ }
  }

  /**
   * v0.12.35：为一次性 3D 声源取一个 HRTF PannerNode，连到指定总线。
   * v2.1.3 内存泄漏修复：旧实现每次脚步/敌枪都 createPanner() 且从不 disconnect ——
   *   HRTF 节点非常重，长时间对局里每秒创建几十个，AudioContext 节点数爆炸，
   *   表现为"画面不卡但音效越来越卡、最后没声"。
   * 现改为固定对象池（PANNER_POOL_SIZE 个）轮转复用：
   *   · 取一个空闲（或超时回收）的 Panner，重设位置、按需重连总线；
   *   · 池满时抢最旧的一个直接复用（重负载下偶尔声像抢夺可接受）；
   *   · 节点常驻不销毁，零 GC 压力。
   */
  _spatialPanner(x, y, z, bus = 'sfx') {
    if (!this.ctx || !this.ctx.createPanner) return null;
    try {
      const now = this._t();
      // 惰性建池：首次使用时一次建齐，之后零创建
      if (!this._pannerPool) {
        this._pannerPool = [];
        for (let i = 0; i < AudioManager.PANNER_POOL_SIZE; i++) {
          const p = this.ctx.createPanner();
          p.panningModel = 'HRTF';
          p.distanceModel = 'inverse';
          p.refDistance = 2.6;
          p.maxDistance = 60;
          p.rolloffFactor = 1.0;
          this._pannerPool.push({ p, bus: null, busyUntil: 0 });
        }
      }
      const pool = this._pannerPool;
      let slot = null;
      let oldest = pool[0];
      for (const s of pool) {
        if (s.busyUntil <= now) { slot = s; break; }   // 空闲直接用
        if (s.busyUntil < oldest.busyUntil) oldest = s;
      }
      if (!slot) slot = oldest;                        // 池满：抢最旧的一个
      const p = slot.p;
      if (slot.bus !== bus) {                          // 总线变了才重连（避免频繁 disconnect/connect）
        try { p.disconnect(); } catch { /* ignore */ }
        p.connect(this._out(bus));
        slot.bus = bus;
      }
      if (p.positionX) {
        p.positionX.setValueAtTime(x, now);
        p.positionY.setValueAtTime(y, now);
        p.positionZ.setValueAtTime(z, now);
      } else if (p.setPosition) {
        p.setPosition(x, y, z);
      }
      slot.busyUntil = now + AudioManager.PANNER_HOLD; // 2.4s 后可被复用（最长音效 1.4s + 余量）
      return p;
    } catch { return null; }
  }

  /**
   * v2.1.3：一次性节点链「用完即断」。
   * 等源节点 stop 后（或 immediate 最长保护时间后）把整条链 disconnect，
   * 防止 BufferSource/Oscillator 结束后节点仍挂在音频图上越积越多。
   */
  _autoDc(node, list = []) {
    try {
      node.onended = () => {
        for (const n of list) { try { n.disconnect(); } catch { /* ignore */ } }
      };
      // 双保险：部分浏览器 onended 可能不触发（如循环缓冲），按最长时长强制回收
      setTimeout(() => {
        try { node.onended = null; } catch { /* ignore */ }
        for (const n of list) { try { n.disconnect(); } catch { /* ignore */ } }
      }, 4000);
    } catch { /* ignore */ }
  }

  /**
   * 生成混响脉冲响应（程序化，零素材）：指数衰减的立体声噪声。
   * 2.0s / decay 2.8 听起来像一间大而硬的空间，正好托住紫金那种玻璃叮的尾音。
   */
  _makeIR(seconds = 2.0, decay = 2.8) {
    const rate = this.ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const buf = this.ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const data = buf.getChannelData(c);
      for (let i = 0; i < len; i++) {
        const t = i / len;
        // 前 4ms 淡入，避免混响起头"啪"一声
        const fadeIn = Math.min(1, i / (rate * 0.004));
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * fadeIn;
      }
    }
    return buf;
  }

  /**
   * 音效闪避（Audio Ducking）—— 这套反馈系统的核心。
   * 击杀音落下的同一瞬间，把 sfxBus（枪声、换弹、脚步、环境）在 25ms 内压到
   * amount（默认按皮肤给 0.13~0.18 ≈ −16~−18dB），保 hold 秒后用 450ms 平滑抬回。
   * 只有 killBus 不参与闪避，所以击杀音是唯一"满音量"的东西。
   */
  duck(amount = 0.15, hold = 0.4) {
    if (!this.ctx || !this.sfxBus) return;
    const t = this._t();
    const g = this.sfxBus.gain;
    const now = Math.max(0.0001, Math.min(1, g.value));
    g.cancelScheduledValues(t);
    g.setValueAtTime(now, t);
    g.linearRampToValueAtTime(amount, t + 0.015);          // 15ms 极速闪避下压
    g.setValueAtTime(amount, t + 0.015 + hold);            // 保持压低，让击杀音清晰穿透
    g.linearRampToValueAtTime(1, t + 0.015 + hold + 0.42); // 420ms 平滑恢复
    this._duckUntil = t + 0.015 + hold + 0.42;
  }

  /**
   * 击杀瞬间再核对一次装备：商城刚买完就进对局、或局内换装，
   * 都保证用的是"当前装备"的配方，不出现串味 / 旧皮肤。
   */
  _resolveSkin() {
    if (typeof this.skinProvider !== 'function') return;
    try {
      const id = this.skinProvider();
      if (id && id !== this.skinId && SOUND_SKINS[id]) this.setSkin(id);
    } catch { /* 读装备失败不影响发声 */ }
  }

  /* ------------------------------ 枪声 ------------------------------ */

  /**
   * 按武器类别分家的枪声（Web Audio 程序化合成，零音频资源）。
   *   AR      中频"哒"      —— 2.2k 瞬态 + 1.1k→320 噪声体 + 165→62Hz，脆、短；
   *   LMG     低频"咚"      —— 780→150 厚体 + 30Hz sub + 弹链金属哗啦，比 AR 沉一个八度；
   *   SR      震耳"砰——"   —— 0.6s 主体 + 两段延迟回响，尾音 1.3s；
   *   SHOTGUN 闷雷"轰"      —— 20Hz 级 sub 爆发 + 520→90 宽低频体，0.5s 低鸣；
   *   SMG     尖锐"嗒嗒嗒" —— 极高频短噪声 + 极少低频。
   * @param {string} category 武器类别（Weapons.js 的 spec.category）
   */
  shoot(category = 'AR', opts = {}) {
    if (!this._ready()) return;
    if (opts && opts.suppressed) return this._shootSuppressed(category);
    switch (category) {
      case 'SR': return this._shootSR();
      case 'SHOTGUN': return this._shootShotgun();
      case 'SMG': return this._shootSMG();
      case 'LMG': return this._shootLMG();
      case 'PISTOL': return this._shootPistol();
      default: return this._shootAR();
    }
  }

  /** 消音器专属开火配方：紧致高频气声"噗嗤" + 金属枪机复进咔哒，消除外放爆鸣 */
  _shootSuppressed(category = 'AR') {
    const ctx = this.ctx;
    const t = this._t();
    const heavy = category === 'SR' || category === 'LMG' || category === 'SHOTGUN';
    const pitch = 0.94 + Math.random() * 0.12;

    const air = ctx.createBufferSource();
    air.buffer = this._noise;
    air.playbackRate.value = (heavy ? 0.85 : 1.15) * pitch;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime((heavy ? 1800 : 2800) * pitch, t);
    bp.frequency.exponentialRampToValueAtTime(520, t + 0.065);
    bp.Q.value = 1.3;
    const ag = ctx.createGain();
    ag.gain.setValueAtTime(heavy ? 0.52 : 0.40, t);
    ag.gain.exponentialRampToValueAtTime(0.001, t + 0.075);
    air.connect(bp).connect(ag).connect(this._out('gun'));
    air.start(t);
    air.stop(t + 0.08);
    this._autoDc(air, [bp, ag]);

    const sub = ctx.createOscillator();
    const sg = ctx.createGain();
    sub.type = 'triangle';
    sub.frequency.setValueAtTime(heavy ? 115 : 155, t);
    sub.frequency.exponentialRampToValueAtTime(42, t + 0.07);
    sg.gain.setValueAtTime(heavy ? 0.48 : 0.30, t);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
    sub.connect(sg).connect(this._out('gun'));
    sub.start(t);
    sub.stop(t + 0.09);

    // 枪机机械咔哒
    this._click(0.025, 2400 * pitch, 0.22, 0.018);
  }

  /** 手枪专属：干脆利落的短促中高频爆鸣 + 滑套金属回弹 */
  _shootPistol() {
    const ctx = this.ctx;
    const t = this._t();
    const pitch = 0.95 + Math.random() * 0.1;

    const snap = ctx.createBufferSource();
    snap.buffer = this._noise;
    snap.playbackRate.value = 1.1 * pitch;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(2800 * pitch, t);
    bp.frequency.exponentialRampToValueAtTime(750, t + 0.05);
    bp.Q.value = 0.85;
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(0.72, t);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.065);
    snap.connect(bp).connect(sg).connect(this._out('gun'));
    snap.start(t);
    snap.stop(t + 0.075);
    this._autoDc(snap, [bp, sg]);

    const punch = ctx.createOscillator();
    const pg = ctx.createGain();
    punch.type = 'sine';
    punch.frequency.setValueAtTime(220 * pitch, t);
    punch.frequency.exponentialRampToValueAtTime(68, t + 0.065);
    pg.gain.setValueAtTime(0.55, t);
    pg.gain.exponentialRampToValueAtTime(0.001, t + 0.075);
    punch.connect(pg).connect(this._out('gun'));
    punch.start(t);
    punch.stop(t + 0.085);

    this._click(0.022, 3100 * pitch, 0.24, 0.028);
  }

  /**
   * v0.12.31 四类枪声重做：频段与包络彻底分开，混在一起也能一耳朵听出是谁在开枪。
   *   步枪 AR   ：中频"哒"—— 2.2k 瞬态 + 1.1k→320 噪声体 + 165→62Hz 短低频，0.13s 收尾；
   *   机枪 LMG  ：低频"咚"—— 体更厚（780→150）、sub 压到 30Hz、多一层弹链金属哗啦 + 0.35s 余震；
   *   霰弹 SG   ：闷雷"轰"—— 1.35 增益的 20Hz 级 sub 爆发 + 520→90 宽低频体，0.5s 低鸣尾；
   *   狙击 SR   ：震耳"砰——"—— 0.6s 主体 + 两段延迟空间回响（0.16s / 0.38s），尾音拖到 1.3s。
   */
  _shootAR() {
    const ctx = this.ctx;
    const t = this._t();
    const pitch = 0.94 + Math.random() * 0.12;

    // ① 枪口瞬态：中高频带通，负责"脆"
    const crack = ctx.createBufferSource();
    crack.buffer = this._noise;
    crack.playbackRate.value = pitch;
    const cbp = ctx.createBiquadFilter();
    cbp.type = 'bandpass';
    cbp.frequency.setValueAtTime(2200 * pitch, t);
    cbp.frequency.exponentialRampToValueAtTime(900, t + 0.045);
    cbp.Q.value = 0.9;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.68, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.055);
    crack.connect(cbp).connect(cg).connect(this._out('gun'));
    crack.start(t);
    crack.stop(t + 0.06);
    this._autoDc(crack, [cbp, cg]);

    // ② 枪身：低通噪声 1.1k→320，0.12s —— 步枪的"实体感"
    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    src.playbackRate.value = 0.85 * pitch;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1100 * pitch, t);
    lp.frequency.exponentialRampToValueAtTime(320, t + 0.11);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.74, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
    src.connect(lp).connect(g).connect(this._out('gun'));
    src.start(t);
    src.stop(t + 0.14);
    this._autoDc(src, [lp, g]);

    // ③ 低频：165→62Hz，只给一点胸腔感，多了就糊成机枪
    const sub = ctx.createOscillator();
    const sg = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(165, t);
    sub.frequency.exponentialRampToValueAtTime(62, t + 0.09);
    sg.gain.setValueAtTime(0.5, t);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
    sub.connect(sg).connect(this._out('gun'));
    sub.start(t);
    sub.stop(t + 0.11);
  }

  /**
   * 轻机枪：比步枪更低、更厚、更长。
   * 三层叠加 —— 厚噪声体（780→150）+ 30Hz 级 sub 重锤 + 弹链金属哗啦，
   * 打起来是"咚·咚·咚"的压迫感，和步枪的"哒"完全不会混。
   */
  _shootLMG() {
    const ctx = this.ctx;
    const t = this._t();
    const pitch = 0.9 + Math.random() * 0.1;

    // ① 瞬态收窄收轻：机枪的高频不该"脆"，否则听起来还是步枪
    const crack = ctx.createBufferSource();
    crack.buffer = this._noise;
    crack.playbackRate.value = pitch * 0.8;
    const cbp = ctx.createBiquadFilter();
    cbp.type = 'bandpass';
    cbp.frequency.setValueAtTime(1200 * pitch, t);
    cbp.frequency.exponentialRampToValueAtTime(420, t + 0.05);
    cbp.Q.value = 0.7;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.34, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    crack.connect(cbp).connect(cg).connect(this._out('gun'));
    crack.start(t);
    crack.stop(t + 0.07);
    this._autoDc(crack, [cbp, cg]);

    // ② 主体：低通 780→150、0.26s —— 比步枪低一个八度、拖三倍时长
    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    src.playbackRate.value = 0.58 * pitch;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(780 * pitch, t);
    lp.frequency.exponentialRampToValueAtTime(150, t + 0.24);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.95, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.27);
    src.connect(lp).connect(g).connect(this._out('gun'));
    src.start(t);
    src.stop(t + 0.28);
    this._autoDc(src, [lp, g]);

    // ③ Sub 重锤：92→30Hz，0.28s，音量比步枪大一倍多 —— "厚"的来源
    const sub = ctx.createOscillator();
    const sg = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(92 * pitch, t);
    sub.frequency.exponentialRampToValueAtTime(30, t + 0.26);
    sg.gain.setValueAtTime(1.15, t);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    sub.connect(sg).connect(this._out('gun'));
    sub.start(t);
    sub.stop(t + 0.32);

    // ④ 弹链金属哗啦：260Hz 窄带 Q=3 的一点机械噪，给"机枪"专属辨识度
    const belt = ctx.createBufferSource();
    belt.buffer = this._noise;
    belt.playbackRate.value = 1.1;
    const bbp = ctx.createBiquadFilter();
    bbp.type = 'bandpass';
    bbp.frequency.setValueAtTime(300, t + 0.03);
    bbp.frequency.exponentialRampToValueAtTime(180, t + 0.13);
    bbp.Q.value = 3.2;
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0.0001, t);
    bg.gain.exponentialRampToValueAtTime(0.3, t + 0.035);
    bg.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    belt.connect(bbp).connect(bg).connect(this._out('gun'));
    belt.start(t + 0.02);
    belt.stop(t + 0.16);
    this._autoDc(belt, [bbp, bg]);

    // ⑤ 余震：延迟 0.08s 的低频扩散，让"咚"有落地感
    const tail = ctx.createBufferSource();
    tail.buffer = this._noise;
    tail.playbackRate.value = 0.36;
    const tlp = ctx.createBiquadFilter();
    tlp.type = 'lowpass';
    tlp.frequency.setValueAtTime(300, t + 0.08);
    tlp.frequency.exponentialRampToValueAtTime(90, t + 0.4);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.0001, t + 0.07);
    tg.gain.exponentialRampToValueAtTime(0.32, t + 0.12);
    tg.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
    tail.connect(tlp).connect(tg).connect(this._out('gun'));
    tail.start(t + 0.07);
    tail.stop(t + 0.44);
    this._autoDc(tail, [tlp, tg]);
  }

  /**
   * 狙击枪：震耳欲聋的"砰——"，主体 0.6s + 两段延迟回响（0.16s / 0.38s），
   * 总尾音拖到 1.3s 左右，像在空场里放了一炮。
   */
  _shootSR() {
    const ctx = this.ctx;
    const t = this._t();
    const pitch = 0.94 + Math.random() * 0.1;

    // ① 出膛瞬态：一小声撕裂感的高频"啪"
    const crack = ctx.createBufferSource();
    crack.buffer = this._noise;
    const cbp = ctx.createBiquadFilter();
    cbp.type = 'bandpass';
    cbp.frequency.setValueAtTime(2600 * pitch, t);
    cbp.frequency.exponentialRampToValueAtTime(700, t + 0.05);
    cbp.Q.value = 0.8;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.6, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    crack.connect(cbp).connect(cg).connect(this._out('gun'));
    crack.start(t);
    crack.stop(t + 0.07);
    this._autoDc(crack, [cbp, cg]);

    // ② 主体轰鸣：低通 900→120，0.55s
    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    src.playbackRate.value = 0.5;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(120, t + 0.52);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.9, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.58);
    src.connect(lp).connect(g).connect(this._out('gun'));
    src.start(t);
    src.stop(t + 0.6);
    this._autoDc(src, [lp, g]);

    // ③ 极低频重锤：70→22Hz 跨 0.5s，胸腔共振
    const sub = ctx.createOscillator();
    const sg = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(70, t);
    sub.frequency.exponentialRampToValueAtTime(22, t + 0.5);
    sg.gain.setValueAtTime(1.2, t);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    sub.connect(sg).connect(this._out('gun'));
    sub.start(t);
    sub.stop(t + 0.58);

    // ④ 第一段回响：0.16s 后出现，中等强度
    const echo = (delay, rate, dur, vol, f0, f1) => {
      const n = ctx.createBufferSource();
      n.buffer = this._noise;
      n.playbackRate.value = rate;
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(f0, t + delay);
      f.frequency.exponentialRampToValueAtTime(f1, t + delay + dur);
      const gg = ctx.createGain();
      gg.gain.setValueAtTime(0.0001, t + delay - 0.01);
      gg.gain.exponentialRampToValueAtTime(vol, t + delay + 0.03);
      gg.gain.exponentialRampToValueAtTime(0.001, t + delay + dur);
      n.connect(f).connect(gg).connect(this._out('gun'));
      n.start(t + delay);
      n.stop(t + delay + dur + 0.02);
      this._autoDc(n, [f, gg]);
    };
    echo(0.16, 0.42, 0.6, 0.5, 520, 90);
    // ⑤ 第二段更远的回响：0.38s 后才来，更闷更轻 —— 空间深度就在这一层
    echo(0.38, 0.32, 0.9, 0.34, 400, 70);
  }

  /**
   * 霰弹枪：短促、沉闷的一记"轰"。
   * 全部能量压在 20~520Hz：20Hz 级 sub 直接拉满，配合 520→90 的宽低频体，
   * 高频只留 0.012s 一丝定位声，绝不允许出现"啪"的塑料味。
   */
  _shootShotgun() {
    const ctx = this.ctx;
    const t = this._t();
    const pitch = 0.92 + Math.random() * 0.12;

    // ① 极短高频瞬态：仅 0.012s，给枪口一个方向感
    const crack = ctx.createBufferSource();
    crack.buffer = this._noise;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 4200;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.2, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.012);
    crack.connect(hp).connect(cg).connect(this._out('gun'));
    crack.start(t);
    crack.stop(t + 0.015);
    this._autoDc(crack, [hp, cg]);

    // ② Sub 爆发：62→20Hz，1.35 增益 —— "轰"的全部重量
    const sub = ctx.createOscillator();
    const sg = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(62 * pitch, t);
    sub.frequency.exponentialRampToValueAtTime(20, t + 0.24);
    sg.gain.setValueAtTime(1.35, t);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.27);
    sub.connect(sg).connect(this._out('gun'));
    sub.start(t);
    sub.stop(t + 0.29);

    // ③ 低频体：520→90，0.3s，宽而闷
    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    src.playbackRate.value = 0.45;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(520 * pitch, t);
    lp.frequency.exponentialRampToValueAtTime(90, t + 0.28);
    const g = ctx.createGain();
    g.gain.setValueAtTime(1.15, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    src.connect(lp).connect(g).connect(this._out('gun'));
    src.start(t);
    src.stop(t + 0.32);
    this._autoDc(src, [lp, g]);

    // ④ 中低频"胸口一拳"：250Hz 窄一点，让"轰"有实体
    const punch = ctx.createBufferSource();
    punch.buffer = this._noise;
    punch.playbackRate.value = 0.7;
    const pbp = ctx.createBiquadFilter();
    pbp.type = 'bandpass';
    pbp.frequency.setValueAtTime(250, t);
    pbp.frequency.exponentialRampToValueAtTime(120, t + 0.1);
    pbp.Q.value = 1.4;
    const pg = ctx.createGain();
    pg.gain.setValueAtTime(0.6, t);
    pg.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    punch.connect(pbp).connect(pg).connect(this._out('gun'));
    punch.start(t);
    punch.stop(t + 0.13);
    this._autoDc(punch, [pbp, pg]);

    // ⑤ 低鸣尾：0.1s 后扩散的低频回响，0.5s 内散尽
    const tail = ctx.createBufferSource();
    tail.buffer = this._noise;
    tail.playbackRate.value = 0.32;
    const tlp = ctx.createBiquadFilter();
    tlp.type = 'lowpass';
    tlp.frequency.setValueAtTime(260, t + 0.1);
    tlp.frequency.exponentialRampToValueAtTime(60, t + 0.55);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.0001, t + 0.09);
    tg.gain.exponentialRampToValueAtTime(0.34, t + 0.14);
    tg.gain.exponentialRampToValueAtTime(0.001, t + 0.57);
    tail.connect(tlp).connect(tg).connect(this._out('gun'));
    tail.start(t + 0.09);
    tail.stop(t + 0.58);
    this._autoDc(tail, [tlp, tg]);
  }

  /** 冲锋枪：极高频短噪声 + 极少低频，尖锐极快的"嗒嗒嗒" */
  _shootSMG() {
    const ctx = this.ctx;
    const t = this._t();
    const pitch = 1.0 + Math.random() * 0.2;

    // 极高频短噪声：带通 3200→1500，只有 0.04s
    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    src.playbackRate.value = pitch;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3200 * pitch, t);
    bp.frequency.exponentialRampToValueAtTime(1500, t + 0.04);
    bp.Q.value = 1.2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.52, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    src.connect(bp).connect(g).connect(this._out('gun'));
    src.start(t);
    src.stop(t + 0.06);
    this._autoDc(src, [bp, g]);

    // 极少低频：轻轻一点"垫底"，不抢高频的锐利感
    const osc = ctx.createOscillator();
    const og = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(190, t);
    osc.frequency.exponentialRampToValueAtTime(80, t + 0.035);
    og.gain.setValueAtTime(0.14, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
    osc.connect(og).connect(this._out('gun'));
    osc.start(t);
    osc.stop(t + 0.05);
  }

  /**
   * 空仓挂机：打空弹匣的清脆"咔哒"双响（枪机后挂到位 + 撞针空击）。
   * v0.12.16：高频音量与穿透力大幅提高 —— 再用一层 highpass 噪声叠出金属"呲"的泛音，
   *           枪声再大也能从混音里钻出来，明确听出"空仓了、该换弹"。
   */
  dry() {
    if (!this._ready()) return;
    this._click(0.085, 3200, 0.92);                                          // 撞针空击：高频主响
    this._noiseHit({ type: 'highpass', freq: 5200, dur: 0.10, vol: 0.34 });   // 金属泛音，穿透枪声
    this._click(0.075, 1900, 0.66, 0.055);                                   // 枪机后挂到位
    this._noiseHit({ type: 'bandpass', freq: 2600, dur: 0.09, vol: 0.22, delay: 0.055 });
    this._tone({ freq: 880, freqEnd: 420, wave: 'triangle', dur: 0.13, vol: 0.3, delay: 0.05 });
    this._click(0.05, 4100, 0.42, 0.15);                                     // 尾部高频余响
  }

  /** 检视武器：轻快的机械翻动声（几声错落的机括 + 一点金属尾音） */
  inspect() {
    if (!this._ready()) return;
    this._click(0.04, 1800, 0.1);
    this._click(0.05, 1200, 0.09, 0.11);
    this._click(0.04, 2200, 0.08, 0.24);
    this._tone({ freq: 1400, freqEnd: 900, wave: 'triangle', dur: 0.06, vol: 0.05, delay: 0.28 });
  }

  /**
   * 栓动狙击拉栓（v0.12.16 重做）：拆成「后拉 / 前推」两段，供动画卡点分别触发 ——
   *   后拉 = 拉机柄到位的一声清脆金属撞击 + 高频摩擦；
   *   前推 = 枪机闭锁的沉闷"咔哒"。两段音高、质感区分明显，配合加长的拉栓动画更有机械感。
   */
  boltPull() {
    if (!this._ready()) return;
    // v0.12.20：拉栓"咔嚓"——干脆的高频金属撞击 + 一声低频机括重量 + 短促摩擦尾音
    this._click(0.055, 3400, 0.72);                                          // 拉机柄撞击：更脆更短
    this._tone({ freq: 1200, freqEnd: 620, wave: 'triangle', dur: 0.045, vol: 0.24 }); // 金属"嚓"的本体
    this._tone({ freq: 220, freqEnd: 95, wave: 'sine', dur: 0.12, vol: 0.3 });          // 机括后拉的重量感
    this._noiseHit({ type: 'highpass', freq: 4800, dur: 0.09, vol: 0.26, delay: 0.01 }); // 短促金属摩擦（收短）
  }

  boltPush() {
    if (!this._ready()) return;
    // v0.12.20：枪机前推闭锁——沉重前推 + 干脆"咔嗒"闭锁到位（机械感拉满）
    this._tone({ freq: 180, freqEnd: 80, wave: 'sine', dur: 0.1, vol: 0.34 });          // 前推的重量
    this._click(0.06, 1600, 0.6, 0.02);                                      // 枪机前推到位
    this._click(0.04, 3800, 0.66, 0.055);                                    // 闭锁"咔嗒"高频脆响（更干脆）
    this._tone({ freq: 900, freqEnd: 420, wave: 'triangle', dur: 0.04, vol: 0.2, delay: 0.055 }); // 闭锁金属共鸣
    this._noiseHit({ type: 'bandpass', freq: 2800, dur: 0.06, vol: 0.18, delay: 0.05 });
  }

  /** 兼容旧调用：完整一记拉栓（后拉 + 延时前推） */
  bolt() {
    if (!this._ready()) return;
    this.boltPull();
    this._click(0.06, 3000, 0.44, 0.30);
    this._click(0.07, 1500, 0.4, 0.36);
    this._tone({ freq: 280, freqEnd: 150, wave: 'triangle', dur: 0.11, vol: 0.14, delay: 0.31 });
  }

  /* ------------------------ 开局程序化音效（v0.12） ------------------------ */

  /**
   * 开局拉栓"嘎啦"：清脆的三段金属机括（拉机柄后拉 + 阻铁咬合 + 前推复位），
   * GO 解锁瞬间播放，配合枪模一次极短后坐。
   */
  deployBolt() {
    if (!this._ready()) return;
    this._click(0.05, 2400, 0.2);
    this._click(0.045, 1500, 0.16, 0.09);
    this._click(0.06, 3000, 0.18, 0.16);
    this._tone({ freq: 480, freqEnd: 240, wave: 'square', dur: 0.05, vol: 0.06, delay: 0.155 });
  }

  /** 倒计时"滴"：3/2/1 每秒一声高频短促提示 */
  countdownTick() {
    if (!this._ready()) return;
    this._tone({ freq: 1320, wave: 'sine', dur: 0.09, vol: 0.14 });
    this._tone({ freq: 1980, wave: 'sine', dur: 0.05, vol: 0.05, delay: 0.005 });
  }

  /** GO 长重音：解锁瞬间一声"滴——"长音 + 低频加重 */
  countdownGo() {
    if (!this._ready()) return;
    this._tone({ freq: 1180, wave: 'sine', dur: 0.42, vol: 0.18 });
    this._tone({ freq: 1770, wave: 'sine', dur: 0.3, vol: 0.08, delay: 0.02 });
    this._tone({ freq: 300, freqEnd: 150, wave: 'triangle', dur: 0.28, vol: 0.14 });
  }

  /**
   * 近战破空声：刀刃扫过的高频噪声 + 一点金属尾音。
   * @param {boolean} heavy 是否重击（终结段）
   * @param {number} weight 刀重 0~1：越重越低沉、越长、越闷，越轻越清脆
   */
  melee(heavy = false, weight = 0.5) {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const t = this._t();
    const w = Math.max(0, Math.min(1, Number(weight) || 0));

    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    // 重刀噪声扫得更慢（听感更沉），轻刀更快（更脆）
    src.playbackRate.value = (heavy ? 1.35 : 1.05) * (1.15 - w * 0.45);

    const dur = (heavy ? 0.09 : 0.16) * (1 + w * 0.95);
    const f0 = (heavy ? 2600 : 1500) * (1.2 - w * 0.55);
    const f1 = (heavy ? 900 : 420) * (1.1 - w * 0.5);

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(f1, t + dur);
    bp.Q.value = 1.1;

    const g = ctx.createGain();
    g.gain.setValueAtTime((heavy ? 0.22 : 0.17) * (1 + w * 0.22), t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur * 1.2);

    src.connect(bp).connect(g).connect(this._out('sfx'));
    src.start(t);
    src.stop(t + dur * 1.25);
    this._autoDc(src, [bp, g]);

    // 轻刀补一点金属"叮"，重刀补一记低频闷响（砍刀劈下去的沉重感）
    if (w < 0.6) {
      this._tone({ freq: 1750, freqEnd: 1100, wave: 'triangle', dur: 0.07, vol: 0.05 * (1.1 - w), delay: 0.01 });
    } else {
      this._tone({ freq: 130, freqEnd: 48, wave: 'sine', dur: 0.16, vol: 0.07 * w, delay: 0.01 });
      this._tone({ freq: 2100, freqEnd: 700, wave: 'triangle', dur: 0.06, vol: 0.03, delay: 0.02 });
    }
  }

  /* --------------------------- 击杀反馈（皮肤） --------------------------- */

  /**
   * 击杀入口 —— 整套反馈的核心一次调用。
   * 顺序（全部同步，同一帧内完成，绝不 setTimeout）：
   *   1. 核对当前装备的皮肤（刚买完立刻用得上，不串味）；
   *   2. 立刻闪避：25ms 内把枪声/环境压到 skin.duck（≈ −18dB），尾音独占；
   *   3. 击杀音全部走 kill 总线（不吃闪避），并按 skin.reverb 送混响；
   *   4. 爆头版整体再提 12% 音量、基频更高、衰减更短 —— 比普通击杀更尖更响。
   */
  kill(headshot = false) {
    if (!this._ready()) return;
    this._resolveSkin();
    const skin = this.skin || SOUND_SKINS.default;
    const key = headshot ? 'headshot' : 'kill';
    const cue = skin[key] || SOUND_SKINS.default[key];
    if (!cue) return;

    // 连杀升调（4.5s 内连续击杀逐级升调，永不漏播、越杀越爽）
    const now = performance.now();
    this._killStreak = (now - this._lastKillTime < 4500) ? Math.min(5, this._killStreak + 1) : 1;
    this._lastKillTime = now;
    const streakMul = [1.0, 1.0, 1.08, 1.17, 1.27, 1.38][this._killStreak] || 1.0;

    // ① 强力闪避（Audio Ducking）：爆头压得更深、保持更久，让击杀音清晰穿透枪林弹雨
    const duckAmt = (skin.duck ?? 0.14) * (headshot ? 0.72 : 1.0);
    this.duck(duckAmt, (skin.duckHold ?? 0.40) + (headshot ? 0.08 : 0));

    // ② 发声：全走独立 killBus（吃 killVolume，不吃闪避）+ 空间混响
    const verb = skin.reverb ?? 0.25;
    const gain = headshot ? 1.18 : 1.0;
    for (const tone of cue.tones || []) {
      // 低频下潜保持原音高保证厚度，中高频旋律/钟鸣随连杀升调
      const pitchShift = (tone.freq && tone.freq >= 500) ? streakMul : 1.0;
      this._tone({
        ...tone,
        freq: tone.freq ? tone.freq * pitchShift : tone.freq,
        freqEnd: tone.freqEnd ? tone.freqEnd * pitchShift : tone.freqEnd,
        vol: (tone.vol ?? 0.2) * gain,
        bus: 'kill',
        verb,
      });
    }
    if (cue.noise) {
      this._noiseHit({ ...cue.noise, vol: (cue.noise.vol ?? 0.05) * gain, bus: 'kill', verb: verb * 0.85 });
    }
  }

  /**
   * 击中（未击杀）反馈：Hitmarker 的听觉部分。
   * 只是"确认命中"，所以极短、干脆，全部落在 1.8~4kHz —— 与枪声的中低频错开，
   * 连发时也能一粒一粒听清；爆头版更高更亮，但不闪避（避免一直压枪声）。
   */
  hit(headshot = false) {
    if (!this._ready()) return;
    if (headshot) {
      this._tone({ freq: 3600, wave: 'sine', dur: 0.075, vol: 0.15 });
      this._tone({ freq: 5200, wave: 'sine', dur: 0.11, vol: 0.09, delay: 0.012 });
      this._noiseHit({ type: 'highpass', freq: 7500, dur: 0.02, vol: 0.06 });
    } else {
      this._tone({ freq: 3000, wave: 'sine', dur: 0.05, vol: 0.11 });
      this._tone({ freq: 3900, wave: 'sine', dur: 0.045, vol: 0.05, delay: 0.01 });
    }
  }

  /** 子弹打穿木箱：木头碎裂的低频闷响，和打在水泥上的脆响区分开 */
  penetrate() {
    if (!this._ready()) return;
    this._noiseHit({ type: 'lowpass', freq: 1400, dur: 0.08, vol: 0.045 });
    this._blip(320, 0.05, 0.05);
  }

  /* --------------------------- 基础动作音效 --------------------------- */

  /**
   * 换弹开始：弹匣卡笋释放"咔" + 弹匣滑出的金属摩擦声。
   * v0.12.7：按武器类别调音 —— SR/霰弹的弹匣更大更沉，机括声更低更重。
   * @param {string} category 武器类别
   */
  /** v2.0.0 推翻重做换弹开始音效：金属卡笋释放 + 弹匣滑出摩擦 + 战术装具微响 */
  reloadStart(category = 'AR') {
    if (!this._ready()) return;
    const heavy = category === 'SR' || category === 'SHOTGUN' || category === 'LMG';
    // 1) 干脆的金属弹匣释放钮"咔哒"
    this._click(0.032, heavy ? 1150 : 1650, 0.72, 0.0);
    this._tone({ freq: heavy ? 420 : 580, freqEnd: 190, wave: 'triangle', dur: 0.055, vol: 0.26, delay: 0.012 });
    // 2) 弹匣沿弹匣井滑出的金属丝滑摩擦声
    this._noiseHit({ type: 'bandpass', freq: heavy ? 780 : 1180, dur: 0.22, vol: 0.46, delay: 0.045 });
    this._noiseHit({ type: 'highpass', freq: 3400, dur: 0.11, vol: 0.20, delay: 0.08 });
    // 3) 脱离瞬间清脆尾音
    this._click(0.04, heavy ? 760 : 1080, 0.48, 0.23);
  }

  /** v2.0.0 推翻重做换弹完成音效：插入卡位 → 掌拍实低频闷响 → 双段金属拉栓上膛（咔-嚓！） */
  reloadEnd(category = 'AR') {
    if (!this._ready()) return;
    const heavy = category === 'SR' || category === 'SHOTGUN' || category === 'LMG';
    // 1) 弹匣滑入 + 锁舌咬合清脆金属声
    this._noiseHit({ type: 'bandpass', freq: heavy ? 1050 : 1550, dur: 0.10, vol: 0.42, delay: 0.0 });
    this._click(0.045, heavy ? 1450 : 2100, 0.76, 0.04);
    // 2) 用力拍实弹匣：胸腔低频闷击 + 枪身金属共振
    this._tone({ freq: heavy ? 135 : 175, freqEnd: 46, wave: 'sine', dur: 0.11, vol: 0.54, delay: 0.055 });
    this._noiseHit({ type: 'lowpass', freq: 420, dur: 0.08, vol: 0.34, delay: 0.055 });
    // 3) 两段式拉枪机上膛（后拉 "咔" → 复进闭锁 "嚓！"）
    this._click(0.05, heavy ? 1650 : 2400, 0.72, 0.22);
    this._noiseHit({ type: 'bandpass', freq: 2200, dur: 0.09, vol: 0.34, delay: 0.23 });
    this._click(0.06, heavy ? 2200 : 3200, 0.85, 0.34);
    this._tone({ freq: heavy ? 680 : 960, freqEnd: 320, wave: 'triangle', dur: 0.075, vol: 0.28, delay: 0.34 });
  }

  /** 滑铲：低通噪声"唰——" */
  slide() {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const t = this._t();

    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(950, t);
    lp.frequency.exponentialRampToValueAtTime(240, t + 0.4);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.15, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
    src.connect(lp).connect(g).connect(this._out('sfx'));
    src.start(t);
    src.stop(t + 0.44);
    this._autoDc(src, [lp, g]);
  }

  /** 翻越上顶：两次闷响（手撑沿口 + 落地） */
  vault() {
    this._click(0.05, 320, 0.13);
    this._click(0.06, 210, 0.16, 0.26);
  }

  /* ---------------------- Stage 5：PvE 战斗音效 ---------------------- */

  /**
   * 敌人开火（v2.1.1 推翻重做）：真实的空间衰减枪声 —— 近处脆响、远处闷雷带回响。
   * 旧版是一条固定 900Hz 低通的噪声扑哧（无定位/无衰减/无回响），就是"难听"的元凶。
   * 新配方按距离分三段处理（参考 CODM 远近枪声）：
   *   · HRTF PannerNode 空间定位（传 pos 时），声像与方位严格一致；
   *   · 距离衰减：0m 满音量 → 46m 消失，且低通截止随距离收窄（远处只剩低频轰）；
   *   · 三层：膛口爆响（噪声瞬态）+ 枪身低频冲击（正弦下潜）+ 两段延迟回响（环境反弹）。
   * @param {object} o { pos:{x,y,z}, dist, category } —— dist 缺省时按听者位置现算
   */
  enemyShoot({ pos = null, dist = null, category = 'AR' } = {}) {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const t = this._t();

    // 距离：优先用调用方给的；否则按缓存的听者位置现算；再兜底 12m
    let d = Number(dist);
    if (!Number.isFinite(d) && pos && Number.isFinite(pos.x) && Number.isFinite(pos.z) && Number.isFinite(this._lisX)) {
      d = Math.hypot(pos.x - this._lisX, (pos.y || 1.4) - (this._lisY || 1.6), pos.z - this._lisZ);
    }
    if (!Number.isFinite(d)) d = 12;
    if (d > 48) return;
    const dk = Math.max(0, Math.min(1, d / 46));          // 0=贴脸 1=46m
    const vol = 0.42 * (1 - dk) ** 1.35 + 0.035;          // 近处 0.45 → 远处 0.035
    // 距离越远低通越窄：贴脸 5.2kHz（脆）→ 远处 620Hz（闷雷）
    const lpHz = 5200 - 4580 * dk;
    // 枪种微调基频：机枪/霰弹更低沉，冲锋枪更脆
    const catK = category === 'LMG' ? 0.82 : category === 'SHOTGUN' ? 0.74
      : category === 'SMG' ? 1.14 : category === 'SR' ? 0.9 : 1.0;

    // 空间定位：三层声音 + 回响全部送进同一个 HRTF Panner
    const dest = (pos && Number.isFinite(pos.x) && Number.isFinite(pos.z))
      ? this._spatialPanner(pos.x, pos.y || 1.4, pos.z, 'gun')
      : null;

    // ① 膛口爆响：宽带噪声瞬态，贴脸亮、远处闷
    {
      const src = ctx.createBufferSource();
      src.buffer = this._noise;
      src.playbackRate.value = (0.9 + Math.random() * 0.16) * catK;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(lpHz, t);
      lp.frequency.exponentialRampToValueAtTime(Math.max(180, lpHz * 0.16), t + 0.11);
      const g = ctx.createGain();
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
      src.connect(lp).connect(g);
      if (dest) g.connect(dest); else g.connect(this._out('gun'));
      src.start(t);
      src.stop(t + 0.13);
      this._autoDc(src, [src, lp, g]);
    }
    // ② 枪身低频冲击：正弦下潜（贴脸 120→44Hz 重锤，远处 88→32Hz 闷雷）
    this._tone({
      freq: (d < 14 ? 120 : 88) * catK, freqEnd: d < 14 ? 44 : 32,
      wave: 'sine', dur: d < 14 ? 0.1 : 0.16, vol: vol * 0.62,
      ...(dest ? { dest } : { bus: 'gun' }),
    });
    // ③ 两段延迟回响：模拟远处环境反弹（近处轻、远处重，且同样带空间方位）
    const echoDelay = 0.14 + dk * 0.16;
    const echoVol = vol * (0.16 + dk * 0.24);
    for (let i = 0; i < 2; i++) {
      const dt2 = echoDelay + i * (0.17 + dk * 0.1);
      const src = ctx.createBufferSource();
      src.buffer = this._noise;
      src.playbackRate.value = 0.62;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.max(260, lpHz * (0.34 - i * 0.1));
      const g = ctx.createGain();
      g.gain.setValueAtTime(echoVol * (1 - i * 0.45), t + dt2);
      g.gain.exponentialRampToValueAtTime(0.001, t + dt2 + 0.22);
      src.connect(lp).connect(g);
      if (dest) g.connect(dest); else g.connect(this._out('gun'));
      src.start(t + dt2);
      src.stop(t + dt2 + 0.24);
      this._autoDc(src, [src, lp, g]);
    }
  }

  /**
   * 玩家受击（Stage 8 / CODM 式）：低频闷击 + 高频警觉音。
   * @param {number} intensity 0=满血 ~ 1=濒死，越大音量越响（由 Game 按血量算）
   * 声链式音量经过 master（默认 0.42）缩放，这里 vol 是相对量。
   */
  hurt(intensity = 0, pan = 0) {
    if (!this._ready()) return;
    const k = Math.max(0, Math.min(1, Number(intensity) || 0));
    const HF = (CONFIG.hitFeedback || {});
    // 音量随血量降低而非线性增大：低血段涨得更快
    const gain = Math.pow(k, HF.curve ?? 1.5);
    const vol = (HF.volBase ?? 0.2) + (HF.volGain ?? 0.42) * gain;
    const alert = (HF.alertBase ?? 0.06) + (HF.alertGain ?? 0.15) * gain;
    // 血量越低，闷击越低沉（频率下移）且略长，制造"越发扛不住"的听感
    this._tone({
      freq: 180 - 45 * k, freqEnd: 70 - 20 * k, wave: 'sawtooth',
      dur: 0.16 + 0.06 * k, vol, pan,
    });
    this._tone({ freq: 880, freqEnd: 620, wave: 'triangle', dur: 0.09, vol: alert, delay: 0.01, pan });
  }

  /** 低血心跳："咚-哒"双击，由 Game 主循环按血量越低越快地触发 */
  heartbeat(intensity = 1) {
    if (!this._ready()) return;
    const H = (CONFIG.hitFeedback?.heartbeat || {});
    const k = Math.max(0, Math.min(1, Number(intensity) || 0));
    const vol = (H.volBase ?? 0.15) + (H.volGain ?? 0.30) * k;
    // v0.12.20：纯低频正弦脉冲（~60Hz），"扑通-扑通"沉重心跳 —— 音量快速衰减包络由 _tone 提供
    // 第一声"咚"：60Hz 低沉有力
    this._tone({ freq: 62, freqEnd: 38, wave: 'sine', dur: 0.16, vol });
    // 第二声"哒"：稍低稍弱，间隔 0.17s
    this._tone({ freq: 55, freqEnd: 34, wave: 'sine', dur: 0.14, vol: vol * 0.7, delay: 0.17 });
  }

  /** 濒死耳鸣：高频细鸣，营造"视线发虚"的压迫感 */
  tinnitus() {
    if (!this._ready()) return;
    const T = (CONFIG.hitFeedback?.tinnitus || {});
    const vol = T.vol ?? 0.05;
    // 两声轻微失谐的高频，像耳朵里的嗡鸣
    this._tone({ freq: 4200, wave: 'sine', dur: 0.5, vol });
    this._tone({ freq: 4380, wave: 'sine', dur: 0.42, vol: vol * 0.7, delay: 0.03 });
  }

  /**
   * 脚步（v2.1.1 修复：v2.0.x 把签名误改成 (vol, opts) 数字参数，
   *   而所有调用方（Game / Enemies / TeamCombat）都传对象 —— vol 收到对象后
   *   Math.min/Max 全变 NaN，增益为 NaN → 脚步声彻底消失。
   *   现恢复对象签名并补上 HRTF 空间定位 + 距离衰减（参考 CODM / 无畏契约）：
   *   · 有世界坐标 → HRTF PannerNode（前后左右/远近都能清晰分辨）；
   *   · 无坐标 → 降级左右声像 pan + near 距离衰减；
   *   · 音色三层：军靴落地低频「咚」 + 鞋底摩擦中高频「嚓」 + 装具轻响。
   * @param {object} o { vol, sprint, crouch, pan, near, pos:{x,y,z} }
   */
  footstep({ vol = 0.7, sprint = false, crouch = false, pan = 0, near = 1, pos = null } = {}) {
    if (!this._ready()) return;
    const dist = Math.max(0, Math.min(1, Number(near) || 0));
    const base = Math.max(0.15, Math.min(1.2, Number(vol) || 0)) * (crouch ? 0.42 : sprint ? 1.08 : 0.76);
    const v = base * (0.18 + 0.82 * dist) * (dist < 0.06 ? 0 : 1);
    if (v <= 0.001) return;

    // 有世界坐标 → 建一个 HRTF Panner；三层声音都送进它，方位一致
    const dest = (pos && Number.isFinite(pos.x) && Number.isFinite(pos.z))
      ? this._spatialPanner(pos.x, pos.y || 0, pos.z, 'sfx')
      : null;
    const route = dest ? { dest } : { pan: Number(pan) || 0 };

    this._stepParity = !this._stepParity;
    const lr = this._stepParity ? 0.94 : 1.07; // 左右脚细微音高交替，消除机械重复感

    // ① 硬底鞋落地「咚」：低频主体（蹲行更闷、冲刺更响更亮）
    this._tone({
      freq: (sprint ? 84 : 68) * lr, freqEnd: 28,
      wave: 'sine', dur: sprint ? 0.085 : 0.072, vol: 0.42 * v, ...route,
    });
    // ② 地面碎石/水泥鞋底摩擦颗粒感「嚓」（中高频带通噪声，错开 6ms）
    this._noiseHit({
      type: 'bandpass', freq: (sprint ? 1450 : 1080) * lr,
      dur: sprint ? 0.068 : 0.055, vol: 0.28 * v, delay: 0.006, ...route,
    });
    // ③ 轻微战术装具/布料晃动（仅冲刺/正常行走）
    if (!crouch) {
      this._noiseHit({
        type: 'highpass', freq: 3600,
        dur: 0.04, vol: (sprint ? 0.10 : 0.05) * v, delay: 0.015, ...route,
      });
    }
  }

  /** 子弹打墙（v0.12.30）：材质决定音色，配合弹孔/火花给出"打中了"的实感 */
  impact(kind = 'concrete', pan = 0, near = 1) {
    if (!this._ready()) return;
    const v = 0.35 + 0.65 * Math.max(0, Math.min(1, near));
    if (kind === 'metal') {
      this._noiseHit({ type: 'bandpass', freq: 2600, dur: 0.05, vol: 0.05 * v, pan });
      this._tone({ freq: 1750, freqEnd: 900, wave: 'triangle', dur: 0.07, vol: 0.03 * v, pan });
    } else if (kind === 'wood') {
      this._noiseHit({ type: 'lowpass', freq: 1100, dur: 0.07, vol: 0.055 * v, pan });
      this._tone({ freq: 210, freqEnd: 120, wave: 'triangle', dur: 0.06, vol: 0.028 * v, pan });
    } else {
      this._noiseHit({ type: 'highpass', freq: 3000, dur: 0.045, vol: 0.05 * v, pan });
      this._tone({ freq: 1300, freqEnd: 620, wave: 'square', dur: 0.035, vol: 0.016 * v, pan });
    }
  }

  /** 死亡：下行低音，两层渐弱 */
  death() {
    this._tone({ freq: 320, freqEnd: 55, wave: 'sine', dur: 0.75, vol: 0.28 });
    this._tone({ freq: 160, freqEnd: 42, wave: 'triangle', dur: 0.9, vol: 0.18, delay: 0.08 });
  }

  /* ---------------------------- 合成基元 ---------------------------- */

  /**
   * 通用振荡器层：按配方参数合成（皮肤音色的主体）。
   * bus  = 'sfx' | 'kill' | 'gun' —— 决定走哪条总线（击杀音走 kill，不被闪避）
   * verb = 0~1，>0 时把这一层额外送进混响（只有 kill 总线生效）
   * v0.12.34 新增三个可选音色参数（激光低音炮需要）：
   *   lp / lpEnd —— 低通截止频率与扫频终点（把锯齿/方波压成"闷电音"）
   *   drive      —— 0~1 软削波量（tanh 饱和，给低频加"炮"的密度和穿透感）
   *   detune     —— 音分偏移（两层轻微失谐 → 电音的拍频厚度）
   */
  _tone({ freq, freqEnd, wave = 'sine', dur = 0.15, vol = 0.15, delay = 0, pan = 0,
          bus = 'sfx', verb = 0, lp = 0, lpEnd = 0, drive = 0, detune = 0, dest = null }) {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const t = this._t() + delay;

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const dcList = [osc, g];   // v2.1.3：登记链上全部节点，播完统一 disconnect
    osc.type = wave;
    osc.frequency.setValueAtTime(freq, t);
    if (freqEnd) osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t + dur);
    if (detune) osc.detune.setValueAtTime(detune, t);
    // 3ms 起音：避免正弦从 0 突跳产生"咔"的爆音，同时保持"叮"的锐利度
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    // 振荡器 → [低通] → [软削波] → 包络（漏了这根，整层就是哑的）
    let node = osc;
    if (lp) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.value = 1.1;
      f.frequency.setValueAtTime(lp, t);
      if (lpEnd) f.frequency.exponentialRampToValueAtTime(Math.max(60, lpEnd), t + dur * 0.85);
      node.connect(f);
      node = f;
      dcList.push(f);
    }
    if (drive > 0) {
      const ws = ctx.createWaveShaper();
      const n = 1024;
      const curve = new Float32Array(n);
      const k = 1 + drive * 9;
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1;
        curve[i] = Math.tanh(x * k) / Math.tanh(k);
      }
      ws.curve = curve;
      ws.oversample = '2x';
      node.connect(ws);
      node = ws;
      dcList.push(ws);
    }
    node.connect(g);
    let tail = g;
    // v0.12.35：dest 优先（脚步走池化 HRTF PannerNode），否则退回立体声声像
    if (dest) {
      g.connect(dest);
    } else if (pan && ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      g.connect(panner);
      tail = panner;
      tail.connect(this._out(bus));
      dcList.push(panner);
    } else {
      tail.connect(this._out(bus));
    }
    if (verb > 0 && bus === 'kill' && this.verb) {
      const send = ctx.createGain();
      send.gain.value = Math.min(1, verb);
      tail.connect(send);
      send.connect(this.verb);
      dcList.push(send);
    }
    osc.start(t);
    osc.stop(t + dur + 0.02);
    this._autoDc(osc, dcList);
  }

  /** 通用噪声层：highpass（穿透感）/ bandpass（金属感）/ lowpass（闷响） */
  _noiseHit({ type = 'highpass', freq = 4000, dur = 0.05, vol = 0.05, delay = 0, bus = 'sfx', verb = 0, pan = 0, dest = null } = {}) {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const t = this._t() + delay;

    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    if (type === 'bandpass') f.Q.value = 4;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g);
    // v0.12.35：dest 优先（脚步走 HRTF PannerNode），否则立体声声像
    let tail = g;
    if (dest) {
      g.connect(dest);
    } else if (pan && ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      g.connect(panner);
      tail = panner;
      tail.connect(this._out(bus));
    } else {
      tail.connect(this._out(bus));
    }
    // 节点回收清单必须在混响支路之前建立；kill + verb 路径会直接向其中 push。
    const dcList = [src, f, g];
    if (tail !== g) dcList.push(tail);
    if (verb > 0 && bus === 'kill' && this.verb) {
      const send = ctx.createGain();
      send.gain.value = Math.min(1, verb);
      g.connect(send);
      send.connect(this.verb);
      dcList.push(send);
    }
    src.start(t);
    src.stop(t + dur + 0.01);
    this._autoDc(src, dcList);
  }

  /** 老基元：方波短音（击中反馈 / 空仓） */
  _blip(freq, dur, vol, delay = 0) {
    this._tone({ freq, wave: 'square', dur, vol, delay });
  }

  _click(dur, freq, vol, delay = 0, bus = 'sfx') {
    if (!this._ready()) return;
    const ctx = this.ctx;
    const t = this._t() + delay;

    const src = ctx.createBufferSource();
    src.buffer = this._noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = freq;
    bp.Q.value = 3;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    src.connect(bp).connect(g).connect(this._out(bus));
    src.start(t);
    src.stop(t + dur + 0.01);
    this._autoDc(src, [src, bp, g]);
  }
}
