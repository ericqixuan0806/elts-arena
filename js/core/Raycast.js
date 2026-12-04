/**
 * Raycast —— 手写射线 / AABB 求交（不用 three 的 Raycaster）
 * ------------------------------------------------------------------
 * 为什么不用 THREE.Raycaster：
 *   场景里的碰撞体本来就是纯数字 AABB，用 Raycaster 要先给每个盒子建
 *   Mesh + BVH，反而更重；而子弹只需要「最近命中是谁、距离多少」。
 *   这里 88 个盒子 × 每发一次 slab 测试，开销可以忽略。
 *
 * 返回沿射线方向的距离 t（米），未命中返回 null。
 */

const EPS = 1e-8;

/**
 * @param {{x:number,y:number,z:number}} origin
 * @param {{x:number,y:number,z:number}} dir  必须是单位向量
 * @param {{min:{x,y,z}, max:{x,y,z}}} box
 * @param {number} maxDist
 * @returns {number|null}
 */
export function rayAABB(origin, dir, box, maxDist = Infinity) {
  let tmin = 0;
  let tmax = maxDist;

  for (const axis of ['x', 'y', 'z']) {
    const o = origin[axis];
    const d = dir[axis];
    const lo = box.min[axis];
    const hi = box.max[axis];

    if (Math.abs(d) < EPS) {
      if (o < lo || o > hi) return null; // 平行且在板外
      continue;
    }

    const inv = 1 / d;
    let t1 = (lo - o) * inv;
    let t2 = (hi - o) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }

    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  return tmin;
}

/** 命中点的粗略法线（用于火花朝向）：取入射轴里绝对值最大的那一维 */
export function hitNormal(dir, box, point) {
  const candidates = [
    { axis: 'x', value: dir.x > 0 ? -1 : 1, dist: Math.abs(point.x - (dir.x > 0 ? box.min.x : box.max.x)) },
    { axis: 'y', value: dir.y > 0 ? -1 : 1, dist: Math.abs(point.y - (dir.y > 0 ? box.min.y : box.max.y)) },
    { axis: 'z', value: dir.z > 0 ? -1 : 1, dist: Math.abs(point.z - (dir.z > 0 ? box.min.z : box.max.z)) },
  ];
  candidates.sort((a, b) => a.dist - b.dist);
  const n = { x: 0, y: 0, z: 0 };
  n[candidates[0].axis] = candidates[0].value;
  return n;
}
