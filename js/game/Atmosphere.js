/** Atmosphere — 程序化天空、太阳、云层与空气微粒。 */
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

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1,311.7))) * 43758.5453123); }
  float noise(vec2 p) {
    vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
    return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);
  }
  float fbm(vec2 p) {
    float v=0.0, a=0.5;
    for(int i=0;i<4;i++){ v+=a*noise(p); p=p*2.03+17.1; a*=0.5; }
    return v;
  }
  void main() {
    vec3 d=normalize(vDir);
    float h=clamp(d.y*0.5+0.5,0.0,1.0);
    vec3 col=mix(uGround,uHorizon,smoothstep(0.0,0.52,h));
    col=mix(col,uTop,smoothstep(0.43,1.0,h));
    float sunDot=max(dot(d,normalize(uSunDir)),0.0);
    float halo=pow(sunDot,28.0)*0.18+pow(sunDot,240.0)*0.55;
    float disc=smoothstep(0.99945,0.99982,sunDot);
    col+=uSunColor*(halo+disc*4.2);
    if(d.y>0.025){
      vec2 p=d.xz/max(d.y,0.09)*0.42+vec2(uTime*0.0018,uTime*0.0007);
      float n=fbm(p*1.4);
      float clouds=smoothstep(0.53,0.76,n)*smoothstep(0.02,0.22,d.y)*uCloud;
      float silver=pow(sunDot,8.0)*0.28;
      col=mix(col,uHorizon*(0.86+silver)+vec3(0.12),clouds*0.55);
    }
    col+=uHorizon*pow(1.0-abs(d.y),9.0)*0.13;
    gl_FragColor=vec4(col,1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const DUST_VERTEX = /* glsl */`
  attribute float aSize;
  attribute float aPhase;
  uniform float uTime;
  uniform float uPixelRatio;
  varying float vFade;
  void main(){
    vec3 p=position;
    p.x+=sin(uTime*0.17+aPhase)*0.42;
    p.z+=cos(uTime*0.13+aPhase*1.7)*0.35;
    p.y+=sin(uTime*0.23+aPhase*2.1)*0.16;
    vec4 mv=modelViewMatrix*vec4(p,1.0);
    gl_Position=projectionMatrix*mv;
    gl_PointSize=clamp(aSize*uPixelRatio*(95.0/max(1.0,-mv.z)),1.0,8.0);
    vFade=smoothstep(55.0,6.0,-mv.z);
  }
`;

const DUST_FRAGMENT = /* glsl */`
  precision mediump float;
  uniform vec3 uColor;
  varying float vFade;
  void main(){
    vec2 p=gl_PointCoord-0.5;
    float a=smoothstep(0.5,0.05,length(p))*0.22*vFade;
    if(a<0.004)discard;
    gl_FragColor=vec4(uColor,a);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class Atmosphere {
  constructor(world) {
    this.world = world;
    this.time = 0;
    this.quality = 'high';
  }

  build(theme) {
    const world = this.world;
    this.dispose();
    world.scene.environment = environmentForTheme(theme, world.mapId);

    const top = new THREE.Color(theme.sky).offsetHSL(0.01, 0.04, -0.12).multiplyScalar(0.82);
    const horizon = new THREE.Color(theme.fog).multiplyScalar(0.94);
    const ground = new THREE.Color(theme.hemiGround).multiplyScalar(0.42);
    const sunColor = new THREE.Color(theme.sun);
    const sunDir = world.sun.position.clone().normalize();
    this.skyMaterial = new THREE.ShaderMaterial({
      vertexShader: SKY_VERTEX,
      fragmentShader: SKY_FRAGMENT,
      uniforms: {
        uTop: { value: top }, uHorizon: { value: horizon }, uGround: { value: ground },
        uSunColor: { value: sunColor }, uSunDir: { value: sunDir },
        uTime: { value: this.time }, uCloud: { value: world.mapId === 'shipment' ? 0.8 : 0.56 },
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: true,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(230, 32, 18), this.skyMaterial);
    this.sky.renderOrder = -1000;
    this.sky.frustumCulled = false;
    world.root.add(this.sky);
    world.meshes.push(this.sky);

    const count = 240;
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    let seed = 918273;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (rnd() * 2 - 1) * Math.min(world.wallX, 48);
      positions[i * 3 + 1] = 0.35 + rnd() * 9;
      positions[i * 3 + 2] = (rnd() * 2 - 1) * Math.min(world.wallZ, 48);
      sizes[i] = 0.6 + rnd() * 1.7;
      phases[i] = rnd() * Math.PI * 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    this.dustMaterial = new THREE.ShaderMaterial({
      vertexShader: DUST_VERTEX, fragmentShader: DUST_FRAGMENT,
      uniforms: {
        uTime: { value: this.time }, uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
        uColor: { value: new THREE.Color(theme.sun).multiplyScalar(0.8) },
      },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      fog: false, toneMapped: true,
    });
    this.dust = new THREE.Points(geo, this.dustMaterial);
    this.dust.frustumCulled = false;
    world.root.add(this.dust);
    world.meshes.push(this.dust);
    this.setQuality(this.quality);
  }

  setQuality(quality) {
    this.quality = quality;
    if (!this.dust) return;
    const count = quality === 'cinematic' ? 240 : quality === 'high' ? 170 : quality === 'balanced' ? 90 : 0;
    this.dust.geometry.setDrawRange(0, count);
    this.dust.visible = count > 0;
  }

  update(dt, camera) {
    this.time += Math.min(dt, 0.05);
    if (this.skyMaterial) this.skyMaterial.uniforms.uTime.value = this.time;
    if (this.dustMaterial) this.dustMaterial.uniforms.uTime.value = this.time;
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
    this.sky = this.dust = this.skyMaterial = this.dustMaterial = null;
  }
}
