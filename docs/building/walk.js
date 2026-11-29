// Walk mode: first person, pointer lock (desktop) or a joystick (touch).
//
// Collision is a 2D obstacle list per storey, built once from the model:
//  - every wall is a box, cut at each door opening (so a doorway is a gap)
//  - every door is a box over its opening that blocks while the door is not open
//  - railings are boxes, the spiral stair is a circle; windows stay part of the wall
//    (the sill is at 0.8 m, an open window is not a way through)
// The walker is a circle of 0.25 m, moved in steps of at most 4 cm, x then y, so it
// slides along walls. The floor is the storey level; on the upper storey a ray down
// must hit the floor slab (the stair void has none), and a ray up must leave 1.75 m
// below the roof. The stair is a trigger: E near it plays a short climb.
//
// The mouse. On a desktop the pointer is locked for mouse-look. X frees it (the interface can be clicked, the walker stays where it is and
// W A S D still move); X again, a click on empty space or the "Look around" button locks it again. Esc does what the browser does anyway
// when the pointer is locked (it frees the mouse); a second Esc, F or the Leave button leaves first person. X is also the x-ray key of the
// page: while first person is on, this handler runs first (capture phase) and stops the event, so x-ray does not toggle.
// Click: the left button uses what is under the crosshair (locked) or under the cursor (free): a door or window opens or closes, a
// switch switches its lights, a device with a state changes it, anything else is selected. Doors and devices act within REACH metres only.
// Right click and a long press open the context menu (contextmenu.js), which asks app.walk.target() what is there.
//   app.walk: freeMouse(), captureMouse(), toggleMouse(), mouseFree, click(clientX?, clientY?), target(clientX?, clientY?), plus the older calls.
import * as THREE from 'three';
import { app } from './app.js';
import { rect3d } from './shared.js';
import { t as tr } from './i18n.js';
import { roomName, elemName } from './classes.js';

const R = 0.25, EYE = 1.65, STEP = 0.04, REACH = 2.6;
const obstacles = [];
let stair = null, storeyZ = [0.001, 2.701];
let slabUpper = [], roofSlabs = [], solid = [];
const W = { active: false, x: 0, y: 0, storey: 0, yaw: 0, pitch: 0, locked: false, free: false, climbing: false, ptr: null };
const keys = new Set();
const stick = { x: 0, y: 0, id: null };
let saved = null, ui = null, hintAt = 0, targetNow = null, lockWanted = false, lostAt = 0, flash = null, hoverRaf = 0;
const ray = new THREE.Raycaster();
const coarse = () => matchMedia('(pointer:coarse)').matches;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const nf = fn => (app.section ? app.section.noFilter(fn) : fn());   // a section cut does not change where a wall stands
const isTyping = () => { const a = document.activeElement; return a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };

// ---------- building the obstacles ----------
function boxOf(obj) { const b = new THREE.Box3().setFromObject(obj); return b; }
const ov = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);

export function buildWalk() {
  obstacles.length = 0; solid = []; slabUpper = []; roofSlabs = [];
  const g = app.graph;
  storeyZ = g.storeys.map(s => (+s.el) + 0.001);
  const nodes = g.nodes;
  const openings = nodes.filter(n => n.c === 'IfcOpeningElement').map(n => app.meshByGuid.get(n.n)).filter(Boolean).map(boxOf);
  // each door's footprint: its own box plus the opening that holds it
  const doors = nodes.filter(n => n.c === 'IfcDoor').map(n => {
    const o = app.meshByGuid.get(n.n); if (!o) return null;
    const b = boxOf(o);
    openings.forEach(ob => { if (ov(ob.min.x, ob.max.x, b.min.x, b.max.x) > 0.02 && ov(ob.min.y, ob.max.y, b.min.y, b.max.y) > 0.02 && ob.min.z < 0.9 + b.min.z) b.union(ob); });
    return { node: n, box: b };
  }).filter(Boolean);
  nodes.forEach(n => {
    const o = app.meshByGuid.get(n.n); if (!o) return;
    if (n.k === 'Space' || n.c === 'IfcOpeningElement') return;
    solid.push(o);
    if (n.c === 'IfcSlab') { if (/^Dach/.test(n.l)) roofSlabs.push(o); else if (n.st === 1) slabUpper.push(o); }
    if (n.c === 'IfcWallStandardCase') {
      const b = boxOf(o), sx = b.max.x - b.min.x, sy = b.max.y - b.min.y;
      const a = sx >= sy ? 'x' : 'y', p = a === 'x' ? 'y' : 'x';
      const gaps = [];
      doors.forEach(d => { if (ov(d.box.min[p], d.box.max[p], b.min[p], b.max[p]) > 0.03 && ov(d.box.min[a], d.box.max[a], b.min[a], b.max[a]) > 0.2 && ov(d.box.min.z, d.box.max.z, b.min.z, b.max.z) > 1) gaps.push([d.box.min[a], d.box.max[a]]); });
      gaps.sort((m, k) => m[0] - k[0]);
      let from = b.min[a];
      const push = (u, v) => { if (v - u < 0.01) return; obstacles.push(a === 'x' ? { x0: u, x1: v, y0: b.min.y, y1: b.max.y, z0: b.min.z, z1: b.max.z, what: n.l } : { x0: b.min.x, x1: b.max.x, y0: u, y1: v, z0: b.min.z, z1: b.max.z, what: n.l }); };
      gaps.forEach(([u, v]) => { push(from, Math.max(from, u)); from = Math.max(from, v); });
      push(from, b.max[a]);
    } else if (n.c === 'IfcRailing') {
      const b = boxOf(o); obstacles.push({ x0: b.min.x - 0.03, x1: b.max.x + 0.03, y0: b.min.y - 0.03, y1: b.max.y + 0.03, z0: b.min.z, z1: b.max.z, what: n.l });
    } else if (n.c === 'IfcStair') {
      const b = boxOf(o); const c = b.getCenter(new THREE.Vector3());
      stair = { guid: n.n, obj: o, cx: c.x, cy: c.y, r: Math.min(b.max.x - b.min.x, b.max.y - b.min.y) / 2, z0: b.min.z, z1: b.max.z };
      obstacles.push({ circle: true, cx: c.x, cy: c.y, r: stair.r, z0: b.min.z, z1: b.max.z, what: n.l });
      stairAngles(o);
    }
  });
  doors.forEach(d => {
    const sl = app.slidingInfo && app.slidingInfo(d.node.n);
    if (sl) {   // a sliding door: every panel blocks; the moving one blocks where it stands, so only the cleared part is a way through
      for (const p of sl.panels) obstacles.push({ x0: p.box.min.x, x1: p.box.max.x, y0: p.box.min.y, y1: p.box.max.y, z0: p.box.min.z, z1: p.box.max.z, what: d.node.l, slide: p.moving ? { id: d.node.n, vx: sl.dir.x, vy: sl.dir.y, t: p.travel ?? sl.travel } : null });
      return;
    }
    obstacles.push({ x0: d.box.min.x, x1: d.box.max.x, y0: d.box.min.y, y1: d.box.max.y, z0: d.box.min.z, z1: d.box.max.z, door: d.node.n, what: d.node.l });
  });
  Object.assign(app, { walkObstacles: obstacles });
}
function stairAngles(o) {
  const lo = [], hi = [];
  o.traverse(m => {
    if (!m.isMesh) return; const P = m.geometry.attributes.position;
    for (let i = 0; i < P.count; i++) { const z = P.getZ(i); if (z < 0.3) lo.push([P.getX(i), P.getY(i)]); else if (z > 2.45 && z < 2.75) hi.push([P.getX(i), P.getY(i)]); }
  });
  const ang = pts => { if (!pts.length) return null; let sx = 0, sy = 0; pts.forEach(p => { sx += p[0] - stair.cx; sy += p[1] - stair.cy; }); return Math.atan2(sy, sx); };
  stair.a0 = ang(lo) ?? Math.PI; stair.a1 = ang(hi) ?? 0;
}

// ---------- collision ----------
function floorZ(storey) { return storeyZ[storey] ?? 0; }
function hitsObstacle(x, y, storey) {
  const z0 = floorZ(storey) + 0.15, z1 = floorZ(storey) + 1.7;
  for (const o of obstacles) {
    if (o.z1 <= z0 || o.z0 >= z1) continue;
    if (o.door && app.openness(o.door) >= 0.5) continue;
    if (o.circle) { if (Math.hypot(x - o.cx, y - o.cy) < o.r + R) return o; continue; }
    let x0 = o.x0, x1 = o.x1, y0 = o.y0, y1 = o.y1;
    if (o.slide) { const sh = app.openness(o.slide.id) * o.slide.t; x0 += o.slide.vx * sh; x1 += o.slide.vx * sh; y0 += o.slide.vy * sh; y1 += o.slide.vy * sh; }
    const dx = x - clamp(x, x0, x1), dy = y - clamp(y, y0, y1);
    if (dx * dx + dy * dy < R * R) return o;
  }
  return null;
}
export function blocked(x, y, storey = W.storey) {
  const P = app.plot;   // the plot (the fence of the scenery stands on its edge)
  if (P ? (x < P.x0 + 0.7 || x > P.x1 - 0.7 || y < P.y0 + 0.7 || y > P.y1 - 0.7) : Math.hypot(x - 6, y - 5) > 40) return true;
  if (hitsObstacle(x, y, storey)) return true;
  if (storey >= 1) {
    const fz = floorZ(storey);
    ray.set(new THREE.Vector3(x, y, fz + 1.0), new THREE.Vector3(0, 0, -1)); ray.far = 1.4;
    const down = nf(() => ray.intersectObjects(slabUpper, false));
    if (!down.length || Math.abs(down[0].point.z - fz) > 0.25) return true;
    ray.set(new THREE.Vector3(x, y, fz + 0.3), new THREE.Vector3(0, 0, 1)); ray.far = 4;
    const up = nf(() => ray.intersectObjects(roofSlabs, false));
    if (up.length && up[0].point.z < fz + 1.75) return true;
  }
  return false;
}
// move by (dx,dy) with sliding; returns the distance really moved
export function step(dx, dy) {
  const len = Math.hypot(dx, dy); if (!len) return 0;
  const n = Math.max(1, Math.ceil(len / STEP)), sx = dx / n, sy = dy / n;
  const x0 = W.x, y0 = W.y;
  for (let i = 0; i < n; i++) {
    if (!blocked(W.x + sx, W.y, W.storey)) W.x += sx;
    if (!blocked(W.x, W.y + sy, W.storey)) W.y += sy;
  }
  return Math.hypot(W.x - x0, W.y - y0);
}
export function roomAt(x = W.x, y = W.y, storey = W.storey) {
  const fz = floorZ(storey); let best = null, ba = 1e9;
  app.roomByGuid.forEach(r => {
    const b = r.box;
    if (x >= b.min.x && x <= b.max.x && y >= b.min.y && y <= b.max.y && b.min.z <= fz + 0.6 && b.max.z >= fz + 1.2) {
      const a = (b.max.x - b.min.x) * (b.max.y - b.min.y); if (a < ba) { ba = a; best = r; }
    }
  });
  return best;
}
// nearest free spot to (x,y) on a storey, for placing the walker in a room
export function findFree(x, y, storey = 0) {
  if (!blocked(x, y, storey)) return [x, y];
  for (let r = 0.2; r < 3; r += 0.2) for (let a = 0; a < 360; a += 30) {
    const px = x + Math.cos(a * Math.PI / 180) * r, py = y + Math.sin(a * Math.PI / 180) * r;
    if (!blocked(px, py, storey)) return [px, py];
  }
  return [x, y];
}

// ---------- the camera ----------
function placeCamera() {
  const c = app.camera;
  c.position.set(W.x, W.y, floorZ(W.storey) + EYE + (W.zOff || 0));
  c.rotation.order = 'ZXY'; c.rotation.set(Math.PI / 2 + W.pitch, 0, W.yaw);
}
export function teleport(x, y, o = {}) {
  W.x = x; W.y = y; if (o.storey != null) W.storey = o.storey; if (o.yaw != null) W.yaw = o.yaw; if (o.pitch != null) W.pitch = o.pitch;
  W.zOff = 0; if (W.active) { placeCamera(); app.requestRender(); }
}
function spawnPoint() {
  const ds = app.graph.nodes.filter(n => n.c === 'IfcDoor');
  const n = ds.find(d => /haus/i.test(d.l)) || ds.find(d => (d.bd || []).length === 1) || ds[0];
  const a = n && app.openables().find(o => o.guid === n.n);
  if (!a) return { x: -2.2, y: 5, yaw: -Math.PI / 2, storey: 0 };
  const b = new THREE.Box3().setFromObject(a.group), c = b.getCenter(new THREE.Vector3());
  const room = (n.bd || []).map(i => app.roomByGuid.get(app.graph.nodes[i].n)).filter(Boolean)[0];
  const out = room ? -Math.sign(room.center[a.tAx] - c[a.tAx]) : -1;
  const p = { x: c.x, y: c.y }; p[a.tAx] += out * 2.4;
  const f = { x: 0, y: 0 }; f[a.tAx] = -out;
  return { x: p.x, y: p.y, yaw: Math.atan2(-f.x, f.y), storey: 0 };
}

// ---------- interaction ----------
// ndc of a client point inside the 3D view (the whole view for the crosshair)
function ndcOf(cx, cy) {
  if (cx == null) return null;
  const r = rect3d(app.renderer.domElement);
  return { x: ((cx - r.left) / r.width) * 2 - 1, y: -(((cy - r.top) / r.height) * 2 - 1) };
}
// What the ray through `ndc` (null: the crosshair) meets first, up to `far` metres: a registered pickable, a door, a window, the stair
// and, with `any`, every other element (a wall, a slab...). Without `any` a wall in the way gives null: it hides what is behind it.
function aim(ndc = null, far = REACH, any = false) {
  app.camera.updateMatrixWorld(true);   // the camera may have moved since the last frame (mouse look, a teleport)
  ray.setFromCamera(new THREE.Vector2(ndc ? ndc.x : 0, ndc ? ndc.y : 0), app.camera); ray.far = far;
  const list = solid.filter(o => o.visible).concat(app.pickables ? [...app.pickables.keys()] : []);
  const hits = nf(() => ray.intersectObjects(list, true));
  for (const h of hits) {
    let o = h.object, guid = null, pick = null;
    while (o) { if (o.userData.pickId) pick = pick || o.userData.pickId; if (o.userData.guid) { guid = o.userData.guid; break; } o = o.parent; }
    if (pick) return { kind: 'pick', id: pick, dist: h.distance, point: h.point.toArray() };
    if (!guid) continue;
    const n = app.nodeByGuid.get(guid);
    if (n && (n.c === 'IfcDoor' || n.c === 'IfcWindow')) return { kind: n.c === 'IfcDoor' ? 'door' : 'window', id: guid, node: n, dist: h.distance, point: h.point.toArray() };
    if (n && n.c === 'IfcStair') return { kind: 'stair', id: guid, node: n, dist: h.distance, point: h.point.toArray() };
    if (any && n) return { kind: 'element', id: guid, node: n, dist: h.distance, point: h.point.toArray() };
    return null;   // a wall or something else is in the way
  }
  return null;
}
// what is at a client point (or at the crosshair), at any distance: for the context menu
export function target(cx, cy) { return W.active ? aim(ndcOf(cx, cy), 80, true) : null; }
function nearStair() { return stair && Math.hypot(W.x - stair.cx, W.y - stair.cy) < stair.r + 1.1; }
const stateful = id => { try { return app.states ? app.states(id).length > 1 : false; } catch { return false; } };
// a registered thing: a switch switches its lights (systems.js listens to 'interact'), a device with a state changes it, the rest is selected
function usePick(id) {
  const th = app.svc && app.svc.thingFor ? app.svc.thingFor(id) : null;
  if (th && th.d && th.d.type === 'switch') { app.emit('interact', { id }); return { did: 'toggle', id, state: app.getState(id) }; }
  if (stateful(id)) { app.toggleState(id); app.emit('interact', { id }); return { did: 'toggle', id, state: app.getState(id) }; }
  app.select(id); app.emit('interact', { id }); return { did: 'pick', id };
}
function useTarget(t) {
  if (t.kind === 'door' || t.kind === 'window') { app.toggleState(t.id); return { did: 'toggle', id: t.id, state: app.getState(t.id) }; }
  if (t.kind === 'pick') return usePick(t.id);
  if (t.kind === 'stair') { climb(); return { did: 'climb' }; }
  return null;
}
export function interact() {
  if (!W.active || W.climbing) return null;
  const r = useTarget(aim() || { kind: '' });
  if (r) return r;
  if (nearStair()) { climb(); return { did: 'climb' }; }
  return null;
}
function say(text, ms = 1600) { flash = { text, until: performance.now() + ms }; setHelp(); }
// a left click (or a tap) at a client point, or at the crosshair: use what is in reach, else select what is there; null when nothing is
export function click(cx, cy) {
  if (!W.active || W.climbing) return null;
  const nd = ndcOf(cx, cy), t = aim(nd);
  if (t) { const r = useTarget(t); if (r) return r; }
  const f = aim(nd, 80, true);
  if (!f) return null;
  if (f.kind === 'door' || f.kind === 'window') say(tr('Too far to use: {name}', { name: elemName(f.node) }));
  try { app.select(f.id, { focus: false }); } catch { return null; }
  if (W.free && app.shell && app.shell.openInspector) { try { app.shell.openInspector(); } catch { /* no inspector */ } }
  return { did: 'select', id: f.id };
}

// ---------- the stair ----------
export function climb() {
  if (!stair || W.climbing) return false;
  const up = W.storey === 0, to = up ? 1 : 0;
  const a0 = up ? stair.a0 : stair.a1, a1 = up ? stair.a1 : stair.a0;
  let sweep = (((a1 - a0) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  if (sweep < Math.PI) sweep += 2 * Math.PI;
  if (!up) sweep = -sweep;
  // where we step off
  const aE = up ? stair.a1 : stair.a0;
  let exit = null;
  for (const da of [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2, 2.6, -2.6, Math.PI]) for (const rr of [1.15, 1.35, 1.6]) {
    const x = stair.cx + Math.cos(aE + da) * rr, y = stair.cy + Math.sin(aE + da) * rr;
    if (!exit && !blocked(x, y, to)) exit = { x, y, a: aE + da };
  }
  if (!exit) return false;
  W.climbing = true;
  const z0 = floorZ(W.storey), z1 = floorZ(to), rad = Math.max(0.45, stair.r - 0.3);
  let t = 0;
  app.addTicker(dt => {
    t = Math.min(1, t + dt / 3.0);
    const k = t * t * (3 - 2 * t), a = a0 + sweep * k;
    const c = app.camera;
    c.position.set(stair.cx + Math.cos(a) * rad, stair.cy + Math.sin(a) * rad, z0 + (z1 - z0) * k + EYE);
    W.yaw = Math.sign(sweep) > 0 ? a : a + Math.PI; W.pitch = 0.05;
    c.rotation.order = 'ZXY'; c.rotation.set(Math.PI / 2 + W.pitch, 0, W.yaw);
    if (t >= 1) {
      W.storey = to; W.x = exit.x; W.y = exit.y; W.yaw = exit.a - Math.PI / 2; W.climbing = false;
      placeCamera(); app.emit('walk', walkInfo()); return false;
    }
  }, { scope: '3d' });
  return true;
}

// ---------- enter / leave ----------
export function walkInfo() {
  const r = W.active ? roomAt() : null;
  return { active: W.active, x: +W.x.toFixed(2), y: +W.y.toFixed(2), z: +(floorZ(W.storey) + EYE).toFixed(2), storey: W.storey, yaw: +W.yaw.toFixed(2), room: r ? r.label : null, roomId: r ? r.guid : null, mouse: W.active && !coarse() ? (W.free ? 'free' : 'captured') : null };
}
// ---------- the mouse: locked for looking, or free for the interface ----------
const helpText = () => coarse() ? tr('Left stick moves · drag on the right to look · Use opens doors')
  : W.free ? tr('Mouse free · X or a click on empty space to look again · F or Esc to leave')
  : tr('W A S D move · Shift run · Space jump · mouse look · click or E use · right click menu · X or Esc free the mouse · F leave');
function setFree(v) {
  v = !!v && !coarse() && W.active;
  if (W.free === v) return;
  W.free = v;
  if (ui) { ui.root.classList.toggle('free', v); ui.help.textContent = helpText(); if (!v) { ui.target.style.left = ''; ui.target.style.top = ''; ui.target.style.transform = ''; app.renderer.domElement.style.cursor = ''; } }
  if (W.active) { setHelp(); app.emit('walk', walkInfo()); }
}
// release the pointer; the walker stays where it is and in first person
export function freeMouse() {
  if (!W.active || coarse()) return false;
  lockWanted = true; setFree(true);
  if (document.pointerLockElement) try { document.exitPointerLock(); } catch { /* ignore */ }
  return true;
}
export function captureMouse() {
  if (!W.active || coarse()) return false;
  lockWanted = true; setFree(false);
  try { const p = app.renderer.domElement.requestPointerLock?.(); if (p && p.catch) p.catch(() => { if (W.active && !W.locked) setFree(true); }); } catch { setFree(true); }
  return true;
}
export const toggleMouse = () => (W.free ? captureMouse() : freeMouse());
// Space: a small jump (about half a metre). Nothing while climbing the stair or already in the air.
const JUMP_V = 3.2, JUMP_TOP = 0.6;
export function jump() { if (!W.active || W.climbing || W.zOff > 0.001 || W.vz) return false; W.vz = JUMP_V; app.requestRender(); return true; }
export function enterWalk(o = {}) {
  if (W.active) { if (o.x != null) teleport(o.x, o.y, o); return walkInfo(); }
  const c = app.camera;
  saved = { pos: c.position.clone(), target: app.controls.target.clone(), fov: c.fov, quat: c.quaternion.clone() };
  const sp = (o.x != null) ? { x: o.x, y: o.y, yaw: o.yaw ?? 0, storey: o.storey ?? 0 } : spawnPoint();
  W.active = true; W.climbing = false; W.pitch = 0;
  W.x = sp.x; W.y = sp.y; W.yaw = sp.yaw; W.storey = sp.storey; W.zOff = 0;
  app.mode = 'walk'; app.controls.enabled = false;
  c.fov = 70; c.updateProjectionMatrix();
  placeCamera();
  if (o.animate && app.glideCamera) {   // from the orbit view down to the eye, softly; the keys wait until it has arrived
    c.updateMatrixWorld(); const end = { pos: c.position.clone(), quat: c.quaternion.clone(), fov: 70 };
    c.position.copy(saved.pos); c.quaternion.copy(saved.quat); c.fov = saved.fov; c.updateProjectionMatrix();
    W.gliding = true; app.glideCamera(end, 1100).then(() => { W.gliding = false; if (W.active) { placeCamera(); app.requestRender(); } });
  }
  document.body.classList.add('walking');
  if (ui) ui.root.hidden = false;
  W.free = false; flash = null;
  if (o.lock !== false && !('ontouchstart' in window && coarse())) { lockWanted = true; captureMouse(); }
  else setFree(true);   // not captured: the mouse is free (touch screens have none, setFree ignores them)
  if (ui) ui.help.textContent = helpText();
  setHelp();
  app.addTicker(tick, { scope: '3d' });
  app.emit('mode', { mode: 'walk' });
  return walkInfo();
}
export function leaveWalk(o = {}) {
  if (!W.active) return walkInfo();
  W.active = false; W.climbing = false; lockWanted = false; W.free = false; flash = null;
  if (ui) { ui.root.classList.remove('free'); app.renderer.domElement.style.cursor = ''; }
  if (document.pointerLockElement) try { document.exitPointerLock(); } catch { /* ignore */ }
  const c = app.camera;
  c.fov = saved.fov; c.updateProjectionMatrix(); c.up.set(0, 0, 1);
  const from = { pos: c.position.clone(), quat: c.quaternion.clone() };
  W.gliding = false;
  c.position.copy(saved.pos); app.controls.target.copy(saved.target); c.lookAt(saved.target);
  app.mode = 'orbit'; app.controls.enabled = true; app.controls.update();
  if (o.animate && app.glideCamera) {   // back up to the orbit view, softly
    c.updateMatrixWorld(); const end = { pos: c.position.clone(), quat: c.quaternion.clone(), fov: saved.fov };
    c.position.copy(from.pos); c.quaternion.copy(from.quat); c.fov = 70; c.updateProjectionMatrix();
    app.controls.enabled = false;
    app.glideCamera(end, 1000).then(done => { if (app.mode === 'orbit') { app.controls.enabled = true; if (done) { c.position.copy(end.pos); c.lookAt(app.controls.target); } app.controls.update(); app.requestRender(); } });
  }
  document.body.classList.remove('walking');
  if (ui) ui.root.hidden = true;
  keys.clear(); stick.x = stick.y = 0;
  app.requestRender();
  app.emit('mode', { mode: 'orbit' });
  return walkInfo();
}
export const toggleWalk = () => W.active ? leaveWalk({ animate: true }) : enterWalk({ animate: true });

// ---------- per-frame ----------
function tick(dt) {
  if (!W.active) return false;
  if (W.gliding) return true;   // the camera is on its way down to the eye
  if (!W.climbing) {
    let f = (keys.has('w') || keys.has('arrowup') ? 1 : 0) - (keys.has('s') || keys.has('arrowdown') ? 1 : 0) - stick.y;
    let s = (keys.has('d') || keys.has('arrowright') ? 1 : 0) - (keys.has('a') || keys.has('arrowleft') ? 1 : 0) + stick.x;
    const m = Math.hypot(f, s);
    if (m > 1) { f /= m; s /= m; }
    if (m > 0.01) {
      const v = (keys.has('shift') ? 3.4 : 1.7) * dt;
      const fx = -Math.sin(W.yaw), fy = Math.cos(W.yaw), rx = Math.cos(W.yaw), ry = Math.sin(W.yaw);
      step((fx * f + rx * s) * v, (fy * f + ry * s) * v);
    }
    // a jump: up with a start speed, down with gravity, back on the floor (the eye stays under the ceiling)
    if (W.vz || W.zOff > 0) { W.vz = (W.vz || 0) - 9.81 * dt; W.zOff = Math.min(JUMP_TOP, (W.zOff || 0) + W.vz * dt); if (W.zOff >= JUMP_TOP && W.vz > 0) W.vz = 0; if (W.zOff <= 0) { W.zOff = 0; W.vz = 0; } }
    // turn with arrow-left/right + q/e is left out on purpose: left/right strafe like A/D
    placeCamera();
  }
  const now = performance.now();
  if (now - hintAt > 120) { hintAt = now; setHelp(); }
  return true;
}
function setHelp() {
  if (!ui) return;
  const info = walkInfo();
  ui.room.textContent = info.room ? roomName(info.roomId, info.room) : tr(W.storey ? 'Upper floor' : 'Outside');
  const p = W.free && W.ptr ? ndcOf(W.ptr[0], W.ptr[1]) : null;   // free mouse: what is under the cursor, else the crosshair
  const t = W.climbing ? null : aim(p);
  targetNow = t;
  let hint = '';
  if (t && (t.kind === 'door' || t.kind === 'window')) hint = tr(app.getState(t.id) === 'closed' ? 'Open {name}' : 'Close {name}', { name: elemName(t.node) });
  else if (t && t.kind === 'stair' || (!W.climbing && !p && nearStair())) hint = tr(W.storey === 0 ? 'Climb the stair' : 'Go down the stair');
  else if (t && t.kind === 'pick') { let h = tr('Use'); for (const q of app.pickables.values()) if (q.id === t.id && q.meta.hint) { h = typeof q.meta.hint === 'function' ? q.meta.hint() : q.meta.hint; break; } hint = h; }
  const flashing = flash && performance.now() < flash.until;
  if (flash && !flashing) flash = null;
  const shown = flashing ? flash.text : hint;
  ui.target.textContent = shown ? (coarse() || flashing || W.free ? shown : 'E  ' + shown) : '';
  ui.target.style.opacity = shown ? 1 : 0;
  ui.cross.classList.toggle('on', !!hint);
  ui.use.style.display = hint ? '' : 'none';
  if (W.free && W.ptr) {   // the hint follows the cursor
    const r = ui.root.getBoundingClientRect();
    ui.target.style.left = Math.round(W.ptr[0] - r.left) + 'px'; ui.target.style.top = Math.round(W.ptr[1] - r.top + 22) + 'px'; ui.target.style.transform = 'translateX(-50%)';
    app.renderer.domElement.style.cursor = hint ? 'pointer' : '';
  }
}

// ---------- input and overlay ----------
export function initWalk() {
  const stage = document.getElementById('stage');
  const root = document.createElement('div'); root.id = 'walkUi'; root.hidden = true;
  if (!document.getElementById('walkUiStyle')) {
    const st = document.createElement('style'); st.id = 'walkUiStyle';
    st.textContent = `#walkUi .wk-free{position:absolute;left:50%;top:52px;transform:translateX(-50%);display:none;background:var(--accent-weak);color:var(--ink);border:1px solid var(--accent);border-radius:var(--r3);padding:3px 12px;font-size:var(--fs-sm);font-weight:600;white-space:nowrap}
#walkUi.free .wk-free{display:block} #walkUi.free .wk-cross{display:none}
#walkUi .wk-capture{position:absolute;left:50%;bottom:50px;transform:translateX(-50%);display:none;pointer-events:auto;background:var(--overlay);white-space:nowrap}
#walkUi.free .wk-capture{display:block}
#walkUi .wk-target{max-width:90%;overflow:hidden;text-overflow:ellipsis}`;
    document.head.appendChild(st);
  }
  root.innerHTML = `<div class="wk-room"></div><div class="wk-cross"></div><div class="wk-target"></div><div class="wk-free">${tr('Mouse free')}</div>
    <div class="wk-help">${helpText()}</div><button class="wk-capture btn" type="button" title="X">${tr('Look around')}</button>
    <button class="wk-exit btn">${tr('Leave')}</button><button class="wk-use btn" style="display:none">${tr('Use')}</button>
    <div class="wk-stick"><i></i></div>`;
  stage.appendChild(root);
  ui = { root, room: root.querySelector('.wk-room'), cross: root.querySelector('.wk-cross'), target: root.querySelector('.wk-target'), use: root.querySelector('.wk-use'), stick: root.querySelector('.wk-stick'), help: root.querySelector('.wk-help') };
  ui.stick.style.display = coarse() ? 'block' : 'none';
  root.querySelector('.wk-exit').onclick = () => leaveWalk({ animate: true });
  root.querySelector('.wk-capture').onclick = captureMouse;
  ui.use.onclick = interact;

  // X is for first person while it is on: it runs before the page's shortcuts (capture) and stops them, so x-ray does not also toggle
  addEventListener('keydown', e => {
    if (!W.active || e.key.toLowerCase() !== 'x' || e.ctrlKey || e.metaKey || e.altKey || isTyping()) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (!e.repeat) toggleMouse();
  }, true);
  // with the mouse free the focus may sit on a button or a list: its keys (arrows, Space) are its own
  const inControl = () => { const a = document.activeElement; return !!(W.free && a && a !== document.body && a.closest && a.closest('button,a,summary,[role=menu],[role=listbox],[role=tablist],[role=slider],[role=option]')); };
  addEventListener('keydown', e => {
    if (isTyping() || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'f') { e.preventDefault(); toggleWalk(); return; }
    if (!W.active) return;
    if (k === 'escape') { if (performance.now() - lostAt > 400) leaveWalk({ animate: true }); return; }   // the Esc that freed the pointer is not also a second Esc
    const own = inControl();
    if (k === ' ' && !own) { e.preventDefault(); if (!e.repeat) jump(); return; }
    if (k === 'e' && !own) { e.preventDefault(); interact(); return; }
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'shift'].includes(k) && !(own && k.startsWith('arrow'))) { keys.add(k); e.preventDefault(); }
  });
  addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));
  addEventListener('blur', () => { keys.clear(); stick.x = stick.y = 0; });

  const cv = app.renderer.domElement;
  document.addEventListener('pointerlockchange', () => {
    const was = W.locked; W.locked = document.pointerLockElement === cv;
    if (!W.active) return;
    if (W.locked) setFree(false);
    else if (was) { lostAt = performance.now(); setFree(true); }   // Esc (or the browser) released it: stay in first person with the mouse free
  });
  document.addEventListener('pointerlockerror', () => { if (W.active && !W.locked) setFree(true); });
  document.addEventListener('mousemove', e => {
    if (!W.active || !W.locked || W.climbing) return;
    W.yaw -= e.movementX * 0.0022; W.pitch = clamp(W.pitch - e.movementY * 0.0022, -1.4, 1.4); placeCamera(); app.requestRender();
  });
  // pointer: mouse drag looks when not locked, a click uses what is under the cursor; touch: left half stick, right half look
  let look = null;
  cv.addEventListener('pointermove', e => {
    if (!W.active || !W.free || e.pointerType !== 'mouse') return;
    W.ptr = [e.clientX, e.clientY];
    if (!hoverRaf) hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; if (W.active) setHelp(); });
  });
  cv.addEventListener('pointerdown', e => {
    if (!W.active || e.button !== 0) return;   // the right button is the context menu's (contextmenu.js)
    if (W.locked) { click(); return; }
    const r = rect3d(cv);   // the 3D pane in the four-view layout
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    if (e.pointerType === 'touch' && e.clientX - r.left < r.width * 0.4) { stick.id = e.pointerId; stick.ox = e.clientX; stick.oy = e.clientY; cv.setPointerCapture(e.pointerId); return; }
    look = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0, touch: e.pointerType === 'touch', t0: performance.now() }; cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener('pointermove', e => {
    if (!W.active) return;
    if (stick.id === e.pointerId) {
      const dx = e.clientX - stick.ox, dy = e.clientY - stick.oy, m = Math.min(1, Math.hypot(dx, dy) / 55), a = Math.atan2(dy, dx);
      stick.x = Math.cos(a) * m; stick.y = Math.sin(a) * m;
      const k = ui.stick.querySelector('i'); k.style.transform = `translate(${Math.cos(a) * m * 40}px,${Math.sin(a) * m * 40}px)`; return;
    }
    if (look && look.id === e.pointerId && !W.climbing) {
      const dx = e.clientX - look.x, dy = e.clientY - look.y; look.x = e.clientX; look.y = e.clientY; look.moved += Math.abs(dx) + Math.abs(dy);
      const s = look.touch ? 0.005 : 0.004;
      W.yaw -= dx * s; W.pitch = clamp(W.pitch - dy * s, -1.4, 1.4); placeCamera(); app.requestRender();
    }
  });
  const up = e => {
    if (stick.id === e.pointerId) { stick.id = null; stick.x = stick.y = 0; ui.stick.querySelector('i').style.transform = ''; return; }
    if (look && look.id === e.pointerId) {
      const l = look; look = null;
      const tap = e.type === 'pointerup' && l.moved < 6 && performance.now() - l.t0 < 500;   // a long press is the context menu's
      if (tap && W.active) {
        const r = click(e.clientX, e.clientY);   // what is under the cursor, or under the finger
        if (!r) { if (!l.touch && !coarse() && lockWanted) captureMouse(); else if (l.touch) interact(); }   // empty space: look around again
      }
    }
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);

  const api = { enter: enterWalk, leave: leaveWalk, toggle: toggleWalk, info: walkInfo, teleport, step, blocked, interact, click, target, climb, jump, roomAt, findFree, freeMouse, captureMouse, toggleMouse, get mouseFree() { return W.free; }, get active() { return W.active; }, get state() { return W; } };
  app.walk = api;
}
