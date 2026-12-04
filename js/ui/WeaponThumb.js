/**
 * WeaponThumb —— 武器 3D 缩略图（dataURL 缓存）
 * ------------------------------------------------------------------
 * 需求：商店 / 背包的武器卡上，名字旁边直接看到这把枪的模型，
 * 玩家不用再靠 "AR / SMG" 两个字母猜哪把是哪把。
 *
 * 实现：一个小 WebGL 离屏渲染器（200×100，透明底），对每把枪
 * buildWeaponModelFor 建模 → 侧 3/4 视角渲染一帧 → toDataURL。
 * 结果按 武器 id + 迷彩 缓存，同一次会话只渲染一次；
 * 玩家在枪匠换过迷彩后 key 变化，自动重渲。
 *
 * 上下文管理：整个应用只保留这一个离屏 context（主游戏 / 枪匠预览
 * 各有自己的），dispose 由调用方在不需要时调用（大厅常驻，可不调）。
 */
import * as THREE from 'three';
import { buildWeaponModelFor } from '../game/Weapons.js';

let renderer = null;
const cache = new Map();
const W = 200;
const H = 100;

function ensureRenderer() {
  if (renderer) return renderer;
  // v0.12.31：缩略图只有 200×100，关掉 MSAA（antialias）省掉一半光栅化开销；
  // preserveDrawingBuffer 必须保留 —— toDataURL 要在 render 之后读回像素。
  renderer = new THREE.WebGLRenderer({
    antialias: false, alpha: true, preserveDrawingBuffer: true,
    powerPreference: 'low-power',
  });
  renderer.setClearColor(0x000000, 0);
  renderer.setSize(W, H, false);
  renderer.setPixelRatio(1);
  return renderer;
}

function disposeGroup(root) {
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    for (const m of mats) m.dispose();
  });
}

/** 缓存键：武器 id + 迷彩（换迷彩后自动重渲） */
export function weaponThumbKey(spec) {
  const camo = spec?.model?.camo;
  return `${spec?.id}|${camo?.pattern || '-'}|${camo?.seed ?? '-'}`;
}

/**
 * v0.12.31：只取缓存，不渲染。
 * 商城 / 军械库一次要画 20 把枪，同步渲染会阻塞主线程十几秒（表现为"点商城没反应 / 白屏"）。
 * 面板先用这个拿已有图，没图的格子交给 Lobby 的懒加载队列逐帧补。
 */
export function weaponThumbCached(spec) {
  if (!spec?.model) return '';
  return cache.get(weaponThumbKey(spec)) || '';
}

/**
 * 渲染一把枪的侧 3/4 缩略图。
 * @param {object} spec 武器 spec（WEAPON_DATA 条目或 resolveWeapon 结果均可）
 * @returns {string} PNG dataURL（透明底）
 */
export function weaponThumbURL(spec) {
  if (!spec?.model) return '';
  const key = weaponThumbKey(spec);
  const hit = cache.get(key);
  if (hit) return hit;

  const r = ensureRenderer();
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xe6f0ff, 0x3a4a58, 2.1));
  const key1 = new THREE.DirectionalLight(0xffffff, 2.5);
  key1.position.set(2.5, 3.2, 4);
  scene.add(key1);
  const rim = new THREE.DirectionalLight(0x6ea8ff, 0.85);
  rim.position.set(-3, 1.2, -2.4);
  scene.add(rim);

  const group = buildWeaponModelFor(spec).group;
  const box = new THREE.Box3().setFromObject(group);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  group.position.sub(center);
  // 侧 3/4 视角：枪口朝左，稍微俯视，和枪匠预览观感一致
  group.rotation.y = Math.PI / 2 + 0.42;
  group.rotation.x = 0.1;
  scene.add(group);

  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const fov = 26;
  // v0.12.8：模型放大 1.5 倍 —— 取景距离从 1.22 倍收紧到 0.82 倍（1/1.5）
  const dist = (maxDim / 2) / Math.tan((fov * Math.PI / 180) / 2) * 0.82;
  const camera = new THREE.PerspectiveCamera(fov, W / H, 0.02, 30);
  camera.position.set(0, size.y * 0.22, dist);
  camera.lookAt(0, 0, 0);

  r.render(scene, camera);
  const url = r.domElement.toDataURL('image/png');

  disposeGroup(group);
  scene.remove(group);
  cache.set(key, url);
  return url;
}

/** 测试 / 内存清理用：清掉缓存与离屏渲染器 */
export function disposeWeaponThumbs() {
  cache.clear();
  if (renderer) {
    renderer.dispose();
    renderer.forceContextLoss?.();
    renderer = null;
  }
}
