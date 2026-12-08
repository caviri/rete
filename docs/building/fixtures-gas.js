// The drawings of the 2026-12-01 / 2026-12-02 things, from three.js primitives at the true size and at the points of the data: the propane installation (cylinder cabinet with a louvred
// door, two cylinders with a content band and a state tag, the changeover regulator with its two indicator windows, the wall sleeve, the entry valve, the solenoid valve, the thermal
// shut-off, the appliance socket, the four-burner hob with its knobs and burners with flames, the ignition module, the LPG detector), the extract hood's parts (chimney cover and
// bulkhead on the hood, make-up air flap with a moving blade, backdraught damper with its arm, wall sleeve, outlet louvre), the rainwater things (gutters, downpipe fittings, gullies,
// diverter, barrel with a level gauge, the buried soakaways, the chamber and the infiltration pit) and the TV coax box. fixtures.js calls installGas() with its kit; every builder
// takes the kit `k`, the node `n` and its size D = {w, d, h}; the frame is the one of fixtures.js (x along `dir` = out of the wall, y along the surface, z up).
// The moving parts are `dynamic` parts: dynGas(t, state, {refresh}) (called from things-live.js whenever the state or the live flag of a thing changes) poses them from the state and from
// HOOKS, which gas-live.js / rain-live.js fill (what burns, the content of a cylinder, the level of the barrel, the door of the cabinet): this file knows no simulation.
//   gasClipsGeometry(points, r): the pipe clips along a gas run (systems.js draws them with the run).
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { EXACT, poseDyn } from './fixtures-things.js';

const T = THREE, V = (a, b, c) => new T.Vector3(a, b, c), UPV = V(0, 1, 0), rad = d => d * Math.PI / 180;
export const GAS_TYPES = ['gas-cabinet-base', 'gas-cabinet', 'gas-cylinder', 'gas-regulator', 'gas-sleeve', 'gas-valve', 'gas-solenoid', 'gas-tae', 'gas-socket', 'gas-hob', 'gas-burner', 'gas-ignition', 'gas-detector',
  'coax-box', 'rain-gutter', 'rain-downpipe', 'rain-gully', 'rain-splash-block', 'rain-diverter', 'rain-barrel', 'rain-soakaway', 'rain-chamber', 'rain-infiltration', 'makeup-air-flap', 'backdraft-damper', 'exhaust-outlet', 'duct-sleeve', 'cooker-hood'];
for (const ty of GAS_TYPES) EXACT.add(ty);   // drawn exactly at the point of the data (systems.js place())
export const BURNER_R = { rapid: 0.058, 'semi-rapid': 0.044, auxiliary: 0.03 };   // outer ring of the burner by kind (hint of the data: flame rings 0.12 / 0.09 / 0.06 m wide)
export const KNOB_ANGLE = { off: 0, low: rad(55), medium: rad(110), high: rad(165) };
export const FLAME_FRAC = { off: 0, low: 0.4, medium: 0.7, high: 1 };
export const HOODSTAGES = ['off', 'stage-1', 'stage-2', 'stage-3', 'boost'];
// what the live modules tell the drawings (filled by gas-live.js and rain-live.js)
export const HOOKS = {
  lit: () => false, flameScale: () => 1, cabinetOpen: false, content: () => 0.5, nightGlow: () => false, alarmBlink: () => true, hoodFlow: () => 0, flapOpen: () => 0, barrelL: () => 40, barrelMax: 250,
  splash: () => SPLASH_DRY,   // 2026-12-04: {wet, flow} of a splash block, 0 to 1 each (rain-live.js): flow = the water of its downpipe leaves there now, wet = how wet the block and the gravel in front of it are
};
const SPLASH_DRY = { wet: 0, flow: 0 };

const nd = g => { g = g.index ? g.toNonIndexed() : g; if (g.attributes.uv) g.deleteAttribute('uv'); return g; };
const merge = list => mergeGeometries(list.map(nd), false);
function rodGeo(a, b, r, seg = 8) { const d = b.clone().sub(a), L = d.length(); const g = new T.CylinderGeometry(r, r, L, seg); g.applyQuaternion(new T.Quaternion().setFromUnitVectors(UPV, d.normalize())); const m = a.clone().add(b).multiplyScalar(0.5); g.translate(m.x, m.y, m.z); return g; }
const boxG = (dx, dy, dz, x = 0, y = 0, z = 0) => { const g = new T.BoxGeometry(dx, dy, dz); g.translate(x, y, z); return g; };

// pipe clips: a short band round the pipe and a wall tab, every `every` m along the run (the run's own corners get one each)
export function gasClipsGeometry(pts, r, every = 0.55) {
  const gs = [];
  const clip = (p, d) => {
    const b = new T.CylinderGeometry(r * 1.32, r * 1.32, 0.02, 10); b.applyQuaternion(new T.Quaternion().setFromUnitVectors(UPV, d)); b.translate(p.x, p.y, p.z); gs.push(b);
    const side = Math.abs(d.z) > 0.9 ? V(1, 0, 0) : V(0, 0, 1), tab = boxG(0.012, 0.012, 0.012); tab.translate(side.x * r * 1.5, side.y * r * 1.5, side.z * r * 1.5); tab.translate(p.x, p.y, p.z); gs.push(tab);
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], len = a.distanceTo(b); if (len < 0.2) continue;
    const d = b.clone().sub(a).normalize(), n = Math.max(1, Math.round(len / every));
    for (let j = 0; j < n; j++) clip(a.clone().addScaledVector(d, len * (j + 0.5) / n), d);
  }
  return gs.length ? merge(gs) : null;
}

export function installGas(h) {
  const { BUILD, PAL, mat, lampMat } = h;
  Object.assign(PAL, {
    gascab: ['#9aa3a8', 0.5, 0.45], cylblue: ['#b3c4d2', 0.45, 0.25], castiron: ['#2a2b2e', 0.6, 0.5], hobss: ['#363a40', 0.4, 0.5], gcopper: ['#b87333', 0.35, 0.9], hosebk: ['#17181b', 0.8, 0],
    ssteel: ['#c3c8cc', 0.3, 0.9], gzinc: ['#7d848a', 0.5, 0.7], gtimber: ['#5f4b36', 0.8, 0], ggraphite: ['#3a3d42', 0.6, 0.3], ggravel: ['#8c8b85', 0.95, 0], gwater: ['#3f8fe0', 0.2, 0], gdark: ['#23262c', 0.6, 0.1],
    gplastic: ['#d9d7cf', 0.55, 0], gtile: ['#c7c9c4', 0.9, 0], ggalv: ['#a9b0b6', 0.45, 0.7], gcoil: ['#1c1d20', 0.5, 0.3], gconc: ['#b4b3ad', 0.92, 0], gconcd: ['#9a9993', 0.95, 0],
  });
  // a part that moves: its geometry is relative to its pivot, which is where the mesh sits (batch.js poses it again when the mesh's matrix changes)
  const pivotPart = (k, name, pair, g, pivot = V(0, 0, 0)) => { const m = k.part(name, pair, nd(g), pivot.x, pivot.y, pivot.z); m.userData.dynamic = true; return m; };
  const loc = (n, b) => { const th = n.dir ? Math.atan2(n.dir[1], n.dir[0]) : 0, dx = b.p[0] - n.p[0], dy = b.p[1] - n.p[1]; return { lx: dx * Math.cos(th) + dy * Math.sin(th), ly: -dx * Math.sin(th) + dy * Math.cos(th) }; };   // a node's point in the local frame of another
  const lamp = (k, name, col, x, y, z, r = 0.007) => k.part(name, lampMat(col), new T.SphereGeometry(r, 8, 6), x, y, z);

  // ---------- the cylinder cabinet ----------
  BUILD['gas-cabinet-base'] = (k, n, D) => { k.box('gtile', D.d, D.w, D.h); k.box('ggravel', D.d * 0.96, D.w * 0.96, 0.004, 0, 0, D.h / 2 + 0.002); };
  BUILD['gas-cabinet'] = (k, n, D) => {
    const t = 0.02, W = D.w, Dp = D.d, H = D.h;
    k.box('gascab', t, W, H, -Dp / 2 + t / 2); k.box('gascab', Dp, t, H, 0, W / 2 - t / 2); k.box('gascab', Dp, t, H, 0, -W / 2 + t / 2); k.box('gascab', Dp, W, t, 0, 0, -H / 2 + t / 2);
    k.box('gascab', Dp + 0.03, W + 0.03, t, 0.012, 0, H / 2 + t / 2); k.box('ggraphite', Dp - 0.04, W - 0.04, 0.006, 0, 0, -H / 2 + t + 0.003);   // the roof of the cabinet overhangs a little; the floor is dark
    // the door: a panel hinged at the west edge (the south wall's x grows to the east; local y = +x here) that swings out; a louvre field at the top and one at the bottom (the ventilation openings)
    const dx = Dp / 2 - 0.006, hy = -W / 2 + 0.004, parts = [boxG(0.012, W - 0.01, H - 0.01, 0, (W - 0.01) / 2, 0)];
    for (const zc of [H / 2 - 0.14, -H / 2 + 0.14]) for (let i = 0; i < 5; i++) parts.push(boxG(0.022, W * 0.7, 0.012, 0.012, (W - 0.01) / 2, zc + (i - 2) * 0.03));
    parts.push(boxG(0.02, 0.05, 0.07, 0.014, W - 0.06, 0), boxG(0.026, 0.018, 0.018, 0.02, W - 0.06, 0.05));   // the lock plate and the hasp
    pivotPart(k, 'door', mat('gascab'), merge(parts), V(dx, hy, 0));
  };
  // ---------- a cylinder: foot ring, body, dome, collar, valve; a content band and a tag ----------
  BUILD['gas-cylinder'] = (k, n, D) => {
    const r = D.w / 2, H = D.h, z0 = -H / 2;
    k.cyl('gzinc', r * 0.84, 0.05, 'z', 0, 0, z0 + 0.025); k.cyl('cylblue', r, H * 0.72, 'z', 0, 0, z0 + 0.05 + H * 0.36); k.sph('cylblue', r, 0, 0, z0 + 0.05 + H * 0.72, 1, 1, 0.5);
    k.cyl('gzinc', 0.055, 0.04, 'z', 0, 0, H / 2 - 0.045); k.cyl('gcopper', 0.018, 0.05, 'z', 0, 0, H / 2 - 0.005); k.cyl('ssteel', 0.012, 0.03, 'x', 0.02, 0, H / 2 + 0.01); k.cyl('red', 0.026, 0.012, 'z', 0, 0, H / 2 + 0.03);
    k.box('gdark', 0.006, 0.05, H * 0.62, r + 0.001, 0, z0 + 0.05 + H * 0.36);   // the dark channel of the content band
    const band = pivotPart(k, 'level', mat('yellow'), boxG(0.008, 0.036, 1, 0, 0, 0.5), V(r + 0.003, 0, z0 + 0.1));   // the band grows from the bottom: scale.z = content / capacity x the band height
    band.userData.bandH = H * 0.58; band.userData.z0 = z0 + 0.1;
    lamp(k, 'tagOn', '#35e07a', r + 0.004, 0.07, H * 0.18, 0.011); lamp(k, 'tagOff', '#e0453a', r + 0.004, 0.07, H * 0.18 - 0.032, 0.011);
  };
  // ---------- the changeover regulator, two indicator windows, pigtail nipples ----------
  BUILD['gas-regulator'] = (k, n, D) => {
    k.box('sys', D.d, D.w, D.h); k.box('gdark', 0.006, D.w * 0.9, D.h * 0.4, D.d / 2 + 0.003, 0, D.h * 0.16); k.box('gzinc', 0.014, D.w * 0.2, D.h * 0.3, D.d / 2 + 0.007, D.w * 0.36, -D.h * 0.22);
    for (const s of [-1, 1]) { k.cyl('gcopper', 0.011, 0.045, 'z', -0.005, s * D.w * 0.22, -D.h / 2 - 0.02); k.cyl('ssteel', 0.016, 0.014, 'z', -0.005, s * D.w * 0.22, -D.h / 2 - 0.047); }   // the inlets of the two pigtails
    k.cyl('gcopper', 0.012, 0.05, 'x', -D.d / 2 - 0.02, 0, 0); k.cyl('ggraphite', 0.026, 0.01, 'x', -D.d / 2 - 0.005, 0, 0);   // the outlet to the pipe through the wall
    k.torus('ssteel', 0.021, 0.004, 'x', D.d / 2 + 0.007, -D.w * 0.22, D.h * 0.16); k.torus('ssteel', 0.021, 0.004, 'x', D.d / 2 + 0.007, D.w * 0.22, D.h * 0.16);
    lamp(k, 'ledA', '#35e07a', D.d / 2 + 0.01, -D.w * 0.22, D.h * 0.16, 0.017); lamp(k, 'ledB', '#e0453a', D.d / 2 + 0.01, D.w * 0.22, D.h * 0.16, 0.017);
  };
  BUILD['gas-sleeve'] = (k, n, D) => {
    const L = Math.max(D.w, D.d, D.h), r = Math.min(D.w, D.d, D.h) * 0.43;
    k.cyl('ssteel', r, L, 'x'); k.cyl('ggraphite', r * 1.7, 0.012, 'x', L / 2 - 0.006); k.cyl('ggraphite', r * 1.7, 0.012, 'x', -L / 2 + 0.006); k.cyl('gtile', r * 1.25, 0.03, 'x', L / 2 - 0.02);
  };
  // the yellow ball valve of the pipe and the quarter-turn valve of the socket: the lever lies along the pipe when open, across it when closed (systems.js turns `rotates` levers by the state)
  const ballValve = (k, along) => {
    k.cyl('sys', 0.017, 0.1, along); k.sph('gcopper', 0.03, 0, 0, 0); k.cyl('gcopper', 0.011, 0.05, 'z', 0, 0, 0.04); k.box('sys', 0.012, 0.02, 0.012, 0, 0, 0.028);
    const m = k.part('lever', mat('red'), nd(new T.BoxGeometry(along === 'x' ? 0.1 : 0.014, along === 'x' ? 0.014 : 0.1, 0.014)), 0, 0, 0.07); m.userData.rotates = true;
  };
  BUILD['gas-valve'] = (k) => ballValve(k, 'x');
  BUILD['gas-solenoid'] = (k, n, D) => {
    k.cyl('gcopper', 0.021, 0.1, 'y'); k.cyl('sys', 0.03, 0.05, 'z', 0, 0, 0.04); k.box('gcoil', 0.05, 0.05, 0.065, 0, 0, 0.083); k.cyl('red', 0.012, 0.012, 'z', 0, 0, 0.123); k.box('ssteel', 0.01, 0.052, 0.004, 0.0, 0, 0.115);
    lamp(k, 'ledOpen', '#35e07a', 0.026, 0, 0.085, 0.007); lamp(k, 'ledShut', '#e0453a', 0.026, 0.02, 0.085, 0.007);
  };
  BUILD['gas-tae'] = (k) => {
    k.cyl('gcopper', 0.02, 0.07, 'z'); k.cyl('gcopper', 0.026, 0.02, 'z', 0, 0, 0.0); k.cyl('gcopper', 0.012, 0.05, 'x', 0.03); k.box('sys', 0.002, 0.036, 0.024, 0.026, 0, 0.034);
    const cap = k.part('cap', mat('red'), nd(new T.CylinderGeometry(0.014, 0.014, 0.022, 10).rotateZ(Math.PI / 2)), 0.062, 0, 0); cap.userData.dynamic = true;
  };
  BUILD['gas-socket'] = (k) => {
    k.cyl('gcopper', 0.014, 0.1, 'z'); k.cyl('gcopper', 0.026, 0.04, 'x', 0.03); k.cyl('sys', 0.018, 0.05, 'x', 0.065); k.cyl('ssteel', 0.012, 0.02, 'x', 0.1); k.cyl('gcopper', 0.01, 0.04, 'z', 0.0, 0, 0.04);
    const m = k.part('lever', mat('red'), nd(new T.BoxGeometry(0.014, 0.1, 0.014)), 0.03, 0, 0.0); m.userData.rotates = true;
    m.rotation.set(0, 0, 0);
  };
  // ---------- the hob: 0.58 x 0.52 x 0.06, the top 0.06 m above the node's z - 0.03 ----------
  BUILD['gas-hob'] = (k, n, D) => {
    const top = D.h / 2;
    k.box('hobss', D.d, D.w, D.h - 0.012, 0, 0, -0.006); k.box('hobss', D.d + 0.012, D.w + 0.012, 0.008, 0, 0, top - 0.004); k.box('gdark', 0.004, D.w * 0.9, 0.012, D.d / 2 + 0.002, 0, top - 0.02);
    // the cast-iron pan supports: a frame over every burner (two crossed bars and a short rim bar)
    const burners = (h.app.systems.nodes || []).filter(x => x.type === 'gas-burner').map(b => ({ b, ...loc(n, b) }));
    for (const { b, lx, ly } of burners) {
      const R = BURNER_R[b.props && b.props.burnerKind] || 0.04, L = R * 2.9;
      k.box('castiron', L, 0.012, 0.012, lx, ly, top + 0.026); k.box('castiron', 0.012, L, 0.012, lx, ly, top + 0.026);
      for (const s of [-1, 1]) { k.box('castiron', 0.012, 0.012, 0.026, lx + s * L / 2, ly, top + 0.013); k.box('castiron', 0.012, 0.012, 0.026, lx, ly + s * L / 2, top + 0.013); }
    }
    // the knobs on the front edge (local x = +): one per burner, in the order of the burners from the left to the right seen from the front
    burners.slice().sort((a, b) => a.ly - b.ly || b.lx - a.lx).forEach((o, i, all) => {
      const y = -D.w * 0.36 + i * (D.w * 0.72 / Math.max(1, all.length - 1));
      const g = merge([new T.CylinderGeometry(0.018, 0.018, 0.022, 14).rotateZ(Math.PI / 2).translate(0.011, 0, 0), boxG(0.006, 0.004, 0.018, 0.024, 0, 0.011)]);
      const m = pivotPart(k, 'knob-' + o.b.id, mat('gdark'), g, V(D.d / 2 + 0.002, y, 0.0)); m.userData.burner = o.b.id; m.userData.knobY = y;
    });
  };
  BUILD['gas-burner'] = (k, n) => {
    const R = BURNER_R[n.props && n.props.burnerKind] || 0.04;
    k.cyl('castiron', R, 0.012, 'z', 0, 0, -0.012); k.cyl('black', R * 0.62, 0.008, 'z', 0, 0, -0.004); k.cyl('castiron', R * 0.35, 0.006, 'z', 0, 0, 0.0);
    const cones = [], Rf = R * 0.86, cnt = Math.round(8 + R * 120), hf = 0.019;   // small blue cones round the ring; the whole part is scaled in height by the level of the knob and flickers while the page animates
    for (let i = 0; i < cnt; i++) { const a = i / cnt * Math.PI * 2, c = new T.ConeGeometry(0.0058, hf, 7); c.rotateX(Math.PI / 2); c.translate(Rf * Math.cos(a), Rf * Math.sin(a), hf / 2); cones.push(c); }
    const fp = lampMat('#2f78ff'); fp.live.color.set('#3f7cff');   // blue base and a blue glow (the lamp's own white body would burn out to white)
    const fm = pivotPart(k, 'flame', fp, merge(cones), V(0, 0, 0)); fm.userData.base = 1; fm.visible = false;
    // a faint warm glow on the pan zone at night: a translucent emissive ring (no light object)
    const hp = lampMat('#ff8a3a'); hp.live.transparent = true; hp.live.opacity = 0.2; hp.live.depthWrite = false;
    const halo = new T.RingGeometry(R * 0.9, R * 2.0, 24); halo.translate(0, 0, 0.0145); const hm = pivotPart(k, 'halo', hp, halo, V(0, 0, 0)); hm.visible = false;
  };
  BUILD['gas-ignition'] = (k, n) => { k.box('gdark', 0.05, 0.07, 0.025); k.box('red', 0.004, 0.012, 0.012, 0.0, 0.0, 0.0135); };
  BUILD['gas-detector'] = (k, n, D) => {
    k.box('gplastic', D.d, D.w, D.h); k.box('gdark', 0.004, D.w * 0.7, D.h * 0.34, D.d / 2 + 0.002, 0, -D.h * 0.16);
    for (let i = 0; i < 5; i++) k.box('gplastic', 0.006, D.w * 0.72, 0.004, D.d / 2 + 0.004, 0, -D.h * 0.3 + i * 0.012);
    lamp(k, 'ledOk', '#35e07a', D.d / 2 + 0.004, -D.w * 0.28, D.h * 0.3, 0.006); lamp(k, 'ledAlarm', '#ff3b30', D.d / 2 + 0.004, D.w * 0.28, D.h * 0.3, 0.006);
  };
  BUILD['coax-box'] = (k) => {
    k.box('gplastic', 0.07, 0.16, 0.12, 0.035); k.box('gdark', 0.004, 0.12, 0.08, 0.072); k.cyl('ssteel', 0.012, 0.03, 'z', 0.035, -0.04, -0.075); k.cyl('ssteel', 0.012, 0.03, 'z', 0.035, 0.04, -0.075);
    k.cyl('gdark', 0.006, 0.12, 'z', 0.035, -0.04, -0.14);
    lamp(k, 'led', '#35e07a', 0.074, 0, 0.03, 0.007);
    const plug = k.part('plug', mat('ssteel'), nd(new T.CylinderGeometry(0.009, 0.009, 0.05, 8).rotateZ(Math.PI / 2)), 0.075, 0.04, -0.01); plug.userData.dynamic = true;
  };

  // ---------- the extract hood's own parts ----------
  BUILD['cooker-hood'] = (k, n, D) => {   // the box, the grease filter, the light strip, the chimney cover of the data (0.30 x 0.20 up to the bulkhead) and the bulkhead along the north wall
    k.box('steel', D.d, D.w, D.h); k.box('graphite', D.d * 0.8, D.w * 0.9, 0.01, 0.03, 0, -D.h / 2 - 0.005);
    k.part('lamp', lampMat('#fff1d0'), new T.BoxGeometry(0.08, 0.5, 0.004), 0.05, 0, -D.h / 2 - 0.012);
    const top = D.h / 2, zb = 2.40 - n.p[2], cw = 0.30, cd = 0.20;
    k.box('steel', cd, cw, zb - top, 0, 0, top + (zb - top) / 2);   // centred on the duct's axis (y 3.785): the duct stands inside it
    const run = (h.app.systems.runs || []).find(r => r.id === 'duct-hood-extract'), x1 = run ? run.path[run.path.length - 1][0] : 0.33;
    const th = n.dir ? Math.atan2(n.dir[1], n.dir[0]) : -Math.PI / 2, west = loc(n, { p: [Math.max(0.3, x1 - 0.03), n.p[1]] });   // the bulkhead runs from the hood to the west wall
    const len = Math.abs(west.ly), sgn = Math.sign(west.ly) || -1; void th;
    k.box('plaster', 0.22, len, 0.21, 0.0, sgn * len / 2, zb - 0.005);
  };
  BUILD['makeup-air-flap'] = (k, n, D) => {
    k.cyl('ssteel', 0.105, 0.05, 'x', 0.025); k.cyl('gdark', 0.088, 0.052, 'x', 0.025); k.box('gdark', 0.06, 0.07, 0.05, 0.03, 0, 0.13); k.cyl('gplastic', 0.11, 0.008, 'x', 0.054);
    const blade = pivotPart(k, 'blade', mat('gplastic'), nd(new T.CylinderGeometry(0.087, 0.087, 0.006, 20).rotateZ(Math.PI / 2)), V(0.03, 0, 0));
    blade.userData.axis = 'z'; lamp(k, 'led', '#35e07a', 0.062, 0.05, 0.125, 0.006);
  };
  BUILD['backdraft-damper'] = (k, n, D) => {
    k.box('ggalv', D.d, D.w, D.h * 0.74, 0, 0, 0); k.cyl('ggalv', 0.078, 0.06, 'x', D.d / 2 + 0.02); k.cyl('ggalv', 0.078, 0.06, 'x', -D.d / 2 - 0.02); k.box('gdark', D.d * 0.86, 0.004, D.h * 0.5, 0, D.w / 2 + 0.002, 0);
    const arm = pivotPart(k, 'arm', mat('gdark'), merge([boxG(0.006, 0.006, 0.11, 0, 0, -0.055), new T.SphereGeometry(0.014, 8, 6).translate(0, 0, -0.115)]), V(0, D.w / 2 + 0.01, D.h * 0.22)); arm.userData.axis = 'y';
    lamp(k, 'led', '#e0453a', 0, D.w / 2 + 0.01, -D.h * 0.3, 0.008);
  };
  BUILD['exhaust-outlet'] = (k, n, D) => {
    k.cyl('ggalv', 0.13, 0.014, 'x', 0.007); k.cyl('ggraphite', 0.1, 0.016, 'x', 0.013);
    for (let i = 0; i < 6; i++) { const g = boxG(0.05, 0.19, 0.012, 0, 0, 0); g.rotateY(rad(28)); g.translate(0.03, 0, (i - 2.5) * 0.032); k.put(mat('ggalv'), nd(g)); }
    k.cyl('ggalv', 0.012, 0.03, 'x', 0.01, 0, -0.13);   // the drain nipple of the weather louvre
  };
  BUILD['duct-sleeve'] = (k, n, D) => {
    const L = Math.max(D.w, D.d, D.h), r = Math.min(D.w, D.d, D.h) * 0.5;
    k.cyl('ssteel', r, L, 'x'); k.cyl('white', r * 0.86, L + 0.004, 'x'); k.cyl('ggalv', r * 0.62, L + 0.01, 'x'); k.cyl('ggraphite', r * 1.12, 0.012, 'x', -L / 2 + 0.006);
  };

  // ---------- the rainwater things ----------
  BUILD['rain-gutter'] = (k, n, D) => {   // the half-round zinc gutter of the facade (r 0.065): its axis is at z 0 of the node, the trough hangs below it; a closed end at both ends and a bracket every 0.9 m
    const r = D.d / 2, L = D.w, seg = 10, w = 0.004, pos = [];
    const ring = (rr, a) => [rr * Math.cos(a), -rr * Math.sin(a)];   // (across = local x, z)
    for (let i = 0; i < seg; i++) {
      const a0 = Math.PI * i / seg, a1 = Math.PI * (i + 1) / seg;
      for (const [rr, inner] of [[r, false], [r - w, true]]) {
        const [x0, z0] = ring(rr, a0), [x1, z1] = ring(rr, a1);
        const q = [[x0, -L / 2, z0], [x0, L / 2, z0], [x1, L / 2, z1], [x1, -L / 2, z1]];
        for (const t of (inner ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2])) pos.push(...q[t]);   // the outer face looks down and out, the inner one up
      }
    }
    const raw = new T.BufferGeometry(); raw.setAttribute('position', new T.Float32BufferAttribute(pos, 3)); raw.computeVertexNormals();
    const cap = []; for (const ey of [-L / 2, L / 2]) for (let i = 0; i < seg; i++) { const A = ring(r, Math.PI * i / seg), B = ring(r, Math.PI * (i + 1) / seg); if (ey > 0) cap.push(0, ey, 0, A[0], ey, A[1], B[0], ey, B[1]); else cap.push(0, ey, 0, B[0], ey, B[1], A[0], ey, A[1]); }
    const cg = new T.BufferGeometry(); cg.setAttribute('position', new T.Float32BufferAttribute(cap, 3)); cg.computeVertexNormals();
    k.put(mat('gzinc'), nd(raw)); k.put(mat('gzinc'), nd(cg));
    for (let y = -L / 2 + 0.3; y < L / 2 - 0.2; y += 0.9) { k.box('steel', 0.006, 0.025, 0.2, -(r + 0.014), y, 0.05); k.box('steel', r * 1.7, 0.025, 0.008, -r * 0.15, y, -r - 0.006); }   // a strap up the fascia (the wall is at -x: dir points out of it) and a cradle under the trough
  };
  BUILD['rain-downpipe'] = (k, n, D) => {   // the clamps and the swan neck's elbows; the pipe itself is the run between gutter and the shoe (systems.js); 2026-12-04: it ends 0.15 m above the splash block, the shoe is drawn by the block
    const hgt = D.h, z0 = -hgt / 2;
    for (const zc of [2.05, 1.2]) { const z = zc - n.p[2]; k.cyl('steel', 0.048, 0.035, 'z', 0, 0, z); k.box('steel', 0.215, 0.012, 0.012, 0.1075, 0, z); }
    k.sph('gzinc', 0.05, 0, 0, hgt / 2 - 0.0, 1, 1, 1);          // the elbow at the foot of the swan neck
    k.sph('gzinc', 0.05, -0.387, 0, hgt / 2 + 0.0, 1, 1, 1);     // the outlet under the gutter
    k.cyl('gzinc', 0.048, 0.02, 'z', 0, 0, z0 + 0.02);          // the foot collar above the shoe
  };
  BUILD['rain-gully'] = (k, n, D) => {   // the grate flush with the DRAWN ground (the data's z put it 3.7 cm above the page's ground), the body under it
    const top = app.groundZ(n.p[0], n.p[1]) - n.p[2];
    k.cyl('ggraphite', D.w / 2, D.h, 'z', 0, 0, top - D.h / 2 - 0.008); k.cyl('gdark', D.w * 0.36, 0.006, 'z', 0, 0, top - 0.011);
    for (let i = -2; i <= 2; i++) k.box('ggraphite', 0.012, D.w * 0.6, 0.008, i * 0.032, 0, top - 0.004);
  };
  // 2026-12-04: the precast splash block under the open shoe of a downpipe (size [0.30 across, 0.60 along dir, 0.06], dir away from the wall: local +x). It lies on the gravel strip the facade draws along
  // the plinth, which falls away from the house; the shoe is the bent outlet at the end of the downpipe (the run ends 0.25 m out from the pipe's axis, over the middle of the block, 0.15 m above the
  // ground). Water: a thin stream from the shoe, a sheet on the block and a sheet on the gravel in front of it; dynGas() poses them from HOOKS.splash (rain-live.js).
  BUILD['rain-splash-block'] = (k, n, D) => {
    const top = app.groundZ(n.p[0], n.p[1]) - n.p[2], z0 = top + 0.016, zt = z0 + D.h, zS = (app.systems && app.systems.rain && app.systems.rain.shoe ? app.systems.rain.shoe.z : -0.15) - n.p[2], xe = D.d / 2;   // z0: base of the block, zt: its top, zS: the shoe's axis (the data's z of the shoe)
    k.box('gconc', D.d, D.w, D.h, 0, 0, z0 + D.h / 2);
    k.box('gconcd', D.d * 0.78, D.w * 0.7, 0.004, 0.0, 0, zt + 0.001);   // the shallow dish of the block's top
    k.sph('gzinc', 0.052, -xe + 0.05, 0, zS);                            // the elbow of the shoe at the pipe's axis
    k.cyl('gzinc', 0.05, 0.05, 'x', -0.012, 0, zS, 0.04);               // the flared mouth, open to the block's middle
    k.cyl('gdark', 0.034, 0.004, 'x', 0.016, 0, zS);
    const wet = () => { const m = new T.MeshStandardMaterial({ color: '#6fb4e8', roughness: 0.1, metalness: 0, transparent: true, opacity: 0, depthWrite: false }); return { live: m, dead: m.clone() }; };
    const stream = pivotPart(k, 'stream', wet(), new T.CylinderGeometry(0.013, 0.009, 1, 6).rotateX(Math.PI / 2), V(0.014, 0, (zS - 0.04 + zt) / 2)); stream.scale.set(0.001, 0.001, 0.001); stream.userData.fall = Math.max(0.02, zS - 0.04 - zt);
    const sheet = (name, x0, z, len) => { const g = new T.BoxGeometry(1, 1, 1); g.translate(0.5, 0, 0); const m = pivotPart(k, name, wet(), g, V(x0, 0, z)); m.scale.set(0.001, 0.001, 0.001); m.userData.z = z; m.userData.len = len; return m; };   // a sheet starts at x0 and grows along +x
    sheet('wetBlock', -xe + 0.05, zt + 0.0035, D.d - 0.1); sheet('wetGravel', xe - 0.02, top + 0.0185, 0.95);
  };
  BUILD['rain-diverter'] = (k, n, D) => {
    k.box('gzinc', D.d, D.w, D.h); k.cyl('gzinc', 0.02, 0.07, 'x', D.d / 2 + 0.03, 0, -0.02); k.cyl('steel', 0.01, 0.04, 'z', 0, 0, D.h / 2 + 0.02);
    const arm = pivotPart(k, 'arm', mat('red'), nd(new T.BoxGeometry(0.1, 0.014, 0.014)), V(0, 0, D.h / 2 + 0.045)); arm.userData.axis = 'z';
  };
  BUILD['rain-barrel'] = (k, n, D) => {
    const prof = [[0.25, 0], [0.285, 0.18], [0.3, 0.45], [0.285, 0.72], [0.25, 0.9]], lg = new T.LatheGeometry(prof.map(([r, y]) => new T.Vector2(r, y)), 14); lg.rotateX(Math.PI / 2); lg.translate(0, 0, -D.h / 2);
    k.put(mat('gtimber'), nd(lg));
    for (const hz of [0.14, 0.76]) k.cyl('gzinc', 0.3, 0.02, 'z', 0, 0, -D.h / 2 + hz); k.cyl('ggraphite', 0.26, 0.02, 'z', 0, 0, D.h / 2 + 0.005); k.cyl('gzinc', 0.022, 0.05, 'x', 0.0, -0.1, D.h / 2 + 0.03);
    k.box('gdark', 0.012, 0.034, 0.74, 0.0, 0.31, -D.h / 2 + 0.45);   // the sight strip on the east side
    const w = pivotPart(k, 'water', mat('gwater'), boxG(0.014, 0.022, 1, 0, 0, 0.5), V(0.0, 0.31, -D.h / 2 + 0.08)); w.userData.gaugeH = 0.74; w.userData.z0 = -D.h / 2 + 0.08;
    // a tap near the foot
    k.cyl('brass', 0.012, 0.06, 'x', 0.33, 0.0, -D.h / 2 + 0.07); k.cyl('brass', 0.008, 0.03, 'z', 0.36, 0.0, -D.h / 2 + 0.09);
  };
  BUILD['rain-soakaway'] = (k, n, D) => { k.under = true; k.box('ggravel', D.d, D.w, D.h); k.box('gdark', 0.02, D.w * 0.92, D.h * 0.9, D.d / 2 + 0.004); k.cyl('ggraphite', 0.2, 0.05, 'z', 0, 0, D.h / 2 + 0.025); k.under = false; };
  BUILD['rain-chamber'] = (k, n, D) => {   // the buried chamber, and its access lid on the drawn ground (an inspection chamber is opened from the surface)
    const top = app.groundZ(n.p[0], n.p[1]) - n.p[2], r = Math.max(D.w, D.d) * 0.5;
    k.under = true; k.cyl('gtile', r, D.h, 'z'); k.cyl('gtile', r * 0.62, Math.max(0.01, top - D.h / 2 - 0.03), 'z', 0, 0, (top - 0.03 + D.h / 2) / 2); k.under = false;
    k.cyl('ggraphite', r * 0.66, 0.03, 'z', 0, 0, top - 0.012); k.cyl('gdark', r * 0.5, 0.004, 'z', 0, 0, top + 0.004);
  };
  BUILD['rain-infiltration'] = (k, n, D) => { k.under = true; k.box('ggravel', D.d, D.w, D.h); k.box('gwater', D.d * 0.8, D.w * 0.8, 0.02, 0, 0, D.h / 2 + 0.002); k.cyl('ggraphite', 0.15, 0.08, 'z', 0, 0, D.h / 2 + 0.05); k.under = false; };
}

// ---------- the poses ----------
const setGlow = (m, v, t, refresh, changed) => { if (m && m.userData.glow !== v) { m.userData.glow = v; changed.v = true; } };
export function poseFlame(t, frac, flick = 1) {
  const m = t.dyn.flame; if (!m) return false;
  const on = frac > 0, vis = on, sz = frac * flick;
  if (m.visible !== vis) m.visible = vis;
  if (!on) { if (m.userData.glow) m.userData.glow = 0; }
  m.scale.set(0.8 + 0.2 * Math.min(1, frac), 0.8 + 0.2 * Math.min(1, frac), Math.max(0.01, sz)); poseDyn(m); return true;
}
// a water sheet of a splash block (a start-pivot box laid flat): grows along +x with the wetness f (0 to 1), wid across, and fades with it; nothing is allocated
function setSheet(m, f, wid) {
  if (!m) return;
  const on = f > 0.01, sx = on ? m.userData.len * (0.25 + 0.75 * f) : 0.001, sy = on ? wid : 0.001, sz = on ? 0.004 : 0.001, op = on ? 0.14 + 0.44 * f : 0;
  if (Math.abs(m.scale.x - sx) > 1e-3 || Math.abs(m.scale.y - sy) > 1e-3 || Math.abs(m.scale.z - sz) > 1e-4) { m.scale.set(sx, sy, sz); poseDyn(m); }
  const p = m.userData.mats; if (Math.abs(p.live.opacity - op) > 0.01) p.live.opacity = p.dead.opacity = op;
}
export function dynGas(t, s, { refresh }) {
  const type = t.d.type, d = t.dyn, ch = { v: false }, live = t.live;
  const rot = (m, ax, a) => { if (!m) return; const cur = m.rotation[ax]; if (Math.abs(cur - a) > 1e-4) { m.rotation[ax] = a; poseDyn(m); } };
  if (type === 'gas-cabinet') rot(d.door, 'z', HOOKS.cabinetOpen ? -rad(105) : 0);
  else if (type === 'gas-cylinder') {
    const f = Math.max(0.001, Math.min(1, HOOKS.content(t.id))), m = d.level; if (m) { const z = f * m.userData.bandH; if (Math.abs(m.scale.z - z) > 1e-4) { m.scale.z = z; poseDyn(m); } }
    setGlow(d.tagOn, live && s === 'in-service' ? 2 : 0, t, refresh, ch); setGlow(d.tagOff, s === 'empty' ? 2.4 : s === 'reserve' ? 0.5 : 0, t, refresh, ch);
    if (d.tagOff && s === 'reserve') { /* the reserve cylinder's tag is dim grey-red: it waits */ }
  } else if (type === 'gas-regulator') {
    setGlow(d.ledA, live && s !== 'tripped' ? 2 : 0, t, refresh, ch); setGlow(d.ledB, s === 'service-2' || s === 'tripped' ? 2.4 : 0, t, refresh, ch);   // green: the service cylinder is the first one; red: changeover done (or tripped)
  } else if (type === 'gas-solenoid') { setGlow(d.ledOpen, live && s === 'open' ? 1.8 : 0, t, refresh, ch); setGlow(d.ledShut, s === 'closed' ? 2.4 : 0, t, refresh, ch); }
  else if (type === 'gas-tae') { if (d.cap) { const x = s === 'tripped' ? 0.032 : 0.062; if (Math.abs(d.cap.position.x - x) > 1e-4) { d.cap.position.x = x; poseDyn(d.cap); } } }
  else if (type === 'gas-hob') { for (const m of Object.values(d)) if (m && m.userData && m.userData.burner) rot(m, 'x', KNOB_ANGLE[app.getState(m.userData.burner)] || 0); }   // the knob follows the burner's state
  else if (type === 'gas-burner') {
    const lit = HOOKS.lit(t.id), frac = lit ? FLAME_FRAC[s] || 0 : 0;
    poseFlame(t, frac, HOOKS.flameScale(t.id)); setGlow(d.flame, frac > 0 ? 1.1 : 0, t, refresh, ch);
    const night = frac > 0 && HOOKS.nightGlow(); if (d.halo) { if (d.halo.visible !== night) d.halo.visible = night; setGlow(d.halo, night ? 0.9 + 0.8 * frac : 0, t, refresh, ch); poseDyn(d.halo); }
  } else if (type === 'gas-detector') { setGlow(d.ledOk, live && s === 'ok' ? 1.6 : 0, t, refresh, ch); setGlow(d.ledAlarm, s === 'alarm' && HOOKS.alarmBlink() ? 3 : 0, t, refresh, ch); }
  else if (type === 'coax-box') { setGlow(d.led, s === 'live' ? 1.5 : 0, t, refresh, ch); if (d.plug) { const x = s === 'cut' ? 0.11 : 0.075; if (Math.abs(d.plug.position.x - x) > 1e-4) { d.plug.position.x = x; poseDyn(d.plug); } } }
  else if (type === 'makeup-air-flap') { const o = HOOKS.flapOpen ? HOOKS.flapOpen() : (s === 'open' ? 1 : 0); rot(d.blade, 'z', rad(86) * o); setGlow(d.led, s === 'open' ? 1.6 : 0, t, refresh, ch); }
  else if (type === 'backdraft-damper') { const f = HOOKS.hoodFlow() > 0 && s === 'free' ? 1 : 0; rot(d.arm, 'y', rad(34) * f); setGlow(d.led, s === 'stuck-closed' ? 2.4 : 0, t, refresh, ch); }
  else if (type === 'rain-diverter') rot(d.arm, 'z', s === 'to-barrel' ? 0 : Math.PI / 2);
  else if (type === 'rain-splash-block') {   // flow: a stream from the shoe while the water of this downpipe leaves here; wet: the sheets on the block and the gravel in front, they grow with the rain and fade when it stops
    const w = HOOKS.splash(t.id), f = w.wet, fl = w.flow, m = d.stream;
    if (m) { const on = fl > 0.01, s = on ? 0.5 + fl : 0.001, z = on ? m.userData.fall : 0.001; if (Math.abs(m.scale.x - s) > 1e-3 || Math.abs(m.scale.z - z) > 1e-4) { m.scale.set(s, s, z); poseDyn(m); } const p = m.userData.mats, op = on ? 0.6 : 0; if (p.live.opacity !== op) p.live.opacity = p.dead.opacity = op; }
    setSheet(d.wetBlock, f, 0.1 + 0.14 * f); setSheet(d.wetGravel, f, 0.16 + 0.3 * f);
  }
  else if (type === 'rain-barrel') { const m = d.water; if (m) { const z = Math.max(0.001, Math.min(1, HOOKS.barrelL() / HOOKS.barrelMax)) * m.userData.gaugeH; if (Math.abs(m.scale.z - z) > 1e-4) { m.scale.z = z; poseDyn(m); } } }
  if (ch.v) refresh(t);
}
