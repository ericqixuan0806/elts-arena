/**
 * Social —— 好友与社交（异步，基于 Supabase friendships 表）
 * ---------------------------------------------------------------------------
 * 设计要点：
 *   1. 网页端没有常驻在线状态，所以一切操作都是"发起 / 接受 / 拉取"的异步写读，
 *      不做长连接、不做在线心跳。
 *   2. 直接走 Supabase REST（与 SaveAdapters 同一套极简客户端思路，不引 SDK）。
 *   3. 所有错误都收敛成 SocialError，带 code 便于 UI 给出人话提示：
 *        GUEST       游客/本地模式，不支持好友
 *        INPUT       输入不合法
 *        SELF        不能加自己
 *        NOTFOUND    邮箱未注册
 *        ALREADY     已经是好友
 *        SENT        请求已发送（重复发送）
 *        SQL_MISSING 第二步 SQL 没跑（函数不存在）
 *        REMOTE      其它服务端错误
 *
 * v0.12.43 —— 修「A 加 B、B 收不到」
 * ---------------------------------------------------------------------------
 *   线上实测：friendships 表和 RLS 完全正常（用两个真实账号跑通了
 *   「A 插入 → B 查到 → B 同意 → A 看到 accepted」全流程），
 *   真正断掉的是 find_user_id_by_email 这个 RPC —— 它根本没建出来
 *   （PostgREST 返回 PGRST202），于是「按邮箱加好友」第一步就报错。
 *
 *   更深一层：旧流程在客户端分三步做（查 uid → 查重 → 插入），
 *   任何一步失败或并发都可能出现「A 以为发出去了、库里其实没有」，
 *   表现出来就是 B 永远收不到。
 *
 *   现在改为：优先调用服务端原子函数 send_friend_request(p_email)，
 *   一次事务完成「查 uid → 查重 → 插入」，服务端保证要么成功要么明确报错；
 *   该函数不存在时自动降级到旧的客户端三步流程（并保留邀请链接兜底）。
 */

const RPC_FIND = 'find_user_id_by_email';
const RPC_CARDS = 'friend_cards';
const RPC_SEND = 'send_friend_request';   // v0.12.43：原子化发请求
const RPC_PROBE = 'friend_service_version'; // v0.12.43：只读探针

export class SocialError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'SocialError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SocialService {
  constructor({ auth, config } = {}) {
    this.auth = auth;
    this.config = config || auth?.config || {};
    this.sb = this.config.storage?.supabase || {};
    this.url = (this.sb.url || '').replace(/\/$/, '');
    this.anonKey = this.sb.anonKey || '';
    this.lastError = null;
    this._cardsBroken = false;   // friend_cards 函数不存在时置 true，避免反复 404
    this._sendBroken = false;    // v0.12.43：send_friend_request 不存在时置 true，走降级路径
  }

  /* ------------------------------ 基础状态 ------------------------------ */

  get enabled() {
    return Boolean(this.url && this.anonKey && this.auth && !this.auth.isGuest && this.auth.adapter?.name === 'supabase');
  }

  get uid() {
    return this.auth?.currentUser?.id || null;
  }

  get email() {
    return (this.auth?.currentUser?.email || '').toLowerCase();
  }

  token(force = false) {
    if (force) return null;
    return this.auth?.adapter?.session?.access_token || null;
  }

  _headers(token, prefer) {
    return {
      apikey: this.anonKey,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    };
  }

  /** 统一请求：超时 9s；401 时刷新 token 重试一次；错误转成 SocialError */
  async _req(path, { method = 'GET', body, prefer, retry = true } = {}) {
    if (!this.enabled) {
      throw new SocialError('GUEST', '游客模式不支持好友，请用邮箱账号登录');
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    let res;
    let json = null;
    let text = '';
    try {
      res = await fetch(`${this.url}${path}`, {
        method,
        headers: this._headers(this.token(), prefer),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      text = await res.text();
      try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON（网关错误页） */ }
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        throw new SocialError('REMOTE', '网络超时，请检查网络后重试');
      }
      throw new SocialError('REMOTE', '网络连接失败，请检查网络');
    } finally {
      clearTimeout(timer);
    }

    // token 过期：续期一次再重试
    if (res.status === 401 && retry && (await this.auth?.adapter?.tryRefresh?.())) {
      await sleep(120);
      return this._req(path, { method, body, prefer, retry: false });
    }

    if (!res.ok) {
      const msg = json?.message || json?.error_description || json?.msg || `请求失败 (${res.status})`;
      // 函数不存在：PostgREST 返回 404 / PGRST202
      if (json?.code === 'PGRST202' || /Could not find the function|does not exist/i.test(msg)) {
        throw new SocialError('SQL_MISSING', '好友服务尚未初始化，请先在 Supabase 执行第二步 SQL', { status: res.status });
      }
      if (json?.code === '23505' || res.status === 409) {
        throw new SocialError('DUPLICATE', '这条好友记录已存在', { status: res.status });
      }
      if (json?.code === '42501' || res.status === 403) {
        throw new SocialError('FORBIDDEN', '没有权限执行这个操作', { status: res.status });
      }
      throw new SocialError('REMOTE', msg, { status: res.status, details: json?.details, hint: json?.hint });
    }

    return json;
  }

  _rpc(name, args) {
    return this._req(`/rest/v1/rpc/${name}`, { method: 'POST', body: args || {} });
  }

  /* ------------------------------ 查询 ------------------------------ */

  /** 拉取与"我"有关的全部记录 + 对方资料摘要 */
  async load({ withCards = true } = {}) {
    const me = this.uid;
    if (!me) throw new SocialError('GUEST', '请先登录');

    const rows = await this._req(
      `/rest/v1/friendships?select=id,user_id,friend_id,status,created_at` +
      `&or=(user_id.eq.${me},friend_id.eq.${me})&order=created_at.desc`
    );
    const list = Array.isArray(rows) ? rows : [];

    const otherOf = (r) => (r.user_id === me ? r.friend_id : r.user_id);
    const friends = list.filter((r) => r.status === 'accepted');
    const incoming = list.filter((r) => r.status === 'pending' && r.friend_id === me);
    const outgoing = list.filter((r) => r.status === 'pending' && r.user_id === me);

    // 对方资料摘要（一次 RPC 批量取，避免 N+1）
    const ids = [...new Set([...friends, ...incoming, ...outgoing].map(otherOf))];
    let cardMap = new Map();
    this.cardsReady = true;
    // 第二步 SQL 没跑过时，每次 load 都发一次注定 404 的 RPC（控制台一片红）。
    // 探测到函数不存在就记住，后续直接跳过，退化显示 uid 片段。
    if (withCards && ids.length && !this._cardsBroken) {
      try {
        const cards = await this._rpc(RPC_CARDS, { p_ids: ids });
        cardMap = new Map((Array.isArray(cards) ? cards : []).map((c) => [c.id, c]));
      } catch (err) {
        this.cardsReady = false;
        this.lastError = err;
        if (err?.code === 'SQL_MISSING') this._cardsBroken = true;
      }
    }

    const decorate = (r) => {
      const id = otherOf(r);
      const c = cardMap.get(id);
      return {
        rowId: r.id,
        id,
        nickname: c?.nickname || `玩家 ${String(id).slice(0, 6)}`,
        level: Number(c?.level) || 1,
        kills: Number(c?.kills) || 0,
        since: r.created_at,
        syncedAt: c?.updated_at || null,
      };
    };

    return {
      friends: friends.map(decorate),
      incoming: incoming.map(decorate),
      outgoing: outgoing.map(decorate),
      counts: { friends: friends.length, incoming: incoming.length, outgoing: outgoing.length },
    };
  }

  /** 只数"待我处理"的请求，用于大厅红点（轻量，不取资料） */
  async countIncoming() {
    const me = this.uid;
    if (!me) return 0;
    const rows = await this._req(
      `/rest/v1/friendships?select=id&friend_id=eq.${me}&status=eq.pending&limit=50`
    );
    return Array.isArray(rows) ? rows.length : 0;
  }

  /** 查 A、B 之间是否已有记录（两个方向都查） */
  async _pairRows(a, b) {
    const rows = await this._req(
      `/rest/v1/friendships?select=id,user_id,friend_id,status,created_at` +
      `&or=(and(user_id.eq.${a},friend_id.eq.${b}),and(user_id.eq.${b},friend_id.eq.${a}))`
    );
    return Array.isArray(rows) ? rows : [];
  }

  /** 邮箱 → UUID（只返回 id，不暴露其它字段） */
  async findUserIdByEmail(email) {
    let value;
    try {
      value = await this._rpc(RPC_FIND, { p_email: email });
    } catch (err) {
      // v0.12.43：函数不存在时给出可执行的指引（而不是含糊地推去用邀请链接）
      if (err?.code === 'SQL_MISSING') {
        this._sendBroken = true;
        throw new SocialError(
          'SQL_MISSING',
          '按邮箱查找还没在 Supabase 初始化。请在 Supabase → SQL Editor 跑一次 ' +
          'supabase/friendships_step2_functions.sql（整段粘贴 → Run），之后按邮箱加好友即可正常使用。',
        );
      }
      throw err;
    }
    // 标量 RPC 返回 uuid 字符串；空结果为 null
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length) {
      const first = value[0];
      return typeof first === 'string' ? first : (first?.id || null);
    }
    return value?.id || null;
  }

  /* ------------------------------ 写入 ------------------------------ */

  /**
   * 发送好友请求（v0.12.43 主路径：服务端原子函数）。
   *
   * 主路径：调用 send_friend_request(p_email)，服务端在一个事务里完成
   *   「查 uid → 查重 → 插入」，杜绝「客户端以为发出去了、库里其实没有」。
   *
   * 降级：该函数还没部署时，退回旧的客户端三步流程
   *   （find_user_id_by_email → 查重 → 插入），保证功能不彻底瘫痪。
   *
   * 返回 { state: 'sent' | 'mutual' | 'already', message }
   */
  async sendRequest(rawEmail) {
    const me = this.uid;
    if (!me) throw new SocialError('GUEST', '请先登录');

    const email = String(rawEmail || '').trim().toLowerCase();
    if (!email) throw new SocialError('INPUT', '请输入对方邮箱');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new SocialError('INPUT', '邮箱格式不对，检查一下');
    }
    if (this.email && email === this.email) {
      throw new SocialError('SELF', '不能添加自己为好友');
    }

    // ---- 主路径：服务端原子函数 ----
    try {
      const r = await this._rpc(RPC_SEND, { p_email: email });
      const state = (r && typeof r === 'object') ? r.state : String(r || '');
      switch (state) {
        case 'sent':
          return { state: 'sent', message: '请求已发送，等对方同意' };
        case 'mutual':
          return { state: 'mutual', message: '对方之前就发过请求，现在你们已经是好友了' };
        case 'already':
          throw new SocialError('ALREADY', '你们已经是好友了');
        case 'notfound':
          throw new SocialError('NOTFOUND', '这个邮箱还没有注册 ELTS ARENA');
        case 'self':
          throw new SocialError('SELF', '不能添加自己为好友');
        default:
          break;   // 返回值不认识 → 落到降级流程
      }
    } catch (err) {
      // 只有「函数不存在」才降级；其它错误（网络/权限/未知邮箱）直接抛出
      if (err?.code !== 'SQL_MISSING') throw err;
      this._sendBroken = true;   // 记住服务端没部署，下次直接走降级路径
    }

    // ---- 降级路径：客户端三步 ----
    return this._sendRequestLegacy(email, me);
  }

  /** 旧版客户端三步流程（服务端原子函数不可用时的兜底） */
  async _sendRequestLegacy(email, me) {
    const targetId = await this.findUserIdByEmail(email);
    if (!targetId) throw new SocialError('NOTFOUND', '这个邮箱还没有注册 ELTS ARENA');
    if (targetId === me) throw new SocialError('SELF', '不能添加自己为好友');

    // 已有记录：三种情况分别处理
    const existing = await this._pairRows(me, targetId);
    if (existing.length) {
      const row = existing[0];
      if (row.status === 'accepted') {
        throw new SocialError('ALREADY', '你们已经是好友了');
      }
      if (row.user_id === me) {
        throw new SocialError('SENT', '请求已发送，等对方同意');
      }
      // 对方先发给我 → 直接接受，双方立刻成为好友
      await this.accept(row.id);
      return { state: 'mutual', message: '对方之前就发过请求，现在你们已经是好友了' };
    }

    try {
      await this._req('/rest/v1/friendships', {
        method: 'POST',
        body: { user_id: me, friend_id: targetId, status: 'pending' },
        prefer: 'return=representation',
      });
      return { state: 'sent', message: '请求已发送，等对方同意' };
    } catch (err) {
      // 并发下唯一索引冲突：回查一次，给出准确状态而不是报错
      if (err.code === 'DUPLICATE') {
        const again = await this._pairRows(me, targetId);
        if (again[0]?.status === 'accepted') throw new SocialError('ALREADY', '你们已经是好友了');
        throw new SocialError('SENT', '请求已发送，等对方同意');
      }
      throw err;
    }
  }

  /**
   * v0.12.43：好友服务健康探测（只读）。
   * 返回 { ready: boolean, reason: string }
   *   ready=false → 服务端第二步 SQL 还没跑，按邮箱加好友会失败，
   *                 UI 据此提示玩家去 Supabase 跑一次 SQL。
   */
  async probeService() {
    if (!this.enabled) return { ready: false, reason: 'GUEST' };
    if (this._sendBroken) return { ready: false, reason: 'SQL_MISSING' };
    try {
      const v = await this._rpc(RPC_PROBE, {});
      return { ready: !!v, reason: v ? '' : 'SQL_MISSING' };
    } catch (err) {
      if (err?.code === 'SQL_MISSING') {
        this._sendBroken = true;
        return { ready: false, reason: 'SQL_MISSING' };
      }
      return { ready: false, reason: err?.code || 'REMOTE' };
    }
  }

  /**
   * v0.12.32：直接用对方 UUID 加好友 —— 邀请链接走这条路。
   * 不需要 find_user_id_by_email（那个函数要跑 SQL 才有），
   * 只要 friendships 表的 RLS 在，就能写进去。
   */
  async requestByUid(rawId) {
    const me = this.uid;
    if (!me) throw new SocialError('GUEST', '请先登录');
    const targetId = String(rawId || '').trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(targetId)) {
      throw new SocialError('INPUT', '邀请链接无效，请让对方重新复制一次');
    }
    if (targetId === me) throw new SocialError('SELF', '这是你自己的邀请链接');

    const existing = await this._pairRows(me, targetId);
    if (existing.length) {
      const row = existing[0];
      if (row.status === 'accepted') throw new SocialError('ALREADY', '你们已经是好友了');
      if (row.user_id === me) throw new SocialError('SENT', '请求已发送，等对方同意');
      await this.accept(row.id);
      return { state: 'mutual', message: '对方之前就发过请求，现在你们已经是好友了' };
    }

    try {
      await this._req('/rest/v1/friendships', {
        method: 'POST',
        body: { user_id: me, friend_id: targetId, status: 'pending' },
        prefer: 'return=representation',
      });
      return { state: 'sent', message: '请求已发送，等对方同意' };
    } catch (err) {
      if (err.code === 'DUPLICATE') {
        const again = await this._pairRows(me, targetId);
        if (again[0]?.status === 'accepted') throw new SocialError('ALREADY', '你们已经是好友了');
        throw new SocialError('SENT', '请求已发送，等对方同意');
      }
      throw err;
    }
  }

  /**
   * 我的邀请链接（纯前端生成，不依赖任何 RPC）。
   * 注意：必须基于当前 URL 改参数，不能只拼 origin + pathname ——
   * 线上是 ?sharecode=xxx 的分享链接，丢掉 sharecode 对方就直接 403。
   */
  inviteLink(nickname) {
    const id = this.uid;
    if (!id) return '';
    const name = String(nickname || '').slice(0, 12);
    let u;
    try {
      u = new URL(location.href);
    } catch {
      u = new URL(`${location.origin}${location.pathname}`);
    }
    u.hash = '';
    u.searchParams.set('friend', id);
    if (name) u.searchParams.set('fn', name);
    else u.searchParams.delete('fn');
    return u.toString();
  }

  /** 同意好友请求（只有接收方能操作，RLS 已强制） */
  async accept(rowId) {
    const rows = await this._req(`/rest/v1/friendships?id=eq.${encodeURIComponent(rowId)}`, {
      method: 'PATCH',
      body: { status: 'accepted' },
      prefer: 'return=representation',
    });
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new SocialError('REMOTE', '这条请求已失效（可能已被撤回）');
    }
    return rows[0];
  }

  /** 拒绝请求 / 撤回请求 / 删除好友：三者都是删行，权限由 RLS 判定 */
  async remove(rowId) {
    await this._req(`/rest/v1/friendships?id=eq.${encodeURIComponent(rowId)}`, {
      method: 'DELETE',
      prefer: 'return=representation',
    });
    return true;
  }

  /* ------------------------------ 昵称 ------------------------------ */

  /**
   * 修改昵称并立刻写入云端。
   * 走 AuthManager.updateProfile（存档唯一写入口），再主动 flush 一次，
   * 保证"改完就能被好友读到"，而不是等 700ms 防抖。
   */
  async saveNickname(nickname) {
    if (!this.auth?.profile) throw new SocialError('GUEST', '请先登录');
    const value = String(nickname || '').trim().slice(0, 12);
    this.auth.updateProfile((p) => { p.nickname = value; });
    await this.auth.flush();
    return value;
  }
}
