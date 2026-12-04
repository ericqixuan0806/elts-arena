/**
 * FriendsPanel —— 大厅「好友与社交」面板（DOM 层）
 * ---------------------------------------------------------------------------
 * 三个标签页：我的好友 / 添加好友 / 好友请求。
 * 数据全部来自 SocialService（Supabase 异步读写），本文件不直接发请求。
 *
 * 交互约定：
 *   · 任何写操作（发送 / 同意 / 拒绝 / 撤回 / 删除）完成后统一 reload，
 *     保证界面永远是服务端真实状态，不做本地乐观更新（异步系统宁慢不错）。
 *   · 失败的 SocialError 直接把 message 弹到 toast，不吞错。
 *   · 昵称修改后立刻 flush 云端，好友刷新即可看到新名字。
 */

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const initials = (name) => {
  const s = String(name || '').replace(/\s+/g, '');
  return (s.slice(0, 2) || '??').toUpperCase();
};

const timeAgo = (iso) => {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const diff = Math.max(0, Date.now() - t);
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d} 天前`;
  return `${Math.floor(d / 7)} 周前`;
};

export class FriendsPanel {
  constructor({ social, store, auth, onToast } = {}) {
    this.social = social;
    this.store = store;
    this.auth = auth;
    this.onToast = onToast || (() => {});

    this.container = null;
    // 有邀请链接进来时直接停在「添加好友」页，让邀请卡第一眼可见
    this.tab = this.invite ? 'add' : 'friends';
    this.state = 'idle';       // idle | loading | ready | error
    this.data = null;
    this.error = null;
    this.busyKey = '';         // 正在处理的按钮 key
    this.draftEmail = '';
    this.editingNick = false;
    this.nickDraft = '';
    this._armed = '';
    this.invite = null;        // { id, name }：从 ?friend= 链接带进来的邀请
    this._poll = null;
    // v0.12.43：服务端好友函数是否就绪（探测结果；null = 还没探测）
    this.service = null;

    // 事件委托的 handler 固定下来：mount / unmount 成对 add/removeEventListener，
    // 不用 dataset.bound 标记——否则面板关闭再打开时，旧监听残留、新实例收不到事件。
    this._onClick = (e) => this._handleClick(e);
    this._onInput = (e) => {
      if (e.target?.id === 'fr-email') this.draftEmail = e.target.value;
      if (e.target?.id === 'fr-nick-input') this.nickDraft = e.target.value;
    };
    this._onKey = (e) => {
      if (e.key !== 'Enter') return;
      if (e.target?.id === 'fr-email') { e.preventDefault(); this._send(); }
      if (e.target?.id === 'fr-nick-input') { e.preventDefault(); this._saveNick(); }
    };
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  mount(container) {
    this.unmount();
    this.container = container;
    container.addEventListener('click', this._onClick);
    container.addEventListener('input', this._onInput);
    container.addEventListener('keydown', this._onKey);
    // 有邀请链接进来时直接停在「添加好友」页，让邀请卡第一眼可见
    this.tab = this.invite ? 'add' : 'friends';
    this.state = 'idle';
    this.data = null;
    this.error = null;
    this._paint();
    this.reload();
    // v0.12.43：探测服务端好友函数是否就绪，未就绪时在「添加好友」页给出明确指引
    this.probeService();
    // v0.12.32：面板打开时 15s 轮询一次 —— 对方发来的请求不用关面板重开才看得到
    this._stopPoll();
    this._poll = setInterval(() => {
      if (!this.container || document.hidden || this.state === 'loading' || this.busyKey) return;
      this.reload(true);
    }, 15000);
  }

  /** v0.12.43：探测服务端好友函数（只读，不写库） */
  async probeService() {
    if (!this.social?.enabled) return;
    try {
      const r = await this.social.probeService();
      if (!this.container) return;
      const changed = this.service?.ready !== r.ready || this.service?.reason !== r.reason;
      this.service = r;
      if (changed) this._paint();
    } catch {
      // 探测失败不打扰用户
    }
  }

  /** 外部（邀请链接）注入的待处理邀请 */
  setInvite(invite) {
    this.invite = invite || null;
    if (this.container) {
      this.tab = 'add';
      this._paint();
    }
  }

  _stopPoll() {
    if (this._poll) { clearInterval(this._poll); this._poll = null; }
  }

  unmount() {
    this._stopPoll();
    if (this.container) {
      this.container.removeEventListener('click', this._onClick);
      this.container.removeEventListener('input', this._onInput);
      this.container.removeEventListener('keydown', this._onKey);
    }
    this.container = null;
    this._armed = '';
    this.editingNick = false;
  }

  refresh() {
    if (this.container) this.reload(true);
  }

  async reload(soft = false) {
    if (!this.container) return;
    if (!this.social?.enabled) {
      this.state = 'guest';
      this._paint();
      return;
    }
    if (!soft || !this.data) {
      this.state = 'loading';
      this._paint();
    }
    try {
      const data = await this.social.load();
      if (!this.container) return;
      this.data = data;
      this.state = 'ready';
      this.error = null;
    } catch (err) {
      if (!this.container) return;
      this.state = 'error';
      this.error = err;
    }
    this._paint();
  }

  /* ------------------------------ 绘制 ------------------------------ */

  _me() {
    const s = this.store;
    const p = this.auth?.profile || {};
    const email = s?.get('session.email') || this.auth?.currentUser?.email || '';
    const nickname = (p.nickname || s?.get('player.nickname') || '').trim();
    const name = nickname || (email.split('@')[0] || '玩家');
    return {
      name,
      email,
      uid: this.auth?.currentUser?.id || '',
      level: p.level ?? s?.get('player.level') ?? 1,
      kills: p.stats?.kills ?? s?.get('match.kills') ?? 0,
    };
  }

  _counts() {
    return this.data?.counts || { friends: 0, incoming: 0, outgoing: 0 };
  }

  _paint() {
    if (!this.container) return;

    // 游客 / 未连接：直接一张说明卡
    if (this.state === 'guest') {
      this.container.innerHTML = `
        <div class="fr-guest">
          <div class="fr-guest-ico">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.4"/><circle cx="17" cy="10" r="2.6"/><path d="M2.8 19.2c0-3.2 2.8-5.2 6.2-5.2s6.2 2 6.2 5.2M14.6 14.4c2.8.2 4.8 1.9 4.8 4.4"/></svg>
          </div>
          <b>好友功能需要邮箱账号</b>
          <p>当前是游客试玩，存档只在本机。用邮箱注册 / 登录后，好友请求与好友列表会跨设备同步。</p>
          <button type="button" class="fr-primary" data-act="logout">去登录</button>
        </div>`;
      this._bind();
      return;
    }

    const me = this._me();
    const c = this._counts();
    const tabBtn = (id, label, count) => `
      <button type="button" class="fr-tab${this.tab === id ? ' on' : ''}" data-act="tab" data-tab="${id}">
        ${label}${count > 0 ? `<i class="fr-tab-num${id === 'requests' ? ' hot' : ''}">${count > 99 ? '99+' : count}</i>` : ''}
      </button>`;

    this.container.innerHTML = `
      <div class="fr-wrap">
        <div class="fr-me">
          <div class="fr-av">${esc(initials(me.name))}</div>
          <div class="fr-me-meta">
            <b>${esc(me.name)}</b>
            <small>Lv.${esc(me.level)} · 总击杀 ${esc(me.kills)}${me.email ? ` · ${esc(me.email)}` : ''}</small>
          </div>
          ${this.editingNick ? `
            <div class="fr-nick-edit">
              <input id="fr-nick-input" type="text" maxlength="12" value="${esc(this.nickDraft)}" placeholder="新昵称（最多 12 字）">
              <button type="button" class="fr-mini on" data-act="nick-save">保存</button>
              <button type="button" class="fr-mini" data-act="nick-cancel">取消</button>
            </div>` : `
            <button type="button" class="fr-mini" data-act="nick">改昵称</button>`}
        </div>

        <div class="fr-tabs">
          ${tabBtn('friends', '我的好友', c.friends)}
          ${tabBtn('add', '添加好友', 0)}
          ${tabBtn('requests', '好友请求', c.incoming)}
        </div>

        <div class="fr-body" id="fr-body">${this._bodyHtml()}</div>
      </div>`;

    this._bind();
    if (this.editingNick) {
      const input = this.container.querySelector('#fr-nick-input');
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    }
  }

  _bodyHtml() {
    if (this.state === 'loading') {
      return `<div class="fr-skel">
        <div class="fr-skel-row"></div><div class="fr-skel-row"></div><div class="fr-skel-row"></div>
      </div>`;
    }

    if (this.state === 'error') {
      const msg = this.error?.message || '加载失败';
      const sql = this.error?.code === 'SQL_MISSING';
      return `<div class="fr-empty">
        <b>${sql ? '好友服务还没初始化' : '加载失败'}</b>
        <p>${esc(msg)}</p>
        ${sql ? '<p class="fr-tip-line">在 Supabase SQL Editor 跑完第二步 SQL（两个函数）后点重试。</p>' : ''}
        <button type="button" class="fr-primary" data-act="retry">重试</button>
      </div>`;
    }

    if (this.tab === 'friends') return this._friendsHtml();
    if (this.tab === 'add') return this._addHtml();
    return this._requestsHtml();
  }

  _row(card, { actions = '', sub = '' } = {}) {
    return `<div class="fr-row">
      <div class="fr-av sm">${esc(initials(card.nickname))}</div>
      <div class="fr-row-main">
        <b>${esc(card.nickname)}</b>
        <small>Lv.${esc(card.level)} · 总击杀 ${esc(card.kills)}${sub ? ` <span class="fr-extra">· ${esc(sub)}</span>` : ''}</small>
      </div>
      <div class="fr-row-act">${actions}</div>
    </div>`;
  }

  _friendsHtml() {
    const list = this.data?.friends || [];
    if (!list.length) {
      return `<div class="fr-empty">
        <b>还没有好友</b>
        <p>去「添加好友」输入对方注册邮箱，对方同意后就会出现在这里。</p>
        <button type="button" class="fr-primary" data-act="tab" data-tab="add">去添加</button>
      </div>`;
    }
    const rows = list.map((f) => this._row(f, {
      sub: f.since ? `添加于 ${timeAgo(f.since)}` : '',
      actions: `<button type="button" class="fr-mini danger" data-act="remove" data-id="${esc(f.rowId)}" data-name="${esc(f.nickname)}">${this._armed === f.rowId ? '确认删除？' : '删除'}</button>`,
    })).join('');
    return `<div class="fr-list">${rows}</div>
      <div class="fr-foot">共 ${list.length} 位好友 · 双方同意后自动互为好友，删除后需重新发送请求</div>`;
  }

  _addHtml() {
    const list = this.data?.outgoing || [];
    const rows = list.length ? list.map((f) => this._row(f, {
      sub: '等待对方同意',
      actions: `<button type="button" class="fr-mini" data-act="cancel" data-id="${esc(f.rowId)}">撤回</button>`,
    })).join('') : '';

    // v0.12.43：邀请链接不再是主路径（分享不便），主推「按邮箱加好友」。
    // 邀请卡仅在「从 ?friend= 链接进来」时保留 —— 那是对方主动发起的，仍要能接受。
    const inv = this.invite;
    const invHtml = inv ? `
      <div class="fr-invite">
        <div class="fr-invite-head">
          <span class="fr-invite-ico">✦</span>
          <b>${esc(inv.name || '一位玩家')} 邀请你成为好友</b>
        </div>
        <p>点【接受邀请】后，对方会在好友请求里看到你，同意即成为好友。</p>
        <div class="fr-invite-act">
          <button type="button" class="fr-primary" data-act="accept-invite"${this.busyKey === 'invite' ? ' disabled' : ''}>
            ${this.busyKey === 'invite' ? '处理中…' : '接受邀请'}
          </button>
          <button type="button" class="fr-mini" data-act="dismiss-invite">忽略</button>
        </div>
      </div>` : '';

    // v0.12.43：服务端第二步 SQL 没跑时，明确告诉玩家要做什么，而不是只报错
    const svc = this.service;
    const svcWarn = (svc && svc.ready === false && svc.reason === 'SQL_MISSING') ? `
      <div class="fr-warn">
        <b>好友服务还没初始化</b>
        <p>「按邮箱加好友」需要 Supabase 里的服务端函数。
           请打开 Supabase → SQL Editor → New query，把
           <code>supabase/friendships_step2_functions.sql</code> 整段粘贴进去 → Run。
           只需跑一次，之后所有设备都能正常用邮箱加好友。</p>
      </div>` : '';

    return `
      ${invHtml}
      ${svcWarn}
      <div class="fr-addbox">
        <input id="fr-email" type="email" inputmode="email" autocomplete="off" spellcheck="false"
               placeholder="对方注册邮箱，例如 player@qq.com" value="${esc(this.draftEmail)}">
        <button type="button" class="fr-primary" data-act="send"${this.busyKey === 'send' ? ' disabled' : ''}>
          ${this.busyKey === 'send' ? '发送中…' : '发送请求'}
        </button>
      </div>
      <div class="fr-hint">
        对方必须用<b>邮箱</b>注册过 ELTS ARENA（游客账号无法被搜索到）。
        发送后对方同意，双方即刻互为好友。
      </div>
      <div class="fr-sec">已发出的请求${list.length ? ` · ${list.length}` : ''}</div>
      ${rows || '<div class="fr-blank">没有等待中的请求</div>'}`;
  }

  _requestsHtml() {
    const list = this.data?.incoming || [];
    if (!list.length) {
      return `<div class="fr-empty">
        <b>没有新的好友请求</b>
        <p>别人向你发送请求后，会出现在这里，并同步显示在大厅的社交按钮上。</p>
        <button type="button" class="fr-primary" data-act="retry">刷新看看</button>
      </div>`;
    }
    const rows = list.map((f) => this._row(f, {
      sub: f.since ? `${timeAgo(f.since)}发来` : '',
      actions: `
        <button type="button" class="fr-mini on" data-act="accept" data-id="${esc(f.rowId)}"${this.busyKey === `a:${f.rowId}` ? ' disabled' : ''}>
          ${this.busyKey === `a:${f.rowId}` ? '处理中…' : '同意'}
        </button>
        <button type="button" class="fr-mini danger" data-act="decline" data-id="${esc(f.rowId)}"${this.busyKey === `d:${f.rowId}` ? ' disabled' : ''}>拒绝</button>`,
    })).join('');
    return `<div class="fr-list">${rows}</div>
      <div class="fr-foot">同意后双方立刻互为好友；拒绝会直接删除这条请求，对方不会收到通知。</div>`;
  }

  /* ------------------------------ 交互 ------------------------------ */

  /** 兼容旧调用点：事件已在 mount 时统一绑定，这里不再重复挂监听 */
  _bind() {}

  /* ------------------------------ 点击分发 ------------------------------ */

  _handleClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn || !this.container || !this.container.contains(btn)) return;
    const act = btn.dataset.act;

    if (act === 'tab') {
      this.tab = btn.dataset.tab || 'friends';
      this._armed = '';
      this._paint();
      return;
    }
    if (act === 'retry') { this.reload(); return; }
    if (act === 'nick') {
      this.editingNick = true;
      this.nickDraft = this._me().name;
      this._paint();
      return;
    }
    if (act === 'nick-cancel') { this.editingNick = false; this._paint(); return; }
    if (act === 'nick-save') { this._saveNick(); return; }
    if (act === 'send') { this._send(); return; }
    if (act === 'accept-invite') { this._acceptInvite(); return; }
    if (act === 'dismiss-invite') {
      this.invite = null;
      this._paint();
      return;
    }
    if (act === 'accept') {
      this._mutate(`a:${btn.dataset.id}`, () => this.social.accept(btn.dataset.id), '已添加为好友');
      return;
    }
    if (act === 'decline') {
      this._mutate(`d:${btn.dataset.id}`, () => this.social.remove(btn.dataset.id), '已拒绝该请求');
      return;
    }
    if (act === 'cancel') {
      this._mutate('', () => this.social.remove(btn.dataset.id), '已撤回请求');
      return;
    }
    if (act === 'remove') {
      const id = btn.dataset.id;
      if (this._armed !== id) {
        this._armed = id;
        this._paint();
        setTimeout(() => {
          if (this._armed === id) { this._armed = ''; this._paint(); }
        }, 3000);
        return;
      }
      this._armed = '';
      this._mutate('', () => this.social.remove(id), `已删除好友 ${btn.dataset.name || ''}`.trim());
      return;
    }
    if (act === 'logout') {
      this.onToast('请点大厅左上角的头像 → 退出登录，再用邮箱账号登录', 3600);
    }
  }

  async _saveNick() {
    const value = String(this.nickDraft || '').trim().slice(0, 12);
    this.editingNick = false;
    try {
      await this.social.saveNickname(value);
      // 同步到运行时 Store：大厅左上角用户名、个人资料页立刻跟着变
      this.store?.set('player.nickname', value);
      this.onToast(value ? `昵称已改为「${value}」，已同步云端` : '昵称已清空，恢复显示邮箱前缀', 2600);
    } catch (err) {
      this.onToast(this._errText(err), 3200);
    }
    this._paint();
  }

  async _send() {
    if (this.busyKey) return;
    const email = String(this.draftEmail || '').trim();
    this.busyKey = 'send';
    this._paint();
    try {
      const r = await this.social.sendRequest(email);
      this.draftEmail = '';
      this.onToast(r.message || '请求已发送', 2600);
      await this.reload(true);
    } catch (err) {
      this.onToast(this._errText(err), 3600);
      this.state = this.data ? 'ready' : this.state;
      // v0.12.43：发送失败可能是因为服务端函数没部署，重新探测一次并给出指引
      if (err?.code === 'SQL_MISSING') {
        this.service = { ready: false, reason: 'SQL_MISSING' };
      }
    } finally {
      this.busyKey = '';
      this._paint();
    }
  }

  /** 接受邀请链接：直接按 UUID 建好友请求，不依赖任何 RPC */
  async _acceptInvite() {
    if (this.busyKey || !this.invite?.id) return;
    this.busyKey = 'invite';
    this._paint();
    try {
      const r = await this.social.requestByUid(this.invite.id);
      this.invite = null;
      this.tab = 'friends';
      this.onToast(r.message || '请求已发送', 3200);
      await this.reload(true);
      window.dispatchEvent(new CustomEvent('elts:friends-changed'));
    } catch (err) {
      this.onToast(this._errText(err), 3600);
    } finally {
      this.busyKey = '';
      this._paint();
    }
  }

  /** 写操作（同意 / 拒绝 / 撤回 / 删除）：统一入口，完成后 reload 拉服务端真实状态 */
  async _mutate(key, fn, okText) {
    if (this.busyKey) return;
    this.busyKey = key;
    this._paint();
    try {
      await fn();
      this.onToast(okText, 2200);
      await this.reload(true);
    } catch (err) {
      this.onToast(this._errText(err), 3200);
    } finally {
      this.busyKey = '';
      this._paint();
    }
  }

  _errText(err) {
    if (!err) return '操作失败，请重试';
    if (err.code === 'SQL_MISSING') {
      return err.message || '按邮箱查找尚未初始化，请在 Supabase 跑一次第二步 SQL';
    }
    if (err.code === 'FORBIDDEN') return '没有权限：可能是登录状态过期，请重新登录';
    if (err.code === 'DUPLICATE') return '这条好友记录已存在，刷新看看';
    if (err.code === 'NOTFOUND') return '这个邮箱还没有注册 ELTS ARENA';
    if (err.code === 'ALREADY') return '你们已经是好友了';
    if (err.code === 'SENT') return '请求已发送，等对方同意';
    if (err.code === 'SELF') return '不能添加自己为好友';
    return err.message || '操作失败，请重试';
  }
}
