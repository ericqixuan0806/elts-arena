/**
 * MusicManager —— 程序化背景音乐（零音频资源）
 * ------------------------------------------------------------------
 * 为什么不用 mp3/ogg：
 *   这个项目从枪声到枪模全部现场生成，图的就是「离线可用、加进主屏幕也不怕
 *   缓存漏文件」。背景音乐同样用振荡器 + 噪声合成，只多几百行数据，不多一个请求。
 *
 * 与 AudioManager 的关系：
 *   · 共用一个 AudioContext（iOS 上多开上下文更容易被系统静音）；
 *   · 输出接在 AudioManager 的 master 上，总音量与系统挂起一起生效；
 *   · 自己只维护一条 musicGain，做音乐音量、静音与淡入淡出。
 *
 * 调度方式（WebAudio 的标准写法）：
 *   每 120ms 看一次表，把未来 0.7s 内的音符排进时间轴（look-ahead）。
 *   不依赖 setInterval 的精度，卡顿、切后台回来都不会漏拍或叠音；
 *   时间轴落后太多（后台被节流）就直接跳到当下，不补放积压的音符。
 *
 * 主题：
 *   login  登录页 · 稀疏长音 + 远处钟声
 *   lobby  大厅 / 背包 / 商城 / 枪匠 / 设置 · 轻缓合成器循环
 * 进入战斗自动淡出，把耳朵让给枪声与脚步。
 */
const STEPS = 8;        // 每小节 8 个八分音符
const TICK_MS = 120;    // 排程心跳
const LOOKAHEAD = 0.7;  // 提前排程的时长（秒）

/** midi 音高 → 频率（A4 = 69 = 440Hz） */
const hz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

/**
 * 曲库：全部是数据，改这里就能换味道。
 *   chords      每小节（或每 barsPerChord 小节）一个和弦
 *   bass        低音根音（midi）
 *   pad         铺底和弦音（midi）—— 实际音色由 padVol / padCutoff 控制
 *   arpPattern  八分音符琶音型：数组下标指向和弦音的高八度，null = 留白
 */
const THEMES = {
  /* ------------------------------ 登录页 ------------------------------ */
  login: {
    bpm: 54,
    barsPerChord: 2,        // 一个和弦撑两小节，慢到几乎像环境音
    padVol: 0.115,
    padAttack: 2.2,         // 慢起：像雾一样浮出来
    padRelease: 2.8,
    padCutoff: 760,         // 压掉高频，只留暖底
    bassVol: 0.085,
    bassDurMul: 1.85,       // 低音铺满整个和弦
    arpVol: 0,
    arpPattern: null,
    kick: null,
    hat: null,
    bellEvery: 4,           // 每 4 小节一记远钟
    bellVol: 0.085,
    chords: [
      { bass: 33, pad: [45, 52, 57, 60, 64] }, // Am
      { bass: 29, pad: [41, 48, 53, 57, 60] }, // Fmaj7
      { bass: 36, pad: [43, 48, 52, 55, 59] }, // Cmaj7
      { bass: 40, pad: [40, 47, 52, 55, 59] }, // Em7
    ],
  },

  /* --------------------------- 大厅 / 各面板 --------------------------- */
  lobby: {
    bpm: 84,
    barsPerChord: 1,
    padVol: 0.10,
    padAttack: 0.85,
    padRelease: 1.6,
    padCutoff: 1300,
    bassVol: 0.105,
    bassDurMul: 0.92,
    arpVol: 0.052,
    arpPattern: [0, 2, 1, 3, null, 2, 3, 1],
    kick: [1, 0, 0, 0, 0, 0, 1, 0],
    kickVol: 0.085,
    hat: [0, 0, 1, 0, 0, 0, 1, 0],
    hatVol: 0.02,
    bellEvery: 4,
    bellVol: 0.055,
    chords: [
      { bass: 33, pad: [57, 60, 64, 67] }, // Am9
      { bass: 29, pad: [53, 57, 60, 64] }, // Fmaj7
      { bass: 36, pad: [52, 55, 59, 62] }, // Cmaj9（根音在低音）
      { bass: 31, pad: [50, 55, 59, 64] }, // G6
      { bass: 33, pad: [57, 60, 64, 67] }, // Am9
      { bass: 29, pad: [53, 57, 60, 64] }, // Fmaj7
      { bass: 38, pad: [50, 53, 57, 60] }, // Dm9
      { bass: 40, pad: [52, 55, 59, 62] }, // Em7
    ],
  },
};

export class MusicManager {
  /**
   * @param {import('./Audio.js').AudioManager} audio 共用上下文的音效管理器
   */
  constructor(audio) {
    this.audio = audio;
    this.themeId = null;
    this.volume = 0.55;     // 0~1，对应设置里的滑杆
    this.muted = false;

    this._graph = null;     // 节点图 { music, comp, verb, delay, noise }，换上下文时整体重搭
    this._bus = null;       // 当前主题的总线（切歌时淡出旧总线）
    this._step = 0;         // 下一个要排的音符序号
    this._nextTime = 0;     // 下一个音符的绝对时间（ctx.currentTime 轴）

    setInterval(() => this._tick(), TICK_MS);
  }

  /* ------------------------------ 对外接口 ------------------------------ */

  /** 切换主题（'login' / 'lobby'）。同主题重复调用不会重头播。 */
  play(id = 'lobby') {
    if (!THEMES[id]) return;
    if (this.themeId === id && this._bus) return;
    this._fadeOutBus(0.5);
    this.themeId = id;
    this._step = 0;
    this._nextTime = 0;
    this._tick();
  }

  /** 淡出并停止（进入战斗时调用） */
  stop(fade = 0.7) {
    this.themeId = null;
    this._fadeOutBus(fade);
    this._step = 0;
    this._nextTime = 0;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, Number(v) || 0));
    this._applyVolume();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this._applyVolume();
  }

  /**
   * 开局音效：一段上扬的噪声扫频 + 落地闷响。
   * 音乐此时已经淡出，这声「部署」正好把玩家送进战场。
   */
  deploy(retry = 2) {
    const g = this._ensureGraph();
    const ctx = g?.ctx;
    // 部分设备上点击后的 resume 要几百毫秒才落地：等一小会儿再试，别把过门吞掉
    if (!ctx || ctx.state !== 'running') {
      if (retry > 0) setTimeout(() => this.deploy(retry - 1), 450);
      return;
    }
    const t = ctx.currentTime + 0.02;

    // 噪层：低通从 260Hz 扫到 5kHz，像气流从远处推近（低通比带通保留更多能量，
    // 带通在 Q=0.7 时只剩一两成，会听不见）
    const src = ctx.createBufferSource();
    src.buffer = g.noise;
    src.loop = true;              // 噪底只有 0.5s，扫频要 0.9s，循环一下补齐
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 160;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 1.1;
    lp.frequency.setValueAtTime(260, t);
    lp.frequency.exponentialRampToValueAtTime(5200, t + 0.78);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.linearRampToValueAtTime(0.28, t + 0.5);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.95);
    src.connect(hp).connect(lp).connect(ng).connect(g.comp);
    src.start(t);
    src.stop(t + 0.96);

    // 低频层：落地的那一下
    const o = ctx.createOscillator();
    const og = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(120, t + 0.6);
    o.frequency.exponentialRampToValueAtTime(42, t + 1.0);
    og.gain.setValueAtTime(0.0001, t + 0.6);
    og.gain.linearRampToValueAtTime(0.38, t + 0.64);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 1.15);
    o.connect(og).connect(g.comp);
    o.start(t + 0.6);
    o.stop(t + 1.18);
  }

  /* ------------------------------ 调度 ------------------------------ */

  _tick() {
    if (!this.themeId) return;
    const audio = this.audio;
    if (!audio || !audio.enabled) return;
    const ctx = audio.ctx;
    // 上下文还没被手势解锁 / 被系统挂起：什么都不排，等下一次心跳
    if (!ctx || ctx.state !== 'running' || document.hidden) {
      this._nextTime = 0;
      return;
    }

    const g = this._ensureGraph();
    if (!g) return;
    this._ensureBus();

    const now = ctx.currentTime;
    // 后台被节流后回到前台，时间轴会落后一大截：直接跳到当下，不补放积压的音
    if (!this._nextTime || this._nextTime < now - 0.25) this._nextTime = now + 0.08;

    const horizon = now + LOOKAHEAD;
    const theme = THEMES[this.themeId];
    const totalSteps = theme.chords.length * (theme.barsPerChord || 1) * STEPS;

    let guard = 0;
    while (this._nextTime < horizon && guard++ < 32) {
      this._scheduleStep(this._step, this._nextTime, theme);
      this._nextTime += (60 / theme.bpm) * 4 / STEPS; // 一个八分音符的时长
      this._step = (this._step + 1) % totalSteps;
    }
  }

  /** 把一个八分音符位置上该响的东西排进时间轴 */
  _scheduleStep(step, t, theme) {
    const span = theme.barsPerChord || 1;
    const bar = Math.floor(step / STEPS);
    const beat = step % STEPS;
    const barDur = (60 / theme.bpm) * 4;
    const chord = theme.chords[Math.floor(bar / span) % theme.chords.length];

    // 和弦 / 低音：只在换和弦的那一小节起铺底，低音每小节都点一下
    if (beat === 0) {
      if (bar % span === 0) this._padChord(chord, t, barDur * span * 0.96, theme);
      this._bass(chord.bass, t, barDur * (theme.bassDurMul || 0.85), theme.bassVol);
    }

    // 琶音：高八度的和弦音按型走动，带一点左右声像
    if (theme.arpVol && theme.arpPattern) {
      const idx = theme.arpPattern[beat];
      if (idx !== null && idx !== undefined) {
        const notes = chord.pad.map((n) => n + 12);
        this._pluck(notes[idx % notes.length], t, theme.arpVol, beat % 2 ? 0.22 : -0.22);
      }
    }

    // 鼓：只有大厅有，音量压得很低，只是给个心跳
    if (theme.kick && theme.kick[beat]) this._kick(t, theme.kickVol);
    if (theme.hat && theme.hat[beat]) this._hat(t, theme.hatVol);

    // 远钟：每 bellEvery 小节在第三拍后响一记
    if (theme.bellEvery && beat === 5 && bar % theme.bellEvery === 0) {
      this._bell(chord.pad[chord.pad.length - 1] + 24, t, theme.bellVol);
    }
  }

  /* ------------------------------ 音色 ------------------------------ */

  /** 铺底和弦：每个音两层（三角 + 正弦微失谐），共用一个低通与包络 */
  _padChord(chord, t, dur, theme) {
    const ctx = this._graph.ctx;
    const atk = theme.padAttack;
    const rel = theme.padRelease;

    const env = ctx.createGain();
    const peak = theme.padVol;
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + atk);
    env.gain.setValueAtTime(peak, t + Math.max(atk + 0.05, dur));
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur + rel);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = theme.padCutoff;
    lp.Q.value = 0.4;

    for (const midi of chord.pad) {
      for (const [type, detune, mul] of [['triangle', -6, 1], ['sine', 7, 0.62]]) {
        const o = ctx.createOscillator();
        o.type = type;
        o.frequency.value = hz(midi);
        o.detune.value = detune;
        const og = ctx.createGain();
        og.gain.value = mul;
        o.connect(og).connect(lp);
        o.start(t);
        o.stop(t + dur + rel + 0.05);
      }
    }

    lp.connect(env);
    this._route(env, 0.4, 0);
  }

  /** 低音：正弦打底，再叠一层高八度三角，保证手机小喇叭也听得见 */
  _bass(midi, t, dur, vol) {
    if (!vol) return;
    const ctx = this._graph.ctx;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(vol, t + 0.06);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = hz(midi);

    const o2 = ctx.createOscillator();
    o2.type = 'triangle';
    o2.frequency.value = hz(midi + 12);
    const g2 = ctx.createGain();
    g2.gain.value = 0.28;

    o.connect(env);
    o2.connect(g2).connect(env);
    o.start(t);
    o.stop(t + dur + 0.02);
    o2.start(t);
    o2.stop(t + dur + 0.02);
    this._route(env, 0.12, 0);
  }

  /** 琶音：短促的拨弦，带声像与延迟回声 */
  _pluck(midi, t, vol, pan) {
    const ctx = this._graph.ctx;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(vol, t + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.52);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 3200;

    const o = ctx.createOscillator();
    o.type = 'triangle';
    o.frequency.value = hz(midi);
    o.connect(lp).connect(env);
    o.start(t);
    o.stop(t + 0.55);
    this._route(env, 0.22, 0.34, pan);
  }

  /** 远钟：三个泛音，长衰减，重混响 */
  _bell(midi, t, vol) {
    if (!vol) return;
    const ctx = this._graph.ctx;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(vol, t + 0.02);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 2.6);

    for (const [mul, gain] of [[1, 1], [2.01, 0.34], [3.02, 0.14]]) {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = hz(midi) * mul;
      const og = ctx.createGain();
      og.gain.value = gain;
      o.connect(og).connect(env);
      o.start(t);
      o.stop(t + 2.65);
    }
    this._route(env, 0.55, 0.25);
  }

  /** 底鼓：音高快速下坠的软闷击 */
  _kick(t, vol) {
    if (!vol) return;
    const ctx = this._graph.ctx;
    const o = ctx.createOscillator();
    const env = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(64, t);
    o.frequency.exponentialRampToValueAtTime(40, t + 0.18);
    env.gain.setValueAtTime(vol, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    o.connect(env);
    o.start(t);
    o.stop(t + 0.32);
    this._route(env, 0.05, 0);
  }

  /** 细碎的高频沙锤：一点点空气感，不抢戏 */
  _hat(t, vol) {
    if (!vol) return;
    const ctx = this._graph.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this._graph.noise;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 7200;
    const env = ctx.createGain();
    env.gain.setValueAtTime(vol, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    src.connect(hp).connect(env);
    src.start(t);
    src.stop(t + 0.06);
    this._route(env, 0, 0);
  }

  /* ------------------------------ 内部 ------------------------------ */

  /**
   * 把发声节点接到主题总线上，并按需分流到混响 / 延迟。
   * @param {AudioNode} node 已过包络的末端节点
   * @param {number} verb 混响送量 0~1
   * @param {number} delay 延迟送量 0~1
   * @param {number} pan -1 左 ~ 1 右
   */
  _route(node, verb = 0, delay = 0, pan = 0) {
    const g = this._graph;
    const bus = this._bus;
    if (!g || !bus) return;
    let tail = node;
    if (pan && g.ctx.createStereoPanner) {
      const p = g.ctx.createStereoPanner();
      p.pan.value = Math.max(-1, Math.min(1, pan));
      tail.connect(p);
      tail = p;
    }
    tail.connect(bus.gain);

    if (verb > 0) {
      const s = g.ctx.createGain();
      s.gain.value = verb;
      tail.connect(s).connect(g.verb);
    }
    if (delay > 0) {
      const s = g.ctx.createGain();
      s.gain.value = delay;
      tail.connect(s).connect(g.delay);
    }
  }

  /** 主题总线：切歌时整条淡出，不会和上一首的音尾打架 */
  _ensureBus() {
    if (this._bus) return;
    const g = this._graph;
    const bus = g.ctx.createGain();
    bus.gain.setValueAtTime(0.0001, g.ctx.currentTime);
    bus.gain.linearRampToValueAtTime(1, g.ctx.currentTime + 0.9);
    bus.connect(g.comp);
    this._bus = { gain: bus };
  }

  _fadeOutBus(fade = 0.6) {
    const bus = this._bus;
    this._bus = null;
    if (!bus) return;
    const ctx = this._graph?.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    try {
      // cancelAndHold 能保留"淡入到一半"的当前值，避免切歌瞬间先跳到满音量
      if (bus.gain.cancelAndHoldAtTime) bus.gain.cancelAndHoldAtTime(now);
      else bus.gain.cancelScheduledValues(now);
      bus.gain.exponentialRampToValueAtTime(0.0001, now + Math.max(0.1, fade));
    } catch { /* 节点已随上下文销毁，忽略 */ }
    setTimeout(() => {
      try { bus.gain.disconnect(); } catch { /* 已断开 */ }
    }, (fade + 0.4) * 1000);
  }

  _applyVolume() {
    if (!this._graph) return;
    const ctx = this._graph.ctx;
    // 平方曲线更接近人耳对音量的感觉：滑杆前半段细调，后半段才明显变响
    const target = this.muted ? 0.0001 : Math.max(0.0001, Math.pow(this.volume, 1.35));
    try {
      this._graph.music.gain.cancelScheduledValues(ctx.currentTime);
      this._graph.music.gain.setTargetAtTime(target, ctx.currentTime, 0.15);
    } catch { /* 忽略 */ }
  }

  /** 保证节点图属于当前 AudioContext；系统重建上下文时整体重搭 */
  _ensureGraph() {
    const audio = this.audio;
    const ctx = audio?.ctx;
    if (!ctx || ctx.state === 'closed') return null;
    if (this._graph && this._graph.ctx === ctx) return this._graph;

    // 旧上下文（如 iOS 关闭后重建）里的节点已经没用了，直接丢弃
    try { this._graph?.music.disconnect(); } catch { /* 忽略 */ }
    this._bus = null;
    this._step = 0;
    this._nextTime = 0;

    const music = ctx.createGain();
    music.gain.value = this.muted ? 0.0001 : Math.max(0.0001, Math.pow(this.volume, 1.35));
    music.connect(audio.master || ctx.destination);

    // 压缩器兜底：和弦 + 琶音 + 鼓同时响时不至于爆掉
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.knee.value = 20;
    comp.ratio.value = 2.6;
    comp.attack.value = 0.02;
    comp.release.value = 0.28;
    comp.connect(music);

    // 混响：程序生成的噪声脉冲，省一个资源文件
    const verb = ctx.createConvolver();
    verb.buffer = this._makeImpulse(ctx, 2.8, 2.4);
    const verbGain = ctx.createGain();
    verbGain.gain.value = 0.9;
    verb.connect(verbGain).connect(comp);

    // 延迟：附点八分的回声，给琶音和钟声一点空间
    const delay = ctx.createDelay(1.0);
    delay.delayTime.value = 0.38;
    const fb = ctx.createGain();
    fb.gain.value = 0.3;
    const damp = ctx.createBiquadFilter();
    damp.type = 'lowpass';
    damp.frequency.value = 2200;
    delay.connect(damp);
    damp.connect(fb).connect(delay);
    const delayGain = ctx.createGain();
    delayGain.gain.value = 0.55;
    damp.connect(delayGain).connect(comp);

    this._graph = {
      ctx, music, comp, verb, delay,
      noise: this._makeNoise(ctx, 0.5),
    };
    return this._graph;
  }

  _makeImpulse(ctx, seconds, decay) {
    const rate = ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const buf = ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        const x = i / len;
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - x, decay);
      }
    }
    return buf;
  }

  _makeNoise(ctx, seconds) {
    const rate = ctx.sampleRate;
    const buf = ctx.createBuffer(1, Math.max(1, Math.floor(rate * seconds)), rate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }
}
