// The things of the house water reservoir (data 2026-12-07, `reservoir`): DESIGNED, typical values, no brands. The drawings of its node types from three.js primitives, at true
// size, at the points of the data (the boxes of the nodes): the PE tank (a translucent cylinder with a water column that follows res-level), the float valve on its lid (arm and
// ball follow the water), the valves of the set (a ball valve along the pipe, its lever turns with the state), the booster pump (a vertical multistage pump with a green lamp and
// a red trip lamp), the check valve, the diaphragm pressure vessel and the pressure switch on its top. installReservoir() is called by fixtures.js with its kit.
// Everything is modelled in WORLD axes and converted to the node's frame (x = its `dir`, y = across, z = up), like fixtures-basement.js; the types are EXACT (systems.js place()).
// What moves is a `dynamic` part, posed by reservoir.js: the water of the tank ('level', scaled in z from the tank floor), the float valve's ball and rod, the pump's trip lamp.
import * as THREE from 'three';
import { EXACT, LIT, GLOW } from './fixtures-things.js';

const T = THREE, PI = Math.PI;
export const RESERVOIR_TYPES = ['reservoir-tank', 'float-valve', 'booster-pump', 'pressure-vessel', 'pressure-switch'];
export const TANK_WATER_R = 0.495;   // the inside radius 0.50 m of the data (1.00 m inside diameter) less a 5 mm gap to the shell

export function installReservoir(h) {
  const { BUILD, PAL, mat, lampMat } = h;
  for (const ty of RESERVOIR_TYPES) EXACT.add(ty);
  Object.assign(LIT, { 'booster-pump': s => s === 'on' });
  Object.assign(GLOW, { 'booster-pump': 1.5 });
  Object.assign(PAL, {
    reslid: ['#1f5f8f', 0.55, 0.05], resband: ['#235a8a', 0.55, 0.05], resvessel: ['#2d62b8', 0.42, 0.15], resswitch: ['#6c7a86', 0.5, 0.2], respump: ['#2b6fb3', 0.45, 0.2], resfloat: ['#e8863a', 0.5, 0], resmark: ['#e9eef2', 0.5, 0], restrip: ['#e5372c', 0.4, 0],
  });
  const glassy = (color, opacity) => { const m = new T.MeshStandardMaterial({ color, roughness: 0.12, metalness: 0, transparent: true, opacity, depthWrite: false }), d = m.clone(); d.color.set('#8a949c'); return { live: m, dead: d }; };
  const SHELL = glassy('#cfe1ee', 0.26), WATER = glassy('#2f93c9', 0.55);   // the PE shell is translucent; the water in it is a blue column
  const frame = n => {
    const d = n.dir || [1, 0], c = Math.round(d[0]), s = Math.round(d[1]), p = n.p, yaw = Math.atan2(s, c);
    return { L: (x, y, z) => { const dx = x - p[0], dy = y - p[1]; return [dx * c + dy * s, -dx * s + dy * c, z - p[2]]; }, toLocal: g => { g.translate(-p[0], -p[1], -p[2]); g.rotateZ(-yaw); return g; }, rotLocal: g => { g.rotateZ(-yaw); return g; } };
  };
  const tools = (k, n) => {
    const F = frame(n), P = m => (typeof m === 'string' ? mat(m, k.sys) : m), o = {};
    o.box = (m, cx, cy, cz, sx, sy, sz) => k.put(P(m), F.toLocal(new T.BoxGeometry(sx, sy, sz).translate(cx, cy, cz)));
    o.cyl = (m, axis, cx, cy, cz, r, len, r2 = r, seg = 16) => { const g = new T.CylinderGeometry(r2, r, len, seg); if (axis === 'x') g.rotateZ(PI / 2); else if (axis === 'z') g.rotateX(PI / 2); k.put(P(m), F.toLocal(g.translate(cx, cy, cz))); };
    o.sph = (m, cx, cy, cz, r, sz = 1) => { const g = new T.SphereGeometry(r, 14, 10); g.scale(1, 1, sz); k.put(P(m), F.toLocal(g.translate(cx, cy, cz))); };
    o.part = (name, pair, g, cx, cy, cz) => { F.rotLocal(g); const [x, y, z] = F.L(cx, cy, cz); const m = k.part(name, P(pair), g, x, y, z); m.userData.dynamic = true; return m; };   // geometry in WORLD axes around its pivot (cx, cy, cz)
    return o;
  };

  // ---------- the tank ----------
  BUILD['reservoir-tank'] = (k, n, D) => {
    const t = tools(k, n), [x, y] = n.p, b = n.box, r = (b[3] - b[0]) / 2, z0 = b[2], z1 = b[5], plinth = 0.05, zf = z0 + plinth, lid = 0.04, span = (n.props && n.props.usableHeightM) || 1.2732;
    t.cyl('graphite', 'z', x, y, z0 + plinth / 2, r - 0.02, plinth, r - 0.02, 36);   // the plinth: the body (first piece)
    t.cyl(SHELL, 'z', x, y, (zf + z1 - lid) / 2, r, z1 - lid - zf, r, 44);          // the PE wall, translucent
    t.cyl('reslid', 'z', x, y, z1 - lid / 2, r - 0.03, lid, r - 0.03, 36);          // the lid
    for (const f of [0.18, 0.5, 0.82]) t.cyl('resband', 'z', x, y, zf + (z1 - lid - zf) * f, r + 0.003, 0.03, r + 0.003, 44);   // three moulded bands
    for (let i = 1; i <= 4; i++) { const zz = zf + span * i / 4; t.box('resmark', x, y + r + 0.002, zz, 0.07, 0.004, 0.012); }   // the scale on the aisle side: 250, 500, 750, 1000 l
    t.cyl('pvcgrey', 'x', x + r - 0.04, y, -2.86, 0.02, 0.08); t.cyl('pvcgrey', 'x', x - r + 0.05, y + 0.08, n.props && n.props.overflowZ != null ? n.props.overflowZ : -1.667, 0.03, 0.1);   // the suction outlet and the overflow elbow
    t.cyl('brass', 'x', x - r + 0.04, y - 0.08, -2.9, 0.012, 0.08);   // the drain outlet
    const g = new T.CylinderGeometry(TANK_WATER_R, TANK_WATER_R, 1, 40); g.rotateX(PI / 2); g.translate(0, 0, 0.5);
    const lv = t.part('level', WATER, g, x, y, zf); lv.userData.span = span; lv.scale.z = span;   // full at rest (res-level 1000 l); reservoir.js poses it
    k.hitSpec = { at: [0, 0, 0], size: [r * 1.41, r * 1.41, z1 - z0] };   // the click box is the square inside the round tank: the corners of a box round it would hide the valves next to it
  };

  // ---------- the float valve on the lid: body and inlet above, a rod and a ball inside that follow the water ----------
  BUILD['float-valve'] = (k, n) => {
    const t = tools(k, n), [x, y, z] = n.p, b = n.box, zb = b[2];
    t.cyl('brass', 'z', x, y, zb + 0.04, 0.026, 0.08, 0.026, 16); t.cyl('brass', 'z', x, y, zb + 0.095, 0.034, 0.03, 0.034, 16);   // the body and its cap
    t.cyl('brass', 'x', x + 0.03, y, z, 0.016, 0.06);                                                                           // the inlet from the east (the pipe arrives at x + 0.05)
    t.cyl('pvcgrey', 'z', x, y, zb - 0.01, 0.02, 0.02);                                                                         // the discharge nozzle through the lid, an air gap above the overflow
    const rod = new T.CylinderGeometry(0.004, 0.004, 1, 6); rod.rotateX(PI / 2); rod.translate(0, 0, 0.5);
    const ball = new T.SphereGeometry(0.065, 14, 10);
    const r = t.part('rod', 'steel', rod, x + 0.0, y, zb - 0.08), bl = t.part('ball', 'resfloat', ball, x, y, zb - 0.2);
    r.userData.top = zb - 0.08; bl.userData.top = zb - 0.08; r.userData.baseZ = n.p[2]; bl.userData.baseZ = n.p[2];
    k.hitSpec = { at: [0, 0, 0], size: [0.12, 0.12, 0.14] };   // the click box is the valve body, not the rod and the ball under the lid
  };

  // ---------- the valves of the set: a ball valve along the pipe (x), its lever lies along the pipe when open and turns across it when closed; the bypass valve in the hall stands on a vertical pipe ----------
  const v1 = BUILD.valve;
  BUILD.valve = (k, n, D) => {
    if (n.system !== 'reservoir') return v1(k, n, D);
    const t = tools(k, n), [x, y, z] = n.p, vertical = n.id === 'res-bypass-valve', dn = (n.props && n.props.dn) || 25, r = dn >= 25 ? 0.021 : 0.016;
    if (vertical) {
      t.cyl('brass', 'z', x, y, z, r, 0.09); t.sph('brass', x, y, z, 0.03); t.cyl('brass', 'z', x + 0.0, y, z, 0.027, 0.02); t.cyl('brass', 'x', x + 0.03, y, z, 0.009, 0.03);
      const lv = t.part('lever', 'bluecap', new T.BoxGeometry(0.1, 0.014, 0.014), x + 0.075, y, z); lv.userData.rotates = true;
      return;
    }
    t.cyl('brass', 'x', x, y, z, r, 0.06); t.sph('brass', x, y, z, 0.03); t.cyl('brass', 'z', x, y, z + 0.035, 0.009, 0.04);
    const lv = t.part('lever', 'bluecap', new T.BoxGeometry(0.1, 0.014, 0.014), x, y, z + 0.058); lv.userData.rotates = true;
  };
  // ---------- the check valve along the pipe (x) ----------
  const c1 = BUILD['check-valve'];
  BUILD['check-valve'] = (k, n, D) => {
    if (n.system !== 'reservoir') return c1(k, n, D);
    const t = tools(k, n), [x, y, z] = n.p;
    t.cyl('brass', 'x', x, y, z, 0.021, 0.1); t.cyl('brass', 'x', x, y, z, 0.027, 0.03); t.cyl('dark', 'z', x, y, z + 0.03, 0.01, 0.012);
    t.box('dark', x + 0.03, y, z + 0.03, 0.02, 0.006, 0.004);   // the arrow: the flow goes east
  };

  // ---------- the booster pump: a vertical multistage pump on a base plate, the motor on it, the suction from the west and the discharge to the east ----------
  BUILD['booster-pump'] = (k, n) => {
    const t = tools(k, n), b = n.box, x = (b[0] + b[3]) / 2, y = (b[1] + b[4]) / 2, z0 = b[2], zp = n.p[2];
    t.box('graphite', x, y, z0 + 0.015, b[3] - b[0], b[4] - b[1], 0.03);                          // the base plate: the body
    t.cyl('steel', 'z', x, y, z0 + 0.03 + 0.075, 0.075, 0.15, 0.075, 20);                           // the stages
    t.cyl('respump', 'z', x, y, z0 + 0.18 + 0.045, 0.09, 0.09, 0.09, 20);                           // the motor, up to the top of the box
    t.cyl('steel', 'x', x - 0.1, y, zp, 0.02, 0.2); t.cyl('steel', 'x', x + 0.1, y, zp, 0.02, 0.2);   // suction (west) and discharge (east) stubs at the pipes' height
    t.box('dark', x, y + 0.092, z0 + 0.23, 0.07, 0.05, 0.04);                                      // the terminal box with the protection relay
    t.part('lamp', lampMat('#66e08a'), new T.SphereGeometry(0.009, 8, 6), x - 0.02, y + 0.12, z0 + 0.235);
    t.part('trip', 'restrip', new T.SphereGeometry(0.011, 8, 6), x + 0.02, y + 0.12, z0 + 0.235);
  };

  // ---------- the diaphragm pressure vessel ----------
  BUILD['pressure-vessel'] = (k, n) => {
    const t = tools(k, n), b = n.box, x = (b[0] + b[3]) / 2, y = (b[1] + b[4]) / 2, z0 = b[2], z1 = b[5], r = (b[3] - b[0]) / 2, dome = 0.07;
    t.cyl('graphite', 'z', x, y, z0 + 0.015, r - 0.02, 0.03, r - 0.02, 24);                         // the stand ring: the body
    t.cyl('resvessel', 'z', x, y, (z0 + 0.03 + z1 - dome) / 2, r, z1 - dome - z0 - 0.03, r, 28);
    t.sph('resvessel', x, y, z1 - dome, r, dome / r);
    t.cyl('brass', 'x', x - r - 0.004, y, -2.86, 0.02, 0.016); t.cyl('brass', 'x', x + r + 0.004, y, -2.86, 0.02, 0.016);   // the connections the pipes arrive at (a tee under the vessel in the data's pipe)
    t.cyl('dark', 'z', x + r * 0.55, y, z1 - dome - 0.02, 0.012, 0.025);                            // the air valve of the pre-charge
  };

  // ---------- the pressure switch on the vessel top ----------
  BUILD['pressure-switch'] = (k, n) => {
    const t = tools(k, n), b = n.box, x = (b[0] + b[3]) / 2, y = (b[1] + b[4]) / 2, z0 = b[2];
    t.cyl('brass', 'z', x, y, z0 + 0.015, 0.014, 0.03);                                             // the connection into the vessel
    t.box('resswitch', x, y, z0 + 0.055, 0.06, 0.06, 0.05); t.box('dark', x, y, z0 + 0.084, 0.05, 0.05, 0.008);   // the housing and its cover
    t.box('dark', x + 0.036, y, z0 + 0.06, 0.012, 0.016, 0.016);                                    // the cable gland
  };
}
