import { WEAPON_DATA } from '../game/Weapons.js';

/**
 * TouchControls —— 移动端 / 平板虚拟触控层（v0.12.7 CODM 布局版）
 * ------------------------------------------------------------------
 * 原生 pointer 事件实现多点触控（每根手指一个 pointerId，可同时
 * 按住开火 + 摇杆移动 + 另一指转视角）：
 *
 *   · 左下虚拟摇杆：推杆 = WASD 八向；推到底自动冲刺；外圈冲刺指示环。
 *   · 双开火键（CODM 手游核心）：
 *       - 开火键1（主开火，右下最大圆）：按住开火，同时手指滑动可转视角；
 *       - 开火键2（固定开火，摇杆上方偏右）：按住开火但不滑动转视角，
 *         适合左手食指开火 + 右手大拇指搓屏的组合操作。
 *   · 右下按钮组：开镜（ADS，主开火左上）/ 换弹（左下）/ 蹲滑铲（正上）/
 *     跳跃（蹲上方）。全部映射成 InputManager 虚拟动作。
 *   · 切枪排：主武器 / 副武器 / 近战三个图标，血条上方一排。
 *   · 右半屏滑动转视角：复用 InputManager 的 drag 模式触摸路径。
 *
 * 自定义按键编辑（v0.12.7 增强版）：
 *   · 暂停菜单【自定义触控按键】进入：全部按键虚框高亮、战斗逻辑冻结；
 *   · 拖拽摆放位置；点选任意按键出现【大小】与【透明度】滑条；
 *   · 冲突检测：按键重叠 / 太靠近中心准星 → 红字警告（仍允许保存）；
 *   · 【完成】保存坐标+大小+透明度到 settings.touchLayout（云同步），
 *     【恢复默认】一键重置。
 *
 * body.touch-mode 时才显示；由 Game.refreshSettings 按设备分流开关。
 */

/**
 * 默认按钮布局（CODM 手游标准）。
 * 屏幕比例坐标 = 按钮中心点；x 从左、y 从上；scale 缩放；opacity 透明度。
 */
export const DEFAULT_TOUCH_LAYOUT = {
  joy:    { x: 0.115, y: 0.78,  scale: 1,    opacity: 0.9 },
  fire2:  { x: 0.245, y: 0.585, scale: 0.85, opacity: 0.75 }, // 固定开火（不能滑屏）
  fire:   { x: 0.85,  y: 0.72,  scale: 1,    opacity: 0.85 }, // 主开火（可滑屏）
  ads:    { x: 0.695, y: 0.575, scale: 1,    opacity: 0.85 }, // 主开火左上
  reload: { x: 0.695, y: 0.88,  scale: 1,    opacity: 0.85 }, // 主开火左下
  // v0.12.30 检视：换弹左侧，方便右手拇指按键看皮肤（对齐 CODM 的检视手势）
  inspect:{ x: 0.60,  y: 0.845, scale: 0.9,  opacity: 0.8 },
  crouch: { x: 0.85,  y: 0.535, scale: 1,    opacity: 0.85 }, // 主开火正上（蹲/滑铲）
  jump:   { x: 0.85,  y: 0.36,  scale: 1,    opacity: 0.85 }, // 蹲上方
  slots:  { x: 0.44,  y: 0.80,  scale: 1,    opacity: 0.9 },  // 切枪排（血条上方）
  bag:    { x: 0.34,  y: 0.905, scale: 1,    opacity: 0.9 },  // v0.12.18 背包（切枪排左下，换具体枪）
  pause:  { x: 0.952, y: 0.052, scale: 1,    opacity: 0.85 }, // 右上角设置/暂停齿轮
};

/** 按钮清单：key → 中文名（编辑面板用） */
export const TOUCH_KEY_NAMES = {
  joy: '移动摇杆', fire: '开火（滑动）', fire2: '开火（固定）', ads: '开镜', inspect: '检视武器',
  reload: '换弹', jump: '跳跃', crouch: '蹲/滑铲', slots: '切枪排', bag: '背包', pause: '设置/暂停',
};

/** 按钮基准直径（px）：scale 滑条以此为 100% */
const BASE_SIZE = {
  joy: 128, fire: 96, fire2: 78, ads: 64, reload: 56, inspect: 52, jump: 64, crouch: 58, slots: null, bag: 52,
};

/** v0.12.7：只贴屏幕边缘（整个屏幕都可放，仅防拖出画面外） */
function clampLayout(pos) {
  return {
    x: Math.max(0.02, Math.min(0.98, pos.x)),
    y: Math.max(0.02, Math.min(0.98, pos.y)),
  };
}

export class TouchControls {
  constructor({ input, store, toast, game } = {}) {
    this.input = input;
    this.store = store;
    this.toast = toast || (() => {});
    this.game = game || null;      // 切枪排需要 weapon / hud
    this.root = null;
    this.editing = false;
    this.visible = false;
    this.layout = this._loadLayout();
    this._joyId = null;      // 摇杆 pointerId
    this._joyVec = { x: 0, y: 0 };
    this._sprintT = 0;
    this._fireId = null;     // 主开火 pointerId（滑动开火）
    this._fire2Id = null;    // 固定开火 pointerId
    this._fire2Held = false; // 固定开火按住中（两个开火键共用 fire 动作，需互持计数）
    this._adsHold = false;
    this._dragBtn = null;    // 编辑模式下正在拖的按钮 key
    this._selected = null;   // 编辑模式当前选中的按钮 key
    this._fireSlide = null;  // 主开火滑动转视角：{ active, lastX, lastY }
    this._layoutSig = JSON.stringify(this.layout);

    /* v0.12.10：布局加载时机修复。
     * 构造函数读 store 的时机早于登录/云档灌入（hydrateProfile 是异步的），
     * 读到的永远是默认布局——这就是「自定义键位保存了但重进失效」的根因。
     * 这里订阅 settings 子树：云档/本地档灌入后自动重读布局并重摆按键。 */
    this._unwatchLayout = this.store?.watch('settings', () => this._reloadLayoutFromStore());
  }

  /* ------------------------------ 布局存取 ------------------------------ */

  _loadLayout() {
    const saved = this.store?.get('settings.touchLayout');
    const out = {};
    for (const [k, def] of Object.entries(DEFAULT_TOUCH_LAYOUT)) {
      const v = saved?.[k];
      out[k] = {
        x: (v && Number.isFinite(v.x)) ? v.x : def.x,
        y: (v && Number.isFinite(v.y)) ? v.y : def.y,
        // v0.12.15：缩放上限 2→2.6（固定开火键等小键可拉得更大）
        scale: (v && Number.isFinite(v.scale) && v.scale >= 0.5 && v.scale <= 2.6) ? v.scale : def.scale,
        opacity: (v && Number.isFinite(v.opacity)) ? Math.min(1, Math.max(0.25, v.opacity)) : def.opacity,
      };
    }
    return out;
  }

  saveLayout() {
    this.store?.set('settings.touchLayout', JSON.parse(JSON.stringify(this.layout)));
    this._layoutSig = JSON.stringify(this.layout);
  }

  /**
   * v0.12.10：settings 变化（云档灌入 / 换账号 / 恢复默认）后重读布局。
   * - 编辑会话期间跳过（编辑独占 layout，退出时统一 saveLayout）；
   * - 用签名比对避免无关设置（灵敏度等）变化时无谓重摆；
   * - saveLayout 自身触发的通知签名相同，不会产生回环。
   */
  _reloadLayoutFromStore() {
    if (this.editing) return;
    const next = this._loadLayout();
    const sig = JSON.stringify(next);
    if (sig === this._layoutSig) return;
    this.layout = next;
    this._layoutSig = sig;
    this._applyLayout();
  }

  resetLayout() {
    this.layout = JSON.parse(JSON.stringify(DEFAULT_TOUCH_LAYOUT));
    this.saveLayout();
    this._applyLayout();
    this._select(null);
  }

  /* ------------------------------ DOM 构建 ------------------------------ */

  mount(parent = document.getElementById('hud')) {
    // 复用 index.html 里的静态容器（不存在时自建，便于独立测试）
    const el = document.getElementById('touch-ui') || document.createElement('div');
    el.id = 'touch-ui';
    el.className = 'touch-ui';
    el.innerHTML = `
      <div class="tc-zone tc-joy-zone" data-tc="joyZone">
        <div class="tc-joy" data-tc="joy">
          <i class="tc-sprint-ring" data-tc="sprintRing"></i>
          <i class="tc-stick" data-tc="stick"></i>
        </div>
      </div>
      <button type="button" class="tc-btn tc-fire"    data-tc="fire"    aria-label="开火"><span>开火</span></button>
      <button type="button" class="tc-btn tc-fire2"   data-tc="fire2"   aria-label="固定开火"><span>开火</span></button>
      <button type="button" class="tc-btn tc-ads"     data-tc="ads"     aria-label="开镜"><span>开镜</span></button>
      <button type="button" class="tc-btn tc-inspect" data-tc="inspect" aria-label="检视武器"><span>检视</span></button>
      <button type="button" class="tc-btn tc-reload"  data-tc="reload"  aria-label="换弹"><span>换弹</span></button>
      <button type="button" class="tc-btn tc-jump"    data-tc="jump"    aria-label="跳跃"><span>跳</span></button>
      <button type="button" class="tc-btn tc-crouch"  data-tc="crouch"  aria-label="蹲下"><span>蹲</span></button>
      <button type="button" class="tc-btn tc-pause"   data-tc="pause"   aria-label="设置"><span>⚙</span></button>
      <div class="tc-slots" data-tc="slots">
        <button type="button" class="tc-slot" data-tc-slot="primary"><b>1</b><span>主</span></button>
        <button type="button" class="tc-slot" data-tc-slot="secondary"><b>2</b><span>副</span></button>
        <button type="button" class="tc-slot" data-tc-slot="melee"><b>3</b><span>刀</span></button>
      </div>
      <button type="button" class="tc-btn tc-bag" data-tc="bag" aria-label="背包"><span>🎒</span><small>背包</small></button>
      <div class="tc-edit-bar hidden" data-tc="editBar">
        <b>拖动摆放 · 点选按键调大小/透明度</b>
        <span class="tc-edit-warn" data-tc="editWarn"></span>
        <button type="button" data-tc="editSave">完成</button>
        <button type="button" data-tc="editReset">恢复默认</button>
      </div>
      <div class="tc-adjust hidden" data-tc="adjust">
        <div class="tc-adjust-name" data-tc="adjName">—</div>
        <label>大小<input type="range" data-tc="adjScale" min="60" max="260" step="5" value="100" /><b data-tc="adjScaleVal">100%</b></label>
        <label>透明<input type="range" data-tc="adjOpacity" min="30" max="100" step="5" value="100" /><b data-tc="adjOpacityVal">100%</b></label>
        <button type="button" class="tc-adjust-close" data-tc="adjClose">✕</button>
      </div>
      <!-- v0.12.18 局内背包：点背包按钮弹出，切换主/副/近战的具体枪械 -->
      <div class="tc-bag-panel hidden" data-tc="bagPanel">
        <div class="tc-bag-head"><b>背包 · 换枪</b><button type="button" data-tc="bagClose">✕</button></div>
        <div class="tc-bag-body" data-tc="bagBody"></div>
      </div>
    `;
    (parent || document.body).appendChild(el);
    this.root = el;

    // v0.12.20：趴下键已在 v0.12.17 删除。真机若因缓存/旧云档仍残留 data-tc="prone"
    // 的按钮，这里主动清掉，确保界面不再出现趴下键。
    el.querySelectorAll('[data-tc="prone"], .tc-prone').forEach((n) => n.remove());

    this._bindControls();
    this._applyLayout();
    this.setVisible(false);
  }

  get _keys() {
    return ['joy', 'fire', 'fire2', 'ads', 'inspect', 'reload', 'jump', 'crouch', 'slots', 'bag', 'pause'];
  }

  get _btns() {
    return {
      fire:    this.root.querySelector('[data-tc="fire"]'),
      fire2:   this.root.querySelector('[data-tc="fire2"]'),
      ads:     this.root.querySelector('[data-tc="ads"]'),
      inspect: this.root.querySelector('[data-tc="inspect"]'),
      reload:  this.root.querySelector('[data-tc="reload"]'),
      jump:    this.root.querySelector('[data-tc="jump"]'),
      crouch:  this.root.querySelector('[data-tc="crouch"]'),
      slots:   this.root.querySelector('[data-tc="slots"]'),
      bag:     this.root.querySelector('[data-tc="bag"]'),
      pause:   this.root.querySelector('[data-tc="pause"]'),
    };
  }

  _applyLayout() {
    if (!this.root) return;
    const place = (key, pos) => {
      const node = this.root.querySelector(`[data-tc="${key}"]`);
      if (!node) return;
      node.style.left = `${(pos.x * 100).toFixed(2)}%`;
      node.style.top = `${(pos.y * 100).toFixed(2)}%`;
      // scale 通过 transform 缩放（渲染与点击命中都跟随），joy 特殊：内部 stick 也要缩放
      const s = pos.scale || 1;
      node.style.transform = `translate(-50%, -50%) scale(${s.toFixed(3)})`;
      node.style.opacity = String(pos.opacity ?? 1);
    };
    for (const k of this._keys) place(k, this.layout[k]);
  }

  setVisible(v) {
    this.visible = Boolean(v);
    if (!this.root) return;
    this.root.classList.toggle('hidden', !this.visible);
    if (!this.visible) this._releaseAll();
  }

  /* ------------------------------ 动作注入 ------------------------------ */

  _press(action) { this.input?.setVirtual(action, true); }
  _release(action) { this.input?.setVirtual(action, false); }

  _releaseAll() {
    for (const a of ['fire', 'ads', 'reload', 'jump', 'crouch', 'forward', 'back', 'left', 'right', 'sprint']) {
      this._release(a);
    }
    this._joyId = null;
    this._joyVec.x = 0; this._joyVec.y = 0;
    this._fireId = null;
    this._fire2Id = null;
    this._fire2Held = false;
    this._fireSlide = null;
    this._adsHold = false;
    this._updateJoyVisual(0, 0);
  }

  /* ------------------------------ 事件绑定 ------------------------------ */

  _bindControls() {
    const root = this.root;

    /* ---- 摇杆：pointerdown 在摇杆底盘上开始，move 算方向，up 归零 ---- */
    const joyZone = root.querySelector('[data-tc="joyZone"]');
    const joyEl = root.querySelector('[data-tc="joy"]');
    const stick = root.querySelector('[data-tc="stick"]');

    joyZone.addEventListener('pointerdown', (e) => {
      if (this.editing) { this._select('joy'); this._startDrag('joy', joyEl, e); return; }
      if (this._joyId !== null) return;
      this._joyId = e.pointerId;
      // 合成指针（自动化测试 / 部分安卓 WebView）没有活动 pointer，捕获失败可忽略
      try { joyZone.setPointerCapture(e.pointerId); } catch { /* 无捕获也能跟随 move */ }
      this._joyCenter = this._centerOf(joyEl);
      this._updateJoy(e.clientX, e.clientY);
      e.preventDefault();
    });
    joyZone.addEventListener('pointermove', (e) => {
      if (this.editing || e.pointerId !== this._joyId) return;
      this._updateJoy(e.clientX, e.clientY);
    });
    const joyEnd = (e) => {
      if (e.pointerId !== this._joyId) return;
      this._joyId = null;
      this._joyVec.x = 0; this._joyVec.y = 0;
      this._sprintT = 0;
      this._release('forward'); this._release('back');
      this._release('left'); this._release('right');
      this._release('sprint');
      this._updateJoyVisual(0, 0);
    };
    joyZone.addEventListener('pointerup', joyEnd);
    joyZone.addEventListener('pointercancel', joyEnd);

    /* ---- 功能按钮 ---- */
    const adsMode = () => this.store?.get('settings.adsMode') || 'hold';

    /**
     * 主开火（fire）：按住开火 + 手指滑动超过 8px 后转为"滑动开火"——
     * 位移注入 InputManager.mouseDelta 转视角，开火保持到松手（CODM 手感）。
     */
    const bindFireSlide = (btn) => {
      btn.addEventListener('pointerdown', (e) => {
        if (this.editing) { this._select('fire'); this._startDrag('fire', btn, e); return; }
        btn.classList.add('active');
        this._press('fire');
        this._fireId = e.pointerId;
        this._fireSlide = { active: false, lastX: e.clientX, lastY: e.clientY, id: e.pointerId };
        try { btn.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        e.preventDefault();
      });
      btn.addEventListener('pointermove', (e) => {
        if (this.editing) return;   // 编辑模式拖拽走 _startDrag 通道
        const fs = this._fireSlide;
        if (!fs || e.pointerId !== fs.id) return;
        const dx = e.clientX - fs.lastX;
        const dy = e.clientY - fs.lastY;
        if (!fs.active) {
          // 位移超过 8px 才开始转视角：轻点开火不会乱晃镜头
          if (Math.hypot(dx, dy) < 8) return;
          fs.active = true;
        }
        fs.lastX = e.clientX; fs.lastY = e.clientY;
        if (this.input?.mouseDelta) {
          this.input.mouseDelta.x += dx;
          this.input.mouseDelta.y += dy;
        }
      });
      const end = (e) => {
        if (this._fireSlide && e.pointerId !== this._fireSlide.id) return;
        btn.classList.remove('active');
        // 双开火互持：主开火松手时若固定开火仍按住，fire 动作继续保持
        if (!this._fire2Held) this._release('fire');
        if (e.pointerId === this._fireId) this._fireId = null;
        this._fireSlide = null;
      };
      btn.addEventListener('pointerup', end);
      btn.addEventListener('pointercancel', end);
      // 手指滑出按钮也要松开（触屏常见操作）——滑动开火有指针捕获，一般不会触发
      btn.addEventListener('pointerleave', (e) => { if (!this.editing) end(e); });
    };

    /** 固定开火（fire2）：按住开火，绝不转视角 —— 指针捕获在按钮上，move 不外泄 */
    const bindBtn = (key, action, opts = {}) => {
      const btn = this._btns[key];
      if (!btn) return;
      btn.addEventListener('pointerdown', (e) => {
        if (this.editing) { this._select(key); this._startDrag(key, btn, e); return; }
        btn.classList.add('active');
        // v0.12.9：功能键统一指针捕获 —— 手指按下后轻微打滑不会触发
        // pointerleave 断火（固定开火"按了没反应"的常见根因）
        try { btn.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        if (key === 'ads') {
          // v0.12.10：开镜状态机收口到触控层。
          // 旧版 toggle 模式 _press('ads') 后从不释放，'ads' 永久驻留
          // virtualDown —— 第二次点击时 setVirtual(true) 发现键已在集合里，
          // virtualPressed 不再加边沿，wasPressed('ads') 永不触发 → 关不了镜。
          if (adsMode() === 'toggle') {
            this._press('ads');
            this._release('ads');   // 同步按下+抬起：只留下单帧边沿，virtualDown 保持干净
          } else {
            this._press('ads');
            this._adsHold = true;
          }
          // v0.12.15 修复「开镜时无法滑动转视角」：开镜键设了 pointer capture，
          // 这只手指的 pointermove 全被路由到这里、且旧版没有 move 处理 → 滑动丢失。
          // 记录起点，把按住开镜期间的滑动注入 mouseDelta 转视角（不触发开火）。
          this._adsSlide = { id: e.pointerId, lastX: e.clientX, lastY: e.clientY };
        } else {
          if (action) this._press(action);
          if (key === 'fire2') { this._fire2Id = e.pointerId; this._fire2Held = true; }
        }
        e.preventDefault();
      });
      // v0.12.15：按住开镜时滑动也转视角（指针捕获把 move 路由到本键，必须在此消费）
      btn.addEventListener('pointermove', (e) => {
        if (this.editing || key !== 'ads') return;
        const sl = this._adsSlide;
        if (!sl || e.pointerId !== sl.id) return;
        const dx = e.clientX - sl.lastX;
        const dy = e.clientY - sl.lastY;
        sl.lastX = e.clientX; sl.lastY = e.clientY;
        if (this.input?.mouseDelta) {
          this.input.mouseDelta.x += dx;
          this.input.mouseDelta.y += dy;
        }
      });
      const end = () => {
        btn.classList.remove('active');
        if (key === 'ads') {
          // 按住模式松手收镜；切换模式由 WeaponSystem 的 wasPressed 处理
          if (this._adsHold) { this._release('ads'); this._adsHold = false; }
          this._adsSlide = null;   // v0.12.15：清掉开镜滑动跟手状态
          return;
        }
        if (action) {
          // 双开火互持：固定开火松手时若主开火仍按住，fire 动作继续保持
          if (key === 'fire2' && this._fireId !== null) { /* 主开火仍按住 */ }
          else this._release(action);
        }
        if (key === 'fire2' && this._fire2Id !== null) { this._fire2Id = null; this._fire2Held = false; }
      };
      btn.addEventListener('pointerup', end);
      btn.addEventListener('pointercancel', end);
      btn.addEventListener('pointerleave', (e) => { if (!this.editing) end(e); });
      // v0.12.10：指针捕获意外丢失（系统弹窗/多指抢捕获）也必须收镜
      btn.addEventListener('lostpointercapture', () => { if (!this.editing) end(); });
    };

    bindFireSlide(this._btns.fire);
    bindBtn('fire2', 'fire');   // 固定开火：同一个 fire 动作（互持计数防误松）
    bindBtn('ads', 'ads');
    bindBtn('reload', 'reload', { tap: true });
    bindBtn('jump', 'jump', { tap: true });
    bindBtn('crouch', 'crouch');

    /* ---- v0.12.30 检视：移动端没有 T 键，这里直接驱动现有的检视动画 ---- */
    const inspectBtn = this._btns.inspect;
    inspectBtn?.addEventListener('pointerdown', (e) => {
      if (this.editing) { this._select('inspect'); this._startDrag('inspect', inspectBtn, e); return; }
      e.preventDefault();
      e.stopPropagation();
      // 检视期间武器系统自己会禁开火；这里只负责把"按下"的手感做出来
      inspectBtn.classList.add('active');
      setTimeout(() => inspectBtn.classList.remove('active'), 220);
      this.game?.weapon?.inspect?.();
    });

    /* ---- v0.12.9 右上角设置/暂停齿轮：点按打开暂停菜单 ---- */
    this._btns.pause?.addEventListener('pointerdown', (e) => {
      if (this.editing) { this._select('pause'); this._startDrag('pause', this._btns.pause, e); return; }
      e.preventDefault();
      this.game?.pause?.();
    });

    /* ---- 切枪排：点按切换主/副/近战；编辑模式整排可拖 ---- */
    const slotsEl = this._btns.slots;
    slotsEl?.addEventListener('pointerdown', (e) => {
      if (this.editing) { this._select('slots'); this._startDrag('slots', slotsEl, e); return; }
      const chip = e.target.closest('[data-tc-slot]');
      if (!chip) return;
      const slot = chip.dataset.tcSlot;
      if (this.game?.weapon?.switchToSlot?.(slot)) {
        this.game?.hud?.setActiveSlot?.(slot);
        chip.classList.add('tapped');
        setTimeout(() => chip.classList.remove('tapped'), 160);
      }
      e.preventDefault();
    });

    /* ---- v0.12.18 背包：点按弹出武器面板，切换主/副/近战的具体枪 ---- */
    this._btns.bag?.addEventListener('pointerdown', (e) => {
      if (this.editing) { this._select('bag'); this._startDrag('bag', this._btns.bag, e); return; }
      e.preventDefault();
      e.stopPropagation();
      this._openBag();
    });
    root.querySelector('[data-tc="bagClose"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._closeBag();
    });
    // 面板内点击选枪（事件委托）
    const bagBody = root.querySelector('[data-tc="bagBody"]');
    bagBody?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-bag-weapon]');
      if (!btn) { e.stopPropagation(); return; }
      const id = btn.dataset.bagWeapon;
      const slot = btn.dataset.bagSlot;
      this._equipFromBag(slot, id);
    });

    /* ---- 编辑模式工具条 + 大小/透明度调节面板 ---- */
    root.querySelector('[data-tc="editSave"]')?.addEventListener('click', () => this.exitEdit(true));
    root.querySelector('[data-tc="editReset"]')?.addEventListener('click', () => {
      this.resetLayout();
      this.toast?.('触控布局已恢复默认', 1800);
    });
    root.querySelector('[data-tc="adjClose"]')?.addEventListener('click', () => this._select(null));

    const scaleSlider = root.querySelector('[data-tc="adjScale"]');
    const opacitySlider = root.querySelector('[data-tc="adjOpacity"]');
    scaleSlider?.addEventListener('input', () => {
      if (!this._selected) return;
      const pct = Number(scaleSlider.value);
      this.layout[this._selected].scale = pct / 100;
      root.querySelector('[data-tc="adjScaleVal"]').textContent = `${pct}%`;
      this._applyLayout();
      this._checkConflicts();
    });
    opacitySlider?.addEventListener('input', () => {
      if (!this._selected) return;
      const pct = Number(opacitySlider.value);
      this.layout[this._selected].opacity = pct / 100;
      root.querySelector('[data-tc="adjOpacityVal"]').textContent = `${pct}%`;
      this._applyLayout();
    });
  }

  _centerOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, r: r.width / 2 };
  }

  _updateJoy(cx, cy) {
    const c = this._joyCenter || (this._joyCenter = this._centerOf(this.root?.querySelector('[data-tc="joy"]') || this.root));
    const R = Math.max(30, (c.r || 56) * 0.92);
    let dx = cx - c.x;
    let dy = cy - c.y;
    const len = Math.hypot(dx, dy);
    if (len > R) { dx = (dx / len) * R; dy = (dy / len) * R; }
    const nx = dx / R;
    const ny = dy / R;
    this._joyVec.x = nx;
    this._joyVec.y = ny;

    // 死区 0.22；八向：前后左右各按分量阈值点亮（斜推 = 双动作并发）
    const DZ = 0.22;
    this._press2('forward', ny < -DZ);
    this._press2('back', ny > DZ);
    this._press2('left', nx < -DZ);
    this._press2('right', nx > DZ);

    // 推到底（≥0.92 持续 0.12s）自动冲刺
    const mag = Math.hypot(nx, ny);
    if (mag >= 0.92) this._sprintT += 1 / 60;
    else this._sprintT = 0;
    this._press2('sprint', this._sprintT >= 0.12);

    this._updateJoyVisual(nx, ny);
  }

  _press2(action, on) {
    const cur = this.input?.virtualDown.has(action);
    if (on && !cur) this._press(action);
    else if (!on && cur) this._release(action);
  }

  /* --------------------------- v0.12.18 局内背包 --------------------------- */

  /** 打开背包：按主/副/近战分组列出全部已解锁武器，当前装备高亮 */
  _openBag() {
    if (!this.root || this.editing) return;
    const panel = this.root.querySelector('[data-tc="bagPanel"]');
    const body = this.root.querySelector('[data-tc="bagBody"]');
    if (!panel || !body) return;
    const slots = this.store?.get('loadout.slots') || {};
    const activeSlot = this.store?.get('loadout.activeSlot') || this.game?.weapon?.activeSlot || 'primary';
    const slotLabel = { primary: '主武器', secondary: '副武器', melee: '近战' };
    const catShort = { AR: '突击步枪', SMG: '冲锋枪', SR: '狙击枪', LMG: '轻机枪', SHOTGUN: '霰弹枪', PISTOL: '手枪', MELEE: '近战' };
    let html = '';
    for (const slot of ['primary', 'secondary', 'melee']) {
      const list = Object.values(WEAPON_DATA).filter((w) => w.slot === slot
        && this.store?.isWeaponUnlocked?.(w.id, w));
      if (!list.length) continue;
      html += `<div class="tc-bag-group"><div class="tc-bag-group-t">${slotLabel[slot]}</div><div class="tc-bag-grid">`;
      for (const w of list) {
        const equipped = slots[slot] === w.id;
        const active = equipped && slot === activeSlot;
        html += `<button type="button" class="tc-bag-item${equipped ? ' eq' : ''}${active ? ' active' : ''}"
          data-bag-slot="${slot}" data-bag-weapon="${w.id}">
          <b>${w.name}</b><span>${catShort[w.category] || w.category}</span>
          ${equipped ? '<i>已装备</i>' : ''}
        </button>`;
      }
      html += '</div></div>';
    }
    body.innerHTML = html || '<div class="tc-bag-empty">暂无可用武器</div>';
    panel.classList.remove('hidden');
    this._bagOpen = true;
    this.game?.input?.clearVirtual?.();  // 打开背包时松开所有虚拟按键，避免误开火/移动
  }

  _closeBag() {
    const panel = this.root?.querySelector('[data-tc="bagPanel"]');
    panel?.classList.add('hidden');
    this._bagOpen = false;
  }

  /** 从背包装备并切到对应槽位 */
  _equipFromBag(slot, id) {
    if (!slot || !id || !WEAPON_DATA[id]) return;
    this.store?.equipWeapon(slot, id);
    // 让 WeaponSystem 同步新的槽位映射（内部会重建枪模）
    this.game?.weapon?.setLoadout?.({ [slot]: id });
    const switched = this.game?.weapon?.switchToSlot?.(slot);
    if (switched) this.game?.hud?.setActiveSlot?.(slot);
    this.toast?.(`已装备 ${WEAPON_DATA[id].name}`, 1400);
    this._closeBag();
  }

  _updateJoyVisual(nx, ny) {
    const stick = this.root?.querySelector('[data-tc="stick"]');
    if (!stick) return;
    const R = 30;
    stick.style.transform = `translate(${(nx * R).toFixed(1)}px, ${(ny * R).toFixed(1)}px)`;
  }

  /* --------------------------- 自定义按键编辑 --------------------------- */

  enterEdit() {
    if (!this.root) return;
    this.editing = true;
    this.root.classList.add('editing');
    this.root.querySelector('[data-tc="editBar"]')?.classList.remove('hidden');
    this._checkConflicts();
    this.toast?.('拖动摆放位置 · 点选按键调大小与透明度 · 完成后保存', 3000);
  }

  exitEdit(save = true) {
    if (!this.root) return;
    this.editing = false;
    this.root.classList.remove('editing');
    this.root.querySelector('[data-tc="editBar"]')?.classList.add('hidden');
    this._select(null);
    if (save) {
      this.saveLayout();
      this.toast?.('触控布局已保存并同步云端', 2000);
    }
    this.onEditEnd?.(save);   // main.js 借此恢复设备分流的显隐状态
  }

  /** 点选按键：弹出大小/透明度滑条面板 */
  _select(key) {
    this._selected = key;
    const panel = this.root?.querySelector('[data-tc="adjust"]');
    if (!panel) return;
    if (!key) { panel.classList.add('hidden'); return; }
    const pos = this.layout[key];
    panel.classList.remove('hidden');
    panel.querySelector('[data-tc="adjName"]').textContent = TOUCH_KEY_NAMES[key] || key;
    const scaleSlider = panel.querySelector('[data-tc="adjScale"]');
    const opacitySlider = panel.querySelector('[data-tc="adjOpacity"]');
    scaleSlider.value = String(Math.round((pos.scale || 1) * 100));
    opacitySlider.value = String(Math.round((pos.opacity ?? 1) * 100));
    panel.querySelector('[data-tc="adjScaleVal"]').textContent = `${scaleSlider.value}%`;
    panel.querySelector('[data-tc="adjOpacityVal"]').textContent = `${opacitySlider.value}%`;
  }

  _startDrag(key, btn, e) {
    this._dragBtn = { key, btn, id: e.pointerId };
    try { btn.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    e.preventDefault();
    const move = (ev) => {
      if (!this._dragBtn || ev.pointerId !== this._dragBtn.id) return;
      const pos = clampLayout({ x: ev.clientX / window.innerWidth, y: ev.clientY / window.innerHeight });
      this.layout[key] = { ...this.layout[key], ...pos };
      this._applyLayout();
      this._checkConflicts();
    };
    const up = () => {
      this._dragBtn = null;
      btn.removeEventListener('pointermove', move);
      btn.removeEventListener('pointerup', up);
      btn.removeEventListener('pointercancel', up);
    };
    btn.addEventListener('pointermove', move);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
  }

  /**
   * 冲突检测（编辑模式实时跑）：
   *   1. 按键互相重叠 —— 两圆心距 < 半径和的 88%；
   *   2. 太靠近中心准星 —— 按钮中心进入屏幕中央 16%×13% 的矩形区。
   * 命中即红字警告，但允许保存（玩家自担）。
   */
  _checkConflicts() {
    const warn = this.root?.querySelector('[data-tc="editWarn"]');
    if (!warn || !this.editing) return;
    const R = { joy: 0.075, fire: 0.055, fire2: 0.05, ads: 0.042, inspect: 0.036, reload: 0.038, jump: 0.042, crouch: 0.038, slots: 0.075, pause: 0.032 };
    const keys = this._keys;
    const msgs = [];

    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const a = this.layout[keys[i]], b = this.layout[keys[j]];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const sum = ((R[keys[i]] || 0.04) + (R[keys[j]] || 0.04)) * 0.88;
        if (dist < sum) {
          msgs.push(`${TOUCH_KEY_NAMES[keys[i]]} 与 ${TOUCH_KEY_NAMES[keys[j]]} 重叠`);
          break;
        }
      }
    }
    for (const k of keys) {
      const p = this.layout[k];
      if (Math.abs(p.x - 0.5) < 0.16 && Math.abs(p.y - 0.5) < 0.13) {
        msgs.push(`${TOUCH_KEY_NAMES[k]} 太靠近中心准星`);
      }
    }
    // 去重 + 截断
    const uniq = [...new Set(msgs)];
    warn.textContent = uniq.length ? (uniq.length > 2 ? `${uniq.slice(0, 2).join('；')} 等 ${uniq.length} 处冲突` : uniq.join('；')) : '';
    warn.classList.toggle('show', uniq.length > 0);
    return uniq;
  }

  /* ------------------------------ 每帧刷新 ------------------------------ */

  /** Game 主循环调用：冲刺计时 + 冲刺指示环点亮（与帧率解耦） */
  update(dt) {
    // v0.12.10 兜底：任何路径残留的 ads 常按（切模式瞬间 / 事件被吃）直接掐掉。
    // hold 模式按下期间 _adsHold === true，不受影响；toggle 模式 virtualDown
    // 里本就不该有 'ads'，出现即残留。
    if (this.input?.virtualDown.has('ads') && !this._adsHold) this._release('ads');
    if (this._joyId !== null && Math.hypot(this._joyVec.x, this._joyVec.y) >= 0.92) {
      this._sprintT += dt;
      this._press2('sprint', this._sprintT >= 0.12);
    }
    // 外圈冲刺指示：冲刺动作激活时点亮
    const ring = this.root?.querySelector('[data-tc="sprintRing"]');
    if (ring) ring.classList.toggle('on', this.input?.virtualDown.has('sprint') === true);
  }
}
