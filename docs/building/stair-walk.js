// The climb of the spiral stair, in first person, both ways (walk.js hands over through `createStairWalk(ctx)`; the stair's geometry comes from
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
// Trigger. E / click on the stair near it (walk.js), and walking into the foot or the head: the key W held, in contact with the stair's circle, facing the centre
// (`bump`). Headroom: crouch is dropped at the start and the exit spot is chosen where the standing body fits.

const PACE = 0.55, FLAT = 1.1, LINE_IN = 0.30, EASE_V = 4.0;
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
  return { start, bump, plan: (up, stair) => publicPlan(plan(up, stair)), state, active: () => !!live };
}
