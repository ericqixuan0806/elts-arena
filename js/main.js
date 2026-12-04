import { resolveWeapon } from './game/Attachments.js';
import * as THREE_LOBBY from 'three';
import { PlayerModelAsset } from './game/PlayerModel.js';
/**
 * main.js —— 启动、登录流程、设置面板接线
 * 保持"薄"：这里只做 DOM 事件 → 调用 Store / AuthManager / Game。
 *
 * 数据流：
 *   登录成功 → Store.hydrateProfile（灌入运行时状态）
 *   游戏内改动 → Store（唯一写入口）→ 防抖 → AuthManager.updateProfile（落盘）
 *   注意：Game 永远不直接写存档，HUD 永远不直接读存档。
 */
// 沙盒/iPad Safari 安全存储封装（禁止因 SecurityError 掐断开局流程）
const _memStore = new Map();
const _ssGet = (k) => { try { return sessionStorage.getItem(k); } catch { return _memStore.get('s:' + k) ?? null; } };
const _ssSet = (k, v) => { _memStore.set('s:' + k, String(v)); try { sessionStorage.setItem(k, String(v)); } catch {} };
const _lsGet = (k) => { try { return localStorage.getItem(k); } catch { return _memStore.get('l:' + k) ?? null; } };
const _lsSet = (k, v) => { _memStore.set('l:' + k, String(v)); try { localStorage.setItem(k, String(v)); } catch {} };
const _lsDel = (k) => { _memStore.delete('l:' + k); try { localStorage.removeItem(k); } catch {} };

import { CONFIG } from './config.js';
import { AuthManager } from './core/AuthManager.js';
import { Game } from './core/Game.js';
import { Store, createInitialState } from './core/Store.js';
import { SocialService } from './core/Social.js';
import { MusicManager } from './core/Music.js';
import { Pool } from './core/Pool.js';
import { ACTION_META, InputManager } from './core/InputManager.js';
import { WEAPON_DATA, buildWeaponModelFor } from './game/Weapons.js';
import { Crosshair, DEFAULT_CROSSHAIR } from './ui/Crosshair.js';
import { Lobby } from './ui/Lobby.js';
import { PatchNotes } from './ui/PatchNotes.js';
import { ChatBox } from './ui/Chat.js';

const $ = (sel) => document.querySelector(sel);

const lobbyScreen = $('#lobby-screen');

const authScreen = $('#auth-screen');
const authForm = $('#auth-form');
const emailInput = $('#email');
const passwordInput = $('#password');
const password2Input = $('#password2');
const confirmField = $('#confirm-field');
const authMsg = $('#auth-msg');
const authRemember = $('#auth-remember');
const submitBtn = $('#auth-submit');
const submitLabel = $('#auth-submit-label');
const guestBtn = $('#guest-btn');
const pauseOverlay = $('#pause-overlay');
const bindList = $('#bind-list');
const bindResetBtn = $('#bind-reset');
const captureOverlay = $('#capture-overlay');
const captureActionName = $('#capture-action-name');
const xhControls = $('#xh-controls');
const xhPreviewCanvas = $('#xh-preview');
const sensSlider = $('#sens-slider');
const sensVal = $('#sens-val');
const touchSensSlider = $('#touch-sens-slider');
const touchSensVal = $('#touch-sens-val');
const touchSensRow = $('#touch-sens-row');
const invertBtn = $('#invert-btn');
const viewModeSeg = $('#viewmode-seg');
const viewModeDesc = $('#viewmode-desc');
const sprintModeSel = $('#sprint-mode');
const adsModeSel = $('#ads-mode');
const musicSlider = $('#music-slider');
const musicVal = $('#music-val');
const musicMute = $('#music-mute');
const deathOverlay = $('#deploy-overlay');
const tdmEndOverlay = $('#tdm-end-overlay');

/** 视角控制模式：描述文案 + 各模式下默认开火/开镜键提示 */
const VIEWMODE_INFO = {
  lock: {
    desc: '锁定光标，鼠标移动直接转视角（电脑推荐）',
    toast: '锁定模式：点击画面锁定指针后移动鼠标转视角',
  },
  drag: {
    desc: '按住左键（或触摸屏幕）拖拽转视角，左键不再开火（平板推荐）',
    toast: '拖拽模式：按住左键拖拽转视角 · 开火 = F / 右键 · 开镜 = 中键 / V',
  },
  hover: {
    desc: '鼠标在窗口内移动即转视角，不锁定指针（备用）',
    toast: '悬停模式：鼠标在窗口内移动即可转视角',
  },
};

const auth = new AuthManager(CONFIG);
const store = new Store(createInitialState());

// v0.12.32：没手动勾过地图池的玩家，跟着默认池走 —— 新地图（装卸货场）自动进池，
// 不用让老存档卡在 4 张图上，也不会覆盖手动勾过的选择。
if (!store.get('settings.mapPoolTouched')) {
  store.set('settings.mapPool', [...CONFIG.maps.defaultPool]);
}

/** 好友与社交：Supabase 异步读写（游客模式自动禁用） */
const social = new SocialService({ auth, config: CONFIG });

/** 大厅：登录后的中转界面。回调把「开局/设置/退出」抛回这里接线。 */
const lobby = new Lobby({
  store,
  auth,
  social,
  onPlay: (mode) => startGameFromLobby(mode),
  onDuel: () => openDuelPanel(),
  onSettings: () => {
    // 复用暂停面板作为设置界面：此时不在游戏中，隐藏「继续/返回大厅」，标题改为设置
    $('#pause-sub').textContent = 'SETTINGS · 大厅';
    $('#resume-btn').textContent = '返回大厅';
    $('#resume-top').textContent = '关闭';
    const backBtn = $('#back-lobby-btn'); if (backBtn) backBtn.style.display = 'none';
    $('#pause-overlay').classList.remove('hidden');
    refreshSettingsUI();
  },
  onLogout: () => logout(),
  onToast: (msg, ms) => game.hud.toast(msg, ms),
});

const game = new Game({
  canvas: $('#game-canvas'),
  store,
  onPauseChange: (paused) => {
    pauseOverlay.classList.toggle('hidden', !paused);
    refreshSoundHint();
    if (paused) {
      // 游戏内暂停：恢复标准文案（大厅里打开设置时会被改写成「返回大厅/关闭」）
      const sub = $('#pause-sub'); if (sub) sub.textContent = 'PAUSED · 训练场';
      const r1 = $('#resume-btn'); if (r1) r1.textContent = '继续游戏';
      const r2 = $('#resume-top'); if (r2) r2.textContent = '继续';
      const backBtn = $('#back-lobby-btn'); if (backBtn) backBtn.style.display = '';
      refreshSettingsUI();
    }
  },
  onDeath: (active = true) => {
    deathOverlay.classList.toggle('hidden', !active);
    refreshSoundHint();
    if (active) {
      // v0.12 观战部署：左下角三个出生武器槽 + 右下角重新部署大按钮
      const slots = store.get('loadout.slots') || {};
      const nameOf = (id) => WEAPON_DATA[id]?.name || '—';
      const setWp = (slot) => {
        const el = $(`#deploy-wp-${slot}`);
        if (el) el.textContent = nameOf(slots[slot]);
      };
      setWp('primary'); setWp('secondary'); setWp('melee');
      game.deploySlot = store.get('loadout.activeSlot') || 'primary';
      document.querySelectorAll('.deploy-slot').forEach((b) => {
        b.classList.toggle('active', b.dataset.deploySlot === game.deploySlot);
      });
      const killed = game.hud?.kills || 0;
      const startCoins = Number(_ssGet('elts.coinsAtStart') || 0);
      const earned = Math.max(0, (store.get('player.coins') || 0) - startCoins);
      const stats = $('#deploy-stats');
      if (stats) stats.textContent = `本局击杀 ${killed} · 获得金币 +${earned}`;
    }
  },
  onTdmEnd: (winner, score) => {
    tdmEndOverlay.classList.remove('hidden');
    refreshSoundHint();
    // v0.12.18 结算账号经验：胜/负/平都给经验，大厅等级随之增长
    const matchXP = winner === 'blue' ? 120 : winner === 'red' ? 40 : 70;
    store.addPlayerXP?.(matchXP);
    const titleEl = $('#tdm-end-title');
    if (titleEl) {
      titleEl.textContent = winner === 'blue' ? '胜利 · 蓝队获胜'
        : winner === 'red' ? '失败 · 红队获胜' : '平局';
      titleEl.style.color = winner === 'blue' ? '#9dd6ff' : winner === 'red' ? '#ff9db1' : '#fff';
    }
    const b = $('#tdm-end-blue'); const r = $('#tdm-end-red'); const k = $('#tdm-end-kills');
    if (b) b.textContent = String(score.blue);
    if (r) r.textContent = String(score.red);
    if (k) k.textContent = String(game.hud?.kills || 0);
  },
});

/* ============================ 背景音乐 ============================ */

// v0.12：触控布局编辑结束 → 恢复设备分流对应的触控层显隐
game.touch.onEditEnd = () => game.refreshSettings();

/**
 * 与 game.audio 共用同一个 AudioContext：
 *   登录页 / 大厅 / 各面板放，进入战斗自动淡出（枪声与脚步优先）。
 * 浏览器要求先有用户手势，真正出声最早在玩家第一次点击之后。
 */
const music = new MusicManager(game.audio);

function applyMusicSettings() {
  const s = store.get('settings') || {};
  const vol = Number.isFinite(s.musicVolume) ? s.musicVolume : 0.55;
  music.setVolume(vol);
  music.setMuted(Boolean(s.musicMuted));
  if (musicSlider) musicSlider.value = String(vol);
  if (musicVal) musicVal.textContent = `${Math.round(vol * 100)}%`;
  if (musicMute) musicMute.textContent = s.musicMuted ? '关闭' : '开启';
}
store.watch('settings', () => applyMusicSettings());
applyMusicSettings();

/* ------------------------- 音频状态提示（移动端） ------------------------- * 加进主屏幕后，iOS 会在切后台 / 锁屏 / 来电时挂起 AudioContext，
 * 且只有新的用户手势能恢复。恢复失败时浮一条「轻点屏幕恢复声音」，
 * 恢复成功自动消失；pointer-events:none，不挡任何操作。
 */
/** 只在战斗中出现：大厅里本来就没有音效，弹提示只会挡按钮 */
function refreshSoundHint() {
  const el = document.getElementById('sound-hint');
  if (!el) return;
  const inMatch = game.state === 'playing' || game.state === 'paused';
  el.classList.toggle('hidden', !(inMatch && game.audio.needsGesture));
}
game.audio.onStateChange = refreshSoundHint;

let mode = 'signin';
let busy = false;
/** 公告每次登录展示一次：同一会话内大厅 ↔ 战场来回切换不再重复弹 */
let patchShown = false;

/** 版本公告：登录后、进入大厅前弹出；也可从大厅右上角再次打开 */
const patchNotes = new PatchNotes();
$('#lobby-patch-btn')?.addEventListener('click', () => {
  lobby.closePanel();
  patchNotes.open();
});

/* ======================== Store → 存档（唯一落盘点） ======================== */

let persistTimer = null;
let hydrating = false;

function schedulePersist(delay = 800) {
  if (hydrating || !auth.profile) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistNow, delay);
}

function persistNow() {
  clearTimeout(persistTimer);
  persistTimer = null;
  if (!auth.profile) return;

  const f = store.toProfileFields();
  auth.updateProfile((p) => {
    p.coins = f.coins;
    p.level = f.level;
    p.xp = f.xp;
    p.nickname = f.nickname || '';
    if (f.equippedWeapon) p.equippedWeapon = f.equippedWeapon;
    if (f.unlockedWeapons?.length) p.unlockedWeapons = f.unlockedWeapons;
    if (f.loadoutSlots) p.loadoutSlots = f.loadoutSlots;
    if (f.weaponSkins) p.weaponSkins = f.weaponSkins;
    if (f.skin) p.skin = f.skin;
    if (f.killIcon) p.killIcon = f.killIcon;
    if (f.killSound) p.killSound = f.killSound;
    if (f.unlockedSkins) p.unlockedSkins = f.unlockedSkins;
    if (f.weaponXP) p.weaponXP = f.weaponXP;
    if (f.weaponAttachments) p.weaponAttachments = f.weaponAttachments;
    p.settings = { ...p.settings, ...f.settings };
    p.stats = { ...p.stats, ...f.stats };
  });
}

function hydrate(profile) {
  hydrating = true;
  try {
    store.hydrateProfile(profile);
  } finally {
    hydrating = false;
  }
}

// 金币 / 装备 / 设置 / 战绩：任何一处变化都走同一条落盘通道
store.watch('player', () => schedulePersist());
store.watch('loadout', () => schedulePersist());
store.watch('settings', () => schedulePersist());
store.watch('match', () => schedulePersist(1500));

/* ============================ 登录/注册 ============================ */

function setMode(next) {
  mode = next;
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.mode === mode);
  });
  confirmField.classList.toggle('hidden', mode !== 'signup');
  passwordInput.autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
  submitLabel.textContent = mode === 'signup' ? '创建账号并进入' : '登录并进入';
  setMsg('');
}

function setMsg(text, type = '') {
  authMsg.textContent = text || '';
  authMsg.className = 'auth-msg' + (type ? ` ${type}` : '');
}

function setBusy(value) {
  busy = value;
  submitBtn.disabled = value;
  guestBtn.disabled = value;
  submitLabel.textContent = value
    ? '处理中…'
    : mode === 'signup'
      ? '创建账号并进入'
      : '登录并进入';
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => setMode(tab.dataset.mode));
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;

  const email = emailInput.value.trim();
  const password = passwordInput.value;

  if (!EMAIL_RE.test(email)) return setMsg('请输入有效的邮箱地址', 'error');
  if (password.length < 6) return setMsg('密码至少 6 位字符', 'error');
  if (mode === 'signup' && password !== password2Input.value) {
    return setMsg('两次输入的密码不一致', 'error');
  }

  setBusy(true);
  setMsg(mode === 'signup' ? '正在创建账号…' : '正在验证…');

  // v2.1.2 登录看门狗：即使极端情况下请求链路全部挂起，
  // 12 秒后也强制解锁按钮并提示超时，绝不让登录界面卡死。
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    setBusy(false);
    setMsg('连接云端超时（12 秒），请检查网络后重试', 'error');
  }, 12000);

  try {
    const profile = (mode === 'signup')
      ? await auth.signUp(email, password)
      : await auth.signIn(email, password);

    clearTimeout(watchdog);
    if (watchdogFired) return;   // 看门狗已放弃，但登录其实成功了 → 让用户手动再进
    setMsg('登录成功，正在进入大厅', 'ok');
    saveRemember(email, password, mode === 'signin');
    enterLobby(profile, false);
  } catch (err) {
    clearTimeout(watchdog);
    if (watchdogFired) return;
    setMsg(translateError(err), 'error');
  } finally {
    clearTimeout(watchdog);
    if (!watchdogFired) setBusy(false);
  }
});

guestBtn.addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  setMsg('正在创建游客存档…');
  try {
    const profile = await auth.continueAsGuest();
    enterLobby(profile, false);
    setTimeout(() => game.hud.toast('游客存档只保存在本机，登录后可同步到云端', 3600), 900);
  } catch (err) {
    setMsg(translateError(err), 'error');
  } finally {
    setBusy(false);
  }
});

/* ======================= 记住账号密码 / 自动登录 ======================= */

const REMEMBER_KEY = 'elts.remember';

/** 勾选「记住账号与密码」→ 本机保存登录凭据，下次启动自动登录 */
function saveRemember(email, password, keep) {
  try {
    if (keep && authRemember?.checked) {
      _lsSet(REMEMBER_KEY, JSON.stringify({
        email,
        pw: btoa(unescape(encodeURIComponent(password))),
      }));
    } else {
      _lsDel(REMEMBER_KEY);
    }
  } catch { /* 存储不可用时静默跳过 */ }
}

function loadRemember() {
  try {
    const raw = JSON.parse(_lsGet(REMEMBER_KEY) || 'null');
    if (raw?.email && raw.pw) return { email: raw.email, password: decodeURIComponent(escape(atob(raw.pw))) };
  } catch { /* ignore */ }
  return null;
}

/** 启动时把记住的凭据预填进表单（勾选框同步） */
function prefillRemember() {
  const saved = loadRemember();
  if (!saved) return;
  if (emailInput) emailInput.value = saved.email;
  if (passwordInput) passwordInput.value = saved.password;
  if (authRemember) authRemember.checked = true;
}

/** 无会话但有记住的凭据 → 直接自动登录 */
async function tryAutoLogin() {
  const saved = loadRemember();
  if (!saved) return false;
  setMode('signin');
  setBusy(true);
  setMsg('正在自动登录…');
  try {
    const profile = await auth.signIn(saved.email, saved.password);
    enterLobby(profile, true);
    setTimeout(() => game.hud.toast(`已自动登录：${saved.email}`, 2600), 700);
    return true;
  } catch (err) {
    // 凭据失效：清掉记住的密码，回到登录页让玩家手动处理
    _lsDel(REMEMBER_KEY);
    if (authRemember) authRemember.checked = false;
    setMsg(`自动登录失败（${translateError(err)}），请重新登录`, 'error');
    return false;
  } finally {
    setBusy(false);
  }
}

function translateError(err) {

  const map = {
    EMAIL_EXISTS: '该邮箱已注册，请切换到「登录」',
    NO_USER: '该邮箱尚未注册，请先注册',
    BAD_PASSWORD: '密码不正确',
    BAD_INPUT: '请输入邮箱和密码',
    NEED_CONFIRM: '注册成功，请先到邮箱完成验证再登录',
    TIMEOUT: '云端请求超时，请检查网络后重试',
    REMOTE: err?.message || '云端请求失败，请检查网络或配置',
  };

  const msg = err?.message || '';
  if (/already registered|already been registered/i.test(msg)) return '该邮箱已注册，请切换到「登录」';
  if (/invalid login credentials/i.test(msg)) return '邮箱或密码不正确';
  if (/email not confirmed/i.test(msg)) return '邮箱尚未验证，请先点开邮件里的确认链接';
  if (/rate limit|too many requests/i.test(msg)) return '请求过于频繁，请等一分钟再试';

  return map[err?.code] || msg || '操作失败，请稍后重试';
}

/* ============================ 进入/退出 ============================ */

/**
 * 登录成功 → 进入大厅（不直接开局）。
 * 数据 hydrate 与开局解耦：先灌入 Store 把大厅填满，玩家点「训练场/闯关」才真正 game.start()。
 */
function enterLobby(profile, restored) {
  // v2.0.1 根治进入大厅后 UI 缺失/卡在俯视视角：
  // 先立刻展示大厅 UI 并强制隐藏 HUD/登录页，再容错执行存档灌入与菜单态重置
  authScreen?.classList.add('hidden');
  pauseOverlay?.classList.add('hidden');
  document.getElementById('hud')?.classList.add('hidden');
  lobby.show();

  try {
    if (profile && (store.get('session.userId') !== (auth.currentUser?.id ?? null) || store.get('player.coins') !== profile.coins)) {
      store.hydrateSession(auth.currentUser, {
        guest: auth.isGuest,
        storage: auth.isCloud ? 'supabase' : 'local',
      });
      hydrate(profile);
    }
  } catch (err) { console.warn('[enterLobby] hydrate warn:', err); }

  try { game.quitToMenu(); } catch (err) { console.warn('[enterLobby] quitToMenu warn:', err); }
  try { lobby.show(); } catch (err) { console.warn('[enterLobby] lobby.show warn:', err); }
  try { music.play('lobby'); } catch {}
  try { updateStorageBadge(); } catch {}
  try { refreshSettingsUI(); } catch {}
  try { refreshMapSwitch(); } catch {}

  // 登录后先进「版本公告」，关闭后才算真正进入大厅
  if (!patchShown) {
    patchShown = true;
    setTimeout(() => patchNotes.open(), 260);
  }

  if (restored) {
    setTimeout(() => game.hud.toast(`欢迎回来，${profile.email}`, 2600), 700);
  }
  if (!matchMedia('(pointer: fine)').matches) {
    setTimeout(() => game.hud.toast('建议连接键盘鼠标，妙控键盘可直接使用 WASD', 4200), 1400);
  }

  maybeOpenInvite();
}

/* ---------------------------------------------------------------------------
 * v0.12.32：好友邀请链接
 * 背景：按邮箱加好友要依赖 Supabase 的 find_user_id_by_email 函数，
 *       那个函数没建时 A 点「发送请求」会直接失败（B 自然收不到）。
 *       邀请链接完全走前端：链接里带发起方 UUID，对方打开点一下就能加，
 *       不依赖任何 RPC，只要 friendships 表和 RLS 在就能用。
 * ------------------------------------------------------------------------- */
const pendingInvite = (() => {
  try {
    const u = new URL(location.href);
    const id = (u.searchParams.get('friend') || '').trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null;
    return { id, name: (u.searchParams.get('fn') || '').trim().slice(0, 12) };
  } catch { return null; }
})();

function maybeOpenInvite() {
  if (!pendingInvite) return;
  const go = () => {
    if (auth.isGuest) {
      game.hud.toast('这是一条好友邀请，用邮箱登录后才能接受', 4600);
      return;
    }
    lobby.friends?.setInvite(pendingInvite);
    lobby.openPanel('friends');
    pendingInvite.consumed = true;
  };
  const overlay = document.getElementById('patch-overlay');
  if (overlay && !overlay.classList.contains('hidden')) {
    // 公告挡在前面：等玩家点「进入大厅」之后再弹
    document.getElementById('patch-enter')?.addEventListener('click', () => setTimeout(go, 360), { once: true });
  } else {
    setTimeout(go, 620);
  }
}

/** 大厅 → 真正开局。mode: 'training' 训练场 | 'campaign' 闯关 | 'tdm' 团队死斗 */
function startGameFromLobby(mode, mapOverride = null) {
  // 这次点击本身就是合法手势：先把音频唤醒，避免第一枪没声音
  game.audio.ensureRunning?.();
  // 音乐让位给战场：淡出，随后一声部署音效把玩家推进去
  music.stop(0.9);
  lobby.hide();
  tdmEndOverlay.classList.add('hidden');
  _ssSet('elts.coinsAtStart', String(store.get('player.coins') || 0));

  // Stage 6：从玩家勾选的地图池随机抽一张；只勾一张就固定打那张
  const pool = pickMapPool(store);
  // v0.12.32：大厅可以手动切图，切过就固定打那张；没切过才从池里随机抽
  // v2.1.2：单挑模式用服务器指定的地图（房主创建房间时选的）
  const nextMap = store.get('settings.nextMap');
  const mapId = (mapOverride && CONFIG.maps.list.some((m) => m.id === mapOverride))
    ? mapOverride
    : (nextMap && pool.includes(nextMap))
      ? nextMap
      : (pool[Math.floor(Math.random() * pool.length)] || CONFIG.maps.list[0].id);
  const mapDef = CONFIG.maps.list.find((m) => m.id === mapId) || CONFIG.maps.list[0];

  try {
    game.start({ autoLock: true, mode, mapId });
  } catch (err) {
    console.error('[startGameFromLobby] 开局异常:', err);
    lobby.show();
    lobby.onToast?.(`开局失败：${err?.message || err}`, 4000);
    return;
  }
  setTimeout(() => music.deploy(), 220);
  // 开局后 600ms 再判一次音频：若此刻仍被挂起（部分 iOS 需二次手势），
  // 直接告诉玩家点一下屏幕
  setTimeout(refreshSoundHint, 600);

  // HUD 顶部标注模式 + 当前地图
  const brandSub = document.querySelector('.hud-top .brand span');
  const modeLabel = mode === 'campaign' ? '闯关' : mode === 'hotspot' ? '热点战' : mode === 'tdm' ? '团队死斗' : mode === 'duel' ? '单挑 1v1' : '训练场';
  if (brandSub) brandSub.textContent = `${modeLabel} · ${mapDef.name}`;
  if (mode === 'campaign') {
    setTimeout(() => game.hud.toast(`闯关 · ${mapDef.name} · 击退机器人波次`, 3000), 600);
  } else if (mode === 'tdm') {
    setTimeout(() => game.hud.toast(`团队死斗 · ${mapDef.name} · 你与 4 名 AI 队友对阵 5 名敌人`, 3200), 600);
  } else if (mode === 'duel') {
    const oppName = game.duel?.opponentInfo?.name || '对手';
    setTimeout(() => game.hud.toast(`单挑 1v1 · ${mapDef.name} · 对手：${oppName} · 先到 ${CONFIG.duel.killTarget} 杀获胜`, 3600), 600);
  } else {
    setTimeout(() => game.hud.toast(`训练场 · ${mapDef.name} · 射击假人练习枪法`, 3000), 600);
  }
}

/** 大厅「下一局地图」控件：显示当前选中，点击在地图池内循环 */
function refreshMapSwitch() {
  const label = $('#lobby-map-name');
  const btn = $('#lobby-mapswitch');
  if (!label || !btn) return;
  const pool = pickMapPool(store);
  const cur = store.get('settings.nextMap');
  const id = (cur && pool.includes(cur)) ? cur : pool[0];
  const def = CONFIG.maps.list.find((m) => m.id === id);
  label.textContent = def ? def.name : '随机';
  btn.title = `${def?.desc || ''}\n点击切换到地图池里的下一张`;
}

window.addEventListener('elts:map-switch', refreshMapSwitch);

/** 读取并校验地图池：过滤掉无效 id，全空时回退默认池 */
function pickMapPool(store) {
  const valid = new Set(CONFIG.maps.list.map((m) => m.id));
  const saved = store.get('settings.mapPool');
  const pool = Array.isArray(saved) ? saved.filter((id) => valid.has(id)) : [];
  return pool.length ? pool : [...CONFIG.maps.defaultPool];
}

/** 回到大厅（不退出登录）：游戏中/死亡后都走这里 */
function backToLobby() {
  persistNow();
  game.quitToMenu();
  deathOverlay.classList.add('hidden');
  tdmEndOverlay.classList.add('hidden');
  pauseOverlay.classList.add('hidden');
  lobby.show();
  music.play('lobby');
  updateStorageBadge();
}

/* ==================== v2.1.2：单挑 1v1 房间面板 ==================== */

const duelOverlay = $('#duel-overlay');
const duelNet = $('#duel-net-status');
const duelHomeView = $('#duel-home-view');
const duelRoomView = $('#duel-room-view');
const duelMsg = $('#duel-msg');
const duelCodeShow = $('#duel-code-show');
const duelCodeInput = $('#duel-code-input');

function duelSetMsg(text) { if (duelMsg) duelMsg.textContent = text || ''; }

function duelShowHome() {
  duelHomeView?.classList.remove('hidden');
  duelRoomView?.classList.add('hidden');
  duelSetMsg('');
}

function duelShowRoom(code) {
  // v2.1.4：建房/加入成功后不再停留面板等待视图，直接进【准备大厅】
  duelShowReadyLobby(code);
}

/* ============ v2.1.4 单挑准备大厅（上方我方蓝方 / 下方敌方红方，双方准备后开始） ============ */
const readyEl = $('#duel-ready');
const drCode = $('#dr-code');
const drMeState = $('#dr-me-state');
const drMeName = $('#dr-me-name');
const drMeAvatar = $('#dr-me-avatar');
const drRedArea = $('#dr-red-area');
const drRedCount = $('#dr-red-count');
const drReadyBtn = $('#dr-ready-btn');
const drCountdown = $('#dr-countdown');
const readyState = { myReady: false, oppReady: false, oppName: null, started: false, timer: null };

function duelShowReadyLobby(code) {
  if (!readyEl) return;
  const name = store.get('player.nickname') || '玩家';
  if (drCode) drCode.textContent = code || game.duel.roomCode || '——';
  if (drMeName) drMeName.textContent = name;
  if (drMeAvatar) drMeAvatar.textContent = name.slice(0, 2).toUpperCase();
  readyState.myReady = false;
  readyState.oppReady = false;
  readyState.oppName = null;
  readyState.started = false;
  clearInterval(readyState.timer);
  if (drCountdown) drCountdown.classList.add('hidden');
  if (drMeState) { drMeState.textContent = '未准备'; drMeState.className = 'dr-state nonready'; }
  if (drReadyBtn) drReadyBtn.textContent = '准备';
  duelReadyRenderRed();
  duelOverlay?.classList.add('hidden');
  lobby.hide();
  readyEl.classList.remove('hidden');
  // 房间码顺手复制，方便发好友
  if ((code || game.duel.roomCode) && navigator.clipboard) {
    navigator.clipboard.writeText(code || game.duel.roomCode).catch(() => {});
  }
  // 后加入方：房主已在房间（_applyRoomState 已建对手实体）→ 直接填红方槽
  const curOpp = game.duel.opp;
  if (curOpp?.name && game.duel.oppId) {
    readyState.oppName = curOpp.name;
    duelReadyRenderRed();
  }
  // 兜底：对手 20 秒内没发准备状态（旧版本客户端 / 服务器不转发）也视为已就绪
  clearTimeout(readyState.fallbackT);
  readyState.fallbackT = setTimeout(() => {
    if (readyState.oppName && !readyState.started) {
      readyState.oppReady = true;
      duelReadyRenderRed();
      duelReadyCheckStart();
    }
  }, 20000);
}

function duelReadyRenderRed() {
  if (!drRedArea) return;
  if (!readyState.oppName) {
    drRedArea.innerHTML = '<div class="dr-slot empty"><span class="dr-wait"><i></i>等待对手加入…（把房间码发给好友）</span></div>';
    if (drRedCount) drRedCount.textContent = '0 人';
    return;
  }
  const st = readyState.oppReady ? '<span class="dr-state ready">已准备</span>' : '<span class="dr-state nonready">未准备</span>';
  drRedArea.innerHTML = `
    <div class="dr-slot opp">
      <div class="dr-avatar">${String(readyState.oppName).slice(0, 2).toUpperCase()}</div>
      <div class="dr-meta"><b>${readyState.oppName}</b><small>红方</small></div>
      ${st}
    </div>`;
  if (drRedCount) drRedCount.textContent = '1 人';
}

function duelReadyCheckStart() {
  if (readyState.started) return;
  if (readyState.myReady && readyState.oppName) {
    // 我方准备 + 对手已入房（对手本地按下准备时会经 player:ready 同步 oppReady）
    readyState.started = true;
    let n = 3;
    if (drCountdown) { drCountdown.textContent = String(n); drCountdown.classList.remove('hidden'); }
    readyState.timer = setInterval(() => {
      n--;
      if (n > 0) { if (drCountdown) drCountdown.textContent = String(n); return; }
      clearInterval(readyState.timer);
      readyEl?.classList.add('hidden');
      startGameFromLobby('duel', game.duel.mapId);
    }, 1000);
  }
}

drReadyBtn?.addEventListener('click', () => {
  readyState.myReady = !readyState.myReady;
  if (drMeState) {
    drMeState.textContent = readyState.myReady ? '已准备' : '未准备';
    drMeState.className = `dr-state ${readyState.myReady ? 'ready' : 'nonready'}`;
  }
  if (drReadyBtn) drReadyBtn.textContent = readyState.myReady ? '取消准备' : '准备';
  game.duel.sendReady(readyState.myReady);
  duelReadyCheckStart();
});

$('#dr-copy-btn')?.addEventListener('click', async () => {
  const code = drCode?.textContent || '';
  if (!code || code === '——') return;
  try { await navigator.clipboard.writeText(code); lobby.onToast?.('房间码已复制', 1600); }
  catch { /* ignore */ }
});

$('#dr-leave-btn')?.addEventListener('click', () => {
  clearInterval(readyState.timer);
  readyEl?.classList.add('hidden');
  if (game.duel.inRoom && game.gameMode !== 'duel') game.duel.stopMatch();
  duelShowHome();
  duelOverlay?.classList.remove('hidden');
});

// 对手入房 / 对手准备 / 对手离开（复用 Duel 回调）
game.onDuelOpponentJoined = ({ name } = {}) => {
  readyState.oppName = name || '对手';
  readyState.oppReady = false;
  duelReadyRenderRed();
  lobby.onToast?.(`${readyState.oppName} 加入了房间`, 2400);
};
game.onDuelOpponentReady = (ready) => {
  readyState.oppReady = Boolean(ready);
  duelReadyRenderRed();
  duelReadyCheckStart();
};

/** 大厅「单挑 1v1」入口：连接服务器 → 打开面板 */
async function openDuelPanel() {
  lobby.hide();
  duelOverlay?.classList.remove('hidden');
  duelShowHome();
  if (duelNet) {
    duelNet.textContent = '正在连接对战服务器…';
    duelNet.className = 'duel-net';
  }
  try {
    await game.duel.connect(CONFIG.duel.serverUrl);
    if (duelNet) {
      duelNet.textContent = `已连接 · 先到 ${CONFIG.duel.killTarget} 杀获胜 · ${game.duel.ping || '<50'}ms`;
      duelNet.className = 'duel-net ok';
    }
    bindDuelGameCallbacks();
  } catch (err) {
    if (duelNet) {
      duelNet.textContent = err?.message || '连接失败';
      duelNet.className = 'duel-net err';
    }
    duelSetMsg('Render 免费实例闲置会休眠，请等约 30 秒再点一次「创建房间」');
  }
}

/* ============ v2.1.4 大厅重构：模式菜单 / 组队槽位 / 开始按钮 ============ */
const LOBBY_MODES = {
  training: { label: '训练场', tip: 'PVE 波次 · 立即可玩' },
  campaign: { label: '闯关', tip: '机器人波次 · 可玩' },
  hotspot:  { label: '热点战', tip: 'COD 轮换占点 · 150 分' },
  tdm:      { label: '团队死斗', tip: '5v5 · 人机队友' },
  duel:     { label: '单挑 1v1', tip: '真人对战 · 房间码邀请' },
};
const lobbyModeBtn = $('#lobby-mode-btn');
const lobbyModeMenu = $('#lobby-mode-menu');
const lobbyModeName = $('#lobby-mode-name');
const lobbyStartBtn = $('#lobby-start-btn');

function lobbyCurrentMode() {
  const m = store.get('settings.lobbyMode');
  return LOBBY_MODES[m] ? m : 'training';
}
function lobbySyncMode() {
  const m = lobbyCurrentMode();
  if (lobbyModeName) lobbyModeName.textContent = LOBBY_MODES[m].label;
  if (lobbyStartBtn) lobbyStartBtn.textContent = m === 'duel' ? '创建单挑房间' : `开始${LOBBY_MODES[m].label}`;
  lobbyModeMenu?.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
}
lobbySyncMode();
store.watch('settings.lobbyMode', lobbySyncMode);

lobbyModeBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  lobbyModeMenu?.classList.toggle('hidden');
  // 展开时刷新选中态
  lobbySyncMode();
});
document.addEventListener('click', (e) => {
  if (!lobbyModeMenu?.classList.contains('hidden')
      && !lobbyModeMenu.contains(e.target) && e.target !== lobbyModeBtn) {
    lobbyModeMenu.classList.add('hidden');
  }
});
lobbyModeMenu?.querySelectorAll('button').forEach((b) => {
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    store.set('settings.lobbyMode', b.dataset.mode);
    lobbyModeMenu.classList.add('hidden');
  });
});
lobbyStartBtn?.addEventListener('click', () => {
  const m = lobbyCurrentMode();
  lobbyModeMenu?.classList.add('hidden');
  if (m === 'duel') openDuelPanel();
  else startGameFromLobby(m);
});

/* ---------- 组队槽位：自己 + 好友（加号弹好友列表发邀请） ---------- */
const partyState = { invited: null };   // { id, name, level }
function partySyncMe() {
  const name = store.get('player.nickname') || '玩家';
  $('#party-me-name') && ($('#party-me-name').textContent = name);
  $('#party-me-avatar') && ($('#party-me-avatar').textContent = name.slice(0, 2).toUpperCase());
}
partySyncMe();
store.watch('player.nickname', partySyncMe);

const partyAddSlot = $('#party-add-slot');
const partyPop = $('#party-pop');
const partyPopList = $('#party-pop-list');

function partyRenderSlot() {
  const inv = partyState.invited;
  partyAddSlot.classList.toggle('invited', Boolean(inv));
  if (inv) {
    partyAddSlot.innerHTML = `
      <div class="ps-avatar">${String(inv.name || '友').slice(0, 2).toUpperCase()}</div>
      <div class="ps-meta"><b>${inv.name}</b><small>已发送邀请</small></div>
      <button class="ps-kick" type="button" title="撤销邀请">✕</button>`;
    partyAddSlot.querySelector('.ps-kick')?.addEventListener('click', (e) => {
      e.stopPropagation();
      partyState.invited = null;
      partyRenderSlot();
    });
  } else {
    partyAddSlot.innerHTML = `
      <span class="ps-plus">＋</span>
      <div class="ps-meta"><b>邀请好友</b><small>组队开黑</small></div>`;
  }
}
partyRenderSlot();

partyAddSlot?.addEventListener('click', async () => {
  if (partyState.invited) { partyPop.classList.toggle('hidden'); return; }
  partyPop.classList.toggle('hidden');
  if (partyPop.classList.contains('hidden')) return;
  partyPopList.innerHTML = '<div class="pp-empty">正在读取好友列表…</div>';
  try {
    const data = await social.load();
    const friends = Array.isArray(data?.friends) ? data.friends : [];
    const cards = data?.cards instanceof Map ? data.cards
      : (data?.cards && typeof data.cards === 'object') ? new Map(Object.entries(data.cards)) : new Map();
    partyPopList.innerHTML = '';
    if (!friends.length) {
      partyPopList.innerHTML = '<div class="pp-empty">还没有好友 · 先在「好友」面板添加</div>';
      return;
    }
    for (const f of friends) {
      const otherId = f.user_id === social.uid ? f.friend_id : f.user_id;
      const card = cards.get(otherId) || {};
      const name = card.nickname || card.name || `好友 ${String(otherId).slice(0, 6)}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pp-item';
      const nm = document.createElement('span'); nm.textContent = name;
      const lv = document.createElement('span'); lv.className = 'lv';
      if (card.level) lv.textContent = `Lv.${card.level}`;
      btn.append(nm, lv);
      btn.addEventListener('click', () => {
        partyState.invited = { id: otherId, name, level: card.level || 0 };
        partyRenderSlot();
        partyPop.classList.add('hidden');
        // 单挑房间已建好时把房间码一并复制，直接发好友即可同队
        const code = game.duel?.roomCode;
        const tip = code ? `已邀请 ${name} · 房间码 ${code} 已复制，发给 TA 即可加入`
                         : `已邀请 ${name} · 选择「单挑 1v1」建房后把房间码发给 TA`;
        lobby.onToast?.(tip, 3200);
      });
      partyPopList.appendChild(btn);
    }
  } catch (e) {
    partyPopList.innerHTML = `<div class="pp-empty">读取失败：${(e?.message || e).toString().slice(0, 60)}<br>（游客模式请先用邮箱登录）</div>`;
  }
});
document.addEventListener('click', (e) => {
  if (!partyPop?.classList.contains('hidden')
      && !partyPop.contains(e.target) && e.target !== partyAddSlot
      && !partyAddSlot.contains(e.target)) {
    partyPop.classList.add('hidden');
  }
});

/* ============ v2.1.3 局内打字系统（战场频道） ============ */
const chatBox = new ChatBox({
  root: $('#chat-box'),
  logEl: $('#chat-log'),
  inputEl: $('#chat-input'),
  sendBtn: $('#chat-send'),
  canOpen: () => Boolean(game?.state === 'playing' && !game.inventoryOpen && !game.touch?.editing),
  onSend: (text) => {
    const sent = game.sendChat(text);
    // 未联机（PvE/训练场）或未进单挑房间：仅本地可见
    if (!sent) chatBox.push(store.get('player.nickname') || '我', text, true);
  },
  onOpenChange: (open) => {
    // 聊天期间冻结战斗输入（移动/开火/视角），关闭后恢复并夺回游戏焦点
    if (game?.input) game.input.setEnabled(!open);
    if (!open && game?.input) game.input._takeGameFocus?.();
  },
});
game.onDuelChat = (d) => {
  if (!d) return;
  chatBox.push(d.name || (d.self ? (store.get('player.nickname') || '我') : '对手'), d.text, Boolean(d.self));
};
// 单挑对局系统消息也进频道（复活/对手离开等走 hud.toast，这里保持轻量）

/** duel 系统回调（只绑一次） */
let duelCallbacksBound = false;
function bindDuelGameCallbacks() {
  if (duelCallbacksBound) return;
  duelCallbacksBound = true;

  // 双方就绪 → 关面板，用服务器指定的地图开局
  // v2.1.4：准备大厅打开时 match:ready 只作为"对手已入房"信号，
  // 等双方按下准备再由 duelReadyCheckStart 倒计时开局
  game.onDuelMatchReady = ({ room } = {}) => {
    const readyOpen = readyEl && !readyEl.classList.contains('hidden');
    if (readyOpen && !readyState.started) {
      const opp = (room?.players || []).find((pl) => pl.id !== game.duel.myId);
      if (opp) {
        readyState.oppName = opp.name || '对手';
        duelReadyRenderRed();
      }
      return;
    }
    duelOverlay?.classList.add('hidden');
    readyEl?.classList.add('hidden');
    startGameFromLobby('duel', game.duel.mapId);
  };
  // 对手离开 → 回大厅并提示
  game.onDuelOpponentLeft = () => {
    // v2.1.4：还在准备大厅时对手离开 → 关准备大厅回建房面板
    if (readyEl && !readyEl.classList.contains('hidden') && !readyState.started) {
      clearInterval(readyState.timer);
      readyEl.classList.add('hidden');
      duelShowHome();
      duelOverlay?.classList.remove('hidden');
      duelSetMsg('对手离开了房间，重新建房或等待');
      return;
    }
    if (game.gameMode === 'duel') backToLobby();
    else duelShowHome();
    lobby.onToast?.('对手离开 · 单挑结束', 3200);
  };
  // 分出胜负 → 提示后自动回大厅
  game.onDuelEnd = (win, score) => {
    setTimeout(() => {
      game.duel.stopMatch();
      backToLobby();
      lobby.onToast?.(win ? `单挑胜利 ${score.my}:${score.opp}` : `单挑落败 ${score.my}:${score.opp}`, 3600);
    }, 2800);
  };
}

/* ============ v2.1.3 好友邀请联动（单挑房间码一键发好友） ============ */
$('#duel-invite-btn')?.addEventListener('click', async () => {
  const listEl = $('#duel-invite-list');
  const viewEl = $('#duel-invite-view');
  if (!listEl || !viewEl) return;
  if (!viewEl.classList.contains('hidden')) {   // 再点一次收起
    viewEl.classList.add('hidden');
    return;
  }
  listEl.innerHTML = '<div class="duel-invite-empty">正在读取好友列表…</div>';
  viewEl.classList.remove('hidden');
  try {
    const data = await social.load();
    const friends = Array.isArray(data?.friends) ? data.friends : [];
    const cards = data?.cards instanceof Map ? data.cards
      : (data?.cards && typeof data.cards === 'object') ? new Map(Object.entries(data.cards)) : new Map();
    listEl.innerHTML = '';
    if (!friends.length) {
      listEl.innerHTML = '<div class="duel-invite-empty">还没有好友 · 先在「好友」面板添加</div>';
      return;
    }
    for (const f of friends) {
      const otherId = f.user_id === social.uid ? f.friend_id : f.user_id;
      const card = cards.get(otherId) || {};
      const name = card.nickname || card.name || `好友 ${String(otherId).slice(0, 6)}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'duel-invite-item';
      btn.innerHTML = `<span></span><span class="lv"></span>`;
      btn.firstChild.textContent = name;
      if (card.level) btn.lastChild.textContent = `Lv.${card.level}`;
      btn.addEventListener('click', async () => {
        // 还没建房：先自动创建，再复制房间码
        let code = game.duel.roomCode;
        if (!game.duel.inRoom || !code) {
          if (!game.duel.socket?.connected) { duelSetMsg('未连接对战服务器，请稍候或重开面板'); return; }
          try {
            const name = store.get('player.nickname') || '玩家';
            const mapId = store.get('settings.nextMap') || 'shipment';
            const res = await game.duel.createRoom({ name, mapId });
            code = res.code || game.duel.roomCode;
            duelShowRoom(code);
          } catch (e) {
            duelSetMsg(`建房失败：${e.message || e}`);
            return;
          }
        }
        try {
          await navigator.clipboard.writeText(code);
          duelSetMsg(`房间码 ${code} 已复制 · 发给 ${name} 即可加入单挑`);
          game.hud?.toast?.(`已复制房间码 · 发给 ${name}`, 2600);
        } catch {
          duelSetMsg(`请手动把房间码 ${code} 发给 ${name}`);
        }
        viewEl.classList.add('hidden');
      });
      listEl.appendChild(btn);
    }
  } catch (e) {
    listEl.innerHTML = `<div class="duel-invite-empty">读取失败：${(e?.message || e).toString().slice(0, 60)}</div>`;
  }
});

$('#duel-create-btn')?.addEventListener('click', async () => {
  if (!game.duel.socket?.connected) return duelSetMsg('未连接对战服务器，请稍候或重开面板');
  const btn = $('#duel-create-btn');
  btn.disabled = true;
  duelSetMsg('');
  try {
    const mapId = store.get('settings.nextMap') || 'shipment';
    const name = store.get('player.nickname') || '玩家';
    const res = await game.duel.createRoom({ name, mapId });
    duelShowRoom(res.code);
  } catch (err) {
    duelSetMsg(err?.message || '创建失败，请重试');
  } finally {
    btn.disabled = false;
  }
});

$('#duel-join-btn')?.addEventListener('click', async () => {
  if (!game.duel.socket?.connected) return duelSetMsg('未连接对战服务器，请稍候或重开面板');
  const code = (duelCodeInput?.value || '').trim().toUpperCase();
  if (code.length !== 6) return duelSetMsg('请输入 6 位房间码');
  const btn = $('#duel-join-btn');
  btn.disabled = true;
  duelSetMsg('');
  try {
    const name = store.get('player.nickname') || '玩家';
    await game.duel.joinRoom(code, { name });
    duelShowRoom(code);
    if (duelCodeShow) duelCodeShow.textContent = code;
    duelSetMsg('已加入房间，等待房主确认…');
  } catch (err) {
    duelSetMsg(err?.message || '加入失败，请检查房间码');
  } finally {
    btn.disabled = false;
  }
});

$('#duel-copy-btn')?.addEventListener('click', async () => {
  const code = duelCodeShow?.textContent || '';
  if (!code || code === '——') return;
  try {
    await navigator.clipboard.writeText(code);
    game.hud?.toast?.('房间码已复制', 1600);
  } catch {
    duelSetMsg(`请手动复制房间码：${code}`);
  }
});

$('#duel-back-btn')?.addEventListener('click', () => {
  duelOverlay?.classList.add('hidden');
  // 还没开局就退出面板 → 顺手退房，避免留下僵尸房间
  if (game.duel.inRoom && game.gameMode !== 'duel') game.duel.stopMatch();
  lobby.show();
});

async function logout() {
  persistNow();
  await auth.flush();
  await auth.signOut();
  patchNotes.close();
  patchShown = false;
  game.quitToMenu();
  store.reset();
  pauseOverlay.classList.add('hidden');
  lobby.hide();
  authScreen.classList.remove('hidden');
  music.play('login');
  passwordInput.value = '';
  password2Input.value = '';
  setMsg('已退出登录', 'ok');
  updateStorageBadge();
}

$('#logout-btn').addEventListener('click', logout);
$('#back-lobby-btn')?.addEventListener('click', () => backToLobby());

/* v0.12：阵亡观战 —— 出生武器切换 + 重新部署（黑屏淡入淡出后满血复活） */
deathOverlay.querySelectorAll('.deploy-slot').forEach((btn) => {
  btn.addEventListener('click', () => {
    // v0.12.15 修复「死亡界面换枪只能用当前枪」：
    // 旧版只改 deploySlot 变量 + toast，武器名 small 是 onDeath 时的快照不刷新，
    // 且没同步到 weapon 当前槽位 —— 玩家看不到任何变化，以为"点了没换/还是那把"。
    // 现在：① 校验槽位合法 ② 三个槽名全部按当前 store 重读刷新 ③ 预切 weapon 槽位。
    const slot = btn.dataset.deploySlot;
    if (!['primary', 'secondary', 'melee'].includes(slot)) return;
    game.deploySlot = slot;
    const slots = store.get('loadout.slots') || {};
    const nameOf = (id) => WEAPON_DATA[id]?.name || '—';
    for (const s of ['primary', 'secondary', 'melee']) {
      const el = document.getElementById(`deploy-wp-${s}`);
      if (el) el.textContent = nameOf(slots[s]);
    }
    deathOverlay.querySelectorAll('.deploy-slot').forEach((b) => {
      b.classList.toggle('active', b.dataset.deploySlot === slot);
    });
    // 预切到所选槽：复活时 _respawnTdmPlayer 会再次 switchToSlot(deploySlot)，双保险
    try { game.weapon?.switchToSlot?.(slot); } catch { /* 死亡期枪模隐藏，忽略渲染副作用 */ }
    game.hud.toast(`出生武器：${nameOf(slots[slot])}`, 1600);
  });
});
// v0.12.18 重新部署换枪面板：移动端也能换主/副/近战的具体武器
const deployBagBtn = $('#deploy-bag-btn');
const deployBagPanel = $('#deploy-bag-panel');
const deployBagBody = $('#deploy-bag-body');
const CAT_LABEL_D = { AR: '突击步枪', SMG: '冲锋枪', SR: '狙击枪', LMG: '轻机枪', SHOTGUN: '霰弹枪', PISTOL: '手枪', MELEE: '近战' };
function renderDeployBag() {
  if (!deployBagBody) return;
  const slots = store.get('loadout.slots') || {};
  const label = { primary: '主武器', secondary: '副武器', melee: '近战' };
  let html = '';
  for (const slot of ['primary', 'secondary', 'melee']) {
    const list = Object.values(WEAPON_DATA).filter((w) => w.slot === slot && store.isWeaponUnlocked(w.id, w));
    if (!list.length) continue;
    html += `<div class="deploy-bag-group"><div class="deploy-bag-group-t">${label[slot]}</div><div class="deploy-bag-grid">`;
    for (const w of list) {
      const eq = slots[slot] === w.id;
      html += `<button type="button" class="deploy-bag-item${eq ? ' eq' : ''}" data-bag-slot="${slot}" data-bag-weapon="${w.id}">
        <b>${w.name}</b><span>${CAT_LABEL_D[w.category] || w.category}</span>${eq ? '<i>已装备</i>' : ''}</button>`;
    }
    html += '</div></div>';
  }
  deployBagBody.innerHTML = html || '<div class="deploy-bag-empty">暂无可用武器</div>';
}
deployBagBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  renderDeployBag();
  deployBagPanel?.classList.toggle('hidden');
});
$('#deploy-bag-close')?.addEventListener('click', (e) => {
  e.stopPropagation();
  deployBagPanel?.classList.add('hidden');
});
deployBagBody?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-bag-weapon]');
  if (!btn) { e.stopPropagation(); return; }
  const { bagSlot: slot, bagWeapon: id } = btn.dataset;
  if (!WEAPON_DATA[id]) return;
  store.equipWeapon(slot, id);
  game.weapon?.setLoadout?.({ [slot]: id });
  // 部署面板上的武器名即时刷新
  const nameEl = $(`#deploy-wp-${slot}`);
  if (nameEl) nameEl.textContent = WEAPON_DATA[id].name;
  game.deploySlot = slot;
  document.querySelectorAll('.deploy-slot').forEach((b) => b.classList.toggle('active', b.dataset.deploySlot === slot));
  renderDeployBag();
  game.hud?.toast?.(`已装备 ${WEAPON_DATA[id].name}`, 1400);
  e.stopPropagation();
});
$('#deploy-btn')?.addEventListener('click', () => {
  _ssSet('elts.coinsAtStart', String(store.get('player.coins') || 0));
  game.deploy(game.deploySlot);
});
$('#back-lobby-btn')?.addEventListener('click', () => backToLobby());

/* Stage 7：团队死斗结算 —— 再来一局 / 返回大厅 */
$('#tdm-end-again-btn')?.addEventListener('click', () => {
  tdmEndOverlay.classList.add('hidden');
  // 用当前已加载的地图重开一局 TDM
  game.start({ autoLock: true, mode: game.gameMode === 'hotspot' ? 'hotspot' : 'tdm', mapId: game.world.mapId });
  setTimeout(() => music.deploy(), 220);
  const brandSub = document.querySelector('.hud-top .brand span');
  const mapDef = CONFIG.maps.list.find((m) => m.id === game.world.mapId);
  if (brandSub) brandSub.textContent = `团队死斗 · ${mapDef?.name || ''}`;
});
$('#tdm-end-menu-btn')?.addEventListener('click', () => backToLobby());
/**
 * 「继续游戏 / 返回大厅」双语义：
 *   - 游戏暂停（state==='paused'）→ 继续游戏
 *   - 大厅里打开的设置面板（state==='menu'）→ 只关闭面板回大厅
 */
function closeSettingsOrResume() {
  if (game.state === 'paused') game.resume();
  else pauseOverlay.classList.add('hidden'); // 大厅场景：仅关闭设置
}
$('#resume-btn').addEventListener('click', closeSettingsOrResume);
$('#resume-top').addEventListener('click', closeSettingsOrResume);

// 暂停时按 Esc 也可以继续（判定放在 window 上，因为此时 InputManager 已关闭）。
// 录制键位时 Esc 的语义是「取消录制」，不要顺手把游戏恢复了。
let bindCapturing = false;
window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape' && game.state === 'paused' && !bindCapturing) {
    e.preventDefault();
    game.resume();
  }
});

/* ============================ 设置 ============================ */

function refreshSettingsUI() {
  const settings = store.get('settings') || { sensitivity: 1, invertY: false };
  sensSlider.value = String(settings.sensitivity ?? 1);
  sensVal.textContent = Number(sensSlider.value).toFixed(2);
  if (touchSensSlider) {
    const tv = Number(settings.touchSensitivity ?? 1);
    touchSensSlider.value = String(tv);
    if (touchSensVal) touchSensVal.textContent = tv.toFixed(2);
  }
  // 触控灵敏度只对移动端有意义：PC 端整行隐藏，避免误调
  if (touchSensRow) touchSensRow.classList.toggle('hidden', game.deviceMode !== 'touch');
  invertBtn.textContent = settings.invertY ? '开启' : '关闭';
  if (sprintModeSel) sprintModeSel.value = settings.sprintMode || 'hold';
  if (adsModeSel) adsModeSel.value = settings.adsMode || 'hold';
  refreshDeviceUI();
  refreshViewModeUI();
  renderBindList();
  syncCrosshairPanel();
  applyMusicSettings();
}

/* ------------------------ v0.12：设备平台分流 ------------------------ */

const DEVICE_INFO = {
  pc: '电脑端（PC）· 只显示键鼠键位提示，隐藏虚拟摇杆与触控按钮',
  touch: '移动端/平板（Touch）· 激活虚拟摇杆、触控按钮与滑动视角',
  auto: '跟随设备 · 按触屏能力自动推荐（iPad/手机 → 触控，键鼠桌面 → 电脑端）',
};

function refreshDeviceUI() {
  const seg = $('#device-seg');
  if (!seg) return;
  const saved = store.get('settings.device') || 'auto';
  seg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.dev === saved);
  });
  const desc = $('#device-desc');
  if (desc) desc.textContent = DEVICE_INFO[saved];
}

$('#device-seg')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-dev]');
  if (!btn) return;
  store.set('settings.device', btn.dataset.dev);
  game.refreshSettings();          // Store 订阅者会再触发一次，这里立即生效
  refreshDeviceUI();
  game.hud.toast(btn.dataset.dev === 'touch' ? '已切换移动端/平板：虚拟摇杆与触控按钮已激活'
    : btn.dataset.dev === 'pc' ? '已切换电脑端：键鼠键位提示显示，触控层隐藏'
    : '设备类型改为跟随设备自动推荐', 2600);
});

/* ------------------------ v0.12：触控按键自定义 ------------------------ */

$('#tc-customize-btn')?.addEventListener('click', () => {
  const tc = game.touch;
  if (!tc) return;
  if (tc.editing) { tc.exitEdit(true); refreshSettingsUI(); return; }
  // 关闭设置面板，让玩家能直接看到并拖动屏幕上的按钮
  if (game.state === 'paused') game.resume();
  else pauseOverlay.classList.add('hidden');
  tc.setVisible(true);
  tc.enterEdit();
  // 编辑期间拦截 Esc / 再点暂停按钮都可以退出：这里给一个浮动提示
  setTimeout(() => game.hud.toast('编辑模式：拖动按钮摆放位置，点「完成」保存并返回', 3200), 300);
});

/* ------------------------ 冲刺 / 开镜触发模式 ------------------------ */

sprintModeSel?.addEventListener('change', () => {
  store.set('settings.sprintMode', sprintModeSel.value);
  game.hud.toast(sprintModeSel.value === 'toggle' ? '冲刺：按一下 Shift 切换' : '冲刺：按住 Shift 生效', 2400);
});

adsModeSel?.addEventListener('change', () => {
  store.set('settings.adsMode', adsModeSel.value);
  game.hud.toast(adsModeSel.value === 'toggle' ? '开镜：按一下开镜，再按收镜' : '开镜：按住开镜，松开收镜', 2400);
});

/* ------------------------ 视角控制模式 ------------------------ */

function refreshViewModeUI() {
  const vm = game.viewMode;
  viewModeSeg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.vm === vm);
  });
  if (viewModeDesc) viewModeDesc.textContent = VIEWMODE_INFO[vm].desc;
}

viewModeSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-vm]');
  if (!btn || btn.dataset.vm === game.viewMode) return;

  // null 表示「跟随设备默认」；选过的模式直接落盘（settings 整体随云存档同步）
  store.set('settings.viewMode', btn.dataset.vm);
  game.refreshSettings();   // Store 订阅者会再触发一次，这里立即调保证切面板即时生效
  refreshViewModeUI();
  game.syncHintBar();
  game.hud.toast(VIEWMODE_INFO[btn.dataset.vm].toast, 3600);
});

/* ------------------------ Stage 4：键位编辑器 ------------------------ */

const MAX_SLOTS = 2; // 每个动作最多绑两套按法（「或」）

function renderBindList() {
  const bindings = game.input.getBindings();
  const frag = document.createDocumentFragment();
  let lastGroup = '';

  for (const action in ACTION_META) {
    const meta = ACTION_META[action];

    // 分组标题：移动 / 战术 / 战斗 / 系统
    if (meta.group !== lastGroup) {
      lastGroup = meta.group;
      const title = document.createElement('div');
      title.className = 'bind-group-title';
      title.style.marginTop = '12px';
      title.textContent = meta.group;
      frag.appendChild(title);
    }

    const row = document.createElement('div');
    row.className = 'bind-row';

    const label = document.createElement('span');
    label.className = 'blabel';
    label.textContent = meta.label;

    const keys = document.createElement('div');
    keys.className = 'bind-keys';

    const combos = bindings[action] || [];
    combos.forEach((combo, i) => {
      if (i > 0) {
        const plus = document.createElement('span');
        plus.className = 'bind-plus';
        plus.textContent = '或';
        keys.appendChild(plus);
      }
      keys.appendChild(makeBindChip(action, i, combo));
    });

    // 空槽：允许再加一套按法
    if (combos.length < MAX_SLOTS) {
      if (combos.length > 0) {
        const plus = document.createElement('span');
        plus.className = 'bind-plus';
        plus.textContent = '或';
        keys.appendChild(plus);
      }
      const add = document.createElement('span');
      add.className = 'bind-chip add';
      add.textContent = '＋ 新键位';
      add.addEventListener('click', () => startCapture(action, combos.length, add));
      keys.appendChild(add);
    }

    row.append(label, keys);
    frag.appendChild(row);
  }

  bindList.replaceChildren(frag);
}

function makeBindChip(action, index, combo) {
  const chip = document.createElement('span');
  chip.className = 'bind-chip';
  chip.textContent = combo.length ? InputManager.comboLabel(combo) : '未绑定';
  chip.title = '点击改键 · 右键删除';

  chip.addEventListener('click', () => startCapture(action, index, chip));

  // 右键删除该按法（至少保留一套）
  chip.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const bindings = game.input.getBindings();
    if (bindings[action].length <= 1) {
      game.hud.toast('至少保留一个键位，想换键请直接点击键帽重新录制', 3000);
      return;
    }
    bindings[action].splice(index, 1);
    applyBindings(bindings);
  });

  return chip;
}

function startCapture(action, index, chip) {
  bindCapturing = true;
  chip.classList.add('listening');
  captureActionName.textContent = `录制「${ACTION_META[action].label}」的新按键`;
  captureOverlay.classList.remove('hidden');

  // 按住修饰键时给进度反馈：否则「按了 Shift 好像没反应」
  game.input.onCaptureHint = (mods) => {
    const label = mods.map((c) => InputManager.codeLabel(c)).join(' + ');
    captureActionName.textContent = `已按住 ${label} · 再按一个键（只按 ${label} 就松手 = 绑定它）`;
  };

  game.input.beginCapture(action, index, (combo, conflicts) => {
    bindCapturing = false;
    game.input.onCaptureHint = null;
    chip.classList.remove('listening');
    captureOverlay.classList.add('hidden');

    if (!combo) {
      renderBindList(); // Esc / 点击面板控件 = 取消，恢复显示
      return;
    }

    // 拖拽模式：左键固定用来转视角，绑了也会被运行时剔除 —— 在录制这一步就拦住，
    // 避免「设置里显示绑上了、实战里却不生效」
    if (game.viewMode === 'drag' && combo.includes('Mouse0')) {
      game.hud.toast('拖拽模式下左键固定用于转视角，不能绑给动作；改用右键/键盘，或到设置切回锁定模式', 4600);
      renderBindList();
      return;
    }

    const sameCombo = (a, b) => a.length === b.length && a.every((k, i) => k === b[i]);
    const bindings = game.input.getBindings();
    const oldCombo = (bindings[action] || [])[index] || null;
    const dups = conflicts.filter((c) => c.type === 'duplicate');

    // subset 冲突（组合键的子集被别人占着）仍然拒绝：组合语义上不该互相吞
    if (!dups.length && conflicts.length) {
      const c = conflicts[0];
      game.hud.toast(
        `与「${ACTION_META[c.action].label}」的 ${InputManager.comboLabel(c.combo)} 冲突，已保留原键位`,
        3600
      );
      renderBindList();
      return;
    }

    if (dups.length) {
      // 抢占：旧动作让出该键。但若它只有这一套键位，让出后就彻底按不动了
      // （典型：开镜只绑了右键，把右键给别的动作 → 再也开不了镜）。
      // 有旧键就交换，没有旧键宁可拒绝这次绑定。
      const emptyOne = dups.find((c) => (bindings[c.action] || []).length === 1);
      if (emptyOne && !oldCombo) {
        game.hud.toast(
          `「${ACTION_META[emptyOne.action].label}」只有这一个键位，先点它的键帽改键或给它加个备用键`,
          4200
        );
        renderBindList();
        return;
      }
      for (const d of dups) {
        const list = bindings[d.action] || [];
        // 只有一套 → 拿走本动作原来的键（交换），保证双方都还有键可用
        bindings[d.action] = list.length === 1 && oldCombo
          ? [oldCombo]
          : list.filter((cb) => !sameCombo(cb, combo));
      }
    }

    // 同一动作重复绑同一个键：去掉旧的那套，不留两份一样的
    const list = (bindings[action] || []).slice();
    const dupIdx = list.findIndex((cb, i) => i !== index && sameCombo(cb, combo));
    if (dupIdx >= 0) list.splice(dupIdx, 1);
    const target = dupIdx >= 0 && index > dupIdx ? index - 1 : index;
    if (target >= list.length) list.push(combo);
    else list[target] = combo;
    bindings[action] = list;

    applyBindings(bindings);

    const swapped = dups.map((d) => `「${ACTION_META[d.action].label}」`).join('、');
    game.hud.toast(
      swapped
        ? `「${ACTION_META[action].label}」已改为 ${InputManager.comboLabel(combo)}，${swapped}的该键位已自动让出`
        : `「${ACTION_META[action].label}」已改为 ${InputManager.comboLabel(combo)}`,
      swapped ? 3600 : 2200
    );
  });
}

/** UI → InputManager + Store（Store 订阅者负责应用与落盘） */
function applyBindings(bindings) {
  game.input.setBindings(bindings);
  store.set('settings.bindings', bindings);
  renderBindList();
}

bindResetBtn.addEventListener('click', () => {
  store.set('settings.bindings', null); // Game.refreshSettings 里 null → 恢复默认
  game.input.resetBindings();
  renderBindList();
  game.hud.toast('键位已恢复默认', 2000);
});

/* ------------------------ Stage 4：准星设置面板 ------------------------ */

const XH_COLORS = ['#e9ffd0', '#ffffff', '#00ff9d', '#55d8ff', '#ff4d5e', '#ffd166', '#c9ff3f', '#ff7a45'];
const XH_SHAPES = [
  ['cross', '十字'],
  ['dot', '圆点'],
  ['circle', '圆环'],
  ['crossdot', '十字+点'],
];

// 面板预览：独立的小 Crosshair 实例，配置与游戏准星实时同步
const xhPreview = new Crosshair(xhPreviewCanvas);
xhPreview.canvas.width = 440;
xhPreview.canvas.height = 240;
xhPreview.width = 220;
xhPreview.height = 120;
xhPreview.dpr = 2;

let xhPanelBuilt = false;
let xhDemoSpread = 0;

function buildCrosshairPanel() {
  if (xhPanelBuilt) return;
  xhPanelBuilt = true;
  const frag = document.createDocumentFragment();

  // —— 形态 ——
  const shapeRow = document.createElement('div');
  shapeRow.className = 'row';
  shapeRow.innerHTML = `<div class="row-label"><b>准星形态</b></div>`;
  const seg = document.createElement('div');
  seg.className = 'seg';
  for (const [value, label] of XH_SHAPES) {
    const b = document.createElement('button');
    b.textContent = label;
    b.dataset.value = value;
    b.addEventListener('click', () => applyXh({ shape: value }));
    seg.appendChild(b);
  }
  shapeRow.appendChild(seg);
  frag.appendChild(shapeRow);

  // —— 颜色 ——
  const colorRow = document.createElement('div');
  colorRow.className = 'row';
  colorRow.innerHTML = `<div class="row-label"><b>准星颜色</b><small>点最后一个小方块可以取任意颜色</small></div>`;
  const swatches = document.createElement('div');
  swatches.className = 'swatches';
  for (const c of XH_COLORS) {
    const s = document.createElement('button');
    s.className = 'swatch';
    s.style.background = c;
    s.dataset.color = c;
    s.addEventListener('click', () => applyXh({ color: c }));
    swatches.appendChild(s);
  }
  const picker = document.createElement('input');
  picker.type = 'color';
  picker.value = '#e9ffd0';
  picker.title = '自定义颜色';
  picker.addEventListener('input', () => applyXh({ color: picker.value }));
  swatches.appendChild(picker);
  colorRow.appendChild(swatches);
  frag.appendChild(colorRow);

  // —— 滑杆们 ——
  const sliders = [
    ['thickness', '线条粗细', 1, 6, 1, (v) => applyXh({ thickness: v })],
    ['length', '线条长度', 3, 16, 1, (v) => applyXh({ length: v })],
    ['gap', '中心间隙', 0, 14, 1, (v) => applyXh({ gap: v })],
    ['opacity', '不透明度', 30, 100, 5, (v) => applyXh({ opacity: v / 100 })],
  ];
  for (const [key, label, min, max, step, fn] of sliders) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<div class="row-label"><b>${label}</b></div>`;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;align-items:center;gap:10px';
    const input = document.createElement('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = step;
    input.dataset.xh = key;
    const val = document.createElement('span');
    val.className = 'range-val';
    input.addEventListener('input', () => {
      val.textContent = String(input.value);
      fn(Number(input.value));
    });
    wrap.append(input, val);
    row.appendChild(wrap);
    frag.appendChild(row);
  }

  // —— 开关 ——
  const tgRow = document.createElement('div');
  tgRow.className = 'row';
  tgRow.innerHTML = `<div class="row-label"><b>附加选项</b></div>`;
  const toggles = document.createElement('div');
  toggles.className = 'toggles';
  const TG = [
    ['dot', '中心点'],
    ['outline', '黑色描边'],
    ['dynamic', '动态扩散'],
  ];
  for (const [key, label] of TG) {
    const b = document.createElement('button');
    b.className = 'tg';
    b.dataset.xhToggle = key;
    b.textContent = label;
    b.addEventListener('click', () => applyXh({ [key]: !game.crosshair.config[key] }));
    toggles.appendChild(b);
  }
  const reset = document.createElement('button');
  reset.className = 'tg';
  reset.textContent = '↺ 恢复默认准星';
  reset.addEventListener('click', () => {
    game.crosshair.setConfig(DEFAULT_CROSSHAIR);
    store.set('settings.crosshair', null);
    syncCrosshairPanel();
    game.hud.toast('准星已恢复默认', 2000);
  });
  toggles.appendChild(reset);
  tgRow.appendChild(toggles);
  frag.appendChild(tgRow);

  xhControls.replaceChildren(frag);
}

/** 面板控件状态 ← 当前配置（打开面板 / 恢复默认时刷新） */
function syncCrosshairPanel() {
  buildCrosshairPanel();
  const cfg = game.crosshair.getConfig();

  xhControls.querySelectorAll('.seg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.value === cfg.shape);
  });
  xhControls.querySelectorAll('.swatch').forEach((s) => {
    s.classList.toggle('active', s.dataset.color?.toLowerCase() === cfg.color.toLowerCase());
  });
  const sliders = { thickness: cfg.thickness, length: cfg.length, gap: cfg.gap, opacity: Math.round(cfg.opacity * 100) };
  xhControls.querySelectorAll('input[type=range][data-xh]').forEach((input) => {
    const key = input.dataset.xh;
    input.value = String(sliders[key] ?? input.value);
    const val = input.nextElementSibling;
    if (val) val.textContent = String(input.value);
  });
  xhControls.querySelectorAll('[data-xh-toggle]').forEach((b) => {
    b.classList.toggle('active', Boolean(cfg[b.dataset.xhToggle]));
  });

  xhPreview.setConfig(cfg);
  xhPreview.render();
}

/** 面板改动 → 游戏准星 + 预览 + Store 落盘 */
function applyXh(patch) {
  game.crosshair.setConfig(patch);
  xhPreview.setConfig(patch);
  store.set('settings.crosshair', game.crosshair.getConfig());
  syncCrosshairPanel();
}

// 暂停面板打开时，预览里跑一点动态扩散，让「动态扩散」开关的效果看得见
setInterval(() => {
  if (pauseOverlay.classList.contains('hidden')) return;
  xhDemoSpread = Math.sin(Date.now() / 400) * 5 + 6;
  xhPreview.setSpread(xhDemoSpread);
  xhPreview.update(0.05);
  xhPreview.render();
}, 100);

// 设置只写 Store，由 Store 的订阅者负责【应用】与【落盘】
sensSlider.addEventListener('input', () => {
  const value = Number(sensSlider.value);
  sensVal.textContent = value.toFixed(2);
  store.set('settings.sensitivity', value);
});

invertBtn.addEventListener('click', () => {
  const next = !store.get('settings.invertY');
  invertBtn.textContent = next ? '开启' : '关闭';
  store.set('settings.invertY', next);
});

/* v0.12.30 触控灵敏度：写 settings，Game.refreshSettings 会同步给 Player */
touchSensSlider?.addEventListener('input', () => {
  const v = Number(touchSensSlider.value);
  if (touchSensVal) touchSensVal.textContent = v.toFixed(2);
  store.set('settings.touchSensitivity', v);
});

/* ------------------------ 背景音乐音量 ------------------------ */

musicSlider?.addEventListener('input', () => {
  const v = Number(musicSlider.value);
  if (musicVal) musicVal.textContent = `${Math.round(v * 100)}%`;
  store.set('settings.musicVolume', v);
  // 从 0 往上拉时自动解除静音，和系统音量条的习惯一致
  if (v > 0 && store.get('settings.musicMuted')) store.set('settings.musicMuted', false);
});

musicMute?.addEventListener('click', () => {
  const next = !store.get('settings.musicMuted');
  store.set('settings.musicMuted', next);
  game.hud.toast(next ? '背景音乐已关闭' : '背景音乐已开启', 1800);
});

/* ============================ 存档状态 ============================ */

function updateStorageBadge() {
  const el = $('#storage-badge-text');
  if (!el) return;
  el.textContent = `存档：${auth.storageLabel}`;
}

auth.on('change', ({ user, profile, local }) => {
  if (!profile || !user) return;

  // local=true 是「我们自己刚写回存档」，不要再反向 hydrate，否则会覆盖尚未落盘的改动
  if (!local) {
    store.hydrateSession(user, { guest: auth.isGuest, storage: auth.isCloud ? 'supabase' : 'local' });
    hydrate(profile);
  }

  game.refreshSettings();
  updateStorageBadge();
});

auth.on('status', (status) => {
  game.hud.setSync(status);
});

window.addEventListener('pagehide', () => {
  persistNow();
  auth.flushSync();   // 同步写 localStorage：异步 flush 会被卸载掐断
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && auth.currentUser) {
    persistNow();
    auth.flushSync();
  }
});

/* ============================ 启动 ============================ */

(async function boot() {
  updateStorageBadge();
  setMode('signin');
  music.play('login');

  if (CONFIG.storage.mode === 'supabase' && !CONFIG.storage.supabase.url) {
    setMsg('配置里 mode=supabase 但缺少 url/anonKey，已回退到本地存档', 'error');
  } else if (auth.isCloud) {
    // 探测失败就整体回退本地，绝不让玩家卡在"登录中…"
    const ok = await auth.probeCloud();
    if (!ok) {
      auth.fallbackToLocal('云端探测失败');
      setMsg('云端暂时连不上，已切换为本地存档（进度仍会保留在本机）', 'error');
    }
  }

  const restored = await auth.restore();
  if (restored && auth.profile) {
    enterLobby(auth.profile, true);
  } else if (await tryAutoLogin()) {
    // 记住的凭据直接登进大厅（无需再点登录）
  } else {
    prefillRemember();
    setTimeout(() => emailInput?.focus(), 120);
  }
})();

// 便于调试 / 自动化测试
window.__ELTS__ = { game, auth, store, CONFIG, Pool, lobby, music };


// v0.15.0 阶段三/四：独立击杀音效音量控制 + 大厅 3D 特勤干员展示台
(() => {
  const slider = document.getElementById('kill-vol-slider');
  const valEl = document.getElementById('kill-vol-val');
  if (slider) {
    const sync = () => {
      const v = Number(slider.value);
      if (valEl) valEl.textContent = `${Math.round(v * 100)}%`;
      store.update('settings', { killVolume: v });
      game.audio?.setKillVolume?.(v);
      schedulePersist();
    };
    slider.addEventListener('input', sync);
    const initV = store.get('settings.killVolume') ?? 1.0;
    slider.value = String(initV);
    if (valEl) valEl.textContent = `${Math.round(initV * 100)}%`;
    game.audio?.setKillVolume?.(initV);
  }

  // v2.1.4：大厅中央 3D 干员展台按需求移除（保留空中央品牌区 + 战绩）
})();


// v3.0.0：真正的 HDR 后期与四档视觉质量（不再使用 CSS 滤镜模拟 Bloom）
(() => {
  const btn = document.getElementById('postfx-btn');
  const quality = document.getElementById('visual-quality');
  const apply = (on) => { if (btn) btn.textContent = on ? '开启' : '关闭'; };
  apply(store.get('settings.postFx') !== false);
  if (quality) quality.value = store.get('settings.visualQuality') || 'high';
  btn?.addEventListener('click', () => {
    const next = !(store.get('settings.postFx') !== false);
    store.update('settings', { postFx: next });
    apply(next);
    game.refreshSettings?.();
    schedulePersist();
  });
  quality?.addEventListener('change', () => {
    store.update('settings', { visualQuality: quality.value });
    game.refreshSettings?.();
    schedulePersist();
    game.hud.toast(`视觉质量：${quality.selectedOptions[0]?.textContent || quality.value}`, 1600);
  });
})();


// v2.0.0 热点战（COD Hardpoint）入口 + 启动加载进度条动画
(() => {
  document.getElementById('lobby-hotspot')?.addEventListener('click', () => {
    startGameFromLobby('hotspot');
  });

  // boot-splash moved to standalone non-blocking inline script in index.html
})();
