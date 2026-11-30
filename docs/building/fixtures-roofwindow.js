// The things of the roof window's solar drive (data 2026-11-30, system `roof-window`): the solar cell on the upper frame, the battery, the control unit with its radio
// receiver, the chain motor, the rain sensor, the interior blind's cassette and the radio wall switch, from three.js primitives at true size.
// fixtures.js calls installRoofWindow() with its kit. The types are EXACT (drawn at the point of the data, systems.js place()); all but the wall switch are made in
// WORLD axes: their boxes follow the roof plane (the tilted frame of `roofWindow.plane.basis`), so the node's size (an axis aligned box in the data) is turned back
// into the member's own width, length and thickness.
import * as THREE from 'three';
import { EXACT, WORLD, CAST, LIT, GLOW } from './fixtures-things.js';
import { app } from './app.js';

export const RW_TYPES = ['window-solar-panel', 'window-battery', 'window-control', 'window-motor', 'rain-sensor', 'window-blind', 'radio-switch'];
const T = THREE;

export function installRoofWindow(h) {
  const { BUILD, PAL, mat, lampMat } = h;
  for (const ty of RW_TYPES) EXACT.add(ty);
  for (const ty of RW_TYPES.filter(x => x !== 'radio-switch')) WORLD.add(ty);
  for (const ty of ['window-solar-panel', 'window-motor', 'rain-sensor', 'window-blind', 'window-control', 'window-battery']) CAST.add(ty);
  Object.assign(LIT, { 'window-control': s => s !== 'off', 'radio-switch': () => true });
  Object.assign(GLOW, { 'window-control': 1.6, 'radio-switch': 1.2 });
  Object.assign(PAL, { solarcell: ['#1a2a55', 0.25, 0.45], rwcase: ['#e9e8e2', 0.5, 0.05], rwdark: ['#2a2d33', 0.5, 0.3], rwalu: ['#aeb4ba', 0.35, 0.8] });
  // the roof plane of the data (up the slope, out of the roof); the fallback is the plane of the FZK-Haus north-west roof
  const basis = () => {
    const B = app.systems && app.systems.roofWindow && app.systems.roofWindow.plane && app.systems.roofWindow.plane.basis || { u: [-1, 0, 0], v: [0, -0.866, 0.5], n: [0, 0.5, 0.866] };
    return new T.Matrix4().makeBasis(new T.Vector3(...B.u), new T.Vector3(...B.v), new T.Vector3(...B.n));
  };
  // a member's own dimensions from the axis aligned size of the data: y = b cos + c sin, z = b sin + c cos with the slope angle
  const dims = n => {
    const s = n.size || [0.1, 0.05, 0.03], N = (app.systems && app.systems.roofWindow && app.systems.roofWindow.plane.basis.n) || [0, 0.5, 0.866], ny = Math.abs(N[1]), nz = Math.abs(N[2]), det = nz * nz - ny * ny;
    return [s[0], Math.max(0.004, (nz * s[1] - ny * s[2]) / det), Math.max(0.004, (nz * s[2] - ny * s[1]) / det)];   // y = b nz + c ny, z = b ny + c nz
  };
  // an oriented box / cylinder (axis along u) at an offset (across, along the slope, out of the roof) from the node's point
  const put = (k, name, g, off) => { g.applyMatrix4(basis().setPosition(...off)); k.put(mat(name, k.sys), g); };
  const ob = (k, name, a, b, c, off = [0, 0, 0]) => put(k, name, new T.BoxGeometry(a, b, c), rot(off));
  const cyl = (k, name, r, len, off = [0, 0, 0], seg = 14) => { const g = new T.CylinderGeometry(r, r, len, seg); g.rotateZ(Math.PI / 2); put(k, name, g, rot(off)); };
  // the offset in the plane's frame to world axes
  const rot = off => { const m = basis(), v = new T.Vector3(...off).applyMatrix4(new T.Matrix4().extractRotation(m)); return [v.x, v.y, v.z]; };
  const lampAt = (k, name, colour, r, off) => { const v = rot(off); return k.part(name, lampMat(colour), new T.SphereGeometry(r, 8, 6), v[0], v[1], v[2]); };

  BUILD['window-solar-panel'] = (k, n) => {   // a thin cell in the aluminium cover of the upper frame, facing the sky
    const [a, b, c] = dims(n);
    ob(k, 'pvframe', a, b, c); ob(k, 'solarcell', a * 0.92, b * 0.78, 0.004, [0, 0, c / 2 + 0.001]);
    for (const x of [-0.5, 0, 0.5]) ob(k, 'rwalu', 0.0015, b * 0.78, 0.0015, [x * a * 0.62, 0, c / 2 + 0.003]);
  };
  BUILD['window-battery'] = (k, n) => {
    const [a, b, c] = dims(n);
    ob(k, 'rwdark', a, b, c); ob(k, 'green', a * 0.5, b * 0.7, 0.003, [-a * 0.12, 0, c / 2 + 0.001]); ob(k, 'brass', 0.012, b * 0.4, 0.006, [a / 2 + 0.006, 0, 0]);
  };
  BUILD['window-control'] = (k, n) => {   // the receiver and the rain-sensor input: a small case with a status lamp
    const [a, b, c] = dims(n);
    ob(k, 'rwcase', a, b, c); ob(k, 'rwdark', a * 0.3, b * 0.6, 0.003, [a * 0.2, 0, c / 2 + 0.001]); ob(k, 'rwalu', 0.016, 0.004, 0.012, [-a / 2 - 0.008, 0, 0]);
    lampAt(k, 'lamp', '#35e07a', 0.004, [-a * 0.28, 0, c / 2 + 0.003]);
  };
  BUILD['window-motor'] = (k, n) => {   // a gear housing and the chain that acts on the sash
    const [a, b, c] = dims(n);
    ob(k, 'rwdark', a, b, c); cyl(k, 'rwalu', Math.min(b, c) * 0.34, a * 0.5, [a * 0.18, 0, 0]);
    ob(k, 'steel', 0.012, 0.22, 0.006, [-a * 0.15, -b / 2 - 0.11, -c * 0.1]);
  };
  BUILD['rain-sensor'] = (k, n) => {   // a plate with a fine heated grid on the outside of the upper frame
    const [a, b, c] = dims(n);
    ob(k, 'rwcase', a, b, c); ob(k, 'rwdark', a * 0.8, b * 0.7, 0.003, [0, 0, c / 2 + 0.001]);
    for (let i = -3; i <= 3; i++) ob(k, 'rwalu', a * 0.76, 0.0016, 0.002, [0, i * b * 0.09, c / 2 + 0.0025]);
  };
  BUILD['window-blind'] = (k, n) => {   // the cassette in the head reveal, across the width
    const [a] = dims(n), r = 0.026;
    cyl(k, 'white', r, a - 0.02, [0, 0, 0], 18); for (const s of [-1, 1]) cyl(k, 'rwalu', r + 0.004, 0.012, [s * (a / 2 - 0.006), 0, 0], 18);
    ob(k, 'rwcase', a - 0.02, 0.012, 0.02, [0, -0.02, -0.03]);
  };
  BUILD['radio-switch'] = (k) => {   // a wall switch with three keys: up, stop, down; the local frame is the wall's (x out of the wall)
    k.box('plate', 0.012, 0.085, 0.1, 0.006);
    for (const z of [0.03, 0, -0.03]) k.box('white', 0.008, 0.06, 0.024, 0.016, 0, z);
    k.part('lamp', lampMat('#35e07a'), new T.SphereGeometry(0.004, 8, 6), 0.02, 0.032, 0.05);
  };
}
