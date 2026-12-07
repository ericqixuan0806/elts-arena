/**
 * Atmosphere — 物理大气散射天空、体积感云层、远景战场天际线与空气微粒。
 */
import * as THREE from 'three';
import { environmentForTheme } from './VisualAssets.js';

const SKY_VERTEX = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKY_FRAGMENT = /* glsl */`
  precision highp float;
  varying vec3 vDir;
  uniform vec3 uTop;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uTime;
  uniform float uCloud;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }
  float fbm(vec2 p) {
    float v = 0.0, a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 5; i++) {
      v += a * noise(p);
      p = rot * p * 2.04 + vec2(17.1, 31.7);
      a *= 0.5;
    }
    return v;
  }

  void main() {
    vec3 d = normalize(vDir);
    vec3 sunDir = normalize(uSunDir);

    // 物理感天顶-地平线-地面过渡
    float up = clamp(d.y, 0.0, 1.0);
    float down = clamp(-d.y, 0.0, 1.0);
    vec3 col = mix(uHorizon, uTop, pow(up, 0.58));
    col = mix(col, uGround, smoothstep(0.0, 0.35, down));

    // Mie 前向散射 + 太阳炽热日盘（HDR > 1.0，触发真实 Bloom 与体积光）
    float sunDot = max(dot(d, sunDir), 0.0);
    float mieWide = pow(sunDot, 6.0) * 0.22;
    float mieTight = pow(sunDot, 42.0) * 0.45 + pow(sunDot, 260.0) * 1.15;
    float disc = smoothstep(0.99935, 0.99982, sunDot);
    col += uSunColor * (mieWide + mieTight + disc * 7.5);

    // 体积感多层云（定向导数产生太阳银边 Silver Lining 与云底阴影）
    if (d.y > 0.015) {
      vec2 uv = d.xz / max(d.y + 0.08, 0.12);
      vec2 wind = vec2(uTime * 0.0022, uTime * 0.0009);
      float n1 = fbm(uv * 0.55 + wind);
      float n2 = fbm(uv * 1.25 - wind * 0.6 + vec2(4.2, 9.1));
      float density = smoothstep(0.49, 0.78, n1 * 0.72 + n2 * 0.28);
      density *= smoothstep(0.015, 0.19, d.y) * uCloud;

      // 沿太阳方向的密度梯度，模拟云层自阴影
      vec2 sunStep = sunDir.xz / max(sunDir.y + 0.2, 0.3) * 0.08;
      float nSun = fbm((uv + sunStep) * 0.55 + wind);
      float selfShadow = clamp(0.55 + (n1 - nSun) * 2.8, 0.22, 1.0);

      vec3 cloudDark = mix(uHorizon * 0.68, uTop * 0.72, 0.4);
      vec3 cloudLit = uHorizon * 0.96 + uSunColor * (0.28 + pow(sunDot, 7.0) * 0.75);
      vec3 cloudCol = mix(cloudDark, cloudLit, selfShadow);
      col = mix(col, cloudCol, density * 0.72);
    }

    // 地平线大气薄雾辉光
    float horizonGlow = pow(1.0 - abs(d.y), 10.0);
    col += uHorizon * horizonGlow * 0.22;

    gl_FragColor = vec4(col, 1.0);
  }
`;

const DUST_VERTEX = /* glsl */`
  attribute float aSize;
  attribute float aPhase;
  uniform float uTime;
  uniform float uPixelRatio;
  varying float vFade;
  varying float vTwinkle;
  void main() {
    vec3 p = position;
    p.x += sin(uTime * 0.19 + aPhase) * 0.55;
    p.z += cos(uTime * 0.15 + aPhase * 1.7) * 0.45;
    p.y += sin(uTime * 0.27 + aPhase * 2.1) * 0.22;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp(aSize * uPixelRatio * (105.0 / max(1.0, -mv.z)), 1.0, 9.0);
    vFade = smoothstep(58.0, 5.0, -mv.z);
    vTwinkle = 0.65 + 0.35 * sin(uTime * 1.4 + aPhase * 3.1);
  }
`;

const DUST_FRAGMENT = /* glsl */`
  precision mediump float;
  uniform vec3 uColor;
  varying float vFade;
  varying float vTwinkle;
  void main() {
    vec2 p = gl_PointCoord - 0.5;
    float r = length(p);
    float a = smoothstep(0.5, 0.04, r) * 0.28 * vFade * vTwinkle;
    if (a < 0.004) discard;
    gl_FragColor = vec4(uColor * (1.0 + (1.0 - r * 2.0) * 0.6), a);
  }
`;

const RAIN_VERTEX = /* glsl */`
  attribute vec3 aOffset;
  attribute float aSpeed;
  uniform float uTime;
  varying float vAlpha;
  varying vec2 vUv;

  void main() {
    vUv = uv;
    vec3 box = vec3(34.0, 18.0, 34.0);
    vec3 wind = vec3(1.6, -24.0 * aSpeed, 0.8);
    vec3 rel = mod(aOffset + wind * uTime - cameraPosition + box * 0.5, box) - box * 0.5;
    vec3 center = cameraPosition + rel;

    // 限制最低高度在地面之上
    float groundFade = smoothstep(-0.5, 1.2, center.y);
    float dist = length(rel.xz);
    float distFade = 1.0 - smoothstep(10.0, 17.0, dist);
    vAlpha = groundFade * distFade * 0.36;

    // 水平圆柱面朝向相机并沿风向倾斜（7°~10°）
    vec3 toCam = normalize(vec3(cameraPosition.x - center.x, 0.0, cameraPosition.z - center.z) + vec3(0.0001));
    vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
    vec3 upDir = normalize(vec3(-0.14, 1.0, -0.06));

    vec3 worldPos = center + right * (position.x * 0.006) + upDir * (position.y * 1.32);
    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const RAIN_FRAGMENT = /* glsl */`
  precision mediump float;
  uniform vec3 uColor;
  varying float vAlpha;
  varying vec2 vUv;
  void main() {
    float edgeX = 1.0 - abs(vUv.x - 0.5) * 2.0;
    float edgeY = smoothstep(0.0, 0.25, vUv.y) * smoothstep(1.0, 0.65, vUv.y);
    float a = edgeX * edgeY * vAlpha * 0.42;
    if (a < 0.003) discard;
    gl_FragColor = vec4(uColor, a);
  }
`;

export class Atmosphere {
  constructor(world) {
    this.world = world;
    this.time = 0;
    this.quality = 'high';
    this.skyline = null;
    this.rain = null;
    this.rainMaterial = null;
  }

  build(theme) {
    const world = this.world;
    this.dispose();
    world.scene.environment = environmentForTheme(theme, world.mapId, world.renderer || null);

    const top = new THREE.Color(theme.sky).offsetHSL(0.01, 0.05, -0.14).multiplyScalar(0.84);
    const horizon = new THREE.Color(theme.fog).multiplyScalar(0.96);
    const ground = new THREE.Color(theme.hemiGround).multiplyScalar(0.45);
    const sunColor = new THREE.Color(theme.sun);
    const sunDir = world.sun.position.clone().normalize();

    this.skyMaterial = new THREE.ShaderMaterial({
      vertexShader: SKY_VERTEX,
      fragmentShader: SKY_FRAGMENT,
      uniforms: {
        uTop: { value: top },
        uHorizon: { value: horizon },
        uGround: { value: ground },
        uSunColor: { value: sunColor },
        uSunDir: { value: sunDir },
        uTime: { value: this.time },
        uCloud: { value: world.mapId === 'shipment' ? 0.85 : 0.62 },
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: true,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(240, 40, 24), this.skyMaterial);
    this.sky.renderOrder = -1000;
    this.sky.frustumCulled = false;
    world.root.add(this.sky);
    world.meshes.push(this.sky);

    // 远景 3D 战场天际线剪影环（InstancedMesh 零性能压力，消除边界虚空感）
    this._buildSkyline(theme);

    // GPU 倾斜雨丝系统（仅在雨天地图启用，如 shipment）
    if (world.mapId === 'shipment') {
      this._buildRain(theme);
    }

    // 空气悬浮光尘粒子
    const count = 280;
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    let seed = 918273;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (rnd() * 2 - 1) * Math.min(world.wallX, 48);
      positions[i * 3 + 1] = 0.35 + rnd() * 9.5;
      positions[i * 3 + 2] = (rnd() * 2 - 1) * Math.min(world.wallZ, 48);
      sizes[i] = 0.7 + rnd() * 1.9;
      phases[i] = rnd() * Math.PI * 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    this.dustMaterial = new THREE.ShaderMaterial({
      vertexShader: DUST_VERTEX,
      fragmentShader: DUST_FRAGMENT,
      uniforms: {
        uTime: { value: this.time },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
        uColor: { value: new THREE.Color(theme.sun).multiplyScalar(0.95) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
      toneMapped: true,
    });
    this.dust = new THREE.Points(geo, this.dustMaterial);
    this.dust.frustumCulled = false;
    world.root.add(this.dust);
    world.meshes.push(this.dust);
    this.setQuality(this.quality);
  }

  _buildRain(theme) {
    const world = this.world;
    const maxCount = 1600;
    const base = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.attributes.position = base.attributes.position;
    geo.attributes.uv = base.attributes.uv;

    const offsets = new Float32Array(maxCount * 3);
    const speeds = new Float32Array(maxCount);
    let seed = 7331;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < maxCount; i++) {
      offsets[i * 3] = (rnd() - 0.5) * 34;
      offsets[i * 3 + 1] = rnd() * 18;
      offsets[i * 3 + 2] = (rnd() - 0.5) * 34;
      speeds[i] = 0.82 + rnd() * 0.38;
    }
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    geo.setAttribute('aSpeed', new THREE.InstancedBufferAttribute(speeds, 1));
    geo.instanceCount = maxCount;

    this.rainMaterial = new THREE.ShaderMaterial({
      vertexShader: RAIN_VERTEX,
      fragmentShader: RAIN_FRAGMENT,
      uniforms: {
        uTime: { value: this.time },
        uColor: { value: new THREE.Color(theme.sun || 0xd6e6ff).lerp(new THREE.Color(0xffffff), 0.35) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      toneMapped: true,
    });
    this.rain = new THREE.Mesh(geo, this.rainMaterial);
    this.rain.frustumCulled = false;
    this.rain.renderOrder = 4;
    world.root.add(this.rain);
    world.meshes.push(this.rain);
  }

  _buildSkyline(theme) {
    const world = this.world;
    const count = 88;
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const isNightPort = world.mapId === 'shipment';
    const baseCol = isNightPort
      ? new THREE.Color(0x142234)
      : new THREE.Color(theme.fog).lerp(new THREE.Color(theme.wall || 0x444c56), 0.35);
    const fogCol = new THREE.Color(isNightPort ? 0x223850 : theme.fog);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uBaseColor: { value: baseCol },
        uFogColor: { value: fogCol },
        uNight: { value: isNightPort ? 1.0 : 0.0 },
      },
      vertexShader: /* glsl */`
        varying vec3 vWp;
        varying float vLocalY;
        varying float vDist;
        void main() {
          vLocalY = position.y;
          vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
          vWp = wp.xyz;
          vec4 mv = viewMatrix * wp;
          vDist = -mv.z;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        precision mediump float;
        uniform vec3 uBaseColor;
        uniform vec3 uFogColor;
        uniform float uNight;
        varying vec3 vWp;
        varying float vLocalY;
        varying float vDist;
        float skyHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        void main() {
          vec3 col = mix(uBaseColor, uFogColor, 0.55);
          if (uNight > 0.5) {
            // 按楼层 3.4m / 开间 2.6m 排布的真实窗格：窗框留缝，亮灯比例 ~28%，亮度与色温逐窗不同
            vec2 g = vec2((vWp.x + vWp.z) / 2.6, vWp.y / 3.4);
            vec2 cell = floor(g);
            vec2 f = fract(g);
            float pane = step(0.20, f.x) * step(f.x, 0.74) * step(0.30, f.y) * step(f.y, 0.80);
            // 远处窗格小于像素时退化为平均覆盖率，杜绝摩尔纹与闪烁
            float aa = clamp(1.0 - max(fwidth(g.x), fwidth(g.y)) * 1.6, 0.0, 1.0);
            pane = mix(0.27, pane, aa);
            float lit = step(0.72, skyHash(cell)) * step(1.5, vWp.y) * step(vLocalY, 0.44);
            float level = 0.25 + 0.75 * skyHash(cell + 3.3);
            vec3 winCol = mix(vec3(1.0, 0.66, 0.34), vec3(0.62, 0.82, 1.0), step(0.62, skyHash(cell + 7.1)));
            float beacon = step(0.485, vLocalY) * step(0.84, skyHash(floor(vWp.xz * 0.18)));
            col += winCol * pane * lit * level * 0.55 + vec3(1.0, 0.12, 0.08) * beacon * 1.4;
          }
          // 底部融入地平线雾气，顶部保留清晰暗影轮廓
          float hFade = smoothstep(-2.0, 14.0, vWp.y);
          col = mix(uFogColor, col, 0.35 + 0.65 * hFade);
          gl_FragColor = vec4(col, 1.0);
        }
      `,
      fog: false,
      toneMapped: false,
    });
    const inst = new THREE.InstancedMesh(boxGeo, mat, count);
    inst.castShadow = false;
    inst.receiveShadow = false;
    inst.frustumCulled = false;

    const dummy = new THREE.Object3D();
    let seed = 424242 + (world.mapId ? world.mapId.length * 131 : 0);
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + (rnd() - 0.5) * 0.04;
      const dist = 92 + rnd() * 58;
      const w = 7 + rnd() * 16;
      const d = 7 + rnd() * 14;
      const h = world.mapId === 'desert' ? (8 + rnd() * 20) : (12 + rnd() * 38);
      dummy.position.set(Math.cos(angle) * dist, h * 0.5 - 2.0, Math.sin(angle) * dist);
      dummy.rotation.set(0, -angle + (rnd() - 0.5) * 0.3, 0);
      dummy.scale.set(w, h, d);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    world.root.add(inst);
    world.meshes.push(inst);
    this.skyline = inst;
  }

  setQuality(quality) {
    this.quality = quality;
    if (this.dust) {
      const count = quality === 'cinematic' ? 280 : quality === 'high' ? 190 : quality === 'balanced' ? 100 : 0;
      this.dust.geometry.setDrawRange(0, count);
      this.dust.visible = count > 0;
    }
    if (this.skyline) {
      this.skyline.visible = quality !== 'performance';
    }
    if (this.rain) {
      const rCount = quality === 'cinematic' ? 1600 : quality === 'high' ? 1050 : quality === 'balanced' ? 480 : 0;
      this.rain.geometry.instanceCount = rCount;
      this.rain.visible = rCount > 0;
    }
  }

  update(dt, camera) {
    this.time += Math.min(dt, 0.05);
    if (this.skyMaterial) this.skyMaterial.uniforms.uTime.value = this.time;
    if (this.dustMaterial) this.dustMaterial.uniforms.uTime.value = this.time;
    if (this.rainMaterial) this.rainMaterial.uniforms.uTime.value = this.time;
    if (this.sky && camera) this.sky.position.copy(camera.position);
  }

  dispose() {
    if (this.sky) {
      this.sky.geometry.dispose();
      this.sky.material.dispose();
    }
    if (this.dust) {
      this.dust.geometry.dispose();
      this.dust.material.dispose();
    }
    if (this.skyline) {
      this.skyline.geometry.dispose();
      this.skyline.material.dispose();
    }
    if (this.rain) {
      this.rain.geometry.dispose();
      this.rain.material.dispose();
    }
    this.sky = this.dust = this.skyline = this.rain = this.skyMaterial = this.dustMaterial = this.rainMaterial = null;
  }
}
