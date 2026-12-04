/**
 * HUD —— 纯 DOM 层，不做任何游戏逻辑
 * 通过 setXxx 方法被 Game 驱动；后续武器/敌人 HUD 继续加方法即可。
 */
export class HUD {
  constructor(root = document.getElementById('hud')) {
    this.root = root;
    this.el = {
      coins: document.getElementById('hud-coins'),
      sync: document.getElementById('sync-tag'),
      hint: document.getElementById('hint-bar'),
      toastWrap: document.getElementById('toast-wrap'),
      weaponName: document.getElementById('weapon-name'),
      mag: document.getElementById('ammo-mag'),
      reserve: document.getElementById('ammo-reserve'),
      ammoRow: document.querySelector('.ammo-row'),
      reloadTrack: document.getElementById('reload-track'),
      reloadFill: document.getElementById('reload-fill'),
      killCount: document.getElementById('kill-count'),
      killIcon: document.getElementById('kill-icon'),
      // Stage 5：血量 / 波次 / 受击红屏
      hpFill: document.getElementById('hp-fill'),
      hpNum: document.getElementById('hp-num'),
      wavePill: document.getElementById('wave-pill'),
      waveNum: document.getElementById('wave-num'),
      waveLeft: document.getElementById('wave-left'),
      // Stage 7：团队死斗比分条
      tdmPill: document.getElementById('tdm-pill'),
      tdmBlue: document.getElementById('tdm-blue'),
      tdmRed: document.getElementById('tdm-red'),
      tdmTime: document.getElementById('tdm-time'),
      damageFlash: document.getElementById('damage-flash'),
      bloodVignette: document.getElementById('blood-vignette'),
      damageDirections: document.getElementById('damage-directions'),
      // Stage 7：阵亡等待重生倒计时
      respawn: document.getElementById('respawn-hint'),
      // v0.12.30：准星下方低弹药提示
      ammoWarn: document.getElementById('ammo-warn'),
    };
    this._magCap = 0;
    this._reserveCap = 0;
    this._reserve = 0;
    this._cat = 'AR';       // v0.12.34：当前武器类别（低弹药阈值按类别区分）
    this._lastMag = null;
    this._reloading = false;
    this._reloadProgress = 0;
    this._lastCoins = null;
    this.kills = 0;
    this._syncTimer = null;
    this._hintTimer = setTimeout(() => this.fadeHint(), 16000);
  }

  setVisible(v) {
    this.root.classList.toggle('hidden', !v);
  }

  setCoins(n) {
    if (this._lastCoins === n) return;
    this._lastCoins = n;
    if (this.el.coins) this.el.coins.textContent = String(n);
  }

  /* ---------------------------- 战斗 HUD ---------------------------- */

  setWeapon(name, category = '', cat = '') {
    if (this.el.weaponName) this.el.weaponName.textContent = name;
    const em = this.el.weaponName?.parentElement?.querySelector('em');
    if (em && category) em.textContent = category;
    // v0.12.34：低弹药阈值按枪械类别走（AR 12 / SR 2 / LMG 20 / 手枪 8 / 霰弹 4）
    const c = String(cat || '').toUpperCase();
    if (c && c !== 'MELEE') this._cat = c;
    // 换枪：弹匣容量基线重算，避免上一把大弹匣把这一把的"低弹"阈值带偏
    this._magCap = 0;
    this._lastMag = null;
    this._refreshAmmoWarn();
  }

  /** v0.12.34：各类枪的「低弹药」触发线（当前弹匣少于该值即提示） */
  _lowAmmoAt() {
    const TABLE = { AR: 12, SR: 2, LMG: 20, PISTOL: 8, SHOTGUN: 4, SMG: 10 };
    const t = TABLE[this._cat];
    if (t) return t;
    // 未知类别（新枪/近战）：按弹匣容量 20% 兜底，最少 2 发
    return Math.max(2, Math.round((this._magCap || 0) * 0.2));
  }

  setAmmo(mag, reserve, melee = false) {
    if (this.el.mag) this.el.mag.textContent = melee ? '∞' : String(mag);
    if (this.el.reserve) this.el.reserve.textContent = melee ? '' : String(reserve);
    this.el.ammoRow?.classList.toggle('melee', !!melee);
    if (melee) {
      this._lastMag = null;
      this._refreshAmmoWarn();
      return;
    }
    this._lastMag = mag;
    this._magCap = Math.max(this._magCap || 0, mag);
    // 备弹基线：取"见到过的最大值"，用来算"总容量"（换枪时已清零）
    this._reserve = reserve;
    this._reserveCap = Math.max(this._reserveCap || 0, reserve);
    this._refreshAmmoWarn();
  }

  /** 总弹药比： (弹匣 + 备弹) / (满弹匣 + 满备弹) */
  _ammoRatio() {
    const mag = this._lastMag || 0;
    const reserve = this._reserve || 0;
    const cap = (this._magCap || 0) + (this._reserveCap || 0);
    if (!cap) return 1;
    return (mag + reserve) / cap;
  }

  /**
   * 低弹药提示（CODM 式，准星下方一点）。
   * v0.12.34：从「总弹药 ≤6%」改为「当前弹匣 < 该枪阈值」——
   *   AR 12 / SR 2 / LMG 20 / PISTOL 8 / SHOTGUN 4 / SMG 10。
   * 充裕 → 完全不显示；低于阈值 → 红色「仅剩 N 发 · 低于 X 发」脉冲；
   * 换弹 → 绿色进度；空匣 → 红色「弹匣已空」。
   * 右下角弹药数字同步收敛：平时半透明小字，触发阈值才变红放大。
   */
  _refreshAmmoWarn() {
    const el = this.el.ammoWarn;
    const row = this.el.ammoRow;
    if (!el) return;
    const b = el.querySelector('b');
    const s = el.querySelector('span');

    const setRow = (alert) => {
      row?.classList.toggle('is-alert', !!alert);
      row?.classList.toggle('is-quiet', !alert);
    };

    if (this._reloading) {
      el.className = 'ammo-warn show reload';
      if (b) b.textContent = '装填中';
      if (s) s.textContent = `${Math.round(Math.max(0, Math.min(1, this._reloadProgress)) * 100)}%`;
      setRow(false);
      return;
    }
    if (this._lastMag === null || this._lastMag === undefined) {
      el.className = 'ammo-warn';
      return;
    }
    const mag = this._lastMag;
    // v0.12.34：不再看「总弹药比」，改成「当前弹匣 < 该类枪阈值」。
    // 阈值来自需求：AR 12 / SR 2 / LMG 20 / 手枪 8 / 霰弹 4（SMG 未指定，取 10）。
    const thr = this._lowAmmoAt();
    const low = mag > 0 && mag < thr;

    if (mag <= 0) {
      el.className = 'ammo-warn show empty';
      if (b) b.textContent = '弹匣已空';
      if (s) s.textContent = '按 R / 换弹键装填';
    } else if (low) {
      // v0.12.35：低弹药文案精简为仅「低弹药」三个字（红色提示）
      el.className = 'ammo-warn show critical';
      if (b) b.textContent = '低弹药';
      if (s) s.textContent = '';
    } else {
      el.className = 'ammo-warn';
      if (b) b.textContent = '';
      if (s) s.textContent = '';
    }
    setRow(low);
  }

  /** 高亮当前武器槽位（1 主 / 2 副 / 3 近战） */
  setActiveSlot(slot) {
    for (const s of ['primary', 'secondary', 'melee']) {
      document.getElementById(`slot-${s}`)?.classList.toggle('active', s === slot);
    }
  }

  /** 回血中：血条加一层柔和绿光 */
  setRegen(on) {
    this.el.hpFill?.classList.toggle('regen', !!on);
  }

  /** null = 未在换弹；0~1 = 换弹进度 */
  setReload(progress) {
    const track = this.el.reloadTrack;
    const fill = this.el.reloadFill;
    if (!track || !fill) return;

    if (progress === null || progress === undefined) {
      track.classList.remove('on');
      fill.style.width = '0%';
      this._reloading = false;
      this._refreshAmmoWarn();
      return;
    }
    track.classList.add('on');
    this._reloading = true;
    this._reloadProgress = Math.max(0, Math.min(1, progress));
    fill.style.width = `${Math.round(this._reloadProgress * 100)}%`;
    this._refreshAmmoWarn();
  }

  addKill() {
    this.kills += 1;
    if (this.el.killCount) this.el.killCount.textContent = String(this.kills);
    const el = this.el.killCount?.parentElement;
    if (el) {
      el.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }],
        { duration: 240, easing: 'ease-out' }
      );
    }
  }

  resetKills() {
    this.kills = 0;
    if (this.el.killCount) this.el.killCount.textContent = '0';
  }

  /* ---------------------- Stage 5：血量 / 波次 ---------------------- */

  /** 血条：低于 30% 变红并加脉冲 */
  setHp(hp, maxHp = 100) {
    const pct = Math.max(0, Math.min(100, (hp / maxHp) * 100));
    if (this.el.hpFill) {
      this.el.hpFill.style.width = `${pct}%`;
      this.el.hpFill.classList.toggle('low', pct <= 30);
    }
    if (this.el.hpNum) this.el.hpNum.textContent = String(Math.ceil(hp));
  }

  /** 波次初始化：显示第 N 波 / 共 M 个敌人 */
  setWave(index, count) {
    if (this.el.waveNum) this.el.waveNum.textContent = String(index);
    if (this.el.waveLeft) this.el.waveLeft.textContent = String(count);
    this.el.wavePill?.classList.add('show');
  }

  /** 波次进度：剩余敌人数实时更新 */
  setWaveProgress(alive, total) {
    if (this.el.waveLeft) this.el.waveLeft.textContent = String(alive);
  }

  /** 训练场模式：隐藏波次条 */
  hideWave() {
    this.el.wavePill?.classList.remove('show');
  }

  /* ---------------------- Stage 7：团队死斗比分 ---------------------- */

  showTDM(blue = 0, red = 0, time = 300) {
    this.el.tdmPill?.classList.add('show');
    this.setTDM(blue, red, time);
  }

  /** 热点战（Hardpoint）HUD 状态更新：圈内黄光边缘 + 状态胶囊 + 热点倒计时 */
  setHardpoint(hp) {
    const glow = document.getElementById('hp-edge-glow');
    const bar = document.getElementById('hp-banner');
    if (!hp || !hp.active) {
      glow?.classList.remove('on', 'contested', 'blue');
      bar?.classList.add('hidden');
      return;
    }
    bar?.classList.remove('hidden');
    const lbl = document.getElementById('hp-zone-label');
    const st = document.getElementById('hp-zone-state');
    const tm = document.getElementById('hp-zone-timer');
    if (lbl) lbl.textContent = hp.label;
    const sec = Math.max(0, Math.ceil(hp.timer));
    if (tm) tm.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    const stateText = hp.owner === 'contested'
      ? '争夺中 (CONTESTED)'
      : hp.playerInside
        ? '正在占领 (+1/秒)'
        : hp.owner === 'blue'
          ? '己方控制中 (+1/秒)'
          : hp.owner === 'red'
            ? '敌方占领中'
            : '前往占领热点';
    if (st) st.textContent = stateText;
    bar?.classList.toggle('contested', hp.owner === 'contested');
    bar?.classList.toggle('blue', hp.owner === 'blue');
    bar?.classList.toggle('red', hp.owner === 'red');
    if (glow) {
      glow.classList.toggle('on', !!hp.playerInside);
      glow.classList.toggle('contested', hp.playerInside && hp.owner === 'contested');
    }
  }

  hideTDM() {
    this.el.tdmPill?.classList.remove('show');
  }

  setTDM(blue, red, time = null) {
    if (this.el.tdmBlue) this.el.tdmBlue.textContent = String(blue);
    if (this.el.tdmRed) this.el.tdmRed.textContent = String(red);
    if (time !== null && this.el.tdmTime) {
      const t = Math.max(0, Math.ceil(time));
      this.el.tdmTime.textContent = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    }
  }

  /** 受击红屏：整屏边缘红色渐变闪一下，爆头更强 */
  flashDamage(strength = 0.55) {
    const el = this.el.damageFlash;
    if (!el) return;
    el.style.setProperty('--dmg-alpha', String(Math.min(1, strength)));
    el.classList.remove('on');
    void el.offsetWidth;   // reflow 重启动画
    el.classList.add('on');
  }

  /**
   * 低血红晕：由血量比值驱动，满血=0 完全消失，血越低越红。
   * 由 Game 每帧调用（回血时 ratio 上升 → CSS transition 平滑消退）。
   */
  setBloodVignette(hp, maxHp = 100) {
    const el = this.el.bloodVignette;
    if (!el) return;
    const ratio = Math.max(0, Math.min(1, hp / (maxHp || 100)));
    // 40% 血以下开始出现，到 0 血达到最大；用平方让低血段更明显
    const danger = Math.max(0, (0.4 - ratio) / 0.4);
    const alpha = Math.min(1, danger * danger * 1.05);
    el.style.setProperty('--blood-alpha', alpha.toFixed(3));
  }

  /**
   * 受击方向指示器：在屏幕中心对应角度生成一段红色弧，1 秒后自动移除。
   * angleDeg：0=正前方（屏幕上），顺时针增大；由 Game 从来袭点相对朝向算出。
   */
  showDamageDirection(angleDeg = 0) {
    const wrap = this.el.damageDirections;
    if (!wrap) return;
    const arc = document.createElement('div');
    arc.className = 'dmg-dir';
    arc.style.setProperty('--a', `${((angleDeg % 360) + 360) % 360}deg`);
    wrap.appendChild(arc);
    // 动画 1s 结束后移除，防止节点堆积
    setTimeout(() => arc.remove(), 1050);
  }

  /** 清空所有方向指示器（重生 / 回大厅时调用） */
  clearDamageDirections() {
    const wrap = this.el.damageDirections;
    if (wrap) wrap.replaceChildren();
  }

  /* ------------------------ 击杀图标（CoDM 式） ------------------------ */

  /** 当前装备的击杀图标款式（商城购买后由 Game 调 setKillIcon 切换） */
  setKillIcon(id) {
    this.killIconId = id || 'classic';
  }

  /** 低模骷髅 SVG：普通击杀白金色；爆头版红眼 + 右上角红 X */
  static skullSvg(headshot) {
    const eye = headshot ? '#ff4d5e' : '#20293a';
    return `<svg viewBox="0 0 56 56" xmlns="http://www.w3.org/2000/svg">
      <path d="M28 8c-9.4 0-17 6.9-17 15.6 0 5 2.5 9.3 6.4 12.1v5.8c0 1.3 1 2.3 2.3 2.3h16.6c1.3 0 2.3-1 2.3-2.3v-5.8c3.9-2.8 6.4-7.1 6.4-12.1C45 14.9 37.4 8 28 8z" fill="#f2f6ec" stroke="#20293a" stroke-width="1.6"/>
      <circle cx="21.4" cy="23.4" r="3.6" fill="${eye}"/>
      <circle cx="34.6" cy="23.4" r="3.6" fill="${eye}"/>
      <path d="M28 29.4l-2.4 4.8h4.8z" fill="#20293a"/>
      <path d="M24 38.5v5.2M28 38.5v5.2M32 38.5v5.2" stroke="#20293a" stroke-width="1.4" stroke-linecap="round"/>
      ${headshot ? `<g stroke="#ff4d5e" stroke-width="3.4" stroke-linecap="round"><path d="M40 6l10 10M50 6l-10 10"/></g>` : ''}
    </svg>`;
  }

  /** 恶魔之眼：猩红竖瞳；爆头时瞳孔收缩 + 周身魔纹尖刺点亮 */
  static demonSvg(headshot) {
    return `<svg viewBox="0 0 56 56" xmlns="http://www.w3.org/2000/svg">
      ${headshot ? `<g stroke="#ff4d5e" stroke-width="2.4" stroke-linecap="round">
        <path d="M28 4v7M14 8l3.5 6M42 8l-3.5 6M7 20l6.5 3M49 20l-6.5 3"/></g>` : ''}
      <ellipse cx="28" cy="28" rx="19" ry="12" fill="#3a0a10" stroke="#ff4d5e" stroke-width="2.2"/>
      <ellipse cx="28" cy="28" rx="${headshot ? 6.5 : 5}" ry="${headshot ? 10.5 : 9}" fill="#ff4d5e"/>
      <ellipse cx="28" cy="28" rx="1.8" ry="${headshot ? 5 : 4.4}" fill="#180206"/>
      <path d="M12 42l4 6M44 42l-4 6M22 44l2.5 6M34 44l-2.5 6" stroke="#ff4d5e" stroke-width="2.6" stroke-linecap="round"/>
    </svg>`;
  }

  /** 几何红X：斜切双叉；爆头时外圈展开一层红色方环 */
  static redxSvg(headshot) {
    return `<svg viewBox="0 0 56 56" xmlns="http://www.w3.org/2000/svg">
      ${headshot ? `<rect x="6" y="6" width="44" height="44" fill="none" stroke="#ff4d5e" stroke-width="2.6" transform="rotate(12 28 28)"/>` : ''}
      <g stroke="#ff4d5e" stroke-width="8.5" stroke-linecap="round">
        <path d="M17 17L39 39M39 17L17 39"/>
      </g>
      <g stroke="#7a1018" stroke-width="3" stroke-linecap="round">
        <path d="M17 17L39 39M39 17L17 39"/>
      </g>
    </svg>`;
  }

  /** 按款式取图形函数 */
  static killIconSvg(id, headshot) {
    if (id === 'demon') return HUD.demonSvg(headshot);
    if (id === 'redx') return HUD.redxSvg(headshot);
    return HUD.skullSvg(headshot);
  }

  /**
   * 击杀图标：屏幕中心偏上弹出，弹性缩放（过冲回弹），1.5s 后自动淡出。
   * 连续击杀时重启动画；爆头各款式有专属强化形态。
   */
  /** 阶段三升级：无畏契约风格中心高品质击杀/爆头动态勋章（含连杀计数 2X/3X/4X/ACE 能量翼） */
  showKillIcon(headshot = false) {
    const el = this.el.killIcon;
    if (!el) return;
    const now = performance.now();
    this._killStreak = (now - (this._lastKillAt || 0) < 4500) ? Math.min(5, (this._killStreak || 0) + 1) : 1;
    this._lastKillAt = now;
    const streakLabel = ['', '', 'DOUBLE', 'TRIPLE', 'QUADRA', 'ACE'][this._killStreak] || '';
    const ringCol = headshot ? '#ff2e5b' : (this._killStreak >= 3 ? '#ffd166' : '#00f0ff');
    const baseSvg = HUD.killIconSvg(this.killIconId || 'classic', headshot);
    el.innerHTML = `
      <div class="val-kill-emblem${headshot ? ' hs' : ''}" style="--kcol:${ringCol}">
        <svg class="val-kill-ring" viewBox="0 0 110 110" aria-hidden="true">
          <defs>
            <radialGradient id="kg" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stop-color="${ringCol}" stop-opacity="0.45"/>
              <stop offset="70%" stop-color="${ringCol}" stop-opacity="0.08"/>
              <stop offset="100%" stop-color="${ringCol}" stop-opacity="0"/>
            </radialGradient>
          </defs>
          <circle cx="55" cy="55" r="50" fill="url(#kg)"/>
          <polygon points="55,6 104,55 55,104 6,55" fill="none" stroke="${ringCol}" stroke-width="2.2" opacity="0.9"/>
          <polygon points="55,14 96,55 55,96 14,55" fill="none" stroke="#ffffff" stroke-width="1" opacity="0.45"/>
          ${headshot ? '<path d="M55 2v12M55 96v12M2 55h12M96 55h12" stroke="#ff2e5b" stroke-width="3" stroke-linecap="round"/>' : ''}
        </svg>
        <div class="val-kill-core">${baseSvg}</div>
        ${streakLabel ? `<div class="val-kill-streak">${streakLabel}</div>` : (headshot ? '<div class="val-kill-streak">HEADSHOT</div>' : '')}
      </div>`;
    el.classList.toggle('headshot', headshot);
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
  }

  /**
   * 命中伤害飘字：屏幕中心偏上弹出伤害数字（CoDM 式）。
   * 普通命中白金色、爆头红色带"爆头"字样，短暂上浮后淡出。
   */
  damagePop(amount, headshot = false, killed = false) {
    const root = this.root || document.getElementById('hud');
    if (!root) return;
    const node = document.createElement('div');
    node.className = 'damage-pop' + (headshot ? ' head' : '') + (killed ? ' killed' : '');
    node.innerHTML = `<b>${Math.round(amount)}</b>${headshot ? '<span>爆头</span>' : ''}`;
    // 轻微随机横向偏移，连发飘字不会完全重叠
    node.style.setProperty('--dx', `${(Math.random() - 0.5) * 34}px`);
    root.appendChild(node);
    void node.offsetWidth;
    node.classList.add('show');
    setTimeout(() => node.remove(), 750);
  }

  /** 击杀金币飘字：+15 */
  coinPop(amount) {    const root = document.getElementById('hud');
    if (!root) return;
    const node = document.createElement('div');
    node.className = 'coin-pop';
    node.textContent = `+${amount}`;
    root.appendChild(node);
    // 强制一次布局，让 transition 从初始状态开始
    void node.offsetWidth;
    node.classList.add('show');
    setTimeout(() => node.remove(), 1000);
  }

  /** 存档状态：saving / saved / error */
  setSync(status) {
    const tag = this.el.sync;
    if (!tag) return;
    clearTimeout(this._syncTimer);

    if (status === 'saving') {
      tag.textContent = '同步中…';
      tag.classList.add('show');
      return;
    }
    if (status === 'error') {
      tag.textContent = '云端同步失败 · 已保存在本地';
      tag.classList.add('show');
      return;
    }
    tag.textContent = '云存档已同步';
    tag.classList.add('show');
    this._syncTimer = setTimeout(() => tag.classList.remove('show'), 2200);
  }

  toast(text, ms = 2400) {
    if (!this.el.toastWrap) return;
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = text;
    this.el.toastWrap.appendChild(node);
    setTimeout(() => {
      node.style.transition = 'opacity .3s';
      node.style.opacity = '0';
      setTimeout(() => node.remove(), 320);
    }, ms);
  }

  fadeHint() {
    if (this.el.hint) this.el.hint.style.opacity = '0';
  }

  /** 阵亡倒计时：sec <= 0 或 null 时隐藏 */
  setRespawn(sec) {
    const el = this.el.respawn;
    if (!el) return;
    if (!(sec > 0)) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    const label = el.querySelector('span');
    if (label) label.textContent = `${Math.max(1, Math.ceil(sec))}s 后重生`;
  }
}
