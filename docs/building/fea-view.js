// The result view of the structural analysis: the deformed model, contours on the members and the slabs, force diagrams, the support reactions and the undeformed model ghosted.
// SIMULATED: a linear small-strain model for illustration, not a structural design check. The numbers are those of the last run of app.fea (fea-run.js).
//
//   app.feaView (after initFeaView(); the structure pane does `import('./fea-view.js').then(m => m.initFeaView())`)
//     show(opts) -> legend | false      opts: {setId, quantity, scale | 'auto', ghost, diagram: null|'N'|'V'|'M', diagramScale, reactions, members, plates, quality: 'low'|'normal'|'high', xray, range: [lo, hi] in display units}
//     update(opts)                      merge opts and redraw only what changed (the scale slider only rewrites positions)
//     hide()                            takes everything out of the scene and frees the GPU memory; nothing of the layer exists while it is off (no geometry, no ray test)
//     dispose()                         hide() and let go of the events
//     legend(), renderLegend(el)        {title, unit, min, max, stops: [[t, '#rrggbb']], note, diverging}; a small DOM bar, mounted by itself in #feaLegend when that element exists
//     probe(hit), entityAt(point3, tol), select(id | null), selected(), stats(), state(), autoScale(), quantities()
//   events on app: 'feapick' {kind: 'member' | 'plate', id, setId, point, values}, 'feaview' {type: 'show' | 'update' | 'hide'}
//
// Quantities (the colour of the contours; one legend). Members: disp |u|, w (vertical), N (signed), V and M (the largest of the two planes, per frame element), sigma, utilisation.
// Slabs: disp, w, mx, my, mxy (signed, per metre), vm (von Mises of the worse face; `sigma` is the same quantity), utilisation. A type a quantity does not exist for is drawn neutral grey.
// Maps: non negative quantities use a cividis-like sequential map (perceptually uniform, safe for colour blindness); signed ones a blue-white-orange diverging map symmetric about 0.
// Draw calls while on: members 1, slabs 1, ghost 1, diagram 1, reactions 1, selection 1 (at most 6). While off: none, and nothing is registered for picking.
// Picking: the layer does not register pickables (that would fly the camera to its box at every click). It listens to the canvas itself: a click whose ray hits a member or slab
// nearer than the first visible element of the house emits 'feapick'; every other click goes on to the house as before. Section cuts apply to the layer (shared planes).
import * as THREE from 'three';
import { app } from './app.js';
import { t, lang, fmtNum } from './i18n.js';
import { frameDeformed, frameStationsOf, shellNodalAverage } from './fea/fem.js';
import { frameAxes } from './fea/frame3d.js';
import { castVisible } from './batch.js';

// ---------- the colour maps ----------
export const SEQ = ['#00204d', '#00336f', '#39486b', '#575c6e', '#707173', '#8a8779', '#a69d75', '#c4b56a', '#ffea46'];   // cividis-like
export const DIV = ['#08519c', '#3182bd', '#9ecae1', '#f7f7f7', '#fdd49e', '#f5922f', '#a63603'];                          // blue, white, orange
const NEUTRAL = '#9aa0a6';
const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
function makeLut(stops) {   // 256 entries of linear RGB (interpolated in sRGB, as the legend shows them)
  const rgb = stops.map(hexRgb), n = stops.length, out = new Float32Array(768), c = new THREE.Color();
  for (let i = 0; i < 256; i++) {
    const x = i / 255 * (n - 1), j = Math.min(n - 2, Math.floor(x)), f = x - j;
    c.setRGB(rgb[j][0] + (rgb[j + 1][0] - rgb[j][0]) * f, rgb[j][1] + (rgb[j + 1][1] - rgb[j][1]) * f, rgb[j][2] + (rgb[j + 1][2] - rgb[j][2]) * f, THREE.SRGBColorSpace);
    out[3 * i] = c.r; out[3 * i + 1] = c.g; out[3 * i + 2] = c.b;
  }
  return out;
}
let LUT_SEQ = null, LUT_DIV = null, GREY = null;
function luts() {
  if (!LUT_SEQ) { LUT_SEQ = makeLut(SEQ); LUT_DIV = makeLut(DIV); const c = new THREE.Color().setRGB(...hexRgb(NEUTRAL), THREE.SRGBColorSpace); GREY = [c.r, c.g, c.b]; }
}
const stopsOf = list => list.map((h, i) => [i / (list.length - 1), h]);

// ---------- the quantities ----------
// unit: shown on the legend; f: SI value times f = display value; div: signed (diverging); on: which entities have it (m members, p slabs)
const QS = {
  disp: { unit: 'mm', f: 1e3, div: false, on: 'mp', title: () => t('Displacement |u|') },
  w: { unit: 'mm', f: 1e3, div: true, on: 'mp', title: () => t('Vertical displacement w (up positive)') },
  N: { unit: 'kN', f: 1e-3, div: true, on: 'm', title: () => t('Axial force N (tension positive)') },
  V: { unit: 'kN', f: 1e-3, div: false, on: 'm', title: () => t('Shear force V (largest of the two planes)') },
  M: { unit: 'kN m', f: 1e-3, div: false, on: 'm', title: () => t('Bending moment M (largest of the two planes)') },
  sigma: { unit: 'MPa', f: 1e-6, div: false, on: 'mp', title: () => t('Stress: members normal stress, slabs von Mises (worse face)') },
  vm: { unit: 'MPa', f: 1e-6, div: false, on: 'p', title: () => t('Stress: members normal stress, slabs von Mises (worse face)') },
  utilisation: { unit: '-', f: 1, div: false, on: 'mp', title: () => t('Utilisation: stress / characteristic strength (not a code check)') },
  mx: { unit: 'kN m/m', f: 1e-3, div: true, on: 'p', title: () => t('Slab moment mx per metre') },
  my: { unit: 'kN m/m', f: 1e-3, div: true, on: 'p', title: () => t('Slab moment my per metre') },
  mxy: { unit: 'kN m/m', f: 1e-3, div: true, on: 'p', title: () => t('Slab twisting moment mxy per metre') },
};
const DIAG = { N: { unit: 'kN', f: 1e-3 }, V: { unit: 'kN', f: 1e-3 }, M: { unit: 'kN m', f: 1e-3 } };
const QUALITY = { low: { k: 3, kd: 4 }, normal: { k: 4, kd: 6 }, high: { k: 6, kd: 9 } };   // points per frame element for the shape; stations per element for a diagram
const SY = [1, -1, -1, 1], SZ = [1, 1, -1, -1];
const LDIR = (() => { const v = [0.35, -0.3, 0.9], l = Math.hypot(...v); return v.map(x => x / l); })();
const DEFAULTS = { setId: null, quantity: 'disp', scale: 'auto', ghost: true, diagram: null, diagramScale: 1, reactions: false, members: true, plates: true, quality: null, xray: false, range: null };
const pct = (arr, q) => { const a = Float32Array.from(arr).sort(); return a.length ? a[Math.min(a.length - 1, Math.floor(q * (a.length - 1)))] : 0; };
const deepVisible = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
const noRay = () => {};

export function initFeaView() {
  if (app.feaView) return app.feaView;
  luts();
  const S = {
    shown: false, opts: { ...DEFAULTS }, run: null, set: null, baseKey: null, group: null, meshes: {}, keys: {}, mc: null, pc: null, plateVals: new Map(), diagCache: new Map(), vals: null, legend: null,
    sel: null, unsubs: [], xrayWas: null, buildMs: 0, reactionInfo: null, pointer: null, scaleNow: 0,
  };

  // ---------- helpers ----------
  const hasRun = () => { const r = app.fea && app.fea.current && app.fea.current(); return r && r.results && r.built ? r : null; };
  const qual = () => S.opts.quality || (app.isPhone && app.isPhone() ? 'low' : 'normal');
  const scaleOf = () => (S.opts.scale === 'auto' || S.opts.scale == null ? autoScale() : +S.opts.scale);
  function autoScale() {
    const r = S.run || hasRun(); if (!r) return 1;
    const set = S.set || r.results.cases[0], md = set && set.maxDisp ? set.maxDisp.value : 0;
    if (!(md > 0)) return 1;
    const raw = Math.min(1000, Math.max(1, 0.4 / md)), p = Math.pow(10, Math.floor(Math.log10(raw)));
    return Math.max(1, Math.round(raw / p) * p);
  }
  function mat(extra) {
    const m = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, toneMapped: false, fog: false, ...extra });
    m.clippingPlanes = app.clipPlanes || null; return m;
  }
  function lineMat(o) { const m = new THREE.LineBasicMaterial({ toneMapped: false, fog: false, ...o }); m.clippingPlanes = app.clipPlanes || null; return m; }
  function kill(name) {
    const m = S.meshes[name]; if (!m) return;
    if (S.group) S.group.remove(m); m.geometry.dispose(); m.material.dispose(); delete S.meshes[name]; delete S.keys[name];
  }
  function put(name, mesh, key) {
    kill(name); mesh.name = 'fea-' + name; mesh.frustumCulled = false; mesh.renderOrder = 6; mesh.castShadow = false; mesh.receiveShadow = false;
    if (name !== 'members' && name !== 'plates') mesh.raycast = noRay;
    S.meshes[name] = mesh; S.keys[name] = key; S.group.add(mesh); return mesh;
  }
  const attr = (arr, n) => new THREE.BufferAttribute(arr, n);

  // ---------- members: the cache (centrelines at scale 1, axes, sections) ----------
  function memberCache() {
    if (S.mc) return S.mc;
    const { model, map } = S.run.built, nF = model.frames.length, k = QUALITY[qual()].k, nodes = model.nodes;
    const mc = { nF, k, base: new Float32Array(nF * k * 3), delta: new Float32Array(nF * k * 3), ey: new Float32Array(nF * 3), ez: new Float32Array(nF * 3), b: new Float32Array(nF), h: new Float32Array(nF), fk: new Float32Array(nF), member: new Array(nF).fill(null), len: new Float32Array(nF) };
    const memberById = new Map((S.run.desc.members || []).map(m => [m.id, m]));
    for (const id of Object.keys(map.members)) {
      const m = memberById.get(id), mt = m && S.run.desc.materials ? S.run.desc.materials[m.material] : null, fk = mt && mt.strength ? mt.strength.value : NaN;
      for (const f of map.members[id].frames) { mc.member[f] = id; mc.fk[f] = fk > 0 ? fk : NaN; }
    }
    for (let f = 0; f < nF; f++) {
      const fr = model.frames[f], a = fr.n1, bN = fr.n2, p1 = [nodes[3 * a], nodes[3 * a + 1], nodes[3 * a + 2]], p2 = [nodes[3 * bN], nodes[3 * bN + 1], nodes[3 * bN + 2]];
      let ax; try { ax = frameAxes(p1, p2, fr.zAxis); } catch { ax = { ey: [0, 1, 0], ez: [0, 0, 1], L: 1 }; }
      mc.len[f] = ax.L; for (let c = 0; c < 3; c++) { mc.ey[3 * f + c] = ax.ey[c]; mc.ez[3 * f + c] = ax.ez[c]; }
      mc.b[f] = fr.b > 0 ? fr.b : (fr.h > 0 ? fr.h : 0.06); mc.h[f] = fr.h > 0 ? fr.h : mc.b[f];
      const d = frameDeformed(model, S.set, f, k, 1);
      for (let i = 0; i < k; i++) { const s = k > 1 ? i / (k - 1) : 0; for (let c = 0; c < 3; c++) { const bs = p1[c] + s * (p2[c] - p1[c]); mc.base[3 * (f * k + i) + c] = bs; mc.delta[3 * (f * k + i) + c] = d[3 * i + c] - bs; } }
    }
    return (S.mc = mc);
  }
  const ringPoint = (mc, f, i, scale, out) => { const o = 3 * (f * mc.k + i); out[0] = mc.base[o] + scale * mc.delta[o]; out[1] = mc.base[o + 1] + scale * mc.delta[o + 1]; out[2] = mc.base[o + 2] + scale * mc.delta[o + 2]; return out; };

  function writeMemberPositions(scale) {
    const mc = memberCache(), m = S.meshes.members; if (!m) return;
    const pos = m.geometry.attributes.position.array, k = mc.k, P = [0, 0, 0]; let o = 0;
    const ring = new Float32Array(k * 12);
    for (let f = 0; f < mc.nF; f++) {
      const ey = [mc.ey[3 * f], mc.ey[3 * f + 1], mc.ey[3 * f + 2]], ez = [mc.ez[3 * f], mc.ez[3 * f + 1], mc.ez[3 * f + 2]], hb = mc.b[f] / 2, hh = mc.h[f] / 2;
      for (let i = 0; i < k; i++) { ringPoint(mc, f, i, scale, P); for (let j = 0; j < 4; j++) for (let c = 0; c < 3; c++) ring[12 * i + 3 * j + c] = P[c] + ey[c] * SY[j] * hb + ez[c] * SZ[j] * hh; }
      for (let s = 0; s < k - 1; s++) for (let j = 0; j < 4; j++) {
        const j2 = (j + 1) & 3, A = 12 * s + 3 * j, A2 = 12 * s + 3 * j2, B = 12 * (s + 1) + 3 * j, B2 = 12 * (s + 1) + 3 * j2;
        for (const q of [A, A2, B2, A, B2, B]) { pos[o++] = ring[q]; pos[o++] = ring[q + 1]; pos[o++] = ring[q + 2]; }
      }
    }
    m.geometry.attributes.position.needsUpdate = true; m.geometry.computeBoundingSphere();
  }
  function writeMemberColours(vals, spec) {
    const mc = memberCache(), m = S.meshes.members; if (!m) return;
    const col = m.geometry.attributes.color.array, k = mc.k, lut = spec.div ? LUT_DIV : LUT_SEQ; let o = 0;
    const rc = new Float32Array(k * 3);
    for (let f = 0; f < mc.nF; f++) {
      for (let i = 0; i < k; i++) { const v = vals ? vals[f * k + i] : NaN, c = lutIndex(v, spec); if (c < 0) { rc[3 * i] = GREY[0]; rc[3 * i + 1] = GREY[1]; rc[3 * i + 2] = GREY[2]; } else { rc[3 * i] = lut[3 * c]; rc[3 * i + 1] = lut[3 * c + 1]; rc[3 * i + 2] = lut[3 * c + 2]; } }
      const ey = [mc.ey[3 * f], mc.ey[3 * f + 1], mc.ey[3 * f + 2]], ez = [mc.ez[3 * f], mc.ez[3 * f + 1], mc.ez[3 * f + 2]];
      const shade = [0, 1, 2, 3].map(j => { const n = j === 0 ? ez : j === 1 ? ey.map(x => -x) : j === 2 ? ez.map(x => -x) : ey; return 0.62 + 0.38 * (0.5 + 0.5 * (n[0] * LDIR[0] + n[1] * LDIR[1] + n[2] * LDIR[2])); });
      for (let s = 0; s < k - 1; s++) for (let j = 0; j < 4; j++) for (const r of [s, s, s + 1, s, s + 1, s + 1]) { col[o++] = rc[3 * r] * shade[j]; col[o++] = rc[3 * r + 1] * shade[j]; col[o++] = rc[3 * r + 2] * shade[j]; }
    }
    m.geometry.attributes.color.needsUpdate = true;
  }
  function buildMembers() {
    const mc = memberCache(), nv = mc.nF * (mc.k - 1) * 24, g = new THREE.BufferGeometry();
    g.setAttribute('position', attr(new Float32Array(nv * 3), 3)); g.setAttribute('color', attr(new Float32Array(nv * 3), 3));
    put('members', new THREE.Mesh(g, mat()), S.baseKey);
  }

  // ---------- slabs: the cache (one vertex per node, triangles per shell) ----------
  function plateCache() {
    if (S.pc) return S.pc;
    const { model } = S.run.built, nn = model.nodes.length / 3, vOf = new Int32Array(nn).fill(-1), nodeOf = [], idx = [], shellPlate = [], vPlate = [];
    const plateById = new Map((S.run.desc.plates || []).map(p => [p.id, p]));
    model.shells.forEach((sh, e) => {
      const id = typeof sh.tag === 'string' && sh.tag.startsWith('plate:') ? sh.tag.slice(6) : String(sh.tag); shellPlate.push(id);
      const v = sh.n.map(n => { if (vOf[n] < 0) { vOf[n] = nodeOf.length; nodeOf.push(n); vPlate.push(id); } return vOf[n]; });
      idx.push(v[0], v[1], v[2], v[0], v[2], v[3]);
    });
    const fkOf = id => { const p = plateById.get(id), mt = p && S.run.desc.materials ? S.run.desc.materials[p.material] : null, fk = mt && mt.strength ? mt.strength.value : NaN; return fk > 0 ? fk : NaN; };
    return (S.pc = { nodeOf: Int32Array.from(nodeOf), idx: Uint32Array.from(idx), shellPlate, vPlate, vFk: Float32Array.from(vPlate.map(fkOf)), vOf, n: nodeOf.length });
  }
  function writePlatePositions(scale) {
    const pc = plateCache(), m = S.meshes.plates; if (!m) return;
    const pos = m.geometry.attributes.position.array, nodes = S.run.built.model.nodes, u = S.set.u;
    for (let v = 0; v < pc.n; v++) { const n = pc.nodeOf[v]; for (let c = 0; c < 3; c++) pos[3 * v + c] = nodes[3 * n + c] + scale * u[6 * n + c]; }
    m.geometry.attributes.position.needsUpdate = true; m.geometry.computeBoundingSphere();
  }
  function writePlateColours(vals, spec) {
    const pc = plateCache(), m = S.meshes.plates; if (!m) return;
    const col = m.geometry.attributes.color.array, lut = spec.div ? LUT_DIV : LUT_SEQ;
    for (let v = 0; v < pc.n; v++) { const c = vals ? lutIndex(vals[v], spec) : -1; if (c < 0) { col[3 * v] = GREY[0]; col[3 * v + 1] = GREY[1]; col[3 * v + 2] = GREY[2]; } else { col[3 * v] = lut[3 * c]; col[3 * v + 1] = lut[3 * c + 1]; col[3 * v + 2] = lut[3 * c + 2]; } }
    m.geometry.attributes.color.needsUpdate = true;
  }
  function buildPlates() {
    const pc = plateCache(), g = new THREE.BufferGeometry();
    g.setAttribute('position', attr(new Float32Array(pc.n * 3), 3)); g.setAttribute('color', attr(new Float32Array(pc.n * 3), 3)); g.setIndex(new THREE.BufferAttribute(pc.idx, 1));
    put('plates', new THREE.Mesh(g, mat({ polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 })), S.baseKey);
  }

  // ---------- the values of a quantity ----------
  function lutIndex(v, spec) {
    if (!(v === v) || !isFinite(v)) return -1;
    const x = spec.div ? 0.5 + 0.5 * v / (spec.hi || 1) : (v - spec.lo) / ((spec.hi - spec.lo) || 1);
    return Math.max(0, Math.min(255, Math.round(x * 255)));
  }
  function memberValues(q) {
    const mc = memberCache(), k = mc.k, out = new Float32Array(mc.nF * k).fill(NaN), ext = S.set.frames.ext, sg = S.set.frames.sigma;
    for (let f = 0; f < mc.nF; f++) {
      let v = NaN;
      if (q === 'N') { const lo = ext[24 * f], hi = ext[24 * f + 2]; v = Math.abs(lo) >= Math.abs(hi) ? lo : hi; }
      else if (q === 'V') v = Math.max(Math.abs(ext[24 * f + 4]), Math.abs(ext[24 * f + 6]), Math.abs(ext[24 * f + 8]), Math.abs(ext[24 * f + 10]));
      else if (q === 'M') v = Math.max(Math.abs(ext[24 * f + 16]), Math.abs(ext[24 * f + 18]), Math.abs(ext[24 * f + 20]), Math.abs(ext[24 * f + 22]));
      else if (q === 'sigma') v = sg[f];
      else if (q === 'utilisation') v = sg[f] / mc.fk[f];
      else if (q === 'disp' || q === 'w') { for (let i = 0; i < k; i++) { const o = 3 * (f * k + i); out[f * k + i] = q === 'w' ? mc.delta[o + 2] : Math.hypot(mc.delta[o], mc.delta[o + 1], mc.delta[o + 2]); } continue; }
      else continue;
      if (Number.isFinite(v)) for (let i = 0; i < k; i++) out[f * k + i] = v;
    }
    return out;
  }
  function plateNodeField(field) {
    const key = S.baseKey + '|' + field; if (S.plateVals.has(key)) return S.plateVals.get(key);
    const r = shellNodalAverage(S.run.built.model, S.set, field); S.plateVals.set(key, r); return r;
  }
  function plateValues(q) {
    const pc = plateCache(), out = new Float32Array(pc.n).fill(NaN), u = S.set.u;
    let nf = null;
    if (q === 'mx' || q === 'my' || q === 'mxy') nf = plateNodeField(q);
    else if (q === 'sigma' || q === 'vm' || q === 'utilisation') { const a = plateNodeField('vmTop'), b = plateNodeField('vmBot'); nf = new Float64Array(a.length); for (let i = 0; i < a.length; i++) nf[i] = Math.max(a[i], b[i]); }
    for (let v = 0; v < pc.n; v++) {
      const n = pc.nodeOf[v];
      out[v] = q === 'disp' ? Math.hypot(u[6 * n], u[6 * n + 1], u[6 * n + 2]) : q === 'w' ? u[6 * n + 2] : q === 'utilisation' ? nf[n] / pc.vFk[v] : nf ? nf[n] : NaN;
    }
    return out;
  }
  // the range, the vertex colours and the legend of the current quantity
  function paint() {
    const q = S.opts.quantity, Q = QS[q]; if (!Q) throw new Error('Unknown quantity "' + q + '". Quantities: ' + Object.keys(QS).join(', ') + '.');
    const wantM = !!S.meshes.members && Q.on.includes('m'), wantP = !!S.meshes.plates && Q.on.includes('p');
    const mv = wantM ? memberValues(q) : null, pv = wantP ? plateValues(q) : null;
    let hi = 0, clipped = null;
    const absMax = a => { let m = 0; for (let i = 0; i < a.length; i++) { const x = Math.abs(a[i]); if (x > m && isFinite(x)) m = x; } return m; };
    for (const arr of [mv, pv]) {   // a few spikes (a support, a re-entrant corner) would swallow the scale: stress-like quantities are clipped at the 99.5th percentile and the note says so
      if (!arr) continue; const mx = absMax(arr), p = arr.length ? pct(Float32Array.from(arr, x => (isFinite(x) ? Math.abs(x) : 0)), 0.995) : 0, useP = q !== 'disp' && q !== 'w' && p > 0 && mx > 1.5 * p;
      if (useP) clipped = Math.max(clipped || 0, mx); hi = Math.max(hi, useP ? p : mx);
    }
    if (S.opts.range && S.opts.range.length === 2) { hi = Math.max(Math.abs(S.opts.range[0]), Math.abs(S.opts.range[1])) / Q.f; if (!Q.div) { /* sequential: [lo, hi] */ } }
    if (!(hi > 0)) hi = q === 'utilisation' ? 1 : 1e-9;
    const lo = Q.div ? -hi : (S.opts.range && S.opts.range.length === 2 ? S.opts.range[0] / Q.f : 0), spec = { div: Q.div, lo, hi };
    if (!Q.div && S.opts.range && S.opts.range.length === 2) spec.hi = S.opts.range[1] / Q.f;
    writeMemberColours(mv, spec); writePlateColours(pv, spec);
    S.vals = { spec, q };
    const sc = scaleOf(), notes = [];
    notes.push(t('Simulated: a linear small-strain model for illustration, not a design check.'));
    if (S.opts.members === false && S.opts.plates === false) notes.push(t('Members and slabs are hidden.'));
    if (!Q.on.includes('m') && S.opts.members !== false) notes.push(t('Members have no {quantity}: drawn grey.', { quantity: Q.title() }));
    if (!Q.on.includes('p') && S.opts.plates !== false) notes.push(t('Slabs have no {quantity}: drawn grey.', { quantity: Q.title() }));
    if (clipped != null) notes.push(Q.unit && Q.unit !== '-' ? t('Colours are clipped at the 99.5th percentile; the largest value is {max} {unit}.', { max: fmt(clipped * Q.f), unit: Q.unit }) : t('Colours are clipped at the 99.5th percentile; the largest value is {max}.', { max: fmt(clipped * Q.f) }));
    if (sc !== 0) notes.push(t('Deformation drawn {scale} times larger than it is.', { scale: fmt(sc) }));
    if (S.opts.diagram && S.meshes.diagram && S.diag) notes.push(t('Diagram {kind}: {len} m of ordinate = {value} {unit}.', { kind: S.opts.diagram, len: '0.8', value: fmt(S.diag.maxAbs * DIAG[S.opts.diagram].f / S.opts.diagramScale), unit: DIAG[S.opts.diagram].unit }));
    if (S.opts.reactions && S.reactionInfo) notes.push(t('Largest reactions: {list}', { list: S.reactionInfo.top.map(r => fmt(r.kN) + ' kN @ (' + fix(r.x, 1) + (lang === 'en' ? ', ' : '; ') + fix(r.y, 1) + ')').join('; ') }));
    S.legend = { title: Q.title(), unit: Q.unit, min: Q.div ? -hi * Q.f : spec.lo * Q.f, max: spec.hi * Q.f, stops: stopsOf(Q.div ? DIV : SEQ), note: notes.join(' '), diverging: Q.div, quantity: q, setId: S.opts.setId, neutral: NEUTRAL };
  }
  // numbers as the page's language writes them (a decimal comma in Spanish and German); English keeps the plain digits
  const fix = (v, d) => (lang === 'en' ? v.toFixed(d) : fmtNum(+v.toFixed(d), { minimumFractionDigits: d, maximumFractionDigits: d }));
  const fmt = v => (Math.abs(v) >= 100 ? fix(v, 0) : Math.abs(v) >= 10 ? fix(v, 1) : Math.abs(v) >= 0.1 ? fix(v, 2) : v === 0 ? '0' : lang === 'en' ? v.toPrecision(2) : fmtNum(+v.toPrecision(2), { maximumSignificantDigits: 2 }));

  // ---------- the ghost: the undeformed model as lines ----------
  function buildGhost() {
    const { model, map } = S.run.built, nodes = model.nodes, pos = [];
    for (const fr of model.frames) pos.push(nodes[3 * fr.n1], nodes[3 * fr.n1 + 1], nodes[3 * fr.n1 + 2], nodes[3 * fr.n2], nodes[3 * fr.n2 + 1], nodes[3 * fr.n2 + 2]);
    const edges = new Map();
    for (const sh of model.shells) for (let c = 0; c < 4; c++) { const a = sh.n[c], b = sh.n[(c + 1) & 3], key = a < b ? a * 1e7 + b : b * 1e7 + a, e = edges.get(key); if (e) e.n++; else edges.set(key, { a, b, n: 1 }); }
    for (const e of edges.values()) if (e.n === 1) pos.push(nodes[3 * e.a], nodes[3 * e.a + 1], nodes[3 * e.a + 2], nodes[3 * e.b], nodes[3 * e.b + 1], nodes[3 * e.b + 2]);
    for (const w of Object.values(map.walls || {})) {   // the foot of each wall line
      const feet = (w.feet || []).slice().sort((p, q) => p.s - q.s);
      for (let i = 0; i + 1 < feet.length; i++) { const a = feet[i].node, b = feet[i + 1].node; pos.push(nodes[3 * a], nodes[3 * a + 1], nodes[3 * a + 2], nodes[3 * b], nodes[3 * b + 1], nodes[3 * b + 2]); }
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', attr(Float32Array.from(pos), 3));
    put('ghost', new THREE.LineSegments(g, lineMat({ color: 0x7d8794, transparent: true, opacity: 0.45, depthWrite: false })), S.baseKey);
  }

  // ---------- the force diagrams ----------
  function diagramData(kind) {
    const key = S.baseKey + '|' + qual() + '|' + kind; if (S.diagCache.has(key)) return S.diagCache.get(key);
    const mc = memberCache(), kd = QUALITY[qual()].kd, nF = mc.nF, vals = new Float32Array(nF * kd), dir = new Float32Array(nF * 3), model = S.run.built.model; let maxAbs = 0;
    for (let f = 0; f < nF; f++) {
      const st = frameStationsOf(model, S.set, f, kd).stations, ey = [mc.ey[3 * f], mc.ey[3 * f + 1], mc.ey[3 * f + 2]], ez = [mc.ez[3 * f], mc.ez[3 * f + 1], mc.ez[3 * f + 2]];
      let a, d;
      if (kind === 'N') { a = st.N; d = ez; }
      else {
        const big = arr => { let m = 0; for (let i = 0; i < kd; i++) m = Math.max(m, Math.abs(arr[i])); return m; };
        if (kind === 'V') { const useY = big(st.Vy) > big(st.Vz); a = useY ? st.Vy : st.Vz; d = useY ? ey : ez; }
        else { const useZ = big(st.Mz) > big(st.My); a = useZ ? st.Mz : st.My; d = useZ ? ey.map(x => -x) : ez; }   // drawn on the tension side: My > 0 tension at +z, Mz > 0 tension at -y
      }
      for (let i = 0; i < kd; i++) { vals[f * kd + i] = a[i]; maxAbs = Math.max(maxAbs, Math.abs(a[i])); }
      for (let c = 0; c < 3; c++) dir[3 * f + c] = d[c];
    }
    const r = { vals, dir, kd, maxAbs }; S.diagCache.set(key, r); return r;
  }
  function buildDiagram() {
    const kind = S.opts.diagram; if (!kind) { kill('diagram'); S.diag = null; return; }
    const D = diagramData(kind), mc = memberCache(), scale = scaleOf(), kd = D.kd, k = mc.k, sc = D.maxAbs > 0 ? 0.8 * S.opts.diagramScale / D.maxAbs : 0;
    const nv = mc.nF * (kd - 1) * 6, pos = new Float32Array(nv * 3), col = new Float32Array(nv * 3), P = [0, 0, 0], P2 = [0, 0, 0]; let o = 0;
    const baseAt = (f, s, out) => { const r = s * (k - 1), i0 = Math.min(k - 2, Math.floor(r)), fr = r - i0; ringPoint(mc, f, i0, scale, P); ringPoint(mc, f, i0 + 1, scale, P2); for (let c = 0; c < 3; c++) out[c] = P[c] + (P2[c] - P[c]) * fr; return out; };
    const B = [0, 0, 0], B2 = [0, 0, 0], T = [0, 0, 0], T2 = [0, 0, 0];
    const rgb = v => { const c = Math.max(0, Math.min(255, Math.round((0.5 + 0.5 * v / (D.maxAbs || 1)) * 255))); return [LUT_DIV[3 * c], LUT_DIV[3 * c + 1], LUT_DIV[3 * c + 2]]; };
    for (let f = 0; f < mc.nF; f++) {
      const d = [D.dir[3 * f], D.dir[3 * f + 1], D.dir[3 * f + 2]];
      for (let i = 0; i + 1 < kd; i++) {
        const v1 = D.vals[f * kd + i], v2 = D.vals[f * kd + i + 1];
        baseAt(f, i / (kd - 1), B); baseAt(f, (i + 1) / (kd - 1), B2);
        for (let c = 0; c < 3; c++) { T[c] = B[c] + d[c] * v1 * sc; T2[c] = B2[c] + d[c] * v2 * sc; }
        const c1 = rgb(v1), c2 = rgb(v2), quad = [[B, c1], [B2, c2], [T2, c2], [B, c1], [T2, c2], [T, c1]];
        for (const [p, cc] of quad) { pos[o] = p[0]; pos[o + 1] = p[1]; pos[o + 2] = p[2]; col[o] = cc[0]; col[o + 1] = cc[1]; col[o + 2] = cc[2]; o += 3; }
      }
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', attr(pos, 3)); g.setAttribute('color', attr(col, 3));
    put('diagram', new THREE.Mesh(g, mat({ transparent: true, opacity: 0.82, depthWrite: false, forceSinglePass: true })), [S.baseKey, kind, S.opts.diagramScale, scale].join('|'));
    S.diag = { kind, maxAbs: D.maxAbs };
  }

  // ---------- the reactions ----------
  function reactionCells() {
    const { model } = S.run.built, nodes = model.nodes, cells = new Map(), set = S.set;
    const add = (n, fx, fy, fz) => {
      if (!(Math.abs(fx) + Math.abs(fy) + Math.abs(fz) > 0)) return;
      const x = nodes[3 * n], y = nodes[3 * n + 1], z = nodes[3 * n + 2], key = Math.floor(x) + '|' + Math.floor(y) + '|' + Math.round(z * 2);
      let c = cells.get(key); if (!c) { c = { x: 0, y: 0, z: 0, n: 0, fx: 0, fy: 0, fz: 0 }; cells.set(key, c); }
      c.x += x; c.y += y; c.z += z; c.n++; c.fx += fx; c.fy += fy; c.fz += fz;
    };
    model.springs.forEach((sp, i) => { if (sp.n2 !== -1 && sp.n2 != null) return; add(sp.n1, set.springReaction[6 * i], set.springReaction[6 * i + 1], set.springReaction[6 * i + 2]); });
    const fx = model.fixed; if (fx) for (let n = 0; n < nodes.length / 3; n++) if (fx[6 * n] || fx[6 * n + 1] || fx[6 * n + 2]) add(n, set.reactionVec[6 * n], set.reactionVec[6 * n + 1], set.reactionVec[6 * n + 2]);
    const list = [...cells.values()].map(c => ({ x: c.x / c.n, y: c.y / c.n, z: c.z / c.n, fx: c.fx, fy: c.fy, fz: c.fz, F: Math.hypot(c.fx, c.fy, c.fz) })).sort((a, b) => b.F - a.F);
    return list.slice(0, 600);
  }
  function buildReactions() {
    const list = reactionCells(); if (!list.length) { kill('reactions'); S.reactionInfo = null; return; }
    const Fmax = list[0].F, pos = [], col = [], push = (p, c) => { pos.push(p[0], p[1], p[2]); col.push(c[0], c[1], c[2]); };
    const cUp = new THREE.Color().setRGB(0.9, 0.38, 0.0, THREE.SRGBColorSpace), cDown = new THREE.Color().setRGB(0.37, 0.24, 0.6, THREE.SRGBColorSpace);
    for (const r of list) {
      const len = Math.min(1.6, Math.max(0.15, 1.6 * r.F / Fmax)), d = [r.fx / r.F, r.fy / r.F, r.fz / r.F], tip = [r.x, r.y, r.z], tail = tip.map((x, c) => x - d[c] * len);
      let u = Math.abs(d[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1]; const dp = u[0] * d[0] + u[1] * d[1] + u[2] * d[2]; u = u.map((x, c) => x - dp * d[c]); const ul = Math.hypot(...u); u = u.map(x => x / ul);
      const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]], hl = Math.min(0.3, 0.4 * len), hb = tip.map((x, c) => x - d[c] * hl), w = 0.03, hw = 0.1, cc = r.fz >= 0 ? cUp : cDown, C = [cc.r, cc.g, cc.b];
      const ring = (base, rad) => [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([a, b]) => base.map((x, c) => x + rad * (a * u[c] + b * v[c])));
      const s0 = ring(tail, w), s1 = ring(hb, w), h1 = ring(hb, hw);
      for (let j = 0; j < 4; j++) { const j2 = (j + 1) & 3; for (const p of [s0[j], s0[j2], s1[j2], s0[j], s1[j2], s1[j]]) push(p, C); push(h1[j], C); push(h1[j2], C); push(tip, C); }
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    put('reactions', new THREE.Mesh(g, mat()), S.baseKey + '|r');
    S.reactionInfo = { count: list.length, Fmax, sumFz: list.reduce((s, r) => s + r.fz, 0), top: list.slice(0, 3).map(r => ({ kN: r.F / 1000, x: r.x, y: r.y })) };
  }

  // ---------- the selection ----------
  function buildSelection() {
    const sel = S.sel; if (!sel) { kill('selection'); return; }
    const scale = scaleOf(), pos = [], P = [0, 0, 0], Q = [0, 0, 0];
    if (sel.kind === 'member') {
      const mc = memberCache(), rec = S.run.built.map.members[sel.id]; if (!rec) { kill('selection'); return; }
      for (const f of rec.frames) {
        const ey = [mc.ey[3 * f], mc.ey[3 * f + 1], mc.ey[3 * f + 2]], ez = [mc.ez[3 * f], mc.ez[3 * f + 1], mc.ez[3 * f + 2]], hb = mc.b[f] / 2 + 0.01, hh = mc.h[f] / 2 + 0.01;
        for (let i = 0; i + 1 < mc.k; i++) { ringPoint(mc, f, i, scale, P); ringPoint(mc, f, i + 1, scale, Q); for (let j = 0; j < 4; j++) { const sy = SY[j] * hb, sz = SZ[j] * hh; for (const X of [P, Q]) for (let c = 0; c < 3; c++) pos.push(X[c] + ey[c] * sy + ez[c] * sz); } }
      }
    } else {
      const pc = plateCache(), { model } = S.run.built, nodes = model.nodes, u = S.set.u, edges = new Map();
      model.shells.forEach((sh, e) => { if (pc.shellPlate[e] !== sel.id) return; for (let c = 0; c < 4; c++) { const a = sh.n[c], b = sh.n[(c + 1) & 3], key = a < b ? a * 1e7 + b : b * 1e7 + a, ed = edges.get(key); if (ed) ed.n++; else edges.set(key, { a, b, n: 1 }); } });
      for (const ed of edges.values()) if (ed.n === 1) for (const n of [ed.a, ed.b]) for (let c = 0; c < 3; c++) pos.push(nodes[3 * n + c] + scale * u[6 * n + c] + (c === 2 ? 0.02 : 0));
    }
    if (!pos.length) { kill('selection'); return; }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const m = put('selection', new THREE.LineSegments(g, lineMat({ color: 0xffd54a, depthTest: false, transparent: true })), sel.kind + sel.id + '|' + scale); m.renderOrder = 30;
  }

  // ---------- what to draw ----------
  function resetBase() {
    for (const n of Object.keys(S.meshes)) kill(n);
    S.mc = null; S.pc = null; S.plateVals.clear(); S.diagCache.clear(); S.vals = null; S.diag = null; S.reactionInfo = null;
  }
  function sync() {
    const t0 = performance.now(), run = hasRun(); if (!run) return false;
    S.run = run;
    const sets = app.fea.sets(run), want = S.opts.setId && sets.some(s => String(s.id) === String(S.opts.setId)) ? S.opts.setId : (sets.find(s => s.id === 'char') || sets[0] || {}).id;
    S.opts.setId = want; S.set = run.results.cases.concat(run.results.combos).find(s => String(s.id) === String(want));
    if (!S.set) return false;
    const key = run.n + '|' + want + '|' + qual();
    if (key !== S.baseKey) { resetBase(); S.baseKey = key; if (S.sel && !entityExists(S.sel)) S.sel = null; }
    const scale = scaleOf(); S.scaleNow = scale;
    if (S.opts.members !== false) { if (!S.meshes.members) buildMembers(); writeMemberPositions(scale); } else kill('members');
    if (S.opts.plates !== false) { if (!S.meshes.plates) buildPlates(); writePlatePositions(scale); } else kill('plates');
    if (S.opts.ghost) { if (S.keys.ghost !== S.baseKey) buildGhost(); } else kill('ghost');
    if (S.opts.diagram) { if (S.keys.diagram !== [S.baseKey, S.opts.diagram, S.opts.diagramScale, scale].join('|')) buildDiagram(); } else { kill('diagram'); S.diag = null; }
    if (S.opts.reactions) { if (S.keys.reactions !== S.baseKey + '|r') buildReactions(); } else { kill('reactions'); S.reactionInfo = null; }
    if (S.sel) { if (S.keys.selection !== S.sel.kind + S.sel.id + '|' + scale) buildSelection(); } else kill('selection');
    paint();
    S.buildMs = performance.now() - t0;
    return true;
  }
  const entityExists = sel => (sel.kind === 'member' ? !!S.run.built.map.members[sel.id] : !!S.run.built.map.plates[sel.id]);

  // ---------- the legend ----------
  function legend() { return S.legend ? { ...S.legend, stops: S.legend.stops.map(s => s.slice()) } : null; }
  function renderLegend(el) {
    if (!el) return null; el.textContent = ''; const L = S.legend; if (!L) return el;
    const mk = (tag, css, text) => { const e = document.createElement(tag); if (css) e.style.cssText = css; if (text != null) e.textContent = text; return e; };
    const box = mk('div', 'font:12px/1.35 system-ui,sans-serif;max-width:min(320px,92vw)'), head = mk('div', 'font-weight:600;margin-bottom:4px', L.title + ' [' + L.unit + ']');
    const bar = mk('div', 'height:12px;border-radius:3px;border:1px solid rgba(128,128,128,.5);background:linear-gradient(to right,' + L.stops.map(s => s[1] + ' ' + Math.round(s[0] * 100) + '%').join(',') + ')');
    bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', L.title + ': ' + fmt(L.min) + ' ... ' + fmt(L.max) + ' ' + L.unit);
    const labels = mk('div', 'display:flex;justify-content:space-between;margin-top:2px;font-variant-numeric:tabular-nums');
    labels.append(mk('span', '', fmt(L.min)), ...(L.diverging ? [mk('span', '', '0')] : [mk('span', '', fmt((L.min + L.max) / 2))]), mk('span', '', fmt(L.max)));
    const grey = mk('div', 'margin-top:3px;display:flex;align-items:center;gap:6px;opacity:.8'); grey.append(mk('span', 'display:inline-block;width:12px;height:8px;border-radius:2px;background:' + L.neutral), mk('span', '', t('no value')));
    box.append(head, bar, labels, grey, mk('div', 'margin-top:4px;opacity:.8', L.note)); el.append(box); return el;
  }
  function mountLegend() { const el = typeof document !== 'undefined' && document.getElementById('feaLegend'); if (el) renderLegend(el); }
  function clearLegend() { const el = typeof document !== 'undefined' && document.getElementById('feaLegend'); if (el) el.textContent = ''; }

  // ---------- picking ----------
  function hitOf(hit) {
    if (!hit || !hit.object) return null;
    if (hit.object === S.meshes.members) { const mc = memberCache(), f = Math.floor(hit.faceIndex / (8 * (mc.k - 1))); return mc.member[f] != null ? { kind: 'member', id: mc.member[f], frame: f } : null; }
    if (hit.object === S.meshes.plates) { const e = hit.faceIndex >> 1, id = plateCache().shellPlate[e]; return { kind: 'plate', id, shell: e }; }
    return null;
  }
  function valuesOf(kind, id) {
    const r = S.run, sm = app.fea.summary(S.opts.setId, r); if (!sm) return {};
    if (kind === 'member') {
      const m = sm.members.find(x => x.id === id); if (!m) return {};
      const mx = a => (a ? a.absMax : null);
      return { id, label: m.label, role: m.role, material: m.material, length_m: m.length, N_kN: mx(m.N) / 1000, Vy_kN: mx(m.Vy) / 1000, Vz_kN: mx(m.Vz) / 1000, My_kNm: mx(m.My) / 1000, Mz_kNm: mx(m.Mz) / 1000, sigma_MPa: m.sigma / 1e6, utilisation: m.utilisation, deflection_mm: m.deflection * 1000, maxDisplacement_mm: m.maxDisplacement * 1000, relDeflection: m.relDeflection, section: m.section };
    }
    const p = sm.plates.find(x => x.id === id); if (!p) return {};
    return { id, label: p.label, material: p.material, thickness_m: p.t, w_mm: p.w.value * 1000, mx_kNm_per_m: [p.mx.min / 1000, p.mx.max / 1000], my_kNm_per_m: [p.my.min / 1000, p.my.max / 1000], mxy_kNm_per_m: [p.mxy.min / 1000, p.mxy.max / 1000], vonMises_MPa: p.vm / 1e6, utilisation: p.utilisation, cracking: p.cracking };
  }
  function probe(hit) {
    if (!S.shown) return null; const e = hitOf(hit); if (!e) return null;
    select(e.id, true);
    const point = hit.point ? (hit.point.toArray ? hit.point.toArray() : hit.point) : null, values = valuesOf(e.kind, e.id), Q = QS[S.opts.quantity];
    if (Q && S.vals) { const there = quantityAtHit(e, hit); if (there != null) { values.shown = { quantity: S.opts.quantity, value: there * Q.f, unit: Q.unit }; } }
    const payload = { kind: e.kind, id: e.id, setId: S.opts.setId, point, values };
    app.emit('feapick', payload); return payload;
  }
  function quantityAtHit(e, hit) {   // the value of the current quantity at the hit: the nearest ring (members) or node (slabs)
    const q = S.opts.quantity, Q = QS[q]; if (!Q) return null;
    if (e.kind === 'member' && Q.on.includes('m')) { const mc = memberCache(), vals = memberValues(q); const per = 8 * (mc.k - 1), s = Math.min(mc.k - 2, Math.floor((hit.faceIndex % per) / 8)), v = vals[e.frame * mc.k + s]; return Number.isFinite(v) ? v : null; }
    if (e.kind === 'plate' && Q.on.includes('p')) { const pc = plateCache(), vals = plateValues(q), sh = S.run.built.model.shells[e.shell]; let best = null, bd = Infinity; const pos = S.meshes.plates.geometry.attributes.position.array; for (const n of sh.n) { const v = pc.vOf[n], d = hit.point ? Math.hypot(pos[3 * v] - hit.point.x, pos[3 * v + 1] - hit.point.y, pos[3 * v + 2] - hit.point.z) : 0; if (d < bd) { bd = d; best = vals[v]; } } return Number.isFinite(best) ? best : null; }
    return null;
  }
  function entityAt(p, tol = 0.3) {
    if (!S.shown || !S.run) return null; const P = p && p.isVector3 ? p : new THREE.Vector3(p[0], p[1], p[2]); let best = null;
    if (S.meshes.members || S.opts.members !== false) {
      const mc = memberCache(), scale = S.scaleNow, A = [0, 0, 0], B = [0, 0, 0], line = new THREE.Line3(), cp = new THREE.Vector3();
      for (let f = 0; f < mc.nF; f++) for (let i = 0; i + 1 < mc.k; i++) {
        ringPoint(mc, f, i, scale, A); ringPoint(mc, f, i + 1, scale, B); line.start.set(...A); line.end.set(...B); line.closestPointToPoint(P, true, cp);
        const d = Math.max(0, cp.distanceTo(P) - 0.5 * Math.min(mc.b[f], mc.h[f])); if ((!best || d < best.distance) && mc.member[f] != null) best = { kind: 'member', id: mc.member[f], distance: d, frame: f };
      }
    }
    if (S.opts.plates !== false) {
      const pc = plateCache(), { model } = S.run.built, nodes = model.nodes, u = S.set.u, scale = S.scaleNow, tr = new THREE.Triangle(), cp = new THREE.Vector3(), V = [0, 1, 2, 3].map(() => new THREE.Vector3());
      model.shells.forEach((sh, e) => {
        for (let c = 0; c < 4; c++) { const n = sh.n[c]; V[c].set(nodes[3 * n] + scale * u[6 * n], nodes[3 * n + 1] + scale * u[6 * n + 1], nodes[3 * n + 2] + scale * u[6 * n + 2]); }
        for (const tri of [[0, 1, 2], [0, 2, 3]]) { tr.set(V[tri[0]], V[tri[1]], V[tri[2]]); tr.closestPointToPoint(P, cp); const d = cp.distanceTo(P); if (!best || d < best.distance) best = { kind: 'plate', id: pc.shellPlate[e], distance: d, shell: e }; }
      });
    }
    return best && best.distance <= tol ? best : null;
  }
  function select(id, silent) {
    if (id == null) { S.sel = null; if (S.shown) { kill('selection'); app.requestRender(); } return null; }
    if (!S.shown && !hasRun()) return null;
    const run = S.run || hasRun(), kind = run.built.map.members[id] ? 'member' : run.built.map.plates[id] ? 'plate' : null; if (!kind) return null;
    S.sel = { kind, id: String(id) }; if (S.shown) { buildSelection(); app.requestRender(); }
    if (!silent && S.shown) app.emit('feaview', { type: 'select', kind, id: String(id) });
    return S.sel;
  }
  // the canvas: a click that ends within 5 px of where it began, a ray that meets the layer before the first visible element of the house
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  function firstHouseDistance() {
    for (const h of castVisible(ray, [app.house])) { const o = h.object; if (o.isSprite || o.userData.storey != null || !deepVisible(o)) continue; if ((o.userData.alpha ?? 1) <= 0.2) continue; return h.distance; }
    return Infinity;
  }
  function pickAtClient(cx, cy) {
    const targets = [S.meshes.members, S.meshes.plates].filter(Boolean); if (!targets.length) return null;
    const r = app.renderer.domElement.getBoundingClientRect(); ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    app.camera.updateMatrixWorld(true); ray.setFromCamera(ndc, app.camera);
    const hits = ray.intersectObjects(targets, false); if (!hits.length) return null;
    return hits[0].distance < firstHouseDistance() ? hits[0] : null;
  }
  function onDown(e) { if (e.button === 0 && !e.shiftKey && app.mode === 'orbit') S.pointer = [e.clientX, e.clientY]; else S.pointer = null; }
  function onUp(e) {
    const d = S.pointer; S.pointer = null; if (!d || !S.shown || Math.hypot(e.clientX - d[0], e.clientY - d[1]) > 5) return;
    if (app.measure && app.measure.active) return;
    const hit = pickAtClient(e.clientX, e.clientY); if (hit) probe(hit);
  }

  // ---------- show, update, hide ----------
  function attach() {
    S.group = new THREE.Group(); S.group.name = 'fea-view'; app.scene.add(S.group);
    const cv = app.renderer && app.renderer.domElement; if (cv) { cv.addEventListener('pointerdown', onDown, true); S.pointerCv = cv; addEventListener('pointerup', onUp, true); }
  }
  function detach() {
    if (S.pointerCv) { S.pointerCv.removeEventListener('pointerdown', onDown, true); removeEventListener('pointerup', onUp, true); S.pointerCv = null; }
    if (S.group) { for (const n of Object.keys(S.meshes)) kill(n); app.scene.remove(S.group); S.group = null; }
  }
  function applyXray() {
    const svc = app.svc; if (!svc || !svc.isXray || !svc.setXray) return;
    if (S.opts.xray && !svc.isXray()) { S.xrayWas = false; svc.setXray(true); }
    else if (!S.opts.xray && S.xrayWas === false) { svc.setXray(false); S.xrayWas = null; }
  }
  function show(opts) {
    if (!hasRun()) return false;
    S.opts = { ...DEFAULTS, ...S.opts, ...(opts || {}) };
    if (!S.shown) { attach(); S.shown = true; }
    applyXray();
    if (!sync()) { hide(); return false; }
    mountLegend(); app.requestRender(); app.emit('feaview', { type: 'show', legend: legend() }); return legend();
  }
  function update(opts) {
    if (!S.shown) return show(opts);
    S.opts = { ...S.opts, ...(opts || {}) }; applyXray();
    if (!sync()) return false;
    mountLegend(); app.requestRender(); app.emit('feaview', { type: 'update', legend: legend() }); return legend();
  }
  function hide() {
    if (!S.shown) return false;
    S.shown = false; if (S.xrayWas === false && app.svc && app.svc.setXray) { try { app.svc.setXray(false); } catch { /* gone */ } } S.xrayWas = null;
    detach(); S.mc = null; S.pc = null; S.plateVals.clear(); S.diagCache.clear(); S.baseKey = null; S.vals = null; S.diag = null; S.legend = null; S.reactionInfo = null; S.run = null; S.set = null; S.pointer = null;
    clearLegend(); app.requestRender(); app.emit('feaview', { type: 'hide' }); return true;
  }
  function dispose() { hide(); for (const u of S.unsubs) u(); S.unsubs = []; S.sel = null; S.opts = { ...DEFAULTS }; if (app.feaView === api) delete app.feaView; }
  function stats() {
    let drawCalls = 0, triangles = 0, vertices = 0, bytes = 0;
    for (const m of Object.values(S.meshes)) {
      if (!m.visible) continue; drawCalls++; const g = m.geometry, pc = g.attributes.position.count; vertices += pc;
      if (m.isMesh) triangles += (g.index ? g.index.count : pc) / 3;
      for (const a of Object.values(g.attributes)) bytes += a.array.byteLength; if (g.index) bytes += g.index.array.byteLength;
    }
    return { drawCalls, triangles, vertices, bytes, shown: S.shown, buildMs: Math.round(S.buildMs), parts: Object.keys(S.meshes) };
  }

  const api = {
    show, update, hide, dispose, legend, renderLegend, probe, entityAt, select, selected: () => (S.sel ? { ...S.sel } : null), stats, autoScale,
    visible: () => !!S.shown,
    state: () => ({ shown: S.shown, ...S.opts, scaleNow: S.scaleNow, quality: qual(), runN: S.run ? S.run.n : null }),
    quantities: () => Object.entries(QS).map(([id, q]) => ({ id, unit: q.unit, signed: q.div, members: q.on.includes('m'), plates: q.on.includes('p') })),
    pickAtClient: (x, y) => pickAtClient(x, y), group: () => S.group,
  };
  S.unsubs.push(app.on('fea', e => { if (S.shown && e && e.type === 'done') { try { sync(); mountLegend(); app.requestRender(); } catch (err) { console.warn('fea-view:', err); } } }) || (() => {}));
  app.feaView = api; return api;
}
app.loadFeaView = async () => initFeaView();
