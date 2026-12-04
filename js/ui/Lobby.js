/**
 * Lobby —— 登录后大厅控制器（DOM 层，不含游戏逻辑）
 * ------------------------------------------------------------------
 * 布局（需求指定）：
 *   左上 用户名 · 右上 金币 · 左中 商城 · 左下 背包 + 设置 ·
 *   右下 训练场 / 闯关（带 枪匠/选择武器/购买皮肤/AI难度/局域网联机 预留）
 *
 * 职责：
 *   1. 把 Store 里的用户名 / 金币 / 战绩 / 装备渲染到大厅
 *   2. 弹层面板：背包 / 商城 / 枪匠 / 武器 / 皮肤 / AI 难度 / 联机
 *   3. 把「进入训练场 / 闯关 / 设置 / 退出登录」的点击回调抛给 main.js
 *
 * 设计：所有内容先做成占位（需求：商城"目前先不加入东西"），
 *       但数据结构与 opened 回调都留好，后续接真正的商店/改装只需替换 _renderXxx。
 */
import { WEAPON_DATA, SLOT_LABEL, CATEGORY_LABEL } from '../game/Weapons.js';
import { CONFIG } from '../config.js';
import { getBlueprint, paintMapThumb } from './Minimap.js';
import { Gunsmith } from './Gunsmith.js';
import { camoChipStyle, camoPreviewURL } from '../game/Camo.js';
import { WEAPON_SKINS, KILL_ICONS, KILL_SOUNDS, catalogOf } from '../game/Skins.js';
import { HUD } from './HUD.js';
import { weaponThumbURL, weaponThumbCached } from './WeaponThumb.js';
import { FriendsPanel } from './FriendsPanel.js';

const $ = (sel) => document.querySelector(sel);

/** 分类显示名：与 Weapons.CATEGORY_LABEL 同源，列表里近战用短名 */
const CAT_NAME = { ...CATEGORY_LABEL, MELEE: '近战' };

/** 面板元数据：标题 + 渲染器 key */
const PANELS = {
  bag: '背包',
  shop: '商城',
  gunsmith: '枪匠',
  weapons: '选择武器',
  skins: '购买皮肤',
  ai: 'AI 难度',
  maps: '地图池',
  modes: '游戏模式',
  lan: '局域网联机',
  friends: '好友与社交',
  profile: '个人资料',
};

export class Lobby {
  constructor({ store, auth, social, onPlay, onSettings, onLogout, onToast, onDuel } = {}) {
    this.store = store;
    this.auth = auth;
    this.social = social;
    this.onPlay = onPlay || (() => {});
    this.onDuel = onDuel || null;
    this.onSettings = onSettings || (() => {});
    this.onLogout = onLogout || (() => {});
    this.onToast = onToast || (() => {});

    this.root = $('#lobby-screen');
    this.panel = $('#lobby-panel');
    this.panelTitle = $('#lobby-panel-title');
    this.panelBody = $('#lobby-panel-body');
    this.currentPanel = null;

    // AI 难度：v0.12.30 落盘到 settings.aiDifficulty，Game.refreshSettings 真正下发到人机
    this.aiDifficulty = this.store?.get('settings.aiDifficulty') || 'normal';

    // 枪匠：常驻实例，面板关闭时释放 WebGL 上下文
    this.gunsmith = new Gunsmith({
      store,
      onToast: (msg, ms) => this.onToast(msg, ms),
      onEquip: () => this.refresh(),
    });

    // 好友面板：异步 Supabase 读写全部交给 SocialService，这里只管挂载
    this.friends = new FriendsPanel({
      social,
      store,
      auth,
      onToast: (msg, ms) => this.onToast(msg, ms),
    });

    // v0.12.31：武器缩略图懒加载队列（见 _paintWeaponThumbs）
    this._thumbSpecs = new Map();
    this._thumbQueue = [];
    this._thumbToken = 0;
    this._thumbBusy = false;
    this._thumbIO = null;

    this._bind();
    this._watchStore();

    // 大厅红点：45s 轻量轮询一次（只在页面可见时），异步社交不需要长连接
    this._socialTimer = setInterval(() => {
      if (this.visible && !document.hidden) this.syncSocialBadge();
    }, 45000);
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  show() {
    this.root.classList.remove('hidden');
    this.refresh();
    this.syncSocialBadge();
  }

  hide() {
    this.root.classList.add('hidden');
    this.closePanel();
  }

  get visible() {
    return !this.root.classList.contains('hidden');
  }

  /* ------------------------------ 事件绑定 ------------------------------ */

  _bind() {
    $('#lobby-training')?.addEventListener('click', () => this.onPlay('training'));
    $('#lobby-campaign')?.addEventListener('click', () => this.onPlay('campaign'));
    $('#lobby-tdm')?.addEventListener('click', () => this.onPlay('tdm'));
    $('#lobby-duel')?.addEventListener('click', () => this.onDuel?.());
    $('#lobby-settings-btn')?.addEventListener('click', () => this.onSettings());
    $('#lobby-logout-btn')?.addEventListener('click', () => this.onLogout());

    // 左上角用户块：点开个人资料（改昵称 + 游玩时长 / KD / 爆头率等）
    $('.lobby-user')?.addEventListener('click', () => this.openPanel('profile'));

    // v0.12.32：下一局地图切换 —— 在地图池里循环，开局就打这一张
    $('#lobby-mapswitch')?.addEventListener('click', () => {
      const valid = new Set(CONFIG.maps.list.map((m) => m.id));
      const saved = this.store.get('settings.mapPool');
      const pool = (Array.isArray(saved) ? saved.filter((id) => valid.has(id)) : []);
      const list = pool.length ? pool : [...CONFIG.maps.defaultPool];
      const cur = this.store.get('settings.nextMap');
      const i = Math.max(0, list.indexOf(cur));
      const next = list[(i + 1) % list.length];
      this.store.set('settings.nextMap', next);
      const def = CONFIG.maps.list.find((m) => m.id === next);
      this.onToast?.(`下一局地图：${def?.name || next}`, 1800);
      window.dispatchEvent(new CustomEvent('elts:map-switch'));
      this.refresh();
    });

    $('#lobby-friends-btn')?.addEventListener('click', () => this.openPanel('friends'));
    $('#lobby-bag-btn')?.addEventListener('click', () => this.openPanel('bag'));
    $('#lobby-shop-btn')?.addEventListener('click', () => this.openPanel('shop'));

    this.root?.querySelectorAll('[data-lobby-panel]').forEach((btn) => {
      btn.addEventListener('click', () => this.openPanel(btn.dataset.lobbyPanel));
    });

    $('#lobby-panel-close')?.addEventListener('click', () => this.closePanel());
    this.panel?.addEventListener('click', (e) => {
      if (e.target === this.panel) this.closePanel(); // 点遮罩关闭
    });
    // Esc 关闭面板
    document.addEventListener('keydown', (e) => {
      if (e.code === 'Escape' && this.currentPanel && this.panel && !this.panel.classList.contains('hidden')) {
        e.preventDefault();
        this.closePanel();
      }
    });
  }

  /** Store → 大厅展示：用户名 / 金币 / 战绩 / 存档状态 */
  _watchStore() {
    this.store.watch('session.email', () => this.refresh());
    this.store.watch('player', () => this.refresh());
    this.store.watch('match', () => this.refresh());
    this.store.watch('session.storage', () => this.refresh());
  }

  refresh() {
    if (!this.visible) return;
    const s = this.store;
    // 云档灌入 / 换账号后，难度以存档为准（面板选择会即时写回 Store）
    const savedDiff = s.get('settings.aiDifficulty');
    if (savedDiff) this.aiDifficulty = savedDiff;
    const email = s.get('session.email') || '';
    const guest = s.get('session.guest');
    const nickname = s.get('player.nickname') || '';
    const name = nickname || (guest ? '游客玩家' : (email.split('@')[0] || '玩家'));

    const setText = (sel, v) => { const el = $(sel); if (el) el.textContent = String(v); };
    setText('#lobby-username', name);
    setText('#lobby-avatar', name.slice(0, 2).toUpperCase());
    setText('#lobby-level', s.get('player.level') ?? 1);
    setText('#lobby-coins', s.get('player.coins') ?? 0);
    setText('#lobby-kills', s.get('match.kills') ?? 0);
    setText('#lobby-deaths', s.get('match.deaths') ?? 0);
    setText('#lobby-headshots', s.get('match.headshots') ?? 0);
    setText('#lobby-storage', guest ? '仅本机存档' : '云存档已连接');

    // 面板开着时同步刷新内容（例如背包装备变化）
    if (this.currentPanel === 'gunsmith') {
      this.gunsmith?.refresh();
      return;
    }
    if (this.currentPanel === 'friends') {
      this.syncSocialBadge();
      return;   // 好友面板自己管理刷新节奏，避免每次 Store 变化都重发请求
    }
    if (this.currentPanel) this._renderPanel(this.currentPanel);
  }

  /** 大厅社交按钮上的待处理请求红点 */
  syncSocialBadge() {
    const badge = document.getElementById('lobby-friends-badge');
    const btn = document.getElementById('lobby-friends-btn');
    if (!badge) return;
    if (!this.social?.enabled) {
      badge.classList.add('hidden');
      btn?.classList.remove('has-req');
      return;
    }
    this.social.countIncoming()
      .then((n) => {
        if (!badge.isConnected) return;
        badge.textContent = n > 9 ? '9+' : String(n);
        badge.classList.toggle('hidden', n <= 0);
        btn?.classList.toggle('has-req', n > 0);
      })
      .catch(() => { /* 网络抖动不影响大厅 */ });
  }

  /* ------------------------------ 面板开关 ------------------------------ */

  openPanel(type, opts = {}) {
    if (!PANELS[type]) return;
    if (this.currentPanel === 'gunsmith' && type !== 'gunsmith') this._disposeGunsmith();
    if (this.currentPanel === 'friends' && type !== 'friends') this.friends?.unmount();
    this.currentPanel = type;
    if (this.panelTitle) this.panelTitle.textContent = PANELS[type];

    // 枪匠需要更宽的三栏布局：给面板外壳临时加宽、body 去掉内边距
    const sheet = this.panel?.querySelector('.lp-sheet');
    const isGs = type === 'gunsmith';
    sheet?.classList.toggle('gs-wide', isGs);
    this.panelBody?.classList.toggle('gs-mode', isGs);

    this.panel?.classList.remove('hidden');
    try {
      this._renderPanel(type, opts);
    } catch (err) {
      console.error(`[Lobby] 面板 ${type} 渲染失败：`, err);
      if (this.panelBody) {
        this.panelBody.innerHTML = `<div class="lp-note"><b>面板加载失败</b>　${String(err?.message || err)}</div>`;
      }
    }
  }

  closePanel() {
    this._resetThumbQueue();
    if (this.currentPanel === 'gunsmith') this._disposeGunsmith();
    if (this.currentPanel === 'friends') this.friends?.unmount();
    this.currentPanel = null;
    this.panel?.classList.add('hidden');
    if (this.panelBody) this.panelBody.replaceChildren();
  }

  _disposeGunsmith() {
    this.gunsmith?.dispose();
    this.panel?.querySelector('.lp-sheet')?.classList.remove('gs-wide');
    this.panelBody?.classList.remove('gs-mode');
    if (this.panelBody) this.panelBody.replaceChildren();
  }

  /* ------------------------------ 面板渲染 ------------------------------ */

  _renderPanel(type, opts = {}) {
    if (!this.panelBody) return;

    // 枪匠：独立模块接管 body（3D 预览需要保留 WebGL 上下文，不能每次 innerHTML）
    if (type === 'gunsmith') {
      this.gunsmith.dispose();
      this.gunsmith.mount(this.panelBody, opts);
      return;
    }

    // 好友面板：独立模块接管 body（异步加载 / 局部重绘，不能每次 innerHTML 重发请求）
    if (type === 'friends') {
      this.friends.unmount();
      this.panelBody.innerHTML = '';
      this.friends.mount(this.panelBody);
      return;
    }

    const render = {
      bag: () => this._renderBag(),
      shop: () => this._renderShop(),
      weapons: () => this._renderWeapons(),
      skins: () => this._renderPlaceholder('skins'),
      ai: () => this._renderAI(),
      maps: () => this._renderMaps(),
      modes: () => this._renderModes(),
      lan: () => this._renderPlaceholder('lan'),
      profile: () => this._renderProfile(),
    }[type];
    this._resetThumbQueue();
    if (render) this.panelBody.innerHTML = render();
    this._bindPanelBody();
    if (type === 'maps') this._paintMapThumbs();
    if (type === 'profile') this._bindProfileActions();
    // 商城 / 军械库 / 背包：武器卡缩略图按需补图（不再阻塞面板打开）
    if (type === 'shop' || type === 'weapons' || type === 'bag') this._paintWeaponThumbs();
  }

  /* --------------------------- 个人资料（v0.12.5） --------------------------- */

  _renderProfile() {
    const s = this.store;
    const email = s.get('session.email') || '';
    const guest = s.get('session.guest');
    const uid = s.get('session.userId') || (guest ? 'guest' : '—');
    const nickname = s.get('player.nickname') || '';
    const fallback = guest ? '游客玩家' : (email.split('@')[0] || '玩家');
    const name = nickname || fallback;

    // 战绩（累计口径：kills/deaths/headshots 与 playSeconds 都存在 match 里）
    const kills = s.get('match.kills') ?? 0;
    const deaths = s.get('match.deaths') ?? 0;
    const headshots = s.get('match.headshots') ?? 0;
    const fired = s.get('match.shotsFired') ?? 0;
    const hit = s.get('match.shotsHit') ?? 0;
    const playSec = s.get('match.playSeconds') ?? 0;
    const kd = deaths > 0 ? (kills / deaths) : kills;
    const hsRate = kills > 0 ? Math.round((headshots / kills) * 100) : 0;
    const accRate = fired > 0 ? Math.round((hit / fired) * 100) : 0;
    const h = Math.floor(playSec / 3600);
    const m = Math.floor((playSec % 3600) / 60);
    const sec = playSec % 60;
    const playText = h > 0 ? `${h} 时 ${m} 分` : (m > 0 ? `${m} 分 ${sec} 秒` : `${sec} 秒`);

    const stat = (label, value) => `
      <div class="pf-stat"><b>${value}</b><span>${label}</span></div>`;

    return `
      <div class="pf-card">
        <div class="pf-head">
          <div class="pf-avatar">${name.slice(0, 2).toUpperCase()}</div>
          <div class="pf-meta">
            <div class="pf-name">${name}</div>
            <div class="pf-sub">UID ${uid}${email ? ` · ${email}` : ''}</div>
            <div class="pf-sub">昵称留空则显示「${fallback}」</div>
          </div>
        </div>
        <div class="pf-nick-row">
          <input id="pf-nick-input" type="text" maxlength="12" placeholder="输入新昵称（最长 12 字）" value="${nickname.replace(/"/g, '&quot;')}" />
          <button id="pf-nick-save" type="button">保存昵称</button>
        </div>
        <div class="pf-grid">
          ${stat('游玩时长', playText)}
          ${stat('K / D', `${kills} / ${deaths}`)}
          ${stat('KD 比', kd.toFixed(2))}
          ${stat('爆头率', `${hsRate}%`)}
          ${stat('命中率', `${accRate}%`)}
          ${stat('总爆头', headshots)}
        </div>
        <div class="pf-note">命中与爆头数据自本版本起开始累计；时长按局内时间逐秒统计。</div>
        <button type="button" class="pf-logout" id="pf-logout">退出登录</button>
      </div>`;
  }

  _bindProfileActions() {
    const save = $('#pf-nick-save');
    const input = $('#pf-nick-input');
    if (!save || !input) return;
    const apply = () => {
      const v = (input.value || '').trim().slice(0, 12);
      this.store.set('player.nickname', v);
      this.refresh();
      this._renderPanel('profile');
      this._bindProfileActions();
      this.onToast(v ? `昵称已改为「${v}」` : '昵称已清除，恢复默认显示', 2400);
    };
    save.addEventListener('click', apply);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); apply(); }
    });

    // 移动端顶部不再放退出按钮，统一收进个人资料页
    $('#pf-logout')?.addEventListener('click', () => this.onLogout());
  }

  /** 金币文案：千分位分组（商城「当前金币」用，之前漏实现导致 _renderShop 直接抛错） */
  _coinText(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    return v.toLocaleString('en-US');
  }

  /** 地图池缩略图：用与实机同一份布局数据画俯视图（World.captureMap） */
  _paintMapThumbs() {
    if (!this.panelBody) return;
    this.panelBody.querySelectorAll('[data-map-thumb]').forEach((canvas) => {
      try {
        paintMapThumb(canvas, getBlueprint(canvas.dataset.mapThumb));
      } catch {
        // 缩略图失败不影响地图池选择
      }
    });
  }

  _card({ icon = '◆', iconStyle = '', thumb = '', thumbId = '', badge = '', badgeSoon = false, title, desc, cls = '', btn = '', btnDisabled = false, action = '', btn2 = '', action2 = '', btn2Disabled = false }) {
    const badgeHtml = badge
      ? `<span class="card-badge${badgeSoon ? ' soon' : ''}">${badge}</span>` : '';
    const btnHtml = btn
      ? `<button type="button" data-action="${action}"${btnDisabled ? ' disabled' : ''}>${btn}</button>` : '';
    const btn2Html = btn2
      ? `<button type="button" class="card-btn2" data-action="${action2}"${btn2Disabled ? ' disabled' : ''}>${btn2}</button>` : '';
    const actions = (btnHtml || btn2Html) ? `<div class="card-btns">${btnHtml}${btn2Html}</div>` : '';
    // thumb：武器 3D 缩略图（需求：名字旁能看到模型，方便确认是哪把枪）
    const icoHtml = thumb
      ? `<img class="card-thumb" src="${thumb}" alt="">`
      : (thumbId
        ? `<div class="card-thumb thumb-wait" data-thumb-id="${thumbId}"></div>`
        : `<div class="card-ico${iconStyle ? ' has-camo' : ''}"${iconStyle ? ` style="${iconStyle}"` : ''}>${icon}</div>`);
    return `<div class="lp-card ${cls}">
      ${badgeHtml}
      ${icoHtml}
      <b>${title}</b>
      <small>${desc}</small>
      ${actions}
    </div>`;
  }

  /** 玩家当前皮肤 / 迷彩下的武器 spec（缩略图与懒加载队列共用） */
  _thumbSpec(w) {
    const skin = WEAPON_SKINS[this.store.get('loadout.skin') || 'default'];
    const skinActive = Boolean(skin?.colors && Object.keys(skin.colors).length);
    const model = { ...w.model, ...(skin?.colors || {}) };
    if (skin?.pattern) model.camo = { ...skin.pattern };
    const camo = this.store.get(`loadout.camos.${w.id}`);
    // 皮肤 ⊕ 迷彩互斥：特殊皮肤自带纹样，玩家迷彩不再叠加
    if (!skinActive && camo && typeof camo === 'object' && camo.pattern) model.camo = camo;
    return { ...w, model };
  }

  /**
   * v0.12.31 修复「点商城没反应 / 卡死白屏」：
   * 旧实现同步渲染 20 把枪的 WebGL 缩略图（每把都要建模型 + 编译着色器 + toDataURL），
   * 主线程被独占到十几秒，面板根本来不及显示，浏览器看起来就是"点不动"。
   * 现在这里只读缓存：命中就出图，没命中就登记到懒加载队列，先给占位骨架。
   */
  _thumbOf(w) {
    try {
      const spec = this._thumbSpec(w);
      const url = weaponThumbCached(spec);
      if (!url) {
        if (!this._thumbSpecs) this._thumbSpecs = new Map();
        this._thumbSpecs.set(spec.id, spec);
      }
      return { url, id: spec.id };
    } catch {
      return { url: '', id: '' };
    }
  }

  /** 面板里所有占位格子：进入视口才排队渲染，一帧一把，绝不阻塞交互 */
  _paintWeaponThumbs() {
    if (!this.panelBody) return;
    this._thumbIO?.disconnect();
    const nodes = [...this.panelBody.querySelectorAll('[data-thumb-id]')];
    if (!nodes.length) return;
    const token = this._thumbToken;
    const kick = (node) => {
      this._thumbQueue.push({ node, id: node.dataset.thumbId, token });
      this._pumpThumbs();
    };
    if (typeof IntersectionObserver !== 'function') {
      nodes.forEach(kick);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        kick(e.target);
      }
    }, { root: null, rootMargin: '200px 0px' });
    nodes.forEach((n) => io.observe(n));
    this._thumbIO = io;
  }

  /** 队列泵：一次只渲染一把，渲染完让出主线程再排下一把 */
  _pumpThumbs() {
    if (this._thumbBusy) return;
    const job = this._thumbQueue.shift();
    if (!job) return;
    this._thumbBusy = true;
    const run = () => {
      try {
        if (job.token === this._thumbToken && job.node.isConnected) {
          const spec = this._thumbSpecs?.get(job.id);
          const url = spec ? weaponThumbURL(spec) : '';
          if (url) {
            const img = new Image();
            img.className = 'card-thumb';
            img.alt = '';
            img.src = url;
            job.node.replaceWith(img);
          } else {
            job.node.classList.remove('thumb-wait');
          }
        }
      } catch {
        job.node.classList.remove('thumb-wait');
      }
      this._thumbBusy = false;
      this._pumpThumbs();
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 260 });
    else setTimeout(run, 16);
  }

  /** 面板关闭 / 切换时作废排队任务，避免给已销毁的节点画图 */
  _resetThumbQueue() {
    this._thumbToken = (this._thumbToken || 0) + 1;
    this._thumbQueue = [];
    this._thumbIO?.disconnect();
    this._thumbIO = null;
  }

  /** 按槽位渲染一组武器卡（20 把枪按分类归入主/副/近战） */
  _weaponCards(slot, categories) {
    const slots = this.store.get('loadout.slots') || {};
    return Object.values(WEAPON_DATA)
      .filter((w) => categories.includes(w.category))
      .map((w) => {
        const owned = this.store.isWeaponUnlocked(w.id, w);
        const equipped = slots[slot] === w.id;
        const thumb = this._thumbOf(w);
        return this._card({
          thumb: thumb.url, thumbId: thumb.id,
          badge: equipped ? '已装备' : (owned ? '' : `${w.unlockPrice}币`),
          badgeSoon: !owned,
          cls: equipped ? 'equipped' : (owned ? '' : 'locked'),
          title: w.name,
          desc: `${w.category} · 伤害 ${w.damage} · ${w.rpm} RPM · Lv.${this.store.getWeaponLevel(w.id)}`,
          btn: equipped ? '当前装备' : (owned ? '装备' : '未解锁'),
          action: owned ? `equip:${slot}:${w.id}` : '',
          btnDisabled: equipped || !owned,
          btn2: owned ? '改装' : '',
          action2: `gunsmith:${w.id}`,
        });
      }).join('');
  }

  /** 背包：主武器 / 副武器 / 近战 三个槽位，从 20 把枪里装备；枪械改装预留入口 */
  _renderBag() {
    const slots = this.store.get('loadout.slots') || {};
    const nameOf = (slot) => WEAPON_DATA[slots[slot]]?.name || '—';
    return `
      <div class="lp-section-title">当前配装 · 主:${nameOf('primary')} / 副:${nameOf('secondary')} / 近战:${nameOf('melee')}</div>
      <div class="lp-section-title">主武器（步枪 / 冲锋枪 / 狙击 / 机枪 / 霰弹）</div>
      <div class="lp-grid">${this._weaponCards('primary', ['AR', 'SMG', 'SR', 'LMG', 'SHOTGUN'])}</div>
      <div class="lp-section-title">副武器（手枪）</div>
      <div class="lp-grid">${this._weaponCards('secondary', ['PISTOL'])}</div>
      <div class="lp-section-title">近战武器（刀）</div>
      <div class="lp-grid">${this._weaponCards('melee', ['MELEE'])}</div>
      <div class="lp-note"><b>枪械改装</b>　点武器卡右侧「改装」进入枪匠：6 个槽位（枪口 / 枪管 / 握把 / 弹匣 / 枪托 / 瞄具），
        每槽两个取向，装完即时改变属性与实战手感。每把枪独立等级与经验，击杀只给手里这把枪加经验。
        按 1/2/3 可在游戏中切枪。</div>`;
  }

  /** 商城：一级菜单（枪械 / 皮肤 / 击杀反馈），后两个为「开发中 · 敬请期待」占位 */
  _renderShop() {
    const tab = this.shopTab || 'guns';
    const tabs = [
      ['guns', '枪械', '⌖', false],
      ['skins', '皮肤', '✦', false],
      ['feedback', '击杀反馈', '☠', false],
    ];
    const tabBar = `<div class="shop-tabs">${tabs.map(([id, name, ico, soon]) => `
      <button type="button" class="shop-tab${tab === id ? ' on' : ''}" data-action="shop-tab:${id}">
        <i>${ico}</i>${name}${soon ? '<em>开发中</em>' : ''}
      </button>`).join('')}</div>`;

    let body = '';
    if (tab === 'guns') {
      body = this._renderShopGuns();
    } else if (tab === 'skins') {
      body = this._renderShopSkins();
    } else {
      body = this._renderShopFeedback();
    }
    return `${tabBar}${body}`;
  }

  /** 商品卡片的统一结构：预览块 + 名称/描述 + 购买/装备按钮 */
  _shopItemCard(item, { owned, equipped, previewHtml, kind }) {
    const coins = this.store.get('player.coins') ?? 0;
    const price = item.price ?? 0;
    let badge, badgeSoon, btn, action, btnDisabled;
    if (equipped) {
      badge = '已装备'; badgeSoon = false; btn = '当前装备'; action = ''; btnDisabled = true;
    } else if (owned) {
      badge = '已拥有'; badgeSoon = false; btn = '装备'; action = `${kind}-equip:${item.id}`; btnDisabled = false;
    } else {
      badge = `${price}币`; badgeSoon = true;
      btn = coins >= price ? `购买 · ${price}币` : '金币不足';
      action = `${kind}-buy:${item.id}`;
      btnDisabled = coins < price;
    }
    return `<div class="lp-card shop-item${equipped ? ' equipped' : ''}${owned ? '' : ' locked'}">
      ${badge ? `<span class="card-badge${badgeSoon ? ' soon' : ''}">${badge}</span>` : ''}
      ${previewHtml}
      <b>${item.name}</b>
      <small>${item.desc}</small>
      <div class="card-btns"><button type="button" data-action="${action}"${btnDisabled ? ' disabled' : ''}>${btn}</button></div>
    </div>`;
  }

  /** 皮肤预览块：双色底 + 纹样贴图叠加 */
  _skinPreview(item) {
    const tex = item.pattern ? camoPreviewURL(item.pattern) : null;
    return `<div class="skin-preview" style="background:linear-gradient(135deg, ${item.swatch[0]} 0 46%, ${item.swatch[1]} 46% 100%)">
      ${tex ? `<img src="${tex}" alt="">` : ''}
      <span class="skin-flash" style="background:#${item.flash.toString(16).padStart(6, '0')}"></span>
    </div>`;
  }

  /** 商城 · 皮肤页：全局单款皮肤，装备后所有枪械换色 + 枪口火焰变色 */
  _renderShopSkins() {
    const cur = this.store.get('loadout.skin') || 'default';
    const cards = Object.values(WEAPON_SKINS).map((item) => this._shopItemCard(item, {
      owned: this.store.ownsCosmetic(item),
      equipped: cur === item.id,
      previewHtml: this._skinPreview(item),
      kind: 'skin',
    })).join('');
    return `
      <div class="lp-section-title">武器皮肤 · 装备后枪械颜色与枪口火焰同步改变（全枪通用）</div>
      <div class="lp-grid">${cards}</div>
      <div class="lp-note"><b>说明</b>　皮肤为程序化生成涂装：黄金龙骨（龙鳞鎏金 + 金焰）、赛博霓虹（暗蓝电光 + 青焰）、
        暗夜紫金（紫金斜纹 + 紫焰）。购买后立刻应用到全部枪械，与大厅枪械 / 商店缩略图、局内枪模实时联动。</div>`;
  }

  /** 商城 · 击杀反馈页：击杀图标 + 击杀音效包 */
  _renderShopFeedback() {
    const curIcon = this.store.get('loadout.killIcon') || 'classic';
    const curSound = this.store.get('loadout.killSound') || 'default';
    const iconCards = Object.values(KILL_ICONS).map((item) => this._shopItemCard(item, {
      owned: this.store.ownsCosmetic(item),
      equipped: curIcon === item.id,
      previewHtml: `<div class="icon-preview">${HUD.killIconSvg(item.id, false)}</div>`,
      kind: 'icon',
    })).join('');
    const soundCards = Object.values(KILL_SOUNDS).map((item) => {
      const preview = `<div class="sound-preview"><i style="background:${item.swatch[0]}"></i><i style="background:${item.swatch[1]}"></i><i></i><i></i><i></i></div>`;
      return this._shopItemCard(item, {
        owned: this.store.ownsCosmetic(item),
        equipped: curSound === item.id,
        previewHtml: preview,
        kind: 'sound',
      });
    }).join('');
    return `
      <div class="lp-section-title">击杀图标 · 爆头有专属强化形态</div>
      <div class="lp-grid">${iconCards}</div>
      <div class="lp-section-title">击杀音效包 · 区分爆头与普通击杀</div>
      <div class="lp-grid">${soundCards}</div>
      <div class="lp-note"><b>说明</b>　图标与音效全部由代码生成（内联 SVG / Web Audio 合成配方），无外部素材。
        音效包爆头走高频金属"叮"、普通击杀走厚重确认音，激光包为电子锯齿 zap。购买即装备并云同步。</div>`;
  }

  /** 商城 · 枪械页：20 把武器可购买解锁（免费武器直接拥有） */
  _renderShopGuns() {
    const coins = this.store.get('player.coins') ?? 0;
    const slots = this.store.get('loadout.slots') || {};

    const weaponCards = Object.values(WEAPON_DATA).map((w) => {
      const owned = this.store.isWeaponUnlocked(w.id, w);
      const price = w.unlockPrice ?? 0;
      const slot = w.slot || (w.category === 'PISTOL' ? 'secondary' : w.category === 'MELEE' ? 'melee' : 'primary');
      const equipped = slots[slot] === w.id;
      let badge, badgeSoon, cls, btn, action, btnDisabled;
      if (owned) {
        badge = equipped ? '已装备' : '已拥有';
        badgeSoon = false;
        cls = equipped ? 'equipped' : '';
        btn = '装备';
        action = `equip:${slot}:${w.id}`;
        btnDisabled = equipped;
      } else {
        badge = `${price}币`;
        badgeSoon = true;
        cls = 'locked';
        btn = coins >= price ? `购买 · ${price}币` : `金币不足`;
        action = `buy:${w.id}`;
        btnDisabled = coins < price;
      }
      const thumb = this._thumbOf(w);
      return this._card({
        thumb: thumb.url, thumbId: thumb.id,
        badge, badgeSoon, cls,
        title: w.name,
        desc: `${CAT_NAME[w.category] || w.category} · 伤害 ${w.damage} · ${w.rpm} RPM<br>爆头 ×${w.headMultiplier} · 弹匣 ${w.magSize}`,
        btn, action, btnDisabled,
      });
    }).join('');

    return `
      <div class="lp-section-title">军械库 · 当前金币 <b style="color:#f7d45a;font-family:var(--mono)">${this._coinText(coins)}</b></div>
      <div class="lp-grid">${weaponCards}</div>
      <div class="lp-note"><b>说明</b>　免费武器可直接装备；付费武器购买后自动解锁并写入云存档，跨设备同步。
        装备后进游戏生效，战斗中按 1/2/3 切换主武器 / 副武器 / 近战。卡片左侧就是这把枪的当前模型与迷彩。</div>`;
  }

  /** 选择武器：完整 20 把军械库，按分类装备到对应槽位 */
  _renderWeapons() {
    const groups = [
      ['主武器', ['AR', 'SMG', 'SR', 'LMG', 'SHOTGUN'], 'primary'],
      ['副武器', ['PISTOL'], 'secondary'],
      ['近战', ['MELEE'], 'melee'],
    ];
    let html = '';
    for (const [label, cats, slot] of groups) {
      const cards = Object.values(WEAPON_DATA).filter((w) => cats.includes(w.category)).map((w) => {
        const owned = this.store.isWeaponUnlocked(w.id, w);
        const slots = this.store.get('loadout.slots') || {};
        const equipped = slots[slot] === w.id;
        return this._card({
          icon: w.category.slice(0, 2),
          iconStyle: camoChipStyle(w.model?.camo, w.model?.handguard),
          badge: equipped ? '已装备' : (owned ? '免费' : `${w.unlockPrice}币`),
          badgeSoon: !owned,
          cls: equipped ? 'equipped' : (owned ? '' : 'locked'),
          title: w.name,
          desc: `${CAT_NAME[w.category]} · 伤害 ${w.damage} · ${w.rpm} RPM · Lv.${this.store.getWeaponLevel(w.id)}`,
          btn: equipped ? '当前装备' : (owned ? '装备' : '未解锁'),
          action: owned ? `equip:${slot}:${w.id}` : '',
          btnDisabled: equipped || !owned,
          btn2: owned ? '改装' : '',
          action2: `gunsmith:${w.id}`,
        });
      }).join('');
      html += `<div class="lp-section-title">${label}</div><div class="lp-grid">${cards}</div>`;
    }
    return `${html}<div class="lp-note"><b>20 把军械库</b>　数值完全不同。免费武器可直接装备；付费武器在商城上架后购买解锁。装备后进游戏生效，按 1/2/3 切换。</div>`;
  }

  /** AI 难度：占位 + 可选档位；训练场按此难度调整敌人数值 */
  _renderAI() {
    const opts = [
      ['easy', '新兵', '敌人伤害与精度降低，适合熟悉手感'],
      ['normal', '标准', '与玩家同血量 / 同基础伤害 34'],
      ['hard', '老兵', '敌人精度提高、射速更快'],
    ];
    const cards = opts.map(([id, title, desc]) => this._card({
      icon: { easy: '✦', normal: '⚔', hard: '☠' }[id],
      badge: this.aiDifficulty === id ? '当前' : '',
      cls: this.aiDifficulty === id ? 'equipped' : '',
      title, desc, btn: this.aiDifficulty === id ? '已选择' : '选择', action: `ai-${id}`,
      btnDisabled: this.aiDifficulty === id,
    })).join('');
    return `
      <div class="lp-section-title">训练场 / 闯关 AI 难度</div>
      <div class="lp-grid">${cards}</div>
      <div class="lp-note"><b>当前：${{ easy: '新兵', normal: '标准', hard: '老兵' }[this.aiDifficulty]}</b>
        　难度选择会在进入战斗时应用到敌人（伤害 / 精度 / 射速），闯关模式将按关卡独立设定。</div>`;
  }

  /** 地图池：玩家自行勾选参战地图，开局从勾选列表中随机抽一张 */
  _renderMaps() {
    const valid = new Set(CONFIG.maps.list.map((m) => m.id));
    const saved = this.store.get('settings.mapPool');
    const pool = Array.isArray(saved) ? saved.filter((id) => valid.has(id)) : [...CONFIG.maps.defaultPool];

    const cards = CONFIG.maps.list.map((m) => {
      const on = pool.includes(m.id);
      return `<button type="button" class="lp-card map-card${on ? ' equipped' : ''}" data-action="map:${m.id}">
        <span class="map-check">${on ? '✓' : ''}</span>
        <canvas class="map-thumb" data-map-thumb="${m.id}" aria-hidden="true"></canvas>
        <b>${m.name}</b>
        <small>${m.desc}</small>
        <span class="map-state">${on ? '已在地图池' : '点击加入'}</span>
      </button>`;
    }).join('');

    return `
      <div class="lp-section-title">地图池 · 已选 ${pool.length} / ${CONFIG.maps.list.length} 张</div>
      <div class="lp-grid">${cards}</div>
      <div class="lp-note"><b>轮换规则</b>　开局从勾选的地图里<b>随机抽一张</b>；只勾一张就固定打那张，至少保留一张。
        选择随云存档跨设备同步。</div>`;
  }

  /** 游戏模式：training / campaign 可玩，爆破 / 热点等保留数据结构占位 */
  _renderModes() {
    const cards = CONFIG.modes.list.map((m) => {
      const ready = m.status === 'ready';
      const badge = ready ? '可玩' : '预留';
      const icon = { training: '◎', campaign: '⚑', tdm: '⚔', deathmatch: '⚔', search: '✸', hotspot: '◉', domination: '◆', zombies: '☠' }[m.id] || '◆';
      return this._card({
        icon, badge, badgeSoon: !ready, cls: ready ? 'equipped' : 'locked',
        title: m.name,
        desc: `${m.desc}${ready ? '' : '<br>玩法开发中'}`,
        btn: ready ? '进入' : '敬请期待', btnDisabled: true, action: '',
      });
    }).join('');
    return `
      <div class="lp-section-title">游戏模式 · 已开放 3 种（含团队死斗），其余保留扩展位</div>
      <div class="lp-grid">${cards}</div>
      <div class="lp-note"><b>团队死斗</b>　你 + 4 名 AI 队友（蓝队）对阵 5 名 AI 敌人（红队），先拿到 30 杀或 5 分钟结束时领先者胜；阵亡后数秒重生。
        <b>扩展预留</b>　爆破 / 热点争夺 / 据点 / 僵尸等模式的数据结构（目标类型 / 回合数 / 分数上限）已在配置中留好，接入玩法时填字段即可。</div>`;
  }

  /** 通用占位面板：皮肤 / 联机（枪匠已实装，走 Gunsmith.js） */
  _renderPlaceholder(type) {
    const map = {
      skins: {
        title: '武器皮肤', icon: '✦',
        desc: '皮肤除外观外，还可携带专属音效配方（AudioManager 皮肤架构已就绪）<br>内置示例：default / prime / gaia',
        note: '皮肤商店正在筹备。音效皮肤架构（SOUND_SKINS）已完成，上架皮肤可直接复用。',
      },
      lan: {
        title: '局域网联机', icon: '◈',
        desc: '规划中：同一 Wi-Fi 下创建房间 / 加入房间<br>主机权威 + 客户端预测的轻量同步方案',
        note: '此功能为架构预留位。当前版本为单机 PvE，联机入口先占位，不影响现有玩法。',
      },
    }[type] || { title: PANELS[type] || '面板', icon: '◆', desc: '', note: '功能筹备中。' };

    return `
      <div class="lp-section-title">${map.title}</div>
      <div class="lp-grid">${this._card({
        icon: map.icon, badge: '筹备中', badgeSoon: true, title: map.title,
        desc: map.desc, btn: '敬请期待', btnDisabled: true,
      })}</div>
      <div class="lp-note"><b>预留说明</b>　${map.note}</div>`;
  }

  /** 面板内按钮动作委托 */
  _bindPanelBody() {
    if (!this.panelBody) return;
    this.panelBody.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.dataset.action;
        if (action.startsWith('buy:')) {
          const id = action.slice(4);
          const spec = WEAPON_DATA[id] || {};
          const result = this.store.purchaseWeapon(id, spec);
          if (result.ok) {
            this.onToast?.(result.alreadyOwned
              ? `${spec.name || id} 已在库中`
              : `已解锁 ${spec.name || id}！花费 ${result.spent} 币`, 2200);
          } else {
            this.onToast?.(`金币不足，还差 ${result.need} 币`, 2200);
          }
          this.refresh();
        } else if (action.startsWith('shop-tab:')) {
          this.shopTab = action.slice(9);
          this._renderPanel('shop');
        } else if (/^(skin|icon|sound)-buy:/.test(action)) {
          // v0.12 商城：购买（扣金币 → 写入已购列表 → 立刻装备生效 → 云同步）
          const kind = action.startsWith('skin') ? 'skin' : action.startsWith('icon') ? 'icon' : 'sound';
          const id = action.slice(action.indexOf(':') + 1);
          const item = catalogOf(kind)[id];
          const result = this.store.purchaseCosmetic(item);
          if (result.ok) {
            this.store.equipCosmetic(kind, id);
            this.onToast?.(result.alreadyOwned && !result.spent
              ? `已装备 ${item.name}`
              : `已购买并装备 ${item.name}！花费 ${result.spent} 币`, 2400);
          } else {
            this.onToast?.(`金币不足，还差 ${result.need} 币`, 2200);
          }
          this.refresh();
        } else if (/^(skin|icon|sound)-equip:/.test(action)) {
          const kind = action.startsWith('skin') ? 'skin' : action.startsWith('icon') ? 'icon' : 'sound';
          const id = action.slice(action.indexOf(':') + 1);
          this.store.equipCosmetic(kind, id);
          this.onToast?.(`已装备 ${catalogOf(kind)[id]?.name || id}`, 1800);
          this.refresh();
        } else if (action.startsWith('gunsmith:')) {
          this.openPanel('gunsmith', { weaponId: action.slice(9) });
        } else if (action.startsWith('equip:')) {
          // 新格式：equip:<slot>:<id>
          const [, slot, id] = action.split(':');
          this.store.equipWeapon(slot, id);
          this.onToast?.(`已装备 ${WEAPON_DATA[id]?.name || id}（${SLOT_LABEL[slot] || slot}）`, 1800);
          this.refresh();
        } else if (action.startsWith('equip-')) {
          // 旧格式兼容：equip-<id> → 主武器
          const id = action.slice(6);
          this.store.equipWeapon('primary', id);
          this.onToast?.(`已装备 ${WEAPON_DATA[id]?.name || id}`, 1800);
          this.refresh();
        } else if (action.startsWith('map:')) {
          const id = action.slice(4);
          const valid = CONFIG.maps.list.map((m) => m.id);
          if (!valid.includes(id)) return;
          const cur = this.store.get('settings.mapPool');
          const pool = Array.isArray(cur) ? [...cur] : [...CONFIG.maps.defaultPool];
          const idx = pool.indexOf(id);
          if (idx >= 0) {
            if (pool.length <= 1) {
              this.onToast?.('地图池至少保留一张地图', 1800);
              return;
            }
            pool.splice(idx, 1);
          } else {
            pool.push(id);
          }
          this.store.set('settings.mapPool', pool);
          this.store.set('settings.mapPoolTouched', true);
          // 当前选中的下一局地图若被移出池子，自动落到池内第一张
          const nm = this.store.get('settings.nextMap');
          if (!nm || !pool.includes(nm)) this.store.set('settings.nextMap', pool[0]);
          window.dispatchEvent(new CustomEvent('elts:map-switch'));
          this.onToast?.(`地图池已更新：${pool.length} 张地图`, 1600);
          this.refresh();
        } else if (action.startsWith('ai-')) {
          this.aiDifficulty = action.slice(3);
          this.store?.set('settings.aiDifficulty', this.aiDifficulty);
          this.onToast?.(`AI 难度已设为 ${{ easy: '新兵', normal: '标准', hard: '老兵' }[this.aiDifficulty] || this.aiDifficulty}`, 1800);
          this.refresh();
        }
      });
    });
  }
}
