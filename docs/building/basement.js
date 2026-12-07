// The cellar (data 2026-12-07, `basement`): DESIGNED, not part of the KIT FZK-Haus model. Everything here is drawn from the data, nothing is hard-coded that the data states.
// One large room under the whole footprint (12 x 10 m), reached from OUTSIDE by an open RC stairwell against the east facade, south end, and an exterior door. The living room
// floor and the IFC ground slab are whole: there is no hatch and no hole in the house model.
//   initBasement(svc)   after the services layer: the OUTSIDE parts, the INTERIOR, the lights, the rooms, the door leaf, first person.
// THE VISIBILITY RULE (the user: "the railing appears as if by magic when the door is opened"):
//   OUTSIDE parts are part of the scene at all times and are never toggled by any state: the stair (slab, 14 treads), the retaining walls and kerbs, the east wall of the cellar and
//   the ceiling slab (the end wall of the stairwell and the edge above it), the guard (posts, three rails), the two handrails, the door frame (the static lining, the body of the
//   door's thing, fixtures-basement.js) and the foot drain (a thing of the services layer). They are drawn as 2 meshes (concrete with vertex colours, steel) plus the door's batch.
//   Only the door LEAF moves (a dynamic part turning about `basement.door.hinge`); nothing is created, shown or hidden when the door changes.
//   The INTERIOR (the other walls, the floor slab and blinding, the columns, the beams, the room's floor and outline, the pipe stubs, the point lights) is drawn only when it can be
//   seen: the door open (and during the swing), x-ray or isolate, a section cut, a result or the selection naming the cellar room or the door, the walker inside or on the stair below
//   the ground, a camera below the ground inside the cellar or the stairwell. Closed and seen from above it is not drawn and nothing visible is lost: the ground, the house and the
//   closed door cover it (a check ray-tests this). The terrain, the ground plane and the contact shadow have the stairwell cut out (terrain-hole.js), so from above the stair, the walls
//   and the closed door are seen, never an opaque block.
// Not modelled (said in the UI): the room is not in the thermal, CO2 and acoustics models; `typicalTemperatureC` is shown as an assumption.
// app.basement = { data, rooms(), room(id), roomAt(x, y), elements(), stair(), outside(), door(), setDoor(s), visible(), show(bool|null), objects, flight(), lights(), obstacles(), goDown(), ... }; event 'basement'.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { t, lang, dl, fmtNum } from './i18n.js';
import { poseDyn } from './fixtures-things.js';
import { DOOR_OPEN } from './fixtures-basement.js';
import { registerActions } from './thing-actions.js';

const V3 = THREE.Vector3;
const lab = o => (o && o.labels && (o.labels[lang] || o.labels.en)) || (o && o.label) || '';
const nd = g => { g = g.index ? g.toNonIndexed() : g; if (g.attributes.uv) g.deleteAttribute('uv'); return g; };
const colored = (g, hex) => { const c = new THREE.Color(hex), n = g.attributes.position.count, a = new Float32Array(n * 3); for (let i = 0; i < n; i++) a.set([c.r, c.g, c.b], i * 3); g.setAttribute('color', new THREE.BufferAttribute(a, 3)); return g; };
const boxGeo = b => nd(new THREE.BoxGeometry(b[3] - b[0], b[4] - b[1], b[5] - b[2]).translate((b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2));
const ov = (b, r) => b[3] >= r[0] - 1e-6 && b[0] <= r[2] + 1e-6 && b[4] > r[1] && b[1] < r[3];   // the plan of a box meets a rectangle [x0, y0, x1, y1]
const KIND_COLOUR = { wall: '#b9b6ae', 'floor-slab': '#8f8c86', blinding: '#6f6d68', 'ceiling-slab': '#c9c6be', beam: '#a8a59d', column: '#c2beb4', 'stair-wall': '#b4b1a9', kerb: '#cbc8c0', 'stair-slab': '#a3a099', tread: '#bdbab1' };
const OUTSIDE_KINDS = new Set(['stair-wall', 'kerb', 'stair-slab']);   // always outside; a wall or the ceiling slab is outside when it meets the plan of the stairwell (the end wall and the edge above it)

export function initBasement(svc) {
  const data = svc && svc.data ? svc.data : app.systems, B = data && data.basement, E = B && B.exteriorStair, DR = B && B.door;
  if (!B || !Array.isArray(B.elements) || !E || !DR || !Array.isArray(E.treads)) return null;
  const mats = [];
  const M = (o = {}) => { const m = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9, metalness: 0, ...o }); m.clippingPlanes = app.clipPlanes || null; m.clipShadows = true; mats.push(m); return m; };
  const outside = new THREE.Group(); outside.name = 'basement-outside'; app.house.add(outside);          // always part of the scene
  const interior = new THREE.Group(); interior.name = 'basement-interior'; app.house.add(interior);       // drawn when it can be seen
  const objects = {}, pickOff = [];
  const hiddenRay = function (rc, hits) { if (interior.visible) THREE.Mesh.prototype.raycast.call(this, rc, hits); };   // a ray (a click, the crosshair, an instrument) does not meet an interior that is not drawn
  const well = E.rectOuter || (E.terrainOpening && E.terrainOpening.rect);

  // ---------- the elements, sorted: outside (always), the door frame (the door's thing), interior ----------
  const outEls = [], inEls = [], frameEls = [];
  for (const e of B.elements) {
    if (e.kind === 'door-frame') frameEls.push(e);
    else if (OUTSIDE_KINDS.has(e.kind) || ((e.kind === 'wall' || e.kind === 'ceiling-slab') && well && ov(e.box, well))) outEls.push(e);
    else inEls.push(e);
  }
  const where = new Map(); for (const e of outEls) where.set(e.id, 'outside'); for (const e of inEls) where.set(e.id, 'interior'); for (const e of frameEls) where.set(e.id, 'door');

  // ---------- the OUTSIDE: the concrete (elements and the 14 treads, vertex colours), the steel (guard and handrails) ----------
  const concrete = outEls.map(e => colored(boxGeo(e.box), KIND_COLOUR[e.kind] || KIND_COLOUR.wall)).concat(E.treads.map(tr => colored(boxGeo(tr.box), KIND_COLOUR.tread)));
  const outMesh = new THREE.Mesh(mergeGeometries(concrete, false), M({ vertexColors: true }));
  outMesh.name = 'basement-outside-concrete'; outMesh.castShadow = true; outMesh.receiveShadow = true; outMesh.userData.basement = 'outside'; outside.add(outMesh); objects.outside = outMesh;
  const steel = [], G = E.guard || {};
  for (const p of G.posts || []) steel.push(boxGeo(p.box));
  for (const r of G.rails || []) steel.push(boxGeo(r.box));
  const tube = (p0, p1, d) => {
    const a = new V3(...p0), b = new V3(...p1), len = a.distanceTo(b); if (len < 1e-4) return null;
    const g = nd(new THREE.CylinderGeometry(d / 2, d / 2, len, 10)); g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), b.clone().sub(a).normalize())); const c = a.clone().add(b).multiplyScalar(0.5); g.translate(c.x, c.y, c.z); return g;
  };
  for (const h of E.handrails || []) for (const s of h.segments || []) { const g = tube(s.p0, s.p1, h.diameterM || 0.042); if (g) steel.push(g); }
  const steelMesh = new THREE.Mesh(mergeGeometries(steel, false), M({ color: '#4a4f55', roughness: 0.5, metalness: 0.5 }));
  steelMesh.name = 'basement-outside-steel'; steelMesh.receiveShadow = true; steelMesh.userData.basement = 'guard'; outside.add(steelMesh); objects.guard = steelMesh;
  if (app.registerPickable) for (const m of [outMesh, steelMesh]) pickOff.push(app.registerPickable(m, 'basement-outside', { label: t('Outside cellar stair (designed)'), kind: 'basement', hint: () => t('Outside cellar stair (designed)') }));

  // ---------- the INTERIOR: one concrete mesh, the buried pipes' stubs, the room(s) ----------
  const inGeo = inEls.map(e => colored(boxGeo(e.box), KIND_COLOUR[e.kind] || KIND_COLOUR.wall));
  const inMesh = new THREE.Mesh(mergeGeometries(inGeo, false), M({ vertexColors: true }));
  inMesh.name = 'basement-interior-concrete'; inMesh.receiveShadow = true; inMesh.raycast = hiddenRay; inMesh.userData.basement = 'interior'; interior.add(inMesh); objects.interior = inMesh;
  if (app.registerPickable) pickOff.push(app.registerPickable(inMesh, 'basement-interior', { label: t('Cellar structure (designed)'), kind: 'basement', hint: () => t('Cellar structure (designed)') }));
  const rooms = (B.rooms || []).map(r => {
    const xs = r.polygon.map(p => p[0]), ys = r.polygon.map(p => p[1]), box = new THREE.Box3(new V3(Math.min(...xs), Math.min(...ys), r.z0), new V3(Math.max(...xs), Math.max(...ys), r.z1));
    return { id: r.id, guid: r.id, label: r.label, name: lab(r), storey: -1, box, center: box.getCenter(new V3()), floorZ: r.z0 + 0.001, area: r.area, volumeM3: r.volumeM3, polygon: r.polygon, z0: r.z0, z1: r.z1, nodes: r.nodes || [], modelled: r.modelled || {}, typicalTemperatureC: r.typicalTemperatureC, designed: true, data: r };
  });
  // the buried runs come into the cellar through its walls: the services layer draws a buried run only when the ground is see-through, so the stretch that lies inside the room
  // is drawn here (a stub from the wall to the fitting), from the run's own path and diameter (the pool drain's suction and pressure pipes, the sump's discharge, the water service)
  { const stubs = [], pr = rooms[0];
    if (pr) {
      const lo = [pr.box.min.x, pr.box.min.y, pr.z0], hi = [pr.box.max.x, pr.box.max.y, pr.z1];
      for (const r of (data.runs || []).filter(q => q.props && (q.props.laying === 'buried' || q.props.laying === 'in-pit'))) for (let i = 0; i + 1 < r.path.length; i++) {
        const a = r.path[i], b = r.path[i + 1]; let t0 = 0, t1 = 1, ok = true;
        for (let k = 0; k < 3 && ok; k++) { const d = b[k] - a[k]; if (Math.abs(d) < 1e-9) { if (a[k] < lo[k] || a[k] > hi[k]) ok = false; } else { let u = (lo[k] - a[k]) / d, v = (hi[k] - a[k]) / d; if (u > v) [u, v] = [v, u]; t0 = Math.max(t0, u); t1 = Math.min(t1, v); if (t1 - t0 < 1e-6) ok = false; } }
        if (!ok) continue;
        const p0 = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * t0), p1 = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * t1), g = tube(p0, p1, r.d || 0.063); if (g && new V3(...p0).distanceTo(new V3(...p1)) >= 0.01) stubs.push(g);
      }
    }
    if (stubs.length) { const m = new THREE.Mesh(mergeGeometries(stubs, false), M({ color: '#8d9499', roughness: 0.6 })); m.raycast = hiddenRay; m.name = 'basement-pipe-stubs'; m.userData.basement = 'pipe-stubs'; m.userData.count = stubs.length; interior.add(m); objects['pipe-stubs'] = m; } }
  const roomMat = new THREE.MeshBasicMaterial({ color: '#4ade80', transparent: true, opacity: 0, depthWrite: false, fog: false, toneMapped: false });
  const lineMat = new THREE.LineBasicMaterial({ color: '#8393ab', transparent: true, opacity: 0.55, fog: false, toneMapped: false });
  for (const r of rooms) {
    const sz = r.box.getSize(new V3()), fl = new THREE.Mesh(new THREE.PlaneGeometry(sz.x - 0.02, sz.y - 0.02), roomMat.clone()); fl.position.set(r.center.x, r.center.y, r.z0 + 0.012); fl.raycast = hiddenRay; fl.name = 'basement-room-' + r.id; fl.userData.basementRoom = r.id; interior.add(fl); r.floor = fl;
    const ln = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(sz.x, sz.y, sz.z)), lineMat.clone()); ln.position.copy(r.center); ln.raycast = () => {}; ln.visible = false; interior.add(ln); r.outline = ln;
    if (app.registerPickable) pickOff.push(app.registerPickable(fl, r.id, { label: t('{room} (designed cellar, storey -1, {area} m², not in the thermal, CO2 and acoustics models)', { room: r.name, area: fmtNum(r.area) }), kind: 'basement-room', hint: () => r.name }));
  }
  // the light of the cellar: one point light per switch group (`basement.lights[]`: sw-cellar-1..3), at the middle of the group's ceiling lights, on while a fixture of the group is lit.
  // Three lights, made once at intensity 0 (switching a light's presence would recompile every material); no shadows; a cellar that is not drawn does not light the rooms above.
  const lights = new THREE.Group(); lights.name = 'basementLights'; app.scene.add(lights);
  const nodeOf = id => (data.nodes || []).find(n => n.id === id);
  const groups = (B.lights || []).map(g => ({ id: g.switch, ids: (g.lights || []).filter(i => nodeOf(i) && /^light-ceiling/.test(nodeOf(i).type)) })).filter(g => g.ids.length);
  const groupLights = groups.map(g => {
    const ps = g.ids.map(i => nodeOf(i).p), c = [0, 1, 2].map(k => ps.reduce((s, p) => s + p[k], 0) / ps.length), pl = new THREE.PointLight(0xffe2b8, 0, 7.5, 1.5);
    pl.position.set(c[0], c[1], c[2] - 0.45); pl.userData.group = g.id; pl.userData.ids = g.ids; lights.add(pl); return pl;
  });
  const th = id => (svc && svc.thingFor ? svc.thingFor(id) : null), st = id => { try { return app.getState(id); } catch { return null; } };
  function syncLights() {
    for (const pl of groupLights) {
      const on = pl.userData.ids.filter(id => { const x = th(id); return x && (x.lit != null ? x.lit : st(id) === 'on'); }).length;
      const v = interior.visible && on ? 5 * (0.4 + 0.6 * on / pl.userData.ids.length) : 0;
      if (Math.abs(pl.intensity - v) > 1e-3) { pl.intensity = v; app.requestRender(); }
    }
  }
  // ---------- the door: only the leaf moves ----------
  const doorId = DR.node || 'cellar-door', doorOpen = () => st(doorId) === 'open';
  const openRad = (DR.hinge && DR.hinge.openAngleDeg != null ? DR.hinge.openAngleDeg * Math.PI / 180 : DOOR_OPEN);   // counter-clockwise seen from above, about the hinge axis
  const anim = { door: doorOpen() ? 1 : 0, off: null };
  function pose() {
    const d = th(doorId), e = k => k * k * (3 - 2 * k);
    if (d && d.dyn) for (const k of ['leaf', 'handle']) if (d.dyn[k]) { d.dyn[k].rotation.z = openRad * e(anim.door); poseDyn(d.dyn[k]); }
    app.requestRender();
  }
  function animate() {
    const want = doorOpen() ? 1 : 0;
    let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ }
    if (red || !app.addTicker) { anim.door = want; pose(); return; }
    if (anim.off) return;
    anim.off = app.addTicker(dt => {
      const s = Math.max(0, Math.min(0.1, dt)) / 0.6, w = doorOpen() ? 1 : 0;
      anim.door += Math.sign(w - anim.door) * Math.min(s, Math.abs(w - anim.door)); pose();
      if (anim.door === w) { anim.off = null; return false; }
    }, { fps: 30 });
  }
  // ---------- first person ----------
  const FZ = B.storey.floorZ + 0.001, sentinel = { x0: 0, x1: 0, y0: 0, y1: 0, z0: 1e9, z1: 1e9, what: 'basement' };
  app.walkLevels = Object.assign(app.walkLevels || {}, { '-1': FZ });
  app.walkRoomAt = (x, y, storey) => (storey === -1 ? roomAt(x, y) : null);
  const obst = [], doorOb = { what: 'cellar door' }, leafOb = { what: 'cellar door leaf' }, ob = (b, what) => { obst.push({ x0: b[0], x1: b[3], y0: b[1], y1: b[4], z0: b[2], z1: b[5], what }); };
  for (const e of B.elements) if (['wall', 'stair-wall', 'kerb', 'column', 'beam', 'door-frame'].includes(e.kind)) ob(e.box, e.id);
  for (const p of G.posts || []) ob(p.box, p.id);
  for (const r of G.rails || []) ob(r.box, r.id);
  for (const n of data.nodes || []) {   // what stands on the floor of the cellar: the tank, the pumps, the vessel (a tank is round: the square inside it)
    if (n.storey !== -1 || !n.box || n.room !== 'cellar') continue;
    const b = n.box, w = b[3] - b[0], d = b[4] - b[1];
    if (b[2] > B.storey.floorZ + 0.35 || b[5] < B.storey.floorZ + 0.3 || w < 0.2 || d < 0.2) continue;
    if (/tank/.test(n.type) && !/vessel/.test(n.type)) { const r = Math.min(w, d) / 2 * 0.8, cx = (b[0] + b[3]) / 2, cy = (b[1] + b[4]) / 2; ob([cx - r, cy - r, b[2], cx + r, cy + r, b[5]], n.id); } else ob(b, n.id);
  }
  { const r = DR.opening.rect; Object.assign(doorOb, { x0: r[0], x1: r[2], y0: r[1], y1: r[3], zc: DR.opening.z0, zo: DR.opening.z1 }); obst.push(doorOb);
    const o = DR.leaf.openBox; Object.assign(leafOb, { x0: o[0], x1: o[3], y0: o[1], y1: o[4], zc: o[2], zo: o[5] }); obst.push(leafOb); }
  function syncObstacles() {
    const open = doorOpen();
    doorOb.z0 = open ? 1e9 : doorOb.zc; doorOb.z1 = open ? 1e9 : doorOb.zo;   // the closed leaf fills the opening
    leafOb.z0 = open ? leafOb.zc : 1e9; leafOb.z1 = open ? leafOb.zo : 1e9;     // the open leaf lies against the south jamb inside
    const list = app.walkObstacles; if (list && !list.includes(sentinel)) list.push(sentinel, ...obst);
  }
  const inPlan = (x, y) => { const e = B.extent && B.extent.box; return !!e && x >= e[0] && x <= e[3] && y >= e[1] && y <= e[4]; };
  const inWell = (x, y) => !!well && x >= well[0] && x <= well[2] && y >= well[1] && y <= well[3];
  const groundLevel = () => (E.terrainOpening && E.terrainOpening.terrainZ != null ? E.terrainOpening.terrainZ : -0.3);
  const walkerBelow = () => { let w = null; try { w = app.walk && typeof app.walk.info === 'function' ? app.walk.info() : null; } catch { w = null; } return !!(w && w.active && (w.storey === -1 || (w.stair && w.stair.id === 'cellar') || (w.z != null && w.z < groundLevel() + 0.3 && (inPlan(w.x, w.y) || inWell(w.x, w.y))))); };
  let flightOn = false;
  const L0 = E.landing.x1, hd = E.head;
  const flightDesc = () => ({ id: 'cellar', from: [L0, E.axisY, FZ], to: [hd.x, E.axisY, E.toZ], width: E.clearWidthM, risers: E.risers, lo: { z: FZ, storey: -1 }, hi: { z: E.toZ, storey: 0 } });   // the flight is outside: always registered
  function syncFlight() {
    const w = app.walk; if (!w || typeof w.addStair !== 'function' || flightOn) return;
    try { w.addStair(flightDesc()); flightOn = true; } catch (e) { console.warn('[building] the cellar stair could not be registered', e); }
  }
  function roomAt(x, y) { for (const r of rooms) if (x >= r.box.min.x && x <= r.box.max.x && y >= r.box.min.y && y <= r.box.max.y) return r; return null; }
  // ---------- a query result or the selection that names the cellar room or the cellar door ----------
  // The room and the door are things of the combined graph like the rooms of the house: a result row that names one lights its floor (the door is lit by the services layer),
  // a click in Results selects it, and the interior is drawn while one of them is in the result or selected, so the highlight can be seen.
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
  // ---------- when the interior is drawn (the rule at the top of the file) ----------
  let forced = null, shown = null;
  const sectionOn = () => !!(app.section && app.section.anyEnabled && app.section.anyEnabled());
  const why = () => {
    if (forced != null) return forced ? 'forced' : null;
    if (involved()) return 'result-or-selection';
    if (anim.door > 0 || doorOpen()) return 'door';
    if (svc && ((svc.isXray && svc.isXray()) || svc.isolated)) return 'xray';
    if (sectionOn()) return 'section';
    const c = app.camera.position; if (c.z < groundLevel() - 0.05 && (inPlan(c.x, c.y) || inWell(c.x, c.y))) return 'camera-below-ground';
    return walkerBelow() ? 'walker' : null;
  };
  let reason = null;
  function syncVisible() { paint(); reason = why(); const v = !!reason; if (v !== shown) { shown = v; interior.visible = v; syncLights(); } }
  if (app.addBeforeRender) app.addBeforeRender(syncVisible);
  function sync() { syncObstacles(); syncFlight(); syncLights(); animate(); syncVisible(); }
  app.on('state', e => { if (!e || e.id === doorId || /cellar/.test(String(e.id))) { sync(); app.emit('basement', { door: st(doorId) }); } else syncLights(); });
  for (const ev of ['svclive', 'lights', 'walk', 'ready']) app.on(ev, () => { syncObstacles(); syncFlight(); syncLights(); });
  // the use key and a click on the door change its state (walk.js toggles a thing that has states); this is for the orbit view's double click and the tools
  registerActions(id => (id === doorId ? [{ id: 'door-toggle', label: doorOpen() ? t('Close the cellar door') : t('Open the cellar door'), run: () => app.setState(doorId, doorOpen() ? 'closed' : 'open') }, { id: 'cellar-go', label: t('Go to the cellar stair'), run: () => goDown() }] : []));
  async function goDown() {   // first person at the head of the outside stair, looking down it
    const w = app.loadWalk ? await app.loadWalk() : app.walk; syncObstacles(); syncFlight();
    const x = hd.x + 0.8, y = E.axisY; if (w && w.enter) { await w.enter({ x, y, yaw: Math.PI / 2, storey: 0 }); if (w.teleport) w.teleport(x, y, { storey: 0 }); }
    return app.walk && app.walk.info ? app.walk.info() : null;
  }
  // the inspector's card of the room and of the pieces, and the room in the search list
  const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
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
      const names = r.nodes.map(id => { try { return svc.names.thing(id); } catch { return id; } }); if (names.length) row(t('In this room:'), names.length + ' · ' + names.slice(0, 8).join(' · ') + (names.length > 8 ? ' …' : ''));
    } else if (thing.id === 'basement-outside') {
      row(t('Risers:'), E.risers + ' × ' + fmtNum(E.riseM) + ' m'); row(t('Going:'), fmtNum(E.goingM) + ' m'); row(t('Pitch:'), fmtNum(E.pitchDeg) + '°'); row(t('Clear width:'), fmtNum(E.clearWidthM) + ' m');
      row(t('Guard:'), t('{h} m above the kerb, open at the head of the stair', { h: fmtNum(G.heightAboveKerbM) })); row(t('Handrails:'), String((E.handrails || []).length));
      note(lab({ labels: G.note }));
    } else {
      const kinds = {}; for (const e of inEls) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
      row(t('Pieces:'), String(inEls.length)); row(t('Kinds:'), Object.entries(kinds).map(([k, n]) => n + ' ' + k).join(' · ')); const m = inEls[0] && inEls[0].material; if (m) row(t('Material:'), typeof m === 'string' ? m : lab({ labels: m }));
    }
    const btn = document.createElement('button'); btn.className = 'btn sm'; btn.type = 'button'; btn.textContent = t('Go to the cellar stair'); btn.onclick = () => { goDown().catch(e => console.warn('[building] cellar', e)); }; box.appendChild(btn);
    return box;
  });
  if (app.registerSearch) app.registerSearch(q => { const f = fold(q); return rooms.filter(r => fold(r.name + ' ' + r.label + ' ' + dl('storeys', '-1', 'cellar')).includes(f)).map(r => ({ label: r.name, tag: t('designed cellar room'), run: () => { api.show(true); try { app.select(r.id, { focus: false }); } catch { /* not selectable */ } } })); });
  const api = {
    data: B, objects, root: outside, outsideGroup: outside, interiorGroup: interior,
    rooms: () => rooms.map(r => ({ id: r.id, name: r.name, label: r.label, storey: -1, area: r.area, volumeM3: r.volumeM3, floorZ: r.z0, ceilingZ: r.z1, designed: true, modelled: { ...r.modelled }, typicalTemperatureC: r.typicalTemperatureC, nodes: r.nodes.slice(), polygon: r.polygon.map(p => p.slice()), box: [r.box.min.x, r.box.min.y, r.box.min.z, r.box.max.x, r.box.max.y, r.box.max.z] })),
    room: id => api.rooms().find(r => r.id === id) || null,
    has: id => cellarIds.has(id), isRoom: id => rooms.some(r => r.id === id),   // a thing of the cellar a result can name: the room or the cellar door
    objectFor: id => { const r = rooms.find(x => x.id === id); if (r) return r.floor; const x = id === doorId ? th(id) : null; return x && x.obj ? x.obj : null; },
    roomAt: (x, y) => { const r = roomAt(x, y); return r ? r.id : null; },
    elements: () => B.elements.map(e => ({ id: e.id, kind: e.kind, box: e.box.slice(), material: e.material, where: where.get(e.id), mesh: where.get(e.id) === 'outside' ? 'basement-outside-concrete' : where.get(e.id) === 'interior' ? 'basement-interior-concrete' : doorId })),
    outside: () => ({ meshes: ['basement-outside-concrete', 'basement-outside-steel'], elements: outEls.map(e => e.id), treads: E.treads.length, posts: (G.posts || []).length, rails: (G.rails || []).length, handrails: (E.handrails || []).length, frame: frameEls.map(e => e.id) }),
    stair: () => ({ ...E, registered: flightOn, mesh: 'basement-outside-concrete' }), flight: flightDesc,
    door: () => ({ id: doorId, state: st(doorId), angle: +(anim.door * openRad * 180 / Math.PI).toFixed(2), hinge: DR.hinge, frame: DR.frame.map(f => f.id) }), setDoor: s => app.setState(doorId, s),
    lights: () => groupLights.map(pl => ({ switch: pl.userData.group, lights: pl.userData.ids.slice(), intensity: pl.intensity, position: pl.position.toArray() })),
    visible: () => !!interior.visible, why: () => reason, show: v => { forced = v == null ? null : !!v; syncVisible(); app.requestRender(); return interior.visible; },
    obstacles: () => obst.map(o => ({ ...o })), goDown, sync,
    terrain: () => (app.terrainHole ? { rect: app.terrainHole.rect.slice(), patched: app.terrainHole.patched() } : null),
    notModelled: () => lab({ labels: B.notModelled }) || t('The cellar rooms are not in the thermal, CO2 and acoustics models.'),
  };
  app.basement = api;
  sync(); pose();
  return api;
}
