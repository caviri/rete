// Façade decoration: what makes the outside of the FZK-Haus prettier, derived from the real openings, walls, roof and fixtures so it fits exactly.
//
// With the land data of 2026-12-04 the garden section of that file says which items exist (app.land.garden()): every part is tagged with its item id (Kit.tag) and an id that is not in the data is
// not drawn (Kit.gate); items() lists what was drawn with its host and box. The code here is still how an item looks and where it goes on the house. Without that section the page's own layout stands.
// It is DECORATION, not building: nothing here is in app.graph, the inspector's element list, the counts or a house-graph query. It is drawn as six merged meshes in the house group
// (facade-kit.js: trim, hard, timber, shut, plant, cloth) and hides with the wall or the roof it belongs to, in x-ray, isolate, "by class" colours and the thermal view.
// It stays while something is selected or a query result is shown (it used to hide then).
//
// DESIGN (palette and sizes in facade-data.js: render beige, trim #f5f2ea, stone, zinc, anthracite, larch, timber, one sage green):
//   all four faces   base band in plinth colour (cut at the doors); render bands (Faschen) 11.5 cm wide, 2 cm proud, round for the gable windows; a projecting stone sill with a drip
//                    lip under every window; gutters (half round, brackets), fascia boards, bargeboards on both rakes, four downpipes (swan neck, a jog around the plinth, a gully; 2026-12-04: no gully, the data's splash block and a gravel strip)
//   gables W, E      timber cladding (vertical larch boards) from a belt under the roof edge up to the roof, cut around the round window and the fixtures flush on the wall
//   west             the entrance: a canopy over the front door and the wall light, a house number plate (invented: "12"), a letter box, a door mat, two pots, a hose reel by the tap
//   shutters         louvred shutters on every rectangular window (all on the ground floor), as high as the opening: two stacks, each closing over half of it, of n
//                    leaves of one width that fold flat onto each other beside the window (1 leaf, a bi-fold, a 3- or 4-leaf accordion): the smallest n that opens
//                    against the wall on both sides, one n for all windows of a size (the 2 m windows: 4 leaves of 0.285 m, for the room beside EG-Fenster-6);
//                    a side with no room even then gets none (info.shutterFit says which and why; with the data of 2026-12-08 every window has both: the A/C service switch
//                    beside EG-Fenster-8 moved below the shutters); a fixture standing off the wall (the heat pump) lets a stack pass behind it; none on the doors or the
//                    round gable windows; open by default; a click opens or closes the pair
//   flower boxes     under the windows that face south or west by true bearing, with geraniums and trailing plants
//   east             the largest window-free rectangle of all the faces (computed) gets a timber trellis with a Virginia-creeper-like vine, and a bench in front of it
//   south            a vertical declining sundial for the wall's true azimuth (hour lines from the site latitude and the wall's declination, a polar style), a timber deck in front of
//                    the terrace door, a table with four chairs and a parasol (closes in wind and rain, opens in warm sunny hours), two planters
//   garden           six solar lamps along the path (emissive only, on at dusk), a rain barrel under the north-east downpipe
// Quality: low = surrounds, sills, gutters, downpipes, bargeboards, cladding, the base band and the shutters; medium adds the canopy, flower boxes and the deck; high adds the vine,
// the furniture, the barrel and the small things.
//
// API (app.facade, event 'facade'):
//   set({visible, detail})  detail: 'auto' (follows the quality level) | 'low' | 'medium' | 'high';  get()  the state;  info()  {drawCalls, triangles, items}
//   boxes()                 every wall-mounted part as a box in wall coordinates (a: along the wall in the model's axis, d: out of the wall, z)
//   setPlantState(s)        null | 'auto' (from the day's minimum temperature) | {flowers: bool, leaves: 'green' | 'autumn' | 'bare', autumn: 0..1};  plantState()
//   setVine(coverage)       0..1, how much of the trellis the vine covers (it grows from its feet)
//   shutters()  setShutters(id | window label | 'all', closed)   the pairs and their state;  sundial()  the plate, the style and the hour lines;  parasol()  the parasol's state
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';
import { PROXY, asProxy } from './batch.js';
import { FLAG_SPOT, flagSpotFromData } from './flag.js';
import { Kit, SH, MATS, makePathMaterial, NHOST, NOHOST, FACES, FACE_KEYS, makeFrame, makeMaterials, plateTexture, PLATE_UV, box, cylZ, ball, octa, quadGeom, rng } from './facade-kit.js';
import { PALETTE as P, DIM, HOUSE_NUMBER, RULES, VINE } from './facade-data.js';

const rad = d => d * Math.PI / 180, cl = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const k = cl((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const GZD = -0.03;   // the level of the door mat and the pots: the porch slab land-view.js builds at the doors tops at this level (the legacy lawn level)
const GZ = app.land && app.land.terrainZ != null ? app.land.terrainZ : GZD;   // what stands on the ground (base band, gullies, deck, barrel, lamps): the terrain level at the house (the flat pad, -0.30 with the land layer)
const V3 = (...a) => new THREE.Vector3(...a);
const state = { visible: true, detail: 'auto', plant: null, vine: VINE.coverage };
const obst = [];    // walk obstacles of the furniture (registered with the walker when it is there)
// the garden section of the land data (land.js: app.land.garden()): the items that exist, with the stones of the path; null when there is none (no land file, or an older one): the page's own layout stands
const gardenGate = () => { const g = app.land && app.land.garden ? app.land.garden() : null; return g && g.ids ? g : null; };
let pathMesh = null, built = null, group = null, meshes = {}, level = 2, clothMesh = null, parasolOpen = 1, plants = null;

// ================================================================ derive: the facts of the house
function derive() {
  const G = app.graph, S = app.systems;
  const walls = [];
  for (const n of G.nodes) if (n.c === 'IfcWallStandardCase' && /^Wand-Ext/.test(n.l)) { const o = app.meshByGuid.get(n.n); if (o) walls.push({ guid: n.n, label: n.l, b: new THREE.Box3().setFromObject(o) }); }
  if (!walls.length) throw new Error('no exterior walls');
  const u = new THREE.Box3(); walls.forEach(w => u.union(w.b));
  const HB = { x0: u.min.x, x1: u.max.x, y0: u.min.y, y1: u.max.y };
  const mx = (HB.x0 + HB.x1) / 2, my = (HB.y0 + HB.y1) / 2;
  for (const w of walls) {
    const sx = w.b.max.x - w.b.min.x, sy = w.b.max.y - w.b.min.y;
    w.face = sy < sx ? ((w.b.min.y + w.b.max.y) / 2 < my ? 'S' : 'N') : ((w.b.min.x + w.b.max.x) / 2 < mx ? 'W' : 'E');
    w.upper = w.b.min.z > 1;
  }
  const hosts = [];   // wall and roof guids that decoration hides with
  const hostOf = guid => { if (!guid) return NOHOST; let i = hosts.indexOf(guid); if (i < 0 && hosts.length < NOHOST) { hosts.push(guid); i = hosts.length - 1; } return i < 0 ? NOHOST : i; };
  const wallHost = (face, z) => { const c = walls.filter(w => w.face === face), w = c.find(x => (z >= 2.75) === x.upper) || c[0]; return w ? hostOf(w.guid) : NOHOST; };
  // the roof: two slabs, eaves and rakes, tilt, thickness
  const slabs = G.nodes.filter(n => n.c === 'IfcSlab' && /^Dach/.test(n.l)).map(n => ({ guid: n.n, b: new THREE.Box3().setFromObject(app.meshByGuid.get(n.n)) })).filter(s => !s.b.isEmpty());
  const sS = slabs.find(s => (s.b.min.y + s.b.max.y) / 2 < my), sN = slabs.find(s => (s.b.min.y + s.b.max.y) / 2 >= my);
  const pv = S && S.energy && S.energy.pv && S.energy.pv.arrays && S.energy.pv.arrays[0];
  const tilt = rad(pv && pv.tiltDeg ? pv.tiltDeg : 30), tg = Math.tan(tilt);
  let roof = null;
  if (sS && sN) {
    const tv = cl((sS.b.max.z - sS.b.min.z) - (sS.b.max.y - sS.b.min.y) * tg, 0.12, 0.35);
    roof = { eaveS: sS.b.min.y, eaveN: sN.b.max.y, ridgeS: sS.b.max.y, ridgeN: sN.b.min.y, x0: sS.b.min.x, x1: sS.b.max.x, zS: sS.b.min.z, zN: sN.b.min.z, tilt, tg, tv, hostS: hostOf(sS.guid), hostN: hostOf(sN.guid) };
    roof.under = y => (y < my ? roof.zS + (y - roof.eaveS) * tg : roof.zN + (roof.eaveN - y) * tg);
  }
  // the openings of the walls (the roof window is not one of them)
  const ops = [];
  for (const o of (S && S.openings) || []) {
    if (!o.exterior || !o.wall || !o.box) continue;
    const [p, q] = o.box, thinX = q[0] - p[0] < 0.4, face = thinX ? ((p[0] + q[0]) / 2 < mx ? 'W' : 'E') : ((p[1] + q[1]) / 2 < my ? 'S' : 'N');
    const a0 = thinX ? p[1] : p[0], a1 = thinX ? q[1] : q[0], z0 = p[2], z1 = q[2];
    ops.push({ o, label: o.label, kind: o.kind, face, a0, a1, z0, z1, w: a1 - a0, h: z1 - z0, sliding: o.operation === 'sliding', round: o.kind === 'window' && Math.abs((a1 - a0) - (z1 - z0)) < 0.02 && (o.operation === 'fixed' || o.operation === 'centre-pivot-round') && z0 > 2.5,   // 2026-12-03: the round windows open (centre-pivot-round); the collar and the band start at the opening's own radius, outside the sash's 0.425 m
      host: wallHost(face, (z0 + z1) / 2), guid: o.guid });
  }
  // fixtures on the outside of the walls: a rectangle on a face each
  const FIX = { 'light-outdoor': [0.2, 0.28], doorbell: [0.09, 0.15], 'outdoor-tap': [0.1, 0.14], valve: [0.14, 0.14], 'pool-backflow': [0.3, 0.22], 'air-intake': [0.34, 0.24], 'air-exhaust': [0.34, 0.24],
    'network-termination': [0.14, 0.14], 'combustion-air-intake': [0.18, 0.18], 'socket-appliance': [0.1, 0.1] };
  const fixtures = [];
  for (const n of (S && S.nodes) || []) {
    if (!n.p || n.room || /^(perimeter-insulation|strip-foundation|pad-foundation|slab-layer|earth-electrode|rain-gutter|rain-downpipe|rain-gully|rain-splash-block|rain-diverter|rain-barrel)$/.test(n.type)) continue;   // the plinth and the foundations are no fixtures; the rain things of the data are the facade's own gutters, downpipes, gullies and barrel (it keeps their strips below)
    const [x, y, z] = n.p; if (z < 0 || z > 6.2) continue;
    let face = null, a, d;
    if (y <= HB.y0 + 0.06 && y > HB.y0 - 1.0 && x > HB.x0 - 0.3 && x < HB.x1 + 0.3) { face = 'S'; a = x; d = HB.y0 - y; }
    else if (y >= HB.y1 - 0.06 && y < HB.y1 + 1.0 && x > HB.x0 - 0.3 && x < HB.x1 + 0.3) { face = 'N'; a = x; d = y - HB.y1; }
    else if (x <= HB.x0 + 0.06 && x > HB.x0 - 1.0 && y > HB.y0 - 0.3 && y < HB.y1 + 0.3) { face = 'W'; a = y; d = HB.x0 - x; }
    else if (x >= HB.x1 - 0.06 && x < HB.x1 + 1.0 && y > HB.y0 - 0.3 && y < HB.y1 + 0.3) { face = 'E'; a = y; d = x - HB.x1; }
    if (!face) continue;
    const sz = n.size, df = FIX[n.type] || [0.2, 0.2], w = sz ? sz[0] : df[0], h = sz ? sz[2] : df[1];
    fixtures.push({ id: n.id, type: n.type, face, a, d, a0: a - w / 2, a1: a + w / 2, z0: z - h / 2, z1: z + h / 2, z, back: sz ? Math.max(0, d - sz[1] / 2) : 0 });   // back: how far its back stands off the wall
  }
  const roofOps = ((S && S.openings) || []).filter(o => !o.wall && o.box);
  return { HB, mx, my, walls, hosts, hostOf, wallHost, roof, ops, fixtures, roofOps };
}

// ================================================================ occupancy of the faces
function makeOcc(HB) {
  const occ = { S: [], N: [], W: [], E: [] };
  const lim = { S: [HB.x0, HB.x1], N: [HB.x0, HB.x1], W: [HB.y0, HB.y1], E: [HB.y0, HB.y1] };
  // back: how far the part's back stands off the wall (a heat pump on its feet half a metre out); `depth` in hit/who: a part that close to the wall
  // (a shutter stack, 0.1 m) passes behind what stands further out
  const add = (face, a0, a1, z0, z1, tag, back = 0) => occ[face].push({ a0, a1, z0, z1, tag, back });
  const hit = (face, a0, a1, z0, z1, m = 0.05, own, depth = Infinity) => {
    if (a0 < lim[face][0] + 0.05 || a1 > lim[face][1] - 0.05) return true;   // the corners
    return occ[face].some(r => r.tag !== own && r.back < depth && a0 < r.a1 + m && a1 > r.a0 - m && z0 < r.z1 + m && z1 > r.z0 - m);
  };
  // what is in the way of a box (the tags of the parts it hits, 'corner' past the end of the face): for the records of what was placed smaller
  const who = (face, a0, a1, z0, z1, m = 0.05, own, depth = Infinity) => {
    const w = occ[face].filter(r => r.tag !== own && r.back < depth && a0 < r.a1 + m && a1 > r.a0 - m && z0 < r.z1 + m && z1 > r.z0 - m).map(r => r.tag);
    if (a0 < lim[face][0] + 0.05 || a1 > lim[face][1] - 0.05) w.unshift('corner');
    return [...new Set(w)];
  };
  // the nearest free centre to aPref (within `range`) for a thing w wide at z0..z1
  const spot = (face, aPref, w, z0, z1, range = 1.5, m = 0.05) => {
    for (let k = 0; k <= range / 0.025; k++) for (const s of k ? [1, -1] : [1]) { const a = aPref + s * k * 0.025; if (!hit(face, a - w / 2, a + w / 2, z0, z1, m)) return a; }
    return null;
  };
  // the largest free rectangle of a face, capped to maxW x maxH
  const largest = (face, zLo, zHi, maxW, maxH, m = 0.12) => {
    const st = 0.05, a0 = lim[face][0] + 0.1, nA = Math.floor((lim[face][1] - 0.1 - a0) / st), nZ = Math.floor((zHi - zLo) / st);
    const free = []; for (let i = 0; i < nA; i++) { free.push([]); for (let k = 0; k < nZ; k++) free[i].push(!hit(face, a0 + i * st, a0 + (i + 1) * st, zLo + k * st, zLo + (k + 1) * st, m)); }
    let best = null;
    for (let i = 0; i < nA; i++) {
      const ok = new Array(nZ).fill(true);
      for (let w = 1; w <= Math.floor(maxW / st) && i + w <= nA; w++) {
        for (let k = 0; k < nZ; k++) ok[k] = ok[k] && free[i + w - 1][k];
        let run = 0;
        for (let k = 0; k <= nZ; k++) {
          if (k < nZ && ok[k]) { run++; continue; }
          if (run) { const h = Math.min(run * st, maxH), area = w * st * h; if (!best || area > best.area) best = { face, a0: a0 + i * st, a1: a0 + (i + w) * st, z0: zLo + (k - run) * st, z1: zLo + (k - run) * st + h, area }; }
          run = 0;
        }
      }
    }
    return best;
  };
  const drop = tag => { for (const f of Object.keys(occ)) occ[f] = occ[f].filter(r => r.tag !== tag); };   // give back what was held under a tag
  return { occ, add, hit, who, drop, spot, largest, lim };
}

// a foliage blob (a low-poly ball) of the plant material; `sway` is how much of the wind it takes
function plantBall(K, x, y, z, r, host, lvl, rr, sway = 0.5, kind = 1) {   // kind 1: it browns with the frost; 0: evergreen
  const c = P.leaf[Math.floor(rr() * P.leaf.length)];
  K.add('plant', ball(x, y, z, r, 0, 1, 1, 0.8), c, { host, lvl, jit: 0.06, attrs: { aCen: [x, y, z], aKP: [kind, sway, rr(), 0] } });
}
// a box tilted by `tilt` (outer edge down) whose top surface passes at height zTopA at distance dA from the wall and slopes down to dB
function slopeBox(fr, a0, a1, dA, dB, zTopA, thick, tilt) {
  const th = Math.tan(tilt), cs = Math.cos(tilt), sn = Math.sin(tilt), dc = (dA + dB) / 2, zc = zTopA - (dc - dA) * th, len = (dB - dA) / cs, cd = dc - sn * thick / 2, cz = zc - cs * thick / 2;
  return fr.wbox(a0, a1, cd - len / 2, cd + len / 2, cz - thick / 2, cz + thick / 2, tilt);
}
function tubeGeom(p0, p1, r, seg = 8) {
  const a = V3(...p0), b = V3(...p1), g = new THREE.CylinderGeometry(r, r, a.distanceTo(b), seg, 1);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(V3(0, 1, 0), b.clone().sub(a).normalize())); const c = a.clone().add(b).multiplyScalar(0.5); return g.translate(c.x, c.y, c.z);
}

// ================================================================ the builders
export function build() {
  flagSpotFromData();
  const D = derive(), { HB, roof, ops, fixtures } = D;
  obst.length = 0;
  const K = new Kit(), FR = {}; FACE_KEYS.forEach(f => { FR[f] = makeFrame(f, HB); });
  const splashData = rainSplashFromData();   // 2026-12-04: the downpipes end over splash blocks (nodes rain-splash-*): no gully, a gravel strip under the shoe
  const KR = rainFromData() ? { add() {} } : K;   // the gutters, downpipes, gullies and the rain barrel come from the data's nodes when it has `rain` (2026-12-02): no double drawing, the same look (fixtures-gas.js)
  const O = makeOcc(HB), boxes = [], items = [], pick = [], more = [];   // more: the items that are not in `items` (chairs, lamps, base bands): info().items keeps its old content
  // the garden section of the land data (2026-12-04) says which items exist: an item that is not in it is not drawn. Without it (no land file, or an older one) the page's own layout stands.
  const GG = gardenGate(); if (GG) K.gate = id => GG.ids.has(id);
  const TG = id => { K.tag = id; };   // the id of the item whose parts come next (facade-kit.js: boxes and the gate by id)
  const on = id => !GG || GG.ids.has(id);
  const R = (kind, face, a0, a1, d0, d1, z0, z1, extra) => boxes.push({ kind, face, a0, a1, d0, d1, z0, z1, ...extra });
  // ids: kind:of (an opening of the data), kind:n (the second of a pair), kind:face (one per face), else the kind
  const SVC = new Set(['gutter', 'downpipe', 'rainbarrel']), svcData = rainFromData();
  const idOf = (kind, face, x) => (x && x.of ? kind + ':' + x.of : x && x.n != null ? kind + ':' + x.n : (kind === 'fascia' || kind === 'bargeboard' || kind === 'cladding') ? kind + ':' + face : kind);
  const hostGuidOf = (kind, face, at, x) => {   // the element of the house the item is attached to: the opening of its window or door, the roof slab, or the wall at its height
    if (x && x.hostGuid !== undefined) return x.hostGuid;
    if (x && x.of) { const o = ops.find(q => q.label === x.of); return o ? o.guid : null; }
    if (kind === 'fascia') return roof ? D.hosts[face === 'S' ? roof.hostS : roof.hostN] || null : null;
    if (kind === 'bargeboard') return roof ? D.hosts[roof.hostS] || null : null;
    if (['deck', 'table', 'parasol'].includes(kind)) return null;
    const i = D.wallHost(face, (at.z0 + at.z1) / 2); return i === NOHOST ? null : D.hosts[i] || null;
  };
  const item = (kind, face, at, extra) => {
    if (svcData && SVC.has(kind)) { items.push({ kind, wall: face, at, ...extra, services: true }); return; }   // drawn by the services data (fixtures-gas.js), not the garden's
    const id = idOf(kind, face, extra);
    if (!on(id)) return;
    const prev = items.find(i => i.id === id);
    if (prev) { prev.sides = [...(prev.sides || [prev.side]), extra && extra.side]; return; }   // the second stack of a pair of shutters
    items.push({ id, kind, wall: face, at, ...extra, hostGuid: hostGuidOf(kind, face, at, extra) });
  };
  const nn = (app.systems && app.systems.site && app.systems.site.trueNorth) || [0.766, 0.6428];
  const bear = f => { const o = FACES[f].out, e = [nn[1], -nn[0]]; return (Math.atan2(o[0] * e[0] + o[1] * e[1], o[0] * nn[0] + o[1] * nn[1]) * 180 / Math.PI + 360) % 360; };
  const wb = (f, ...a) => FR[f].wbox(...a);
  const HOST = (f, z) => D.wallHost(f, z);
  const info = { canopy: null, number: null, letterbox: null, hosereel: null, trellis: null, sundial: null, deck: null, furniture: null, butt: null, lamps: [], parasol: null };
  // ---- 0. what is already there: fixtures, openings with their bands, the strips of the downpipes
  for (const f of fixtures) O.add(f.face, f.a0, f.a1, f.z0, f.z1, 'fix:' + f.id, f.back);
  const bandOf = op => (op.kind === 'door' ? (op.sliding ? DIM.bandTerrace : DIM.bandDoor) : DIM.band);
  for (const op of ops) {
    const bw = bandOf(op), isW = op.kind === 'window';
    if (op.round) O.add(op.face, op.a0 - bw, op.a1 + bw, op.z0 - bw, op.z1 + bw, 'w:' + op.label);
    else O.add(op.face, op.a0 - bw, op.a1 + bw, isW ? op.z0 - DIM.sillT - DIM.sillGap - bw : 0, op.z1 + bw, 'w:' + op.label);
    if (isW && !op.round) O.add(op.face, op.a0 - bw - DIM.sillOver, op.a1 + bw + DIM.sillOver, op.z0 - DIM.sillT - DIM.sillGap - bw, op.z0, 'w:' + op.label);
  }
  const eaveZ = roof ? roof.zS : 2.9;
  const pipeXs = roof ? [HB.x0 + DIM.gutter.pipeX, HB.x1 - DIM.gutter.pipeX] : [];
  for (const f of ['S', 'N']) for (const x of pipeXs) O.add(f, x - 0.08, x + 0.08, 0, eaveZ, 'pipe');

  // ---- 1. base band, surrounds, sills
  const doorsOn = f => ops.filter(o => o.kind === 'door' && o.face === f).sort((a, b) => a.a0 - b.a0);
  for (const f of FACE_KEYS) {
    const [aMin, aMax] = O.lim[f]; let at = aMin; TG('base:' + f);
    if (on('base:' + f)) more.push({ id: 'base:' + f, kind: 'base', wall: f, at: { a0: aMin, a1: aMax, z0: GZ, z1: DIM.baseH }, hostGuid: hostGuidOf('base', f, { z0: 0.1, z1: 0.1 }) });
    const seg = (a0, a1) => { if (a1 - a0 < 0.02) return; K.add('trim', wb(f, a0, a1, 0.003, DIM.baseD, GZ + 0.01, DIM.baseH), P.base, { host: HOST(f, 0.1), lvl: 0, jit: 0.025 }); R('base', f, a0, a1, 0.003, DIM.baseD, GZ + 0.01, DIM.baseH); };
    for (const d of doorsOn(f)) { seg(at, d.a0); at = Math.max(at, d.a1); }
    seg(at, aMax);
  }
  TG(null);
  for (const op of ops) {
    const f = op.face, fr = FR[f], bw = bandOf(op), d0 = DIM.bandD0, d1 = DIM.bandD1, host = op.host, tag = op.label;
    TG('surround:' + tag);
    const band =(a0, a1, z0, z1) => { K.add('trim', wb(f, a0, a1, d0, d1, z0, z1), P.trim, { host, lvl: 0, jit: 0.012 }); R('surround', f, a0, a1, d0, d1, z0, z1, { of: tag }); };
    if (op.round) {
      const R0 = op.w / 2, cA = (op.a0 + op.a1) / 2, cZ = (op.z0 + op.z1) / 2;
      const sh = new THREE.Shape(); sh.absarc(0, 0, R0 + bw, 0, Math.PI * 2, false); const hole = new THREE.Path(); hole.absarc(0, 0, R0, 0, Math.PI * 2, true); sh.holes.push(hole);
      const g = new THREE.ExtrudeGeometry(sh, { depth: d1 - d0, bevelEnabled: false, curveSegments: 24 });
      K.add('trim', fr.place(g, cA, d0, cZ), P.trim, { host, lvl: 0, jit: 0.012 });
      R('surround', f, op.a0 - bw, op.a1 + bw, d0, d1, op.z0 - bw, op.z1 + bw, { of: tag, round: true, inner: R0, cA, cZ });
      item('surround', f, { a0: op.a0 - bw, a1: op.a1 + bw, z0: op.z0 - bw, z1: op.z1 + bw }, { of: tag, round: true });
      continue;
    }
    if (op.kind === 'door') {
      band(op.a0 - bw, op.a0, op.z0, op.z1); band(op.a1, op.a1 + bw, op.z0, op.z1); band(op.a0 - bw, op.a1 + bw, op.z1, op.z1 + bw);
      item('surround', f, { a0: op.a0 - bw, a1: op.a1 + bw, z0: op.z0, z1: op.z1 + bw }, { of: tag });
      continue;
    }
    // a window: bottom band under the sill, side bands, top band, the stone sill with a drip lip
    const sillTop = op.z0 - DIM.sillGap, sillBot = sillTop - DIM.sillT, bot0 = sillBot - bw;
    band(op.a0 - bw, op.a1 + bw, bot0, sillBot);
    band(op.a0 - bw, op.a0, sillTop, op.z1); band(op.a1, op.a1 + bw, sillTop, op.z1);
    band(op.a0 - bw, op.a1 + bw, op.z1, op.z1 + bw);
    const sa0 = op.a0 - bw - DIM.sillOver, sa1 = op.a1 + bw + DIM.sillOver;
    TG('sill:' + tag);
    K.add('trim', wb(f, sa0, sa1, d0, DIM.sillProj, sillBot, sillTop), P.stone, { host, lvl: 0, jit: 0.02 });
    K.add('trim', wb(f, sa0 + 0.01, sa1 - 0.01, DIM.sillProj - 0.014, DIM.sillProj - 0.002, sillBot - 0.014, sillBot), P.stone, { host, lvl: 0, jit: 0.02 });
    R('sill', f, sa0, sa1, d0, DIM.sillProj, sillBot, sillTop, { of: tag });
    item('surround', f, { a0: op.a0 - bw, a1: op.a1 + bw, z0: bot0, z1: op.z1 + bw }, { of: tag });
    item('sill', f, { a0: sa0, a1: sa1, z0: sillBot, z1: sillTop }, { of: tag });
  }

  TG(null);
  // ---- 2. the roof edge: fascia, gutters with brackets, downpipes, bargeboards
  const gutterRes = { runs: [], pipes: [] };
  if (roof) {
    const g = DIM.gutter, r = g.r, T = g.fasciaT;
    for (const side of ['S', 'N']) {
      const sgn = side === 'S' ? -1 : 1, eave = side === 'S' ? roof.eaveS : roof.eaveN, zU = side === 'S' ? roof.zS : roof.zN, host = side === 'S' ? roof.hostS : roof.hostN, wallY = side === 'S' ? HB.y0 : HB.y1;
      const yF1 = eave + sgn * 0.003, yF0 = eave + sgn * (0.003 + T);   // the fascia board's inner and outer face
      const fz0 = zU - 0.035, fz1 = zU + roof.tv - 0.02;
      TG('fascia:' + side);
      K.add('trim', box((roof.x0 + roof.x1) / 2, (yF0 + yF1) / 2, (fz0 + fz1) / 2, roof.x1 - roof.x0, T, fz1 - fz0), P.trim, { host, lvl: 0, jit: 0.01 });
      TG(null);
      const gy = eave + sgn * (0.003 + T + 0.012 + r), gz = fz1 - 0.065, gx0 = roof.x0 + 0.012, gx1 = roof.x1 - 0.012;
      // a half pipe, open at the top: the lower half circle in 8 flat facets
      const seg = 8, pts = []; for (let i = 0; i <= seg; i++) { const a = Math.PI * i / seg; pts.push([gy + Math.cos(a) * r, gz - Math.sin(a) * r]); }
      const pos = [];
      for (let i = 0; i < seg; i++) { const A = pts[i], B = pts[i + 1]; pos.push(gx0, A[0], A[1], gx1, A[0], A[1], gx1, B[0], B[1], gx0, A[0], A[1], gx1, B[0], B[1], gx0, B[0], B[1]); }
      const gg = new THREE.BufferGeometry(); gg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3)); gg.computeVertexNormals();
      KR.add('hard', gg, P.zinc, { host, lvl: 0, jit: 0.02 });   // KR: nothing when the data draws the gutters, downpipes, gullies and the barrel (rain-gutter ... nodes, fixtures-gas.js); the obstacles and boxes stay
      for (const ex of [gx0, gx1]) {
        const cap = []; for (let i = 0; i < seg; i++) { const A = pts[i], B = pts[i + 1]; cap.push(ex, gy, gz, ex, A[0], A[1], ex, B[0], B[1]); }
        const cg = new THREE.BufferGeometry(); cg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cap), 3)); cg.computeVertexNormals(); KR.add('hard', cg, P.zinc, { host, lvl: 0 });
      }
      // brackets: a strap up the fascia and a cradle under the gutter, every 0.9 m
      for (let x = gx0 + 0.3; x < gx1 - 0.2; x += 0.9) {
        KR.add('hard', box(x, yF0 + sgn * 0.0035, (gz - r + fz1) / 2, 0.025, 0.004, fz1 - (gz - r) - 0.02), P.steel, { host, lvl: 0, jit: 0 });   // 1.5 mm off the fascia
        KR.add('hard', box(x, yF0 + sgn * (Math.abs(gy - yF0) + r) / 2, gz - r - 0.006, 0.025, Math.abs(gy - yF0) + r, 0.008), P.steel, { host, lvl: 0, jit: 0 });
      }
      const dMid = sgn * (gy - wallY);
      R('gutter', side, gx0, gx1, dMid - r, dMid + r, gz - r, gz, { roof: true });
      R('fascia', side, roof.x0, roof.x1, Math.abs(yF1 - wallY), Math.abs(yF0 - wallY), fz0, fz1, { roof: true });
      gutterRes.runs.push({ side, x0: gx0, x1: gx1, y: gy, r, zTop: gz, zBottom: gz - r, fascia: { y0: Math.min(yF0, yF1), y1: Math.max(yF0, yF1), z0: fz0, z1: fz1 }, eave });
      item('gutter', side, { a0: gx0, a1: gx1, z0: gz - r, z1: gz }); item('fascia', side, { a0: roof.x0, a1: roof.x1, z0: fz0, z1: fz1 });
      // the downpipes
      const off = g.pipeOff, jog = g.pipeJog, pr = g.pipeR, wy = d => wallY + sgn * d;
      for (const px of pipeXs) {
        const zNeck = gz - r - 0.06, zElb = zNeck - 0.42, zJ0 = 0.66, zJ1 = zJ0 - jog, add = (a, b) => KR.add('hard', tubeGeom(a, b, pr), P.zinc, { host, lvl: 0, jit: 0.015 });
        const elbow = (x, y, z, k = 1.25) => KR.add('hard', ball(x, y, z, pr * k, 0), P.zinc, { host, lvl: 0, jit: 0.015 });
        add([px, gy, gz - r + 0.01], [px, gy, zNeck]); elbow(px, gy, zNeck);                    // the outlet under the gutter
        add([px, gy, zNeck], [px, wy(off), zElb]); elbow(px, wy(off), zElb);                   // the swan neck back to the wall
        add([px, wy(off), zElb], [px, wy(off), zJ0]); elbow(px, wy(off), zJ0, 1.2);            // down the wall
        add([px, wy(off), zJ0], [px, wy(off + jog), zJ1]); elbow(px, wy(off + jog), zJ1, 1.2); // the jog around the plinth
        add([px, wy(off + jog), zJ1], [px, wy(off + jog), GZ + 0.02]);                         // to the ground
        for (const zc of [2.05, 1.2]) KR.add('hard', cylZ(px, wy(off), zc, pr + 0.008, 0.035, 8), P.steel, { host, lvl: 0, jit: 0 });
        KR.add('hard', cylZ(px, wy(off + jog), GZ + 0.012, 0.11, 0.02, 10), P.graphite, { host, lvl: 0, jit: 0 });   // the gully (nothing in the 2026-12-04 design: the data's splash block replaces it, KR draws nothing there)
        if (splashData) {   // 2026-12-04: the gravel strip along the plinth under the shoe: 0.8 m long, out to 0.8 m from the wall, 3 cm at the wall and falling 2 % away from the house; the data's splash block lies on it (fixtures-gas.js)
          const gl = 0.8, gd = 0.8, th = 0.03, tz = GZ + 0.03 - 0.02 * gd / 2 - th / 2;
          K.add('hard', box(px, wy(gd / 2), tz, gl, gd, th, [1, 0, 0, -sgn * Math.atan(0.02)]), P.gravel, { host: HOST(side, 0.1), lvl: 0, jit: 0.06 });
        }
        R('downpipe', side, px - pr, px + pr, off - pr, off + jog + pr, GZ, zElb, { x: px });
        gutterRes.pipes.push({ side, x: px, d0: off, d1: off + jog, zTop: zNeck, zBottom: GZ + 0.02, wallY });
        item('downpipe', side, { a0: px - pr, a1: px + pr, z0: GZ, z1: zNeck }, { x: px });
      }
    }
    // bargeboards: along both rakes of both slopes, a board 3 cm thick on the roof edge, crossing at the ridge
    for (const [x0, x1] of [[roof.x0 - 0.03, roof.x0 - 0.003], [roof.x1 + 0.003, roof.x1 + 0.03]]) for (const side of ['S', 'N']) {
      const sgn = side === 'S' ? 1 : -1, y0 = side === 'S' ? roof.eaveS : roof.eaveN, y1 = side === 'S' ? roof.ridgeS + 0.1 : roof.ridgeN - 0.1, H = roof.tv * Math.cos(roof.tilt) + 0.07;
      const zc = y => (side === 'S' ? roof.zS + (y - roof.eaveS) * roof.tg : roof.zN + (roof.eaveN - y) * roof.tg) + roof.tv / 2;
      const len = Math.hypot(y1 - y0, zc(y1) - zc(y0)), g = new THREE.BoxGeometry(x1 - x0, len, H);
      g.applyQuaternion(new THREE.Quaternion().setFromAxisAngle(V3(1, 0, 0), sgn * roof.tilt));
      g.translate((x0 + x1) / 2, (y0 + y1) / 2, (zc(y0) + zc(y1)) / 2);
      TG('bargeboard:' + (x0 < roof.x0 + 0.1 ? 'W' : 'E'));
      K.add('trim', g, P.trim, { host: side === 'S' ? roof.hostS : roof.hostN, lvl: 0, jit: 0.01 });
      TG(null);
    }
    item('bargeboard', 'W', { a0: HB.y0, a1: HB.y1, z0: roof.zS, z1: roof.zS + 3.4 }); item('bargeboard', 'E', { a0: HB.y0, a1: HB.y1, z0: roof.zS, z1: roof.zS + 3.4 });
  }

  // ---- 3. the clad gables
  if (roof) for (const f of ['W', 'E']) {
    const [aMin, aMax] = O.lim[f], cd = DIM.cladding, bz = cd.bottom, bh = D.wallHost(f, 3);
    TG('cladding:' + f);
    const holes = [];   // the round window with its band, and the fixtures flush on the gable
    for (const op of ops) if (op.face === f && op.round) holes.push({ round: true, ca: (op.a0 + op.a1) / 2, cz: (op.z0 + op.z1) / 2, R: op.w / 2 + bandOf(op) + 0.06, of: op.label });
    for (const op of ops) if (op.face === f && op.round) {   // a thin round collar over the stepped end of the boards: a clean circle round the window's band
      const R0 = op.w / 2 + bandOf(op), sh = new THREE.Shape(); sh.absarc(0, 0, R0 + 0.095, 0, Math.PI * 2, false); const hole = new THREE.Path(); hole.absarc(0, 0, R0, 0, Math.PI * 2, true); sh.holes.push(hole);
      K.add('trim', FR[f].place(new THREE.ExtrudeGeometry(sh, { depth: 0.03, bevelEnabled: false, curveSegments: 32 }), (op.a0 + op.a1) / 2, 0.006, (op.z0 + op.z1) / 2), P.trim, { host: bh, lvl: 0, jit: 0.01 });
    }
    for (const fx of fixtures) if (fx.face === f && fx.d < 0.12 && fx.z1 > bz - 0.1) {   // boards cut tight (4.5 cm: a 1 cm reveal and a 3.5 cm frame) round a fixture on the gable, with a thin trim frame
      holes.push({ a0: fx.a0 - 0.045, a1: fx.a1 + 0.045, z0: fx.z0 - 0.045, z1: fx.z1 + 0.045, of: fx.id });
      const i0 = 0.01, o0 = 0.045, A0 = fx.a0 - o0, A1 = fx.a1 + o0, Z0 = fx.z0 - o0, Z1 = fx.z1 + o0, fz = (a0, a1, z0, z1) => K.add('trim', wb(f, a0, a1, DIM.bandD0, cd.d1 + 0.004, z0, z1), P.trim, { host: bh, lvl: 0, jit: 0.01 });
      fz(A0, A1, Z1 - (o0 - i0), Z1); fz(A0, A1, Z0, Z0 + (o0 - i0)); fz(A0, A0 + (o0 - i0), Z0 + (o0 - i0), Z1 - (o0 - i0)); fz(A1 - (o0 - i0), A1, Z0 + (o0 - i0), Z1 - (o0 - i0));
      R('fixture-frame', f, A0, A1, DIM.bandD0, cd.d1 + 0.004, Z0, Z1, { of: fx.id });
    }
    K.add('trim', wb(f, aMin, aMax, DIM.bandD0, cd.d1 + 0.015, bz - cd.beltH, bz), P.trim, { host: bh, lvl: 0, jit: 0.01 });   // the belt under the cladding
    R('belt', f, aMin, aMax, DIM.bandD0, cd.d1 + 0.015, bz - cd.beltH, bz);
    let nb = 0;
    for (let a = aMin + 0.005; a + cd.board <= aMax - 0.003; a += cd.pitch) {
      const lo = a, hi = a + cd.board, aTop = Math.min(roof.under(lo), roof.under(hi)) - 0.018;
      let segs = [[bz, aTop]];
      for (const h of holes) {
        const cut = [];
        if (h.round) { const dy = (lo > h.ca || hi < h.ca) ? Math.min(Math.abs(lo - h.ca), Math.abs(hi - h.ca)) : 0; if (dy < h.R) { const hh = Math.sqrt(h.R * h.R - dy * dy); cut.push([h.cz - hh, h.cz + hh]); } }
        else if (hi > h.a0 && lo < h.a1) cut.push([h.z0, h.z1]);
        for (const [c0, c1] of cut) segs = segs.flatMap(([s0, s1]) => ((c1 <= s0 || c0 >= s1) ? [[s0, s1]] : [[s0, c0], [c1, s1]]));
      }
      for (const [s0, s1] of segs) {
        if (s1 - s0 < 0.12) continue;
        K.add('timber', wb(f, lo, hi, cd.d0, cd.d1, s0, s1), P.larch, { host: bh, lvl: 0, jit: 0.07 }); nb++;
        R('cladding', f, lo, hi, cd.d0, cd.d1, s0, s1);
      }
    }
    item('cladding', f, { a0: aMin, a1: aMax, z0: bz, z1: roof.zS + 3.3 }, { boards: nb, holes: holes.map(h => h.of) });
    TG(null);
  }

  // ---- 3b. the shutters come before the small things of the entrance (number plate, letter box): the room beside every rectangular window that a stack could take
  // (the open stack of half the opening in 1, 2, 3 or 4 leaves, the widest that fits given what is fixed there) is held while those are placed, and given back
  // before the shutters are (step 5)
  for (const op of ops.filter(o => o.kind === 'window' && !o.round)) {
    const sh = DIM.shutter, half = (op.w + 2 * sh.hingeOut + 0.02) / 2, zs0 = op.z0 + sh.below, zs1 = op.z1 + sh.over;
    for (const s of [-1, 1]) {
      const H = s < 0 ? op.a0 - sh.hingeOut : op.a1 + sh.hingeOut;
      for (let n = 1; n <= 4; n++) { const w = half / n, lo = s < 0 ? H - w : H, hi = s < 0 ? H : H + w; if (!O.hit(op.face, lo, hi, zs0, zs1, sh.margin, 'w:' + op.label, 0.01 + n * (sh.d1 - sh.d0) + 0.02)) { O.add(op.face, lo, hi, zs0, zs1, 'hold:shutters'); break; } }
    }
  }

  // ---- 4. the entrance: the swing door on the west face with its canopy, plate, letter box, mat and pots
  const front = ops.find(o => o.kind === 'door' && !o.sliding && o.face === 'W') || ops.find(o => o.kind === 'door' && !o.sliding);
  if (front) {
    const f = front.face, fr = FR[f], host = front.host, bf = bandOf(front);
    const lights = fixtures.filter(x => x.face === f && /light-outdoor|doorbell/.test(x.type) && Math.abs(x.a - (front.a0 + front.a1) / 2) < 1.4);
    let ca0 = front.a0 - 0.45, ca1 = front.a1 + 0.45; for (const l of lights) { ca0 = Math.min(ca0, l.a0 - 0.1); ca1 = Math.max(ca1, l.a1 + 0.1); }
    const lightTop = Math.max(2.1, ...lights.map(l => l.z1)), cdp = DIM.canopy.depth, tl = DIM.canopy.tilt, zW = Math.max(DIM.canopy.zWall, lightTop + 0.25 + cdp * Math.tan(tl));
    {   // the canopy: a zinc sheet on two steel rails sloping away from the wall, a front rail, a wall rail, two tie rods up to the wall
      const zAt = d => zW - d * Math.tan(tl), d0 = 0.04, d1 = cdp, mid = (ca0 + ca1) / 2;
      TG('canopy');
      K.add('hard', slopeBox(fr, ca0 - 0.02, ca1 + 0.02, d0, d1 + 0.03, zW + 0.045, 0.03, tl), P.zinc, { host, lvl: 1, jit: 0.015 });
      for (const a of [ca0 + 0.04, ca1 - 0.04, (ca0 + ca1) / 2]) K.add('timber', slopeBox(fr, a - 0.03, a + 0.03, d0, d1, zW + 0.015, 0.1, tl), P.larch, { host, lvl: 1, jit: 0.04 });
      K.add('timber', wb(f, ca0, ca1, d1 - 0.035, d1, zAt(d1) - 0.1, zAt(d1) + 0.015), P.larch, { host, lvl: 1, jit: 0.04 });
      K.add('timber', wb(f, ca0, ca1, 0.004, d0 + 0.02, zW - 0.08, zW + 0.1), P.larch, { host, lvl: 1, jit: 0.04 });
      for (const a of [ca0 + 0.04, ca1 - 0.04]) {
        const p0 = fr.world(a, 0.02, zW + 0.55), p1 = fr.world(a, d1 - 0.03, zAt(d1 - 0.03) + 0.04);
        K.add('hard', tubeGeom(p0, p1, 0.008, 6), P.steel, { host, lvl: 1, jit: 0 });
        K.add('hard', wb(f, a - 0.02, a + 0.02, 0.004, 0.03, zW + 0.5, zW + 0.6), P.steel, { host, lvl: 1, jit: 0 });
      }
      R('canopy', f, ca0, ca1, 0.004, d1, zAt(d1) - 0.1, zW + 0.1, { of: front.label });
      info.canopy = { face: f, a0: ca0, a1: ca1, depth: d1, zWall: zW, zFront: zAt(d1), underside: zAt(d1) - 0.1, lightTop, center: mid };
      item('canopy', f, { a0: ca0, a1: ca1, z0: zAt(d1) - 0.1, z1: zW + 0.6 });
      O.add(f, ca0, ca1, zAt(d1) - 0.12, zW + 0.65, 'canopy'); TG(null);
    }
    {   // the house number plate, beside the door band, in the shelter of the canopy (invented: the data has no address)
      const pw = 0.22, ph = 0.15, z0 = 1.62, z1 = z0 + ph, aL = front.a0 - bf - 0.05 - pw / 2, aR = front.a1 + bf + 0.05 + pw / 2;
      let a = O.spot(f, aL, pw, z0, z1, 0.6); if (a == null) a = O.spot(f, aR, pw, z0, z1, 0.6);
      if (a != null) {
        TG('number');
        K.add('trim', wb(f, a - pw / 2 - 0.006, a + pw / 2 + 0.006, 0.004, 0.016, z0 - 0.006, z1 + 0.006), P.trim, { host, lvl: 2, jit: 0 });
        const pg = new THREE.PlaneGeometry(pw, ph).toNonIndexed(), U = PLATE_UV, uva = pg.attributes.uv;   // the texture's plate region, mapped onto the plane
        for (let i = 0; i < uva.count; i++) uva.setXY(i, U.u0 + (U.u1 - U.u0) * uva.getX(i), U.v0 + (U.v1 - U.v0) * uva.getY(i));
        const uvs = Array.from(uva.array); fr.place(pg, a, 0.0165, (z0 + z1) / 2);
        K.add('trim', pg, '#ffffff', { host, lvl: 2, jit: 0, uvs });
        R('number', f, a - pw / 2 - 0.006, a + pw / 2 + 0.006, 0.004, 0.0165, z0 - 0.006, z1 + 0.006); O.add(f, a - pw / 2, a + pw / 2, z0, z1, 'number');
        info.number = { text: HOUSE_NUMBER, face: f, a, z: (z0 + z1) / 2, invented: true }; item('number', f, { a0: a - pw / 2, a1: a + pw / 2, z0, z1 }, { text: HOUSE_NUMBER }); TG(null);
      }
    }
    {   // the letter box on the wall, on the far side of the light; else lower or on the other side of the door (the shutters' room is held, step 3b)
      const lw = 0.32, lh = 0.28; let z0 = 1.0, a = null;
      for (const [zz, pref] of [[1.0, front.a1 + bf + 0.05 + (lights.length ? 0.5 : 0.3)], [0.8, front.a1 + bf + 0.05 + lw / 2], [1.0, front.a0 - bf - 0.05 - lw / 2], [0.8, front.a0 - bf - 0.05 - lw / 2]]) { a = O.spot(f, pref, lw, zz, zz + lh, 1.0, 0.06); if (a != null) { z0 = zz; break; } }
      const z1 = z0 + lh;
      if (a != null) {
        TG('letterbox');
        K.add('hard', wb(f, a - lw / 2, a + lw / 2, 0.004, 0.11, z0, z1), P.sageDark, { host, lvl: 2, jit: 0.03 });
        K.add('hard', wb(f, a - lw / 2 - 0.01, a + lw / 2 + 0.01, 0.004, 0.125, z1, z1 + 0.014), P.steel, { host, lvl: 2, jit: 0 });
        K.add('hard', wb(f, a - 0.1, a + 0.1, 0.108, 0.118, z1 - 0.1, z1 - 0.085), P.graphite, { host, lvl: 2, jit: 0 });
        R('letterbox', f, a - lw / 2, a + lw / 2, 0.004, 0.125, z0, z1 + 0.014); O.add(f, a - lw / 2, a + lw / 2, z0, z1 + 0.014, 'letterbox'); info.letterbox = { face: f, a, z0, z1 };
        item('letterbox', f, { a0: a - lw / 2, a1: a + lw / 2, z0, z1 }); TG(null);
      }
    }
    {   // the door mat, two pots with clipped box shrubs
      const ac = (front.a0 + front.a1) / 2, dm = [0.08, 0.62], wm = 0.8, rr = K.rand;
      TG('doormat');
      K.add('timber', wb(f, ac - wm / 2, ac + wm / 2, dm[0], dm[1], GZD + 0.012, GZD + 0.03), P.coir, { host, lvl: 2, jit: 0.03 });
      K.add('timber', wb(f, ac - wm / 2 + 0.04, ac + wm / 2 - 0.04, dm[0] + 0.04, dm[1] - 0.04, GZD + 0.03, GZD + 0.034), '#6d5436', { host, lvl: 2, jit: 0.03 });
      R('doormat', f, ac - wm / 2, ac + wm / 2, dm[0], dm[1], GZD + 0.012, GZD + 0.034); item('doormat', f, { a0: ac - wm / 2, a1: ac + wm / 2, z0: GZD, z1: 0.034 });
      for (const s of [-1, 1]) {
        const a = ac + s * (front.w / 2 + bf + 0.45), [wx, wy] = fr.world(a, 0.42, 0);
        TG('pot:' + s);
        K.add('hard', cylZ(wx, wy, GZD + 0.2, 0.14, 0.4, 9, 0.19), P.terracotta, { host, lvl: 2, jit: 0.04 });
        K.add('hard', cylZ(wx, wy, GZD + 0.41, 0.2, 0.04, 9), P.terracotta, { host, lvl: 2, jit: 0.03 });
        plantBall(K, wx, wy, GZD + 0.6, 0.2, host, 2, rr, 0.3, 0); plantBall(K, wx, wy, GZD + 0.8, 0.14, host, 2, rr, 0.4, 0);   // clipped box shrubs: evergreen
        if (on('pot:' + s)) obst.push({ circle: true, cx: wx, cy: wy, r: 0.24, z0: 0, z1: 0.8, what: 'pot' });
        item('pot', f, { a0: a - 0.2, a1: a + 0.2, z0: GZD, z1: 0.95 }, { n: s, hostGuid: front.guid }); TG(null);
      }
    }
  }
  {   // the hose reel by the outdoor tap: the nearest free place on the wall
    const tap = fixtures.find(x => x.type === 'outdoor-tap');
    if (tap) {
      const f = tap.face, fr = FR[f], rr = 0.17, host = D.wallHost(f, 0.5), z0 = 0.34, z1 = z0 + 2 * rr, zc = (z0 + z1) / 2;
      let a = null; for (const c of [-1, 1].flatMap(s => [0.5, 0.65, 0.8, 1.0, 1.2, 1.4].map(k => tap.a + s * k))) { if (!O.hit(f, c - rr - 0.02, c + rr + 0.02, z0, z1, 0.06)) { a = c; break; } }
      if (a != null) {
        TG('hosereel');
        K.add('hard', wb(f, a - 0.11, a + 0.11, 0.004, 0.02, z0 + 0.05, z1 - 0.05), P.steel, { host, lvl: 2, jit: 0 });
        const along = V3(...FACES[f].out), disc = (r, len, c, dOff, jit) => { const [x, y, z] = fr.world(a, dOff, zc), g = new THREE.CylinderGeometry(r, r, len, 14, 1); g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(V3(0, 1, 0), along)); g.translate(x, y, z); K.add('hard', g, c, { host, lvl: 2, jit }); };
        disc(rr, 0.07, P.hose, 0.09, 0.03); disc(rr + 0.015, 0.012, P.zinc, 0.05, 0); disc(rr + 0.015, 0.012, P.zinc, 0.13, 0); disc(0.05, 0.016, P.steel, 0.14, 0);
        R('hosereel', f, a - rr, a + rr, 0.004, 0.15, z0, z1); O.add(f, a - rr, a + rr, z0, z1, 'hosereel'); info.hosereel = { face: f, a, near: tap.id }; item('hosereel', f, { a0: a - rr, a1: a + rr, z0, z1 }, { near: tap.id }); TG(null);
      }
    }
  }

  // ---- 5. shutters and flower boxes on the windows
  // Every rectangular window gets two stacks, one on each side, and each stack closes over exactly HALF the opening (with the hinge offsets): the two meet in the
  // middle and cover it. A stack is n leaves of one width (half / n) hinged in a row that fold flat onto each other beside the window when open: one leaf is a
  // plain shutter, two a bi-fold, three or four an accordion. n is the smallest that opens flat against the wall on BOTH sides of the window, and one n serves
  // every window of the same size, so their leaves look alike. A side with no room even for n = 4 gets none: info.shutterFit lists it with what is in the way (none with the data of 2026-12-08).
  // What stands off the wall further than the stack's depth (a heat pump on its feet) lets the stack pass behind it. Never on the doors or the round windows.
  const sh = DIM.shutter, shutters = [], NMAX = 4, TH = sh.d1 - sh.d0;
  const wins = ops.filter(o => o.kind === 'window' && !o.round).sort((a, b) => a.label.localeCompare(b.label));
  O.drop('hold:shutters');   // the room held in step 3b
  info.shutterFit = [];
  const halfOf = op => (op.w + 2 * sh.hingeOut + 0.02) / 2, zOf = op => [op.z0 + sh.below, op.z1 + sh.over];
  const hingeOf = (op, s) => (s < 0 ? op.a0 - sh.hingeOut : op.a1 + sh.hingeOut);   // -1: the side of lower coordinates
  const spanOf = (op, s, w) => { const H = hingeOf(op, s); return s < 0 ? [H - w, H] : [H, H + w]; };
  const d0Of = n => 0.01 + (n - 1) * TH;   // the leaves of an n-stack stand off the wall so that n of them folded fit between it and the first
  const fitsN = (op, s, n) => { const [z0, z1] = zOf(op); return !O.hit(op.face, ...spanOf(op, s, halfOf(op) / n), z0, z1, sh.margin, 'w:' + op.label, d0Of(n) + TH + 0.02); };
  const needN = (op, s) => { for (let n = 1; n <= NMAX; n++) if (fitsN(op, s, n)) return n; return 0; };
  const sizeKey = op => op.w.toFixed(2) + ' x ' + op.h.toFixed(2), nClass = new Map();
  for (const op of wins) { const v = [-1, 1].map(s => needN(op, s)).filter(Boolean); if (v.length) nClass.set(sizeKey(op), Math.max(nClass.get(sizeKey(op)) || 1, ...v)); }
  let shIdx = 0;
  for (const op of wins) {
    const f = op.face, fr = FR[f], tag = op.label, half = halfOf(op), [zs0, zs1] = zOf(op), host = op.host, n = nClass.get(sizeKey(op)) || NMAX, lf = half / n;
    const d0 = d0Of(n), d1 = d0 + TH, dm = (d0 + d1) / 2;
    TG('shutter:' + tag);
    const sides = [-1, 1].filter(s => fitsN(op, s, n));
    info.shutterFit.push({ window: tag, face: f, size: sizeKey(op), leaves: n, leafM: +lf.toFixed(3), halfM: +half.toFixed(3), need: [-1, 1].map(s => needN(op, s)),
      sides: [-1, 1].map(s => ({ side: s, stack: sides.includes(s), blockedBy: sides.includes(s) ? [] : O.who(f, ...spanOf(op, s, lf), zs0, zs1, sh.margin, 'w:' + tag, d1 + 0.02) })) });
    if (!sides.length) continue;
    const idx = shIdx++, leaves = [], out = FACES[f].out, c = '#' + K.color(P.sage, 0.05).getHexString();
    for (const s of sides) {
      const H = hingeOf(op, s), dirAlong = -s, vx = FACES[f].axis === 'x' ? dirAlong : 0, vy = FACES[f].axis === 'y' ? dirAlong : 0, sign = Math.sign((-vy) * out[0] + vx * out[1]) || 1;
      const pA = fr.world(H, dm, 0), step = fr.world(H + dirAlong * lf, dm, 0).map((v, i) => v - pA[i]);   // the wall hinge; the vector from one hinge to the next along the wall
      for (let li = 0; li < n; li++) {
        const a0 = H + dirAlong * lf * li, a1 = H + dirAlong * lf * (li + 1), lo = Math.min(a0, a1), hi = Math.max(a0, a1);
        const o = { host, lvl: 0, attrs: { aPA: pA, aPB: step, aLf: [li, sign, TH / 2], aSh: [idx] }, jit: 0 }, parts = [];
        parts.push(wb(f, lo, lo + sh.stile, d0, d1, zs0, zs1), wb(f, hi - sh.stile, hi, d0, d1, zs0, zs1), wb(f, lo + sh.stile, hi - sh.stile, d0, d1, zs1 - sh.rails, zs1), wb(f, lo + sh.stile, hi - sh.stile, d0, d1, zs0, zs0 + sh.rails));
        const span = (zs1 - sh.rails) - (zs0 + sh.rails), ns = Math.max(3, Math.round(span / sh.slat));
        for (let k = 0; k < ns; k++) { const zc = zs0 + sh.rails + (k + 0.5) * span / ns; parts.push(wb(f, lo + sh.stile, hi - sh.stile, dm - 0.016, dm + 0.016, zc - 0.0035, zc + 0.0035, sh.tilt)); }
        for (const g of parts) K.add('shut', g, c, o);
        // the hinge straps: on the face the hinge sits on (the wall hinge and the odd joints in front, the even joints behind)
        for (const [edge, front] of [[a0, li % 2 === 0], [a1, li % 2 === 1]]) { if (li === n - 1 && edge === a1) continue; const e0 = Math.min(edge, edge + dirAlong * (edge === a0 ? 0.12 : -0.12)), e1 = Math.max(edge, edge + dirAlong * (edge === a0 ? 0.12 : -0.12)); for (const zc of [zs0 + 0.2, zs1 - 0.2]) K.add('shut', wb(f, e0, e1, front ? d1 : d0 - 0.006, front ? d1 + 0.006 : d0, zc - 0.014, zc + 0.014), P.graphite, o); }
      }
      const openLo = Math.min(H, H - dirAlong * lf), openHi = Math.max(H, H - dirAlong * lf), clLo = Math.min(H, H + dirAlong * half), clHi = Math.max(H, H + dirAlong * half);
      R('shutter', f, openLo, openHi, 0.004, d1 + 0.006, zs0, zs1, { of: tag, state: 'open' });
      R('shutter-closed', f, clLo, clHi, d0, d1, zs0, zs1, { of: tag, state: 'closed' });
      O.add(f, openLo, openHi, zs0, zs1, 's:' + tag);
      for (const zc of [zs0 + 0.3, zs1 - 0.3]) { const mid = (openLo + openHi) / 2; K.add('hard', wb(f, mid - 0.012, mid + 0.012, 0.004, d1 + 0.02, zc - 0.012, zc + 0.012), P.steel, { host, lvl: 0, jit: 0 }); }   // the shutter dogs (with the shutters: every level)
      leaves.push({ side: s, H, dirAlong, lf, n, open: [openLo, openHi], closed: [clLo, clHi] });
      item('shutter', f, { a0: openLo, a1: openHi, z0: zs0, z1: zs1 }, { of: tag, side: s });
    }
    if (on('shutter:' + tag)) shutters.push({ id: 'facade:shutters:' + tag, window: tag, face: f, idx, leaves, zs0, zs1, closed: false, u: 1, host });
  }
  TG(null);
  const flowerBoxes = [];   // flower boxes under the windows that face south or west by true bearing, if the strip under the sill is free
  for (const op of wins) {
    const b = bear(op.face); if (b < 100 || b > 260) continue;
    const f = op.face, fr = FR[f], tag = op.label, host = op.host, bd = DIM.box, bz1 = op.z0 - bd.drop, bz0 = bz1 - bd.h, ac = (op.a0 + op.a1) / 2;
    let La = null; for (const L2 of [Math.min(op.w - bd.lenFromWindow, 1.7), 1.3, 1.0]) { if (!O.hit(f, ac - L2 / 2, ac + L2 / 2, bz0 - 0.2, bz1, 0.04, 'w:' + tag)) { La = L2; break; } }
    if (La == null) continue;
    const La0 = ac - La / 2, La1 = ac + La / 2, w = 0.018, rr = K.rand;
    TG('flowerbox:' + tag);
    for (const g of [wb(f, La0, La1, bd.d0, bd.d1, bz0, bz0 + w), wb(f, La0, La1, bd.d1 - w, bd.d1, bz0, bz1), wb(f, La0, La1, bd.d0, bd.d0 + w, bz0, bz1), wb(f, La0, La0 + w, bd.d0 + w, bd.d1 - w, bz0, bz1), wb(f, La1 - w, La1, bd.d0 + w, bd.d1 - w, bz0, bz1)]) K.add('timber', g, P.timber, { host, lvl: 1, jit: 0.04 });
    K.add('timber', wb(f, La0 + w, La1 - w, bd.d0 + w, bd.d1 - w, bz1 - 0.05, bz1 - 0.03), '#3a2c20', { host, lvl: 1, jit: 0.1 });
    for (const a of [La0 + 0.15, La1 - 0.15]) K.add('hard', wb(f, a - 0.015, a + 0.015, 0.004, bd.d1 - 0.01, bz0 - 0.022, bz0), P.steel, { host, lvl: 1, jit: 0 });
    const nC = Math.max(3, Math.floor(La / 0.27)), dmid = (bd.d0 + bd.d1) / 2, ax = FACES[f].axis === 'x';
    for (let i = 0; i < nC; i++) {   // the geraniums
      const a = La0 + (i + 0.5) * La / nC;
      for (let k = 0; k < 3; k++) { const [x, y, z] = fr.world(a + (rr() - 0.5) * 0.16, dmid + (rr() - 0.5) * 0.08, bz1 + 0.03 + rr() * 0.05); plantBall(K, x, y, z, 0.075 + rr() * 0.04, host, 1, rr, 0.55); }
      for (let k = 0; k < 5; k++) { const [x, y, z] = fr.world(a + (rr() - 0.5) * 0.2, dmid + (rr() - 0.5) * 0.11, bz1 + 0.08 + rr() * 0.055); K.add('plant', octa(x, y, z, 0.034 + rr() * 0.012), P.flower[Math.floor(rr() * P.flower.length)], { host, lvl: 1, jit: 0.05, attrs: { aCen: [x, y, z], aKP: [2, 0.9, rr(), 0] } }); }
      for (let k = 0; k < 3; k++) { const hh = 0.1 + rr() * 0.1, [x, y, z] = fr.world(a + (rr() - 0.5) * 0.2, bd.d1 + 0.012, bz1 - 0.04 - hh / 2 + 0.02); K.add('plant', box(x, y, z, ax ? 0.03 : 0.016, ax ? 0.016 : 0.03, hh), P.leaf[k % 4], { host, lvl: 1, jit: 0.06, attrs: { aCen: [x, y, z + hh / 2], aKP: [1, 1, rr(), 0] } }); }
    }
    R('flowerbox', f, La0, La1, bd.d0, bd.d1, bz0, bz1, { of: tag }); O.add(f, La0, La1, bz0 - 0.2, bz1 + 0.15, 'b:' + tag); item('flowerbox', f, { a0: La0, a1: La1, z0: bz0, z1: bz1 + 0.15 }, { of: tag });
    if (on('flowerbox:' + tag)) flowerBoxes.push({ window: tag, face: f, a0: La0, a1: La1 });
  }
  TG(null);
  for (const s of shutters) s.proxies = s.leaves.map(l => { const m = asProxy(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), PROXY)); m.userData.shutterId = s.id; pick.push({ mesh: m, s, l }); return m; });

  // ---- 6. the trellis with the vine (the largest free rectangle of all the faces) and a bench in front of it
  {
    let best = null; for (const f of FACE_KEYS) { const c = O.largest(f, 0.15, 2.7, DIM.trellis.maxW + 0.3, DIM.trellis.maxH, 0.1); if (c && (!best || c.area > best.area)) best = c; }
    if (best) {
      const f = best.face, fr = FR[f], host = D.wallHost(f, 1), tl = DIM.trellis;
      TG('trellis');
      const w = Math.min(best.a1 - best.a0 - tl.margin, tl.maxW), h = Math.min(best.z1 - best.z0, tl.maxH), ac = (best.a0 + best.a1) / 2, a0 = ac - w / 2, a1 = ac + w / 2, z0 = best.z0 + 0.05, z1 = z0 + h - 0.05;
      const nV = Math.max(3, Math.round(w / tl.spacing) + 1), nH = Math.max(3, Math.round((z1 - z0) / tl.spacing) + 1), tm = '#6a5339', ax = FACES[f].axis === 'x';
      const posA = i => a0 + w * i / (nV - 1), posZ = j => z0 + (z1 - z0) * j / (nH - 1);
      for (let i = 0; i < nV; i++) K.add('timber', wb(f, posA(i) - 0.016, posA(i) + 0.016, tl.off, tl.off + 0.022, z0 - 0.02, z1 + 0.02), tm, { host, lvl: 2, jit: 0.05 });
      for (let j = 0; j < nH; j++) K.add('timber', wb(f, a0 - 0.02, a1 + 0.02, tl.off + 0.022, tl.off + 0.04, posZ(j) - 0.012, posZ(j) + 0.012), tm, { host, lvl: 2, jit: 0.05 });
      for (const a of [a0, a1, ac]) for (const z of [z0 + 0.15, z1 - 0.15]) K.add('timber', wb(f, a - 0.02, a + 0.02, 0.004, tl.off, z - 0.02, z + 0.02), tm, { host, lvl: 2, jit: 0 });
      R('trellis', f, a0 - 0.02, a1 + 0.02, 0.004, tl.off + 0.04, z0 - 0.02, z1 + 0.02); O.add(f, a0 - 0.02, a1 + 0.02, z0 - 0.02, z1 + 0.02, 'trellis');
      info.trellis = { face: f, a0, a1, z0, z1, area: +(w * (z1 - z0)).toFixed(2), free: { a0: best.a0, a1: best.a1, z0: best.z0, z1: best.z1 } }; item('trellis', f, { a0, a1, z0, z1 });
      // the vine: stems along the grid, leaf clusters near the nodes; aGrow orders them by distance from the two feet
      const rr = rng(31), feet = [a0 + w * 0.3, a0 + w * 0.72], maxD = Math.hypot(w, (z1 - z0) * 0.8), growOf = (a, z) => cl(Math.min(...feet.map(fa => Math.hypot(a - fa, (z - z0) * 0.8))) / maxD * 0.85 + rr() * 0.12, 0, 0.98);
      for (let i = 0; i < nV; i++) for (let j = 0; j < nH - 1; j++) {
        if (rr() > 0.8) continue;
        const zA = posZ(j), zB = posZ(j + 1), [x, y, z] = fr.world(posA(i), tl.off + 0.034, (zA + zB) / 2);
        K.add('plant', box(x, y, z, ax ? 0.014 : 0.01, ax ? 0.01 : 0.014, zB - zA + 0.01), P.stem, { host, lvl: 2, jit: 0.1, attrs: { aCen: [x, y, z], aKP: [4, 0, rr(), growOf(posA(i), (zA + zB) / 2)] } });
      }
      for (let j = 0; j < nH; j++) for (let i = 0; i < nV - 1; i++) {
        if (rr() > 0.6) continue;
        const aA = posA(i), aB = posA(i + 1), [x, y, z] = fr.world((aA + aB) / 2, tl.off + 0.048, posZ(j));
        K.add('plant', box(x, y, z, ax ? aB - aA : 0.008, ax ? 0.008 : aB - aA, 0.012), P.stem, { host, lvl: 2, jit: 0.1, attrs: { aCen: [x, y, z], aKP: [4, 0, rr(), growOf((aA + aB) / 2, posZ(j))] } });
      }
      const nCl = Math.round(w * (z1 - z0) * 62);
      for (let c = 0; c < nCl; c++) {
        const a = a0 + rr() * w, z = z0 + rr() * (z1 - z0), gg = growOf(a, z), dd = tl.off + 0.05 + rr() * 0.07, cen = fr.world(a, dd, z), ang0 = rr() * Math.PI, sz = 0.07 + rr() * 0.05, vr = rr(), sw = 0.5 + rr() * 0.5;
        for (let k = 0; k < 5; k++) {   // a palmate leaf: five leaflets from one point, in the plane of the trellis, a little off it
          const an = ang0 + k * 1.2566, ca = Math.cos(an), sa = Math.sin(an), ln = sz * 1.15, wd = sz * 0.42, dk = dd + (k % 2) * 0.004;
          const v = (sx, sy) => fr.world(a + (sx * ca - sy * sa), dk, z + (sx * sa + sy * ca));
          K.add('plant', quadGeom(v(0, 0), v(ln * 0.45, wd), v(ln, 0), v(ln * 0.45, -wd)), P.vine, { host, lvl: 2, jit: 0.12, attrs: { aCen: cen, aKP: [3, sw, vr, gg] } });
        }
      }
      // the bench in front of it
      const bw = 1.3, bd0 = 0.1, bd1 = 0.52, sz = 0.45, sx0 = ac - bw / 2, sx1 = ac + bw / 2, bt = P.timberLight, hb = D.wallHost(f, 0.5);
      TG('bench');
      for (let k = 0; k < 4; k++) { const d0 = bd0 + 0.015 + k * 0.1; K.add('timber', wb(f, sx0, sx1, d0, d0 + 0.088, sz - 0.03, sz), bt, { host: hb, lvl: 2, jit: 0.05 }); }
      for (let k = 0; k < 3; k++) K.add('timber', wb(f, sx0, sx1, bd0 - 0.01, bd0 + 0.015, sz + 0.1 + k * 0.1, sz + 0.18 + k * 0.1, -0.18), bt, { host: hb, lvl: 2, jit: 0.05 });
      for (const a of [sx0 + 0.06, sx1 - 0.06]) { K.add('timber', wb(f, a - 0.03, a + 0.03, bd0 + 0.01, bd1 - 0.03, 0, sz - 0.03), P.timber, { host: hb, lvl: 2, jit: 0.04 }); K.add('timber', wb(f, a - 0.025, a + 0.025, bd0 - 0.02, bd0 + 0.03, sz, sz + 0.45, -0.18), P.timber, { host: hb, lvl: 2, jit: 0.04 }); }
      R('bench', f, sx0, sx1, bd0 - 0.04, bd1, 0, sz + 0.5); O.add(f, sx0, sx1, 0, sz + 0.5, 'bench'); item('bench', f, { a0: sx0, a1: sx1, z0: 0, z1: sz + 0.5 });
      const [wx0, wy0] = fr.world(sx0, bd0 - 0.04, 0), [wx1, wy1] = fr.world(sx1, bd1, 0);
      if (on('bench')) obst.push({ x0: Math.min(wx0, wx1) - 0.02, x1: Math.max(wx0, wx1) + 0.02, y0: Math.min(wy0, wy1) - 0.02, y1: Math.max(wy0, wy1) + 0.02, z0: 0, z1: 0.9, what: 'bench' });
      TG(null);
    }
  }
  // ---- 7. the sundial, 8. the terrace, the barrel, the lamps
  buildSundial(K, FR, O, D, info, item, R, wb);
  buildTerrace(K, FR, O, D, info, item, R, gutterRes, more, on);
  const out = K.build();
  const path = planPath(D, info, obst);
  return { D, FR, out, path, boxes, items, more, kboxes: K.boxes, shutters, pick, info, gutterRes, flowerBoxes, bear, hostsN: D.hosts.length };
}

// ================================================================ the sundial
// A vertical declining dial. The style is a rod parallel to the Earth's axis (pole direction p, in the horizontal frame (E, N, U): (0, cos lat, sin lat)); it is fixed at the foot F on
// the plate. The shadow of the style at the hour angle H lies in the plane of p and the sun s(H); it meets the wall plane in the hour line through F. With n the wall's outward
// normal: the line's direction is (-p + ((p.n) / (s.n)) s) (the shadow of the style's tip, seen from F), whatever the length of the style. The sun's direction at hour angle H
// (declination 0 gives the same lines): E = -sin H, N = -cos H sin lat, U = cos H cos lat. The horizontal frame is turned into the model's by the site's true north (sun.js).
function buildSundial(K, FR, O, D, info, item, R, wb) {
  const site = app.sun && app.sun.site; if (!site) return;
  const phi = rad(site.latitude), nz = site.northAzimuthDeg ?? 50, c = Math.cos(rad(nz)), s = Math.sin(rad(nz));
  const toModel = (E, N, U) => V3(E * c + N * s, N * c - E * s, U);
  const pole = toModel(0, Math.cos(phi), Math.sin(phi));
  const sunAt = Hdeg => { const H = rad(Hdeg); return toModel(-Math.sin(H), -Math.cos(H) * Math.sin(phi), Math.cos(H) * Math.cos(phi)); };
  // the plate: 0.64 x 0.66 m where that fits; the south wall (the sunny one) is tried with a smaller plate, down to 0.44 m, before another face: the shutters on both sides of
  // every window (placed before) leave the south wall's gaps narrower than the full plate
  let face = null, spot = null, PW = 0.64, PH = 0.66;
  for (const f of ['S', 'W', 'E', 'N']) {
    const [a0, a1] = O.lim[f], pref = f === 'S' ? (D.HB.x0 + D.HB.x1) * 0.62 : (a0 + a1) / 2;
    for (const pw of f === 'S' ? [0.64, 0.56, 0.5, 0.44] : [0.64]) {
      const ph = pw * 0.66 / 0.64;
      for (const zb of [1.15, 1.0, 1.3, 0.9, 1.45]) { const a = O.spot(f, pref, pw + 0.06, zb, zb + ph + 0.04, (a1 - a0) / 2, 0.06); if (a != null) { face = f; spot = { a, z0: zb }; PW = pw; PH = ph; break; } }
      if (face) break;
    }
    if (face) break;
  }
  if (!face) return;
  const fr = FR[face], n = V3(...FACES[face].out), along = V3(...FACES[face].along), up = V3(0, 0, 1), { a: pa, z0: pz0 } = spot, pz1 = pz0 + PH, host = D.wallHost(face, pz0), dP = 0.034;
  K.tag = 'sundial';
  K.add('trim', wb(face, pa - PW / 2, pa + PW / 2, 0.004, dP, pz0, pz1), '#dcd7ca', { host, lvl: 2, jit: 0.01 });
  for (const [x0, x1, z0, z1] of [[pa - PW / 2, pa + PW / 2, pz1 - 0.025, pz1], [pa - PW / 2, pa + PW / 2, pz0, pz0 + 0.025], [pa - PW / 2, pa - PW / 2 + 0.025, pz0, pz1], [pa + PW / 2 - 0.025, pa + PW / 2, pz0, pz1]]) K.add('hard', wb(face, x0, x1, dP + 0.0025, dP + 0.008, z0, z1), P.steel, { host, lvl: 2, jit: 0 });   // 2.5 mm off the plate's face
  // the lines: the hours with the sun on the wall at the equinox
  const lines = [];
  for (let hr = -6; hr <= 6; hr++) {
    const sv = sunAt(hr * 15), sn = sv.dot(n); if (sn < 0.12 || sv.z < 0.03) continue;
    const dir = pole.clone().negate().addScaledVector(sv, pole.dot(n) / sn).normalize();   // in the wall plane
    lines.push({ hour: 12 + hr, dir });
  }
  // the foot F: where the lines fit best on the plate (the most total length, clipped to the plate with a 4 cm margin). (fu, fv): its offset from the plate's centre along the
  // viewer's right (the face's `along`) and up; the model's coordinate `a` along the wall runs with `along` times the face's sgn.
  const hw = PW / 2 - 0.04, hh = PH / 2 - 0.04, cv = (pz0 + pz1) / 2, uv = d => [d.dot(along), d.dot(up)], sg = FACES[face].sgn;
  const clip = (fu, fv, du, dv) => { let tt = 1e9; if (du > 1e-9) tt = Math.min(tt, (hw - fu) / du); else if (du < -1e-9) tt = Math.min(tt, (-hw - fu) / du); if (dv > 1e-9) tt = Math.min(tt, (hh - fv) / dv); else if (dv < -1e-9) tt = Math.min(tt, (-hh - fv) / dv); return Math.max(0, tt); };
  let bestF = null;
  for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) {
    const fu = i * hw / 3.4, fv = j * hh / 3.4; let tot = 0;
    for (const l of lines) { const [du, dv] = uv(l.dir); tot += Math.min(clip(fu, fv, du, dv), 0.5); }
    if (!bestF || tot > bestF.tot) bestF = { fu, fv, tot };
  }
  const fa = pa + sg * bestF.fu, fz = cv + bestF.fv, foot = V3(...fr.world(fa, dP + 0.006, fz)), noon = lines.find(l => l.hour === 12);
  const dials = [];
  for (const l of lines) {
    const [du, dv] = uv(l.dir), len = Math.min(clip(bestF.fu, bestF.fv, du, dv), 0.5);
    if (len < 0.05) continue;
    const g = new THREE.BoxGeometry(len, l === noon ? 0.009 : 0.006, 0.004); g.translate(len / 2, 0, 0); g.rotateZ(Math.atan2(dv, du));
    const m = new THREE.Matrix4().makeBasis(along, up, n); m.setPosition(foot.x, foot.y, foot.z); g.applyMatrix4(m);
    g.translate(n.x * 0.002, n.y * 0.002, n.z * 0.002); K.add('hard', g, l === noon ? P.graphite : '#4a4f55', { host, lvl: 2, jit: 0 });
    dials.push({ hour: l.hour, dir: l.dir.toArray(), length: len, end: foot.clone().addScaledVector(l.dir, len).toArray() });
  }
  // the style: a rod from F along -p (it leaves the wall and points down), 0.26 m long on the full plate, on a small mounting block
  const L = 0.26 * PW / 0.64, tip = foot.clone().addScaledVector(pole, -L);   // scaled with the plate
  K.add('hard', tubeGeom(foot.toArray(), tip.toArray(), 0.007, 6), P.steel, { host, lvl: 2, jit: 0 });
  K.add('hard', wb(face, fa - 0.02, fa + 0.02, 0.012, dP + 0.014, fz - 0.02, fz + 0.02), P.steel, { host, lvl: 2, jit: 0 });
  K.add('hard', ball(tip.x, tip.y, tip.z, 0.011, 0), P.steel, { host, lvl: 2 });
  R('sundial', face, pa - PW / 2, pa + PW / 2, 0.004, dP + 0.006, pz0, pz1); O.add(face, pa - PW / 2, pa + PW / 2, pz0, pz1, 'sundial'); item('sundial', face, { a0: pa - PW / 2, a1: pa + PW / 2, z0: pz0, z1: pz1 });
  info.sundial = { face, plate: { a0: pa - PW / 2, a1: pa + PW / 2, z0: pz0, z1: pz1 }, foot: foot.toArray(), tip: tip.toArray(), normal: n.toArray(), pole: pole.toArray(), lines: dials, latitude: site.latitude, northAzimuthDeg: nz, noonHour: 12,
    declinationDeg: +(bearAz(n, nz) - 180).toFixed(1), styleLength: L };
  K.tag = null;
}
// the true azimuth (deg) of a horizontal model vector
function bearAz(n, nz) { return ((Math.atan2(n.x, n.y) * 180 / Math.PI - nz) % 360 + 360) % 360; }

// ================================================================ the terrace: deck, table, chairs, parasol, planters; the barrel; the lamps
const rainSplashFromData = () => !!(app.systems && app.systems.nodes && app.systems.nodes.some(n => n.type === 'rain-splash-block'));
const rainFromData = () => !!(app.systems && app.systems.rain && app.systems.nodes && app.systems.nodes.some(n => n.type === 'rain-gutter'));
function buildTerrace(K0, FR, O, D, info, item, R, gutterRes, more, on) {
  const K = K0, KR = rainFromData() ? { add() {} } : K0;
  const { HB, ops } = D, rr = K.rand, door = ops.find(o => o.kind === 'door' && o.sliding);
  if (door) {
    const f = door.face, fr = FR[f], host = door.host, sgn = FACES[f].out;
    // the deck: boards along the wall, an L around the table; clear of the paved surround of the pool (the data's footprint)
    const pool = app.systems && app.systems.pool && app.systems.pool.footprint, sur = pool && pool.surround ? { x0: Math.min(...pool.surround.map(p => p[0])), x1: Math.max(...pool.surround.map(p => p[0])), y0: Math.min(...pool.surround.map(p => p[1])), y1: Math.max(...pool.surround.map(p => p[1])) } : null;
    const xW = door.a0 - 2.4, xE = door.a1 + 1.0, yA = -1.7, yB = -3.0;
    const z0 = GZ, z1 = 0.02, parts = [[xW, xE, yA, -0.03], [xW, xW + 2.3, yB, yA]];
    let nb = 0;
    K.tag = 'deck';
    for (const [x0, x1, y0, y1] of parts) {
      if (sur && x1 > sur.x0 - 0.1 && x0 < sur.x1 + 0.1 && y1 > sur.y0 - 0.1 && y0 < sur.y1 + 0.1) continue;   // never over the pool's paving
      const n = Math.round((y1 - y0) / 0.15);
      for (let k = 0; k < n; k++) { const b0 = y0 + k * (y1 - y0) / n; K.add('timber', box((x0 + x1) / 2, b0 + (y1 - y0) / n / 2, (z0 + z1) / 2, x1 - x0, (y1 - y0) / n - 0.012, z1 - z0), '#a4865c', { host, lvl: 1, jit: 0.06 }); nb++; }
      R('deck', 'S', x0, x1, -y1, -y0, z0, z1);
    }
    // the step all round the deck, halfway between the terrace pad and the boards (the deck stands 32 cm over the pad: two risers of 16 cm), 30 cm wide, not along the wall nor where the deck goes on
    const ks = parts.filter(([x0, x1, y0, y1]) => !(sur && x1 > sur.x0 - 0.1 && x0 < sur.x1 + 0.1 && y1 > sur.y0 - 0.1 && y0 < sur.y1 + 0.1)), SW = 0.3, zs = (z0 + z1) / 2, stepRects = [];
    for (const [x0, x1, y0, y1] of ks) {
      const cand = [[x0 - SW, x1 + SW, y0 - SW, y0], [x0 - SW, x0, y0, y1], [x1, x1 + SW, y0, y1]]; if (y1 < -0.1) cand.push([x0 - SW, x1 + SW, y1, y1 + SW]);
      for (const q of cand) { const cx = (q[0] + q[1]) / 2, cy = (q[2] + q[3]) / 2; if (!ks.some(r => cx > r[0] + 0.01 && cx < r[1] - 0.01 && cy > r[2] + 0.01 && cy < r[3] - 0.01)) stepRects.push(q); }
    }
    for (const q of stepRects) K.add('timber', box((q[0] + q[1]) / 2, (q[2] + q[3]) / 2, (z0 + zs) / 2, q[1] - q[0], q[3] - q[2], zs - z0), '#98794f', { host, lvl: 1, jit: 0.04 });
    info.deck = { x0: xW, x1: xE, y0: yB, y1: -0.03, boards: nb, rects: ks.map(([x0, x1, y0, y1]) => ({ x0, x1, y0, y1, z: z1 })), steps: stepRects.map(q => ({ x0: q[0], x1: q[1], y0: q[2], y1: q[3], z: zs })) }; item('deck', f, { a0: xW, a1: xE, z0: z0, z1: z1 });
    // the table, four chairs and a parasol over the L's wide part
    K.tag = null;
    const tcx = xW + 1.2, tcy = -2.05, tz = z1;
    K.tag = 'table';
    K.add('timber', cylZ(tcx, tcy, tz + 0.72, 0.5, 0.035, 12), P.timberLight, { host, lvl: 2, jit: 0.04 });
    K.add('hard', cylZ(tcx, tcy, tz + 0.36, 0.035, 0.72, 6), P.steel, { host, lvl: 2, jit: 0 }); K.add('hard', cylZ(tcx, tcy, tz + 0.01, 0.28, 0.02, 10), P.steel, { host, lvl: 2, jit: 0 });
    if (on('table')) obst.push({ circle: true, cx: tcx, cy: tcy, r: 0.55, z0: 0, z1: 0.9, what: 'table' });
    let chairN = 0;
    for (const [dx, dy, ang] of [[-0.78, 0, 0], [0.78, 0, Math.PI], [0, 0.78, -Math.PI / 2], [0, -0.78, Math.PI / 2]]) {
      K.tag = 'chair:' + (++chairN);
      const cx = tcx + dx, cy = tcy + dy, M = new THREE.Matrix4().makeRotationZ(ang).setPosition(cx, cy, tz), put = (g, c, jit = 0.04) => K.add('timber', g.applyMatrix4(M), c, { host, lvl: 2, jit });
      // local frame: the chair faces +x... the back is at -x
      put(new THREE.BoxGeometry(0.42, 0.42, 0.03).translate(0, 0, 0.44), P.sage);
      for (const [lx, ly] of [[-0.18, -0.18], [-0.18, 0.18], [0.18, -0.18], [0.18, 0.18]]) put(new THREE.BoxGeometry(0.03, 0.03, 0.43).translate(lx, ly, 0.215), P.timber, 0.03);
      put(new THREE.BoxGeometry(0.03, 0.42, 0.3).translate(-0.2, 0, 0.62), P.sage);
      if (on('chair:' + chairN)) { obst.push({ circle: true, cx, cy, r: 0.27, z0: 0, z1: 0.9, what: 'chair' }); more.push({ id: 'chair:' + chairN, kind: 'chair', wall: f, at: { a0: cx - 0.25, a1: cx + 0.25, z0: tz, z1: tz + 0.9 }, hostGuid: null, n: chairN }); }
    }
    K.tag = 'parasol';
    K.add('hard', cylZ(tcx, tcy, tz + 1.16, 0.018, 2.4, 6), P.steel, { host, lvl: 2, jit: 0 });
    K.tag = null;
    // the parasol canopy is its own mesh (the cloth material), built around its apex so it can fold
    { const apex = [tcx, tcy, tz + 2.38], seg = 8, r = 1.1, hgt = 0.38, pos = [], cols = [];
      for (let i = 0; i < seg; i++) { const a0 = 2 * Math.PI * i / seg, a1 = 2 * Math.PI * (i + 1) / seg; pos.push(0, 0, 0, Math.cos(a0) * r, Math.sin(a0) * r, -hgt, Math.cos(a1) * r, Math.sin(a1) * r, -hgt); }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3)); g.computeVertexNormals();
      const base = K.color(P.cream, 0), alt = K.color(P.sage, 0);
      const onP = on('parasol');
      if (onP) {
        K.add('cloth', g, '#ffffff', { host, lvl: 2, jit: 0, colors: i => ((Math.floor(i / 3) % 2) ? alt : base) });
        info.parasol = { apex, radius: r, height: hgt };
        (K.boxes.parasol || (K.boxes.parasol = new THREE.Box3())).union(new THREE.Box3(V3(tcx - r, tcy - r, tz + 2.38 - hgt), V3(tcx + r, tcy + r, tz + 2.38)));   // the canopy's geometry is built round its apex
      }
      R('parasol', 'S', tcx - r, tcx + r, -tcy - r, -tcy + r, tz + 2.0, tz + 2.4);
    }
    info.furniture = { table: [tcx, tcy], chairs: chairN, parasol: !!info.parasol };
    item('table', f, { a0: tcx - 0.5, a1: tcx + 0.5, z0: tz, z1: tz + 0.75 }); item('parasol', f, { a0: tcx - 1.1, a1: tcx + 1.1, z0: tz + 2.0, z1: tz + 2.4 });
    for (const x of [door.a0 - 0.45, door.a1 + 0.45]) {   // two planters flanking the door, with grasses
      const w = 0.5, d = 0.32, pn = x < door.a0 ? -1 : 1;
      K.tag = 'planter:' + pn;
      K.add('timber', box(x, -0.03 - 0.2, 0.25, w, d, 0.4), P.timber, { host, lvl: 2, jit: 0.04 });
      for (let k = 0; k < 4; k++) plantBall(K, x + (k - 1.5) * 0.11, -0.23 + (rr() - 0.5) * 0.08, 0.55 + rr() * 0.08, 0.11, host, 2, rr, 0.8);
      if (on('planter:' + pn)) obst.push({ x0: x - w / 2, x1: x + w / 2, y0: -0.36, y1: -0.04, z0: 0, z1: 0.8, what: 'planter' }); item('planter', f, { a0: x - w / 2, a1: x + w / 2, z0: 0, z1: 0.7 }, { n: pn, hostGuid: door.guid });
    }
    K.tag = null;
  }
  // the rain barrel under the north-east downpipe, fed by a diverter
  const pn = gutterRes.pipes.filter(p => p.side === 'N').sort((a, b) => b.x - a.x)[0];
  if (pn) {
    const host = D.roof ? D.roof.hostN : NOHOST, off = pn.d1, y = pn.wallY + off, cx = pn.x - 0.55, cy = pn.wallY + 0.42, bz = GZ;
    const prof = [[0.25, 0], [0.285, 0.18], [0.3, 0.45], [0.285, 0.72], [0.25, 0.9]], lg = new THREE.LatheGeometry(prof.map(([r, h]) => new THREE.Vector2(r, h)), 10); lg.rotateX(Math.PI / 2); lg.translate(cx, cy, bz);
    KR.add('timber', lg, P.timber, { host, lvl: 2, jit: 0.05 });
    for (const hz of [0.14, 0.76]) KR.add('hard', cylZ(cx, cy, bz + hz, 0.3, 0.02, 10), P.zinc, { host, lvl: 2, jit: 0.02 });
    KR.add('hard', cylZ(cx, cy, bz + 0.905, 0.26, 0.02, 10), P.graphite, { host, lvl: 2, jit: 0 });
    KR.add('hard', box(pn.x, y, 0.95, 0.1, 0.1, 0.14), P.zinc, { host, lvl: 2, jit: 0.02 });   // the diverter on the pipe
    KR.add('hard', tubeGeom([pn.x, y, 0.93], [cx + 0.2, cy - 0.05, 0.93], 0.022), P.zinc, { host, lvl: 2, jit: 0.02 });
    obst.push({ circle: true, cx, cy, r: 0.33, z0: 0, z1: 0.9, what: 'rain barrel' });
    info.butt = { x: cx, y: cy, r: 0.3, height: 0.9, pipe: pn.x }; item('rainbarrel', 'N', { a0: cx - 0.3, a1: cx + 0.3, z0: 0, z1: 0.9 });
    R('butt', 'N', cx - 0.3, cx + 0.3, cy - 0.3 - D.HB.y1, cy + 0.3 - D.HB.y1, 0, 0.9);
  }
  // solar garden lamps along the path: emissive heads only
  { const kc = app.systems && app.systems.services && app.systems.services.keepClear, path = kc && kc.path ? kc.path : null;
    if (path && path.length > 1) {
      const a = V3(path[0][0], path[0][1], 0), b = V3(path[1][0], path[1][1], 0), dir = b.clone().sub(a), len = dir.length(); dir.normalize(); const nrm = V3(-dir.y, dir.x, 0);
      for (const dist of [2.2, 4.4, 6.5]) for (const sd of [-1, 1]) {
        if (dist > len - 0.3) continue;
        const p = a.clone().addScaledVector(dir, dist).addScaledVector(nrm, sd * 0.95), lid = 'lamp:' + (info.lampN = (info.lampN || 0) + 1);
        if (!on(lid)) continue;
        K.tag = lid;
        K.add('hard', cylZ(p.x, p.y, GZ + 0.2, 0.011, 0.4, 6), P.graphite, { lvl: 2, jit: 0 });
        K.add('hard', cylZ(p.x, p.y, GZ + 0.45, 0.05, 0.07, 8), P.lamp, { lvl: 2, jit: 0, glow: 1 });
        K.add('hard', cylZ(p.x, p.y, GZ + 0.5, 0.058, 0.014, 8), P.graphite, { lvl: 2, jit: 0 });
        info.lamps.push([+p.x.toFixed(2), +p.y.toFixed(2)]);
        more.push({ id: lid, kind: 'lamp', wall: null, at: { x: p.x, y: p.y, z0: GZ, z1: GZ + 0.52 }, hostGuid: null, n: info.lampN });
        K.tag = null;
      }
    } }
}

// ================================================================ the stone path round the house
// Irregular flagstones (5-7 sided, 35-60 cm across) in two staggered rows on a loop that follows the house's footprint at 0.9 m and 1.46 m from the walls (a band 0.62 to 1.74 m
// wide, outside the plinth and the downpipe gullies), with fan-laid corners (the rows are arcs round the corners). The loop starts in the middle of the deck, so it never runs under it:
// each free stretch of a row (between the deck, the pool's paving, pots, the barrel, the bench, fixtures that stand off the wall, the lamps, the flagpole) is divided into whole stones, so the
// stones end at those obstacles with a joint of a few cm. A gravel bed under the band shows in the joints. Seeded: the same house gives the same path.
function planPath(D, info, obst) {
  const { HB } = D, rr = rng(4242), rects = [], circles = [];
  const R2 = (x0, x1, y0, y1, m, tag) => rects.push({ x0, x1, y0, y1, m, tag });
  R2(HB.x0 - 0.3, HB.x1 + 0.3, HB.y0 - 0.3, HB.y1 + 0.3, 0, 'house');
  const deck = (info.deck && info.deck.rects) || [];
  for (const d of deck) { R2(d.x0, d.x1, d.y0, d.y1, 0.07, 'deck'); R2(d.x0 - 0.32, d.x1 + 0.32, d.y0 - 0.32, d.y1, 0.02, 'deck step'); }   // the deck's steps run round its open sides (0.3 m): no stone under them
  // the porch slabs and their steps at the doors (land-view.js registers them as walking surfaces before the façade starts): no stone under them either
  for (const s of (app.walkSurfaces ? app.walkSurfaces.list : [])) if (/^porch-/.test(s.id) && s.box) R2(s.box[0], s.box[2], s.box[1], s.box[3], 0.05, s.id);
  if (rainSplashFromData() && D.roof) for (const px of [HB.x0 + DIM.gutter.pipeX, HB.x1 - DIM.gutter.pipeX]) { R2(px - 0.4, px + 0.4, HB.y0 - 0.8, HB.y0, 0.08, 'gravel strip'); R2(px - 0.4, px + 0.4, HB.y1, HB.y1 + 0.8, 0.08, 'gravel strip'); }   // the gravel strips under the downpipe shoes (and the data's splash blocks on them): no stone lies there
  const pool = app.systems && app.systems.pool && app.systems.pool.footprint, box2 = a => ({ x0: Math.min(...a.map(p => p[0])), x1: Math.max(...a.map(p => p[0])), y0: Math.min(...a.map(p => p[1])), y1: Math.max(...a.map(p => p[1])) });
  let surround = null;
  if (pool) {
    if (pool.surround) { surround = box2(pool.surround); R2(surround.x0, surround.x1, surround.y0, surround.y1, 0.06, 'pool paving'); }
    if (pool.plantHouse) { const b = box2(pool.plantHouse); R2(b.x0, b.x1, b.y0, b.y1, 0.06, 'plant house'); }
    if (pool.heatPump) { const [ce, sz] = pool.heatPump; R2(ce[0] - sz[0] / 2, ce[0] + sz[0] / 2, ce[1] - 0.5, ce[1] + 0.5, 0.06, 'heat pump'); }
  }
  for (const o of obst) { if (o.circle) circles.push({ x: o.cx, y: o.cy, r: o.r, m: 0.08, tag: o.what }); else R2(o.x0, o.x1, o.y0, o.y1, 0.08, o.what); }
  for (const f of D.fixtures) if (f.d > 0.15) {   // outdoor units that stand off the wall
    const dd = f.d + 0.3;
    if (f.face === 'S') R2(f.a0, f.a1, HB.y0 - dd, HB.y0, 0.08, f.id); else if (f.face === 'N') R2(f.a0, f.a1, HB.y1, HB.y1 + dd, 0.08, f.id);
    else if (f.face === 'W') R2(HB.x0 - dd, HB.x0, f.a0, f.a1, 0.08, f.id); else R2(HB.x1, HB.x1 + dd, f.a0, f.a1, 0.08, f.id);
  }
  for (const l of info.lamps) circles.push({ x: l[0], y: l[1], r: 0.06, m: 0.06, tag: 'lamp' });
  circles.push({ x: FLAG_SPOT[0], y: FLAG_SPOT[1], r: 0.4, m: 0.3, tag: 'flagpole' });
  const blocked = (x, y, r) => rects.some(q => x > q.x0 - q.m - r && x < q.x1 + q.m + r && y > q.y0 - q.m - r && y < q.y1 + q.m + r) || circles.some(c => Math.hypot(x - c.x, y - c.y) < c.r + c.m + r);
  // the loop at distance d from the walls: starts at x = xs on the south side (the middle of the deck)
  const xs = deck.length ? (Math.min(...deck.map(q => q.x0)) + Math.max(...deck.map(q => q.x1))) / 2 : (HB.x0 + HB.x1) / 2, hp = Math.PI / 2;
  const loop = d => {
    const S = [], line = (x0, y0, x1, y1) => S.push({ len: Math.hypot(x1 - x0, y1 - y0), at: u => [x0 + (x1 - x0) * u, y0 + (y1 - y0) * u] }), arc = (cx, cy, a0) => S.push({ len: d * hp, at: u => [cx + d * Math.cos(a0 + hp * u), cy + d * Math.sin(a0 + hp * u)] });
    line(xs, HB.y0 - d, HB.x1, HB.y0 - d);
    if (app.terrainHole && app.land && app.land.data && app.land.data.garden && app.land.data.garden.reroute) {   // the land data 2026-12-07 routes the ring round the stairwell of the outside cellar stair: the bed follows (same line as the generator's east_line)
      const arcA = (cx, cy, r, a0, a1) => S.push({ len: Math.abs(a1 - a0) * r, at: u => [cx + r * Math.cos(a0 + (a1 - a0) * u), cy + r * Math.sin(a0 + (a1 - a0) * u)] });
      const R = app.terrainHole.rect, rf = 1.2 - (d - 0.9), ds = d + 0.2, yc = R[1] - ds - rf, xc = HB.x1 + Math.sqrt((d + rf) ** 2 - (yc - HB.y0) ** 2);
      const th1 = Math.atan2(yc - HB.y0, xc - HB.x1), ph1 = Math.atan2(HB.y0 - yc, HB.x1 - xc), c2 = [HB.x1 + d + rf, R[3] + ds + rf];
      arcA(HB.x1, HB.y0, d, -hp, th1); arcA(xc, yc, rf, ph1, hp); line(xc, R[1] - ds, R[2], R[1] - ds);
      arcA(R[2], R[1], ds, -hp, 0); line(R[2] + ds, R[1], R[2] + ds, R[3]); arcA(R[2], R[3], ds, 0, hp);
      line(R[2], R[3] + ds, c2[0], R[3] + ds); arcA(c2[0], c2[1], rf, -hp, -Math.PI); line(HB.x1 + d, c2[1], HB.x1 + d, HB.y1);
    } else { arc(HB.x1, HB.y0, -hp); line(HB.x1 + d, HB.y0, HB.x1 + d, HB.y1); }
    arc(HB.x1, HB.y1, 0); line(HB.x1, HB.y1 + d, HB.x0, HB.y1 + d); arc(HB.x0, HB.y1, hp);
    line(HB.x0 - d, HB.y1, HB.x0 - d, HB.y0); arc(HB.x0, HB.y0, Math.PI); line(HB.x0, HB.y0 - d, xs, HB.y0 - d);
    const L = S.reduce((a, q) => a + q.len, 0);
    return { L, segs: S, at: t => { t = Math.min(Math.max(t, 0), L - 1e-9); for (const q of S) { if (t <= q.len) return q.at(t / q.len); t -= q.len; } return S[S.length - 1].at(1); } };
  };
  const stones = [], disc = (x, y, R) => stones.every(s => Math.hypot(s.x - x, s.y - y) >= s.R + R + 0.02);
  const mk = (x, y, r, ky = 1) => {   // an irregular polygon of 5-7 sides, circumradius <= r * 1.1 (ky squeezes it along y)
    const n = 5 + Math.floor(rr() * 3), rot = rr() * 6.28, v = []; let R = 0;
    for (let i = 0; i < n; i++) { const a = rot + (i + (rr() - 0.5) * 0.45) * 6.2832 / n, q = r * (0.86 + rr() * 0.24); v.push([Math.cos(a) * q, Math.sin(a) * q * ky]); R = Math.max(R, Math.hypot(v[i][0], v[i][1])); }
    return { x, y, R, v, up: 0.007 + rr() * 0.007, tone: Math.floor(rr() * 5), moss: rr() < 0.2 ? 0.25 + rr() * 0.35 : 0, shade: 0.93 + rr() * 0.12 };
  };
  for (const dRow of [0.9, 1.46]) {
    const { L, at } = loop(dRow), free = []; let a = null;
    for (let t = 0; t <= L; t += 0.02) { const [x, y] = at(t), b = blocked(x, y, 0.02); if (!b && a == null) a = t; if ((b || t + 0.02 > L) && a != null) { free.push([a, t]); a = null; } }
    for (const [t0, t1] of free) {
      const len = t1 - t0; if (len < 0.34) continue;
      let n = Math.max(1, Math.round(len / 0.5)); if (n > 1 && len / n < 0.46) n--; const step = len / n;
      for (let k = 0; k < n; k++) {
        const [x, y] = at(t0 + (k + 0.5) * step), r = Math.min(0.24, Math.max(0.19, (step - 0.05) / 2.2)) * (0.95 + rr() * 0.07), st = mk(x + (rr() - 0.5) * 0.02, y + (rr() - 0.5) * 0.02, r);
        if (blocked(st.x, st.y, st.R) || !disc(st.x, st.y, st.R)) continue;
        stones.push({ ...st, row: dRow });
      }
    }
  }
  // the branch of stepping stones from the deck's step to the pool's paving, on the level lawn between them: where a deck's south edge (below its step, and not behind another
  // deck) has the longest free run down to the paving; whole stones about a stride apart (0.58 m), a little zigzag, ending at the paving's edge
  if (surround && deck.length) {
    let best = null;
    for (const d of deck) {
      const yTop = d.y0 - 0.32, gap = yTop - surround.y1; if (gap < 0.9) continue;
      let xa = Math.max(d.x0, surround.x0) + 0.35, xb = Math.min(d.x1, surround.x1) - 0.35;
      for (const e of deck) if (e !== d && e.y0 < d.y0 && e.x1 + 0.3 > xa && e.x0 - 0.3 < xb) { if (e.x0 - 0.3 <= xa) xa = e.x1 + 0.3 + 0.35; else xb = e.x0 - 0.3 - 0.35; }   // a deck further south covers that part of the edge
      if (xb - xa < 0.2) continue;
      if (!best || gap > best.gap) best = { yTop, gap, xc: (xa + xb) / 2 };
    }
    if (best) {   // the first centre a joint below the step, the last a joint above the paving (a stone is at most 0.25 m round its centre), the others evenly between
      const yA = best.yTop - 0.03 - 0.25, yB = surround.y1 + 0.06 + 0.25, n = Math.max(2, Math.round((yA - yB) / 0.58) + 1);
      for (let k = 0; k < n; k++) { const st = mk(best.xc + (k % 2 ? 0.1 : -0.1), yA - k * (yA - yB) / (n - 1), 0.22); if (!blocked(st.x, st.y, st.R) && disc(st.x, st.y, st.R)) stones.push({ ...st, row: 0, branch: true }); }
    }
  }
  stones.forEach((s, i) => { s.id = 'stone:' + String(i + 1).padStart(3, '0'); });
  const GG = gardenGate();   // the data's stones replace the page's own (same polygons, tones and heights when the data was captured from it); a stone that is not in the data is not drawn
  if (GG && GG.stones) { stones.length = 0; for (const q of GG.stones) stones.push({ id: q.id, x: q.x, y: q.y, R: Math.max(...q.verts.map(v => Math.hypot(v[0], v[1]))), v: q.verts, up: q.up, tone: q.tone, moss: q.moss, shade: q.shade, row: q.row, branch: !!q.branch }); }
  return { stones, blocked, rects, circles, deck, surround, rows: [0.9, 1.46], bed: { d0: 0.62, d1: 1.74, loop } };
}
const STONE_TONES = ['#a39f94', '#b3aa97', '#9b978c', '#bdb4a0', '#8f8d84'], MOSS = '#74855a', GRAVEL = '#a89f8c';
const groundAt = (x, y) => (app.land && app.land.h ? app.land.h(x, y) : (app.ground ? app.ground.position.z : GZ));
// the geometry of the plan on the ground as it is now (the land layer's terrain when there is one); a stone is flat at the height of its centre
function pathGeometry(plan) {
  const P_ = [], C_ = [], tri = (a, b, c, col) => { P_.push(...a, ...b, ...c); for (let i = 0; i < 3; i++) C_.push(col.r, col.g, col.b); };
  const cB = new THREE.Color(MOSS), cG = new THREE.Color(GRAVEL), top = new THREE.Color();
  for (const s of plan.stones) {
    const gz = groundAt(s.x, s.y), zt = gz + s.up, zb = gz - 0.03;
    s.z = zt; top.set(STONE_TONES[s.tone]).multiplyScalar(s.shade); if (s.moss) top.lerp(cB, s.moss);
    const side = top.clone().multiplyScalar(0.62), n = s.v.length;
    for (let i = 0; i < n; i++) {
      const a = s.v[i], b = s.v[(i + 1) % n], A = [s.x + a[0], s.y + a[1]], B = [s.x + b[0], s.y + b[1]];
      tri([s.x, s.y, zt], [A[0], A[1], zt], [B[0], B[1], zt], top);
      tri([A[0], A[1], zt], [A[0], A[1], zb], [B[0], B[1], zb], side); tri([A[0], A[1], zt], [B[0], B[1], zb], [B[0], B[1], zt], side);
    }
  }
  // the gravel bed in the joints: quads along the band, skipped where something stands
  const mid = plan.bed.loop(1.18), inner = plan.bed.loop(plan.bed.d0), outer = plan.bed.loop(plan.bed.d1), step = 0.4;
  // by segment of the loop (a line or an arc, the same list for the three offsets): a segment is cut into steps of about 0.4 m of its own, so the part of the ring that the land data
  // 2026-12-07 reroutes round the stairwell changes the bed there and nowhere else (cut over the whole ring it moved every quad of it)
  for (let j = 0; j < mid.segs.length; j++) {
    const sm = mid.segs[j], si = inner.segs[j], so = outer.segs[j], nq = Math.max(1, Math.round(sm.len / step)), s0 = sm.at(0), key = s0[0] * 3.1 + s0[1] * 1.7;
    for (let k = 0; k < nq; k++) {
      const u0 = k / nq, u1 = (k + 1) / nq, i0 = si.at(u0), o0 = so.at(u0), i1 = si.at(u1), o1 = so.at(u1), cx = (i0[0] + o1[0]) / 2, cy = (i0[1] + o1[1]) / 2;
      if (plan.blocked(cx, cy, 0.05)) continue;
      const g = cG.clone().multiplyScalar(0.9 + 0.2 * ((Math.sin((key + u0 * sm.len) * 12.9) + 1) / 2)), Z = p => [p[0], p[1], groundAt(p[0], p[1]) + 0.004];
      tri(Z(i0), Z(o0), Z(o1), g); tri(Z(i0), Z(o1), Z(i1), g);
    }
  }
  const geo = new THREE.BufferGeometry(), n = P_.length / 3;
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(P_), 3)); geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(C_), 3));
  geo.setAttribute('aHost', new THREE.BufferAttribute(new Float32Array(n).fill(NOHOST), 1)); geo.setAttribute('aGlow', new THREE.BufferAttribute(new Float32Array(n), 1));
  geo.computeVertexNormals(); geo.computeBoundingSphere(); return geo;
}

// ================================================================ the weather rules for the living things
let phenoKey = '', phenoVal = null;
const doyOf = (m, d) => Math.round((Date.UTC(2001, m, d) - Date.UTC(2001, 0, 1)) / 864e5);
function phenology() {
  const date = app.sun && app.sun.get ? app.sun.get().date : null;
  if (!date) return { minT: 5, meanT: 10, month: 5, doy: 150, source: 'none' };
  const W = app.weather, on = !!(W && W.active && W.active());
  const key = date + '|' + (on ? W.source() + JSON.stringify(W.scenario()) : 'typ');
  if (key === phenoKey) return phenoVal;
  const [y, mo, d] = date.split('-').map(Number), month = mo - 1, doy = doyOf(month, d);
  let minT = null, meanT = null, src = 'typical';
  if (on) { const ser = W.day(date, { stepMinutes: 180 }); const T = ser.map(x => x.T).filter(v => v != null && isFinite(v)); if (T.length) { minT = Math.min(...T); meanT = T.reduce((a, b) => a + b, 0) / T.length; src = 'weather'; } }
  if (minT == null) { minT = RULES.typicalMinC[month]; meanT = minT + 5; }
  phenoKey = key; phenoVal = { minT, meanT, month, doy, date, source: src };
  return phenoVal;
}
function resolvePlants() {
  const o = state.plant, ph = phenology(), frost = ph.minT < RULES.frostBelowC, dormant = !frost && RULES.dormantMonths.includes(ph.month);
  if (o && typeof o === 'object') return { flowers: o.flowers !== false, leaves: o.leaves || 'green', autumn: o.autumn ?? (o.leaves === 'autumn' ? 1 : 0), source: 'manual', minT: ph.minT, frost };
  const a = smooth(doyOf(...RULES.autumnFrom), doyOf(...RULES.autumnTo), ph.doy), late = ph.doy >= doyOf(10, 28), young = ph.doy < doyOf(3, 15);
  const leaves = (frost || dormant || late || young) ? 'bare' : (a > 0.02 ? 'autumn' : 'green');
  return { flowers: !frost && !dormant, leaves, autumn: leaves === 'autumn' ? a : 0, source: 'auto', minT: ph.minT, meanT: ph.meanT, frost, dormant };
}
function applyPlants(quiet) {
  if (!built) return;
  const p = resolvePlants(), key = JSON.stringify(p);
  SH.uFlower.value = p.flowers ? 1 : 0; SH.uDry.value = p.flowers ? 0 : 1; SH.uAutumn.value = p.leaves === 'autumn' ? p.autumn : 0; SH.uBare.value = p.leaves === 'bare' ? 1 : 0; SH.uCover.value = state.vine;
  if (key !== plants) { plants = key; app.requestRender(); if (!quiet) app.emit('facade', { what: 'plants', plants: p }); }
}

// ================================================================ the parasol, the shutters, the lamps: small behaviours
function parasolWanted() {
  const sunE = app.lastSun ? app.lastSun.elevation : 30, W = app.weather, wx = W && W.active && W.active() ? W.now() : null;
  if (sunE < RULES.parasolMinSun) return false;
  if (!wx) return true;
  return wx.wind <= RULES.parasolMaxWind && !(wx.precip > 0.1) && wx.T >= RULES.parasolMinTemp && wx.cloud <= RULES.parasolMaxCloud;
}
let parasolTarget = 1, parasolOff = null;
function setParasol(open, instant) {
  parasolTarget = open ? 1 : 0;
  if (instant) { parasolOpen = parasolTarget; poseParasol(); return; }
  if (parasolOff || parasolOpen === parasolTarget) return;
  let last = performance.now();
  parasolOff = app.addTicker((dt, now) => {
    const step = (now - last) / 1000 / 0.8; last = now; parasolOpen += Math.sign(parasolTarget - parasolOpen) * Math.min(Math.abs(parasolTarget - parasolOpen), step);
    poseParasol(); app.shadowDirty && app.shadowDirty();
    if (parasolOpen === parasolTarget) { parasolOff = null; app.emit('facade', { what: 'parasol', open: !!parasolTarget }); return false; }
  });
}
function poseParasol() { if (!clothMesh) return; const k = parasolOpen; clothMesh.scale.set(0.12 + 0.88 * k, 0.12 + 0.88 * k, 2.4 - 1.4 * k); clothMesh.updateMatrixWorld(); app.requestRender(); }
function updateParasol() { if (built && built.info.parasol) setParasol(parasolWanted(), false); }

const shutterAnim = new Set();
let shutterOff = null;
function setShutters(id, closed) {
  const list = id === 'all' || id == null ? built.shutters : built.shutters.filter(s => s.id === id || s.window === id);
  if (!list.length) throw new Error('No shutters "' + id + '". Pairs: ' + built.shutters.map(s => s.window).join(', ') + '.');
  for (const s of list) { s.closed = !!closed; shutterAnim.add(s); placeProxies(s); }
  if (!shutterOff) {
    let last = performance.now();
    shutterOff = app.addTicker((dt, now) => {
      const step = (now - last) / 1000 / 0.9; last = now;
      for (const s of [...shutterAnim]) { const tgt = s.closed ? 0 : 1; s.u += Math.sign(tgt - s.u) * Math.min(Math.abs(tgt - s.u), step); SH.uShut.value[s.idx] = s.u; if (s.u === tgt) shutterAnim.delete(s); }
      app.shadowDirty && app.shadowDirty(); app.requestRender();
      if (!shutterAnim.size) { shutterOff = null; app.emit('facade', { what: 'shutters', shutters: built.shutters.map(x => ({ id: x.id, closed: x.closed })) }); return false; }
    });
  }
  return built.shutters.map(s => ({ id: s.id, window: s.window, closed: s.closed }));
}
function placeProxies(s) {
  const fr = built.FR[s.face], ax = fr.F.axis === 'x';
  s.leaves.forEach((l, i) => {
    const [lo, hi] = s.closed ? l.closed : l.open, d0 = 0, d1 = 0.13, [cx, cy, cz] = fr.world((lo + hi) / 2, (d0 + d1) / 2, (s.zs0 + s.zs1) / 2), la = hi - lo;
    const m = s.proxies[i]; m.position.set(cx, cy, cz); m.scale.set(ax ? la : d1 - d0, ax ? d1 - d0 : la, s.zs1 - s.zs0); m.updateMatrixWorld();
  });
}

// ================================================================ modes: what hides all of it
let mode = { xray: false, thermal: false, selected: false, result: false };
function hiddenByMode() {
  const cm = app.getColourMode ? app.getColourMode() : 'realistic';
  const xray = !!(app.svc && (app.svc.isXray() || app.svc.isolated));
  return cm === 'class' || xray || mode.thermal;   // not on a selection or a query result: the outline says what is selected, the façade stays (mode.selected / mode.result are kept for get())
}
function syncHosts() {
  if (!built) return;
  const hs = built.D.hosts;
  for (let i = 0; i < NHOST; i++) { const o = i < hs.length ? app.meshByGuid.get(hs[i]) : null; SH.uHide.value[i] = o && o.visible === false ? 1 : 0; }
  app.requestRender(); app.shadowDirty && app.shadowDirty();
}
function pickLevel() {
  const d = state.detail === 'auto' ? app.getQuality() : state.detail;
  return d === 'low' ? 0 : d === 'medium' ? 1 : 2;
}
function apply() {
  if (!built) return;
  level = pickLevel();
  const show = state.visible && !hiddenByMode();
  group.visible = show;
  for (const k of MATS) { const m = meshes[k]; if (!m) continue; const n = m.ends[level]; m.mesh.geometry.setDrawRange(0, n); m.mesh.visible = n > 0; }
  if (clothMesh) clothMesh.visible = level >= 2;
  if (pathMesh) pathMesh.visible = level >= 1;
  for (const p of built.pick) p.mesh.visible = true;   // the shutters (the only pickable parts) are drawn at every level
  syncObstacles();
  app.requestRender(); app.shadowDirty && app.shadowDirty();
}
function syncObstacles() {
  if (app.walkSurfaces) {   // the deck and its step are surfaces the walker stands on (step-walk.js), while they are drawn
    const d = built && built.info && built.info.deck, on = !!d && state.visible && level >= 1, s = (q, id) => ({ id, box: [q.x0, q.y0, q.x1, q.y1 > -0.1 ? 0.01 : q.y1], z: q.z });   // the deck ends 3 cm short of the wall: the walker's surface goes on to the house floor
    app.walkSurfaces.set('facade', on ? [...d.rects.map((q, i) => s(q, 'deck-' + i)), ...(d.steps || []).map((q, i) => s(q, 'deck-step-' + i))] : []);
  }
  const arr = app.walkObstacles; if (!Array.isArray(arr)) return;
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].facade) arr.splice(i, 1);
  if (state.visible && level >= 2) for (const o of obst) arr.push({ ...o, facade: true });
}
function counts() {
  let drawCalls = 0, triangles = 0;
  if (group && group.visible) { for (const k of MATS) { const m = meshes[k]; if (m && m.mesh.visible) { drawCalls++; triangles += m.mesh.geometry.drawRange.count / 3; } } if (pathMesh && pathMesh.visible) { drawCalls++; triangles += pathMesh.geometry.attributes.position.count / 3; } if (clothMesh && clothMesh.visible) { drawCalls++; triangles += clothMesh.geometry.attributes.position.count / 3; } }
  return { drawCalls, triangles: Math.round(triangles) };
}

// ================================================================ start
export function initFacade() {
  if (app.facade) return app.facade;
  if (!app.graph || !app.houseBox) return null;
  built = build();
  group = new THREE.Group(); group.name = 'facade'; group.userData.facade = true;
  const { mats, depth } = makeMaterials(plateTexture(HOUSE_NUMBER));
  for (const k of MATS) {
    const part = built.out[k]; if (!part || k === 'cloth') continue;
    const m = new THREE.Mesh(part.geometry, mats[k]); m.name = 'facade:' + k; m.castShadow = k !== 'plant'; m.receiveShadow = true; m.frustumCulled = false; m.raycast = () => {}; if (depth[k]) m.customDepthMaterial = depth[k];
    meshes[k] = { mesh: m, ends: part.ends }; group.add(m);
  }
  if (built.out.cloth && built.info.parasol) {   // the parasol canopy: built around its apex (see buildTerrace) and moved there
    const ap = built.info.parasol.apex, g = built.out.cloth.geometry;
    clothMesh = new THREE.Mesh(g, mats.cloth); clothMesh.name = 'facade:cloth'; clothMesh.castShadow = true; clothMesh.receiveShadow = true; clothMesh.frustumCulled = false; clothMesh.raycast = () => {}; clothMesh.customDepthMaterial = depth.cloth; clothMesh.position.set(...ap);
    group.add(clothMesh);
  }
  for (const p of built.pick) { group.add(p.mesh); placeProxies(p.s); app.registerPickable(p.mesh, p.s.id, { label: t('Shutters: {window}', { window: p.s.window }), kind: 'facade', hint: () => (p.s.closed ? t('Open the shutters') : t('Close the shutters')) }); }
  pathMesh = new THREE.Mesh(pathGeometry(built.path), makePathMaterial()); pathMesh.name = 'facade:path'; pathMesh.userData.groundCover = true; pathMesh.receiveShadow = true; pathMesh.frustumCulled = false; pathMesh.raycast = () => {}; group.add(pathMesh);
  app.house.add(group); group.updateMatrixWorld(true);
  SH.uShut.value.fill(1);   // every pair open
  // events
  const upd = () => { apply(); };
  app.on('visibility', syncHosts); app.on('layer', syncHosts);
  app.on('colourmode', upd); app.on('xray', upd); app.on('isolate', upd); app.on('quality', upd);
  app.on('thermalview', e => { mode.thermal = !!(e && (e.temps || e.sun)); upd(); });
  app.on('select', e => { const s = !!(e && (e.kind === 'element' || e.kind === 'room')); if (s !== mode.selected) { mode.selected = s; upd(); } if (e && e.kind === 'pickable' && typeof e.id === 'string' && e.id.startsWith('facade:shutters:')) { const sh = built.shutters.find(x => x.id === e.id); if (sh && !e._facadeDone) { e._facadeDone = true; setShutters(sh.id, !sh.closed); } } });
  app.on('result', () => { mode.result = true; upd(); }); app.on('resultclear', () => { mode.result = false; upd(); });
  app.on('mode', syncObstacles); app.on('walk', syncObstacles);
  for (const ev of ['time', 'weather', 'site', 'ready']) app.on(ev, () => { applyPlants(); updateParasol(); });
  app.on('sunlight', e => { SH.uGlowK.value = smooth(2, -6, e.elevation); if (built.info.parasol) updateParasol(); app.requestRender(); });
  app.on('scenery', () => app.requestRender());
  const wet = () => { const W = app.weather, g = W && W.active && W.active() && W.ground ? W.ground() : null; const v = g && !(g.snowCm > 0.5) ? g.wet : 0; if (Math.abs(v - SH.uWet.value) > 0.01) { SH.uWet.value = v; app.requestRender(); } };
  for (const ev of ['time', 'weather', 'ready']) app.on(ev, wet);
  const reseat = () => { if (!pathMesh) return; const g = pathMesh.geometry; pathMesh.geometry = pathGeometry(built.path); g.dispose(); app.requestRender(); app.emit('facade', { what: 'path', reseated: true }); };
  app.on('land', reseat);   // re-seat the path on the terrain
  // the sway clock: moves only while the scenery animates; the amplitude follows the page's wind (and the weather's) and is 0 while it stands still
  let T = 0, lastT = 0;
  app.addBeforeRender(now => {
    const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
    const sc = app.scenery && app.scenery.get && app.isAnimating && app.isAnimating() ? app.scenery.get() : null, anim = !!(sc && sc.animating && sc.on);
    if (anim) { T += dt; const W = app.weather, wm = W && W.active && W.active() && W.fx && W.fx().wind ? cl(0.25 + W.now().wind / 5, 0.25, 3) : 1; SH.uAmp.value = 0.045 * sc.wind * wm; } else SH.uAmp.value = 0;
    SH.uTime.value = T;
    if (pickLevel() !== level) apply();   // the quality level changed without an event (setQuality(.., true))
  });
  // the inspector row of a shutter pair
  if (app.registerInfo) app.registerInfo(thing => {
    if (thing.kind !== 'pickable' || typeof thing.id !== 'string' || !thing.id.startsWith('facade:shutters:')) return null;
    const s = built.shutters.find(x => x.id === thing.id); if (!s) return null;
    const box = document.createElement('div'), row = (k, v) => { const d = document.createElement('div'); d.className = 'kv'; const b = document.createElement('b'); b.textContent = k + ' '; d.append(b, document.createTextNode(v)); box.appendChild(d); };
    row(t('Shutters:'), s.closed ? t('shutters closed') : t('shutters open')); row(t('Window:'), s.window); row(t('Decoration:'), t('not a building element: it is not in the graph'));
    const btn = document.createElement('button'); btn.className = 'btn sm'; btn.type = 'button'; btn.textContent = s.closed ? t('Open the shutters') : t('Close the shutters'); btn.onclick = () => { setShutters(s.id, !s.closed); btn.textContent = !s.closed ? t('Open the shutters') : t('Close the shutters'); }; box.appendChild(btn);
    return box;
  });
  const api = {
    set(o = {}) { if (o.visible != null) state.visible = !!o.visible; if (o.detail != null) { if (!['auto', 'low', 'medium', 'high'].includes(o.detail)) throw new Error('detail: auto, low, medium or high'); state.detail = o.detail; } apply(); app.emit('facade', { what: 'set', ...api.get() }); return api.get(); },
    get: () => ({ visible: state.visible, shown: !!(group && group.visible), detail: state.detail, level: ['low', 'medium', 'high'][level], hiddenByMode: hiddenByMode(), vine: state.vine, plants: resolvePlants(), parasolOpen: parasolOpen > 0.5 }),
    info: () => { const c = counts(), its = built.items; return { ...c, level: ['low', 'medium', 'high'][level], items: its, kinds: [...new Set(its.map(i => i.kind))], layout: built.info }; },
    boxes: () => built.boxes.slice(), gutters: () => ({ runs: built.gutterRes.runs, pipes: built.gutterRes.pipes, drawnByFacade: !rainFromData() }),   // drawnByFacade false: the data's rain nodes draw them
    setPlantState(s) { state.plant = s == null || s === 'auto' ? null : s; applyPlants(); return resolvePlants(); }, plantState: () => resolvePlants(),
    setVine(v) { state.vine = cl(+v, 0, 1); applyPlants(); app.emit('facade', { what: 'vine', vine: state.vine }); return state.vine; },
    shutters: () => built.shutters.map(s => ({ id: s.id, window: s.window, face: s.face, closed: s.closed, u: s.u, leaves: s.leaves.length, sides: s.leaves.map(l => l.side) })), setShutters,
    sundial: () => built.info.sundial, parasol: () => ({ open: parasolOpen > 0.5, t: parasolOpen, wanted: parasolWanted() }), hosts: () => built.D.hosts.slice(), layout: () => built.info,
    hiddenHosts: () => built.D.hosts.filter((g, i) => SH.uHide.value[i] > 0.5), uniforms: () => ({ flower: SH.uFlower.value, dry: SH.uDry.value, autumn: SH.uAutumn.value, bare: SH.uBare.value, cover: SH.uCover.value, amp: SH.uAmp.value, time: SH.uTime.value, glow: SH.uGlowK.value, wet: SH.uWet.value }),
    path: () => ({ stones: built.path.stones.map(q => ({ id: q.id, x: q.x, y: q.y, R: q.R, z: q.z, verts: q.v.map(v => [q.x + v[0], q.y + v[1]]), rel: q.v, up: q.up, tone: q.tone, mossK: q.moss, shade: q.shade, row: q.row, branch: !!q.branch, moss: q.moss > 0 })), count: built.path.stones.length, deck: built.path.deck, surround: built.path.surround, rows: built.path.rows, groundZ: groundAt(6, 5), triangles: pathMesh ? pathMesh.geometry.attributes.position.count / 3 : 0 }),
    reseat,
    // every item of the garden and the outside of the house that this module draws: id, kind, the element of the house it is attached to (host), its place on the wall, the bounding box of what was drawn
    // (model frame, metres: x0 y0 z0 x1 y1 z1) and what it was built from. The land data's `garden` section lists the same ids; an id that is not in it is not drawn (land.js garden()).
    items: () => {
      const bx = id => { const b = built.kboxes[id]; return b && !b.isEmpty() ? [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z].map(v => +v.toFixed(3)) : null; };
      const I = built.info, fit = Object.fromEntries((I.shutterFit || []).map(f => [f.window, f]));
      const par = i => (i.kind === 'shutter' ? (fit[i.of] ? { leaves: fit[i.of].leaves, leafM: fit[i.of].leafM, halfM: fit[i.of].halfM, sides: i.sides || [i.side] } : null)
        : i.kind === 'flowerbox' ? { lengthM: +(i.at.a1 - i.at.a0).toFixed(3) } : i.kind === 'number' ? { text: i.text, invented: true } : i.kind === 'sundial' && I.sundial ? { declinationDeg: I.sundial.declinationDeg, styleLengthM: +I.sundial.styleLength.toFixed(3) }
        : i.kind === 'deck' && I.deck ? { rects: I.deck.rects, steps: I.deck.steps } : i.kind === 'parasol' && I.parasol ? { radiusM: I.parasol.radius } : i.kind === 'trellis' && I.trellis ? { areaM2: I.trellis.area } : null);
      const own = [...built.items.filter(i => !i.services), ...built.more].map(i => ({ id: i.id, kind: i.kind, face: i.wall || null, of: i.of || null, n: i.n ?? null, near: i.near || null, host: i.hostGuid ?? null, at: i.at, box: bx(i.id), params: par(i) }));
      const st = built.path.stones.map(q => { const xs = q.v.map(v => q.x + v[0]), ys = q.v.map(v => q.y + v[1]), g = groundAt(q.x, q.y); return { id: q.id, kind: 'stone', face: null, of: null, n: null, host: null, at: { x: q.x, y: q.y }, box: [Math.min(...xs), Math.min(...ys), g - 0.03, Math.max(...xs), Math.max(...ys), g + q.up].map(v => +v.toFixed(3)), params: { row: q.row, branch: !!q.branch } }; });
      return [...own, ...st];
    },
    obstacles: () => obst.map(o => ({ ...o })), meshes: () => Object.fromEntries(Object.entries(meshes).map(([k, m]) => [k, { vertices: m.mesh.geometry.drawRange.count, visible: m.mesh.visible }])), group: () => group,
  };
  app.facade = api;
  // reset('states'): the shutters are open as on a fresh load (the data has no state for them: they are the page's own)
  if (app.registerReset) app.registerReset('states', () => { const was = built.shutters.filter(s => s.closed).length; if (was) setShutters('all', false); return was ? 'shutters' : false; }, 'shutters', () => built.shutters.map(s => s.closed));
  apply(); syncHosts(); applyPlants(true); setParasol(parasolWanted(), true);
  return api;
}
