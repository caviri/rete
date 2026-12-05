// The cellar (data 2026-12-05, `basement`): DESIGNED, not part of the KIT FZK-Haus model. Everything here is drawn from the data.
//   cutBasement(data)   before the batches are made (main.js, next to the roof window's hole): a real hole in the triangles of the IFC ground slab at
//                       `basement.opening.rect`, with four reveal faces. Picking, the shadow map, x-ray, the colour modes and a section cut see the hole because it is the
//                       geometry of the slab itself. Honest about it: the house model is fixed, the page cuts it where the data says the designed stair goes down.
//   initBasement(svc)   after the services layer: the walls, slabs, partition and hatch lining (`basement.elements`, one mesh per kind), the stair (`basement.stair`:
//                       treads, two stringers, two handrails), two point lights that follow the cellar's light fixtures, the rooms (`basement.rooms`, storey -1: a floor
//                       mesh each, pickable, with their outline), the hatch leaf and the door leaf (dynamic parts of their nodes, fixtures-basement.js), and first person:
//                       the cellar is the walker's storey -1 (app.walkLevels, walk.js floorZ), its walls are obstacles, the flight is registered with
//                       app.walk.addStair() while the hatch is open.
// The cellar is drawn only when it can be seen (the hatch open, the walker below, x-ray, a section cut, a camera below the ground): closed and seen from above it costs
// no draw call. The terrain is not inside it: the cellar is a closed box below the house, the ground's surface lies above its ceiling.
// Not modelled (said in the UI): the rooms are not in the thermal, CO2 and acoustics models; `typicalTemperatureC` is shown as an assumption.
// app.basement = { data, rooms(), room(id), roomAt(x, y), elements(), stair(), opening(), hatch(), setHatch(s), door(), setDoor(s), visible(), show(bool|null), objects, cut, flight() }; event 'basement'.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { t, lang, dl, fmtNum } from './i18n.js';
import { poseDyn } from './fixtures-things.js';
import { HATCH_OPEN, DOOR_OPEN } from './fixtures-basement.js';
import { registerActions } from './thing-actions.js';

const V3 = THREE.Vector3;
const lab = o => (o && o.labels && (o.labels[lang] || o.labels.en)) || (o && o.label) || '';
const nd = g => { g = g.index ? g.toNonIndexed() : g; if (g.attributes.uv) g.deleteAttribute('uv'); return g; };
let cutInfo = null;

// ---------- before the batches: the hole in the ground slab ----------
function clipPoly(poly, f) {   // Sutherland-Hodgman against f(p) >= 0, points are Vector3
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], fa = f(a), fb = f(b);
    if (fa >= 0) out.push(a);
    if ((fa >= 0) !== (fb >= 0)) out.push(a.clone().lerp(b, fa / (fa - fb)));
  }
  return out;
}
export function holeGeometry(src, matrixWorld, rect) {
  const [x0, y0, x1, y1] = rect, P = src.attributes.position, I = src.index, n = I ? I.count : P.count, inv = matrixWorld.clone().invert();
  const regions = [[p => x0 - p.x], [p => p.x - x1], [p => p.x - x0, p => x1 - p.x, p => y0 - p.y], [p => p.x - x0, p => x1 - p.x, p => p.y - y1]];
  const out = []; let hit = 0, zLo = Infinity, zHi = -Infinity;
  for (let i = 0; i + 2 < n; i += 3) {
    const tri = [0, 1, 2].map(k => new V3().fromBufferAttribute(P, I ? I.getX(i + k) : i + k).applyMatrix4(matrixWorld));
    const lo = { x: Math.min(tri[0].x, tri[1].x, tri[2].x), y: Math.min(tri[0].y, tri[1].y, tri[2].y) }, hi = { x: Math.max(tri[0].x, tri[1].x, tri[2].x), y: Math.max(tri[0].y, tri[1].y, tri[2].y) };
    for (const p of tri) { zLo = Math.min(zLo, p.z); zHi = Math.max(zHi, p.z); }
    if (hi.x <= x0 + 1e-9 || lo.x >= x1 - 1e-9 || hi.y <= y0 + 1e-9 || lo.y >= y1 - 1e-9) { out.push(tri); continue; }
    hit++;
    const fn = new V3().subVectors(tri[1], tri[0]).cross(new V3().subVectors(tri[2], tri[0]));
    for (const fs of regions) {
      let poly = tri.map(p => p.clone());
      for (const f of fs) { poly = clipPoly(poly, f); if (poly.length < 3) break; }
      for (let k = 1; k + 1 < poly.length; k++) {
        const q = [poly[0], poly[k], poly[k + 1]], qn = new V3().subVectors(q[1], q[0]).cross(new V3().subVectors(q[2], q[0]));
        if (qn.lengthSq() < 1e-16) continue;
        out.push(qn.dot(fn) < 0 ? [q[0], q[2], q[1]] : q);
      }
    }
  }
  if (!hit) return null;
  // the reveal: four faces through the slab's thickness, facing the middle of the hole
  const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], mid = new V3((x0 + x1) / 2, (y0 + y1) / 2, 0);
  for (let i = 0; i < 4; i++) {
    const a = c[i], b = c[(i + 1) % 4], q = [new V3(a[0], a[1], zLo), new V3(b[0], b[1], zLo), new V3(b[0], b[1], zHi), new V3(a[0], a[1], zHi)];
    const inward = new V3((mid.x - (a[0] + b[0]) / 2), (mid.y - (a[1] + b[1]) / 2), 0);
    for (const tr of [[q[0], q[1], q[2]], [q[0], q[2], q[3]]]) { const nn = new V3().subVectors(tr[1], tr[0]).cross(new V3().subVectors(tr[2], tr[0])); out.push(nn.dot(inward) < 0 ? [tr[0], tr[2], tr[1]] : tr); }
  }
  const pos = new Float32Array(out.length * 9), nor = new Float32Array(out.length * 9), uv = new Float32Array(out.length * 6), nm = new THREE.Matrix3().getNormalMatrix(inv);
  out.forEach((tr, i) => {
    const l = tr.map(p => p.clone().applyMatrix4(inv)), nn = new V3().subVectors(l[1], l[0]).cross(new V3().subVectors(l[2], l[0])).normalize();
    for (let k = 0; k < 3; k++) { pos.set([l[k].x, l[k].y, l[k].z], i * 9 + k * 3); nor.set([nn.x, nn.y, nn.z], i * 9 + k * 3); }
  });
  void nm;
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.computeBoundingBox(); g.computeBoundingSphere();
  return { geometry: g, triangles: out.length, zLo, zHi };
}
// a floor finish (a plane w x h centred on (cx, cy), materials.js buildRoomDecor) with the same rectangle left out; uv as PlaneGeometry's; null when the rectangle misses it
export function planeHole(cx, cy, w, h, rect) {
  const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2, a = Math.max(x0, rect[0]), b = Math.max(y0, rect[1]), c = Math.min(x1, rect[2]), d = Math.min(y1, rect[3]);
  if (c - a < 1e-6 || d - b < 1e-6) return null;
  const pos = [], nor = [], uv = [], idx = [];
  for (const [u0, v0, u1, v1] of [[x0, y0, a, y1], [c, y0, x1, y1], [a, y0, c, b], [a, d, c, y1]]) {
    if (u1 - u0 < 1e-6 || v1 - v0 < 1e-6) continue;
    const i = pos.length / 3;
    for (const [x, y] of [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]) { pos.push(x - cx, y - cy, 0); nor.push(0, 0, 1); uv.push((x - x0) / w, (y - y0) / h); }
    idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx);
  g.computeBoundingBox(); g.computeBoundingSphere(); return g;
}
export function cutBasement(data) {
  const B = data && data.basement; cutInfo = { hole: false };
  if (!B || !B.opening || !Array.isArray(B.opening.rect)) return cutInfo;
  { const rect = B.opening.rect.slice(); app.floorHoles = (app.floorHoles || []).filter(h => h.id !== 'cellar').concat([{ id: 'cellar', rect, cut: (cx, cy, w, h) => planeHole(cx, cy, w, h, rect) }]); }   // the floor finish of the room above gets the same hole (materials.js)
  const slab = app.meshByGuid.get(B.opening.cutsElement);
  if (!slab || !slab.isMesh) return cutInfo;
  slab.updateWorldMatrix(true, false);
  const r = holeGeometry(slab.geometry, slab.matrixWorld, B.opening.rect);
  if (r) { slab.geometry.dispose(); slab.geometry = r.geometry; cutInfo = { hole: true, element: B.opening.cutsElement, rect: B.opening.rect.slice(), triangles: r.triangles, zTop: r.zHi, zBottom: r.zLo }; }
  return cutInfo;
}

// ---------- after the services: the cellar ----------
export function initBasement(svc) {
  const data = svc && svc.data ? svc.data : app.systems, B = data && data.basement;
  if (!B || !Array.isArray(B.elements) || !B.stair) return null;
  const COL = Object.assign({ concrete: '#b9b6ae', floor: '#8f8c86', partition: '#d8d4c8', timber: '#a9834f', steel: '#4a4f55' }, (B.construction && B.construction.colours) || {});
  const root = new THREE.Group(); root.name = 'basement'; app.house.add(root);
  const mats = [];
  const M = (color, o = {}) => { const m = new THREE.MeshStandardMaterial({ color, roughness: 0.9, metalness: 0, ...o }); m.clippingPlanes = app.clipPlanes || null; m.clipShadows = true; mats.push(m); return m; };
  const boxGeo = b => nd(new THREE.BoxGeometry(b[3] - b[0], b[4] - b[1], b[5] - b[2]).translate((b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2));
  const objects = {}, KIND_MAT = { wall: M(COL.concrete), 'floor-slab': M(COL.floor), 'ceiling-slab': M(COL.concrete, { color: '#c9c6be' }), partition: M(COL.partition), 'hatch-lining': M(COL.timber, { roughness: 0.7 }) };
  const KIND_LABEL = { wall: 'Cellar walls (designed)', 'floor-slab': 'Cellar floor slab (designed)', 'ceiling-slab': 'Cellar ceiling slab (designed)', partition: 'Cellar partition (designed)', 'hatch-lining': 'Lining of the hatch opening (designed)', stair: 'Cellar stair (designed)' };
  const byKind = new Map(); for (const e of B.elements) { if (!byKind.has(e.kind)) byKind.set(e.kind, []); byKind.get(e.kind).push(e); }
  const pickOff = [];
  const hiddenRay = function (rc, hits) { if (root.visible) THREE.Mesh.prototype.raycast.call(this, rc, hits); };   // a ray (a click, the crosshair, an instrument) does not meet a cellar that is not drawn
  const addMesh = (key, geos, mat) => {
    const m = new THREE.Mesh(geos.length === 1 ? geos[0] : mergeGeometries(geos, false), mat); m.raycast = hiddenRay; m.name = 'basement-' + key; m.receiveShadow = true; m.userData.basement = key; root.add(m); objects[key] = m;
    if (app.registerPickable) pickOff.push(app.registerPickable(m, 'basement-' + key, { label: t(KIND_LABEL[key] || 'Cellar (designed)'), kind: 'basement', hint: () => t('Cellar (designed)') }));
    return m;
  };
  for (const [kind, els] of byKind) addMesh(kind, els.map(e => boxGeo(e.box)), KIND_MAT[kind] || M(COL.concrete));
  // the stair: treads on two stringers, a handrail on each side
  const S = B.stair, TT = S.treadThicknessM || 0.04, TD = S.treadDepthM || S.goingM, y0 = S.y0, y1 = S.y1, sgn = S.dir[0] >= 0 ? 1 : -1;
  const timber = [], steel = [];
  for (const tr of S.treads) timber.push(boxGeo([Math.min(tr.x1, tr.x1 - sgn * TD), y0 + 0.02, tr.z - TT, Math.max(tr.x1, tr.x1 - sgn * TD), y1 - 0.02, tr.z]));   // the back of a tread lies under the nosing of the one above
  const top = new V3(S.top[0], 0, S.top[2]), bot = new V3(S.bottom[0], 0, S.bottom[2]), run = bot.x - top.x, len = Math.hypot(run, bot.z - top.z), ang = Math.atan2(top.z - bot.z, Math.abs(run));
  const slope = (y, w, h, dz, extra = 0) => { const g = nd(new THREE.BoxGeometry(len + extra, w, h)); g.rotateY(sgn > 0 ? ang : -ang); g.translate((top.x + bot.x) / 2, y, (top.z + bot.z) / 2 + dz); return g; };
  steel.push(slope(y0 + 0.03, 0.02, 0.18, -0.12), slope(y1 - 0.03, 0.02, 0.18, -0.12));
  for (const hr of S.handrails || []) {
    steel.push(slope(hr.y, 0.035, 0.035, hr.heightM, -0.3));
    for (const f of [0.08, 0.5, 0.92]) { const x = top.x + run * f, z = top.z + (bot.z - top.z) * f; steel.push(boxGeo([x - 0.012, hr.y - 0.012, z - 0.05, x + 0.012, hr.y + 0.012, z + hr.heightM])); }
  }
  const stairMesh = addMesh('stair', timber, M(COL.timber, { roughness: 0.65 })); stairMesh.name = 'basement-stair';
  const steelMesh = new THREE.Mesh(mergeGeometries(steel, false), M(COL.steel, { roughness: 0.5, metalness: 0.5 })); steelMesh.name = 'basement-stair-steel'; steelMesh.userData.basement = 'stair-steel'; root.add(steelMesh); objects['stair-steel'] = steelMesh;
  // the buried pipes of the plant come through the cellar wall: the services layer draws a buried run only when the ground is see-through, so the stretch of such a
  // run that lies inside the plant room is drawn here (a stub from the wall to the fitting), from the run's own path and diameter
  { const stubs = [], pr = (B.rooms || [])[0], runs = (data.runs || []).filter(r => r.props && r.props.laying === 'buried' && ((data.poolDrain && data.poolDrain.runs) || []).includes(r.id));
    if (pr) {
      const xs = pr.polygon.map(q => q[0]), ys = pr.polygon.map(q => q[1]), lo = [Math.min(...xs), Math.min(...ys), pr.z0], hi = [Math.max(...xs), Math.max(...ys), pr.z1];
      for (const r of runs) for (let i = 0; i + 1 < r.path.length; i++) {
        const a = r.path[i], b = r.path[i + 1]; let t0 = 0, t1 = 1, ok = true;
        for (let k = 0; k < 3 && ok; k++) { const d = b[k] - a[k]; if (Math.abs(d) < 1e-9) { if (a[k] < lo[k] || a[k] > hi[k]) ok = false; } else { let u = (lo[k] - a[k]) / d, v = (hi[k] - a[k]) / d; if (u > v) [u, v] = [v, u]; t0 = Math.max(t0, u); t1 = Math.min(t1, v); if (t1 - t0 < 1e-6) ok = false; } }
        if (!ok) continue;
        const p0 = new V3(a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0, a[2] + (b[2] - a[2]) * t0), p1 = new V3(a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1, a[2] + (b[2] - a[2]) * t1), len = p0.distanceTo(p1); if (len < 0.01) continue;
        const g = nd(new THREE.CylinderGeometry((r.d || 0.063) / 2, (r.d || 0.063) / 2, len, 12)); g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), p1.clone().sub(p0).normalize())); g.translate((p0.x + p1.x) / 2, (p0.y + p1.y) / 2, (p0.z + p1.z) / 2); stubs.push(g);
      }
    }
    if (stubs.length) { const m = new THREE.Mesh(mergeGeometries(stubs, false), M('#8d9499', { roughness: 0.6 })); m.raycast = hiddenRay; m.name = 'basement-pipe-stubs'; m.userData.basement = 'pipe-stubs'; m.userData.count = stubs.length; root.add(m); objects['pipe-stubs'] = m; } }
  // the rooms: a floor mesh each (pickable: the room), their outline and their name
  const rooms = (B.rooms || []).map(r => {
    const xs = r.polygon.map(p => p[0]), ys = r.polygon.map(p => p[1]), box = new THREE.Box3(new V3(Math.min(...xs), Math.min(...ys), r.z0), new V3(Math.max(...xs), Math.max(...ys), r.z1));
    return { id: r.id, guid: r.id, label: r.label, name: lab(r), storey: -1, box, center: box.getCenter(new V3()), floorZ: r.z0 + 0.001, area: r.area, volumeM3: r.volumeM3, polygon: r.polygon, z0: r.z0, z1: r.z1, nodes: r.nodes || [], modelled: r.modelled || {}, typicalTemperatureC: r.typicalTemperatureC, designed: true, data: r };
  });
  const roomMat = new THREE.MeshBasicMaterial({ color: '#4ade80', transparent: true, opacity: 0, depthWrite: false, fog: false, toneMapped: false });
  const lineMat = new THREE.LineBasicMaterial({ color: '#8393ab', transparent: true, opacity: 0.55, fog: false, toneMapped: false });
  for (const r of rooms) {
    const sz = r.box.getSize(new V3()), fl = new THREE.Mesh(new THREE.PlaneGeometry(sz.x - 0.02, sz.y - 0.02), roomMat.clone()); fl.position.set(r.center.x, r.center.y, r.z0 + 0.012); fl.raycast = hiddenRay; fl.name = 'basement-room-' + r.id; fl.userData.basementRoom = r.id; root.add(fl); r.floor = fl;
    const ln = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(sz.x, sz.y, sz.z)), lineMat.clone()); ln.position.copy(r.center); ln.raycast = () => {}; ln.visible = false; root.add(ln); r.outline = ln;
    if (app.registerPickable) pickOff.push(app.registerPickable(fl, r.id, { label: t('{room} (designed cellar, storey -1, {area} m², not in the thermal, CO2 and acoustics models)', { room: r.name, area: r.area }), kind: 'basement-room', hint: () => r.name }));
  }
  // the light of the cellar: one point light per room, on while a fixture of the room is lit (the lights are made once, at intensity 0)
  const lights = new THREE.Group(); lights.name = 'basementLights'; app.scene.add(lights);
  const roomLights = rooms.map(r => { const pl = new THREE.PointLight(0xffe2b8, 0, 5.5, 1.5); pl.position.set(r.center.x, r.center.y, r.z1 - 0.45); pl.userData.room = r.id; lights.add(pl); return pl; });
  const th = id => (svc && svc.thingFor ? svc.thingFor(id) : null), st = id => { try { return app.getState(id); } catch { return null; } };
  function syncLights() {
    for (const pl of roomLights) {
      const fx = (data.nodes || []).filter(n => n.room === pl.userData.room && /^light/.test(n.type)), on = fx.filter(n => { const x = th(n.id); return x && (x.lit != null ? x.lit : st(n.id) === 'on'); }).length;
      const v = root.visible && fx.length && on ? 5 * (0.4 + 0.6 * on / fx.length) : 0;   // no shadows: a cellar that is not drawn must not light the rooms above
      if (Math.abs(pl.intensity - v) > 1e-3) { pl.intensity = v; app.requestRender(); }
    }
  }
  // ---------- the hatch and the door ----------
  const O = B.opening || {}, hatchId = O.closedBy || 'cellar-hatch', doorId = (B.door && B.door.node) || 'cellar-door';
  const hatchOpen = () => st(hatchId) === 'open', doorOpen = () => st(doorId) === 'open';
  // the layers of the floor build-up that the opening interrupts (the data's `interruptsLayers`: impact sound layer, screed, insulation, membrane) get the same hole
  const cutLayers = [];
  for (const id of O.interruptsLayers || []) {
    const x = th(id); if (!x || !x.obj || !Array.isArray(O.rect)) continue;
    x.obj.updateWorldMatrix(true, true);
    x.obj.traverse(m => { if (!m.isMesh || !m.geometry || !m.geometry.attributes || !m.geometry.attributes.position) return; const r = holeGeometry(m.geometry, m.matrixWorld, O.rect); if (r) { m.geometry = r.geometry; if (!cutLayers.includes(id)) cutLayers.push(id); } });
  }
  const anim = { hatch: hatchOpen() ? 1 : 0, door: doorOpen() ? 1 : 0, off: null };
  function pose() {
    const h = th(hatchId), d = th(doorId), e = k => k * k * (3 - 2 * k);
    if (h && h.dyn) for (const k of ['leaf', 'ring']) if (h.dyn[k]) { h.dyn[k].rotation.x = HATCH_OPEN * e(anim.hatch); poseDyn(h.dyn[k]); }
    if (d && d.dyn) for (const k of ['leaf', 'handle']) if (d.dyn[k]) { d.dyn[k].rotation.z = DOOR_OPEN * e(anim.door); poseDyn(d.dyn[k]); }
    app.requestRender();
  }
  function animate() {
    const wantH = hatchOpen() ? 1 : 0, wantD = doorOpen() ? 1 : 0;
    let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ }
    if (red || !app.addTicker) { anim.hatch = wantH; anim.door = wantD; pose(); return; }
    if (anim.off) return;
    anim.off = app.addTicker(dt => {
      const s = Math.max(0, Math.min(0.1, dt)) / 0.6, wh = hatchOpen() ? 1 : 0, wd = doorOpen() ? 1 : 0;
      anim.hatch += Math.sign(wh - anim.hatch) * Math.min(s, Math.abs(wh - anim.hatch)); anim.door += Math.sign(wd - anim.door) * Math.min(s, Math.abs(wd - anim.door)); pose();
      if (anim.hatch === wh && anim.door === wd) { anim.off = null; return false; }
    }, { fps: 30 });
  }
  // ---------- first person ----------
  const FZ = B.storey.floorZ + 0.001, sentinel = { x0: 0, x1: 0, y0: 0, y1: 0, z0: 1e9, z1: 1e9, what: 'basement' };
  app.walkLevels = Object.assign(app.walkLevels || {}, { '-1': FZ });
  app.walkRoomAt = (x, y, storey) => (storey === -1 ? roomAt(x, y) : null);
  const obst = [], doorOb = { what: 'cellar door' }, leafOb = { what: 'cellar hatch' };
  for (const e of B.elements) if (e.kind === 'wall' || e.kind === 'partition') { const b = e.box; obst.push({ x0: b[0], x1: b[3], y0: b[1], y1: b[4], z0: b[2], z1: b[5], what: e.id }); }
  for (const n of data.nodes || []) {   // the tank and the pump stand on the floor
    if (n.storey !== -1 || !n.box) continue;
    if (n.type === 'drain-tank') { const r = n.size[0] / 2 * 0.8; obst.push({ x0: n.p[0] - r, x1: n.p[0] + r, y0: n.p[1] - r, y1: n.p[1] + r, z0: n.box[2], z1: n.box[5], what: n.id }); }   // a square inside the round tank
    else if (n.type === 'drain-pump') obst.push({ x0: n.box[0], x1: n.box[3], y0: n.box[1], y1: n.box[4], z0: n.box[2], z1: n.box[5], what: n.id });
  }
  if (B.door && B.door.rect) { const r = B.door.rect; Object.assign(doorOb, { x0: r[0], x1: r[2], y0: r[1], y1: r[3], zc: B.door.z0, zo: B.door.z1 }); obst.push(doorOb); }
  if (O.rect) { Object.assign(leafOb, { x0: O.rect[0], x1: O.rect[2], y0: O.rect[3] - 0.05, y1: O.rect[3] + 0.02 }); obst.push(leafOb); }
  function syncObstacles() {
    doorOb.z0 = doorOpen() ? 1e9 : doorOb.zc; doorOb.z1 = doorOpen() ? 1e9 : doorOb.zo;
    leafOb.z0 = hatchOpen() ? 0 : 1e9; leafOb.z1 = hatchOpen() ? 0.85 : 1e9;   // the open leaf stands on its north edge
    const list = app.walkObstacles; if (list && !list.includes(sentinel)) list.push(sentinel, ...obst);
  }
  const walkerBelow = () => { let w = null; try { w = app.walk && typeof app.walk.info === 'function' ? app.walk.info() : null; } catch { w = null; } return !!(w && w.active && (w.storey === -1 || (w.z != null && w.z < 0.9 && inPlan(w.x, w.y)))); };
  const inPlan = (x, y) => { const e = B.extent && B.extent.box; return !!e && x >= e[0] && x <= e[3] && y >= e[1] && y <= e[4]; };
  let flightOn = false;
  const flightDesc = () => ({ id: 'cellar', from: [S.bottom[0], S.bottom[1], FZ], to: [S.top[0], S.top[1], 0.001], width: S.widthM, risers: S.risers, lo: { z: FZ, storey: -1 }, hi: 0 });
  function syncFlight() {
    const w = app.walk; if (!w || typeof w.addStair !== 'function') return;
    const want = hatchOpen() || walkerBelow();
    if (want && !flightOn) { try { w.addStair(flightDesc()); flightOn = true; } catch (e) { console.warn('[building] the cellar stair could not be registered', e); } }
    else if (!want && flightOn) { try { w.removeStair('cellar'); } catch { /* gone */ } flightOn = false; }
  }
  function roomAt(x, y) { for (const r of rooms) if (x >= r.box.min.x && x <= r.box.max.x && y >= r.box.min.y && y <= r.box.max.y) return r; return null; }
  // ---------- a query result or the selection that names a cellar room or the cellar door ----------
  // The cellar's rooms and its door are things of the combined graph like the house's rooms: a result row that names one lights its floor (the door is lit by the
  // services layer), a click in Results selects it, and the cellar is drawn while one of them is in the result or selected, so the highlight can be seen.
  const cellarIds = new Set([...rooms.map(r => r.id), doorId]);
  let resIds = new Set(), selId = null, paintKey = '';
  app.on('result', e => { resIds = new Set(((e && e.picks) || []).filter(id => cellarIds.has(id))); app.requestRender(); });
  app.on('resultclear', () => { resIds = new Set(); app.requestRender(); });
  app.on('select', e => { selId = e && e.kind === 'pickable' && cellarIds.has(e.id) ? e.id : null; app.requestRender(); });
  const resultShown = () => !(app.uiView && app.uiView.resultVisible === false);
  const involved = () => !!selId || (resIds.size > 0 && resultShown());
  function paint() {
    const key = [selId, resultShown() ? [...resIds].join() : ''].join('|'); if (key === paintKey) return; paintKey = key;
    for (const r of rooms) {
      const sel = selId === r.id, res = resultShown() && resIds.has(r.id), m = r.floor.material;
      m.color.set(sel ? '#ffd54a' : '#33d6ff'); m.opacity = sel ? 0.55 : res ? 0.45 : 0; m.needsUpdate = true;
      r.outline.visible = sel || res; r.outline.material.color.set(sel ? '#ffd54a' : '#33d6ff'); r.outline.material.opacity = 0.9;
    }
    app.requestRender();
  }
  // ---------- when the cellar is drawn ----------
  let forced = null, shown = null;
  const sectionOn = () => !!(app.section && app.section.anyEnabled && app.section.anyEnabled());
  function wantVisible() {
    if (forced != null) return forced;
    if (involved()) return true;
    if (anim.hatch > 0 || hatchOpen()) return true;
    if (svc && ((svc.isXray && svc.isXray()) || svc.isolated)) return true;
    if (sectionOn()) return true;
    if (app.camera.position.z < -0.25 && inPlan(app.camera.position.x, app.camera.position.y)) return true;
    return walkerBelow();
  }
  function syncVisible() { paint(); const v = wantVisible(); if (v !== shown) { shown = v; root.visible = v; syncLights(); } }   // the two lights stay in the scene at intensity 0: switching a light's presence would recompile every material
  if (app.addBeforeRender) app.addBeforeRender(syncVisible);
  function sync() { syncObstacles(); syncFlight(); syncLights(); animate(); syncVisible(); }
  app.on('state', e => { if (!e || e.id === hatchId || e.id === doorId || /cellar/.test(String(e.id))) { sync(); app.emit('basement', { hatch: st(hatchId), door: st(doorId) }); } else syncLights(); });
  for (const ev of ['svclive', 'lights', 'walk', 'ready']) app.on(ev, () => { syncObstacles(); syncFlight(); syncLights(); });
  // someone who is below with the hatch closed (it was closed from above, or the walker was put there) pushes it open from the stair: nobody is shut in
  let pushed = 0;
  if (app.addBeforeRender) app.addBeforeRender(() => {
    if (hatchOpen() || !flightOn) return; let w = null; try { w = app.walk.info(); } catch { return; }
    if (!w || !w.active || !w.stair || w.stair.id !== 'cellar' || performance.now() - pushed < 500) return;
    pushed = performance.now(); app.setState(hatchId, 'open'); const msg = t('You push the hatch open from the stair.'); if (app.notify) app.notify(msg, { ms: 2500 }); if (app.log) app.log('info', 'cellar', msg);
  });
  // a click or the use key on the hatch and on the door changes their state (walk.js toggles a thing that has states; this is for the orbit view's double click and the tools)
  registerActions(id => {
    if (id === hatchId) return [{ id: 'hatch-toggle', label: hatchOpen() ? t('Close the hatch') : t('Open the hatch'), run: () => app.setState(hatchId, hatchOpen() ? 'closed' : 'open') }, { id: 'cellar-go', label: t('Go down to the cellar'), run: () => goDown() }];
    return [];
  });
  async function goDown() {
    if (!hatchOpen()) app.setState(hatchId, 'open');
    const w = app.loadWalk ? await app.loadWalk() : app.walk; syncObstacles(); syncFlight();
    const r = rooms[0]; if (w && w.enter && r) { await w.enter({ x: S.bottom[0] + 0.5 * sgn, y: S.bottom[1] + 0.2, yaw: 0, storey: -1 }); if (w.teleport) w.teleport(S.bottom[0] + 0.5 * sgn, S.bottom[1] + 0.2, { storey: -1 }); }
    return app.walk && app.walk.info ? app.walk.info() : null;
  }
  // the inspector's card of a cellar room and of a cellar element, and the rooms in the search list
  const fold = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (app.registerInfo) app.registerInfo(thing => {
    if (!thing || thing.kind !== 'pickable' || typeof thing.id !== 'string') return null;
    const r = rooms.find(x => x.id === thing.id), isEl = thing.id.startsWith('basement-'); if (!r && !isEl) return null;
    const box = document.createElement('div'); box.className = 'basement-info';
    const row = (k, v) => { const d = document.createElement('div'); d.className = 'kv'; const b = document.createElement('b'); b.textContent = k + ' '; d.append(b, document.createTextNode(v)); box.appendChild(d); };
    const note = s => { const p = document.createElement('p'); p.className = 'note'; p.textContent = s; box.appendChild(p); };
    note(t('Designed: the cellar is not part of the KIT house model. The page draws it from the services data.'));
    if (r) {
      row(t('Storey:'), dl('storeys', '-1', '-1') + ' (-1)'); row(t('Floor area:'), fmtNum(r.area) + ' m²'); row(t('Clear height:'), fmtNum(+(r.z1 - r.z0).toFixed(2)) + ' m'); row(t('Volume:'), fmtNum(r.volumeM3) + ' m³');
      if (r.typicalTemperatureC != null) row(t('Temperature:'), t('{c} °C, an assumed typical value', { c: fmtNum(r.typicalTemperatureC) }));
      row(t('Thermal model, CO2 and acoustics:'), t('not modelled for the cellar'));
      const names = r.nodes.map(id => { try { return svc.names.thing(id); } catch { return id; } }); if (names.length) row(t('In this room:'), names.join(' · '));
    } else {
      const kind = thing.id.slice('basement-'.length), els = B.elements.filter(e => e.kind === kind);
      if (els.length) { row(t('Pieces:'), String(els.length)); const m = els[0].material; if (m) row(t('Material:'), typeof m === 'string' ? m : lab({ labels: m })); }
      if (kind === 'stair') { row(t('Risers:'), S.risers + ' × ' + fmtNum(S.riseM) + ' m'); row(t('Going:'), fmtNum(S.goingM) + ' m'); row(t('Pitch:'), fmtNum(S.pitchDeg) + '°'); note(lab({ labels: S.note })); }
    }
    const btn = document.createElement('button'); btn.className = 'btn sm'; btn.type = 'button'; btn.textContent = t('Go down to the cellar'); btn.onclick = () => { goDown().catch(e => console.warn('[building] cellar', e)); }; box.appendChild(btn);
    return box;
  });
  if (app.registerSearch) app.registerSearch(q => { const f = fold(q); return rooms.filter(r => fold(r.name + ' ' + r.label + ' ' + dl('storeys', '-1', 'cellar')).includes(f)).map(r => ({ label: r.name, tag: t('designed cellar room'), run: () => { api.show(true); try { app.select(r.id, { focus: false }); } catch { /* not selectable */ } } })); });
  const api = {
    data: B, cut: () => ({ ...(cutInfo || { hole: false }), layers: cutLayers.slice() }), objects, root,
    rooms: () => rooms.map(r => ({ id: r.id, name: r.name, label: r.label, storey: -1, area: r.area, volumeM3: r.volumeM3, floorZ: r.z0, ceilingZ: r.z1, designed: true, modelled: { ...r.modelled }, typicalTemperatureC: r.typicalTemperatureC, nodes: r.nodes.slice(), box: [r.box.min.x, r.box.min.y, r.box.min.z, r.box.max.x, r.box.max.y, r.box.max.z] })),
    room: id => api.rooms().find(r => r.id === id) || null,
    has: id => cellarIds.has(id), isRoom: id => rooms.some(r => r.id === id),   // a thing of the cellar a result can name: a room or the cellar door
    objectFor: id => { const r = rooms.find(x => x.id === id); if (r) return r.floor; const x = id === doorId ? th(id) : null; return x && x.obj ? x.obj : null; },
    roomAt: (x, y) => { const r = roomAt(x, y); return r ? r.id : null; },
    elements: () => B.elements.map(e => ({ id: e.id, kind: e.kind, box: e.box.slice(), material: e.material, mesh: 'basement-' + e.kind })),
    stair: () => ({ ...S, registered: flightOn, mesh: 'basement-stair' }), flight: flightDesc, opening: () => ({ ...O, cut: api.cut() }),
    hatch: () => ({ id: hatchId, state: st(hatchId), angle: anim.hatch * 90 }), setHatch: s => app.setState(hatchId, s),
    door: () => ({ id: doorId, state: st(doorId), angle: anim.door * 90 }), setDoor: s => app.setState(doorId, s),
    lights: () => roomLights.map(pl => ({ room: pl.userData.room, intensity: pl.intensity })),
    visible: () => !!root.visible, show: v => { forced = v == null ? null : !!v; syncVisible(); app.requestRender(); return root.visible; },
    obstacles: () => obst.map(o => ({ ...o })), goDown, sync,
    notModelled: () => lab({ labels: B.notModelled }) || t('The cellar rooms are not in the thermal, CO2 and acoustics models.'),
  };
  app.basement = api;
  sync(); pose();
  return api;
}
