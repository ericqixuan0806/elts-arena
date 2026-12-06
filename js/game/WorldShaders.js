/**
 * WorldShaders — 对标 Saltline 的 Three.js r160 世界空间 GLSL 着色器注入引擎
 * ------------------------------------------------------------------
 * 通过 material.onBeforeCompile 向 MeshStandardMaterial 动态注入：
 *   1. 3D 世界空间宏变化噪声（打破 2D UV 平铺重复感）
 *   2. 高度驱动的底部潮湿/泥垢变暗与边缘微磨损
 *   3. 地面湿润着色器：干燥/湿润/镜面水洼、fwidth 抗锯齿伸缩缝、Multi-Cell 实时雨滴涟漪
 *   4. 集装箱金属着色器：世界坐标正弦波纹钢板导数法线 + 纵向雨水锈迹流痕
 */
import * as THREE from 'three';

export const WORLD_SHADER_UNIFORMS = {
  uEltsTime: { value: 0 },
  uEltsRain: { value: 0 },
  uEltsWetness: { value: 0 },
};

const MAP_WEATHER = {
  shipment: { rain: 0.85, wetness: 0.90 },
  ascent:   { rain: 0.00, wetness: 0.35 },
  dust2:    { rain: 0.00, wetness: 0.00 },
  nuketown: { rain: 0.00, wetness: 0.00 },
};

export function updateWorldShaderUniforms(dt, mapId = 'nuketown', quality = 'high') {
  WORLD_SHADER_UNIFORMS.uEltsTime.value += Math.min(dt || 0, 0.05);
  const preset = MAP_WEATHER[mapId] || MAP_WEATHER.nuketown;
  const allowWeather = quality !== 'performance';
  WORLD_SHADER_UNIFORMS.uEltsRain.value = allowWeather ? preset.rain : 0.0;
  WORLD_SHADER_UNIFORMS.uEltsWetness.value = allowWeather ? preset.wetness : 0.0;
}

const GLSL_NOISE = /* glsl */`
float eltsHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
vec2 eltsHash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
float eltsNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = eltsHash21(i);
  float b = eltsHash21(i + vec2(1.0, 0.0));
  float c = eltsHash21(i + vec2(0.0, 1.0));
  float d = eltsHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float eltsFbm2(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * eltsNoise2(p);
    p = rot * p * 2.03 + vec2(11.3, 27.9);
    a *= 0.5;
  }
  return v;
}
`;

const GLSL_RAIN_RIPPLES = /* glsl */`
vec2 eltsRainRipples(vec2 uv, float t) {
  vec2 acc = vec2(0.0);
  for (int layer = 0; layer < 2; layer++) {
    float scale = layer == 0 ? 1.85 : 2.95;
    float timeOff = float(layer) * 0.41;
    vec2 cellUv = uv * scale;
    vec2 id = floor(cellUv);
    vec2 f = fract(cellUv) - 0.5;
    vec2 rnd = eltsHash22(id + float(layer) * 19.7);
    float phase = fract(t * 0.72 + rnd.x + timeOff);
    vec2 center = (rnd - 0.5) * 0.45;
    vec2 d = f - center;
    float dist = length(d) + 0.0001;
    float radius = phase * 0.46;
    float ring = smoothstep(0.085, 0.0, abs(dist - radius));
    float fade = (1.0 - phase) * (1.0 - smoothstep(0.32, 0.48, dist));
    float wave = sin((dist - radius) * 52.0) * ring * fade;
    acc += (d / dist) * wave;
  }
  return acc;
}
`;

const VERT_COMMON = /* glsl */`
varying vec3 vEltsWorldPos;
varying vec3 vEltsWorldNormal;
varying vec3 vEltsViewX;
varying vec3 vEltsViewY;
varying vec3 vEltsViewZ;
`;

const VERT_WORLDPOS = /* glsl */`
vec4 eltsWp = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  eltsWp = instanceMatrix * eltsWp;
#endif
eltsWp = modelMatrix * eltsWp;
vEltsWorldPos = eltsWp.xyz;
vec3 eltsWn = objectNormal;
#ifdef USE_INSTANCING
  eltsWn = mat3(instanceMatrix) * eltsWn;
#endif
vEltsWorldNormal = normalize(mat3(modelMatrix) * eltsWn);
vEltsViewX = normalize((viewMatrix * vec4(1.0, 0.0, 0.0, 0.0)).xyz);
vEltsViewY = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
vEltsViewZ = normalize((viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
`;

/**
 * 为 MeshStandardMaterial 注入世界空间着色的核心函数
 * @param {THREE.MeshStandardMaterial} mat
 * @param {'ground'|'metal'|'concrete'|'wood'} variant
 */
export function applyWorldShader(mat, variant = 'concrete') {
  if (!mat || mat.userData.__eltsShaderApplied) return mat;
  mat.userData.__eltsShaderApplied = variant;
  mat.customProgramCacheKey = () => `elts_world_${variant}_v1`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uEltsTime = WORLD_SHADER_UNIFORMS.uEltsTime;
    shader.uniforms.uEltsRain = WORLD_SHADER_UNIFORMS.uEltsRain;
    shader.uniforms.uEltsWetness = WORLD_SHADER_UNIFORMS.uEltsWetness;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_COMMON}`)
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${VERT_WORLDPOS}`);

    const fragHeader = /* glsl */`
      uniform float uEltsTime;
      uniform float uEltsRain;
      uniform float uEltsWetness;
      varying vec3 vEltsWorldPos;
      varying vec3 vEltsWorldNormal;
      varying vec3 vEltsViewX;
      varying vec3 vEltsViewY;
      varying vec3 vEltsViewZ;
      ${GLSL_NOISE}
      ${variant === 'ground' ? GLSL_RAIN_RIPPLES : ''}
    `;

    let mapInjection = '';
    let roughInjection = '';
    let normalInjection = '';

    if (variant === 'ground') {
      mapInjection = /* glsl */`
        float macro = eltsFbm2(vEltsWorldPos.xz * 0.075);
        diffuseColor.rgb *= mix(0.84, 1.14, macro);

        // 混凝土板块伸缩缝（3.2m 网格，fwidth 抗锯齿）
        vec2 gUv = vEltsWorldPos.xz / 3.2;
        vec2 gDist = abs(fract(gUv - 0.5) - 0.5) / max(fwidth(gUv), vec2(0.0005));
        float joint = 1.0 - min(min(gDist.x, gDist.y), 1.0);
        diffuseColor.rgb *= mix(1.0, 0.62, joint * 0.72);

        // 世界空间水洼掩码
        float pNoise = eltsFbm2(vEltsWorldPos.xz * 0.145 + vec2(3.7, 8.2));
        float eltsPuddle = smoothstep(0.56 - uEltsWetness * 0.20, 0.69 - uEltsWetness * 0.20, pNoise)
          * step(0.85, vEltsWorldNormal.y)
          * smoothstep(0.02, 0.18, uEltsWetness);

        // 多孔吸湿变暗（Porous Darkening）+ 积水区深压暗以凸显镜面倒影
        float damp = clamp(uEltsWetness * 0.42 + eltsPuddle * 0.58, 0.0, 1.0);
        diffuseColor.rgb *= mix(1.0, 0.58, uEltsWetness * 0.45);
        diffuseColor.rgb *= mix(1.0, 0.20, eltsPuddle);
      `;
      roughInjection = /* glsl */`
        float pNoiseR = eltsFbm2(vEltsWorldPos.xz * 0.145 + vec2(3.7, 8.2));
        float eltsPuddleR = smoothstep(0.56 - uEltsWetness * 0.20, 0.69 - uEltsWetness * 0.20, pNoiseR)
          * step(0.85, vEltsWorldNormal.y)
          * smoothstep(0.02, 0.18, uEltsWetness);
        roughnessFactor = mix(roughnessFactor, 0.56, uEltsWetness * 0.55);
        roughnessFactor = mix(roughnessFactor, 0.018, eltsPuddleR);
      `;
      normalInjection = /* glsl */`
        float pNoiseN = eltsFbm2(vEltsWorldPos.xz * 0.145 + vec2(3.7, 8.2));
        float eltsPuddleN = smoothstep(0.56 - uEltsWetness * 0.20, 0.69 - uEltsWetness * 0.20, pNoiseN)
          * step(0.85, vEltsWorldNormal.y)
          * smoothstep(0.02, 0.18, uEltsWetness);
        if (eltsPuddleN > 0.02) {
          // 积水区趋向镜面水平（抹平路面颗粒法线）
          normal = normalize(mix(normal, vEltsViewY, eltsPuddleN * 0.92));
          if (uEltsRain > 0.02) {
            vec2 rip = eltsRainRipples(vEltsWorldPos.xz, uEltsTime) * (0.28 * uEltsRain * eltsPuddleN);
            normal = normalize(normal + vEltsViewX * rip.x + vEltsViewZ * rip.y);
          }
        }
      `;
    } else if (variant === 'metal') {
      mapInjection = /* glsl */`
        float macroM = eltsFbm2(vEltsWorldPos.xz * 0.18 + vEltsWorldPos.y * 0.12);
        diffuseColor.rgb *= mix(0.86, 1.12, macroM);

        // 垂直壁面波纹钢板凹凸微阴影 + 雨水纵向锈迹
        float isWall = 1.0 - smoothstep(0.35, 0.65, abs(vEltsWorldNormal.y));
        float axisCoord = abs(vEltsWorldNormal.x) > 0.5 ? vEltsWorldPos.z : vEltsWorldPos.x;
        float corrugate = sin(axisCoord * 26.0);
        diffuseColor.rgb *= mix(1.0, 0.87 + 0.13 * corrugate, isWall * 0.78);

        // 纵向雨水/铁锈流痕
        float streak = eltsFbm2(vec2(axisCoord * 1.9, vEltsWorldPos.y * 0.32));
        float rustMask = smoothstep(0.58, 0.82, streak) * isWall;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.24, 0.13, 0.09), rustMask * 0.42);

        // 接近地面 0.7m 内潮湿脏污渐变
        float botDirt = 1.0 - smoothstep(0.0, 0.75, max(0.0, vEltsWorldPos.y));
        diffuseColor.rgb *= mix(1.0, 0.58, botDirt * (0.45 + uEltsWetness * 0.4));
      `;
      roughInjection = /* glsl */`
        float isWallR = 1.0 - smoothstep(0.35, 0.65, abs(vEltsWorldNormal.y));
        float axisR = abs(vEltsWorldNormal.x) > 0.5 ? vEltsWorldPos.z : vEltsWorldPos.x;
        float streakR = eltsFbm2(vec2(axisR * 1.9, vEltsWorldPos.y * 0.32));
        float rustR = smoothstep(0.58, 0.82, streakR) * isWallR;
        roughnessFactor = mix(roughnessFactor, 0.88, rustR * 0.65);
        roughnessFactor = mix(roughnessFactor, max(0.14, roughnessFactor * 0.55), uEltsWetness * 0.55);
      `;
      normalInjection = /* glsl */`
        float isWallN = 1.0 - smoothstep(0.35, 0.65, abs(vEltsWorldNormal.y));
        if (isWallN > 0.05) {
          float useZ = step(0.5, abs(vEltsWorldNormal.x));
          float axisN = useZ > 0.5 ? vEltsWorldPos.z : vEltsWorldPos.x;
          float dWave = cos(axisN * 26.0) * 0.34 * isWallN;
          vec3 tangentView = useZ > 0.5 ? vEltsViewZ : vEltsViewX;
          normal = normalize(normal + tangentView * dWave);
        }
      `;
    } else {
      // concrete / wood：打破墙面与木箱平铺重复感 + 底部潮湿泥垢
      mapInjection = /* glsl */`
        float macroC = eltsFbm2(vEltsWorldPos.xz * 0.13 + vEltsWorldPos.y * 0.17);
        diffuseColor.rgb *= mix(0.84, 1.15, macroC);
        float botDirtC = 1.0 - smoothstep(0.0, 0.85, max(0.0, vEltsWorldPos.y));
        diffuseColor.rgb *= mix(1.0, 0.54, botDirtC * (0.45 + uEltsWetness * 0.42));
      `;
      roughInjection = /* glsl */`
        roughnessFactor = mix(roughnessFactor, max(0.28, roughnessFactor * 0.68), uEltsWetness * 0.5);
      `;
    }

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${fragHeader}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${mapInjection}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${roughInjection}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${normalInjection}`);
  };
  return mat;
}
