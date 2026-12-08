// Steps for the first-person walker (walk.js calls this module through a few hooks, like swim.js and stair-walk.js; the walker still owns the camera and the mouse look).
//
// The walking surface. surfaceZ(x, y) is the highest surface the walker can stand on at a point: the terrain (app.groundZ, a smooth follow: the garden relief is never
// stepped) and the platforms the modules register with `app.walkSurfaces.add({ id, box: [x0, y0, x1, y1] | polygon: [[x, y], ...], z, carve?, solid? })` (app.js holds the
// registry): the house floor (walk.js buildWalk), the porch slab and the step at each door (land-view.js), the timber deck and its step (facade.js), the paving of the pool
// (pool-view.js) and the plant house with its steps (fixtures-pool.js). `carve: true` replaces the terrain there (the plant house floor, 0.75 m under it), `solid: true` is
// a wall (blocks like an obstacle). Without the land layer the terrain is the floor of the house, as before.
//
// A step. When the surface under the walker changes to another platform (or back to the terrain) by a riser of 5-35 cm, the eye takes a STEP: the change plays over 0.22-0.30 s
// (longer for the higher riser) on a smoothstep, with a small natural bob (1.5-2.5 cm: an up-step lifts a little above the new level and settles, a down-step drops a little
// below it and cushions), and the forward speed slows down by a quarter at the middle of the step. Two risers in a row (the two steps of a porch) are two steps, they add up.
// Smaller risers (a threshold, the kerb of the paving) are a plain short ease (0.12 s); a drop of 35 cm to 1.2 m is a HOP: a free fall and a landing dip of 4-7 cm; a rise of more
// than 45 cm (less what a jump has lifted) or a drop of more than 1.2 m blocks like a wall. In the air (a jump) a change of level is a plain ease with no bob and no slow-down:
// the jump lands on the new level. Reduced motion: the eased change only, no bob and no dip.
//
// The roof: planes fitted from the roof slabs (roofBuild), roofAt(x, y), the things that block on it (roofBlockers); gOff() follows the plane while W.roof is set (walk.js owns the state).
//
// The eye: eye = floor + eye height + W.zOff (jump) + gOff() (this module's static surface, see below) + W.sz (the step in progress, 0 when still). One writer of the camera:
// walk.js places it; this module only keeps W.sz, and only on foot on the ground floor (flying, swimming, the stair (the scripted climb and a flight walked by hand), the glide in and the upper floor reset it to 0).
// app.walk.stepStats() -> { count, hops, last, log }, event 'step' { kind: 'step' | 'hop', dz, dur, over }. No DOM here.
import * as THREE from 'three';
import { app } from './app.js';

const MIN_RISER = 0.05, STEP_MAX = 0.35, UP_MAX = 0.45, DROP_MAX = 1.2;   // m: below MIN_RISER a plain ease, above STEP_MAX down a hop, beyond UP_MAX / DROP_MAX a wall
const EASE_S = 0.12, AIR_S = 0.2, G = 9.81, RISE = 0.75;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = k => { k = clamp(k, 0, 1); return k * k * (3 - 2 * k); };
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

export function createStepWalk(c) {
  const { W, R } = c;
  let list = null, listRev = -1, cur = null, pulses = [];
  const stats = { count: 0, hops: 0, last: null, log: [] };

  // ---- the surfaces, as boxes with an optional polygon
  function surfaces() {
    const reg = app.walkSurfaces; if (!reg) return [];
    if (list && listRev === reg.rev) return list;
    listRev = reg.rev;
    list = reg.list.map(s => {
      const pts = s.polygon || null; let x0, y0, x1, y1;
      if (pts) { x0 = Math.min(...pts.map(p => p[0])); x1 = Math.max(...pts.map(p => p[0])); y0 = Math.min(...pts.map(p => p[1])); y1 = Math.max(...pts.map(p => p[1])); } else [x0, y0, x1, y1] = s.box;
      return { id: s.id, x0, y0, x1, y1, pts, z: s.z, carve: !!s.carve, solid: !!s.solid };
    });
    return list;
  }
  function inside(s, x, y) {
    if (x < s.x0 || x > s.x1 || y < s.y0 || y > s.y1) return false;
    if (!s.pts) return true;
    let r = false; const P = s.pts;
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > y) !== (P[j][1] > y) && x < (P[j][0] - P[i][0]) * (y - P[i][1]) / (P[j][1] - P[i][1]) + P[i][0]) r = !r;
    return r;
  }
  const terrain = (x, y) => (app.land && app.land.h ? app.groundZ(x, y) : c.floorZ(0));
  // the surface under (x, y): { id, z }
  function support(x, y) {
    const L = surfaces(); let best = null;
    for (const s of L) if (s.carve && inside(s, x, y) && (!best || s.z > best.z)) best = { id: s.id, z: s.z };
    if (!best) best = { id: 'terrain', z: terrain(x, y) };
    for (const s of L) if (!s.carve && !s.solid && s.z > best.z && inside(s, x, y)) best = { id: s.id, z: s.z };
    return best;
  }
  const surfaceZ = (x = W.x, y = W.y) => support(x, y).z;
  const zOf = (id, x, y) => { if (id === 'terrain') return terrain(x, y); const s = surfaces().find(q => q.id === id); return s ? s.z : terrain(x, y); };
  // what walk.js adds to the floor of the ground floor for the eye: the surface under the walker above the floor (0 in the house; the terrain follow outdoors)
  const gOff = (x = W.x, y = W.y) => {
    if (W.roof) { const r = roofAt(x, y); return (r ? r.z : (W.rz ?? c.floorZ(W.storey))) - c.floorZ(W.storey); }   // on the roof: the plane under the feet (past the eave: the last height, until walk.js lets go)
    return W.storey === 0 ? surfaceZ(x, y) - c.floorZ(0) : 0;
  };

  // ---- the roof: the planes of the roof slabs, fitted once from their geometry (roofBuild), each with its outline in plan (the convex hull of its vertices).
  // roofAt(x, y) is a few point-in-polygon tests, and walk.js asks it only while the walker is on the roof or a flight comes down: no ray is cast. The things that
  // stand on the roof (the chimney, the weathervane, a mast, a dish) are boxes found once from the objects of the page (roofBlockers): a thing that rises
  // ROOF_STAND (0.25 m) over the plane blocks, the solar modules, the flashing and the roof window frame are lower and are walked over.
  let planes = null, rcache = null, blockers = null, blockKey = '';
  const ROOF_STAND = 0.25, ROOF_MARGIN = 0.02;
  function hull(pts) {   // Andrew's monotone chain, counter-clockwise
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    lo.pop(); up.pop(); return lo.concat(up);
  }
  // meshes: the roof slabs. The faces that look up (normal z over 0.7: the roof's own, not the underside, the edge or the reveal of a hole) are grouped by plane.
  function roofBuild(meshes) {
    const groups = new Map(), a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), n = new THREE.Vector3();
    meshes.forEach((m, mi) => {
      const g = m.geometry, P = g && g.attributes.position; if (!P) return;
      m.updateWorldMatrix(true, false);
      const idx = g.index, cnt = idx ? idx.count : P.count;
      for (let i = 0; i + 2 < cnt; i += 3) {
        const ia = idx ? idx.getX(i) : i, ib = idx ? idx.getX(i + 1) : i + 1, id = idx ? idx.getX(i + 2) : i + 2;
        a.fromBufferAttribute(P, ia).applyMatrix4(m.matrixWorld); b.fromBufferAttribute(P, ib).applyMatrix4(m.matrixWorld); d.fromBufferAttribute(P, id).applyMatrix4(m.matrixWorld);
        n.crossVectors(b.clone().sub(a), d.clone().sub(a)); const area = n.length() / 2; if (area < 1e-9) continue;
        n.divideScalar(2 * area); if (n.z < 0.7) continue;
        const off = n.dot(a), key = mi + ':' + Math.round(n.x * 50) + ':' + Math.round(n.y * 50) + ':' + Math.round(off / 0.03);
        let q = groups.get(key); if (!q) groups.set(key, q = { mesh: m, area: 0, n: new THREE.Vector3(), p: new THREE.Vector3(), pts: [] });
        q.area += area; q.n.addScaledVector(n, area); q.p.add(a.clone().add(b).add(d).multiplyScalar(area / 3)); q.pts.push([a.x, a.y], [b.x, b.y], [d.x, d.y]);
      }
    });
    planes = [];
    for (const q of groups.values()) {
      if (q.area < 1) continue;
      const nn = q.n.clone().normalize(), p = q.p.clone().divideScalar(q.area), h = hull(q.pts);
      if (h.length < 3) continue;
      const xs = h.map(v => v[0]), ys = h.map(v => v[1]);
      planes.push({ id: 'roof-' + (planes.length + 1), name: q.mesh.name || null, nx: nn.x, ny: nn.y, nz: nn.z, px: p.x, py: p.y, pz: p.z, hull: h, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), area: q.area });
    }
    rcache = null; blockers = null; blockKey = '';
    return planes.length;
  }
  const planeZ = (p, x, y) => p.pz - (p.nx * (x - p.px) + p.ny * (y - p.py)) / p.nz;
  const inHull = (p, x, y) => {
    if (x < p.x0 - ROOF_MARGIN || x > p.x1 + ROOF_MARGIN || y < p.y0 - ROOF_MARGIN || y > p.y1 + ROOF_MARGIN) return false;
    const H = p.hull;
    for (let i = 0; i < H.length; i++) {
      const A = H[i], B = H[(i + 1) % H.length], ex = B[0] - A[0], ey = B[1] - A[1];
      if (ex * (y - A[1]) - ey * (x - A[0]) < -ROOF_MARGIN * Math.hypot(ex, ey)) return false;
    }
    return true;
  };
  // the roof under (x, y): { z, id } of the highest plane whose outline holds the point, else null
  function roofAt(x, y) {
    if (!planes || !planes.length) return null;
    if (rcache && rcache.x === x && rcache.y === y) return rcache.r;
    let r = null;
    for (const p of planes) if (inHull(p, x, y)) { const z = planeZ(p, x, y); if (!r || z > r.z) r = { z, id: p.id }; }
    rcache = { x, y, r }; return r;
  }
  function roofBlockers() {
    const svc = app.svc, nodes = svc && svc.nodes ? svc.nodes : [], vane = app.weathervane && app.weathervane.group;
    const key = nodes.length + ':' + (vane ? 1 : 0) + ':' + (planes ? planes.length : 0);
    if (blockers && blockKey === key) return blockers;
    const out = [], box = new THREE.Box3();
    const consider = (o, id) => {
      o.updateWorldMatrix(true, true); box.setFromObject(o); if (box.isEmpty()) return;
      if (box.max.x - box.min.x > 3 || box.max.y - box.min.y > 3) return;
      const r = roofAt((box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2);
      if (!r) return;
      const pl = planes.find(p => p.id === r.id), hi = Math.max(planeZ(pl, box.min.x, box.min.y), planeZ(pl, box.max.x, box.min.y), planeZ(pl, box.min.x, box.max.y), planeZ(pl, box.max.x, box.max.y));   // the roof under the highest corner of the box: a module that lies on the slope is under it
      if (box.max.z - hi < ROOF_STAND || box.min.z > r.z + 0.6) return;
      out.push({ id, x0: box.min.x, x1: box.max.x, y0: box.min.y, y1: box.max.y, top: box.max.z });
    };
    if (planes && planes.length) {
      for (const nd of nodes) { const th = svc.thingFor && svc.thingFor(nd.id); if (th && th.obj) consider(th.obj, nd.id); }
      if (vane) consider(vane, 'weathervane');
    }
    blockers = out; blockKey = key; return out;
  }
  const hitsBlocker = (x, y) => { for (const o of roofBlockers()) { const dx = x - clamp(x, o.x0, o.x1), dy = y - clamp(y, o.y0, o.y1); if (dx * dx + dy * dy < R * R) return o; } return null; };
  // a step to (x, y) on the roof is refused when it goes into a blocker (a walker already inside one, landed there, may walk out)
  const roofBlocked = (x, y) => !!hitsBlocker(x, y) && !hitsBlocker(W.x, W.y);
  // where the walker stands, for info().on: 'floor' (a floor of the house), 'ground' (the terrain), 'platform' (the porch, the deck, the paving...)
  const kind = (x = W.x, y = W.y) => { const s = support(x, y).id; return s === 'terrain' ? 'ground' : s === 'house-floor' ? 'floor' : 'platform'; };
  // the landing after a fall from the roof: a dip of the eye as in a hop, 4 to 7 cm by the speed
  function land(v) {
    if (calm() || !(v > 2.5) || !active()) return;
    const dip = Math.min(0.07, 0.04 + 0.01 * (v - 2.5));
    pulses.push({ kind: 'hop', A: 0, fall: 0, dip, dipS: 0.22, dur: 0.22, amp: dip, t: 0 }); W.sz = lag();
  }

  // the house floor: the footprint of the walls of the ground floor (the doorways are inside it)
  function house() {
    if (!app.walkSurfaces || !app.graph) return;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const n of app.graph.nodes) {
      if (n.c !== 'IfcWallStandardCase' || n.st) continue; const o = app.meshByGuid.get(n.n); if (!o) continue;
      const b = c.boxOf(o); x0 = Math.min(x0, b.min.x); y0 = Math.min(y0, b.min.y); x1 = Math.max(x1, b.max.x); y1 = Math.max(y1, b.max.y);
    }
    if (x0 < x1) app.walkSurfaces.add({ id: 'house-floor', box: [x0, y0, x1, y1], z: c.floorZ(0) });
  }

  // ---- the pulses
  const active = () => W.active && !W.flying && !W.climbing && !W.gliding && W.storey === 0 && W.fz == null && !c.swimming();   // not on a flight by hand (stair-walk.js: the eye follows the tread, W.fz)
  const airborne = () => (W.zOff || 0) > 0.002 || !!W.vz;
  const calm = () => reduced();
  function sync() { pulses = []; W.sz = 0; cur = null; }
  function emit(p) {
    stats.last = { kind: p.kind, dz: +p.A.toFixed(3), dur: +p.dur.toFixed(3), over: +(p.amp || 0).toFixed(3), at: [+W.x.toFixed(2), +W.y.toFixed(2)] };
    stats.log.push(stats.last); if (stats.log.length > 60) stats.log.shift();
    if (p.kind === 'hop') stats.hops++; else stats.count++;
    app.emit('step', stats.last);
  }
  function begin(A) {
    const ab = Math.abs(A), air = airborne();
    let p;
    if (air || ab < MIN_RISER) p = { kind: 'ease', A, dur: air ? AIR_S : EASE_S, amp: 0, t: 0 };
    else if (A < -STEP_MAX) { const fall = Math.sqrt(2 * ab / G); p = { kind: 'hop', A, fall, dip: calm() ? 0 : Math.min(0.07, 0.04 + 0.03 * ab), dipS: 0.22, dur: fall + (calm() ? 0 : 0.22), amp: 0, t: 0 }; p.amp = p.dip; }
    else { const k = clamp((ab - MIN_RISER) / 0.25, 0, 1); p = { kind: 'step', A, dur: 0.22 + 0.08 * k, amp: calm() ? 0 : 0.015 + 0.01 * k, t: 0 }; }
    pulses.push(p); if (p.kind !== 'ease') emit(p);
    W.sz = lag();   // continuous: the eye stays where it was at the moment of the change
  }
  // the lag of one pulse at its time t: the eye minus the surface (starts at -riser, ends at 0)
  function one(p) {
    const A = p.A;
    if (p.kind === 'hop') {
      if (p.t < p.fall) return -A - 0.5 * G * p.t * p.t;
      return -p.dip * Math.sin(Math.PI * clamp((p.t - p.fall) / p.dipS, 0, 1));
    }
    const u = clamp(p.t / p.dur, 0, 1), e = p.kind === 'ease' ? smooth(u) : smooth(u / RISE);   // the change itself is done at 75 % of the time...
    const v = clamp((u - 0.45) / 0.55, 0, 1);   // ...then the bob: zero at 45 %, its peak (the overshoot over the new level) just as the change is done, zero again at the end
    return -A * (1 - e) + Math.sign(A) * p.amp * Math.sin(Math.PI * v);
  }
  function lag() { let e = 0; for (const p of pulses) e += one(p); return e; }
  // the share of the forward speed: slower while a (non-quiet) step is in progress
  function speed() {
    let m = 1;
    for (const p of pulses) {
      if (p.kind === 'ease') continue;
      m = Math.min(m, p.kind === 'hop' ? (p.t < p.fall ? 0.6 : 0.5) : 1 - 0.25 * Math.sin(Math.PI * clamp(p.t / p.dur, 0, 1)));
    }
    return m;
  }
  // after every sub-step of the walker: did the supporting surface change?
  function moved() {
    if (!active()) return;
    const s = support(W.x, W.y);
    if (!cur) { cur = s; return; }
    if (s.id === cur.id) { cur = s; return; }
    const A = s.z - zOf(cur.id, W.x, W.y); cur = s;
    if (Math.abs(A) > 0.003) begin(A);
  }
  function frame(dt) {
    if (!active()) { if (W.sz || pulses.length || cur) sync(); return; }
    if (!cur) cur = support(W.x, W.y);
    for (const p of pulses) p.t += dt;
    pulses = pulses.filter(p => p.t < p.dur);
    W.sz = lag();
  }
  // a wall (solid surface) or a rise the walker cannot climb: blocks like an obstacle; a jump lifts the limit by what it has risen
  function blocked(x, y, storey) {
    if (storey) return false;
    for (const s of surfaces()) {
      if (!s.solid) continue;
      const dx = x - clamp(x, s.x0, s.x1), dy = y - clamp(y, s.y0, s.y1);
      if (dx * dx + dy * dy < R * R) return true;
    }
    if (!W.active || W.flying || c.swimming()) return false;
    const here = surfaceZ(W.x, W.y), there = surfaceZ(x, y);
    return there - here > UP_MAX + Math.max(0, W.zOff || 0) || here - there > DROP_MAX;
  }
  return { surfaceZ, support, gOff, house, roofBuild, roofAt, roofBlocked, roofPlanes: () => (planes || []).map(p => ({ id: p.id, name: p.name, n: [+p.nx.toFixed(4), +p.ny.toFixed(4), +p.nz.toFixed(4)], z0: +planeZ(p, p.px, p.py).toFixed(3), px: +p.px.toFixed(3), py: +p.py.toFixed(3), pz: +p.pz.toFixed(3), area: +p.area.toFixed(2), outline: p.hull.map(v => [+v[0].toFixed(3), +v[1].toFixed(3)]) })), roofBlockerList: () => roofBlockers().map(o => ({ ...o })), kind, land, moved, frame, speed, blocked, reset: sync, stats: () => ({ count: stats.count, hops: stats.hops, last: stats.last, log: stats.log.slice(), busy: pulses.length > 0 }) };
}
