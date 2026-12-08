// Vision modes: the whole house repainted by one quantity, in false colour, with a see-through shell and the storeys as layers (Normal, Thermal, Noise, Air and any mode that
// registers itself). The idea is the goggles of a stealth game (a full-view false colour with a small HUD); nothing else is taken from any game.
//
// How it is drawn. No second copy of the scene: the batches of the house and of the services (batch.js) are drawn again by two passes with an OVERRIDE material (scene.overrideMaterial),
// the way thermalcam.js draws its full view. A vertex carries a texel id (aTid, prepared by thermalcam.js: the thermal surface of its element and face, the room it stands in, the device
// it is) and a storey (aSto, here, from the middle of its part); a small float texture holds, per texel, the value of the mode, the opacity class of the surface and a flag for "no
// data". A 256 entry ramp turns the value into a colour. Pass 1 draws the SOLID class (floors, devices, anything in a room): opaque, depth written. Pass 2 draws the GHOST class (walls,
// roofs, ceilings, outsides of anything): additive, no depth write, so the walls read as faint tinted sheets and rim lines and the interior shows through them, in any order. A third
// pass draws a few things of its own: the volume of each room as a faint glow, the expanding rings of a noise source, the cellar and the pool water. Everything else of the scene
// (land, sky, trees, labels, lines, lights' helpers) is hidden for the passes and put back after.
// The section cut applies (the material carries the page's clip planes, tested on the model as it is, before the storeys move apart); X-ray makes the shell fainter.
// Nothing is allocated before a mode is first used. In Normal nothing here runs: viewport.js asks render(), which answers false.
//
// A mode is one object (registerMode); see README.md "Vision modes" for the interface. vision-modes.js registers the built-in ones, vision-ui.js is the HUD.
// API (app.vision): modes(), mode(), setMode(id), cycle(dir), active(), legend(), values(), storeys(), storey(), setStorey(i | 'all'), explode(), setExplode(v), fx(), setFx(o),
//   probeAt(clientX, clientY), registerMode(def), dirty(), info(), colourFor(value, mode?), render(R, scene, camera). Event 'vision' { mode, storey, explode }.
import * as THREE from 'three';
import { app } from './app.js';
import { t, dl, lang } from './i18n.js';
import { storeyName } from './classes.js';
import * as TC from './thermalcam.js';
import * as S from './tool-samples.js';

const KEY = 'reteBuilding.vision.v1', FADE_S = 0.24, MAX_STOREYS = 4, NODATA = [0.18, 0.21, 0.25];   // the colour of "not modelled": a neutral blue grey, dark enough that no floor of it reads as a value
export const NODATA_RGB = NODATA.map(x => Math.round(x * 255));
export const BG = '#04070d';
const MODES = new Map();
export const prefs = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };
const savePrefs = o => { try { localStorage.setItem(KEY, JSON.stringify({ ...prefs(), ...o })); } catch { /* private window */ } };
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

// ---------- the state ----------
const V = {
  mode: 'normal', shown: 'normal', fade: 0, target: 0, blend: 1, from: null, anim: null, last: 0,
  storey: 'all', explode: 0, exploded: 0, fx: { scan: prefs().fx ? prefs().fx.scan !== false : true },
  ready: false, kit: null, N: 0, data: null, meta: [], tex: null, slots: [{}, {}], cls: null, counts: null, nPrepared: 0, sto: [], dirty: true, stale: new Set(),
  matSolid: null, matGhost: null, matIdS: null, matIdG: null, quad: null, quadScene: null, quadCam: null, extras: null, rt: null, cam: null,
  cost: null, passes: 0, frames: 0, subs: new Map(), av: new Map(), elTex: new Map(), cap: 0, range: { lock: null }, frameHooks: [], clock: 0,
};
const dispatch = (type, extra) => app.emit('vision', { mode: V.mode, storey: V.storey, explode: V.explode, type, ...extra });

// ---------- the registry ----------
export function registerMode(def) {
  if (!def || !def.id || typeof def.valueOf !== 'function') throw new Error('A vision mode needs {id, label, valueOf(meta), ramp(x) or stops, range, unit, tag}.');
  if (def.id === 'normal') throw new Error('"normal" is not a mode.');
  MODES.set(def.id, def); syncSubscriptions(); dispatch('registered', { id: def.id }); return def.id;
}
const defOf = id => MODES.get(id) || null;
export const def = defOf;
export const modeList = () => [{ id: 'normal', label: t('Normal'), available: true }, ...[...MODES.values()].map(d => ({ id: d.id, label: d.label(), unit: unitOf(d), tag: d.tag || '', ...availability(d) }))];
function availability(d) { let a = true; try { a = d.available ? d.available() : true; } catch (e) { a = String(e.message || e); } return a === true ? { available: true } : { available: false, why: String(a) }; }
const unitOf = d => { try { return typeof d.unit === 'function' ? d.unit() : d.unit || ''; } catch { return ''; } };
function syncSubscriptions() {   // the events of every registered mode make the values stale, but only while that mode is on screen
  for (const d of MODES.values()) for (const ev of d.events || []) {
    if (V.subs.has(d.id + ':' + ev)) continue;
    const off = app.on(ev, () => { if (V.mode === d.id || V.from === d.id) markDirty(); }); V.subs.set(d.id + ':' + ev, off || true);
  }
  for (const d of MODES.values()) for (const ev of d.availabilityEvents || []) {   // a mode that is there only while a result exists: its chip follows the result
    if (V.subs.has(d.id + ':av:' + ev)) continue;
    const off = app.on(ev, () => {
      const a = availability(d).available; if (V.av.get(d.id) === a) return; V.av.set(d.id, a);   // progress events of a run fire often: only a change counts
      dispatch('availability', { id: d.id }); if (V.mode === d.id && !a) setMode('normal').catch(() => {});
    }); V.subs.set(d.id + ':av:' + ev, off || true);
  }
}
export function markDirty() { V.dirty = true; if (V.mode !== 'normal' || V.fade > 0) app.requestRender('3d'); }

// ---------- storeys ----------
function storeyList() {
  if (V.sto.length) return V.sto;
  const g = (app.graph && app.graph.storeys) || [], out = [];
  const bs = app.systems && app.systems.basement && app.basement ? app.basement.rooms() : [];
  if (bs.length) out.push({ id: 'cellar', label: () => dl('storeys', '-1', t('Cellar')), z0: Math.min(...bs.map(r => r.floorZ)), graph: -1 });
  g.forEach((s, i) => out.push({ id: i === 0 ? 'ground' : i === g.length - 1 && g.length > 1 ? 'attic' : 'storey' + i, label: () => (lang === 'en' ? (i === 0 ? t('Ground floor') : i === g.length - 1 && g.length > 1 ? t('Attic') : s.l) : storeyName(i, s.l)), z0: +s.el, graph: i }));
  V.sto = out.slice(0, MAX_STOREYS); return V.sto;
}
const storeyOfZ = z => { const L = storeyList(); let k = 0; for (let i = 1; i < L.length; i++) if (z >= L[i].z0 - 0.4) k = i; return k; };
const groundIndex = () => Math.max(0, storeyList().findIndex(s => s.graph === 0));
export const storeys = () => storeyList().map((s, i) => ({ index: i, id: s.id, label: s.label(), floorZ: s.z0, graph: s.graph, shown: V.storey === 'all' || V.storey === i }));
export function setStorey(i) {
  const L = storeyList(); const v = i === 'all' || i == null ? 'all' : Number.isInteger(+i) ? +i : L.findIndex(s => s.id === i);
  if (v !== 'all' && !(v >= 0 && v < L.length)) throw new Error('Storey: all, ' + L.map(s => s.id + ' (' + (L.indexOf(s)) + ')').join(', ') + '.');
  if (v === V.storey) return v; V.storey = v; savePrefs({}); dispatch('storey'); app.requestRender('3d'); return v;
}
export function setExplode(v) {
  v = Math.min(1, Math.max(0, +v || 0)); if (v === V.explode) return v; V.explode = v; savePrefs({ explode: v });
  if (V.mode !== 'normal') animate(); dispatch('explode'); app.requestRender('3d'); return v;
}
export const offsetAtZ = z => offsets()[storeyOfZ(z)] || 0;   // the lift the picture gives a point at height z (the storeys apart)
const offsets = () => { const L = storeyList(), gi = groundIndex(), gap = 3.4 * V.exploded * (app.mode === 'orbit' ? 1 : 0), o = [0, 0, 0, 0]; L.forEach((s, i) => { o[i] = (i - gi) * gap; }); return o; };

// ---------- the pass materials (lazy) ----------
const VERT = `attribute float aVid; attribute float aSto; uniform float uOff[${MAX_STOREYS}]; uniform float uShow[${MAX_STOREYS}];
flat varying float vTid; varying float vSh; varying vec3 vN; varying vec3 vWN; varying vec3 vVd;
#include <clipping_planes_pars_vertex>
void main() {
  int s = clamp(int(aSto + 0.5), 0, ${MAX_STOREYS - 1});
  vec3 p = position; p.z += uOff[s]; vSh = uShow[s]; vTid = aVid;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);   // the clip planes see the model as it is, before the storeys move apart
  #include <clipping_planes_vertex>
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vVd = -mv.xyz; vN = normalMatrix * normal; vWN = mat3(modelMatrix) * normal;
  gl_Position = projectionMatrix * mv;
}`;
const FRAG = `precision highp float;
uniform sampler2D uTexA; uniform sampler2D uTexB; uniform sampler2D uRampA; uniform sampler2D uRampB; uniform vec2 uRangeA; uniform vec2 uRangeB; uniform float uBlend; uniform float uFade; uniform float uShell; uniform vec3 uNoData;
flat varying float vTid; varying float vSh; varying vec3 vN; varying vec3 vWN; varying vec3 vVd;
#include <clipping_planes_pars_fragment>
vec3 rampCol(sampler2D rs, float v, vec2 rg) { float x = clamp((v - rg.x) / max(1e-4, rg.y - rg.x), 0.0, 1.0); return texture2D(rs, vec2(x * 0.99609375 + 0.001953125, 0.5)).rgb; }
void main() {
  #include <clipping_planes_fragment>
  if (vSh < 0.5) discard;
  ivec2 ti = ivec2(int(vTid + 0.5), 0);
  vec4 ta = texelFetch(uTexA, ti, 0);
  float a = ta.g;
  #if defined(SOLID)
    if (a < 0.99) discard;
  #else
    if (a >= 0.99) discard;
  #endif
  #ifdef ID
    gl_FragColor = vec4(floor(vTid / 256.0) / 255.0, mod(vTid, 256.0) / 255.0, 0.0, 1.0);
  #else
    vec4 tb = texelFetch(uTexB, ti, 0);
    vec3 ca = ta.b > 0.5 ? rampCol(uRampA, ta.r, uRangeA) : uNoData;
    vec3 cb = tb.b > 0.5 ? rampCol(uRampB, tb.r, uRangeB) : uNoData;
    vec3 col = mix(ca, cb, uBlend);
    #if defined(SOLID)
      vec3 wn = normalize(vWN); float sh = 0.74 + 0.26 * clamp(wn.z, 0.0, 1.0) - 0.07 * abs(wn.x);
      gl_FragColor = vec4(col * sh, uFade);
    #else
      float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vVd))), 3.0);
      gl_FragColor = vec4(col * (a * uShell + ta.a * rim * uShell), uFade);
    #endif
  #endif
}`;
const U = {
  uTexA: { value: null }, uTexB: { value: null }, uRampA: { value: null }, uRampB: { value: null }, uRangeA: { value: new THREE.Vector2(0, 1) }, uRangeB: { value: new THREE.Vector2(0, 1) }, uBlend: { value: 1 }, uFade: { value: 1 },
  uShell: { value: 1 }, uNoData: { value: new THREE.Vector3(...NODATA) }, uOff: { value: [0, 0, 0, 0] }, uShow: { value: [1, 1, 1, 1] },
};
function mkMaterial(defs, extra) {
  const m = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, defines: defs, uniforms: U, side: THREE.DoubleSide, toneMapped: false, fog: false, clipping: true, ...extra });
  m.clippingPlanes = app.clipPlanes || null; m.clipShadows = false; return m;
}
function tex1(data, w, filter) {
  const x = new THREE.DataTexture(data, w, 1, THREE.RGBAFormat, data instanceof Float32Array ? THREE.FloatType : THREE.UnsignedByteType);
  x.minFilter = x.magFilter = filter || THREE.NearestFilter; x.generateMipmaps = false; x.needsUpdate = true; return x;
}

// ---------- preparing (first use) ----------
// the texel table and the vertices' texel ids come from thermalcam.js; the storey of each vertex is chosen here, once per batch, from the middle of its part
function counts() {
  const c = new Float32Array(V.cap), sets = [...(app.batchSetList || [])]; let n = 0;
  for (const set of sets) for (const b of set.batches.values()) if (b.tid) { n++; const a = (b.vid || b.tid).array; for (let k = 0; k < b.nv; k++) { const i = a[k]; if (i < V.N) c[i]++; } }
  V.counts = c; V.nPrepared = n;
}
// An element that has no thermal surface (a rafter, a purlin, a beam, a column) is drawn with the texel of the room it stands in, or the outdoor air: it cannot carry a value of its own. Each such
// part gets a texel of its own here (meta { kind: 'element', element, base }, base = the texel it had), in a vertex attribute of our own (aVid; the thermal camera keeps aTid). A mode that has an
// `elementValue(guid)` gives it a value; every other mode sees the base texel's value and class, so the picture is the one it was. Batches that need none share aTid as aVid (no memory).
const ELEMENT_ROOM = 1024;
function prepareElements() {
  let added = 0;
  for (const set of app.batchSetList || []) for (const b of set.batches.values()) {
    if (!b.tid || !b.parts || !b.parts.length || !b.meshes || b.vid) continue;
    let vid = null;
    for (const part of b.parts) {
      let guid = null; for (let o = part.el && part.el.owner; o; o = o.parent) { const u = o.userData || {}; if (u.guid) { guid = u.guid; break; } }
      if (!guid) continue;
      const base = b.tid.array[part.v0], bm = V.meta[base]; if (!bm || (bm.kind !== 'room' && bm.kind !== 'outdoor')) continue;
      const key = guid + '|' + base; let i = V.elTex.get(key);
      if (i == null) {
        if (V.meta.length >= V.cap) continue;
        i = V.meta.length; V.meta.push({ kind: 'element', element: guid, base, room: bm.kind === 'room' ? bm.room : null, i }); V.cls.push(V.cls[base]); V.elTex.set(key, i); added++;
      }
      if (!vid) vid = new Float32Array(b.tid.array); vid.fill(i, part.v0, part.v0 + part.vn);
    }
    b.vid = vid ? new THREE.BufferAttribute(vid, 1) : b.tid;
    for (const m of Object.values(b.meshes)) m.geometry.setAttribute('aVid', b.vid);
  }
  V.N = V.meta.length; return added;
}
function prepareStoreys() {
  const sets = [...(app.batchSetList || [])];
  for (const set of sets) for (const b of set.batches.values()) {
    if (!b.pos || !b.parts || !b.parts.length || !b.meshes || b.sto || !b.tid) continue;
    const sto = new Float32Array(b.nv), pz = b.pos.array;
    for (const part of b.parts) {
      let lo = 1e9, hi = -1e9; for (let k = part.v0; k < part.v0 + part.vn; k++) { const z = pz[k * 3 + 2]; if (z < lo) lo = z; if (z > hi) hi = z; }
      sto.fill(storeyOfZ((lo + hi) / 2), part.v0, part.v0 + part.vn);
    }
    b.sto = new THREE.BufferAttribute(sto, 1);
    for (const m of Object.values(b.meshes)) m.geometry.setAttribute('aSto', b.sto);
  }
}
// what a texel is: the opacity class of its surface (1: solid; under it a ghost), and how much the rim lines of a ghost show
function classOf(m) {
  const S = 1, G = (a, rim = 0.9) => [a, rim];
  switch (m.kind) {
    case 'surface': {
      const k = m.s.kind;
      if (k === 'floor') return m.face === 'in' ? [S, 0] : G(0.12, 0.5);
      if (k === 'ceiling') return G(m.face === 'in' ? 0.2 : 0.1, 0.5);
      if (k === 'wall') return G(m.face === 'in' ? 0.3 : 0.15, 1);
      if (k === 'roof') return G(0.1, 1);
      if (k === 'window') return G(0.42, 1);
      if (k === 'door') return G(0.45, 1);
      return G(0.2, 0.6);
    }
    case 'room': case 'thing': return [S, 0];
    case 'outdoor': case 'ground': return G(0.12, 0.7);
    default: return G(0.2, 0.6);
  }
}
function ensureReady() {
  if (V.ready) { if (V.kit) { V.kit = TC.kit() || V.kit; prepareStoreys(); if (prepareElements()) V.dirty = true; } return true; }
  const kit = TC.kit(); if (!kit) return false;
  V.kit = kit; V.N = kit.temps().length; V.cap = V.N + ELEMENT_ROOM;
  const meta = new Array(V.N).fill(null); meta[0] = { kind: 'outdoor' }; meta[1] = { kind: 'ground' };
  for (const p of kit.prov) meta[p.i] = p.meta;
  for (let i = 0; i < V.N; i++) { if (!meta[i]) meta[i] = { kind: 'other' }; meta[i].i = i; }
  V.meta = meta; V.cls = meta.map(classOf);
  prepareElements(); prepareStoreys(); counts();
  V.matSolid = mkMaterial({ SOLID: 1 }, { transparent: true, depthWrite: true });
  V.matGhost = mkMaterial({}, { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  V.matIdS = mkMaterial({ SOLID: 1, ID: 1 }, { transparent: false, depthWrite: true });
  V.matIdG = mkMaterial({ ID: 1 }, { transparent: false, depthWrite: true });
  V.slots = [0, 1].map(() => ({ tex: tex1(new Float32Array(V.cap * 4), V.cap), ramp: tex1(new Uint8Array(256 * 4), 256), range: [0, 1], mode: null, vals: new Float32Array(V.cap) }));
  V.cam = new THREE.PerspectiveCamera();
  V.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ color: BG, transparent: true, opacity: 1, depthTest: false, depthWrite: false, toneMapped: false }));
  V.quad.frustumCulled = false; V.quadScene = new THREE.Scene(); V.quadScene.add(V.quad); V.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  V.ready = true; return true;
}

// ---------- the values of a mode, per texel ----------
function fillSlot(slot, def) {
  const d = slot.tex.image.data, vals = slot.vals;
  if (def.prepare) { try { def.prepare(V.kit); } catch (e) { console.warn('[vision] ' + def.id + ' prepare', e); } }
  if (!slot.cls) slot.cls = new Array(V.cap);
  for (let i = 0; i < V.N; i++) {
    let m = V.meta[i], v = null;
    if (m.kind === 'element') {   // the texel of an element without a thermal surface: its own value if the mode has one, else what its base texel has
      try { v = def.elementValue ? def.elementValue(m.element) : null; } catch { v = null; }
      if (!Number.isFinite(v)) { m = V.meta[m.base]; try { v = def.valueOf(m, m.i); } catch { v = null; } }
    } else { try { v = def.valueOf(m, i); } catch { v = null; } }
    const ok = Number.isFinite(v); vals[i] = ok ? v : NaN;
    let c = V.cls[i]; if (def.classOf && ok) { try { c = def.classOf(m, c) || c; } catch { c = V.cls[i]; } }   // a mode may make the faces that carry its value stronger
    slot.cls[i] = c;
    d[i * 4] = ok ? v : 0; d[i * 4 + 1] = c[0]; d[i * 4 + 2] = ok ? 1 : 0; d[i * 4 + 3] = c[1];
  }
  slot.tex.needsUpdate = true; slot.mode = def.id;
  slot.range = rangeOf(def, slot); bakeRamp(slot, def);
}
function rangeOf(def, slot) {
  const r = def.range || { auto: true, minSpan: 6 };
  if (V.range.lock && V.range.lock.mode === def.id) return V.range.lock.range.slice();
  if (!r.auto) return typeof r.fixed === 'function' ? r.fixed() : r.fixed.slice();
  // auto: the 2nd to the 98th percentile of the values the picture shows (weighted by the vertices that read each texel; a solid surface counts double), whole units, at least minSpan
  const pts = []; let tot = 0;
  for (let i = 0; i < V.N; i++) { const v = slot.vals[i]; if (!Number.isFinite(v) || !V.counts[i]) continue; if (r.skip && r.skip(V.meta[i])) continue; const w = V.counts[i] * ((slot.cls ? slot.cls[i] : V.cls[i])[0] > 0.99 ? 2 : 1); pts.push([v, w]); tot += w; }
  if (!pts.length) return r.preset ? r.preset.slice() : [0, r.minSpan || 6];   // nothing has a value (no source is on): the fixed range, not a made up one
  pts.sort((a, b) => a[0] - b[0]);
  const at = q => { let acc = 0; for (const [v, w] of pts) { acc += w; if (acc >= q * tot) return v; } return pts[pts.length - 1][0]; };
  let lo = Math.floor(at(0.02) - 0.5), hi = Math.ceil(at(0.98) + 0.5); const span = r.minSpan || 6;
  if (hi - lo < span) { const c = (hi + lo) / 2; lo = Math.floor(c - span / 2); hi = lo + span; }
  return [lo, hi];
}
function bakeRamp(slot, def) {
  const d = slot.ramp.image.data;
  for (let i = 0; i < 256; i++) { const c = rampOf(def)(i / 255); d[i * 4] = c[0]; d[i * 4 + 1] = c[1]; d[i * 4 + 2] = c[2]; d[i * 4 + 3] = 255; }
  slot.ramp.needsUpdate = true;
}
// A ramp is sampled into a 256 entry lookup (that is what the shader reads, nearest): the legend and colourFor() snap to the same entries, so the pixel on screen is the legend's colour.
// The palettes are authored in sRGB and the pass shaders write their colours as they are (no conversion), so a palette value is the pixel value.
const rampFn = def => (typeof def.ramp === 'function' ? def.ramp : x => { const p = def.stops, f = Math.min(1, Math.max(0, x)) * (p.length - 1), i = Math.min(p.length - 2, Math.floor(f)), k = f - i, a = p[i], b = p[i + 1]; return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]; });
const rampOf = def => { const f = rampFn(def); return x => f(Math.round(Math.min(1, Math.max(0, x)) * 255) / 255).map(Math.round); };
export const hex = h => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
export function colourFor(value, id) {   // the colour a value has in the mode's palette and range (what a floor of that value is painted with)
  const d = defOf(id || V.mode); if (!d) return null; const s = V.slots.find(x => x.mode === d.id); const rg = s ? s.range : rangeOf(d, { vals: new Float32Array(0) });
  return rampOf(d)((value - rg[0]) / Math.max(1e-4, rg[1] - rg[0]));
}

// ---------- the mode and its change ----------
const ready = () => { try { return !!TC.kit(); } catch { return false; } };
export const mode = () => V.mode;
export const active = () => V.mode !== 'normal';
export async function setMode(id) {
  id = id || 'normal';
  if (id !== 'normal') {
    const d = defOf(id); if (!d) throw new Error('Vision mode: ' + ['normal', ...MODES.keys()].join(', ') + '.');
    const a = availability(d); if (!a.available) throw new Error(d.label() + ': ' + a.why);
    if (d.load) await d.load();   // a mode that reads a module of its own (wind, structure) loads it on first use
    if (!ready()) { try { await S.ensureThermal(); } catch { /* reported below */ } }
    if (!ensureReady()) throw new Error('The vision modes need the thermal model of the services layer.');
  }
  if (id === V.mode) return V.mode;
  const prev = V.mode; V.mode = id;
  if (id === 'normal') { V.target = 0; }
  else {
    syncSubscriptions(); V.from = prev === 'normal' ? null : prev; V.target = 1; V.shown = id;
    if (V.from) { fillSlot(V.slots[0], defOf(V.from)); V.blend = 0; } else V.blend = 1;
    V.dirty = true;
  }
  V.range.lock = V.range.lock && V.range.lock.mode === id ? V.range.lock : null;
  if (V.exploded !== V.explode) V.exploded = V.explode;
  animate(); dispatch('mode', { from: prev }); app.requestRender();
  return V.mode;
}
export function cycle(dir = 1) {
  const L = modeList().filter(m => m.available), i = Math.max(0, L.findIndex(m => m.id === V.mode));
  const next = L[(i + (dir < 0 ? L.length - 1 : 1)) % L.length]; return setMode(next.id);   // a promise
}
function animate() {   // a short fade or blend, the storeys moving apart, the rings of a noise source: the only things that keep rendering, and only while they run
  if (V.anim) return;
  if (reduced()) { V.fade = V.target; V.blend = 1; V.from = null; V.exploded = V.explode; if (V.fade === 0) V.shown = 'normal'; return; }
  V.anim = app.addTicker(dt => {
    const k = Math.min(0.05, dt) / FADE_S; let moving = false;
    if (V.fade !== V.target) { V.fade = V.target > V.fade ? Math.min(V.target, V.fade + k) : Math.max(V.target, V.fade - k); moving = true; }
    if (V.blend < 1) { V.blend = Math.min(1, V.blend + k); moving = true; if (V.blend >= 1) V.from = null; }
    if (V.exploded !== V.explode) { const d = V.explode - V.exploded; V.exploded += Math.sign(d) * Math.min(Math.abs(d), k * 1.4); moving = true; }
    if (V.fade === 0 && V.mode === 'normal' && V.shown !== 'normal') { V.shown = 'normal'; dispatch('fade'); }
    if (!moving) { V.anim = null; return false; }
    return true;
  }, { scope: '3d', src: 'vision' });
}

// ---------- the render hook (viewport.js draw3d) ----------
const hidden = [];
function hideOthers(scene) {
  const keep = new Set((app.batchSetList ? [...app.batchSetList] : []).map(s => s.root));
  const walk = o => {
    for (const c of o.children) {
      if (keep.has(c)) continue;
      if ((c.isMesh || c.isLine || c.isPoints || c.isSprite) && c.visible && c.material && (Array.isArray(c.material) || c.material.visible !== false)) { c.visible = false; hidden.push(c); }
      else if (c.children.length) walk(c);
    }
  };
  walk(scene);
}
function showOthers() { for (const o of hidden) o.visible = true; hidden.length = 0; }
function pushUniforms() {
  const s0 = V.slots[0], s1 = V.slots[1], mixing = !!V.from && V.blend < 1, A = mixing ? s0 : s1;
  U.uTexA.value = A.tex; U.uRampA.value = A.ramp; U.uRangeA.value.set(A.range[0], A.range[1]);
  U.uTexB.value = s1.tex; U.uRampB.value = s1.ramp; U.uRangeB.value.set(s1.range[0], s1.range[1]); U.uBlend.value = mixing ? V.blend : 1;
  const o = offsets(), L = storeyList();
  for (let i = 0; i < MAX_STOREYS; i++) { U.uOff.value[i] = o[i] || 0; U.uShow.value[i] = V.storey === 'all' || V.storey === i || i >= L.length ? 1 : 0; }
  U.uShell.value = app.svc && app.svc.isXray && app.svc.isXray() ? 0.28 : 0.6;
  V.matSolid.clippingPlanes = V.matGhost.clippingPlanes = V.matIdS.clippingPlanes = V.matIdG.clippingPlanes = app.clipPlanes || null;
}
function refresh() {
  const def = defOf(V.mode); if (!def) return;
  if (V.dirty) {
    V.kit = TC.kit() || V.kit;   // the thermal mode refreshes the temperatures itself (its prepare): the other modes do not read them
    fillSlot(V.slots[1], def); V.dirty = false; dispatch('values');
  }
}
export const layoutOk = () => { try { return !app.viewport || !app.viewport.getLayout || app.viewport.getLayout() === 'single'; } catch { return true; } };   // the four views keep the normal pictures
export function render(R, scene, camera) {
  if (V.mode === 'normal' && V.fade <= 0) return false;
  if (!layoutOk()) return false;
  if (scene.overrideMaterial) return false;   // the thermal camera's full view owns this frame
  if (!V.ready && !ensureReady()) return false;
  ensureReady(); refresh(); pushUniforms();
  const t0 = performance.now(), ar = R.info.autoReset, nu = R.shadowMap.needsUpdate, au = R.shadowMap.autoUpdate, cc = new THREE.Color(), ca = R.getClearAlpha(), bg = scene.background, fog = scene.fog, ac = R.autoClear;
  R.getClearColor(cc);
  const fade = V.fade;
  if (fade < 1) { R.render(scene, camera); R.clearDepth(); }   // the normal picture underneath, while the vision fades in or out
  if (fade >= 1) R.info.reset();
  R.info.autoReset = false; R.shadowMap.needsUpdate = false; R.shadowMap.autoUpdate = false;
  const calls0 = R.info.render.calls, tri0 = R.info.render.triangles;
  hideOthers(scene); scene.background = null; scene.fog = null; R.autoClear = false;
  try {
    if (fade >= 1) { R.setClearColor(BG, 1); R.clear(true, true, false); }
    else { V.quad.material.opacity = fade; R.render(V.quadScene, V.quadCam); }
    U.uFade.value = fade; scene.overrideMaterial = V.matSolid; R.render(scene, camera);
    scene.overrideMaterial = V.matGhost; R.render(scene, camera);
    scene.overrideMaterial = null;
    if (V.extras) V.extras.draw(R, camera, fade, offsets());
  } finally {
    scene.overrideMaterial = null; showOthers(); scene.background = bg; scene.fog = fog; R.autoClear = ac; R.setClearColor(cc, ca);
    R.shadowMap.needsUpdate = nu; R.shadowMap.autoUpdate = au; R.info.autoReset = ar;
  }
  V.passes++; V.frames++; V.cost = { ms: +(performance.now() - t0).toFixed(2), calls: R.info.render.calls - calls0, triangles: R.info.render.triangles - tri0 };
  for (const f of V.frameHooks) { try { f(camera); } catch { /* a hook must not stop the picture */ } }
  return true;
}
export const onFrame = fn => { V.frameHooks.push(fn); return () => { const i = V.frameHooks.indexOf(fn); if (i >= 0) V.frameHooks.splice(i, 1); }; };
let ringsActive = () => false;
export const setRingsActive = fn => { ringsActive = fn; };
export const setExtras = e => { V.extras = e; };
export function keepAnimating() {   // the rings of a noise source: 30 frames a second while one is on, none under reduced motion
  if (V.ringTick || reduced()) return;
  V.ringTick = app.addTicker(() => { if (ringsActive() && V.mode !== 'normal') return true; V.ringTick = null; return false; }, { scope: '3d', fps: 30, src: 'vision-rings' });
}

// ---------- the probe: what is under the pointer, read back from an ID pass of one pixel ----------
export function probeAt(clientX, clientY) {
  if (V.mode === 'normal' || !V.ready || !layoutOk()) return null;
  const R = app.renderer, cv = R.domElement, rc = cv.getBoundingClientRect();
  const x = clientX - rc.left, y = clientY - rc.top; if (x < 0 || y < 0 || x >= rc.width || y >= rc.height) return null;
  if (!V.rt) { V.rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, generateMipmaps: false }); V.rt.texture.colorSpace = THREE.LinearSRGBColorSpace; }
  const cam = V.cam, src = app.camera; cam.copy(src, false); cam.position.copy(src.position); cam.quaternion.copy(src.quaternion); cam.fov = src.fov; cam.near = src.near; cam.far = src.far; cam.aspect = src.aspect; cam.zoom = src.zoom;
  cam.updateMatrixWorld(true); cam.setViewOffset(rc.width, rc.height, Math.floor(x), Math.floor(y), 1, 1); cam.updateProjectionMatrix();
  pushUniforms(); U.uFade.value = 1;
  const scene = app.scene, ar = R.info.autoReset, nu = R.shadowMap.needsUpdate, au = R.shadowMap.autoUpdate, cc = new THREE.Color(), ca = R.getClearAlpha(), bg = scene.background, fog = scene.fog, ac = R.autoClear, prev = R.getRenderTarget(), c0 = R.info.render.calls;
  R.getClearColor(cc); const px = new Uint8Array(4); let hit = null;
  R.info.autoReset = false; R.shadowMap.needsUpdate = false; R.shadowMap.autoUpdate = false; hideOthers(scene); scene.background = null; scene.fog = null; R.autoClear = false;
  const vp = new THREE.Vector4(); R.getViewport(vp); const sc = R.getScissorTest();
  try {
    R.setScissorTest(false);
    for (const [mat, ghost] of [[V.matIdS, false], [V.matIdG, true]]) {
      R.setRenderTarget(V.rt); R.setClearColor(0x000000, 0); R.clear(true, true, false);
      scene.overrideMaterial = mat; R.render(scene, cam);
      R.readRenderTargetPixels(V.rt, 0, 0, 1, 1, px);
      if (px[3] > 0) { hit = { id: px[0] * 256 + px[1], ghost }; break; }
    }
  } finally {
    scene.overrideMaterial = null; R.setRenderTarget(prev); showOthers(); scene.background = bg; scene.fog = fog; R.autoClear = ac; R.setClearColor(cc, ca); R.setScissorTest(sc); R.setViewport(vp);
    R.shadowMap.needsUpdate = nu; R.shadowMap.autoUpdate = au; R.info.autoReset = ar; cam.clearViewOffset(); V.probeCalls = R.info.render.calls - c0;
  }
  if (!hit) return { value: null, what: t('Nothing here'), text: t('Nothing here'), outside: true };
  return describeTexel(hit.id);
}
export function describeTexel(i) {
  const def = defOf(V.mode), meta = V.meta[i]; if (!def || !meta) return null;
  const v = V.slots[1].vals[i], value = Number.isFinite(v) ? v : null;
  const what = def.describe ? def.describe(meta, value) : null;
  return { value, unit: unitOf(def), texel: i, kind: meta.kind, what: (what && what.what) || meta.kind, room: (what && what.room) || null, text: (def.format ? def.format(value) : String(value)), tag: def.tag || '', note: what && what.note || '' };
}

// ---------- the answers ----------
export function legend() {
  const def = defOf(V.mode); if (!def) return null;
  const slot = V.slots[1], rg = slot.range ? slot.range.slice() : [0, 1];
  const ticks = def.ticks ? def.ticks(rg) : [0, 0.25, 0.5, 0.75, 1].map(f => ({ v: rg[0] + f * (rg[1] - rg[0]) }));
  const ramp = []; for (let i = 0; i < 64; i++) ramp.push(rampOf(def)(i / 63));
  return { mode: def.id, label: def.label(), title: def.title ? def.title() : def.label(), unit: unitOf(def), tag: def.tag || '', range: rg, auto: !!(def.range && def.range.auto) && !(V.range.lock && V.range.lock.mode === def.id), locked: !!(V.range.lock && V.range.lock.mode === def.id), preset: def.range && def.range.preset ? def.range.preset.slice() : null, atPreset: !!(V.range.lock && V.range.lock.mode === def.id && V.range.lock.preset),
    ticks: ticks.map(x => ({ value: x.v, text: x.text || (def.format ? def.format(x.v, true) : String(x.v)) })), bands: def.bands ? def.bands() : null, ramp, note: def.note ? def.note() : '', palette: def.palette ? def.palette() : null, noData: def.noData ? def.noData() : t('not modelled'), noDataColour: NODATA_RGB.slice() };
}
export function values() { const def = defOf(V.mode); return def && def.rooms ? def.rooms() : []; }
export function lockRange(on, range) {   // on: lock (true), free (false) or toggle (null); range: [lo, hi] in the mode's unit to fix it there instead of at the current numbers (the mode's `range.preset` is one)
  const def = defOf(V.mode); if (!def) return false; const want = on == null ? !V.range.lock : !!on;
  const fixed = want && Array.isArray(range) && range.length === 2 && range[1] > range[0] ? range.slice() : null;
  V.range.lock = want ? { mode: def.id, range: fixed || V.slots[1].range.slice(), preset: !!fixed } : null; V.dirty = true; dispatch('range'); app.requestRender('3d'); return !!V.range.lock;
}
export function setFx(o) { if (o && 'scan' in o) { V.fx.scan = !!o.scan; savePrefs({ fx: { scan: V.fx.scan } }); dispatch('fx'); } return { ...V.fx }; }
export const fx = () => ({ ...V.fx });
export function info() { return { mode: V.mode, shown: V.shown, fade: V.fade, ready: V.ready, passes: V.passes, frames: V.frames, cost: V.cost && { ...V.cost }, texels: V.N, storey: V.storey, explode: V.explode, exploded: +V.exploded.toFixed(3), animating: !!V.anim, probeCalls: V.probeCalls || 0,
  batches: V.nPrepared, range: V.slots[1] && V.slots[1].range ? V.slots[1].range.slice() : null }; }
export const dirty = markDirty;
export const meta = () => V.meta;
export const state = () => V;
export const texelValue = i => (V.slots[1] && V.slots[1].vals ? V.slots[1].vals[i] : NaN);

export function initVision() {
  const p = prefs(); if (typeof p.explode === 'number') V.explode = V.exploded = Math.min(1, Math.max(0, p.explode)); else V.explode = V.exploded = 0.55;
  app.registerReset && app.registerReset('view', () => { const was = V.mode !== 'normal' || V.storey !== 'all'; V.storey = 'all'; if (V.mode !== 'normal') setMode('normal'); return was ? 'vision' : false; }, 'vision', () => ({ mode: V.mode, storey: V.storey }));
  const api = { modes: modeList, mode, setMode, cycle, active, legend, values, storeys, storey: () => V.storey, setStorey, explode: () => V.explode, setExplode, fx, setFx, probeAt, registerMode, dirty: markDirty, info, colourFor, offsetAtZ, layoutOk, render, lockRange, onFrame, describeTexel, texelValue, state, meta, setExtras, setRingsActive, keepAnimating, def: defOf, stub: false, BG };
  Object.assign(app.vision || (app.vision = {}), api); return app.vision;
}
