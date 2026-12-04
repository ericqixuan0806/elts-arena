/**
 * 存档适配层 (Storage Adapter)
 * ------------------------------------------------------------------
 * 同一套接口两种实现，AuthManager / 游戏逻辑只认接口：
 *
 *   signUp(email, password) -> { user, profile }
 *   signIn(email, password) -> { user, profile }
 *   loadProfile(uid)        -> profile
 *   saveProfile(uid, data)  -> void
 *   saveProfileSync(uid, data) -> void（仅本地，用于页面卸载）
 *   signOut()               -> void
 *
 * 两种实现：
 *   LocalAdapter      localStorage + SHA-256(盐)，零配置，演示/离线兜底
 *   SupabaseAdapter   真云端。存档优先写 public.profiles（表 + RLS，推荐）；
 *                     表不存在时自动降级写 auth.users.user_metadata.profile，
 *                     因此没跑建表 SQL 也能立刻跨设备存档。
 *
 * 注意：LocalAdapter 是「演示用」的身份校验，不能当作生产级认证。
 */

export const PROFILE_VERSION = 1;

/** 新号初始存档 */
export function createProfile(email, extra = {}) {
  const now = Date.now();
  return {
    version: PROFILE_VERSION,
    email,
    createdAt: now,
    updatedAt: now,

    coins: 500,
    level: 1,
    xp: 0,

    unlockedWeapons: ['vk47'], // 阶段五会扩到 20 把
    equippedWeapon: 'vk47',

    // 枪匠：每把枪独立经验 / 独立配件（v0.11）
    // 新号送 400 点 VK-47 经验（Lv.5）：一进大厅就能玩到枪管槽，不至于全是锁
    weaponXP: { vk47: 400 },
    weaponAttachments: {},

    stats: {
      kills: 0,
      headshots: 0,
      deaths: 0,
      shotsFired: 0,
      shotsHit: 0,
      playSeconds: 0,
    },

    nickname: '',   // 自定义昵称（空 = 用邮箱前缀 / 游客名）

    settings: {
      sensitivity: 1,
      invertY: false,
      fov: 78,
      bindings: null,   // null = 用默认键位
      crosshair: null,  // 阶段四接入
    },

    ...extra,
  };
}

/** 版本迁移：老存档补字段，绝不丢玩家数据 */
export function migrateProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const base = createProfile(raw.email || '');
  const merged = {
    ...base,
    ...raw,
    version: PROFILE_VERSION,
    stats: { ...base.stats, ...(raw.stats || {}) },
    settings: { ...base.settings, ...(raw.settings || {}) },
    unlockedWeapons: Array.isArray(raw.unlockedWeapons) && raw.unlockedWeapons.length
      ? raw.unlockedWeapons
      : base.unlockedWeapons,
    // 枪匠：只接受对象，脏数据直接丢弃（下面再补老玩家的经验）
    weaponXP: isRecord(raw.weaponXP) ? { ...raw.weaponXP } : null,
    weaponAttachments: isRecord(raw.weaponAttachments) ? { ...raw.weaponAttachments } : { ...base.weaponAttachments },
    // 商城（v0.12）：皮肤 / 击杀反馈的当前装备与已购列表（老存档补默认值）
    skin: typeof raw.skin === 'string' ? raw.skin : 'default',
    killIcon: typeof raw.killIcon === 'string' ? raw.killIcon : 'classic',
    killSound: typeof raw.killSound === 'string' ? raw.killSound : 'default',
    unlockedSkins: Array.isArray(raw.unlockedSkins) ? raw.unlockedSkins.filter((v) => typeof v === 'string') : [],
  };

  if (!merged.equippedWeapon || !merged.unlockedWeapons.includes(merged.equippedWeapon)) {
    merged.equippedWeapon = merged.unlockedWeapons[0];
  }

  // 老玩家补发枪械经验：按历史击杀数折算给主武器 VK-47，
  // 避免"以前打了几百杀、更新后所有配件槽都锁着"。
  if (!merged.weaponXP) {
    const kills = Number(merged.stats?.kills) || 0;
    merged.weaponXP = { vk47: Math.min(4200, Math.max(400, Math.round(kills) * 20)) };
  }
  return merged;
}

/* ============================ 工具函数 ============================ */

const enc = new TextEncoder();

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** 简单 FNV-1a，仅在非安全上下文（file:// / http 局域网）兜底 */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

async function hashPassword(password, salt) {
  const data = `${salt}::${password}`;
  if (globalThis.crypto && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(data));
    return 'sha256:' + toBase64(digest);
  }
  return 'fnv:' + fnv1a(data);
}

function randomId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'u' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

class StorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

export { StorageError };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ============================ 本地模拟云 ============================ */

export class LocalAdapter {
  constructor(keyPrefix = 'elts.fps.v1') {
    this.name = 'local';
    this.label = '本地模拟云';
    this.keyPrefix = keyPrefix;
    this.online = false;
  }

  get _usersKey() { return `${this.keyPrefix}.users`; }
  get _sessionKey() { return `${this.keyPrefix}.session`; }
  _saveKey(uid) { return `${this.keyPrefix}.save.${uid}`; }

  _readUsers() {
    try { return JSON.parse(localStorage.getItem(this._usersKey) || '{}'); }
    catch { return {}; }
  }

  _validate(email, password) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      throw new StorageError('BAD_INPUT', '请输入有效的邮箱地址');
    }
    if (String(password || '').length < 6) {
      throw new StorageError('BAD_INPUT', '密码至少 6 位字符');
    }
  }

  _writeUsers(users) {
    try { localStorage.setItem(this._usersKey, JSON.stringify(users)); } catch {}
  }

  async signUp(email, password) {
    const mail = normalizeEmail(email);
    this._validate(mail, password);
    await sleep(160);

    const users = this._readUsers();
    if (users[mail]) throw new StorageError('EMAIL_EXISTS', '该邮箱已注册，请直接登录');

    const salt = randomId();
    const hash = await hashPassword(password, salt);
    const uid = randomId();

    users[mail] = { uid, salt, hash, createdAt: Date.now() };
    this._writeUsers(users);

    const profile = createProfile(mail);
    await this.saveProfile(uid, profile);
    return { user: { id: uid, email: mail, provider: 'local' }, profile };
  }

  async signIn(email, password) {
    const mail = normalizeEmail(email);
    if (!mail || !password) throw new StorageError('BAD_INPUT', '请输入邮箱和密码');
    await sleep(160);

    const users = this._readUsers();
    const record = users[mail];
    if (!record) throw new StorageError('NO_USER', '该邮箱尚未注册');

    const hash = await hashPassword(password, record.salt);
    if (hash !== record.hash) throw new StorageError('BAD_PASSWORD', '密码不正确');

    let profile = await this.loadProfile(record.uid);
    if (!profile) {
      profile = createProfile(mail);
      await this.saveProfile(record.uid, profile);
    }
    return { user: { id: record.uid, email: mail, provider: 'local' }, profile };
  }

  async loadProfile(uid) {
    try {
      let raw = null; try { raw = localStorage.getItem(this._saveKey(uid)); } catch {}
      if (!raw) return null;
      return migrateProfile(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async saveProfile(uid, data) {
    await sleep(40);
    try { localStorage.setItem(this._saveKey(uid), JSON.stringify({ ...data, updatedAt: Date.now() })); } catch {}
  }

  /**
   * 同步落盘：只给 pagehide / 页面隐藏用。
   * 异步 saveProfile 里的 sleep 在页面卸载时会被直接掐断，存档就丢了。
   */
  saveProfileSync(uid, data) {
    try { localStorage.setItem(this._saveKey(uid), JSON.stringify({ ...data, updatedAt: Date.now() })); } catch {}
  }

  async signOut() {
    try { localStorage.removeItem(this._sessionKey); } catch {}
  }
}

/* ============================ Supabase ============================ */

/**
 * 极简 Supabase REST 客户端：不引入 SDK，减少依赖体积。
 *
 * 存档两条路：
 *   1) public.profiles 表（推荐，需要跑 README 里的建表 SQL + RLS）；
 *   2) 表不存在时自动降级到 auth.users.user_metadata.profile。
 *      零配置可用、同样跨设备，代价是数据随 JWT 下发，所以只放小对象。
 */
export class SupabaseAdapter {
  constructor({ url, anonKey, table = 'profiles' } = {}) {
    this.name = 'supabase';
    this.label = 'Supabase 云端';
    this.url = (url || '').replace(/\/$/, '');
    this.anonKey = anonKey || '';
    this.table = table;
    this.online = Boolean(this.url && this.anonKey);
    this.session = null; // { access_token, refresh_token, expires_at, user }
    this.storageMode = 'table';
  }

  get configured() { return this.online; }

  _headers(token, extra = {}) {
    return {
      apikey: this.anonKey,
      Authorization: `Bearer ${token || this.anonKey}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  /**
   * v2.1.2 带超时的 fetch：所有 Supabase 请求 8 秒必返回。
   * 修复「点登录一直转圈卡死」—— 旧版 fetch 无 AbortController，
   * 网络抖动/代理挂起时请求永不结束，登录按钮永久 disabled。
   */
  async _fetchTimeout(url, opts = {}, timeout = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      return await fetch(url, { ...opts, signal: ctrl.signal });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new StorageError('TIMEOUT', '云端请求超时，请检查网络后重试');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _post(path, body, token, timeout = 8000) {
    const res = await this._fetchTimeout(`${this.url}${path}`, {
      method: 'POST',
      headers: this._headers(token),
      body: JSON.stringify(body),
    }, timeout);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 错误页 */ }

    if (!res.ok) {
      const msg = json?.msg || json?.error_description || json?.message || `请求失败 (${res.status})`;
      throw new StorageError('REMOTE', msg);
    }
    return json;
  }

  async signUp(email, password) {
    const data = await this._post('/auth/v1/signup', { email, password });
    if (!data?.access_token) {
      throw new StorageError('NEED_CONFIRM', '注册成功，请先到邮箱点击确认链接后再登录');
    }
    this.session = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      user: data.user,
    };

    const profile = (await this.loadProfile(data.user.id)) || createProfile(email);
    await this.saveProfile(data.user.id, profile);
    return { user: { id: data.user.id, email, provider: 'supabase' }, profile };
  }

  async signIn(email, password) {
    const data = await this._post('/auth/v1/token?grant_type=password', { email, password });
    this.session = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      user: data.user,
    };

    const uid = data.user.id;
    const profile = (await this.loadProfile(uid)) || createProfile(email);
    return { user: { id: uid, email, provider: 'supabase' }, profile };
  }

  /* ------------------------------ 存档 ------------------------------ */

  async loadProfile(uid) {
    if (this.storageMode === 'table') {
      try {
        return await this._loadFromTable(uid);
      } catch (err) {
        if (!err.tableMissing) throw err;
        this.storageMode = 'metadata';
        console.info('[Supabase] profiles 表不存在，改用 auth.user_metadata 存存档');
      }
    }
    return this.loadProfileFromMetadata();
  }

  async saveProfile(uid, data) {
    if (this.storageMode === 'table') {
      try {
        await this._saveToTable(uid, data);
        return;
      } catch (err) {
        if (!err.tableMissing) throw err;
        this.storageMode = 'metadata';
        console.info('[Supabase] profiles 表不存在，改写 auth.user_metadata');
      }
    }
    await this._saveToMetadata(data);
  }

  /* ------------------------- 表模式（推荐） ------------------------- */

  async _loadFromTable(uid) {
    const res = await this._fetchTimeout(
      `${this.url}/rest/v1/${this.table}?id=eq.${encodeURIComponent(uid)}&select=data`,
      { headers: this._headers(this.session?.access_token) }
    );
    const json = await res.json().catch(() => null);

    if (!res.ok) {
      // 表不存在时 PostgREST 返回 404（部分网关会吞掉响应体，所以只凭状态码也要认）
      if (res.status === 404 || json?.code === 'PGRST205') {
        const err = new StorageError('REMOTE', `表 ${this.table} 不存在`);
        err.tableMissing = true;
        throw err;
      }
      throw new StorageError('REMOTE', json?.message || `读取存档失败 (${res.status})`);
    }

    const rows = Array.isArray(json) ? json : [];
    if (!rows.length) return null;
    return migrateProfile(rows[0].data);
  }

  async _saveToTable(uid, data) {
    const res = await this._fetchTimeout(`${this.url}/rest/v1/${this.table}?on_conflict=id`, {
      method: 'POST',
      headers: this._headers(this.session?.access_token, {
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify({ id: uid, data, updated_at: new Date().toISOString() }),
    });

    if (!res.ok) {
      const json = await res.json().catch(() => null);
      if (res.status === 404 || json?.code === 'PGRST205') {
        const err = new StorageError('REMOTE', `表 ${this.table} 不存在`);
        err.tableMissing = true;
        throw err;
      }
      throw new StorageError('REMOTE', json?.message || `保存存档失败 (${res.status})`);
    }
  }

  /* --------------------- user_metadata 降级模式 --------------------- */

  /**
   * 拿服务端最新的 user（含 user_metadata）。
   * 刷新/恢复会话时本地只有 id/email，JWT 里的 metadata 可能已经是上一版的，
   * 所以必须回服务端取，否则会读到旧金币。
   */
  async _fetchUser(retry = true) {
    const token = this.session?.access_token;
    if (!token) return null;

    const res = await this._fetchTimeout(`${this.url}/auth/v1/user`, { headers: this._headers(token) });
    if (res.ok) {
      const user = await res.json();
      if (this.session) this.session.user = user;
      return user;
    }

    if ((res.status === 401 || res.status === 403) && retry && (await this.tryRefresh())) {
      return this._fetchUser(false);
    }
    throw new StorageError('REMOTE', `会话已失效 (${res.status})，请重新登录`);
  }

  async loadProfileFromMetadata() {
    // signIn/signUp 刚拿到的 user 是最新的，直接用，省一次请求
    const cached = this.session?.user?.user_metadata?.profile;
    if (cached) return migrateProfile(cached);

    const user = await this._fetchUser();
    const raw = user?.user_metadata?.profile;
    return raw ? migrateProfile(raw) : null;
  }

  /** 用 refresh_token 续期；失败返回 false，不抛错 */
  async tryRefresh() {
    const rt = this.session?.refresh_token;
    if (!rt) return false;
    try {
      const data = await this._post('/auth/v1/token?grant_type=refresh_token', { refresh_token: rt });
      if (!data?.access_token) return false;
      this.session = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || rt,
        expires_at: Date.now() + (data.expires_in || 3600) * 1000,
        user: data.user,
      };
      return true;
    } catch {
      return false;
    }
  }

  async _saveToMetadata(data) {
    const token = this.session?.access_token;
    if (!token) throw new StorageError('REMOTE', '会话已失效，请重新登录');

    const res = await this._fetchTimeout(`${this.url}/auth/v1/user`, {
      method: 'PUT',
      headers: this._headers(token),
      body: JSON.stringify({ data: { profile: data } }),
    });
    const json = await res.json().catch(() => null);

    if (!res.ok) {
      const msg = json?.msg || json?.message || json?.error_description || `保存存档失败 (${res.status})`;
      throw new StorageError('REMOTE', msg);
    }
    if (this.session && json) this.session.user = json;
  }

  /* ------------------------------ 退出 ------------------------------ */

  async signOut() {
    const token = this.session?.access_token;
    this.session = null;
    if (!token) return;
    try {
      await this._fetchTimeout(`${this.url}/auth/v1/logout`, {
        method: 'POST', headers: this._headers(token),
      }, 4000);
    } catch { /* 离线也能退出 */ }
  }
}
