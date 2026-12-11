// Parts of the building-services layer, built from three.js primitives at true size.
//
// Local frame of every fixture: x = out of the surface it is mounted on (the wall normal,
// the node's `dir`), y = along the surface, z = up. Wall plates have their back at x = 0
// (the wall face); bodies with a `size` ([width, depth, height]) are centred on the node's
// point. Ceiling fixtures have the ceiling at z = 0 and hang toward -z. Everything of one
// fixture that is static is merged into one mesh per material, so a fixture costs 1 to 4
// draw calls; levers, lamps and fans are separate small meshes that change with the state.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { installExtra, NEW_SIZES, CAST } from './fixtures-things.js';
import { installPool } from './fixtures-pool.js';
import { installRoofWindow } from './fixtures-roofwindow.js';
import { installGas } from './fixtures-gas.js';
import { installKit, kitRunRadius } from './fixtures-kit.js';
import { installBasement } from './fixtures-basement.js';
import { installReservoir } from './fixtures-reservoir.js';
import { depthPairs } from './zfight.js';

// name: [colour, roughness, metalness]
const PAL = {
  plate: ['#efece3', 0.5, 0], dark: ['#23262c', 0.6, 0.1], rubber: ['#17181b', 0.9, 0], metal: ['#a4abb2', 0.35, 0.85],
  steel: ['#cdd2d6', 0.35, 0.6], brass: ['#c9a14a', 0.35, 0.85], white: ['#f3f2ee', 0.45, 0], ceramic: ['#f6f7f8', 0.16, 0],
  cab: ['#e6e4dd', 0.55, 0], grey: ['#8e959e', 0.6, 0.2], graphite: ['#4b5058', 0.5, 0.3], red: ['#c9302c', 0.5, 0],
  yellow: ['#e6b422', 0.5, 0], green: ['#3aa05a', 0.5, 0], blue: ['#2e72c6', 0.5, 0], tank: ['#d3dbe6', 0.45, 0.1],
  plaster: ['#ebe6da', 0.9, 0], wood: ['#b88a58', 0.6, 0], chrome: ['#dfe3e8', 0.12, 1], louvre: ['#b9bec4', 0.5, 0.4],
  // energy and the outdoor connections
  pole: ['#8b6b3e', 0.9, 0], pole2: ['#7a5a34', 0.9, 0], cabgrey: ['#9aa0a6', 0.5, 0.15], cast: ['#6b6f73', 0.6, 0.55], pvframe: ['#2b2f36', 0.45, 0.65], pvrail: ['#b8bec6', 0.4, 0.8],
  meterwhite: ['#f5f5f5', 0.4, 0], orange: ['#e8731a', 0.5, 0], insulator: ['#c9d6d0', 0.3, 0],
  'conduit-uv': ['#16181b', 0.75, 0.05],   // the UV-resistant conduit outside the house (2026-12-03): solid black
};
// the conduits of the data and television cables (2026-12-03), drawn in x-ray as a translucent tube round the cable: one tint per signal, the spare (empty) conduits pale.
// The tints are apart from every system colour (electricity is yellow, heating orange, cooling teal): data lime, television magenta. The cable inside glows in the same
// tint (systems.js), so the two read in the walls from across the garden.
export const CONDUIT_TINT = { 'conduit-data': '#a6ff4d', 'conduit-tv': '#ff5ad1', 'conduit-spare': '#dfe6ef' };
// the level of the lawn the page draws (scene.js ground.position.z); the IFC terrain (services.terrainZ) is 0.27 m lower
export const GZ = -0.03;
// the ground under a node (the land layer's terrain when it is loaded, else the legacy lawn level): covers, lids and grates of things that come up to the surface sit flush on it
export const gzAt = n => app.groundZ(n.p[0], n.p[1]);
const cache = new Map();
const tmpC = new THREE.Color();
// -> {live, dead}: the normal material and the grey one for things without power or water
export function mat(name, sys) {
  const key = name === 'sys' ? 'sys' + sys : name;
  let p = cache.get(key); if (p) return p;
  let live;
  if (name === 'glass') live = new THREE.MeshStandardMaterial({ color: '#bfe3f2', roughness: 0.05, metalness: 0, transparent: true, opacity: 0.26, depthWrite: false, side: THREE.DoubleSide });
  else if (name === 'pitwall') live = new THREE.MeshStandardMaterial({ color: '#a7a9a4', roughness: 0.9, metalness: 0, transparent: true, opacity: 0.3, depthWrite: false });   // concrete rings of the meter pit, seen through the ground
  else if (CONDUIT_TINT[name]) live = new THREE.MeshStandardMaterial({ color: CONDUIT_TINT[name], roughness: 0.3, metalness: 0, transparent: true, opacity: name === 'conduit-spare' ? 0.36 : 0.55, depthWrite: false });   // a conduit tube round a cable: see-through, the cable inside it shows
  else {
    const s = name === 'sys' ? [sys || '#8895aa', 0.45, 0.15] : (PAL[name] || PAL.grey);
    live = new THREE.MeshStandardMaterial({ color: s[0], roughness: s[1], metalness: s[2] });
  }
  if (live.metalness > 0.3 && app.envTexture) { live.envMap = app.envTexture; live.envMapIntensity = 0.3; }
  const c = tmpC.set(live.color), l = c.r * 0.3 + c.g * 0.59 + c.b * 0.11;
  const dead = live.clone(); dead.color.setRGB(l * 0.55 + 0.12, l * 0.55 + 0.12, l * 0.55 + 0.13); dead.metalness = Math.min(live.metalness, 0.2); dead.envMap = null;
  p = { live, dead }; cache.set(key, p); return p;
}
// a lamp or LED: its own material, so it can glow on its own
export function lampMat(color = '#fff1d0') {
  const live = new THREE.MeshStandardMaterial({ color: '#f4f0e6', emissive: color, emissiveIntensity: 0, roughness: 0.4 });
  const dead = new THREE.MeshStandardMaterial({ color: '#8c8f94', roughness: 0.8 });
  return { live, dead, glowColor: color };
}
const variants = new Map();   // material -> {hi:Map, fade}
// highlight (emissive tint) and fade (isolate) variants of a material, made once
export function variant(m, kind, hex) {
  let v = variants.get(m); if (!v) { v = { hi: new Map(), fade: null }; variants.set(m, v); }
  if (kind === 'fade') {
    if (!v.fade) { v.fade = m.clone(); v.fade.transparent = true; v.fade.opacity = 0.07; v.fade.depthWrite = false; v.fade.emissive?.setHex(0); v.fade.emissiveIntensity = 0; }
    return v.fade;
  }
  let h = v.hi.get(hex);
  if (!h) { h = m.clone(); h.emissive = new THREE.Color(hex); h.emissiveIntensity = 0.85; h.color.lerp(tmpC.setHex(hex), 0.35); v.hi.set(hex, h); }
  return h;
}

// ---------- the kit: collects geometry by material ----------
// A polygon-offset rank per node type: two different fixtures that touch (a dishwasher against a sink, a bonding bar on the panel) start their material
// groups at different offsets, so the faces they share in one plane (a back against a back) do not fight. Types not listed start at 0.
const TYPE_RANK = { dishwasher: 0, sink: 2, 'socket-appliance': 1, 'bonding-bar': 2, panel: 0, stack: 2, 'pre-wall': 0, wc: 1, 'pool-cover': 1 };   // wc on the pre-wall, the cover on the pool's shell
class Kit {
  constructor(sys) { this.rank = 0; this.sys = sys; this.by = new Map(); this.byU = new Map(); this.under = false; this.dyn = {}; this.group = new THREE.Group(); }
  // `under` = true: what is put next is below the ground (drawn only when the ground is see-through: x-ray, cutaway)
  put(m, g, x = 0, y = 0, z = 0) { g.translate(x, y, z); if (!this.bodyBox) { g.computeBoundingBox(); this.bodyBox = g.boundingBox.clone(); this.bodyPiece = g; } const by = this.under ? this.byU : this.by; if (!by.has(m)) by.set(m, []); by.get(m).push(g); }   // the first piece is the body (its box: finish())
  box(m, d, w, h, x = 0, y = 0, z = 0) { this.put(m, new THREE.BoxGeometry(d, w, h), x, y, z); }
  cyl(m, r, len, axis = 'z', x = 0, y = 0, z = 0, r2 = r, seg = 18) {
    const g = new THREE.CylinderGeometry(r2, r, len, seg);
    if (axis === 'z') g.rotateX(Math.PI / 2); else if (axis === 'x') g.rotateZ(Math.PI / 2);
    this.put(m, g, x, y, z);
  }
  sph(m, r, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1) { const g = new THREE.SphereGeometry(r, 14, 10); g.scale(sx, sy, sz); this.put(m, g, x, y, z); }
  torus(m, r, t, axis = 'x', x = 0, y = 0, z = 0) { const g = new THREE.TorusGeometry(r, t, 6, 24); if (axis === 'x') g.rotateY(Math.PI / 2); else if (axis === 'y') g.rotateX(Math.PI / 2); this.put(m, g, x, y, z); }
  // a separate mesh with its own material pair (a lamp, a lever): geometry g at (x,y,z)
  part(name, pair, g, x = 0, y = 0, z = 0) {
    const mesh = new THREE.Mesh(g, pair.live); mesh.position.set(x, y, z); mesh.userData.mats = pair; mesh.userData.zi = -1; this.group.add(mesh); this.dyn[name] = mesh; return mesh;
  }
  finish() {
    let zi = 0; const made = [];
    // the pieces of the body's own material that stand out of the body (the slats of the gas detector, the knob of the washing machine) are a group of their
    // own: in one mesh with the body they would share its offset and could not be put in front of a detail that lies between them and the body
    const lists = [];
    for (const [by, under] of [[this.by, false], [this.byU, true]]) for (const [name, gs] of by) {
      if (!gs.includes(this.bodyPiece) || gs.length < 2) { lists.push([name, gs, under]); continue; }
      const B = this.bodyBox.clone().expandByScalar(0.0005), inside = [], outside = [];
      for (const g of gs) { if (g === this.bodyPiece) { inside.push(g); continue; } g.computeBoundingBox(); (B.containsBox(g.boundingBox) ? inside : outside).push(g); }
      lists.push([name, inside, under]); if (outside.length) lists.push([name, outside, under]);
    }
    for (const [name, gs, under] of lists) {
      const geo = gs.length === 1 ? gs[0] : mergeGeometries(gs.some(g => !g.index) ? gs.map(g => { g = g.index ? g.toNonIndexed() : g; if (g.attributes.uv) g.deleteAttribute('uv'); return g; }) : gs, false);   // pieces made without an index or UVs (fixtures-things.js) are merged non-indexed, without UVs
      const pair = typeof name === 'string' ? mat(name, this.sys) : name;
      const mesh = new THREE.Mesh(geo, pair.live); mesh.userData.mats = pair; mesh.userData.zi = (zi++ + this.rank) % 4; if (under) mesh.userData.under = true; this.group.add(mesh);   // the material groups of one fixture get different polygon offsets (batch.js)
      made.push(mesh);
    }
    // Polygon offsets by depth. Before 2026-11-30 the groups got offsets 0..3 in the order their materials were first used, whatever their place: a detail
    // 2 to 12 mm proud of the body (the outdoor units' dark fan front, the panel's door, the hood's filter ...) often had a HIGHER offset than the body, so
    // the body won once the gap fell under the depth step, far away or with the small near plane of first person and flight (app.findNearCoplanar listed
    // them; the owner: "the black of the A/C disappears far away").
    // The order of the groups in depth (zfight.js depthPairs: faces that are parallel, face the same way, overlap and lie up to 15 mm apart): a group with a
    // face in front of another's wins: it gets the lower offset (a detail on the body, the metal ring on the dark fan front); one behind the body's face (the
    // fan inside the casing) gets a higher one; two in one plane get different ones (findCoplanar). The groups are sorted by these constraints (a cycle is
    // broken at the first group left) and numbered from the front; the body (the largest box) keeps the fixture's rank and the others sit before or after
    // it: userData.offset, which systems.js uses.
    // the moving parts (a fan, a lamp, a lever: part()) take part in the order too, at their place in the fixture
    const parts = []; this.group.traverse(m => { if (m.isMesh && m.userData.mats && !made.includes(m)) parts.push(m); });   // also inside a pivot (a flap's blade)
    const all = [...made, ...parts];
    if (all.length > 1 && made.length) {
      const geo = m => { if (!parts.includes(m)) return m.geometry; m.updateWorldMatrix(true, false); return m.geometry.clone().applyMatrix4(m.matrixWorld); }, geos = all.map(geo);   // the kit's group is not placed yet: its world is the fixture's frame
      const body = 0;   // the body is put first by every builder (the casing, the plate, the box)
      // only faces at or beyond the body's surface along their own normal count (the back of a plate lying on the body, inside it, is never seen)
      geos[body].computeBoundingBox(); const BB = this.bodyBox || geos[body].boundingBox, corners = [0, 1, 2, 3, 4, 5, 6, 7].map(c => new THREE.Vector3(c & 1 ? BB.max.x : BB.min.x, c & 2 ? BB.max.y : BB.min.y, c & 4 ? BB.max.z : BB.min.z));
      const outer = tr => tr.n.dot(tr.a) >= Math.max(...corners.map(c => tr.n.dot(c))) - 0.0015;
      const before = all.map(() => new Map()), dp = depthPairs(geos, 15, outer);   // before[i]: the groups that must come in front of i, with the area at stake
      dp.same = depthPairs(geos, 1.2).same;   // one plane: every face counts (a back or a bottom can be seen from below or through a gap)
      for (const [f, b, a] of dp.front) before[b].set(f, (before[b].get(f) || 0) + a);   // (two in one plane need no rule of their own: every group gets its own offset below)
      const order = [], left = new Set(all.keys()), owed = i => [...before[i]].reduce((s, [b, a]) => s + (left.has(b) ? a : 0), 0);
      // a cycle (A in front of B on one side, B in front of A on another) is broken where the least area loses
      while (left.size) { let next = [...left].find(i => owed(i) === 0); if (next == null) next = [...left].reduce((m, i) => (owed(i) < owed(m) ? i : m)); order.push(next); left.delete(next); }
      // levels, not one offset per group: a group is one level behind the deepest group that must be in front of it, so groups that never meet share an
      // offset (fewer batches, fewer draw calls); two in one plane are put on different levels
      const pos = new Map(order.map((i, p) => [i, p])), level = new Array(all.length).fill(0);
      for (const i of order) for (const [f] of before[i]) if (pos.get(f) < pos.get(i)) level[i] = Math.max(level[i], level[f] + 1);
      for (let pass = 0; pass < all.length; pass++) { let moved = false; for (const [i, j] of dp.same) if (level[i] === level[j]) { const k = pos.get(i) > pos.get(j) ? i : j; level[k]++; moved = true; } for (const i of order) for (const [f] of before[i]) if (pos.get(f) < pos.get(i) && level[i] <= level[f]) { level[i] = level[f] + 1; moved = true; } if (!moved) break; }
      const base = all[body].userData.zi;
      all.forEach((m, i) => { m.userData.offset = base + level[i] - level[body]; });
      geos.forEach((g, i) => { if (parts.includes(all[i])) g.dispose(); });   // the moved copies of the parts were only for the order
      if (this.bodyBox) this.group.userData.bodyBox = this.bodyBox.clone();   // for app.findNearCoplanar: the faces of the fixture that can be seen
    }
    // keep material names as strings: a key may be 'sys', resolved at put time
    return this.group;
  }
}
// Kit keys are material pairs: wrap helper methods so builders can say 'plate' / 'sys'
function wrap(k) {
  const raw = { box: k.box, cyl: k.cyl, sph: k.sph, torus: k.torus };
  const pair = n => (typeof n === 'string' ? mat(n, k.sys) : n);
  k.box = (m, ...a) => raw.box.call(k, pair(m), ...a);
  k.cyl = (m, ...a) => raw.cyl.call(k, pair(m), ...a);
  k.sph = (m, ...a) => raw.sph.call(k, pair(m), ...a);
  k.torus = (m, ...a) => raw.torus.call(k, pair(m), ...a);
  return k;
}
const FRONT = 0.215;     // modules sit on the front of the distribution board (0.21 m deep)

// ---------- one builder per node type ----------
// D = {w, d, h}: from node.size ([width, depth, height]) or the default. k.dyn holds parts that change.
const plate = (k, w = 0.08, h = 0.08, t = 0.012) => k.box('plate', t, w, h, t / 2, 0, 0);
const BUILD = {
  'grid-connection': (k, n, D) => { k.box('metal', D.d, D.w, D.h); k.box('graphite', 0.012, D.w * 0.88, D.h * 0.88, D.d / 2 + 0.006); k.box('yellow', 0.014, 0.09, 0.05, D.d / 2 + 0.007, 0, D.h * 0.3); k.box('brass', 0.016, 0.03, 0.06, D.d / 2 + 0.008, D.w * 0.3, -0.05); },
  panel: (k, n, D) => { k.box('cab', D.d, D.w, D.h); k.box('grey', 0.008, D.w * 0.94, D.h * 0.95, D.d / 2 + 0.004); k.box('dark', 0.004, D.w * 0.8, D.h * 0.45, D.d / 2 + 0.009, 0, D.h * 0.12); k.box('metal', 0.012, 0.025, 0.07, D.d / 2 + 0.01, D.w * 0.4, -D.h * 0.3); },
  meter: (k) => { k.box('white', 0.06, 0.17, 0.14, FRONT + 0.03); k.box('dark', 0.004, 0.11, 0.035, FRONT + 0.062, 0, 0.03); k.cyl('red', 0.012, 0.004, 'x', FRONT + 0.062, 0, -0.035); },
  breaker: (k, n) => { const main = n.props && n.props.main; const w = main ? 0.08 : 0.055;
    k.box('white', 0.05, w, 0.095, FRONT + 0.025); k.box('sys', 0.004, w * 0.8, 0.01, FRONT + 0.052, 0, 0.032);
    k.part('lever', mat('dark'), new THREE.BoxGeometry(0.012, w * 0.3, 0.026), FRONT + 0.056, 0, 0.0); },
  rcd: (k) => { k.box('white', 0.05, 0.075, 0.095, FRONT + 0.025); k.box('yellow', 0.006, 0.02, 0.014, FRONT + 0.052, 0.02, 0.03);
    k.part('lever', mat('dark'), new THREE.BoxGeometry(0.012, 0.024, 0.026), FRONT + 0.056, -0.015, 0); },
  socket: (k) => { plate(k); k.cyl('white', 0.029, 0.006, 'x', 0.015); k.cyl('dark', 0.004, 0.01, 'x', 0.016, 0.0095, 0); k.cyl('dark', 0.004, 0.01, 'x', 0.016, -0.0095, 0); },
  'socket-appliance': (k) => { plate(k, 0.09, 0.09); k.cyl('white', 0.03, 0.006, 'x', 0.015); k.torus('yellow', 0.031, 0.003, 'x', 0.017); k.cyl('dark', 0.004, 0.01, 'x', 0.016, 0.0095, 0); k.cyl('dark', 0.004, 0.01, 'x', 0.016, -0.0095, 0); },
  switch: (k) => { plate(k); k.box('white', 0.008, 0.05, 0.056, 0.016); },
  dimmer: (k) => { plate(k); k.cyl('white', 0.02, 0.012, 'x', 0.018); },
  thermostat: (k) => { plate(k, 0.09, 0.09); k.box('dark', 0.003, 0.05, 0.03, 0.0135, 0, 0.012); k.cyl('white', 0.014, 0.01, 'x', 0.017, 0, -0.022); },
  doorbell: (k) => { k.box('metal', 0.014, 0.05, 0.1, 0.007); k.cyl('white', 0.013, 0.01, 'x', 0.017, 0, 0.012); k.torus('yellow', 0.014, 0.002, 'x', 0.016, 0, 0.012); },
  'data-outlet': (k) => { plate(k); k.box('dark', 0.004, 0.022, 0.022, 0.014, 0.017, 0); k.box('dark', 0.004, 0.022, 0.022, 0.014, -0.017, 0); k.box('blue', 0.003, 0.05, 0.005, 0.0135, 0, 0.03); },
  'bonding-bar': (k) => { k.box('plaster', 0.01, 0.34, 0.12, 0.005); k.box('brass', 0.012, 0.3, 0.02, 0.016); for (let i = -2; i <= 2; i++) k.cyl('steel', 0.006, 0.02, 'x', 0.026, i * 0.06, 0); },   // the main equipotential bonding bar: a brass bar on a plate
  junction: (k) => { k.box('white', 0.04, 0.1, 0.1, 0.02); k.cyl('dark', 0.009, 0.02, 'z', 0, 0.03, 0.058); k.cyl('dark', 0.009, 0.02, 'z', 0, -0.03, 0.058); },
  'light-ceiling': (k, n) => {
    k.cyl('white', 0.165, 0.03, 'z', 0, 0, -0.015); k.part('lamp', lampMat(), new THREE.CylinderGeometry(0.15, 0.15, 0.02, 24).rotateX(Math.PI / 2), 0, 0, -0.04);
    const drop = n.props && +n.props.dropM;   // a pendant: a thin cord up to the roof underside, with a small canopy
    if (drop > 0.05) { k.cyl('dark', 0.004, drop, 'z', 0, 0, drop / 2); k.cyl('white', 0.05, 0.02, 'z', 0, 0, drop - 0.01); }
  },
  // an installation wall: a plain plaster box, part of the house look
  'pre-wall': (k, n, D) => { k.box('plaster', D.d, D.w, D.h); },
  'light-spot': (k) => { k.cyl('metal', 0.048, 0.03, 'z', 0, 0, -0.015); k.part('lamp', lampMat(), new THREE.CylinderGeometry(0.034, 0.034, 0.01, 16).rotateX(Math.PI / 2), 0, 0, -0.032); },
  'light-wall': (k) => { k.box('plate', 0.012, 0.1, 0.22, 0.006); k.box('white', 0.09, 0.12, 0.18, 0.057); k.part('lamp', lampMat(), new THREE.BoxGeometry(0.08, 0.1, 0.012), 0.057, 0, -0.096); },
  'light-outdoor': (k) => { k.box('graphite', 0.1, 0.18, 0.24, 0.05); k.box('graphite', 0.14, 0.2, 0.02, 0.07, 0, 0.13); k.part('lamp', lampMat('#fff4dc'), new THREE.BoxGeometry(0.008, 0.15, 0.2), 0.101, 0, 0); },
  'smoke-detector': (k) => { k.cyl('white', 0.055, 0.035, 'z', 0, 0, -0.0175); k.cyl('plate', 0.04, 0.008, 'z', 0, 0, -0.039);
    k.part('lamp', lampMat('#ff3b30'), new THREE.SphereGeometry(0.006, 8, 6), 0.03, 0, -0.037); },
  'access-point': (k) => { k.cyl('white', 0.1, 0.03, 'z', 0, 0, -0.015); k.part('lamp', lampMat('#3d8bff'), new THREE.TorusGeometry(0.06, 0.004, 6, 24), 0, 0, -0.032); },
  'vent-supply': (k) => { k.cyl('white', 0.07, 0.014, 'z', 0, 0, -0.007); k.cyl('white', 0.06, 0.012, 'z', 0, 0, -0.02, 0.03); k.torus('sys', 0.066, 0.004, 'z', 0, 0, -0.014); },
  'vent-extract': (k) => { k.cyl('white', 0.07, 0.014, 'z', 0, 0, -0.007); k.cyl('grey', 0.045, 0.012, 'z', 0, 0, -0.02, 0.045); k.torus('sys', 0.066, 0.004, 'z', 0, 0, -0.014); },
  'fibre-entry': (k) => { k.box('white', 0.05, 0.14, 0.1, 0.025); k.box('dark', 0.004, 0.1, 0.03, 0.052, 0, 0.02); k.cyl('yellow', 0.012, 0.03, 'x', 0.06, -0.04, -0.025); k.part('lamp', lampMat('#35e07a'), new THREE.SphereGeometry(0.004, 8, 6), 0.053, 0.04, 0.02); },
  router: (k) => { k.box('white', 0.04, 0.22, 0.14, 0.02); k.box('dark', 0.004, 0.18, 0.012, 0.042, 0, 0.04); k.part('lamp', lampMat('#35e07a'), new THREE.BoxGeometry(0.004, 0.1, 0.006), 0.044, 0, 0.0); },
  'net-switch': (k) => { k.box('graphite', 0.05, 0.3, 0.045, 0.025); k.box('dark', 0.004, 0.24, 0.02, 0.052); k.part('lamp', lampMat('#35e07a'), new THREE.BoxGeometry(0.004, 0.2, 0.006), 0.054, 0, 0.0); },
  'water-entry': (k) => { k.cyl('metal', 0.034, 0.012, 'x', 0.006); k.cyl('sys', 0.0165, 0.14, 'x', 0.07); },
  'water-meter': (k) => { k.cyl('brass', 0.04, 0.1, 'z', 0.07); k.cyl('white', 0.05, 0.03, 'z', 0.07, 0, 0.065); k.cyl('dark', 0.036, 0.004, 'z', 0.07, 0, 0.082); k.cyl('sys', 0.0165, 0.14, 'x', 0.07, 0, 0, 0.0165, 12); },
  valve: (k) => { k.cyl('sys', 0.0165, 0.14, 'x', 0.07); k.sph('brass', 0.032, 0.07); k.cyl('brass', 0.011, 0.07, 'z', 0.07, 0, 0.05);
    k.part('lever', mat('sys', k.sys), new THREE.BoxGeometry(0.1, 0.014, 0.014), 0.07, 0, 0.09); },
  'outdoor-tap': (k) => { k.box('metal', 0.012, 0.07, 0.07, 0.006); k.cyl('brass', 0.011, 0.09, 'x', 0.05, 0, 0.01); k.cyl('brass', 0.007, 0.05, 'z', 0.07, 0, 0.03); k.box('red', 0.012, 0.05, 0.012, 0.07, 0, 0.056); },
  drain: (k, n) => {
    if (n.p[2] < 0.12) { k.cyl('chrome', 0.07, 0.012, 'z', 0, 0, 0.006); k.cyl('dark', 0.05, 0.004, 'z', 0, 0, 0.013); return; }
    k.cyl('sys', 0.028, 0.07, 'x', 0.035); k.cyl('metal', 0.034, 0.012, 'x', 0.006);
  },
  stack: (k) => { k.cyl('sys', 0.055, 0.3, 'z', 0.06, 0, 0.1); k.cyl('sys', 0.055, 0.14, 'x', 0.04, 0, -0.05); k.cyl('metal', 0.07, 0.02, 'z', 0.06, 0, 0.12); },
  'vent-stack': (k) => { k.cyl('sys', 0.055, 0.5, 'z', 0, 0, 0); k.cyl('graphite', 0.07, 0.04, 'z', 0, 0, 0.27, 0.06); },
  'sewer-connection': (k, n) => {   // the pipe at the invert (the node's own point), a chamber shaft up to the cover, the cover flush with the ground
    const top = gzAt(n) - n.p[2];
    k.cyl('sys', 0.05, 0.4, 'x', 0.2); k.under = true; k.cyl('pitwall', 0.3, top + 0.2, 'z', 0.2, 0, (top - 0.2) / 2, 0.3); k.under = false;
    k.cyl('metal', 0.34, 0.02, 'z', 0.2, 0, top - 0.01); k.torus('dark', 0.3, 0.012, 'z', 0.2, 0, top - 0.012);
  },
  basin: (k, n, D) => { // wall-hung, p is the centre of the bounding box; rim at the top
    k.box('ceramic', D.d, D.w, D.h * 0.7, 0, 0, -D.h * 0.15); k.box('ceramic', D.d * 0.5, D.w * 0.96, D.h * 0.3, -D.d * 0.2, 0, D.h * 0.2);
    k.box('dark', D.d * 0.7, D.w * 0.72, 0.006, 0.02, 0, D.h * 0.2 + 0.004);
    k.cyl('chrome', 0.014, 0.1, 'z', -D.d / 2 + 0.06, 0, D.h * 0.2 + 0.05); k.cyl('chrome', 0.008, 0.07, 'x', -D.d / 2 + 0.1, 0, D.h * 0.2 + 0.095); },
  wc: (k, n, D) => { // wall-hung bowl; the bounding box is 0.2 above the floor
    const z0 = -D.h / 2;
    const g = new THREE.CylinderGeometry(0.17, 0.17, D.h * 0.55, 24); g.rotateX(Math.PI / 2); g.scale(1.45, 1, 1); k.put(mat('ceramic'), g, 0.02, 0, z0 + D.h * 0.275);
    k.box('ceramic', 0.14, 0.34, D.h * 0.55, -D.d / 2 + 0.07, 0, z0 + D.h * 0.275);
    const s = new THREE.CylinderGeometry(0.16, 0.16, 0.025, 24); s.rotateX(Math.PI / 2); s.scale(1.4, 1, 1); k.put(mat('white'), s, 0.02, 0, z0 + D.h * 0.55 + 0.012);
    k.box('white', 0.04, 0.3, 0.34, -D.d / 2 + 0.02, 0, z0 + D.h * 0.55 + 0.17);
    k.box('chrome', 0.01, 0.2, 0.14, -D.d / 2 - 0.005 + 0.0, 0, z0 + D.h + 0.5); },
  shower: (k, n) => { // mixer on the wall, tray on the floor, screen on the open sides
    const zf = -n.p[2];
    k.cyl('chrome', 0.03, 0.02, 'x', 0.01); k.cyl('chrome', 0.012, 0.1, 'x', 0.06); k.box('chrome', 0.03, 0.012, 0.1, 0.09, 0, 0);
    k.cyl('chrome', 0.008, 0.9, 'z', 0.02, 0, 0.45); k.cyl('chrome', 0.1, 0.012, 'z', 0.2, 0, 0.9); k.cyl('chrome', 0.008, 0.18, 'x', 0.11, 0, 0.9);
    k.box('white', 0.9, 0.9, 0.03, 0.45, 0, zf + 0.015); k.cyl('chrome', 0.05, 0.004, 'z', 0.45, 0, zf + 0.031);
    k.box('glass', 0.008, 0.9, 1.95, 0.9, 0, zf + 0.03 + 0.975); k.box('glass', 0.9, 0.008, 1.95, 0.45, -0.45, zf + 0.03 + 0.975);
    k.box('chrome', 0.014, 0.014, 1.95, 0.9, -0.45, zf + 1.005); k.box('chrome', 0.014, 0.9, 0.014, 0.9, 0, zf + 1.98); k.box('chrome', 0.9, 0.014, 0.014, 0.45, -0.45, zf + 1.98); },
  sink: (k, n, D) => { // kitchen sink unit: cabinet, worktop, basin, tap
    k.box('cab', D.d, D.w, D.h - 0.05, 0, 0, -0.025); k.box('wood', D.d + 0.02, D.w, 0.04, 0.01, 0, D.h / 2 - 0.02);
    k.box('steel', D.d * 0.6, D.w * 0.55, 0.004, 0.02, -D.w * 0.1, D.h / 2 + 0.002); k.box('dark', D.d * 0.5, D.w * 0.45, 0.002, 0.02, -D.w * 0.1, D.h / 2 + 0.005);
    k.cyl('chrome', 0.016, 0.26, 'z', -D.d / 2 + 0.08, -D.w * 0.1, D.h / 2 + 0.13); k.cyl('chrome', 0.009, 0.13, 'x', -D.d / 2 + 0.14, -D.w * 0.1, D.h / 2 + 0.25);
    k.box('graphite', 0.01, D.w * 0.9, 0.02, D.d / 2 + 0.005, 0, D.h / 2 - 0.1); },
  dishwasher: (k, n, D) => { k.box('steel', D.d, D.w, D.h); k.box('graphite', 0.012, D.w * 0.92, D.h * 0.1, D.d / 2 + 0.006, 0, D.h / 2 - 0.08); k.box('chrome', 0.03, D.w * 0.7, 0.02, D.d / 2 + 0.02, 0, D.h / 2 - 0.2);
    k.part('lamp', lampMat('#35e07a'), new THREE.BoxGeometry(0.004, 0.03, 0.006), D.d / 2 + 0.013, D.w * 0.35, D.h / 2 - 0.08); },
  'washing-machine': (k, n, D) => { k.box('white', D.d, D.w, D.h); k.cyl('chrome', 0.24, 0.012, 'x', D.d / 2 + 0.006, 0, -0.04); k.cyl('graphite', 0.2, 0.03, 'x', D.d / 2 + 0.015, 0, -0.04);
    k.cyl('glass', 0.18, 0.02, 'x', D.d / 2 + 0.02, 0, -0.04); k.box('graphite', 0.012, D.w * 0.9, 0.09, D.d / 2 + 0.006, 0, D.h / 2 - 0.07); k.cyl('white', 0.03, 0.02, 'x', D.d / 2 + 0.02, -D.w * 0.3, D.h / 2 - 0.07);
    k.part('lamp', lampMat('#35e07a'), new THREE.BoxGeometry(0.004, 0.04, 0.008), D.d / 2 + 0.013, D.w * 0.25, D.h / 2 - 0.07); },
  'cooker-hood': (k, n, D) => { k.box('steel', D.d, D.w, D.h); k.box('graphite', D.d * 0.8, D.w * 0.9, 0.01, 0.03, 0, -D.h / 2 - 0.005); k.box('steel', 0.22, 0.22, 0.62, -D.d / 2 + 0.115, 0, D.h / 2 + 0.31);
    k.part('lamp', lampMat('#fff1d0'), new THREE.BoxGeometry(0.08, 0.5, 0.004), 0.05, 0, -D.h / 2 - 0.012); },
  'towel-radiator': (k, n, D) => { for (const s of [-1, 1]) k.cyl('white', 0.016, D.h, 'z', 0, s * (D.w / 2 - 0.016)); for (let i = 0; i < 9; i++) k.cyl('white', 0.012, D.w - 0.03, 'y', 0, 0, -D.h / 2 + 0.06 + i * (D.h - 0.12) / 8); k.box('sys', 0.02, 0.03, 0.03, 0, D.w / 2 - 0.016, -D.h / 2 + 0.04); },
  manifold: (k, n, D) => { k.box('cab', D.d, D.w, D.h); k.box('graphite', 0.004, D.w * 0.94, D.h * 0.9, D.d / 2 + 0.002);
    for (const z of [0.1, -0.08]) { k.cyl('brass', 0.016, D.w * 0.84, 'y', D.d / 2 + 0.03, 0, z); for (let i = 0; i < 9; i++) k.cyl(z > 0 ? 'red' : 'blue', 0.01, 0.06, 'x', D.d / 2 + 0.03, -D.w * 0.38 + i * D.w * 0.095, z + (z > 0 ? 0.04 : -0.04)); } },
  'heat-pump-outdoor': (k, n, D) => {
    k.box('cab', D.d, D.w, D.h); k.box('graphite', D.d + 0.01, D.w + 0.01, 0.025, 0, 0, D.h / 2 - 0.0125); k.box('dark', 0.05, D.w * 0.9, 0.04, 0, 0, -D.h / 2 - 0.02);
    const fx = D.d / 2 + 0.002, r = Math.min(D.w, D.h) * 0.4; k.cyl('dark', r + 0.03, 0.01, 'x', fx, 0, 0);
    for (const f of [0.35, 0.65, 1]) k.torus('metal', r * f, 0.004, 'x', fx + 0.006, 0, 0);
    for (let a = 0; a < 6; a++) { const g = new THREE.BoxGeometry(0.004, 0.004, r * 2); g.rotateX(a * Math.PI / 6); k.put(mat('metal'), g, fx + 0.006); }
    for (let i = 0; i < 8; i++) k.box('metal', 0.004, 0.012, D.h * 0.82, -D.d / 2 - 0.002, -D.w / 2 + 0.06 + i * (D.w - 0.12) / 7, 0);
    const fan = k.part('fan', mat('graphite'), mergeGeometries([0, 1, 2, 3, 4].map(i => { const g = new THREE.BoxGeometry(0.004, r * 0.45, r * 0.9); g.translate(0, r * 0.25, 0); g.rotateX(i * Math.PI * 2 / 5); return g; })), fx - 0.015, 0, 0); fan.userData.spin = 'x'; },
  'heat-pump-indoor': (k, n, D) => { k.box('white', D.d, D.w, D.h); k.box('graphite', 0.01, D.w * 0.5, 0.2, D.d / 2 + 0.005, 0, D.h * 0.3); k.box('dark', 0.004, 0.16, 0.05, D.d / 2 + 0.012, 0, D.h * 0.3 + 0.03);
    k.cyl('red', 0.014, 0.12, 'z', -D.d * 0.2, D.w * 0.25, D.h / 2 + 0.06); k.cyl('blue', 0.014, 0.12, 'z', -D.d * 0.2, D.w * 0.1, D.h / 2 + 0.06); },
  'buffer-tank': (k, n, D) => { k.cyl('tank', Math.min(D.w, D.d) / 2, D.h, 'z'); k.cyl('tank', Math.min(D.w, D.d) / 2, 0.06, 'z', 0, 0, D.h / 2 + 0.02, 0.18); k.cyl('red', 0.014, 0.12, 'x', Math.min(D.w, D.d) / 2, 0, D.h * 0.3); k.cyl('blue', 0.014, 0.12, 'x', Math.min(D.w, D.d) / 2, 0, -D.h * 0.3); k.cyl('graphite', 0.26, 0.04, 'z', 0, 0, -D.h / 2 + 0.02); },
  'water-heater': (k, n, D) => { const r = Math.min(D.w, D.d) / 2; k.cyl('white', r, D.h, 'z'); k.cyl('white', r, 0.08, 'z', 0, 0, D.h / 2 + 0.03, r * 0.6); k.cyl('blue', 0.014, 0.1, 'z', r * 0.4, 0, D.h / 2 + 0.1); k.cyl('red', 0.014, 0.1, 'z', -r * 0.4, 0, D.h / 2 + 0.1); k.cyl('graphite', r + 0.01, 0.05, 'z', 0, 0, -D.h / 2 + 0.025); k.box('dark', 0.01, 0.1, 0.05, r, 0, D.h * 0.25); },
  'hrv-unit': (k, n, D) => { k.box('cab', D.d, D.w, D.h); k.box('grey', 0.01, D.w * 0.9, D.h * 0.6, D.d / 2 + 0.005, 0, -0.04); k.box('dark', 0.004, 0.12, 0.04, D.d / 2 + 0.012, 0, D.h * 0.3);
    for (const [y, x] of [[-0.28, -0.15], [-0.1, 0.15], [0.1, -0.15], [0.28, 0.15]]) k.cyl('metal', 0.075, 0.07, 'z', x, y, D.h / 2 + 0.035); k.part('lamp', lampMat('#35e07a'), new THREE.SphereGeometry(0.006, 8, 6), D.d / 2 + 0.01, D.w * 0.4, D.h * 0.3); },
  'air-intake': (k) => { louvre(k, 0.3, 0.2); }, 'air-exhaust': (k) => { louvre(k, 0.3, 0.2); },
  'ac-indoor': (k, n, D) => { k.box('white', D.d, D.w, D.h); k.box('white', D.d, D.w, 0.004, 0, 0, D.h / 2 + 0.0); k.box('graphite', 0.02, D.w * 0.86, 0.04, D.d / 2 - 0.01, 0, -D.h / 2 + 0.04); k.box('dark', 0.004, 0.06, 0.016, D.d / 2 + 0.002, D.w * 0.36, D.h * 0.1);
    k.part('lamp', lampMat('#35e07a'), new THREE.SphereGeometry(0.005, 8, 6), D.d / 2 + 0.004, D.w * 0.4, D.h * 0.1); },
  'ac-outdoor': (k, n, D) => { k.box('cab', D.d, D.w, D.h); k.box('graphite', D.d + 0.01, D.w + 0.01, 0.02, 0, 0, D.h / 2 - 0.01); const fx = D.d / 2 + 0.002, r = Math.min(D.w, D.h) * 0.36;
    k.cyl('dark', r + 0.03, 0.01, 'x', fx, 0, 0); for (const f of [0.4, 0.7, 1]) k.torus('metal', r * f, 0.004, 'x', fx + 0.006, 0, 0);
    for (let a = 0; a < 4; a++) { const g = new THREE.BoxGeometry(0.004, 0.004, r * 2); g.rotateX(a * Math.PI / 4); k.put(mat('metal'), g, fx + 0.006); }
    k.box('graphite', 0.1, 0.05, D.h * 0.9, 0, -D.w / 2 - 0.0, 0); for (const y of [-0.38, 0.38]) k.box('dark', 0.45, 0.06, 0.04, 0, y, -D.h / 2 - 0.02); },
};
// ---------- energy and the outdoor connections (data: energy, services.drawHints) ----------
const POLE_Z = n => ((n.props && n.props.attachZ) != null ? n.props.attachZ : n.p[2] + (n.size ? n.size[2] / 2 : 3)) - n.p[2];   // the insulator height, relative to the pole's centre
function pole(k, n, D, wood) {
  const r = D.w / 2, h = D.h, ez = POLE_Z(n);
  k.cyl(wood, r, h, 'z', 0, 0, 0, r * 0.8);                       // a slightly tapered round pole, base at the ground
  k.cyl('graphite', r * 0.7, 0.04, 'z', 0, 0, h / 2 + 0.02, r * 0.1);   // cap
  k.box('metal', 0.34, 0.05, 0.05, -(r + 0.16), 0, ez);            // the bracket on the street side
  k.cyl('insulator', 0.032, 0.1, 'z', -(r + 0.3), 0, ez + 0.04); k.cyl('insulator', 0.045, 0.03, 'z', -(r + 0.3), 0, ez + 0.1);
  k.box('metal', 0.06, 0.1, 0.06, -(r + 0.01), 0, ez - 0.0);
}
const STUB = (k, color, len, dn, arrow = true) => {   // the source of a connection beyond the plot: a stub of the line and an arrow towards the house
  k.sph('yellow', 0.1, 0, 0, 0); k.cyl(color, dn, len, 'x', len / 2, 0, 0);
  if (arrow) k.cyl('yellow', 0, 0.3, 'x', len + 0.2, 0, 0, 0.1);
};
Object.assign(BUILD, {
  'service-pole': (k, n, D) => pole(k, n, D, 'pole'),
  'telephone-pole': (k, n, D) => { pole(k, n, D, 'pole2'); const r = D.w / 2, ez = POLE_Z(n); k.box('metal', 0.04, 0.5, 0.04, 0, 0, ez - 0.4); for (const y of [-0.22, 0.22]) k.cyl('insulator', 0.025, 0.08, 'z', 0, y, ez - 0.36); },
  'meter-cabinet': (k, n, D) => {   // box on the pole face, door towards dir (local +x)
    k.box('cabgrey', D.d, D.w, D.h); k.box('cabgrey', 0.02, D.w * 0.94, D.h * 0.95, D.d / 2 + 0.01); k.box('graphite', D.d + 0.05, D.w + 0.04, 0.03, 0.0, 0, D.h / 2 + 0.015);   // the rain hood
    k.box('glass', 0.012, D.w * 0.52, D.h * 0.18, D.d / 2 + 0.022, 0, D.h * 0.2); k.box('dark', 0.014, 0.03, 0.12, D.d / 2 + 0.026, D.w * 0.36, -D.h * 0.1);
    k.box('metal', 0.1, D.w * 0.5, 0.04, -D.d / 2 - 0.04, 0, D.h * 0.3); k.box('metal', 0.1, D.w * 0.5, 0.04, -D.d / 2 - 0.04, 0, -D.h * 0.3);   // straps to the pole
  },
  'service-fuse': (k) => { k.box('graphite', 0.08, 0.12, 0.16); k.box('yellow', 0.01, 0.1, 0.04, 0.045, 0, 0.03); k.box('red', 0.012, 0.03, 0.05, 0.047, 0, -0.04); },
  'utility-meter': (k) => { k.box('meterwhite', 0.1, 0.18, 0.25); k.box('dark', 0.004, 0.13, 0.05, 0.052, 0, 0.06); k.cyl('graphite', 0.05, 0.006, 'x', 0.053, 0, -0.05); k.cyl('red', 0.008, 0.004, 'x', 0.054, 0.07, -0.08);
    k.part('lamp', lampMat('#ff9a2e'), new THREE.SphereGeometry(0.006, 8, 6), 0.054, -0.07, -0.08); },
  'street-supply': (k) => STUB(k, 'dark', 1.0, 0.012),
  'street-telecom': (k) => STUB(k, 'dark', 1.0, 0.007),
  'water-main': (k) => { k.cyl('sys', 0.05, 1.2, 'x', 0.6); k.torus('metal', 0.056, 0.01, 'x', 0.02); k.cyl('yellow', 0, 0.3, 'x', 1.35, 0, 0, 0.1); },
  'network-termination': (k, n) => { k.box('cabgrey', 0.06, 0.15, 0.2, 0.03); k.box('dark', 0.004, 0.1, 0.05, 0.062, 0, 0.05); for (const y of [-0.04, 0.04]) k.cyl('brass', 0.008, 0.012, 'x', 0.066, y, -0.03); },
  'meter-pit': (k, n, D) => {
    const cov = (n.props && n.props.coverDiameterM) || 0.6, top = gzAt(n) - n.p[2];             // local height of the ground above the node's centre
    k.cyl('cast', cov / 2, 0.03, 'z', 0, 0, top - 0.01); k.torus('graphite', cov / 2 + 0.02, 0.018, 'z', 0, 0, top - 0.012);
    k.box('metal', 0.02, cov * 0.8, 0.012, 0, 0, top - 0.002); k.box('metal', cov * 0.8, 0.02, 0.012, 0, 0, top - 0.002); k.cyl('metal', 0.03, 0.014, 'z', 0, 0, top - 0.002);   // the lid's top is at the ground, the bars stand 4 mm proud
    k.under = true;   // the chamber: concrete rings down to the bottom of the pit, with a floor
    const r = D.w / 2, h = top + D.h / 2; k.cyl('pitwall', r, h, 'z', 0, 0, D.h / 2 * -1 + h / 2, r); k.cyl('graphite', r, 0.04, 'z', 0, 0, -D.h / 2 - 0.02);
    k.under = false;
  },
  'feed-in-breaker': (k, n) => BUILD.breaker(k, { props: { main: true } }),
  'hybrid-inverter': (k, n, D) => {
    k.box('white', D.d, D.w, D.h); k.box('grey', 0.01, D.w * 0.96, 0.03, D.d / 2 + 0.005, 0, D.h / 2 - 0.05); k.box('graphite', 0.006, D.w * 0.5, D.h * 0.2, D.d / 2 + 0.008, D.w * 0.1, D.h * 0.3); k.box('dark', 0.004, D.w * 0.42, D.h * 0.14, D.d / 2 + 0.014, D.w * 0.1, D.h * 0.3);
    for (let i = 0; i < 9; i++) k.box('metal', D.d * 0.5, 0.012, D.h * 0.7, -D.d * 0.1, -D.w / 2 + 0.03 + i * (D.w - 0.06) / 8, 0);   // heat sink ribs on the back (merged into one mesh)
    for (const y of [-0.18, -0.09, 0, 0.09, 0.18]) k.cyl('dark', 0.012, 0.045, 'z', D.d * 0.15, y, -D.h / 2 - 0.022);              // the connectors underneath
    k.part('lamp', lampMat('#35e07a'), new THREE.SphereGeometry(0.008, 8, 6), D.d / 2 + 0.016, D.w * 0.4, D.h * 0.36);
  },
  'battery-storage': (k, n, D) => {
    k.box('white', D.d, D.w, D.h); k.box('grey', 0.01, D.w * 0.96, 0.025, D.d / 2 + 0.005, 0, D.h / 2 - 0.04); k.box('graphite', 0.006, D.w * 0.8, 0.1, D.d / 2 + 0.008, 0, D.h * 0.34); k.box('dark', 0.004, D.w * 0.72, 0.07, D.d / 2 + 0.014, 0, D.h * 0.34);
    for (let i = 0; i < 5; i++) k.part('led' + (i + 1), lampMat('#7ae582'), new THREE.BoxGeometry(0.006, D.w * 0.1, 0.02), D.d / 2 + 0.018, -D.w * 0.25 + i * D.w * 0.125, D.h * 0.36);   // the state-of-charge bar
    k.part('ledCh', lampMat('#35e07a'), new THREE.SphereGeometry(0.009, 8, 6), D.d / 2 + 0.018, D.w * 0.36, D.h * 0.2);
    k.part('ledDis', lampMat('#ffb020'), new THREE.SphereGeometry(0.009, 8, 6), D.d / 2 + 0.018, D.w * 0.30, D.h * 0.2);
    k.part('ledIdle', lampMat('#4aa8ff'), new THREE.SphereGeometry(0.009, 8, 6), D.d / 2 + 0.018, D.w * 0.24, D.h * 0.2);
    k.box('green', 0.004, D.w * 0.2, 0.05, D.d / 2 + 0.014, -D.w * 0.28, -D.h * 0.3);   // the LFP label
    k.box('metal', 0.03, D.w * 0.5, 0.03, -D.d / 2 - 0.02, 0, D.h * 0.4); k.box('metal', 0.03, D.w * 0.5, 0.03, -D.d / 2 - 0.02, 0, -D.h * 0.4);   // wall bracket
  },
});
const NODE_SIZES = { ...NEW_SIZES, 'service-fuse': [0.12, 0.08, 0.16], 'utility-meter': [0.18, 0.1, 0.25], 'network-termination': [0.15, 0.06, 0.2], 'hybrid-inverter': [0.5, 0.2, 0.55], 'battery-storage': [0.6, 0.2, 0.75], 'meter-cabinet': [0.5, 0.25, 0.8], 'meter-pit': [0.8, 0.8, 1.2] };
installPool({ BUILD, PAL, mat, lampMat, GZ, get app() { return app; } });   // the swimming pool and its plant house (fixtures-pool.js), before installExtra so that it can reuse BUILD['backflow-valve'] lazily
installExtra({ BUILD, PAL, mat, lampMat, GZ, get app() { return app; } });   // the 2026-11-30 things: tanks, meter set, stove, chimney, TV, weather station (fixtures-things.js)
installRoofWindow({ BUILD, PAL, mat, lampMat, GZ });   // the roof window's solar drive: cell, battery, control, motor, rain sensor, blind cassette, radio switch (fixtures-roofwindow.js)
installGas({ BUILD, PAL, mat, lampMat, GZ, get app() { return app; } });   // the 2026-12-01/02 things: the propane installation, the extract hood's parts, the rainwater things, the TV coax box (fixtures-gas.js)
installBasement({ BUILD, PAL, mat, lampMat });   // the designed cellar (door, sump, floor drains) and the pool draining plant (valve, pump) (fixtures-basement.js)
installReservoir({ BUILD, PAL, mat, lampMat });   // the 2026-12-07 house water reservoir: tank, float valve, booster pump, vessel, pressure switch, and the set's valves (fixtures-reservoir.js); after the others: it wraps BUILD.valve and BUILD['check-valve']
installKit({ BUILD, PAL, mat, lampMat, app });   // the 2026-12-04 homemade CO2 monitor kit: table, breadboard, board, sensor, LEDs, resistors, power supply, pins (fixtures-kit.js)
function louvre(k, w, h) { k.box('graphite', 0.02, w, h, 0.01); for (let i = 0; i < 6; i++) k.box('louvre', 0.03, w * 0.88, 0.012, 0.025, 0, -h / 2 + 0.03 + i * (h - 0.06) / 5); }
const DEFAULTS = { 'grid-connection': [0.35, 0.2, 0.5], panel: [0.9, 0.21, 1.4], basin: [0.6, 0.45, 0.2], wc: [0.36, 0.54, 0.4], sink: [0.8, 0.6, 0.9], dishwasher: [0.6, 0.6, 0.85], 'washing-machine': [0.6, 0.6, 0.85], 'cooker-hood': [0.6, 0.45, 0.1],
  'towel-radiator': [0.5, 0.1, 1.2], manifold: [0.6, 0.15, 0.5], 'heat-pump-outdoor': [1, 0.45, 0.8], 'heat-pump-indoor': [0.75, 0.5, 1.8], 'buffer-tank': [0.5, 0.5, 1], 'water-heater': [0.6, 0.6, 1.4], 'hrv-unit': [0.8, 0.55, 0.5], 'ac-indoor': [0.9, 0.2, 0.3], 'ac-outdoor': [0.9, 0.35, 0.7] };

// types that are drawn as a body around their point (so the point is a centre, not a wall contact)
export const BODY = new Set(Object.keys(DEFAULTS).filter(t => t !== 'grid-connection' && t !== 'panel'));
BODY.add('grid-connection'); BODY.add('panel');
// types that hang from the ceiling (no dir)
export const CEILING = new Set(['light-ceiling', 'light-spot', 'smoke-detector', 'access-point', 'vent-supply', 'vent-extract', 'co-detector']);
// room furniture: visible while walking whenever their layer is on
export const FURNITURE = new Set(['socket', 'socket-appliance', 'switch', 'dimmer', 'thermostat', 'light-ceiling', 'light-spot', 'light-wall', 'sink', 'dishwasher', 'washing-machine', 'wc', 'basin', 'shower', 'cooker-hood', 'towel-radiator', 'smoke-detector', 'data-outlet', 'doorbell']);

// Build one node. Returns {group, dyn, meshes, extent}: group is in the local frame, positioned later.
const warned = new Set();
function warnOnce(type, e) { if (warned.has(type)) return; warned.add(type); console.warn('[building] no drawing for the node type "' + type + '"' + (e ? ': ' + e.message : '') + '; drawn as a small box'); }
export function buildNode(node, sysColor) {
  const k = wrap(new Kit(sysColor));
  const sz = node.size || DEFAULTS[node.type] || NODE_SIZES[node.type];
  const D = sz ? { w: sz[0], d: sz[1], h: sz[2] } : { w: 0.1, d: 0.1, h: 0.1 };
  const fn = BUILD[node.type];
  let kit = k, unknown = false;
  if (fn) { try { fn(k, node, D); } catch (e) { warnOnce(node.type, e); kit = wrap(new Kit(sysColor)); kit.box('sys', 0.06, 0.1, 0.1, 0.03); unknown = true; } }
  else { warnOnce(node.type); unknown = true; k.box('sys', 0.06, 0.1, 0.1, 0.03); }   // a type the kit does not know: a small box
  kit.rank = TYPE_RANK[node.type] || 0;
  const g = kit.finish();
  k.dyn = kit.dyn;
  const meshes = []; g.traverse(o => { if (o.isMesh) meshes.push(o); });
  if (CAST.has(node.type)) meshes.forEach(o => { if (!o.userData.under) o.userData.cast = true; });   // the outdoor things and the chimney cast a real shadow
  const box = new THREE.Box3(); g.updateMatrixWorld(true);
  const above = meshes.filter(o => !o.userData.under);   // a node that is partly below the ground (the meter pit) is picked by its visible part
  for (const o of above.length ? above : meshes) box.expandByObject(o);
  const spec = kit.hitSpec || k.hitSpec;   // the homemade kit (fixtures-kit.js): its parts are a few millimetres across, the click box is the part's own box, not the 12 cm that a plate gets
  if (spec) { const c = new THREE.Vector3(...spec.at); if (box.isEmpty()) box.set(c.clone().sub(new THREE.Vector3(...spec.size).multiplyScalar(0.5)), c.clone().add(new THREE.Vector3(...spec.size).multiplyScalar(0.5))); }
  const sizeV = box.getSize(new THREE.Vector3());
  // a larger invisible box so thin plates are easy to click and to aim at
  const m = spec ? new THREE.Vector3(...spec.size) : new THREE.Vector3(Math.max(0.12, sizeV.x), Math.max(0.14, sizeV.y), Math.max(0.14, sizeV.z));
  const hit = new THREE.Mesh(new THREE.BoxGeometry(m.x, m.y, m.z), new THREE.MeshBasicMaterial({ visible: false }));
  if (spec) hit.position.set(...spec.at); else hit.position.copy(box.getCenter(new THREE.Vector3())); hit.name = 'hit'; g.add(hit);
  // the coping and the paving are rings: their box (and the shell's, and the water's while the cover is closed) must not take a click that lands on the cover inside them
  if (node.type === 'pool-coping' || node.type === 'pool-surround' || node.type === 'pool-shell' || node.type === 'pool-water') {
    const r = app.systems && app.systems.pool && app.systems.pool.basin && app.systems.pool.basin.innerRect;
    if (r) { const x0 = r[0][0], y0 = r[0][1], x1 = r[2][0], y1 = r[2][1], r0 = hit.raycast.bind(hit); hit.raycast = (rc, hits) => { const n = hits.length; r0(rc, hits); for (let i = hits.length - 1; i >= n; i--) { const q = hits[i].point; if (q.x > x0 && q.x < x1 && q.y > y0 && q.y < y1 && (node.type !== 'pool-water' || app.getState('pool-cover') === 'closed')) hits.splice(i, 1); } }; }
  }
  return { group: g, dyn: k.dyn, meshes, extent: Math.max(sizeV.x, sizeV.y, sizeV.z), D, unknown };
}

// ---------- tubes along a polyline ----------
const UP = new THREE.Vector3(0, 1, 0);
function segGeo(a, b, r, seg) {
  const len = a.distanceTo(b); if (len < 1e-4) return null;
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1, false);
  const q = new THREE.Quaternion().setFromUnitVectors(UP, b.clone().sub(a).normalize());
  g.applyQuaternion(q); const m = a.clone().add(b).multiplyScalar(0.5); g.translate(m.x, m.y, m.z);
  return g;
}
export function tubeGeometry(pts, r, seg = 8) {
  const gs = []; let cum = 0;
  const addS = (g, f) => { const P = g.attributes.position, a = new Float32Array(P.count); for (let i = 0; i < a.length; i++) a[i] = f(P.getX(i), P.getY(i), P.getZ(i)); g.setAttribute('aS', new THREE.BufferAttribute(a, 1)); };
  for (let i = 0; i + 1 < pts.length; i++) {
    const g = segGeo(pts[i], pts[i + 1], r, seg); if (!g) continue;
    const A = pts[i], len = A.distanceTo(pts[i + 1]), d = pts[i + 1].clone().sub(A).normalize(), c0 = cum;
    addS(g, (x, y, z) => c0 + Math.min(len, Math.max(0, (x - A.x) * d.x + (y - A.y) * d.y + (z - A.z) * d.z)));   // metres along the run: the flow animation (batch.js) reads it
    gs.push(g); cum += len;
  }
  let acc = 0;
  for (let i = 1; i + 1 < pts.length; i++) { acc += pts[i - 1].distanceTo(pts[i]); const s = new THREE.SphereGeometry(r, seg, 4); s.translate(pts[i].x, pts[i].y, pts[i].z); const c = acc; addS(s, () => c); gs.push(s); }
  return gs.length ? mergeGeometries(gs, false) : null;
}
// an empty conduit (a spare, 2026-12-03): the same tube cut into dashes `on` long with `off` between them, along the whole polyline (the pattern starts again at each corner)
export function dashedTubeGeometry(pts, r, { on = 0.14, off = 0.09, seg = 10 } = {}) {
  const gs = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], len = a.distanceTo(b); if (len < 1e-4) continue;
    const u = b.clone().sub(a).normalize();
    for (let s = 0; s < len - 1e-4; s += on + off) { const s1 = Math.min(len, s + on); if (s1 - s < 0.02) continue; const g = segGeo(a.clone().addScaledVector(u, s), a.clone().addScaledVector(u, s1), r, seg); if (g) gs.push(g); }
  }
  return gs.length ? mergeGeometries(gs, false) : null;
}
// radius drawn for a run: cables are exaggerated so they read from a distance
export function runRadius(run) { if (run.system === 'kit') return kitRunRadius(run); return run.kind === 'cable' ? Math.max(run.d / 2 * 1.25, 0.0075) : Math.max(run.d / 2, 0.006); }

// serpentine of an underfloor loop inside its rectangle (size [width, depth, h], depth along dir)
export function loopPath(node) {
  const [w, d] = node.size, s = (node.props && node.props.spacingM) || 0.15;
  const dir = node.dir ? new THREE.Vector2(node.dir[0], node.dir[1]).normalize() : new THREE.Vector2(1, 0), lat = new THREE.Vector2(-dir.y, dir.x);
  const z = node.p[2], c = new THREE.Vector2(node.p[0], node.p[1]);
  const pass = Math.max(2, Math.floor((w - 0.1) / s) + 1), pts = [];
  const at = (u, v) => { const p = c.clone().addScaledVector(dir, u).addScaledVector(lat, v); return new THREE.Vector3(p.x, p.y, z); };
  const margin = 0.12, U = d / 2 - margin;
  for (let i = 0; i < pass; i++) {
    const v = -w / 2 + margin + i * ((w - 2 * margin) / (pass - 1)), fwd = i % 2 === 0, vn = v + (w - 2 * margin) / (pass - 1);
    pts.push(at(fwd ? -U : U, v), at(fwd ? U : -U, v));
    if (i < pass - 1) { // a half circle to the next pass
      const R = (vn - v) / 2, sgn = fwd ? 1 : -1;
      for (let a = 1; a < 5; a++) { const t = a / 5 * Math.PI; pts.push(at(sgn * (U + Math.sin(t) * R), v + R - Math.cos(t) * R)); }
    }
  }
  return pts;
}

// ---------- PV modules (data: energy.pv.arrays[].modules[].corners, the nodes of type pv-module) ----------
// One node = one module: a thin dark panel (aluminium frame, glass with a cell grid, two rails under it), standing STANDOFF above the
// roof plane. Built in world coordinates (like the structure): the group is placed at the origin. The cell grid is one texture shared
// by all modules, so every module is the same three material groups and the whole array merges into the services batch.
export const PV_STANDOFF = 0.06, PV_THICK = 0.035;
let pvPair = null;
function pvGlassPair() {
  if (pvPair) return pvPair;
  const c = document.createElement('canvas'); c.width = 256; c.height = 392; const g = c.getContext('2d');   // 1.13 x 1.72 m, 6 x 10 cells
  g.fillStyle = '#10151f'; g.fillRect(0, 0, 256, 392);
  const mx = 8, my = 8, cw = (256 - 2 * mx) / 6, ch = (392 - 2 * my) / 10;
  for (let i = 0; i < 6; i++) for (let j = 0; j < 10; j++) {
    const x = mx + i * cw, y = my + j * ch;
    const gr = g.createLinearGradient(x, y, x + cw, y + ch); gr.addColorStop(0, '#1b2a4a'); gr.addColorStop(1, '#101a33');
    g.fillStyle = gr; g.fillRect(x + 1.5, y + 1.5, cw - 3, ch - 3);
    g.strokeStyle = 'rgba(150,170,200,.35)'; g.lineWidth = 1; for (const f of [0.33, 0.66]) { g.beginPath(); g.moveTo(x + cw * f, y + 2); g.lineTo(x + cw * f, y + ch - 2); g.stroke(); }
  }
  const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace; tx.anisotropy = 4;
  const live = new THREE.MeshStandardMaterial({ color: '#ffffff', map: tx, roughness: 0.22, metalness: 0.15 });
  if (app.envTexture) { live.envMap = app.envTexture; live.envMapIntensity = 0.55; }
  const dead = live.clone(); dead.color.set('#8a8f98'); dead.envMap = null;
  return (pvPair = { live, dead });
}
export function pvModuleGroup(node) {
  const [c0, c1, , c3] = node.corners.map(p => new THREE.Vector3(...p));
  const u = c1.clone().sub(c0), v = c3.clone().sub(c0), W = u.length(), Ln = v.length(); u.normalize(); v.normalize();
  const n = new THREE.Vector3().crossVectors(u, v).normalize();
  if (node.normal && n.dot(new THREE.Vector3(...node.normal)) < 0) n.negate();
  const ctr = c0.clone().addScaledVector(u, W / 2).addScaledVector(v, Ln / 2);
  const basis = new THREE.Matrix4().makeBasis(u, v, n);
  const at = (cu, cv, cn) => new THREE.Matrix4().multiplyMatrices(new THREE.Matrix4().makeTranslation(ctr.x, ctr.y, ctr.z), basis).multiply(new THREE.Matrix4().makeTranslation(cu, cv, cn));
  const by = new Map(), add = (key, geo, m) => { geo.applyMatrix4(m); if (!by.has(key)) by.set(key, []); by.get(key).push(geo); };
  const fw = 0.03, top = PV_STANDOFF + PV_THICK;
  // frame: four bars, tilted with the plane
  for (const [sx, sy, cu, cv] of [[W, fw, 0, Ln / 2 - fw / 2], [W, fw, 0, -Ln / 2 + fw / 2], [fw, Ln - 2 * fw, W / 2 - fw / 2, 0], [fw, Ln - 2 * fw, -W / 2 + fw / 2, 0]])
    add('pvframe', new THREE.BoxGeometry(sx, sy, PV_THICK), at(cu, cv, PV_STANDOFF + PV_THICK / 2));
  add('pvframe', new THREE.BoxGeometry(W - 2 * fw, Ln - 2 * fw, 0.012), at(0, 0, PV_STANDOFF + 0.006));   // the back sheet
  // the glass is drawn below, as three stripes: the three bypass-diode substrings (vertical thirds of the module), so the energy model can colour each one
  // two rails along the width, under the module (aluminium), 5 cm longer than the module
  for (const cv of [-Ln * 0.28, Ln * 0.28]) add('pvrail', new THREE.BoxGeometry(W + 0.04, 0.05, PV_STANDOFF), at(0, cv, PV_STANDOFF / 2));
  const g = new THREE.Group(), meshes = [];
  let zi = 0;
  for (const [key, gs] of by) {
    const geo = gs.length === 1 ? gs[0] : mergeGeometries(gs, false), pair = typeof key === 'string' ? mat(key) : key;
    const m = new THREE.Mesh(geo, pair.live); m.userData.mats = pair; m.userData.zi = zi++ % 4; m.userData.cast = true; m.userData.pv = true; if (key === 'pvframe') m.userData.pvFrame = true; g.add(m); meshes.push(m);
  }
  // the glass: a plane a hair above the frame's top edge (the frame is 3 cm wide, the glass lies inside it), with the cell texture, in three stripes of one third of the width
  // (4 mm apart); stripe g (0 = the west one) is substring g of the energy model; each is its own mesh, so each can be tinted
  { const pair = pvGlassPair(), gw = W - 2 * fw, sw = gw / 3;
    for (let k = 0; k < 3; k++) {
      const geo = new THREE.PlaneGeometry(sw - 0.004, Ln - 2 * fw), uv = geo.attributes.uv, inset = 0.002 / gw;
      for (let q = 0; q < uv.count; q++) uv.setX(q, (k + (uv.getX(q) < 0.5 ? inset * 3 : 1 - inset * 3)) / 3);
      geo.applyMatrix4(at((k - 1) * sw, 0, top - 0.004));
      const m = new THREE.Mesh(geo, pair.live); m.userData.mats = pair; m.userData.zi = 1; m.userData.cast = true; m.userData.pv = true; m.userData.pvSub = k; g.add(m); meshes.push(m);
    } }
  const hit = new THREE.Mesh(new THREE.BoxGeometry(W, Ln, 0.18), new THREE.MeshBasicMaterial({ visible: false })); hit.geometry.applyMatrix4(at(0, 0, 0.05)); hit.name = 'hit'; g.add(hit);
  return { group: g, dyn: {}, meshes, extent: Math.hypot(W, Ln), D: { w: W, d: Ln, h: PV_THICK }, unknown: false, frame: { c0, u, v, n, W, L: Ln, ctr } };
}

// ---------- overhead and buried runs ----------
// a catenary, as a parabola: the chord between the two attachment points sags by `sag` m at mid-span (never below 3 m above the ground: the data says so)
export function catenaryPoints(a, b, sag, n = 16) {
  const out = [];
  for (let i = 0; i <= n; i++) { const t = i / n, p = a.clone().lerp(b, t); p.z -= 4 * sag * t * (1 - t); out.push(p); }
  return out;
}
// dashes on the lawn along the route of a buried run: flat ribbons 0.3 m long every 0.5 m, in plan, skipping what is inside `skip` (a Box3 in plan)
export function dashGeometry(pts, { on = 0.3, off = 0.2, width = 0.07, z = null, skip = null } = {}) {   // z: null = draped on the drawn ground (app.groundZ at each corner + 12 mm; a dash is at most 0.3 m long, so a corner each is enough)
  const gz = (x, y) => (z != null ? z : app.groundZ(x, y) + 0.012);
  const pos = [], idx = [];
  let carry = 0;
  const outside = (x, y) => !skip || [].concat(skip).every(b => x < b.min.x || x > b.max.x || y < b.min.y || y > b.max.y);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy); if (len < 0.05) continue;
    const ux = dx / len, uy = dy / len, nx = -uy * width / 2, ny = ux * width / 2;
    for (let s = -carry; s < len; s += on + off) {
      const s0 = Math.max(0, s), s1 = Math.min(len, s + on); if (s1 - s0 < 0.03) continue;
      const x0 = a.x + ux * s0, y0 = a.y + uy * s0, x1 = a.x + ux * s1, y1 = a.y + uy * s1;
      if (!outside((x0 + x1) / 2, (y0 + y1) / 2)) continue;
      const k = pos.length / 3; pos.push(x0 + nx, y0 + ny, gz(x0 + nx, y0 + ny), x0 - nx, y0 - ny, gz(x0 - nx, y0 - ny), x1 - nx, y1 - ny, gz(x1 - nx, y1 - ny), x1 + nx, y1 + ny, gz(x1 + nx, y1 + ny)); idx.push(k, k + 1, k + 2, k, k + 2, k + 3);
    }
    carry = (len + carry) % (on + off);
  }
  if (!pos.length) return null;
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals(); return g;
}
