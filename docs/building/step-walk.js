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
// The eye: eye = floor + eye height + W.zOff (jump) + gOff() (this module's static surface, see below) + W.sz (the step in progress, 0 when still). One writer of the camera:
// walk.js places it; this module only keeps W.sz, and only on foot on the ground floor (flying, swimming, the stair, the glide in and the upper floor reset it to 0).
// app.walk.stepStats() -> { count, hops, last, log }, event 'step' { kind: 'step' | 'hop', dz, dur, over }. No DOM here.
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
  const gOff = (x = W.x, y = W.y) => (W.storey === 0 ? surfaceZ(x, y) - c.floorZ(0) : 0);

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
  const active = () => W.active && !W.flying && !W.climbing && !W.gliding && W.storey === 0 && !c.swimming();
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
  return { surfaceZ, support, gOff, house, moved, frame, speed, blocked, reset: sync, stats: () => ({ count: stats.count, hops: stats.hops, last: stats.last, log: stats.log.slice(), busy: pulses.length > 0 }) };
}
