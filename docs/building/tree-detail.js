// Branches inside the crowns and the leaves that fall: the detail of the trees of the land layer (land.js, land-trees.js; scenery.js draws the crowns).
//
//   branches   every deciduous tree and shrub of the data (and, on quality high, the broadleaf trees of the garden that are not in the data, within 45 m) gets a real branch skeleton, generated
//              from its id and its species' habit (HAB below: how upright the leader is, how many scaffold limbs, their angles, how crooked, drooping or fine). Trunk with the taper of the page's
//              own trunk (so the two meet), 3 to 5 scaffold limbs, two further orders of branching, a few fine twigs (crossed thin quads) at the tips; every point is held inside the crown ellipsoid
//              of the plant (height, crown base, crown radius of the data at the years of the slider). Shrubs: stems from the base. Two draw calls for ALL of them: limbs (casting shadows) and twigs
//              (not). The vertex shader sways them like the crowns (same uniforms, same phase, same tips-move-more law). The crowns of these plants lose the old 14 % twig look: a bare crown is
//              not drawn at all, the branches are the tree (land-trees.js: attribute aBr), and the shadow of the crown follows the same leaf fraction (a bare tree casts the shadow of its branches).
//   litter     the leaves a plant has dropped, as small leaf decals lying on the terrain, one InstancedMesh for all. A plant has a fixed set of slots, each belongs to the day it falls: the slots
//              are spread over the days of the leaf loss (the species' leaf fraction after its peak colour, from the phenology of the active weather source, run here with land.js' runPhenology), so
//              the number lying on the ground is the leaves lost so far. A slot takes the colour of the crown on its day, is carried downwind by that day's wind (a windy fall spreads further),
//              piles up against the house wall and the fence, slides a little downhill, avoids water. It fades with temperature-time since it fell (gone by June), is hidden under the snow that fell
//              later (the page's snow is a colour of the ground: a leaf that fell after the snow lies on it, at the ground's z) and is darker when the ground is wet. Rebuilt when the weather
//              source, the scenario's temperature, the years or the quality change; on another date only a per-instance attribute is refreshed. Deterministic for a date.
//   falling    a few leaves in the air under a plant in leaf fall, only while the scenery animation runs and the wind is up (they use the animation's own clock: no ticker of ours).
// app.treeDetail = { set({ branches, litter }), get(), info(), vertices(id), crown(id), litter(id) }; event 'treedetail'. Idle: nothing here draws or ticks.
import * as THREE from 'three';
import { app } from './app.js';
import { runPhenology } from './land.js';
import { CS_GLSL } from './cloud-shadows.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const sm = (a, b, x) => { const t = cl((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const DOY0 = Date.UTC(2025, 0, 1), DAY = 86400000;
const iso = i => new Date(DOY0 + i * DAY).toISOString().slice(0, 10);

// ---------------------------------------------------------------- habits
// lead: how far the trunk goes up as one leader (0 = it dissolves into limbs, 1 = to the top); nS: scaffold limbs; ang: angle of the limbs from the vertical, lowest to highest (deg);
// crook: how crooked; up: pull towards the light; droop: weeping tips; o2, o3: children per limb and per child; sub: angle of the children; subL: their length against the parent's;
// twig: length of the fine twigs, tw: twigs per tip; bark: colour; leaf: length of a leaf of the species (m)
const HAB = {
  'quercus-robur': { lead: 0.10, nS: [4, 5], ang: [58, 84], crook: 0.55, up: 0.10, droop: 0.05, o2: [3, 4], o3: [2, 3], sub: [48, 74], subL: 0.52, twig: 1.0, tw: 3, bark: '#5d4a3a', leaf: 0.13 },
  'tilia-cordata': { lead: 0.90, nS: [5, 5], ang: [26, 52], crook: 0.14, up: 0.18, droop: 0, o2: [4, 5], o3: [3, 4], sub: [34, 58], subL: 0.45, twig: 0.8, tw: 3, bark: '#6a5a4a', leaf: 0.10 },
  'carpinus-betulus': { lead: 0.55, nS: [5, 5], ang: [34, 64], crook: 0.20, up: 0.12, droop: 0.05, o2: [4, 6], o3: [3, 4], sub: [40, 66], subL: 0.42, twig: 0.7, tw: 4, bark: '#8a8478', leaf: 0.085 },
  'betula-pendula': { lead: 0.70, nS: [4, 4], ang: [22, 48], crook: 0.22, up: 0.10, droop: 0.55, o2: [3, 4], o3: [3, 4], sub: [28, 50], subL: 0.5, twig: 1.1, tw: 4, bark: '#d8d3c6', leaf: 0.05 },
  'prunus-avium': { lead: 0.45, nS: [4, 5], ang: [40, 68], crook: 0.28, up: 0.12, droop: 0.08, o2: [3, 4], o3: [2, 3], sub: [45, 70], subL: 0.48, twig: 0.9, tw: 3, bark: '#6d3f31', leaf: 0.09 },
  'acer-campestre': { lead: 0.30, nS: [4, 5], ang: [44, 72], crook: 0.30, up: 0.12, droop: 0.05, o2: [3, 5], o3: [2, 3], sub: [42, 66], subL: 0.46, twig: 0.8, tw: 3, bark: '#7a6a58', leaf: 0.085 },
  'fagus-sylvatica': { lead: 0.50, nS: [4, 5], ang: [36, 64], crook: 0.18, up: 0.12, droop: 0.10, o2: [3, 4], o3: [3, 4], sub: [38, 60], subL: 0.46, twig: 0.9, tw: 3, bark: '#8d887f', leaf: 0.09 },
  'alnus-glutinosa': { lead: 0.55, nS: [4, 5], ang: [36, 62], crook: 0.22, up: 0.12, droop: 0.05, o2: [3, 4], o3: [2, 3], sub: [40, 64], subL: 0.45, twig: 0.8, tw: 3, bark: '#5a4a40', leaf: 0.08 },
  'larix-decidua': { lead: 1.0, nS: [5, 5], ang: [62, 86], crook: 0.10, up: -0.05, droop: 0.20, o2: [3, 4], o3: [2, 3], sub: [40, 60], subL: 0.4, twig: 0.6, tw: 3, bark: '#7a5a44', leaf: 0.03 },
};
const SHR = {
  'corylus-avellana': { stems: [6, 8], spread: 0.42, crook: 0.30, up: 0.10, droop: 0.05, o2: [2, 3], tw: 3, bark: '#7d6249', leaf: 0.07 },
  'crataegus-monogyna': { stems: [4, 5], spread: 0.50, crook: 0.55, up: 0.08, droop: 0.05, o2: [3, 4], tw: 3, bark: '#6a5445', leaf: 0.035 },
  'ligustrum-vulgare': { stems: [6, 8], spread: 0.30, crook: 0.20, up: 0.20, droop: 0, o2: [2, 3], tw: 3, bark: '#6f6a54', leaf: 0.045 },
  'rosa-canina': { stems: [6, 8], spread: 0.65, crook: 0.30, up: 0.05, droop: 0.45, o2: [2, 3], tw: 3, bark: '#667043', leaf: 0.04 },
};
const DEF_TREE = 'acer-campestre', DEF_SHRUB = 'corylus-avellana';
const BROWN = new THREE.Color('#6b4a2a');

// ---------------------------------------------------------------- the skeleton of one plant, in metres from the foot of the trunk (z up)
const v3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function perp(d) { const r = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], u = norm(cross(d, r)); return [u, cross(d, u)]; }

function genSkeleton(rec) {
  const { H, cb, R, sc, sz, shrub } = rec, rnd = rng(hashStr(rec.id) ^ Math.round(H * 40) ^ (Math.round(R * 40) << 8));
  const hab = shrub ? (SHR[rec.species] || SHR[DEF_SHRUB]) : (HAB[rec.species] || HAB[DEF_TREE]);
  const cz = (cb + H) / 2, rz = Math.max(0.25, (H - cb) / 2), Qf = 0.8, ri = ([a, b]) => a + Math.floor(rnd() * (b - a + 1)), br = [], tw = [];
  const fit = (p, Qm = Qf) => { if (p[2] > cb + 0.02) { const q = Math.hypot(p[0] / R, p[1] / R, (p[2] - cz) / rz); if (q > Qm) { const k = Qm / q; p[0] *= k; p[1] *= k; p[2] = cz + (p[2] - cz) * k; } } return p; };
  const minR = shrub ? 0.0025 : 0.004;
  // one limb: nseg segments from p0 along d0 (unit), radius r0 at the base and tapering to a fifth; crook, pull to the light, droop. Returns its nodes
  function limb(p0, d0, len, nseg, r0, order) {
    const nodes = [p0.slice()], rad = [Math.max(minR, r0)], segL = len / nseg; let d = d0.slice(), p = p0.slice();
    for (let i = 1; i <= nseg; i++) {
      d = norm([d[0] + (rnd() - 0.5) * hab.crook, d[1] + (rnd() - 0.5) * hab.crook, d[2] + (rnd() - 0.5) * hab.crook * 0.5 + hab.up * 0.35 - hab.droop * (i / nseg) * (0.4 + order * 0.3)]);
      p = fit([p[0] + d[0] * segL, p[1] + d[1] * segL, p[2] + d[2] * segL]); nodes.push(p.slice()); rad.push(Math.max(minR, r0 * (1 - 0.85 * i / nseg)));
    }
    br.push({ nodes, rad, order }); return nodes;
  }
  const twigs = (tip, dir, n, scale) => {
    for (let k = 0; k < n; k++) {
      const d = norm([dir[0] + (rnd() - 0.5) * 1.3, dir[1] + (rnd() - 0.5) * 1.3, dir[2] + (rnd() - 0.5) * 1.1 - hab.droop * 0.9 + 0.1]), L = (hab.twig ?? 1) * scale * (0.7 + 0.6 * rnd());
      const q = fit([tip[0] + d[0] * L, tip[1] + d[1] * L, tip[2] + d[2] * L], 0.76); tw.push([tip[0], tip[1], tip[2], q[0], q[1], q[2]]);
    }
  };
  // children along a parent: angle from the parent, spread round it (golden angle), shorter towards the tip
  function children(nodes, rad, count, order, angR, lenFrac, lenParent, nsegC, twC) {
    for (let c = 0; c < count; c++) {
      const t = 0.28 + 0.62 * (c + rnd() * 0.5) / count, f = t * (nodes.length - 1), j = Math.min(nodes.length - 2, Math.floor(f)), u = f - j;
      const p = [lerp(nodes[j][0], nodes[j + 1][0], u), lerp(nodes[j][1], nodes[j + 1][1], u), lerp(nodes[j][2], nodes[j + 1][2], u)], pd = norm(v3(nodes[j + 1], nodes[j])), [a, b] = perp(pd);
      const al = (lerp(angR[0], angR[1], rnd())) * Math.PI / 180, ph = c * 2.39996 + rnd() * 0.8, s = Math.sin(al), co = Math.cos(al);
      const cd = norm([pd[0] * co + (a[0] * Math.cos(ph) + b[0] * Math.sin(ph)) * s, pd[1] * co + (a[1] * Math.cos(ph) + b[1] * Math.sin(ph)) * s, pd[2] * co + (a[2] * Math.cos(ph) + b[2] * Math.sin(ph)) * s + 0.12 * hab.up * 3]);
      const L = Math.max(0.15, lenParent * lenFrac * (1 - 0.5 * t)), r0 = lerp(rad[j], rad[j + 1], u) * 0.62;
      const cn = limb(p, cd, L, nsegC, r0, order);
      if (order === 2 && hab.o3) children(cn, br[br.length - 1].rad, ri(hab.o3), 3, hab.sub, hab.subL * 0.85, L, 2);
      if (order >= 2) twigs(cn[cn.length - 1], cd, hab.tw, 0.04 * H + 0.15);
    }
  }
  if (shrub) {
    const n = ri(hab.stems);
    for (let k = 0; k < n; k++) {
      const ph = k / n * 6.2832 + rnd() * 0.7, a = hab.spread * (0.45 + rnd() * 0.75), ox = Math.cos(ph) * 0.04 * R, oy = Math.sin(ph) * 0.04 * R, L = H * (0.95 + 0.25 * rnd());
      const d0 = [Math.sin(a) * Math.cos(ph), Math.sin(a) * Math.sin(ph), Math.cos(a)], r0 = 0.009 + 0.008 * H, nodes = limb([ox, oy, 0], d0, L, 3, r0, 1);
      children(nodes, br[br.length - 1].rad, ri(hab.o2), 2, [35, 60], 0.45, L, 2);
      twigs(nodes[nodes.length - 1], d0, hab.tw + 1, 0.05 * H + 0.08);
    }
    return { br, tw };
  }
  // the trunk: the page's own trunk (0.16 x the instance scale at the foot, 0.1 at 1.9 local units) is under it; above that it keeps tapering to the top of the trunk
  const zT = cb + (H - cb) * (0.42 + 0.5 * hab.lead), nT = Math.max(4, Math.round(zT / 1.1));
  const pr = z => { const zl = z / sz; if (zl <= 1.9) return 0.9 * sc * (0.16 - 0.06 * zl / 1.9); return 0.9 * sc * 0.1 * (1 - 0.62 * cl((zl - 1.9) / Math.max(0.2, zT / sz - 1.9), 0, 1)); };
  const tn = [], trad = []; let ox = 0, oy = 0;
  for (let i = 0; i <= nT; i++) { if (i) { ox += (rnd() - 0.5) * hab.crook * 0.3; oy += (rnd() - 0.5) * hab.crook * 0.3; } const z = zT * i / nT; tn.push(fit([ox * i / nT, oy * i / nT, z])); trad.push(Math.max(0.02, pr(z))); }
  br.push({ nodes: tn, rad: trad, order: 0 });
  const nS = ri(hab.nS), zf0 = cb + 0.27 * (H - cb), zEnd = hab.lead > 0.4 ? zT * 0.95 : zT, base = rnd() * 6.28;
  const trunkAt = z => { let j = 1; while (j < tn.length - 1 && tn[j][2] < z) j++; const a = tn[j - 1], b = tn[j], u = cl((z - a[2]) / Math.max(1e-6, b[2] - a[2]), 0, 1); return { p: [lerp(a[0], b[0], u), lerp(a[1], b[1], u), z], r: lerp(trad[j - 1], trad[j], u) }; };
  for (let k = 0; k < nS; k++) {
    const za = lerp(zf0, zEnd, k / nS), { p, r } = trunkAt(za), ph = base + k * 2.39996 + rnd() * 0.5;
    const ang = lerp(hab.ang[1], hab.ang[0], nS > 1 ? k / (nS - 1) : 0) + (rnd() - 0.5) * 8, a = ang * Math.PI / 180, d0 = [Math.sin(a) * Math.cos(ph), Math.sin(a) * Math.sin(ph), Math.cos(a)];
    const rr = R * Math.sqrt(Math.max(0.08, 1 - ((za - cz) / rz) ** 2)), L = cl(Math.min(1.05 * rr / Math.max(0.3, Math.sin(a)), (H * 0.97 - za) / Math.max(0.35, Math.cos(a)) + 0.4), 0.8, 1.35 * R);
    const nodes = limb(p, d0, L, 4, r * 0.5, 1);
    children(nodes, br[br.length - 1].rad, ri(hab.o2), 2, hab.sub, hab.subL, L, 3);
    twigs(nodes[nodes.length - 1], d0, hab.tw, 0.05 * H + 0.2);
  }
  if (hab.lead < 0.6) {   // the leader: the trunk does not end in the fork, a limb carries on upwards
    const top = tn[tn.length - 1], a = (10 + rnd() * 12) * Math.PI / 180, ph = rnd() * 6.28, d0 = [Math.sin(a) * Math.cos(ph), Math.sin(a) * Math.sin(ph), Math.cos(a)];
    const nodes = limb(top.slice(), d0, Math.max(0.8, (H * 0.95 - zT) / Math.cos(a)), 3, trad[trad.length - 1] * 0.8, 1);
    children(nodes, br[br.length - 1].rad, ri(hab.o2) - 1, 2, hab.sub, hab.subL, Math.max(0.8, H * 0.95 - zT), 2);
    twigs(nodes[nodes.length - 1], d0, hab.tw, 0.05 * H + 0.2);
  }
  return { br, tw };
}

// ---------------------------------------------------------------- GLSL
const DITH = `
float bayer8(){ ivec2 q = ivec2(mod(floor(gl_FragCoord.xy / max(uCell, 1.)), 8.)); int x = q.x ^ q.y, y = q.y;
  int v = ((y & 1) << 5) | ((x & 1) << 4) | ((y & 2) << 2) | ((x & 2) << 1) | ((y & 4) >> 1) | ((x & 4) >> 2); return (float(v) + 0.5) / 64.; }
vec3 ditherQ(vec3 c){ if (uDither < 0.004) return c; float L = mix(96., 6., pow(uDither, 0.65)); return clamp(floor(c * (L - 1.) + bayer8()) / (L - 1.), 0., 1.); }
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }`;

let U = null;   // the uniforms the scenery shares (uTime, uWind, uLean, uDither, uCell, uNight, cloud shadows...), taken from the plants' own material
function sharedUniforms() {
  if (U) return U;
  const m = app.scene.getObjectByName('treeA'), mat = m && m.material, probe = { uniforms: {}, vertexShader: '', fragmentShader: '' };
  try { mat.onBeforeCompile(probe, {}); } catch { /* the page's lit material patches nothing without the scenery */ }
  U = probe.uniforms; return U;
}
function limbMaterial(side) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1, metalness: 0, side });
  m.onBeforeCompile = s => {
    Object.assign(s.uniforms, sharedUniforms());
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nuniform float uTime, uWind; uniform vec2 uLean; attribute vec4 aSw; varying vec3 vWp;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        { float hh = max(aSw.x, 0.), ph = aSw.z;   // local height of the plant's instance, scale, phase, yaw: the law of the crowns (scenery.js litMaterial)
          float sw = sin(uTime * 1.6 + ph) * .5 + sin(uTime * 2.7 + ph * 1.7) * .5, amp = uWind * 0.02 * hh * hh;
          vec2 d = vec2(sw * amp + uLean.x * 0.02 * hh * hh, cos(uTime * 1.3 + ph) * amp * .6 + uLean.y * 0.02 * hh * hh) * aSw.y;
          float c = cos(aSw.w), sn = sin(aSw.w); transformed.xy += vec2(c * d.x - sn * d.y, sn * d.x + c * d.y); }
        vWp = (modelMatrix * vec4(transformed, 1.)).xyz;`);
    s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec3 vWp; uniform float uDither, uCell;\n${CS_GLSL}\n${DITH}`)
      .replace('#include <tonemapping_fragment>', 'gl_FragColor.rgb *= csM(vWp);\n#include <tonemapping_fragment>')
      .replace('#include <dithering_fragment>', 'gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);');
  };
  m.customProgramCacheKey = () => 'treedetail-limb' + side;
  return m;
}
// the leaf outline: a pointed ellipse along the quad's x
const LEAF_MASK = `vec2 lq = vLUv * 2. - 1.; float lw = pow(max(1. - lq.x * lq.x, 0.), .8) * .82; if (abs(lq.y) > lw) discard;`;
function litterMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  m.userData.uWet = { value: 0 };
  m.onBeforeCompile = s => {
    Object.assign(s.uniforms, sharedUniforms()); s.uniforms.uWetL = m.userData.uWet;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute vec2 aLife; varying vec2 vLife; varying vec3 vWp; varying vec2 vLUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLife = aLife; vLUv = uv; vWp = (modelMatrix * instanceMatrix * vec4(transformed, 1.)).xyz;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nif (aLife.x < .5) gl_Position = vec4(2., 2., 2., 1.);');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec2 vLife; varying vec3 vWp; varying vec2 vLUv; uniform float uWetL, uDither, uCell;\n${CS_GLSL}\n${DITH}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        { ${LEAF_MASK}
          float vein = smoothstep(0., .07, abs(lq.y)); diffuseColor.rgb *= mix(.78, 1., vein);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.26, .17, .09), vLife.y * .8) * (1. - .4 * uWetL); }`)
      .replace('#include <tonemapping_fragment>', 'gl_FragColor.rgb *= csM(vWp);\n#include <tonemapping_fragment>')
      .replace('#include <dithering_fragment>', 'gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);');
  };
  m.customProgramCacheKey = () => 'treedetail-litter';
  return m;
}
function airMaterial() {
  const m = new THREE.ShaderMaterial({
    side: THREE.DoubleSide, uniforms: { uTime: sharedUniforms().uTime, uNight: sharedUniforms().uNight },
    vertexShader: `uniform float uTime; attribute vec4 aO; attribute vec4 aP; attribute vec3 aCol; varying vec3 vCol; varying vec2 vLUv; varying float vFade;
      void main(){ float T = 7. + 5. * fract(aP.x * 7.31), t = fract(uTime / T + aP.x);
        vec3 c = vec3(aO.xy + aP.zw * t, mix(aO.z, aO.w, t)); float ph = uTime * 2.1 + aP.x * 40.;
        c.xy += vec2(sin(ph), cos(ph * .8)) * .22 * sin(t * 3.14159);
        float a = ph * .8, b = ph * .45; vec3 p = vec3(position.xy * aP.y, 0.);
        p = vec3(p.x, p.y * cos(a), p.y * sin(a)); p = vec3(p.x * cos(b) - p.y * sin(b), p.x * sin(b) + p.y * cos(b), p.z);
        vCol = aCol; vLUv = uv; vFade = smoothstep(0., .04, t) * smoothstep(1., .96, t);
        gl_Position = projectionMatrix * viewMatrix * vec4(c + p, 1.); }`,
    fragmentShader: `varying vec3 vCol; varying vec2 vLUv; varying float vFade; uniform float uNight;
      void main(){ ${LEAF_MASK} if (vFade < .5) discard; gl_FragColor = vec4(vCol * (.35 + .65 * (1. - uNight)), 1.); }`,
  });
  return m;
}
// the crown's shadow follows the leaf fraction too (the same hash as the crown, land-trees.js): a bare tree casts the shadow of its branches, not of a ball
function crownDepthMaterial() {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = s => {
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float aCrown; attribute float aLeaf; attribute float aBr; varying float vCov; varying vec3 vLp;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCov = mix(1.0, mix(mix(0.14, 0.0, aBr), 1.0, aLeaf), aCrown); vLp = position;');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\nvarying float vCov; varying vec3 vLp;\nfloat h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }`)
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vCov < 0.999 && (vCov < 0.004 || h21(floor(vLp.xy * 18.) + floor(vLp.z * 18.) * 3.1 + 7.) > vCov)) discard;');
  };
  m.customProgramCacheKey = () => 'treedetail-crownDepth';
  return m;
}

export function initTreeDetail(ctx) {
  const L = app.land; if (!L || !L.plants || !ctx || !ctx.nature) return null;
  const root = new THREE.Group(); root.name = 'treeDetail'; ctx.nature.add(root);
  const meshOf = n => app.scene.getObjectByName(n);
  const M = new THREE.Matrix4(), P = new THREE.Vector3(), Qn = new THREE.Quaternion(), Sc = new THREE.Vector3(), E = new THREE.Euler(), col = new THREE.Color();
  const choice = { branches: null, litter: null };   // null = automatic (on, except on quality low)
  const lvl = () => app.getQuality();
  const effective = () => ({ branches: choice.branches ?? lvl() !== 'low', litter: choice.litter ?? lvl() !== 'low' });
  const st = { limbs: null, twigs: null, litter: null, air: null, skel: new Map(), recs: [], lastMs: { branches: 0, litter: 0 }, branchKey: '', litterKey: '', dateKey: '', wet: 0, sNow: 0, airN: 0, perTree: [], ranges: new Map(), tri: { limbs: 0, twigs: 0 } };
  const depthMat = crownDepthMaterial();
  const later = (() => { const q = new Set(); return fn => { if (q.has(fn)) return; q.add(fn); queueMicrotask(() => { q.delete(fn); try { fn(); } catch (e) { console.warn('[building] tree detail', e && e.message, e); } }); }; })();

  // ---------------------------------------------------------------- the plants that get branches
  function plantRecs() {
    const out = [], ad = L.adopted ? L.adopted() : {}, ph = L.data.phenology.species, taken = { treeA: new Set(), bush: new Set(), treeB: new Set() };
    for (const p of L.plants()) {
      const a = ad[p.id]; if (!a) continue; taken[a.name] && taken[a.name].add(a.i);
      if (p.evergreen || (ph[p.species] && ph[p.species].leaf === 'evergreen')) continue;
      const mesh = meshOf(a.name); if (!mesh) continue;
      mesh.getMatrixAt(a.i, M); M.decompose(P, Qn, Sc);
      out.push({ id: p.id, species: p.species, shrub: p.kind !== 'tree', H: p.heightM, cb: p.kind === 'tree' ? p.crownBaseM : 0, R: p.crownRadiusM, x: P.x, y: P.y, z: P.z, sc: Sc.x, sz: Sc.z, yaw: 2 * Math.atan2(Qn.z, Qn.w), mesh: a.name, i: a.i, plant: p });
    }
    if (lvl() === 'high') {   // broadleaf trees of the page that are not in the data, near the plot (the far ring keeps its thin look)
      const mesh = meshOf('treeA'), lay = app.scenery_layout, pl = lay && lay.plot, cx = pl ? (pl.x0 + pl.x1) / 2 : 0, cy = pl ? (pl.y0 + pl.y1) / 2 : 0; let n = 0;
      if (mesh) for (let i = 0; i < mesh.count && n < 24; i++) {
        if (taken.treeA.has(i)) continue; mesh.getMatrixAt(i, M); M.decompose(P, Qn, Sc); if (Math.hypot(P.x - cx, P.y - cy) > 45) continue;
        out.push({ id: 'garden-' + i, species: DEF_TREE, shrub: false, H: 4.45 * Sc.z, cb: 1.3 * Sc.z, R: 1.7 * Sc.x, x: P.x, y: P.y, z: P.z, sc: Sc.x, sz: Sc.z, yaw: 2 * Math.atan2(Qn.z, Qn.w), mesh: 'treeA', i, plant: null }); n++;
      }
    }
    return out;
  }
  const recKey = r => [r.id, r.H.toFixed(2), r.cb.toFixed(2), r.R.toFixed(2), r.sc.toFixed(3), r.sz.toFixed(3)].join('|');

  // ---------------------------------------------------------------- the geometry of all skeletons: limbs, twigs
  function ring(buf, c, tg, r, sides, color, rec, ph) {
    const [a, b] = perp(tg), j = 1; const k0 = buf.n;
    for (let k = 0; k < sides; k++) {
      const th = k / sides * 6.2832, nx = a[0] * Math.cos(th) + b[0] * Math.sin(th), ny = a[1] * Math.cos(th) + b[1] * Math.sin(th), nz = a[2] * Math.cos(th) + b[2] * Math.sin(th);
      const x = c[0] + nx * r, y = c[1] + ny * r, z = c[2] + nz * r;
      buf.pos.push(x, y, z); buf.nor.push(nx, ny, nz); buf.col.push(color.r * j, color.g * j, color.b * j); buf.sw.push((z - rec.z) / rec.sz, rec.sc, ph, rec.yaw); buf.n++;
    }
    return k0;
  }
  function addBranches(buf, rec, sk) {
    const bark = new THREE.Color((rec.shrub ? SHR[rec.species] || SHR[DEF_SHRUB] : HAB[rec.species] || HAB[DEF_TREE]).bark), ph = rec.x * 0.37 + rec.y * 0.53;
    for (const b of sk.br) {
      const n = b.nodes.length, sides = b.rad[0] > 0.045 ? 5 : b.rad[0] > 0.008 ? 4 : 3, rows = [], tip = new THREE.Color(bark).lerp(new THREE.Color('#8a7a60'), 0.35);
      for (let i = 0; i < n; i++) {
        const nd = b.nodes[i], tg = norm(v3(b.nodes[Math.min(n - 1, i + 1)], b.nodes[Math.max(0, i - 1)])), c = col.copy(bark).lerp(tip, Math.min(1, b.order * 0.25 + i / n * 0.3));
        rows.push(ring(buf, [rec.x + nd[0], rec.y + nd[1], rec.z + nd[2]], tg, b.rad[i], sides, c, rec, ph));
      }
      for (let i = 0; i + 1 < n; i++) for (let k = 0; k < sides; k++) { const a = rows[i] + k, bb = rows[i] + (k + 1) % sides, c = rows[i + 1] + k, d = rows[i + 1] + (k + 1) % sides; buf.idx.push(a, bb, c, bb, d, c); }
    }
  }
  function addTwigs(buf, rec, sk) {
    const ph = rec.x * 0.37 + rec.y * 0.53, bark = new THREE.Color((rec.shrub ? SHR[rec.species] || SHR[DEF_SHRUB] : HAB[rec.species] || HAB[DEF_TREE]).bark).multiplyScalar(0.8), w = rec.shrub ? 0.004 : 0.007;
    for (const t of sk.tw) {
      const o = [rec.x + t[0], rec.y + t[1], rec.z + t[2]], e = [rec.x + t[3], rec.y + t[4], rec.z + t[5]], d = norm(v3(e, o)), [a, b] = perp(d);
      for (const u of [a, b]) {
        const k0 = buf.n, q = [[o[0] - u[0] * w, o[1] - u[1] * w, o[2] - u[2] * w, 0], [o[0] + u[0] * w, o[1] + u[1] * w, o[2] + u[2] * w, 0], [e[0] + u[0] * w * 0.25, e[1] + u[1] * w * 0.25, e[2] + u[2] * w * 0.25, 1], [e[0] - u[0] * w * 0.25, e[1] - u[1] * w * 0.25, e[2] - u[2] * w * 0.25, 1]];
        for (const v of q) { buf.pos.push(v[0], v[1], v[2]); const nn = norm(cross(u, d)); buf.nor.push(nn[0], nn[1], nn[2]); const s = 0.8 + 0.25 * v[3]; buf.col.push(bark.r * s, bark.g * s, bark.b * s); buf.sw.push((v[2] - rec.z) / rec.sz, rec.sc, ph, rec.yaw); buf.n++; }
        buf.idx.push(k0, k0 + 1, k0 + 2, k0, k0 + 2, k0 + 3);
      }
    }
  }
  const newBuf = () => ({ pos: [], nor: [], col: [], sw: [], idx: [], n: 0 });
  function toMesh(buf, name, side, cast, old) {
    if (old) { root.remove(old); old.geometry.dispose(); }
    if (!buf.n) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(buf.nor, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(buf.col, 3)); g.setAttribute('aSw', new THREE.Float32BufferAttribute(buf.sw, 4));
    g.setIndex(buf.idx.length > 0 ? new THREE.Uint32BufferAttribute(buf.idx, 1) : null);
    const m = old ? old.material : limbMaterial(side), mesh = old || new THREE.Mesh(g, m); mesh.geometry = g; mesh.material = m;
    mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = cast; mesh.receiveShadow = true; mesh.raycast = () => {}; root.add(mesh); return mesh;
  }
  function buildBranches() {
    const t0 = performance.now(), on = effective().branches, recs = on ? plantRecs() : [];
    st.recs = recs; const key = on ? recs.map(recKey).join(';') + '|' + recs.map(r => r.x.toFixed(2) + r.y.toFixed(2) + r.z.toFixed(2) + r.yaw.toFixed(2)).join('') : 'off';
    // the attribute of the crowns: which instances have branches
    for (const n of ['treeA', 'treeB', 'bush']) { const m = meshOf(n), a = m && m.geometry.attributes.aBr; if (a) { a.array.fill(0); a.needsUpdate = true; } if (m) m.customDepthMaterial = n !== 'treeB' && on ? depthMat : undefined; }
    if (key === st.branchKey) { for (const r of recs) { const a = meshOf(r.mesh).geometry.attributes.aBr; a.array[r.i] = 1; a.needsUpdate = true; } finish(); return; }
    st.branchKey = key; const L0 = newBuf(), T0 = newBuf(); st.ranges.clear(); st.tri = { limbs: 0, twigs: 0 }; const used = new Set();
    for (const r of recs) {
      const k = recKey(r); used.add(k); let sk = st.skel.get(k); if (!sk) { sk = genSkeleton(r); st.skel.set(k, sk); }
      const a = L0.n, b = T0.n; addBranches(L0, r, sk); addTwigs(T0, r, sk); st.ranges.set(r.id, { rec: r, limbs: [a, L0.n], twigs: [b, T0.n], sk });
      const at = meshOf(r.mesh).geometry.attributes.aBr; at.array[r.i] = 1; at.needsUpdate = true;
    }
    for (const k of [...st.skel.keys()]) if (!used.has(k)) st.skel.delete(k);
    st.limbs = toMesh(L0, 'treeLimbs', THREE.FrontSide, true, st.limbs); st.twigs = toMesh(T0, 'treeTwigs', THREE.DoubleSide, false, st.twigs);
    st.tri = { limbs: L0.idx.length / 3, twigs: T0.idx.length / 3 }; finish();
    function finish() { if (st.limbs) st.limbs.visible = on; if (st.twigs) st.twigs.visible = on; st.lastMs.branches = +(performance.now() - t0).toFixed(1); if (app.shadowDirty) app.shadowDirty(); app.requestRender(); }
  }

  // ---------------------------------------------------------------- the weather of the days: the phenology run, the wind, the decay
  let S = null, wcache = new Map(), runs = new Map();
  function series() {
    const W = app.weather;
    if (W && W.active && W.active()) {
      const src = W.source(), dT = (W.scenario && W.scenario().dT) || 0, key = src + '|' + dT; if (S && S.key === key) return S;
      const tm = [], tn = [], tx = [], wd = [], pr = []; let hasP = true;
      for (let i = 0; i < 365; i++) { const d = W.daily(iso(i), src); if (!d) break; tm.push(d.tmean + dT); tn.push(d.tmin + dT); tx.push(d.tmax + dT); wd.push(d.wind ?? 0); if (d.precip == null) hasP = false; pr.push(d.precip ?? 0); }
      if (tm.length === 365) return prep({ key, src, tmean: tm, tmin: tn, tmax: tx, wind: wd, precip: hasP ? pr : null, real: true });
    }
    if (S && S.key === 'calendar') return S;
    const tm = [], tn = [], tx = [], wd = []; for (let i = 0; i < 365; i++) { const t = 10 - 10 * Math.cos(2 * Math.PI * (i - 20) / 365); tm.push(t); tn.push(t - 4); tx.push(t + 4); wd.push(2.5); }
    return prep({ key: 'calendar', src: null, tmean: tm, tmin: tn, tmax: tx, wind: wd, precip: null, real: false });
  }
  function prep(s) {   // decay by temperature-time: a leaf loses 0.0045 + 0.003 per degree (above 0) of its substance a day; the year repeats (the previous autumn is the same one)
    const P = new Float64Array(731); for (let e = -365; e < 365; e++) { const i = ((e % 365) + 365) % 365; P[e + 366] = P[e + 365] + 0.0045 + 0.003 * Math.max(0, s.tmean[i]); }
    s.decay = P; S = s; wcache = new Map(); runs = new Map(); return s;
  }
  function runOf(sp) {
    let r = runs.get(sp); if (r) return r; const ph = L.data.phenology, Pp = ph.species[sp]; if (!Pp) return null;
    const run = runPhenology(Pp, ph.constants, S.tmean, S.tmin, S.tmax, S.wind, S.precip), cum = new Float32Array(365), cols = []; let m = 0;
    for (let i = 0; i < 365; i++) { const q = run[i], fall = i > 172 && (q.stage === 'peak-colour' || q.stage === 'falling' || q.stage === 'bare'); if (fall) m = Math.max(m, 1 - q.leaf); cum[i] = m; cols.push(new THREE.Color(q.colour)); }
    r = { run, cum, cols, total: m }; runs.set(sp, r); return r;
  }
  const northDeg = () => (app.sun && app.sun.site ? app.sun.site.northAzimuthDeg : 0) || 0;
  function windOf(i) {   // the way the wind blew on day i: [tx, ty, m/s] (to, not from)
    let w = wcache.get(i); if (w) return w;
    const W = app.weather; let from = 270, sp = 2.5;
    if (S.real && W && W.at) { try { const a = W.at(iso(i), 12, { source: S.src, data: true }); if (a && a.windDir != null) from = a.windDir; } catch { /* default */ } sp = S.wind[i]; }
    const th = (from + 180 + northDeg()) * Math.PI / 180; w = [Math.sin(th), Math.cos(th), sp]; wcache.set(i, w); return w;
  }
  const dateIdx = () => { try { const d = app.sun.get().date; return Math.min(364, Math.round((Date.UTC(2025, +d.slice(5, 7) - 1, +d.slice(8, 10)) - DOY0) / DAY)); } catch { return 171; } };

  // ---------------------------------------------------------------- the litter
  const CAPS = { low: 6000, medium: 15000, high: 30000 }, DENS = { low: 22, medium: 55, high: 110 };
  const pip = (x, y, P) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > y) !== (P[j][1] > y) && x < (P[j][0] - P[i][0]) * (y - P[i][1]) / (P[j][1] - P[i][1]) + P[i][0]) c = !c; return c; };
  function waterPolys() { const out = []; for (const c of (L.data.covers || [])) if (/water|pool|pond/.test((c.pattern || '') + ' ' + (c.id || ''))) for (const p of c.polygons) out.push(p); return out; }
  function buildLitter() {
    const t0 = performance.now(), on = effective().litter, level = lvl(), s = on ? series() : null;
    const years = L.years ? L.years() : 0, key = on ? [s.key, years, level, st.recs.length].join('|') : 'off';
    if (key === st.litterKey && st.litter) { refreshLitter(); return; }
    st.litterKey = key;
    if (st.litter) { root.remove(st.litter); st.litter.geometry.dispose(); st.litter.dispose(); st.litter = null; }
    st.slots = null; st.perTree = [];
    if (!on) { app.requestRender(); return; }
    // the plants that lose leaves
    const plants = []; for (const p of L.plants()) { if (p.evergreen) continue; const r = runOf(p.species); if (!r || r.total < 0.03) continue; plants.push({ p, r, hab: p.kind === 'tree' ? HAB[p.species] || HAB[DEF_TREE] : SHR[p.species] || SHR[DEF_SHRUB] }); }
    const dens = DENS[level]; let total = 0; for (const q of plants) { q.n = Math.round(Math.PI * q.p.crownRadiusM ** 2 * dens * q.r.total * (q.p.kind === 'tree' ? 1 : 1.4) * (0.13 / Math.max(0.05, q.hab.leaf)) ** 0.5); total += q.n; }
    const k = Math.min(1, CAPS[level] / Math.max(1, total)); total = 0; for (const q of plants) { q.n = Math.floor(q.n * k); total += q.n; }
    const N = Math.max(1, total), g = new THREE.PlaneGeometry(1, 1), mesh = new THREE.InstancedMesh(g, litterMaterial(), N);
    const lay = app.scenery_layout, hb = lay && lay.hb, plot = lay && lay.plot, water = waterPolys(), h = L.h;
    const life = new Float32Array(N * 2), D = new Int16Array(N), R2 = new Float32Array(N), R3 = new Float32Array(N), owner = new Int16Array(N);
    let n = 0, drift = 0; const sum = [];
    plants.forEach((q, qi) => {
      const p = q.p, rnd = rng(hashStr(p.id) ^ Math.round(p.crownRadiusM * 100) ^ (Math.round(p.heightM * 100) << 10)), Rc = p.crownRadiusM, cum = q.r.cum, n0 = n, acc = { x: 0, y: 0, c: 0 };
      for (let j = 0; j < q.n && n < N; j++) {
        const u = rnd() * q.r.total; let lo = 0, hi = 364; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] >= u) hi = m; else lo = m + 1; } const day = lo;
        const w = windOf(day), az = rnd() * 6.2832, under = rnd() < 0.62, rr = under ? Rc * (0.2 + 0.8 * Math.pow(rnd(), 0.6)) : Rc * (1 + 0.38 * -Math.log(1 - rnd() * 0.97));
        const dist = w[2] * 0.5 * (p.heightM / 12 + 0.2) * (0.5 + rnd());
        let x = p.x + Math.cos(az) * rr + w[0] * dist + (rnd() - 0.5) * 0.3, y = p.y + Math.sin(az) * rr + w[1] * dist + (rnd() - 0.5) * 0.3;
        if (hb && x > hb.min.x - 0.1 && x < hb.max.x + 0.1 && y > hb.min.y - 0.1 && y < hb.max.y + 0.1) {   // against the house: the leaves stop at the wall
          const dx0 = x - hb.min.x, dx1 = hb.max.x - x, dy0 = y - hb.min.y, dy1 = hb.max.y - y, m = Math.min(dx0, dx1, dy0, dy1);
          if (m === dx0) x = hb.min.x - 0.12 - rnd() * 0.25; else if (m === dx1) x = hb.max.x + 0.12 + rnd() * 0.25; else if (m === dy0) y = hb.min.y - 0.12 - rnd() * 0.25; else y = hb.max.y + 0.12 + rnd() * 0.25;
        }
        if (plot && rnd() < 0.7) { const m = 0.15 + rnd() * 0.2; x = cl(x, plot.x0 + m, plot.x1 - m); y = cl(y, plot.y0 + m, plot.y1 - m); }   // against the fence
        { const h0 = h(x, y), gx = (h(x + 0.4, y) - h0) / 0.4, gy = (h(x, y + 0.4) - h0) / 0.4; x -= gx * 3; y -= gy * 3; }   // a little downhill
        let wet = false; for (const poly of water) if (pip(x, y, poly)) { wet = true; break; }
        const sz = q.hab.leaf * 1.7 * (0.75 + 0.5 * rnd()), yaw = rnd() * 6.2832, tilt = (rnd() - 0.5) * 0.4, tilt2 = (rnd() - 0.5) * 0.4, z = h(x, y) + 0.008;
        E.set(tilt, tilt2, yaw, 'ZYX'); Qn.setFromEuler(E); P.set(x, y, wet ? -50 : z); Sc.set(sz, sz * (0.55 + 0.2 * rnd()), 1); M.compose(P, Qn, Sc); mesh.setMatrixAt(n, M);
        const base = q.r.cols[day]; col.copy(base).multiplyScalar(0.8 + 0.4 * rnd()).lerp(BROWN, rnd() * 0.22); mesh.setColorAt(n, col);
        D[n] = wet ? -1 : day; R2[n] = rnd(); R3[n] = rnd(); owner[n] = qi; acc.x += x; acc.y += y; acc.c++; drift += Math.hypot(w[0] * dist, w[1] * dist); n++;
      }
      sum.push({ id: p.id, species: p.species, n0, n1: n, capacity: n - n0, x: p.x, y: p.y, r: Rc });
    });
    mesh.count = n; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    g.setAttribute('aLife', new THREE.InstancedBufferAttribute(life, 2));
    mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = true; mesh.name = 'treeLitter'; mesh.raycast = () => {}; root.add(mesh);
    st.litter = mesh; st.slots = { n, D, R2, R3, owner, plants: sum, plantRecs: plants }; st.lastMs.litter = +(performance.now() - t0).toFixed(1); st.meanDrift = n ? drift / n : 0;
    st.dateKey = ''; refreshLitter();
  }
  // the date's part: which slots lie on the ground now, how decayed, how many under the snow
  function refreshLitter() {
    const sl = st.slots, mesh = st.litter; if (!sl || !mesh) return;
    if (!st.litterKey.startsWith(series().key + '|')) { buildLitter(); return; }
    const idx = dateIdx(), W = app.weather, date = iso(idx), key = S.key + '|' + date + '|' + (W && W.scenario ? JSON.stringify(W.scenario()) : '') + '|' + st.litterKey; if (key === st.dateKey) return; st.dateKey = key;
    let sNow = 0, wet = 0; const sd = new Map();
    if (S.real && W && W.ground) { try { const g = W.ground(date, 12); sNow = g.snowCm || 0; wet = g.wet || 0; } catch { /* none */ } }
    const snowAt = e => { if (sd.has(e)) return sd.get(e); let v = 0; try { v = W.ground(iso(((e % 365) + 365) % 365), 12).snowCm || 0; } catch { /* none */ } sd.set(e, v); return v; };
    const life = mesh.geometry.attributes.aLife.array, P = S.decay; let alive = 0; const per = sl.plants.map(() => 0), covered = sl.plants.map(() => 0);
    for (let k = 0; k < sl.n; k++) {
      let a = 0, ag = 0; const d = sl.D[k];
      if (d >= 0) {
        const eff = d <= idx ? d : d - 365, age = idx - eff;
        if (age >= 0 && age <= 330) {
          const rem = Math.exp(-(P[idx + 366] - P[eff + 366])), thr = (rem - 0.03) / 0.97; ag = 1 - rem;
          if (sl.R2[k] < thr) { a = 1; if (sNow > 0.3) { const sd0 = age <= 30 ? snowAt(eff) : 0; if (sl.R3[k] < sm(0.3, 5, sNow - sd0)) { a = 0; covered[sl.owner[k]]++; } } }
        }
      }
      life[2 * k] = a; life[2 * k + 1] = ag; if (a) { alive++; per[sl.owner[k]]++; }
    }
    mesh.geometry.attributes.aLife.needsUpdate = true; mesh.material.userData.uWet.value = wet; st.wet = wet; st.sNow = sNow; st.alive = alive;
    st.perTree = sl.plants.map((q, i) => { const r = sl.plantRecs[i].r, c = (idx > 172 ? r.cum[idx] : r.total) / Math.max(1e-6, r.total); return { id: q.id, species: q.species, litterFraction: q.capacity ? per[i] / q.capacity : 0, lost: +c.toFixed(3), instances: per[i], coveredBySnow: covered[i] }; });
    mesh.visible = effective().litter && alive > 0; app.requestRender();
    refreshAir();
  }

  // ---------------------------------------------------------------- the leaves in the air
  function refreshAir() {
    const lv = lvl(), cap = lv === 'high' ? 300 : lv === 'medium' ? 140 : 0, sc = app.scenery && app.scenery.get ? app.scenery.get() : null, idx = dateIdx();
    const want = effective().litter && cap > 0 && sc && sc.on && sc.animating && S && st.slots && windOf(idx)[2] >= 1.5;
    const list = []; let tot = 0;
    if (want) for (const q of st.slots.plantRecs) {
      const c = q.r.cum, loss = c[idx] - c[Math.max(0, idx - 1)], fell = c[idx] > 0.02 && c[idx] < q.r.total - 0.01; if (!fell) continue;
      const n = Math.round(Math.min(1, 0.25 + 14 * loss) * Math.PI * q.p.crownRadiusM ** 2 * 0.7); if (n > 0) { list.push({ q, n }); tot += n; }
    }
    if (!tot) { if (st.air) st.air.visible = false; st.airN = 0; app.requestRender(); return; }
    const k = Math.min(1, cap / tot), w = windOf(idx); let m = 0; const O = new Float32Array(cap * 4), A = new Float32Array(cap * 4), C = new Float32Array(cap * 3);
    for (const { q, n } of list) {
      const p = q.p, rnd = rng(hashStr(p.id) ^ idx), c = q.r.cols[idx], zt = p.z + p.heightM * 0.8, zb = p.z + p.crownBaseM;
      for (let j = 0, nn = Math.round(n * k); j < nn && m < cap; j++, m++) {
        const az = rnd() * 6.2832, rr = p.crownRadiusM * Math.sqrt(rnd()) * 0.9, x = p.x + Math.cos(az) * rr, y = p.y + Math.sin(az) * rr, zg = L.h(x, y) + 0.05;
        O.set([x, y, lerp(zb, zt, rnd()), zg], m * 4); A.set([rnd(), q.hab.leaf * 1.3, w[0] * w[2] * 1.1, w[1] * w[2] * 1.1], m * 4); C.set([c.r * (0.8 + 0.4 * rnd()), c.g * (0.8 + 0.4 * rnd()), c.b * (0.8 + 0.4 * rnd())], m * 3);
      }
    }
    if (!st.air) {
      const base = new THREE.PlaneGeometry(1, 1), g = new THREE.InstancedBufferGeometry(); g.index = base.index; g.setAttribute('position', base.attributes.position); g.setAttribute('uv', base.attributes.uv);
      g.setAttribute('aO', new THREE.InstancedBufferAttribute(O, 4)); g.setAttribute('aP', new THREE.InstancedBufferAttribute(A, 4)); g.setAttribute('aCol', new THREE.InstancedBufferAttribute(C, 3));
      st.air = new THREE.Mesh(g, airMaterial()); st.air.frustumCulled = false; st.air.name = 'treeAirLeaves'; st.air.raycast = () => {}; root.add(st.air);
    } else { const g = st.air.geometry; g.attributes.aO.array.set(O); g.attributes.aP.array.set(A); g.attributes.aCol.array.set(C); for (const a of ['aO', 'aP', 'aCol']) g.attributes[a].needsUpdate = true; }
    st.air.geometry.instanceCount = m; st.air.visible = m > 0; st.airN = m; app.requestRender();
  }

  // ---------------------------------------------------------------- the switches and the API
  const refreshAll = () => { buildBranches(); buildLitter(); };
  function set(o = {}) {
    let ch = false;
    for (const k of ['branches', 'litter']) if (k in o) { const v = o[k] === null || o[k] === 'auto' ? null : !!o[k]; if (v !== choice[k]) { choice[k] = v; ch = true; } }
    if (ch) { refreshAll(); app.emit('treedetail', get()); }
    return get();
  }
  const get = () => ({ ...effective(), auto: { branches: choice.branches === null, litter: choice.litter === null }, quality: lvl() });
  function info() {
    const e = effective(), vis = m => !!(m && m.visible && m.parent);
    const lim = vis(st.limbs), tw = vis(st.twigs), li = vis(st.litter), ai = vis(st.air), alive = li ? st.alive || 0 : 0;
    return { drawCalls: +lim + +tw + +li + +ai, triangles: (lim ? st.tri.limbs : 0) + (tw ? st.tri.twigs : 0) + alive * 2 + (ai ? st.airN * 2 : 0), branches: e.branches, litter: e.litter, plants: e.branches ? st.ranges.size : 0, limbTriangles: lim ? st.tri.limbs : 0, twigTriangles: tw ? st.tri.twigs : 0,
      litterInstances: alive, litterSlots: st.slots ? st.slots.n : 0, airLeaves: ai ? st.airN : 0, snowCm: st.sNow, wet: st.wet, meanDriftM: +(st.meanDrift || 0).toFixed(2), buildMs: { ...st.lastMs }, perTree: st.perTree.map(q => ({ ...q })) };
  }
  // the vertices of a plant's skeleton in world metres [[x, y, z, kind]] (kind 0 limbs, 1 twigs) and its crown ellipsoid, for the checks
  function vertices(id) {
    const r = st.ranges.get(id); if (!r || !st.limbs) return null; const out = [], pa = st.limbs.geometry.attributes.position, ta = st.twigs && st.twigs.geometry.attributes.position;
    for (let i = r.limbs[0]; i < r.limbs[1]; i++) out.push([pa.getX(i), pa.getY(i), pa.getZ(i), 0]);
    if (ta) for (let i = r.twigs[0]; i < r.twigs[1]; i++) out.push([ta.getX(i), ta.getY(i), ta.getZ(i), 1]);
    return out;
  }
  function crown(id) { const r = st.ranges.get(id); if (!r) return null; const c = r.rec; return { id, species: c.species, shrub: c.shrub, x: c.x, y: c.y, z0: c.z, cx: c.x, cy: c.y, cz: c.z + (c.cb + c.H) / 2, rxy: c.R, rz: Math.max(0.25, (c.H - c.cb) / 2), base: c.z + c.cb, top: c.z + c.H }; }
  function litter(id) {   // the lying leaves of a plant (or all): [x, y, z, r, g, b] of the ones on the ground now
    const mesh = st.litter, sl = st.slots; if (!mesh || !sl) return []; const out = [], life = mesh.geometry.attributes.aLife.array; let lo = 0, hi = sl.n;
    if (id) { const q = sl.plants.find(z => z.id === id); if (!q) return []; lo = q.n0; hi = q.n1; }
    for (let k = lo; k < hi; k++) if (life[2 * k] > 0.5) { mesh.getMatrixAt(k, M); M.decompose(P, Qn, Sc); mesh.getColorAt(k, col); out.push([P.x, P.y, P.z, col.r, col.g, col.b, life[2 * k + 1]]); }
    return out;
  }
  app.treeDetail = { set, get, info, vertices, crown, litter };
  app.registerReset && app.registerReset('view', () => { const ch = choice.branches !== null || choice.litter !== null; if (ch) { choice.branches = choice.litter = null; refreshAll(); app.emit('treedetail', get()); } return ch ? 'treedetail' : false; }, 'treedetail', () => effective());

  // ---------------------------------------------------------------- when it is recomputed (never per frame)
  app.on('land', e => { if (!e) return; if (e.what === 'years' || e.what === 'ready') later(buildBranches); if (e.what === 'years' || e.what === 'ready' || e.what === 'phenology') { later(buildLitter); if (app.shadowDirty) app.shadowDirty(); } });
  app.on('weather', () => later(buildLitter));
  app.on('time', () => later(refreshLitter));
  app.on('quality', () => { refreshAll(); app.emit('treedetail', get()); });
  app.on('scenery', () => later(refreshAir));
  refreshAll();
  return app.treeDetail;
}
