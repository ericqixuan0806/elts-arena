/**
 * AuthManager —— 账号 + 存档的唯一入口
 * ------------------------------------------------------------------
 * 对外只暴露：currentUser / profile / signIn / signUp / continueAsGuest /
 * updateProfile / addCoins / flush / signOut，以及 'change' / 'status' 事件。
 *
 * 所有写入都是「先改内存，再防抖落盘」：游戏里频繁加金币不会打爆网络。
 */
import { LocalAdapter, SupabaseAdapter, createProfile, migrateProfile, StorageError } from './SaveAdapters.js';

export class AuthManager {
  constructor(config) {
    this.config = config;
    this.keyPrefix = config.storage.keyPrefix;

    const mode = config.storage.mode;
    const sb = config.storage.supabase;
    this.adapter =
      mode === 'supabase' && sb.url && sb.anonKey
        ? new SupabaseAdapter({ url: sb.url, anonKey: sb.anonKey, table: sb.table })
        : new LocalAdapter(this.keyPrefix);

    // 游客永远走本地，避免在云端模式下写入一个不存在的账号
    this.localAdapter = new LocalAdapter(this.keyPrefix);

    this.currentUser = null;
    this.profile = null;
    this.isGuest = false;
    this.cloudFallback = false;   // 云端探测失败 → 已回退本地
    this.fallbackReason = '';

    this.listeners = new Map();
    this._saveTimer = null;
    this._saving = null;
    this._dirty = false;
    this._lastError = null;
  }

  /* ------------------------------ 事件 ------------------------------ */

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    this.listeners.get(event)?.delete(handler);
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try { fn(payload); } catch (err) { console.error('[AuthManager] listener error', err); }
    }
  }

  /* ------------------------------ 会话 ------------------------------ */

  get sessionKey() { return `${this.keyPrefix}.session`; }

  get isCloud() { return this.adapter.name === 'supabase'; }

  /**
   * 启动时探一下云端是否可用（只打 /auth/v1/settings，不创建任何数据）。
   * 4 秒超时，避免网络不通时登录按钮一直转圈。
   */
  async probeCloud(timeout = 4000) {
    if (!this.isCloud) return true;
    const sb = this.config.storage.supabase;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(`${sb.url}/auth/v1/settings`, {
        headers: { apikey: sb.anonKey },
        signal: ctrl.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 云端不可用：整体切成本地存档，界面会显示"已回退" */
  fallbackToLocal(reason = '云端连接失败') {
    this.adapter = this.localAdapter;
    this.cloudFallback = true;
    this.fallbackReason = reason;
  }

  /** 当前真正负责读写的适配器（游客 → 本地） */
  get storageAdapter() {
    return this.isGuest ? this.localAdapter : this.adapter;
  }

  _persistSession() {
    if (!this.currentUser) {
      try { localStorage.removeItem(this.sessionKey); } catch {}
      return;
    }
    const payload = {
      uid: this.currentUser.id,
      email: this.currentUser.email,
      provider: this.currentUser.provider,
      guest: this.isGuest,
    };
    if (this.isCloud && this.adapter.session) {
      payload.tokens = {
        access_token: this.adapter.session.access_token,
        refresh_token: this.adapter.session.refresh_token,
        expires_at: this.adapter.session.expires_at,
      };
    }
    try { localStorage.setItem(this.sessionKey, JSON.stringify(payload)); } catch {}
  }

  /** 启动时尝试恢复上次登录；失败返回 false（回登录页） */
  async restore() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(this.sessionKey) || 'null'); } catch { /* ignore */ }
    if (!saved || !saved.uid) return false;

    try {
      this.isGuest = Boolean(saved.guest);
      if (this.isCloud && !this.isGuest) {
        if (!saved.tokens?.access_token) return false;
        this.adapter.session = {
          ...saved.tokens,
          user: { id: saved.uid, email: saved.email },
        };
        // 续期一次：既避免 token 过期，也能保证随后读到的是服务端最新存档
        await this.adapter.tryRefresh?.();
      }
      const profile = await this.storageAdapter.loadProfile(saved.uid);
      if (!profile) return false;

      this.currentUser = {
        id: saved.uid,
        email: saved.email,
        provider: saved.provider || this.adapter.name,
      };
      this.profile = migrateProfile(profile);
      this._persistSession();   // 续期后的新 token 要写回去
      this.emit('change', { user: this.currentUser, profile: this.profile, restored: true });
      return true;
    } catch (err) {
      console.warn('[AuthManager] 恢复会话失败', err);
      return false;
    }
  }

  /* ---------------------------- 登录/注册 ---------------------------- */

  async signIn(email, password) {
    const { user, profile } = await this.adapter.signIn(email, password);
    this.isGuest = false;
    this._enter(user, profile);
    return profile;
  }

  async signUp(email, password) {
    const { user, profile } = await this.adapter.signUp(email, password);
    this.isGuest = false;
    this._enter(user, profile);
    return profile;
  }

  /** 游客：本地独立存档，不参与云端同步 */
  async continueAsGuest() {
    const uid = 'guest';
    let profile = await this.localAdapter.loadProfile(uid);
    if (!profile) {
      profile = createProfile('guest@local', { coins: 500 });
      await this.localAdapter.saveProfile(uid, profile);
    }
    const user = { id: uid, email: 'guest@local', provider: 'guest' };
    this.isGuest = true;
    this._enter(user, profile);
    return profile;
  }

  _enter(user, profile) {
    this.currentUser = user;
    this.profile = migrateProfile(profile) || createProfile(user.email);
    this._persistSession();
    this.emit('change', { user, profile: this.profile });
    this.emit('status', 'saved');
  }

  async signOut() {
    await this.flush();
    await this.adapter.signOut();
    this.currentUser = null;
    this.profile = null;
    this.isGuest = false;
    this.cloudFallback = false;   // 云端探测失败 → 已回退本地
    this.fallbackReason = '';
    try { localStorage.removeItem(this.sessionKey); } catch {}
    this.emit('change', { user: null, profile: null });
  }

  /* ------------------------------ 存档 ------------------------------ */

  /**
   * 修改存档：fn 直接改 this.profile（可以返回新对象）。
   * 修改完成后自动排一次防抖保存。
   */
  updateProfile(fn, { save = true } = {}) {
    if (!this.profile) return null;
    const result = fn(this.profile);
    if (result && typeof result === 'object') this.profile = result;
    this.profile.updatedAt = Date.now();
    this.emit('change', { user: this.currentUser, profile: this.profile, local: true });
    if (save) this.scheduleSave();
    return this.profile;
  }

  addCoins(amount) {
    if (!this.profile || !amount) return;
    this.updateProfile((p) => {
      p.coins = Math.max(0, Math.round(p.coins + amount));
    });
  }

  scheduleSave(delay = 700) {
    this._dirty = true;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flush(), delay);
  }

  /** 立即落盘（退出登录 / 页面隐藏 / 关键节点时调用） */
  async flush() {    if (!this.profile || !this.currentUser) return;
    if (this._saving) {
      // 有保存在飞：等它结束再来一次，避免覆盖
      this._dirty = true;
      return this._saving;
    }
    clearTimeout(this._saveTimer);
    this._dirty = false;
    this.emit('status', 'saving');

    this._saving = (async () => {
      try {
        await this.storageAdapter.saveProfile(this.currentUser.id, this.profile);
        this.emit('status', 'saved');
      } catch (err) {
        this._lastError = err;
        console.warn('[AuthManager] 保存失败', err);
        this.emit('status', 'error', err);
      } finally {
        this._saving = null;
        if (this._dirty) this.scheduleSave(300);
      }
    })();

    return this._saving;
  }

  /**
   * 同步落盘：页面卸载（pagehide / 切后台）时专用。
   * 异步 flush 的 Promise 很可能来不及跑完，本地存档会直接丢。
   * 云端模式没有同步通道，退化为异步 flush（best effort）。
   */
  flushSync() {
    if (!this.profile || !this.currentUser) return false;
    clearTimeout(this._saveTimer);
    const adapter = this.storageAdapter;

    if (typeof adapter.saveProfileSync === 'function') {
      try {
        adapter.saveProfileSync(this.currentUser.id, this.profile);
        this._dirty = false;
        this.emit('status', 'saved');
        return true;
      } catch (err) {
        console.warn('[AuthManager] 同步保存失败', err);
        return false;
      }
    }

    this.flush();
    return false;
  }

  /** 供 UI 展示的存档状态文案 */
  get storageLabel() {
    if (this.isGuest) return '游客存档 · 仅本机';
    if (this.cloudFallback) return '本地模拟云 · 云端已回退';
    if (this.isCloud) return 'Supabase 云端 · 已连接';
    return '本地模拟云 · 浏览器';
  }
}

export { StorageError };
