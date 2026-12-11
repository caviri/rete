// The things of the designed cellar and of the pool draining plant (data 2026-12-07, `basement` and `poolDrain`): the drawings of their node types from three.js
// primitives, at true size, at the points of the data. installBasement() is called by fixtures.js with its kit. The types are EXACT (systems.js place()): drawn where
// the data puts them, never pulled onto a wall (the cellar's walls are not elements of the house model). Everything is modelled in WORLD axes and converted to the node's
// frame (x = its `dir`, y = across, z = up), like fixtures-pool.js.
// What moves is a `dynamic` part, posed by basement.js (the door leaf) and pool-drain.js (the spindle of the drain valve, the trip lamp of the pump).
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { EXACT, LIT, GLOW } from './fixtures-things.js';

const T = THREE, PI = Math.PI, T_merge = gs => mergeGeometries(gs, false);
export const BASEMENT_TYPES = ['cellar-door', 'cellar-sump', 'drain-tee', 'drain-valve', 'drain-pump', 'sump-pump', 'cellar-floor-drain'];
export const DOOR_OPEN = PI / 2, SPINDLE_OPEN = PI / 2;   // DOOR_OPEN: the data's hinge.openAngleDeg is 90 (basement.js reads the data; this is the fallback)

export function installBasement(h) {
  const { BUILD, PAL, mat, lampMat } = h;
  for (const ty of BASEMENT_TYPES) EXACT.add(ty);
  Object.assign(LIT, { 'drain-pump': s => s === 'on' });
  Object.assign(GLOW, { 'drain-pump': 1.5 });
  Object.assign(PAL, {
    oak: ['#a9834f', 0.7, 0], hatchsteel: ['#4a4f55', 0.5, 0.5], tankpe: ['#2f6f8f', 0.55, 0.05], tanklid: ['#24566f', 0.55, 0.05], sight: ['#dfe9ee', 0.3, 0], levelblue: ['#45c8ff', 0.3, 0],
    drainpump: ['#1f4f8f', 0.45, 0.15], gatevalve: ['#3f6f9f', 0.5, 0.3], keysquare: ['#c9a227', 0.4, 0.6], tripred: ['#e5372c', 0.4, 0], cellardoor: ['#7c8a94', 0.5, 0.35],
  });
  const frame = n => {
    const d = n.dir || [1, 0], c = Math.round(d[0]), s = Math.round(d[1]), p = n.p, yaw = Math.atan2(s, c);
    return { L: (x, y, z) => { const dx = x - p[0], dy = y - p[1]; return [dx * c + dy * s, -dx * s + dy * c, z - p[2]]; }, toLocal: g => { g.translate(-p[0], -p[1], -p[2]); g.rotateZ(-yaw); return g; }, rotLocal: g => { g.rotateZ(-yaw); return g; } };
  };
  const tools = (k, n) => {
    const F = frame(n), P = m => (typeof m === 'string' ? mat(m, k.sys) : m), o = {};
    o.box = (m, cx, cy, cz, sx, sy, sz) => k.put(P(m), F.toLocal(new T.BoxGeometry(sx, sy, sz).translate(cx, cy, cz)));
    o.cyl = (m, axis, cx, cy, cz, r, len, r2 = r, seg = 16) => { const g = new T.CylinderGeometry(r2, r, len, seg); if (axis === 'x') g.rotateZ(PI / 2); else if (axis === 'z') g.rotateX(PI / 2); k.put(P(m), F.toLocal(g.translate(cx, cy, cz))); };
    o.sph = (m, cx, cy, cz, r) => k.put(P(m), F.toLocal(new T.SphereGeometry(r, 12, 8).translate(cx, cy, cz)));
    o.under = fn => { const u = k.under; k.under = true; try { fn(); } finally { k.under = u; } };
    o.part = (name, pair, g, cx, cy, cz) => { F.rotLocal(g); const [x, y, z] = F.L(cx, cy, cz); const m = k.part(name, P(pair), g, x, y, z); m.userData.dynamic = true; return m; };   // geometry in WORLD axes around its pivot (cx, cy, cz)
    return o;
  };

  // the exterior cellar door (data 2026-12-07, `basement.door`): the LINING (frame: two jambs, the head and the threshold, `door.frame[]`) is the static body of the thing and never
  // moves; only the LEAF is a dynamic part, hinged on the south jamb about the data's `hinge.axis`, and it swings into the cellar (basement.js poses it). The boxes are the data's.
  BUILD['cellar-door'] = (k, n) => {
    const t = tools(k, n), Dr = app.systems && app.systems.basement && app.systems.basement.door;
    if (!Dr || !Array.isArray(Dr.frame) || !Dr.leaf || !Dr.hinge) return;
    const ctr = b => [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2], size = b => [b[3] - b[0], b[4] - b[1], b[5] - b[2]];
    for (const f of [...Dr.frame].sort((a, b) => (a.id.endsWith('head') ? -1 : 0) - (b.id.endsWith('head') ? -1 : 0))) t.box('hatchsteel', ...ctr(f.box), ...size(f.box));   // the head first: the body
    const [a0, a1] = Dr.hinge.axis, hx = a0[0], hy = a0[1], pz = (a0[2] + a1[2]) / 2, lb = Dr.leaf.box, [sx, sy, sz] = size(lb), [cx, cy, cz] = ctr(lb);
    const leaf = new T.BoxGeometry(sx, sy, sz).translate(cx - hx, cy - hy, cz - pz);   // closed, in world axes round the hinge: it turns about +z
    const hy1 = lb[4] - 0.09, hz = pz - 0.1;   // the lever handles on both faces, near the free edge, a metre above the floor
    const handle = T_merge([new T.BoxGeometry(0.03, 0.025, 0.14).translate(lb[3] + 0.015 - hx, hy1 - hy, hz - pz), new T.BoxGeometry(0.03, 0.025, 0.14).translate(lb[0] - 0.015 - hx, hy1 - hy, hz - pz)]);
    t.part('leaf', 'cellardoor', leaf, hx, hy, pz);
    t.part('handle', 'hatchsteel', handle, hx, hy, pz);
  };
  BUILD['cellar-sump'] = (k, n, D) => {   // the grating flush with the floor (the pit is inside the slab)
    const t = tools(k, n), [x, y, z] = n.p, top = z + D.h / 2;
    t.box('grate', x, y, top + 0.004, D.w, D.d, 0.008);
    for (let i = -3; i <= 3; i++) t.box('dark', x + i * 0.05, y, top + 0.009, 0.012, D.d - 0.04, 0.002);
  };
  // the floor drain of the plant room: a small grating flush with the floor (the pipe to the sump is in the slab)
  BUILD['cellar-floor-drain'] = (k, n, D) => {
    const t = tools(k, n), [x, y, z] = n.p, top = z + D.h / 2;
    t.box('grate', x, y, top + 0.002, D.w, D.d, 0.004);
    for (let i = -2; i <= 2; i++) t.box('dark', x + i * 0.025, y, top + 0.005, 0.008, D.d - 0.03, 0.002);
  };
  // the sump pump: a submersible pump standing in the pit under the grating (so it is seen in x-ray, in a section and when it is selected): the body, the strainer plate, the handle, the discharge on top and the float on its cable
  BUILD['sump-pump'] = (k, n, D) => {
    const t = tools(k, n), [x, y, z] = n.p, z0 = z - D.h / 2;
    t.cyl('drainpump', 'z', x, y, z0 + 0.12, 0.085, 0.22, 0.085, 20);
    t.cyl('dark', 'z', x, y, z0 + 0.012, 0.09, 0.024, 0.09, 20);
    t.cyl('pvcgrey', 'z', x, y, z0 + 0.25, 0.022, 0.06);
    t.box('dark', x, y, z0 + 0.235, 0.15, 0.012, 0.012);
    t.sph('levelblue', x + 0.09, y, z0 + 0.15, 0.028);
  };
  BUILD['drain-tee'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p, draw = () => { t.sph('pvcgrey', x, y, z, 0.05); t.cyl('pvcgrey', 'x', x, y, z, 0.04, 0.2); t.cyl('pvcgrey', 'y', x, y + 0.06, z, 0.04, 0.12); };
    if (n.storey === -1) draw(); else t.under(draw);   // the two tees in the garden are below the lawn
  };
  // a gate valve with a short square spindle instead of a handwheel: the spindle and its pointer turn a quarter when it is open
  BUILD['drain-valve'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p;
    t.cyl('gatevalve', 'x', x, y, z, 0.045, 0.14); t.cyl('gatevalve', 'x', x - 0.075, y, z, 0.06, 0.016); t.cyl('gatevalve', 'x', x + 0.075, y, z, 0.06, 0.016);
    t.cyl('gatevalve', 'z', x, y, z + 0.065, 0.032, 0.07); t.cyl('dark', 'z', x, y, z + 0.104, 0.038, 0.008);
    const sp = new T.BoxGeometry(0.022, 0.022, 0.045).translate(0, 0, 0.0225), ptr = new T.BoxGeometry(0.012, 0.07, 0.008).translate(0, 0.02, 0.049);
    t.part('spindle', 'keysquare', sp, x, y, z + 0.108); t.part('pointer', 'tripred', ptr, x, y, z + 0.108);
  };
  BUILD['drain-pump'] = (k, n, D) => {
    const t = tools(k, n), [x, y, z] = n.p, z0 = z - D.h / 2;
    t.box('graphite', x, y, z0 + 0.015, D.d, D.w, 0.03);   // the base plate: the body
    t.cyl('drainpump', 'x', x + 0.08, y, z + 0.01, 0.1, 0.26); t.cyl('dark', 'x', x + 0.215, y, z + 0.01, 0.095, 0.02);   // the motor and its fan cowl (east)
    t.cyl('drainpump', 'x', x - 0.12, y, z + 0.01, 0.115, 0.12); t.cyl('pvcgrey', 'z', x - 0.12, y, z + 0.13, 0.035, 0.06);   // the housing and the discharge on top
    t.box('dark', x + 0.06, y - 0.085, z + 0.1, 0.09, 0.05, 0.06);   // the terminal box with the protection relay
    t.part('lamp', lampMat('#66e08a'), new T.SphereGeometry(0.009, 8, 6), x + 0.04, y - 0.112, z + 0.11);
    t.part('trip', 'tripred', new T.SphereGeometry(0.011, 8, 6), x + 0.08, y - 0.112, z + 0.11);
  };
}
