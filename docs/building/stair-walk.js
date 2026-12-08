// Stairs in first person (walk.js hands over through `createStairWalk(ctx)`). Two ways to take a flight:
//
// 1. BY HAND (the default). A flight is walkable geometry: the walker steps onto it with W A S D / the stick, the eye follows the tread under the feet (a short smoothing, EASE),
//    one riser at most per step (STEP_UP / STEP_DOWN, 0.30 m: a wall is not climbed), the stair, its rail and its column are solid at the sides, and walking round and back goes down.
//    Nothing takes the camera and nothing turns the body. The speed on a flight is SPEED (0.5) of the flat one (Shift and crouch scale it as on the flat). The storey
//    (W.storey: info(), the minimap, the rooms, the tools, the sections) changes while on the flight, when the tread under the feet passes half way between the two floors.
//    State on W (walk.js): W.fl = the flight under the feet (null off it), W.ft = the height of the tread (the target), W.fz = the smoothed height the eye stands on
//    (null when on a floor), W.fk = the tread index (null on a floor). walk.js gOff() returns W.fz - floor while W.fz is set, so eyeZ()/placeCamera() need nothing else.
// 2. AUTOMATIC (the old scripted climb, below): off by default. Setting "Stairs: climb automatically" (Settings, app.walk.setStairsAuto(true), ui.stairsAuto): E or a click
//    on the stair, and walking into its foot or head, play the scripted climb. app.walk.climb({ up }) always plays it (the tour and the checks use it).
//
// REGISTERING A FLIGHT (the basement, a new stair): `app.walk.addStair(desc)` returns the id; `app.walk.removeStair(id)`; `app.walk.stairs()` lists them.
//   desc = { id?: string,                      // default 'stair-N'; registering an id again replaces it
//            lo?, hi?,                         // the floors at the foot and at the head: a storey index (the walker's W.storey) or { z, storey }; default: the storeys
//                                              // whose floor is nearest the foot / head height, or storey null (W.storey does not change) when none is within 0.35 m
//            from: [x, y, z], to: [x, y, z],   // STRAIGHT flight: the foot of the first riser (z = the floor below) and the top edge of the last riser (z = the floor above)
//            width: 1.0, risers: 14,           //   its width in metres, its number of risers (risers - 1 treads, each of depth |to - from| / (risers - 1), rise (to.z - from.z) / risers)
//            // or: mesh: a THREE.Mesh | Group  // a flight from meshes: with mesh.userData.stair (railings.js makes it for a spiral stair) the spiral below, else the
//            //                                    up-facing faces of the meshes are the treads (a height field; the walker needs that surface under a ring of 17 cm
//            //                                    round its feet, so the sides of the mesh are solid)
//            // or: spiral: { cx, cy, rOut, delta, dir, treads, th: [angle of tread k's middle], top: [height of tread k's top], rise, floor }   // the same record as userData.stair
//            rIn?: 0.10 }                       // spiral: the radius of the column
//   A flight is solid for every walker outside it: the keep-out zone (the straight flight's rectangle plus 0.25 m at the sides; the spiral's circle of rOut + 0.25 m) can be
//   entered only on a tread or on the floor at the foot / the head (the spiral has a 90 degree apron of floor at each end; the straight flight is entered from its two ends).
//   app.walk.blocked(x, y, storey) says true inside the keep-out zone for the storeys lo..hi. The flight needs no obstacle of its own.
//   Example, a straight flight down from the ground floor (z 0.001) to a cellar floor at z -2.6 with 14 risers, 1 m wide, starting at (4, 2) and running in +x:
//     app.walk.addStair({ id: 'cellar', from: [4, 2, -2.6], to: [8.5, 2, 0.001], width: 1, risers: 14 })    // foot at -2.6, head at the ground floor
//
// THE AUTOMATIC CLIMB, in detail (walk.js hands over through `createStairWalk(ctx)`; the stair's geometry comes from
// railings.js: `mesh.userData.stair` = the centre, the tread angles and heights read from the IFC stair).
//
// The path. The walker follows the walking line of the flight, 0.30 m in from the handrail (radius = the treads' outer radius - 0.30 = 0.55 m on this stair), a step at a time:
// step k goes from the middle of tread k-1 to the middle of tread k (step 1 from the floor, 15 treads, rise 0.177 m, 15.4 degrees). The pace is 0.55 m/s along the
// slope (`PACE`, the length of one step = the arc at that radius and the rise), so one step takes about 0.4 s; the entry (from wherever the walker stands to the
// foot, or from the gallery to the head) and the exit (off the stair to a free spot of the other floor, along the tangent where it is free) are walked at 1.1 m/s and
// eased at both ends: nothing snaps. The total time is the length of the path over those paces, not a constant (`plan().duration`).
// The eye. Each step the eye rises by the tread's height with a smooth ease and a small bob (2.2 cm up on the way up, down on the way down) and a 2 cm surge forward;
// the body turns with the stair (yaw = the tangent of the flight) and looks 0.10 rad up the flight (0.12 down it). With "reduce motion" there is no bob and no surge and the
// eye follows the slope in a straight line.
// Look input. The view does not take the mouse during the climb (walk.js ignores it, mouse-look.js is not fed): the walker's one writer of the camera is this
// ticker, the body is turned by the stair, and a look offset added to it would have to be undone at the head and the foot. Decision: unchanged.
// Cancel. S (or the down arrow) during the climb turns the walk round at once (the speed eases through zero in 0.25 s): the same path backwards, ending where the climb
// began, standing. W goes on again. Going down is the same path from the head: the entry leg to the stair's head, the steps in reverse, an exit to the ground floor.
// Trigger (only with "Stairs: climb automatically"). E / click on the stair near it (walk.js), and walking into the foot or the head: the key W held, in contact with the stair's circle, facing the centre
// (`bump`). Headroom: crouch is dropped at the start and the exit spot is chosen where the standing body fits.

import * as THREE from 'three';

const PACE = 0.55, FLAT = 1.1, LINE_IN = 0.30, EASE_V = 4.0;
// by hand: the walker's radius on a flight, the walker's radius elsewhere, one riser up or down, the keep-out margin, the floor at the ends of a spiral (radians), the eye's smoothing (1/s), the share of the flat speed
const RS = 0.17, R_BODY = 0.25, STEP_UP = 0.30, STEP_DOWN = 0.30, KEEP_PAD = 0.25, APRON = Math.PI / 2, EASE = 16, SPEED = 0.5;
const BOB = 0.022, SURGE = 0.02, PITCH_UP = 0.10, PITCH_DOWN = -0.12;
const sm = x => x * x * (3 - 2 * x);
const dA = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));
const reducedMotion = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

export function createStairWalk(ctx) {
  const { app, W } = ctx;
  let live = null;        // the climb in progress: { trip, s, v, want, elapsed, pulses, ... }
  let lastEnd = 0;        // performance.now() at the end of the last climb: no new one at once (a held W would start it again)

  // the free spot where the walker steps off, and the way there
  function findExit(spec, rw, up) {
    const sgn = spec.dir * (up ? 1 : -1), n = spec.treads, a = up ? spec.th[n - 1] : spec.th[0] - spec.delta;
    const T = [-sgn * Math.sin(a), sgn * Math.cos(a)], O = [Math.cos(a), Math.sin(a)], to = up ? 1 : 0;
    const P = [spec.cx + O[0] * rw, spec.cy + O[1] * rw], rBlock = spec.rOut + 0.27;
    const cands = [];
    for (const d of [0.9, 1.1, 1.3, 1.6, 2.0]) for (const lat of [0, 0.25, -0.25, 0.5, -0.5, 0.8, -0.8, 1.1, -1.1, 1.5, -1.5]) cands.push({ d, lat, cost: d + Math.abs(lat) * 1.5 });
    cands.sort((p, q) => p.cost - q.cost);
    const free = (x, y) => Math.hypot(x - spec.cx, y - spec.cy) < rBlock || !ctx.blocked(x, y, to, 1.7);
    for (const c of cands) {
      const X = [P[0] + T[0] * c.d + O[0] * c.lat, P[1] + T[1] * c.d + O[1] * c.lat];
      if (Math.hypot(X[0] - spec.cx, X[1] - spec.cy) < rBlock + 0.05 || ctx.blocked(X[0], X[1], to, 1.7)) continue;
      let ok = true; for (let t = 0.3; t < 1; t += 0.1) if (!free(P[0] + (X[0] - P[0]) * t, P[1] + (X[1] - P[1]) * t)) { ok = false; break; }
      if (ok) return { x: X[0], y: X[1], P, T };
    }
    for (const da of [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2, 2.6, -2.6, Math.PI]) for (const rr of [rBlock + 0.1, rBlock + 0.3, rBlock + 0.6]) {   // the old search: a free spot round the stair
      const x = spec.cx + Math.cos(a + da) * rr, y = spec.cy + Math.sin(a + da) * rr;
      if (!ctx.blocked(x, y, to, 1.7)) return { x, y, P, T };
    }
    return null;
  }

  // the trip from the walker's pose: pose(s) for s in [0, T] seconds at nominal speed
  function plan(up = W.storey === 0, stair = ctx.stair()) {
    const spec = stair && stair.obj && stair.obj.userData && stair.obj.userData.stair; if (!spec) return null;
    const n = spec.treads, d = Math.abs(spec.delta), sg = spec.dir, rw = Math.max(0.3, spec.rOut - LINE_IN);
    const lo = ctx.floorZ(0), hi = ctx.floorZ(1), EYE = ctx.EYE, red = reducedMotion();
    const A = [spec.th[0] - spec.delta, ...spec.th], Z = [lo, ...spec.top];
    const Ls = Math.hypot(rw * d, (Z[n] - Z[0]) / n), Tstep = Ls / PACE, Tc = n * Tstep;
    const ex = findExit(spec, rw, up); if (!ex) return null;
    const from = { x: W.x, y: W.y, z: ctx.eyeZ(), yaw: W.yaw, pitch: W.pitch };
    const cpitch = up ? PITCH_UP : PITCH_DOWN, flip0 = (sg > 0 ? 0 : Math.PI) + (up ? 0 : Math.PI), raw0 = A[up ? 0 : n] + flip0;
    const flip = flip0 + (from.yaw + dA(from.yaw, raw0) - raw0);   // the turns of the body are continuous with the yaw the walker has (no jump of 2 pi at the foot)
    const core = sigma => {   // sigma: steps from the floor (0) to the head (n)
      sigma = Math.max(0, Math.min(n, sigma));
      const k = Math.min(n - 1, Math.floor(sigma)), u = sigma - k, a = A[k] + (A[k + 1] - A[k]) * u;
      const e = red ? u : sm(u), bob = red ? 0 : (up ? 1 : -1) * BOB * Math.sin(Math.PI * u), surge = red ? 0 : SURGE * Math.sin(Math.PI * u);
      const tx = -sg * (up ? 1 : -1) * Math.sin(a), ty = sg * (up ? 1 : -1) * Math.cos(a);
      return { x: spec.cx + Math.cos(a) * rw + tx * surge, y: spec.cy + Math.sin(a) * rw + ty * surge, z: Z[k] + (Z[k + 1] - Z[k]) * e + EYE + bob, base: Z[k] + (Z[k + 1] - Z[k]) * u, yaw: a + flip, pitch: cpitch, a, k, u, sigma };
    };
    const c0 = core(up ? 0 : n), c1 = core(up ? n : 0), toFloor = up ? hi : lo;
    const dist = (p, q) => Math.hypot(q.x - p.x, q.y - p.y), yawX = Math.atan2(-(ex.x - ex.P[0]), ex.y - ex.P[1]);
    const endYaw = c1.yaw + dA(c1.yaw, yawX) * 0.6, endPitch = 0;
    const Te = Math.max(0.5, Math.min(2.2, Math.hypot(dist(from, c0), from.z - c0.z) / FLAT + Math.abs(dA(from.yaw, c0.yaw)) / 3));
    const Tx = Math.max(0.5, Math.min(1.8, Math.hypot(dist(c1, ex), toFloor + EYE - c1.z) / FLAT));
    const Tt = Te + Tc + Tx, len = Math.hypot(dist(from, c0), from.z - c0.z) + n * Ls + Math.hypot(dist(c1, ex), toFloor + EYE - c1.z);
    const pose = s => {
      s = Math.max(0, Math.min(Tt, s));
      if (s < Te) { const e = sm(s / Te); return { x: from.x + (c0.x - from.x) * e, y: from.y + (c0.y - from.y) * e, z: from.z + (c0.z - from.z) * e, yaw: from.yaw + dA(from.yaw, c0.yaw) * e, pitch: from.pitch + (c0.pitch - from.pitch) * e, phase: 'entry', sigma: up ? 0 : n }; }
      if (s <= Te + Tc) { const q = (s - Te) / Tstep, c = core(up ? q : n - q); c.phase = 'stair'; return c; }
      const e = sm((s - Te - Tc) / Tx);
      return { x: c1.x + (ex.x - c1.x) * e, y: c1.y + (ex.y - c1.y) * e, z: c1.z + (toFloor + EYE - c1.z) * e, yaw: c1.yaw + dA(c1.yaw, endYaw) * e, pitch: c1.pitch + (endPitch - c1.pitch) * e, phase: 'exit', sigma: up ? n : 0 };
    };
    const line = Array.from({ length: n * 6 + 1 }, (_, i) => { const c = core(i / 6); return [+(spec.cx + Math.cos(c.a) * rw).toFixed(3), +(spec.cy + Math.sin(c.a) * rw).toFixed(3), +(c.base + EYE).toFixed(3)]; });
    return { up, treads: n, rise: +spec.rise.toFixed(4), stepSeconds: +Tstep.toFixed(3), stepLength: +Ls.toFixed(3), stepAngleDeg: +(d * 180 / Math.PI).toFixed(2), radius: +rw.toFixed(3), pace: PACE, flatPace: FLAT,
      coreLength: +(n * Ls).toFixed(3), coreSeconds: +Tc.toFixed(3), entrySeconds: +Te.toFixed(3), exitSeconds: +Tx.toFixed(3), duration: +Tt.toFixed(3), length: +len.toFixed(3), exit: { x: +ex.x.toFixed(3), y: +ex.y.toFixed(3) },
      centre: [spec.cx, spec.cy], line, reduced: red, from, to: up ? 1 : 0, pose, T: Tt, Te, Tc, Tstep, endYaw, ex };
  }
  const publicPlan = p => p && Object.fromEntries(Object.entries(p).filter(([k]) => !['pose', 'ex', 'from'].includes(k)));

  function start(stair, up = W.storey === 0) {
    if (live || W.climbing || W.gliding) return false;
    const p = plan(up, stair); if (!p) return false;   // (the plan starts from the eye as it is, crouched or not)
    release();   // the walker was on a flight by hand: the scripted climb takes the eye from where it is
    const cr0 = W.cr || 0; W.cr = 0;   // the stair owns the camera: crouch is dropped, the eye ends standing (a cancel gives the crouch back)
    const seq = ctx.nextSeq(), alive = () => seq === ctx.seq() && W.active;
    const L = live = { plan: p, up, s: 0, v: 0, want: 1, elapsed: 0, pulses: 0, last: p.up ? 0 : p.treads, done: false, cancelled: false, pose: null, reversed: 0 };
    W.climbing = true;
    app.addTicker(dt => {
      if (!alive()) { if (live === L) { live = null; lastEnd = performance.now(); } return false; }   // first person was left (or entered again): the climb ends where it is
      dt = Math.min(dt, 0.1);
      const k = ctx.keys;
      const back = k.has('s') || k.has('arrowdown'), fwd = k.has('w') || k.has('arrowup');
      const w0 = L.want; if (back && !fwd) L.want = -1; else if (fwd && !back) L.want = 1; else if (back && fwd) L.want = w0;
      if (L.want !== w0 && L.want < 0) L.reversed++;
      L.v += Math.sign(L.want - L.v) * Math.min(Math.abs(L.want - L.v), EASE_V * dt);   // 0 -> 1 in 0.25 s, through 0 when reversed
      L.s += L.v * dt; L.elapsed += dt;
      const end = L.s >= p.T, home = L.s <= 0;
      const q = p.pose(L.s); L.pose = q;
      ctx.pose(q);
      if (!p.reduced && q.sigma != null) { const f = Math.floor(q.sigma + 1e-9); if (f !== L.last) { L.pulses += Math.abs(f - L.last); L.last = f; } }
      if (!end && !home) { app.requestRender(); return; }
      L.done = true; L.cancelled = home;
      if (end) ctx.done({ x: p.ex.x, y: p.ex.y, yaw: p.endYaw, pitch: 0, storey: p.to });
      else ctx.done({ x: p.from.x, y: p.from.y, yaw: p.from.yaw, pitch: p.from.pitch, storey: up ? 0 : 1, cr: cr0 });
      L.endedAt = performance.now(); lastEnd = L.endedAt; L.ended = true; live = null; last = L;
      return false;
    }, { scope: '3d' });
    return true;
  }
  let last = null;

  // walking into the stair: W held, in contact with the stair's circle, facing the centre, on the side of the foot (floor) or the head (gallery)
  function bump(stair, forward) {
    if (!stair || live || forward <= 0.3 || performance.now() - lastEnd < 900) return false;
    const spec = stair.obj && stair.obj.userData && stair.obj.userData.stair; if (!spec) return false;
    const dx = spec.cx - W.x, dy = spec.cy - W.y, r = Math.hypot(dx, dy);
    if (r > spec.rOut + 0.25 + 0.14 || r < 0.1) return false;
    const fx = -Math.sin(W.yaw), fy = Math.cos(W.yaw);
    if ((fx * dx + fy * dy) / r < Math.cos(0.9)) return false;   // heading within about 50 degrees of the centre
    const up = W.storey === 0, at = Math.atan2(-dy, -dx);   // where the walker stands, seen from the centre
    const a = up ? spec.th[0] - spec.delta : spec.th[spec.treads - 1] + spec.dir * 1.1;   // the foot's side, or the head's (the way off the last tread)
    if (Math.abs(dA(a, at)) > (up ? 1.1 : 1.3)) return false;
    return start(stair, up);
  }
  const state = () => {
    const L = live || last; if (!L) return { active: false };
    const q = L.pose || {};
    return { active: !!live, trip: L.up ? 'up' : 'down', s: +L.s.toFixed(3), T: L.plan.T, v: +L.v.toFixed(3), want: L.want, elapsed: +L.elapsed.toFixed(3), pulses: L.pulses, phase: q.phase || null, sigma: q.sigma ?? null, z: q.z ?? null, x: q.x ?? null, y: q.y ?? null,
      yaw: q.yaw ?? null, pitch: q.pitch ?? null, reduced: L.plan.reduced, done: !!L.done, cancelled: !!L.cancelled, reversed: L.reversed, from: { x: +L.plan.from.x.toFixed(3), y: +L.plan.from.y.toFixed(3) } };
  };

  // ---------- by hand: the flights ----------
  // a flight, built from its description: { id, kind, lo: { z, storey }, hi, treads, rise, keep(x, y), margin(x, y), cands(x, y), clamp(x, y), legacy, info() }
  //   keep: inside the keep-out zone; margin: how far inside (> 0); cands: the surfaces the walker can stand on there, [{ z, storey?, kind: 'tread' | 'foot' | 'head', k? }];
  //   clamp: the nearest legal centre at the same place along the flight (slides the walker along the side); the floors are the walker's own outside
  const flights = new Map(), pending = new Map();
  let seq = 0;
  const nStoreys = () => (ctx.storeys ? ctx.storeys() : 2);
  const level = (v, z) => {   // a floor of the flight: a storey index, { z, storey }, or the storey nearest z (null when none within 0.35 m)
    if (typeof v === 'number') return { storey: v, z: ctx.floorZ(v) };
    if (v && typeof v === 'object') return { storey: v.storey ?? null, z: v.z ?? (v.storey != null ? ctx.floorZ(v.storey) : z) };
    let best = null; for (let i = 0; i < nStoreys(); i++) { const d = Math.abs(ctx.floorZ(i) - z); if (d < 0.35 && (!best || d < best.d)) best = { storey: i, z: ctx.floorZ(i), d }; }
    return best ? { storey: best.storey, z: best.z } : { storey: null, z };
  };
  const wrapPi = a => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

  function spiralFlight(id, desc, sp) {
    const n = sp.treads, d = Math.abs(sp.delta), dir = sp.dir || Math.sign(sp.delta) || 1, cx = sp.cx, cy = sp.cy, th0 = sp.th[0], top = sp.top;
    const lo = level(desc.lo, sp.floor), hi = level(desc.hi, top[n - 1] + sp.rise), rIn = desc.rIn ?? 0.10;
    const rMin = rIn + RS + 0.02, rMax = sp.rOut - 0.045 - RS, rKeep = sp.rOut + KEEP_PAD, mid = (n - 1) / 2 * d, apron = APRON / d;
    const tOf = (x, y) => (wrapPi(dir * (Math.atan2(y - cy, x - cx) - th0) - mid) + mid) / d;   // the place along the flight in treads: 0 = the middle of the first tread
    return {
      id, kind: 'spiral', lo, hi, treads: n, rise: sp.rise, legacy: !!desc.legacy, rOut: sp.rOut, centre: [cx, cy],
      keep: (x, y) => Math.hypot(x - cx, y - cy) < rKeep,
      margin: (x, y) => rKeep - Math.hypot(x - cx, y - cy),
      cands(x, y) {
        const r = Math.hypot(x - cx, y - cy), t = tOf(x, y), out = [];
        if (r > rKeep || r < rMin) return out;
        const k = Math.floor(t + 0.5);
        if (r <= rMax && k >= 0 && k < n) out.push({ z: top[k], kind: 'tread', k, storey: top[k] >= (lo.z + hi.z) / 2 ? hi.storey : lo.storey });
        if (t < -0.5 && t >= -0.5 - apron) out.push({ z: lo.z, kind: 'foot', storey: lo.storey });
        if (t >= n - 0.5 && t <= n - 0.5 + apron) out.push({ z: hi.z, kind: 'head', storey: hi.storey });
        return out;
      },
      clamp(x, y) {
        const r = Math.hypot(x - cx, y - cy), t = tOf(x, y); if (r < 1e-6 || t < -0.5 || t >= n - 0.5 || r > rKeep) return null;
        const rr = Math.min(rMax, Math.max(rMin, r)); return rr === r ? null : [cx + (x - cx) / r * rr, cy + (y - cy) / r * rr];
      },
      info: () => ({ id, kind: 'spiral', treads: n, rise: +sp.rise.toFixed(4), centre: [+cx.toFixed(3), +cy.toFixed(3)], radius: +sp.rOut.toFixed(3), lo, hi, legacy: !!desc.legacy }),
    };
  }

  function straightFlight(id, desc) {
    const [x0, y0, z0] = desc.from, [x1, y1, z1] = desc.to, L = Math.hypot(x1 - x0, y1 - y0), n = Math.max(2, Math.round(desc.risers || 2));
    const ux = (x1 - x0) / L, uy = (y1 - y0) / L, hw = (desc.width ?? 1) / 2, depth = L / (n - 1), rise = (z1 - z0) / n;
    const lo = level(desc.lo, z0), hi = level(desc.hi, z1), edge = hw - RS;
    const st = (x, y) => [(x - x0) * ux + (y - y0) * uy, -(x - x0) * uy + (y - y0) * ux];   // along, across
    const inside = (s, t) => s >= 0 && s < L && Math.abs(t) <= hw + KEEP_PAD;
    return {
      id, kind: 'straight', lo, hi, treads: n - 1, rise, legacy: !!desc.legacy,
      keep: (x, y) => { const [s, t] = st(x, y); return inside(s, t); },
      margin: (x, y) => { const [s, t] = st(x, y); return Math.min(s, L - s, hw + KEEP_PAD - Math.abs(t)); },
      cands(x, y) {
        const [s, t] = st(x, y); if (!inside(s, t) || Math.abs(t) > edge) return [];
        const k = Math.min(n - 2, Math.floor(s / depth)), z = z0 + rise * (k + 1);
        return [{ z, kind: 'tread', k, storey: z >= (z0 + z1) / 2 ? hi.storey : lo.storey }];
      },
      clamp(x, y) { const [s, t] = st(x, y); if (!inside(s, t) || Math.abs(t) <= edge) return null; const tt = Math.sign(t) * edge; return [x0 + ux * s - uy * tt, y0 + uy * s + ux * tt]; },
      info: () => ({ id, kind: 'straight', from: [x0, y0, z0], to: [x1, y1, z1], width: hw * 2, risers: n, treads: n - 1, rise: +rise.toFixed(4), lo, hi }),
    };
  }

  // a flight from meshes (no userData.stair): the faces that look up are the treads
  function fieldFlight(id, desc) {
    const tris = [], a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), nrm = new THREE.Vector3(), CELL = 0.25, grid = new Map();
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, zLo = 1e9, zHi = -1e9;
    desc.mesh.updateWorldMatrix(true, true);
    desc.mesh.traverse(m => {
      const P = m.isMesh && m.geometry && m.geometry.attributes.position; if (!P) return;
      const I = m.geometry.index, cnt = I ? I.count : P.count;
      for (let i = 0; i + 2 < cnt; i += 3) {
        a.fromBufferAttribute(P, I ? I.getX(i) : i).applyMatrix4(m.matrixWorld); b.fromBufferAttribute(P, I ? I.getX(i + 1) : i + 1).applyMatrix4(m.matrixWorld); c.fromBufferAttribute(P, I ? I.getX(i + 2) : i + 2).applyMatrix4(m.matrixWorld);
        nrm.crossVectors(b.clone().sub(a), c.clone().sub(a)); const A2 = nrm.length(); if (A2 < 1e-9 || nrm.z / A2 < 0.9) continue;
        const T = [a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z], id0 = tris.length; tris.push(T);
        const tx0 = Math.min(a.x, b.x, c.x), tx1 = Math.max(a.x, b.x, c.x), ty0 = Math.min(a.y, b.y, c.y), ty1 = Math.max(a.y, b.y, c.y);
        x0 = Math.min(x0, tx0); x1 = Math.max(x1, tx1); y0 = Math.min(y0, ty0); y1 = Math.max(y1, ty1); zLo = Math.min(zLo, a.z, b.z, c.z); zHi = Math.max(zHi, a.z, b.z, c.z);
        for (let ix = Math.floor(tx0 / CELL); ix <= Math.floor(tx1 / CELL); ix++) for (let iy = Math.floor(ty0 / CELL); iy <= Math.floor(ty1 / CELL); iy++) { const key = ix + ',' + iy; (grid.get(key) || grid.set(key, []).get(key)).push(id0); }
      }
    });
    if (!tris.length) return null;
    const zAt = (x, y) => {   // the heights of the up-facing faces over (x, y)
      const out = []; for (const i of grid.get(Math.floor(x / CELL) + ',' + Math.floor(y / CELL)) || []) {
        const T = tris[i], d = (T[4] - T[7]) * (T[0] - T[6]) + (T[6] - T[3]) * (T[1] - T[7]); if (Math.abs(d) < 1e-12) continue;
        const l1 = ((T[4] - T[7]) * (x - T[6]) + (T[6] - T[3]) * (y - T[7])) / d, l2 = ((T[7] - T[1]) * (x - T[6]) + (T[0] - T[6]) * (y - T[7])) / d, l3 = 1 - l1 - l2;
        if (l1 >= -1e-6 && l2 >= -1e-6 && l3 >= -1e-6) { const z = l1 * T[2] + l2 * T[5] + l3 * T[8]; if (!out.some(q => Math.abs(q - z) < 0.01)) out.push(z); }
      } return out;
    };
    const lo = level(desc.lo, zLo), hi = level(desc.hi, zHi), pad = KEEP_PAD;
    const ring = [[RS, 0], [-RS, 0], [0, RS], [0, -RS]];
    return {
      id, kind: 'mesh', lo, hi, treads: null, rise: null, legacy: !!desc.legacy,
      keep: (x, y) => x > x0 - pad && x < x1 + pad && y > y0 - pad && y < y1 + pad,
      margin: (x, y) => Math.min(x - x0, x1 - x, y - y0, y1 - y) + pad,
      cands(x, y) {
        const out = []; for (const z of zAt(x, y)) {
          if (!ring.every(([dx, dy]) => zAt(x + dx, y + dy).some(q => Math.abs(q - z) < 0.14))) continue;   // the whole ring under the feet is on the flight: the sides are solid
          out.push({ z, kind: 'tread', storey: z >= (lo.z + hi.z) / 2 ? hi.storey : lo.storey });
        } return out;
      },
      clamp: () => null,
      info: () => ({ id, kind: 'mesh', faces: tris.length, bounds: [+x0.toFixed(3), +y0.toFixed(3), +x1.toFixed(3), +y1.toFixed(3)], lo, hi }),
    };
  }

  function build(id, desc) {
    const sp = desc.spiral || (desc.mesh && desc.mesh.userData && desc.mesh.userData.stair);
    if (sp) return spiralFlight(id, desc, sp);
    if (desc.spiralOnly) return null;   // the stair's mesh has no spiral record yet (railings.js has not run): wait
    if (desc.from && desc.to) return straightFlight(id, desc);
    if (desc.mesh) return fieldFlight(id, desc);
    return null;
  }
  function addStair(desc = {}) {
    const id = String(desc.id || 'stair-' + (++seq));
    if (!(desc.from && desc.to) && !desc.mesh && !desc.spiral) throw new Error('addStair: give from/to/width/risers, a mesh or a spiral record');
    flights.delete(id); pending.set(id, desc); return id;   // built at first use: the storeys and the meshes may not be there yet
  }
  function removeStair(id) { const had = flights.delete(id) | pending.delete(id); return !!had; }
  function all() {   // the built flights (a spiral mesh whose userData.stair is not there yet waits)
    for (const [id, desc] of [...pending]) { let f = null; try { f = build(id, desc); } catch (e) { console.warn('[building] stair', id, e.message); pending.delete(id); continue; } if (f) { flights.set(id, f); pending.delete(id); } }
    return [...flights.values()];
  }
  const stairs = () => all().map(f => f.info());
  // the keep-out zone as a plain obstacle for the callers that ask app.walk.blocked() (the main stair has its circle in walk.js already)
  const blocks = (x, y, storey) => { for (const f of all()) if (!f.legacy && f.keep(x, y) && (f.lo.storey == null || storey >= f.lo.storey) && (f.hi.storey == null || storey <= f.hi.storey)) return true; return false; };
  const count = () => all().length;

  const nearestStorey = z => { let best = null; for (let i = 0; i < nStoreys(); i++) { const d = Math.abs(ctx.floorZ(i) - z); if (d <= STEP_UP && (!best || d < best.d)) best = { i, d }; } return best ? best.i : null; };
  // where may the walker go from here? { x, y, storey, fl, z, k, kind } or null (a solid). Nothing is changed; apply() does.
  const flightFloor = (f, z) => { for (const lv of [f.lo, f.hi]) if (lv && lv.storey != null && Math.abs(lv.z - z) <= STEP_UP) return lv.storey; return null; };
  function move(nx, ny, again) {
    const W = ctx.W, list = all(), feet = W.fl ? W.ft : ctx.groundZ();   // off a flight the feet are on the ground under them (outdoors the terrain: the outside cellar stair is entered from the garden, 0.30 m under the floor of the house)
    const spans = f => W.fl === f || ((f.lo.storey == null || W.storey >= f.lo.storey) && (f.hi.storey == null || W.storey <= f.hi.storey));   // a flight is in the way only for the storeys it joins: the house's spiral stair is no obstacle in the cellar below it
    const keepers = list.filter(f => f.keep(nx, ny) && spans(f));
    if (!keepers.length) {   // outside every flight: the floor the walker's feet are on (off a flight: the storey whose floor is under the feet)
      const st = W.fl ? (nearestStorey(feet) ?? flightFloor(W.fl, feet)) : W.storey;   // flightFloor: a floor the flight itself names ({ z, storey }: the cellar is no storey of the house)
      return st != null && ctx.walkable(nx, ny, st) ? { x: nx, y: ny, storey: st, fl: null } : null;
    }
    let best = null;
    for (const f of keepers) for (const c of f.cands(nx, ny)) { const dz = c.z - feet; if (dz <= STEP_UP && dz >= -STEP_DOWN && (!best || Math.abs(dz) < Math.abs(best.dz))) best = { ...c, f, dz }; }
    if (!best) {
      if (!again && W.fl && W.fk != null) for (const f of keepers) { const p = f.clamp(nx, ny); if (p) { const m = move(p[0], p[1], true); if (m) return m; } }   // along the side: slide
      // a walker already inside a keep-out zone without a surface (landed from a flight, teleported) may walk out of it, not deeper in
      const here = list.filter(f => f.keep(W.x, W.y));
      if (!W.fl && here.length && keepers.every(f => here.includes(f) && f.margin(nx, ny) <= f.margin(W.x, W.y) + 1e-6) && !ctx.hits(nx, ny, feet, R_BODY)) return { x: nx, y: ny, storey: W.storey, fl: null };
      return null;
    }
    if (ctx.hits(nx, ny, best.z, RS)) return null;   // a wall, a railing, a door in the way at the height of the body
    const storey = best.storey ?? W.storey;
    // the apron at the head: the floor slab is there (not the opening: the slab's edge is a few cm from the last tread, so a ring of 10 cm round the feet counts) and the roof leaves room
    if (best.kind !== 'tread' && ![[0, 0], [0.1, 0], [-0.1, 0], [0, 0.1], [0, -0.1]].some(([dx, dy]) => ctx.floorOk(nx + dx, ny + dy, storey))) return null;
    return { x: nx, y: ny, storey, fl: best.f, z: best.z, k: best.k ?? null, kind: best.kind };
  }
  function apply(m) {
    const W = ctx.W;
    if (m.fl) { if (W.fz == null) W.fz = ctx.groundZ(); W.fl = m.fl; W.ft = m.z; W.fk = m.k; }
    else { W.fl = null; W.ft = null; W.fk = null; }
    if (m.storey != null && m.storey !== W.storey) ctx.setStorey(m.storey);
  }
  // after the walker's move of the frame: the eye eases to the height of the surface under the feet
  function frame(dt) {
    const W = ctx.W; if (W.fz == null) return;
    const target = W.fl ? W.ft : ctx.groundZ();
    W.fz += (target - W.fz) * (1 - Math.exp(-EASE * Math.min(dt, 0.1)));
    if (Math.abs(target - W.fz) < 0.0004) W.fz = W.fl ? target : null;
  }
  // forget the flight (a teleport, entering, leaving, the scripted climb, flying): the eye stays where it is when `keep` (the caller re-seats it)
  function release() { const W = ctx.W; W.fl = null; W.ft = null; W.fk = null; W.fz = null; }
  const speed = () => (ctx.W.fl && ctx.W.fk != null ? SPEED : 1);

  return { start, bump, plan: (up, stair) => publicPlan(plan(up, stair)), state, active: () => !!live,
    addStair, removeStair, stairs, blocks, count, move, apply, frame, release, speed };
}
