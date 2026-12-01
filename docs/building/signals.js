// SIMULATED radio signals in the house: mobile networks (4G / 5G), Wi-Fi, broadcast radio (FM, DAB+) and satellite navigation (GPS, Galileo).
// No DOM here. The user interface is signals-ui.js, the phone instrument phone.js.
//
// HONESTY. The page has NO measured coverage data and fetches none. Everything below is a SIMULATION made of simple, stated, physically motivated models
// and ASSUMED numbers: the transmitters are invented ("Network A / B / C", no real operator, no real site), their powers are plausible, the attenuation of
// building materials is a typical value of the engineering literature (ITU-R P.2040 style plane-wave figures, from memory, not quoted). Two parts are real
// computation: the satellite geometry (positions of a NOMINAL constellation at the page's date and time and the site's coordinates, DOP by linear
// algebra) and the straight rays through the house's own geometry (which walls, slabs, roof, windows and doors a path really crosses, each with its
// build-up from the services data, materials.byElement).
//
// Link budget (every link): received = EIRP - 10 log10(N_RE) [mobile only, power of one reference resource element] + device antenna gain
//   - free-space loss 32.45 + 20 log10(f MHz) + 20 log10(d km) - excess clutter (stated constant per link) - foliage of the garden trees on the path
//   - building entry loss + a deterministic +-2 dB fading from a spatial hash (repeatable, no per-frame randomness).
// Building entry loss: a ray from the receiver toward the transmitter against the house's meshes (open or not: visibility is ignored); every ELEMENT crossed
// once adds its loss: layered elements sum (specific attenuation dB/cm of the layer's material at that frequency x thickness / cos(incidence), capped at
// 4x) + an interface term + the rebar mesh of reinforced concrete; glazing, door leaves, window frames, PV modules and steel are flat dB per band
// (the data says which glass each window has). An open window or door removes its element's loss, a tilted one keeps 40 %. Floor: indoors the loss is
// never more than the best of four side-rays (+-40, +-80 degrees) plus a 12 dB detour penalty (diffraction and reflection through other openings) and
// never more than 50 dB.
//
// app.signals = { at(point, opts), map(quantity, storey), params(), setParams(), reset(), satellites(dateTime), skyMask(point), openPanel(), overlay(q) , ... }
// events: 'signals' {what: 'params' | 'invalidate' | 'map' | 'overlay' | 'reset'}
import * as THREE from 'three';
import { app } from './app.js';
import { L } from './i18n.js';

const V3 = THREE.Vector3;
const RAD = Math.PI / 180, DEG = 180 / Math.PI;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, k) => a + (b - a) * k;
const log10 = Math.log10;
const finite = v => Number.isFinite(v);
// rain rate of the weather layer (mm/h), 0 when there is none: it adds a small loss to the high bands (specific attenuation 0.0003 f_GHz^2.3 R^0.9 dB/km, and wet facades and foliage up to 1.5 dB)
function rainRate() { try { const w = app.weather && app.weather.active && app.weather.active() ? app.weather.now() : null; return w && w.precip > 0 && w.T > 1 ? w.precip : 0; } catch { return 0; } }
const rainPathDb = (fMHz, dKm, R) => (R > 0 ? 0.0003 * Math.pow(fMHz / 1000, 2.3) * Math.pow(R, 0.9) * dKm : 0);
const rainWetDb = (fMHz, R) => (R > 0 && fMHz >= 1700 ? Math.min(1.5, 0.35 * Math.sqrt(R)) * (0.5 + fMHz / 7000) : 0);

// ---------------------------------------------------------------- pure formulas (also used by the check)
export const fspl = (fMHz, dKm) => 32.45 + 20 * log10(fMHz) + 20 * log10(dKm);      // free-space path loss, dB
export const fieldStrengthFS = (erpKw, dKm) => 106.9 + 10 * log10(erpKw) - 20 * log10(dKm);   // dBuV/m, free space, 1 kW ERP at 1 km = 106.9
const EPS0 = 8.854187817e-12;
// attenuation constant of a lossy dielectric slab, dB per cm, at f MHz: eps_r and sigma = a f_GHz^b (ITU-R P.2040 style parameters)
export function alphaDbCm(c, fMHz) {
  if (!c || !c[1]) return 0;
  const w = 2 * Math.PI * fMHz * 1e6, sig = c[1] * Math.pow(fMHz / 1000, c[2]), tan = sig / (w * EPS0 * c[0]), k0 = w / 2.99792458e8;
  const a = k0 * Math.sqrt(c[0] / 2 * (Math.sqrt(1 + tan * tan) - 1));   // Np/m
  return a * 8.686 / 100;
}
// DOP of a set of satellites [{az, el}] (degrees, any frame that has the same convention): the 4x4 matrix G^T G inverted. null with fewer than 4 or a singular geometry
export function dopOf(sats) {
  if (!sats || sats.length < 4) return null;
  const N = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  for (const s of sats) {
    const el = s.el * RAD, az = s.az * RAD, g = [Math.cos(el) * Math.sin(az), Math.cos(el) * Math.cos(az), Math.sin(el), 1];
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) N[i][j] += g[i] * g[j];
  }
  const Q = inv4(N); if (!Q) return null;
  const q = i => Q[i][i];
  const h = q(0) + q(1), p = h + q(2), gd = p + q(3);
  if (!(h > 0) || !finite(gd)) return null;
  return { hdop: Math.sqrt(h), vdop: Math.sqrt(Math.max(0, q(2))), pdop: Math.sqrt(p), tdop: Math.sqrt(Math.max(0, q(3))), gdop: Math.sqrt(gd), n: sats.length };
}
function inv4(M) {   // Gauss-Jordan with partial pivoting
  const n = 4, A = M.map((r, i) => [...r, ...[0, 1, 2, 3].map(j => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    const d = A[c][c]; for (let j = 0; j < 2 * n; j++) A[c][j] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c]; if (f) for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[c][j]; }
  }
  return A.map(r => r.slice(n));
}

// ---------------------------------------------------------------- the assumed numbers
// Material electrical properties, ITU-R P.2040 style [eps_r, a, b] with sigma = a f_GHz^b S/m (typical engineering values, from memory). lwc, screed: assumed.
const DIEL = {
  concrete: [5.24, 0.0462, 0.7822], brick: [3.91, 0.0238, 0.16], lwc: [3.2, 0.02, 0.6], plaster: [2.73, 0.0085, 0.9395],
  wood: [1.99, 0.0047, 1.0718], chipboard: [2.58, 0.0217, 0.78], none: null,
};
// flat losses in dB at the anchor frequencies (MHz), log-frequency interpolation (typical values: coated glass 20 to 35 dB at 1.8 to 3.5 GHz, metal very high)
export const ANCHORS = [100, 800, 1800, 3500, 5500];
const FLAT0 = {
  'glass-plain-double': [0.5, 2, 3, 5, 6], 'glass-double-lowe': [1, 10, 20, 26, 30], 'glass-triple-lowe': [1.5, 14, 28, 34, 38],
  frame: [1, 4, 7, 10, 12], 'door-hollow': [0.3, 2, 3, 4, 5], 'door-insulated': [2, 12, 20, 26, 28], pv: [8, 25, 30, 32, 32],
  steel: [10, 35, 38, 40, 40], foil: [10, 30, 35, 38, 40], rebar: [0.5, 4, 6, 8, 10],
};
export const FLAT_LABELS = {
  'glass-plain-double': 'Plain double glazing', 'glass-double-lowe': 'Double glazing, low-e coating', 'glass-triple-lowe': 'Triple glazing, low-e coatings',
  frame: 'Window frame, timber and aluminium', 'door-hollow': 'Hollow-core interior door', 'door-insulated': 'Insulated door leaf, metal skin', pv: 'PV module (metal frame and cells)',
  steel: 'Steel (flue, stove)', foil: 'Foil-faced insulation or foil vapour barrier', rebar: 'Rebar mesh of reinforced concrete',
};
export const DIEL_LABELS = { concrete: 'Concrete, screed', brick: 'Brick, render, tiles', lwc: 'Lightweight concrete block', plaster: 'Plaster, plasterboard', wood: 'Timber, parquet', chipboard: 'OSB, chipboard', none: 'Insulation, membranes, air' };
const MAT_CLASS = [
  [/foil/, 'foil'], [/glass-triple/, 'glass-triple-lowe'], [/glass-double/, 'glass-double-lowe'], [/glass/, 'glass-plain-double'],
  [/pv-module/, 'pv'], [/stainless|stove-body|steel-s235|steel-galv|flashing|duct-galv|dish-alu|copper$/, 'steel'], [/aluminium/, 'frame'],
  [/insulation|underlay|vapour-barrier|bitumen|membrane|epdm|air|cable|pipe|pex|pvc|coax|water|chem|hearth|flue-ceramic/, 'none'],
  [/block-lightweight/, 'lwc'], [/concrete|screed|granite|paving|sealing-slurry/, 'concrete'], [/mortar|render|tile|mosaic|adhesive|grout|gravel|sand|soil|cement/, 'brick'],
  [/plaster|paint/, 'plaster'], [/osb/, 'chipboard'], [/timber|parquet|wood/, 'wood'], [/door-leaf-insulated/, 'door-insulated'], [/door-leaf-hollow/, 'door-hollow'],
];
const CAT_CLASS = { concrete: 'concrete', masonry: 'brick', 'mortar-plaster': 'plaster', timber: 'wood', insulation: 'none', 'membrane-sealing': 'none', roofing: 'brick', finishes: 'plaster', flooring: 'wood', glazing: 'glass-plain-double', metal: 'steel', photovoltaic: 'pv', flue: 'steel' };

export const DEFAULTS = () => ({
  rev: 0,
  fadingDb: 2,                        // amplitude of the deterministic spatial fading
  device: { gainDbi: -2 },            // hand-held antenna gain incl. hand and body
  detourDb: 12, floorCapDb: 50,       // multipath floor: side rays + this penalty; never more than this entry loss
  ifaceDb: { heavy: 3, light: 0.5 },  // interface (reflection) loss of a masonry/concrete element, of a light element
  foliageFactor: 1,                   // ITU-R P.833 style 0.2 f^0.3 d^0.6 (in leaf); 0 = no tree loss
  flatScale: {},                      // what-if: multiplier per flat material, e.g. {'glass-double-lowe': 0.5}
  simNetwork: 'A',                    // the network the phone's SIM is on
  networks: [
    { id: 'A', name: 'Network A', bearing: 45, distanceM: 2100, heightM: 35, clutterDb: 10, site: 'assumed mast at the edge of the town (tied to the landscape town)',
      bands: [
        { id: 'lte800', tech: '4G', mhz: 800, bwMhz: 10, nre: 600, eirpDbm: 58, rise: 8, load: 0.5, on: true },
        { id: 'lte1800', tech: '4G', mhz: 1800, bwMhz: 20, nre: 1200, eirpDbm: 60, rise: 10, load: 0.5, on: true },
        { id: 'nr700', tech: '5G', mhz: 700, bwMhz: 10, nre: 624, eirpDbm: 57, rise: 8, load: 0.4, on: true },
        { id: 'nr3600', tech: '5G', mhz: 3600, bwMhz: 100, nre: 3276, eirpDbm: 74, rise: 9, load: 0.3, on: true }] },
    { id: 'B', name: 'Network B', bearing: 100, distanceM: 2500, heightM: 40, clutterDb: 12, site: 'assumed mast on a field edge to the east',
      bands: [
        { id: 'lte800', tech: '4G', mhz: 800, bwMhz: 10, nre: 600, eirpDbm: 56, rise: 8, load: 0.4, on: true },
        { id: 'lte1800', tech: '4G', mhz: 1800, bwMhz: 20, nre: 1200, eirpDbm: 58, rise: 10, load: 0.6, on: true },
        { id: 'nr700', tech: '5G', mhz: 700, bwMhz: 10, nre: 624, eirpDbm: 56, rise: 8, load: 0.3, on: true }] },
    { id: 'C', name: 'Network C', bearing: 300, distanceM: 700, heightM: 25, clutterDb: 6, site: 'assumed lattice mast to the north-west, near the power line',
      bands: [
        { id: 'gsm900', tech: '2G', mhz: 900, bwMhz: 0.2, nre: 1, eirpDbm: 52, rise: 6, load: 0.5, on: true },
        { id: 'lte1800', tech: '4G', mhz: 1800, bwMhz: 20, nre: 1200, eirpDbm: 56, rise: 10, load: 0.5, on: true },
        { id: 'nr3600', tech: '5G', mhz: 3600, bwMhz: 100, nre: 3276, eirpDbm: 68, rise: 9, load: 0.2, on: true }] },
  ],
  mobile: {
    // bars from RSRP (4G, 5G) or RxLev (2G): >= first value gives 4 bars, second 3, third 2, fourth 1, else 0
    bars: { lte: [-85, -95, -105, -115], gsm: [-75, -85, -95, -104] },
    // the phone camps on the first band in this order whose RSRP is at least `select`; none: no service below `floor`
    select: { nr3600: -105, nr700: -112, lte1800: -110, lte800: -115, gsm900: -100 }, floorDbm: -120,
    nfDb: 7, scsKhz: { nr3600: 30, default: 15 }, snrCapDb: 25, eta: 0.6, overhead: 0.25, layers: { nr3600: 2, default: 2 },
    capMbps: { nr3600: 900, nr700: 120, lte1800: 150, lte800: 100, gsm900: 0.2 },
  },
  wifi: {
    eirp24: 20, eirp5: 23, n: 2.2, noise24: -92, noise5: -86, devGainDbi: -2, wallCapDb: 45, ssid: 'FZK-Home',
    bars: [-55, -65, -75, -85], bw24: 20, bw5: 80, streams: 2, eta: 0.6, cap24: 150, cap5: 600, prefer5Above: -72,
  },
  radio: {
    fm: { mhz: 98.2, erpKw: 50, bearing: 158.4, distanceM: 33200, excessDb: 15, portableDb: 10, stereo: 54, mono: 40, noisy: 28, name: 'Demo FM 98.2', fadeDb: 4 },
    dab: { mhz: 225.0, erpKw: 10, bearing: 85.6, distanceM: 10500, excessDb: 12, portableDb: 10, minDbuv: 58, cliffDb: 3, name: 'Demo DAB+ ensemble 11D', fadeDb: 3 },
  },
  gnss: {
    gps: true, galileo: true, maskDeg: 5, trackCn0: 28, cn0Horizon: 42, cn0Zenith: 47, uere: 5, multipathPerDb: 0.5, maxFixPdop: 20,
  },
});
let P = DEFAULTS();
const clone = o => JSON.parse(JSON.stringify(o));

// ---------------------------------------------------------------- the house: elements, build-ups, rays
let ELEM = null, MESHES = null, OWNER = new Map(), HBOX = null, BU = null, CATEG = null;
const rc = new THREE.Raycaster(), DOUBLE = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const STATS = { at: 0, rays: 0, maps: 0 };   // counters: nothing is computed before first use
export const stats = () => ({ ...STATS });
function mats() { return (app.systems && app.systems.materials) || null; }
function classOfMat(id) {
  for (const [re, c] of MAT_CLASS) if (re.test(id)) return c;
  const m = CATEG && CATEG.get(id); return (m && CAT_CLASS[m]) || 'plaster';
}
// the things of the services layer a ray loses signal in (flat losses, FLAT0): the PV modules on the roof, the wood stove and the flue up through the house and over the roof
const SVC_FLAT = { 'pv-module': 'pv', 'wood-stove': 'steel', chimney: 'steel', 'chimney-tee': 'steel', 'chimney-cap': 'steel' };
const indexSig = () => [!!app.svc, !!(app.roofWindow && app.roofWindow.objects)].join();
let ELEM_SIG = '';
function indexHouse() {
  if (ELEM && ELEM_SIG === indexSig()) return ELEM;   // built again once the services layer or the roof window has come (they start after the house)
  ELEM_SIG = indexSig(); ELEM = new Map(); MESHES = []; OWNER = new Map();
  const m = mats(); BU = new Map(); CATEG = new Map();
  if (m) { for (const b of m.buildUps || []) BU.set(b.id, b); for (const c of m.catalogue || []) CATEG.set(c.id, c.category); }
  const byEl = (m && m.byElement) || {};
  app.house.updateMatrixWorld(true);
  const box = new THREE.Box3();
  for (const n of app.graph.nodes) {
    if (n.k === 'Space' || n.c === 'IfcOpeningElement') continue;
    const o = app.meshByGuid.get(n.n); if (!o) continue;
    const be = byEl[n.n], bid = be && be.buildUps && be.buildUps[0];
    const el = { guid: n.n, cls: n.c, name: n.l, buildUp: bid || null, bu: bid ? BU.get(bid) : null, materials: (be && be.materials) || [], opening: null };
    ELEM.set(n.n, el);
    o.traverse(x => { if (x.isMesh) { MESHES.push(x); OWNER.set(x, el); } });
    box.expandByObject(o);
  }
  for (const op of (app.systems && app.systems.openings) || []) { const e = ELEM.get(op.guid); if (e) e.opening = op; }
  if (app.svc && app.svc.nodes) for (const t of app.svc.nodes) {
    const key = SVC_FLAT[t.d && t.d.type]; if (!key || !t.meshes || !t.meshes.length) continue;
    const el = { guid: t.id, cls: 'service:' + t.d.type, name: t.d.label || t.id, buildUp: null, bu: null, materials: [], opening: null, flat: key };
    ELEM.set(t.id, el); for (const m of t.meshes) if (m.isMesh) { MESHES.push(m); OWNER.set(m, el); box.expandByObject(m); }
  }
  // the roof window's pane: glass while it is closed, a hole in every open state (the roof itself has the real hole cut round it)
  const rw = app.roofWindow && app.roofWindow.objects && app.roofWindow.objects.glass;
  if (rw) { const g = JSON.stringify((app.systems && app.systems.roofWindow && (app.systems.roofWindow.glazing || app.systems.roofWindow.glass)) || ''); const el = { guid: 'roof-window', cls: 'IfcWindow', name: 'Roof window', buildUp: null, bu: null, materials: [], opening: null, flat: /triple/i.test(g) ? 'glass-triple-lowe' : 'glass-double-lowe', roofWindow: true }; ELEM.set(el.guid, el); MESHES.push(rw); OWNER.set(rw, el); }
  HBOX = box.expandByScalar(0.3);
  return ELEM;
}
export const houseBox = () => { indexHouse(); return HBOX.clone(); };
const isGlass = mesh => { const u = mesh.userData || {}; return u.role === 'glass' || /glass|glas|pane|scheibe/i.test(mesh.name || ''); };

// the straight ray from o along d (unit) for `far` metres against the house: the elements crossed, nearest first, each once
function trace(o, d, far) {
  indexHouse(); STATS.rays++;
  rc.set(o, d); rc.far = far;
  if (!rc.ray.intersectsBox(HBOX)) return [];
  // the house's materials are mostly single-sided (a glass pane is one plane facing out): for the ray both faces count, so the materials are swapped for a double-sided one for the cast
  for (const m of MESHES) { m.__rcm = m.material; m.material = Array.isArray(m.__rcm) ? m.__rcm.map(() => DOUBLE) : DOUBLE; }
  let hs; try { hs = rc.intersectObjects(MESHES, false); } finally { for (const m of MESHES) { m.material = m.__rcm; m.__rcm = null; } }
  const out = [], seen = new Map();
  for (const h of hs) {
    const el = OWNER.get(h.object); if (!el) continue;
    let r = seen.get(el.guid);
    const nrm = h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : null, cosI = nrm ? Math.abs(nrm.dot(d)) : 0.7;
    if (!r) { r = { el, dist: h.distance, cosI, glass: false }; seen.set(el.guid, r); out.push(r); }
    if (isGlass(h.object)) { r.glass = true; if (cosI > 0.05) r.cosI = cosI; }
  }
  return out;
}

function interp(arr, fMHz) {
  const lf = log10(fMHz);
  if (fMHz <= ANCHORS[0]) return arr[0];
  if (fMHz >= ANCHORS[ANCHORS.length - 1]) return arr[arr.length - 1];
  for (let i = 0; i < ANCHORS.length - 1; i++) {
    if (fMHz <= ANCHORS[i + 1]) { const a = log10(ANCHORS[i]), b = log10(ANCHORS[i + 1]); return lerp(arr[i], arr[i + 1], (lf - a) / (b - a)); }
  }
  return arr[arr.length - 1];
}
export function flatDb(key, fMHz) { const a = FLAT0[key]; if (!a) return 0; const k = P.flatScale[key]; return interp(a, fMHz) * (k == null ? 1 : k); }
export const flatTable = () => Object.fromEntries(Object.keys(FLAT0).map(k => [k, ANCHORS.map(f => +flatDb(k, f).toFixed(1))]));
export const dielTable = () => Object.fromEntries(Object.keys(DIEL).filter(k => DIEL[k]).map(k => [k, [800, 1800, 3500, 5500].map(f => +alphaDbCm(DIEL[k], f).toFixed(3))]));

function openFactor(el) {
  if (!el.opening) return 1;
  let st = null, o = 0;
  try { st = app.getState(el.guid); o = app.openness ? app.openness(el.guid) : (st === 'open' ? 1 : 0); } catch { return 1; }
  if (st === 'open') return clamp(1 - o, 0, 1);
  if (st === 'tilted') return 0.4;
  return 1;
}
// the loss of one crossed element at f MHz: {db, note}
function elementLoss(r, fMHz) {
  const el = r.el;
  if (el.roofWindow) { let st = 'closed'; try { st = app.roofWindow.state(); } catch { /* closed */ } return st === 'closed' ? { db: flatDb(el.flat, fMHz), note: el.flat } : { db: 0, note: 'open' }; }
  if (el.flat) return { db: flatDb(el.flat, fMHz), note: el.flat };   // a thing of the services layer: PV module, stove, flue
  const f = openFactor(el);
  if (f <= 0) return { db: 0, note: 'open' };
  const bu = el.bu;
  let db = 0, note = '';
  if (el.cls === 'IfcWindow' || (el.cls === 'IfcDoor' && /terrace/.test(el.buildUp || ''))) {
    const gl = bu && bu.layers.find(l => /glass/.test(l.material)), key = gl ? classOfMat(gl.material) : 'glass-plain-double';
    if (r.glass || !bu) { db = flatDb(key, fMHz); note = gl ? gl.material : key; } else { db = flatDb('frame', fMHz); note = 'frame'; }
  } else if (el.cls === 'IfcDoor') {
    const lf = bu && bu.layers[0] ? classOfMat(bu.layers[0].material) : 'door-hollow';
    db = flatDb(/door-/.test(lf) ? lf : 'door-hollow', fMHz); note = lf;
  } else if (bu) {
    const path = 1 / Math.max(r.cosI, 0.25); let heavy = false; const parts = [];
    for (const L of bu.layers) {
      const c = classOfMat(L.material); if (c === 'none') continue;
      if (FLAT0[c]) { const d = flatDb(c, fMHz); db += d; parts.push(c); continue; }
      const w = L.areaFraction != null ? L.areaFraction : (L.inUValue === false ? 0.12 : 1);
      const a = alphaDbCm(DIEL[c], fMHz) * L.thicknessM * 100 * path * w;
      db += a; if (a > 0.05) parts.push(L.material.replace(/^mat-/, ''));
      if (c === 'concrete' || c === 'lwc' || c === 'brick') heavy = true;
      if (/concrete-rc/.test(L.material)) db += flatDb('rebar', fMHz);
    }
    db += heavy ? P.ifaceDb.heavy : P.ifaceDb.light; note = parts.join(' + ');
  } else return { db: 0, note: 'ignored' };
  return { db: db * f, note };
}
function lossOf(hits, fMHz, maxDist = Infinity) {
  let db = 0; const list = [];
  for (const r of hits) {
    if (r.dist > maxDist) continue;
    const e = elementLoss(r, fMHz); if (e.db > 0.05) { db += e.db; list.push({ guid: r.el.guid, name: r.el.name, cls: r.el.cls, buildUp: r.el.buildUp, db: +e.db.toFixed(1), note: e.note }); }
    else if (e.note === 'open') list.push({ guid: r.el.guid, name: r.el.name, cls: r.el.cls, buildUp: r.el.buildUp, db: 0, note: 'open' });
  }
  return { db, list };
}
// the garden trees of the scenery as ellipsoid crowns
function crowns() {
  const L = app.scenery_layout; if (!L || !L.garden || P.foliageFactor <= 0) return [];
  if (app.scenery && app.scenery.on && !app.scenery.on()) return [];
  if (app.land && app.land.crowns && app.land.adopted) { const lc = app.land.crowns(); if (lc.length) return lc; }   // the land layer: the crowns as they are grown today, with the weight of their foliage (w)
  return L.garden.map(g => { const A = g.k === 'A'; return { x: g.x, y: g.y, z: (A ? 2.9 : 3.0) * g.s, ax: (A ? 1.7 : 1.2) * g.s, az: (A ? 1.65 : 2.1) * g.s }; });
}
function chordInCrowns(o, d, far) {
  let tot = 0;
  for (const c of crowns()) {
    const ox = (o.x - c.x) / c.ax, oy = (o.y - c.y) / c.ax, oz = (o.z - c.z) / c.az, dx = d.x / c.ax, dy = d.y / c.ax, dz = d.z / c.az;
    const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, k = ox * ox + oy * oy + oz * oz - 1, disc = b * b - a * k;
    if (disc <= 0) continue; const sq = Math.sqrt(disc), t1 = (-b - sq) / a, t2 = (-b + sq) / a;
    const s = Math.max(0, t1), e = Math.min(far, t2); if (e > s) tot += (e - s) * (c.w == null ? 1 : c.w);
  }
  return tot;
}
const foliageDb = (chordM, fMHz) => (chordM > 0 ? Math.min(20, 0.2 * Math.pow(fMHz, 0.3) * Math.pow(chordM, 0.6)) * P.foliageFactor : 0);

// the spatial fading: smooth value noise on a 1.4 m lattice, deterministic (+-amp dB)
function hash3(i, j, k, s) { let a = (Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263) + Math.imul(k | 0, 2147483629) + Math.imul(s | 0, 1274126177)) >>> 0; a = Math.imul(a ^ (a >>> 13), 1274126177) >>> 0; return ((a ^ (a >>> 16)) >>> 0) / 4294967296; }
export function fading(x, y, z, seed, amp, scale = 1.4) {
  if (!amp) return 0;
  const u = x / scale, v = y / scale, i = Math.floor(u), j = Math.floor(v), fx = u - i, fy = v - j, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy), k = Math.round(z * 2);
  const h = (a, b) => hash3(i + a, j + b, k, seed);
  const n = lerp(lerp(h(0, 0), h(1, 0), sx), lerp(h(0, 1), h(1, 1), sx), sy);
  return (n * 2 - 1) * amp;
}

// ---------------------------------------------------------------- the site: where is north, where are the transmitters
const northAz = () => (app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0;
function origin() {
  const li = app.landscape && app.landscape.info && app.landscape.info();
  if (li && li.origin) return new V3(li.origin[0], li.origin[1], 0);
  const b = app.houseBox; return b ? new V3((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, 0) : new V3(5.5, 5, 0);
}
// a compass bearing (degrees clockwise from true north) to a unit vector in the model frame
export function dirOf(bearingDeg, elDeg = 0) { const th = (bearingDeg + northAz()) * RAD, ce = Math.cos(elDeg * RAD); return new V3(Math.sin(th) * ce, Math.cos(th) * ce, Math.sin(elDeg * RAD)); }
export const bearingOfDir = d => (((Math.atan2(d.x, d.y) * DEG - northAz()) % 360) + 360) % 360;
function sitePos(bearing, distM, h) { const d = dirOf(bearing), o = origin(); return new V3(o.x + d.x * distM, o.y + d.y * distM, h); }
function landscapePlace(id) { try { const l = app.landscape && app.landscape.info(); return l && l.places.find(p => p.id === id) || null; } catch { return null; } }
let tied = false;
function tieLandscape() {   // once: the town edge and the transmitters of the far landscape give the assumed bearings (the user can edit them afterwards)
  if (tied) return; tied = true;
  const town = landscapePlace('karlsruhe'), tx = landscapePlace('transmitter'), kr = landscapePlace('kraichgau'), D = DEFAULTS();
  if (town) { const a = D.networks[0]; a.bearing = town.bearingDeg; a.distanceM = Math.max(600, town.distanceM - 720); P.networks[0].bearing = a.bearing; P.networks[0].distanceM = a.distanceM; DEF_TIED.A = [a.bearing, a.distanceM]; }
  if (tx) { P.radio.fm.bearing = tx.bearingDeg; P.radio.fm.distanceM = tx.distanceM; DEF_TIED.fm = [tx.bearingDeg, tx.distanceM]; }
  if (kr) { P.radio.dab.bearing = kr.bearingDeg; P.radio.dab.distanceM = kr.distanceM; DEF_TIED.dab = [kr.bearingDeg, kr.distanceM]; }
}
const DEF_TIED = {};

// ---------------------------------------------------------------- places: where a receiver is
function polyIn(poly, x, y) { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
export function roomAt(x, y, z) {
  const rs = (app.systems && app.systems.rooms) || [];
  for (const r of rs) if (polyIn(r.polygon, x, y) && z >= r.z0 - 0.3 && z <= r.z1 + 0.4) return r;
  return null;
}
export const storeysInfo = () => { const rs = (app.systems && app.systems.rooms) || []; const o = new Map(); for (const r of rs) { const s = o.get(r.storey) || { storey: r.storey, z0: r.z0, z1: r.z1, rooms: [] }; s.rooms.push(r); s.z0 = Math.min(s.z0, r.z0); s.z1 = Math.max(s.z1, r.z1); o.set(r.storey, s); } return [...o.values()].sort((a, b) => a.storey - b.storey); };
const toV = p => (p instanceof V3 ? p.clone() : Array.isArray(p) ? new V3(p[0], p[1], p[2]) : new V3(p.x, p.y, p.z));

// ---------------------------------------------------------------- satellites (nominal constellations, real geometry)
const MU = 3.986004418e14, J2000 = 946728000000, ERA0 = 0.7790572732640, ERAR = 1.00273781191135448;
const CONS = {
  gps: { name: 'GPS', prefix: 'G', periodS: 43082.045, incl: 55, planes: 6, perPlane: 4, raan0: 0, raanStep: 60, phasePlane: 30, u0: 0 },          // Walker 24/6/2 (nominal, not the real almanac)
  galileo: { name: 'Galileo', prefix: 'E', periodS: 50682, incl: 56, planes: 3, perPlane: 8, raan0: 0, raanStep: 120, phasePlane: 15, u0: 7 },     // Walker 24/3/1
};
let SAT_CACHE = { key: '', list: null };
function parseTime(v) { if (typeof v === 'number') return v; const m = /^(\d{1,2}):(\d{2})/.exec(String(v)); return m ? +m[1] + +m[2] / 60 : parseFloat(v); }
export function utcOf(dt) {
  if (dt == null) { const g = app.sun.get(); return app.sun.utcMs(g.date, g.time); }
  if (dt instanceof Date) return dt.getTime();
  if (typeof dt === 'number') return dt;
  if (typeof dt === 'string') { const t = Date.parse(dt); if (isNaN(t)) throw new Error('cannot read the date-time "' + dt + '": give an ISO text with an offset, or {date, time}.'); return t; }
  if (dt && dt.date != null) return app.sun.utcMs(dt.date, parseTime(dt.time ?? 12));
  throw new Error('give a Date, milliseconds, an ISO text with an offset or {date, time}.');
}
function siteGeo() { const s = app.sun.site, e = (app.systems && app.systems.site && app.systems.site.elevationM) || 110; return { lat: s.latitude, lon: s.longitude, h: e }; }
function ecefOfSite(g) {
  const a = 6378137, f = 1 / 298.257223563, e2 = f * (2 - f), la = g.lat * RAD, lo = g.lon * RAD, N = a / Math.sqrt(1 - e2 * Math.sin(la) ** 2);
  return [(N + g.h) * Math.cos(la) * Math.cos(lo), (N + g.h) * Math.cos(la) * Math.sin(lo), (N * (1 - e2) + g.h) * Math.sin(la)];
}
// every satellite of the nominal constellations at the time, as seen from the site: [{id, system, az (true north, degrees), el, dir:[x,y,z] model frame}]
export function satellites(dt) {
  const utc = utcOf(dt), g = siteGeo(), key = Math.round(utc / 1000) + '|' + g.lat + '|' + g.lon + '|' + northAz() + '|' + P.gnss.gps + '|' + P.gnss.galileo;
  if (SAT_CACHE.key === key) return SAT_CACHE.list;
  const out = [], du = (utc - J2000) / 86400000, era = 2 * Math.PI * ((ERA0 + ERAR * du) % 1), ce = Math.cos(era), se = Math.sin(era);
  const o = ecefOfSite(g), la = g.lat * RAD, lo = g.lon * RAD;
  const E = [-Math.sin(lo), Math.cos(lo), 0], N = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)], U = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  for (const key2 of ['gps', 'galileo']) {
    if (!P.gnss[key2]) continue;
    const C = CONS[key2], n = 2 * Math.PI / C.periodS, a = Math.cbrt(MU / (n * n)), inc = C.incl * RAD, dt_s = (utc - J2000) / 1000;
    let idx = 0;
    for (let p = 0; p < C.planes; p++) for (let j = 0; j < C.perPlane; j++) {
      idx++;
      const raan = (C.raan0 + C.raanStep * p) * RAD, u = (C.u0 + 360 / C.perPlane * j + C.phasePlane * p) * RAD + n * dt_s;
      const cu = Math.cos(u), su = Math.sin(u), cO = Math.cos(raan), sO = Math.sin(raan), ci = Math.cos(inc), si = Math.sin(inc);
      const xi = a * (cu * cO - su * ci * sO), yi = a * (cu * sO + su * ci * cO), zi = a * su * si;
      const x = ce * xi + se * yi, y = -se * xi + ce * yi, z = zi;   // ECI -> ECEF: rotation by the Earth rotation angle
      const r = [x - o[0], y - o[1], z - o[2]], e = r[0] * E[0] + r[1] * E[1] + r[2] * E[2], nn = r[0] * N[0] + r[1] * N[1] + r[2] * N[2], uu = r[0] * U[0] + r[1] * U[1] + r[2] * U[2];
      const rho = Math.hypot(e, nn, uu), el = Math.asin(uu / rho) * DEG, az = ((Math.atan2(e, nn) * DEG) + 360) % 360;
      const d = dirOf(az, el);
      out.push({ id: C.prefix + String(idx).padStart(2, '0'), system: C.name, az: +az.toFixed(3), el: +el.toFixed(3), rangeKm: Math.round(rho / 1000), dir: [d.x, d.y, d.z] });
    }
  }
  SAT_CACHE = { key, list: out };
  return out;
}

// ---------------------------------------------------------------- the links
function stateSig() {
  const parts = [P.rev];
  for (const op of (app.systems && app.systems.openings) || []) { try { parts.push(app.getState(op.guid)); } catch { parts.push('?'); } }
  parts.push(Math.round(rainRate()), wifiLiveSig(), northAz().toFixed(1), (app.scenery && app.scenery.on && app.scenery.on()) ? 1 : 0, app.land && app.land.rev ? app.land.rev() : 0);
  return parts.join(',');
}
let CHAN = { sig: '', v: 0 };
export const signature = () => stateSig();

const SIDE = [40, -40, 80, -80];
function rotZ(d, deg) { const c = Math.cos(deg * RAD), s = Math.sin(deg * RAD); return new V3(d.x * c - d.y * s, d.x * s + d.y * c, d.z).normalize(); }
// building entry loss + foliage along the path from p toward the unit direction d, `far` metres, for a given frequency; hits are cached by the caller
function farLink(ctx, p, d, fMHz, withFloor = true) {
  const kd = d.x.toFixed(4) + ',' + d.y.toFixed(4) + ',' + d.z.toFixed(4);
  const hit = (dd, k) => { const key = k; let h = ctx.rays.get(key); if (!h) { h = trace(p, dd, 60); ctx.rays.set(key, h); ctx.nrays++; } return h; };
  const direct = lossOf(hit(d, kd), fMHz);
  let via = 'direct', db = direct.db, list = direct.list;
  if (withFloor && db > P.detourDb) {
    let best = null;
    for (const a of SIDE) { const dd = rotZ(d, a), l = lossOf(hit(dd, kd + '@' + a), fMHz); if (!best || l.db < best.db) best = l; }
    if (best && best.db + P.detourDb < db) { db = best.db + P.detourDb; via = 'detour'; list = best.list; }
    if (db > P.floorCapDb) { db = P.floorCapDb; via = 'floor'; }
  }
  const chord = chordInCrowns(p, d, 60);
  return { db, list, via, treeDb: foliageDb(chord, fMHz), chord };
}
const newCtx = () => ({ rays: new Map(), nrays: 0 });

function bandNoiseDbm(net, b) {   // noise + interference per resource element, dBm
  const scs = (P.mobile.scsKhz[b.id] || P.mobile.scsKhz.default) * 1000;
  if (b.tech === '2G') { const n = -174 + 10 * log10(200000) + P.mobile.nfDb; return n + 10 * log10(1 + Math.pow(10, b.rise / 10) * b.load); }
  const n = -174 + 10 * log10(scs) + P.mobile.nfDb;
  return n + 10 * log10(1 + Math.pow(10, b.rise / 10) * b.load);
}
export function barsOf(tech, dbm) { const th = tech === '2G' ? P.mobile.bars.gsm : P.mobile.bars.lte; return dbm >= th[0] ? 4 : dbm >= th[1] ? 3 : dbm >= th[2] ? 2 : dbm >= th[3] ? 1 : 0; }
function mbpsOf(net, b, rsrp, sinr) {
  if (b.tech === '2G') return rsrp >= -104 ? 0.1 : 0;
  const M = P.mobile, snr = Math.min(sinr, M.snrCapDb);
  if (snr < -8) return 0;
  const layers = M.layers[b.id] || M.layers.default;
  const r = b.bwMhz * M.eta * layers * log10(1 + Math.pow(10, snr / 10)) / log10(2) * (1 - M.overhead) * (1 - b.load * 0.5);
  return Math.min(r, M.capMbps[b.id] ?? 150);
}

// one network at p: [{band..., rsrp, sinr, bars, mbps, terms}]
function mobileNet(ctx, p, net, opts) {
  const T = sitePos(net.bearing, net.distanceM, net.heightM), v = T.clone().sub(p), dKm = v.length() / 1000, d = v.normalize();
  const out = [];
  for (const b of net.bands) {
    const f = b.mhz, fs = fspl(f, dKm), lk = farLink(ctx, p, d, f);
    const fade = opts.fading === false ? 0 : fading(p.x, p.y, p.z, f + net.id.charCodeAt(0), P.fadingDb);
    const R = rainRate(), rain = rainPathDb(f, dKm, R) + (lk.list.length || lk.chord > 0 ? rainWetDb(f, R) : 0);
    const terms = { eirp: b.eirpDbm, nre: +(10 * log10(b.nre)).toFixed(2), dev: P.device.gainDbi, fspl: +fs.toFixed(2), clutter: net.clutterDb, tree: +lk.treeDb.toFixed(2), building: +lk.db.toFixed(2), rain: +rain.toFixed(2), fade: +fade.toFixed(2) };
    const rsrp = b.eirpDbm - 10 * log10(b.nre) + P.device.gainDbi - fs - net.clutterDb - lk.treeDb - lk.db - rain + fade;
    const noise = bandNoiseDbm(net, b), sinr = rsrp - noise;
    out.push({ network: net.id, id: b.id, tech: b.tech, mhz: f, bwMhz: b.bwMhz, on: b.on !== false, rsrp: +rsrp.toFixed(1), sinr: +sinr.toFixed(1), bars: barsOf(b.tech, rsrp), mbps: 0, via: lk.via, crosses: lk.list, terms, distanceKm: +dKm.toFixed(3) });
    const o = out[out.length - 1]; o.mbps = o.on ? +mbpsOf(net, b, rsrp, sinr).toFixed(1) : 0;
  }
  return out;
}
function serving(net, bands) {
  const sel = P.mobile.select;
  for (const id of ['nr3600', 'nr700', 'lte1800', 'lte800', 'gsm900']) {
    const b = bands.find(x => x.id === id && x.on); if (!b) continue;
    if (b.rsrp >= sel[id] && (b.tech === '2G' || b.sinr >= -3)) return b;
  }
  const alive = bands.filter(x => x.on).sort((a, b) => b.rsrp - a.rsrp)[0];
  if (alive && alive.rsrp >= P.mobile.floorDbm) return { ...alive, weak: true };
  return null;
}
export const techLabel = b => (!b ? 'no service' : b.tech === '5G' ? '5G' : b.tech === '4G' ? '4G' : '2G');

// Wi-Fi
const wifiNodes = () => ((app.systems && app.systems.nodes) || []).filter(n => n.type === 'access-point');
function live(id) { try { return !!(app.svc && app.svc.isLive(id)); } catch { return false; } }
const stateOn = id => { try { const v = app.getState(id); return v == null || v === 'on'; } catch { return true; } };
// What the data says: a cut street telephone line (street-telecom off) takes the router, the switch and both access points "off the network" (they are not live),
// the router off or a power cut takes them off too. For the radio the difference matters: with the line cut the access points are still POWERED and keep
// their Wi-Fi (no internet); with the router off, a switch off or no power there is no Wi-Fi at all. So: powered = live, or only the street line is gone.
export function uplinkState() {
  const has = id => !!(app.svc && app.svc.has && app.svc.has(id));
  const routerLive = live('router'), street = has('street-telecom') ? live('street-telecom') : true, ntp = has('ntp-copper') ? live('ntp-copper') : true;
  const power = has('grid-connection') ? live('grid-connection') : true;
  return { routerLive, street, ntp, power, internet: routerLive && street && ntp };
}
function wifiLiveSig() { try { return [live('router'), ...wifiNodes().map(n => live(n.id)), app.svc && app.svc.has('street-telecom') ? live('street-telecom') : 1].join(''); } catch { return ''; } }
function apPowered(n) {
  if (live(n.id)) return true;
  const u = uplinkState();
  return !u.street && u.power && stateOn('router') && stateOn('net-switch') && stateOn(n.id);
}
function wifiAt(ctx, p, opts) {
  const W = P.wifi, aps = [], up = uplinkState();
  for (const n of wifiNodes()) {
    const pw = apPowered(n), A = new V3(n.p[0], n.p[1], n.p[2]), v = A.clone().sub(p), dist = Math.max(0.5, v.length()), d = v.clone().normalize();
    const hits = trace(p, d, dist); ctx.nrays++;
    const row = { id: n.id, name: n.label, nameL: L(n), powered: pw, live: live(n.id), distance: +dist.toFixed(1), bands: [] };
    for (const [band, f, eirp, noise, bw, cap] of [['2.4', 2440, W.eirp24, W.noise24, W.bw24, W.cap24], ['5', 5500, W.eirp5, W.noise5, W.bw5, W.cap5]]) {
      const walls = lossOf(hits, f, dist - 0.05), wl = Math.min(walls.db, W.wallCapDb);
      const pl = 20 * log10(f) - 28 + 10 * W.n * log10(dist);   // 20 log f(MHz) - 28 = FSPL at 1 m
      const fade = opts.fading === false ? 0 : fading(p.x, p.y, p.z, f + n.id.length, P.fadingDb * 1.5);
      const rssi = eirp + W.devGainDbi - pl - wl + fade, snr = rssi - noise;
      const mbps = Math.min(cap, W.eta * bw * W.streams * log10(1 + Math.pow(10, clamp(snr, -10, 35) / 10)) / log10(2) * (snr > 2 ? 1 : 0));
      const bars = rssi >= W.bars[0] ? 4 : rssi >= W.bars[1] ? 3 : rssi >= W.bars[2] ? 2 : rssi >= W.bars[3] ? 1 : 0;
      row.bands.push({ band, mhz: f, rssi: +rssi.toFixed(1), snr: +snr.toFixed(1), bars: pw ? bars : 0, mbps: pw ? +mbps.toFixed(0) : 0, wallDb: +wl.toFixed(1), crosses: walls.list, ssid: W.ssid + '-' + band });
    }
    aps.push(row);
  }
  // the phone's choice: the strongest powered band, 5 GHz preferred when it is good enough
  let best = null;
  for (const a of aps) if (a.powered) for (const b of a.bands) {
    if (b.rssi < -90) continue;
    const score = b.rssi + (b.band === '5' && b.rssi >= W.prefer5Above ? 30 : 0);
    if (!best || score > best.score) best = { score, ap: a, band: b };
  }
  const internet = !!best && up.internet;
  return { aps, serving: best ? { ap: best.ap.id, name: best.ap.nameL, band: best.band.band, ssid: best.band.ssid, rssi: best.band.rssi, bars: best.band.bars, mbps: best.band.mbps, internet, why: internet ? '' : (!up.street ? 'The street telephone line is cut' : !up.routerLive ? 'The router is off' : 'No uplink') } : null, uplink: up };
}

// broadcast radio
function radioAt(ctx, p, opts) {
  const out = {}, R = P.radio;
  for (const key of ['fm', 'dab']) {
    const r = R[key], T = sitePos(r.bearing, r.distanceM, 0), v = T.clone().sub(p), dKm = r.distanceM / 1000, d = v.clone().setZ(0).normalize().add(new V3(0, 0, 0.001)).normalize();
    const lk = farLink(ctx, p, d, r.mhz), fs = fieldStrengthFS(r.erpKw, dKm);
    const fade = opts.fading === false ? 0 : fading(p.x, p.y, p.z, key === 'fm' ? 11 : 12, r.fadeDb, 1.1);
    const e = fs - r.excessDb - r.portableDb - lk.treeDb - lk.db + fade, terms = { fs: +fs.toFixed(1), excess: r.excessDb, portable: r.portableDb, tree: +lk.treeDb.toFixed(1), building: +lk.db.toFixed(1), fade: +fade.toFixed(1) };
    if (key === 'fm') {
      const q = e >= r.stereo ? 'stereo' : e >= r.mono ? 'mono' : e >= r.noisy ? 'noisy' : 'none';
      out.fm = { name: r.name, mhz: r.mhz, fieldDbuvm: +e.toFixed(1), quality: q, terms, crosses: lk.list, via: lk.via, margin: +(e - r.stereo).toFixed(1) };
    } else {
      const m = e - r.minDbuv, q = m >= r.cliffDb ? 'fine' : m >= -r.cliffDb ? 'dropouts' : 'none';
      out.dab = { name: r.name, mhz: r.mhz, fieldDbuvm: +e.toFixed(1), quality: q, terms, crosses: lk.list, via: lk.via, margin: +m.toFixed(1), dropoutPct: Math.round(100 * clamp((r.cliffDb - m) / (2 * r.cliffDb), 0, 1)) };
    }
  }
  return out;
}

// satellite navigation
const GNSS_FREQ = 1575.42;
function gnssAt(ctx, p, opts) {
  const G = P.gnss, sats = satellites(opts.dateTime), res = [];
  for (const s of sats) {
    if (s.el < G.maskDeg) { res.push({ id: s.id, system: s.system, az: s.az, el: s.el, visible: false, tracked: false, cn0: null, lossDb: null }); continue; }
    const d = new V3(...s.dir), hits = trace(p, d, 60); ctx.nrays++;
    const l = lossOf(hits, GNSS_FREQ), tree = foliageDb(chordInCrowns(p, d, 60), GNSS_FREQ), open = G.cn0Horizon + (G.cn0Zenith - G.cn0Horizon) * Math.sin(s.el * RAD);
    const cn0 = open - Math.min(l.db, 60) - tree + (opts.fading === false ? 0 : fading(p.x, p.y, p.z, s.id.charCodeAt(1) * 7 + s.id.charCodeAt(2), 1.0, 0.8));
    res.push({ id: s.id, system: s.system, az: s.az, el: s.el, visible: true, tracked: cn0 >= G.trackCn0, cn0: +cn0.toFixed(1), lossDb: +(l.db + tree).toFixed(1), crosses: l.list });
  }
  const vis = res.filter(x => x.visible), trk = res.filter(x => x.tracked);
  const dop = dopOf(trk);
  const meanLoss = trk.length ? trk.reduce((a, s) => a + s.lossDb, 0) / trk.length : 0, uere = Math.hypot(G.uere, G.multipathPerDb * meanLoss);
  const fix = !!dop && trk.length >= 4 && dop.pdop <= G.maxFixPdop;
  return { sats: res, visible: vis.length, tracked: trk.length, dop: dop ? Object.fromEntries(Object.entries(dop).map(([k, v]) => [k, +v.toFixed(2)])) : null, fix, uere: +uere.toFixed(1),
    errH: fix ? +(uere * dop.hdop).toFixed(1) : null, errV: fix ? +(uere * dop.vdop).toFixed(1) : null, quality: !fix ? 'none' : dop.hdop <= 2 && trk.length >= 8 ? 'good' : 'poor', meanLossDb: +meanLoss.toFixed(1), utc: utcOf(opts.dateTime) };
}

// ---------------------------------------------------------------- at(point)
const AT_CACHE = new Map();
function describePlace(p) {
  const r = roomAt(p.x, p.y, p.z);
  return { room: r ? r.label : null, roomId: r ? r.guid : null, storey: r ? r.storey : null, indoors: !!r };
}
// at(point | [x,y,z] | {x,y,z}, {what:['mobile','wifi','radio','gnss'], fading:false, dateTime, noCache}) -> everything the receiver sees (SIMULATED)
export function at(point, opts = {}) {
  tieLandscape();
  const p = toV(point), what = opts.what || ['mobile', 'wifi', 'radio', 'gnss'];
  indexHouse(); app.house.updateMatrixWorld(true);
  const key = [p.x.toFixed(1), p.y.toFixed(1), p.z.toFixed(1), what.join(), opts.fading === false ? 0 : 1, stateSig(), what.includes('gnss') ? Math.round(utcOf(opts.dateTime) / 30000) : 0].join('|');
  if (!opts.noCache && AT_CACHE.has(key)) { const c = AT_CACHE.get(key); AT_CACHE.delete(key); AT_CACHE.set(key, c); return c; }
  STATS.at++;
  const ctx = newCtx(), t0 = performance.now(), res = { point: [+p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2)], ...describePlace(p), simulated: true };
  if (what.includes('mobile')) {
    res.mobile = P.networks.filter(n => !opts.networks || opts.networks.includes(n.id)).map(net => { const bands = mobileNet(ctx, p, net, opts), sv = serving(net, bands); return { id: net.id, name: net.name, bearing: net.bearing, distanceM: net.distanceM, bands, serving: sv, tech: techLabel(sv), bars: sv ? barsOf(sv.tech, sv.rsrp) : 0, weak: !!(sv && sv.weak), bestBars: Math.max(0, ...bands.filter(b => b.on).map(b => b.bars)) }; });
    res.sim = res.mobile.find(n => n.id === P.simNetwork) || res.mobile[0];
  }
  if (what.includes('wifi')) res.wifi = wifiAt(ctx, p, opts);
  if (what.includes('radio')) res.radio = radioAt(ctx, p, opts);
  if (what.includes('gnss')) res.gnss = gnssAt(ctx, p, opts);
  res.cost = { rays: ctx.nrays, ms: +(performance.now() - t0).toFixed(1) };
  if (!opts.noCache) { AT_CACHE.set(key, res); if (AT_CACHE.size > 80) AT_CACHE.delete(AT_CACHE.keys().next().value); }
  return res;
}

// ---------------------------------------------------------------- the sky mask: which part of the sky is blocked from a point (1.575 GHz)
const MASK_CACHE = new Map();
export const MASK_AZ = 24, MASK_EL = [5, 15, 30, 45, 60, 75];
export function skyMask(point) {
  const p = toV(point); indexHouse(); app.house.updateMatrixWorld(true);
  const key = [Math.round(p.x * 2), Math.round(p.y * 2), Math.round(p.z * 2), stateSig()].join('|');
  if (MASK_CACHE.has(key)) return MASK_CACHE.get(key);
  const loss = new Float32Array(MASK_AZ * MASK_EL.length); let open = 0, wsum = 0, usable = 0, nrays = 0;
  const margin = P.gnss.cn0Zenith - P.gnss.trackCn0;
  for (let e = 0; e < MASK_EL.length; e++) for (let a = 0; a < MASK_AZ; a++) {
    const az = a * (360 / MASK_AZ) + 180 / MASK_AZ, el = MASK_EL[e], d = dirOf(az, el);
    const l = lossOf(trace(p, d, 60), GNSS_FREQ).db + foliageDb(chordInCrowns(p, d, 60), GNSS_FREQ); nrays++;
    loss[e * MASK_AZ + a] = l;
    const w = Math.cos(el * RAD); wsum += w; if (l < 3) open += w; if (l < margin) usable += w;
  }
  const r = { azSteps: MASK_AZ, elevations: MASK_EL.slice(), loss, openFraction: +(open / wsum).toFixed(3), usableFraction: +(usable / wsum).toFixed(3), rays: nrays };
  MASK_CACHE.set(key, r); if (MASK_CACHE.size > 40) MASK_CACHE.delete(MASK_CACHE.keys().next().value);
  return r;
}

// ---------------------------------------------------------------- quantities and maps
// id -> {label, unit, min, max, fn(at) -> number|null, what, levels?}
const SIMW = ['SIMULATED'];
export const QUANTITIES = () => {
  const q = [];
  for (const n of P.networks) {
    q.push({ id: 'bars:' + n.id, kind: 'bars', label: n.name + ': bars of the serving band', short: 'bars ' + n.id, unit: 'bars', min: 0, max: 4, what: ['mobile'], nets: [n.id], fn: r => r.mobile.find(x => x.id === n.id).bars });
    q.push({ id: 'tech:' + n.id, kind: 'tech', label: n.name + ': serving technology', short: 'tech ' + n.id, unit: '', min: 0, max: 3, what: ['mobile'], nets: [n.id], fn: r => { const s = r.mobile.find(x => x.id === n.id).serving; return s ? (s.tech === '5G' ? 3 : s.tech === '4G' ? 2 : 1) : 0; } });
    for (const b of n.bands) q.push({ id: 'rsrp:' + n.id + ':' + b.id, kind: 'rsrp', label: n.name + ': ' + b.tech + ' ' + b.mhz + ' MHz RSRP', short: n.id + ' ' + b.tech + ' ' + b.mhz, unit: 'dBm', min: -125, max: -60, what: ['mobile'], nets: [n.id], fn: r => r.mobile.find(x => x.id === n.id).bands.find(x => x.id === b.id).rsrp });
  }
  q.push({ id: 'bars:best', kind: 'bars', label: 'Best of the three networks: bars', short: 'bars best', unit: 'bars', min: 0, max: 4, what: ['mobile'], fn: r => Math.max(...r.mobile.map(x => x.bars)) });
  q.push({ id: 'wifi:rssi', kind: 'rssi', label: 'Wi-Fi: strongest signal (RSSI)', short: 'Wi-Fi RSSI', unit: 'dBm', min: -95, max: -35, what: ['wifi'], fn: r => { const v = r.wifi.aps.filter(a => a.powered).flatMap(a => a.bands.map(b => b.rssi)); return v.length ? Math.max(...v) : null; } });
  q.push({ id: 'wifi:bars', kind: 'bars', label: 'Wi-Fi: bars', short: 'Wi-Fi bars', unit: 'bars', min: 0, max: 4, what: ['wifi'], fn: r => { const v = r.wifi.aps.filter(a => a.powered).flatMap(a => a.bands.map(b => b.bars)); return v.length ? Math.max(...v) : 0; } });
  q.push({ id: 'fm:field', kind: 'field', label: 'FM radio: field strength', short: 'FM', unit: 'dBµV/m', min: 20, max: 90, what: ['radio'], fn: r => r.radio.fm.fieldDbuvm });
  q.push({ id: 'dab:field', kind: 'field', label: 'DAB+ radio: field strength', short: 'DAB+', unit: 'dBµV/m', min: 30, max: 90, what: ['radio'], fn: r => r.radio.dab.fieldDbuvm });
  q.push({ id: 'gnss:tracked', kind: 'count', label: 'GPS and Galileo: satellites tracked', short: 'sats tracked', unit: 'satellites', min: 0, max: 16, what: ['gnss'], fn: r => r.gnss.tracked });
  q.push({ id: 'gnss:hdop', kind: 'dop', label: 'GPS and Galileo: HDOP', short: 'HDOP', unit: '', min: 0.5, max: 8, what: ['gnss'], fn: r => (r.gnss.dop ? r.gnss.dop.hdop : null), invert: true });
  return q;
};
export const quantityById = id => QUANTITIES().find(q => q.id === id) || null;
export const EYE = 1.3;   // the phone is held 1.3 m above the floor

// the cells of a storey: 0.5 m, the receiver at EYE above the floor; indoors = inside a room of the storey; cells under walls skipped
function wallBoxes(z) {
  indexHouse(); const out = [];
  for (const el of ELEM.values()) if (el.cls === 'IfcWallStandardCase') { const o = app.meshByGuid.get(el.guid); if (!o) continue; const b = new THREE.Box3().setFromObject(o); if (b.min.z <= z && b.max.z >= z) out.push(b); }
  return out;
}
const GRIDS = new Map();
export function gridFor(storey) {
  const sts = storeysInfo(), S = sts.find(s => s.storey === storey) || sts[0]; if (!S) return null;
  const cell = 0.5, hb = app.houseBox, margin = storey === 0 ? 5 : 0.5, rr = S.rooms;
  const xs = rr.flatMap(r => r.polygon.map(q => q[0])), ys = rr.flatMap(r => r.polygon.map(q => q[1]));
  let x0 = Math.min(...xs) - margin, x1 = Math.max(...xs) + margin, y0 = Math.min(...ys) - margin, y1 = Math.max(...ys) + margin;
  if (storey === 0 && hb) { x0 = Math.min(x0, hb.min.x + 2); x1 = Math.max(x1, hb.max.x - 2); y0 = Math.min(y0, hb.min.y + 2); y1 = Math.max(y1, hb.max.y - 2); }
  x0 = Math.floor(x0 / cell) * cell; y0 = Math.floor(y0 / cell) * cell;
  const w = Math.ceil((x1 - x0) / cell), h = Math.ceil((y1 - y0) / cell), z = S.z0 + EYE;
  const key = storey + '|' + w + 'x' + h + '|' + x0 + ',' + y0;
  let g = GRIDS.get(storey);
  if (g && g.key === key) return g;
  const walls = wallBoxes(z), kind = new Uint8Array(w * h), roomIdx = new Int16Array(w * h).fill(-1);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const x = x0 + (i + 0.5) * cell, y = y0 + (j + 0.5) * cell; let k = 1;   // 1 outdoor, 2 indoor, 0 skipped
    const ri = rr.findIndex(r => polyIn(r.polygon, x, y));
    if (ri >= 0) { k = 2; roomIdx[j * w + i] = ri; }
    else if (walls.some(b => x > b.min.x + 0.01 && x < b.max.x - 0.01 && y > b.min.y + 0.01 && y < b.max.y - 0.01)) k = 0;
    else if (storey !== 0) k = 0;
    kind[j * w + i] = k;
  }
  g = { key, storey, cell, x0, y0, w, h, z, kind, roomIdx, rooms: rr, floorZ: S.z0, values: new Map() };
  GRIDS.set(storey, g); return g;
}
const MAPS = new Map();   // quantityId|storey -> {grid, values Float32Array, sig, done, progress, version}
let mapJobs = 0;
// the next slice runs as a new task (a message: no 4 ms timer clamp) so that input and drawing get their turn between slices
const later = fn => { try { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); fn(); }; c.port2.postMessage(0); } catch { setTimeout(fn, 0); } };
export function mapState(qid, storey, indoor) { return MAPS.get(qid + '|' + storey + (indoor ? '|in' : '')) || null; }
// map(quantity, storey) -> Promise<{values, w, h, cell, x0, y0, z, kind, min, max, done}>, computed in slices of about 4 ms; cached per signature
export function map(qid, storey = 0, o = {}) {
  tieLandscape();
  const Q = quantityById(qid); if (!Q) return Promise.reject(new Error('Unknown quantity "' + qid + '". Known: ' + QUANTITIES().map(q => q.id).join(', ') + '.'));
  const g = gridFor(storey); if (!g) return Promise.reject(new Error('No storey ' + storey + '.'));
  const key = qid + '|' + storey + (o.indoor ? '|in' : ''), sig = stateSig() + '|' + (Q.what.includes('gnss') ? Math.round(utcOf() / 600000) : '');
  let m = MAPS.get(key);
  if (m && m.sig === sig && (m.done || m.running)) return m.promise;
  const fresh = !m || m.values.length !== g.w * g.h;
  if (fresh) m = { qid, storey, indoor: !!o.indoor, grid: g, values: new Float32Array(g.w * g.h).fill(NaN), done: false, progress: 0, version: 0, sig: '', cost: { cells: 0, ms: 0 } };
  STATS.maps++; m.sig = sig; m.done = false; m.running = true; m.version++; const ver = m.version; m.progress = 0; MAPS.set(key, m);
  // indoor cells first, then the garden
  const order = []; for (let i = 0; i < g.w * g.h; i++) if (g.kind[i] === 2) order.push(i); if (!o.indoor) for (let i = 0; i < g.w * g.h; i++) if (g.kind[i] === 1) order.push(i);
  m.promise = new Promise((resolve, reject) => {
    let n = 0; const t00 = performance.now(), noFade = !!o.noFading; mapJobs++;
    const step = () => {
      if (m.version !== ver) { mapJobs--; resolve(m); return; }
      try {
        indexHouse(); app.house.updateMatrixWorld(true);
        const t0 = performance.now();
        while (n < order.length && performance.now() - t0 < 4) {
          const idx = order[n++], i = idx % g.w, j = (idx - i) / g.w, x = g.x0 + (i + 0.5) * g.cell, y = g.y0 + (j + 0.5) * g.cell, outdoor = g.kind[idx] === 1;
          const r = at(new V3(x, y, outdoor ? EYE : g.z), { what: Q.what, networks: Q.nets, noCache: true, fading: noFade ? false : undefined });
          const v = Q.fn(r); m.values[idx] = v == null ? NaN : v;
        }
        m.progress = n / order.length; m.cost = { cells: n, ms: +(performance.now() - t00).toFixed(0) };
        app.emit('signals', { what: 'map', quantity: qid, storey, progress: m.progress });
        if (n < order.length) { later(step); return; }
        m.done = true; m.running = false; mapJobs--; app.emit('signals', { what: 'map', quantity: qid, storey, progress: 1, done: true }); resolve(m);
      } catch (e) { m.running = false; mapJobs--; reject(e); }
    };
    later(step);
  });
  return m.promise;
}
export const busy = () => mapJobs > 0;
export function mapSummary(qid, storey) {
  const m = MAPS.get(qid + '|' + storey) || MAPS.get(qid + '|' + storey + '|in'), Q = quantityById(qid); if (!m || !Q) return null;
  const g = m.grid, v = []; for (let i = 0; i < g.w * g.h; i++) if (g.kind[i] === 2 && finite(m.values[i])) v.push(m.values[i]);
  if (!v.length) return { quantity: qid, storey, done: m.done, cells: 0 };
  v.sort((a, b) => a - b); const q = f => v[Math.min(v.length - 1, Math.floor(f * v.length))];
  return { quantity: qid, storey, unit: Q.unit, done: m.done, indoorCells: v.length, cell: g.cell, min: +v[0].toFixed(1), p10: +q(0.1).toFixed(1), median: +q(0.5).toFixed(1), p90: +q(0.9).toFixed(1), max: +v[v.length - 1].toFixed(1), simulated: true };
}
// the median over a room's cells of a quantity (null while the map is not done)
export function roomMedian(qid, roomGuid) {
  const r = ((app.systems && app.systems.rooms) || []).find(x => x.guid === roomGuid); if (!r) return null;
  const m = [MAPS.get(qid + '|' + r.storey), MAPS.get(qid + '|' + r.storey + '|in')].find(x => x && x.done); if (!m) return null;
  const g = m.grid, ri = g.rooms.findIndex(x => x.guid === roomGuid), v = [];
  for (let i = 0; i < g.w * g.h; i++) if (g.roomIdx[i] === ri && finite(m.values[i])) v.push(m.values[i]);
  if (!v.length) return null; v.sort((a, b) => a - b); return v[Math.floor(v.length / 2)];
}
export function invalidate(why) {
  AT_CACHE.clear(); MASK_CACHE.clear();
  for (const m of MAPS.values()) { m.sig = ''; }   // recomputed (in place) by the next map() call
  CHAN.v++; app.emit('signals', { what: 'invalidate', why });
}

// ---------------------------------------------------------------- parameters
export const params = () => clone(P);
export const paramsDefault = () => DEFAULTS();
export function setParams(patch = {}) {
  const merge = (a, b) => { for (const k of Object.keys(b)) { if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) merge(a[k], b[k]); else a[k] = b[k]; } };
  const { networks, ...rest } = patch;
  merge(P, rest);
  if (networks) for (const n of networks) {
    const t = P.networks.find(x => x.id === n.id); if (!t) throw new Error('No network "' + n.id + '": A, B or C.');
    const { bands, ...nr } = n; Object.assign(t, nr);
    if (bands) for (const b of bands) { const tb = t.bands.find(x => x.id === b.id); if (!tb) throw new Error('Network ' + n.id + ' has no band "' + b.id + '": ' + t.bands.map(x => x.id).join(', ') + '.'); Object.assign(tb, b); }
  }
  P.rev++; SAT_CACHE = { key: '', list: null }; invalidate('params'); app.emit('signals', { what: 'params' });
  return params();
}
export function reset() { P = DEFAULTS(); tied = false; SAT_CACHE = { key: '', list: null }; tieLandscape(); P.rev = (CHAN.v || 0) + 1; invalidate('reset'); app.emit('signals', { what: 'reset' }); return params(); }

// the numbers of the tables for the panel and the check
export function assumptions() {
  tieLandscape();
  return {
    transmitters: P.networks.map(n => ({ id: n.id, name: n.name, bearing: n.bearing, distanceM: n.distanceM, heightM: n.heightM, clutterDb: n.clutterDb, site: n.site, bands: n.bands.map(b => ({ id: b.id, tech: b.tech, mhz: b.mhz, bwMhz: b.bwMhz, eirpDbm: b.eirpDbm, on: b.on })) })),
    radio: P.radio, wifi: { eirp24: P.wifi.eirp24, eirp5: P.wifi.eirp5, exponent: P.wifi.n }, gnss: P.gnss,
    materials: { dielectric: dielTable(), flat: flatTable(), anchorsMhz: ANCHORS, diel: DIEL, labels: { diel: DIEL_LABELS, flat: FLAT_LABELS } },
    thresholds: { bars: P.mobile.bars, select: P.mobile.select, floorDbm: P.mobile.floorDbm, wifiBars: P.wifi.bars, fm: { stereo: P.radio.fm.stereo, mono: P.radio.fm.mono, noisy: P.radio.fm.noisy }, dabMinDbuv: P.radio.dab.minDbuv, gnssTrackCn0: P.gnss.trackCn0 },
  };
}
export const tiedSites = () => ({ ...DEF_TIED });

// ---------------------------------------------------------------- what the receiver is: the walker, a placed phone, a point
export function walkerPoint() {
  const w = app.walk && app.walk.info ? app.walk.info() : null;
  if (w && w.active) return new V3(w.x, w.y, w.z);
  return null;
}

// ---------------------------------------------------------------- positions of the position fix: the site's coordinates moved by the model offset
export function modelToLatLon(x, y) {
  const g = siteGeo(), ang = Math.atan2(x, y) * DEG - northAz(), r = Math.hypot(x, y), E = r * Math.sin(ang * RAD), N = r * Math.cos(ang * RAD);
  return { lat: g.lat + N / 111132, lon: g.lon + E / (111320 * Math.cos(g.lat * RAD)) };
}
// the simulated fix: the true position plus a slow deterministic drift of the size of the error estimate
export function fixPosition(x, y, g, tSec) {
  const base = modelToLatLon(x, y);
  if (!g || !g.fix) return { ...base, fix: false, driftM: 0 };
  const ph = tSec / 37 * 2 * Math.PI, e = g.errH * 0.6 * (Math.sin(ph) + 0.4 * Math.sin(ph * 2.7 + 1)), n = g.errH * 0.6 * (Math.cos(ph * 0.83 + 2) + 0.4 * Math.sin(ph * 2.1));
  const gg = siteGeo();
  const na = northAz() * RAD;   // the drift in the model frame (true east is heading 90 + north angle)
  return { lat: base.lat + n / 111132, lon: base.lon + e / (111320 * Math.cos(gg.lat * RAD)), fix: true, driftM: Math.hypot(e, n), dE: e, dN: n, dx: e * Math.cos(na) + n * Math.sin(na), dy: -e * Math.sin(na) + n * Math.cos(na) };
}

export function modelInfo() { return { houseElements: indexHouse().size, meshes: MESHES.length, maps: [...MAPS.keys()], cache: AT_CACHE.size }; }
export { indexHouse, trace, lossOf, farLink, newCtx, GNSS_FREQ };
export const _internals = { classOfMat, elementLoss, alphaDbCm, DIEL, FLAT0, openFactor };
