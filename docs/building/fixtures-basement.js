// The things of the designed cellar and of the pool draining plant (data 2026-12-05, `basement` and `poolDrain`): the drawings of their node types from three.js
// primitives, at true size, at the points of the data. installBasement() is called by fixtures.js with its kit. The types are EXACT (systems.js place()): drawn where
// the data puts them, never pulled onto a wall (the cellar's walls are not elements of the house model). Everything is modelled in WORLD axes and converted to the node's
// frame (x = its `dir`, y = across, z = up), like fixtures-pool.js.
// What moves is a `dynamic` part, posed by basement.js (the hatch leaf, the door leaf) and pool-drain.js (the spindles of the two valves, the diverter's lever, the level
// bar of the tank, the trip lamp of the pump).
import * as THREE from 'three';
import { EXACT, LIT, GLOW } from './fixtures-things.js';

const T = THREE, PI = Math.PI;
export const BASEMENT_TYPES = ['floor-hatch', 'cellar-door', 'cellar-sump', 'drain-tee', 'drain-valve', 'drain-pump', 'drain-diverter', 'drain-tank', 'sump-pump', 'cellar-floor-drain'];
export const DIVERTER_ANGLE = { tank: 0, sewer: -PI / 2, pool: PI };   // the lever turns about the wall normal: east, up, west
export const HATCH_OPEN = -PI / 2, DOOR_OPEN = PI / 2, SPINDLE_OPEN = PI / 2;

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

  // the floor hatch: a thin steel rim in the opening and the oak leaf, which turns up about its north edge (the data's hinge)
  BUILD['floor-hatch'] = (k, n, D) => {
    const t = tools(k, n), [x, y] = n.p, L = D.d, W = D.w, y1 = y + W / 2;
    t.box('hatchsteel', x, y1 - 0.006, -0.03, L, 0.012, 0.02);   // the hinge bar: the body (first piece)
    const leaf = new T.BoxGeometry(L - 0.012, W - 0.012, 0.04).translate(0, -(W - 0.012) / 2 - 0.006, -0.008);   // its top is flush with the floor finish of the room (12 mm over the slab)
    const ring = new T.TorusGeometry(0.035, 0.006, 6, 16).translate(0, -W + 0.12, 0.016);
    t.part('leaf', 'oak', leaf, x, y1, 0);
    t.part('ring', 'hatchsteel', ring, x, y1, 0);
  };
  // the cellar door: a steel frame in the partition and the leaf on its west jamb, opening into the store
  BUILD['cellar-door'] = (k, n, D) => {
    const t = tools(k, n), [x, y, z] = n.p, W = D.w, H = D.h, x0 = x - W / 2, z0 = z - H / 2;
    t.box('hatchsteel', x, y, z0 + H - 0.02, W, 0.13, 0.04);   // the head of the frame: the body
    t.box('hatchsteel', x0 + 0.02, y, z, 0.04, 0.13, H); t.box('hatchsteel', x0 + W - 0.02, y, z, 0.04, 0.13, H);
    const leaf = new T.BoxGeometry(W - 0.09, 0.04, H - 0.05).translate((W - 0.09) / 2, 0, 0);
    const handle = new T.BoxGeometry(0.12, 0.09, 0.02).translate(W - 0.2, 0, 0.0);
    t.part('leaf', 'cellardoor', leaf, x0 + 0.045, y, z - 0.005);
    t.part('handle', 'hatchsteel', handle, x0 + 0.045, y, z - 0.005);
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
  BUILD['drain-diverter'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p;
    t.sph('gatevalve', x, y, z, 0.06); t.cyl('pvcgrey', 'x', x, y, z, 0.036, 0.16); t.cyl('pvcgrey', 'z', x, y, z, 0.036, 0.16); t.cyl('gatevalve', 'y', x, y - 0.05, z, 0.03, 0.05);
    const lever = new T.BoxGeometry(0.13, 0.016, 0.02).translate(0.055, 0, 0);
    t.part('lever', 'tripred', lever, x, y - 0.085, z);
  };
  // the buffer tank: a vertical cylinder on a plinth with a lid, and a sight strip on the room side whose blue bar is the water level
  BUILD['drain-tank'] = (k, n, D) => {
    const t = tools(k, n), [x, y, z] = n.p, r = D.w / 2, z0 = z - D.h / 2;
    t.cyl('tankpe', 'z', x, y, z, r, D.h - 0.06, r, 32);
    t.cyl('tanklid', 'z', x, y, z0 + D.h - 0.02, r - 0.03, 0.04, r - 0.03, 32); t.cyl('tanklid', 'z', x, y, z0 + D.h + 0.02, 0.2, 0.05);
    t.box('graphite', x, y, z0 - 0.025, D.w + 0.06, D.w + 0.06, 0.05);
    t.box('sight', x - r - 0.004, y, z, 0.01, 0.07, D.h - 0.3);
    const bar = new T.BoxGeometry(0.008, 0.045, 1).translate(0, 0, 0.5);
    const lv = t.part('level', 'levelblue', bar, x - r - 0.011, y, z0 + 0.1); lv.userData.span = D.h - 0.3 - 0.06; lv.scale.z = 0.001;
    k.hitSpec = { at: [0, 0, 0], size: [r * 1.41, r * 1.41, D.h] };   // the click box is the square inside the round tank: the corners of a box round it would hide the valves and the pump next to it
  };
}
