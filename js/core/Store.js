/**
 * Store —— 全局状态（单一数据源）
 * ------------------------------------------------------------------
 * 为什么需要它：
 *   之前金币、灵敏度、装备分散在 AuthManager.profile / Game.profile / DOM 三处，
 *   阶段 2 加了武器和商店之后一定会互相打架。现在约定：
 *
 *     所有运行时状态只写 Store，Store 的变化再由订阅者推进 DOM / Three.js；
 *     持久化只发生在 Store → AuthManager 这一步（防抖），不再各处随手写档。
 *
 * 用法：
 *   store.get('player.coins')                     // 读
 *   store.set('player.coins', 1200)               // 写（值没变不会触发通知）
 *   store.update('settings', { sensitivity: 2 })  // 合并写
 *   const off = store.watch('player', fn)         // 监听子树（含子路径）
 *   store.batch(() => { ...多次写... })           // 合并成一次通知
 *
 * 路径是点号分隔的字符串；监听父路径会收到所有子路径的变化。
 * 这一层不依赖 Three.js / DOM，可以单独测试。
 */

import { CONFIG } from '../config.js';
import { levelFromXP } from '../game/Attachments.js';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function clone(value) {
  if (value === undefined) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

/** 新号/未登录时的初始状态 */
export function createInitialState() {
  return {
    session: {
      userId: null,
      email: '',
      guest: false,
      signedIn: false,
      inGame: false,
      paused: false,
      storage: 'local',
    },
    player: {
      coins: 0,
      level: 1,
      xp: 0,
      nickname: '',        // 自定义昵称（空 = 用邮箱前缀/游客名）
    },
    loadout: {
      equipped: null,        // 兼容旧字段（主武器）
      slots: { primary: 'vk47', secondary: 'glock', melee: 'knife' },
      activeSlot: 'primary',
      unlocked: [],          // 已解锁武器 id 列表（默认三把基础武器）
      skins: { primary: 'default', secondary: 'default', melee: 'default' }, // 皮肤预留
      // 商城（v0.12）：全局单款装备 + 已购商品列表（皮肤 / 击杀图标 / 击杀音效）
      skin: 'default',
      killIcon: 'classic',
      killSound: 'chaos',
      unlockedSkins: [],     // 已购商品 id（跨三类商品共池，id 全局唯一）
      // 枪匠：每把枪独立经验与独立配件（id → xp / id → { muzzle, barrel, ... }）
      weaponXP: {},
      attachments: {},
      camos: {},
    },
    settings: {
      sensitivity: 1,
      touchSensitivity: 1,   // v0.12.30 移动端划屏灵敏度（仅触控设备生效）
      invertY: false,
      aiDifficulty: 'normal', // v0.12.30 AI 难度：easy / normal / hard（真正生效）
      fov: 78,
      bindings: null,   // null = 用 InputManager 的默认键位
      crosshair: null,  // Stage 4 接入
      mapPool: [...CONFIG.maps.defaultPool],  // 开局地图池（玩家可在大厅勾选）
      nextMap: 'shipment',                     // v0.12.32 大厅手动选中的下一局地图
      mapPoolTouched: false,                   // 玩家手动勾过地图池（false = 跟随默认池，新图自动加入）
      lastMap: 'shipment',                        // 上一次实际进入的地图
      musicVolume: 0.55,                       // 背景音乐音量 0~1（登录 / 大厅 / 面板）
      musicMuted: false,
      killVolume: 1.0,
      postFx: true,                       // HDR 后期总开关
      visualQuality: 'cinematic',         // cinematic / high / balanced / performance
    },
    match: {
      kills: 0,
      deaths: 0,
      headshots: 0,
      shotsFired: 0,
      shotsHit: 0,
      playSeconds: 0,      // 累计游玩时长（秒）
      startedAt: 0,
    },
  };
}

export class Store {
  constructor(initial = createInitialState()) {
    this._initial = clone(initial);
    this.state = clone(initial);
    this._subs = new Set();
    this._pending = new Set();
    this._depth = 0;
    this._flushing = false;
    this.version = 0;
  }

  /* -------------------------------- 读 -------------------------------- */

  get(path = '') {
    if (!path) return this.state;
    let cur = this.state;
    for (const key of path.split('.')) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[key];
    }
    return cur;
  }

  /* -------------------------------- 写 -------------------------------- */

  set(path, value) {
    this._write(path, value);
    this._flush();
    return this;
  }

  update(path, patch) {
    const cur = this.get(path);
    const next = isPlainObject(cur) ? { ...cur, ...patch } : { ...patch };
    this._write(path, next);
    this._flush();
    return this;
  }

  /** 多次写只发一轮通知 */
  batch(fn) {
    this._depth++;
    try {
      fn(this);
    } finally {
      this._depth--;
      if (this._depth === 0) this._flush();
    }
    return this;
  }

  _write(path, value) {
    const parts = path.split('.');
    let cur = this.state;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      if (!isPlainObject(cur[key])) cur[key] = {};
      cur = cur[key];
    }
    const leaf = parts[parts.length - 1];
    if (Object.is(cur[leaf], value)) return false;
    cur[leaf] = value;
    this._pending.add(path);
    this.version++;
    return true;
  }

  _flush() {
    if (this._depth > 0 || this._flushing || this._pending.size === 0) return;

    this._flushing = true;
    try {
      // 订阅者在回调里继续写也只会进入下一轮，最多 8 轮，防止写回环卡死主线程
      for (let round = 0; round < 8 && this._pending.size; round++) {
        const paths = [...this._pending];
        this._pending.clear();

        for (const entry of [...this._subs]) {
          let changed = null;
          for (const p of paths) {
            if (entry.path === p || entry.path === '' || p.startsWith(`${entry.path}.`)) {
              changed = p;
              break;
            }
          }
          if (!changed) continue;
          try {
            entry.fn(this.get(entry.path), changed, entry.path);
          } catch (err) {
            console.error('[Store] 订阅回调出错', err);
          }
        }
      }
    } finally {
      this._flushing = false;
    }
  }

  /* -------------------------------- 订阅 -------------------------------- */

  /** watch('player', fn) 会在 player.coins / player.level 等变化时触发 */
  watch(path, fn, { immediate = false } = {}) {
    const entry = { path, fn };
    this._subs.add(entry);
    if (immediate) fn(this.get(path), path, path);
    return () => this._subs.delete(entry);
  }

  /* ---------------------------- 领域辅助方法 ---------------------------- */

  hydrateSession(user, { guest = false, storage = 'local' } = {}) {
    this.batch((s) => {
      s.set('session.userId', user?.id ?? null);
      s.set('session.email', user?.email ?? '');
      s.set('session.guest', Boolean(guest));
      s.set('session.signedIn', Boolean(user));
      s.set('session.storage', storage);
    });
  }

  /** 登录 / 恢复会话后，把存档灌进运行时状态 */
  hydrateProfile(profile) {
    if (!profile) return;
    this.batch((s) => {
      s.set('player.coins', profile.coins ?? 0);
      s.set('player.level', profile.level ?? 1);
      s.set('player.xp', profile.xp ?? 0);
      s.set('player.nickname', profile.nickname ?? '');
      s.set('loadout.equipped', profile.equippedWeapon ?? null);
      s.set('loadout.unlocked', clone(profile.unlockedWeapons ?? []));
      // 槽位装备 / 皮肤（新字段，缺省回退默认三把）
      const slots = profile.loadoutSlots || {};
      s.set('loadout.slots', {
        primary: slots.primary || profile.equippedWeapon || 'vk47',
        secondary: slots.secondary || 'glock',
        melee: slots.melee || 'knife',
      });
      s.set('loadout.skins', clone(profile.weaponSkins || { primary: 'default', secondary: 'default', melee: 'default' }));
      // 商城（v0.12）：皮肤 / 击杀图标 / 击杀音效的当前装备与已购列表
      s.set('loadout.skin', profile.skin || 'default');
      s.set('loadout.killIcon', profile.killIcon || 'classic');
      s.set('loadout.killSound', profile.killSound || 'default');
      s.set('loadout.unlockedSkins', clone(profile.unlockedSkins || []));
      // 枪匠：每把枪的经验与配件（老存档缺字段时给空对象，不覆盖已有数据）
      s.set('loadout.weaponXP', clone(profile.weaponXP || {}));
      s.set('loadout.attachments', clone(profile.weaponAttachments || {}));
      s.set('loadout.activeSlot', 'primary');
      s.update('settings', clone(profile.settings ?? {}));
      s.update('match', {
        kills: profile.stats?.kills ?? 0,
        deaths: profile.stats?.deaths ?? 0,
        headshots: profile.stats?.headshots ?? 0,
        shotsFired: profile.stats?.shotsFired ?? 0,
        shotsHit: profile.stats?.shotsHit ?? 0,
        playSeconds: profile.stats?.playSeconds ?? 0,
      });
    });
  }

  /** Store → 存档字段（AuthManager 只接受这几个键） */
  toProfileFields() {
    return {
      coins: this.get('player.coins'),
      level: this.get('player.level'),
      xp: this.get('player.xp'),
      nickname: this.get('player.nickname') || '',
      equippedWeapon: this.get('loadout.equipped'),
      unlockedWeapons: clone(this.get('loadout.unlocked')),
      loadoutSlots: clone(this.get('loadout.slots')),
      weaponSkins: clone(this.get('loadout.skins')),
      skin: this.get('loadout.skin') || 'default',
      killIcon: this.get('loadout.killIcon') || 'classic',
      killSound: this.get('loadout.killSound') || 'default',
      unlockedSkins: clone(this.get('loadout.unlockedSkins') || []),
      weaponXP: clone(this.get('loadout.weaponXP') || {}),
      weaponAttachments: clone(this.get('loadout.attachments') || {}),
      settings: clone(this.get('settings')),
      stats: { ...(this.get('match') || {}) },
    };
  }

  /** 装备武器到某个槽位；unlocked 为空时视为全部基础武器可用 */
  equipWeapon(slot, weaponId) {
    this.set(`loadout.slots.${slot}`, weaponId);
    if (slot === 'primary') this.set('loadout.equipped', weaponId);
  }

  /* ---------------------------- 枪匠（每把枪独立） ---------------------------- */

  getWeaponXP(weaponId) {
    return Number(this.get(`loadout.weaponXP.${weaponId}`) || 0) || 0;
  }

  getWeaponLevel(weaponId) {
    return levelFromXP(this.getWeaponXP(weaponId));
  }

  /**
   * 击杀加经验：只写当前武器的键，别的枪一点都分不到。
   * 返回 { xp, level, leveledUp }，WeaponSystem 用 leveledUp 弹升级提示。
   */
  addWeaponXP(weaponId, amount) {
    if (!weaponId || !amount) return null;
    const before = this.getWeaponLevel(weaponId);
    const xp = this.getWeaponXP(weaponId) + Math.max(0, Math.round(amount));
    this.set(`loadout.weaponXP.${weaponId}`, xp);
    const level = levelFromXP(xp);
    return { xp, level, leveledUp: level > before };
  }

  /** 某把枪的全部配件（{ muzzle:'compensator', barrel:'long', ... }） */
  getWeaponAttachments(weaponId) {
    return clone(this.get(`loadout.attachments.${weaponId}`) || {});
  }

  /** 装 / 卸某个槽位；optionId 传空 = 卸下（原厂状态） */
  setWeaponAttachment(weaponId, slot, optionId) {
    const cur = this.getWeaponAttachments(weaponId);
    if (optionId) cur[slot] = optionId;
    else delete cur[slot];
    this.set(`loadout.attachments.${weaponId}`, cur);
    return cur;
  }

  /** 更换迷彩：传 { pattern, seed }，传 null = 恢复原厂。皮肤与迷彩互斥，选迷彩自动退回原厂皮肤 */
  setWeaponCamo(weaponId, camo) {
    this.batch((s) => {
      s.set(`loadout.camos.${weaponId}`, camo || null);
      if (camo && (s.get('loadout.skin') || 'default') !== 'default') {
        s.set('loadout.skin', 'default');
      }
    });
  }

  /** 该武器是否已解锁：基础武器(unlockPrice=0 的默认三把)或已购买 */
  isWeaponUnlocked(weaponId, spec) {
    const unlocked = this.get('loadout.unlocked') || [];
    if (unlocked.includes(weaponId)) return true;
    // 默认免费武器（价格为 0）始终可用
    return !spec || spec.unlockPrice === 0;
  }

  addCoins(amount, { min = 0 } = {}) {
    if (!amount) return this.get('player.coins');
    const next = Math.max(min, Math.round((this.get('player.coins') || 0) + amount));
    this.set('player.coins', next);
    return next;
  }

  /**
   * v0.12.18 玩家账号经验 / 等级：击杀、爆头、胜负都给账号加经验，
   * 大厅左上角等级随之增长（此前 player.level 只在读档时灌入，永远不变）。
   * 独立曲线：每级门槛递增（Lv2=100, Lv3=200, Lv4=380 ...），增长平滑，
   * 与枪匠武器等级（levelFromXP）互不干扰。返回 { xp, level, leveledUp }。
   */
  addPlayerXP(amount) {
    if (!amount) return null;
    const xp = Math.max(0, Math.round((this.get('player.xp') || 0) + amount));
    const before = this.get('player.level') || 1;
    let level = 1, need = 100;
    while (xp >= need) { level++; need += 100 + (level - 1) * 80; }
    this.batch((s) => {
      s.set('player.xp', xp);
      s.set('player.level', level);
    });
    return { xp, level, leveledUp: level > before };
  }

  /**
   * 购买并解锁武器。成功返回 { ok:true, coins }，金币不足返回 { ok:false, need }。
   * 已拥有/免费武器直接返回 ok（不重复扣费）。
   * 购买后写入 loadout.unlocked，随云存档跨设备同步（toProfileFields 已包含该字段）。
   */
  purchaseWeapon(weaponId, spec = {}) {
    const price = spec.unlockPrice ?? 0;
    if (this.isWeaponUnlocked(weaponId, spec)) {
      return { ok: true, coins: this.get('player.coins'), alreadyOwned: true };
    }
    const coins = this.get('player.coins') || 0;
    if (coins < price) return { ok: false, need: price - coins, coins };
    const unlocked = clone(this.get('loadout.unlocked') || []);
    if (!unlocked.includes(weaponId)) unlocked.push(weaponId);
    this.batch((s) => {
      s.set('player.coins', coins - price);
      s.set('loadout.unlocked', unlocked);
    });
    return { ok: true, coins: coins - price, spent: price };
  }

  /** 击杀计数：阶段 2 起由战斗系统调用 */
  registerKill({ headshot = false } = {}) {
    this.batch((s) => {
      s.set('match.kills', (s.get('match.kills') || 0) + 1);
      if (headshot) s.set('match.headshots', (s.get('match.headshots') || 0) + 1);
    });
  }

  /* ------------------------ 商城（v0.12）：皮肤/击杀反馈 ------------------------ */

  /**
   * 购买商品（皮肤 / 击杀图标 / 击杀音效包三类共用一个购物池）。
   * 成功扣金币并把 id 写入 loadout.unlockedSkins（随云存档同步），
   * 免费商品 / 已拥有直接 ok。返回 { ok, coins, spent?, alreadyOwned?, need? }。
   */
  purchaseCosmetic(item) {
    if (!item || !item.id) return { ok: false, need: 0 };
    const owned = (this.get('loadout.unlockedSkins') || []).includes(item.id);
    const price = item.price ?? 0;
    if (owned || price === 0) {
      // 免费商品也登记进已购列表（免费=默认款，装上即可）
      if (!owned && price === 0) {
        this.set('loadout.unlockedSkins', [...(this.get('loadout.unlockedSkins') || []), item.id]);
      }
      return { ok: true, coins: this.get('player.coins'), alreadyOwned: true };
    }
    const coins = this.get('player.coins') || 0;
    if (coins < price) return { ok: false, need: price - coins, coins };
    this.batch((s) => {
      s.set('player.coins', coins - price);
      s.set('loadout.unlockedSkins', [...(s.get('loadout.unlockedSkins') || []), item.id]);
    });
    return { ok: true, coins: coins - price, spent: price };
  }

  /** 装备某类商品：kind = 'skin' | 'icon' | 'sound'。特殊皮肤与迷彩互斥，装备时清空迷彩选择 */
  equipCosmetic(kind, id) {
    const path = kind === 'skin' ? 'loadout.skin' : kind === 'icon' ? 'loadout.killIcon' : 'loadout.killSound';
    this.batch((s) => {
      s.set(path, id);
      if (kind === 'skin' && id !== 'default') s.set('loadout.camos', {});
    });
  }

  /** 某商品是否已拥有（免费商品视为已拥有） */
  ownsCosmetic(item) {
    if (!item) return false;
    return (item.price ?? 0) === 0 || (this.get('loadout.unlockedSkins') || []).includes(item.id);
  }

  /** 退出登录 / 回到菜单：清空运行时状态（不动 _initial） */
  reset() {
    this.state = clone(this._initial);
    this.version++;
    this._pending.clear();
    for (const entry of [...this._subs]) {
      try {
        entry.fn(this.get(entry.path), entry.path, entry.path);
      } catch (err) {
        console.error('[Store] 订阅回调出错', err);
      }
    }
  }

  /** 自动化测试/控制台：列出订阅数量 */
  get stats() {
    return { subscribers: this._subs.size, version: this.version };
  }
}
