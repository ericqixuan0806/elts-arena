/**
 * Pool —— 通用对象池
 * ------------------------------------------------------------------
 * 低模 ≠ 不卡。真正的卡顿来自「每次开火 new 一个 Mesh / 每次刷怪 new 一个敌人」：
 *   1) 频繁构造几何体和材质 → GPU 上传 + GC 抖动；
 *   2) 场景里对象越堆越多 → 渲染批次和内存持续上涨。
 *
 * 所以从阶段 2 起，子弹 / 拖尾 / 弹孔 / 命中火花 / 敌人 一律走对象池：
 *
 *   const bullets = new Pool({
 *     name: 'bullet',
 *     initial: 48,
 *     max: 96,                       // 上限：超了就丢弃本次生成，绝不无限增长
 *     create: () => buildTracerMesh(),
 *     reset: (mesh, from, to) => { ...复用并重新定位... },
 *     onRelease: (mesh) => { mesh.visible = false; },
 *   });
 *
 *   const t = bullets.acquire(from, to);   // 申请（复用优先）
 *   if (!t) return;                        // 池满 → 放弃这一次生成
 *   bullets.release(t);                    // 回收（内部会校验重复释放）
 *
 * 设计要点：
 *   - acquire 永不返回「已激活」的对象；池空且到达上限时返回 null，由调用方决定降级；
 *   - release 用 swap-pop，O(1)，不会因为长时间运行而变慢；
 *   - 每次复用都会调用 reset(obj, ...args)，保证状态干净（位置、朝向、生命周期）；
 *   - stats 暴露 created / active / idle / hits / overflows，方便面板和测试观察
 *     「有没有真的复用」以及「有没有被吃穿」。
 */

let uid = 0;

export class Pool {
  constructor({ name = `pool#${++uid}`, create, reset = null, initial = 0, max = Infinity, onRelease = null, onDestroy = null } = {}) {
    if (typeof create !== 'function') throw new Error('Pool 需要 create() 工厂函数');

    this.name = name;
    this.create = create;
    this.reset = reset;
    this.max = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : Infinity;
    this.onRelease = onRelease;
    this.onDestroy = onDestroy;

    this._free = [];
    this._active = [];
    this._created = 0;
    this._hits = 0;        // 复用命中次数
    this._overflows = 0;   // 因到达上限而失败的申请次数

    if (initial > 0) this.prewarm(initial);
  }

  prewarm(n) {
    const count = Math.min(n, this.max === Infinity ? n : this.max);
    for (let i = 0; i < count; i++) {
      if (this._created >= this.max) break;
      this._free.push(this._make());
    }
    return this;
  }

  _make() {
    const obj = this.create();
    this._created++;
    if (obj && typeof obj === 'object') obj.__poolName = this.name;
    return obj;
  }

  /**
   * 申请一个对象。参数会原样传给 reset(obj, ...args)（复用）或 create(...args)（新建）。
   * 返回 null 表示池已达上限，调用方应跳过本次生成。
   */
  acquire(...args) {
    let obj = this._free.pop();
    if (obj !== undefined) {
      this._hits++;
      if (this.reset) this.reset(obj, ...args);
    } else {
      if (this._created >= this.max) {
        this._overflows++;
        return null;
      }
      obj = this.create(...args);
      this._created++;
      if (obj && typeof obj === 'object') obj.__poolName = this.name;
      if (this.reset) this.reset(obj, ...args);
    }

    if (obj && typeof obj === 'object') obj.__inPool = false;
    this._active.push(obj);
    return obj;
  }

  /** 回收。重复释放只警告一次，不会破坏池内计数。 */
  release(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (obj.__inPool === true) {
      console.warn(`[Pool:${this.name}] 重复回收同一个对象，已忽略`);
      return false;
    }

    const index = this._active.indexOf(obj);
    if (index === -1) {
      console.warn(`[Pool:${this.name}] 回收了不属于本池的对象`);
      return false;
    }

    const last = this._active.pop();
    if (index < this._active.length) this._active[index] = last;

    obj.__inPool = true;
    if (this.onRelease) this.onRelease(obj);
    this._free.push(obj);
    return true;
  }

  releaseAll() {
    while (this._active.length) this.release(this._active[this._active.length - 1]);
    return this;
  }

  /** 遍历当前活跃对象（更新生命周期用） */
  forEachActive(fn) {
    for (let i = this._active.length - 1; i >= 0; i--) fn(this._active[i], i);
  }

  /** 清空并销毁（换场景 / 重开一局时用） */
  dispose() {
    const all = [...this._active, ...this._free];
    this._active.length = 0;
    this._free.length = 0;
    if (this.onDestroy) for (const obj of all) this.onDestroy(obj);
    this._created = 0;
    return this;
  }

  get activeCount() {
    return this._active.length;
  }

  get stats() {
    return {
      name: this.name,
      created: this._created,
      active: this._active.length,
      idle: this._free.length,
      max: this.max === Infinity ? '∞' : this.max,
      hits: this._hits,
      overflows: this._overflows,
    };
  }
}

/**
 * 一组池的统一更新入口（Game 每帧调用一次）。
 * 阶段 2 起：pools.add(bulletPool).add(sparkPool)...
 */
export class PoolGroup {
  constructor() {
    this.pools = new Map();
  }

  add(pool) {
    this.pools.set(pool.name, pool);
    return this;
  }

  get(name) {
    return this.pools.get(name);
  }

  /** 对所有池的活跃对象执行 fn(pool, obj) */
  forEach(fn) {
    for (const pool of this.pools.values()) pool.forEachActive((obj) => fn(pool, obj));
  }

  stats() {
    const out = {};
    for (const [name, pool] of this.pools) out[name] = pool.stats;
    return out;
  }

  releaseAll() {
    for (const pool of this.pools.values()) pool.releaseAll();
  }

  dispose() {
    for (const pool of this.pools.values()) pool.dispose();
    this.pools.clear();
  }
}
