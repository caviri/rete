// Swimming in the pool, for first person (walk.js calls this module through a few hooks; the walker still owns the camera and the mouse look).
//
// Cover open: the walker that steps over the basin FALLS in with the normal gravity, a short splash slows the fall, and then FLOATS: the eye settles (a critically
// damped spring: no overshoot, so never below the water) at 0.14 m above the LIVE water level (app.pool.view.waterZ()), whatever the depth below. No diving, no
// underwater view: the lowest point of any bob stays 5 cm above the surface. The head bobs: a slow breathing (+-3 cm, 0.4 Hz) when still, a stroke bob (+-5-6 cm, about
// 1 Hz at the normal stroke, faster with Shift) with a slight forward surge per stroke while swimming; only the eye HEIGHT moves (never yaw, pitch or roll). The bob is
// part of the walker's movement (it runs whenever the user is in the water in first person), reduced motion switches it off.
// Swimming: 0.4 of the walking speed (Shift: 0.6), eased in and out, the walls of the basin hold the swimmer in (inner footprint, the walker's radius). Space is a small
// push up (the eye stays above the water), Ctrl/Cmd/C is ignored, a double Space takes off (walk.js setFlying).
// Getting out: keep moving against any wall for 0.3 s, at the ladder at once: an eased rise onto the coping (W.climbing is on, as for the stair, so the look input is
// ignored), ending standing on the paving, turned to the way out.
// Cover closed: the basin is a low obstacle at the coping edge (blocked(), one hint). pool.js refuses to close the cover while someone is in the water (walk.swimming()).
// Frozen (water <= 0 C): the ice carries the walker, walking at the water level.
// app.walk.swimming() -> boolean, event 'swim' {swimming, mode} on entering and leaving. No DOM here.
import { app } from './app.js';
import { t as tr } from './i18n.js';

const R = 0.25, EYE = 1.65, MARGIN = 0.12;       // the walker's radius; the standing eye above the feet; how far inside the edge the fall begins
const FLOAT = 0.14, LOW = 0.05;                   // the eye above the water; the lowest the eye ever goes above it
const SPEED = 1.7, SWIM = 0.4, SWIM_FAST = 0.6;   // walking speed (walk.js); the share of it in the water
const PUSH_S = 0.3, RISE_S = 0.85;                // against a wall for this long gets you out; the rise takes
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = k => { k = clamp(k, 0, 1); return k * k * (3 - 2 * k); };
const spring = (x, v, w, dt) => { const e = Math.exp(-w * dt), b = v + w * x; return [(x + b * dt) * e, (v - w * b * dt) * e]; };   // exact critically damped step
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

export function createSwim(c) {
  const W = c.W;
  let mode = null;   // null | 'fall' | 'float' | 'rise' | 'ice'
  const S = { vz: 0, vx: 0, vy: 0, splashed: false, zs: null, bobK: 0, push: 0, phase: 0, hint: false, coverHint: 0, ice: 0, iceV: 0 };
  let G = null, Gp = null;
  function geo() {
    const m = app.pool; if (!m || !m.P || !m.P.basin) return null;
    if (G && Gp === m.P) return G;
    const B = m.P.basin, r = B.innerRect, lad = ((m.data && m.data.nodes) || []).find(n => n.id === 'pool-ladder');
    Gp = m.P; G = { x0: r[0][0], x1: r[1][0], y0: r[0][1], y1: r[2][1], wz: B.waterZ, ladder: lad ? { x: lad.p[0], y: lad.p[1], hw: Math.max(0.3, lad.size[1] / 2 + 0.2) } : null };
    return G;
  }
  const floorAt = (g, x) => { const B = app.pool.P.basin, k = Math.min(1, Math.max(0, (g.x1 - x) / (g.x1 - g.x0))); return B.floorZShallow + (B.floorZDeep - B.floorZShallow) * k; };   // the basin floor falls linearly from the shallow (east) to the deep end
  const level = g => { const v = app.pool.view; if (v && v.waterZ) return v.waterZ(); const s = app.pool.raw && app.pool.raw(); return g.wz + (s ? s.level / 100 : 0); };
  const inRect = (g, x, y, m) => x > g.x0 + m && x < g.x1 - m && y > g.y0 + m && y < g.y1 - m;
  const frozen = () => { const s = app.pool.raw && app.pool.raw(); return !!(s && s.Tw <= 0.05); };
  const closed = () => { const s = app.pool.raw && app.pool.raw(), v = app.pool.view; return (s ? s.cover === 'closed' : app.getState('pool-cover') === 'closed') || !!(v && v.cover && v.cover().u > 0.5); };
  const swimming = () => mode === 'fall' || mode === 'float' || mode === 'rise';
  function emit(extra) { app.emit('swim', { swimming: swimming(), mode, ...(extra || {}) }); app.emit('walk', c.info()); }
  function end() { const was = swimming(); mode = null; S.vx = S.vy = S.vz = S.push = 0; S.splashed = false; S.zs = null; S.bobK = 0; if (was) emit(); }
  function input() {
    const k = c.keys, st = c.stick;
    let f = (k.has('w') || k.has('arrowup') ? 1 : 0) - (k.has('s') || k.has('arrowdown') ? 1 : 0) - st.y, s = (k.has('d') || k.has('arrowright') ? 1 : 0) - (k.has('a') || k.has('arrowleft') ? 1 : 0) + st.x;
    const m = Math.hypot(f, s); if (m > 1) { f /= m; s /= m; }
    const fx = -Math.sin(W.yaw), fy = Math.cos(W.yaw), rx = Math.cos(W.yaw), ry = Math.sin(W.yaw);
    return { dx: fx * f + rx * s, dy: fy * f + ry * s, m: Math.min(1, m), run: k.has('shift') };
  }
  // a closed cover is a low obstacle round the basin (and its coping); the walker already inside it (landed there) may walk out
  function blocked(x, y, storey) {
    if (storey || mode === 'rise') return false;
    const g = geo(); if (!g || !closed()) return false;
    return inRect(g, x, y, -R) && !inRect(g, W.x, W.y, -R);
  }
  // the inner footprint, with the walker's radius, as a soft clamp: from outside the band the walker may only move inwards
  const soft = (v, n, lo, hi, dt) => {
    let r = n;
    if (n < lo) r = Math.max(n, Math.min(v, lo)); else if (n > hi) r = Math.min(n, Math.max(v, hi));
    if (v < lo) r = Math.max(r, Math.min(lo, v + 1.0 * dt)); else if (v > hi) r = Math.min(r, Math.max(hi, v - 1.0 * dt));
    return r;
  };
  function start(g) {
    if (frozen()) { mode = 'ice'; S.iceV = 0; return; }
    const z0 = c.eyeZ(); W.cr = 0; c.setEyeZ(z0);
    S.vz = W.vz || 0; W.vz = 0; S.vx = S.vy = 0; S.splashed = false; S.zs = null; S.bobK = 0; S.push = 0; mode = 'fall'; emit();
    if (!S.hint) { S.hint = true; const msg = tr('Swim to the edge and keep moving to climb out'); c.say(msg, 5000); if (app.log) app.log('info', 'pool', msg); }
  }
  function frame(dt) {
    if (!W.active) return false;
    if (W.flying || W.climbing || W.gliding) { if (mode && mode !== 'rise') end(); return false; }
    const g = geo(); if (!g || W.storey !== 0) { if (mode) end(); return false; }
    if (!mode) {
      if (!inRect(g, W.x, W.y, MARGIN)) {
        if (closed() && inRect(g, W.x, W.y, -R - 0.2) && input().m > 0.2 && performance.now() - S.coverHint > 15000) {
          S.coverHint = performance.now(); const msg = tr('The cover is closed'); c.say(msg, 2500); if (app.log) app.log('info', 'pool', msg);
        }
        return false;
      }
      if (closed()) return false;
      start(g);
    }
    if (mode === 'ice') return ice(g, dt);
    return water(g, dt);
  }
  function ice(g, dt) {
    const on = inRect(g, W.x, W.y, 0), ground = c.floorZ(0) + c.gOff();
    const target = on ? level(g) - ground : 0;
    if (!on && Math.abs(W.zOff || 0) < 0.003) { W.zOff = 0; mode = null; return false; }
    if (!frozen() && on) { mode = null; return false; }
    [S.zx, S.iceV] = spring((W.zOff || 0) - target, S.iceV, 12, dt); W.zOff = target + S.zx;   // eased onto the ice, and back down at its edge
    return false;   // the walking, the crouch and the rest are the walker's own
  }
  function water(g, dt) {
    // a drained pool (pool-drain.js): where the water is shallower than a standing body the walker stands on the basin floor (wading; walking on the dry floor when it is empty)
    const wz = level(g), fz = floorAt(g, W.x), depth = Math.max(0, wz - fz), stand = depth < 1.0,   /* a full pool is 1.2 m at its shallow end: the swimmer floats everywhere, as before */ tz = stand ? fz + EYE : wz + FLOAT, i = input(), calm = reduced() || depth < 0.4;
    // the stroke: speed in the water, eased
    const top = SPEED * (depth < 0.05 ? 0.9 : stand ? 0.6 : i.run ? SWIM_FAST : SWIM), sp0 = Math.hypot(S.vx, S.vy), rate = sp0 / (SPEED * SWIM);
    if (!calm) S.phase += 2 * Math.PI * (0.4 + 0.6 * Math.min(rate, 1.6)) * dt;
    const surge = calm || !i.m ? 1 : 1 + 0.2 * Math.sin(S.phase + 1);
    const k = 1 - Math.exp(-dt / 0.35);
    S.vx += (i.dx * top * surge - S.vx) * k; S.vy += (i.dy * top * surge - S.vy) * k;
    const x0 = g.x0 + R, x1 = g.x1 - R, y0 = g.y0 + R, y1 = g.y1 - R;
    W.x = soft(W.x, W.x + S.vx * dt, x0, x1, dt); W.y = soft(W.y, W.y + S.vy * dt, y0, y1, dt);
    // out: against a wall (the ladder at once)
    if (mode === 'float') {
      const walls = [[W.x >= x1 - 0.03, 1, 0], [W.x <= x0 + 0.03, -1, 0], [W.y >= y1 - 0.03, 0, 1], [W.y <= y0 + 0.03, 0, -1]];
      let best = null, bo = 0.35;
      for (const [at, nx, ny] of walls) { const o = i.dx * nx + i.dy * ny; if (at && o > bo) { bo = o; best = [nx, ny]; } }
      if (best) {
        S.push += dt;
        const L = g.ladder, ladder = L && best[0] === 1 && Math.abs(W.y - L.y) < L.hw;
        if (ladder || S.push >= PUSH_S) { rise(g, best); return true; }
      } else S.push = Math.max(0, S.push - 3 * dt);
    }
    // the eye: free fall, the splash, then the spring to the surface (S.zs); the bob is added on top (the spring would smooth it away); never below the water
    const bob = calm ? 0 : (0.03 + 0.03 * clamp((rate - 0.5) / 0.7, 0, 1)) * Math.sin(S.phase);
    S.bobK = S.splashed ? Math.min(1, S.bobK + dt / 0.4) : 0;
    const was = c.eyeZ();
    if (mode === 'fall' && !S.splashed) {
      S.vz = Math.max(-6, S.vz - 9.81 * dt); S.zs = was + S.vz * dt;
      if (S.zs <= Math.max(wz, fz) + EYE) { S.splashed = true; S.vz *= 0.5; app.emit('swim', { swimming: true, mode, splash: true }); }
    } else {
      if (S.zs == null) S.zs = was;
      const [x, v] = spring(S.zs - tz, S.vz, 7, dt); S.zs = tz + x; S.vz = v;
      if (mode === 'fall' && x < 0.05 && Math.abs(v) < 0.4) { mode = 'float'; emit(); }
    }
    let z = Math.max(S.zs + bob * S.bobK, stand ? fz + EYE - 0.02 : wz + LOW);
    const lim = 6 * dt + 1e-3; z = clamp(z, was - lim, was + lim);   // the same bound as the walker's fall
    c.setEyeZ(z);
    return true;
  }
  function rise(g, n) {
    const from = { x: W.x, y: W.y, z: c.eyeZ(), yaw: W.yaw };
    let ex = W.x, ey = W.y;
    for (const d of [0.55, 0.85, 1.2, 1.6]) {
      const px = n[0] ? (n[0] > 0 ? g.x1 : g.x0) + n[0] * d : W.x, py = n[1] ? (n[1] > 0 ? g.y1 : g.y0) + n[1] * d : W.y;
      ex = px; ey = py; if (!c.blocked(px, py, 0)) break;
    }
    const yaw1 = Math.atan2(-n[0], n[1]), dYaw = Math.atan2(Math.sin(yaw1 - from.yaw), Math.cos(yaw1 - from.yaw));
    const oldX = W.x, oldY = W.y; W.x = ex; W.y = ey; const z1 = c.standEye(); W.x = oldX; W.y = oldY;
    W.climbing = true; mode = 'rise'; S.push = 0; S.vx = S.vy = 0; emit();
    let t = 0;
    app.addTicker(dt => {
      if (!W.active || !W.climbing || mode !== 'rise') { if (mode === 'rise') end(); return false; }
      t = Math.min(1, t + dt / RISE_S);
      const kz = smooth(t / 0.8), kxy = smooth((t - 0.3) / 0.7);
      W.x = from.x + (ex - from.x) * kxy; W.y = from.y + (ey - from.y) * kxy; W.yaw = from.yaw + dYaw * smooth(t);
      c.setEyeZ(Math.max(from.z + (z1 - from.z) * kz + 0.03 * Math.max(0, Math.sin(2 * Math.PI * 1.5 * t)) * (1 - t), level(g) + LOW));
      c.placeCamera();
      if (t < 1) return;
      W.x = ex; W.y = ey; W.zOff = 0; W.vz = 0; W.storey = 0; W.climbing = false; mode = null; c.placeCamera(); emit(); return false;
    }, { scope: '3d' });
  }
  // Space in the water: a small push up (the spring brings the eye back); on the ice and during the rise nothing
  function jump() {
    if (mode === 'float' && !reduced()) { S.vz += 1.6; return true; }
    return mode === 'fall' || mode === 'rise' || mode === 'ice';
  }
  function reset() { const was = swimming(); mode = null; S.vx = S.vy = S.vz = S.push = 0; S.splashed = false; S.zs = null; S.bobK = 0; S.iceV = 0; if (was) emit(); }
  return { frame, blocked, jump, reset, swimming, get mode() { return mode; } };
}
