/**
 * CinematicRenderer — 次世代电影级 HDR 后期管线 2.0（零外部依赖）。
 * HDR Scene → 边缘感知双边 SSAO → 屏幕空间丁达尔体积光(God Rays) →
 * 防闪烁多尺度 Bloom + 变形光晕(Anamorphic Flare) → AgX/Filmic 色彩分级 + FXAA + CAS 锐化。
 */
import * as THREE from 'three';

const VERT = /* glsl */`
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const BRIGHT_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tInput;
  uniform vec2 uTexel;
  uniform float uThreshold;
  uniform float uKnee;

  float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
  vec3 karisSample(vec2 uv) {
    vec3 c = texture2D(tInput, uv).rgb;
    return c / (1.0 + luma(c));
  }

  void main() {
    vec3 c = karisSample(vUv + uTexel * vec2(-0.5, -0.5));
    c += karisSample(vUv + uTexel * vec2(0.5, -0.5));
    c += karisSample(vUv + uTexel * vec2(-0.5, 0.5));
    c += karisSample(vUv + uTexel * vec2(0.5, 0.5));
    c *= 0.25;
    // 还原局部 HDR 权重
    c /= max(1.0 - luma(c), 0.15);

    float br = max(c.r, max(c.g, c.b));
    float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
    soft = soft * soft / (4.0 * uKnee + 0.0001);
    float contribution = max(soft, br - uThreshold) / max(br, 0.0001);
    gl_FragColor = vec4(c * contribution, 1.0);
  }
`;

const DOWN_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tInput;
  uniform vec2 uTexel;
  void main() {
    vec3 c = texture2D(tInput, vUv + uTexel * vec2(-0.5, -0.5)).rgb;
    c += texture2D(tInput, vUv + uTexel * vec2(0.5, -0.5)).rgb;
    c += texture2D(tInput, vUv + uTexel * vec2(-0.5, 0.5)).rgb;
    c += texture2D(tInput, vUv + uTexel * vec2(0.5, 0.5)).rgb;
    gl_FragColor = vec4(c * 0.25, 1.0);
  }
`;

const BLUR_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tInput;
  uniform vec2 uDirection;
  void main() {
    vec3 c = texture2D(tInput, vUv).rgb * 0.227027;
    c += texture2D(tInput, vUv + uDirection * 1.384615).rgb * 0.316216;
    c += texture2D(tInput, vUv - uDirection * 1.384615).rgb * 0.316216;
    c += texture2D(tInput, vUv + uDirection * 3.230769).rgb * 0.070270;
    c += texture2D(tInput, vUv - uDirection * 3.230769).rgb * 0.070270;
    gl_FragColor = vec4(c, 1.0);
  }
`;

const AO_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tDepth;
  uniform vec2 uResolution;
  uniform float uNear;
  uniform float uFar;

  float viewZ(float depth) { return (uNear * uFar) / ((uFar - uNear) * depth - uFar); }
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

  void main() {
    float depth = texture2D(tDepth, vUv).x;
    if (depth >= 0.99998) { gl_FragColor = vec4(1.0); return; }
    float z = viewZ(depth);
    float aspect = uResolution.x / max(1.0, uResolution.y);
    vec2 radius = vec2(0.016, 0.016 * aspect) * clamp(4.2 / max(1.0, -z), 0.32, 2.8);
    float spin = hash(gl_FragCoord.xy) * 6.283185;
    float occ = 0.0;

    for (int i = 0; i < 12; i++) {
      float a = float(i) * 2.399963 + spin;
      float r = (float(i) + 0.5) / 12.0;
      vec2 uv = vUv + vec2(cos(a), sin(a)) * radius * (0.25 + r * 0.85);
      float sd = texture2D(tDepth, clamp(uv, vec2(0.001), vec2(0.999))).x;
      float sz = viewZ(sd);
      float dz = sz - z;
      float range = 1.0 - smoothstep(0.18, 1.85, abs(dz));
      occ += smoothstep(0.022, 0.36, dz) * range;
    }
    float ao = clamp(1.0 - occ * 0.088, 0.28, 1.0);
    gl_FragColor = vec4(vec3(ao), 1.0);
  }
`;

/** 边缘感知双边模糊：保留墙角与物体轮廓锐度，消除 SSAO 噪点与渗色 */
const AO_BLUR_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tAO;
  uniform sampler2D tDepth;
  uniform vec2 uDirection;
  uniform float uNear;
  uniform float uFar;

  float viewZ(float depth) { return (uNear * uFar) / ((uFar - uNear) * depth - uFar); }

  void main() {
    float centerDepth = viewZ(texture2D(tDepth, vUv).x);
    float sum = texture2D(tAO, vUv).r * 0.28;
    float wSum = 0.28;

    for (int i = -2; i <= 2; i++) {
      if (i == 0) continue;
      vec2 uv = clamp(vUv + uDirection * float(i) * 1.35, vec2(0.001), vec2(0.999));
      float d = viewZ(texture2D(tDepth, uv).x);
      float w = exp(-abs(d - centerDepth) * 1.8) * (0.24 - abs(float(i)) * 0.05);
      sum += texture2D(tAO, uv).r * w;
      wSum += w;
    }
    gl_FragColor = vec4(vec3(sum / max(wSum, 0.0001)), 1.0);
  }
`;

/** 屏幕空间太阳体积光（God Rays / Crepuscular Rays） */
const GODRAYS_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tDepth;
  uniform vec2 uSunPos;
  uniform float uSunVis;
  uniform vec3 uSunColor;
  uniform float uAspect;

  void main() {
    if (uSunVis <= 0.001) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }

    vec2 delta = (vUv - uSunPos);
    vec2 aspectDelta = vec2(delta.x * uAspect, delta.y);
    float sunDist = length(aspectDelta);
    if (sunDist > 1.35) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }

    const int SAMPLES = 24;
    vec2 stepUv = delta * (0.86 / float(SAMPLES));
    vec2 coord = vUv;
    float illuminationDecay = 1.0;
    float accum = 0.0;

    for (int i = 0; i < SAMPLES; i++) {
      coord -= stepUv;
      if (coord.x < 0.0 || coord.x > 1.0 || coord.y < 0.0 || coord.y > 1.0) break;
      float d = texture2D(tDepth, coord).x;
      // 仅天空像素（未被建筑遮挡）贡献体积光
      float skyMask = step(0.99975, d);
      accum += skyMask * illuminationDecay;
      illuminationDecay *= 0.945;
    }

    accum /= float(SAMPLES);
    float radialFade = exp(-sunDist * 2.35);
    vec3 rayCol = uSunColor * accum * radialFade * uSunVis * 0.72;
    gl_FragColor = vec4(rayCol, 1.0);
  }
`;

const FINAL_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tDiffuse;
  uniform sampler2D tBloom0;
  uniform sampler2D tBloom1;
  uniform sampler2D tBloom2;
  uniform sampler2D tBloom3;
  uniform sampler2D tAO;
  uniform sampler2D tGodRays;
  uniform vec2 uResolution;
  uniform float uTime;
  uniform float uExposure;
  uniform float uBloomStrength;
  uniform float uUseAO;
  uniform float uUseRays;
  uniform float uGrain;
  uniform float uFxaa;
  uniform float uSharpness;
  uniform float uChroma;

  float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

  vec3 fxaa(sampler2D tex, vec2 uv, vec2 rcp) {
    vec3 rgbNW = texture2D(tex, uv + vec2(-1.0, -1.0) * rcp).rgb;
    vec3 rgbNE = texture2D(tex, uv + vec2(1.0, -1.0) * rcp).rgb;
    vec3 rgbSW = texture2D(tex, uv + vec2(-1.0, 1.0) * rcp).rgb;
    vec3 rgbSE = texture2D(tex, uv + vec2(1.0, 1.0) * rcp).rgb;
    vec3 rgbM  = texture2D(tex, uv).rgb;
    float lNW = luma(rgbNW), lNE = luma(rgbNE), lSW = luma(rgbSW), lSE = luma(rgbSE), lM = luma(rgbM);
    float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
    float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
    if (lMax - lMin < max(0.025, lMax * 0.11)) return rgbM;
    vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), ((lNW + lSW) - (lNE + lSE)));
    float reduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
    float inv = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
    dir = clamp(dir * inv, vec2(-6.0), vec2(6.0)) * rcp;
    vec3 a = 0.5 * (texture2D(tex, uv - dir * (1.0 / 6.0)).rgb + texture2D(tex, uv + dir * (1.0 / 6.0)).rgb);
    vec3 b = a * 0.5 + 0.25 * (texture2D(tex, uv - dir * 0.5).rgb + texture2D(tex, uv + dir * 0.5).rgb);
    float lb = luma(b);
    return (lb < lMin || lb > lMax) ? a : b;
  }

  // AgX-inspired 电影级色调映射：高光自然滚落退饱和，色彩层次极佳
  vec3 agxTonemap(vec3 val) {
    const mat3 agx_mat = mat3(
      0.842479062253094, 0.0423282422610123, 0.0423756549057051,
      0.0784335999999992, 0.878468636469772, 0.0784336,
      0.0792237451477643, 0.0791661274605434, 0.879142973793104
    );
    const mat3 agx_mat_inv = mat3(
      1.19687900512017, -0.0528968517574562, -0.0529716355144438,
      -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
      -0.0990297440797205, -0.0989611768448433, 1.15107367264116
    );
    val = max(val, vec3(1e-6));
    val = agx_mat * val;
    val = clamp((log2(val) + 12.47393) / 16.5, 0.0, 1.0);
    vec3 x2 = val * val;
    vec3 x4 = x2 * x2;
    val = 15.5 * x4 * x2 - 40.14 * x4 * val + 31.96 * x4 - 6.868 * x2 * val + 0.4298 * x2 + 0.1191 * val - 0.00232;
    val = agx_mat_inv * val;
    return clamp(val, 0.0, 1.0);
  }

  vec3 linearToSrgb(vec3 c) {
    return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
  }

  float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

  void main() {
    vec2 p = vUv - 0.5;
    float r2 = dot(p, p);
    vec2 uv = 0.5 + p * (1.0 + r2 * 0.005);
    vec2 rcp = 1.0 / uResolution;

    vec3 color = uFxaa > 0.5 ? fxaa(tDiffuse, uv, rcp) : texture2D(tDiffuse, uv).rgb;

    // 极克制的径向光学色差（仅画面边缘生效，不糊准星）
    if (uChroma > 0.0001) {
      vec2 shift = p * r2 * uChroma;
      float rCh = texture2D(tDiffuse, clamp(uv + shift, vec2(0.001), vec2(0.999))).r;
      float bCh = texture2D(tDiffuse, clamp(uv - shift, vec2(0.001), vec2(0.999))).b;
      color.r = mix(color.r, rCh, 0.55);
      color.b = mix(color.b, bCh, 0.55);
    }

    // 自适应微锐化（CAS 风格）
    if (uSharpness > 0.001) {
      vec3 soft = texture2D(tDiffuse, uv + vec2(1.0, 0.0) * rcp).rgb;
      soft += texture2D(tDiffuse, uv - vec2(1.0, 0.0) * rcp).rgb;
      soft += texture2D(tDiffuse, uv + vec2(0.0, 1.0) * rcp).rgb;
      soft += texture2D(tDiffuse, uv - vec2(0.0, 1.0) * rcp).rgb;
      color = max(vec3(0.0), color + (color - soft * 0.25) * uSharpness);
    }

    // 双边过滤 SSAO 接触阴影
    float ao = texture2D(tAO, vUv).r;
    color *= mix(1.0, ao, uUseAO * 0.56);

    // 多尺度 Bloom + 宽银幕水平变形光晕 (Anamorphic Flare)
    vec3 bloom = texture2D(tBloom0, vUv).rgb * 0.34;
    bloom += texture2D(tBloom1, vUv).rgb * 0.28;
    bloom += texture2D(tBloom2, vUv).rgb * 0.23;
    bloom += texture2D(tBloom3, vUv).rgb * 0.15;

    vec3 anamorphic = (
      texture2D(tBloom2, clamp(vUv + vec2(0.032, 0.0), vec2(0.001), vec2(0.999))).rgb +
      texture2D(tBloom2, clamp(vUv - vec2(0.032, 0.0), vec2(0.001), vec2(0.999))).rgb +
      texture2D(tBloom3, clamp(vUv + vec2(0.068, 0.0), vec2(0.001), vec2(0.999))).rgb +
      texture2D(tBloom3, clamp(vUv - vec2(0.068, 0.0), vec2(0.001), vec2(0.999))).rgb
    ) * 0.11 * vec3(0.76, 0.92, 1.18);

    color += (bloom + anamorphic) * uBloomStrength;

    // 丁达尔体积光叠加
    if (uUseRays > 0.5) {
      color += texture2D(tGodRays, vUv).rgb;
    }

    color *= uExposure;
    color = agxTonemap(color);

    // 电影级三段式调色（冷调深邃阴影 + 温暖通透高光）
    float l = luma(color);
    color += vec3(0.003, 0.006, 0.010) * (1.0 - smoothstep(0.0, 0.32, l));
    color = mix(vec3(l), color, 1.07);
    color *= mix(vec3(0.965, 1.002, 1.032), vec3(1.032, 1.006, 0.968), smoothstep(0.14, 0.86, l));
    color = (color - 0.5) * 1.045 + 0.5;

    color = linearToSrgb(clamp(color, 0.0, 1.0));

    // 电影呼吸暗角 + 胶片微颗粒
    float vignette = smoothstep(0.28, 0.84, length(p * vec2(0.86, 1.0)));
    color *= 1.0 - vignette * 0.21;
    float grain = (hash(gl_FragCoord.xy + fract(uTime) * 173.0) - 0.5) * uGrain;
    color += grain * (0.35 + 0.65 * (1.0 - luma(color)));

    gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
  }
`;

const PRESETS = {
  cinematic:   { bloom: 0.48, ao: true,  rays: true,  chroma: 0.0075, grain: 0.010, fxaa: true,  sharpen: 0.18, levels: 4 },
  high:        { bloom: 0.38, ao: true,  rays: true,  chroma: 0.0045, grain: 0.006, fxaa: true,  sharpen: 0.13, levels: 4 },
  balanced:    { bloom: 0.28, ao: false, rays: false, chroma: 0.0,    grain: 0.004, fxaa: true,  sharpen: 0.08, levels: 3 },
  performance: { bloom: 0.18, ao: false, rays: false, chroma: 0.0,    grain: 0.0,   fxaa: false, sharpen: 0.0,  levels: 2 },
};

function shader(fragmentShader, uniforms) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function target(w, h, type, depth = false) {
  const rt = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: depth,
    stencilBuffer: false,
  });
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  rt.texture.generateMipmaps = false;
  if (depth) {
    rt.depthTexture = new THREE.DepthTexture(Math.max(1, w), Math.max(1, h), THREE.UnsignedIntType);
    rt.depthTexture.format = THREE.DepthFormat;
  }
  return rt;
}

export class CinematicRenderer {
  constructor(renderer) {
    this.renderer = renderer;
    this.enabled = true;
    this.quality = 'high';
    this.time = 0;
    this.sunWorldDir = new THREE.Vector3(0.55, 0.72, 0.42).normalize();
    this.sunColor = new THREE.Color(0xfff0d9);
    this._tmpVec = new THREE.Vector3();
    this._camDir = new THREE.Vector3();

    this.hdr = renderer.capabilities.isWebGL2
      && renderer.extensions.has('EXT_color_buffer_float')
      && renderer.extensions.has('OES_texture_float_linear');
    this.hdrType = this.hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;

    this.sceneRT = target(2, 2, this.hdrType, true);
    this.aoA = target(2, 2, THREE.UnsignedByteType);
    this.aoB = target(2, 2, THREE.UnsignedByteType);
    this.raysA = target(2, 2, this.hdrType);
    this.raysB = target(2, 2, this.hdrType);
    this.bloomA = Array.from({ length: 4 }, () => target(2, 2, this.hdrType));
    this.bloomB = Array.from({ length: 4 }, () => target(2, 2, this.hdrType));
    this.black = target(2, 2, THREE.UnsignedByteType);

    this.fsCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fsScene = new THREE.Scene();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this.quad.frustumCulled = false;
    this.fsScene.add(this.quad);

    this.brightMat = shader(BRIGHT_FRAG, {
      tInput: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uThreshold: { value: this.hdr ? 1.02 : 0.74 },
      uKnee: { value: 0.55 },
    });
    this.downMat = shader(DOWN_FRAG, { tInput: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.blurMat = shader(BLUR_FRAG, { tInput: { value: null }, uDirection: { value: new THREE.Vector2() } });

    this.aoMat = shader(AO_FRAG, {
      tDepth: { value: this.sceneRT.depthTexture },
      uResolution: { value: new THREE.Vector2(2, 2) },
      uNear: { value: 0.05 },
      uFar: { value: 320 },
    });
    this.aoBlurMat = shader(AO_BLUR_FRAG, {
      tAO: { value: null },
      tDepth: { value: this.sceneRT.depthTexture },
      uDirection: { value: new THREE.Vector2() },
      uNear: { value: 0.05 },
      uFar: { value: 320 },
    });

    this.godRaysMat = shader(GODRAYS_FRAG, {
      tDepth: { value: this.sceneRT.depthTexture },
      uSunPos: { value: new THREE.Vector2(0.5, 0.5) },
      uSunVis: { value: 0 },
      uSunColor: { value: this.sunColor },
      uAspect: { value: 1.77 },
    });

    this.finalMat = shader(FINAL_FRAG, {
      tDiffuse: { value: this.sceneRT.texture },
      tBloom0: { value: this.black.texture },
      tBloom1: { value: this.black.texture },
      tBloom2: { value: this.black.texture },
      tBloom3: { value: this.black.texture },
      tAO: { value: this.aoA.texture },
      tGodRays: { value: this.black.texture },
      uResolution: { value: new THREE.Vector2(2, 2) },
      uTime: { value: 0 },
      uExposure: { value: 1.08 },
      uBloomStrength: { value: 0.38 },
      uUseAO: { value: 1 },
      uUseRays: { value: 1 },
      uGrain: { value: 0.006 },
      uFxaa: { value: 1 },
      uSharpness: { value: 0.13 },
      uChroma: { value: 0.0045 },
    });

    this.setQuality(this.quality);
    this.resize();
  }

  setSun(position, color) {
    if (position) this.sunWorldDir.copy(position).normalize();
    if (color) this.sunColor.copy(color);
  }

  get info() {
    const q = PRESETS[this.quality];
    const stages = [this.hdr ? 'HDR' : 'LDR'];
    if (q.ao) stages.push('Bilateral-SSAO');
    if (q.rays) stages.push('GodRays');
    stages.push('Bloom+Flare', 'AgX');
    if (q.fxaa) stages.push('FXAA');
    return { hdr: this.hdr, quality: this.quality, enabled: this.enabled, pipeline: stages.join(' / ') };
  }

  setQuality(name) {
    this.quality = PRESETS[name] ? name : 'high';
    const q = PRESETS[this.quality];
    this.finalMat.uniforms.uBloomStrength.value = q.bloom;
    this.finalMat.uniforms.uUseAO.value = q.ao ? 1 : 0;
    this.finalMat.uniforms.uUseRays.value = q.rays ? 1 : 0;
    this.finalMat.uniforms.uGrain.value = q.grain;
    this.finalMat.uniforms.uFxaa.value = q.fxaa ? 1 : 0;
    this.finalMat.uniforms.uSharpness.value = q.sharpen;
    this.finalMat.uniforms.uChroma.value = q.chroma;
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    this.renderer.toneMapping = this.enabled ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = this.enabled ? 1 : 1.06;
  }

  resize() {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    const w = Math.max(1, Math.floor(size.x)), h = Math.max(1, Math.floor(size.y));
    if (this.width === w && this.height === h) return;
    this.width = w;
    this.height = h;
    this.sceneRT.setSize(w, h);
    this.aoA.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
    this.aoB.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
    this.raysA.setSize(Math.max(1, Math.ceil(w / 4)), Math.max(1, Math.ceil(h / 4)));
    this.raysB.setSize(Math.max(1, Math.ceil(w / 4)), Math.max(1, Math.ceil(h / 4)));
    for (let i = 0; i < 4; i++) {
      const div = 2 ** (i + 1);
      this.bloomA[i].setSize(Math.max(1, Math.ceil(w / div)), Math.max(1, Math.ceil(h / div)));
      this.bloomB[i].setSize(Math.max(1, Math.ceil(w / div)), Math.max(1, Math.ceil(h / div)));
    }
    this.aoMat.uniforms.uResolution.value.set(w, h);
    this.finalMat.uniforms.uResolution.value.set(w, h);
    this.godRaysMat.uniforms.uAspect.value = w / Math.max(1, h);
  }

  _pass(material, output, clear = true) {
    this.quad.material = material;
    this.renderer.setRenderTarget(output);
    if (clear) this.renderer.clear(true, false, false);
    this.renderer.render(this.fsScene, this.fsCamera);
  }

  _blur(input, temp, output, w, h) {
    this.blurMat.uniforms.tInput.value = input.texture;
    this.blurMat.uniforms.uDirection.value.set(1 / Math.max(1, w), 0);
    this._pass(this.blurMat, temp);
    this.blurMat.uniforms.tInput.value = temp.texture;
    this.blurMat.uniforms.uDirection.value.set(0, 1 / Math.max(1, h));
    this._pass(this.blurMat, output);
  }

  _blurAO(w, h, near, far) {
    this.aoBlurMat.uniforms.uNear.value = near;
    this.aoBlurMat.uniforms.uFar.value = far;
    this.aoBlurMat.uniforms.tDepth.value = this.sceneRT.depthTexture;

    this.aoBlurMat.uniforms.tAO.value = this.aoA.texture;
    this.aoBlurMat.uniforms.uDirection.value.set(1 / Math.max(1, w), 0);
    this._pass(this.aoBlurMat, this.aoB);

    this.aoBlurMat.uniforms.tAO.value = this.aoB.texture;
    this.aoBlurMat.uniforms.uDirection.value.set(0, 1 / Math.max(1, h));
    this._pass(this.aoBlurMat, this.aoA);
  }

  render(scene, camera, weaponScene = null, showWeapon = false, dt = 0) {
    this.time += Math.min(dt || 0, 0.05);
    const r = this.renderer;
    r.autoClear = false;
    if (!this.enabled) {
      r.setRenderTarget(null);
      r.clear(true, true, true);
      r.render(scene, camera);
      if (showWeapon && weaponScene) { r.clearDepth(); r.render(weaponScene, camera); }
      return;
    }

    this.resize();
    r.toneMapping = THREE.NoToneMapping;
    r.setRenderTarget(this.sceneRT);
    r.clear(true, true, true);
    r.render(scene, camera);
    if (showWeapon && weaponScene) { r.clearDepth(); r.render(weaponScene, camera); }

    const q = PRESETS[this.quality];

    if (q.ao) {
      this.aoMat.uniforms.uNear.value = camera.near;
      this.aoMat.uniforms.uFar.value = camera.far;
      this.aoMat.uniforms.tDepth.value = this.sceneRT.depthTexture;
      this._pass(this.aoMat, this.aoA);
      this._blurAO(this.aoA.width, this.aoA.height, camera.near, camera.far);
      this.finalMat.uniforms.tAO.value = this.aoA.texture;
    } else {
      this.finalMat.uniforms.tAO.value = this.black.texture;
    }

    if (q.rays) {
      camera.getWorldDirection(this._camDir);
      const facing = this._camDir.dot(this.sunWorldDir);
      const vis = Math.max(0, (facing - 0.15) / 0.85);
      if (vis > 0.005) {
        this._tmpVec.copy(camera.position).addScaledVector(this.sunWorldDir, 100);
        this._tmpVec.project(camera);
        this.godRaysMat.uniforms.uSunPos.value.set(
          this._tmpVec.x * 0.5 + 0.5,
          this._tmpVec.y * 0.5 + 0.5
        );
        this.godRaysMat.uniforms.uSunVis.value = vis;
        this.godRaysMat.uniforms.tDepth.value = this.sceneRT.depthTexture;
        this._pass(this.godRaysMat, this.raysA);
        this._blur(this.raysA, this.raysB, this.raysA, this.raysA.width, this.raysA.height);
        this.finalMat.uniforms.tGodRays.value = this.raysA.texture;
      } else {
        this.finalMat.uniforms.tGodRays.value = this.black.texture;
      }
    } else {
      this.finalMat.uniforms.tGodRays.value = this.black.texture;
    }

    this.brightMat.uniforms.tInput.value = this.sceneRT.texture;
    this.brightMat.uniforms.uTexel.value.set(1 / this.width, 1 / this.height);
    this._pass(this.brightMat, this.bloomA[0]);
    this._blur(this.bloomA[0], this.bloomB[0], this.bloomA[0], this.bloomA[0].width, this.bloomA[0].height);
    for (let i = 1; i < q.levels; i++) {
      const prev = this.bloomA[i - 1];
      this.downMat.uniforms.tInput.value = prev.texture;
      this.downMat.uniforms.uTexel.value.set(1 / prev.width, 1 / prev.height);
      this._pass(this.downMat, this.bloomA[i]);
      this._blur(this.bloomA[i], this.bloomB[i], this.bloomA[i], this.bloomA[i].width, this.bloomA[i].height);
    }
    for (let i = 0; i < 4; i++) {
      this.finalMat.uniforms[`tBloom${i}`].value = i < q.levels ? this.bloomA[i].texture : this.black.texture;
    }

    this.finalMat.uniforms.uTime.value = this.time;
    this._pass(this.finalMat, null);
  }

  dispose() {
    const targets = [
      this.sceneRT, this.aoA, this.aoB, this.raysA, this.raysB,
      this.black, ...this.bloomA, ...this.bloomB,
    ];
    for (const rt of targets) rt.dispose();
    for (const mat of [
      this.brightMat, this.downMat, this.blurMat,
      this.aoMat, this.aoBlurMat, this.godRaysMat, this.finalMat,
    ]) mat.dispose();
    this.quad.geometry.dispose();
  }
}
