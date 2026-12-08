// The things of the 2026-11-30 data, drawn from three.js primitives: the tanks' safety group and fittings, the water meter set, the DC isolator, the wood stove with its
// flue and chimney, the television with its dish and aerial, the weather station. fixtures.js calls installExtra() with its kit; every builder takes the kit `k`, the node `n`
// and its size D = {w, d, h}. The frame is the one of fixtures.js (x along `dir` = out of the wall, y along the surface, z up), except for the types in WORLD, which are made
// in the model's own axes (the dish, the LNB, the aerial, the flashing, the tee). Parts that move (the rotor of the anemometer, the vane, the plug of a sensor connector, the
// handle of the isolator, the dish) are `dynamic` parts: batch.js poses them again whenever poseDyn() is called.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const T = THREE, V = (a, b, c) => new T.Vector3(a, b, c), UPV = V(0, 1, 0);
// drawn exactly at the point of the data: never pulled onto a wall behind it (systems.js place())
export const EXACT = new Set(['dc-isolator', 'check-valve', 'pressure-relief-valve', 'tundish', 'expansion-vessel', 'tank-port', 'immersion-heater', 'temperature-sensor', 'fill-connection',
  'combustion-air-intake', 'wood-stove', 'stove-door', 'flue-damper', 'chimney-tee', 'chimney', 'chimney-flashing', 'chimney-cap', 'backflow-valve', 'water-filter', 'pressure-reducer', 'water-meter',
  'weather-mast', 'pull-box', 'data-logger', 'sensor-connection', 'air-temperature-sensor', 'humidity-sensor', 'barometer', 'cup-anemometer', 'wind-vane', 'rain-gauge', 'pyranometer',
  'tv-mast', 'tv-dish', 'tv-lnb', 'tv-antenna', 'tv-multiswitch', 'tv-set', 'conduit-pull-box']);
export const WORLD = new Set(['tv-dish', 'tv-lnb', 'chimney-flashing', 'chimney-tee', 'tv-antenna']);   // no yaw: made in model axes
export const NEW_SIZES = { 'dc-isolator': [0.2, 0.12, 0.25], 'tv-multiswitch': [0.25, 0.06, 0.2], 'tv-set': [1.5, 0.45, 1.16], 'wood-stove': [0.5, 0.5, 0.8] };
// types that cast a real shadow (the outdoor things and the chimney above the roof)
export const CAST = new Set(['chimney', 'chimney-cap', 'chimney-flashing', 'weather-mast', 'cup-anemometer', 'wind-vane', 'rain-gauge', 'pyranometer', 'air-temperature-sensor', 'humidity-sensor', 'data-logger',
  'tv-mast', 'tv-dish', 'tv-lnb', 'tv-antenna']);
// when the lamp part of a thing glows (the stove's glass, the screen, the heater's lamp, the logger's LED, the multiswitch) and how much
export const LIT = { 'wood-stove': s => s === 'lit', 'tv-set': s => s === 'on', 'immersion-heater': s => s === 'on', 'data-logger': s => s !== 'off', 'tv-multiswitch': s => s !== 'off', 'co-detector': () => true };
export const GLOW = { 'wood-stove': 3, 'tv-set': 0.7, 'immersion-heater': 1.6, 'data-logger': 1.6, 'tv-multiswitch': 1.6, 'co-detector': 1.0 };

// a rod between two points (local coordinates)
function rodGeo(a, b, r, seg = 8) { const d = b.clone().sub(a), L = d.length(); const g = new T.CylinderGeometry(r, r, L, seg); g.applyQuaternion(new T.Quaternion().setFromUnitVectors(UPV, d.normalize())); const m = a.clone().add(b).multiplyScalar(0.5); g.translate(m.x, m.y, m.z); return g; }
const nd = g => { g = g.toNonIndexed(); g.deleteAttribute('uv'); return g; };
function flip(g) { const gg = nd(g), P = gg.attributes.position, N = gg.attributes.normal; for (let i = 0; i < P.count; i += 3) for (let c = 0; c < 3; c++) { const t = P.getComponent(i + 1, c); P.setComponent(i + 1, c, P.getComponent(i + 2, c)); P.setComponent(i + 2, c, t); } if (N) for (let i = 0; i < N.count; i++) N.setXYZ(i, -N.getX(i), -N.getY(i), -N.getZ(i)); return gg; }
const dbl = g => { const a = nd(g); return mergeGeometries([a, flip(a)]); };   // both sides of a thin shell
const hemi = (r, seg = 12) => dbl(new T.SphereGeometry(r, seg, 6, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2));   // a cup: the lower half sphere, opening up (+y)

export const INFO = {};   // what a builder measured: INFO.dish = {beam, face} (unit vectors in the model frame)
export const poseDyn = m => { const el = m && m.userData.el; if (el) { el.set.pose(el); el.set.changed = true; } };
export const meterText = v => { const x = Math.max(0, Math.min(99999.999, +v || 0)); const s = x.toFixed(3).padStart(9, '0'); return s.slice(0, 5) + '.' + s.slice(6); };   // "00012.345": five whole m3 and three litres
export function drawDial(canvas, value) {
  const g = canvas.getContext('2d'), W = canvas.width, H = canvas.height, s = meterText(value);
  g.fillStyle = '#f4f3ee'; g.fillRect(0, 0, W, H); g.strokeStyle = '#8a8d92'; g.lineWidth = 3; g.strokeRect(2, 2, W - 4, H - 4);
  g.fillStyle = '#16181c'; g.fillRect(W * 0.07, H * 0.3, W * 0.86, H * 0.36);
  const digits = s.replace('.', ''), cw = W * 0.86 / 8;
  g.font = `bold ${Math.round(H * 0.3)}px monospace`; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let i = 0; i < 8; i++) { g.fillStyle = i < 5 ? '#f6f6f2' : '#e5483a'; g.fillText(digits[i], W * 0.07 + cw * (i + 0.5), H * 0.49); }
  g.fillStyle = '#16181c'; g.font = `bold ${Math.round(H * 0.17)}px sans-serif`; g.textAlign = 'left'; g.fillText('m³', W * 0.8, H * 0.82); g.fillText('Q3 4', W * 0.07, H * 0.82); g.fillStyle = '#2a6df4'; g.fillRect(W * 0.07, H * 0.08, W * 0.2, H * 0.1);
  return s;
}

export function installExtra(h) {
  const { BUILD, PAL, mat, lampMat, GZ } = h, A = () => h.app;
  Object.assign(PAL, {
    ss: ['#c3c8cc', 0.3, 0.9], chim: ['#8f979e', 0.35, 0.85], black: ['#1c1d20', 0.5, 0.3], stovecast: ['#2b2c2f', 0.55, 0.45], zinc: ['#8f969c', 0.5, 0.7], tvbody: ['#0f1012', 0.4, 0.2],
    galv: ['#a9b0b6', 0.45, 0.7], abs: ['#f2f2ef', 0.5, 0], copper: ['#b87333', 0.35, 0.9], dish: ['#d6dadd', 0.5, 0.25], dishrim: ['#5b6168', 0.5, 0.4], water: ['#3f8fe0', 0.2, 0], bluecap: ['#2f6fb8', 0.5, 0.1],
  });
  const M = (k, n) => ({ pair: mat(n, k.sys) });
  const pairOf = (k, n) => mat(n, k.sys);
  const rod = (k, m, a, b, r, seg) => k.put(m.pair, rodGeo(a, b, r, seg));
  function dynPart(k, name, pair, g, pivot = V(0, 0, 0)) { g.translate(-pivot.x, -pivot.y, -pivot.z); const m = k.part(name, pair, g, pivot.x, pivot.y, pivot.z); m.userData.dynamic = true; return m; }

  // ---------- hot water cylinder, buffer tank: the fittings on the wall behind them ----------
  BUILD['check-valve'] = (k) => { k.cyl('brass', 0.02, 0.07, 'y'); k.cyl('brass', 0.027, 0.02, 'y', 0, 0.025); k.cyl('dark', 0.012, 0.012, 'z', 0, 0, 0.026); };
  BUILD['pressure-relief-valve'] = (k) => { k.cyl('brass', 0.021, 0.08, 'y'); k.cyl('brass', 0.03, 0.05, 'z', 0, 0, 0.04); k.cyl('red', 0.026, 0.05, 'z', 0, 0, 0.085); k.cyl('chrome', 0.008, 0.04, 'x', 0.02, 0, 0.1); };
  BUILD['expansion-vessel'] = (k, n) => {
    const heat = n.system === 'heating', big = n.props && n.props.volumeL > 12, r = big ? 0.13 : 0.1, hh = big ? 0.3 : 0.24, c = heat ? 'red' : 'blue';
    k.cyl(c, r, hh, 'z'); k.sph(c, r, 0, 0, hh / 2, 1, 1, 0.45); k.sph(c, r, 0, 0, -hh / 2, 1, 1, 0.45); k.cyl('graphite', r * 0.95, 0.02, 'z', 0, 0, -hh / 2 - r * 0.45 + 0.01); k.cyl('brass', 0.014, 0.05, 'z', 0, 0, -hh / 2 - r * 0.45 - 0.02);
    k.cyl('dark', 0.01, 0.02, 'z', 0, 0, hh / 2 + r * 0.45 + 0.01);
  };
  BUILD.tundish = (k) => { k.cyl('abs', 0.05, 0.06, 'z', 0, 0, 0.02, 0.025, 16); k.torus('abs', 0.05, 0.004, 'z', 0, 0, 0.05); k.cyl('chrome', 0.012, 0.08, 'z', 0, 0, -0.04); k.box('abs', 0.012, 0.03, 0.02, -0.04, 0, 0); };
  BUILD['tank-port'] = (k) => { k.cyl('brass', 0.032, 0.012, 'x', 0.006); k.cyl('brass', 0.016, 0.07, 'x', 0.0); k.cyl('dark', 0.004, 0.004, 'x', 0.0125, 0.024, 0); };
  BUILD['immersion-heater'] = (k) => { k.cyl('steel', 0.06, 0.012, 'x', 0.006); k.box('white', 0.1, 0.1, 0.12, 0.062); k.box('dark', 0.004, 0.07, 0.04, 0.114, 0, 0.02); k.part('lamp', lampMat('#ff5a3a'), new T.SphereGeometry(0.007, 8, 6), 0.116, 0.03, -0.03); };
  BUILD['temperature-sensor'] = (k) => { k.cyl('dark', 0.009, 0.05, 'x', 0.02); k.cyl('steel', 0.004, 0.03, 'x', 0.055); };
  BUILD['fill-connection'] = (k) => { k.cyl('brass', 0.018, 0.07, 'y'); k.cyl('brass', 0.026, 0.05, 'z', 0, 0, 0.03, 0.02); k.cyl('bluecap', 0.03, 0.03, 'z', 0, 0, 0.07); k.cyl('chrome', 0.012, 0.045, 'x', 0.03, 0.02, 0); k.cyl('chrome', 0.016, 0.016, 'x', 0.055, 0.02, 0); };

  // ---------- the water meter set (hall wall): the pipe runs along the wall, the fittings sit on its axis ----------
  const v0 = BUILD.valve;
  BUILD.valve = (k, n, D) => {
    if (n.id !== 'valve-meter-in') return v0(k, n, D);
    k.cyl('brass', 0.021, 0.1, 'y'); k.sph('brass', 0.032, 0, 0, 0); k.cyl('brass', 0.01, 0.05, 'z', 0, 0, 0.04); k.part('lever', mat('sys', k.sys), new T.BoxGeometry(0.014, 0.1, 0.014), 0, 0, 0.075);
  };
  BUILD['backflow-valve'] = (k) => { k.cyl('brass', 0.021, 0.12, 'y'); k.cyl('brass', 0.03, 0.05, 'z', 0, 0, 0.035); k.cyl('bluecap', 0.034, 0.02, 'z', 0, 0, 0.07); k.sph('brass', 0.03, 0, 0, 0, 1, 1, 0.8); k.part('lever', mat('red'), new T.BoxGeometry(0.014, 0.08, 0.014), 0, 0, 0.095); };
  BUILD['water-filter'] = (k) => { k.cyl('brass', 0.021, 0.14, 'y'); k.box('brass', 0.07, 0.1, 0.05, 0, 0, 0); k.cyl('glass', 0.04, 0.12, 'z', 0, 0, -0.095); k.cyl('white', 0.03, 0.1, 'z', 0, 0, -0.095); k.cyl('brass', 0.045, 0.012, 'z', 0, 0, -0.026); };
  BUILD['pressure-reducer'] = (k) => { k.cyl('brass', 0.021, 0.14, 'z'); k.cyl('brass', 0.038, 0.06, 'z'); k.cyl('black', 0.03, 0.05, 'z', 0, 0, 0.062); k.cyl('white', 0.03, 0.012, 'x', 0.04); k.torus('chrome', 0.031, 0.003, 'x', 0.046); k.box('red', 0.002, 0.003, 0.022, 0.0485, 0, 0.008); };
  BUILD['water-meter'] = (k) => {   // the body along the pipe (y), the dial plate facing out (x); the dial is a canvas that app.things redraws with the reading
    const cx = 0.03; k.cyl('brass', 0.04, 0.11, 'y', cx); k.cyl('brass', 0.021, 0.2, 'y'); k.cyl('white', 0.043, 0.02, 'y', cx, 0.052); k.cyl('white', 0.043, 0.02, 'y', cx, -0.052); k.box('dark', 0.012, 0.09, 0.05, cx + 0.04, 0, 0);
    const c = document.createElement('canvas'); c.width = 256; c.height = 128; drawDial(c, 0); const tx = new T.CanvasTexture(c); tx.colorSpace = T.SRGBColorSpace; tx.anisotropy = 4;
    const live = new T.MeshStandardMaterial({ color: '#ffffff', map: tx, roughness: 0.35 }), dead = live.clone(); dead.color.set('#999999');
    const g = new T.PlaneGeometry(0.086, 0.043); g.applyMatrix4(new T.Matrix4().makeBasis(V(0, 1, 0), V(0, 0, 1), V(1, 0, 0)));   // u along y, v along z, facing +x
    const m = k.part('dial', { live, dead }, g, cx + 0.052, 0, 0); m.userData.canvas = c; m.userData.tex = tx;
  };

  // ---------- DC isolator: a rotary switch; the handle turns a quarter ----------
  BUILD['dc-isolator'] = (k, n, D) => {
    k.box('white', D.d, D.w, D.h); k.box('yellow', 0.01, D.w * 0.72, D.h * 0.55, D.d / 2 + 0.005, 0, 0.01); k.cyl('dark', 0.034, 0.012, 'x', D.d / 2 + 0.014, 0, 0.01); k.box('dark', 0.04, D.w, 0.012, 0, 0, D.h / 2 + 0.006);
    const hg = mergeGeometries([nd(new T.BoxGeometry(0.02, 0.1, 0.026)), nd(new T.CylinderGeometry(0.012, 0.012, 0.02, 10).rotateZ(Math.PI / 2).translate(-0.01, 0, 0))]);
    dynPart(k, 'rot', mat('red'), hg, V(D.d / 2 + 0.03, 0, 0.01));
  };

  // ---------- wood stove, flue, chimney ----------
  BUILD['wood-stove'] = (k, n, D) => {
    const lg = 0.12, hb = D.h - lg;
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) k.cyl('stovecast', 0.022, lg, 'z', sx * (D.d / 2 - 0.05), sy * (D.w / 2 - 0.05), -D.h / 2 + lg / 2);
    k.box('stovecast', D.d, D.w, hb - 0.03, 0, 0, -D.h / 2 + lg + (hb - 0.03) / 2); k.box('stovecast', D.d + 0.03, D.w + 0.03, 0.03, 0, 0, D.h / 2 - 0.015);
    k.box('black', 0.022, 0.36, 0.4, D.d / 2 + 0.011, 0, 0.04); k.box('chrome', 0.02, 0.012, 0.16, D.d / 2 + 0.03, 0.16, 0.04); k.box('black', 0.01, 0.2, 0.05, D.d / 2 + 0.006, 0, -D.h / 2 + lg + 0.07);
    k.cyl('black', 0.075, 0.05, 'z', 0, 0, D.h / 2 + 0.025);
    k.part('lamp', lampMat('#ff7a1c'), new T.BoxGeometry(0.004, 0.26, 0.28), D.d / 2 + 0.024, 0, 0.04);   // the glass of the door: glows when lit
  };
  // the glass door of the stove (2026-12-04 data, type stove-door, states closed and open): a black frame and a pane that turn together about the left edge, 100 degrees into the room. Closed, the
  // pane lies in front of the stove's own glass (which glows when the stove is lit); open, the fire is seen directly. things-live.js turns the parts ('door', 'pane').
  BUILD['stove-door'] = (k, n, D) => {
    const bar = (w, h, y, z) => nd(new T.BoxGeometry(D.d, w, h).translate(0, y, z)), t = 0.03;
    const frame = mergeGeometries([bar(D.w, t, 0, D.h / 2 - t / 2), bar(D.w, t, 0, -D.h / 2 + t / 2), bar(t, D.h - 2 * t, -D.w / 2 + t / 2, 0), bar(t, D.h - 2 * t, D.w / 2 - t / 2, 0), nd(new T.BoxGeometry(0.02, 0.012, 0.1).translate(0.018, D.w / 2 - 0.03, 0))]);
    dynPart(k, 'door', mat('black'), frame, V(0, -D.w / 2, 0));
    dynPart(k, 'pane', mat('glass'), nd(new T.BoxGeometry(0.006, D.w - 2 * t, D.h - 2 * t)), V(0, -D.w / 2, 0));
  };
  BUILD['combustion-air-intake'] = (k) => { k.cyl('abs', 0.075, 0.016, 'x', 0.008); k.torus('graphite', 0.07, 0.006, 'x', 0.016); k.cyl('louvre', 0.052, 0.01, 'x', 0.021); k.cyl('dark', 0.03, 0.01, 'x', 0.026); };
  BUILD['flue-damper'] = (k) => { k.cyl('black', 0.078, 0.12, 'z'); k.torus('chim', 0.08, 0.005, 'z', 0, 0, 0.05); k.torus('chim', 0.08, 0.005, 'z', 0, 0, -0.05); k.cyl('black', 0.008, 0.08, 'x', 0.08); k.part('lever', mat('black'), new T.BoxGeometry(0.1, 0.012, 0.012), 0.12, 0, 0); };
  BUILD['chimney-tee'] = (k) => {   // world axes: the soot door faces the room (+y)
    k.cyl('chim', 0.118, 0.2, 'z'); k.torus('ss', 0.122, 0.006, 'z', 0, 0, 0.1); k.torus('ss', 0.122, 0.006, 'z', 0, 0, -0.1);
    k.box('chim', 0.1, 0.1, 0.14, 0, 0.1, -0.02); k.box('ss', 0.14, 0.014, 0.14, 0, 0.158, -0.02); k.cyl('black', 0.012, 0.02, 'y', 0, 0.172, -0.02);
  };
  BUILD.chimney = (k, n, D) => {
    const r = 0.12, H = D.h; k.cyl('chim', r, H, 'z');   // the twin wall jacket, a hair wider than the flue run along the same axis (no shared surface)
    for (let z = -H / 2 + 0.5; z < H / 2; z += 1.0) k.torus('ss', r + 0.004, 0.006, 'z', 0, 0, z);
    k.cyl('ss', r + 0.008, 0.05, 'z', 0, 0, H / 2 - 0.03);   // the collar: its top 5 mm under the jacket's, no shared plane
  };
  BUILD['chimney-cap'] = (k) => {
    for (let a = 0; a < 3; a++) { const t = a * Math.PI * 2 / 3; k.cyl('ss', 0.008, 0.11, 'z', Math.cos(t) * 0.1, Math.sin(t) * 0.1, 0.055); }
    k.cyl('ss', 0.15, 0.045, 'z', 0, 0, 0.125, 0.02, 20); k.cyl('chim', 0.032, 0.02, 'z', 0, 0, 0.158);
  };
  BUILD['chimney-flashing'] = (k) => {   // world axes: a collar on the roof plane (its normal is the one of the PV array: the same slope), 0.5 x 0.5 m, with a sleeve round the pipe
    const a = A().systems && A().systems.energy && A().systems.energy.pv.arrays[0], nrm = a ? V(...a.normal).normalize() : V(0, -0.5, 0.866);
    const u = V(1, 0, 0), vv = new T.Vector3().crossVectors(nrm, u).normalize(), basis = new T.Matrix4().makeBasis(u, vv, nrm);
    const g1 = new T.BoxGeometry(0.5, 0.5, 0.006); g1.applyMatrix4(basis); g1.translate(nrm.x * 0.003, nrm.y * 0.003, nrm.z * 0.003);
    const g2 = new T.CylinderGeometry(0.135, 0.135, 0.1, 18, 1, true); g2.rotateX(Math.PI / 2); g2.translate(0, 0, 0.04);
    k.put(pairOf(k, 'zinc'), nd(g1)); k.put(pairOf(k, 'zinc'), dbl(g2));
  };

  // ---------- the television and the aerial ----------
  BUILD['tv-set'] = (k, n, D) => {
    const stand = (n.props && n.props.standHeightM) || 0.45, sw = (n.props && n.props.screenWidthM) || 1.23, sh = (n.props && n.props.screenHeightM) || 0.71, z0 = -D.h / 2;
    k.box('wood', D.d, D.w, stand, 0, 0, z0 + stand / 2); k.box('dark', 0.012, D.w * 0.96, stand * 0.82, D.d / 2 + 0.004, 0, z0 + stand / 2);
    const zc = z0 + stand + sh / 2 + 0.03;
    k.box('tvbody', 0.05, sw + 0.03, sh + 0.03, 0, 0, zc); k.box('tvbody', 0.12, 0.3, 0.07, -0.06, 0, z0 + stand + 0.045); k.box('graphite', 0.02, 0.4, 0.012, -0.02, 0, z0 + stand + 0.012);
    const lp = k.part('lamp', lampMat('#6a8cff'), new T.BoxGeometry(0.004, sw, sh), 0.027, 0, zc); lp.userData.glowOn = 0.6;   // the screen: dark glass off, emissive on
    k.part('led', lampMat('#ff2a1a'), new T.SphereGeometry(0.004, 8, 6), 0.027, sw / 2 - 0.05, zc - sh / 2 - 0.006);               // the standby LED
  };
  BUILD['tv-multiswitch'] = (k, n, D) => { k.box('grey', D.d, D.w, D.h); k.box('graphite', 0.004, D.w * 0.9, D.h * 0.9, D.d / 2 + 0.002); for (let i = 0; i < 9; i++) k.cyl(i < 5 ? 'brass' : 'steel', 0.007, 0.02, 'z', D.d * 0.1, -D.w * 0.4 + i * D.w * 0.1, -D.h / 2 - 0.01);
    k.part('lamp', lampMat('#35e07a'), new T.SphereGeometry(0.005, 8, 6), D.d / 2 + 0.006, D.w * 0.38, D.h * 0.3); };
  BUILD['tv-outlet'] = (k) => { BUILD.socket(k); k.cyl('brass', 0.007, 0.012, 'x', 0.02); k.cyl('white', 0.012, 0.004, 'x', 0.015); };
  BUILD['tv-mast'] = (k, n, D) => {   // a galvanised tube on the west gable, two wall brackets (local -x is the wall)
    k.cyl('galv', 0.024, D.h, 'z'); k.cyl('galv', 0.027, 0.03, 'z', 0, 0, D.h / 2 - 0.015);
    for (const z of [-D.h * 0.32, D.h * 0.32]) { k.box('galv', 0.2, 0.028, 0.028, -0.12, 0, z); k.box('galv', 0.012, 0.06, 0.06, -0.225, 0, z); }
  };
  const tvVec = () => { const s = A().systems && A().systems.services && A().systems.services.tv; return s && s.pointing ? V(...s.pointing.vector).normalize() : V(-0.4931, -0.6817, 0.5405); };
  // The dish: an OFFSET reflector. The BEAM (the data's pointing vector) leaves it along b; the FACE of an offset dish looks about 24 degrees lower than the beam (the feed sits
  // below and in front of it), so the face normal is b lowered by 24 degrees in elevation. The reflector is a shallow paraboloid cap, an ellipse 0.80 wide and 0.85 high in its
  // plane, a thin shell with a darker rim, drawn on both sides. The feed arm runs from the lower rim to the focus (0.62 m along b, where the LNB node is).
  BUILD['tv-dish'] = (k, n) => {
    const b = tvVec(), p0 = V(0, 0, 0), OFF = 24 * Math.PI / 180, el = Math.asin(b.z), hz = V(b.x, b.y, 0).normalize();
    const nrm = hz.clone().multiplyScalar(Math.cos(el - OFF)).add(V(0, 0, Math.sin(el - OFF))).normalize();
    const eu = new T.Vector3().crossVectors(V(0, 0, 1), nrm).normalize(), ev = new T.Vector3().crossVectors(nrm, eu).normalize();
    const AX = 0.4, BX = 0.425, depth = 0.07, NR = 8, NT = 36, pos = [], idx = [];
    for (let i = 0; i <= NR; i++) for (let j = 0; j < NT; j++) { const r = i / NR, t = j / NT * Math.PI * 2; pos.push(...p0.clone().addScaledVector(eu, AX * r * Math.cos(t)).addScaledVector(ev, BX * r * Math.sin(t)).addScaledVector(nrm, depth * r * r).toArray()); }
    for (let i = 0; i < NR; i++) for (let j = 0; j < NT; j++) { const a = i * NT + j, c = i * NT + (j + 1) % NT, d = (i + 1) * NT + j, e = (i + 1) * NT + (j + 1) % NT; idx.push(a, d, c, c, d, e); }
    let front = new T.BufferGeometry(); front.setAttribute('position', new T.Float32BufferAttribute(pos, 3)); front.setIndex(idx); front = front.toNonIndexed(); front.computeVertexNormals();
    { const N = front.attributes.normal; let s = 0; for (let i = 0; i < N.count; i++) s += N.getX(i) * nrm.x + N.getY(i) * nrm.y + N.getZ(i) * nrm.z; if (s < 0) front = flip(front); }   // the inside of the cap faces the beam
    const back = flip(front.clone().translate(-nrm.x * 0.012, -nrm.y * 0.012, -nrm.z * 0.012));
    const ring = o => { const out = []; for (let j = 0; j < NT; j++) { const t = j / NT * Math.PI * 2; out.push(p0.clone().addScaledVector(eu, AX * Math.cos(t)).addScaledVector(ev, BX * Math.sin(t)).addScaledVector(nrm, depth + o)); } return out; };
    const f = ring(0.002), bk = ring(-0.012), rp = [], ri = []; for (let j = 0; j < NT; j++) rp.push(...f[j].toArray(), ...bk[j].toArray());
    for (let j = 0; j < NT; j++) { const a = j * 2, c = ((j + 1) % NT) * 2; ri.push(a, a + 1, c, c, a + 1, c + 1); }
    let rg = new T.BufferGeometry(); rg.setAttribute('position', new T.Float32BufferAttribute(rp, 3)); rg.setIndex(ri); rg.computeVertexNormals(); rg = dbl(rg);
    const tvMast = A().systems && A().systems.services && A().systems.services.tv && A().systems.services.tv.mast, mp = tvMast && tvMast.p;   // the mast of the data (the east gable since 2026-11-30; the west gable before)
    const M0 = (mp ? V(mp[0], mp[1], n.p[2]) : V(-0.25, 1.2, 2.9)).sub(V(...n.p));   // the point on the mast the dish turns about when it is knocked out of line
    dynPart(k, 'dish', pairOf(k, 'dish'), mergeGeometries([nd(front), nd(back)]), M0); dynPart(k, 'rim', pairOf(k, 'dishrim'), rg, M0);
    const F = b.clone().multiplyScalar(0.62), Lw = p0.clone().addScaledVector(ev, -BX * 0.97).addScaledVector(nrm, depth * 0.94);
    rod(k, M(k, 'galv'), Lw, F, 0.009); k.put(pairOf(k, 'galv'), nd(new T.SphereGeometry(0.014, 8, 6).translate(Lw.x, Lw.y, Lw.z)));      // the feed arm
    const Bk = p0.clone().addScaledVector(nrm, -0.026);
    rod(k, M(k, 'galv'), M0.clone().add(V(0, 0, -0.04)), Bk, 0.013); rod(k, M(k, 'galv'), M0.clone().add(V(0, 0, 0.08)), Bk, 0.011);     // the back bracket, from the mast clamp
    k.put(pairOf(k, 'galv'), nd(new T.CylinderGeometry(0.03, 0.03, 0.06, 12).applyQuaternion(new T.Quaternion().setFromUnitVectors(UPV, eu)).translate(Bk.x, Bk.y, Bk.z)));   // the elevation hinge
    k.put(pairOf(k, 'galv'), nd(new T.CylinderGeometry(0.034, 0.034, 0.16, 12).rotateX(Math.PI / 2).translate(M0.x, M0.y, M0.z)));       // the clamp on the mast
    rod(k, M(k, 'black'), F.clone().addScaledVector(b, -0.05), Lw.clone().add(V(0, 0, -0.012)), 0.004, 5);                                 // the coax along the arm
    INFO.dish = { beam: b.toArray(), face: nrm.toArray(), offsetDeg: 24, rimWidthM: 2 * AX, rimHeightM: 2 * BX };
  };
  BUILD['tv-lnb'] = (k) => {   // at the focus: a small cylinder with a cap, pointing back at the reflector, its axis the beam
    const b = tvVec(), q = new T.Quaternion().setFromUnitVectors(UPV, b.clone().negate());
    k.put(pairOf(k, 'abs'), nd(new T.CylinderGeometry(0.022, 0.026, 0.1, 14).applyQuaternion(q))); k.put(pairOf(k, 'bluecap'), nd(new T.CylinderGeometry(0.03, 0.03, 0.02, 14).translate(0, -0.06, 0).applyQuaternion(q)));
    k.put(pairOf(k, 'dark'), nd(new T.CylinderGeometry(0.014, 0.024, 0.03, 12).translate(0, -0.08, 0).applyQuaternion(q))); k.put(pairOf(k, 'brass'), nd(new T.CylinderGeometry(0.008, 0.008, 0.03, 8).translate(0.02, 0.06, 0).applyQuaternion(q)));
  };
  BUILD['tv-antenna'] = (k, n) => {   // a Yagi on the same mast, boom along the data's direction (here -y), reflector grid at the back, 11 elements
    const L = (n.size && n.size[1]) || 1.0, dd = V(n.dir[0], n.dir[1], 0), lat = V(-n.dir[1], n.dir[0], 0), pt = (s, l, z = 0) => dd.clone().multiplyScalar(s).addScaledVector(lat, l).add(V(0, 0, z));
    rod(k, M(k, 'galv'), pt(-L / 2, 0), pt(L / 2, 0), 0.011);
    for (const dz of [-0.05, 0, 0.05]) rod(k, M(k, 'galv'), pt(-L / 2, -0.09, dz), pt(-L / 2, 0.09, dz), 0.0045, 5);
    rod(k, M(k, 'galv'), pt(-L / 2 + 0.1, -0.075), pt(-L / 2 + 0.1, 0.075), 0.005, 5);
    k.put(pairOf(k, 'dark'), nd(new T.BoxGeometry(0.04, 0.04, 0.03).translate(...pt(-L / 2 + 0.1, 0, -0.025).toArray())));
    for (let i = 0; i < 7; i++) { const s = -L / 2 + 0.22 + i * (L - 0.3) / 6, hl = 0.07 - i * 0.004; rod(k, M(k, 'galv'), pt(s, -hl), pt(s, hl), 0.004, 5); }
    k.put(pairOf(k, 'galv'), nd(new T.CylinderGeometry(0.03, 0.03, 0.08, 12).rotateX(Math.PI / 2).translate(0, 0, -0.03))); rod(k, M(k, 'galv'), V(0, 0, -0.03), pt(0, 0), 0.008);
  };

  // ---------- the weather station ----------
  BUILD['weather-mast'] = (k, n, D) => { k.cyl('galv', 0.03, D.h, 'z'); k.cyl('cast', 0.09, 0.02, 'z', 0, 0, -D.h / 2 + 0.31); k.cyl('galv', 0.036, 0.03, 'z', 0, 0, D.h / 2 - 0.015); };
  BUILD['pull-box'] = (k, n) => {
    const top = A().groundZ(n.p[0], n.p[1]) - n.p[2]; k.cyl('cast', 0.14, 0.018, 'z', 0, 0, top - 0.009); k.torus('graphite', 0.145, 0.01, 'z', 0, 0, top - 0.01); k.box('graphite', 0.1, 0.02, 0.012, 0, 0, top + 0.004);
    k.under = true; k.box('pitwall', 0.3, 0.3, 0.2, 0, 0, 0); k.under = false;
  };
  // the pull box of a conduit (2026-12-03, node type conduit-pull-box): a flush box in the wall with a lid, the way an installer draws one. Local x is out of the wall towards the room that has the cover
  // (systems.js place() turns it), the point of the data is the middle of the box: a 47 mm deep metal back box (boxDepthMm) in the wall, a thin flange and a 100 mm lid 8 mm proud, two lid screws and a
  // stripe in the colour of its system. Hidden with the in-wall runs; seen in x-ray, selected or traced.
  BUILD['conduit-pull-box'] = (k, n) => {
    const dp = ((n.props && n.props.boxDepthMm) || 47) / 1000, ds = Math.min(dp, 0.06);
    k.box('steel', ds, 0.09, 0.09, 0, 0, 0);                                  // the back box in the wall (with its knock-outs for the conduits it takes)
    k.box('plate', 0.004, 0.118, 0.118, ds / 2 + 0.002, 0, 0);               // the flange flush with the wall face
    k.box('white', 0.004, 0.1, 0.1, ds / 2 + 0.006, 0, 0);                    // the lid
    k.cyl('steel', 0.0055, 0.004, 'x', ds / 2 + 0.01, 0, 0.038); k.cyl('steel', 0.0055, 0.004, 'x', ds / 2 + 0.01, 0, -0.038);   // the lid screws
    k.box('sys', 0.002, 0.07, 0.01, ds / 2 + 0.0085, 0, -0.012);              // the stripe of the system
  };
  BUILD['data-logger'] = (k, n, D) => {
    k.box('abs', D.d, D.w, D.h); k.box('graphite', 0.006, D.w * 0.86, D.h * 0.86, D.d / 2 + 0.003); k.box('dark', 0.004, D.w * 0.5, D.h * 0.16, D.d / 2 + 0.008, 0, D.h * 0.22);
    for (let i = 0; i < 4; i++) k.cyl('steel', 0.006, 0.01, 'x', D.d / 2 + 0.01, -D.w * 0.3 + i * D.w * 0.2, -D.h * 0.2);
    k.part('lamp', lampMat('#35e07a'), new T.SphereGeometry(0.007, 8, 6), D.d / 2 + 0.01, D.w * 0.36, D.h * 0.34);
  };
  BUILD['sensor-connection'] = (k) => {   // the socket under the logger; the plug and its short cable are the moving parts (station.js)
    k.cyl('dark', 0.014, 0.02, 'z', 0, 0, 0.015); k.torus('brass', 0.014, 0.002, 'z', 0, 0, 0.005);
    const body = nd(new T.CylinderGeometry(0.0125, 0.0125, 0.04, 12).rotateX(Math.PI / 2).translate(0, 0, -0.02)), tip = nd(new T.CylinderGeometry(0.0065, 0.0065, 0.014, 8).rotateX(Math.PI / 2).translate(0, 0, 0.007)), ring = nd(new T.CylinderGeometry(0.0155, 0.0155, 0.01, 12).rotateX(Math.PI / 2).translate(0, 0, -0.012));
    const plug = k.part('plug', mat('black'), mergeGeometries([body, ring, tip]), 0, 0, 0.003); plug.userData.dynamic = true;
    const tail = k.part('tail', mat('dark'), nd(new T.CylinderGeometry(0.0028, 0.0028, 1, 6).rotateX(Math.PI / 2).translate(0, 0, -0.5)), 0, 0, -0.04); tail.userData.dynamic = true;
  };
  BUILD['air-temperature-sensor'] = (k) => {   // a radiation shield: seven white plates 0.14 m across, 2 cm apart, on a 0.25 m arm to the mast (local +x)
    for (let i = 0; i < 7; i++) k.cyl('abs', 0.07, 0.012, 'z', 0, 0, -0.06 + i * 0.02, 0.058, 20);
    k.cyl('abs', 0.03, 0.14, 'z', 0, 0, 0, 0.03); k.cyl('abs', 0.074, 0.008, 'z', 0, 0, 0.078, 0.04, 20); rod(k, M(k, 'galv'), V(0.07, 0, 0), V(0.25, 0, 0), 0.008); k.box('galv', 0.03, 0.05, 0.05, 0.25, 0, 0);
  };
  BUILD['humidity-sensor'] = (k) => { k.cyl('dark', 0.02, 0.04, 'z'); k.cyl('steel', 0.014, 0.006, 'z', 0, 0, -0.022); };
  BUILD.barometer = (k) => { k.cyl('dark', 0.006, 0.03, 'z', 0, 0.09, -0.13); };
  BUILD['cup-anemometer'] = (k) => {
    k.cyl('dark', 0.034, 0.06, 'z', 0, 0, -0.03); k.cyl('galv', 0.018, 0.02, 'z', 0, 0, 0.012);
    const gs = [nd(new T.CylinderGeometry(0.014, 0.014, 0.05, 10).rotateX(Math.PI / 2).translate(0, 0, 0.03))];
    for (let i = 0; i < 3; i++) { const a = i * Math.PI * 2 / 3; gs.push(nd(rodGeo(V(0, 0, 0.055), V(Math.cos(a) * 0.1, Math.sin(a) * 0.1, 0.055), 0.004, 5)));
      gs.push(hemi(0.028).applyMatrix4(new T.Matrix4().makeRotationZ(a)).translate(Math.cos(a) * 0.1, Math.sin(a) * 0.1, 0.055)); }
    dynPart(k, 'rotor', mat('abs'), mergeGeometries(gs));
  };
  BUILD['wind-vane'] = (k) => {   // the pivot on a 0.30 m arm east of the mast (local +y); the vane turns about z and points into the wind
    k.cyl('galv', 0.008, 0.1, 'z', 0, 0, -0.04); rod(k, M(k, 'galv'), V(0, 0, -0.07), V(0, 0.3, -0.07), 0.008);
    const gs = [nd(rodGeo(V(-0.1, 0, 0.03), V(0.13, 0, 0.03), 0.006, 6)), nd(new T.ConeGeometry(0.014, 0.05, 8).rotateZ(-Math.PI / 2).translate(0.155, 0, 0.03)), nd(new T.BoxGeometry(0.08, 0.004, 0.07).translate(-0.14, 0, 0.03)), nd(new T.CylinderGeometry(0.012, 0.012, 0.03, 8).rotateX(Math.PI / 2).translate(0, 0, 0.01))];
    dynPart(k, 'rotor', mat('red'), mergeGeometries(gs));
  };
  BUILD['rain-gauge'] = (k) => {
    k.cyl('galv', 0.02, 0.7, 'z', 0, 0, -0.5); k.cyl('abs', 0.08, 0.3, 'z', 0, 0, 0, 0.08, 20); k.torus('steel', 0.08, 0.006, 'z', 0, 0, 0.15); k.cyl('dark', 0.074, 0.004, 'z', 0, 0, 0.156); k.cyl('glass', 0.018, 0.14, 'z', 0.1, 0, 0);
    const w = k.part('water', mat('water'), new T.CylinderGeometry(0.012, 0.012, 1, 10).rotateX(Math.PI / 2).translate(0, 0, 0.5), 0.1, 0, -0.07); w.userData.dynamic = true; w.scale.set(1, 1, 0.001);
  };
  BUILD.pyranometer = (k) => { k.cyl('white', 0.05, 0.02, 'z'); k.cyl('black', 0.034, 0.006, 'z', 0, 0, 0.012); k.put(pairOf(k, 'glass'), nd(new T.SphereGeometry(0.025, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0, 0.012))); rod(k, M(k, 'galv'), V(0, -0.03, -0.015), V(0, -0.6, -0.015), 0.01); k.box('galv', 0.04, 0.05, 0.05, 0, -0.6, -0.015); };
  BUILD['co-detector'] = (k) => { k.cyl('white', 0.055, 0.035, 'z', 0, 0, -0.0175); k.cyl('plate', 0.04, 0.008, 'z', 0, 0, -0.039); k.part('lamp', lampMat('#35e07a'), new T.SphereGeometry(0.006, 8, 6), 0.03, 0, -0.037); };
}
