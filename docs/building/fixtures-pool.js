// The swimming pool and its plant house (data 2026-11-30, `pool`): the drawings of its node types, from three.js primitives, at true size, at the points of the data.
// installPool() is called by fixtures.js with its kit. Like the other things of that data the pool types are EXACT (systems.js): drawn where the data puts them, never pulled
// onto a wall. Most of them are modelled in WORLD axes and converted to the node's frame by `frame()` (the frame of a node is x = its `dir`, y = across, z = up).
// What moves is a `dynamic` part (batch.js poses it again after poseDyn): the multiport handle, the needle of the filter gauge, the fan of the heat pump, the cover sheet
// (it slides over the water), the door of the plant house, the spout's stream. pool.js (behaviour and simulation) drives them. Static parts merge by material into the services batch.
//   what is below the terrain (the shell's outer walls, the buried fittings) is `under`: drawn only when the ground is see-through (x-ray, cutaway).
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { LIT, GLOW, CAST } from './fixtures-things.js';

const T = THREE, PI = Math.PI;
// the type -> its size when the data gives none, and the types that cast a shadow
export const POOL_CAST = ['plant-house', 'pool-heatpump', 'pool-shower', 'pool-ladder', 'pool-cover', 'pool-cover-motor'];
export const POOL_TYPES = ['pool-shell', 'pool-water', 'pool-coping', 'pool-surround', 'pool-skimmer', 'pool-inlet', 'pool-drain', 'pool-ladder', 'pool-light', 'pool-cover', 'pool-cover-motor', 'pool-fill-spout', 'pool-shower',
  'pool-bonding', 'plant-house', 'pool-valve', 'pool-manifold', 'pool-pump', 'pool-filter', 'pool-multiport', 'pool-mp-port', 'pool-flow-switch', 'pool-dosing-point', 'pool-dosing-pump', 'pool-probe', 'pool-temp-sensor',
  'pool-level-sensor', 'pool-heatpump', 'pool-subboard', 'pool-control', 'pool-transformer', 'pool-socket', 'pool-grille', 'pool-breaker', 'pool-backflow', 'pool-autofill-valve', 'pool-floor-drain', 'pool-gully'];
// the angle of the multiport handle per position (clockwise seen from above), the colour of the cover sheet
export const MP_ANGLE = { filter: 0, backwash: 60, rinse: 120, waste: 180, recirculate: 240, closed: 300 };
export const GAUGE_MAX = 2;   // bar at the end of the gauge's scale
export const gaugeAngle = bar => (-0.75 + 1.5 * Math.min(1, Math.max(0, bar / GAUGE_MAX))) * PI;   // radians of the needle: -135 to +135 degrees from straight up

const nd = g => { g = g.toNonIndexed(); g.deleteAttribute('uv'); return g; };
const wedgeBox = (x0, x1, y0, y1, zTop, zBot) => {   // a box whose top (and/or bottom) follows a function of x
  const g = new T.BoxGeometry(x1 - x0, y1 - y0, 1), P = g.attributes.position;
  for (let i = 0; i < P.count; i++) { const x = P.getX(i) + (x0 + x1) / 2, up = P.getZ(i) > 0; P.setXYZ(i, x, P.getY(i) + (y0 + y1) / 2, up ? (typeof zTop === 'function' ? zTop(x) : zTop) : (typeof zBot === 'function' ? zBot(x) : zBot)); }
  g.computeVertexNormals(); return g;
};

export function installPool(h) {
  const { BUILD, PAL, mat, lampMat } = h;
  for (const ty of POOL_CAST) CAST.add(ty);
  Object.assign(LIT, { 'pool-pump': s => s === 'on', 'pool-dosing-pump': s => s === 'on', 'pool-flow-switch': () => true, 'pool-autofill-valve': s => s === 'open', 'pool-heatpump': s => s === 'on' });
  Object.assign(GLOW, { 'pool-pump': 1.4, 'pool-dosing-pump': 1.4, 'pool-flow-switch': 1.4, 'pool-autofill-valve': 1.6, 'pool-heatpump': 1.4 });
  Object.assign(PAL, {
    pooltile: ['#4aa3c7', 0.28, 0], poolconc: ['#9c9b94', 0.9, 0], paveA: ['#cfcfc8', 0.85, 0], paveB: ['#c4c4bc', 0.85, 0], copA: ['#bdbdb5', 0.6, 0.05], copB: ['#aeaea6', 0.6, 0.05],
    render: ['#e8e4da', 0.9, 0], roofing: ['#33373b', 0.85, 0], doorsteel: ['#6f8591', 0.5, 0.35], pumpblue: ['#2a6fb0', 0.45, 0.1], filterblue: ['#3d7ec0', 0.4, 0.05], hpgrey: ['#d8dadc', 0.5, 0.2],
    covercol: ['#2d6a8f', 0.55, 0], coverroll: ['#454c54', 0.5, 0.4], hood: ['#8d949b', 0.55, 0.3], pvc: ['#d9d7cf', 0.5, 0], pvcgrey: ['#8d99a6', 0.5, 0.05], canister: ['#e9e7de', 0.5, 0], canyellow: ['#e8b92a', 0.5, 0],
    greenyellow: ['#7fae2a', 0.5, 0], grate: ['#9aa3aa', 0.4, 0.7], dosered: ['#c9302c', 0.5, 0], stone: ['#7d7b73', 0.9, 0], ctrlbox: ['#dfe1e3', 0.5, 0.1], shield: ['#f4f4f0', 0.5, 0],
  });
  // the water body (translucent: it tints what is seen below the surface the page draws, pool.js) and the plain grey of the door's glass
  const vol = new T.MeshStandardMaterial({ color: '#2f93c9', roughness: 0.1, metalness: 0, transparent: true, opacity: 0.3, depthWrite: false }), VOL = { live: vol, dead: vol.clone() };
  const sheetM = new T.MeshStandardMaterial({ color: '#2d6a8f', roughness: 0.55, metalness: 0, side: T.DoubleSide }), SHEET = { live: sheetM, dead: sheetM.clone() };

  // ---- the frame of a node: world <-> local ----
  const frame = n => {
    const d = n.dir || [1, 0], c = Math.round(d[0]), s = Math.round(d[1]), p = n.p, yaw = Math.atan2(s, c);
    return {
      p, yaw, L: (x, y, z) => { const dx = x - p[0], dy = y - p[1]; return [dx * c + dy * s, -dx * s + dy * c, z - p[2]]; },
      Lv: (x, y, z) => [x * c + y * s, -x * s + y * c, z],                            // a vector
      ax: a => ((Math.abs(c) === 1) === (a === 'x') ? 'x' : a === 'z' ? 'z' : 'y'),   // a world axis -> the local axis
      toLocal: g => { g.translate(-p[0], -p[1], -p[2]); g.rotateZ(-yaw); return g; },
      rotLocal: g => { g.rotateZ(-yaw); return g; },
    };
  };
  // the toolbox of one node
  const tools = (k, n) => {
    const F = frame(n), P = m => (typeof m === 'string' ? mat(m, k.sys) : m);
    const T3 = { F };
    // world-axis primitives, centre (cx, cy, cz); put into the kit
    T3.box = (m, cx, cy, cz, sx, sy, sz) => k.put(P(m), F.toLocal(new T.BoxGeometry(sx, sy, sz).translate(cx, cy, cz)));
    T3.cyl = (m, axis, cx, cy, cz, r, len, r2 = r, seg = 16) => { const g = new T.CylinderGeometry(r2, r, len, seg); if (axis === 'x') g.rotateZ(PI / 2); else if (axis === 'z') g.rotateX(PI / 2); k.put(P(m), F.toLocal(g.translate(cx, cy, cz))); };
    T3.sph = (m, cx, cy, cz, r, sx = 1, sy = 1, sz = 1) => k.put(P(m), F.toLocal(new T.SphereGeometry(r, 12, 8).scale(sx, sy, sz).translate(cx, cy, cz)));
    T3.geo = (m, g) => k.put(P(m), F.toLocal(g));
    T3.under = fn => { const u = k.under; k.under = true; try { fn(); } finally { k.under = u; } };
    // a dynamic part: geometry in WORLD axes around its pivot (cx, cy, cz)
    T3.part = (name, pair, g, cx, cy, cz) => { F.rotLocal(g); const [x, y, z] = F.L(cx, cy, cz); const m = k.part(name, pair, g, x, y, z); m.userData.dynamic = true; return m; };
    T3.P = P;
    return T3;
  };
  const rodG = (a, b, r, seg = 8) => { const d = new T.Vector3(...b).sub(new T.Vector3(...a)), L = d.length(), g = new T.CylinderGeometry(r, r, L, seg); g.applyQuaternion(new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 1, 0), d.normalize())); return g.translate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2); };
  // a rectangular ring of slabs (alternating two materials) between an outer and an inner rectangle, z0..z1
  const ring = (t, mA, mB, o, i, z0, z1, slab = 0.5, gap = 0.006) => {
    const [ox0, oy0, ox1, oy1] = o, [ix0, iy0, ix1, iy1] = i, zc = (z0 + z1) / 2, hz = z1 - z0; let q = 0;
    const row = (xa, xb, ya, yb, alongX) => {
      const L = alongX ? xb - xa : yb - ya, n = Math.max(1, Math.round(L / slab)), s = L / n;
      for (let j = 0; j < n; j++) {
        const a = (alongX ? xa : ya) + j * s + gap / 2, b = (alongX ? xa : ya) + (j + 1) * s - gap / 2, m = (q++ % 2) ? mB : mA;
        if (alongX) t.box(m, (a + b) / 2, (ya + yb) / 2, zc, b - a, yb - ya - gap, hz); else t.box(m, (xa + xb) / 2, (a + b) / 2, zc, xb - xa - gap, b - a, hz);
      }
    };
    row(ox0, ox1, oy0, iy0, true); row(ox0, ox1, iy1, oy1, true); row(ox0, ix0, iy0, iy1, false); row(ix1, ox1, iy0, iy1, false);
  };

  // ---------------------------------------------------------------- the basin
  BUILD['pool-shell'] = (k, n) => {
    const t = tools(k, n), b = n.props, wz = b.waterZ, dS = b.depthShallowM, dD = b.depthDeepM, zS = wz - dS, zD = wz - dD, TOP = -0.32;
    const flo = x => zD + (zS - zD) * (x - 5) / 8;
    // the tiled inside: four wall faces and the sloping floor (mosaic #4aa3c7), facing into the basin
    const quad = (a, b2, c, d) => { const g = new T.BufferGeometry(); g.setAttribute('position', new T.Float32BufferAttribute([...a, ...b2, ...c, ...a, ...c, ...d], 3)); g.computeVertexNormals(); return g; };
    t.geo('pooltile', quad([5, -9.2, zD], [13, -9.2, zS], [13, -5.2, zS], [5, -5.2, zD]));                       // the floor, up
    t.geo('pooltile', quad([5, -9.2, TOP], [13, -9.2, TOP], [13, -9.2, zS], [5, -9.2, zD]));                    // the south wall (facing +y)
    t.geo('pooltile', quad([13, -5.2, TOP], [5, -5.2, TOP], [5, -5.2, zD], [13, -5.2, zS]));                    // the north wall (facing -y)
    t.geo('pooltile', quad([5, -5.2, TOP], [5, -9.2, TOP], [5, -9.2, zD], [5, -5.2, zD]));                      // the west (deep) wall (facing +x)
    t.geo('pooltile', quad([13, -9.2, TOP], [13, -5.2, TOP], [13, -5.2, zS], [13, -9.2, zS]));                  // the east wall (facing -x)
    // the concrete shell, below the terrain: seen with x-ray and in the cutaway
    t.under(() => {
      for (const [x0, x1, y0, y1] of [[4.7, 5, -9.5, -4.9], [13, 13.3, -9.5, -4.9], [5, 13, -9.5, -9.2], [5, 13, -5.2, -4.9]]) t.box('poolconc', (x0 + x1) / 2, (y0 + y1) / 2, (TOP + zD - 0.32) / 2, x1 - x0, y1 - y0, TOP - (zD - 0.32));
      t.geo('poolconc', wedgeBox(5, 13, -9.2, -5.2, x => flo(x) - 0.012, zD - 0.32));
    });
  };
  BUILD['pool-water'] = (k, n) => {   // the water body: a translucent wedge under the surface (the surface itself is drawn by pool.js, a shader that follows the level and the weather)
    const t = tools(k, n), b = n.props, wz = b.waterZ, zS = wz - b.depthShallowM, zD = wz - b.depthDeepM, flo = x => zD + (zS - zD) * (x - 5) / 8;
    k.put(VOL, t.F.toLocal(wedgeBox(5.01, 12.99, -9.19, -5.21, wz - 0.16, x => flo(x) + 0.012)));
  };
  BUILD['pool-coping'] = (k, n) => { const t = tools(k, n); ring(t, 'copA', 'copB', [4.6, -9.6, 13.4, -4.8], [5, -9.2, 13, -5.2], n.p[2] - n.size[2] / 2, n.p[2] + n.size[2] / 2, 0.8); };
  BUILD['pool-surround'] = (k, n) => {
    const t = tools(k, n); ring(t, 'paveA', 'paveB', [3.6, -10.6, 14.4, -3.8], [4.6, -9.6, 13.4, -4.8], n.p[2] - n.size[2] / 2, n.p[2] + n.size[2] / 2, 0.5);
    // the kerb at the foot of the lawn: the page's lawn lies 0.27 m above the IFC terrain, the paving is cut into it (pool.js opens the lawn there)
  };
  BUILD['pool-skimmer'] = (k, n) => {   // in the south wall, the mouth at the water line: a dark opening with a flap, a collar, the box behind the wall
    const t = tools(k, n), x = n.p[0], wz = n.props ? -0.38 : -0.38;
    t.box('dark', x, -9.197, wz, 0.34, 0.006, 0.16); t.box('steel', x, -9.2, wz - 0.095, 0.4, 0.008, 0.02); t.box('steel', x, -9.2, wz + 0.095, 0.4, 0.008, 0.02);
    t.box('steel', x - 0.19, -9.2, wz, 0.02, 0.008, 0.19); t.box('steel', x + 0.19, -9.2, wz, 0.02, 0.008, 0.19);
    t.box('white', x, -9.19, wz + 0.03, 0.3, 0.004, 0.09);   // the flap
    t.under(() => { t.box('poolconc', x, -9.52, -0.45, 0.45, 0.3, 0.45); t.cyl('pvc', 'y', x, -9.4, -0.52, 0.04, 0.2); });
  };
  BUILD['pool-inlet'] = (k, n) => { const t = tools(k, n), x = n.p[0]; t.cyl('steel', 'y', x, -5.205, n.p[2], 0.04, 0.012, 0.04); t.cyl('dark', 'y', x, -5.2, n.p[2], 0.016, 0.01, 0.016); t.under(() => t.cyl('pvc', 'y', x, -5.1, n.p[2], 0.03, 0.2)); };
  BUILD['pool-drain'] = (k, n) => {   // a grate disc on the sloping floor, tilted with it
    const t = tools(k, n), ang = Math.atan(0.4 / 8), z = n.p[2] + 0.004, x = n.p[0], y = n.p[1];
    const g1 = new T.CylinderGeometry(0.15, 0.15, 0.02, 20), g2 = new T.TorusGeometry(0.15, 0.012, 6, 24);
    g1.rotateX(PI / 2); g1.rotateY(-ang); g2.rotateY(-ang);
    t.geo('grate', g1.translate(x, y, z)); t.geo('steel', g2.translate(x, y, z + 0.0));
    for (const sy of [-0.07, 0, 0.07]) t.geo('dark', new T.BoxGeometry(0.2, 0.012, 0.005).rotateY(-ang).translate(x, y + sy, z + 0.012));
  };
  BUILD['pool-ladder'] = (k, n) => {   // two stainless rails over the coping down to z -1.2, three steps
    const t = tools(k, n), x = 12.94, ya = -5.8 - 0.25, yb = -5.8 + 0.25;
    for (const y of [ya, yb]) { t.geo('chrome', rodG([x, y, -1.2], [x, y, 0.1], 0.02)); t.geo('chrome', rodG([x, y, 0.1], [x + 0.32, y, 0.1], 0.02)); t.geo('chrome', rodG([x + 0.32, y, 0.1], [x + 0.32, y, -0.26], 0.02)); t.cyl('chrome', 'z', x + 0.32, y, -0.27, 0.045, 0.014); t.sph('chrome', x, y, 0.1, 0.02); t.sph('chrome', x + 0.32, y, 0.1, 0.02); }
    for (const z of [-0.6, -0.9, -1.2]) t.box('chrome', x, -5.8, z, 0.14, 0.5, 0.018);
  };
  BUILD['pool-light'] = (k, n) => {   // a disc in the north wall, glowing when on
    const t = tools(k, n), x = n.p[0], z = n.p[2];
    t.cyl('steel', 'y', x, -5.204, z, 0.105, 0.008); t.cyl('graphite', 'y', x, -5.199, z, 0.09, 0.004);
    const lamp = t.part('plamp', lampMat('#cfeeff'), new T.CylinderGeometry(0.075, 0.075, 0.006, 20), x, -5.1955, z); lamp.userData.glow = 0;
    t.under(() => t.box('graphite', x, -5.28, z, 0.2, 0.1, 0.2));
  };
  // ---------------------------------------------------------------- the roller cover
  BUILD['pool-cover'] = (k, n) => {
    const t = tools(k, n), X = n.p[0], Z = n.p[2], Y0 = -9.3, Y1 = -5.1;
    t.cyl('coverroll', 'y', X, (Y0 + Y1) / 2, Z, 0.125, Y1 - Y0 + 0.1, 0.125, 18);
    // the hood over the roller on the paving, with its two ends
    t.box('hood', X + 0.02, (Y0 + Y1) / 2, -0.17, 0.44, Y1 - Y0 + 0.1, 0.02); t.box('hood', X + 0.24, (Y0 + Y1) / 2, -0.22, 0.02, Y1 - Y0 + 0.1, 0.12); t.box('hood', X - 0.2, (Y0 + Y1) / 2, -0.22, 0.02, Y1 - Y0 + 0.1, 0.12);
    t.box('hood', X + 0.02, Y0 - 0.06, -0.22, 0.44, 0.02, 0.12); t.box('hood', X + 0.02, Y1 + 0.06, -0.22, 0.44, 0.02, 0.12);
    // the sheet: 21 slats (opaque, 4 mm apart) from the roller (x 13.4) to the deep end (x 5.0); a dynamic part: the pivot is the roller edge, scale.x is how far it is unrolled
    const slats = [], LEN = 8.4, NS = 21, w = LEN / NS;
    for (let i = 0; i < NS; i++) slats.push(new T.BoxGeometry(w - 0.004, 3.96, 0.014).translate(-(i + 0.5) * w, 0, 0));
    const sheet = t.part('sheet', SHEET, mergeGeometries(slats.map(nd)), 13.4, -7.2, -0.38 + 0.012);
    sheet.scale.x = 0.001;
  };
  BUILD['pool-cover-motor'] = (k, n) => {
    const t = tools(k, n), X = n.p[0];
    t.cyl('hood', 'y', X, -4.9, -0.2, 0.09, 0.3, 0.09, 14); t.box('hood', X, -4.9, -0.335, 0.16, 0.3, 0.05); t.cyl('dark', 'y', X, -4.72, -0.2, 0.05, 0.06);
    t.box('yellow', X + 0.12, -4.9, -0.33, 0.03, 0.08, 0.05); t.cyl('steel', 'z', X + 0.14, -4.9, -0.3, 0.012, 0.02);   // the key switch
  };
  BUILD['pool-fill-spout'] = (k, n) => {
    const t = tools(k, n), x = n.p[0], y = n.p[1];
    t.cyl('steel', 'z', x - 0.15, y, -0.26, 0.016, 0.22); t.geo('steel', rodG([x - 0.15, y, -0.15], [x, y, -0.15], 0.016)); t.cyl('steel', 'z', x, y, -0.19, 0.016, 0.08); t.cyl('steel', 'z', x - 0.15, y, -0.29, 0.04, 0.012);
    const st = t.part('stream', (() => { const m = new T.MeshStandardMaterial({ color: '#9bd7f2', roughness: 0.1, transparent: true, opacity: 0.55, depthWrite: false }); return { live: m, dead: m.clone() }; })(), new T.CylinderGeometry(0.014, 0.01, 1, 6).rotateX(PI / 2), x, y, -0.23);
    st.scale.z = 0.001;   // 0.16 m of air gap above the water: pool.js stretches it while the auto-fill valve is open
  };
  BUILD['pool-shower'] = (k, n) => {   // on a post at the south-west corner of the paving
    const t = tools(k, n), x = n.p[0], y = n.p[1];
    t.cyl('chrome', 'z', x, y, 0.75, 0.025, 2.1, 0.025, 12); t.cyl('chrome', 'z', x, y, -0.27, 0.07, 0.014);
    t.geo('chrome', rodG([x, y, 1.78], [x + 0.18, y, 1.82], 0.014)); t.cyl('chrome', 'z', x + 0.18, y, 1.8, 0.09, 0.016, 0.07); t.sph('chrome', x, y, 1.8, 0.03);
    t.box('blue', x - 0.04, y, 1.1, 0.02, 0.05, 0.05); t.cyl('chrome', 'z', x + 0.04, y, 0.1, 0.015, 0.14);   // the handle, the foot spray
  };
  BUILD['pool-bonding'] = (k, n) => {   // the ring of 10 mm2 copper round the shell, below the paving, and the connection to the ladder
    const t = tools(k, n), z = -0.8;
    t.under(() => { for (const [a, b] of [[[4.5, -9.7], [13.5, -9.7]], [[13.5, -9.7], [13.5, -4.7]], [[13.5, -4.7], [4.5, -4.7]], [[4.5, -4.7], [4.5, -9.7]]]) t.geo('greenyellow', rodG([a[0], a[1], z], [b[0], b[1], z], 0.006)); for (const [x, y] of [[4.5, -9.7], [13.5, -4.7]]) t.sph('brass', x, y, z, 0.016); });
  };

  // ---------------------------------------------------------------- the plant house
  const WALL = 0.175, X0 = 0.3, X1 = 2.5, Y0 = -8.35, Y1 = -6.65, FZ = -0.75, ZS = 1.85, ZN = 2.25, DY0 = -7.9, DY1 = -7.1, SILL = -0.3, DOOR_TOP = 1.6;
  const topAt = y => ZS + (ZN - ZS) * (y - Y0) / (Y1 - Y0);
  const STEPS = [[X1 - WALL - 0.25, X1 - WALL, SILL - 0.15], [X1 - WALL - 0.5, X1 - WALL - 0.25, SILL - 0.3]];   // the treads inside the door: x from, x to, top (sill -0.30: -0.45, -0.60, then the floor at -0.75)
  const yzExtrude = (pts, holes, x0, x1) => {   // a profile in (y, z), extruded along x from x0 to x1
    const sh = new T.Shape(pts.map(p => new T.Vector2(p[0], p[1]))); for (const hl of holes || []) sh.holes.push(new T.Path(hl.map(p => new T.Vector2(p[0], p[1]))));
    const g = new T.ExtrudeGeometry(sh, { depth: x1 - x0, bevelEnabled: false }); g.applyMatrix4(new T.Matrix4().makeBasis(new T.Vector3(0, 1, 0), new T.Vector3(0, 0, 1), new T.Vector3(1, 0, 0))); return g.translate(x0, 0, 0);
  };
  BUILD['plant-house'] = (k, n) => {
    const t = tools(k, n), BOT = FZ - 0.12;
    // east wall (with the door opening from the sill), west wall (sloping top), south and north walls
    t.geo('render', yzExtrude([[Y0, BOT], [Y1, BOT], [Y1, ZN], [Y0, ZS]], [[[DY0, SILL], [DY1, SILL], [DY1, DOOR_TOP], [DY0, DOOR_TOP]]], X1 - WALL, X1));
    t.geo('render', yzExtrude([[Y0, BOT], [Y1, BOT], [Y1, ZN], [Y0, ZS]], null, X0, X0 + WALL));
    t.geo('render', new T.BoxGeometry(X1 - X0 - 2 * WALL, WALL, ZS - BOT).translate((X0 + X1) / 2, Y0 + WALL / 2, (ZS + BOT) / 2));
    t.geo('render', new T.BoxGeometry(X1 - X0 - 2 * WALL, WALL, ZN - BOT).translate((X0 + X1) / 2, Y1 - WALL / 2, (ZN + BOT) / 2));
    // the floor inside (a hair smaller than the room: no shared faces) and two steps down from the sill
    t.box('poolconc', (X0 + X1) / 2, (Y0 + Y1) / 2, FZ - 0.06, X1 - X0 - 2 * WALL - 0.004, Y1 - Y0 - 2 * WALL - 0.004, 0.12);
    for (const [xa, xb, top] of STEPS) t.box('poolconc', (xa + xb) / 2, (DY0 + DY1) / 2, FZ + 0.002 + (top - FZ - 0.004) / 2, xb - xa, DY1 - DY0, top - FZ - 0.004);   // two steps down from the sill, 15 cm each (the floor is the third)
    // the roof: a mono-pitch deck (15 degrees, high side north) with an overhang, on the walls
    const slope = Math.atan((ZN - ZS) / (Y1 - Y0)), len = Math.hypot(Y1 - Y0, ZN - ZS) + 0.6, g = new T.BoxGeometry(X1 - X0 + 0.6, len, 0.12); g.rotateX(slope); g.translate((X0 + X1) / 2, (Y0 + Y1) / 2, (ZS + ZN) / 2 + 0.06 + 0.002);
    t.geo('roofing', g);
    t.box('roofing', (X0 + X1) / 2, Y1 + 0.3 - 0.0, ZN + 0.06 + 0.06 * Math.cos(slope) + 0.3 * Math.sin(slope) - 0.03, X1 - X0 + 0.6, 0.02, 0.08);   // the drip edge at the high side
    // the door: a steel leaf in the opening, hinged at its south jamb, opening outwards (a dynamic part: pool.js turns it with the state of the plant house)
    const leaf = t.part('door', mat('doorsteel'), new T.BoxGeometry(0.04, DY1 - DY0 - 0.01, DOOR_TOP - SILL - 0.005).translate(0, (DY1 - DY0) / 2, (DOOR_TOP - SILL) / 2), X1 - 0.05, DY0, SILL + 0.002);
    leaf.userData.door = true;
    t.box('chrome', X1 + 0.005, DY1 - 0.1, 0.55, 0.03, 0.12, 0.03);
    // what the walker stands on and cannot pass (step-walk.js): the floor 0.75 m under the terrain, the two steps, the walls with the doorway
    if (h.app.walkSurfaces) h.app.walkSurfaces.set('plant-house', [
      { id: 'plant-house-floor', box: [X0 + WALL, Y0 + WALL, X1 - WALL, Y1 - WALL], z: FZ, carve: true },
      ...STEPS.map(([xa, xb, top], i) => ({ id: 'plant-house-step-' + (i + 1), box: [xa, DY0, xb, DY1], z: top })),
      { id: 'plant-house-wall-w', box: [X0, Y0, X0 + WALL, Y1], z: 0, solid: true }, { id: 'plant-house-wall-s', box: [X0, Y0, X1, Y0 + WALL], z: 0, solid: true }, { id: 'plant-house-wall-n', box: [X0, Y1 - WALL, X1, Y1], z: 0, solid: true },
      { id: 'plant-house-wall-e1', box: [X1 - WALL, Y0, X1, DY0], z: 0, solid: true }, { id: 'plant-house-wall-e2', box: [X1 - WALL, DY1, X1, Y1], z: 0, solid: true },
    ]);
    // the door leaf: a wall in the doorway while the plant house is closed, nothing once it stands open (it swings out along the south jamb, against the wall)
    if (h.app.walkSurfaces && h.app.on) {
      const W_ = h.app.walkSurfaces, door = { id: 'plant-house-door', box: [X1 - WALL, DY0, X1, DY1], z: 0, solid: true, group: 'plant-house-door' };
      const sync = () => { let st = 'closed'; try { st = h.app.getState('plant-house'); } catch { /* closed */ } const has = W_.list.some(q => q.id === door.id); if (st === 'open' && has) W_.remove(door.id); else if (st !== 'open' && !has) W_.add({ ...door }); };
      sync(); h.app.on('state', e => { if (e && e.id === 'plant-house') sync(); }); h.app.on('reset', sync);
    }
  };
  BUILD['pool-grille'] = (k, n) => {   // on the outside of the north wall: a frame with four louvres
    const t = tools(k, n), x = n.p[0], z = n.p[2];
    t.box('ctrlbox', x, -6.65, z, 0.22, 0.02, 0.22); for (let i = 0; i < 4; i++) t.box('graphite', x, -6.638, z - 0.075 + i * 0.05, 0.18, 0.012, 0.014); t.box('dark', x, -6.7, z, 0.18, 0.1, 0.18);
  };

  // ---------------------------------------------------------------- the plumbing in the plant house
  const valveBody = (k, n, t, vert) => {
    const [x, y, z] = n.p; t.cyl('pvcgrey', 'y', x, y, z, 0.034, 0.17); t.sph('pvcgrey', x, y, z, 0.048); t.cyl('pvcgrey', 'z', x, y, z + 0.05, 0.016, 0.06);
    const lever = t.part('lever', mat('blue'), new T.BoxGeometry(0.018, 0.1, 0.018), x, y, z + 0.09); lever.userData.rotates = true;
  };
  BUILD['pool-valve'] = (k, n) => valveBody(k, n, tools(k, n));
  BUILD['pool-manifold'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p;
    if (n.id === 'pool-waste-tee') { t.under(() => { t.cyl('pvcgrey', 'x', x, y, z, 0.04, 0.3); t.cyl('pvcgrey', 'y', x, y - 0.1, z, 0.04, 0.2); t.sph('pvcgrey', x, y, z, 0.05); }); return; }
    const L = n.size ? Math.max(n.size[0], n.size[1]) : 0.5, buried = z < -0.6;
    const draw = () => { t.cyl('pvc', 'x', x, y, z, 0.037, L); for (const dx of [-L / 2 + 0.04, 0, L / 2 - 0.04]) t.cyl('pvc', 'y', x + dx, y - 0.06, z, 0.035, 0.12); };
    if (buried) t.under(draw); else draw();
  };
  BUILD['pool-backflow'] = (k, n, D) => { BUILD['backflow-valve'](k, n, D); if (k.dyn.lever) k.dyn.lever.userData.rotates = true; };
  BUILD['pool-autofill-valve'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p;
    t.cyl('brass', 'y', x, y, z, 0.021, 0.14); t.cyl('brass', 'z', x, y, z + 0.03, 0.035, 0.07); t.cyl('black', 'z', x, y, z + 0.1, 0.028, 0.07); t.box('dark', x, y, z + 0.145, 0.04, 0.03, 0.02);
    t.part('lamp', lampMat('#58e07a'), new T.SphereGeometry(0.007, 8, 6), x + 0.03, y, z + 0.12);
  };
  BUILD['pool-pump'] = (k, n) => {   // a motor with fan cowl, a pump housing, the strainer pot with its clear lid on the suction side (south), flooded
    const t = tools(k, n), [x, y, z] = n.p;
    t.box('graphite', x, y, FZ + 0.02, 0.22, 0.46, 0.04); t.cyl('pumpblue', 'y', x, y + 0.08, z + 0.02, 0.115, 0.3, 0.115, 18); t.cyl('pumpblue', 'y', x, y + 0.255, z + 0.02, 0.095, 0.05); t.cyl('dark', 'y', x, y + 0.29, z + 0.02, 0.1, 0.03);
    t.cyl('pumpblue', 'y', x, y - 0.12, z, 0.085, 0.14); t.cyl('pvc', 'z', x, y - 0.17, z + 0.12, 0.09, 0.1); t.cyl('glass', 'z', x, y - 0.17, z + 0.19, 0.092, 0.04); t.cyl('pvcgrey', 'z', x, y - 0.17, z + 0.215, 0.03, 0.014);
    t.box('dark', x + 0.1, y + 0.12, z + 0.13, 0.04, 0.08, 0.06); t.cyl('pvc', 'x', x + 0.12, y - 0.1, z + 0.02, 0.025, 0.12);   // the terminal box, the outlet to the filter
    t.part('lamp', lampMat('#66e08a'), new T.SphereGeometry(0.008, 8, 6), x + 0.115, y + 0.12, z + 0.13);
  };
  BUILD['pool-filter'] = (k, n) => {   // a sand filter 650 mm: the vessel, the dome, the base ring, the side manifold, the gauge on its east side with a needle that follows the pressure
    const t = tools(k, n), [x, y, z] = n.p, R = 0.325;
    t.cyl('filterblue', 'z', x, y, z - 0.07, R, 0.74, R, 24); t.sph('filterblue', x, y, z + 0.3, R, 1, 1, 0.42); t.cyl('graphite', 'z', x, y, FZ + 0.03, R + 0.02, 0.06, R + 0.02, 24);
    t.cyl('pvc', 'z', x, y, 0.22, 0.07, 0.04); t.cyl('pvc', 'x', x + R + 0.04, y + 0.12, -0.55, 0.026, 0.1); t.cyl('pvc', 'x', x - R - 0.04, y + 0.12, -0.55, 0.026, 0.1);
    const gx = x + R + 0.012, gz = 0.0;   // the gauge: a white face on a chrome ring, facing east
    t.cyl('chrome', 'x', gx, y, gz, 0.05, 0.02); t.cyl('white', 'x', gx + 0.011, y, gz, 0.043, 0.004); t.cyl('red', 'x', gx + 0.014, y, gz, 0.004, 0.003);
    for (let i = 0; i <= 8; i++) { const a = gaugeAngle(i * GAUGE_MAX / 8); t.box('dark', gx + 0.014, y + Math.sin(a) * 0.036, gz + Math.cos(a) * 0.036, 0.003, 0.003 + (i % 2 ? 0 : 0.003), 0.008); }
    const nd2 = t.part('needle', mat('red'), new T.BoxGeometry(0.003, 0.003, 0.04).translate(0, 0, 0.016), gx + 0.0175, y, gz); nd2.userData.needle = true;
  };
  BUILD['pool-multiport'] = (k, n) => {   // the six-way valve on top of the filter: the body, a clear top with a sight, the handle that points to the position, the ring of labels
    const t = tools(k, n), [x, y, z] = n.p;
    t.cyl('pvcgrey', 'z', x, y, z, 0.09, 0.14, 0.09, 18); t.cyl('pvc', 'z', x, y, z + 0.09, 0.075, 0.04); t.cyl('glass', 'z', x, y, z + 0.115, 0.06, 0.012);
    for (const [a, c] of [[0, 'green'], [60, 'red'], [120, 'yellow'], [180, 'dark'], [240, 'blue'], [300, 'white']]) { const r = a * PI / 180; t.box(c, x + Math.sin(r) * 0.082, y + Math.cos(r) * 0.082, z + 0.01, 0.014, 0.014, 0.03); }
    const hg = mergeGeometries([nd(new T.BoxGeometry(0.03, 0.2, 0.024).translate(0, 0.07, 0)), nd(new T.CylinderGeometry(0.02, 0.02, 0.03, 10).rotateX(PI / 2).translate(0, 0.17, 0))]);
    const hd = t.part('handle', mat('red'), hg, x, y, z + 0.14); hd.userData.handle = true;
  };
  BUILD['pool-mp-port'] = (k, n) => { const t = tools(k, n), [x, y, z] = n.p, s = n.id === 'pool-mp-waste' ? -1 : 1; t.cyl('pvc', 'x', x + s * 0.03, y, z, 0.03, 0.14); t.cyl('pvcgrey', 'x', x + s * 0.1, y, z, 0.036, 0.02); };
  BUILD['pool-flow-switch'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p; t.cyl('pvc', 'y', x, y, z, 0.03, 0.2); t.box('dark', x, y, z + 0.05, 0.05, 0.06, 0.05); t.box('white', x, y, z + 0.095, 0.045, 0.045, 0.04);
    t.part('lamp', lampMat('#4cd964'), new T.SphereGeometry(0.007, 8, 6), x + 0.024, y, z + 0.1);
  };
  BUILD['pool-dosing-point'] = (k, n) => { const t = tools(k, n), [x, y, z] = n.p; t.cyl('pvc', 'y', x, y, z, 0.035, 0.16); t.cyl('brass', 'z', x, y, z + 0.05, 0.016, 0.06); t.cyl('canyellow', 'z', x, y, z + 0.09, 0.012, 0.03); };
  BUILD['pool-dosing-pump'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p, cl = n.id === 'pool-dosing-chlorine', can = cl ? 'canyellow' : 'canister', cx = 0.5625;
    t.box(can, cx, y, 0.19, 0.165, 0.27, 0.23); t.box('dark', cx, y, 0.325, 0.07, 0.07, 0.04); t.cyl('red', 'z', cx, y, 0.36, 0.028, 0.03); t.box(cl ? 'canyellow' : 'blue', cx + 0.04, y + 0.07, 0.1, 0.012, 0.1, 0.1);   // the canister with its cap and a label
    t.box('white', cx, y, 0.5, 0.15, 0.2, 0.2); t.box('graphite', cx + 0.082, y, 0.52, 0.012, 0.12, 0.08); t.cyl('dark', 'x', cx + 0.088, y + 0.07, 0.48, 0.012, 0.01);
    t.geo('dark', rodG([cx, y - 0.05, 0.37], [cx - 0.03, y - 0.05, 0.6], 0.004));   // the suction tube
    t.part('lamp', lampMat('#58e07a'), new T.SphereGeometry(0.008, 8, 6), cx + 0.09, y - 0.05, 0.55);
  };
  BUILD['pool-probe'] = (k, n) => {   // a flow cell on the return line with the probe in it
    const t = tools(k, n), [x, y, z] = n.p, ph = n.id === 'pool-probe-ph';
    t.box('pvc', x, y, z - 0.08, 0.08, 0.07, 0.07); t.cyl('steel', 'z', x, y, z, 0.013, 0.2); t.cyl(ph ? 'red' : 'blue', 'z', x, y, z + 0.105, 0.02, 0.025); t.cyl('dark', 'z', x, y, z + 0.13, 0.008, 0.03);
  };
  BUILD['pool-temp-sensor'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p;
    if (n.id === 'pool-sensor-air-temp') { for (let i = 0; i < 4; i++) t.cyl('shield', 'z', x + 0.04, y, z - 0.05 + i * 0.03, 0.05, 0.012); t.cyl('graphite', 'z', x + 0.04, y, z + 0.075, 0.03, 0.04); t.box('graphite', x + 0.005, y, z, 0.02, 0.05, 0.1); return; }
    t.cyl('steel', 'z', x, y, z, 0.01, 0.16); t.cyl('dark', 'z', x, y, z + 0.1, 0.018, 0.04); t.box('pvc', x, y, z - 0.07, 0.05, 0.05, 0.05);
  };
  BUILD['pool-level-sensor'] = (k, n) => { const t = tools(k, n), [x, y, z] = n.p; t.under(() => { t.cyl('steel', 'z', x, y, z - 0.1, 0.02, 0.4); t.cyl('white', 'z', x, y, z - 0.25, 0.035, 0.05); }); };
  BUILD['pool-heatpump'] = (k, n) => {   // a box 1.1 x 0.45 x 0.9 on a slab, round grille and a fan on its north face, a coil of louvres on the west side, the control panel on the east
    const t = tools(k, n), [x, y, z] = n.p, Y = y + 0.225, W = 1.1, Z0 = z - 0.45;
    t.box('poolconc', x, y, Z0 - 0.02, W + 0.3, 0.7, 0.04);
    t.box('hpgrey', x, y, z, W, 0.45, 0.9); t.box('graphite', x, y - 0.0, z + 0.455, W + 0.02, 0.47, 0.02);
    t.cyl('dark', 'y', x, Y + 0.0015, z + 0.02, 0.33, 0.003, 0.33, 24); t.cyl('graphite', 'y', x, Y + 0.012, z + 0.02, 0.34, 0.016, 0.34, 24);
    for (let i = 1; i <= 5; i++) t.cyl('metal', 'y', x, Y + 0.02, z + 0.02, 0.06 * i, 0.004, 0.06 * i, 24);
    for (let i = 0; i < 8; i++) t.box('louvre', x - W / 2 - 0.004, y, Z0 + 0.1 + i * 0.1, 0.008, 0.4, 0.012);
    t.box('dark', x + W / 2 + 0.003, y, z + 0.2, 0.006, 0.18, 0.12); t.box('red', x + W / 2 + 0.008, y + 0.05, z + 0.18, 0.004, 0.03, 0.02);
    const bl = []; for (let i = 0; i < 5; i++) bl.push(nd(new T.BoxGeometry(0.28, 0.006, 0.075).translate(0.17, 0, 0).rotateY(i * 2 * PI / 5).rotateX(0.0)));
    // the fan: five blades in the plane of the grille (axis y), a dynamic part spinning about the axis
    const fan = t.part('fan', mat('metal'), mergeGeometries(bl), x, Y + 0.0, z + 0.02); fan.userData.fan = true;
    t.cyl('graphite', 'y', x, Y + 0.0, z + 0.02, 0.035, 0.02);
    t.part('lamp', lampMat('#5ae07a'), new T.SphereGeometry(0.008, 8, 6), x + W / 2 + 0.012, y + 0.05, z + 0.24);
  };
  BUILD['pool-subboard'] = (k, n) => {   // an open IP44 cabinet on the north wall: a back plate and a frame, the seven breakers inside
    const t = tools(k, n), [x, y, z] = n.p, W = 0.5, H = 0.4, Y = -6.825;
    t.box('ctrlbox', x, Y - 0.01, z, W, 0.02, H); for (const sx of [-1, 1]) t.box('ctrlbox', x + sx * (W / 2 - 0.01), Y - 0.06, z, 0.02, 0.1, H); for (const sz of [-1, 1]) t.box('ctrlbox', x, Y - 0.06, z + sz * (H / 2 - 0.01), W, 0.1, 0.02);
    t.box('metal', x - 0.15, Y - 0.025, z - 0.15, 0.12, 0.012, 0.02); t.box('greenyellow', x + 0.15, Y - 0.025, z - 0.15, 0.1, 0.012, 0.02); t.box('metal', x, Y - 0.025, z + 0.14, 0.4, 0.012, 0.01);
  };
  BUILD['pool-breaker'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p; t.box('white', x, y - 0.0, z, 0.05, 0.07, 0.095); t.box('sys', x, y - 0.036, z + 0.032, 0.04, 0.004, 0.01);
    const lv = t.part('lever', mat('dark'), new T.BoxGeometry(0.012, 0.026, 0.026), x, y - 0.04, z); lv.userData.zlever = true;
  };
  BUILD['pool-control'] = (k, n) => {   // a wall box facing the room with a screen: the mode, the water temperature, pH and redox (pool.js draws it)
    const t = tools(k, n), [x, y, z] = n.p;
    t.box('ctrlbox', x, y, z, 0.3, 0.1, 0.25); t.box('graphite', x, y - 0.052, z + 0.03, 0.22, 0.004, 0.13);
    for (let i = 0; i < 4; i++) t.cyl('dark', 'y', x - 0.09 + i * 0.06, y - 0.052, z - 0.085, 0.014, 0.006);
    const c = document.createElement('canvas'); c.width = 256; c.height = 136; const g = c.getContext('2d'); g.fillStyle = '#0d1b24'; g.fillRect(0, 0, 256, 136);
    const tx = new T.CanvasTexture(c); tx.colorSpace = T.SRGBColorSpace; tx.anisotropy = 4;
    const live = new T.MeshStandardMaterial({ color: '#ffffff', map: tx, roughness: 0.4 }), dead = live.clone(); dead.color.set('#777777');
    const g2 = new T.PlaneGeometry(0.2, 0.106); g2.rotateX(PI / 2);   // faces -y (into the room)
    const sc = t.part('screen', { live, dead }, g2, x, y - 0.0546, z + 0.03); sc.userData.canvas = c; sc.userData.tex = tx;
  };
  BUILD['pool-transformer'] = (k, n) => { const t = tools(k, n), [x, y, z] = n.p; t.box('graphite', x, y, z, 0.2, 0.1, 0.2); t.box('yellow', x, y - 0.052, z + 0.03, 0.12, 0.004, 0.05); t.box('dark', x, y - 0.05, z - 0.07, 0.15, 0.01, 0.03); };
  BUILD['pool-socket'] = (k, n) => { const t = tools(k, n), [x, y, z] = n.p; t.box('ctrlbox', x, y - 0.0, z, 0.09, 0.05, 0.09); t.cyl('white', 'y', x, y - 0.027, z, 0.03, 0.006); t.box('dark', x - 0.01, y - 0.031, z, 0.006, 0.004, 0.012); t.box('dark', x + 0.01, y - 0.031, z, 0.006, 0.004, 0.012); t.box('blue', x, y - 0.03, z + 0.04, 0.07, 0.004, 0.012); };
  BUILD['pool-floor-drain'] = (k, n) => { const t = tools(k, n), [x, y] = n.p; t.cyl('grate', 'z', x, y, FZ + 0.004, 0.065, 0.008); t.cyl('dark', 'z', x, y, FZ + 0.009, 0.045, 0.002); t.cyl('steel', 'z', x, y, FZ + 0.0012, 0.07, 0.003); };
  BUILD['pool-gully'] = (k, n) => {   // a gully with a 100 mm air gap at the house sewer connection (below the lawn)
    const t = tools(k, n), [x, y, z] = n.p; const g = h.app.groundZ(x, y);   // the grate lies flush with the drawn ground, the shaft comes up to it
    t.under(() => { t.box('poolconc', x, y, z - 0.1, 0.34, 0.34, 0.3); t.cyl('pvcgrey', 'z', x, y, (z - 0.03 + g) / 2, 0.09, g - (z - 0.03)); t.cyl('pvc', 'y', x, y - 0.25, z - 0.1, 0.04, 0.3); });
    t.box('grate', x, y, g - 0.006, 0.3, 0.3, 0.012);   // the grate is what shows at the surface
  };
}
