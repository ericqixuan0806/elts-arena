/**
 * CinematicRenderer — 无外部依赖的 HDR 后期管线。
 * HDR scene → 深度接触阴影 → 多尺度 Bloom → ACES / FXAA / 色彩分级。
 */
import * as THREE from 'three';

const VERT = /* glsl */`
  varying vec2 vUv;
  void main(){ vUv=uv; gl_Position=vec4(position.xy,0.0,1.0); }
`;

const BRIGHT_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tInput;
  uniform vec2 uTexel;
  uniform float uThreshold;
  uniform float uKnee;
  void main(){
    vec3 c=texture2D(tInput,vUv+uTexel*vec2(-0.5,-0.5)).rgb;
    c+=texture2D(tInput,vUv+uTexel*vec2(0.5,-0.5)).rgb;
    c+=texture2D(tInput,vUv+uTexel*vec2(-0.5,0.5)).rgb;
    c+=texture2D(tInput,vUv+uTexel*vec2(0.5,0.5)).rgb;
    c*=0.25;
    float br=max(c.r,max(c.g,c.b));
    float soft=clamp(br-uThreshold+uKnee,0.0,2.0*uKnee);
    soft=soft*soft/(4.0*uKnee+0.0001);
    float contribution=max(soft,br-uThreshold)/max(br,0.0001);
    gl_FragColor=vec4(c*contribution,1.0);
  }
`;

const DOWN_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tInput;
  uniform vec2 uTexel;
  void main(){
    vec3 c=texture2D(tInput,vUv+uTexel*vec2(-0.5,-0.5)).rgb;
    c+=texture2D(tInput,vUv+uTexel*vec2(0.5,-0.5)).rgb;
    c+=texture2D(tInput,vUv+uTexel*vec2(-0.5,0.5)).rgb;
    c+=texture2D(tInput,vUv+uTexel*vec2(0.5,0.5)).rgb;
    gl_FragColor=vec4(c*0.25,1.0);
  }
`;

const BLUR_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tInput;
  uniform vec2 uDirection;
  void main(){
    vec3 c=texture2D(tInput,vUv).rgb*0.227027;
    c+=texture2D(tInput,vUv+uDirection*1.384615).rgb*0.316216;
    c+=texture2D(tInput,vUv-uDirection*1.384615).rgb*0.316216;
    c+=texture2D(tInput,vUv+uDirection*3.230769).rgb*0.070270;
    c+=texture2D(tInput,vUv-uDirection*3.230769).rgb*0.070270;
    gl_FragColor=vec4(c,1.0);
  }
`;

const AO_FRAG = /* glsl */`
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tDepth;
  uniform vec2 uResolution;
  uniform float uNear;
  uniform float uFar;
  float viewZ(float depth){ return (uNear*uFar)/((uFar-uNear)*depth-uFar); }
  void main(){
    float depth=texture2D(tDepth,vUv).x;
    if(depth>=0.99999){ gl_FragColor=vec4(1.0); return; }
    float z=viewZ(depth);
    vec2 radius=vec2(0.014,0.014*uResolution.x/uResolution.y)*clamp(4.0/max(1.0,-z),0.35,2.6);
    float occ=0.0;
    for(int i=0;i<8;i++){
      float a=float(i)*2.399963;
      float r=0.34+float(i)*0.082;
      vec2 uv=vUv+vec2(cos(a),sin(a))*radius*r;
      float sd=texture2D(tDepth,clamp(uv,vec2(0.001),vec2(0.999))).x;
      float sz=viewZ(sd);
      float dz=sz-z;
      float range=1.0-smoothstep(0.2,1.65,abs(dz));
      occ+=smoothstep(0.025,0.34,dz)*range;
    }
    float ao=clamp(1.0-occ*0.115,0.36,1.0);
    gl_FragColor=vec4(vec3(ao),1.0);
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
  uniform vec2 uResolution;
  uniform float uTime;
  uniform float uExposure;
  uniform float uBloomStrength;
  uniform float uUseAO;
  uniform float uGrain;
  uniform float uFxaa;
  uniform float uSharpness;

  float luma(vec3 c){ return dot(c,vec3(0.299,0.587,0.114)); }
  vec3 fxaa(sampler2D tex,vec2 uv,vec2 rcp){
    vec3 rgbNW=texture2D(tex,uv+vec2(-1.0,-1.0)*rcp).rgb;
    vec3 rgbNE=texture2D(tex,uv+vec2(1.0,-1.0)*rcp).rgb;
    vec3 rgbSW=texture2D(tex,uv+vec2(-1.0,1.0)*rcp).rgb;
    vec3 rgbSE=texture2D(tex,uv+vec2(1.0,1.0)*rcp).rgb;
    vec3 rgbM=texture2D(tex,uv).rgb;
    float lNW=luma(rgbNW),lNE=luma(rgbNE),lSW=luma(rgbSW),lSE=luma(rgbSE),lM=luma(rgbM);
    float lMin=min(lM,min(min(lNW,lNE),min(lSW,lSE)));
    float lMax=max(lM,max(max(lNW,lNE),max(lSW,lSE)));
    if(lMax-lMin<max(0.025,lMax*0.115))return rgbM;
    vec2 dir=vec2(-((lNW+lNE)-(lSW+lSE)),((lNW+lSW)-(lNE+lSE)));
    float reduce=max((lNW+lNE+lSW+lSE)*0.03125,0.0078125);
    float inv=1.0/(min(abs(dir.x),abs(dir.y))+reduce);
    dir=clamp(dir*inv,vec2(-6.0),vec2(6.0))*rcp;
    vec3 a=0.5*(texture2D(tex,uv-dir*(1.0/6.0)).rgb+texture2D(tex,uv+dir*(1.0/6.0)).rgb);
    vec3 b=a*0.5+0.25*(texture2D(tex,uv-dir*0.5).rgb+texture2D(tex,uv+dir*0.5).rgb);
    float lb=luma(b);
    return (lb<lMin||lb>lMax)?a:b;
  }
  vec3 aces(vec3 x){
    return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.0,1.0);
  }
  vec3 linearToSrgb(vec3 c){
    return mix(c*12.92,1.055*pow(max(c,vec3(0.0)),vec3(1.0/2.4))-0.055,step(vec3(0.0031308),c));
  }
  float hash(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}
  void main(){
    vec2 p=vUv-0.5;
    vec2 uv=0.5+p*(1.0+dot(p,p)*0.004);
    vec3 color=uFxaa>0.5?fxaa(tDiffuse,uv,1.0/uResolution):texture2D(tDiffuse,uv).rgb;
    if(uSharpness>0.001){
      vec3 soft=texture2D(tDiffuse,uv+vec2(1.0,0.0)/uResolution).rgb;
      soft+=texture2D(tDiffuse,uv-vec2(1.0,0.0)/uResolution).rgb;
      soft+=texture2D(tDiffuse,uv+vec2(0.0,1.0)/uResolution).rgb;
      soft+=texture2D(tDiffuse,uv-vec2(0.0,1.0)/uResolution).rgb;
      color=max(vec3(0.0),color+(color-soft*0.25)*uSharpness);
    }
    float ao=texture2D(tAO,vUv).r;
    color*=mix(1.0,ao,uUseAO*0.48);
    vec3 bloom=texture2D(tBloom0,vUv).rgb*0.34;
    bloom+=texture2D(tBloom1,vUv).rgb*0.27;
    bloom+=texture2D(tBloom2,vUv).rgb*0.23;
    bloom+=texture2D(tBloom3,vUv).rgb*0.16;
    color+=bloom*uBloomStrength;
    color*=uExposure;
    color=aces(color);
    float l=luma(color);
    color+=vec3(0.0035,0.0055,0.0075)*(1.0-smoothstep(0.0,0.28,l));
    color=mix(vec3(l),color,1.022);
    color*=mix(vec3(0.975,1.005,1.025),vec3(1.025,1.005,0.975),smoothstep(0.12,0.85,l));
    color=(color-0.5)*1.025+0.5;
    color=linearToSrgb(clamp(color,0.0,1.0));
    float vignette=smoothstep(0.24,0.79,length(p*vec2(0.88,1.0)));
    color*=1.0-vignette*0.18;
    float grain=(hash(gl_FragCoord.xy+fract(uTime)*173.0)-0.5)*uGrain;
    color+=grain*(0.35+0.65*(1.0-luma(color)));
    gl_FragColor=vec4(clamp(color,0.0,1.0),1.0);
  }
`;

const PRESETS = {
  cinematic: { bloom: 0.46, ao: true, grain: 0.011, fxaa: true, sharpen: 0.16, levels: 4 },
  high: { bloom: 0.35, ao: true, grain: 0.007, fxaa: true, sharpen: 0.11, levels: 4 },
  balanced: { bloom: 0.28, ao: false, grain: 0.004, fxaa: true, sharpen: 0.07, levels: 3 },
  performance: { bloom: 0.20, ao: false, grain: 0, fxaa: false, sharpen: 0, levels: 2 },
};

function shader(fragmentShader, uniforms) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader, uniforms,
    depthTest: false, depthWrite: false, toneMapped: false,
  });
}

function target(w, h, type, depth = false) {
  const rt = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type, format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    depthBuffer: depth, stencilBuffer: false,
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
    this.hdr = renderer.capabilities.isWebGL2
      && renderer.extensions.has('EXT_color_buffer_float')
      && renderer.extensions.has('OES_texture_float_linear');
    this.hdrType = this.hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this.sceneRT = target(2, 2, this.hdrType, true);
    this.aoA = target(2, 2, THREE.UnsignedByteType);
    this.aoB = target(2, 2, THREE.UnsignedByteType);
    this.bloomA = Array.from({ length: 4 }, () => target(2, 2, this.hdrType));
    this.bloomB = Array.from({ length: 4 }, () => target(2, 2, this.hdrType));
    this.black = target(2, 2, THREE.UnsignedByteType);

    this.fsCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fsScene = new THREE.Scene();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this.quad.frustumCulled = false;
    this.fsScene.add(this.quad);

    this.brightMat = shader(BRIGHT_FRAG, {
      tInput: { value: null }, uTexel: { value: new THREE.Vector2() },
      uThreshold: { value: this.hdr ? 1.05 : 0.76 }, uKnee: { value: 0.52 },
    });
    this.downMat = shader(DOWN_FRAG, { tInput: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.blurMat = shader(BLUR_FRAG, { tInput: { value: null }, uDirection: { value: new THREE.Vector2() } });
    this.aoMat = shader(AO_FRAG, {
      tDepth: { value: this.sceneRT.depthTexture }, uResolution: { value: new THREE.Vector2(2, 2) },
      uNear: { value: 0.05 }, uFar: { value: 320 },
    });
    this.finalMat = shader(FINAL_FRAG, {
      tDiffuse: { value: this.sceneRT.texture },
      tBloom0: { value: this.black.texture }, tBloom1: { value: this.black.texture },
      tBloom2: { value: this.black.texture }, tBloom3: { value: this.black.texture },
      tAO: { value: this.aoA.texture }, uResolution: { value: new THREE.Vector2(2, 2) },
      uTime: { value: 0 }, uExposure: { value: 1.04 }, uBloomStrength: { value: 0.36 },
      uUseAO: { value: 1 }, uGrain: { value: 0.007 }, uFxaa: { value: 1 }, uSharpness: { value: 0.11 },
    });
    this.setQuality(this.quality);
    this.resize();
  }

  get info() {
    const q = PRESETS[this.quality];
    const stages = [this.hdr ? 'HDR' : 'LDR'];
    if (q.ao) stages.push('SSAO');
    stages.push('Bloom', 'ACES');
    if (q.fxaa) stages.push('FXAA');
    return { hdr: this.hdr, quality: this.quality, enabled: this.enabled, pipeline: stages.join(' / ') };
  }

  setQuality(name) {
    this.quality = PRESETS[name] ? name : 'high';
    const q = PRESETS[this.quality];
    this.finalMat.uniforms.uBloomStrength.value = q.bloom;
    this.finalMat.uniforms.uUseAO.value = q.ao ? 1 : 0;
    this.finalMat.uniforms.uGrain.value = q.grain;
    this.finalMat.uniforms.uFxaa.value = q.fxaa ? 1 : 0;
    this.finalMat.uniforms.uSharpness.value = q.sharpen;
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
    this.width = w; this.height = h;
    this.sceneRT.setSize(w, h);
    this.aoA.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
    this.aoB.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
    for (let i = 0; i < 4; i++) {
      const div = 2 ** (i + 1);
      this.bloomA[i].setSize(Math.max(1, Math.ceil(w / div)), Math.max(1, Math.ceil(h / div)));
      this.bloomB[i].setSize(Math.max(1, Math.ceil(w / div)), Math.max(1, Math.ceil(h / div)));
    }
    this.aoMat.uniforms.uResolution.value.set(w, h);
    this.finalMat.uniforms.uResolution.value.set(w, h);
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
      this._blur(this.aoA, this.aoB, this.aoA, this.aoA.width, this.aoA.height);
      this.finalMat.uniforms.tAO.value = this.aoA.texture;
    } else {
      this.finalMat.uniforms.tAO.value = this.black.texture;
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
    const targets = [this.sceneRT, this.aoA, this.aoB, this.black, ...this.bloomA, ...this.bloomB];
    for (const rt of targets) rt.dispose();
    for (const mat of [this.brightMat, this.downMat, this.blurMat, this.aoMat, this.finalMat]) mat.dispose();
    this.quad.geometry.dispose();
  }
}
