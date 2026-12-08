// The structural analysis model of the FZK-Haus, DERIVED from the house (main thread, no DOM, no mesh, no RDF).
//   describeStructure(app, materials, params) -> description: plain JSON (structured-cloneable) with
//     plates, walls, members, connections, restraints, loads (cases of items), combinations, assumptions, notModelled, grid hints, sumGraphWeightN.
//   fea/mesh.js turns a description into the kernel's model (nodes, shells, frames, springs, links, loads); fea/post.js reads the results back.
// What it reads: app.systems (structure.elements, structure.loads, structure.loadBearingWalls, nodes with `box`, openings, basement, materials) and, for the IFC elements
// that have no box in the data (walls, slabs, rafters, purlins, the ridge beam, Unterzug-1, the stair), the scene: app.meshByGuid.get(guid) through the world matrix.
// Material numbers: `materials.get(id)` (fea-materials.js: E, G, nu, rho, strength, tensile; SI) or the small FALLBACK table below when that module is not there.
// EVERY assumption of the model is data (`assumptions`, each {id, text:{en,es,de}, weight, value?, unit?}); every load item says where it comes from.
// The idealisation (see README "The structural analysis"): plates (membrane held) for the four slabs, walls as vertical line springs between plates, the cellar columns and
// beams, Unterzug-1 and the whole roof as 3D frames, pinned bearings as links, G1 self weight (graph volume x density x g), G2, Q, S and the combinations.

export const G = 9.80665;
export const DEFAULTS = Object.freeze({
  meshSizeM: 0.30, soilKsNm3: 30e6, eaves: 'sliding', imposedKNm2: 2.0, snowKNm2: 0.52, cellarImposedKNm2: 2.0,
  gammaG: 1.35, gammaQ: 1.5, psi0S: 0.5, linkStiffness: 1e10,
});
export const PARAM_INFO = Object.freeze({
  meshSizeM: { unit: 'm', min: 0.1, max: 1, origin: 'assumption' },
  soilKsNm3: { unit: 'N/m3', min: 1e6, max: 2e8, origin: 'assumption' },
  eaves: { values: ['sliding', 'held'], origin: 'assumption' },
  imposedKNm2: { unit: 'kN/m2', min: 0, max: 10, origin: 'data' },
  snowKNm2: { unit: 'kN/m2', min: 0, max: 5, origin: 'data' },
  cellarImposedKNm2: { unit: 'kN/m2', min: 0, max: 10, origin: 'assumption' },
  gammaG: { unit: '', min: 1, max: 2, origin: 'standard' },
  gammaQ: { unit: '', min: 1, max: 2, origin: 'standard' },
  psi0S: { unit: '', min: 0, max: 1, origin: 'standard' },
  linkStiffness: { unit: 'N/m', min: 1e7, max: 1e12, origin: 'assumption' },
});
export function mergeParams(p) {
  const out = Object.assign({}, DEFAULTS);
  for (const k of Object.keys(DEFAULTS)) if (p && p[k] != null) out[k] = k === 'eaves' ? (p[k] === 'held' ? 'held' : 'sliding') : +p[k];
  return out;
}

const T = (en, es, de) => ({ en, es, de });
const MAT = { block: 'mat-block-lightweight-concrete', rc: 'mat-concrete-rc-c25-30', timber: 'mat-timber-softwood-c24', steel: 'mat-steel-s235', xps: 'mat-insulation-xps' };

// ---------- the fallback table (used only when app.feaMaterials is not there) ----------
// fallback, replaced by fea-materials.js
const FALLBACK = {
  'mat-timber-softwood-c24': { cls: 'C24', E: 11e9, G: 0.69e9, nu: 0.3, rho: 420, strength: { value: 24e6, kind: 'bending', label: 'fm,k 24 MPa' }, tensile: { value: 14.5e6 } },
  'mat-concrete-rc-c25-30': { cls: 'C25/30', E: 31e9, G: 12.9e9, nu: 0.2, rho: 2500, strength: { value: 25e6, kind: 'compression', label: 'fck 25 MPa' }, tensile: { value: 2.6e6 } },
  'mat-block-lightweight-concrete': { cls: 'LAC 4', E: 2e9, G: 0.83e9, nu: 0.2, rho: 1200, strength: { value: 4e6, kind: 'compression', label: 'fb 4 MPa' }, tensile: null },
  'mat-steel-s235': { cls: 'S235', E: 210e9, G: 81e9, nu: 0.3, rho: 7850, strength: { value: 235e6, kind: 'yield', label: 'fy 235 MPa' }, tensile: null },
  'mat-insulation-xps': { cls: 'XPS', E: 15e6, G: 6e6, nu: 0.1, rho: 30, strength: null, tensile: null },
};
export function fallbackMaterials() {
  return { fallback: true, get: id => (FALLBACK[id] ? Object.assign({ id, props: {} }, FALLBACK[id]) : null), hash: () => 'fallback' };
}

// ---------- small numeric helpers ----------
const r4 = v => Math.round(v * 1e3) / 1e3, r6 = v => Math.round(v * 1e6) / 1e6;   // r4: coordinates of the data to the millimetre (the IFC is tessellated to about 0.1 mm), r6: derived numbers
const rect = (b) => [Math.min(b[0], b[3]), Math.min(b[1], b[4]), Math.max(b[0], b[3]), Math.max(b[1], b[4])];   // plan rectangle of a box [x0,y0,z0,x1,y1,z1]
const polyArea = p => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return Math.abs(a) / 2; };
// area of a polygon clipped to a rectangle (Sutherland-Hodgman against the convex window: exact for any simple subject polygon up to degenerate edges)
export function polyRectArea(poly, r) {
  let out = poly.map(p => [p[0], p[1]]);
  const clip = (inside, inter) => {
    const inp = out; out = [];
    for (let i = 0; i < inp.length; i++) {
      const a = inp[i], b = inp[(i + 1) % inp.length], ia = inside(a), ib = inside(b);
      if (ia) out.push(a);
      if (ia !== ib) out.push(inter(a, b));
    }
  };
  clip(p => p[0] >= r[0], (a, b) => [r[0], a[1] + (b[1] - a[1]) * (r[0] - a[0]) / (b[0] - a[0])]);
  if (out.length) clip(p => p[0] <= r[2], (a, b) => [r[2], a[1] + (b[1] - a[1]) * (r[2] - a[0]) / (b[0] - a[0])]);
  if (out.length) clip(p => p[1] >= r[1], (a, b) => [a[0] + (b[0] - a[0]) * (r[1] - a[1]) / (b[1] - a[1]), r[1]]);
  if (out.length) clip(p => p[1] <= r[3], (a, b) => [a[0] + (b[0] - a[0]) * (r[3] - a[1]) / (b[1] - a[1]), r[3]]);
  return out.length >= 3 ? polyArea(out) : 0;
}
export function regionArea(region) {
  let a = 0;
  for (const p of region.polys) { a += polyArea(p); for (const h of region.holes || []) a -= polyRectArea(p, h); }
  return a;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = a => Math.hypot(a[0], a[1], a[2]), unit = a => { const l = len(a); return [a[0] / l, a[1] / l, a[2] / l]; };

// ---------- geometry from the scene (or from a plain {pos, idx} object in tests) ----------
export function worldGeometry(obj) {
  if (!obj) return null;
  if (obj.pos && obj.idx) return { pos: obj.pos, idx: obj.idx };
  const pos = [], idx = []; let base = 0;
  if (obj.updateWorldMatrix) obj.updateWorldMatrix(true, true);
  obj.traverse(m => {
    if (!m.isMesh || !m.geometry || !m.geometry.attributes.position) return;
    const P = m.geometry.attributes.position, e = m.matrixWorld.elements;
    for (let i = 0; i < P.count; i++) { const x = P.getX(i), y = P.getY(i), z = P.getZ(i); pos.push(e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]); }
    const I = m.geometry.index;
    if (I) for (let i = 0; i < I.count; i++) idx.push(I.getX(i) + base); else for (let i = 0; i < P.count; i++) idx.push(i + base);
    base += P.count;
  });
  return { pos, idx };
}
function uniqueVerts(g) {
  const seen = new Map(), out = [];
  for (let i = 0; i < g.pos.length; i += 3) {
    const k = Math.round(g.pos[i] * 1e3) + ',' + Math.round(g.pos[i + 1] * 1e3) + ',' + Math.round(g.pos[i + 2] * 1e3);
    if (!seen.has(k)) { seen.set(k, 1); out.push([g.pos[i], g.pos[i + 1], g.pos[i + 2]]); }
  }
  return out;
}
export function bboxOf(g) {
  const mn = [1e18, 1e18, 1e18], mx = [-1e18, -1e18, -1e18];
  for (let i = 0; i < g.pos.length; i += 3) for (let k = 0; k < 3; k++) { const v = g.pos[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  return { mn, mx };
}
// the volume of a closed triangle mesh (divergence theorem): a check of the data's volumeM3, not used for loads
export function meshVolume(g) {
  let v = 0;
  for (let i = 0; i < g.idx.length; i += 3) {
    const a = g.idx[i] * 3, b = g.idx[i + 1] * 3, c = g.idx[i + 2] * 3, P = g.pos;
    v += (P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c])) / 6;
  }
  return Math.abs(v);
}
function jacobi3(C) {   // eigen decomposition of a symmetric 3x3: {values, vectors (columns)}
  const A = C.map(r => r.slice()), V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let it = 0; it < 50; it++) {
    let p = 0, q = 1, m = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > m) { p = 0; q = 2; m = Math.abs(A[0][2]); }
    if (Math.abs(A[1][2]) > m) { p = 1; q = 2; m = Math.abs(A[1][2]); }
    if (m < 1e-14) break;
    const th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
    for (let k = 0; k < 3; k++) { const akp = A[k][p], akq = A[k][q]; A[k][p] = c * akp - s * akq; A[k][q] = s * akp + c * akq; }
    for (let k = 0; k < 3; k++) { const apk = A[p][k], aqk = A[q][k]; A[p][k] = c * apk - s * aqk; A[q][k] = s * apk + c * aqk; }
    for (let k = 0; k < 3; k++) { const vkp = V[k][p], vkq = V[k][q]; V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq; }
  }
  return { values: [A[0][0], A[1][1], A[2][2]], vectors: [0, 1, 2].map(j => [V[0][j], V[1][j], V[2][j]]) };
}
// A prismatic member from its vertices: axis = the principal direction of the (distinct) vertices, end points at the extremes along it at the section centre,
// section extents in the vertical-plane perpendicular direction `eh` (the section's h) and the horizontal one `eb` (b).
export function memberFromGeometry(g) {
  const V = uniqueVerts(g), n = V.length, mean = [0, 1, 2].map(k => V.reduce((s, p) => s + p[k], 0) / n);
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const p of V) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a][b] += (p[a] - mean[a]) * (p[b] - mean[b]) / n;
  const E = jacobi3(C); let k = 0; for (let j = 1; j < 3; j++) if (E.values[j] > E.values[k]) k = j;
  let d = unit(E.vectors[k]);
  if (Math.abs(d[2]) > 0.05) { if (d[2] < 0) d = mul(d, -1); } else if (Math.abs(d[0]) >= Math.abs(d[1]) ? d[0] < 0 : d[1] < 0) d = mul(d, -1);
  const up = [0, 0, 1], vert = Math.abs(dot(d, up)) > 0.999;
  let eh = vert ? [1, 0, 0] : unit(sub(up, mul(d, dot(up, d)))), eb = unit(cross(eh, d));
  const ext = (e) => { let a = 1e18, b = -1e18; for (const p of V) { const s = dot(p, e); if (s < a) a = s; if (s > b) b = s; } return [a, b]; };
  const [t0, t1] = ext(d), [h0, h1] = ext(eh), [b0, b1] = ext(eb);
  const c0 = add(add(mul(d, 0), mul(eh, (h0 + h1) / 2)), mul(eb, (b0 + b1) / 2));   // the section centre in the plane perpendicular to d (offset from the origin along eh, eb)
  const at = t => add(mul(d, t), c0);
  return { p1: at(t0), p2: at(t1), d, eh, eb, length: t1 - t0, h: h1 - h0, b: b1 - b0 };
}
// the plan outline and the holes of a slab from its top-face triangles: cells between all vertex coordinates that no triangle covers are holes
export function slabPlan(g) {
  const bb = bboxOf(g), zt = bb.mx[2] - 1e-4, tris = [];
  for (let i = 0; i < g.idx.length; i += 3) {
    const t = [0, 1, 2].map(k => [g.pos[g.idx[i + k] * 3], g.pos[g.idx[i + k] * 3 + 1], g.pos[g.idx[i + k] * 3 + 2]]);
    if (t.every(p => p[2] >= zt)) tris.push(t);
  }
  const xs = [...new Set(tris.flatMap(t => t.map(p => r4(p[0]))))].sort((a, b) => a - b), ys = [...new Set(tris.flatMap(t => t.map(p => r4(p[1]))))].sort((a, b) => a - b);
  const inTri = (x, y, t) => {
    const s = (a, b) => (x - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (y - b[1]);
    const d1 = s(t[0], t[1]), d2 = s(t[1], t[2]), d3 = s(t[2], t[0]);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  };
  const un = xs.slice(0, -1).map(() => ys.slice(0, -1).map(() => false));
  for (let i = 0; i + 1 < xs.length; i++) for (let j = 0; j + 1 < ys.length; j++) { const cx = (xs[i] + xs[i + 1]) / 2, cy = (ys[j] + ys[j + 1]) / 2; un[i][j] = !tris.some(t => inTri(cx, cy, t)); }
  // merge the uncovered cells into rectangles: runs along y inside each x column, then equal runs of neighbouring columns
  const runs = [];
  for (let i = 0; i + 1 < xs.length; i++) { let j = 0; while (j + 1 < ys.length) { if (!un[i][j]) { j++; continue; } let k = j; while (k + 1 < ys.length - 1 && un[i][k + 1]) k++; runs.push({ i0: i, i1: i, y0: ys[j], y1: ys[k + 1] }); j = k + 1; } }
  const holes = [];
  for (const r of runs) { const m = holes.find(h => h.y0 === r.y0 && h.y1 === r.y1 && h.i1 === r.i0 - 1); if (m) m.i1 = r.i1; else holes.push(Object.assign({}, r)); }
  return { outline: [bb.mn[0], bb.mn[1], bb.mx[0], bb.mx[1]], holes: holes.map(h => [xs[h.i0], h.y0, xs[h.i1 + 1], h.y1]), zBottom: bb.mn[2], zTop: bb.mx[2] };
}

// ---------- labels and sources ----------
const labelOf = (o, fb) => (o && o.labels && (o.labels.en || o.labels.es) ? { en: o.labels.en || fb, es: o.labels.es || o.labels.en || fb, de: o.labels.de || o.labels.en || fb } : T(fb, fb, fb));
const SRC = {
  data: T('the services data (structure section)', 'los datos de servicios (sección de estructura)', 'die Servicedaten (Abschnitt Tragwerk)'),
  graphWeight: T('graph volume x density (materials) x g', 'volumen del grafo x densidad (materiales) x g', 'Graph-Volumen x Dichte (Materialien) x g'),
  buildUp: T('thickness x density of the layers above the slab, from the build-up in the materials data', 'espesor x densidad de las capas sobre la losa, del aparejo en los datos de materiales', 'Dicke x Dichte der Schichten über der Decke, aus dem Aufbau in den Materialdaten'),
  roof: T('the data: roof covering on the slope, by the real rafter spacing', 'los datos: cubierta sobre el faldón, según la separación real de pares', 'die Daten: Dacheindeckung auf der Dachfläche, nach dem tatsächlichen Sparrenabstand'),
  snow: T('the data: snow on plan (DIN EN 1991-1-3, zone assumed), projected on the rafters', 'los datos: nieve en planta (DIN EN 1991-1-3, zona supuesta), proyectada sobre los pares', 'die Daten: Schnee im Grundriss (DIN EN 1991-1-3, Zone angenommen), auf die Sparren projiziert'),
  imposed: T('the data: 2.0 kN/m2 as specified for this demo', 'los datos: 2,0 kN/m2 como se especifica para esta demostración', 'die Daten: 2,0 kN/m2 wie für diese Demo festgelegt'),
  cellarImposed: T('assumed equal to the other floors (the data states no cellar value)', 'supuesta igual a la de los otros forjados (los datos no dan valor para el sótano)', 'wie die anderen Decken angenommen (die Daten nennen keinen Wert für den Keller)'),
  stair: T('the data: self weight of the spiral stair, shared between its foot and its head', 'los datos: peso propio de la escalera de caracol, repartido entre pie y cabeza', 'die Daten: Eigengewicht der Wendeltreppe, auf Fuß und Kopf verteilt'),
};

// ---------- the description ----------
export function describeStructure(app, materials, params) {
  const P = mergeParams(params), S = app.systems, st = S && S.structure, B = S && S.basement;
  if (!st || !B) throw new Error('The structural model needs the systems file of 2026-12-07 (structure and basement sections).');
  const M = materials || fallbackMaterials(), mats = {};
  const mat = id => {
    if (!mats[id]) {
      const m = M.get(id) || (M.fallback ? null : fallbackMaterials().get(id));
      if (!m) throw new Error('No analysis properties for the material ' + id);
      mats[id] = { id, cls: m.cls || '', E: m.E, G: m.G, nu: m.nu, rho: m.rho, strength: m.strength ? { value: m.strength.value, kind: m.strength.kind, label: m.strength.label || '' } : null, tensile: m.tensile ? { value: m.tensile.value } : null };
    }
    return mats[id];
  };
  const catalogue = new Map(((S.materials && S.materials.catalogue) || []).map(m => [m.id, m]));
  const dens = id => { const c = catalogue.get(id), v = c && c.props && c.props.density && c.props.density.value; if (v == null) throw new Error('no density for ' + id); return v; };
  const geomCache = new Map(), geom = guid => { if (!geomCache.has(guid)) geomCache.set(guid, worldGeometry(app.meshByGuid && app.meshByGuid.get(guid))); const g = geomCache.get(guid); if (!g) throw new Error('The scene has no mesh for the element ' + guid); return g; };
  const els = st.elements, byKey = new Map(els.map(e => [e.guid || e.id, e]));
  const superseded = new Map(Object.entries((B.structureChange && B.structureChange.supersededBy) || {}));
  const nodeById = new Map((S.nodes || []).filter(n => n.system === 'structure').map(n => [n.id, n]));
  const entities = { plates: [], walls: [], members: [], loadOnly: [], beds: [] };
  const coverage = new Map(), notModelled = [];   // element id -> entity id
  const claim = (elementIds, entityId) => { for (const e of [].concat(elementIds)) { if (coverage.has(e)) throw new Error('element ' + e + ' idealised twice: ' + coverage.get(e) + ' and ' + entityId); coverage.set(e, entityId); } };
  const skip = (id, role, reason) => { notModelled.push({ element: id, role, reason }); coverage.set(id, '(not modelled)'); };
  const grid = { x: [], y: [] };
  const gx = (v, w, why) => grid.x.push({ v: r6(v), w, why }), gy = (v, w, why) => grid.y.push({ v: r6(v), w, why });
  const gridRect = (r, w, why) => { gx(r[0], w, why); gx(r[2], w, why); gy(r[1], w, why); gy(r[3], w, why); };
  const issues = [];
  const cases = { G1: [], G2: [], Q: [], S: [] };
  const item = (c, o) => { cases[c].push(o); return o; };
  const matWeight = (volume, id) => volume * mat(id).rho * G;

  // ===== plates =====
  const cellarFloor = B.elements.find(e => e.kind === 'floor-slab'), cellarCeil = B.elements.find(e => e.kind === 'ceiling-slab');
  const gp = els.find(e => e.name === 'Bodenplatte'), up = els.find(e => e.name === 'Slab-033');
  const gpG = geom(gp.guid), upG = geom(up.guid), gpPlan = slabPlan(gpG), upPlan = slabPlan(upG);
  const boxVol = b => (b[3] - b[0]) * (b[4] - b[1]) * (b[5] - b[2]);
  const mkPlate = (o) => { entities.plates.push(o); gridRect(o.outline, 3, o.id + ' outline'); if (o.dataOutline) gridRect(o.dataOutline, 3, o.id + ' data outline'); for (const h of o.holes) gridRect(h, 2, o.id + ' opening'); return o; };
  const rcId = MAT.rc;
  const cellarRoom = B.rooms[0];
  const pFloor = mkPlate({
    id: 'cellar-floor', element: cellarFloor.id, elements: [cellarFloor.id], role: 'cellar-floor-slab', label: labelOf(cellarFloor, 'Cellar floor slab'), material: rcId,
    t: r4(cellarFloor.box[5] - cellarFloor.box[2]), z: r4((cellarFloor.box[5] + cellarFloor.box[2]) / 2), outline: [0.15, 0.15, 11.85, 9.85], dataOutline: rect(cellarFloor.box).map(r4), holes: [], graphVolumeM3: r6(boxVol(cellarFloor.box)),
    support: { kind: 'soil', ksNm3: P.soilKsNm3 },
  });
  const pCeil = mkPlate({
    id: 'cellar-ceiling', element: cellarCeil.id, elements: [cellarCeil.id], role: 'cellar-ceiling-slab', label: labelOf(cellarCeil, 'Cellar ceiling slab'), material: rcId,
    t: r4(cellarCeil.box[5] - cellarCeil.box[2]), z: r4((cellarCeil.box[5] + cellarCeil.box[2]) / 2), outline: rect(cellarCeil.box).map(r4), holes: [], graphVolumeM3: r6(boxVol(cellarCeil.box)), support: null,
  });
  const pGround = mkPlate({
    id: 'ground-slab', element: gp.guid, elements: [gp.guid], role: 'slab', label: labelOf(gp, 'Ground slab'), material: rcId,
    t: r4(gpPlan.zTop - gpPlan.zBottom), z: r4((gpPlan.zTop + gpPlan.zBottom) / 2), outline: gpPlan.outline.map(r4), holes: gpPlan.holes.map(h => h.map(r4)), graphVolumeM3: gp.props.volumeM3,
    support: { kind: 'bed', below: 'cellar-ceiling', softThicknessM: 0.1, bearingThicknessM: 0.11, bearingRects: [] },
  });
  const pUpper = mkPlate({
    id: 'upper-slab', element: up.guid, elements: [up.guid], role: 'slab', label: labelOf(up, 'Upper floor slab'), material: rcId,
    t: r4(upPlan.zTop - upPlan.zBottom), z: r4((upPlan.zTop + upPlan.zBottom) / 2), outline: upPlan.outline.map(r4), holes: upPlan.holes.map(h => h.map(r4)), graphVolumeM3: up.props.volumeM3, support: null,
  });
  for (const pl of [pFloor, pCeil, pGround, pUpper]) pl.meshedVolumeBasis = 'cells x t';
  claim(cellarFloor.id, 'cellar-floor'); claim(cellarCeil.id, 'cellar-ceiling'); claim(gp.guid, 'ground-slab'); claim(up.guid, 'upper-slab');
  const plateById = new Map(entities.plates.map(p => [p.id, p]));
  for (const pl of entities.plates) item('G1', { id: 'self-' + pl.id, kind: 'plateSelf', plate: pl.id, element: pl.element, totalN: matWeight(pl.graphVolumeM3, pl.material), value: pl.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: pl.label });

  // ===== walls =====
  const loadBearingWalls = st.loadBearingWalls || {};
  const wallsByGuid = new Map();
  const openingsOf = guid => (S.openings || []).filter(o => o.wall === guid && o.box).map(o => ({ id: o.guid || o.id, label: o.label, box: [o.box[0][0], o.box[0][1], o.box[0][2], o.box[1][0], o.box[1][1], o.box[1][2]] }));
  const ifcWalls = els.filter(e => e.role === 'load-bearing-wall' || e.role === 'non-bearing-wall');
  for (const e of ifcWalls) {
    const g = geom(e.guid), bb = bboxOf(g), dx = bb.mx[0] - bb.mn[0], dy = bb.mx[1] - bb.mn[1], dir = dx >= dy ? 'x' : 'y';
    const t = dir === 'x' ? dy : dx, c = dir === 'x' ? (bb.mn[1] + bb.mx[1]) / 2 : (bb.mn[0] + bb.mx[0]) / 2, s0 = dir === 'x' ? bb.mn[0] : bb.mn[1], s1 = dir === 'x' ? bb.mx[0] : bb.mx[1];
    const z0 = bb.mn[2], z1 = bb.mx[2], ground = z0 < 1, gable = !ground && z1 - z0 > 1;
    const lb = loadBearingWalls[e.name] !== false && e.role === 'load-bearing-wall';
    const ops = openingsOf(e.guid).map(o => { const a = dir === 'x' ? o.box[0] : o.box[1], b = dir === 'x' ? o.box[3] : o.box[4]; return { id: o.id, a: r6(Math.max(a, s0)), b: r6(Math.min(b, s1)), label: o.label, h: r4(o.box[5] - o.box[2]) }; });
    const w = {
      id: e.name, element: e.guid, elements: [e.guid], role: e.role, label: labelOf(e, e.name), material: MAT.block, t: r4(t), dir, c: r4(c), s0: r4(s0), s1: r4(s1), zBottom: r4(z0), zTop: r4(z1),
      lower: ground ? 'ground-slab' : 'upper-slab', loadBearing: lb, openings: ops, graphVolumeM3: e.props.volumeM3, weightClass: lb ? 'G1' : 'G2',
      upper: ground ? { kind: 'plate', plate: 'upper-slab' } : gable ? { kind: 'point', member: 'First', at: dir === 'y' ? [r4(c), 5] : [5, r4(c)], bearingM: 0.3 } : { kind: 'member', member: null },
      kind: 'ifc',
    };
    if (!lb) w.upper = null;
    if (gable) { const r = byKey.get('First'); w.upper.at = dir === 'y' ? [w.c, null] : [null, w.c]; w.ridge = r ? r.guid : null; }
    entities.walls.push(w); wallsByGuid.set(e.guid, w); claim(e.guid, w.id);
    for (const o of ops) grid[dir === 'x' ? 'x' : 'y'].push({ v: o.a, w: 1, why: 'opening ' + o.id }), grid[dir === 'x' ? 'x' : 'y'].push({ v: o.b, w: 1, why: 'opening ' + o.id });
    if (dir === 'x') { gy(c, 4, 'wall ' + e.name); gx(s0, 2, 'wall end'); gx(s1, 2, 'wall end'); } else { gx(c, 4, 'wall ' + e.name); gy(s0, 2, 'wall end'); gy(s1, 2, 'wall end'); }
    if (ground && lb) pGround.support.bearingRects.push(dir === 'x' ? [r4(s0), r4(c - t / 2), r4(s1), r4(c + t / 2)] : [r4(c - t / 2), r4(s0), r4(c + t / 2), r4(s1)]);
  }
  // cellar walls: the pieces on one side are one entity (the east wall has a door gap with sill and lintel pieces)
  const cwSides = { south: ['cellar-wall-south'], north: ['cellar-wall-north'], west: ['cellar-wall-west'], east: ['cellar-wall-east-south', 'cellar-wall-east-north', 'cellar-wall-east-lintel', 'cellar-wall-east-sill'] };
  const sideLab = { south: ['south', 'sur', 'Süd'], north: ['north', 'norte', 'Nord'], west: ['west', 'oeste', 'West'], east: ['east', 'este', 'Ost'] };
  for (const [side, ids] of Object.entries(cwSides)) {
    const pcs = ids.map(i => B.elements.find(e => e.id === i)).filter(Boolean); if (!pcs.length) continue;
    const bx = pcs.map(p => p.box), x0 = Math.min(...bx.map(b => b[0])), y0 = Math.min(...bx.map(b => b[1])), x1 = Math.max(...bx.map(b => b[3])), y1 = Math.max(...bx.map(b => b[4]));
    const dir = (x1 - x0) >= (y1 - y0) ? 'x' : 'y', t = dir === 'x' ? y1 - y0 : x1 - x0, c = dir === 'x' ? (y0 + y1) / 2 : (x0 + x1) / 2, s0 = dir === 'x' ? x0 : y0, s1 = dir === 'x' ? x1 : y1;
    const ops = [];
    if (side === 'east') { const door = pcs.find(p => /lintel/.test(p.id)), a = door.box[1], b = door.box[4]; ops.push({ id: 'cellar-door', a: r6(a), b: r6(b), h: r4(door.box[2] - pcs.find(p => /sill/.test(p.id)).box[5]), label: T('Cellar door', 'Puerta del sótano', 'Kellertür') }); }
    const w = {
      id: 'cellar-wall-' + side, element: pcs[0].id, elements: pcs.map(p => p.id), role: 'cellar-wall', label: T('Cellar wall, ' + sideLab[side][0], 'Muro del sótano, ' + sideLab[side][1], 'Kellerwand ' + sideLab[side][2]), material: rcId, t: r4(t), dir, c: r4(c), s0: r4(s0), s1: r4(s1),
      zBottom: r4(Math.min(...bx.map(b => b[2]))), zTop: r4(Math.max(...bx.map(b => b[5]))), lower: 'cellar-floor', upper: { kind: 'plate', plate: 'cellar-ceiling' }, loadBearing: true, openings: ops,
      graphVolumeM3: r6(pcs.reduce((s, p) => s + boxVol(p.box), 0)), weightClass: 'G1', kind: 'cellar',
    };
    entities.walls.push(w); claim(w.elements, w.id);
    if (dir === 'x') { gy(c, 4, w.id); gx(s0, 2, 'wall end'); gx(s1, 2, 'wall end'); } else { gx(c, 4, w.id); gy(s0, 2, 'wall end'); gy(s1, 2, 'wall end'); }
    for (const o of ops) grid[dir === 'x' ? 'x' : 'y'].push({ v: o.a, w: 1, why: o.id }), grid[dir === 'x' ? 'x' : 'y'].push({ v: o.b, w: 1, why: o.id });
  }
  // knee walls carry the eaves purlins (the purlin of the same side); ground walls end under the upper slab
  const purlins = els.filter(e => e.role === 'eaves-purlin'), ridgeEl = els.find(e => e.role === 'ridge-purlin');
  const wallById = new Map(entities.walls.map(w => [w.id, w]));
  // wall G1: self weight at the foot; the lintels, wall heads on top of the walls are G2 line loads on their wall's foot
  for (const w of entities.walls) {
    const rho = mat(w.material).rho, W = w.graphVolumeM3 * rho * G;
    item(w.weightClass, { id: 'self-' + w.id, kind: 'wallLine', wall: w.id, element: w.element, totalN: W, value: w.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: w.label });
  }
  // lintels and wall heads: weight on the wall they sit in
  const lintelWall = new Map();   // lintel/wall-head id -> wall entity
  for (const e of els.filter(x => x.role === 'lintel')) { const hostGuid = (e.bearsOn || []).find(b => wallsByGuid.has(b)); if (hostGuid) lintelWall.set(e.id, wallsByGuid.get(hostGuid)); }
  for (const e of els.filter(x => x.role === 'wall-head')) { const lid = (e.bearsOn || [])[0], w = lintelWall.get(lid); if (w) lintelWall.set(e.id, w); }
  const wallExtras = new Map();
  for (const [id, w] of lintelWall) { const e = byKey.get(id); if (!wallExtras.has(w.id)) wallExtras.set(w.id, []); wallExtras.get(w.id).push(e); }
  for (const [wid, list] of wallExtras) {
    const w = wallById.get(wid), total = list.reduce((s, e) => s + matWeight(e.props.volumeM3, e.props.material && /lightweight/.test(e.props.material) ? MAT.block : rcId), 0);
    const ent = { id: 'wall-extras-' + wid, elements: list.map(e => e.id), element: list[0].id, role: 'lintel-and-wall-head', label: T('Lintels and wall heads in ' + wid, 'Dinteles y cabezas de muro en ' + wid, 'Stürze und Wandköpfe in ' + wid), material: rcId, attachedTo: wid, case: 'G2', totalN: total };
    entities.loadOnly.push(ent); claim(ent.elements, ent.id);
    item('G2', { id: 'extras-' + wid, kind: 'wallLine', wall: wid, element: ent.element, elements: ent.elements, totalN: total, value: list.length, unit: 'pieces', source: SRC.graphWeight, origin: 'data', label: ent.label });
  }
  // ring beams: at the upper floor slab they lie on the wall line of the plate; at the knee wall top on the eaves purlin line
  for (const e of els.filter(x => x.role === 'ring-beam')) {
    const nd = nodeById.get(e.id), bx = nd.box, total = matWeight(e.props.volumeM3, rcId), up = /slab/.test(e.id);
    const r = rect(bx), dir = (r[2] - r[0]) >= (r[3] - r[1]) ? 'x' : 'y', c = dir === 'x' ? (r[1] + r[3]) / 2 : (r[0] + r[2]) / 2, s0 = dir === 'x' ? r[0] : r[1], s1 = dir === 'x' ? r[2] : r[3];
    const ent = { id: 'ring-' + e.id, elements: [e.id], element: e.id, role: 'ring-beam', label: labelOf(e, e.id), material: rcId, case: 'G2', totalN: total, line: { dir, c: r4(c), s0: r4(s0), s1: r4(s1) }, on: up ? 'upper-slab' : 'eaves-purlin' };
    entities.loadOnly.push(ent); claim(e.id, ent.id);
    item('G2', { id: 'ring-' + e.id, kind: up ? 'plateLine' : 'purlinLine', plate: up ? 'upper-slab' : null, side: up ? null : (c < 5 ? 'south' : 'north'), line: ent.line, element: e.id, totalN: total, value: e.props.volumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: ent.label });
    if (up) { if (dir === 'x') gy(c, 3, 'ring beam'); else gx(c, 3, 'ring beam'); }
  }

  // ===== members =====
  const mkMember = (o) => { entities.members.push(o); return o; };
  const rectSec = (b, h) => ({ kind: 'rect', b: r6(b), h: r6(h) });
  // cellar beams (downstand, concentric with the ceiling slab) and columns
  for (const e of B.elements.filter(x => x.kind === 'beam')) {
    const r = rect(e.box), alongX = (r[2] - r[0]) >= (r[3] - r[1]), c = alongX ? (r[1] + r[3]) / 2 : (r[0] + r[2]) / 2, bw = alongX ? r[3] - r[1] : r[2] - r[0], hd = e.box[5] - e.box[2];
    const m = mkMember({
      id: e.id, element: e.id, elements: [e.id], role: 'cellar-beam', label: labelOf(e, e.id), material: rcId, section: rectSec(bw, hd + pCeil.t), graphSection: { b: r6(bw), h: r6(hd) }, host: 'cellar-ceiling',
      p1: alongX ? [r4(r[0]), r4(c), pCeil.z] : [r4(c), r4(r[1]), pCeil.z], p2: alongX ? [r4(r[2]), r4(c), pCeil.z] : [r4(c), r4(r[3]), pCeil.z], zAxis: null, releases: 'fixed', graphVolumeM3: r6(boxVol(e.box)),
      note: T('Section = the downstand plus the slab thickness, about the slab mid-plane; no T-action', 'Sección = el descuelgue más el espesor de la losa, respecto al plano medio; sin acción en T', 'Querschnitt = Unterzug plus Plattendicke um die Plattenmittelfläche; keine Plattenbalkenwirkung'),
    });
    claim(e.id, m.id); gridRect([m.p1[0], m.p1[1], m.p2[0], m.p2[1]], 3, m.id);
    if (alongX) gy(c, 4, m.id); else gx(c, 4, m.id);
    item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(m.graphVolumeM3, rcId), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label });
  }
  for (const e of B.elements.filter(x => x.kind === 'column')) {
    const cx = (e.box[0] + e.box[3]) / 2, cy = (e.box[1] + e.box[4]) / 2, bw = e.box[3] - e.box[0], dd = e.box[4] - e.box[1];
    const m = mkMember({
      id: e.id, element: e.id, elements: [e.id], role: 'cellar-column', label: labelOf(e, e.id), material: rcId, section: rectSec(bw, dd), graphSection: { b: r6(bw), h: r6(dd) }, host: null,
      p1: [r4(cx), r4(cy), pFloor.z], p2: [r4(cx), r4(cy), pCeil.z], hostEnds: ['cellar-floor', 'cellar-ceiling'], zAxis: null, releases: 'pin-pin', graphVolumeM3: r6(boxVol(e.box)),
      note: T('Pinned top and bottom, between the slab mid-planes', 'Articulada arriba y abajo, entre los planos medios de las losas', 'Oben und unten gelenkig, zwischen den Plattenmittelflächen'),
    });
    claim(e.id, m.id); gx(cx, 3, m.id); gy(cy, 3, m.id);
    item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(m.graphVolumeM3, rcId), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label });
  }
  // Unterzug-1 under the upper slab
  const uz = els.find(e => e.role === 'beam'), uzG = memberFromGeometry(geom(uz.guid));
  {
    const alongX = Math.abs(uzG.d[0]) > Math.abs(uzG.d[1]), cy = alongX ? (uzG.p1[1] + uzG.p2[1]) / 2 : null;
    const sec = { gB: uzG.b, gH: uzG.h, pB: uz.props.b, pH: uz.props.h };
    const m = mkMember({
      id: 'Unterzug-1', element: uz.guid, elements: [uz.guid], role: 'beam', label: labelOf(uz, 'Unterzug-1'), material: rcId, section: rectSec(uz.props.b, uz.props.h + pUpper.t), graphSection: { b: uz.props.b, h: uz.props.h }, host: 'upper-slab',
      p1: alongX ? [r4(Math.min(uzG.p1[0], uzG.p2[0])), r4(cy), pUpper.z] : null, p2: alongX ? [r4(Math.max(uzG.p1[0], uzG.p2[0])), r4(cy), pUpper.z] : null, zAxis: null, releases: 'fixed', graphVolumeM3: uz.props.volumeM3, sectionCheck: sec,
      note: T('Section = the beam plus the slab thickness about the slab mid-plane; no T-action', 'Sección = la viga más el espesor de la losa; sin acción en T', 'Querschnitt = Unterzug plus Plattendicke; keine Plattenbalkenwirkung'),
    });
    claim(uz.guid, m.id); gridRect([m.p1[0], m.p1[1], m.p2[0], m.p2[1]], 3, m.id); gy(cy, 4, m.id);
    item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: uz.guid, totalN: matWeight(m.graphVolumeM3, rcId), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label });
  }
  // the roof: rafters, purlins, ridge beam
  const timber = MAT.timber;
  const addTimber = (e, nm, role, extra) => {
    const gm = memberFromGeometry(geom(e.guid)), sec = { gB: r4(gm.b), gH: r4(gm.h), pB: e.props.b, pH: e.props.h };
    const m = mkMember(Object.assign({
      id: nm, element: e.guid, elements: [e.guid], role, label: labelOf(e, nm), material: timber, section: rectSec(e.props.b, e.props.h), graphSection: { b: e.props.b, h: e.props.h }, host: null,
      p1: gm.p1.map(r4), p2: gm.p2.map(r4), zAxis: null, releases: 'fixed', graphVolumeM3: e.props.volumeM3, sectionCheck: sec,
    }, extra || {}));
    claim(e.guid, m.id);
    item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.guid, totalN: matWeight(m.graphVolumeM3, timber), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label });
    return m;
  };
  const ridge = addTimber(ridgeEl, 'First', 'ridge-purlin'), eavesM = purlins.map(e => addTimber(e, e.name, 'eaves-purlin'));
  for (const m of eavesM) { m.side = m.p1[1] < 5 ? 'south' : 'north'; gy(m.p1[1], 4, 'purlin line'); }
  const cut = (S.roofWindow && S.roofWindow.structure && S.roofWindow.structure.cutRafter) || {};
  const rafterEls = els.filter(e => e.role === 'rafter'), rafters = [];
  for (const e of rafterEls) {
    if (cut.guid && e.guid === cut.guid) {   // the cut rafter is not modelled whole: its stubs are, and it is accounted for by them
      const gm = memberFromGeometry(geom(e.guid)); cut.geo = gm; cut.el = e; continue;
    }
    const m = addTimber(e, e.name, 'rafter'); m.side = m.p1[1] < 5 ? 'south' : 'north'; m.xc = r4((m.p1[0] + m.p2[0]) / 2); rafters.push(m);
  }
  // stubs of the cut rafter, trimmers, collar ties, posts, braces
  const stubEls = els.filter(e => e.role === 'rafter-stub'), cutM = cut.geo;
  const stubs = [];
  for (const e of stubEls) {
    const pr = e.props, dirv = cutM.d, L = cutM.length, pt = s => add(cutM.p1, mul(dirv, s));
    const sFrom = pr.lengthFromM, sTo = Math.min(pr.lengthToM, L);
    const m = mkMember({
      id: e.id, element: e.id, elements: [e.id], role: 'rafter-stub', label: labelOf(nodeById.get(e.id) || e, e.id), material: timber, section: rectSec(pr.b, pr.h), graphSection: { b: pr.b, h: pr.h }, host: null,
      p1: pt(sFrom).map(r4), p2: pt(sTo).map(r4), zAxis: null, releases: 'fixed', graphVolumeM3: pr.volumeM3, cutRafter: cut.guid, side: 'north', xc: r4(cutM.p1[0]), sOnCut: [sFrom, sTo],
    });
    claim(e.id, m.id); stubs.push(m);
    item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(pr.volumeM3, timber), value: pr.volumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label });
  }
  // the cut rafter's own element: idealised by its two stubs; its graph weight is replaced by theirs (they are the same timber)
  claim(cut.guid, stubs.map(s => s.id).join('+'));
  cut.note = T('Cut rafter Sparren-7: idealised by its two stubs (the removed part is the roof window opening)', 'Par cortado Sparren-7: idealizado por sus dos tramos (la parte retirada es el hueco de la ventana de tejado)', 'Gekappter Sparren Sparren-7: durch seine zwei Stücke abgebildet (der entfernte Teil ist die Dachfensteröffnung)');
  const boxMember = (e, role, extra) => {
    const nd = nodeById.get(e.id), b = nd.box, ext = [b[3] - b[0], b[4] - b[1], b[5] - b[2]], k = ext.indexOf(Math.max(...ext));
    const c = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2], p1 = c.slice(), p2 = c.slice();
    p1[k] = b[k]; p2[k] = b[k + 3];
    if (nd.a && nd.b) { p1[0] = nd.a[0]; p1[1] = nd.a[1]; p1[2] = nd.a[2]; p2[0] = nd.b[0]; p2[1] = nd.b[1]; p2[2] = nd.b[2]; }
    return Object.assign({ id: e.id, element: e.id, elements: [e.id], role, label: labelOf(nodeById.get(e.id) || e, e.id), p1: p1.map(r4), p2: p2.map(r4), host: null, zAxis: null, releases: 'pin-pin', graphVolumeM3: e.props.volumeM3 }, extra || {});
  };
  const posts = els.filter(e => e.role === 'post').map(e => {
    const nd = nodeById.get(e.id), m = mkMember(boxMember(e, 'post', { material: timber, section: rectSec(e.props.b, e.props.h), graphSection: { b: e.props.b, h: e.props.h } }));
    claim(e.id, m.id); item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(m.graphVolumeM3, timber), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label });
    gx(m.p1[0], 3, m.id); gy(m.p1[1], 3, m.id); return m;
  });
  const ties = els.filter(e => e.role === 'collar-tie').map(e => {
    const m = mkMember(boxMember(e, 'collar-tie', { material: timber, section: rectSec(e.props.b, e.props.h), graphSection: { b: e.props.b, h: e.props.h } }));
    claim(e.id, m.id); item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(m.graphVolumeM3, timber), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label }); return m;
  });
  const trimmers = els.filter(e => e.role === 'roof-trimmer').map(e => {
    const m = mkMember(boxMember(e, 'roof-trimmer', { material: timber, section: rectSec(e.props.b, e.props.h), graphSection: { b: e.props.b, h: e.props.h }, bearsOnGuids: e.bearsOn.filter(g => byKey.has(g)) }));
    claim(e.id, m.id); item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(m.graphVolumeM3, timber), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label }); return m;
  });
  const braces = els.filter(e => e.role === 'bracing').map(e => {
    const m = mkMember(boxMember(e, 'bracing', { material: MAT.steel, section: rectSec(e.props.h, e.props.b), graphSection: { b: e.props.b, h: e.props.h }, note: T('Flat 40 x 5 with the wide side in the vertical plane (the section axes are swapped so that it does not sag under its own weight; it works in tension)', 'Pletina 40 x 5 con el lado ancho en el plano vertical (ejes de la sección intercambiados para que no se flexe con su peso; trabaja a tracción)', 'Flachstahl 40 x 5 mit der breiten Seite in der Vertikalebene (Querschnittsachsen vertauscht, damit er unter Eigengewicht nicht durchhängt; er arbeitet auf Zug)') }));
    claim(e.id, m.id); item('G1', { id: 'self-' + m.id, kind: 'memberSelf', member: m.id, element: e.id, totalN: matWeight(m.graphVolumeM3, MAT.steel), value: m.graphVolumeM3, unit: 'm3', source: SRC.graphWeight, origin: 'data', label: m.label }); return m;
  });
  const memById = new Map(entities.members.map(m => [m.id, m]));

  // ===== connections (found by geometry) =====
  const connections = [], restraints = [];
  const conn = (o) => { connections.push(o); return o; };
  const lineDist = (p, a, b) => { const d = sub(b, a), L2 = dot(d, d), s = Math.max(0, Math.min(1, dot(sub(p, a), d) / L2)), q = add(a, mul(d, s)); return { s: s * Math.sqrt(L2), d: len(sub(p, q)), q }; };
  const nearestOn = (m, p) => lineDist(p, m.p1, m.p2);
  const yAtZ = (m, y) => { const d = sub(m.p2, m.p1); return (y - m.p1[1]) / d[1] * len(d); };
  for (const r of rafters) {
    const eaves = eavesM.find(p => p.side === r.side);
    const se = yAtZ(r, (eaves.p1[1] + eaves.p2[1]) / 2), sr = len(sub(r.p2, r.p1)), xAt = s => r.p1[0] + (r.p2[0] - r.p1[0]) * s / sr;   // the purlin's node is put under the rafter's own line
    conn({ id: 'eaves-' + r.id, kind: 'eaves', a: { member: eaves.id, s: r6(xAt(se) - eaves.p1[0]) }, b: { member: r.id, s: r6(se) } });
    conn({ id: 'ridge-' + r.id, kind: 'ridge', a: { member: ridge.id, s: r6(xAt(sr) - ridge.p1[0]) }, b: { member: r.id, s: r6(sr) } });
  }
  for (const s of stubs) {
    const eaves = eavesM.find(p => p.side === s.side), low = s.sOnCut[0] === 0, sl = len(sub(s.p2, s.p1));
    const xAt = u => s.p1[0] + (s.p2[0] - s.p1[0]) * u / sl, se = yAtZ(s, (eaves.p1[1] + eaves.p2[1]) / 2);
    if (low) conn({ id: 'eaves-' + s.id, kind: 'eaves', a: { member: eaves.id, s: r6(xAt(se) - eaves.p1[0]) }, b: { member: s.id, s: r6(se) } });
    else conn({ id: 'ridge-' + s.id, kind: 'ridge', a: { member: ridge.id, s: r6(xAt(sl) - ridge.p1[0]) }, b: { member: s.id, s: r6(sl) } });
  }
  const pinTo = (idPrefix, m, endIdx, candidates, tol, kind) => {
    const pt = endIdx === 0 ? m.p1 : m.p2, best = candidates.map(c => ({ c, n: nearestOn(c, pt) })).sort((u, v) => u.n.d - v.n.d)[0];
    if (!best || best.n.d > tol) { issues.push({ member: m.id, end: endIdx, why: 'no support found within ' + tol + ' m', nearest: best && best.n.d }); return null; }
    return conn({ id: idPrefix + '-' + m.id + '-' + endIdx, kind: kind || 'pin', a: { member: best.c.id, s: r4(best.n.s) }, b: { member: m.id, s: r4(endIdx === 0 ? 0 : len(sub(m.p2, m.p1))) }, gap: r4(best.n.d) });
  };
  const rafterPool = rafters.concat(stubs);
  for (const t of ties) { for (const k of [0, 1]) pinTo('tie', t, k, rafterPool, 0.25); }
  for (const b of braces) { for (const k of [0, 1]) pinTo('brace', b, k, rafterPool, 0.25); }
  for (const t of trimmers) {
    for (const k of [0, 1]) pinTo('trim', t, k, rafters, 0.3);
  }
  for (const s of stubs) {
    const low = s.sOnCut[0] === 0, tr = trimmers.find(t => /roofwindow/.test(t.id) && (low ? /low/.test(t.id) : /up/.test(t.id))), sl = len(sub(s.p2, s.p1));
    const pt = low ? s.p2 : s.p1, n = nearestOn(tr, pt);
    conn({ id: 'stubtrim-' + s.id, kind: 'pin', a: { member: tr.id, s: r4(n.s) }, b: { member: s.id, s: low ? r4(sl) : 0 }, gap: r4(n.d) });
  }
  // posts under the ridge beam and on the upper slab
  for (const p of posts) {
    conn({ id: 'post-top-' + p.id, kind: 'pin', a: { member: ridge.id, s: r4(p.p2[0] - ridge.p1[0]) }, b: { member: p.id, s: r4(len(sub(p.p2, p.p1))) } });
    conn({ id: 'post-base-' + p.id, kind: 'plate-pin', a: { plate: 'upper-slab', at: [r4(p.p1[0]), r4(p.p1[1])] }, b: { member: p.id, s: 0 } });
  }
  // restraints: the gable walls hold the ridge beam's ends horizontally; axial stops (artificial, listed); the knee walls hold the purlin thrust only in `held`
  const ridgeL = len(sub(ridge.p2, ridge.p1));
  restraints.push({ id: 'ridge-west-y', member: ridge.id, s: r4(0.15 - ridge.p1[0]), dir: [0, 1, 0], mode: 'always', label: T('Gable wall holds the ridge beam across (west)', 'El hastial sujeta la cumbrera transversalmente (oeste)', 'Giebelwand hält den First quer (West)') });
  restraints.push({ id: 'ridge-east-y', member: ridge.id, s: r4(11.85 - ridge.p1[0]), dir: [0, 1, 0], mode: 'always', label: T('Gable wall holds the ridge beam across (east)', 'El hastial sujeta la cumbrera transversalmente (este)', 'Giebelwand hält den First quer (Ost)') });
  restraints.push({ id: 'ridge-west-x', member: ridge.id, s: r4(0.15 - ridge.p1[0]), dir: [1, 0, 0], mode: 'always', stop: true, label: T('Axial stop of the ridge beam at the west gable wall', 'Tope axial de la cumbrera en el hastial oeste', 'Axialer Anschlag des Firsts an der Westgiebelwand') });
  restraints.push({ id: 'ridge-west-twist', member: ridge.id, s: r4(0.15 - ridge.p1[0]), dir: [1, 0, 0], kind: 'rotation', mode: 'always', stop: true, label: T('Torsion stop of the ridge beam at the west gable wall', 'Tope de torsión de la cumbrera en el hastial oeste', 'Torsionsanschlag des Firsts an der Westgiebelwand') });
  for (const p of eavesM) {
    restraints.push({ id: 'stop-' + p.id, member: p.id, s: r4(6 - p.p1[0]), dir: [1, 0, 0], mode: 'always', stop: true, label: T('Axial stop of the eaves purlin at mid-length', 'Tope axial de la correa de alero a media longitud', 'Axialer Anschlag der Fußpfette in Feldmitte') });
    restraints.push({ id: 'twist-' + p.id, member: p.id, s: r4(6 - p.p1[0]), dir: [1, 0, 0], kind: 'rotation', mode: 'always', stop: true, label: T('Torsion stop of the eaves purlin at mid-length', 'Tope de torsión de la correa de alero a media longitud', 'Torsionsanschlag der Fußpfette in Feldmitte') });
    restraints.push({ id: 'head-' + p.id, member: p.id, s: 'wallNodes', dir: [0, 1, 0], mode: 'always', label: T('Wall head holds the eaves purlin across (anchored on the wall plate); it takes the rafter thrust only when the rafters are pinned to it (eaves: held)', 'La coronación del muro sujeta la correa de alero transversalmente (anclada a la solera); toma el empuje de los pares solo si estos están articulados a ella (alero: retenido)', 'Der Wandkopf hält die Fußpfette quer (auf der Mauerlatte verankert); er nimmt den Sparrenschub nur auf, wenn die Sparren an die Pfette angeschlossen sind (Traufe: gehalten)') });
  }
  // knee walls and gable walls point at the purlin / ridge members
  for (const w of entities.walls) if (w.kind === 'ifc' && w.loadBearing && w.lower === 'upper-slab') {
    if (w.upper.kind === 'member') { const pu = eavesM.find(p => Math.abs(p.p1[1] - w.c) < 0.5); w.upper.member = pu.id; w.upper.z = pu.p1[2]; }
    else if (w.upper.kind === 'point') { w.upper.z = ridge.p1[2]; w.upper.at = w.dir === 'y' ? [w.c, 5.0] : [5.0, w.c]; w.upper.member = ridge.id; gx(w.upper.at[0], 3, 'ridge bearing'); gy(w.upper.at[1], 3, 'ridge bearing'); }
  }
  grid.x = grid.x.filter(g => g.w > 0); grid.y = grid.y.filter(g => g.w > 0);

  // ===== loads: G2 =====
  const rooms0 = (S.rooms || []).filter(r => r.storey === 0), rooms1 = (S.rooms || []).filter(r => r.storey === 1);
  const buildUps = new Map(((S.materials && S.materials.buildUps) || []).map(b => [b.id, b]));
  const finishPa = (bu) => {   // layers above the structural slab, N/m2
    const out = []; let sum = 0;
    for (const l of bu.layers) { if (l.material === rcId) break; const w = l.thicknessM * dens(l.material) * G * (l.areaFraction == null ? 1 : l.areaFraction); out.push({ material: l.material, thicknessM: l.thicknessM, densityKgM3: dens(l.material), pa: w }); sum += w; }
    return { layers: out, pa: sum };
  };
  {
    const tiles = buildUps.get('bu-floor-ground-tiles'), parq = buildUps.get('bu-floor-ground-parquet'), fT = finishPa(tiles), fP = finishPa(parq);
    const groups = [['tiles', fT, rooms0.filter(r => /Bad|Küche|Flur/.test(r.label))], ['parquet', fP, rooms0.filter(r => !/Bad|Küche|Flur/.test(r.label))]];
    for (const [nm, f, rs] of groups) {
      if (!rs.length) continue;
      const region = { polys: rs.map(r => r.polygon.map(p => p.slice())), holes: [] }, area = regionArea(region);
      item('G2', { id: 'finish-ground-' + nm, kind: 'areal', plate: 'ground-slab', region, areaM2: r6(area), pressurePa: f.pa, totalN: f.pa * area, layers: f.layers, element: 'screed-eg', elements: ['screed-eg', 'layer-impact'], value: r4(f.pa / 1000), unit: 'kN/m2', source: SRC.buildUp, origin: 'data', label: T('Floor finish, ground floor (' + nm + ')', 'Acabado de suelo, planta baja (' + ({ tiles: 'baldosas', parquet: 'parquet' }[nm] || nm) + ')', 'Bodenbelag Erdgeschoss (' + ({ tiles: 'Fliesen', parquet: 'Parkett' }[nm] || nm) + ')') });
      for (const r of rs) for (const p of r.polygon) { gx(p[0], 1, 'room ' + r.label); gy(p[1], 1, 'room ' + r.label); }
    }
    const bu = buildUps.get('bu-floor-upper'), fU = finishPa(bu), g1 = rooms1[0], region = { polys: [g1.polygon.map(p => p.slice())], holes: pUpper.holes.map(h => h.slice()) }, area = regionArea(region);
    item('G2', { id: 'finish-upper', kind: 'areal', plate: 'upper-slab', region, areaM2: r6(area), pressurePa: fU.pa, totalN: fU.pa * area, layers: fU.layers, element: 'screed-og-1', elements: ['screed-og-1', 'screed-og-2'], value: r4(fU.pa / 1000), unit: 'kN/m2', source: SRC.buildUp, origin: 'data', label: T('Floor finish, upper floor', 'Acabado de suelo, planta alta', 'Bodenbelag Obergeschoss') });
    for (const p of g1.polygon) { gx(p[0], 1, 'room'); gy(p[1], 1, 'room'); }
    const entG = { id: 'finish-ground', elements: ['screed-eg', 'layer-impact'], element: 'screed-eg', role: 'floor-finish', label: T('Floor finishes, ground floor', 'Acabados de suelo, planta baja', 'Bodenaufbau Erdgeschoss'), material: 'mat-screed-cement', case: 'G2', attachedTo: 'ground-slab', totalN: cases.G2.filter(i => /^finish-ground/.test(i.id)).reduce((s, i) => s + i.totalN, 0) };
    const entU = { id: 'finish-upper', elements: ['screed-og-1', 'screed-og-2'], element: 'screed-og-1', role: 'floor-finish', label: T('Floor finishes, upper floor', 'Acabados de suelo, planta alta', 'Bodenaufbau Obergeschoss'), material: 'mat-screed-cement', case: 'G2', attachedTo: 'upper-slab', totalN: fU.pa * area };
    entities.loadOnly.push(entG, entU); claim(entG.elements, entG.id); claim(entU.elements, entU.id);
  }
  // the XPS under the ground slab and the membrane: the XPS is the soft bed (stiffness); both weigh on the cellar ceiling slab
  {
    const xps = byKey.get('layer-xps'), mem = byKey.get('layer-membrane'), xw = xps.props.volumeM3 * dens(xps.material) * G, mw = mem.props.volumeM3 * dens(mem.material) * G;
    const bed = { id: 'bed-ground', elements: ['layer-xps', 'layer-membrane'], element: 'layer-xps', role: 'bed', label: T('Insulation bed between the cellar ceiling and the ground slab', 'Lecho aislante entre el techo del sótano y la solera', 'Dämmlage zwischen Kellerdecke und Bodenplatte'), material: xps.material, thicknessM: xps.props.thicknessM, kind: 'bed' };
    entities.beds.push(bed); claim(bed.elements, bed.id); pGround.support.softThicknessM = xps.props.thicknessM; pGround.support.softMaterial = MAT.xps;
    item('G2', { id: 'xps-membrane', kind: 'plateSelf', plate: 'cellar-ceiling', element: 'layer-xps', elements: bed.elements, totalN: xw + mw, value: r4((xw + mw) / 1000), unit: 'kN', source: SRC.graphWeight, origin: 'data', label: bed.label });
  }
  // roof covering on the rafters, snow on plan, by the real spacing; the cut rafter's share goes to its stubs
  const roofEls = els.filter(e => e.role === 'roof-covering'), snowLoadDefault = (st.loads && st.loads.snow && st.loads.snow.roofKNm2OnPlan) || 0.52;
  const covKN = (st.loads && st.loads.roofCoveringKNm2OnSlope) || 0.85;
  for (const rf of roofEls) {
    const supp = new Set(rf.bearsOn), list = rafters.filter(r => rafterEls.some(e => e.name === r.id && supp.has(e.guid))), cutHere = cut.guid && supp.has(cut.guid);
    const xs = list.map(r => r.xc).concat(cutHere ? [r4(cut.geo.p1[0])] : []).sort((a, b) => a - b);
    const gR = bboxOf(geom(rf.guid)), xmin = gR.mn[0], xmax = gR.mx[0];
    const trib = x => { const i = xs.indexOf(x), l = i > 0 ? xs[i - 1] : null, r = i < xs.length - 1 ? xs[i + 1] : null; return ((r == null ? xmax : (x + r) / 2) - (l == null ? xmin : (l + x) / 2)); };
    const members = list.map(r => ({ id: r.id, share: trib(r.xc) * len(sub(r.p2, r.p1)), trib: r4(trib(r.xc)) }));
    if (cutHere) { const tw = trib(r4(cut.geo.p1[0])), tot = stubs.reduce((s, m) => s + len(sub(m.p2, m.p1)), 0); for (const sm of stubs) members.push({ id: sm.id, share: tw * cut.geo.length * len(sub(sm.p2, sm.p1)) / tot, trib: r4(tw) }); }
    const slope = rf.props.slopeAreaM2, pitch = (rf.props.pitchDeg || 30) * Math.PI / 180, ent = { id: 'roof-covering-' + rf.name, elements: [rf.guid], element: rf.guid, role: 'roof-covering', label: labelOf(rf, rf.name), material: rf.material || '', case: 'G2', attachedTo: members.length + ' rafters', totalN: (rf.props.arealLoadKNm2 || covKN) * 1000 * slope };
    entities.loadOnly.push(ent); claim(rf.guid, ent.id);
    item('G2', { id: 'covering-' + rf.name, kind: 'rafterGroup', mode: 'global', members, element: rf.guid, totalN: ent.totalN, areaM2: slope, value: rf.props.arealLoadKNm2 || covKN, unit: 'kN/m2', source: SRC.roof, origin: 'data', label: ent.label, where: 'slope' });
    const snowKN = P.snowKNm2, planA = slope * Math.cos(pitch);
    item('S', { id: 'snow-' + rf.name, kind: 'rafterGroup', mode: 'projected', members, element: rf.guid, totalN: snowKN * 1000 * planA, areaM2: r4(planA), value: snowKN, unit: 'kN/m2', source: SRC.snow, origin: snowKN === snowLoadDefault ? 'data' : 'assumption', label: T('Snow on the roof, ' + rf.name, 'Nieve sobre la cubierta, ' + rf.name, 'Schnee auf dem Dach, ' + rf.name), where: 'plan' });
  }
  // the stair
  {
    const stair = els.find(e => e.role === 'stair'), sg = geom(stair.guid), bb = bboxOf(sg), cx = (bb.mn[0] + bb.mx[0]) / 2, cy = (bb.mn[1] + bb.mx[1]) / 2, W = stair.props.selfWeightKN * 1000;
    const ent = { id: 'stair', elements: [stair.guid], element: stair.guid, role: 'stair', label: labelOf(stair, 'Stair'), material: stair.material, case: 'G2', attachedTo: 'ground-slab + upper-slab', totalN: W };
    entities.loadOnly.push(ent); claim(stair.guid, ent.id);
    item('G2', { id: 'stair-foot', kind: 'nodalAt', plate: 'ground-slab', at: [r4(cx), r4(cy)], totalN: W / 2, element: stair.guid, value: stair.props.selfWeightKN / 2, unit: 'kN', source: SRC.stair, origin: 'data', label: T('Stair, foot', 'Escalera, pie', 'Treppe, Fuß') });
    item('G2', { id: 'stair-head', kind: 'nodalAt', plate: 'upper-slab', at: [r4(cx), r4(cy)], totalN: W / 2, element: stair.guid, value: stair.props.selfWeightKN / 2, unit: 'kN', source: SRC.stair, origin: 'data', label: T('Stair, head', 'Escalera, cabeza', 'Treppe, Kopf') });
    gx(cx, 1, 'stair'); gy(cy, 1, 'stair');
  }
  // imposed loads
  {
    const qDefault = (st.loads && st.loads.imposedFloorKNm2) || 2;
    const origin = P.imposedKNm2 === qDefault ? 'data' : 'assumption';
    const gR = { polys: rooms0.map(r => r.polygon.map(p => p.slice())), holes: [] }, gA = regionArea(gR);
    item('Q', { id: 'imposed-ground', kind: 'areal', plate: 'ground-slab', region: gR, areaM2: r6(gA), pressurePa: P.imposedKNm2 * 1000, totalN: P.imposedKNm2 * 1000 * gA, element: gp.guid, value: P.imposedKNm2, unit: 'kN/m2', source: SRC.imposed, origin, label: T('Imposed load, ground floor', 'Sobrecarga de uso, planta baja', 'Nutzlast Erdgeschoss') });
    const uR = { polys: [rooms1[0].polygon.map(p => p.slice())], holes: pUpper.holes.map(h => h.slice()) }, uA = regionArea(uR);
    item('Q', { id: 'imposed-upper', kind: 'areal', plate: 'upper-slab', region: uR, areaM2: r6(uA), pressurePa: P.imposedKNm2 * 1000, totalN: P.imposedKNm2 * 1000 * uA, element: up.guid, value: P.imposedKNm2, unit: 'kN/m2', source: SRC.imposed, origin, label: T('Imposed load, upper floor', 'Sobrecarga de uso, planta alta', 'Nutzlast Obergeschoss') });
    const cR = { polys: [cellarRoom.polygon.map(p => p.slice())], holes: [] }, cA = regionArea(cR);
    item('Q', { id: 'imposed-cellar', kind: 'areal', plate: 'cellar-floor', region: cR, areaM2: r6(cA), pressurePa: P.cellarImposedKNm2 * 1000, totalN: P.cellarImposedKNm2 * 1000 * cA, element: cellarFloor.id, value: P.cellarImposedKNm2, unit: 'kN/m2', source: SRC.cellarImposed, origin: 'assumption', label: T('Imposed load, cellar', 'Sobrecarga de uso, sótano', 'Nutzlast Keller') });
  }
  // the non-bearing wall's weight is a G2 line load on the ground slab
  for (const w of entities.walls.filter(x => !x.loadBearing)) {
    const k = cases.G1.findIndex(i => i.kind === 'wallLine' && i.wall === w.id);
    if (k >= 0) { const [it] = cases.G1.splice(k, 1); it.id = 'nonbearing-' + w.id; cases.G2.push(it); }
  }
  // not modelled
  const supersededSet = new Set(superseded.keys());
  const NM = {
    ground: T('The soil is the bed of the cellar floor (Winkler); it has no element of its own', 'El terreno es el lecho de la losa del sótano (Winkler); no tiene elemento propio', 'Der Baugrund ist die Bettung der Kellerbodenplatte (Winkler); er hat kein eigenes Element'),
    sup: id => T('Superseded by the cellar (' + superseded.get(id) + '): the data replaces it', 'Sustituido por el sótano (' + superseded.get(id) + '): los datos lo reemplazan', 'Durch den Keller ersetzt (' + superseded.get(id) + '): die Daten ersetzen es'),
    tiny: T('Weight under 1 kN with no position in the data: neither stiffness nor load of consequence', 'Peso inferior a 1 kN sin posición en los datos: sin rigidez ni carga relevantes', 'Gewicht unter 1 kN ohne Lage in den Daten: weder Steifigkeit noch nennenswerte Last'),
    trimmer: T('Lies inside the slab thickness (a 0.5 m strip of the slab itself): its concrete is already in the slab volume', 'Está dentro del espesor de la losa (una banda de 0,5 m de la propia losa): su hormigón ya está en el volumen de la losa', 'Liegt innerhalb der Plattendicke (ein 0,5 m Streifen der Platte selbst): sein Beton ist schon im Plattenvolumen'),
    outside: T('Outside the house footprint (the open stairwell of the cellar): bears on the soil, not part of the load path of the house', 'Fuera de la huella de la casa (el hueco abierto de la escalera del sótano): apoya en el terreno, no forma parte de la vía de carga de la casa', 'Außerhalb des Hausgrundrisses (offener Kellerabgang): lagert auf dem Boden, nicht Teil des Lastpfads des Hauses'),
    blinding: T('Lean-concrete blinding under the cellar floor: replaced by the soil bed', 'Hormigón de limpieza bajo la losa del sótano: sustituido por el lecho del terreno', 'Sauberkeitsschicht unter der Kellerbodenplatte: durch die Bettung ersetzt'),
    frame: T('Steel door lining of the cellar door: no structural role in this model', 'Marco de acero de la puerta del sótano: sin función estructural en este modelo', 'Stahlzarge der Kellertür: in diesem Modell ohne tragende Funktion'),
  };
  for (const e of els) {
    const id = e.guid || e.id;
    if (coverage.has(id)) continue;
    if (supersededSet.has(id)) skip(id, e.role, NM.sup(id));
    else if (id === 'ground') skip(id, e.role, NM.ground);
    else if (e.role === 'trimmer') skip(id, e.role, NM.trimmer);
    else if (['hearth-plate', 'perimeter-insulation', 'earth-electrode'].includes(e.role)) skip(id, e.role, NM.tiny);
    else issues.push({ element: id, why: 'not classified' });
  }
  for (const e of B.elements) {
    if (coverage.has(e.id)) continue;
    if (e.kind === 'blinding') skip(e.id, 'basement-' + e.kind, NM.blinding);
    else if (e.kind === 'door-frame') skip(e.id, 'basement-' + e.kind, NM.frame);
    else if (['stair-wall', 'kerb', 'stair-slab'].includes(e.kind)) skip(e.id, 'basement-' + e.kind, NM.outside);
    else issues.push({ element: e.id, why: 'not classified' });
  }

  // ===== sums, combinations, assumptions =====
  const sumGraphWeightN = {}; for (const c of Object.keys(cases)) sumGraphWeightN[c] = cases[c].reduce((s, i) => s + i.totalN, 0);
  const combinations = [
    { id: 'char', label: T('Characteristic: G1 + G2 + Q + S', 'Característica: G1 + G2 + Q + S', 'Charakteristisch: G1 + G2 + Q + S'), factors: { G1: 1, G2: 1, Q: 1, S: 1 }, note: null },
    { id: 'uls', label: T('Ultimate (EN 1990 fundamental combination factors, for illustration)', 'Último (factores de la combinación fundamental de EN 1990, a modo de ilustración)', 'Grenzzustand (Faktoren der Grundkombination nach EN 1990, zur Veranschaulichung)'), factors: { G1: P.gammaG, G2: P.gammaG, Q: P.gammaQ, S: r6(P.gammaQ * P.psi0S) }, note: T('Imposed load leading, snow with psi0 = ' + P.psi0S, 'Sobrecarga de uso dominante, nieve con psi0 = ' + P.psi0S, 'Nutzlast führend, Schnee mit psi0 = ' + P.psi0S) },
  ];
  const A = [];
  const as = (id, text, weight, value, unit) => A.push({ id, text, weight, value, unit });
  as('linear', T('Linear elastic, small displacements, a gravity analysis of the whole house: no cracking, no second-order effects, no creep.', 'Elástico lineal, pequeños desplazamientos, análisis gravitatorio de toda la casa: sin fisuración, sin efectos de segundo orden, sin fluencia.', 'Linear-elastisch, kleine Verschiebungen, eine Schwerkraftberechnung des ganzen Hauses: keine Rissbildung, keine Theorie zweiter Ordnung, kein Kriechen.'), 'high');
  as('plates', T('The four slabs are plates with the membrane held (ux, uy and rz fixed at every node): only bending is modelled, there is no diaphragm or in-plane action.', 'Las cuatro losas son placas con la membrana fijada (ux, uy y rz fijos en cada nodo): solo se modela la flexión, sin acción de diafragma ni en el plano.', 'Die vier Decken sind Platten mit gehaltener Membran (ux, uy und rz an jedem Knoten fest): nur Biegung wird abgebildet, keine Scheiben- oder Membranwirkung.'), 'medium');
  as('walls', T('Walls are rows of vertical axial springs between the plate below and the node above, k = E t (tributary length) / height. No in-plane (shear wall) action, no bending of walls, no buckling.', 'Los muros son filas de resortes axiales verticales entre la placa inferior y el nodo superior, k = E t (longitud tributaria) / altura. Sin acción en su plano (muro de cortante), sin flexión de muros, sin pandeo.', 'Wände sind Reihen vertikaler Axialfedern zwischen der Platte darunter und dem Knoten darüber, k = E t (Einflusslänge) / Höhe. Keine Scheibenwirkung, keine Wandbiegung, kein Knicken.'), 'high');
  as('openings', T('No spring across a door or window opening: the load goes round it through the slab. Lintels, ring beams and wall heads are not members; their weight is a line load on their wall.', 'Sin resorte a través de una puerta o ventana: la carga la rodea por la losa. Dinteles, zunchos y cabezas de muro no son barras; su peso es una carga lineal sobre su muro.', 'Keine Feder über einer Tür- oder Fensteröffnung: die Last läuft über die Decke herum. Stürze, Ringanker und Wandköpfe sind keine Stäbe; ihr Gewicht ist eine Linienlast auf der Wand.'), 'medium');
  as('soil', T('The cellar floor lies on a linear Winkler bed (no uplift check, no consolidation).', 'La losa del sótano apoya en un lecho Winkler lineal (sin comprobar el levantamiento, sin consolidación).', 'Die Kellerbodenplatte liegt auf einer linearen Winkler-Bettung (kein Abheben, keine Setzung).'), 'high', P.soilKsNm3, 'N/m3');
  as('ground-bed', T('The ground slab lies on the cellar ceiling slab through a bed: the 0.10 m XPS layer as springs k = E_xps / 0.10 m per m2, and under load-bearing wall lines a stiff concrete bearing (E_c / 0.11 m). The data leaves the 0.11 m between the two slabs under the walls undefined.', 'La solera apoya en el techo del sótano por un lecho: la capa de XPS de 0,10 m como resortes k = E_xps / 0,10 m por m2 y, bajo los muros de carga, un apoyo rígido de hormigón (E_c / 0,11 m). Los datos no definen los 0,11 m entre las dos losas bajo los muros.', 'Die Bodenplatte liegt über eine Bettung auf der Kellerdecke: die 0,10 m XPS als Federn k = E_xps / 0,10 m je m2, unter tragenden Wandachsen ein steifes Betonlager (E_c / 0,11 m). Die Daten lassen die 0,11 m zwischen beiden Platten unter den Wänden offen.'), 'high', 0.11, 'm');
  as('beams', T('Downstand beams (cellar, Unterzug-1) are rectangular sections of the downstand plus the slab thickness, concentric with the slab plane, without T-action: the slab strip over the beam is counted in both.', 'Las vigas descolgadas (sótano, Unterzug-1) son secciones rectangulares del descuelgue más el espesor de la losa, concéntricas con la losa, sin acción en T: la banda de losa sobre la viga se cuenta en ambas.', 'Unterzüge (Keller, Unterzug-1) sind Rechteckquerschnitte aus Unterzug plus Plattendicke, konzentrisch zur Platte, ohne Plattenbalkenwirkung: der Plattenstreifen über dem Unterzug zählt in beiden.'), 'medium');
  as('rigid-zones', T('Members run between node positions without rigid zones: the cellar columns are as long as the distance between the slab mid-planes (2.69 m, the clear column is 1.99 m), the walls likewise.', 'Las barras van entre posiciones de nodos sin zonas rígidas: los pilares del sótano miden la distancia entre planos medios de losas (2,69 m, el pilar libre mide 1,99 m), los muros igual.', 'Stäbe laufen ohne starre Zonen zwischen Knoten: die Kellerstützen sind so lang wie der Abstand der Plattenmittelflächen (2,69 m, die lichte Stütze 1,99 m), die Wände ebenso.'), 'low');
  as('cellar-foot', T('The cellar floor plate runs on to the wall axes (0.15 m beyond the slab outline of the data, under the wall foot), so that the wall springs stand on one vertical line; the weight of the slab is still that of the volume in the data.', 'La placa de suelo del sótano llega hasta los ejes de los muros (0,15 m más allá del contorno de los datos, bajo el pie del muro) para que los resortes estén en una vertical; el peso de la losa sigue siendo el volumen de los datos.', 'Die Kellerbodenplatte läuft bis zu den Wandachsen (0,15 m über den Umriss der Daten hinaus, unter dem Wandfuß), damit die Wandfedern auf einer Lotrechten stehen; das Gewicht der Platte bleibt das Datenvolumen.'), 'low', 0.15, 'm');
  as('pins', T('Roof joints are pinned bearings (links of stiffness kt on three translations, twist about the supported member held); eccentricities between the member axes are ignored.', 'Las uniones de la cubierta son apoyos articulados (enlaces de rigidez kt en tres traslaciones, giro del elemento apoyado retenido); se ignoran las excentricidades entre ejes.', 'Dachanschlüsse sind gelenkige Auflager (Verbindungen mit Steifigkeit kt in drei Translationen, Verdrehung des aufgelagerten Stabs gehalten); Exzentrizitäten zwischen den Stabachsen bleiben unberücksichtigt.'), 'medium', P.linkStiffness, 'N/m');
  as('eaves-' + P.eaves, P.eaves === 'sliding'
    ? T('Eaves: the rafter rests on the eaves purlin (vertical and along the purlin held) and may slide across it: simply supported on eaves and ridge purlin, as the data states; the roof load goes into the ridge beam and its posts.', 'Alero: el par apoya en la correa de alero (vertical y a lo largo de la correa retenidos) y puede deslizar transversalmente: simplemente apoyado en correa de alero y cumbrera, como dicen los datos; la carga va a la cumbrera y sus pilares.', 'Traufe: der Sparren liegt auf der Fußpfette (vertikal und längs der Pfette gehalten) und kann quer gleiten: frei aufgelagert auf Fuß- und Firstpfette, wie die Daten sagen; die Dachlast geht in den First und seine Stützen.')
    : T('Eaves: the wall heads hold the thrust (the rafter is pinned to the purlin and the purlin held across): rafter pairs act as a three-hinged frame.', 'Alero: las coronaciones de los muros retienen el empuje (el par está articulado a la correa y la correa retenida transversalmente): los pares forman un pórtico de tres articulaciones.', 'Traufe: die Wandköpfe halten den Schub (der Sparren ist an die Pfette angeschlossen, die Pfette quer gehalten): Sparrenpaare wirken als Dreigelenkrahmen.'), 'high', P.eaves, '');
  as('stops', T('Artificial restraints listed as such: the gable walls hold the ridge beam across at both ends; the wall heads hold each eaves purlin across at every wall node (anchored on the wall plate: in `sliding` they carry nothing, in `held` the rafter thrust); one axial stop and one torsion stop each on the ridge beam (west gable wall) and on each eaves purlin (mid-length). Stiffness = linkStiffness (rotations: 1 % of it in N m/rad).', 'Sujeciones artificiales declaradas: los hastiales sujetan la cumbrera en ambos extremos; un tope axial en la cumbrera (hastial oeste) y uno en cada correa de alero (a media longitud). Rigidez = linkStiffness.', 'Künstliche Halterungen, als solche ausgewiesen: die Giebelwände halten den First an beiden Enden quer; die Wandköpfe halten jede Fußpfette an jedem Wandknoten quer (auf der Mauerlatte verankert: bei `sliding` tragen sie nichts, bei `held` den Sparrenschub); je ein axialer Anschlag am First (Westgiebel) und an jeder Fußpfette (Feldmitte). Steifigkeit = linkStiffness.'), 'medium', P.linkStiffness, 'N/m');
  as('gable-bearing', T('The ridge beam ends bear on the gable walls over an assumed bearing length of 0.30 m.', 'Los extremos de la cumbrera apoyan en los hastiales sobre una longitud de apoyo supuesta de 0,30 m.', 'Die Firstenden liegen auf den Giebelwänden über eine angenommene Auflagerlänge von 0,30 m.'), 'medium', 0.3, 'm');
  as('braces', T('The four steel braces are tension flats; they are linear here (they also carry compression).', 'Los cuatro arriostramientos de acero son pletinas de tracción; aquí son lineales (también toman compresión).', 'Die vier Stahlbänder sind Zugbänder; hier linear (sie nehmen auch Druck auf).'), 'low');
  as('cellar-imposed', T('The cellar floor carries the same imposed load as the other floors (the data states none for it).', 'La losa del sótano soporta la misma sobrecarga que los otros forjados (los datos no dan ninguna).', 'Die Kellerbodenplatte trägt dieselbe Nutzlast wie die anderen Decken (die Daten nennen keine).'), 'low', P.cellarImposedKNm2, 'kN/m2');
  as('overlap', T('The IFC elements overlap (walls run to the top of the slab, ring beams lie in the slab): weights follow the graph volumes, so a little concrete is counted twice.', 'Los elementos IFC se solapan (muros hasta la cara superior del forjado, zunchos dentro del forjado): los pesos siguen los volúmenes del grafo, así que algo de hormigón se cuenta dos veces.', 'Die IFC-Elemente überlappen sich (Wände bis Oberkante Decke, Ringanker in der Decke): Gewichte folgen den Graph-Volumina, etwas Beton zählt doppelt.'), 'low');
  as('stair', T('The spiral stair is two nodal loads (foot on the ground slab, head on the upper slab), half of its weight each; it has no stiffness in the model.', 'La escalera de caracol son dos cargas nodales (pie en la solera, cabeza en el forjado), la mitad de su peso cada una; no tiene rigidez en el modelo.', 'Die Wendeltreppe sind zwei Knotenlasten (Fuß auf der Bodenplatte, Kopf auf der Decke), je die Hälfte ihres Gewichts; sie hat im Modell keine Steifigkeit.'), 'low');
  as('finishes', T('Floor finishes are the layers above the slab in the build-up of each room (tiles in Bad, Küche, Flur; parquet elsewhere), spread over the room polygons.', 'Los acabados son las capas sobre la losa del aparejo de cada habitación (azulejo en Bad, Küche, Flur; parquet en el resto), repartidas en el polígono de cada habitación.', 'Bodenbeläge sind die Schichten über der Decke im Aufbau jedes Raums (Fliesen in Bad, Küche, Flur; sonst Parkett), über die Raumpolygone verteilt.'), 'low');
  as('combinations', T('Combination factors follow the EN 1990 fundamental combination (1.35 permanent, 1.5 imposed, snow with psi0 = 0.5), for illustration; not a code check.', 'Los factores siguen la combinación fundamental de EN 1990 (1,35 permanentes, 1,5 variables, nieve con psi0 = 0,5), a modo de ilustración; no es una verificación normativa.', 'Die Faktoren folgen der Grundkombination nach EN 1990 (1,35 ständig, 1,5 veränderlich, Schnee mit psi0 = 0,5), zur Veranschaulichung; keine Normnachweise.'), 'low');

  const hashSource = JSON.stringify({ P, mats: Object.keys(mats).sort().map(k => [k, mats[k].E, mats[k].G, mats[k].nu, mats[k].rho]) });
  const caseInfo = {
    G1: T('Self weight of the modelled structure', 'Peso propio de la estructura modelada', 'Eigengewicht des modellierten Tragwerks'),
    G2: T('Permanent loads that are not structure', 'Cargas permanentes que no son estructura', 'Ständige Lasten, die nicht Tragwerk sind'),
    Q: T('Imposed floor load', 'Sobrecarga de uso', 'Nutzlast'), S: T('Snow on the roof', 'Nieve en la cubierta', 'Schnee auf dem Dach'),
  };
  return {
    version: 1, params: P, materials: mats, materialsHash: M.hash ? M.hash() : '', grid, plates: entities.plates, walls: entities.walls, members: entities.members, connections, restraints,
    beds: entities.beds, loadOnly: entities.loadOnly,
    loads: Object.keys(cases).map(id => ({ id, label: caseInfo[id], items: cases[id], totalN: sumGraphWeightN[id] })), combinations, assumptions: A, notModelled, issues,
    sumGraphWeightN, coverage: Object.fromEntries(coverage), cutRafter: { guid: cut.guid, stubs: stubs.map(s => s.id), note: cut.note }, hashSource,
  };
}
