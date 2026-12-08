// The kit of the façade decoration (facade.js): a collector that merges world-space primitives into a few meshes by material, the materials and
// their shader patches, and the wall-frame helpers.
//
// Six materials, so six draw calls at most: trim (painted render, carries the house-number texture), hard (stone, zinc, steel: vertex colours, glow for the garden lamps),
// timber (vertex colours), shut (the shutters: the vertex shader swings the leaves, one state number per window), plant (flowers, leaves, the vine: sway, growth,
// colour by the weather), cloth (the parasol canopy).
// Every vertex carries aHost: the index of the wall (or roof) the part belongs to; uHide[host] = 1 makes it vanish (with its shadow), which is how decoration goes with the
// wall it sits on when a class, a storey or the roof is hidden. Parts are merged by detail level (0 first), so a level is a draw range.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { SNOW } from './batch.js';

export const NHOST = 16, NOHOST = 15, NSHUT = 40;
// uniforms shared by all six materials and their depth (shadow) twins
export const SH = {
  uHide: { value: new Float32Array(NHOST) }, uSnow: SNOW.cover, uGlowK: { value: 0 },
  uTime: { value: 0 }, uAmp: { value: 0 }, uFlower: { value: 1 }, uAutumn: { value: 0 }, uDry: { value: 0 }, uBare: { value: 0 }, uCover: { value: 1 },
  uShut: { value: new Float32Array(NSHUT).fill(1) }, uWet: { value: 0 },
  uAutA: { value: new THREE.Color('#b5281f') }, uAutB: { value: new THREE.Color('#d9772b') }, uDryC: { value: new THREE.Color('#6b5a3c') },
};
const ATTR = { trim: [], hard: [], timber: [], cloth: [], plant: [['aCen', 3], ['aKP', 4]], shut: [['aPA', 3], ['aPB', 3], ['aLf', 3], ['aSh', 1]] };
export const MATS = Object.keys(ATTR);

// ---------- shader patches ----------
const HIDE = 'if (uHide[int(aHost + 0.5)] > 0.5) gl_Position = vec4(2., 2., 2., 1.);';
const GLSL_SHUT = `attribute vec3 aPA; attribute vec3 aPB; attribute vec3 aLf; attribute float aSh; uniform float uShut[${NSHUT}];
vec3 rotZ(vec3 p, vec3 c, float a){ float s = sin(a), co = cos(a); vec3 q = p - c; return c + vec3(q.x * co - q.y * s, q.x * s + q.y * co, q.z); }`;
// A stack of n leaves (facade.js): leaf k turns about the joints k .. 1 in turn (joint j sits at aPA + j * aPB along the wall, on the front face for odd j and
// on the back face for even j: an accordion), the odd joints one way and the even ones the other, and then the whole about the wall hinge aPA. aLf: (k, the turn's
// sign, half the leaf's thickness). Open (uShut 1) the leaves lie folded flat beside the window, one behind the other towards the wall.
const SHUT_BEGIN = `float uS = uShut[int(aSh + 0.5)], ang = aLf.y * uS * 3.14159265;
  vec2 stepA = aPB.xy, dirA = stepA / max(length(stepA), 1e-6); vec3 outA = vec3(aLf.y * vec2(-dirA.y, dirA.x), 0.); int kL = int(aLf.x + 0.5);
  for (int j = 3; j >= 1; j--) { if (j <= kL) { bool odd = (j - (j / 2) * 2) == 1; vec3 cJ = aPA + vec3(stepA * float(j), 0.) + outA * (odd ? aLf.z : -aLf.z); transformed = rotZ(transformed, cJ, odd ? -ang : ang); } }
  transformed = rotZ(transformed, aPA, ang);`;
const GLSL_PLANT = 'attribute vec3 aCen; attribute vec4 aKP; uniform float uTime, uAmp, uCover, uFlower, uBare;';
const PLANT_BEGIN = `float pg = 1.;
  if (aKP.x > 2.5) pg = smoothstep(aKP.w, aKP.w + 0.05, uCover);
  transformed = aCen + (transformed - aCen) * pg;
  float pph = dot(aCen, vec3(2.3, 3.1, 1.7));
  transformed.xy += vec2(sin(uTime * 1.9 + pph), cos(uTime * 1.4 + pph * 1.3)) * uAmp * aKP.y;`;
const PLANT_HIDE = 'if ((aKP.x > 1.5 && aKP.x < 2.5 && uFlower < 0.5) || (aKP.x > 2.5 && aKP.x < 3.5 && uBare > 0.5) || (aKP.x > 2.5 && pg < 0.02)) gl_Position = vec4(2., 2., 2., 1.);';

function patch(m, name, depth) {
  m.customProgramCacheKey = () => 'facade-' + name + (depth ? '-depth' : '');
  m.onBeforeCompile = sh => {
    for (const k of ['uHide', 'uSnow', 'uGlowK', 'uTime', 'uAmp', 'uFlower', 'uAutumn', 'uDry', 'uBare', 'uCover', 'uShut', 'uAutA', 'uAutB', 'uDryC', 'uWet']) sh.uniforms[k] = SH[k];
    let vdecl = 'attribute float aHost; attribute float aGlow; uniform float uHide[' + NHOST + ']; varying float vGlow;';
    let vbegin = 'vGlow = aGlow;', vproj = HIDE;
    if (name === 'shut') { vdecl += GLSL_SHUT; vbegin += SHUT_BEGIN; }
    if (name === 'plant') { vdecl += GLSL_PLANT + ' varying vec2 vKV;'; vbegin += 'vKV = vec2(aKP.x, aKP.z);' + PLANT_BEGIN; vproj += PLANT_HIDE; }
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\n' + vdecl)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + vbegin)
      .replace('#include <project_vertex>', '#include <project_vertex>\n' + vproj);
    if (depth) return;
    let fdecl = 'uniform float uSnow, uGlowK, uWet; varying float vGlow;', fcol = '';
    if (name === 'plant') {
      fdecl += ' varying vec2 vKV; uniform float uAutumn, uDry; uniform vec3 uAutA, uAutB, uDryC;';
      fcol = `{ float kk = vKV.x;
        if ((kk > 0.5 && kk < 1.5) || (kk > 2.5 && kk < 3.5)) {
          vec3 au = mix(uAutA, uAutB, vKV.y); vec3 c = mix(diffuseColor.rgb, au, uAutumn);
          diffuseColor.rgb = mix(c, uDryC * (0.8 + 0.4 * vKV.y), uDry);
        } }`;
    }
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + fdecl)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + fcol)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${name === 'path' ? 'diffuseColor.rgb *= 1. - 0.32 * uWet; roughnessFactor = mix(roughnessFactor, 0.28, uWet);' : ''}
        { float up = dot(normalize(normal), normalize((viewMatrix * vec4(0., 0., 1., 0.)).xyz)); float k = uSnow * smoothstep(0.35, 0.6, up);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.95, 0.99), k); roughnessFactor = mix(roughnessFactor, 0.92, k); metalnessFactor = mix(metalnessFactor, 0., k); }`)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n totalEmissiveRadiance += vec3(1., 0.84, 0.52) * vGlow * uGlowK;');
  };
}

// the number plate: a small texture drawn once (the "12" is invented decoration), at the top left of a mostly white canvas; every other part of the trim uses a white texel
export function plateTexture(text) {
  const c = document.createElement('canvas'); c.width = c.height = 512;
  const g = c.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, 512, 512);
  g.fillStyle = '#f7f4ec'; g.fillRect(0, 0, 300, 204);
  g.strokeStyle = '#2c3034'; g.lineWidth = 10; g.strokeRect(9, 9, 282, 186);
  g.fillStyle = '#23272b'; g.font = '700 150px "Helvetica Neue", Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 150, 108);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}
export const PLATE_UV = { u0: 0.0, u1: 300 / 512, v0: 1 - 204 / 512, v1: 1 };
const WHITE_UV = [0.995, 0.005];

export function makeMaterials(plateTex) {
  const std = (o) => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, ...o });
  const m = {
    trim: std({ roughness: 0.92, metalness: 0, map: plateTex }),
    hard: std({ roughness: 0.5, metalness: 0.35, side: THREE.DoubleSide }),
    timber: std({ roughness: 0.82, metalness: 0 }),
    shut: std({ roughness: 0.75, metalness: 0 }),
    plant: std({ roughness: 0.85, metalness: 0, side: THREE.DoubleSide }),
    cloth: std({ roughness: 0.95, metalness: 0, side: THREE.DoubleSide }),
  };
  const depth = {};
  for (const k of MATS) {
    const mat = m[k]; mat.clippingPlanes = app.clipPlanes || null; mat.clipShadows = true;
    // the decoration sits a few mm to 2 cm proud of the walls and of the land's base round the house: it wins where far away the depth step is larger than
    // that gap (the walls are at offset 0 in batch.js; app.findNearCoplanar listed the base band, the surrounds and the plates against walls and base)
    mat.polygonOffset = true; mat.polygonOffsetFactor = -1; mat.polygonOffsetUnits = -2;
    patch(mat, k, false);
    if (k !== 'plant') { const d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }); patch(d, k, true); depth[k] = d; }
  }
  if (app.envTexture) { m.hard.envMap = app.envTexture; m.hard.envMapIntensity = 0.35; m.hard.userData.envBase = 0.35; if (app.envMaterials) app.envMaterials.push(m.hard); }
  return { mats: m, depth };
}

// ---------- the collector ----------
export function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const tmpC = new THREE.Color();

export class Kit {
  // tag: the id of the garden item the next parts belong to (facade.js sets it before an item's parts); gate(tag) -> false: the item is not in the data, so its parts are not drawn;
  // boxes[tag]: the bounding box of the parts that were drawn (model frame)
  constructor(seed = 20261130) { this.bins = {}; MATS.forEach(k => { this.bins[k] = []; }); this.rand = rng(seed); this.level = 0; this.tag = null; this.gate = null; this.boxes = {}; this.skipped = new Set(); }
  color(hex, jit = 0) { tmpC.set(hex); if (jit) { const k = 1 + (this.rand() - 0.5) * 2 * jit; tmpC.multiplyScalar(k); } return tmpC.clone(); }
  // g: a BufferGeometry in world space. o: { host, glow, uv: [u,v] | 'plate', attrs: {aCen: [..]|fn(i)->[..], aKP...}, lvl, jit, colors: fn(i) -> Color }
  add(mat, g, col, o = {}) {
    if (this.tag && this.gate && !this.gate(this.tag)) { this.skipped.add(this.tag); return g; }
    if (g.index) g = g.toNonIndexed();
    const n = g.attributes.position.count;
    if (g.attributes.uv) g.deleteAttribute('uv');
    if (!g.attributes.normal) g.computeVertexNormals();
    const c = this.color(col, o.jit ?? 0.03), arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { const cc = o.colors ? o.colors(i, c) : c; arr[i * 3] = cc.r; arr[i * 3 + 1] = cc.g; arr[i * 3 + 2] = cc.b; }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    if (o.uvs) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(o.uvs), 2));
    else { const uv = new Float32Array(n * 2); for (let i = 0; i < n; i++) { uv[i * 2] = WHITE_UV[0]; uv[i * 2 + 1] = WHITE_UV[1]; } g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); }
    const f1 = (v) => { const a = new Float32Array(n); a.fill(v); return new THREE.BufferAttribute(a, 1); };
    g.setAttribute('aHost', f1(o.host ?? NOHOST)); g.setAttribute('aGlow', f1(o.glow || 0));
    for (const [name, size] of ATTR[mat]) {
      const a = new Float32Array(n * size), v = o.attrs && o.attrs[name];
      for (let i = 0; i < n; i++) { const x = typeof v === 'function' ? v(i, g) : v; for (let k = 0; k < size; k++) a[i * size + k] = x ? (x[k] ?? 0) : 0; }
      g.setAttribute(name, new THREE.BufferAttribute(a, size));
    }
    this.bins[mat].push({ g, lvl: o.lvl ?? this.level, n });
    if (this.tag) { g.computeBoundingBox(); (this.boxes[this.tag] || (this.boxes[this.tag] = new THREE.Box3())).union(g.boundingBox); }
    return g;
  }
  // -> { mat: { geometry, ends: [vertices of level 0, up to level 1, up to level 2] } }
  build() {
    const out = {};
    for (const k of MATS) {
      const list = this.bins[k].map((p, i) => ({ ...p, i })).sort((a, b) => a.lvl - b.lvl || a.i - b.i);
      if (!list.length) continue;
      const geometry = mergeGeometries(list.map(p => p.g), false);
      if (!geometry) throw new Error('facade: the parts of "' + k + '" do not share their attributes');
      const ends = [0, 0, 0]; for (const p of list) for (let L = p.lvl; L < 3; L++) ends[L] += p.n;
      geometry.computeBoundingBox(); geometry.computeBoundingSphere();
      out[k] = { geometry, ends };
      list.forEach(p => p.g.dispose());
    }
    return out;
  }
}

// ---------- primitives in world space ----------
const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), V3 = new THREE.Vector3();
export function box(cx, cy, cz, sx, sy, sz, rot) {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  if (rot) { M.makeRotationFromQuaternion(Q.setFromAxisAngle(V3.set(rot[0], rot[1], rot[2]).normalize(), rot[3])); g.applyMatrix4(M); }
  return g.translate(cx, cy, cz);
}
export function cylZ(cx, cy, cz, r, h, seg = 8, r2) { const g = new THREE.CylinderGeometry(r2 ?? r, r, h, seg, 1); g.rotateX(Math.PI / 2); return g.translate(cx, cy, cz); }   // axis along z; r2 = top radius
export function cylX(cx, cy, cz, r, len, seg = 8) { const g = new THREE.CylinderGeometry(r, r, len, seg, 1); g.rotateZ(Math.PI / 2); return g.translate(cx, cy, cz); }
export function cylY(cx, cy, cz, r, len, seg = 8) { const g = new THREE.CylinderGeometry(r, r, len, seg, 1); return g.translate(cx, cy, cz); }
export function ball(cx, cy, cz, r, detail = 0, sx = 1, sy = 1, sz = 1) { const g = new THREE.IcosahedronGeometry(r, detail); g.scale(sx, sy, sz); return g.translate(cx, cy, cz); }
export function octa(cx, cy, cz, r) { return new THREE.OctahedronGeometry(r, 0).translate(cx, cy, cz); }
// a triangle strip between two polylines (a ribbon), non-indexed: for leaves, half pipes and the like
export function quadGeom(p0, p1, p2, p3) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([...p0, ...p1, ...p2, ...p0, ...p2, ...p3]), 3));
  g.computeVertexNormals(); return g;
}

// ---------- the four faces of the house ----------
// out: the wall's outward normal, along: up x out (so (out, along, up) is right handed); sign: how the model coordinate `a` along the wall runs against `along`.
export const FACES = {
  S: { out: [0, -1, 0], along: [1, 0, 0], axis: 'x', n: 'y', sgn: 1 },
  N: { out: [0, 1, 0], along: [-1, 0, 0], axis: 'x', n: 'y', sgn: -1 },
  W: { out: [-1, 0, 0], along: [0, -1, 0], axis: 'y', n: 'x', sgn: -1 },
  E: { out: [1, 0, 0], along: [0, 1, 0], axis: 'y', n: 'x', sgn: 1 },
};
export const FACE_KEYS = ['S', 'W', 'N', 'E'];
// A frame of a house face: world(a, d, z) -> [x, y, z]; wbox: an axis-aligned box from wall coordinates (a0..a1 along the model axis, d0..d1 out of the wall, z0..z1),
// tilt (radians, about the wall's horizontal axis, the outer edge goes down) turns it about its own centre.
export function makeFrame(face, HB) {
  const F = FACES[face], plane = face === 'S' ? HB.y0 : face === 'N' ? HB.y1 : face === 'W' ? HB.x0 : HB.x1, o = F.out;
  const world = (a, d, z) => (F.axis === 'x' ? [a, plane + o[1] * d, z] : [plane + o[0] * d, a, z]);
  const wbox = (a0, a1, d0, d1, z0, z1, tilt = 0) => {
    const ca = (a0 + a1) / 2, cd = (d0 + d1) / 2, cz = (z0 + z1) / 2, [cx, cy] = world(ca, cd, cz), la = a1 - a0, ld = d1 - d0, lz = z1 - z0;
    const g = F.axis === 'x' ? new THREE.BoxGeometry(la, ld, lz) : new THREE.BoxGeometry(ld, la, lz);
    if (tilt) { M.makeRotationFromQuaternion(Q.setFromAxisAngle(V3.set(...F.along), tilt)); g.applyMatrix4(M); }
    return g.translate(cx, cy, cz);
  };
  // a flat shape in the wall plane, facing out: extruded `depth` out of the wall at distance d0. Local x = along, y = up, z = out.
  const place = (g, a, d, z) => { const al = new THREE.Vector3(...F.along), up = new THREE.Vector3(0, 0, 1), ou = new THREE.Vector3(...F.out), mm = new THREE.Matrix4().makeBasis(al, up, ou); const [x, y, zz] = world(a, d, z); mm.setPosition(x, y, zz); return g.applyMatrix4(mm); };
  return { face, F, plane, world, wbox, place, out: o };
}

// the stone path's material (one more draw call): matt flat-shaded stones, darker and shinier when wet, white under snow like everything here
export function makePathMaterial() {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.92, metalness: 0 });
  m.clippingPlanes = app.clipPlanes || null; m.clipShadows = true; patch(m, 'path', false); return m;
}
