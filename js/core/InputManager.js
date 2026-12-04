/**
 * InputManager —— 输入抽象层（与 UI 完全解耦）
 * ------------------------------------------------------------------
 * 设计目标：现在只服务「移动」，但 Stage 4 的自定义键位 / 组合键 /
 * 鼠标侧键 / 冲突检测都不需要改动本文件的使用方（Player / Game）。
 *
 * 一个 action 可以绑定多条「键位组合」，每条组合是一个 code 数组：
 *   forward:  [['KeyW'], ['ArrowUp']]      // 两种按法都算前进
 *   slide:    [['ShiftLeft', 'KeyC']]      // 必须同时按下 = 组合键
 *
 * code 规则：
 *   键盘 → KeyboardEvent.code（布局无关，"KeyW" 而不是 "w"）
 *   鼠标 → Mouse0 左键 / Mouse1 中键 / Mouse2 右键 / Mouse3·Mouse4 侧键
 *
 * 新增 action 只要在 ACTION_META + DEFAULT_BINDINGS 里加一行，
 * 无需改任何事件处理代码。
 */

/** 所有可绑定的动作。label/group 供未来设置界面直接渲染。 */
export const ACTION_META = {
  forward:  { label: '前进',     group: '移动' },
  back:     { label: '后退',     group: '移动' },
  left:     { label: '左移',     group: '移动' },
  right:    { label: '右移',     group: '移动' },
  sprint:   { label: '冲刺',     group: '移动' },
  jump:     { label: '跳跃',     group: '移动' },
  crouch:   { label: '蹲下',     group: '战术' },
  slide:    { label: '滑铲',     group: '战术' },
  fire:     { label: '开火',     group: '战斗' },
  ads:      { label: '开镜',     group: '战斗' },
  reload:   { label: '换弹',     group: '战斗' },
  swap:     { label: '切换武器', group: '战斗' },
  inspect:  { label: '检视武器', group: '战斗' },
  pause:    { label: '暂停',     group: '系统' },
};

/** 默认键位（数组套数组 = 同一动作的多套按法） */
export const DEFAULT_BINDINGS = {
  forward:  [['KeyW']],
  back:     [['KeyS']],
  left:     [['KeyA']],
  right:    [['KeyD']],
  sprint:   [['ShiftLeft'], ['ShiftRight']],
  jump:     [['Space']],
  crouch:   [['KeyC']],                // 不绑 Ctrl：Ctrl+W 会被浏览器吃掉并关标签页
  slide:    [['ShiftLeft', 'KeyC'], ['ShiftRight', 'KeyC']], // 组合键：冲刺 + 蹲
  fire:     [['Mouse0']],
  ads:      [['Mouse2']],
  reload:   [['KeyR']],
  swap:     [['KeyQ']],
  inspect:  [['KeyT']],    // 参考 CS 的 F / 瓦罗兰特的 Y；F 在拖拽模式被开火占用，故用 T
  pause:    [['Escape']],
};

const CODE_LABELS = {
  Space: '空格', Escape: 'Esc', Tab: 'Tab', Enter: 'Enter', Backspace: '退格',
  ShiftLeft: '左Shift', ShiftRight: '右Shift',
  ControlLeft: '左Ctrl', ControlRight: '右Ctrl',
  AltLeft: '左Alt', AltRight: '右Alt',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Mouse0: '鼠标左键', Mouse1: '鼠标中键', Mouse2: '鼠标右键',
  Mouse3: '鼠标侧键1', Mouse4: '鼠标侧键2',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
  Backslash: '\\', BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=',
  CapsLock: 'Caps', PageUp: 'PgUp', PageDown: 'PgDn',
};

/** 浏览器默认行为会干扰游戏的键：滚屏 / Tab 跳焦点 / 退格返回 等 */
const RESERVED_KEYS = new Set([
  'Space', 'Tab', 'Backspace',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End', 'Quote', 'Slash',
]);

/** 鼠标 e.button → 内部 code */
const MOUSE_BUTTON_MAP = { 0: 'Mouse0', 1: 'Mouse1', 2: 'Mouse2', 3: 'Mouse3', 4: 'Mouse4' };

/**
 * 浏览器保留的「网页无法拦截」组合键。
 * Ctrl/⌘ + W/T/N 由浏览器进程直接处理，preventDefault 无效，
 * 这里只能识别并向玩家提示（Game 里挂了 toast）。因此默认键位绝不使用 Ctrl。
 */
const BROWSER_CHORDS = new Set(['KeyW', 'KeyT', 'KeyN']);

export class InputManager {
  /**
   * 视角控制模式（settings.viewMode 持久化）：
   *   lock  — Pointer Lock：锁定光标，鼠标移动直接转视角（电脑默认）
   *   drag  — 按住鼠标左键 / 触摸屏幕拖拽转视角（平板默认）；左键不再作为开火键
   *   hover — 鼠标在窗口内移动直接转视角（备用 / 无 Pointer Lock 环境）
   */
  static VIEW_MODES = new Set(['lock', 'drag', 'hover']);

  /** drag 模式下的默认键位重映射：左键让给「拖拽转视角」，开火挪到 F / 右键 */
  static DRAG_REMAP = {
    fire: [['KeyF'], ['Mouse2']],
    ads:  [['Mouse1'], ['KeyV']],   // 开镜挪到中键 / V 键
  };

  constructor() {
    this.bindings = InputManager.cloneBindings(DEFAULT_BINDINGS);

    this.down = new Set();          // 当前按住的 code
    this.active = new Set();        // 当前生效的 action
    this.prevActive = new Set();
    this.pressedSet = new Set();    // 本帧刚触发（边沿）
    this.freshCodes = new Set();    // 自上次 update 起新按下的 code

    this.mouseDelta = { x: 0, y: 0 };
    this._lastClient = null;        // movementX 缺失时的 client 坐标兜底
    this.wheelDelta = 0;
    this.viewMode = 'hover';        // 视角控制模式（Game.refreshSettings 设置）
    this.dragging = false;          // drag 模式：左键/触摸按住中
    this._touchId = null;           // drag 模式：跟踪的触摸点
    this._touchLast = null;
    this.pointerLocked = false;
    this.lockedAt = 0;              // 进入锁定的时刻：这段时间内的鼠标位移丢弃
    this.capture = null;            // 键位录制状态
    this.onBlockedShortcut = null;  // (code) => void，浏览器保留键提示
    this.onCaptureHint = null;      // (mods) => void，录制中按住修饰键时的提示
    this._blockedAt = new Map();    // 节流：同一组合键 4 秒内只提示一次
    this.enabled = false;           // 只在真正进入游戏后开启

    // ---- 触控层（TouchControls）与开局输入锁 ----
    // 虚拟动作：触屏按钮/摇杆直接注入 action，不经过键位组合翻译。
    // update() 会把它们并进 active，pressed/released 边沿由常规 diff 自动得出。
    this.virtualDown = new Set();
    this.virtualPressed = new Set();
    // 战斗输入锁：开局 3-2-1 读秒期间锁死移动/跳跃/开火，视角仍然可转
    this.lockCombat = false;

    this._attached = false;
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onMouseDown = this._onMouseDown.bind(this);
    this._onMouseUp = this._onMouseUp.bind(this);
    this._onMouseMove = this._onMouseMove.bind(this);
    this._onContextMenu = this._onContextMenu.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onBlur = this._onBlur.bind(this);
    this._onCompositionStart = this._onCompositionStart.bind(this);
    // v0.12.9 修复：触摸三件套漏 bind —— addEventListener 传入未绑定的
    // 原型方法，this 指向 window，this.enabled 恒为 undefined，
    // 「右手滑屏无法转视角」的真凶（真机与测试环境同样失效）
    this._onTouchStart = this._onTouchStart.bind(this);
    this._onTouchMove = this._onTouchMove.bind(this);
    this._onTouchEnd = this._onTouchEnd.bind(this);
  }

  /* ----------------------------- 生命周期 ----------------------------- */

  attach(target = window) {
    if (this._attached) return;
    this._attached = true;
    this.target = target;

    window.addEventListener('keydown', this._onKeyDown, { passive: false });
    window.addEventListener('keyup', this._onKeyUp, { passive: false });
    window.addEventListener('mousedown', this._onMouseDown, { passive: false });
    window.addEventListener('mouseup', this._onMouseUp);
    window.addEventListener('mousemove', this._onMouseMove);
    window.addEventListener('contextmenu', this._onContextMenu);
    window.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('touchstart', this._onTouchStart, { passive: false });
    window.addEventListener('touchmove', this._onTouchMove, { passive: false });
    window.addEventListener('touchend', this._onTouchEnd);
    window.addEventListener('touchcancel', this._onTouchEnd);
    document.addEventListener('visibilitychange', this._onBlur);
    // 输入法组合事件：中文/日文输入法按下第一键会触发 compositionstart，
    // 若焦点还在输入框，WASD 会变成输入法候选字。这里在游戏开启时强制阻止。
    document.addEventListener('compositionstart', this._onCompositionStart, { passive: false });
  }

  detach() {
    if (!this._attached) return;
    this._attached = false;
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    window.removeEventListener('mousemove', this._onMouseMove);
    window.removeEventListener('contextmenu', this._onContextMenu);
    window.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('touchstart', this._onTouchStart);
    window.removeEventListener('touchmove', this._onTouchMove);
    window.removeEventListener('touchend', this._onTouchEnd);
    window.removeEventListener('touchcancel', this._onTouchEnd);
    document.removeEventListener('visibilitychange', this._onBlur);
    document.removeEventListener('compositionstart', this._onCompositionStart);
  }

  /** 指针锁定状态由 Game 同步进来，同时记录时刻用于过滤入锁抖动 */
  setPointerLock(locked) {
    if (locked && !this.pointerLocked) {
      this.lockedAt = performance.now();
      this._lastClient = null;  // 锁定后 client 坐标不再变化，清掉避免解锁瞬间跳变
    }
    this.pointerLocked = Boolean(locked);
  }

  /** 切换视角控制模式（lock / drag / hover），切换时清掉拖拽中间态 */
  setViewMode(mode) {
    const next = InputManager.VIEW_MODES.has(mode) ? mode : 'hover';
    if (next === this.viewMode) return;
    this.viewMode = next;
    this.dragging = false;
    this._touchId = null;
    this._touchLast = null;
    this._lastClient = null;
    // 锁定模式下 Pointer Lock 由 Game 负责；若切走时还锁着也由 Game 退出
  }

  /** 开关输入（暂停/菜单界面时关闭，避免抢浏览器按键） */
  setEnabled(v) {
    this.enabled = Boolean(v);
    this._updateCursor();
    if (this.enabled) {
      // 进入游戏：把焦点从登录/设置输入框移到不可编辑的 canvas，
      // 否则中文输入法仍处于激活态，WASD 会变成候选字、弹出候选框。
      this._takeGameFocus();
    } else {
      this.down.clear();
      this.clearVirtual();
      this.freshCodes.clear();
      this.mouseDelta.x = 0;
      this.mouseDelta.y = 0;
      this._lastClient = null;
      this.update();
    }
  }

  /**
   * 接管游戏焦点：主动 blur 任意可编辑元素，让焦点落到 canvas。
   * canvas 带 tabindex=-1，可程序聚焦但不进 Tab 顺序，也不会唤起输入法。
   */
  _takeGameFocus() {
    const active = document.activeElement;
    if (active && active !== document.body && typeof active.blur === 'function') {
      const tag = (active.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || active.isContentEditable) {
        active.blur();
      }
    }
    const canvas = document.getElementById('game-canvas');
    if (canvas && typeof canvas.focus === 'function') {
      try { canvas.focus({ preventScroll: true }); } catch (_) { canvas.focus(); }
    }
  }

  /**
   * 输入法组合事件拦截。中文/日文输入法激活时按 W 等键会触发
   * compositionstart 并弹出候选框，吞掉移动输入。游戏进行中一律阻止，
   * 并把焦点从触发元素上移走，彻底关闭输入法。
   */
  _onCompositionStart(e) {
    if (!this.enabled) return;
    e.preventDefault();
    const el = e.target;
    if (el && typeof el.blur === 'function') el.blur();
    const canvas = document.getElementById('game-canvas');
    if (canvas && typeof canvas.focus === 'function') {
      try { canvas.focus({ preventScroll: true }); } catch (_) { canvas.focus(); }
    }
  }

  /**
   * 悬停视角下隐藏系统光标（cursor: none）：
   * 指针显示在屏幕上时，玩家会本能地把指针移向画面中心或边缘，
   * 指针一到屏幕边缘就再也动不了，视角随之"卡住"。
   * 游戏中只认准星，不认指针 → 直接隐藏；暂停/菜单自动恢复。
   * Pointer Lock 模式浏览器本来就藏光标，这里是未锁定时的兜底。
   */
  _updateCursor() {
    document.body.classList.toggle('cursor-hidden', this.enabled);
  }

  /* ----------------------------- 查询接口 ----------------------------- */

  /** 开局锁需要压制的动作（视角类动作不锁，死亡/读秒期间仍可转头观察） */
  static LOCKABLE = new Set([
    'forward', 'back', 'left', 'right', 'sprint',
    'jump', 'crouch', 'slide',
    'fire', 'ads', 'reload', 'swap', 'inspect',
  ]);

  /**
   * 触控层注入：TouchControls 的摇杆 / 按钮 / 滑铲键直接写动作状态。
   * pressed 边沿用独立的 virtualPressed 集合，在下次 update() 时并入。
   */
  setVirtual(action, on) {
    if (on) {
      if (!this.virtualDown.has(action)) this.virtualPressed.add(action);
      this.virtualDown.add(action);
    } else {
      this.virtualDown.delete(action);
    }
  }

  clearVirtual() {
    this.virtualDown.clear();
    this.virtualPressed.clear();
  }

  /** 动作是否被按住（长按类：移动/冲刺/开镜） */
  isDown(action) {
    return this.active.has(action);
  }

  /** 动作本帧是否刚触发（单次类：跳跃/换弹/滑铲） */
  wasPressed(action) {
    return this.pressedSet.has(action);
  }


  /** 取走鼠标位移（Player 每帧调用一次） */
  consumeMouseDelta() {
    const d = { x: this.mouseDelta.x, y: this.mouseDelta.y };
    this.mouseDelta.x = 0;
    this.mouseDelta.y = 0;
    return d;
  }

  consumeWheel() {
    const w = this.wheelDelta;
    this.wheelDelta = 0;
    return w;
  }

  /* --------------------------- 帧末状态计算 --------------------------- */

  /**
   * 每帧调用一次（放在读取输入之前或之后都行，但要固定顺序）。
   * 负责：把「按住了哪些键」翻译成「哪些动作生效 / 刚触发 / 刚松开」。
   */
  update() {
    this.prevActive = this.active;
    this.active = new Set();
    this.pressedSet = new Set();

    // 把"本帧刚按下、又在本帧松开"的键也算进来，
    // 否则低帧率下单次轻点会被漏掉（跳跃尤其明显）。
    const effective = new Set(this.down);
    for (const code of this.freshCodes) effective.add(code);

    // 键位组合 → 动作
    for (const action in this.bindings) {
      for (const combo of this.bindings[action]) {
        if (!combo.length) continue;
        if (combo.every((code) => effective.has(code))) {
          this.active.add(action);
          break;
        }
      }
    }

    // 触控虚拟动作直接并入（摇杆/按钮，多点触控与键鼠并存）
    for (const action of this.virtualDown) this.active.add(action);
    for (const action of this.virtualPressed) this.active.add(action);

    // 开局 3-2-1 读秒：锁死移动/跳跃/开火，视角仍可转
    if (this.lockCombat) {
      for (const action of InputManager.LOCKABLE) this.active.delete(action);
    }

    // 边沿：本帧新进入 active（键鼠或触控），或者组合里出现了"刚按下"的键
    for (const action of this.active) {
      if (!this.prevActive.has(action)) {
        this.pressedSet.add(action);
        continue;
      }
      for (const combo of this.bindings[action]) {
        if (combo.every((c) => effective.has(c)) && combo.some((c) => this.freshCodes.has(c))) {
          this.pressedSet.add(action);
          break;
        }
      }
    }
    for (const action of this.virtualPressed) this.pressedSet.add(action);

    this.freshCodes.clear();
    this.virtualPressed.clear();
  }

  /* ----------------------------- 事件处理 ----------------------------- */

  _isTextInput(e) {
    const el = e.target;
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  _onKeyDown(e) {
    // 录制新键位：优先于一切逻辑
    if (this.capture) {
      // 浏览器保留组合键录了也录不住（Ctrl/⌘+W 网页收不到），直接按取消处理
      if ((e.ctrlKey || e.metaKey) && BROWSER_CHORDS.has(e.code)) {
        e.preventDefault();
        this.cancelCapture();
        return;
      }
      // ⌘/Win 键的组合由系统接管，既录不到也不该当成单键，吞掉继续等
      if (/^Meta/.test(e.code)) { e.preventDefault(); return; }
      e.preventDefault();
      e.stopPropagation();
      // 修饰键只登记、不结束录制：等主键一起组成组合键。
      // 只按修饰键就松手的情况由 _onKeyUp 收尾（绑 Shift 本身）。
      if (InputManager.isModifierCode(e.code)) {
        if (!this.capture.mods.includes(e.code)) this.capture.mods.push(e.code);
        this.onCaptureHint?.(this.capture.mods);
        return;
      }
      this._resolveCapture(e.code, e);
      return;
    }

    if (this._isTextInput(e)) {
      // 游戏进行中不该有任何输入框持有焦点；若有（输入法残留），立即夺回并阻止该键
      if (this.enabled) {
        e.preventDefault();
        e.target?.blur?.();
        this._takeGameFocus();
      }
      return; // 非游戏状态：登录表单里别抢键
    }
    if (!this.enabled) return;

    const code = e.code;

    // 浏览器保留组合键：拦不住，但要明确告知玩家（否则会以为是自己按错了）
    if ((e.ctrlKey || e.metaKey) && BROWSER_CHORDS.has(code)) {
      e.preventDefault();
      this._notifyBlocked(code);
      return;
    }

    const plainCombo = !(e.ctrlKey || e.metaKey);

    // 阻止浏览器默认行为：空格滚页 / Tab 焦点 / 方向键滚动 等
    if (RESERVED_KEYS.has(code) || (this.pointerLocked && plainCombo && !this._isDevKey(code))) {
      e.preventDefault();
    }

    if (e.repeat) return; // 长按重复不重复触发边沿
    this._pressCode(code);
  }

  _onKeyUp(e) {
    // 录制中：松开修饰键且期间没按过主键 = 玩家只想绑这个修饰键（例如 Shift 冲刺）
    if (this.capture) {
      if (InputManager.isModifierCode(e.code) && this.capture.mods.includes(e.code)) {
        e.preventDefault();
        this._resolveCapture(e.code, e);
      }
      return;
    }
    if (this._isTextInput(e)) return;
    if (!this.enabled) return;
    if (RESERVED_KEYS.has(e.code)) e.preventDefault();
    this.down.delete(e.code);
  }

  _onMouseDown(e) {
    const code = MOUSE_BUTTON_MAP[e.button];
    if (!code) return;

    if (this.capture) {
      // 录制状态下点到具体控件（按钮/滑条/输入框）= 取消录制，防止误绑；
      // 面板空白、全屏录制遮罩、游戏画面上的鼠标键一律进入录制 ——
      // 否则指针停在暂停面板上时鼠标键永远绑不上（点完键帽指针就在面板里）
      if (e.target && e.target.closest && e.target.closest('button, input, select, textarea')) {
        this.cancelCapture();
        return;
      }
      e.preventDefault();
      this._resolveCapture(code, e);
      return;
    }
    // 点在 UI 上不进入游戏输入
    if (e.target && e.target.closest && e.target.closest('button, input, select, textarea, .overlay, #auth-screen')) {
      return;
    }
    if (!this.enabled) return;
    if (e.button === 1) e.preventDefault();

    // drag 模式：左键 = 开始拖拽转视角，不进入键位系统（开火已重映射到 F/右键）
    if (this.viewMode === 'drag' && e.button === 0) {
      this.dragging = true;
      this._lastClient = { x: e.clientX, y: e.clientY };
      e.preventDefault();
      return;
    }
    this._pressCode(code);
  }

  _onMouseUp(e) {
    const code = MOUSE_BUTTON_MAP[e.button];
    if (e.button === 0) {
      this.dragging = false;
      this._lastClient = null;
    }
    if (code) this.down.delete(code);
  }

  _onTouchStart(e) {
    if (!this.enabled || this.viewMode !== 'drag') return;
    // .touch-ui 是触控层自己的控件（摇杆/按钮）：由 TouchControls 处理，
    // 这里不把它们当成"开始拖拽转视角"的手指。
    // v0.12.6：遍历所有新触点——双指同帧落下时 changedTouches[0]
    // 可能是按钮手指，直接取 [0] 会把搓屏手指一起丢掉。
    for (const t of e.changedTouches) {
      const target = document.elementFromPoint(t.clientX, t.clientY) || e.target;
      if (target?.closest?.('button, input, select, textarea, .overlay, #auth-screen, .touch-ui')) continue;
      if (this._touchId !== null) return;
      this._touchId = t.identifier;
      this._touchLast = { x: t.clientX, y: t.clientY };
      this.dragging = true;
      break;
    }
  }

  _onTouchMove(e) {
    if (this._touchId === null) return;
    for (const t of e.changedTouches) {
      if (t.identifier !== this._touchId) continue;
      e.preventDefault();  // 阻止页面滚动/回弹
      let dx = t.clientX - this._touchLast.x;
      let dy = t.clientY - this._touchLast.y;
      this._touchLast = { x: t.clientX, y: t.clientY };
      const JUMP_LIMIT = 200;
      if (Math.abs(dx) > JUMP_LIMIT) dx = 0;
      if (Math.abs(dy) > JUMP_LIMIT) dy = 0;
      if (dx) this.mouseDelta.x += dx;
      if (dy) this.mouseDelta.y += dy;
    }
  }

  _onTouchEnd(e) {
    for (const t of e.changedTouches) {
      if (t.identifier === this._touchId) {
        this._touchId = null;
        this._touchLast = null;
        this.dragging = false;
      }
    }
  }

  _onMouseMove(e) {
    if (!this.enabled) return;

    // 视角位移的门控按模式区分：
    //   lock  — 仅 Pointer Lock 生效时（光标锁定，位移就是视角）
    //   drag  — 仅按住左键/触摸拖拽时
    //   hover — 游戏进行中始终生效
    let active;
    if (this.viewMode === 'lock') active = this.pointerLocked;
    else if (this.viewMode === 'drag') active = this.dragging;
    else active = true;
    if (!active) {
      this._lastClient = null;
      return;
    }
    // 刚锁定的 120ms 内，部分浏览器/系统会补发一次巨大的位移，直接丢弃
    if (this.pointerLocked && performance.now() - this.lockedAt < 120) return;

    let dx;
    let dy;
    const hasMovement = e.movementX !== undefined && e.movementY !== undefined;

    if (!this.pointerLocked && this._lastClient && hasMovement && !e.movementX && !e.movementY) {
      // 未锁定 + movementX 为 0 但指针在动（合成事件 / 个别触摸板驱动）：用 client 差兜底
      dx = e.clientX - this._lastClient.x;
      dy = e.clientY - this._lastClient.y;
    } else if (hasMovement) {
      dx = e.movementX;
      dy = e.movementY;
    } else {
      // 老浏览器没有 movementX：用 client 坐标差兜底
      dx = this._lastClient ? e.clientX - this._lastClient.x : 0;
      dy = this._lastClient ? e.clientY - this._lastClient.y : 0;
    }
    this._lastClient = { x: e.clientX, y: e.clientY };

    // 【修复】统一跳变过滤：movement 与 client 差两条来源都过同一道闸。
    // 妙控键盘/触摸板在按 WASD/E 时会合成一次 client 坐标剧烈跳变的 mousemove，
    // 旧代码只有 movement 分支做了 >400 过滤，client 兜底分支完全裸奔，
    // 单帧几百像素的假位移会让视角瞬间抬头到天上。超过阈值的位移直接丢弃。
    // 200px/帧≈12000px/s，正常快速甩枪远低于此，不会误伤手感。
    const JUMP_LIMIT = 200;
    if (Math.abs(dx) > JUMP_LIMIT) dx = 0;
    if (Math.abs(dy) > JUMP_LIMIT) dy = 0;

    if (dx) this.mouseDelta.x += dx;
    if (dy) this.mouseDelta.y += dy;
  }

  _onContextMenu(e) {
    if (e.target && e.target.closest && e.target.closest('input, textarea')) return;
    e.preventDefault();
  }

  _onWheel(e) {
    if (this.enabled || this.pointerLocked) {
      e.preventDefault();
      this.wheelDelta += Math.sign(e.deltaY);
    }
  }

  _onBlur() {
    // 切窗口 / 失焦时全部松开，避免"卡住一直往前走"
    this.down.clear();
    this.freshCodes.clear();
    this.clearVirtual();
    this.mouseDelta.x = 0;
    this.mouseDelta.y = 0;
    this._lastClient = null;
    this.dragging = false;
    this._touchId = null;
    this._touchLast = null;
    this.update();
  }

  _pressCode(code) {
    this.down.add(code);
    this.freshCodes.add(code);
  }

  _isDevKey(code) {
    return code === 'F5' || code === 'F11' || code === 'F12';
  }

  _notifyBlocked(code) {
    const now = performance.now();
    const last = this._blockedAt.get(code) || 0;
    if (now - last < 4000) return;
    this._blockedAt.set(code, now);
    this.onBlockedShortcut?.(code);
  }

  /* ----------------------------- 键位管理 ----------------------------- */

  setBindings(bindings) {
    this.bindings = InputManager.cloneBindings(bindings);
  }

  getBindings() {
    return InputManager.cloneBindings(this.bindings);
  }

  /**
   * 修复「某个动作一套键位都没有」的存档（旧版抢占 bug 会把它清成空数组，
   * 那个动作从此按不动）。用默认键补回，被占用则保持为空，交给后续兜底。
   * 返回 { bindings, changed }。
   */
  static fillEmptyActions(bindings) {
    const out = InputManager.cloneBindings(bindings);
    const taken = new Set();
    for (const action in out) for (const combo of out[action]) taken.add(combo.join('+'));
    let changed = false;
    for (const action in out) {
      if (out[action].length) continue;
      const def = (DEFAULT_BINDINGS[action] || [])[0];
      if (def && !taken.has(def.join('+'))) {
        out[action] = [[...def]];
        taken.add(def.join('+'));
        changed = true;
      }
    }
    return { bindings: out, changed };
  }

  /**
   * drag 模式键位净化：Mouse0 归「拖拽转视角」专用，从所有动作剔除；
   * fire 被剔空时自动补 F 键，保证任何情况下都有开火键。
   * 返回 { bindings, changed }，changed=true 时调用方应提示玩家。
   */
  static sanitizeForDrag(bindings) {
    const out = {};
    let changed = false;
    for (const action in bindings) {
      const combos = [];
      for (const combo of bindings[action] || []) {
        const kept = combo.filter((c) => c !== 'Mouse0');
        if (kept.length !== combo.length) changed = true;
        if (kept.length) combos.push(kept);
      }
      if (action === 'fire' && !combos.length) {
        combos.push(['KeyF']);
        changed = true;
      }
      out[action] = combos;
    }
    return { bindings: out, changed };
  }

  resetBindings(mode = this.viewMode) {
    const bindings = InputManager.cloneBindings(DEFAULT_BINDINGS);
    // drag 模式：左键被「拖拽转视角」占用，开火/开镜自动换到键盘与其它鼠标键。
    // 只影响未自定义键位（settings.bindings == null）时的默认值
    if (mode === 'drag') {
      for (const action in InputManager.DRAG_REMAP) {
        bindings[action] = InputManager.DRAG_REMAP[action].map((c) => [...c]);
      }
    }
    this.bindings = bindings;
  }

  /**
   * 开始录制：下一个按下的键（或鼠标键）会成为新绑定。
   * 组合键写法：按住修饰键再按主键，例如 Shift + C。
   * onDone(combo, conflicts) 中 conflicts 由调用方决定如何处理。
   */
  beginCapture(action, index = 0, onDone = null) {
    // mods：录制期间按住过的修饰键。修饰键本身不结束录制，
    // 否则「按住 Shift 再按 C」会在 Shift 按下瞬间就被当成单一 Shift 绑上。
    this.capture = { action, index, onDone, mods: [] };
  }

  cancelCapture() {
    if (this.capture && this.capture.onDone) this.capture.onDone(null, []);
    this.capture = null;
  }

  _resolveCapture(code, e) {
    const task = this.capture;
    this.capture = null;

    if (code === 'Escape') {
      // Esc = 取消录制。同节点的其它 keydown 监听（如"Esc 恢复游戏"）
      // 不能再响应这次按键，否则取消录制会顺手把游戏也恢复了
      e?.stopImmediatePropagation?.();
      e?.preventDefault?.();
      if (task.onDone) task.onDone(null, []);
      return;
    }

    const isModifier = InputManager.isModifierCode(code);
    let combo;

    if (isModifier) {
      // 只按了修饰键（再由 keyup 收尾）→ 绑它自己，sprint 默认就是 Shift
      combo = [code];
    } else {
      // 修饰键优先用录制期间真实按下的那几颗（ShiftLeft / ShiftRight 不混淆）；
      // 开始录制前就按住的键收不到 keydown，用事件自带状态兜底
      const mods = [...(task?.mods || [])];
      const push = (c) => { if (c && !mods.includes(c)) mods.push(c); };
      const has = (prefix) => mods.some((m) => m.startsWith(prefix));
      if (e?.shiftKey && !has('Shift')) push('ShiftLeft');
      if (e?.ctrlKey && !has('Control')) push('ControlLeft');
      if (e?.altKey && !has('Alt')) push('AltLeft');

      const rank = { Shift: 0, Control: 1, Alt: 2 };
      combo = [...new Set([...mods, code])].sort((a, b) => {
        const ra = rank[String(a).replace(/(Left|Right)$/, '')] ?? 9;
        const rb = rank[String(b).replace(/(Left|Right)$/, '')] ?? 9;
        return ra - rb;
      });
    }

    const conflicts = this.findConflictsFor(task.action, combo);
    if (task.onDone) task.onDone(combo, conflicts);
  }

  /** 组合是否与其它动作冲突：完全重复，或包含了其它动作的整套组合 */
  findConflictsFor(action, combo, bindings = this.bindings) {
    const conflicts = [];
    for (const other in bindings) {
      if (other === action) continue;
      for (const otherCombo of bindings[other]) {
        const same = otherCombo.length === combo.length && otherCombo.every((c) => combo.includes(c));
        const superset = otherCombo.length < combo.length && otherCombo.every((c) => combo.includes(c));
        if (same) conflicts.push({ type: 'duplicate', action: other, combo: otherCombo });
        else if (superset) conflicts.push({ type: 'subset', action: other, combo: otherCombo });
      }
    }
    return conflicts;
  }

  static codeLabel(code) {
    if (CODE_LABELS[code]) return CODE_LABELS[code];
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit\d$/.test(code)) return code.slice(5);
    if (/^Numpad/.test(code)) return '小键盘' + code.slice(6);
    return code;
  }

  static comboLabel(combo) {
    return combo.map(InputManager.codeLabel).join(' + ');
  }

  static cloneBindings(bindings) {
    const out = {};
    for (const key in bindings) out[key] = bindings[key].map((c) => [...c]);
    return out;
  }

  /** 可绑定、且按下时不应结束录制的修饰键（⌘/Win 交给系统，不算） */
  static isModifierCode(code) {
    return /^(Shift|Control|Alt)(Left|Right)$/.test(code || '');
  }
}
