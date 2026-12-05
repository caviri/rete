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
// After the lock is released (X, Esc) the browser shows the cursor where it was before the lock, not at the crosshair: the aim stays at the crosshair, still drawn, until the
// cursor has moved more than 4 px (W.aimCursor, app.walk.aimCursor); from then on the cursor aims. Trackpad (mouse-look.js): a two-finger scroll looks around, a pinch zooms, see wheelIntent.
// Right click and a long press open the context menu (contextmenu.js), which asks app.walk.target() what is there.
//   app.walk: freeMouse(), captureMouse(), toggleMouse(), mouseFree, click(clientX?, clientY?), target(clientX?, clientY?), plus the older calls.
// The roof (step-walk.js roofBuild/roofAt, W.roof): a surface the walker lands on from a flight and walks on, see "Walking on the roof" in the README; info().on says where the walker stands.
// Space: a tap jumps, two taps within 300 ms fly (setFlying(bool), isFlying(); info() has `flying` and the real eye height `z`): see "flying" below.
// A tool in the hand (tools.js: hotbar 1-9, the wheel) takes the left click (use) and the right button held (zoom); the hand slot is everything above.
// Mouse look (mouse-look.js): while walking this module is the only writer of the camera. The view turns only while the pointer lock is ours,
// not during the glide in, the stair or a glide out, never from the first event after the lock is taken, and the browser's bad samples (the
// Chromium spikes of hundreds of pixels) are taken out; ?lookdebug=1 logs what is dropped, app.walk.lookStats() counts.
import * as THREE from 'three';
import { app } from './app.js';
import { rect3d, ui as pageUi, saveUi } from './shared.js';
import { t as tr } from './i18n.js';
import { roomName, elemName } from './classes.js';
import { createLook, requestLock, lookEventName, wheelIntent, wheelLook, pinchBy, pinchFov, view as pinchView, setTrackpadMode } from './mouse-look.js';
import { castVisible } from './batch.js';
import { createSwim } from './swim.js';
import { createStairWalk } from './stair-walk.js';
import { createStepWalk } from './step-walk.js';

const R = 0.25, EYE = 1.65, STEP = 0.04, REACH = 2.6;
const obstacles = [];
let stair = null, storeyZ = [0.001, 2.701];
let slabUpper = [], roofSlabs = [], solid = [];
const W = { active: false, roof: false, rz: 0, hard: false, x: 0, y: 0, storey: 0, yaw: 0, pitch: 0, locked: false, free: false, aimCursor: false, mv: 0, climbing: false, ptr: null, flying: false,
  fl: null, ft: null, fz: null, fk: null };   // on a flight by hand (stair-walk.js): the flight, the height of the tread under the feet, the eye's smoothed support height (null on a floor), the tread index
let lastPt = null;   // the last pointer position seen over the view (free mouse: how far the cursor has really moved)
let slabsAll = [], lastSpace = 0;
const FLY_V = 4.0, FLY_FAST = 8.0, FLY_UP = 3.0, FLY_CLEAR = 0.2, DOUBLE_MS = 300;
const keys = new Set();
const stick = { x: 0, y: 0, id: null };
let saved = null, ui = null, hintAt = 0, targetNow = null, lockWanted = false, lostAt = 0, flash = null, hoverRaf = 0;
let tickOff = null, climbSeq = 0, glideSeq = 0;   // the one walk ticker; the stair climb and the glide in progress (a leave or a new enter ends them)
const LOOK_K = 0.0022;   // radians per pixel of mouse movement (times the tool's zoom factor)
const mlook = createLook('walk');
// swimming in the pool (swim.js): hooks in blocked(), tick(), jump(), teleport(), leaveWalk() and walkInfo(); app.walk.swimming()
const swim = createSwim({ W, keys, stick, info: () => walkInfo(), eyeZ: () => eyeZ(), setEyeZ: z => setEyeZ(z), floorZ: s => floorZ(s), gOff: () => gOff(), standEye: () => floorZ(0) + EYE + gOff(), say: (m, ms) => say(m, ms), blocked: (x, y, s) => blocked(x, y, s), placeCamera: () => placeCamera() });
// the spiral stair, both ways (stair-walk.js; the stair's geometry is mesh.userData.stair, made by railings.js): hooks in climb(), tick() (walking into the stair) and the app.walk api
const stairWalk = createStairWalk({ app, W, keys, EYE, floorZ: s => floorZ(s), eyeZ: () => eyeZ(), blocked: (x, y, s, top) => blocked(x, y, s, top), stair: () => stair, nextSeq: () => ++climbSeq, seq: () => climbSeq,
  pose: q => { const c = app.camera; c.position.set(q.x, q.y, q.z); W.x = q.x; W.y = q.y; W.yaw = q.yaw; W.pitch = q.pitch; W.zOff = q.z - floorZ(W.storey) - EYE - gOff(); c.rotation.order = 'ZXY'; c.rotation.set(Math.PI / 2 + W.pitch, 0, W.yaw); },
  done: o => { W.storey = o.storey; W.x = o.x; W.y = o.y; W.yaw = o.yaw; W.pitch = o.pitch; if (o.cr != null) W.cr = o.cr; W.zOff = 0; W.vz = 0; W.climbing = false; stairWalk.release(); placeCamera(); app.emit('walk', walkInfo()); app.requestRender(); },
  // by hand (stair-walk.js move()): the floors, the body at a height, the floor slab and the roof room, a floor to stand on, the storey the walker is on
  storeys: () => storeyZ.length, W, groundZ: () => floorZ(W.storey) + stepWalk.gOff(W.x, W.y), hits: (x, y, z, rad) => !!hitsObstacle(x, y, W.storey, [z + 0.15, z + topH()], topH(), rad, true),
  walkable: (x, y, s) => !blocked(x, y, s, topH(), true), floorOk: (x, y, s) => floorOk(x, y, s, topH()),
  setStorey: s => { W.storey = s; app.emit('walk', walkInfo()); } });
// stairs by hand are the default; "Stairs: climb automatically" (Settings, ui.stairsAuto) brings back the scripted climb on E, a click and walking into the foot or the head
const stairsAuto = () => !!pageUi.stairsAuto;
function setStairsAuto(on) { pageUi.stairsAuto = !!on; saveUi(); if (W.active) { setHelp(); app.emit('walk', walkInfo()); } return stairsAuto(); }
// steps and the walking surface (step-walk.js; the surfaces are registered in app.walkSurfaces): hooks in gOff(), step(), blocked(), tick(), buildWalk(), teleport(), enterWalk(), leaveWalk() and the app.walk api; W.sz is the step in progress
const stepWalk = createStepWalk({ W, R, floorZ: s => floorZ(s), boxOf: o => boxOf(o), swimming: () => swim.swimming() });
const ray = new THREE.Raycaster();
const coarse = () => matchMedia('(pointer:coarse)').matches;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const nf = fn => (app.section ? app.section.noFilter(fn) : fn());   // a section cut does not change where a wall stands
const isTyping = () => { const a = document.activeElement; return a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };
const holdingTool = () => !!(app.tools && app.tools.holding && app.tools.holding());
const sens = () => (app.tools && app.tools.sensitivity ? app.tools.sensitivity() : 1);   // 1 on foot, less while a tool zooms (tools.js)

// ---------- building the obstacles ----------
function boxOf(obj) { const b = new THREE.Box3().setFromObject(obj); return b; }
const ov = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);

export function buildWalk() {
  obstacles.length = 0; solid = []; slabUpper = []; roofSlabs = []; slabsAll = [];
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
    if (n.c === 'IfcSlab') { slabsAll.push(o); if (/^Dach/.test(n.l)) roofSlabs.push(o); else if (n.st === 1) slabUpper.push(o); }    if (n.c === 'IfcWallStandardCase') {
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
      obstacles.push({ circle: true, stair: true, cx: c.x, cy: c.y, r: stair.r, z0: b.min.z, z1: b.max.z, what: n.l });   // solid for everything but the walker on its flight (stair-walk.js)
      stairAngles(o);
      stairWalk.addStair({ id: 'main', mesh: o, spiralOnly: true, legacy: true });   // the flight of the house, walked by hand (a rebuild replaces it)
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
  stepWalk.house();   // the floor of the house is a surface (step-walk.js)
  stepWalk.roofBuild(roofSlabs);   // the planes of the roof and their outlines, fitted once (step-walk.js)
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
function floorZ(storey) { return storeyZ[storey] ?? (app.walkLevels && app.walkLevels[storey]) ?? 0; }   // app.walkLevels: floors below the house's storeys (basement.js: the cellar is storey -1)
function hitsObstacle(x, y, storey, zr, top = topH(), rad = R, noStair = false) {   // zr: the body's [low, high] in metres when flying, else the walker's band on the storey; rad: the body's radius; noStair: not the stair's circle (stair-walk.js owns the stair)
  const z0 = zr ? zr[0] : floorZ(storey) + 0.15, z1 = zr ? zr[1] : floorZ(storey) + top;
  for (const o of obstacles) {
    if (o.z1 <= z0 || o.z0 >= z1) continue;
    if (o.door && app.openness(o.door) >= 0.5) continue;
    if (o.circle) { if (!(noStair && o.stair) && Math.hypot(x - o.cx, y - o.cy) < o.r + rad) return o; continue; }
    let x0 = o.x0, x1 = o.x1, y0 = o.y0, y1 = o.y1;
    if (o.slide) { const sh = app.openness(o.slide.id) * o.slide.t; x0 += o.slide.vx * sh; x1 += o.slide.vx * sh; y0 += o.slide.vy * sh; y1 += o.slide.vy * sh; }
    const dx = x - clamp(x, x0, x1), dy = y - clamp(y, y0, y1);
    if (dx * dx + dy * dy < rad * rad) return o;
  }
  return null;
}
function outsidePlot(x, y) {
  const P = app.plot;   // the plot (the fence of the scenery stands on its edge)
  return P ? (x < P.x0 + 0.7 || x > P.x1 - 0.7 || y < P.y0 + 0.7 || y > P.y1 - 0.7) : Math.hypot(x - 6, y - 5) > 40;
}
// the floor of an upper storey under (x, y) (the stair opening has none) and room under the roof for a body of height `top`
function floorOk(x, y, storey, top = topH()) {
  if (storey < 1) return true;
  const fz = floorZ(storey);
  ray.set(new THREE.Vector3(x, y, fz + 1.0), new THREE.Vector3(0, 0, -1)); ray.far = 1.4;
  const down = nf(() => ray.intersectObjects(slabUpper, false));
  if (!down.length || Math.abs(down[0].point.z - fz) > 0.25) return false;
  ray.set(new THREE.Vector3(x, y, fz + 0.3), new THREE.Vector3(0, 0, 1)); ray.far = 4;
  const up = nf(() => ray.intersectObjects(roofSlabs, false));
  return !(up.length && up[0].point.z < fz + top + 0.05);
}
// noStair: ask without the keep-out zones of the flights (stair-walk.js move() has decided on those)
export function blocked(x, y, storey = W.storey, top = topH(), noStair = false) {
  if (outsidePlot(x, y) || swim.blocked(x, y, storey) || stepWalk.blocked(x, y, storey)) return true;   // swim.js: a closed pool cover is a low obstacle; step-walk.js: a wall of a registered surface, a rise too high to climb
  if (W.roof && storey === W.storey) return stepWalk.roofBlocked(x, y);   // on the roof the house is under the feet: only what stands on the roof blocks, the eave is a fall (leaveRoof)
  if (hitsObstacle(x, y, storey, null, top, R, noStair)) return true;
  if (!noStair && stairWalk.blocks(x, y, storey)) return true;   // the flights that were added (the house's own stair is the circle above)
  return !floorOk(x, y, storey, top);
}
// move by (dx,dy) with sliding; returns the distance really moved
export function step(dx, dy) {
  const len = Math.hypot(dx, dy); if (!len) return 0;
  const n = Math.max(1, Math.ceil(len / STEP)), sx = dx / n, sy = dy / n;
  const x0 = W.x, y0 = W.y;
  const hand = !W.roof && !W.flying && !W.climbing && stairWalk.count() > 0;   // flights by hand (stair-walk.js): the treads under the feet, the sides solid, the storey follows
  const go = (nx, ny) => {
    if (!hand) { if (blocked(nx, ny, W.storey)) return; W.x = nx; W.y = ny; return; }
    const m = stairWalk.move(nx, ny); if (!m) return;
    W.x = m.x; W.y = m.y; stairWalk.apply(m);
  };
  for (let i = 0; i < n; i++) {
    go(W.x + sx, W.y);
    go(W.x, W.y + sy);
    if (W.roof) { const r = stepWalk.roofAt(W.x, W.y); if (r) W.rz = r.z; else leaveRoof(); }   // past the eave the walker falls
    stepWalk.moved();   // a new surface under the feet starts a step
  }
  return Math.hypot(W.x - x0, W.y - y0);
}
// ---------- the roof (planes and blockers: step-walk.js) ----------
// On the roof (W.roof) the eye is the plane's height under the feet + the eye height + W.zOff (a jump): step-walk.js gOff() follows the plane, so eyeZ(), placeCamera()
// and setEyeZ() need nothing else. W.storey is the top storey, W.rz the last plane height. Walking past the eave (or a jump that carries over it) leaves the roof
// with the eye where it was: a free fall at 6 m/s at most, a landing dip of the eye (W.hard, step-walk.js land()). A roof is entered by landing a flight on it.
const topStorey = () => Math.max(0, storeyZ.length - 1);
function standOnRoof(rz, ez) {
  W.roof = true; W.rz = rz; W.storey = topStorey(); W.zOff = Math.max(0, ez - (rz + eyeH())); W.vz = 0; W.sz = 0; W.hard = false;
}
function leaveRoof() {
  const ez = eyeZ();
  W.roof = false; W.storey = 0; W.zOff = Math.max(0, ez - floorZ(0) - eyeH() - gOff()); W.sz = 0; W.hard = true;
}
function placeOnRoof(x, y) {   // teleport, enter: stand on the roof at (x, y); false when there is no roof there
  const r = stepWalk.roofAt(x, y); if (!r) return false;
  standOnRoof(r.z, r.z + eyeH()); return true;
}
// ---------- flying (a double tap of Space, like creative mode: no gravity, Space up, Shift down, Ctrl fast) ----------
// The eye is free in height. Sideways the walker's own obstacles are tested at the body's real height (eye - 1.5 m to eye + 0.1 m), so a wall
// can be flown over and a door that is open can be flown through; windows are part of their wall (as on foot). Up and down, and every move, is
// also tested as a ray against all slabs (floors, ceiling slabs, the roof): the eye keeps 20 cm from them, so it cannot pass a ceiling or the
// roof and flies over the house outdoors. Landing: touching the floor while descending, or a double tap again; over the roof it is refused.
// outdoors the ground is not flat with the land layer: the eye follows its height (app.land.walkOff: 0 on the flat pads of the house, the terrace and the pool, so nothing changes there); smooth, since the terrain is
const gOff = (x = W.x, y = W.y) => (W.fz != null ? W.fz - floorZ(W.storey) : stepWalk.gOff(x, y));   // step-walk.js: the surface under (x, y) above the floor: the terrain follow outdoors, the porch, the deck... (0 in the house)
const eyeZ = () => floorZ(W.storey) + eyeH() + (W.zOff || 0) + gOff() + (W.sz || 0);
function setEyeZ(z) {   // the storey (for the room, the minimap and the tools) follows the eye height
  let s = 0; for (let i = 0; i < storeyZ.length; i++) if (z >= storeyZ[i] + 0.5) s = i;
  W.storey = s; W.zOff = z - floorZ(s) - eyeH() - gOff() - (W.sz || 0);
}
function slabHit(from, to) {
  const d = to.clone().sub(from), len = d.length(); if (len < 1e-6 || !slabsAll.length) return false;
  ray.set(from, d.normalize()); ray.far = len + FLY_CLEAR;
  return nf(() => ray.intersectObjects(slabsAll, false)).length > 0;
}
function floorBelow(x, y, z) {   // what the feet would land on: the first slab under the body (a roof slab is refused), else the highest walking surface there (step-walk.js: the terrain, the porch, the deck, the pool's paving)
  // the body, not a point: a ray at the centre and four at its radius. A single ray down the ridge passes between the two roof slabs (they meet exactly there) and used to land on
  // the upper floor under the roof; the roof window's opening is part of the roof for a body (it cannot be flown through)
  const sz = stepWalk.surfaceZ(x, y);   // surfaceZ is absolute: it does not depend on the storey the eye height has put the walker on
  const rf = stepWalk.roofAt(x, y);   // over a roof plane (the eye above it): the roof is a floor, unless a chimney or a mast stands there
  if (rf && z >= rf.z + 0.05 && !stepWalk.roofBlocked(x, y)) return { z: rf.z, roof: true, walk: true };
  let best = null, roofZ = null;
  for (const [dx, dy] of [[0, 0], [R, 0], [-R, 0], [0, R], [0, -R]]) {
    ray.set(new THREE.Vector3(x + dx, y + dy, z), new THREE.Vector3(0, 0, -1)); ray.far = 80;
    const h = nf(() => ray.intersectObjects(slabsAll, false))[0];
    if (!h || h.point.z < 0.001) continue;
    if (roofSlabs.includes(h.object)) roofZ = Math.max(roofZ ?? -1e9, h.point.z);
    else if (!best || h.point.z > best.point.z) best = h;
  }
  const rw = app.roofWindow && app.roofWindow.objects && app.roofWindow.objects.root;
  if (roofZ == null && rw) { const b = boxOf(rw).expandByScalar(R); if (x >= b.min.x && x <= b.max.x && y >= b.min.y && y <= b.max.y && z > b.max.z) roofZ = b.max.z; }
  if (roofZ != null) return { z: roofZ, roof: true };   // the eye stops above it (flyVertical) and a landing is refused (setFlying)
  if (!best || best.point.z < sz - 0.01) return { z: sz, roof: false };
  return { z: best.point.z, roof: false };
}
function stepFly(dx, dy) {
  const len = Math.hypot(dx, dy); if (!len) return;
  const n = Math.max(1, Math.ceil(len / STEP)), sx = dx / n, sy = dy / n;
  for (let i = 0; i < n; i++) {
    const ez = eyeZ(), zr = [ez - 1.5, ez + 0.1];
    const tryTo = (nx, ny) => { if (outsidePlot(nx, ny) || hitsObstacle(nx, ny, W.storey, zr)) return false; if (slabHit(new THREE.Vector3(W.x, W.y, ez), new THREE.Vector3(nx, ny, ez))) return false; W.x = nx; W.y = ny; return true; };
    tryTo(W.x + sx, W.y); tryTo(W.x, W.y + sy);
  }
}
function flyVertical(dt) {
  const up = (keys.has(' ') ? 1 : 0) - (keys.has('shift') ? 1 : 0); if (!up) return;
  const ez = eyeZ(), nz = ez + up * FLY_UP * dt;
  if (up > 0) { if (slabHit(new THREE.Vector3(W.x, W.y, ez), new THREE.Vector3(W.x, W.y, nz))) return; setEyeZ(nz); return; }
  const fb = floorBelow(W.x, W.y, ez);
  if (fb.walk) { if (nz - EYE <= fb.z + 0.02) { standOnRoof(fb.z, fb.z + EYE); W.flying = false; keys.delete(' '); flyUi(); app.requestRender(); } else setEyeZ(nz); return; }   // the feet touch the roof: land on it
  if (fb.roof) { setEyeZ(Math.max(nz, fb.z + FLY_CLEAR + 0.1)); return; }   // under a chimney or beside the roof's edge: the eye stops just above it
  if (nz - EYE <= fb.z + 0.02) { setEyeZ(fb.z + EYE); setFlying(false); return; }   // the feet touch the floor: land
  setEyeZ(nz);
}
export function setFlying(on) {
  on = !!on && W.active && !W.climbing;
  if (on === W.flying) return W.flying;
  if (on) { if (W.roof || W.fz != null) { const z0 = eyeZ(); W.roof = false; stairWalk.release(); setEyeZ(z0); } W.flying = true; W.vz = 0; flyUi(); return true; }   // taking off from the roof: the eye keeps its height
  const ez = eyeZ(), fb = floorBelow(W.x, W.y, ez);
  if (fb.walk) { standOnRoof(fb.z, ez); W.flying = false; keys.delete(' '); flyUi(); app.requestRender(); return false; }   // a second tap above the roof: down onto it
  if (fb.roof) { say(tr('Land beside the house, not on the roof')); return true; }
  let s = 0; for (let i = 0; i < storeyZ.length; i++) if (Math.abs(floorZ(i) - fb.z) < 0.35) s = i;
  W.storey = s; W.zOff = Math.max(0, ez - floorZ(s) - eyeH() - gOff()); W.vz = 0; W.flying = false; keys.delete(' '); flyUi(); app.requestRender();
  return false;
}
export const isFlying = () => W.flying;
function flyUi() {
  if (ui) { ui.root.classList.toggle('flying', W.flying); if (!W.free && !coarse()) ui.help.textContent = helpText(); }
  if (W.active) app.emit('walk', walkInfo());
}

export function roomAt(x = W.x, y = W.y, storey = W.storey) {
  if (W.roof && storey === W.storey) return null;   // on the roof: outside, not the gallery under it
  if (storey < 0) return app.walkRoomAt ? app.walkRoomAt(x, y, storey) : null;   // a room below the house's storeys (basement.js)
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

// ---------- crouching: hold Left Ctrl or C; a tap of Ctrl toggles (Cmd is not a crouch key) ----------
// The eye eases down CROUCH_DROP in CROUCH_S, the body band (and the headroom under a roof slope) shrinks with it, the walk is CROUCH_SPEED of its speed.
// Standing up needs the full headroom: under a low obstacle the walker stays down. Shift is unchanged (run). Not in the air (the crouch is frozen there), not
// while flying (Ctrl is fast there), not on the stair (the legs own the camera; the climb starts from the crouched eye and ends standing).
// Browser hazards: Ctrl+W closes the tab and cannot be prevented by a page outside fullscreen; there a beforeunload question is armed while Ctrl or C is held,
// the Keyboard Lock API (fullscreen only) takes every letter, digit, Space and Tab away from the browser (so Ctrl+W, T, N, R... do nothing there); with the mouse captured Ctrl + any key that a page can cancel is cancelled, and C (or the tap-toggle) crouches without a modifier.
const CROUCH_DROP = 0.65, CROUCH_S = 0.15, CROUCH_SPEED = 0.45, TAP_MS = 250;
const CR = { hold: false, toggle: false, downAt: 0, used: false, guard: false, kb: false };
const crK = () => W.cr || 0;
const eyeH = () => EYE - CROUCH_DROP * crK();
const topH = () => 1.7 - CROUCH_DROP * crK();
const canStand = () => (W.fl ? !hitsObstacle(W.x, W.y, W.storey, [W.ft + 0.15, W.ft + 1.7], 1.7, 0.17, true) : !blocked(W.x, W.y, W.storey, 1.7));   // on a flight the headroom is measured at the tread, without the stair itself
const crouchWanted = () => !W.flying && (CR.hold || CR.toggle || keys.has('c'));
function crouchTick(dt) {
  if (W.flying) { CR.toggle = false; if (crK() > 0) W.cr = Math.max(0, crK() - dt / CROUCH_S); return; }
  if (W.vz || (W.zOff || 0) > 0.001) return;   // in the air: neither started nor released
  let c = crK();
  if (crouchWanted()) c = Math.min(1, c + dt / CROUCH_S);
  else if (c > 0 && canStand()) c = Math.max(0, c - dt / CROUCH_S);
  if (c !== crK()) W.cr = c;
}
const leaveGuard = e => { e.preventDefault(); e.returnValue = ''; return ''; };
function syncGuard() {   // an accidental Ctrl+W asks first: only while first person is on and Ctrl or C is held
  const on = !!(W.active && (CR.hold || keys.has('c')));
  if (on === CR.guard) return; CR.guard = on;
  if (on) addEventListener('beforeunload', leaveGuard); else removeEventListener('beforeunload', leaveGuard);
}
function kbLock() {
  const k = typeof navigator !== 'undefined' ? navigator.keyboard : null;
  if (!k || !k.lock || !document.fullscreenElement || !W.active) return;
  try { const p = k.lock(['Space', 'Tab', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(c => 'Key' + c), ...'0123456789'.split('').map(c => 'Digit' + c)]); CR.kb = true; if (p && p.catch) p.catch(() => { CR.kb = false; }); } catch { CR.kb = false; }
}
function kbUnlock() { try { if (CR.kb && navigator.keyboard) navigator.keyboard.unlock(); } catch { /* none */ } CR.kb = false; }
function crouchReset() { W.cr = 0; CR.hold = CR.toggle = CR.used = false; keys.delete('c'); syncGuard(); kbUnlock(); }
// ---------- the camera ----------
// ---------- the walker's body: a small bob while walking, breathing while standing ----------
// Only the camera moves (placeCamera adds BODY.z): the eye the walker reports and collides with (eyeZ, info().z) does not. On foot only: not while flying,
// swimming, on the stair, in a jump or in a step (step-walk.js has its own bob there). Walking: one rise and fall per step of 0.72 m, 12 mm either way
// (20 mm running, less crouched), faded in with the speed. Standing: 3.5 mm every 4.4 s. Reduced motion or setBodyMotion(false): none.
const BODY = { on: true, z: 0, k: 0, d: 0, t: 0, px: null, py: null };
// none with reduced motion, and none when the person switched the page's animation off (Display: Animate; a still page must stay still)
const bodyReduced = () => { try { if (matchMedia('(prefers-reduced-motion: reduce)').matches) return true; } catch { /* none */ } const sc = app.scenery && app.scenery.get && app.scenery.get(); return !!(sc && sc.animate === false); };
function bodyTick(dt) {
  let moved = BODY.px == null ? 0 : Math.hypot(W.x - BODY.px, W.y - BODY.py); BODY.px = W.x; BODY.py = W.y;
  if (moved > 0.6) moved = 0;   // placed somewhere else: not a step
  const onFoot = !W.flying && !W.climbing && !W.gliding && !((W.zOff || 0) > 0.001) && !W.sz && W.fz == null && !swim.swimming();
  if (!BODY.on || bodyReduced() || !onFoot || !(dt > 0)) { BODY.k = 0; BODY.z += (0 - BODY.z) * Math.min(1, (dt || 0.016) * 12); return; }
  const v = moved / dt, run = Math.min(1, Math.max(0, (v - 1.9) / 1.4));
  BODY.k += (Math.min(1, v / 1.1) - BODY.k) * Math.min(1, dt * 8);
  BODY.d += moved; BODY.t += dt;
  const walk = (0.012 + 0.008 * run) * (1 - 0.4 * crK()) * Math.sin(2 * Math.PI * BODY.d / 0.72);
  const breath = 0.0035 * Math.sin(2 * Math.PI * BODY.t / 4.4);
  BODY.z += (walk * BODY.k + breath * (1 - BODY.k) - BODY.z) * Math.min(1, dt * 18);
}
function setBodyMotion(on) { BODY.on = !!on; if (!BODY.on) BODY.z = 0; if (W.active) { placeCamera(); app.requestRender('3d'); } return BODY.on; }
const bodyMotion = () => ({ on: BODY.on, reducedMotion: bodyReduced(), offsetM: +BODY.z.toFixed(4), walking: +BODY.k.toFixed(2) });
function placeCamera() {
  const c = app.camera;
  c.position.set(W.x, W.y, floorZ(W.storey) + eyeH() + (W.zOff || 0) + gOff() + (W.sz || 0) + (W.active ? BODY.z : 0));
  c.rotation.order = 'ZXY'; c.rotation.set(Math.PI / 2 + W.pitch, 0, W.yaw);
}
export function teleport(x, y, o = {}) {
  W.x = x; W.y = y; if (o.storey != null) W.storey = o.storey; if (o.yaw != null) W.yaw = o.yaw; if (o.pitch != null) W.pitch = o.pitch;
  W.zOff = 0; W.roof = false; W.hard = false; swim.reset(); stepWalk.reset(); stairWalk.release(); if (W.flying) { W.flying = false; flyUi(); }
  if (o.roof && !placeOnRoof(x, y)) W.roof = false;   // o.roof: stand on the roof at (x, y) when there is one
  if (W.active) { placeCamera(); app.requestRender(); }
}
// First person starts on the front path just inside the garden fence, at the gate on the street side, facing the front door (the gap the scenery leaves in the fence where the path leaves)
let lastSpot = null;   // where the walker last stood in this page session; a reset of the page forgets it
function gateSpawn() {
  if (lastSpot && !blocked(lastSpot.x, lastSpot.y, lastSpot.storey)) return { ...lastSpot };
  const L = app.scenery_layout; if (!L || !L.path || !L.front || !(app.scenery && app.scenery.on && app.scenery.on())) return null;
  const [p1, p2] = [L.path[1], L.path[2]], dx = p1[0] - p2[0], dy = p1[1] - p2[1], d = Math.hypot(dx, dy) || 1;
  for (const k of [1.25, 1.0, 1.5, 2.0]) {
    const x = p2[0] + dx / d * k, y = p2[1] + dy / d * k;
    if (blocked(x, y, 0)) continue;
    const fx = L.front.x - x, fy = L.front.y - y;
    return { x, y, yaw: Math.atan2(-fx, fy), storey: 0 };
  }
  return null;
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
// With the mouse free the aim stays at the crosshair until the cursor has moved (setCurs): the browser puts the cursor back where it was before the lock, not at the crosshair.
function ndcOf(cx, cy) {
  if (cx == null || (W.free && !W.aimCursor)) return null;
  const r = rect3d(app.renderer.domElement);
  return { x: ((cx - r.left) / r.width) * 2 - 1, y: -(((cy - r.top) / r.height) * 2 - 1) };
}
// What the ray through `ndc` (null: the crosshair) meets first, up to `far` metres: a registered pickable, a door, a window, the stair
// and, with `any`, every other element (a wall, a slab...). Without `any` a wall in the way gives null: it hides what is behind it.
function aim(ndc = null, far = REACH, any = false) {
  app.camera.updateMatrixWorld(true);   // the camera may have moved since the last frame (mouse look, a teleport)
  ray.setFromCamera(new THREE.Vector2(ndc ? ndc.x : 0, ndc ? ndc.y : 0), app.camera); ray.far = far;
  const list = solid.filter(o => o.visible).concat(app.pickables ? [...app.pickables.keys()] : []);
  const hits = nf(() => castVisible(ray, list));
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
function nearStair() { return stair && !W.roof && Math.hypot(W.x - stair.cx, W.y - stair.cy) < stair.r + 1.1; }
const stateful = id => { try { return app.states ? app.states(id).length > 1 : false; } catch { return false; } };
// a registered thing: a switch switches its lights (systems.js listens to 'interact'), a device with a state changes it, the rest is selected
function usePick(id) {
  const th = app.svc && app.svc.thingFor ? app.svc.thingFor(id) : null;
  if (th && th.d && th.d.type === 'switch') { app.emit('interact', { id }); return { did: 'toggle', id, state: app.getState(id) }; }
  if (stateful(id)) { app.toggleState(id); app.emit('interact', { id }); return { did: 'toggle', id, state: app.getState(id) }; }
  app.select(id); app.emit('interact', { id }); return { did: 'pick', id };
}
function useTarget(t) {
  if ((t.kind === 'door' || t.kind === 'window') && app.states && app.states(t.id).length < 2) { say(tr('{name} is fixed glazing: it cannot be opened', { name: elemName(t.node) })); return { did: 'fixed', id: t.id, state: app.getState(t.id) }; }   // the round gable windows (the data: operation fixed)
  if (t.kind === 'door' || t.kind === 'window') { app.toggleState(t.id); return { did: 'toggle', id: t.id, state: app.getState(t.id) }; }
  if (t.kind === 'pick') return usePick(t.id);
  if (t.kind === 'stair') return stairUse();
  return null;
}
export function interact() {
  if (!W.active || W.climbing) return null;
  const r = useTarget(aim() || { kind: '' });
  if (r) return r;
  if (nearStair()) return stairUse();
  return null;
}
// E or a click on the stair: the scripted climb with "Stairs: climb automatically", else a word on how to take it
function stairUse() {
  if (stairsAuto()) { climb(); return { did: 'climb' }; }
  say(tr('Walk onto the stair to climb it: it is yours to take')); return { did: 'stair-hint' };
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
export function climb(o = {}) {
  if (!stair || W.climbing || W.gliding) return false;
  return stairWalk.start(stair, o.up != null ? !!o.up : W.storey === 0);   // stair-walk.js: the walking line of the flight, a step at a time, S turns back
}

// ---------- enter / leave ----------
// what the walker stands on: 'roof', 'floor' (a floor of the house), 'ground', 'platform' (the porch, the deck, the paving); 'air' while flying
const onWhat = () => W.flying ? 'air' : W.roof ? 'roof' : W.storey >= 1 ? 'floor' : stepWalk.kind(W.x, W.y);
export function walkInfo() {
  const r = W.active ? roomAt() : null;
  return { active: W.active, x: +W.x.toFixed(2), y: +W.y.toFixed(2), z: +eyeZ().toFixed(2), flying: W.flying, swimming: swim.swimming(), crouch: +crK().toFixed(2), storey: W.storey, on: W.active ? onWhat() : null, yaw: +W.yaw.toFixed(2), room: r ? r.label : null, roomId: r ? r.guid : null, stair: W.fl ? { id: W.fl.id, tread: W.fk, treads: W.fl.treads } : null, mouse: W.active && !coarse() ? (W.free ? 'free' : 'captured') : null };
}
// ---------- the mouse: locked for looking, or free for the interface ----------
const helpText = () => coarse() ? tr('Left stick moves · drag on the right to look · Use opens doors')
  : W.free ? tr('Mouse free · X or a click on empty space to look again · F or Esc to leave')
  : W.flying ? tr('W A S D fly · Space up · Shift down · Ctrl fast · Space ×2 land · 1–9 tools · Tab more · T stick · click or E use · F leave')
  : tr('W A S D move · Shift run · Ctrl or C crouch · Space jump · Space ×2 fly · mouse look · click or E use · 1–9 tools · Tab more · T stick · right click menu · X or Esc free the mouse · F leave');
// The aim of the free mouse: the crosshair (still drawn) until the cursor has moved more than CURSOR_PX, then the cursor (W.aimCursor)
const CURSOR_PX = 4;
function setCurs(on) {
  W.aimCursor = on; W.mv = 0; if (!on) W.ptr = null;
  if (ui) { ui.root.classList.toggle('curs', on); if (!on) { ui.target.style.left = ''; ui.target.style.top = ''; ui.target.style.transform = ''; app.renderer.domElement.style.cursor = ''; } }
}
function setFree(v) {
  v = !!v && !coarse() && W.active;
  if (W.free === v) return;
  W.free = v; setCurs(false);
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
  try { const p = requestLock(app.renderer.domElement); if (p && p.catch) p.catch(() => { if (W.active && !W.locked) setFree(true); }); } catch { setFree(true); }
  return true;
}
export const toggleMouse = () => (W.free ? captureMouse() : freeMouse());
// Space: a small jump (about half a metre). Nothing while climbing the stair or already in the air.
const JUMP_V = 3.2, JUMP_TOP = 0.6;
export function jump() { if (W.active && swim.jump()) return true; if (!W.active || W.climbing || W.zOff > 0.001 || W.vz) return false; W.vz = JUMP_V; app.requestRender(); return true; }
export function enterWalk(o = {}) {
  if (W.active) { if (o.x != null) teleport(o.x, o.y, o); return walkInfo(); }
  const c = app.camera;
  if (app.animateCam && app.animateCam.cancel) app.animateCam.cancel();   // a flight of the orbit camera or the glide out of the last visit ends here: one writer
  saved = { pos: c.position.clone(), target: app.controls.target.clone(), fov: c.fov, quat: c.quaternion.clone() };
  const sp = (o.x != null) ? { x: o.x, y: o.y, yaw: o.yaw ?? 0, storey: o.storey ?? 0 } : (gateSpawn() || spawnPoint());
  W.active = true; W.climbing = false; W.pitch = 0; climbSeq++; mlook.reset(1);
  W.x = sp.x; W.y = sp.y; W.yaw = sp.yaw; W.storey = sp.storey; W.zOff = 0; W.roof = false; W.hard = false; stepWalk.reset(); stairWalk.release();
  if (o.roof && o.x != null && !placeOnRoof(sp.x, sp.y)) W.roof = false;
  app.mode = 'walk'; app.controls.enabled = false;
  pinchView.k = 0; c.fov = 70; c.updateProjectionMatrix();
  placeCamera();
  W.gliding = false;
  if (o.animate && app.glideCamera) {   // from the orbit view down to the eye, softly; the keys and the mouse wait until it has arrived
    c.updateMatrixWorld(); const end = { pos: c.position.clone(), quat: c.quaternion.clone(), fov: 70 };
    c.position.copy(saved.pos); c.quaternion.copy(saved.quat); c.fov = saved.fov; c.updateProjectionMatrix();
    const g = ++glideSeq;   // a glide that a leave (or another enter) ended must not end the next one
    W.gliding = true; app.glideCamera(end, 1100).then(() => { if (g !== glideSeq) return; W.gliding = false; if (W.active) { placeCamera(); app.requestRender(); } });
  }
  document.body.classList.add('walking');
  if (ui) ui.root.hidden = false;
  W.free = false; flash = null; W.flying = false; W.vz = 0; if (ui) ui.root.classList.remove('flying');
  if (o.lock !== false && !('ontouchstart' in window && coarse())) { lockWanted = true; captureMouse(); }
  else setFree(true);   // not captured: the mouse is free (touch screens have none, setFree ignores them)
  if (ui) ui.help.textContent = helpText();
  setHelp();
  if (tickOff) tickOff();   // a leave and an enter in one frame: the ticker of the first visit is still there, and two would move the walker twice
  tickOff = app.addTicker(tick, { scope: '3d' });
  kbLock(); app.emit('mode', { mode: 'walk' });
  return walkInfo();
}
export function leaveWalk(o = {}) {
  if (!W.active) return walkInfo();
  if (!W.flying && !W.climbing && !W.roof && !swim.swimming()) lastSpot = { x: W.x, y: W.y, yaw: W.yaw, storey: W.storey };   // the next entry returns here (the first one starts at the gate)
  swim.reset(); stepWalk.reset(); stairWalk.release(); W.active = false; W.climbing = false; lockWanted = false; W.free = false; flash = null; W.flying = false; W.vz = 0; W.zOff = 0; W.roof = false; W.hard = false; crouchReset();
  if (ui) { ui.root.classList.remove('free'); ui.root.classList.remove('flying'); app.renderer.domElement.style.cursor = ''; }
  setCurs(false); pinchView.k = 0;
  if (document.pointerLockElement) try { document.exitPointerLock(); } catch { /* ignore */ }
  const c = app.camera;
  climbSeq++;   // a climb in progress stops where it is
  if (W.gliding && app.animateCam && app.animateCam.cancel) app.animateCam.cancel();   // left during the glide in: it must not go on moving the camera
  glideSeq++; mlook.reset(0);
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
function tick(dt, now0) {
  if (!W.active) return false;
  mlook.frame(now0 || performance.now());   // the frame interval the mouse filter measures against
  dt = Math.min(dt, 0.1);   // a long frame moves the walker by one tenth of a second at most (the render loop caps it there as well)
  if (W.gliding) return true;   // the camera is on its way down to the eye
  stepWalk.frame(dt);   // the step in progress (W.sz); zero while flying, swimming, on the stair or upstairs
  if (!W.climbing) {
    if (!swim.frame(dt)) { crouchTick(dt);   // swim.js owns the movement and the eye height in the water
    let f = (keys.has('w') || keys.has('arrowup') ? 1 : 0) - (keys.has('s') || keys.has('arrowdown') ? 1 : 0) - stick.y;
    let s = (keys.has('d') || keys.has('arrowright') ? 1 : 0) - (keys.has('a') || keys.has('arrowleft') ? 1 : 0) + stick.x;
    const m = Math.hypot(f, s);
    if (m > 1) { f /= m; s /= m; }
    if (m > 0.01) {
      const v = (W.flying ? (keys.has('control') ? FLY_FAST : FLY_V) : (keys.has('shift') ? 3.4 : 1.7) * (1 - (1 - CROUCH_SPEED) * crK()) * stepWalk.speed() * stairWalk.speed()) * dt;
      const fx = -Math.sin(W.yaw), fy = Math.cos(W.yaw), rx = Math.cos(W.yaw), ry = Math.sin(W.yaw);
      if (W.flying) stepFly((fx * f + rx * s) * v, (fy * f + ry * s) * v); else step((fx * f + rx * s) * v, (fy * f + ry * s) * v);   // flying: along the heading, not the pitch
    }
    if (stairsAuto() && !W.flying && !W.roof && stair && W.zOff < 0.001 && stairWalk.bump(stair, f)) return true;   // walking into the stair's foot or head starts the climb (stair-walk.js)
    if (W.flying) flyVertical(dt);
    // a jump: up with a start speed, down with gravity, back on the floor (the eye stays under the ceiling); after flying the fall is eased (6 m/s at most)
    else if (W.vz || W.zOff > 0) {
      W.vz = Math.max(-6, (W.vz || 0) - 9.81 * dt); const nz = (W.zOff || 0) + W.vz * dt;
      if (nz >= JUMP_TOP && W.vz > 0 && (W.zOff || 0) <= JUMP_TOP) { W.zOff = JUMP_TOP; W.vz = 0; } else W.zOff = nz;
      if (W.zOff <= 0) { if (W.hard && W.vz < -2.5) stepWalk.land(-W.vz); W.hard = false; W.zOff = 0; W.vz = 0; }   // after a fall from the roof the landing dips
    }
    }   // end of the walking branch (swim.frame returned false)
    // turn with arrow-left/right + q/e is left out on purpose: left/right strafe like A/D
    stairWalk.frame(dt);   // the eye eases to the height of the tread under the feet
    bodyTick(dt);
    placeCamera();
  }
  const now = performance.now();
  if (now - hintAt > 120) { hintAt = now; setHelp(); }
  return true;
}
function setHelp() {
  if (!ui) return;
  const info = walkInfo();
  ui.room.textContent = info.room ? roomName(info.roomId, info.room) : tr(W.storey && !W.roof ? 'Upper floor' : 'Outside');
  const p = W.free && W.aimCursor && W.ptr ? ndcOf(W.ptr[0], W.ptr[1]) : null;   // free mouse, cursor moved: what is under the cursor, else the crosshair
  const t = W.climbing ? null : aim(p);
  targetNow = t;
  let hint = '';
  if (t && (t.kind === 'door' || t.kind === 'window')) hint = app.states && app.states(t.id).length < 2 ? tr('{name} is fixed glazing: it cannot be opened', { name: elemName(t.node) }) : tr(app.getState(t.id) === 'closed' ? 'Open {name}' : 'Close {name}', { name: elemName(t.node) });
  else if (stairsAuto() && (t && t.kind === 'stair' || (!W.climbing && !p && nearStair()))) hint = tr(W.storey === 0 ? 'Climb the stair' : 'Go down the stair');
  else if (t && t.kind === 'pick') { let h = tr('Use'); for (const q of app.pickables.values()) if (q.id === t.id && q.meta.hint) { h = typeof q.meta.hint === 'function' ? q.meta.hint() : q.meta.hint; break; } hint = h; }
  const flashing = flash && performance.now() < flash.until;
  if (flash && !flashing) flash = null;
  const shown = flashing ? flash.text : hint;
  ui.target.textContent = shown ? (coarse() || flashing || W.free ? shown : 'E  ' + shown) : '';
  ui.target.style.opacity = shown ? 1 : 0;
  ui.cross.classList.toggle('on', !!hint);
  ui.use.style.display = hint ? '' : 'none';
  if (W.free && W.aimCursor && W.ptr) {   // the hint follows the cursor
    const r = ui.root.getBoundingClientRect();
    ui.target.style.left = Math.round(W.ptr[0] - r.left) + 'px'; ui.target.style.top = Math.round(W.ptr[1] - r.top + 22) + 'px'; ui.target.style.transform = 'translateX(-50%)';
    app.renderer.domElement.style.cursor = hint ? 'pointer' : '';
  }
}

// ---------- input and overlay ----------
export function initWalk() {
  if (app.registerReset) app.registerReset('view', () => { const had = !!lastSpot; lastSpot = null; return had ? 'walker start' : false; }, 'walker start', () => !!lastSpot);
  const stage = document.getElementById('stage');
  const root = document.createElement('div'); root.id = 'walkUi'; root.hidden = true;
  if (!document.getElementById('walkUiStyle')) {
    const st = document.createElement('style'); st.id = 'walkUiStyle';
    st.textContent = `#walkUi .wk-free{position:absolute;left:50%;top:52px;transform:translateX(-50%);display:none;background:var(--accent-weak);color:var(--ink);border:1px solid var(--accent);border-radius:var(--r3);padding:3px 12px;font-size:var(--fs-sm);font-weight:600;white-space:nowrap}
#walkUi.free .wk-free{display:block} #walkUi.free.curs .wk-cross{display:none}
#walkUi .wk-flying{position:absolute;left:50%;top:86px;transform:translateX(-50%);display:none;background:var(--accent-weak);color:var(--ink);border:1px solid var(--accent);border-radius:var(--r3);padding:3px 12px;font-size:var(--fs-sm);font-weight:600;white-space:nowrap}
#walkUi.flying .wk-flying{display:block}
#walkUi .wk-capture{position:absolute;left:50%;bottom:50px;transform:translateX(-50%);display:none;pointer-events:auto;background:var(--overlay);white-space:nowrap}
#walkUi.free .wk-capture{display:block}
#walkUi .wk-target{max-width:90%;overflow:hidden;text-overflow:ellipsis}`;
    document.head.appendChild(st);
  }
  root.innerHTML = `<div class="wk-room"></div><div class="wk-cross"></div><div class="wk-target"></div><div class="wk-free">${tr('Mouse free')}</div><div class="wk-flying">${tr('Flying')}</div>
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
    if (e.key === 'Control' && W.active && W.flying && !isTyping()) { keys.add('control'); return; }   // Ctrl is fast while flying
    if (isTyping() || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'f') { e.preventDefault(); toggleWalk(); return; }
    if (!W.active) return;
    if (k === 'escape') { if (performance.now() - lostAt > 400) leaveWalk({ animate: true }); return; }   // the Esc that freed the pointer is not also a second Esc
    const own = inControl();
    if (k === ' ' && !own) {   // one tap jumps; a second within 300 ms cancels the jump and toggles flying; held while flying it rises
      e.preventDefault();
      if (!e.repeat) { const now = e.timeStamp || performance.now(); if (now - lastSpace < DOUBLE_MS) { lastSpace = 0; setFlying(!W.flying); } else { lastSpace = now; if (!W.flying) jump(); } }
      if (W.flying) keys.add(' ');
      return;
    }
    if (k === 'e' && !own) { e.preventDefault(); interact(); return; }
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'shift'].includes(k) && !(own && k.startsWith('arrow'))) { keys.add(k); e.preventDefault(); }
  });
  addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));
  addEventListener('blur', () => { keys.clear(); stick.x = stick.y = 0; });
  // crouch keys (Left Ctrl or C; not Cmd): this listener runs before the movement one (capture). Ctrl+W A S D arrows still move (the movement handler stops at a held modifier) and are
  // prevented (Ctrl+S, Ctrl+D dialogs; Ctrl+W cannot be, see the note at the crouch code)
  const MOD = c => c === 'ControlLeft';
  addEventListener('keydown', e => {
    if (!W.active || isTyping()) return;
    if (MOD(e.code)) {
      if (e.repeat || (e.code === 'ControlLeft' && W.flying)) return;
      CR.hold = true; CR.downAt = e.timeStamp || performance.now(); CR.used = false; syncGuard(); return;
    }
    const k = e.key.toLowerCase();
    if (e.ctrlKey) {
      CR.used = true;
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)) { e.preventDefault(); if (k !== ' ' && !e.altKey) keys.add(k); }
      // the mouse is captured (looking around): Ctrl is the crouch, so Ctrl + any other key is not a shortcut, neither the browser's (save, print, find, reload, zoom) nor the
      // page's own (palette, panels, undo). With the cursor free (X or Esc) every shortcut works again. Ctrl+W, T, N and Tab are the browser's and no page can stop them
      // outside fullscreen (kbLock takes them in fullscreen, Chromium only).
      else if (!W.free && !['control', 'shift', 'alt', 'meta', 'altgraph'].includes(k)) { e.preventDefault(); e.stopImmediatePropagation(); }
      return;
    }
    if (k === 'c' && !e.altKey && !e.shiftKey && !inControl()) { keys.add('c'); syncGuard(); e.preventDefault(); }
  }, true);
  addEventListener('keyup', e => {
    if (e.key.toLowerCase() === 'c') { keys.delete('c'); syncGuard(); }
    if (e.code === 'MetaLeft' || e.code === 'MetaRight') { keys.clear(); syncGuard(); return; }   // with Cmd down macOS delivers no keyup for the other keys: nothing may stay pressed
    if (!MOD(e.code)) return;
    const tap = CR.hold && !CR.used && ((e.timeStamp || performance.now()) - CR.downAt) < TAP_MS;
    CR.hold = false; if (tap && W.active) CR.toggle = !CR.toggle;
    syncGuard();
  }, true);
  const dropKeys = () => { keys.clear(); stick.x = stick.y = 0; CR.hold = false; syncGuard(); };
  addEventListener('blur', dropKeys); document.addEventListener('visibilitychange', () => { if (document.hidden) dropKeys(); });
  document.addEventListener('fullscreenchange', () => { if (document.fullscreenElement) kbLock(); else kbUnlock(); });
  addEventListener('contextmenu', e => { if (W.active && W.locked && e.ctrlKey && CR.hold) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);   // Ctrl+click is a context menu on macOS

  const cv = app.renderer.domElement;
  document.addEventListener('pointerlockchange', () => {
    const was = W.locked; W.locked = document.pointerLockElement === cv;
    if (W.locked !== was) mlook.reset(W.locked ? 1 : 0);   // taken: the first event after it is the browser's, not the hand's; lost: nothing carries over
    if (!W.active) return;
    if (W.locked) setFree(false);
    else if (was) { lostAt = performance.now(); setFree(true); }   // Esc (or the browser) released it: stay in first person with the mouse free
  });
  document.addEventListener('pointerlockerror', () => { if (W.active && !W.locked) setFree(true); });
  // mouse look: one listener for the life of the page (capture, so nothing on the way can stop it), turning only while the lock is ours and the
  // walker owns the camera; pens and fingers never turn the locked view
  document.addEventListener(lookEventName(), e => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    if (!W.active || !W.locked || document.pointerLockElement !== cv) return;
    if (W.climbing || W.gliding) { mlook.idle(); return; }   // the stair and the glide in own the camera: what the mouse does meanwhile is not kept
    const d = mlook.feed(e); if (!d) return;
    const sn = sens();   // a held tool zooms: the mouse slows down with the field of view
    W.yaw -= d[0] * LOOK_K * sn; W.pitch = clamp(W.pitch - d[1] * LOOK_K * sn, -1.4, 1.4); placeCamera(); app.requestRender();
  }, { capture: true, passive: true });
  // trackpad (mouse-look.js wheelIntent): a two-finger scroll looks around, locked or not, and a pinch (a wheel event with ctrlKey) narrows the view; a mouse wheel
  // is the hotbar's (tools.js). Only over the 3D view, so the page's own panels still scroll.
  setTrackpadMode(pageUi.trackpad);
  addEventListener('wheel', e => {
    if (!W.active || e.target !== cv) return;
    const r = rect3d(cv); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    const w = wheelIntent(e);
    e.preventDefault();   // no page zoom from a pinch, no page scroll
    if (w === 'wheel') return;
    e.stopImmediatePropagation();
    if (W.climbing || W.gliding) return;
    if (w === 'pinch') { pinchBy(e.deltaY); if (app.tools && app.tools.refreshFov) app.tools.refreshFov(); else { app.camera.fov = pinchFov(70); app.camera.updateProjectionMatrix(); app.requestRender(); } return; }
    const d = wheelLook(e), sn = sens();
    W.yaw += d[0] * sn; W.pitch = clamp(W.pitch + d[1] * sn, -1.4, 1.4); placeCamera(); app.requestRender();
  }, { capture: true, passive: false });
  // pointer: mouse drag looks when not locked, a click uses what is under the cursor; touch: left half stick, right half look
  let look = null;
  cv.addEventListener('pointermove', e => {
    if (!W.active || !W.free || e.pointerType !== 'mouse') { lastPt = [e.clientX, e.clientY]; return; }
    if (!W.aimCursor) {   // the cursor has not aimed yet: it has when the hand moved it by more than CURSOR_PX (the movement the browser reports, else the way from the last position seen)
      const mx = +e.movementX || 0, my = +e.movementY || 0;
      W.mv += mx || my ? Math.hypot(mx, my) : lastPt ? Math.hypot(e.clientX - lastPt[0], e.clientY - lastPt[1]) : 0;
      lastPt = [e.clientX, e.clientY];
      if (W.mv <= CURSOR_PX) return;
      setCurs(true);
    }
    lastPt = [e.clientX, e.clientY];
    W.ptr = [e.clientX, e.clientY];
    if (!hoverRaf) hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; if (W.active) setHelp(); });
  });
  cv.addEventListener('pointerdown', e => {
    if (!W.active || e.button !== 0) return;   // the right button is the context menu's (contextmenu.js)
    if (W.locked) { if (holdingTool()) app.tools.use(); else click(); return; }   // a tool in the hand uses itself; the hand is today's click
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
    if (look && look.id === e.pointerId && !W.climbing && !W.gliding && !W.locked) {   // a drag with the mouse free (the locked mouse turns above)
      const dx = e.clientX - look.x, dy = e.clientY - look.y; look.x = e.clientX; look.y = e.clientY; look.moved += Math.abs(dx) + Math.abs(dy);
      const s = (look.touch ? 0.005 : 0.004) * sens();
      W.yaw -= dx * s; W.pitch = clamp(W.pitch - dy * s, -1.4, 1.4); placeCamera(); app.requestRender();
    }
  });
  const up = e => {
    if (stick.id === e.pointerId) { stick.id = null; stick.x = stick.y = 0; ui.stick.querySelector('i').style.transform = ''; return; }
    if (look && look.id === e.pointerId) {
      const l = look; look = null;
      const tap = e.type === 'pointerup' && l.moved < 6 && performance.now() - l.t0 < 500;   // a long press is the context menu's
      if (tap && W.active && holdingTool()) { app.tools.use({ ndc: ndcOf(e.clientX, e.clientY) }); return; }
      if (tap && W.active) {
        const r = click(e.clientX, e.clientY);   // what is under the cursor, or under the finger
        if (!r) { if (!l.touch && !coarse() && lockWanted) captureMouse(); else if (l.touch) interact(); }   // empty space: look around again
      }
    }
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);

  const api = { enter: enterWalk, leave: leaveWalk, toggle: toggleWalk, info: walkInfo, teleport, step, blocked, interact, click, target, climb, stairPlan: up => stairWalk.plan(up), surfaceZ: stepWalk.surfaceZ, roofAt: (x = W.x, y = W.y) => stepWalk.roofAt(x, y), roofPlanes: stepWalk.roofPlanes, roofBlockers: stepWalk.roofBlockerList, stepStats: stepWalk.stats, setBodyMotion, bodyMotion, climbState: stairWalk.state, addStair: stairWalk.addStair, removeStair: stairWalk.removeStair, stairs: stairWalk.stairs, setStairsAuto, stairsAuto, jump, roomAt, findFree, freeMouse, captureMouse, toggleMouse, setFlying, isFlying, swimming: swim.swimming, lookStats: mlook.stats, get mouseFree() { return W.free; }, get aimCursor() { return W.aimCursor; }, get active() { return W.active; }, get state() { return W; } };
  app.walk = api;
}
