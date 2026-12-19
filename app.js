// Pinto v0.2 — texture painting PBR su mesh .obj per iPad + Apple Pencil
// Il painting avviene in spazio UV sulla GPU: per ogni dab la mesh viene rasterizzata
// nello spazio UV e ogni texel decide, dalla sua posizione 3D, se cade sotto il pennello.
// Livelli con canali (colore, rugosità, metallo, altezza, emissione), maschere e riempimenti.
import * as THREE from 'three';
import { OBJLoader } from './vendor/jsm/loaders/OBJLoader.js';
import { GLTFExporter } from './vendor/jsm/exporters/GLTFExporter.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';

{
const VERSION = '0.4';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const V3 = THREE.Vector3;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const CH = [
  { k: 'color', name: 'Colore', s: 'C', scalar: false },
  { k: 'rough', name: 'Rugosità', s: 'R', scalar: true },
  { k: 'metal', name: 'Metallo', s: 'M', scalar: true },
  { k: 'height', name: 'Altezza', s: 'A', scalar: true },
  { k: 'emit', name: 'Emissione', s: 'E', scalar: false },
];
const CHK = CH.map(c => c.k);
const isScalar = k => k === 'rough' || k === 'metal' || k === 'height';

// ------------------------------------------------------------------ impostazioni
const S = {
  tool: 'brush', color: '#e0523a', value: .2, chVal: { rough: .2, metal: 1, height: .85 }, autoPreview: true, size: 36, opacity: 1, target: 'color',
  tip: 'round', hard: .75, spacing: .1, flow: 1, rot: 0, jitSize: 0, jitRot: 0, stab: .25, lazy: 0, quick: true,
  follow: false, air: false, pressSize: true, minSize: .15, pressOp: false, penRot: false,
  proj: 'view', occl: true, face: true, curv: 0, curvTh: .15, limit: 'none', finger: false, genTh: .1, edgeW: .25, edgeIrr: .4, pCurve: 1, taperIn: 0, grainScale: 1, grainAmt: 1, matMode: 'new',
  mirror: [false, false, false], view: '3d', lit: true, wire: false, viewCh: 0, bg: '#808080',
  aligned: true, texSize: 2048, preset: 'Tinta piatta',
  base: { rough: .8, metal: 0, height: .5 }, bump: 1, emitStr: 1,
  st: { on: false, mode: 'mask', inv: false, rep: false, show: .45, cx: 0, cy: 0, w: 300, h: 300, rot: 0 },
};
let stImg = null, stTex = null, stEdit = false;

// ------------------------------------------------------------------ renderer
const canvas = $('#view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // i colori nelle texture sono già sRGB
renderer.autoClear = false;
const floatOK = renderer.extensions.has('EXT_color_buffer_float');

const mkRT = (w, h, o = {}) => new THREE.WebGLRenderTarget(w, h, {
  type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false, ...o });

const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
quad.frustumCulled = false;
const quadScene = new THREE.Scene(); quadScene.add(quad);
const QV = `varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,0.,1.); }`;
const qmat = (fs, uniforms, extra = {}) => new THREE.ShaderMaterial({ vertexShader: QV, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false, ...extra });

function pass(mat, target, clear = false) {
  quad.material = mat;
  renderer.setRenderTarget(target);
  if (clear) { renderer.setClearColor(0x000000, 0); renderer.clear(); }
  renderer.render(quadScene, quadCam);
}
function clearRT(rt, r = 0, g = 0, b = 0, a = 0) { renderer.setRenderTarget(rt); renderer.setClearColor(new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace), a); renderer.clear(); }

// ------------------------------------------------------------------ shader comuni
const copyMat = qmat(`uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor=texture2D(t,vUv); }`, { t: { value: null } });
const fillMat = qmat(`uniform vec4 c; void main(){ gl_FragColor=c; }`, { c: { value: new THREE.Vector4() } });

// Composito di un livello su un canale. Variante QUAD (livello pittura) e MESH (riempimento procedurale).
const NOISE = `
float h3(vec3 p){ p=fract(p*.3183099+.1); p*=17.; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
float vn(vec3 x){ vec3 i=floor(x), f=fract(x); f=f*f*(3.-2.*f);
  return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z); }
float fbm(vec3 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*vn(p); p=p*2.03+vec3(1.7,9.2,3.1); a*=.5; } return s/.97; }`;
const HSV = `
vec3 rgb2hsv(vec3 c){ vec4 K=vec4(0.,-1./3.,2./3.,-1.); vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g)); vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r)); float d=q.x-min(q.w,q.y); return vec3(abs(q.z+(q.w-q.y)/(6.*d+1e-10)),d/(q.x+1e-10),q.x); }
vec3 hsv2rgb(vec3 c){ vec4 K=vec4(1.,2./3.,1./3.,3.); vec3 p=abs(fract(c.xxx+K.xyz)*6.-K.www); return c.z*mix(K.xxx,clamp(p-K.xxx,0.,1.),c.y); }
vec3 adjust(vec3 c, vec3 a){ if(abs(a.x)<.001 && abs(a.y-1.)<.001 && abs(a.z-1.)<.001) return c; vec3 h=rgb2hsv(c); h.x=fract(h.x+a.x); h.y=clamp(h.y*a.y,0.,1.); h.z=clamp(h.z*a.z,0.,1.); return hsv2rgb(h); }`;
const LFS = (mesh, out) => `
uniform sampler2D tL,tS,tM; uniform float op,sOn,sOp,erase,lockA,mOn,mInv,sMaskOn,noiseOn,nScale,nContrast,nSeed;
uniform vec3 sCol,cA,cB,hsv;
varying vec2 vUv; ${mesh ? 'varying vec3 vP;' : ''}
${NOISE}${HSV}
float sAmt(){ return clamp(texture2D(tS,vUv).r,0.,1.)*sOp; }
vec4 applyStroke(vec4 L){ float s=sAmt();
  if(erase>.5) return vec4(L.rgb,L.a*(1.-s));
  if(lockA>.5) return vec4(mix(L.rgb,sCol,s),L.a);
  float a=s+L.a*(1.-s); vec3 c=a>0.0001?(sCol*s+L.rgb*L.a*(1.-s))/a:sCol; return vec4(c,a); }
float strokeA(float a){ float s=sAmt(); return erase>.5? a*(1.-s) : a+s*(1.-a); }
void main(){
  vec4 L;
  ${mesh ? `float n=0.; if(noiseOn>.5){ n=fbm(vP*nScale+nSeed); n=clamp((n-.5)*(1.+nContrast*5.)+.5,0.,1.); } L=vec4(mix(cA,cB,n),1.);`
         : `L=texture2D(tL,vUv); if(sOn>.5) L=applyStroke(L);`}
  L.rgb=adjust(L.rgb,hsv);
  float m=1.; if(mOn>.5){ float ma=texture2D(tM,vUv).a; if(sMaskOn>.5) ma=strokeA(ma); m=mInv>.5?1.-ma:ma; }
  float a=L.a*op*m;
  ${out}
}`;
const LU = { tL: { value: null }, tS: { value: null }, tM: { value: null }, op: { value: 1 }, sOn: { value: 0 }, sOp: { value: 1 },
  erase: { value: 0 }, lockA: { value: 0 }, mOn: { value: 0 }, mInv: { value: 0 }, sMaskOn: { value: 0 },
  noiseOn: { value: 0 }, nScale: { value: 4 }, nContrast: { value: .5 }, nSeed: { value: 0 },
  sCol: { value: new V3() }, cA: { value: new V3() }, cB: { value: new V3() }, hsv: { value: new V3(0, 1, 1) } };
const cb = o => ({ blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendEquationAlpha: THREE.AddEquation, ...o });
const BL = {
  normal: ['gl_FragColor=vec4(L.rgb,a);', cb({ blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor })],
  multiply: ['gl_FragColor=vec4(mix(vec3(1.),L.rgb,a),0.);', cb({ blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor })],
  add: ['gl_FragColor=vec4(L.rgb*a,0.);', cb({ blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor })],
  screen: ['gl_FragColor=vec4(L.rgb*a,0.);', cb({ blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcColorFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor })],
};
const MESH_VS = `varying vec2 vUv; varying vec3 vP; void main(){ vUv=uv; vP=position; gl_Position=vec4(uv*2.-1.,0.,1.); }`;
const quadBlend = {}, meshBlend = {};
for (const [k, [out, b]] of Object.entries(BL)) {
  quadBlend[k] = qmat(LFS(false, out), LU, b);
  meshBlend[k] = new THREE.ShaderMaterial({ vertexShader: MESH_VS, fragmentShader: LFS(true, out), uniforms: LU, side: THREE.DoubleSide, depthTest: false, depthWrite: false, ...b });
}
const commitMat = qmat(LFS(false, 'gl_FragColor=L;'), LU);
const commitMaskMat = qmat(`uniform sampler2D tL,tS; uniform float sOp,erase; varying vec2 vUv;
void main(){ float a=texture2D(tL,vUv).a; float s=clamp(texture2D(tS,vUv).r,0.,1.)*sOp; gl_FragColor=vec4(1.,1.,1., erase>.5? a*(1.-s) : a+s*(1.-a)); }`, LU);

// dilatazione: riempie i texel fuori dalle isole UV con il texel valido più vicino (niente cuciture)
// Dilatazione: ogni texel fuori dalle isole UV prende il colore del texel valido più vicino, su TUTTA la texture.
// La mappa dei vicini si calcola una volta per modello (jump flood); così niente cuciture né mipmap sporche da lontano.
const ENC = `vec4 enc(ivec2 p){ return vec4(float(p.x/256),float(p.x-(p.x/256)*256),float(p.y/256),float(p.y-(p.y/256)*256))/255.; }
ivec2 dec(vec4 t){ ivec4 b=ivec4(t*255.+.5); return ivec2(b.r*256+b.g, b.b*256+b.a); }`;
const jfaInit = qmat(`uniform sampler2D tM; ${ENC}
void main(){ ivec2 c=ivec2(gl_FragCoord.xy); gl_FragColor = texelFetch(tM,c,0).r>.5 ? enc(c) : vec4(1.); }`, { tM: { value: null } });
const jfaStep = qmat(`uniform sampler2D tJ; uniform int k; ${ENC}
void main(){ ivec2 c=ivec2(gl_FragCoord.xy), sz=textureSize(tJ,0); vec4 best=texelFetch(tJ,c,0); float bd=1e12;
  if(best.a<1. || best.b<1.){ ivec2 s=dec(best); bd=float((s.x-c.x)*(s.x-c.x)+(s.y-c.y)*(s.y-c.y)); } else best=vec4(1.);
  for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++){ ivec2 q=c+ivec2(i,j)*k; if(q.x<0||q.y<0||q.x>=sz.x||q.y>=sz.y) continue;
    vec4 t=texelFetch(tJ,q,0); if(t.r>=1. && t.g>=1. && t.b>=1. && t.a>=1.) continue; ivec2 s=dec(t);
    float d=float((s.x-c.x)*(s.x-c.x)+(s.y-c.y)*(s.y-c.y)); if(d<bd){ bd=d; best=t; } }
  gl_FragColor=best; }`, { tJ: { value: null }, k: { value: 1 } });
const dilMat = qmat(`uniform sampler2D tC,tN; ${ENC}
void main(){ ivec2 c=ivec2(gl_FragCoord.xy); vec4 t=texelFetch(tN,c,0);
  ivec2 s = (t.r>=1. && t.g>=1. && t.b>=1. && t.a>=1.) ? c : dec(t); gl_FragColor=texelFetch(tC,s,0); }`, { tC: { value: null }, tN: { value: null }, px: { value: new THREE.Vector2() } });
const normalMat = qmat(`uniform sampler2D h; uniform vec2 px; uniform float str; varying vec2 vUv;
void main(){ float l=texture2D(h,vUv-vec2(px.x,0.)).r, r=texture2D(h,vUv+vec2(px.x,0.)).r, d=texture2D(h,vUv-vec2(0.,px.y)).r, u=texture2D(h,vUv+vec2(0.,px.y)).r;
  vec3 n=normalize(vec3((l-r)*str,(d-u)*str,1.)); gl_FragColor=vec4(n*.5+.5,1.); }`, { h: { value: null }, px: { value: new THREE.Vector2() }, str: { value: 1 } });
const ormMat = qmat(`uniform sampler2D r,m; varying vec2 vUv; void main(){ gl_FragColor=vec4(1.,texture2D(r,vUv).r,texture2D(m,vUv).r,1.); }`, { r: { value: null }, m: { value: null } });

// ------------------------------------------------------------------ shader dab (spazio UV)
const DAB_VS = `attribute float curv; attribute float ao; attribute float part; attribute float isle; attribute vec3 ebar; attribute vec3 ecx; attribute vec3 ecv;
varying vec3 vP; varying vec3 vN; varying vec2 vUv; varying float vC; varying float vAO; varying float vPart; varying float vIsle; varying vec3 vEb; varying vec3 vEx; varying vec3 vEv;
void main(){ vP=position; vN=normal; vUv=uv; vC=curv; vAO=ao; vPart=part; vIsle=isle; vEb=ebar; vEx=ecx; vEv=ecv; gl_Position=vec4(uv*2.-1.,0.,1.); }`;
const DAB_FS = `
uniform int mode; uniform vec3 hit,tU,tV,tN,cam,mir; uniform float rad,flow,hard,uvMode,full,faceOn,lockA;
uniform sampler2D tip; uniform int curvMode; uniform float curvTh; uniform int selMode; uniform float selId;
uniform float occl; uniform sampler2D depthT; uniform mat4 VP,VM;
uniform float stOn,stInv,stRep,stRot; uniform sampler2D stT; uniform vec2 stC,stSize,scr;
uniform sampler2D src; uniform vec2 dUV,texel; uniform float blurR;
uniform sampler2D snap; uniform vec2 cOff; uniform float edgeW,edgeIrr,nS; uniform sampler2D grainT; uniform float grainOn,grainPx,grainAmt;
varying vec3 vP; varying vec3 vN; varying vec2 vUv; varying float vC; varying float vAO; varying float vPart; varying float vIsle; varying vec3 vEb; varying vec3 vEx; varying vec3 vEv;
${NOISE}
float edgeMask(vec3 alt){ float d=1e9; if(alt.x>0.) d=min(d,vEb.x*alt.x); if(alt.y>0.) d=min(d,vEb.y*alt.y); if(alt.z>0.) d=min(d,vEb.z*alt.z);
  float w=edgeW; if(edgeIrr>0.){ float n=fbm(vP*nS); w*=mix(1.,n*1.9,edgeIrr); } return 1.-smoothstep(w*.45,w,d); }
vec4 over(vec4 a, vec3 c, float k){ float na=k+a.a*(1.-k); vec3 rgb=na>0.0001?(c*k+a.rgb*a.a*(1.-k))/na:c; return vec4(rgb, lockA>.5?a.a:na); }
void main(){
  vec3 p = uvMode>.5 ? vec3(vUv,0.) : vP*mir;
  vec3 n = uvMode>.5 ? vec3(0.,0.,1.) : normalize(vN*mir);
  float face = smoothstep(0.,.3,abs(dot(n,normalize(cam-p))));
  float m = 1.;
  if(full<.5){
    vec3 d=p-hit; vec2 l=vec2(dot(d,tU),dot(d,tV))/rad;
    if(abs(l.x)>1.||abs(l.y)>1.) discard;
    m = texture2D(tip,l*.5+.5).r * (1.-smoothstep(hard,1.,length(l)));
    if(uvMode<.5 && occl<.5) m *= 1.-smoothstep(1.,1.6,abs(dot(d,tN))/rad);
    if(faceOn>.5) m *= face;
  } else if(stOn>.5 && uvMode<.5) m *= face;
  if(curvMode==1) m *= max(smoothstep(curvTh,curvTh+.15,-vC), edgeMask(vEx));
  if(curvMode==2) m *= max(smoothstep(curvTh,curvTh+.15,vC), edgeMask(vEv));
  if(curvMode==3) m *= smoothstep(curvTh,curvTh+.15,1.-2.*vAO);
  if(selMode==1 && abs(vPart-selId)>.5) m=0.;
  if(selMode==2 && abs(vIsle-selId)>.5) m=0.;
  vec4 cl = VP*vec4(p,1.); vec2 s = (cl.xy/cl.w)*.5+.5;
  float vis = (cl.w>0. && s.x>=0. && s.y>=0. && s.x<=1. && s.y<=1.) ? 1. : 0.;
  if(grainOn>.5 && full<.5){ float g=texture2D(grainT, s*scr/grainPx).r; m*=mix(1.,g,grainAmt); }
  if(occl>.5 && uvMode<.5 && (full<.5 || stOn>.5)){
    float dz=texture2D(depthT,s).r; float myz=-(VM*vec4(p,1.)).z;
    if(vis<.5 || myz > dz*1.004 + rad*.25 + 1e-4) m=0.;
  }
  vec4 stc = vec4(1.);
  if(stOn>.5){
    vec2 q = vec2(s.x,1.-s.y)*scr - stC; float cs=cos(-stRot), sn=sin(-stRot);
    q = vec2(cs*q.x-sn*q.y, sn*q.x+cs*q.y); vec2 su=q/stSize+.5;
    bool inside = su.x>=0. && su.y>=0. && su.x<=1. && su.y<=1.;
    if(stRep>.5){ su=fract(su); inside=true; }
    stc = texture2D(stT, vec2(su.x,1.-su.y));
    if(!inside || vis<.5) m=0.;
    else if(mode==4) m*=stc.a;
    else { float lum=dot(stc.rgb,vec3(.299,.587,.114)); m *= (stInv>.5?1.-lum:lum)*stc.a; }
  }
  if(m<=0.002) discard;
  float k = m*flow;
  if(mode==0){ gl_FragColor=vec4(k); return; }
  vec4 a = texture2D(src,vUv);
  if(mode==1){ vec4 b=texture2D(src,vUv-dUV); vec4 r=mix(a,b,clamp(k,0.,1.)); if(lockA>.5) r.a=a.a; gl_FragColor=r; return; }
  if(mode==2){ vec4 acc=vec4(a.rgb*a.a,a.a); float w=1.;
    for(int i=0;i<12;i++){ float an=float(i)*.5236; vec2 o=vec2(cos(an),sin(an))*blurR*texel;
      vec4 t1=texture2D(src,vUv+o); vec4 t2=texture2D(src,vUv+o*.5); acc+=vec4(t1.rgb*t1.a,t1.a)+vec4(t2.rgb*t2.a,t2.a); w+=2.; }
    acc/=w; vec4 b=vec4(acc.a>0.0001?acc.rgb/acc.a:a.rgb,acc.a); vec4 r=mix(a,b,clamp(k,0.,1.)); if(lockA>.5) r.a=a.a; gl_FragColor=r; return; }
  if(mode==3){ vec3 c=texture2D(snap,s+cOff).rgb; gl_FragColor=over(a,c,clamp(k*vis,0.,1.)); return; }
  gl_FragColor=over(a,stc.rgb,clamp(k,0.,1.));
}`;
const dummyTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); dummyTex.needsUpdate = true;
const DU = {
  mode: { value: 0 }, hit: { value: new V3() }, tU: { value: new V3() }, tV: { value: new V3() }, tN: { value: new V3() },
  cam: { value: new V3() }, mir: { value: new V3(1, 1, 1) }, rad: { value: 1 }, flow: { value: 1 }, hard: { value: .8 },
  uvMode: { value: 0 }, full: { value: 0 }, faceOn: { value: 1 }, lockA: { value: 0 }, tip: { value: dummyTex },
  curvMode: { value: 0 }, curvTh: { value: .2 }, selMode: { value: 0 }, selId: { value: 0 }, occl: { value: 1 }, depthT: { value: dummyTex },
  VP: { value: new THREE.Matrix4() }, VM: { value: new THREE.Matrix4() },
  stOn: { value: 0 }, stInv: { value: 0 }, stRep: { value: 0 }, stRot: { value: 0 }, stT: { value: dummyTex },
  stC: { value: new THREE.Vector2() }, stSize: { value: new THREE.Vector2(1, 1) }, scr: { value: new THREE.Vector2(1, 1) },
  src: { value: dummyTex }, dUV: { value: new THREE.Vector2() }, texel: { value: new THREE.Vector2() }, blurR: { value: 3 },
  snap: { value: dummyTex }, cOff: { value: new THREE.Vector2() }, edgeW: { value: .05 }, edgeIrr: { value: 0 }, nS: { value: 5 }, grainT: { value: dummyTex }, grainOn: { value: 0 }, grainPx: { value: 256 }, grainAmt: { value: 1 },
};
const dabBase = { vertexShader: DAB_VS, fragmentShader: DAB_FS, uniforms: DU, side: THREE.DoubleSide, depthTest: false, depthWrite: false };
const one = { blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor };
const dabMax = new THREE.ShaderMaterial({ ...dabBase, blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendEquationAlpha: THREE.MaxEquation, ...one });
const dabAdd = new THREE.ShaderMaterial({ ...dabBase, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendEquationAlpha: THREE.AddEquation, ...one });
const dabDirect = new THREE.ShaderMaterial({ ...dabBase, blending: THREE.NoBlending });
const maskMat = new THREE.ShaderMaterial({ vertexShader: DAB_VS, fragmentShader: 'void main(){ gl_FragColor=vec4(1.); }', side: THREE.DoubleSide, depthTest: false, depthWrite: false });

// ------------------------------------------------------------------ materiali intelligenti (procedurali, calcolati sulla mesh)
const MATLIB = `
uniform int chan, pat; uniform float R,nS2,pScale,pContrast,pWarp,pSeed,rA,rB,metal,hAmp,wOn,wRough,wMetal,wW,wIrr,dOn,dAmt,dRough,dAO,dTh,eMode,eAmt,preview;
uniform vec3 mA,mB,wCol,dCol,eCol;
vec3 voro(vec3 x){ vec3 p=floor(x), f=fract(x); float d1=8., d2=8., id=0.;
  for(int k=-1;k<=1;k++) for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++){ vec3 b=vec3(float(i),float(j),float(k));
    vec3 r=b+vec3(h3(p+b),h3(p+b+17.31),h3(p+b+41.17))-f; float d=dot(r,r);
    if(d<d1){ d2=d1; d1=d; id=h3(p+b+7.7); } else if(d<d2) d2=d; }
  return vec3(sqrt(d1),sqrt(d2),id); }
float edgeM(vec3 alt, float w, float irr){ float d=1e9; if(alt.x>0.) d=min(d,vEb.x*alt.x); if(alt.y>0.) d=min(d,vEb.y*alt.y); if(alt.z>0.) d=min(d,vEb.z*alt.z);
  if(irr>0.){ float n=fbm(vP*nS2); w*=mix(1.,n*1.9,irr); } return 1.-smoothstep(w*.45,w,d); }
float patt(vec3 q){
  vec3 w=q; if(pWarp>0.) w+=pWarp*1.5*vec3(fbm(q*.7),fbm(q*.7+5.2),fbm(q*.7+9.1));
  float t=.5;
  if(pat==1) t=fbm(w);
  else if(pat==2) t=voro(w).z;
  else if(pat==3){ vec3 v=voro(w); t=smoothstep(0.,.12,v.y-v.x); }
  else if(pat==4){ float r=length(w.xz)*3.+fbm(w*1.5)*.8; float f=fract(r); t=smoothstep(0.,.35,f)*smoothstep(1.,.55,f); }
  else if(pat==5) t=fbm(vec3(w.x*.12,w.y*7.,w.z*7.));
  else if(pat==6) t=1.-smoothstep(.66,.74,vn(w*3.));
  else if(pat==7){ vec3 a=abs(normalize(vN)); vec2 c=(a.x>a.y&&a.x>a.z?w.yz:(a.y>a.z?w.xz:w.xy))*2.; float cell=mod(floor(c.x)+floor(c.y),2.); t=cell>.5?sin(fract(c.x)*3.14159):sin(fract(c.y)*3.14159); }
  else if(pat==8){ float v=.5+.5*sin(w.x*2.+w.y+fbm(w*1.3)*(2.+pWarp*8.)); t=smoothstep(0.,.09,abs(v-.5)); }
  if(pat>0) t=clamp((t-.5)*(1.+pContrast*4.)+.5,0.,1.);
  return t; }
vec3 matEval(out float rough, out float met, out float hgt, out vec3 emi){
  vec3 q=vP/R*pScale+pSeed*.731;
  float t=pat==0?0.:patt(q);
  vec3 col=mix(mA,mB,t); rough=mix(rA,rB,t); met=metal; hgt=.5+(t-.5)*hAmp; emi=vec3(0.);
  if(eMode>2.5) emi=eCol*(1.-t)*eAmt; else if(eMode>1.5) emi=eCol*t*eAmt; else if(eMode>.5) emi=eCol*eAmt;
  if(wOn>.5){ float w = preview>.5 ? smoothstep(.58,.70,fbm(vP*4.+3.)) : edgeM(vEx,wW,wIrr); col=mix(col,wCol,w); rough=mix(rough,wRough,w); met=mix(met,wMetal,w); hgt-=w*.06; }
  if(dOn>.5){ float c = preview>.5 ? smoothstep(.56,.72,fbm(vP*2.5+11.)) : max(smoothstep(dTh,dTh+.2,vC), edgeM(vEv,wW*1.5,.5));
    float a = preview>.5 ? c : smoothstep(.15,.7,1.-vAO);
    float d=clamp(mix(c,a,dAO)*dAmt*(.55+.9*fbm(vP/R*9.)),0.,1.); col=mix(col,dCol,d); rough=mix(rough,dRough,d); }
  emi=clamp(emi,0.,1.);
  return col; }`;
const MAT_VARY = `varying vec2 vUv; varying vec3 vP; varying vec3 vN; varying float vC; varying float vAO; varying vec3 vEb; varying vec3 vEx; varying vec3 vEv;`;
const MAT_VS = `attribute float curv; attribute float ao; attribute vec3 ebar; attribute vec3 ecx; attribute vec3 ecv; ${MAT_VARY}
void main(){ vUv=uv; vP=position; vN=normal; vC=curv; vAO=ao; vEb=ebar; vEx=ecx; vEv=ecv; gl_Position=vec4(uv*2.-1.,0.,1.); }`;
const MAT_GEN_FS = `${MAT_VARY}${NOISE}${MATLIB}
void main(){ float rough,met,hgt; vec3 emi; vec3 col=matEval(rough,met,hgt,emi);
  vec3 o = chan==0 ? col : chan==1 ? vec3(rough) : chan==2 ? vec3(met) : chan==3 ? vec3(clamp(hgt,0.,1.)) : emi;
  gl_FragColor=vec4(o,1.); }`;
const PBR = `
vec3 pbr(vec3 alb, float r, float mt, vec3 em, vec3 n, vec3 V, vec3 L){
  vec3 H=normalize(L+V); vec3 base=pow(alb,vec3(2.2)); float rr=clamp(r,.045,1.), a2=rr*rr*rr*rr;
  vec3 F0=mix(vec3(.04),base,mt); vec3 diff=base*(1.-mt);
  float NdL=max(dot(n,L),0.), NdV=max(dot(n,V),.001), NdH=max(dot(n,H),0.);
  float D=a2/(3.14159*pow(NdH*NdH*(a2-1.)+1.,2.)); float kk=(rr+1.)*(rr+1.)/8.;
  float G=NdL/(NdL*(1.-kk)+kk)*NdV/(NdV*(1.-kk)+kk); vec3 F=F0+(1.-F0)*pow(1.-max(dot(H,V),0.),5.);
  vec3 spec=D*F*G/max(4.*NdL*NdV,.001);
  vec3 Rf=reflect(-V,n); float sky=smoothstep(-.3,.9,Rf.y);
  vec3 env=mix(mix(vec3(.10,.09,.08),vec3(.95,.93,.9),sky),vec3(.42),rr*.85);
  vec3 Fe=F0+(max(vec3(1.-rr),F0)-F0)*pow(1.-NdV,5.);
  float hemi=.5+.5*n.y;
  return pow(diff*(.18+.16*hemi+.95*NdL)+spec*NdL*2.2+env*Fe*(1.-rr*.5)+pow(em,vec3(2.2)),vec3(1./2.2)); }`;
const PREV_VS = `${MAT_VARY} varying vec3 vW;
void main(){ vUv=uv; vP=position; vN=normal; vC=0.; vAO=1.; vEb=vec3(1.); vEx=vec3(0.); vEv=vec3(0.); vec4 w=modelMatrix*vec4(position,1.); vW=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; }`;
const PREV_FS = `${MAT_VARY} varying vec3 vW; ${NOISE}${MATLIB}${PBR}
void main(){ float rough,met,hgt; vec3 emi; vec3 col=matEval(rough,met,hgt,emi);
  vec3 n=normalize(vN); vec3 sx=dFdx(vW), sy=dFdy(vW); vec2 dB=vec2(dFdx(hgt),dFdy(hgt))*1.2;
  vec3 R1=cross(sy,n), R2=cross(n,sx); float det=dot(sx,R1); n=normalize(abs(det)*n-sign(det)*(dB.x*R1+dB.y*R2));
  vec3 V=normalize(vec3(0.,0.,3.6)-vW); gl_FragColor=vec4(pbr(col,rough,met,emi,n,V,normalize(vec3(.5,.8,.7))),1.); }`;
const v3 = () => ({ value: new V3() }), fv = v => ({ value: v });
const MU = { chan: fv(0), pat: fv(0), R: fv(1), nS2: fv(5), pScale: fv(3), pContrast: fv(.5), pWarp: fv(0), pSeed: fv(0), rA: fv(.5), rB: fv(.5), metal: fv(0), hAmp: fv(0),
  wOn: fv(0), wRough: fv(.3), wMetal: fv(1), wW: fv(.02), wIrr: fv(.5), dOn: fv(0), dAmt: fv(.5), dRough: fv(.9), dAO: fv(.5), dTh: fv(.1), eMode: fv(0), eAmt: fv(1), preview: fv(0),
  mA: v3(), mB: v3(), wCol: v3(), dCol: v3(), eCol: v3() };
const matGenMat = new THREE.ShaderMaterial({ vertexShader: MAT_VS, fragmentShader: MAT_GEN_FS, uniforms: MU, side: THREE.DoubleSide, depthTest: false, depthWrite: false, blending: THREE.NoBlending });
const prevMat = new THREE.ShaderMaterial({ vertexShader: PREV_VS, fragmentShader: PREV_FS, uniforms: MU });
function setMatUniforms(m, R, preview) {
  const num = ['pScale', 'pContrast', 'pWarp', 'pSeed', 'rA', 'rB', 'metal', 'hAmp', 'wRough', 'wMetal', 'wIrr', 'dAmt', 'dRough', 'dAO', 'dTh', 'eMode', 'eAmt'];
  num.forEach(k => MU[k].value = +m[k] || 0);
  MU.pat.value = m.pat | 0; MU.wOn.value = m.wOn ? 1 : 0; MU.dOn.value = m.dOn ? 1 : 0; MU.preview.value = preview ? 1 : 0;
  MU.R.value = R; MU.nS2.value = 5 / R; MU.wW.value = Math.max(1e-4, (+m.wW || .2) * .12 * R);
  ['mA', 'mB', 'wCol', 'dCol', 'eCol'].forEach(k => hexToV(m[k] || '#000000', MU[k].value));
}

// ------------------------------------------------------------------ materiali vista (PBR semplificato)
const dispU = { map: { value: dummyTex }, rMap: { value: dummyTex }, mMap: { value: dummyTex }, hMap: { value: dummyTex }, eMap: { value: dummyTex }, kMap: { value: dummyTex },
  lit: { value: 1 }, bump: { value: 0 }, emitStr: { value: 1 }, viewMode: { value: 0 }, hasMask: { value: 0 },
  bg: { value: new V3(.5, .5, .5) }, camPos: { value: new V3() }, key: { value: new V3(0, 1, 0) } };
const dispMat = new THREE.ShaderMaterial({
  uniforms: dispU, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  vertexShader: `varying vec2 vUv; varying vec3 vN; varying vec3 vW; void main(){ vUv=uv; vN=normalize(mat3(modelMatrix)*normal); vec4 w=modelMatrix*vec4(position,1.); vW=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; }`,
  fragmentShader: `uniform sampler2D map,rMap,mMap,hMap,eMap,kMap; uniform float lit,bump,emitStr,hasMask; uniform int viewMode; uniform vec3 bg,camPos,key;
  varying vec2 vUv; varying vec3 vN; varying vec3 vW;
  vec3 toLin(vec3 c){ return pow(c,vec3(2.2)); }
  void main(){
    vec4 c=texture2D(map,vUv); vec3 alb=mix(bg,c.rgb,c.a);
    float r=texture2D(rMap,vUv).r, mt=texture2D(mMap,vUv).r, h=texture2D(hMap,vUv).r; vec3 em=texture2D(eMap,vUv).rgb;
    if(viewMode==1){ gl_FragColor=vec4(alb,1.); return; }
    if(viewMode==2){ gl_FragColor=vec4(vec3(r),1.); return; }
    if(viewMode==3){ gl_FragColor=vec4(vec3(mt),1.); return; }
    if(viewMode==4){ gl_FragColor=vec4(vec3(h),1.); return; }
    if(viewMode==5){ gl_FragColor=vec4(em,1.); return; }
    if(viewMode==6){ float k=hasMask>.5?texture2D(kMap,vUv).a:1.; gl_FragColor=vec4(mix(vec3(.08,.05,.02),vec3(1.),k),1.); return; }
    if(lit<.5){ gl_FragColor=vec4(clamp(alb+em*emitStr,0.,1.),1.); return; }
    float fd=gl_FrontFacing?1.:-1.; vec3 n=normalize(vN)*fd;
    if(bump>0.){ vec2 dx=dFdx(vUv), dy=dFdy(vUv); float b0=texture2D(hMap,vUv).r;
      vec2 dB=bump*vec2(texture2D(hMap,vUv+dx).r-b0, texture2D(hMap,vUv+dy).r-b0);
      vec3 sx=dFdx(vW), sy=dFdy(vW); vec3 R1=cross(sy,n), R2=cross(n,sx); float det=dot(sx,R1)*fd;
      vec3 g=sign(det)*(dB.x*R1+dB.y*R2); n=normalize(abs(det)*n-g); }
    vec3 V=normalize(camPos-vW), L=normalize(key), H=normalize(L+V);
    vec3 base=toLin(alb); float rr=clamp(r,.045,1.), a2=rr*rr*rr*rr;
    vec3 F0=mix(vec3(.04),base,mt); vec3 diff=base*(1.-mt);
    float NdL=max(dot(n,L),0.), NdV=max(dot(n,V),.001), NdH=max(dot(n,H),0.);
    float D=a2/(3.14159*pow(NdH*NdH*(a2-1.)+1.,2.)); float kk=(rr+1.)*(rr+1.)/8.;
    float G=NdL/(NdL*(1.-kk)+kk)*NdV/(NdV*(1.-kk)+kk); vec3 F=F0+(1.-F0)*pow(1.-max(dot(H,V),0.),5.);
    vec3 spec=D*F*G/max(4.*NdL*NdV,.001);
    vec3 R=reflect(-V,n); float sky=smoothstep(-.3,.9,R.y);
    vec3 env=mix(mix(vec3(.10,.09,.08),vec3(.95,.93,.9),sky),vec3(.42),rr*.85);
    vec3 Fe=F0+(max(vec3(1.-rr),F0)-F0)*pow(1.-NdV,5.);
    float hemi=.5+.5*n.y;
    vec3 col=diff*(.18+.16*hemi+.95*NdL)+spec*NdL*2.2+env*Fe*(1.-rr*.5)+toLin(em)*emitStr;
    gl_FragColor=vec4(pow(col,vec3(1./2.2)),1.); }` });
const depthMat = new THREE.ShaderMaterial({ side: THREE.DoubleSide,
  vertexShader: `varying float vz; void main(){ vec4 mv=modelViewMatrix*vec4(position,1.); vz=-mv.z; gl_Position=projectionMatrix*mv; }`,
  fragmentShader: `varying float vz; void main(){ gl_FragColor=vec4(vz,0.,0.,1.); }` });
const uvPlaneMat = new THREE.ShaderMaterial({ uniforms: { map: dispU.map, rMap: dispU.rMap, mMap: dispU.mMap, hMap: dispU.hMap, eMap: dispU.eMap, kMap: dispU.kMap, viewMode: dispU.viewMode, hasMask: dispU.hasMask },
  vertexShader: `varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
  fragmentShader: `uniform sampler2D map,rMap,mMap,hMap,eMap,kMap; uniform int viewMode; uniform float hasMask; varying vec2 vUv;
  void main(){ vec4 c=texture2D(map,vUv); vec2 g=floor(vUv*32.); float ch=mod(g.x+g.y,2.)*.08+.22; vec3 o=mix(vec3(ch),c.rgb,c.a);
    if(viewMode==2) o=vec3(texture2D(rMap,vUv).r); if(viewMode==3) o=vec3(texture2D(mMap,vUv).r); if(viewMode==4) o=vec3(texture2D(hMap,vUv).r);
    if(viewMode==5) o=texture2D(eMap,vUv).rgb; if(viewMode==6) o=vec3(hasMask>.5?texture2D(kMap,vUv).a:1.);
    gl_FragColor=vec4(o,1.); }` });

// ------------------------------------------------------------------ scene e camere
const scene3d = new THREE.Scene();
const sceneUV = new THREE.Scene();
const uvScene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, .01, 100);
const uvCam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 10);
const orbit = { target: new V3(), theta: .6, phi: 1.2, radius: 4 };
const uvView = { cx: .5, cy: .5, zoom: 1 };
const uvPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).translate(.5, .5, 0), uvPlaneMat);
sceneUV.add(uvPlane);
const raycaster = new THREE.Raycaster(); raycaster.firstHitOnly = true;

let geo = null, viewMesh = null, uvMesh = null, wire = null, uvLines = null, modelName = 'Sfera demo', uvSource = '', weld = null, nParts = 1, nIsles = 1;
let TS = 2048;
let layers = [], active = 0;
let strokeRT, scratch, compRT, uvMaskRT, depthRT, snapRT, nearRT;
const disp = {};
const pool = [];
const getRT = () => pool.pop() || mkRT(TS, TS);
const freeRT = r => { if (!r) return; (pool.length < 6 && r.width === TS) ? pool.push(r) : r.dispose(); };

// ------------------------------------------------------------------ geometria
function autoUV(g) {
  const pos = g.attributes.position, n = pos.count / 3;
  const cells = Math.ceil(n / 2), C = Math.ceil(Math.sqrt(cells)), cs = 1 / C;
  const cellPx = TS / C, p = Math.min(.2, 2.5 / cellPx), q = p * 2.4;
  const uv = new Float32Array(pos.count * 2);
  for (let t = 0; t < n; t++) {
    const c = t >> 1, cx = (c % C) * cs, cy = Math.floor(c / C) * cs;
    const tri = (t & 1) ? [[1 - p, 1 - p], [q, 1 - p], [1 - p, q]] : [[p, p], [1 - q, p], [p, 1 - q]];
    for (let k = 0; k < 3; k++) { uv[(t * 3 + k) * 2] = cx + tri[k][0] * cs; uv[(t * 3 + k) * 2 + 1] = cy + tri[k][1] * cs; }
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

function computeCurv(g) {
  const P = g.attributes.position.array, N = P.length / 3;
  g.computeBoundingBox(); const sz = g.boundingBox.getSize(new V3()).length() || 1;
  const q = 1e5 / sz, map = new Map(), id = new Int32Array(N); let cnt = 0;
  for (let i = 0; i < N; i++) {
    const k = Math.round(P[i * 3] * q) + ',' + Math.round(P[i * 3 + 1] * q) + ',' + Math.round(P[i * 3 + 2] * q);
    let v = map.get(k); if (v === undefined) { v = cnt++; map.set(k, v); } id[i] = v;
  }
  const wp = new Float32Array(cnt * 3), wn = new Float32Array(cnt * 3);
  for (let i = 0; i < N; i++) { const v = id[i]; wp[v * 3] = P[i * 3]; wp[v * 3 + 1] = P[i * 3 + 1]; wp[v * 3 + 2] = P[i * 3 + 2]; }
  const a = new V3(), b = new V3(), c = new V3(), e1 = new V3(), e2 = new V3();
  for (let t = 0; t < N; t += 3) {
    a.fromArray(P, t * 3); b.fromArray(P, t * 3 + 3); c.fromArray(P, t * 3 + 6);
    e1.subVectors(b, a); e2.subVectors(c, a); e1.cross(e2);
    for (let k = 0; k < 3; k++) { const v = id[t + k]; wn[v * 3] += e1.x; wn[v * 3 + 1] += e1.y; wn[v * 3 + 2] += e1.z; }
  }
  for (let v = 0; v < cnt; v++) { const l = Math.hypot(wn[v * 3], wn[v * 3 + 1], wn[v * 3 + 2]) || 1; wn[v * 3] /= l; wn[v * 3 + 1] /= l; wn[v * 3 + 2] /= l; }
  const acc = new Float32Array(cnt), ac = new Float32Array(cnt), d = new V3();
  const edge = (i, j) => { d.set(wp[j * 3] - wp[i * 3], wp[j * 3 + 1] - wp[i * 3 + 1], wp[j * 3 + 2] - wp[i * 3 + 2]); const l = d.length(); if (l < 1e-9) return; acc[i] += (wn[i * 3] * d.x + wn[i * 3 + 1] * d.y + wn[i * 3 + 2] * d.z) / l; ac[i]++; };
  for (let t = 0; t < N; t += 3) { const x = id[t], y = id[t + 1], z = id[t + 2]; edge(x, y); edge(y, x); edge(y, z); edge(z, y); edge(z, x); edge(x, z); }
  const cv = new Float32Array(cnt); for (let i = 0; i < cnt; i++) cv[i] = ac[i] ? acc[i] / ac[i] : 0;
  const sm = new Float32Array(cnt), sc = new Float32Array(cnt);
  for (let t = 0; t < N; t += 3) for (let k = 0; k < 3; k++) { const i = id[t + k], j = id[t + (k + 1) % 3]; sm[i] += cv[j]; sc[i]++; sm[j] += cv[i]; sc[j]++; }
  for (let i = 0; i < cnt; i++) cv[i] = (cv[i] + (sc[i] ? sm[i] / sc[i] : 0)) * .5;
  const absS = Array.from(cv, Math.abs).sort((x, y) => x - y); const ref = absS[Math.floor(absS.length * .95)] || 1;
  const out = new Float32Array(N); for (let i = 0; i < N; i++) out[i] = clamp(cv[id[i]] / ref, -1, 1);
  g.setAttribute('curv', new THREE.BufferAttribute(out, 1));
  return { id, wp, wn, cnt };
}

function computeEdges(g, wd) {
  // spigoli vivi (angolo > 25°): per ogni triangolo, altezza verso lo spigolo convesso/concavo opposto a ogni vertice
  const { id, wp, cnt } = wd, P = g.attributes.position.array, N = P.length / 3, nT = N / 3;
  const fn = new Float32Array(nT * 3), cen = new Float32Array(nT * 3), a = new V3(), b = new V3(), c = new V3(), e1 = new V3(), e2 = new V3();
  for (let t = 0; t < nT; t++) {
    a.fromArray(P, t * 9); b.fromArray(P, t * 9 + 3); c.fromArray(P, t * 9 + 6);
    e1.subVectors(b, a); e2.subVectors(c, a); e1.cross(e2).normalize(); fn.set([e1.x, e1.y, e1.z], t * 3);
    cen.set([(a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3], t * 3);
  }
  const emap = new Map();
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) {
    const u = id[t * 3 + (k + 1) % 3], v = id[t * 3 + (k + 2) % 3]; if (u === v) continue;
    const key = u < v ? u * cnt + v : v * cnt + u; let l = emap.get(key); if (!l) emap.set(key, l = []); l.push(t * 3 + k);
  }
  const ecx = new Float32Array(N * 3), ecv = new Float32Array(N * 3), ebar = new Float32Array(N * 3), sharpV = new Uint8Array(cnt);
  const cosT = Math.cos(25 * Math.PI / 180), n1 = new V3(), d = new V3();
  const alt = (t, k) => { a.fromArray(P, (t * 3 + k) * 3); b.fromArray(P, (t * 3 + (k + 1) % 3) * 3); c.fromArray(P, (t * 3 + (k + 2) % 3) * 3); e1.subVectors(b, a); e2.subVectors(c, a); const ar = e1.cross(e2).length(); return ar / (b.distanceTo(c) || 1); };
  const mark = (tk, arr) => { const t = (tk / 3) | 0, k = tk % 3, h = alt(t, k); for (let q = 0; q < 3; q++) arr[(t * 3 + q) * 3 + k] = h; sharpV[id[t * 3 + (k + 1) % 3]] = 1; sharpV[id[t * 3 + (k + 2) % 3]] = 1; };
  for (const l of emap.values()) {
    if (l.length === 1) { mark(l[0], ecx); continue; }
    const t1 = (l[0] / 3) | 0, t2 = (l[1] / 3) | 0;
    n1.fromArray(fn, t1 * 3); if (n1.dot(d.fromArray(fn, t2 * 3)) > cosT) continue;
    const k1 = l[0] % 3; a.fromArray(P, (t1 * 3 + (k1 + 1) % 3) * 3);
    const convex = d.fromArray(cen, t2 * 3).sub(a).dot(n1) < 0;
    mark(l[0], convex ? ecx : ecv); mark(l[1], convex ? ecx : ecv);
  }
  for (let i = 0; i < N; i++) ebar[i * 3 + (i % 3)] = 1;
  g.setAttribute('ebar', new THREE.BufferAttribute(ebar, 3)); g.setAttribute('ecx', new THREE.BufferAttribute(ecx, 3)); g.setAttribute('ecv', new THREE.BufferAttribute(ecv, 3));
  const cv = g.attributes.curv.array; for (let i = 0; i < N; i++) if (sharpV[id[i]]) cv[i] = 0;
}
function computeIslands(g) {
  const P = g.attributes.position.array, U = g.attributes.uv.array, N = P.length / 3;
  g.computeBoundingBox(); const sz = g.boundingBox.getSize(new V3()).length() || 1;
  const q = 1e5 / sz, par = new Int32Array(N); for (let i = 0; i < N; i++) par[i] = i;
  const find = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) par[a] = b; };
  const map = new Map();
  for (let i = 0; i < N; i++) {
    const k = Math.round(P[i * 3] * q) + ',' + Math.round(P[i * 3 + 1] * q) + ',' + Math.round(P[i * 3 + 2] * q) + '|' + Math.round(U[i * 2] * 1e5) + ',' + Math.round(U[i * 2 + 1] * 1e5);
    const o = map.get(k); if (o === undefined) map.set(k, i); else uni(i, o);
  }
  for (let t = 0; t < N; t += 3) { uni(t, t + 1); uni(t, t + 2); }
  const ids = new Map(), out = new Float32Array(N);
  for (let i = 0; i < N; i++) { const r = find(i); let v = ids.get(r); if (v === undefined) { v = ids.size; ids.set(r, v); } out[i] = v; }
  g.setAttribute('isle', new THREE.BufferAttribute(out, 1));
  return ids.size;
}

function mergeMeshes(root) {
  const parts = [];
  root.traverse(o => { if (o.isMesh && o.geometry?.attributes?.position) { let g = o.geometry; if (g.index) g = g.toNonIndexed(); o.updateMatrixWorld(); g = g.clone().applyMatrix4(o.matrixWorld); parts.push(g); } });
  if (!parts.length) throw new Error('Nessuna mesh nel file');
  const hasUV = parts.every(g => g.attributes.uv);
  let n = 0; parts.forEach(g => n += g.attributes.position.count);
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), uv = hasUV ? new Float32Array(n * 2) : null, part = new Float32Array(n);
  let o = 0;
  parts.forEach((g, pi) => {
    if (!g.attributes.normal) g.computeVertexNormals();
    const c = g.attributes.position.count, A = g.attributes;
    for (let i = 0; i < c; i++) {
      pos[(o + i) * 3] = A.position.getX(i); pos[(o + i) * 3 + 1] = A.position.getY(i); pos[(o + i) * 3 + 2] = A.position.getZ(i);
      nor[(o + i) * 3] = A.normal.getX(i); nor[(o + i) * 3 + 1] = A.normal.getY(i); nor[(o + i) * 3 + 2] = A.normal.getZ(i);
      if (uv) { uv[(o + i) * 2] = A.uv.getX(i); uv[(o + i) * 2 + 1] = A.uv.getY(i); }
      part[o + i] = pi;
    }
    o += c;
  });
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  if (uv) out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setAttribute('part', new THREE.BufferAttribute(part, 1));
  out.userData.nParts = parts.length;
  return out;
}

// ------------------------------------------------------------------ target texture
function allocTargets(size) {
  [strokeRT, scratch, compRT, uvMaskRT, ...Object.values(disp)].forEach(r => r?.dispose());
  pool.splice(0).forEach(r => r.dispose());
  TS = size;
  strokeRT = mkRT(TS, TS); scratch = mkRT(TS, TS); compRT = mkRT(TS, TS); uvMaskRT = mkRT(TS, TS);
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  for (const k of CHK) { disp[k] = mkRT(TS, TS, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter }); disp[k].texture.anisotropy = aniso; }
  dispU.map.value = disp.color.texture; dispU.rMap.value = disp.rough.texture; dispU.mMap.value = disp.metal.texture;
  dispU.hMap.value = disp.height.texture; dispU.eMap.value = disp.emit.texture;
  normalMat.uniforms.px.value.set(1 / TS, 1 / TS);
  DU.texel.value.set(1 / TS, 1 / TS);
  markDirty();
}
function renderUVMask() {
  uvMesh.material = maskMat;
  clearRT(uvMaskRT);
  renderer.render(uvScene, quadCam);
  // mappa del texel valido più vicino (jump flood, log2(TS)+1 passate)
  const o = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
  nearRT?.dispose(); nearRT = mkRT(TS, TS, o); const tmp = mkRT(TS, TS, o);
  jfaInit.uniforms.tM.value = uvMaskRT.texture; pass(jfaInit, nearRT, true);
  let a = nearRT, b = tmp;
  for (let k = TS >> 1; k >= 1; k >>= 1) { jfaStep.uniforms.tJ.value = a.texture; jfaStep.uniforms.k.value = k; pass(jfaStep, b, true); [a, b] = [b, a]; }
  jfaStep.uniforms.tJ.value = a.texture; jfaStep.uniforms.k.value = 1; pass(jfaStep, b, true); [a, b] = [b, a];
  nearRT = a; b.dispose();
}
const hexToV = (h, v = new V3()) => { const n = parseInt(h.slice(1), 16); return v.set((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); };
const vToHex = v => '#' + [v.x, v.y, v.z].map(x => Math.round(clamp(x, 0, 1) * 255).toString(16).padStart(2, '0')).join('');
function fillRT(rt, hex, a = 1) { const c = hexToV(hex); fillMat.uniforms.c.value.set(c.x, c.y, c.z, a); pass(fillMat, rt, false); }
function copyRT(srcTex, dst) { copyMat.uniforms.t.value = srcTex; pass(copyMat, dst, true); }

// ------------------------------------------------------------------ livelli
const uid = () => Math.random().toString(36).slice(2, 9);
function newLayer(name, kind = 'paint') {
  const ch = {}; CHK.forEach(k => ch[k] = { on: k === 'color', rt: null });
  return { id: uid(), name, kind, opacity: 1, visible: true, blend: 'normal', lock: false, hsv: [0, 1, 1], ch, mask: null,
    fill: { type: 'solid', a: S.color, b: '#3b2b20', scale: 6, contrast: .5, seed: 0, rough: .6, metal: 0, height: .5, hNoise: .3, emit: '#ff8a1f' } };
}
function ensureCh(L, k) { const c = L.ch[k]; if (!c.rt) { c.rt = getRT(); clearRT(c.rt); } c.on = true; return c; }
function ensureMask(L, white = true) { if (!L.mask) { L.mask = { rt: getRT(), on: true, inv: false }; clearRT(L.mask.rt, 1, 1, 1, white ? 1 : 0); } return L.mask; }
function layerRTs(L) { return [...CHK.map(k => L.ch[k].rt), L.mask?.rt].filter(Boolean); }
function freeLayer(L) { layerRTs(L).forEach(freeRT); CHK.forEach(k => L.ch[k].rt = null); L.mask = null; }
function cloneLayer(s, name) {
  const L = newLayer(name, s.kind);
  Object.assign(L, { opacity: s.opacity, visible: s.visible, blend: s.blend, lock: s.lock, hsv: [...s.hsv], fill: { ...s.fill } });
  CHK.forEach(k => { L.ch[k].on = s.ch[k].on; if (s.ch[k].rt) { L.ch[k].rt = getRT(); copyRT(s.ch[k].rt.texture, L.ch[k].rt); } });
  if (s.mask) { L.mask = { rt: getRT(), on: s.mask.on, inv: s.mask.inv }; copyRT(s.mask.rt.texture, L.mask.rt); }
  if (s.mat) { L.mat = { ...s.mat }; L.thumbC = s.thumbC; }
  return L;
}
function regenMat(L) {
  // ricalcola i canali del materiale intelligente (solo quando cambiano i parametri)
  const R = geo.boundingSphere?.radius || 1;
  setMatUniforms(L.mat, R, false);
  CHK.forEach((k, i) => {
    if (!L.ch[k].on) return;
    if (!L.ch[k].rt) L.ch[k].rt = getRT();
    MU.chan.value = i; uvMesh.material = matGenMat; clearRT(L.ch[k].rt); renderer.render(uvScene, quadCam);
  });
  L.matDirty = false; L.thumbC = matPreview(L.mat, 64);
}
const chActive = (L, k) => L.ch[k].on && (L.kind === 'fill' || !!L.ch[k].rt);
const isProc = L => L.kind !== 'paint';
function holderFor(L, key) {
  if (key === 'mask') return ensureMask(L);
  if (isProc(L)) return null;
  return ensureCh(L, key);
}

// ------------------------------------------------------------------ modello
function setModel(g, name, src, keepLayers = false) {
  if (geo) { geo.boundsTree = null; geo.dispose(); }
  [viewMesh, wire, uvLines].forEach(o => o && o.parent && o.parent.remove(o));
  wire?.geometry.dispose(); uvLines?.geometry.dispose();
  if (g.index) g = g.toNonIndexed();
  geo = g; modelName = name; uvSource = src;
  if (!geo.attributes.normal) geo.computeVertexNormals();
  if (!geo.attributes.uv) { autoUV(geo); uvSource = 'UV automatici'; }
  const N = geo.attributes.position.count;
  if (!geo.attributes.part) geo.setAttribute('part', new THREE.BufferAttribute(new Float32Array(N), 1));
  nParts = geo.userData.nParts || 1;
  geo.setAttribute('ao', new THREE.BufferAttribute(new Float32Array(N).fill(1), 1));
  weld = computeCurv(geo);
  computeEdges(geo, weld);
  nIsles = computeIslands(geo);
  geo.boundsTree = new MeshBVH(geo);
  viewMesh = new THREE.Mesh(geo, dispMat); viewMesh.raycast = acceleratedRaycast; scene3d.add(viewMesh);
  uvMesh = new THREE.Mesh(geo, maskMat); uvMesh.frustumCulled = false; uvScene.clear(); uvScene.add(uvMesh);
  wire = new THREE.LineSegments(new THREE.WireframeGeometry(geo), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: .28 }));
  wire.visible = S.wire; scene3d.add(wire);
  const uv = geo.attributes.uv.array, nT = N / 3, lp = new Float32Array(nT * 18), idx = geo.index.array;
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) {
    const i = idx[t * 3 + k], j = idx[t * 3 + (k + 1) % 3], o = (t * 3 + k) * 6;
    lp[o] = uv[i * 2]; lp[o + 1] = uv[i * 2 + 1]; lp[o + 2] = .001; lp[o + 3] = uv[j * 2]; lp[o + 4] = uv[j * 2 + 1]; lp[o + 5] = .001;
  }
  const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(lp, 3));
  uvLines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: .3 }));
  sceneUV.add(uvLines);
  renderUVMask();
  if (!keepLayers) {
    clearUndo(true);
    layers.forEach(freeLayer);
    const base = newLayer('Base'); ensureCh(base, 'color'); fillRT(base.ch.color.rt, '#d4cdc2');
    layers = [base, newLayer('Livello 1')]; active = 1;
  }
  frameModel();
  $('#hudModel').textContent = modelName;
  $('#modelInfo').textContent = `${nT.toLocaleString('it')} tri · ${nParts} parti · ${nIsles} isole`;
  refreshLayers(); markDirty();
}

function frameModel() {
  if (!geo) return;
  geo.computeBoundingSphere();
  const bs = geo.boundingSphere;
  orbit.target.copy(bs.center); orbit.radius = bs.radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.15;
  orbit.theta = .5; orbit.phi = 1.25;
  uvView.cx = .5; uvView.cy = .5; uvView.zoom = 1;
  updateCamera();
}
function updateCamera() {
  const o = orbit, sp = Math.sin(o.phi);
  camera.position.set(o.target.x + o.radius * sp * Math.sin(o.theta), o.target.y + o.radius * Math.cos(o.phi), o.target.z + o.radius * sp * Math.cos(o.theta));
  camera.up.set(0, 1, 0); camera.lookAt(o.target);
  const r = geo?.boundingSphere?.radius || 1;
  camera.near = Math.max(o.radius - r * 3, o.radius * .02, r * .001); camera.far = o.radius + r * 4;
  camera.updateProjectionMatrix(); camera.updateMatrixWorld();
  const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1, a = w / h, hh = .6 / uvView.zoom;
  uvCam.left = uvView.cx - hh * a; uvCam.right = uvView.cx + hh * a; uvCam.top = uvView.cy + hh; uvCam.bottom = uvView.cy - hh;
  uvCam.position.set(0, 0, 5); uvCam.lookAt(0, 0, 0);
  uvCam.updateProjectionMatrix(); uvCam.updateMatrixWorld();
  viewDirty = true;
}

// ------------------------------------------------------------------ composito per canale
let viewDirty = true;
const dirty = new Set(CHK);
function markDirty(k) { if (!k || k === 'mask' || k === 'all') CHK.forEach(c => dirty.add(c)); else dirty.add(k); }
function chBase(k) { return k === 'rough' ? S.base.rough : k === 'metal' ? S.base.metal : k === 'height' ? S.base.height : 0; }
function setLayerUniforms(L, k, opt = {}) {
  LU.op.value = opt.noOp ? 1 : L.opacity;
  const h = (k === 'color' && !opt.noHsv) ? L.hsv : [0, 1, 1]; LU.hsv.value.set(h[0], h[1], h[2]);
  const mk = !opt.noMask && L.mask && L.mask.on;
  LU.mOn.value = mk ? 1 : 0; LU.tM.value = L.mask ? L.mask.rt.texture : dummyTex; LU.mInv.value = L.mask?.inv ? 1 : 0;
  LU.sOn.value = 0; LU.sMaskOn.value = 0; LU.lockA.value = L.lock ? 1 : 0;
  if (opt.preview && stroke.active && stroke.acc) {
    if (stroke.holder === L.ch[k]) LU.sOn.value = 1;
    if (stroke.holder === L.mask) LU.sMaskOn.value = 1;
    LU.tS.value = strokeRT.texture; LU.sOp.value = stroke.opacity; LU.sCol.value.copy(stroke.col); LU.erase.value = stroke.erase ? 1 : 0;
  }
}
function drawLayer(L, k, target, opt = {}) {
  setLayerUniforms(L, k, opt);
  const blend = opt.blend || ((k === 'color' || k === 'emit') ? L.blend : 'normal');
  if (L.kind === 'fill') {
    const f = L.fill;
    LU.noiseOn.value = f.type === 'noise' ? 1 : 0; LU.nScale.value = f.scale / (geo.boundingSphere?.radius || 1); LU.nContrast.value = f.contrast; LU.nSeed.value = f.seed * 7.31;
    if (k === 'color') { hexToV(f.a, LU.cA.value); hexToV(f.b, LU.cB.value); }
    else if (k === 'emit') { hexToV(f.emit, LU.cA.value); LU.cB.value.copy(LU.cA.value); }
    else if (k === 'height') { LU.cA.value.setScalar(clamp(f.height - f.hNoise * .5, 0, 1)); LU.cB.value.setScalar(clamp(f.height + f.hNoise * .5, 0, 1)); }
    else { LU.cA.value.setScalar(f[k]); LU.cB.value.setScalar(f[k]); }
    uvMesh.material = meshBlend[blend] || meshBlend.normal;
    renderer.setRenderTarget(target); renderer.render(uvScene, quadCam);
  } else {
    LU.tL.value = L.ch[k].rt.texture;
    pass(quadBlend[blend] || quadBlend.normal, target);
  }
}
function compositeCh(k) {
  const b = chBase(k);
  clearRT(compRT, b, b, b, k === 'color' ? 0 : 1);
  let any = false;
  layers.forEach(L => { if (L.visible && chActive(L, k)) { drawLayer(L, k, compRT, { preview: true }); any = true; } });
  if (!any && k !== 'color') { fillMat.uniforms.c.value.set(b, b, b, 1); pass(fillMat, disp[k], true); return; } // pass (non clear) per aggiornare anche le mipmap
  dilMat.uniforms.tC.value = compRT.texture; dilMat.uniforms.tN.value = nearRT.texture;
  pass(dilMat, disp[k], true);
}
function compositeAll(force) { layers.forEach(L => { if (L.kind === 'mat' && L.matDirty) regenMat(L); }); for (const k of CHK) if (force || dirty.has(k)) compositeCh(k); dirty.clear(); }
function lightDir() {
  const f = new V3(), r = new V3(), u = new V3();
  camera.getWorldDirection(f); r.crossVectors(f, camera.up).normalize(); u.crossVectors(r, f);
  return f.multiplyScalar(-.75).addScaledVector(u, .55).addScaledVector(r, .35).normalize();
}
function renderView(target = null, forSnap = false) {
  renderer.setRenderTarget(target);
  const bg = new THREE.Color().setStyle(S.view === 'uv' ? '#1d1f23' : '#26292e', THREE.LinearSRGBColorSpace);
  renderer.setClearColor(bg, 1); renderer.clear();
  const L = layers[active];
  dispU.kMap.value = L?.mask ? L.mask.rt.texture : dummyTex; dispU.hasMask.value = L?.mask ? 1 : 0;
  dispU.viewMode.value = forSnap ? 1 : S.viewCh;
  if (S.view === 'uv') { uvLines.visible = !forSnap; renderer.render(sceneUV, uvCam); }
  else {
    dispU.lit.value = (S.lit && !forSnap) ? 1 : 0; dispU.camPos.value.copy(camera.position); dispU.key.value.copy(lightDir());
    dispU.bump.value = S.bump * (geo.boundingSphere?.radius || 1) * .09; dispU.emitStr.value = S.emitStr;
    hexToV(S.bg, dispU.bg.value);
    wire.visible = S.wire && !forSnap; renderer.render(scene3d, camera);
  }
}

// ------------------------------------------------------------------ undo
const undo = [], redo = [];
const allLayers = new Set();
const maxUndo = () => TS >= 4096 ? 4 : TS >= 2048 ? 14 : 30;
function disposeEntry(e) { if (e.type === 'paint') freeRT(e.rt); }
function gcLayers() {
  const live = new Set(layers);
  [...undo, ...redo].forEach(e => { if (e.type === 'struct') e.layers.forEach(l => live.add(l)); if (e.type === 'paint') live.add(e.layer); });
  allLayers.forEach(l => { if (!live.has(l)) { freeLayer(l); allLayers.delete(l); } });
}
function pushUndo(e) {
  redo.splice(0).forEach(disposeEntry);
  undo.push(e); while (undo.length > maxUndo()) disposeEntry(undo.shift());
  gcLayers(); updUndo();
}
function snapPaint(L, holder) { const r = getRT(); copyRT(holder.rt.texture, r); const e = { type: 'paint', layer: L, holder, rt: r }; pushUndo(e); return e; }
function snapStruct() { layers.forEach(l => allLayers.add(l)); pushUndo({ type: 'struct', layers: layers.slice(), active }); }
function swapEntry(e) {
  if (e.type === 'paint') { const c = e.holder.rt; e.holder.rt = e.rt; e.rt = c; }
  else { const c = layers, a = active; layers = e.layers; active = clamp(e.active, 0, layers.length - 1); e.layers = c; e.active = a; layers.forEach(l => allLayers.add(l)); c.forEach(l => allLayers.add(l)); }
}
function doUndo() { if (stroke.active) return; const e = undo.pop(); if (!e) return toast('Niente da annullare'); swapEntry(e); redo.push(e); markDirty(); refreshLayers(); updUndo(); toast('Annulla'); }
function doRedo() { if (stroke.active) return; const e = redo.pop(); if (!e) return toast('Niente da ripetere'); swapEntry(e); undo.push(e); markDirty(); refreshLayers(); updUndo(); toast('Ripeti'); }
function clearUndo(all) { undo.splice(0).forEach(disposeEntry); redo.splice(0).forEach(disposeEntry); if (all) allLayers.clear(); updUndo(); }
function updUndo() { $('#bUndo').disabled = !undo.length; $('#bRedo').disabled = !redo.length; }

// ------------------------------------------------------------------ punte pennello
function loadImgEarly(src) { return new Promise((r, j) => { const im = new Image(); im.onload = () => r(im); im.onerror = j; im.src = src; }); }
function rng(seed) { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; }
function tipCanvas(draw) { const c = document.createElement('canvas'); c.width = c.height = 256; const x = c.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, 256, 256); x.fillStyle = '#fff'; x.strokeStyle = '#fff'; draw(x); return c; }
function valueNoise(x, scale, seed, amt) {
  const r = rng(seed), g = 9, v = []; for (let i = 0; i < (g + 1) ** 2; i++) v.push(r());
  const id = x.getImageData(0, 0, 256, 256), d = id.data, r2 = rng(seed + 7);
  for (let y = 0; y < 256; y++) for (let xx = 0; xx < 256; xx++) {
    const fx = xx / 256 * (g - 1) * scale % (g - 1), fy = y / 256 * (g - 1) * scale % (g - 1), ix = fx | 0, iy = fy | 0, tx = fx - ix, ty = fy - iy;
    const a = v[iy * g + ix], b = v[iy * g + ix + 1], c = v[(iy + 1) * g + ix], e = v[(iy + 1) * g + ix + 1];
    const n = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
    const k = (y * 256 + xx) * 4; const val = d[k] * clamp(1 - amt + amt * (n * 1.4 - .2) + (r2() - .5) * amt * .6, 0, 1);
    d[k] = d[k + 1] = d[k + 2] = val;
  }
  x.putImageData(id, 0, 0);
}
const TIPS = [
  { id: 'round', name: 'Tondo', make: () => tipCanvas(x => { x.beginPath(); x.arc(128, 128, 126, 0, 7); x.fill(); }) },
  { id: 'square', name: 'Quadro', make: () => tipCanvas(x => { x.beginPath(); x.roundRect(10, 10, 236, 236, 18); x.fill(); }) },
  { id: 'chalk', name: 'Gesso', make: () => tipCanvas(x => { x.beginPath(); x.arc(128, 128, 120, 0, 7); x.fill(); valueNoise(x, 3, 11, .9); }) },
  { id: 'spray', name: 'Spruzzo', make: () => tipCanvas(x => { const r = rng(5); for (let i = 0; i < 260; i++) { const a = r() * 6.283, d = Math.sqrt(r()) * 118, s = 1 + r() * 4.5; x.globalAlpha = .4 + r() * .6; x.beginPath(); x.arc(128 + Math.cos(a) * d, 128 + Math.sin(a) * d, s, 0, 7); x.fill(); } }) },
  { id: 'bristle', name: 'Setole', make: () => tipCanvas(x => { const r = rng(3); for (let i = 0; i < 70; i++) { const yy = 20 + r() * 216, w = 1 + r() * 3.5, half = Math.sqrt(Math.max(0, 1 - ((yy - 128) / 112) ** 2)) * 70; x.globalAlpha = .35 + r() * .65; x.fillRect(128 - half - r() * 20, yy, half * 2 + r() * 30, w); } }) },
  { id: 'grain', name: 'Grana', make: () => tipCanvas(x => { x.beginPath(); x.arc(128, 128, 122, 0, 7); x.fill(); const id = x.getImageData(0, 0, 256, 256), d = id.data, r = rng(21); for (let i = 0; i < d.length; i += 4) { const v = d[i] * (r() < .55 ? 1 : .15); d[i] = d[i + 1] = d[i + 2] = v; } x.putImageData(id, 0, 0); }) },
  { id: 'blot', name: 'Macchia', make: () => tipCanvas(x => { const r = rng(9); x.beginPath(); for (let i = 0; i <= 64; i++) { const a = i / 64 * 6.283, d = 85 + r() * 38; i ? x.lineTo(128 + Math.cos(a) * d, 128 + Math.sin(a) * d) : x.moveTo(128 + d, 128); } x.fill(); valueNoise(x, 2, 4, .45); }) },
  { id: 'line', name: 'Taglio', make: () => tipCanvas(x => { x.beginPath(); x.ellipse(128, 128, 124, 26, 0, 0, 7); x.fill(); }) },
];
const tipTex = {}, tipCan = {}, tipGrain = {}, grainCan = {};
function registerTip(id, name, c, custom = false, grain = null) {
  const t = new THREE.CanvasTexture(c); t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  tipTex[id] = t; tipCan[id] = c;
  if (grain) { const g = new THREE.CanvasTexture(grain); g.wrapS = g.wrapT = THREE.RepeatWrapping; g.minFilter = THREE.LinearMipmapLinearFilter; tipGrain[id] = g; grainCan[id] = grain; }
  if (!TIPS.find(x => x.id === id)) TIPS.push({ id, name, custom });
}
TIPS.slice().forEach(t => registerTip(t.id, t.name, t.make()));
const LS = { get(k, d) { try { const v = localStorage.getItem('pinto.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem('pinto.' + k, JSON.stringify(v)); return true; } catch { return false; } } };
function loadCustomTips() {
  LS.get('tips', []).forEach(async o => {
    try {
      const im = await loadImgEarly(o.data), c = tipCanvas(x => x.drawImage(im, 0, 0, 256, 256));
      let g = null; if (o.grain) { const gi = await loadImgEarly(o.grain); g = document.createElement('canvas'); g.width = g.height = 256; g.getContext('2d').drawImage(gi, 0, 0, 256, 256); }
      registerTip(o.id, o.name, c, true, g); buildTips(); buildPresets();
    } catch { }
  });
}
function saveCustomTips() {
  const ok = LS.set('tips', TIPS.filter(t => t.custom).map(t => ({ id: t.id, name: t.name, data: tipCan[t.id].toDataURL('image/png'), grain: grainCan[t.id] ? grainCan[t.id].toDataURL('image/png') : null })));
  if (ok === false) toast('Spazio locale pieno: alcune punte non verranno ricordate');
}

// ------------------------------------------------------------------ preset
const BUILTIN = [
  { name: 'Tinta piatta', tip: 'round', hard: .85, spacing: .08, flow: 1, jitSize: 0, jitRot: 0, follow: false, air: false, pressSize: true, minSize: .2, pressOp: false },
  { name: 'Morbido', tip: 'round', hard: .05, spacing: .06, flow: .35, jitSize: 0, jitRot: 0, follow: false, air: false, pressSize: false, minSize: .2, pressOp: true },
  { name: 'Aerografo', tip: 'round', hard: 0, spacing: .05, flow: .06, jitSize: 0, jitRot: 0, follow: false, air: true, pressSize: false, minSize: .2, pressOp: true },
  { name: 'Rifinitura', tip: 'round', hard: .95, spacing: .05, flow: 1, jitSize: 0, jitRot: 0, follow: false, air: false, pressSize: true, minSize: .05, pressOp: false },
  { name: 'Gesso', tip: 'chalk', hard: .7, spacing: .15, flow: .9, jitSize: .1, jitRot: 1, follow: false, air: false, pressSize: true, minSize: .4, pressOp: true },
  { name: 'Setole', tip: 'bristle', hard: .8, spacing: .04, flow: .7, jitSize: 0, jitRot: 0, follow: true, air: false, pressSize: true, minSize: .3, pressOp: true },
  { name: 'Spruzzo', tip: 'spray', hard: .9, spacing: .35, flow: 1, jitSize: .3, jitRot: 1, follow: false, air: false, pressSize: false, minSize: .2, pressOp: false },
  { name: 'Macchie', tip: 'blot', hard: .7, spacing: .45, flow: .6, jitSize: .5, jitRot: 1, follow: false, air: false, pressSize: true, minSize: .3, pressOp: false },
  { name: 'Grana', tip: 'grain', hard: .6, spacing: .12, flow: .5, jitSize: 0, jitRot: 1, follow: false, air: false, pressSize: true, minSize: .3, pressOp: true },
  { name: 'Calligrafico', tip: 'line', hard: .9, spacing: .03, flow: 1, jitSize: 0, jitRot: 0, follow: false, air: false, pressSize: true, minSize: .15, pressOp: false, rot: 45 },
];
let customPresets = LS.get('presets', []);
const PKEYS = ['tip', 'hard', 'spacing', 'flow', 'jitSize', 'jitRot', 'follow', 'air', 'pressSize', 'minSize', 'pressOp', 'rot', 'grainScale', 'grainAmt'];
function applyPreset(p) { PKEYS.forEach(k => { if (p[k] !== undefined) S[k] = p[k]; }); if (p.rot === undefined) S.rot = 0; S.preset = p.name; syncUI(); }
function tipPreview(c, p, w, h) {
  const x = c.getContext('2d'); x.clearRect(0, 0, w, h);
  const tip = tipCan[p.tip] || tipCan.round, a = document.createElement('canvas'); a.width = a.height = 64;
  const ax = a.getContext('2d'); ax.drawImage(tip, 0, 0, 64, 64);
  const id = ax.getImageData(0, 0, 64, 64), d = id.data, hd = p.hard ?? .8;
  for (let i = 0; i < d.length; i += 4) { const v = d[i]; d[i] = 236; d[i + 1] = 232; d[i + 2] = 226; const rr = Math.hypot((i / 4 % 64) - 31.5, (i / 4 / 64 | 0) - 31.5) / 32; d[i + 3] = v * (1 - clamp((rr - hd) / Math.max(.01, 1 - hd), 0, 1)); }
  ax.putImageData(id, 0, 0);
  const steps = 60, r = rng(2);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, px = 10 + t * (w - 20), py = h / 2 + 8 + Math.sin(t * 6.283) * h * .18, pr = Math.sin(t * Math.PI);
    const sz = (h * .5) * (p.pressSize ? (p.minSize + (1 - p.minSize) * pr) : 1) * (1 - r() * (p.jitSize || 0));
    x.globalAlpha = clamp((p.flow || 1) * (p.pressOp ? pr : 1) * (p.air ? 4 : 1), 0, 1) * (p.air ? .5 : 1);
    const ang = (p.rot || 0) * Math.PI / 180 + (p.follow ? Math.atan(Math.cos(t * 6.283) * 1.2) : 0) + (r() - .5) * 6.283 * (p.jitRot || 0);
    x.save(); x.translate(px, py); x.rotate(ang); x.drawImage(a, -sz / 2, -sz / 2, sz, sz); x.restore();
  }
}
function buildPresets() {
  const box = $('#presets'); box.textContent = '';
  [...BUILTIN, ...customPresets].forEach(p => {
    const b = document.createElement('button'); b.className = 'tile preset' + (S.preset === p.name ? ' on' : '');
    const c = document.createElement('canvas'); c.width = 260; c.height = 92; b.append(c);
    const s = document.createElement('span'); s.textContent = p.name; b.append(s);
    b.onclick = () => { applyPreset(p); };
    box.append(b); tipPreview(c, p, 260, 92);
  });
  $('#presetName').textContent = S.preset;
}
function buildTips() {
  const box = $('#tips'); box.textContent = '';
  TIPS.forEach(t => {
    const b = document.createElement('button'); b.className = 'tile' + (S.tip === t.id ? ' on' : ''); b.title = t.name;
    const c = document.createElement('canvas'); c.width = c.height = 64; c.getContext('2d').drawImage(tipCan[t.id], 0, 0, 64, 64); b.append(c);
    b.onclick = () => { S.tip = t.id; buildTips(); };
    box.append(b);
  });
}

// ------------------------------------------------------------------ hit test
const ndc = new THREE.Vector2();
function cssSize() { return [canvas.clientWidth || 1, canvas.clientHeight || 1]; }
function hitTest(x, y) {
  const [w, h] = cssSize();
  if (S.view === 'uv') {
    const u = uvCam.left + (x / w) * (uvCam.right - uvCam.left), v = uvCam.top - (y / h) * (uvCam.top - uvCam.bottom);
    return { point: new V3(u, v, 0), normal: new V3(0, 0, 1), uv: new THREE.Vector2(u, v), wpp: (uvCam.top - uvCam.bottom) / h, corner: -1 };
  }
  ndc.set(x / w * 2 - 1, -(y / h) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const r = raycaster.intersectObject(viewMesh, false)[0];
  if (!r) return null;
  const f = new V3(); camera.getWorldDirection(f);
  const dist = f.dot(r.point.clone().sub(camera.position));
  const wpp = 2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / h;
  return { point: r.point.clone(), normal: (r.face ? r.face.normal.clone() : f.clone().negate()), uv: r.uv ? r.uv.clone() : null, wpp, corner: r.faceIndex != null ? geo.index.array[r.faceIndex * 3] : -1 };
}
const _tri = new THREE.Triangle(), _bc = new V3();
function uvAtPoint(p) {
  const res = geo.boundsTree.closestPointToPoint(p);
  if (!res) return null;
  const idx = geo.index.array, P = geo.attributes.position, U = geo.attributes.uv, f = res.faceIndex;
  const ia = idx[f * 3], ib = idx[f * 3 + 1], ic = idx[f * 3 + 2];
  _tri.a.fromBufferAttribute(P, ia); _tri.b.fromBufferAttribute(P, ib); _tri.c.fromBufferAttribute(P, ic);
  _tri.getBarycoord(res.point, _bc);
  return new THREE.Vector2(U.getX(ia) * _bc.x + U.getX(ib) * _bc.y + U.getX(ic) * _bc.z, U.getY(ia) * _bc.x + U.getY(ib) * _bc.y + U.getY(ic) * _bc.z);
}
function selFromHit(h, mode) {
  if (mode === 'none') return [0, 0];
  if (!h || h.corner < 0) return null;
  const a = geo.attributes[mode === 'part' ? 'part' : 'isle'];
  return [mode === 'part' ? 1 : 2, a.getX(h.corner)];
}

// ------------------------------------------------------------------ preparazione proiezione
function ensureScreenRTs() {
  const v = renderer.getDrawingBufferSize(new THREE.Vector2());
  const w = Math.max(1, Math.round(v.x / 2)), h = Math.max(1, Math.round(v.y / 2));
  if (!depthRT || depthRT.width !== w || depthRT.height !== h) {
    depthRT?.dispose(); snapRT?.dispose();
    depthRT = new THREE.WebGLRenderTarget(w, h, { type: floatOK ? THREE.FloatType : THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, generateMipmaps: false });
    snapRT = new THREE.WebGLRenderTarget(v.x, v.y, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: true, generateMipmaps: false });
  }
}
function prepareProjection(needSnap) {
  ensureScreenRTs();
  const cam = S.view === 'uv' ? uvCam : camera;
  cam.updateMatrixWorld();
  DU.VP.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  DU.VM.value.copy(cam.matrixWorldInverse);
  DU.cam.value.copy(S.view === 'uv' ? new V3(uvView.cx, uvView.cy, 5) : camera.position);
  DU.uvMode.value = S.view === 'uv' ? 1 : 0;
  const [w, h] = cssSize(); DU.scr.value.set(w, h);
  if (S.view === '3d') {
    scene3d.overrideMaterial = depthMat; wire.visible = false;
    renderer.setRenderTarget(depthRT); renderer.setClearColor(new THREE.Color().setRGB(6e4, 0, 0, THREE.LinearSRGBColorSpace), 1); renderer.clear();
    renderer.render(scene3d, camera); scene3d.overrideMaterial = null;
    DU.depthT.value = depthRT.texture;
  }
  if (needSnap) { if (dirty.size) compositeAll(); renderView(snapRT, true); DU.snap.value = snapRT.texture; viewDirty = true; }
  const st = S.st;
  DU.stOn.value = (st.on && stTex) ? 1 : 0; DU.stT.value = stTex || dummyTex; DU.stInv.value = st.inv ? 1 : 0; DU.stRep.value = st.rep ? 1 : 0;
  DU.stC.value.set(st.cx, st.cy); DU.stSize.value.set(st.w, st.h); DU.stRot.value = st.rot;
  DU.occl.value = S.occl ? 1 : 0; DU.faceOn.value = S.face ? 1 : 0;
  DU.curvMode.value = S.curv; DU.curvTh.value = S.curvTh; DU.selMode.value = 0;
  const R = geo.boundingSphere?.radius || 1; DU.edgeW.value = Math.max(1e-4, S.edgeW * .12 * R); DU.edgeIrr.value = S.edgeIrr; DU.nS.value = 5 / R;
  DU.lockA.value = (layers[active].lock && S.target !== 'mask') ? 1 : 0;
}
function mirrors() {
  if (S.view === 'uv') return [new V3(1, 1, 1)];
  const out = [new V3(1, 1, 1)];
  S.mirror.forEach((on, ax) => { if (!on) return; const n = out.length; for (let i = 0; i < n; i++) { const m = out[i].clone(); m.setComponent(ax, -1); out.push(m); } });
  return out;
}
function strokeColor() { return S.target === 'mask' ? new V3(1, 1, 1) : isScalar(S.target) ? new V3().setScalar(S.value) : hexToV(S.color); }

// ------------------------------------------------------------------ tratto
const stroke = { active: false, acc: false, erase: false, opacity: 1, col: new V3(), holder: null, layer: null, undo: null, start: null, last: null, sm: null, lz: null, dist: 0, prevHit: null, pid: null, line: false, lineT: null, hold: null, len: 0 };
const clone = { src: null, off: null, setting: false };
let pendingPick = null; // generazione maschera da parte/isola toccata
let lastEnd = null;
const tmpU = new V3(), tmpV = new V3(), camR = new V3(), camU = new V3(), camF = new V3();

function uvRender(mat, target) { uvMesh.material = mat; renderer.setRenderTarget(target); renderer.render(uvScene, quadCam); }

function strokeBegin(x, y, pr, az, pen = false) {
  const L = layers[active];
  if (pendingPick) { const fn = pendingPick; pendingPick = null; return fn(hitTest(x, y)); }
  if (!L.visible) return toast('Il livello è nascosto');
  if (S.tool === 'picker') return pickColor(x, y);
  if (S.tool === 'clone' && (clone.setting || !clone.src)) {
    if (!clone.setting) return toast('Imposta prima la sorgente del clone');
    const [w, h] = cssSize(); clone.src = { x, y, u: x / w, v: 1 - y / h }; clone.off = null; clone.setting = false;
    $('#bCloneSrc').classList.remove('on'); showCloneMark(x, y); return toast('Sorgente impostata');
  }
  let holder = holderFor(L, S.target);
  if (!holder) { S.target = 'mask'; holder = holderFor(L, 'mask'); syncTarget(); toast(L.kind === 'mat' ? 'Materiale: dipingi sulla sua maschera' : 'Livello di riempimento: dipingi sulla sua maschera'); }
  const directStencil = S.tool === 'brush' && S.st.on && stTex && S.st.mode === 'color';
  prepareProjection(S.tool === 'clone');
  const h0 = hitTest(x, y);
  const sel = selFromHit(h0, S.limit);
  if (!sel) return toast('Inizia il tratto sul modello per limitarlo a parte/isola');
  DU.selMode.value = sel[0]; DU.selId.value = sel[1];
  if (S.tool === 'fill') return doFill(L, holder);
  const e = snapPaint(L, holder);
  Object.assign(stroke, { active: true, holder, layer: L, undo: e, acc: (S.tool === 'brush' && !directStencil) || S.tool === 'eraser', erase: S.tool === 'eraser', opacity: S.opacity,
    col: strokeColor(), start: { x, y, p: pr }, last: { x, y, p: pr }, sm: { x, y, p: pr }, lz: { x, y }, dist: 0, prevHit: null, az, line: false, len: 0, hold: { x, y }, pf: pen ? null : pr });
  stroke.mode = S.tool === 'smudge' ? 1 : S.tool === 'blur' ? 2 : S.tool === 'clone' ? 3 : directStencil ? 4 : 0;
  if (stroke.acc) clearRT(strokeRT);
  if (S.tool === 'clone') {
    const [w, h] = cssSize(); const u = x / w, v = 1 - y / h;
    if (!clone.off || !S.aligned) clone.off = { x: clone.src.u - u, y: clone.src.v - v };
    DU.cOff.value.set(clone.off.x, clone.off.y);
  }
  // Pencil: niente timbro al contatto (picchi di pressione); il primo timbro parte al primo movimento
  stroke.defer = pen && stroke.mode !== 3;
  if (!stroke.defer) dab(x, y, pr, 0);
  armLine();
  markDirty(S.target);
}
function armLine() { clearTimeout(stroke.lineT); if (S.quick && !stroke.line) stroke.lineT = setTimeout(enterLine, 480); }
function enterLine() { if (!stroke.active || stroke.line || stroke.len < 24) return; stroke.line = true; redrawLine(stroke.lastRaw?.x ?? stroke.sm.x, stroke.lastRaw?.y ?? stroke.sm.y, stroke.sm.p); toast('Linea retta'); }
function redrawLine(x, y, p) {
  if (stroke.acc) clearRT(strokeRT); else copyRT(stroke.undo.rt.texture, stroke.holder.rt);
  stroke.prevHit = null;
  const s = stroke.start, dx = x - s.x, dy = y - s.y, len = Math.hypot(dx, dy), ang = Math.atan2(dy, dx);
  const step = Math.max(.75, (stroke.mode === 1 ? .04 : S.spacing) * diamPx(p));
  const n = Math.max(1, Math.ceil(len / step));
  for (let i = 0; i <= n; i++) dab(s.x + dx * i / n, s.y + dy * i / n, p, ang);
  stroke.last = { x, y, p }; stroke.sm = { x, y, p };
  markDirty(S.target);
}
function strokeMove(x, y, pr, az) {
  if (!stroke.active) return;
  stroke.az = az; stroke.lastRaw = { x, y };
  // filtro passa-basso sulla pressione: elimina picchi e cadute improvvise del Pencil
  stroke.pf = stroke.pf == null ? pr : stroke.pf + (pr - stroke.pf) * .45; pr = stroke.pf;
  if (stroke.defer) { stroke.defer = false; const p0 = Math.min(stroke.start.p, pr); stroke.start.p = stroke.last.p = stroke.sm.p = p0; dab(stroke.start.x, stroke.start.y, p0, 0); }
  if (stroke.line) { redrawLine(x, y, stroke.sm.p); return; }
  // linea retta: se il Pencil resta fermo, scatta il timer
  if (Math.hypot(x - stroke.hold.x, y - stroke.hold.y) > 3) { stroke.hold = { x, y }; armLine(); }
  // lazy (corda)
  let tx = x, ty = y;
  if (S.lazy > 0) {
    const dx = x - stroke.lz.x, dy = y - stroke.lz.y, d = Math.hypot(dx, dy);
    if (d > S.lazy) { stroke.lz.x += dx * (d - S.lazy) / d; stroke.lz.y += dy * (d - S.lazy) / d; }
    tx = stroke.lz.x; ty = stroke.lz.y; showLazy(tx, ty);
  }
  const k = 1 - S.stab * .92, sm = stroke.sm;
  sm.x += (tx - sm.x) * k; sm.y += (ty - sm.y) * k; sm.p += (pr - sm.p) * Math.min(1, k * 1.5);
  const L = stroke.last, dx = sm.x - L.x, dy = sm.y - L.y, len = Math.hypot(dx, dy);
  if (len < .01) return;
  stroke.len += len;
  const ang = Math.atan2(dy, dx);
  const sp = stroke.mode === 1 ? .04 : stroke.mode === 2 ? .12 : S.spacing;
  let pos = 0;
  while (true) {
    const pnow = L.p + (sm.p - L.p) * (pos / len);
    const step = Math.max(.75, sp * diamPx(pnow));
    const need = step - stroke.dist;
    if (pos + need > len) break;
    pos += need; stroke.dist = 0;
    const t = pos / len;
    dab(L.x + dx * t, L.y + dy * t, L.p + (sm.p - L.p) * t, ang);
  }
  stroke.dist += len - pos;
  stroke.last = { x: sm.x, y: sm.y, p: sm.p };
  if (stroke.mode === 3 && clone.off) { const [w, h] = cssSize(); showCloneMark(sm.x + clone.off.x * w, sm.y - clone.off.y * h); }
  markDirty(S.target);
}
function strokeEnd() {
  if (!stroke.active) return;
  clearTimeout(stroke.lineT);
  if (stroke.defer) { stroke.defer = false; dab(stroke.start.x, stroke.start.y, stroke.start.p, 0); } // tocco singolo
  const hd = stroke.holder;
  if (stroke.acc) {
    LU.tL.value = hd.rt.texture; LU.tS.value = strokeRT.texture; LU.sOn.value = 1; LU.sOp.value = stroke.opacity;
    LU.sCol.value.copy(stroke.col); LU.erase.value = stroke.erase ? 1 : 0; LU.lockA.value = (stroke.layer.lock && hd !== stroke.layer.mask) ? 1 : 0;
    LU.hsv.value.set(0, 1, 1); LU.mOn.value = 0; LU.op.value = 1;
    pass(hd === stroke.layer.mask ? commitMaskMat : commitMat, scratch, true);
    const t = hd.rt; hd.rt = scratch; scratch = t;
  }
  stroke.active = false;
  lastEnd = { ...stroke.last };
  if (!isScalar(S.target) && S.target !== 'mask' && !stroke.erase) addRecent(S.color);
  if (stroke.mode === 3) $('#cloneMark').style.display = clone.src ? 'block' : 'none';
  $('#lazyDot').style.display = 'none';
  markDirty(S.target); refreshThumbs();
}
const diamPx = p => S.size * (S.pressSize ? S.minSize + (1 - S.minSize) * p : 1) * (S.taperIn > 0 && stroke.active && !stroke.line ? clamp(stroke.len / S.taperIn, .08, 1) : 1);

function dab(x, y, p, ang) {
  const h = hitTest(x, y);
  if (!h) { stroke.prevHit = null; return; }
  const rPx = diamPx(p) / 2 * (1 - Math.random() * S.jitSize);
  const rad = Math.max(rPx * h.wpp, 1e-6);
  const cam = S.view === 'uv' ? null : camera;
  if (cam) { cam.getWorldDirection(camF); camR.crossVectors(camF, cam.up).normalize(); camU.crossVectors(camR, camF).normalize(); }
  else { camF.set(0, 0, -1); camR.set(1, 0, 0); camU.set(0, 1, 0); }
  let n;
  if (S.proj === 'surf' && cam) {
    n = h.normal.clone().normalize();
    tmpU.crossVectors(camU, n); if (tmpU.lengthSq() < 1e-6) tmpU.copy(camR); tmpU.normalize(); tmpV.crossVectors(n, tmpU);
  } else { n = camF.clone().negate(); tmpU.copy(camR); tmpV.copy(camU); }
  let a = THREE.MathUtils.degToRad(S.rot) + (S.follow ? ang : 0) + (Math.random() - .5) * Math.PI * 2 * S.jitRot;
  if (S.penRot && stroke.az != null) a += stroke.az;
  const c = Math.cos(a), s = Math.sin(a);
  DU.tU.value.copy(tmpU).multiplyScalar(c).addScaledVector(tmpV, s);
  DU.tV.value.copy(tmpV).multiplyScalar(c).addScaledVector(tmpU, -s);
  DU.tN.value.copy(n); DU.hit.value.copy(h.point); DU.rad.value = rad;
  DU.hard.value = Math.min(S.hard, .985); DU.tip.value = tipTex[S.tip] || tipTex.round; DU.full.value = 0;
  const gr = tipGrain[S.tip]; DU.grainOn.value = gr ? 1 : 0; DU.grainT.value = gr || dummyTex; DU.grainPx.value = 256 * S.grainScale; DU.grainAmt.value = S.grainAmt;
  const pOp = S.pressOp ? clamp(p, 0, 1) : 1;
  const hd = stroke.holder;
  const mirs = mirrors();
  if (stroke.mode === 0) {
    DU.mode.value = 0; DU.flow.value = S.flow * pOp;
    const mat = S.air ? dabAdd : dabMax;
    for (const m of mirs) { DU.mir.value.copy(m); uvRender(mat, strokeRT); }
  } else {
    DU.mode.value = stroke.mode; DU.flow.value = S.flow * pOp * S.opacity;
    DU.blurR.value = clamp(rPx * .12, 1.5, 10) * TS / 2048;
    for (let mi = 0; mi < mirs.length; mi++) {
      const m = mirs[mi];
      if (stroke.mode === 1) {
        let cur, prev;
        if (mi === 0) { cur = h.uv; prev = stroke.prevHit?.uv; }
        else if (stroke.prevHit) { cur = uvAtPoint(h.point.clone().multiply(m)); prev = uvAtPoint(stroke.prevHit.point.clone().multiply(m)); }
        if (!cur || !prev) continue;
        const d = cur.clone().sub(prev); if (d.length() > .05) continue;
        DU.dUV.value.copy(d);
      }
      copyRT(hd.rt.texture, scratch);
      DU.src.value = hd.rt.texture; DU.mir.value.copy(m);
      uvRender(dabDirect, scratch);
      const t = hd.rt; hd.rt = scratch; scratch = t;
    }
    DU.src.value = dummyTex;
  }
  stroke.prevHit = h;
}

function doFill(L, hd) {
  snapPaint(L, hd);
  clearRT(strokeRT);
  DU.full.value = 1; DU.mode.value = 0; DU.flow.value = 1; DU.mir.value.set(1, 1, 1);
  const directStencil = S.st.on && stTex && S.st.mode === 'color';
  if (directStencil) {
    DU.mode.value = 4; DU.flow.value = S.opacity; copyRT(hd.rt.texture, scratch); DU.src.value = hd.rt.texture;
    uvRender(dabDirect, scratch); const t = hd.rt; hd.rt = scratch; scratch = t; DU.src.value = dummyTex;
  } else {
    uvRender(dabMax, strokeRT);
    LU.tL.value = hd.rt.texture; LU.tS.value = strokeRT.texture; LU.sOn.value = 1; LU.sOp.value = S.opacity;
    LU.sCol.value.copy(strokeColor()); LU.erase.value = 0; LU.lockA.value = (L.lock && hd !== L.mask) ? 1 : 0; LU.hsv.value.set(0, 1, 1); LU.mOn.value = 0;
    pass(hd === L.mask ? commitMaskMat : commitMat, scratch, true); const t = hd.rt; hd.rt = scratch; scratch = t;
  }
  DU.full.value = 0; DU.selMode.value = 0;
  if (!isScalar(S.target) && S.target !== 'mask') addRecent(S.color);
  markDirty(S.target); refreshThumbs();
  toast(S.limit === 'part' ? 'Parte riempita' : S.limit === 'isle' ? 'Isola UV riempita' : S.curv ? 'Riempito con maschera' : 'Riempito');
}

const pickBuf = new Uint8Array(4);
function pickColor(x, y) {
  const h = hitTest(x, y); if (!h || !h.uv) return;
  compositeAll();
  const u = h.uv.x - Math.floor(h.uv.x), v = h.uv.y - Math.floor(h.uv.y);
  const k = isScalar(S.target) ? S.target : S.target === 'emit' ? 'emit' : 'color';
  renderer.readRenderTargetPixels(disp[k], Math.floor(u * TS), Math.floor(v * TS), 1, 1, pickBuf);
  if (isScalar(k)) { S.value = pickBuf[0] / 255; syncUI(); toast('Valore ' + S.value.toFixed(2)); return; }
  setColor('#' + [0, 1, 2].map(i => pickBuf[i].toString(16).padStart(2, '0')).join(''));
  toast('Colore ' + S.color);
}

// ------------------------------------------------------------------ maschere generate
function genMask(kind, hit) {
  const L = layers[active];
  const hadMask = !!L.mask;
  if (hadMask) snapPaint(L, L.mask); else snapStruct();
  const M = ensureMask(L, false);
  clearRT(M.rt);
  prepareProjection(false);
  DU.full.value = 1; DU.mode.value = 0; DU.flow.value = 1; DU.mir.value.set(1, 1, 1); DU.stOn.value = 0; DU.occl.value = 0; DU.faceOn.value = 0;
  DU.curvMode.value = 0; DU.selMode.value = 0; DU.curvTh.value = S.genTh;
  if (kind === 'edge') DU.curvMode.value = 1;
  if (kind === 'cav') DU.curvMode.value = 2;
  if (kind === 'ao') DU.curvMode.value = 3;
  if (kind === 'part' || kind === 'isle') { const s = selFromHit(hit, kind); if (!s) { toast('Tocca il modello'); return; } DU.selMode.value = s[0]; DU.selId.value = s[1]; }
  uvRender(dabMax, M.rt);
  DU.full.value = 0; DU.selMode.value = 0;
  M.on = true; S.target = 'mask';
  markDirty(); refreshLayers(); syncTarget();
  toast({ edge: 'Maschera dai bordi', cav: 'Maschera dalle cavità', ao: 'Maschera da occlusione', part: 'Maschera dalla parte', isle: 'Maschera dall\'isola UV' }[kind]);
}
async function computeAO() {
  if (!weld) return;
  const { id, wp, wn, cnt } = weld, N = id.length;
  geo.computeBoundingSphere(); const maxD = geo.boundingSphere.radius * .6, eps = geo.boundingSphere.radius * 1e-3;
  const R = 20, dirs = []; const r = rng(17);
  for (let i = 0; i < R; i++) { const u = (i + r()) / R, phi = 2.39996 * i; const s = Math.sqrt(u); dirs.push([Math.cos(phi) * s, Math.sin(phi) * s, Math.sqrt(1 - u)]); }
  const ao = new Float32Array(cnt), ray = new THREE.Ray(), n = new V3(), t = new V3(), b = new V3(), o = new V3();
  toast('Calcolo AO…');
  for (let v0 = 0; v0 < cnt; v0 += 1500) {
    for (let v = v0; v < Math.min(cnt, v0 + 1500); v++) {
      n.fromArray(wn, v * 3); t.set(1, 0, 0); if (Math.abs(n.x) > .9) t.set(0, 1, 0); b.crossVectors(n, t).normalize(); t.crossVectors(b, n);
      o.fromArray(wp, v * 3).addScaledVector(n, eps);
      let occ = 0;
      for (const d of dirs) {
        ray.origin.copy(o); ray.direction.set(0, 0, 0).addScaledVector(t, d[0]).addScaledVector(b, d[1]).addScaledVector(n, d[2]).normalize();
        const hh = geo.boundsTree.raycastFirst(ray, THREE.DoubleSide, 0, maxD);
        if (hh) occ += 1 - hh.distance / maxD;
      }
      ao[v] = 1 - occ / R;
    }
    toast(`Calcolo AO… ${Math.round(Math.min(cnt, v0 + 1500) / cnt * 100)}%`);
    await new Promise(r => setTimeout(r, 0));
  }
  const a = geo.attributes.ao; for (let i = 0; i < N; i++) a.array[i] = ao[id[i]]; a.needsUpdate = true;
  toast('AO pronto: usalo in maschere e limiti');
}

// ------------------------------------------------------------------ input
const touches = new Map();
let gesture = null, penDown = false, mouseNav = null, longPress = null;
const ring = $('#ring'), cloneMark = $('#cloneMark'), lazyDot = $('#lazyDot');
function showRing(x, y) {
  const d = S.tool === 'fill' || S.tool === 'picker' ? 10 : S.size;
  ring.style.display = 'block'; ring.style.width = ring.style.height = d + 'px';
  ring.style.transform = `translate(${x - d / 2}px,${y - d / 2}px)`;
}
function showLazy(x, y) { lazyDot.style.display = 'block'; lazyDot.style.left = x + 'px'; lazyDot.style.top = y + 'px'; showRing(x, y); }
function showCloneMark(x, y) { cloneMark.style.display = 'block'; cloneMark.style.left = x + 'px'; cloneMark.style.top = y + 'px'; }
function local(e) { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
// Pencil: un evento con pressione 0 (tipico al sollevamento) NON è un tocco a metà pressione: va scartato.
const pressOf = e => e.pointerType === 'pen' ? (e.pressure > 0 ? Math.pow(e.pressure, S.pCurve) : null) : e.pointerType === 'touch' ? .8 : 1;
const azOf = e => e.azimuthAngle ?? (e.tiltX || e.tiltY ? Math.atan2(e.tiltY, e.tiltX) : null);

canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('pointerdown', e => {
  try { canvas.setPointerCapture(e.pointerId); } catch { }
  const [x, y] = local(e);
  closePops(); closeHSB();
  if (e.pointerType === 'touch') {
    if (penDown) return;
    if (pendingPick && touches.size === 0) { strokeBegin(x, y, .8, null); return; }
    touches.set(e.pointerId, { x, y, x0: x, y0: y });
    if (stroke.active && touches.size > 1) cancelFingerStroke();
    startGesture();
    if (touches.size === 1 && S.finger && !stEdit) { gesture.paint = true; strokeBegin(x, y, .8, null); stroke.pid = e.pointerId; }
    else if (touches.size === 1 && !stEdit) { longPress = setTimeout(() => { if (gesture && gesture.max === 1 && gesture.moved < 8) { pickColor(x, y); gesture.picked = true; } }, 550); }
    return;
  }
  if (e.pointerType === 'mouse' && (e.button === 2 || e.button === 1 || (e.button === 0 && e.altKey && S.tool !== 'clone'))) {
    mouseNav = { x, y, pan: e.button === 1 || e.shiftKey }; return;
  }
  if (e.pointerType === 'mouse' && e.button === 0 && e.altKey && S.tool === 'clone') { clone.setting = true; strokeBegin(x, y, 1); return; }
  if (stEdit) { mouseNav = { x, y, st: true }; return; }
  penDown = e.pointerType === 'pen';
  stroke.pid = e.pointerId;
  if (e.shiftKey && lastEnd && ['brush', 'eraser', 'smudge', 'blur', 'clone'].includes(S.tool)) {
    strokeBegin(lastEnd.x, lastEnd.y, lastEnd.p ?? 1, null);
    if (stroke.active) { stroke.line = true; redrawLine(x, y, pressOf(e) ?? .3); }
  } else strokeBegin(x, y, pressOf(e) ?? .2, azOf(e), e.pointerType === 'pen');
  showRing(x, y);
});
canvas.addEventListener('pointermove', e => {
  const [x, y] = local(e);
  if (e.pointerType === 'touch') {
    const t = touches.get(e.pointerId); if (!t) return;
    t.x = x; t.y = y;
    if (gesture) gesture.moved = Math.max(gesture.moved, Math.hypot(x - t.x0, y - t.y0));
    if (gesture?.paint && stroke.active && e.pointerId === stroke.pid) { strokeMove(x, y, .8, null); return; }
    updateGesture(); return;
  }
  if (mouseNav) {
    const dx = x - mouseNav.x, dy = y - mouseNav.y; mouseNav.x = x; mouseNav.y = y;
    if (mouseNav.st) { S.st.cx += dx; S.st.cy += dy; placeStencil(); }
    else if (mouseNav.pan || S.view === 'uv') pan(dx, dy); else rotate(dx, dy);
    return;
  }
  if (stroke.active && e.pointerId === stroke.pid) {
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const c of (evs.length ? evs : [e])) { const pr = pressOf(c); if (pr === null) continue; const [cx, cy] = local(c); strokeMove(cx, cy, pr, azOf(c)); }
  }
  if (!(stroke.active && S.lazy > 0)) showRing(x, y);
});
function endPointer(e) {
  if (e.pointerType === 'touch') {
    if (gesture?.paint && e.pointerId === stroke.pid) strokeEnd();
    touches.delete(e.pointerId);
    clearTimeout(longPress);
    if (!touches.size && gesture) {
      const dt = performance.now() - gesture.t0;
      if (!gesture.paint && !gesture.picked && dt < 300 && gesture.moved < 12) { if (gesture.max === 2) doUndo(); else if (gesture.max === 3) doRedo(); }
      gesture = null;
    } else if (gesture) gesture.base = null;
    return;
  }
  if (mouseNav) { mouseNav = null; return; }
  if (e.pointerId === stroke.pid) { strokeEnd(); stroke.pid = null; }
  penDown = false;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch' && !stroke.active) ring.style.display = 'none'; });
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  const k = Math.exp(e.deltaY * .0015);
  if (stEdit) { S.st.w /= k; S.st.h /= k; placeStencil(); return; }
  zoom(k);
}, { passive: false });

function cancelFingerStroke() {
  stroke.active = false; clearTimeout(stroke.lineT);
  const e = undo.pop(); if (e) { swapEntry(e); disposeEntry(e); }
  markDirty(); updUndo(); if (gesture) gesture.paint = false;
}
function startGesture() {
  if (!gesture) gesture = { t0: performance.now(), max: 0, moved: 0, base: null };
  gesture.max = Math.max(gesture.max, touches.size); gesture.base = null;
  if (touches.size > 1) clearTimeout(longPress);
}
function tState() {
  const a = [...touches.values()];
  if (a.length === 1) return { cx: a[0].x, cy: a[0].y, d: 1, ang: 0, n: 1 };
  const [p, q] = a; return { cx: (p.x + q.x) / 2, cy: (p.y + q.y) / 2, d: Math.hypot(p.x - q.x, p.y - q.y) || 1, ang: Math.atan2(q.y - p.y, q.x - p.x), n: a.length };
}
function updateGesture() {
  if (!gesture || gesture.paint) return;
  const s = tState();
  if (!gesture.base || gesture.base.n !== s.n) { gesture.base = s; return; }
  const b = gesture.base, dx = s.cx - b.cx, dy = s.cy - b.cy;
  if (stEdit) {
    S.st.cx += dx; S.st.cy += dy;
    if (s.n >= 2) { const k = s.d / b.d; S.st.w *= k; S.st.h *= k; S.st.rot += s.ang - b.ang; }
    placeStencil();
  } else if (s.n === 1) { if (gesture.moved > 6) { clearTimeout(longPress); S.view === 'uv' ? pan(dx, dy) : rotate(dx, dy); } }
  else { pan(dx, dy); zoom(b.d / s.d); }
  gesture.base = s;
}
function rotate(dx, dy) { orbit.theta -= dx * .008; orbit.phi = clamp(orbit.phi - dy * .008, .05, Math.PI - .05); updateCamera(); }
function pan(dx, dy) {
  const [, h] = cssSize();
  if (S.view === 'uv') { const wpp = (uvCam.top - uvCam.bottom) / h; uvView.cx -= dx * wpp; uvView.cy += dy * wpp; updateCamera(); return; }
  const wpp = 2 * orbit.radius * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / h;
  camera.getWorldDirection(camF); camR.crossVectors(camF, camera.up).normalize(); camU.crossVectors(camR, camF);
  orbit.target.addScaledVector(camR, -dx * wpp).addScaledVector(camU, dy * wpp); updateCamera();
}
function zoom(k) {
  if (S.view === 'uv') uvView.zoom = clamp(uvView.zoom / k, .2, 40);
  else { const r = geo?.boundingSphere?.radius || 1; orbit.radius = clamp(orbit.radius * k, r * .05, r * 30); }
  updateCamera();
}

// ------------------------------------------------------------------ stencil
const stEl = $('#stencilImg');
function placeStencil() {
  const st = S.st;
  stEl.style.display = stImg && st.on ? 'block' : 'none';
  stEl.style.width = st.w + 'px'; stEl.style.height = st.h + 'px';
  stEl.style.opacity = stEdit ? Math.max(.6, st.show) : st.show;
  stEl.style.transform = `translate(${st.cx - st.w / 2}px,${st.cy - st.h / 2}px) rotate(${st.rot}rad)`;
  stEl.style.outlineColor = stEdit ? 'var(--acc)' : '#fff6';
}
function centerStencil() {
  if (!stImg) return;
  const [w, h] = cssSize(), a = stImg.naturalWidth / stImg.naturalHeight, H = h * .6;
  Object.assign(S.st, { cx: w / 2, cy: h / 2, h: H, w: H * a, rot: 0 }); placeStencil();
}
function loadStencil(file) {
  const url = URL.createObjectURL(file), im = new Image();
  im.onload = () => {
    stImg = im; stEl.src = url;
    stTex?.dispose(); stTex = new THREE.Texture(im); stTex.needsUpdate = true; stTex.minFilter = THREE.LinearMipmapLinearFilter; stTex.wrapS = stTex.wrapT = THREE.RepeatWrapping;
    S.st.on = true; centerStencil(); syncUI(); $('#stInfo').textContent = file.name.slice(0, 22); toast('Stencil caricato');
  };
  im.src = url;
}

// ------------------------------------------------------------------ livelli UI
const EYE = '<svg viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
function refreshLayers() {
  const box = $('#layers'); box.textContent = '';
  if (!layers.length) return;
  active = clamp(active, 0, layers.length - 1);
  for (let i = layers.length - 1; i >= 0; i--) {
    const L = layers[i], row = document.createElement('div'); row.className = 'layer' + (i === active ? ' on' : '');
    const th = document.createElement('canvas'); th.width = th.height = 64; th.dataset.i = i; th.dataset.t = 'c';
    if (i === active && S.target !== 'mask') th.classList.add('tg');
    th.onclick = ev => { ev.stopPropagation(); active = i; if (S.target === 'mask') S.target = isProc(L) ? 'mask' : 'color'; refreshLayers(); syncTarget(); };
    row.append(th);
    if (L.mask) {
      const mk = document.createElement('canvas'); mk.width = mk.height = 64; mk.dataset.i = i; mk.dataset.t = 'm';
      if (i === active && S.target === 'mask') mk.classList.add('tg');
      if (!L.mask.on) mk.classList.add('off');
      mk.onclick = ev => { ev.stopPropagation(); active = i; S.target = 'mask'; refreshLayers(); syncTarget(); };
      row.append(mk);
    }
    const nm = document.createElement('div'); nm.className = 'nm';
    const name = document.createElement('input'); name.value = L.name; name.id = 'ln_' + L.id; name.setAttribute('aria-label', 'Nome livello');
    name.onchange = () => { L.name = name.value || 'Livello'; };
    name.onfocus = () => { if (active !== i) { active = i; refreshLayers(); } };
    const chs = document.createElement('div'); chs.className = 'chs';
    CH.forEach(c => {
      const b = document.createElement('button'); b.textContent = c.s; b.title = c.name + (L.ch[c.k].on ? ' attivo' : ' spento');
      if (L.ch[c.k].on) b.classList.add('on');
      b.onclick = ev => { ev.stopPropagation(); L.ch[c.k].on = !L.ch[c.k].on; if (L.ch[c.k].on && L.kind === 'paint') ensureCh(L, c.k); if (L.kind === 'mat') L.matDirty = true; markDirty(c.k); refreshLayers(); };
      chs.append(b);
    });
    if (L.kind === 'fill') { const k = document.createElement('span'); k.className = 'kind'; k.textContent = L.fill.type === 'noise' ? 'rumore' : 'riemp.'; chs.append(k); }
    if (L.kind === 'mat') { const k = document.createElement('span'); k.className = 'kind'; k.textContent = 'materiale'; chs.append(k); }
    nm.append(name, chs);
    const eye = document.createElement('button'); eye.innerHTML = EYE; eye.title = 'Visibilità'; if (!L.visible) eye.classList.add('off');
    eye.onclick = ev => { ev.stopPropagation(); L.visible = !L.visible; markDirty(); refreshLayers(); };
    row.append(nm, eye);
    row.onclick = () => { if (active !== i) { active = i; if (layers[i].kind === 'fill' && S.target !== 'mask' && !layers[i].mask) {} refreshLayers(); syncTarget(); } };
    box.append(row);
  }
  const L = layers[active];
  $('#sLOp').value = L.opacity; $('#sLOp').nextElementSibling.textContent = Math.round(L.opacity * 100) + '%';
  $('#selBlend').value = L.blend; $('#cLock').checked = L.lock;
  $('#layerInfo').textContent = L.name;
  $('#maskInfo').textContent = L.mask ? (L.mask.on ? 'attiva' : 'spenta') + (L.mask.inv ? ' · invertita' : '') : 'nessuna';
  $('#cMaskOn').checked = !!L.mask?.on; $('#cMaskInv').checked = !!L.mask?.inv;
  $('#secFill').hidden = L.kind !== 'fill';
  if (L.kind === 'fill') syncFillUI(L);
  $('#secMatEdit').hidden = L.kind !== 'mat';
  if (L.kind === 'mat') syncMatUI(L);
  [['aHue', 0, v => (v * 360).toFixed(0) + '°'], ['aSat', 1, v => Math.round(v * 100) + '%'], ['aVal', 2, v => Math.round(v * 100) + '%']].forEach(([id, i, f]) => { $('#' + id).value = L.hsv[i]; $('#' + id).nextElementSibling.textContent = f(L.hsv[i]); });
  refreshThumbs();
  viewDirty = true;
}
const thumbBuf = new Uint8Array(64 * 64 * 4); let thumbRT = null;
function drawThumb(c, rt, alphaOnly) {
  thumbRT ||= mkRT(64, 64);
  copyMat.uniforms.t.value = rt.texture; pass(copyMat, thumbRT, true);
  renderer.readRenderTargetPixels(thumbRT, 0, 0, 64, 64, thumbBuf);
  const x = c.getContext('2d'), id = x.createImageData(64, 64);
  for (let y = 0; y < 64; y++) id.data.set(thumbBuf.subarray((63 - y) * 256, (64 - y) * 256), y * 256);
  if (alphaOnly) for (let i = 0; i < id.data.length; i += 4) { const a = id.data[i + 3]; id.data[i] = id.data[i + 1] = id.data[i + 2] = a; id.data[i + 3] = 255; }
  x.putImageData(id, 0, 0);
}
function refreshThumbs() {
  $$('#layers canvas').forEach(c => {
    const L = layers[+c.dataset.i]; if (!L) return;
    if (c.dataset.t === 'm') { if (L.mask) drawThumb(c, L.mask.rt, true); return; }
    if (L.kind === 'mat') { if (L.thumbC) c.getContext('2d').drawImage(L.thumbC, 0, 0, 64, 64); return; }
    if (L.kind === 'fill') {
      const x = c.getContext('2d'); x.fillStyle = L.fill.a; x.fillRect(0, 0, 64, 64);
      if (L.fill.type === 'noise') { x.fillStyle = L.fill.b; const r = rng(3); for (let i = 0; i < 40; i++) { x.globalAlpha = r(); x.fillRect(r() * 64, r() * 64, 8 + r() * 10, 8 + r() * 10); } x.globalAlpha = 1; }
      return;
    }
    const k = (c.classList.contains('tg') && S.target !== 'mask' && L.ch[S.target]?.rt) ? S.target : CHK.find(k => L.ch[k].rt);
    if (k) drawThumb(c, L.ch[k].rt, false);
  });
}
function layerOp(fn) { snapStruct(); fn(); markDirty(); refreshLayers(); syncTarget(); }
$('#lAdd').onclick = () => layerOp(() => { layers.splice(active + 1, 0, newLayer('Livello ' + layers.length)); active++; if (S.target === 'mask') S.target = 'color'; });
$('#lAddFill').onclick = () => layerOp(() => { const L = newLayer('Riempimento ' + layers.length, 'fill'); L.fill.a = S.color; ensureMask(L, true); layers.splice(active + 1, 0, L); active++; S.target = 'mask'; toast('Livello di riempimento: dipingi la maschera per rivelarlo'); });
$('#lDup').onclick = () => layerOp(() => { const L = cloneLayer(layers[active], layers[active].name + ' copia'); layers.splice(active + 1, 0, L); active++; });
$('#lUp').onclick = () => { if (active < layers.length - 1) layerOp(() => { [layers[active], layers[active + 1]] = [layers[active + 1], layers[active]]; active++; }); };
$('#lDown').onclick = () => { if (active > 0) layerOp(() => { [layers[active], layers[active - 1]] = [layers[active - 1], layers[active]]; active--; }); };
function flatten(L, keepMaskOpacity) {
  // rasterizza un livello (riempimento o pittura) in un nuovo livello di pittura
  if (L.kind === 'mat' && L.matDirty) regenMat(L);
  const M = newLayer(L.name, 'paint');
  Object.assign(M, { blend: L.blend, visible: L.visible, lock: L.lock });
  CHK.forEach(k => { M.ch[k].on = false; });
  CHK.forEach(k => { if (!chActive(L, k)) return; ensureCh(M, k); drawLayer(L, k, M.ch[k].rt, { noOp: keepMaskOpacity, noMask: keepMaskOpacity, blend: 'normal' }); });
  if (keepMaskOpacity) { M.opacity = L.opacity; if (L.mask) { M.mask = { rt: getRT(), on: L.mask.on, inv: L.mask.inv }; copyRT(L.mask.rt.texture, M.mask.rt); } }
  return M;
}
$('#lMerge').onclick = () => {
  if (active === 0) return toast('Nessun livello sotto');
  layerOp(() => {
    const up = layers[active], lo = layers[active - 1];
    const M = flatten(lo, false); M.name = lo.name; if (up.kind === 'mat' && up.matDirty) regenMat(up);
    CHK.forEach(k => { if (!chActive(up, k) || !up.visible) return; ensureCh(M, k); drawLayer(up, k, M.ch[k].rt, {}); });
    layers.splice(active - 1, 2, M); active--;
  });
};
$('#fRaster').onclick = () => { const L = layers[active]; if (!isProc(L)) return; layerOp(() => { const M = flatten(L, true); M.name = L.name + ' (pittura)'; layers[active] = M; S.target = 'color'; }); };
let delArm = 0;
$('#lDel').onclick = () => {
  if (layers.length < 2) return toast('Serve almeno un livello');
  if (performance.now() - delArm > 2500) { delArm = performance.now(); return toast('Tocca di nuovo “Elimina” per confermare'); }
  delArm = 0; layerOp(() => { layers.splice(active, 1); active = Math.max(0, active - 1); });
};
$('#lFill').onclick = () => {
  const L = layers[active], hd = holderFor(L, S.target); if (!hd) return toast('Sui riempimenti agisci sulla maschera');
  snapPaint(L, hd); const c = strokeColor(); fillMat.uniforms.c.value.set(c.x, c.y, c.z, 1); pass(fillMat, hd.rt, true); markDirty(S.target); refreshThumbs();
};
$('#lClear').onclick = () => {
  const L = layers[active], hd = holderFor(L, S.target); if (!hd) return;
  snapPaint(L, hd); clearRT(hd.rt); markDirty(S.target); refreshThumbs();
};
$('#sLOp').oninput = e => { layers[active].opacity = +e.target.value; e.target.nextElementSibling.textContent = Math.round(e.target.value * 100) + '%'; markDirty(); };
$('#selBlend').onchange = e => { layers[active].blend = e.target.value; markDirty(); };
$('#cLock').onchange = e => { layers[active].lock = e.target.checked; };
[['aHue', 0], ['aSat', 1], ['aVal', 2]].forEach(([id, i]) => { $('#' + id).oninput = e => { layers[active].hsv[i] = +e.target.value; markDirty('color'); refreshLayers(); }; });
$('#aReset').onclick = () => { layers[active].hsv = [0, 1, 1]; markDirty('color'); refreshLayers(); };

// maschera
$('#mWhite').onclick = () => { const L = layers[active]; if (L.mask) { snapPaint(L, L.mask); clearRT(L.mask.rt, 1, 1, 1, 1); } else { snapStruct(); ensureMask(L, true); } S.target = 'mask'; markDirty(); refreshLayers(); syncTarget(); };
$('#mBlack').onclick = () => { const L = layers[active]; if (L.mask) { snapPaint(L, L.mask); clearRT(L.mask.rt); } else { snapStruct(); ensureMask(L, false); } S.target = 'mask'; markDirty(); refreshLayers(); syncTarget(); };
$('#mEdge').onclick = () => genMask('edge');
$('#mCav').onclick = () => genMask('cav');
$('#mAO').onclick = async () => { if (geo.attributes.ao.array.every(v => v === 1)) await computeAO(); genMask('ao'); };
$('#mPart').onclick = () => { if (S.view === 'uv') return toast('Passa alla vista 3D'); pendingPick = h => genMask('part', h); toast('Tocca la parte sul modello'); };
$('#mIsle').onclick = () => { if (S.view === 'uv') return toast('Passa alla vista 3D'); pendingPick = h => genMask('isle', h); toast('Tocca l\'isola sul modello'); };
$('#cMaskOn').onchange = e => { const L = layers[active]; if (!L.mask) { e.target.checked = false; return toast('Nessuna maschera'); } L.mask.on = e.target.checked; markDirty(); refreshLayers(); };
$('#cMaskInv').onchange = e => { const L = layers[active]; if (!L.mask) { e.target.checked = false; return; } L.mask.inv = e.target.checked; markDirty(); refreshLayers(); };
$('#mDel').onclick = () => { const L = layers[active]; if (!L.mask) return; layerOp(() => { const M = cloneLayer(L, L.name); freeRT(M.mask.rt); M.mask = null; layers[active] = M; if (S.target === 'mask') S.target = M.kind === 'fill' ? 'mask' : 'color'; }); if (layers[active].kind === 'fill') S.target = 'color'; syncTarget(); };
$('#mApply').onclick = () => {
  const L = layers[active]; if (!L.mask) return;
  layerOp(() => { const M = flatten(L, false); M.opacity = 1; M.name = L.name; layers[active] = M; S.target = 'color'; });
  toast('Maschera applicata');
};
$('#sGenTh').oninput = e => { S.genTh = +e.target.value; e.target.nextElementSibling.textContent = S.genTh.toFixed(2); };

// riempimento
function syncFillUI(L) {
  const f = L.fill;
  $$('#segFillType button').forEach(b => b.classList.toggle('on', b.dataset.v === f.type));
  $('#fColA').value = f.a; $('#fColB').value = f.b; $('#fEmit').value = f.emit;
  [['fScale', 'scale', v => v.toFixed(1)], ['fContrast', 'contrast', v => Math.round(v * 100)], ['fSeed', 'seed', v => v], ['fRough', 'rough', v => v.toFixed(2)], ['fMetal', 'metal', v => v.toFixed(2)], ['fHeight', 'height', v => v.toFixed(2)], ['fHNoise', 'hNoise', v => v.toFixed(2)]]
    .forEach(([id, k, fm]) => { $('#' + id).value = f[k]; $('#' + id).nextElementSibling.textContent = fm(f[k]); });
}
$$('#segFillType button').forEach(b => b.onclick = () => { layers[active].fill.type = b.dataset.v; markDirty(); refreshLayers(); });
[['fColA', 'a'], ['fColB', 'b'], ['fEmit', 'emit']].forEach(([id, k]) => $('#' + id).oninput = e => { const L = layers[active]; L.fill[k] = e.target.value; if (k === 'emit') L.ch.emit.on = true; markDirty(); refreshThumbs(); });
[['fScale', 'scale'], ['fContrast', 'contrast'], ['fSeed', 'seed'], ['fRough', 'rough'], ['fMetal', 'metal'], ['fHeight', 'height'], ['fHNoise', 'hNoise']].forEach(([id, k]) => $('#' + id).oninput = e => {
  const L = layers[active]; L.fill[k] = +e.target.value;
  const ch = { rough: 'rough', metal: 'metal', height: 'height', hNoise: 'height' }[k];
  if (ch && !L.ch[ch].on) { L.ch[ch].on = true; refreshLayers(); }
  syncFillUI(L); markDirty();
});

// ------------------------------------------------------------------ materiali: libreria e pannello
const PAT_NAMES = ['Nessuno', 'Rumore', 'Celle', 'Crepe', 'Venature legno', 'Spazzolato', 'Macchioline', 'Trama tessuto', 'Marmo'];
const MDEF = { mA: '#888888', mB: '#666666', pat: 1, pScale: 3, pContrast: .4, pWarp: 0, pSeed: 0, rA: .5, rB: .6, metal: 0, hAmp: 0,
  wOn: false, wCol: '#b9bcc0', wRough: .3, wMetal: 1, wW: .2, wIrr: .6, dOn: false, dCol: '#2a2420', dAmt: .6, dRough: .9, dAO: .5, dTh: .05, eMode: 0, eCol: '#ff7a1a', eAmt: 1 };
const M = (name, o) => ({ ...MDEF, name, ...o });
const MAT_PRESETS = [
  M('Cromo liquido', { mA: '#eef0f2', mB: '#c7cbd0', pScale: 2, pContrast: .2, rA: .03, rB: .08, metal: 1 }),
  M('Oro', { mA: '#f6c55c', mB: '#d9a23e', pScale: 2, pContrast: .2, rA: .16, rB: .3, metal: 1, dOn: true, dCol: '#3a2a10', dAmt: .5 }),
  M('Rame ossidato', { mA: '#b8693a', mB: '#3f9e86', pScale: 3, pContrast: .75, pWarp: .5, rA: .35, rB: .85, metal: .7, dOn: true, dCol: '#2b5a4c', dAmt: .7 }),
  M('Ferro arrugginito', { mA: '#5b5e63', mB: '#8a3e1c', pScale: 4, pContrast: .8, pWarp: .6, rA: .45, rB: .95, metal: .6, hAmp: .25, wOn: true, wCol: '#b9bcc0', wW: .15 }),
  M('Vernice consumata', { mA: '#c23b2b', mB: '#a53125', pScale: 3, pContrast: .2, rA: .45, rB: .55, wOn: true, wCol: '#a9adb2', wW: .25, wIrr: .7, dOn: true, dAmt: .6 }),
  M('Acciaio spazzolato', { mA: '#b6babf', mB: '#9ca1a6', pat: 5, pScale: 4, pContrast: .5, rA: .22, rB: .4, metal: 1 }),
  M('Plastica lucida', { mA: '#2f6fd6', mB: '#2b66c6', pScale: 2, pContrast: 0, rA: .14, rB: .2 }),
  M('Plastica opaca', { mA: '#e9e6df', mB: '#dcd8cf', pScale: 2, pContrast: .1, rA: .6, rB: .7, dOn: true, dAmt: .35 }),
  M('Gomma', { mA: '#2a2b2e', mB: '#202124', pat: 6, pScale: 9, rA: .85, rB: .95, hAmp: .12 }),
  M('Legno chiaro', { mA: '#d9ab73', mB: '#a8743f', pat: 4, pScale: 3, pContrast: .3, pWarp: .4, rA: .55, rB: .7, hAmp: .15 }),
  M('Legno invecchiato', { mA: '#7a5232', mB: '#3e2715', pat: 4, pScale: 3, pContrast: .4, pWarp: .5, rA: .7, rB: .85, hAmp: .25, wOn: true, wCol: '#b08a5e', wRough: .8, wMetal: 0, dOn: true }),
  M('Pietra', { mA: '#908c85', mB: '#5f5c57', pScale: 5, pContrast: .6, pWarp: .5, rA: .8, rB: .95, hAmp: .5, dOn: true, dAmt: .5 }),
  M('Terrazzo', { mA: '#e7e2d9', mB: '#8e6d5a', pat: 6, pScale: 11, pContrast: .5, rA: .28, rB: .34, hAmp: .03 }),
  M('Marmo', { mA: '#f2f0eb', mB: '#5b5f66', pat: 8, pScale: 1.5, pContrast: .2, pWarp: .8, rA: .14, rB: .2 }),
  M('Lava', { mA: '#ff5a1a', mB: '#1b110d', pat: 3, pScale: 3, pContrast: .3, rA: .5, rB: .9, hAmp: .6, eMode: 3, eCol: '#ff6a1a', eAmt: 1 }),
  M('Terra crepata', { mA: '#3b2a1c', mB: '#9a7a55', pat: 3, pScale: 4, pContrast: .2, rA: .9, rB: .85, hAmp: .7 }),
  M('Squame', { mA: '#16301f', mB: '#4f8a5a', pat: 3, pScale: 9, pContrast: .5, rA: .35, rB: .45, hAmp: .5 }),
  M('Schiuma', { mA: '#d2ccc1', mB: '#f1eee7', pat: 6, pScale: 12, rA: .95, rB: .9, hAmp: .3 }),
  M('Tessuto', { mA: '#2c4470', mB: '#3e5d8f', pat: 7, pScale: 10, pContrast: .3, rA: .95, rB: .85, hAmp: .25 }),
  M('Pelle', { mA: '#4a2816', mB: '#6e3d22', pat: 2, pScale: 14, pContrast: .3, rA: .55, rB: .7, hAmp: .2, wOn: true, wCol: '#8a5636', wRough: .5, wMetal: 0, wW: .1 }),
  M('Ceramica smaltata', { mA: '#ebe5d9', mB: '#d8cdb8', pScale: 1, pContrast: .2, rA: .07, rB: .12, dOn: true, dAmt: .3 }),
  M('Cemento', { mA: '#a6a39d', mB: '#8b8882', pat: 6, pScale: 9, pContrast: .3, rA: .9, rB: .95, hAmp: .15, dOn: true, dAmt: .6 }),
  M('Toon piatto', { mA: '#e0523a', mB: '#e0523a', pat: 0, rA: .7, rB: .7, wOn: true, wCol: '#ffb199', wRough: .6, wMetal: 0, wW: .12, wIrr: 0, dOn: true, dCol: '#5a1c14', dAmt: .9, dAO: .3 }),
  M('Oro toon', { mA: '#f2b33a', mB: '#f2b33a', pat: 0, rA: .5, rB: .5, wOn: true, wCol: '#fff1b0', wRough: .3, wMetal: 0, wW: .12, wIrr: 0, dOn: true, dCol: '#7a4a10', dAmt: .9, dAO: .3 }),
  M('Neon', { mA: '#151515', mB: '#151515', pat: 0, rA: .3, rB: .3, eMode: 1, eCol: '#36e1ff', eAmt: 1 }),
];
let customMats = LS.get('materials', []);
const prevScene = new THREE.Scene(), prevCam = new THREE.PerspectiveCamera(30, 1, .1, 10);
prevCam.position.set(0, 0, 3.6); prevCam.lookAt(0, 0, 0); prevScene.add(new THREE.Mesh(new THREE.SphereGeometry(1, 48, 32), prevMat));
let prevRT = null; const prevBuf = new Uint8Array(128 * 128 * 4);
function matPreview(m, size = 96) {
  prevRT ||= new THREE.WebGLRenderTarget(128, 128, { depthBuffer: true });
  setMatUniforms(m, 1, true);
  renderer.setRenderTarget(prevRT); renderer.setClearColor(0x000000, 0); renderer.clear(); renderer.render(prevScene, prevCam);
  renderer.readRenderTargetPixels(prevRT, 0, 0, 128, 128, prevBuf);
  const c = document.createElement('canvas'); c.width = c.height = 128; const x = c.getContext('2d'), id = x.createImageData(128, 128);
  for (let y = 0; y < 128; y++) id.data.set(prevBuf.subarray((127 - y) * 512, (128 - y) * 512), y * 512);
  x.putImageData(id, 0, 0);
  if (size === 128) return c; const o = document.createElement('canvas'); o.width = o.height = size; o.getContext('2d').drawImage(c, 0, 0, size, size); return o;
}
let libBuilt = false;
function buildMatLib() {
  const box = $('#matLib'); box.textContent = '';
  const add = (m, custom, i) => {
    const b = document.createElement('button'); b.className = 'tile mat'; b.title = m.name;
    b.append(matPreview(m, 96)); const sp = document.createElement('span'); sp.textContent = m.name; b.append(sp);
    b.onclick = () => applyMaterial(m);
    if (custom) { const x = document.createElement('i'); x.textContent = '×'; x.title = 'Elimina'; x.onclick = ev => { ev.stopPropagation(); if (x.dataset.arm) { customMats.splice(i, 1); LS.set('materials', customMats); buildMatLib(); } else { x.dataset.arm = 1; x.textContent = 'ok?'; toast('Tocca di nuovo per eliminare il materiale'); } }; b.append(x); }
    box.append(b);
  };
  MAT_PRESETS.forEach(m => add(m, false));
  customMats.forEach((m, i) => add(m, true, i));
  libBuilt = true;
}
function applyMaterial(preset) {
  const m = { ...MDEF, ...preset };
  const cur = layers[active];
  if (S.matMode === 'replace' && cur.kind === 'mat') { cur.mat = m; cur.name = m.name; setMatChannels(cur); cur.matDirty = true; markDirty(); refreshLayers(); toast('Materiale sostituito: ' + m.name); }
  else layerOp(() => { const L = newLayer(m.name, 'mat'); L.mat = m; setMatChannels(L); ensureMask(L, true); L.matDirty = true; layers.splice(active + 1, 0, L); active++; S.target = 'mask'; });
  if (m.dOn && m.dAO > 0 && geo.attributes.ao.array.every(v => v === 1)) computeAO().then(() => { layers.forEach(L => { if (L.kind === 'mat') L.matDirty = true; }); markDirty(); });
  $('#secMatEdit').classList.remove('closed');
}
function setMatChannels(L) { const m = L.mat; L.ch.color.on = L.ch.rough.on = L.ch.metal.on = true; L.ch.height.on = m.hAmp > 0 || m.wOn; L.ch.emit.on = m.eMode > 0; }
const MAT_UI = [
  { h: 'Base' }, { k: 'mA', l: 'Colore A', t: 'color' }, { k: 'mB', l: 'Colore B', t: 'color' }, { k: 'pat', l: 'Motivo', t: 'select', o: PAT_NAMES },
  { k: 'pScale', l: 'Scala', a: .2, b: 30, s: .1 }, { k: 'pContrast', l: 'Contrasto' }, { k: 'pWarp', l: 'Deformazione' }, { k: 'pSeed', l: 'Seme', a: 0, b: 100, s: 1 },
  { h: 'Superficie' }, { k: 'rA', l: 'Rugosità A' }, { k: 'rB', l: 'Rugosità B' }, { k: 'metal', l: 'Metallo' }, { k: 'hAmp', l: 'Rilievo' },
  { h: 'Usura bordi', tog: 'wOn' }, { k: 'wCol', l: 'Colore', t: 'color' }, { k: 'wRough', l: 'Rugosità' }, { k: 'wMetal', l: 'Metallo' }, { k: 'wW', l: 'Larghezza', a: .01 }, { k: 'wIrr', l: 'Irregolarità' },
  { h: 'Sporco', tog: 'dOn' }, { k: 'dCol', l: 'Colore', t: 'color' }, { k: 'dAmt', l: 'Quantità', b: 1.5 }, { k: 'dRough', l: 'Rugosità' }, { k: 'dAO', l: 'Cavità ↔ AO' }, { k: 'dTh', l: 'Soglia', a: -.5, b: .9 },
  { h: 'Emissione' }, { k: 'eMode', l: 'Sorgente', t: 'select', o: ['Nessuna', 'Uniforme', 'Motivo', 'Motivo inverso'] }, { k: 'eCol', l: 'Colore', t: 'color' }, { k: 'eAmt', l: 'Intensità' },
];
function buildMatUI() {
  const box = $('#matEdit'); box.textContent = '';
  MAT_UI.forEach(u => {
    if (u.h) {
      const h = document.createElement('div'); h.className = 'mh'; const t = document.createElement('span'); t.textContent = u.h; h.append(t);
      if (u.tog) { const lab = document.createElement('label'); lab.className = 'chk'; const c = document.createElement('input'); c.type = 'checkbox'; c.id = 'm_' + u.tog; c.setAttribute('aria-label', u.h); c.onchange = () => matSet(u.tog, c.checked); lab.append(c); h.append(lab); }
      box.append(h); return;
    }
    const row = document.createElement('div'); row.className = 'row';
    const lab = document.createElement('label'); lab.textContent = u.l; lab.htmlFor = 'm_' + u.k; row.append(lab);
    let el;
    if (u.t === 'color') { el = document.createElement('input'); el.type = 'color'; el.oninput = () => matSet(u.k, el.value); }
    else if (u.t === 'select') { el = document.createElement('select'); u.o.forEach((o, i) => { const op = document.createElement('option'); op.value = i; op.textContent = o; el.append(op); }); el.onchange = () => matSet(u.k, +el.value); }
    else { el = document.createElement('input'); el.type = 'range'; el.min = u.a ?? 0; el.max = u.b ?? 1; el.step = u.s ?? .01; el.oninput = () => { matSet(u.k, +el.value); out.textContent = (+el.value).toFixed(u.s === 1 ? 0 : 2); }; }
    el.id = 'm_' + u.k; row.append(el);
    const out = document.createElement('output'); if (!u.t) row.append(out);
    box.append(row);
  });
}
let matThumbT = 0;
function matSet(k, v) {
  const L = layers[active]; if (L.kind !== 'mat') return;
  L.mat[k] = v;
  if (['hAmp', 'wOn', 'eMode'].includes(k)) { setMatChannels(L); refreshLayers(); }
  if ((k === 'dAO' || k === 'dOn') && L.mat.dOn && L.mat.dAO > 0 && geo.attributes.ao.array.every(x => x === 1)) computeAO().then(() => { L.matDirty = true; markDirty(); });
  L.matDirty = true; markDirty();
  clearTimeout(matThumbT); matThumbT = setTimeout(refreshThumbs, 250);
}
function syncMatUI(L) {
  MAT_UI.forEach(u => {
    if (u.tog) { const c = $('#m_' + u.tog); if (c) c.checked = !!L.mat[u.tog]; }
    if (!u.k) return; const el = $('#m_' + u.k); if (!el) return; el.value = L.mat[u.k];
    if (!u.t && el.nextElementSibling) el.nextElementSibling.textContent = (+L.mat[u.k]).toFixed(u.s === 1 ? 0 : 2);
  });
  $('#matName').value = L.mat.name || '';
}
buildMatUI();
$('#mRaster').onclick = () => $('#fRaster').click();
$$('#segMatMode button').forEach(b => b.onclick = () => { S.matMode = b.dataset.v; $$('#segMatMode button').forEach(x => x.classList.toggle('on', x === b)); });
$('#matSave').onclick = () => {
  const L = layers[active]; if (L.kind !== 'mat') return toast('Seleziona un livello materiale');
  const name = ($('#matName').value || L.mat.name || 'Materiale').trim().slice(0, 28);
  const m = { ...L.mat, name }; const i = customMats.findIndex(x => x.name === name);
  if (i >= 0) customMats[i] = m; else customMats.push(m);
  LS.set('materials', customMats); L.mat.name = name; buildMatLib(); toast('Materiale salvato: ' + name);
};
$('#matExport').onclick = () => {
  if (!customMats.length) return toast('Nessun materiale personalizzato da esportare');
  saveFile('pinto_materiali.json', new Blob([JSON.stringify({ app: 'Pinto', type: 'materials', v: 1, materials: customMats }, null, 1)], { type: 'application/json' }));
};
$('#matImport').onclick = () => $('#fMat').click();
$('#fMat').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) { try { importMatLib(JSON.parse(await f.text())); } catch (err) { toast('File materiali non valido'); } } };
function importMatLib(d) {
  if (d.type !== 'materials' || !Array.isArray(d.materials)) throw new Error('non è una libreria materiali');
  let n = 0; d.materials.forEach(m => { if (!m || typeof m.name !== 'string') return; const c = { ...MDEF, ...m, name: String(m.name).slice(0, 28) }; const i = customMats.findIndex(x => x.name === c.name); if (i >= 0) customMats[i] = c; else customMats.push(c); n++; });
  LS.set('materials', customMats); buildMatLib(); toast(n + ' materiali importati');
}
document.querySelector('#panel section[data-sec="mats"] .hd').addEventListener('click', () => { if (!libBuilt) setTimeout(buildMatLib, 30); });

// ------------------------------------------------------------------ colore + selettore HSB
const PALETTE = ['#1b1b1f', '#f4efe6', '#e0523a', '#ff8a1f', '#f6d84a', '#7bbf5a', '#2f8f6b', '#3a8fd8', '#2c4a9a', '#8a5ad6', '#d65aa0', '#8a5a3a', '#c9a27a', '#6d7178'];
let recent = [];
function setColor(h) { S.color = h; $('#colorIn').value = h; $('#hexOut').textContent = h.toUpperCase(); syncSwatch(); drawHSB(); markSel(); }
function markSel() { $$('#palette button,#recent button,#hsbRecent button').forEach(b => b.classList.toggle('sel', !isScalar(S.target) && S.target !== 'mask' && b.title.toLowerCase() === S.color.toLowerCase())); }
function syncSwatch() { $('#swatch').style.background = isScalar(S.target) ? `rgb(${[0, 0, 0].map(() => Math.round(S.value * 255)).join(',')})` : S.target === 'mask' ? 'repeating-conic-gradient(#fff 0 25%,#222 0 50%) 0 0/12px 12px' : S.color; }
function addRecent(h) { recent = [h, ...recent.filter(x => x !== h)].slice(0, 14); drawSw($('#recent'), recent); drawSw($('#hsbRecent'), recent); }
function drawSw(box, arr) { box.textContent = ''; arr.forEach(h => { const b = document.createElement('button'); b.style.background = h; b.title = h; b.setAttribute('aria-label', 'Colore ' + h); b.onclick = () => setColor(h); box.append(b); }); markSel?.(); }
drawSw($('#palette'), PALETTE);
$('#colorIn').oninput = e => setColor(e.target.value);
const hsbState = { h: 0, s: 1, v: 1 };
function hexToHsv(hex) { const c = hexToV(hex), mx = Math.max(c.x, c.y, c.z), mn = Math.min(c.x, c.y, c.z), d = mx - mn; let h = 0; if (d) { if (mx === c.x) h = ((c.y - c.z) / d) % 6; else if (mx === c.y) h = (c.z - c.x) / d + 2; else h = (c.x - c.y) / d + 4; h /= 6; if (h < 0) h += 1; } return { h, s: mx ? d / mx : 0, v: mx }; }
function hsvToHex(h, s, v) { const f = n => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); }; return vToHex(new V3(f(5), f(3), f(1))); }
const hsbC = $('#hsbC'), hx = hsbC.getContext('2d'), HS = 472, RO = 224, RI = 184, SQ = 236;
function drawHSB(sync = true) {
  if (!$('#hsb').classList.contains('open')) return;
  if (sync) { const hs = hexToHsv(S.color); if (hs.s > .001 && hs.v > .001) hsbState.h = hs.h; hsbState.s = hs.s; hsbState.v = hs.v; }
  hx.clearRect(0, 0, HS, HS);
  for (let a = 0; a < 360; a++) { hx.beginPath(); hx.strokeStyle = `hsl(${a},100%,50%)`; hx.lineWidth = RO - RI; hx.arc(HS / 2, HS / 2, (RO + RI) / 2, (a - 90.6) * Math.PI / 180, (a - 89) * Math.PI / 180); hx.stroke(); }
  const x0 = HS / 2 - SQ / 2, y0 = HS / 2 - SQ / 2;
  hx.fillStyle = hsvToHex(hsbState.h, 1, 1); hx.fillRect(x0, y0, SQ, SQ);
  let g = hx.createLinearGradient(x0, 0, x0 + SQ, 0); g.addColorStop(0, '#fff'); g.addColorStop(1, '#fff0'); hx.fillStyle = g; hx.fillRect(x0, y0, SQ, SQ);
  g = hx.createLinearGradient(0, y0, 0, y0 + SQ); g.addColorStop(0, '#0000'); g.addColorStop(1, '#000'); hx.fillStyle = g; hx.fillRect(x0, y0, SQ, SQ);
  const ang = hsbState.h * 2 * Math.PI - Math.PI / 2, rm = (RO + RI) / 2;
  hx.lineWidth = 4; hx.strokeStyle = '#fff'; hx.beginPath(); hx.arc(HS / 2 + Math.cos(ang) * rm, HS / 2 + Math.sin(ang) * rm, 16, 0, 7); hx.stroke();
  hx.beginPath(); hx.arc(x0 + hsbState.s * SQ, y0 + (1 - hsbState.v) * SQ, 12, 0, 7); hx.stroke(); hx.strokeStyle = '#000'; hx.lineWidth = 2; hx.stroke();
  $('#hsbCur').style.background = S.color; $('#hsbHex').value = S.color.toUpperCase();
}
let hsbDrag = null;
hsbC.addEventListener('pointerdown', e => { hsbC.setPointerCapture(e.pointerId); const p = hsbPos(e); hsbDrag = Math.hypot(p.x - HS / 2, p.y - HS / 2) > RI - 6 ? 'ring' : 'sq'; hsbApply(p); });
hsbC.addEventListener('pointermove', e => { if (hsbDrag && hsbC.hasPointerCapture(e.pointerId)) hsbApply(hsbPos(e)); });
hsbC.addEventListener('pointerup', () => { hsbDrag = null; addRecent(S.color); });
function hsbPos(e) { const r = hsbC.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * HS, y: (e.clientY - r.top) / r.height * HS }; }
function hsbApply(p) {
  if (hsbDrag === 'ring') { let a = Math.atan2(p.y - HS / 2, p.x - HS / 2) + Math.PI / 2; if (a < 0) a += 2 * Math.PI; hsbState.h = a / (2 * Math.PI); }
  else { const x0 = HS / 2 - SQ / 2; hsbState.s = clamp((p.x - x0) / SQ, 0, 1); hsbState.v = clamp(1 - (p.y - x0) / SQ, 0, 1); }
  const h = hsbState.h; S.color = hsvToHex(h, hsbState.s, hsbState.v); $('#colorIn').value = S.color; $('#hexOut').textContent = S.color.toUpperCase(); syncSwatch(); drawHSB(false); markSel();
}
$('#hsbHex').onchange = e => { const v = e.target.value.trim(); if (/^#?[0-9a-f]{6}$/i.test(v)) setColor((v[0] === '#' ? v : '#' + v).toLowerCase()); };
$('#hsbVal').oninput = e => { S.value = +e.target.value; if (isScalar(S.target)) S.chVal[S.target] = S.value; $('#hsbValOut').textContent = S.value.toFixed(2); syncSwatch(); $('#sValue').value = S.value; $('#sValue').nextElementSibling.textContent = S.value.toFixed(2); };
function openHSB() { const p = $('#hsb'); p.classList.add('open'); $('#hsbValRow').style.display = isScalar(S.target) ? 'flex' : 'none'; $('#hsbVal').value = S.value; $('#hsbValOut').textContent = S.value.toFixed(2); drawSw($('#hsbRecent'), recent); drawHSB(); }
function closeHSB() { $('#hsb').classList.remove('open'); }
$('#swatch').onclick = e => { e.stopPropagation(); $('#hsb').classList.contains('open') ? closeHSB() : openHSB(); };
document.addEventListener('pointerdown', e => { if (!e.target.closest('#hsb,#swatch')) closeHSB(); });

// ------------------------------------------------------------------ slider verticali
function vSlider(el, get, set, fmt, curve = 1) {
  const fill = el.querySelector('.fill'), knob = el.querySelector('.knob'), lab = el.querySelector('span');
  const draw = () => { const t = get() ** (1 / curve); fill.style.height = t * 100 + '%'; knob.style.bottom = `calc(${t * 100}% - 3px)`; lab.textContent = fmt(); };
  const at = e => { const r = el.getBoundingClientRect(); set(clamp(1 - (e.clientY - r.top) / r.height, 0, 1) ** curve); draw(); };
  el.addEventListener('pointerdown', e => { el.setPointerCapture(e.pointerId); at(e); });
  el.addEventListener('pointermove', e => { if (el.hasPointerCapture(e.pointerId)) at(e); });
  return draw;
}
const drawSize = vSlider($('#vsSize'), () => (S.size - 1) / 399, t => S.size = Math.round(1 + t * 399), () => S.size, 2);
const drawOp = vSlider($('#vsOp'), () => S.opacity, t => S.opacity = Math.max(.01, t), () => Math.round(S.opacity * 100));

// ------------------------------------------------------------------ binding pannello
const pct = v => Math.round(v * 100) + '%';
const ranges = { sHard: ['hard', v => Math.round(v * 100)], sSpacing: ['spacing', pct], sFlow: ['flow', pct], sRot: ['rot', v => v + '°'], sJitSize: ['jitSize', v => Math.round(v * 100)], sJitRot: ['jitRot', v => Math.round(v * 100)], sStab: ['stab', v => Math.round(v * 100)], sLazy: ['lazy', v => v + 'px'], sMinSize: ['minSize', pct], sCurvTh: ['curvTh', v => v.toFixed(2)], sValue: ['value', v => v.toFixed(2)], sEdgeW: ['edgeW', pct], sEdgeIrr: ['edgeIrr', pct], sPCurve: ['pCurve', v => v.toFixed(2)], sTaper: ['taperIn', v => v + 'px'], sGrainScale: ['grainScale', v => v.toFixed(2) + '×'], sGrainAmt: ['grainAmt', pct] };
Object.entries(ranges).forEach(([id, [k, f]]) => { $('#' + id).oninput = e => { S[k] = +e.target.value; e.target.nextElementSibling.textContent = f(S[k]); if (k === 'value') { syncSwatch(); if (isScalar(S.target)) S.chVal[S.target] = S.value; } }; });
const baseR = { bRough: ['rough', v => v.toFixed(2)], bMetal: ['metal', v => v.toFixed(2)] };
Object.entries(baseR).forEach(([id, [k, f]]) => { $('#' + id).oninput = e => { S.base[k] = +e.target.value; e.target.nextElementSibling.textContent = f(S.base[k]); markDirty(k); }; });
$('#bBump').oninput = e => { S.bump = +e.target.value; e.target.nextElementSibling.textContent = S.bump.toFixed(2); viewDirty = true; };
$('#bEmit').oninput = e => { S.emitStr = +e.target.value; e.target.nextElementSibling.textContent = S.emitStr.toFixed(2); viewDirty = true; };
$('#bAO').onclick = () => computeAO();
const checks = { cAutoPrev: 'autoPreview', cFollow: 'follow', cAir: 'air', cPressSize: 'pressSize', cPressOp: 'pressOp', cPenRot: 'penRot', cOccl: 'occl', cFace: 'face', cFinger: 'finger', cAligned: 'aligned', cQuick: 'quick' };
Object.entries(checks).forEach(([id, k]) => { $('#' + id).onchange = e => { S[k] = e.target.checked; }; });
$('#sStShow').oninput = e => { S.st.show = +e.target.value; e.target.nextElementSibling.textContent = pct(S.st.show); placeStencil(); };
$('#cStOn').onchange = e => { if (!stImg) { e.target.checked = false; return toast('Carica prima un\'immagine'); } S.st.on = e.target.checked; placeStencil(); };
$('#cStInv').onchange = e => S.st.inv = e.target.checked;
$('#cStRep').onchange = e => S.st.rep = e.target.checked;
function seg(id, set) { $$(`#${id} button`).forEach(b => b.onclick = () => { set(b.dataset.v); syncUI(); }); }
seg('segProj', v => S.proj = v);
seg('segCurv', v => S.curv = +v);
seg('segSt', v => S.st.mode = v);
seg('segLimit', v => S.limit = v);
$$('#segTarget button').forEach(b => b.onclick = () => {
  const L = layers[active];
  if (isScalar(S.target)) S.chVal[S.target] = S.value;
  S.target = b.dataset.v;
  if (isScalar(S.target)) { S.value = S.chVal[S.target] ?? .5; syncUI(); }
  if (S.autoPreview) { const vm = { color: 0, rough: 2, metal: 3, height: 0, emit: 0, mask: 6 }[S.target]; S.viewCh = vm; if (S.target === 'height' || S.target === 'emit') S.lit = true; $('#selViewCh').value = String(vm); viewDirty = true; syncUI();
    const tip = { rough: 'Rugosità: scuro = lucido, chiaro = opaco', metal: 'Metallo: bianco = metallo, nero = non metallo', height: 'Altezza: sopra 0,5 rilievo, sotto incavo (vista con Luce)', emit: 'Emissione: il colore si illumina (vista con Luce)', mask: 'Maschera: Pennello mostra, Gomma nasconde' }[S.target]; if (tip) toast(tip); }
  if (S.target !== 'mask' && L.kind === 'paint') { ensureCh(L, S.target); markDirty(S.target); }
  if (S.target !== 'mask' && L.kind === 'fill') toast('Riempimento: regola i valori nel pannello Riempimento');
  if (S.target !== 'mask' && L.kind === 'mat') toast('Materiale: regola i parametri, dipingi la maschera');
  if (S.target === 'mask' && !L.mask) { snapStruct(); ensureMask(L, true); markDirty(); }
  if (S.target === 'height' && S.bump === 0) S.bump = 1;
  refreshLayers(); syncTarget();
});
function syncTarget() {
  $$('#segTarget button').forEach(b => b.classList.toggle('on', b.dataset.v === S.target));
  $('#tgtBadge').textContent = S.target === 'mask' ? 'Maschera' : CH.find(c => c.k === S.target).name;
  syncSwatch();
  $$('#layers canvas').forEach(c => c.classList.toggle('tg', +c.dataset.i === active && ((c.dataset.t === 'm') === (S.target === 'mask'))));
  refreshThumbs();
}

function syncUI() {
  Object.entries(ranges).forEach(([id, [k, f]]) => { const el = $('#' + id); el.value = S[k]; el.nextElementSibling.textContent = f(S[k]); });
  Object.entries(baseR).forEach(([id, [k, f]]) => { const el = $('#' + id); el.value = S.base[k]; el.nextElementSibling.textContent = f(S.base[k]); });
  $('#bBump').value = S.bump; $('#bBump').nextElementSibling.textContent = S.bump.toFixed(2);
  $('#bEmit').value = S.emitStr; $('#bEmit').nextElementSibling.textContent = S.emitStr.toFixed(2);
  $('#sGenTh').value = S.genTh; $('#sGenTh').nextElementSibling.textContent = S.genTh.toFixed(2);
  Object.entries(checks).forEach(([id, k]) => { $('#' + id).checked = !!S[k]; });
  $$('#segProj button').forEach(b => b.classList.toggle('on', b.dataset.v === S.proj));
  $$('#segCurv button').forEach(b => b.classList.toggle('on', +b.dataset.v === S.curv));
  $$('#segSt button').forEach(b => b.classList.toggle('on', b.dataset.v === S.st.mode));
  $$('#segLimit button').forEach(b => b.classList.toggle('on', b.dataset.v === S.limit));
  $('#cStOn').checked = S.st.on; $('#cStInv').checked = S.st.inv; $('#cStRep').checked = S.st.rep;
  $('#sStShow').value = S.st.show; $('#sStShow').nextElementSibling.textContent = pct(S.st.show);
  $$('.mir').forEach(b => b.classList.toggle('on', S.mirror[+b.dataset.ax]));
  $('#bLit').classList.toggle('on', S.lit); $('#bWire').classList.toggle('on', S.wire);
  $('#bView').textContent = S.view === 'uv' ? 'UV' : '3D'; $('#bView').classList.toggle('on', S.view === 'uv');
  $('#selViewCh').value = String(S.viewCh);
  $$('#rail .tool').forEach(b => b.classList.toggle('on', b.dataset.tool === S.tool));
  $('#hudTool').textContent = { brush: 'Pennello', eraser: 'Gomma', smudge: 'Sfumino', blur: 'Sfoca', clone: 'Clona', fill: 'Riempi', picker: 'Contagocce' }[S.tool] + (S.mirror.some(Boolean) && S.view === '3d' ? ' · mirror ' + 'XYZ'.split('').filter((_, i) => S.mirror[i]).join('') : '') + (S.limit !== 'none' ? ' · ' + (S.limit === 'part' ? 'parte' : 'isola') : '');
  $('#bgIn').value = S.bg; setColor(S.color); drawSize(); drawOp(); placeStencil(); buildTips(); buildPresets();
  $('#selSize').value = String(S.texSize);
  syncTarget();
  viewDirty = true;
}
function setTool(t) { S.tool = t; if (t !== 'clone') { clone.setting = false; $('#bCloneSrc').classList.remove('on'); cloneMark.style.display = 'none'; } else if (clone.src) cloneMark.style.display = 'block'; syncUI(); }
$$('#rail .tool').forEach(b => b.onclick = () => setTool(b.dataset.tool));
$$('.mir').forEach(b => b.onclick = () => { S.mirror[+b.dataset.ax] = !S.mirror[+b.dataset.ax]; syncUI(); });
$('#bLit').onclick = () => { S.lit = !S.lit; syncUI(); };
$('#bWire').onclick = () => { S.wire = !S.wire; syncUI(); };
$('#selViewCh').onchange = e => { S.viewCh = +e.target.value; viewDirty = true; };
$('#bView').onclick = () => { S.view = S.view === '3d' ? 'uv' : '3d'; ring.style.display = 'none'; syncUI(); updateCamera(); };
$('#bFrame').onclick = frameModel;
$('#bUndo').onclick = doUndo; $('#bRedo').onclick = doRedo;
$('#bPanel').onclick = () => { $('#panel').classList.toggle('hide'); setTimeout(onResize, 0); };
$('#bHelp').onclick = () => $('#help').classList.add('open');
$('#help').onclick = () => $('#help').classList.remove('open');
$('#bgIn').oninput = e => { S.bg = e.target.value; viewDirty = true; };
$('#bCloneSrc').onclick = () => { setTool('clone'); clone.setting = !clone.setting; $('#bCloneSrc').classList.toggle('on', clone.setting); if (clone.setting) toast('Tocca il punto sorgente sul modello'); };
$('#bStLoad').onclick = () => $('#fStencil').click();
$('#fStencil').onchange = e => { const f = e.target.files[0]; if (f) loadStencil(f); e.target.value = ''; };
$('#bStEdit').onclick = () => { if (!stImg) return toast('Carica prima un\'immagine'); stEdit = !stEdit; $('#bStEdit').classList.toggle('on', stEdit); S.st.on = true; syncUI(); toast(stEdit ? 'Sposta lo stencil con le dita' : 'Stencil fissato'); };
$('#bStReset').onclick = centerStencil;
$('#bTip').onclick = () => $('#fTip').click();
$('#fTip').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; fs.forEach(importBrushFile); };
// normalizza un'immagine in una punta 256×256 (bianco = dipinge); inverte da sola il nero su bianco
function toTipCanvas(src, w, h, forceGray) {
  const c = document.createElement('canvas'); c.width = c.height = 256; const x = c.getContext('2d');
  x.fillStyle = '#000'; x.fillRect(0, 0, 256, 256);
  const s = Math.min(240 / w, 240 / h); x.drawImage(src, (256 - w * s) / 2, (256 - h * s) / 2, w * s, h * s);
  const id = x.getImageData(0, 0, 256, 256), d = id.data;
  if (!forceGray) {
    const t = document.createElement('canvas'); t.width = t.height = 256; const tx = t.getContext('2d'); tx.drawImage(src, (256 - w * s) / 2, (256 - h * s) / 2, w * s, h * s);
    const td = tx.getImageData(0, 0, 256, 256).data; let opaque = true; for (let i = 3; i < td.length; i += 4) if (td[i] < 250 && td[i] > 0) { opaque = false; break; }
    let corner = 0; [[20, 20], [235, 20], [20, 235], [235, 235]].forEach(([a, b]) => corner += td[(b * 256 + a) * 4]);
    const inv = opaque && corner / 4 > 127;
    for (let i = 0; i < d.length; i += 4) { const l = (td[i] * .299 + td[i + 1] * .587 + td[i + 2] * .114) / 255; const v = td[i + 3] === 0 ? 0 : opaque ? (inv ? 1 - l : l) : (td[i + 3] / 255) * (inv ? 1 : 1); d[i] = d[i + 1] = d[i + 2] = Math.round(clamp(v, 0, 1) * 255); d[i + 3] = 255; }
    x.putImageData(id, 0, 0);
  }
  return c;
}
function grayToCanvas(px, w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'), id = x.createImageData(w, h); for (let i = 0; i < w * h; i++) { id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = px[i]; id.data[i * 4 + 3] = 255; } x.putImageData(id, 0, 0); return c; }
function addImportedBrush(name, tipC, opts = {}) {
  const tid = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  registerTip(tid, name.slice(0, 16), tipC, true, opts.grain || null);
  const p = { name: name.slice(0, 22), tip: tid, hard: 1, spacing: clamp(opts.spacing ?? .12, .02, 1), flow: 1, jitSize: opts.jitSize || 0, jitRot: opts.jitRot || 0, follow: !!opts.follow, air: false, pressSize: true, minSize: .2, pressOp: !!opts.pressOp, rot: 0, grainScale: opts.grainScale || 1, grainAmt: opts.grain ? 1 : 0, imported: true };
  customPresets.push(p);
  return p;
}
async function importBrushFile(f) {
  const n = f.name.toLowerCase(), base = f.name.replace(/\.[^.]+$/, '');
  try {
    let list = [];
    if (n.endsWith('.abr')) {
      const imgs = parseABR(await f.arrayBuffer());
      if (!imgs.length) throw new Error('nessun pennello campionato nel file (forse solo pennelli calcolati)');
      imgs.slice(0, 60).forEach((im, i) => list.push(addImportedBrush(`${base} ${i + 1}`, toTipCanvas(grayToCanvas(im.px, im.w, im.h), im.w, im.h, false), { spacing: .1 })));
    } else if (n.endsWith('.brushset') || n.endsWith('.brush') || n.endsWith('.zip')) {
      const z = await unzip(await f.arrayBuffer());
      const dirs = new Map();
      for (const e of z.files) { const m = e.name.match(/^(.*?)(?:\/)?(Shape\.png|Grain\.png|Brush\.archive)$/i); if (m) { const d = m[1]; if (!dirs.has(d)) dirs.set(d, {}); dirs.get(d)[m[2].toLowerCase()] = e; } }
      for (const [d, ent] of dirs) {
        if (!ent['shape.png']) continue;
        let name = d.split('/').pop() || base, spacing = .1, jit = 0;
        if (ent['brush.archive']) { try { const info = procreateInfo(bplist(await z.read(ent['brush.archive']))); if (info.name) name = info.name; if (info.spacing != null) spacing = info.spacing; jit = info.jitter || 0; } catch { } }
        const sh = await blobImg(await z.read(ent['shape.png']));
        let grain = null;
        if (ent['grain.png']) { const gi = await blobImg(await z.read(ent['grain.png'])); grain = document.createElement('canvas'); grain.width = grain.height = 256; const gx = grain.getContext('2d'); gx.drawImage(gi, 0, 0, 256, 256); }
        list.push(addImportedBrush(name, toTipCanvas(sh, sh.naturalWidth, sh.naturalHeight, false), { spacing, grain, jitSize: jit }));
      }
      if (!list.length) throw new Error('nessuna Shape.png trovata');
    } else if (f.type.startsWith('image/')) {
      const im = await blobImg(f); list.push(addImportedBrush(base, toTipCanvas(im, im.naturalWidth, im.naturalHeight, false)));
    } else throw new Error('formato non supportato');
    LS.set('presets', customPresets); saveCustomTips();
    applyPreset(list[0]); buildTips(); buildPresets();
    toast(`${list.length} pennell${list.length === 1 ? 'o importato' : 'i importati'} da ${f.name}`);
  } catch (err) { console.error(err); toast('Import pennelli: ' + err.message); }
}
const blobImg = b => loadImgEarly(URL.createObjectURL(b instanceof Blob ? b : new Blob([b])));
// --- ZIP (Procreate .brushset/.brush) con DecompressionStream
async function unzip(buf) {
  const dv = new DataView(buf); let e = buf.byteLength - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('archivio non valido');
  const n = dv.getUint16(e + 10, true); let p = dv.getUint32(e + 16, true); const files = [], td = new TextDecoder();
  for (let i = 0; i < n && dv.getUint32(p, true) === 0x02014b50; i++) {
    const meth = dv.getUint16(p + 10, true), csz = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    files.push({ name: td.decode(new Uint8Array(buf, p + 46, nl)), meth, csz, lo }); p += 46 + nl + xl + cl;
  }
  return { files, async read(f) {
    const nl = dv.getUint16(f.lo + 26, true), xl = dv.getUint16(f.lo + 28, true), data = new Uint8Array(buf, f.lo + 30 + nl + xl, f.csz);
    if (f.meth === 0) return data;
    if (f.meth === 8) return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    throw new Error('compressione zip non supportata');
  } };
}
// --- binary plist (Brush.archive di Procreate, NSKeyedArchiver)
function bplist(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), tr = u8.length - 32;
  const offSize = u8[tr + 6], refSize = u8[tr + 7], num = Number(dv.getBigUint64(tr + 8)), top = Number(dv.getBigUint64(tr + 16)), offTab = Number(dv.getBigUint64(tr + 24));
  const rd = (o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + u8[o + i]; return v; };
  const offs = []; for (let i = 0; i < num; i++) offs.push(rd(offTab + i * offSize, offSize));
  const parse = (idx, depth = 0) => {
    if (depth > 40) return null;
    const o = offs[idx], m = u8[o], t = m >> 4, c = m & 15;
    const len = () => { if (c !== 15) return [c, o + 1]; const mm = u8[o + 1], nb = 1 << (mm & 15); return [rd(o + 2, nb), o + 2 + nb]; };
    switch (t) {
      case 0: return m === 9 ? true : m === 8 ? false : null;
      case 1: { const nb = 1 << c; return nb === 8 ? Number(dv.getBigInt64(o + 1)) : rd(o + 1, nb); }
      case 2: return c === 2 ? dv.getFloat32(o + 1) : dv.getFloat64(o + 1);
      case 4: { const [l, st] = len(); return u8.slice(st, st + l); }
      case 5: { const [l, st] = len(); return String.fromCharCode(...u8.slice(st, st + l)); }
      case 6: { const [l, st] = len(); let r = ''; for (let i = 0; i < l; i++) r += String.fromCharCode(dv.getUint16(st + i * 2)); return r; }
      case 8: return { UID: rd(o + 1, c + 1) };
      case 10: { const [l, st] = len(); const a = []; for (let i = 0; i < l; i++) a.push(parse(rd(st + i * refSize, refSize), depth + 1)); return a; }
      case 13: { const [l, st] = len(); const d = {}; for (let i = 0; i < l; i++) d[parse(rd(st + i * refSize, refSize), depth + 1)] = parse(rd(st + (l + i) * refSize, refSize), depth + 1); return d; }
    }
    return null;
  };
  return parse(top);
}
function procreateInfo(pl) {
  const objs = pl.$objects || [], res = v => (v && v.UID !== undefined) ? objs[v.UID] : v;
  const root = res(pl.$top?.root) || {};
  const num = k => { const v = res(root[k]); return typeof v === 'number' ? v : null; };
  return { name: typeof res(root.name) === 'string' ? res(root.name) : null, spacing: num('plotSpacing'), jitter: num('plotJitter') };
}
// --- Photoshop .abr (v1/v2 e v6/v10, pennelli campionati)
function parseABR(buf) {
  const dv = new DataView(buf), out = [], ver = dv.getUint16(0);
  const decode = (q, w, h, depth, comp) => {
    if (w <= 0 || h <= 0 || w > 6000 || h > 6000) throw 0;
    const bpp = depth >> 3, px = new Uint8Array(w * h);
    if (!comp) { for (let i = 0; i < w * h; i++) px[i] = dv.getUint8(q + i * bpp); }
    else {
      const counts = []; for (let y = 0; y < h; y++) counts.push(dv.getUint16(q + y * 2)); let r = q + h * 2, o = 0;
      for (let y = 0; y < h; y++) { const end = r + counts[y]; while (r < end) { let n = dv.getInt8(r++); if (n === -128) continue; if (n < 0) { n = -n + 1; const v = dv.getUint8(r++); for (let k = 0; k < n && o < px.length; k++) px[o++] = v; } else { for (let k = 0; k <= n && o < px.length; k++) px[o++] = dv.getUint8(r++); } } }
    }
    return { w, h, px };
  };
  if (ver === 1 || ver === 2) {
    const count = dv.getUint16(2); let p = 4;
    for (let b = 0; b < count && p < buf.byteLength; b++) {
      const type = dv.getUint16(p), size = dv.getUint32(p + 2), st = p + 6;
      if (type === 2) { try { let q = st + 4 + 2; if (ver === 2) { const nl = dv.getUint32(q); q += 4 + nl * 2; } q += 1 + 8; const top = dv.getInt32(q), left = dv.getInt32(q + 4), bottom = dv.getInt32(q + 8), right = dv.getInt32(q + 12); q += 16; const depth = dv.getUint16(q), comp = dv.getUint8(q + 2); out.push(decode(q + 3, right - left, bottom - top, depth, comp)); } catch { } }
      p = st + size;
    }
    return out;
  }
  if (ver !== 6 && ver !== 10) throw new Error('versione ABR ' + ver + ' non supportata');
  const sub = dv.getUint16(2); let p = 4;
  while (p + 12 <= buf.byteLength) {
    const sig = String.fromCharCode(...new Uint8Array(buf, p, 4)), key = String.fromCharCode(...new Uint8Array(buf, p + 4, 4)), len = dv.getUint32(p + 8), ds = p + 12;
    if (sig !== '8BIM') break;
    if (key === 'samp') {
      let q = ds; const end = ds + len;
      while (q + 4 < end) {
        const bl = dv.getUint32(q); let be = bl; while (be % 4) be++; const next = q + 4 + be;
        try { let r = q + 4 + (sub === 1 ? 47 : 301); const top = dv.getInt32(r), left = dv.getInt32(r + 4), bottom = dv.getInt32(r + 8), right = dv.getInt32(r + 12); r += 16; const depth = dv.getUint16(r), comp = dv.getUint8(r + 2); out.push(decode(r + 3, right - left, bottom - top, depth, comp)); } catch { }
        if (next <= q) break; q = next;
      }
    }
    p = ds + len;
  }
  return out;
}
$('#bSavePreset').onclick = () => {
  const p = { name: 'Mio ' + (customPresets.length + 1) }; PKEYS.forEach(k => p[k] = S[k]);
  customPresets.push(p); LS.set('presets', customPresets);
  S.preset = p.name; buildPresets(); toast('Preset salvato');
};
$('#bResize').onclick = () => {
  const n = +$('#selSize').value; if (n === TS) return toast('Risoluzione già ' + n);
  clearUndo(true);
  const resample = rt => { if (!rt) return null; const t = mkRT(n, n); copyMat.uniforms.t.value = rt.texture; pass(copyMat, t, true); rt.dispose(); return t; };
  layers.forEach(L => { CHK.forEach(k => L.ch[k].rt = resample(L.ch[k].rt)); if (L.mask) L.mask.rt = resample(L.mask.rt); });
  allocTargets(n); S.texSize = n;
  renderUVMask(); markDirty(); refreshLayers(); toast('Texture ' + n + '×' + n);
};
$('#bAutoUV').onclick = () => {
  if (!geo) return;
  const g = new THREE.BufferGeometry(), src = geo.index ? geo.toNonIndexed() : geo;
  ['position', 'normal', 'part'].forEach(a => g.setAttribute(a, src.attributes[a].clone())); g.userData.nParts = nParts;
  setModel(g, modelName, 'UV automatici');
  toast('UV automatici: livelli azzerati');
};

// pannelli comprimibili: all'avvio e a ogni nuovo file sono tutti chiusi
const closedSecs = new Set($$('#panel section').map(s => s.dataset.sec));
function collapseAll() { $$('#panel section').forEach(sec => { sec.classList.add('closed'); closedSecs.add(sec.dataset.sec); sec.querySelector('.hd').setAttribute('aria-expanded', 'false'); }); }
$$('#panel section').forEach(sec => {
  sec.classList.toggle('closed', closedSecs.has(sec.dataset.sec));
  const hd = sec.querySelector('.hd'); hd.setAttribute('role', 'button'); hd.tabIndex = 0;
  const tog = () => { sec.classList.toggle('closed'); sec.classList.contains('closed') ? closedSecs.add(sec.dataset.sec) : closedSecs.delete(sec.dataset.sec); hd.setAttribute('aria-expanded', !sec.classList.contains('closed')); };
  hd.onclick = tog; hd.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tog(); } };
  hd.setAttribute('aria-expanded', !sec.classList.contains('closed'));
});

// ------------------------------------------------------------------ menu
function closePops() { $$('.pop').forEach(p => p.classList.remove('open')); }
$$('[data-pop]').forEach(b => b.onclick = e => {
  e.stopPropagation(); const p = $('#' + b.dataset.pop), was = p.classList.contains('open'); closePops();
  if (!was) { const r = b.getBoundingClientRect(); p.style.left = Math.min(r.left, innerWidth - 260) + 'px'; p.style.top = r.bottom + 6 + 'px'; p.classList.add('open'); }
});
document.addEventListener('pointerdown', e => { if (!e.target.closest('.pop,[data-pop]')) closePops(); });
$('#iObj').onclick = () => { closePops(); $('#fObj').click(); };
$('#iTex').onclick = () => { closePops(); $('#fTex').click(); };
$('#iProj').onclick = () => { closePops(); $('#fProj').click(); };
$('#eTex').onclick = () => { closePops(); exportPNG(); };
$('#eZip').onclick = () => { closePops(); exportZip(); };
$('#eProj').onclick = () => { closePops(); saveProject(); };
$('#fObj').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('#fTex').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importTexture(f); };
$('#fProj').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };

// ------------------------------------------------------------------ import
async function openFile(f) {
  const n = f.name.toLowerCase();
  try {
    if (n.endsWith('.obj')) {
      toast('Carico ' + f.name + '…');
      const g = mergeMeshes(new OBJLoader().parse(await f.text()));
      const had = !!g.attributes.uv;
      setModel(g, f.name.replace(/\.obj$/i, ''), had ? 'UV dal file' : 'UV automatici'); collapseAll();
      toast(had ? 'Modello caricato' : 'Nessuna UV nel file: create UV automatici');
    } else if (n.endsWith('.json')) { const d = JSON.parse(await f.text()); if (d.type === 'materials') importMatLib(d); else { await loadProject(d); collapseAll(); } }
    else if (/\.(abr|brushset|brush)$/.test(n)) importBrushFile(f);
    else if (f.type.startsWith('image/')) importTexture(f);
    else toast('Formato non riconosciuto');
  } catch (err) { console.error(err); toast('Errore: ' + err.message); }
}
function imageToRT(img, rt) { const t = new THREE.Texture(img); t.needsUpdate = true; t.flipY = true; copyRT(t, rt); t.dispose(); }
const loadImg = src => new Promise((r, j) => { const im = new Image(); im.onload = () => r(im); im.onerror = j; im.src = src; });
function importTexture(f) {
  loadImg(URL.createObjectURL(f)).then(im => {
    const k = S.target === 'mask' ? 'color' : S.target;
    layerOp(() => { const L = newLayer(f.name.replace(/\.[^.]+$/, '').slice(0, 20)); CHK.forEach(c => L.ch[c].on = false); ensureCh(L, k); imageToRT(im, L.ch[k].rt); layers.splice(active + 1, 0, L); active++; S.target = k; });
    toast('Immagine importata sul canale ' + CH.find(c => c.k === k).name);
  });
}
const stage = $('#stage'), drop = $('#drop');
stage.addEventListener('dragover', e => { e.preventDefault(); drop.style.display = 'grid'; });
stage.addEventListener('dragleave', () => drop.style.display = 'none');
stage.addEventListener('drop', e => { e.preventDefault(); drop.style.display = 'none'; [...e.dataTransfer.files].forEach(f => openFile(f)); });

// ------------------------------------------------------------------ export
let dl = null; (async () => { try { dl = await window.claude?.use?.('downloads'); } catch { } })();
async function saveFile(name, blob) {
  if (dl) {
    try { await dl.save({ filename: name, data: blob }); toast('Salvato ' + name); }
    catch (e) { toast(e?.code === 'declined' ? 'Salvataggio annullato' : 'Impossibile salvare: ' + (e?.code || e)); }
    return;
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function rtToCanvas(rt) {
  const w = rt.width, h = rt.height, buf = new Uint8Array(w * h * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d'), id = x.createImageData(w, h);
  for (let y = 0; y < h; y++) id.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  x.putImageData(id, 0, 0); return c;
}
const toBlob = (c, type = 'image/png') => new Promise(r => c.toBlob(r, type));
const bytes = async c => new Uint8Array(await (await toBlob(c)).arrayBuffer());
const safe = s => s.replace(/[^\w\- ]+/g, '').trim().replace(/ +/g, '_') || 'modello';
const usedCh = () => CHK.filter(k => k === 'color' || layers.some(L => L.visible && chActive(L, k)));
async function exportPNG() { compositeAll(true); saveFile(safe(modelName) + '_color.png', await toBlob(rtToCanvas(disp.color))); }
function toOBJ(g, name) {
  const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv, PA = g.attributes.part, idx = g.index ? g.index.array : null;
  const out = [`# Pinto ${VERSION}`, `mtllib ${name}.mtl`];
  for (let i = 0; i < P.count; i++) out.push(`v ${P.getX(i).toFixed(6)} ${P.getY(i).toFixed(6)} ${P.getZ(i).toFixed(6)}`);
  for (let i = 0; i < U.count; i++) out.push(`vt ${U.getX(i).toFixed(6)} ${U.getY(i).toFixed(6)}`);
  for (let i = 0; i < N.count; i++) out.push(`vn ${N.getX(i).toFixed(5)} ${N.getY(i).toFixed(5)} ${N.getZ(i).toFixed(5)}`);
  const nT = idx ? idx.length / 3 : P.count / 3; let cur = -1;
  for (let t = 0; t < nT; t++) {
    const f = [0, 1, 2].map(k => (idx ? idx[t * 3 + k] : t * 3 + k));
    const p = PA ? PA.getX(f[0]) : 0;
    if (p !== cur) { cur = p; out.push(`o ${name}_${p}`, `usemtl ${name}`); }
    out.push('f ' + f.map(i => `${i + 1}/${i + 1}/${i + 1}`).join(' '));
  }
  return out.join('\n');
}
function crcTable() { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; }
const CRC = crcTable();
const crc32 = d => { let c = 0xFFFFFFFF; for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function makeZip(files) {
  const enc = new TextEncoder(), parts = [], cen = []; let off = 0;
  for (const f of files) {
    const nm = enc.encode(f.name), d = f.data, c = crc32(d);
    const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, c, true); h.setUint32(18, d.length, true); h.setUint32(22, d.length, true); h.setUint16(26, nm.length, true);
    parts.push(new Uint8Array(h.buffer), nm, d);
    const ch = new DataView(new ArrayBuffer(46)); ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint32(16, c, true); ch.setUint32(20, d.length, true); ch.setUint32(24, d.length, true); ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
    cen.push(new Uint8Array(ch.buffer), nm); off += 30 + nm.length + d.length;
  }
  const cs = cen.reduce((a, b) => a + b.length, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cs, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cen, new Uint8Array(e.buffer)], { type: 'application/zip' });
}
function passToCanvas(mat) { const r = getRT(); pass(mat, r, true); const c = rtToCanvas(r); freeRT(r); return c; }
async function exportZip() {
  toast('Preparo il pacchetto…');
  compositeAll(true);
  const name = safe(modelName), used = usedCh(), enc = new TextEncoder();
  const maps = {}, files = [];
  maps.color = rtToCanvas(disp.color);
  if (used.includes('rough') || used.includes('metal')) {
    maps.rough = rtToCanvas(disp.rough); maps.metal = rtToCanvas(disp.metal);
    ormMat.uniforms.r.value = disp.rough.texture; ormMat.uniforms.m.value = disp.metal.texture; maps.orm = passToCanvas(ormMat);
  }
  if (used.includes('height')) {
    maps.height = rtToCanvas(disp.height);
    normalMat.uniforms.h.value = disp.height.texture; normalMat.uniforms.str.value = S.bump * TS / 128; maps.normal = passToCanvas(normalMat);
  }
  if (used.includes('emit')) maps.emit = rtToCanvas(disp.emit);
  const fname = { color: 'color', rough: 'roughness', metal: 'metallic', orm: 'orm', height: 'height', normal: 'normal', emit: 'emission' };
  for (const [k, c] of Object.entries(maps)) files.push({ name: `${name}_${fname[k]}.png`, data: await bytes(c) });
  const mtl = [`newmtl ${name}`, 'Kd 1 1 1', `map_Kd ${name}_color.png`];
  if (maps.rough) mtl.push(`Pr 1`, `map_Pr ${name}_roughness.png`, `Pm 1`, `map_Pm ${name}_metallic.png`); else mtl.push(`Pr ${S.base.rough}`, `Pm ${S.base.metal}`);
  if (maps.normal) mtl.push(`norm ${name}_normal.png`);
  if (maps.emit) mtl.push(`Ke ${S.emitStr} ${S.emitStr} ${S.emitStr}`, `map_Ke ${name}_emission.png`);
  files.unshift({ name: `${name}.obj`, data: enc.encode(toOBJ(geo, name)) }, { name: `${name}.mtl`, data: enc.encode(mtl.join('\n') + '\n') });
  // GLB con materiale PBR
  const g = new THREE.BufferGeometry();
  ['position', 'normal', 'uv'].forEach(a => g.setAttribute(a, geo.attributes[a])); g.setIndex(geo.index);
  const tex = c => { const t = new THREE.CanvasTexture(c); return t; };
  const mat = new THREE.MeshStandardMaterial({ map: tex(maps.color), roughness: maps.orm ? 1 : S.base.rough, metalness: maps.orm ? 1 : S.base.metal });
  mat.map.colorSpace = THREE.SRGBColorSpace;
  if (maps.orm) { const o = tex(maps.orm); mat.roughnessMap = o; mat.metalnessMap = o; }
  if (maps.normal) mat.normalMap = tex(maps.normal);
  if (maps.emit) { mat.emissiveMap = tex(maps.emit); mat.emissiveMap.colorSpace = THREE.SRGBColorSpace; mat.emissive.set(1, 1, 1); mat.emissiveIntensity = S.emitStr; }
  const m = new THREE.Mesh(g, mat); m.name = name;
  try { const glb = await new GLTFExporter().parseAsync(m, { binary: true }); files.push({ name: `${name}.glb`, data: new Uint8Array(glb) }); } catch (err) { console.warn(err); toast('GLB non creato: ' + err.message); }
  for (let i = 0; i < layers.length; i++) { const L = layers[i]; if (L.kind === 'paint' && L.ch.color.rt) files.push({ name: `livelli/${String(i).padStart(2, '0')}_${safe(L.name)}_color.png`, data: await bytes(rtToCanvas(L.ch.color.rt)) }); }
  saveFile(`${name}_pinto.zip`, makeZip(files));
}
async function saveProject() {
  toast('Salvo il progetto…');
  const ls = [];
  for (const L of layers) {
    const ch = {}; CHK.forEach(k => ch[k] = { on: L.ch[k].on, png: L.ch[k].rt ? rtToCanvas(L.ch[k].rt).toDataURL('image/png') : null });
    if (L.kind === 'mat') CHK.forEach(k => ch[k].png = null);
    ls.push({ name: L.name, kind: L.kind, opacity: L.opacity, visible: L.visible, blend: L.blend, lock: L.lock, hsv: L.hsv, fill: L.fill, mat: L.mat || null, ch,
      mask: L.mask ? { on: L.mask.on, inv: L.mask.inv, png: rtToCanvas(L.mask.rt).toDataURL('image/png') } : null });
  }
  const name = safe(modelName);
  const data = { app: 'Pinto', v: 3, name: modelName, uvSource, size: TS, base: S.base, bump: S.bump, emitStr: S.emitStr, obj: toOBJ(geo, name), layers: ls, active };
  saveFile(`${name}.pinto.json`, new Blob([JSON.stringify(data)], { type: 'application/json' }));
}
async function loadProject(d) {
  if (d.app !== 'Pinto' && d.app !== 'Tinta3D') throw new Error('Non è un progetto Pinto');
  toast('Apro il progetto…');
  if (d.size !== TS) { layers.forEach(freeLayer); layers = []; allocTargets(d.size); S.texSize = d.size; }
  if (d.base) Object.assign(S.base, d.base); if (d.bump != null) S.bump = d.bump; if (d.emitStr != null) S.emitStr = d.emitStr;
  setModel(mergeMeshes(new OBJLoader().parse(d.obj)), d.name, d.uvSource || 'UV dal file');
  clearUndo(true); layers.forEach(freeLayer); layers = [];
  for (const o of d.layers) {
    const L = newLayer(o.name, o.kind || 'paint');
    Object.assign(L, { opacity: o.opacity, visible: o.visible, blend: o.blend, lock: o.lock, hsv: o.hsv || [0, 1, 1] });
    if (o.fill) Object.assign(L.fill, o.fill);
    if (o.mat) { L.mat = { ...o.mat }; L.matDirty = true; }
    const chs = o.ch || { color: { on: true, png: o.png } };
    for (const k of CHK) {
      const c = chs[k]; L.ch[k].on = !!c?.on;
      if (c?.png && L.kind === 'paint') { ensureCh(L, k); imageToRT(await loadImg(c.png), L.ch[k].rt); L.ch[k].on = c.on !== false; }
    }
    if (o.mask) { L.mask = { rt: getRT(), on: o.mask.on, inv: o.mask.inv }; imageToRT(await loadImg(o.mask.png), L.mask.rt); }
    layers.push(L);
  }
  active = clamp(d.active ?? layers.length - 1, 0, layers.length - 1);
  S.target = 'color'; syncUI(); refreshLayers(); markDirty(); toast('Progetto aperto');
}

// ------------------------------------------------------------------ tastiera
addEventListener('keydown', e => {
  if (e.target.matches('input[type=text],input:not([type]),select')) return;
  const k = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && k === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
  if (e.metaKey || e.ctrlKey) return;
  const map = { b: 'brush', e: 'eraser', s: 'smudge', r: 'blur', c: 'clone', g: 'fill', i: 'picker' };
  if (map[k]) setTool(map[k]);
  if (k === '[') { S.size = Math.max(1, Math.round(S.size / 1.15)); drawSize(); }
  if (k === ']') { S.size = Math.min(400, Math.round(S.size * 1.15)); drawSize(); }
  if (k === 'x') { S.mirror[0] = !S.mirror[0]; syncUI(); }
  if (k === 'q') $('#hsb').classList.contains('open') ? closeHSB() : openHSB();
  if (k === 'f') frameModel();
  if (k === 'tab') { e.preventDefault(); $('#bView').click(); }
  if (k === 'escape') { closeHSB(); $('#help').classList.remove('open'); pendingPick = null; }
});

// ------------------------------------------------------------------ toast, resize, loop
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 1800); }
function onResize() { const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return; renderer.setSize(w, h, false); camera.aspect = w / h; updateCamera(); }
new ResizeObserver(onResize).observe(canvas);
function frame() {
  requestAnimationFrame(frame);
  if (!geo) return;
  if (dirty.size) { compositeAll(); viewDirty = true; }
  if (viewDirty) { renderView(); viewDirty = false; }
}

// ------------------------------------------------------------------ avvio
allocTargets(2048);
function boot(saved) {
  $$('.ver').forEach(e => e.textContent = 'v' + VERSION);
  if (saved && typeof saved === 'object') {
    for (const k of Object.keys(S)) if (k in saved && !['st', 'texSize', 'base', 'target'].includes(k)) S[k] = saved[k];
    if (saved.st) Object.assign(S.st, saved.st, { on: false });
    if (saved.base) Object.assign(S.base, saved.base);
  }
  const demo = new THREE.SphereGeometry(1, 32, 20).toNonIndexed();
  setModel(demo, 'Sfera demo', 'UV dal file');
  loadCustomTips(); syncUI(); onResize(); frame();
}
const hot = window.claude?.hot;
try { hot?.snapshot?.(() => JSON.parse(JSON.stringify({ ...S, st: { ...S.st, on: false } }))); } catch { }
if (hot?.ready) hot.ready(d => boot(d)); else boot(hot?.data);
window.__pinto = { applyMaterial, MAT_PRESETS, importBrushFile, parseABR, S, renderer, get layers() { return layers; }, get active() { return active; }, strokeBegin, strokeMove, strokeEnd, hitTest, compositeAll, setTool, camera, genMask, computeAO, refreshLayers, syncUI };
}
