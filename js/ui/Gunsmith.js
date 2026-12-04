/**
 * Gunsmith 2.0 —— CODM 风格枪匠系统（v0.16.0 推翻重写）
 * ------------------------------------------------------------------
 * 架构全面重构：
 *   · 左侧：武器分类筛选 + 军械库列表（实时等级 / 经验条）
 *   · 中央：全画幅 3D 摄影棚展台（三点布光 + 全息旋转台环 + 惯性 360° 拖拽 +
 *          侧视/机瞄/自动旋转/重置视角切换 + 一键战术预设 + 实时六维属性与精密数值）
 *   · 右侧：双标签工作区 ——「配件改装」（6 槽位点击自动聚焦镜头 + 悬停预览属性差值）
 *          与「外观涂装」（高光皮肤 + 迷彩贴膜实时联动预览）
 */
import * as THREE from 'three';
import { WEAPON_DATA, CATEGORY_LABEL, buildWeaponModelFor, disposeModelGroup } from '../game/Weapons.js';
import { WEAPON_SKINS } from '../game/Skins.js';
import { camoChipStyle, CAMO_NAME } from '../game/Camo.js';
import {
  SLOT_DEFS, getWeaponCatalog, resolveWeapon, statDelta,
  xpProgress, baseStats,
} from '../game/Attachments.js';

const STAT_META = [
  ['damage',   '伤害'],
  ['fireRate', '射速'],
  ['accuracy', '精准'],
  ['mobility', '机动'],
  ['control',  '控制'],
  ['range',    '射程'],
];

const CAT_TABS = [
  ['ALL', '全部'],
  ['AR', '步枪'],
  ['SMG', '冲锋'],
  ['SR', '狙击'],
  ['LMG', '机枪'],
  ['SHOTGUN', '霰弹'],
  ['PISTOL', '手枪'],
  ['MELEE', '近战'],
];

const SLOT_CAMERA = {
  overview:    { z: 2.15, x:  0.00, y: 0.24, rotY:  1.22, rotX: 0.08 },
  ads:         { z: 1.48, x:  0.00, y: 0.06, rotY:  0.00, rotX: 0.02 },
  muzzle:      { z: 1.62, x: -0.44, y: 0.16, rotY:  1.15, rotX: 0.06 },
  barrel:      { z: 1.78, x: -0.28, y: 0.18, rotY:  1.18, rotX: 0.08 },
  sight:       { z: 1.56, x:  0.04, y: 0.26, rotY:  1.05, rotX: 0.14 },
  underbarrel: { z: 1.70, x: -0.18, y: 0.06, rotY:  1.25, rotX: 0.02 },
  magazine:    { z: 1.72, x:  0.04, y: 0.04, rotY:  1.22, rotX: 0.04 },
  stock:       { z: 1.78, x:  0.40, y: 0.16, rotY:  1.32, rotX: 0.08 },
};

const PRESET_BUILDS = [
  { id: 'stock',   name: '原厂还原', picks: {} },
  { id: 'rush',    name: '极速冲锋', picks: { barrel: 'barrelShort', stock: 'stockL', magazine: 'magQuick', sight: 'sightReflex' } },
  { id: 'range',   name: '远程架点', picks: { muzzle: 'compensator', barrel: 'barrelLong', underbarrel: 'gripV', stock: 'stockH', sight: 'sightScope' } },
  { id: 'stealth', name: '隐蔽消音', picks: { muzzle: 'suppressor', underbarrel: 'gripA', magazine: 'magExt', sight: 'sightReflex' } },
];

const CAMO_LIST = Object.keys(CAMO_NAME);

/* ============================ CODM 3D 摄影棚预览器 ============================ */

class GunsmithStudio3D {
  constructor(canvas) {
    this.canvas = canvas;
    this.ok = true;
    try {
      this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'default' });
      this.renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.15;
    } catch (err) {
      console.warn('[Gunsmith3D] WebGL fallback:', err);
      this.ok = false;
      this.renderer = null;
      return;
    }
    this._onCtxLost = (e) => { e.preventDefault(); cancelAnimationFrame(this._raf); this._raf = 0; };
    canvas.addEventListener('webglcontextlost', this._onCtxLost, false);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 1, 0.1, 30);
    this.camera.position.set(0, 0.24, 2.15);

    // 三点商业布光 + 底部全息展台光环
    this.scene.add(new THREE.HemisphereLight(0xf0f7ff, 0x162033, 1.85));
    const key = new THREE.DirectionalLight(0xfff5e4, 3.0);
    key.position.set(3.2, 4.2, 4.4);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0x93c5fd, 1.25);
    fill.position.set(-2.6, 1.0, 4.6);
    this.scene.add(fill);
    const rim = new THREE.DirectionalLight(0x38bdf8, 1.8);
    rim.position.set(-3.2, 2.4, -3.4);
    this.scene.add(rim);
    const under = new THREE.PointLight(0xc9ff3f, 0.85, 5.5);
    under.position.set(0, -1.0, 0.6);
    this.scene.add(under);

    // 双层全息展台光环
    this.ringOuter = new THREE.Mesh(
      new THREE.TorusGeometry(0.96, 0.011, 8, 56),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.38 })
    );
    this.ringOuter.rotation.x = Math.PI / 2;
    this.ringOuter.position.y = -0.44;
    this.scene.add(this.ringOuter);

    this.ringInner = new THREE.Mesh(
      new THREE.TorusGeometry(0.68, 0.007, 6, 40),
      new THREE.MeshBasicMaterial({ color: 0xc9ff3f, transparent: true, opacity: 0.26 })
    );
    this.ringInner.rotation.x = Math.PI / 2;
    this.ringInner.position.y = -0.44;
    this.scene.add(this.ringInner);

    this.pivot = new THREE.Group();
    this.scene.add(this.pivot);

    this.model = null;
    this.autoSpin = false;
    this.rotY = SLOT_CAMERA.overview.rotY;
    this.rotX = SLOT_CAMERA.overview.rotX;
    this.targetRotY = this.rotY;
    this.targetRotX = this.rotX;
    this.targetCam = { ...SLOT_CAMERA.overview };
    this.velY = 0;
    this.sway = 0;
    this.drag = null;
    this._raf = 0;
    this._last = 0;
    this._w = 0;
    this._h = 0;

    this._onDown = (e) => {
      this.drag = { x: e.clientX, y: e.clientY };
      this.autoSpin = false;
      canvas.setPointerCapture?.(e.pointerId);
      canvas.classList.add('dragging');
    };
    this._onMove = (e) => {
      if (!this.drag) return;
      const dx = e.clientX - this.drag.x;
      const dy = e.clientY - this.drag.y;
      this.drag = { x: e.clientX, y: e.clientY };
      this.rotY += dx * 0.009;
      this.targetRotY = this.rotY;
      this.velY = dx * 0.003;
      this.rotX = Math.max(-0.62, Math.min(0.62, this.rotX + dy * 0.007));
      this.targetRotX = this.rotX;
    };
    this._onUp = () => {
      this.drag = null;
      canvas.classList.remove('dragging');
    };
    this._onWheel = (e) => {
      e.preventDefault();
      this.targetCam.z = Math.max(1.25, Math.min(4.2, this.targetCam.z + e.deltaY * 0.0015));
    };

    canvas.addEventListener('pointerdown', this._onDown);
    canvas.addEventListener('pointermove', this._onMove);
    canvas.addEventListener('pointerup', this._onUp);
    canvas.addEventListener('pointercancel', this._onUp);
    canvas.addEventListener('wheel', this._onWheel, { passive: false });

    this._ro = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) this._ro.observe(canvas.parentElement);
    this.resize();
    this.start();
  }

  resize() {
    if (!this.ok || !this.renderer) return;
    const el = this.canvas.parentElement;
    if (!el) return;
    const w = el.clientWidth, h = el.clientHeight;
    if (w < 4 || h < 4) return;
    this._w = w; this._h = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setView(presetKey) {
    const p = SLOT_CAMERA[presetKey] || SLOT_CAMERA.overview;
    this.targetCam = { z: p.z, x: p.x, y: p.y };
    this.targetRotY = p.rotY;
    this.targetRotX = p.rotX;
    this.velY = 0;
  }

  toggleSpin() {
    this.autoSpin = !this.autoSpin;
    return this.autoSpin;
  }

  setSpec(spec) {
    if (!this.ok || !this.renderer) return;
    if (this.model) {
      this.pivot.remove(this.model);
      disposeModelGroup(this.model);
      this.model = null;
    }
    if (!spec) return;
    const group = buildWeaponModelFor(spec).group;
    const box = new THREE.Box3().setFromObject(group);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    group.position.sub(center);
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    const target = { PISTOL: 1.24, MELEE: 1.58, SMG: 1.96, SHOTGUN: 2.02 }[spec.category] || 2.14;
    this.pivot.scale.setScalar(target / maxDim);
    this.pivot.add(group);
    this.model = group;
  }

  start() {
    if (!this.ok || !this.renderer || this._raf) return;
    this._last = performance.now();
    const tick = (t) => {
      this._raf = requestAnimationFrame(tick);
      const dt = Math.min(0.05, (t - this._last) / 1000);
      this._last = t;
      const el = this.canvas.parentElement;
      if (el && (el.clientWidth !== this._w || el.clientHeight !== this._h)) this.resize();

      const k = Math.min(1, dt * 7.5);
      this.camera.position.z += (this.targetCam.z - this.camera.position.z) * k;
      this.camera.position.x += (this.targetCam.x - this.camera.position.x) * k;
      this.camera.position.y += (this.targetCam.y - this.camera.position.y) * k;
      this.camera.lookAt(this.camera.position.x * 0.55, 0.02, 0);

      if (!this.drag) {
        if (this.autoSpin) {
          this.rotY += dt * 0.68;
          this.targetRotY = this.rotY;
        } else {
          this.sway += dt;
          this.rotY += this.velY * dt * 60;
          this.velY *= Math.pow(0.88, dt * 60);
          if (Math.abs(this.velY) < 0.0005) {
            this.rotY += (this.targetRotY - this.rotY) * k * 0.7;
            this.rotX += (this.targetRotX - this.rotX) * k * 0.7;
          }
        }
      }
      this.pivot.rotation.y = this.rotY + (this.autoSpin || this.drag ? 0 : Math.sin(this.sway * 0.6) * 0.06);
      this.pivot.rotation.x = this.rotX;
      this.ringOuter.rotation.z += dt * 0.30;
      this.ringInner.rotation.z -= dt * 0.45;
      this.renderer.render(this.scene, this.camera);
    };
    this._raf = requestAnimationFrame(tick);
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._ro?.disconnect();
    this.canvas.removeEventListener('pointerdown', this._onDown);
    this.canvas.removeEventListener('pointermove', this._onMove);
    this.canvas.removeEventListener('pointerup', this._onUp);
    this.canvas.removeEventListener('pointercancel', this._onUp);
    this.canvas.removeEventListener('wheel', this._onWheel);
    if (this._onCtxLost) this.canvas.removeEventListener('webglcontextlost', this._onCtxLost);
    if (this.model) disposeModelGroup(this.model);
    if (this.renderer) {
      this.renderer.dispose();
      try { this.renderer.forceContextLoss(); } catch { /* ignore */ }
      this.renderer = null;
    }
  }
}

/* ============================ Gunsmith 2.0 控制器 ============================ */

export class Gunsmith {
  constructor({ store, onChange, onEquip, onToast } = {}) {
    this.store = store;
    this.onChange = onChange;
    this.onEquip = onEquip;
    this.onToast = onToast;

    this.root = null;
    this.studio = null;
    this.weaponId = null;
    this.catFilter = 'ALL';
    this.rightTab = 'attach';   // 'attach' | 'cosmetic'
    this.activeSlot = 'muzzle';
    this.hoverPreview = null;   // { slot, optId } | null
    this._onClickBound = null;
    this._onOverBound = null;
    this._onOutBound = null;
  }

  mount(container, opts = null) {
    this.dispose();
    this.root = container;
    const reqId = typeof opts === 'string' ? opts : opts?.weaponId;
    const equippedPrimary = this.store.get('loadout.slots.primary') || 'vk47';
    this.weaponId = (reqId && WEAPON_DATA[reqId]) ? reqId : equippedPrimary;

    this.root.innerHTML = `
      <div class="gs2-shell">
        <aside class="gs2-left">
          <div class="gs2-cat-bar" id="gs2-cats"></div>
          <div class="gs2-list" id="gs2-list"></div>
        </aside>

        <section class="gs2-center">
          <header class="gs2-topbar" id="gs2-topbar"></header>
          <div class="gs2-viewport">
            <canvas id="gs2-canvas"></canvas>
            <div class="gs2-cam-bar" id="gs2-cam-bar">
              <button type="button" data-gs="cam:overview" class="on">侧视全景</button>
              <button type="button" data-gs="cam:ads">机瞄视角</button>
              <button type="button" data-gs="cam:spin" id="gs2-spin-btn">自动旋转</button>
              <button type="button" data-gs="cam:reset">重置</button>
            </div>
            <div class="gs2-preset-bar" id="gs2-presets"></div>
          </div>
          <footer class="gs2-telemetry" id="gs2-stats"></footer>
        </section>

        <aside class="gs2-right">
          <div class="gs2-rtabs">
            <button type="button" data-gs="rtab:attach" class="on">配件改装</button>
            <button type="button" data-gs="rtab:cosmetic">皮肤与迷彩</button>
          </div>
          <div class="gs2-rbody" id="gs2-rbody"></div>
        </aside>
      </div>`;

    const canvas = this.root.querySelector('#gs2-canvas');
    this.studio = new GunsmithStudio3D(canvas);
    this._bindEvents();
    this._renderAll(true);
    requestAnimationFrame(() => this.studio?.resize());
  }

  selectWeapon(weaponId) {
    if (!WEAPON_DATA[weaponId]) return;
    this.weaponId = weaponId;
    this.hoverPreview = null;
    this.studio?.setView('overview');
    this._renderAll(true);
  }

  refresh() {
    if (!this.root) return;
    this._renderAll(true);
  }

  dispose() {
    if (this.root && this._onClickBound) {
      this.root.removeEventListener('click', this._onClickBound);
      this.root.removeEventListener('pointerover', this._onOverBound);
      this.root.removeEventListener('pointerout', this._onOutBound);
    }
    this.studio?.dispose();
    this.studio = null;
    this.root = null;
  }

  _bindEvents() {
    this._onClickBound = (e) => {
      const btn = e.target.closest('[data-gs]');
      if (!btn) return;
      const [cmd, a, b] = btn.dataset.gs.split(':');
      if (cmd === 'cat') {
        this.catFilter = a;
        this._renderList();
      } else if (cmd === 'wpn') {
        this.selectWeapon(a);
      } else if (cmd === 'rtab') {
        this.rightTab = a;
        this.root.querySelectorAll('.gs2-rtabs button').forEach((el) => el.classList.toggle('on', el.dataset.gs === `rtab:${a}`));
        this._renderRight();
      } else if (cmd === 'slot') {
        this.activeSlot = a;
        this.studio?.setView(a);
        this._renderRight();
      } else if (cmd === 'opt') {
        this._equipAttachment(a, b === 'none' ? null : b);
      } else if (cmd === 'preset') {
        this._applyPreset(a);
      } else if (cmd === 'cam') {
        if (a === 'spin') {
          const on = this.studio?.toggleSpin();
          btn.classList.toggle('on', !!on);
        } else {
          this.studio?.setView(a === 'reset' ? 'overview' : a);
          this.root.querySelectorAll('.gs2-cam-bar button').forEach((el) => {
            if (el.id !== 'gs2-spin-btn') el.classList.toggle('on', el.dataset.gs === `cam:${a === 'reset' ? 'overview' : a}`);
          });
        }
      } else if (cmd === 'equip') {
        const w = WEAPON_DATA[this.weaponId];
        if (w) {
          this.store.equipWeapon(w.slot, w.id);
          this.onEquip?.(w.slot, w.id);
          this._renderTopbar();
        }
      } else if (cmd === 'skin') {
        this.store.set('loadout.skin', a);
        this.onChange?.();
        this._renderAll(true);
      } else if (cmd === 'camo') {
        const map = { ...(this.store.get('loadout.camos') || {}) };
        if (a === 'default') delete map[this.weaponId];
        else map[this.weaponId] = { pattern: a, seed: 37 };
        this.store.set('loadout.camos', map);
        this.onChange?.();
        this._renderAll(true);
      }
    };

    this._onOverBound = (e) => {
      const card = e.target.closest('[data-gs-hover]');
      if (!card) return;
      const [slot, optId] = card.dataset.gsHover.split(':');
      this.hoverPreview = { slot, optId: optId === 'none' ? null : optId };
      this._renderStats();
    };
    this._onOutBound = (e) => {
      if (!e.target.closest('[data-gs-hover]')) return;
      if (this.hoverPreview) {
        this.hoverPreview = null;
        this._renderStats();
      }
    };

    this.root.addEventListener('click', this._onClickBound);
    this.root.addEventListener('pointerover', this._onOverBound);
    this.root.addEventListener('pointerout', this._onOutBound);
  }

  _currentAttach() {
    return { ...(this.store.getWeaponAttachments?.(this.weaponId) || this.store.get(`loadout.attachments.${this.weaponId}`) || {}) };
  }

  _currentCamo() {
    return this.store.get(`loadout.camos.${this.weaponId}`) || null;
  }

  _equipAttachment(slot, optId) {
    if (typeof this.store.setWeaponAttachment === 'function') {
      this.store.setWeaponAttachment(this.weaponId, slot, optId);
    } else {
      const next = this._currentAttach();
      if (!optId) delete next[slot];
      else next[slot] = optId;
      this.store.set(`loadout.attachments.${this.weaponId}`, next);
    }
    this.hoverPreview = null;
    this.onChange?.();
    this._renderAll(true);
  }

  _applyPreset(presetId) {
    const preset = PRESET_BUILDS.find((p) => p.id === presetId);
    if (!preset) return;
    const cat = getWeaponCatalog(this.weaponId);
    const lv = this.store.getWeaponLevel?.(this.weaponId) ?? 20;
    for (const def of SLOT_DEFS) {
      const want = preset.picks[def.id] || null;
      const opts = Object.values(cat?.slots?.[def.id]?.options || {});
      const found = want && opts.find((o) => o.id === want && (o.unlockLevel ?? 1) <= lv);
      this._equipAttachment(def.id, found ? found.id : null);
    }
    this.studio?.setView('overview');
  }

  _renderAll(rebuild3D = false) {
    this._renderList();
    this._renderTopbar();
    this._renderPresets();
    this._renderStats();
    this._renderRight();
    if (rebuild3D) {
      try {
        const res = resolveWeapon(
          this.weaponId,
          this._currentAttach(),
          this._currentCamo(),
          this.store.get('loadout.skin') || 'default'
        );
        if (res?.spec) this.studio?.setSpec(res.spec);
      } catch (err) {
        console.warn('[Gunsmith] 3D 预览更新异常，已降级保护：', err);
      }
    }
  }

  _renderList() {
    const catEl = this.root.querySelector('#gs2-cats');
    const listEl = this.root.querySelector('#gs2-list');
    if (catEl) {
      catEl.innerHTML = CAT_TABS.map(([id, label]) =>
        `<button type="button" data-gs="cat:${id}" class="${this.catFilter === id ? 'on' : ''}">${label}</button>`
      ).join('');
    }
    if (!listEl) return;
    const items = Object.values(WEAPON_DATA).filter((w) => this.catFilter === 'ALL' || w.category === this.catFilter);
    const slots = this.store.get('loadout.slots') || {};
    listEl.innerHTML = items.map((w) => {
      const owned = this.store.isWeaponUnlocked?.(w.id, w) ?? true;
      const eq = slots[w.slot] === w.id;
      const xp = this.store.get(`loadout.weaponXP.${w.id}`) || 0;
      const prog = xpProgress(xp);
      return `<button type="button" class="gs2-wcard${w.id === this.weaponId ? ' on' : ''}${owned ? '' : ' locked'}" data-gs="wpn:${w.id}">
        <div class="gs2-wtop"><b>${w.name}</b><span>${eq ? '装备中' : `Lv.${prog.level}`}</span></div>
        <div class="gs2-wsub">${CATEGORY_LABEL[w.category] || w.category} · 伤害 ${w.damage}</div>
        <div class="gs2-wxp"><i style="width:${Math.round((prog.ratio || 0) * 100)}%"></i></div>
      </button>`;
    }).join('');
  }

  _renderTopbar() {
    const el = this.root.querySelector('#gs2-topbar');
    if (!el) return;
    const w = WEAPON_DATA[this.weaponId];
    const slots = this.store.get('loadout.slots') || {};
    const eq = slots[w.slot] === w.id;
    const owned = this.store.isWeaponUnlocked?.(w.id, w) ?? true;
    const prog = xpProgress(this.store.get(`loadout.weaponXP.${w.id}`) || 0);
    el.innerHTML = `
      <div class="gs2-title">
        <span class="gs2-cat-tag">${CATEGORY_LABEL[w.category] || w.category}</span>
        <h2>${w.name}</h2>
        <span class="gs2-lv">Lv.${prog.level}</span>
      </div>
      <div class="gs2-actions">
        <button type="button" class="gs2-equip-btn${eq ? ' on' : ''}" data-gs="equip:now" ${!owned || eq ? 'disabled' : ''}>
          ${eq ? '当前已装备' : (owned ? '装备此武器' : '商店解锁')}
        </button>
      </div>`;
  }

  _renderPresets() {
    const el = this.root.querySelector('#gs2-presets');
    if (!el) return;
    const w = WEAPON_DATA[this.weaponId];
    if (w?.category === 'MELEE') { el.innerHTML = ''; return; }
    el.innerHTML = `<span>快捷配装</span>` + PRESET_BUILDS.map((p) =>
      `<button type="button" data-gs="preset:${p.id}">${p.name}</button>`
    ).join('');
  }

  _renderStats() {
    const el = this.root.querySelector('#gs2-stats');
    if (!el) return;
    const att = this._currentAttach();
    const skinId = this.store.get('loadout.skin') || 'default';
    const curRes = resolveWeapon(this.weaponId, att, this._currentCamo(), skinId);
    const previewAtt = this.hoverPreview ? { ...att, [this.hoverPreview.slot]: this.hoverPreview.optId } : att;
    const cmpRes = this.hoverPreview ? resolveWeapon(this.weaponId, previewAtt, this._currentCamo(), skinId) : curRes;
    const curSpec = curRes?.spec || WEAPON_DATA[this.weaponId];
    const cmpSpec = cmpRes?.spec || curSpec;
    const base = baseStats(this.weaponId) || {};

    const bars = STAT_META.map(([key, label]) => {
      const val = cmpRes?.stats?.[key] ?? base[key] ?? 50;
      const curVal = curRes?.stats?.[key] ?? val;
      const diff = val - curVal;
      const diffHtml = diff !== 0
        ? `<em class="${diff > 0 ? 'up' : 'dn'}">${diff > 0 ? '+' : ''}${diff}</em>`
        : '';
      return `<div class="gs2-stat">
        <div class="gs2-srow"><span>${label}</span><b>${val}${diffHtml}</b></div>
        <div class="gs2-sbar"><i style="width:${Math.min(100, val)}%"></i></div>
      </div>`;
    }).join('');

    const tele = curSpec.category === 'MELEE'
      ? `<span>伤害 <b>${curSpec.damage}</b></span><span>移速 <b>${Math.round((curSpec.mobilityBase || 1) * 100)}%</b></span>`
      : `<span>单发 <b>${cmpSpec.damage}</b></span>
         <span>射速 <b>${cmpSpec.rpm} RPM</b></span>
         <span>弹匣 <b>${cmpSpec.magSize}</b></span>
         <span>开镜 <b>${Math.round((cmpSpec.ads?.inTime || 0.14) * 1000)}ms</b></span>
         <span>换弹 <b>${cmpSpec.reloadTime}s</b></span>`;

    el.innerHTML = `<div class="gs2-tele-row">${tele}</div><div class="gs2-bars">${bars}</div>`;
  }

  _renderRight() {
    const body = this.root.querySelector('#gs2-rbody');
    if (!body) return;
    const w = WEAPON_DATA[this.weaponId];

    if (this.rightTab === 'cosmetic') {
      const curSkin = this.store.get('loadout.skin') || 'default';
      const curCamo = this._currentCamo()?.pattern || 'default';
      const skinsHtml = Object.values(WEAPON_SKINS).map((s) => {
        const owned = this.store.ownsCosmetic?.(s) ?? (s.price === 0);
        return `<button type="button" class="gs2-cos-card${curSkin === s.id ? ' on' : ''}${owned ? '' : ' locked'}"
          data-gs="skin:${s.id}" ${owned ? '' : 'disabled'}>
          <span class="gs2-swatch" style="background:linear-gradient(135deg,${s.swatch[0]},${s.swatch[1]})"></span>
          <b>${s.name}</b><small>${curSkin === s.id ? '已装备' : (owned ? '点击装配' : `${s.price}币`)}</small>
        </button>`;
      }).join('');

      const camosHtml = [
        `<button type="button" class="gs2-camo-pill${curCamo === 'default' ? ' on' : ''}" data-gs="camo:default">原厂默认</button>`,
        ...CAMO_LIST.map((p) =>
          `<button type="button" class="gs2-camo-pill${curCamo === p ? ' on' : ''}" data-gs="camo:${p}">
            <i style="${camoChipStyle({ pattern: p, seed: 37 }, 0x6c7a89)}"></i>${CAMO_NAME[p]}
          </button>`
        ),
      ].join('');

      body.innerHTML = `
        <div class="gs2-sec-h">高光武器皮肤（全局生效 · 与迷彩完美融合）</div>
        <div class="gs2-cos-grid">${skinsHtml}</div>
        <div class="gs2-sec-h">专属程序化迷彩（本枪独立）</div>
        <div class="gs2-camo-grid">${camosHtml}</div>`;
      return;
    }

    if (w?.category === 'MELEE') {
      body.innerHTML = `<div class="gs2-empty">近战冷兵器无需改装配件，可切换至「皮肤与迷彩」定制锻造刀刃涂装。</div>`;
      return;
    }

    const cat = getWeaponCatalog(this.weaponId);
    const att = this._currentAttach();
    const lv = this.store.getWeaponLevel?.(this.weaponId) ?? 1;

    const slotPills = SLOT_DEFS.map((def) => {
      const equippedId = att[def.id];
      const slotOpts = Object.values(cat?.slots?.[def.id]?.options || {});
      const eqOpt = equippedId && slotOpts.find((o) => o.id === equippedId);
      return `<button type="button" class="gs2-slot-pill${this.activeSlot === def.id ? ' on' : ''}${eqOpt ? ' has' : ''}" data-gs="slot:${def.id}">
        <b>${def.name}</b><span>${eqOpt ? eqOpt.name : '原厂'}</span>
      </button>`;
    }).join('');

    const opts = Object.values(cat?.slots?.[this.activeSlot]?.options || {});
    const curOpt = att[this.activeSlot] || null;
    const optCards = [
      `<button type="button" class="gs2-opt${!curOpt ? ' on' : ''}" data-gs="opt:${this.activeSlot}:none" data-gs-hover="${this.activeSlot}:none">
        <div class="gs2-opt-h"><b>原厂配置</b><span>${!curOpt ? '已装备' : '还原'}</span></div>
        <small>保持出厂平衡数值，无额外惩罚</small>
      </button>`,
      ...opts.map((o) => {
        const locked = (o.unlockLevel ?? 1) > lv;
        const active = curOpt === o.id;
        const chips = (o.chips || []).map((c) => {
          const txt = c.text || `${c.label || ''}${c.pct ? (c.good ? ` +${c.pct}%` : ` -${c.pct}%`) : ''}`;
          return `<em class="${c.good ? 'up' : 'dn'}">${txt}</em>`;
        }).join('');
        return `<button type="button" class="gs2-opt${active ? ' on' : ''}${locked ? ' locked' : ''}"
          data-gs="opt:${this.activeSlot}:${o.id}" data-gs-hover="${this.activeSlot}:${o.id}" ${locked ? 'disabled' : ''}>
          <div class="gs2-opt-h"><b>${o.name}</b><span>${active ? '已装备' : (locked ? `Lv.${o.unlockLevel}解锁` : '装配')}</span></div>
          <div class="gs2-chips">${chips}</div>
        </button>`;
      }),
    ].join('');

    body.innerHTML = `
      <div class="gs2-slots">${slotPills}</div>
      <div class="gs2-sec-h">选择配件（悬停可预览属性变化）</div>
      <div class="gs2-opts">${optCards}</div>`;
  }
}
