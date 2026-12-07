// The building-services layer: a designed example (not part of the IFC) drawn over the
// house. This module builds the parts, keeps the states and what is live, traces supply,
// runs scenarios, x-ray and isolate. The panels are in systems-ui.js, the simulation in
// thermal.js; both and the WebMCP tools use only app.svc, which this module fills.
import * as THREE from 'three';
import { app } from './app.js';
import { t as tr, L, dl, lang, searchVariants } from './i18n.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { buildNode, tubeGeometry, dashedTubeGeometry, runRadius, loopPath, mat, CONDUIT_TINT, BODY, CEILING, FURNITURE, pvModuleGroup, catenaryPoints, dashGeometry, GZ } from './fixtures.js';
import { BatchSet, asProxy, FLOW } from './batch.js';
import { markMaterial } from './marks.js';
import { structureNodeGroup, initStructure } from './structure.js';
import { EXACT, WORLD, LIT, GLOW } from './fixtures-things.js';
import { initThings, dynExtra } from './things-live.js';
import { initStation } from './station.js';
import { POOL_TYPES } from './fixtures-pool.js';
import { gasClipsGeometry } from './fixtures-gas.js';
import { initGas } from './gas-live.js';
import { initRain } from './rain-live.js';
import { initPool, poolCompound } from './pool.js';
import { kitCentre, kitWireName } from './fixtures-kit.js';
import { initKit } from './kit.js';

// types whose off/closed state cuts everything downstream of them
const GATING = new Set(['grid-connection', 'rcd', 'breaker', 'valve', 'heat-pump-outdoor', 'heat-pump-indoor', 'water-heater', 'floor-loop', 'hrv-unit', 'router', 'net-switch', 'access-point']);
const INDOOR_LIGHTS = new Set(['light-ceiling', 'light-spot', 'light-wall']);
const LEDS = new Set(['smoke-detector', 'access-point', 'router', 'net-switch', 'fibre-entry', 'hrv-unit', 'dishwasher', 'washing-machine', 'ac-indoor', 'hybrid-inverter', 'utility-meter']);
export const COL = { select: 0xffd54a, trace: 0x33d6ff, scen: 0xff5a5a, scenOff: 0xffa13d, result: 0x33d6ff };
const CONDUIT_SCALE = 1.5;   // 2026-12-05: the tube of a data or television conduit is drawn half as thick again as the conduit, so it reads at the distance of an orbit view (like the cables, which are drawn thicker than they are)
const NO_WORD = { electrical: 'no power', lighting: 'no power', safety: 'no power', network: 'no connection', 'water-cold': 'no water', reservoir: 'no water', 'water-hot': 'no hot water', drainage: 'no drainage', heating: 'no heat', ventilation: 'no air', cooling: 'no cooling' };
// the sources of the street connections have no state in the data (`states`); the page gives them on/off so that a power cut at the street or a cut phone line can be played, and `off` blocks what they feed
const safeStates = type => (/^street-/.test(type) ? ['on', 'off'] : type === 'plant-house' ? ['closed', 'open'] : null);   // plant-house: the data gives it no state; the page gives its door one   // the data's `states` has every type since 2026-11-30; this is only for older files
const EXTRA_BLOCK = { 'street-supply': ['off'], 'street-telecom': ['off'] };
const POOL_SET = new Set(POOL_TYPES);
const TYPE_WORD = { breaker: 'breaker', rcd: 'RCD', valve: 'valve', 'grid-connection': 'grid connection', router: 'router', 'net-switch': 'network switch', 'heat-pump-outdoor': 'heat pump', 'heat-pump-indoor': 'heat pump', 'hrv-unit': 'ventilation unit', 'water-heater': 'water heater', 'floor-loop': 'floor loop', 'access-point': 'access point' };

let svc = null;

// the outer diameter of a conduit from its size (M20: 20 mm ...), null for a run that is not in a conduit (2026-12-03 data: props.conduit, props.conduitSize)
const CONDUIT_OD = { M16: 0.016, M20: 0.02, M25: 0.025, M32: 0.032, M40: 0.04, M50: 0.05 };
function conduitOd(run) { const p = run.props; if (!p || !p.conduit) return null; const s = p.conduitSize; return CONDUIT_OD[s] || (s && /^M(\d+)$/.test(s) ? +s.slice(1) / 1000 : null) || Math.max(0.02, run.d || 0); }
// a polyline cut by a box: the pieces inside and the pieces outside, as lists of points (the stretch of a conduit outside the walls is the UV-resistant one)
function splitByBox(pts, box) {
  const inside = [], outside = []; let cur = null, kind = null;
  const push = (k, a, b) => { if (a.distanceTo(b) < 1e-4) return; if (cur && kind === k && cur[cur.length - 1].distanceTo(a) < 1e-6) cur.push(b); else { cur = [a, b]; kind = k; (k ? inside : outside).push(cur); } };
  for (let i = 0; i + 1 < pts.length; i++) {
    const p = pts[i], q = pts[i + 1], d = q.clone().sub(p); let t0 = 0, t1 = 1, hit = !!box;
    if (box) for (const ax of ['x', 'y', 'z']) {
      const lo = box.min[ax], hi = box.max[ax], pa = p[ax], da = d[ax];
      if (Math.abs(da) < 1e-12) { if (pa < lo || pa > hi) { hit = false; break; } continue; }
      let u = (lo - pa) / da, v = (hi - pa) / da; if (u > v) [u, v] = [v, u]; t0 = Math.max(t0, u); t1 = Math.min(t1, v); if (t0 > t1) { hit = false; break; }
    }
    const at = tt => p.clone().addScaledVector(d, tt);
    if (!hit) push(!box, p, q); else { if (t0 > 1e-6) push(false, p, at(t0)); push(true, at(t0), at(t1)); if (t1 < 1 - 1e-6) push(false, at(t1), q); }
  }
  return { inside, outside };
}

export function initSystems(data) {
  // 2026-12-04 data: every node has a `box` and a `size`; the 269 nodes that had no size now carry a TYPICAL one (`sizeSource: 'typical'`, `sizeNote`). The page keeps placing and drawing those as it did without a size (a plate
  // goes on its wall, a device has the dimensions of its drawing in fixtures.js), so the typical size is kept apart as `typicalSize` and `size` stays what the design gave; the boxes of the kit are drawn from `box` (fixtures-kit.js).
  for (const n of data.nodes) if (n.sizeSource === 'typical' && n.size) { n.typicalSize = n.size; delete n.size; }
  // 2026-11-30 data only: the pool's heat pump rests `off` there (a load); the control holds the set point while the pump runs, so the page switched it on in memory. Since 2026-12-01 the data's rest state IS `on` (pool.restState): no patch.
  if (!(data.pool && data.pool.restState)) for (const n of data.nodes) if (n.type === 'pool-heatpump' && n.state === 'off') n.state = 'on';
  const sysList = data.systems, sysById = new Map(sysList.map(s => [s.id, s]));
  const nodeById = new Map(data.nodes.map(n => [n.id, n])), runById = new Map(data.runs.map(r => [r.id, r])), groupById = new Map(data.groups.map(g => [g.id, g]));
  const parents = new Map(), children = new Map();
  for (const [a, b] of data.feeds) { (children.get(a) || children.set(a, []).get(a)).push(b); (parents.get(b) || parents.set(b, []).get(b)).push(a); }
  const controls = new Map(), controlledBy = new Map();
  for (const [a, b] of data.controls) { (controls.get(a) || controls.set(a, []).get(a)).push(b); (controlledBy.get(b) || controlledBy.set(b, []).get(b)).push(a); }
  const groupsOf = new Map();
  for (const g of data.groups) for (const m of g.members) (groupsOf.get(m) || groupsOf.set(m, []).get(m)).push(g);
  // rule `supply-any-of` (2026-12-01): the feeders of a node are alternatives (the changeover regulator is fed by either cylinder); none of the other nodes combine like this
  const anyOf = new Map((data.rules || []).filter(r => r.kind === 'supply-any-of' && r.node && Array.isArray(r.alternatives)).map(r => [r.node, new Set(r.alternatives)]));
  // 2026-12-03, `rule-supply.normallyClosed` (and props.normallyClosed): a branch that rests CLOSED on purpose, the pool's waste port with its tee, gully and their runs, is STANDBY at rest, not dead: nothing flows
  // (it is not live), but it is not a failure either and nothing is marked. It becomes live in backwash, rinse and waste; a failure is only reported when one of those is requested and the port is closed.
  // A thing that is fed by such a branch AND by something else (the house sewer connection also takes the stack) does not wait for the standby branch.
  const ncRule = ((data.rules || []).find(r => r.id === 'rule-supply') || {}).normallyClosed || {};
  const normallyClosed = new Set([...(ncRule.nodes || []), ...(ncRule.runs || []), ...data.nodes.filter(n => n.props && n.props.normallyClosed).map(n => n.id), ...data.runs.filter(r => r.props && r.props.normallyClosed).map(r => r.id)]);
  const wasteRequested = () => { try { const s = app.pool && app.pool.raw && app.pool.raw(); return !!s && (s.valve === 'backwash' || s.valve === 'rinse' || s.valve === 'waste'); } catch { return false; } };
  const roomLabel = new Map(data.rooms.map(r => [r.guid, r.label]));
  const things = new Map(), nodes = [], runs = [];
  const sysGroup = new Map();
  const report = { shifted: [] };
  const bootLights = app.getInteriorLights();

  // ---------- geometry: where each thing really sits ----------
  app.house.updateMatrixWorld(true);
  const targets = []; app.nodeByGuid.forEach((n, g) => { if (n.k === 'Space' || n.c === 'IfcOpeningElement') return; const o = app.meshByGuid.get(g); if (o) targets.push(o); });
  const ray = new THREE.Raycaster();
  const cast = (o, d, far) => {
    ray.set(o, d); ray.far = far; const h = ray.intersectObjects(targets, true)[0]; if (!h || !h.face) return null;
    return { t: h.distance, point: h.point.clone(), n: h.face.normal.clone().transformDirection(h.object.matrixWorld) };
  };
  const Z = new THREE.Vector3(0, 0, 1);
  // fixtures whose coordinates sit on an installation wall are exact: they are not pulled onto the wall behind it
  const prewalls = data.nodes.filter(n => n.type === 'pre-wall');
  const mountedOn = n => n.type === 'pre-wall' || prewalls.some(w => {
    const hx = (w.dir ? Math.abs(w.dir[0]) : 1) * w.size[1] / 2 + (w.dir ? Math.abs(w.dir[1]) : 0) * w.size[0] / 2, hy = (w.dir ? Math.abs(w.dir[0]) : 1) * w.size[0] / 2 + (w.dir ? Math.abs(w.dir[1]) : 0) * w.size[1] / 2;
    return Math.abs(n.p[0] - w.p[0]) <= hx + 0.45 && Math.abs(n.p[1] - w.p[1]) <= hy + 0.45 && n.p[2] <= w.p[2] + w.size[2] / 2 + 0.3;
  });
  // the pull box of a conduit has no direction in the data: its cover faces the room it is reached from (props.accessFrom), across the wall it sits in (props.wall: the thin axis of that wall);
  // one in no wall and in no room (the weather station's outside box) faces away from the house
  const roomCentre = guid => { const r = data.rooms.find(q => q.guid === guid), pg = r && r.polygon; return pg && pg.length ? new THREE.Vector3(pg.reduce((s, q) => s + q[0], 0) / pg.length, pg.reduce((s, q) => s + q[1], 0) / pg.length, 0) : null; };
  function pullBoxDir(node) {
    const P = node.props || {}, w = P.wall && app.meshByGuid.get(P.wall), hc = app.HOUSE_CENTER; let ax, sign;
    if (w) { const b = new THREE.Box3().setFromObject(w), s = b.getSize(new THREE.Vector3()), c = P.accessFrom && roomCentre(P.accessFrom); ax = s.x < s.y ? 'x' : 'y'; sign = Math.sign(((c || hc)[ax]) - (b.min[ax] + b.max[ax]) / 2) || 1; }
    else { const dx = node.p[0] - hc.x, dy = node.p[1] - hc.y; ax = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'; sign = Math.sign(ax === 'x' ? dx : dy) || 1; }
    const d = new THREE.Vector3(); d[ax] = sign; return d;
  }
  function place(node) {
    const p = new THREE.Vector3(...node.p), type = node.type;
    const sz = node.size; let dir = node.dir ? new THREE.Vector3(node.dir[0], node.dir[1], 0).normalize() : null;
    if (!dir && type === 'conduit-pull-box') dir = pullBoxDir(node);
    const q = new THREE.Quaternion(), res = { pos: p.clone(), quat: q, how: 'free' };
    if (node.system === 'kit') return { pos: new THREE.Vector3(...kitCentre(node)), quat: q, how: 'kit' };   // the homemade CO2 kit (2026-12-04) is drawn from each node's own box (fixtures-kit.js), exactly where the data puts it
    const yaw =d => new THREE.Quaternion().setFromAxisAngle(Z, Math.atan2(d.y, d.x));
    if (node.storey === -1) { if (dir) q.copy(yaw(dir)); if (CEILING.has(type) && sz) res.pos.z = p.z + sz[2] / 2; res.how = 'cellar'; return res; }   // the designed cellar (2026-12-05) is not in the house model: no wall or ceiling to cast on, the thing is drawn where the data puts it (a ceiling fixture hangs from the top of its box)
    if (EXACT.has(type) || POOL_SET.has(type)) { if (dir && !WORLD.has(type)) q.copy(yaw(dir)); return res; }   // the pool's things too: drawn where the data puts them (fixtures-pool.js)   // the things of 2026-11-30 stand exactly where the data puts them (their own drawings know their wall)
    if (CEILING.has(type) && !dir) {
      const h = cast(p.clone().add(new THREE.Vector3(0, 0, -0.3)), Z, 0.75);
      if (h && h.n.z < -0.3) { res.pos.copy(h.point); q.setFromUnitVectors(Z, h.n.clone().negate()); res.how = 'ceiling'; }
      return res;
    }
    if (type === 'floor-loop' || (type === 'drain' && p.z < 0.12) || type === 'vent-stack' || type === 'sewer-connection') { if (dir) q.copy(yaw(dir)); return res; }
    if (!dir) {   // a module in the board, a meter: the nearest wall tells which way it faces
      let best = null;
      for (const d of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const h = cast(p, new THREE.Vector3(d[0], d[1], 0), 0.6); if (h && Math.abs(h.n.z) < 0.3 && (!best || h.t < best.t)) best = h; }
      if (best) { dir = new THREE.Vector3(best.n.x, best.n.y, 0).normalize(); res.pos.copy(best.point); res.pos.z = p.z; res.how = 'wall'; q.copy(yaw(dir)); }
      return res;
    }
    q.copy(yaw(dir));
    if (mountedOn(node)) return res;
    if (BODY.has(type) || sz) {        // a body around its point: put its back on the wall if it stands off by a few cm
      const d = (sz || [0, 0.1])[1], h = cast(p, dir.clone().negate(), 1.2);
      if (h && h.n.dot(dir) > 0.5) {
        const gap = h.t - d / 2;
        const standoff = type === 'heat-pump-outdoor' || type === 'ac-outdoor';   // outdoor units stand off their wall on brackets
        if (!standoff && Math.abs(gap) > 0.003 && gap > -0.15 && gap < 0.3) { res.pos.addScaledVector(dir, -gap); res.how = 'body'; if (Math.abs(gap) > 0.05) report.shifted.push({ id: node.id, type, gapM: +gap.toFixed(3) }); }
      }
      return res;
    }
    const h = cast(p.clone().addScaledVector(dir, 0.4), dir.clone().negate(), 0.9);   // a plate: back on the wall face
    if (h && h.n.dot(dir) > 0.5) { res.pos.copy(h.point).addScaledVector(dir, 0.001); res.pos.z = p.z; res.how = 'wall'; /* 1 mm off the wall face: no shared plane */ const off = res.pos.distanceTo(p); if (off > 0.05) report.shifted.push({ id: node.id, type, offM: +off.toFixed(3) }); }
    return res;
  }

  // ---------- build ----------
  const markerMat = (() => {
    const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
    g.fillStyle = 'rgba(20,24,34,.85)'; g.beginPath(); g.arc(32, 32, 28, 0, 7); g.fill(); g.strokeStyle = '#ff6b5b'; g.lineWidth = 6; g.stroke();
    g.beginPath(); g.moveTo(21, 21); g.lineTo(43, 43); g.moveTo(43, 21); g.lineTo(21, 43); g.stroke();
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return markMaterial(new THREE.SpriteMaterial({ map: t, transparent: true, depthTest: false, depthWrite: false, fog: false }));
  })();
  // the same disc in amber with two bars (a pause): the thing has no supply because something upstream rests that way in the data (the anemometer's plug is out until the user connects it), not because it failed
  const markerRestMat = (() => {
    const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
    g.fillStyle = 'rgba(20,24,34,.85)'; g.beginPath(); g.arc(32, 32, 28, 0, 7); g.fill(); g.strokeStyle = '#f0b44a'; g.lineWidth = 6; g.stroke();
    g.fillStyle = '#f0b44a'; g.fillRect(22, 20, 7, 24); g.fillRect(35, 20, 7, 24);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return markMaterial(new THREE.SpriteMaterial({ map: t, transparent: true, depthTest: false, depthWrite: false, fog: false }));
  })();
  for (const s of sysList) { const g = new THREE.Group(); g.name = 'svc-' + s.id; sysGroup.set(s.id, g); }
  const underHits = [], UNDER_NODES = new Set(data.nodes.filter(n => n.type === 'pull-box' || /^rain-(soakaway|chamber|infiltration)$/.test(n.type)).map(n => n.id)); /* the rainwater pits are buried: seen only when the ground is see-through */ { const w = data.services && data.services.water; if (w) for (const k of ['stopValve', 'meter', 'streetSource']) if (w[k] && nodeById.get(w[k]) && nodeById.get(w[k]).p[2] < 0) UNDER_NODES.add(w[k]); }   // only what is below the ground (the supplier's meter moved indoors in 2026-11-30)
  const houseSkip = (() => { const b = app.houseBox.clone(); b.min.x -= 0.4; b.min.y -= 0.4; b.max.x += 0.4; b.max.y += 0.4; const out = [b]; const pc = data.pool && poolCompound(data.pool); if (pc) out.push(new THREE.Box3(new THREE.Vector3(pc.x0, pc.y0, -1), new THREE.Vector3(pc.x1, pc.y1, 1))); return out; })();   // dashes stop at the house wall and in the sunken pool terrace
  const siteTz = data.site && typeof data.site.terrainZ === 'number' ? data.site.terrainZ : null, stationMast = data.nodes.find(n => n.type === 'weather-mast');
  const terrainDz = node => {
    if (siteTz == null || !node.p || node.p[2] < -0.5) return 0;
    const foot = node.size ? node.p[2] - node.size[2] / 2 : node.p[2], onTerrain = Math.abs(foot - siteTz) < 0.02 && node.type !== 'pool-heatpump';
    if (onTerrain) return app.groundZ(node.p[0], node.p[1]) - siteTz;
    if (stationMast && node.system === stationMast.system && node.id !== stationMast.id && node.p[2] > 0) return app.groundZ(stationMast.p[0], stationMast.p[1]) - siteTz;   // what is mounted on the mast goes up and down with its foot
    return 0;
  };
    const lampThings = [], moved = new Map();
  const prewallGroup = new THREE.Group(); prewallGroup.name = 'svc-prewall';   // shown while the drainage or the cold-water layer is
  const addMarker = t => {
    const c = new THREE.Box3().setFromObject(t.obj).getCenter(new THREE.Vector3()), kitPart = t.d.system === 'kit', sc = kitPart ? 0.04 : 0.16, at = t.obj.worldToLocal(c.clone().add(new THREE.Vector3(0, 0, kitPart ? 0.04 : 0.18)));   // the kit's parts are small: a small mark just above them
    const s = new THREE.Sprite(markerMat); s.scale.set(sc, sc, 1); s.renderOrder = 8; s.visible = false; s.position.copy(at); s.raycast = () => {}; t.obj.add(s); t.marker = s;   // marks are never picked (and not ray-cast every frame in first person)
    const r = new THREE.Sprite(markerRestMat); r.scale.set(sc, sc, 1); r.renderOrder = 8; r.visible = false; r.position.copy(at); r.raycast = () => {}; t.obj.add(r); t.markerRest = r;   // the amber one: at rest on purpose (unplugged, standby)
  };

  for (const node of data.nodes) {
    const color = (sysById.get(node.system) || {}).color || '#8895aa';
    const isStruct = node.system === 'structure';   // drawn at true size in world coordinates (structure.js)
    const isPv = node.type === 'pv-module' && Array.isArray(node.corners);   // drawn from its four corners on the roof plane (fixtures.js pvModuleGroup)
    const pl = isStruct || isPv ? { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), how: isPv ? 'roof' : 'structure' } : place(node);
    // Things that stand on the terrain keep the data's height only where the ground is the data's terrain level: with the land layer the ground has relief outside the flat pads, and a thing whose foot is at the
    // data's terrain level (the weather mast, and what is on it) stands on the DRAWN ground. The rule is the data's own: foot = z - height / 2 at site.terrainZ (a buried thing is not moved: its cover follows the ground, see gzAt in fixtures.js).
    if (!isStruct && !isPv && app.land && pl.how === 'free') { const dz = terrainDz(node); if (dz) pl.pos.z += dz; }
    const t = { id: node.id, kind: 'node', d: node, system: node.system, live: true, tint: null, meshes: [], dyn: {}, room: node.room ? roomLabel.get(node.room) || null : null, why: null };
    if (!isStruct && !isPv && pl.how !== 'kit' && pl.pos.distanceTo(new THREE.Vector3(...node.p)) > 0.01) moved.set(node.id, { old: new THREE.Vector3(...node.p), now: pl.pos.clone() });
    let obj;
    if (node.type === 'floor-loop') {
      obj = new THREE.Group(); const geo = tubeGeometry(loopPath(node), 0.008, 5), pair = mat('sys', color);
      const m = new THREE.Mesh(geo, pair.live); m.userData.mats = pair; obj.add(m); t.meshes.push(m);
      const [w, d] = node.size, hit = new THREE.Mesh(new THREE.BoxGeometry(d, w, 0.05), new THREE.MeshBasicMaterial({ visible: false }));
      hit.position.set(node.p[0], node.p[1], node.p[2] + 0.02); hit.rotation.z = Math.atan2(node.dir[1], node.dir[0]); obj.add(hit);
    } else {
      const b = isStruct ? structureNodeGroup(node) : isPv ? pvModuleGroup(node) : buildNode(node, color); obj = new THREE.Group(); obj.add(b.group); obj.position.copy(pl.pos); obj.quaternion.copy(pl.quat);
      if (CEILING.has(node.type) && node.dir) b.group.rotation.y = -Math.PI / 2;   // an air valve on a wall faces out of it
      b.meshes.forEach(m => t.meshes.push(m)); t.unknown = b.unknown; t.dyn = b.dyn;
      if (node.type === 'conduit-pull-box') b.meshes.forEach(m => { m.raycast = () => {}; });   // the box's own hit mesh takes the picking: five small meshes per box would be ray-cast every frame in first person
      if (UNDER_NODES.has(node.id)) { b.meshes.forEach(m => { m.userData.under = true; }); const h = b.group.getObjectByName('hit'); if (h) { h.userData.under = true; underHits.push(h); } }   // the stop valve, the supplier's water meter, the street main: below the ground
      if (isPv) t.pv = b.frame; if (b.dyn.lamp) { b.dyn.lamp.userData.lamp = true; lampThings.push(t); }
    }
    obj.name = node.id; t.obj = obj; t.place = pl.how;
    obj.userData.thingId = node.id;
    (node.type === 'pre-wall' ? prewallGroup : sysGroup.get(node.system))?.add(obj);
    things.set(node.id, t); nodes.push(t);
    if (node.type !== 'kit-pin') addMarker(t);   // a pin is a few millimetres across: it has no mark of its own (its part has)
  }
  const wallsBox = (() => { const b = new THREE.Box3(); for (const n of app.graph.nodes) if (n.c === 'IfcWallStandardCase') { const o = app.meshByGuid.get(n.n); if (o) b.expandByObject(o); } return b.isEmpty() ? null : b; })();   // the walls' outline: what a conduit runs outside of is UV-resistant
  for (const run of data.runs) {
    const color = (sysById.get(run.system) || {}).color || '#8895aa', hose = !!(run.props && run.props.hose), kitHex = run.system === 'kit' && run.props && run.props.colourHex, pair = kitHex ? mat(kitWireName(kitHex)) : hose ? mat(/stainless/.test(run.props.material || '') ? 'ssteel' : 'hosebk') : /^pipe-rain-/.test(run.id) && !(run.props && run.props.laying === 'buried') ? mat('gzinc') : mat('sys', color);   // the roof water's zinc pipes keep the facade's zinc grey   // gas hoses: black rubber, the safety hose stainless
    let pts = run.path.map(p => new THREE.Vector3(...p));
    if (/^pipe-rain-g-/.test(run.id) && pts.length > 2) pts = pts.slice(1);   // the stretch along the eave lies in the gutter (the gutter node is drawn there): the run starts at the outlet
    const laying = run.props && run.props.laying;
    if (/^pipe-rain-/.test(run.id) && pts.length > 2 && nodeById.get(run.to)?.type === 'rain-splash-block' && Math.hypot(pts[pts.length - 1].x - pts[pts.length - 2].x, pts[pts.length - 1].y - pts[pts.length - 2].y) < 1e-6) pts = pts.slice(0, -1);   // 2026-12-04: the water FALLS from the open shoe onto the splash block: the pipe ends at the shoe, the data's last point (the block) is not drawn as a pipe
    if (laying === 'overhead' && pts.length === 2) pts = catenaryPoints(pts[0], pts[1], +(run.props.sagM) || 0.2);   // a line between two attachment points hangs
    const ma = moved.get(run.from), mb = moved.get(run.to);   // a fixture that was set against its wall: the pipe reaches it
    if (ma && pts[0].distanceTo(ma.old) < 0.02) pts.unshift(ma.now.clone());
    if (mb && pts[pts.length - 1].distanceTo(mb.old) < 0.02) pts.push(mb.now.clone());
    const cOd = conduitOd(run), spare = !!(cOd && run.props.spare);   // a spare conduit (2026-12-03, kind duct, props.spare) is empty: a dashed tube, no cable
    const geo = spare ? dashedTubeGeometry(pts, cOd / 2) : tubeGeometry(pts, laying === 'overhead' ? Math.max(runRadius(run), 0.012) : runRadius(run), 7); if (!geo) continue;
    const mainPair = spare ? mat('conduit-spare') : pair;
    const m = new THREE.Mesh(geo, mainPair.live); m.userData.mats = mainPair; if (spare) { m.userData.noFlow = true; m.userData.conduit = true; m.raycast = () => {}; }
    const obj = new THREE.Group(); obj.name = run.id; obj.add(m);
    const hit = new THREE.Mesh(tubeGeometry(pts, run.system === 'kit' ? 0.003 : 0.03, 5), new THREE.MeshBasicMaterial({ visible: false })); obj.add(hit);   // a jumper wire of the kit is picked within 3 mm, not 3 cm
    const t = { id: run.id, kind: 'run', d: run, system: run.system, live: true, tint: null, meshes: [m], dyn: {}, obj, room: null, why: null };
    if (run.props && run.props.gasMedium && !hose) { const cg = gasClipsGeometry(pts, runRadius(run)); if (cg) { const cp = mat('ssteel'), cm = new THREE.Mesh(cg, cp.live); cm.userData.mats = cp; cm.userData.noFlow = true; cm.userData.clips = true; obj.add(cm); t.meshes.push(cm); } }   // the clips of a gas pipe, along the whole route (also in the plinth void)
    // A data or antenna cable in a conduit (2026-12-03, props.conduit) gets its tube: translucent, slightly thicker than the cable, in the tint of its signal, and the cable glows in it (data lime, television magenta); it is part of the run,
    // so it is hidden with the cable in the wall and drawn in x-ray, selected or traced. The stretch outside the house is UV-resistant conduit: solid black. (A spare conduit is the dashed run itself.)
    if (cOd && !spare) {
      const mix = run.props.layingMixM, { inside, outside } = mix && !mix.outside ? { inside: [pts], outside: [] } : splitByBox(pts, wallsBox), add =   // the data's own split (layingMixM): a run with no `outside` has no UV stretch, whatever a rounding of the walls' outline says
 (polys, key) => { const gs = polys.map(pl => tubeGeometry(pl, cOd / 2 * CONDUIT_SCALE, 10)).filter(Boolean); if (!gs.length) return; const pr = mat(key), cm = new THREE.Mesh(gs.length === 1 ? gs[0] : mergeGeometries(gs, false), pr.live); cm.userData.mats = pr; cm.userData.noFlow = true; cm.userData.conduit = true; if (CONDUIT_TINT[key]) { cm.userData.glow = [CONDUIT_TINT[key], 0.45]; m.userData.glow = [CONDUIT_TINT[key], 1.1]; } cm.raycast = () => {}; obj.add(cm);   /* the run's own hit tube takes the picking */ t.meshes.push(cm); };
      add(inside, run.props.signal === 'antenna' ? 'conduit-tv' : 'conduit-data'); add(outside, 'conduit-uv');
      t.conduit = { id: run.props.conduit, size: run.props.conduitSize, outsideM: +outside.reduce((s, pl) => s + pl.reduce((a, q, i) => a + (i ? q.distanceTo(pl[i - 1]) : 0), 0), 0).toFixed(3), insideM: +inside.reduce((s, pl) => s + pl.reduce((a, q, i) => a + (i ? q.distanceTo(pl[i - 1]) : 0), 0), 0).toFixed(3) };
    } else if (spare) t.conduit = { id: run.props.conduit, size: run.props.conduitSize, spare: true };
    if (laying === 'buried' || laying === 'in-pit') {   // below the ground: drawn only when the ground is see-through, and a dashed route marker on the lawn the rest of the time
      m.userData.under = true; hit.userData.under = true; underHits.push(hit);
      if (laying === 'buried') { const dg = dashGeometry(pts, { skip: houseSkip }); if (dg) { const dm = new THREE.Mesh(dg, pair.live); dm.userData.mats = pair; dm.userData.noFlow = true; obj.add(dm); t.meshes.push(dm); } }
    }
    sysGroup.get(run.system)?.add(obj); things.set(run.id, t); runs.push(t);
  }

  // ---------- flow: what each run can carry, and how it looks ----------
  // [pulse spacing m, speed m/s] per system; only runs and the underfloor loops move. The direction is the direction of the
  // run's path, which is the direction of `feeds` (supply to load; drain to stack) in the data.
  const FLOW_LOOK = { pool: [0.45, 1.3], electrical: [0.7, 2.2], lighting: [0.7, 2.2], safety: [0.7, 2.2], network: [0.5, 1.6], 'water-cold': [0.5, 0.55], reservoir: [0.5, 0.55], 'water-hot': [0.5, 0.55], heating: [0.55, 0.4], ventilation: [1.1, 1.1], cooling: [0.55, 0.4], drainage: [0.6, 0.5], gas: [0.5, 0.7] };
  function flowSpec(t) { return (t.kind === 'run' || t.d.type === 'floor-loop') ? FLOW_LOOK[t.system] || null : null; }
  // The energy side (energy.js tells what the model says through setEnergyLive): the strings carry current while the sun is on the array, the battery
  // cable while it charges or discharges (backwards while charging: the path runs from the battery to the inverter), the service cable and the
  // pole cable while power moves at the meter, backwards while exporting (the path runs from the street to the house).
  let energyLive = null;
  const svcChain = (() => { const e = data.services && data.services.electricity, c = (e && e.chain) || [], set = new Set(c); return new Set(data.runs.filter(r => set.has(r.from) && set.has(r.to) && c.indexOf(r.to) === c.indexOf(r.from) + 1).map(r => r.id)); })();
  const arrayNormal = (() => { const a = data.energy && data.energy.pv && data.energy.pv.arrays && data.energy.pv.arrays[0]; return a ? new THREE.Vector3(...a.normal).normalize() : null; })();
  const sunOnArray = () => { if (!arrayNormal || !app.sun) return false; const g = app.sun.get(); return g.elevation > 1 && g.direction.dot(arrayNormal) > 0.02; };
  const energyFlow = t => {   // true / false for a run the energy model decides, null for every other run
    const id = t.id, d = t.d;
    if (d.system === 'energy') {
      if (/^cab-pv-/.test(id)) return energyLive ? energyLive.pvW > 5 : sunOnArray();
      if (id === 'cab-battery') return !!energyLive && Math.abs(energyLive.batteryW) > 5;
      return null;
    }
    if (svcChain.has(id)) return energyLive ? Math.abs(energyLive.gridW) > 5 : null;
    if (id === 'cab-c19-1') return energyLive ? energyLive.acW > 5 : sunOnArray();
    return null;
  };
  const flowDir = t => (svcChain.has(t.id) ? (energyLive && energyLive.gridW < -5 ? -1 : 1) : t.id === 'cab-battery' ? (energyLive && energyLive.batteryW > 5 ? -1 : 1) : 1);
  function setFlowDir(t, dir) {
    if (t.flowDirNow === dir) return; t.flowDirNow = dir;
    for (const m of t.meshes) { const el = m.userData.el; if (!el || m.userData.noFlow) continue; for (const p of el.parts) { const b = p.batch; if (!b.fl) continue; const a = b.fl.array; for (let k = p.v0, n = p.v0 + p.vn; k < n; k++) a[k * 4 + 3] = Math.abs(a[k * 4 + 3]) * dir; b.dirtyFlow = true; } el.set.changed = true; }
    app.requestRender();
  }

  // ---------- one batch for the whole layer ----------
  // Every mesh made above becomes an element of one BatchSet (batch.js): a handful of draw calls for about 500
  // fixtures and 160 runs. The meshes stay as invisible proxies: picking, boxes and ray casts use them.
  const sb = new BatchSet({ name: 'svc', parent: app.house, shadow: false });
  // what is below the ground: its own batch, drawn without a depth test (on top of the lawn) and only while the ground is see-through (x-ray, a cutaway, a buried thing selected)
  const sbU = new BatchSet({ name: 'svcUnder', parent: app.house, shadow: false, onMaterial: m => { m.depthTest = false; } });
  const sysIdx = new Map(sysList.map((s, i) => [s.id, i]));
  // Runs that lie along each other (cables into one junction, ducts in one bundle) get different polygon offsets (4, 5, 6, 8, 9): a greedy colouring of the runs
  // that share a stretch of line (within 1 cm, over more than 5 cm); where five offsets are not enough the least used one among the neighbours is taken.
  const RUN_OFFSETS = [4, 5, 6, 8, 9];   // 7 is for node types the kit does not know
  const runColour = (() => {
    const rs = [...things.values()].filter(t => t.kind === 'run'), segs = [];
    rs.forEach((t, ri) => { const p = t.d.path || []; for (let i = 0; i + 1 < p.length; i++) segs.push([ri, p[i], p[i + 1]]); });
    const nb = rs.map(() => new Set()), sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const off = (p, a, un) => { const v = sub(p, a), s = dot(v, un); return Math.hypot(v[0] - un[0] * s, v[1] - un[1] * s, v[2] - un[2] * s); };
    for (let i = 0; i < segs.length; i++) {
      const [ri, a, b] = segs[i], u = sub(b, a), L = Math.hypot(...u); if (L < 1e-6) continue; const un = [u[0] / L, u[1] / L, u[2] / L];
      for (let j = i + 1; j < segs.length; j++) {
        const [rj, c, e] = segs[j]; if (ri === rj || nb[ri].has(rj)) continue;
        if (off(c, a, un) > 0.01 || off(e, a, un) > 0.01) continue;
        const t1 = dot(sub(c, a), un), t2 = dot(sub(e, a), un);
        if (Math.min(L, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2)) > 0.05) { nb[ri].add(rj); nb[rj].add(ri); }
      }
    }
    const col = rs.map(() => -1);
    rs.forEach((_, i) => { const n = [0, 0, 0, 0, 0]; for (const j of nb[i]) if (col[j] >= 0) n[col[j]]++; col[i] = n.indexOf(Math.min(...n)); });
    return new Map(rs.map((t, i) => [t.id, col[i]]));
  })();
  for (const t of things.values()) { if (t.kind === 'run') t.zr = runColour.get(t.id) || 0; for (const m of t.meshes) {
    const pr = m.userData.mats, lv = pr.live;
    m.updateWorldMatrix(true, false);
    const lever = !!(t.dyn && t.dyn.lever === m) || !!m.userData.dynamic;
    const set = m.userData.under ? sbU : sb;
    const el = set.element(m, { dynamic: lever, src: m });
    set.addPart(el, m.geometry, set.localMatrix(m), { map: lv.map || null, color: lv.color.clone(), rough: lv.roughness, metal: lv.metalness, alpha: lv.transparent ? lv.opacity : 1, emissive: m.userData.glow ? new THREE.Color(m.userData.glow[0]) : null, ei: m.userData.glow ? m.userData.glow[1] : 0, side: THREE.FrontSide, env: !!lv.envMap, envBase: lv.envMapIntensity || 0.3, cast: !!m.userData.cast, snow: m.userData.pvSub != null, receive: true, offset: t.unknown ? 7 : t.kind === 'run' ? RUN_OFFSETS[t.zr] : m.userData.offset != null ? m.userData.offset : m.userData.cast && !m.userData.pv && (m.userData.zi || 0) >= 0 ? 0 : m.userData.zi || 0, flow: m.userData.noFlow ? null : flowSpec(t) });   // runs sit behind fixtures; unknown boxes behind everything; a fixture's groups in their depth order (fixtures.js Kit.finish)
    m.userData.el = el; asProxy(m); m.castShadow = false;
  } }
  app.house.add(prewallGroup);
  sb.build(); sbU.build();
  sbU.root.traverse(o => { o.renderOrder = 6; });
  // the pre-wall is part of the house look: it shows while the drainage or the cold water is on
  const prewallOn = () => { const v = ['drainage', 'water-cold'].some(id => layers.get(id) && layers.get(id).isVisible()); if (prewallGroup.visible !== v) { prewallGroup.visible = v; app.requestRender(); } };
  prewallGroup.visible = false;
  app.addBeforeRender(prewallOn);

  // ---------- states ----------
  let busy = false;
  const cutSet = new Set();   // things a scenario switches off that have no state to set (a pull box with the cable cut): they block everything downstream
  // the state a scenario puts a thing in when it switches it "off": the one the supply rule blocks on (a sensor connection: disconnected, a dish: misaligned), else off / closed
  const OFFS = t => { const vals = app.states(t.id), b = BLOCK && BLOCK[t.d.type], s = b && b.find(x => vals.includes(x)); return s || (app.cutStates && vals.includes(app.cutStates[t.d.type]) ? app.cutStates[t.d.type] : null) || (vals.includes('off') ? 'off' : vals.includes('closed') ? 'closed' : vals[vals.length - 1]); };   // the values the thing registered (structural elements have theirs from the state variables)
  for (const t of nodes) {
    const vals = (app.statevars && app.statevars.deviceValues(t.id, t.d.type)) || data.states[t.d.type] || safeStates(t.d.type); if (!vals) continue;
    t.hasState = true;
    app.registerStateful(t.id, { values: vals, initial: t.d.state || vals[0], kind: t.d.type, label: t.d.label, onChange: s => onState(t, s) });
  }
  const stateOf = t => (t.hasState ? app.getState(t.id) : null);
  // what blocks the supply, per device type, from rule-supply of the data (statevars.js); the fixed list when the data has no rules
  const BLOCK = app.statevars ? app.statevars.supplyBlocking() : null;
  const enabled = t => {
    if (cutSet.has(t.id)) return false;
    if (BLOCK) { const b = BLOCK[t.d.type] || EXTRA_BLOCK[t.d.type]; if (!b) return true; const s = stateOf(t); return s == null || !b.includes(s); }
    return !GATING.has(t.d.type) || (() => { const s = stateOf(t); return s === 'on' || s === 'open' || s == null; })();
  };
  function onState(t, s) {
    if (busy) { dynFor(t); return; }
    busy = true;
    try {
      const type = t.d.type;
      if (type === 'switch') { for (const l of controls.get(t.id) || []) if (things.get(l)?.hasState) app.setState(l, s); for (const sw of syncSwitches(controls.get(t.id) || [])) app.setState(sw, s); }
      else if (INDOOR_LIGHTS.has(type) || type === 'light-outdoor') { for (const sw of controlledBy.get(t.id) || []) { const lights = controls.get(sw) || []; const any = lights.some(l => app.getState(l) === 'on'); if (app.getState(sw) !== (any ? 'on' : 'off')) app.setState(sw, any ? 'on' : 'off'); } }
    } finally { busy = false; }
    dynFor(t); recompute();
  }
  const syncSwitches = lights => { const out = new Set(); for (const l of lights) for (const sw of controlledBy.get(l) || []) out.add(sw); return [...out].filter(sw => things.get(sw)); };

  // ---------- what is live ----------
  let memo = new Map();
  // 2026-12-07: the house water reservoir (reservoir.js) keeps its water while the mains are cut: the tank is live while it holds water, whatever feeds it (the float valve is dead then). Only app.reservoir says so.
  const held = id => { const rv = app.reservoir; return !!(rv && rv.holds && rv.holds(id)); };
  const liveOf = id => {
    if (memo.has(id)) return memo.get(id);
    memo.set(id, true);                       // a cycle does not block itself
    const t = things.get(id); let ok = !t || enabled(t);
    if (ok) ok = held(id) || blockers(id).length === 0;
    memo.set(id, ok); return ok;
  };
  // the parents that stop a thing: every feeder must be live, except where the data's rule `supply-any-of` makes the feeders alternatives (gas-changeover: live when ONE cylinder is not empty)
  const blockers = id => { const alt = anyOf.get(id), out = [], ncChild = normallyClosed.has(id); let altLive = false; for (const p of parents.get(id) || []) { const l = liveOf(p); if (alt && alt.has(p)) altLive = altLive || l; else if (!l && !(!ncChild && standbyOf(p))) out.push(p); } if (alt && !altLive && [...alt].some(a => parents.get(id).includes(a))) out.push(...[...alt].filter(a => parents.get(id).includes(a))); return out; };
  function culprit(id, seen = new Set()) {
    if (seen.has(id)) return null; seen.add(id);
    const t = things.get(id); if (t && !enabled(t)) return id;
    for (const p of blockers(id)) { const c = culprit(p, seen); if (c) return c; }
    return null;
  }
  // standby (2026-12-03): a normally closed thing that is not live only because the normally closed port of its branch rests closed, while no backwash, rinse or waste is asked for. If anything outside the
  // branch holds it back too (the pump's supply is cut upstream of the port), it is dead, as the data's scenario sets say.
  function standbyOf(id) {
    if (!normallyClosed.has(id) || wasteRequested() || liveOf(id)) return false;
    return blockers(id).every(p => normallyClosed.has(p) && standbyOf(p));
  }
  // a thing is held back by something that rests in that state in the data on purpose (the anemometer's plug connector rests `disconnected`: the user connects it): unplugged or at rest, not a fault
  const atRest = ct => !!ct && ct.hasState && ct.d.state != null && stateOf(ct) === ct.d.state;
  const whyText = t => {
    const c = culprit(t.id); if (!c) return null; const ct = things.get(c), s = stateOf(ct) || 'cut', rest = atRest(ct);
    const word = rest ? 'standby' : NO_WORD[ct.system] || 'not live', kind = TYPE_WORD[ct.d.type] || ct.d.type;
    const lab = /^(breaker|RCD)$/.test(kind) ? `${kind} ${shortLabel(ct)}` : (ct.d.label.length > 34 ? ct.d.label.slice(0, 34) + '…' : ct.d.label);
    return { text: `${word}: ${lab} is ${s}`, by: c, rest };
  };
  // the same sentence for the screen, in the current language (whyText is API and stays English)
  const nameOf = t => (lang === 'en' ? t.d.label : L(t.d, t.d.label));
  const whyDisplay = id => {
    const c = culprit(id); if (!c) return null; const ct = things.get(c), sv = stateOf(ct) || 'cut', s = dl('stateValues', sv, sv);
    const word = tr(atRest(ct) ? 'standby' : NO_WORD[ct.system] || 'not live'), kind = TYPE_WORD[ct.d.type] ? tr(TYPE_WORD[ct.d.type]) : dl('nodeTypes', ct.d.type, ct.d.type);
    const nm = nameOf(ct), lab = /^(breaker|RCD)$/.test(TYPE_WORD[ct.d.type] || '') ? `${kind} ${shortLabel(ct)}` : (nm.length > 34 ? nm.slice(0, 34) + '…' : nm);
    return { text: tr('{word}: {lab} is {state}', { word, lab, state: s }), by: c };
  };
  const shortLabel = t => { const m = /^(?:cb|rcd)-(\d+)/.exec(t.id); return m ? (t.d.type === 'breaker' ? 'C' : '') + m[1] : t.d.label; };
  function recompute() {
    memo = new Map(); const changed = [];
    for (const t of nodes) { const l = liveOf(t.id); if (l !== t.live) changed.push(t); t.live = l; }
    for (const r of runs) { const l = liveOf(r.d.from) && liveOf(r.d.to); if (l !== r.live) changed.push(r); r.live = l; }
    for (const t of nodes) { t.why = t.live ? null : whyText(t); t.standby = !t.live && standbyOf(t.id); t.rest = !t.live && !t.standby && !!(t.why && t.why.rest); }
    for (const t of runs) { t.why = t.live ? null : (things.get(t.d.to)?.why || things.get(t.d.from)?.why || null); t.standby = !t.live && !wasteRequested() && [t.d.from, t.d.to].every(e => liveOf(e) || standbyOf(e)) && [t.d.from, t.d.to].some(e => standbyOf(e)); t.rest = false; }
    for (const t of changed) refresh(t);
    // the marks: a red cross where something does not work (no supply, not standby), an amber pause where it rests without supply on purpose (an unplugged connector and what is behind it); nothing for a standby branch
    for (const t of nodes) { if (t.marker) t.marker.visible = !t.live && !t.standby && !t.rest; if (t.markerRest) t.markerRest.visible = t.rest; }
    for (const t of nodes) dynFor(t);
    updateFlows(); updateLights(); app.requestRender(); app.emit('svclive', { changed: changed.length });
  }

  // ---------- flow animation ----------
  // A run moves a pulse in the direction of flow while it carries something: a cable that is live with a load that draws below
  // it (a light that is on, the router, the heat pump ...), a water pipe while a tap or an appliance downstream is in use (taps
  // are closed until setTap opens one: the model has no state for them), a drain while something upstream runs, a heating pipe
  // or loop while the heat pump runs and a loop is open, a duct while the ventilation unit is on. A run that is cut off (breaker
  // off, valve closed) is still. One shared clock (batch.js FLOW), no geometry changes. The animation asks for frames only while
  // a flowing run is visible, it is switched on, the scenery animation is on (the same switch that stops the wind) and the
  // user does not ask for reduced motion: otherwise the page renders nothing when idle.
  const TAP_TYPES = new Set(['sink', 'basin', 'shower', 'wc', 'outdoor-tap', 'dishwasher', 'washing-machine']);
  const ALWAYS_ON = new Set(['router', 'net-switch', 'access-point', 'smoke-detector', 'hrv-unit', 'heat-pump-indoor', 'heat-pump-outdoor', 'water-heater', 'ac-indoor', 'ac-outdoor', 'cooker-hood']);
  const taps = new Set(), flowing = new Set();
  const drainsOf = new Map(); for (const [f, d] of data.drainsTo || []) (drainsOf.get(f) || drainsOf.set(f, []).get(f)).push(d);
  const draws = t => {
    if (!t || !t.live) return false; const ty = t.d.type, st = stateOf(t);
    if (INDOOR_LIGHTS.has(ty) || ty === 'light-outdoor') return st === 'on';
    if (TAP_TYPES.has(ty)) return taps.has(t.id);
    if (ty === 'gas-burner') return !!(app.gas && app.gas.lit && app.gas.lit(t.id));   // gas flows to a burner that burns (gas-live.js)
    if (ty === 'cooker-hood') return !!(app.hood && app.hood.running && app.hood.running());   // the fan runs: flap open, no stuck damper (hood-live.js)
    if (ALWAYS_ON.has(ty)) return st == null || st === 'on' || st === 'ok';
    return false;
  };
  const anyBelow = (id, pred, memo) => {
    if (memo.has(id)) return memo.get(id); memo.set(id, false);
    const r = pred(things.get(id)) || (children.get(id) || []).some(c => anyBelow(c, pred, memo)); memo.set(id, r); return r;
  };
  const inUse = t => !!t && t.live && TAP_TYPES.has(t.d.type) && taps.has(t.id);
  const heatSink = t => !!t && t.live && (t.d.type === 'floor-loop' || t.d.type === 'towel-radiator');
  function updateFlows() {
    const em = new Map(), wm = new Map(), hm = new Map(), drain = new Set();
    for (const [f, ds] of drainsOf) if (inUse(things.get(f))) ds.forEach(d => drain.add(d));
    for (let grown = true; grown;) { grown = false; for (const r of runs) if (r.system === 'drainage' && r.live && drain.has(r.d.from) && !drain.has(r.d.to)) { drain.add(r.d.to); grown = true; } }
    const isOn = x => { const n = things.get(x); return !n || !n.hasState || stateOf(n) === 'on'; };
    for (const t of things.values()) {
      if (!t.meshes.length || !(t.kind === 'run' || t.d.type === 'floor-loop')) continue;
      let on = false;
      if (t.live) {
        if (t.kind === 'node') on = true;
        else if (app.rain && app.rain.owns(t.id)) on = app.rain.flowing(t.id);   // the rainwater runs carry water while it rains (rain-live.js)
        else if (t.system === 'drainage') on = drain.has(t.d.from);
        else if (t.system === 'water-cold' || t.system === 'water-hot' || t.system === 'reservoir') on = anyBelow(t.d.to, inUse, wm);
        else if (t.system === 'heating') on = anyBelow(t.d.to, heatSink, hm);
        else if (/^duct-hood-/.test(t.id)) on = !!(app.hood && app.hood.flow && app.hood.flow() > 0);   // the hood's exhaust duct carries air while the fan extracts (gas-live.js)
        else if (t.system === 'ventilation') on = [t.d.from, t.d.to].every(x => { const n = things.get(x); return !n || n.d.type !== 'cooker-hood' || !!(app.hood && app.hood.flow && app.hood.flow() > 0); });
        else if (t.system === 'cooling') on = isOn(t.d.from) && isOn(t.d.to);
        else on = anyBelow(t.d.to, draws, em);
        if (t.kind === 'run') { const ef = energyFlow(t); if (ef != null) on = ef; }
      }
      if (!!t.flowing !== on) { t.flowing = on; on ? flowing.add(t) : flowing.delete(t); for (const m of t.meshes) if (m.userData.el && !m.userData.noFlow) m.userData.el.set.setFlow(m.userData.el, on); }
      if (t.flowing && t.kind === 'run') setFlowDir(t, flowDir(t));
    }
    syncFlow();
  }
  let flowEnabled = true, flowOff = null, flowLast = 0;
  const reduced = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const shown = o => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  const flowVisible = () => { for (const t of flowing) if (shown(t.meshes[0])) return true; return false; };
  const flowWanted = () => flowEnabled && flowing.size > 0 && !reduced.matches && !document.hidden && (!app.scenery || (s => s.animate && !s.still)(app.scenery.get())) && flowVisible();
  function stopFlow() { if (flowOff) { flowOff(); flowOff = null; } if (FLOW.show.value) { FLOW.show.value = 0; app.requestRender(); } }
  function syncFlow() {
    const want = flowWanted();
    if (want && !flowOff) { FLOW.show.value = 1; flowOff = app.addTicker(() => (flowWanted() ? true : (stopFlow(), false)), { fps: 20 }); }
    else if (!want && flowOff) stopFlow();
  }
  app.addBeforeRender(now => { const dt = Math.min(0.1, (now - flowLast) / 1000); flowLast = now; if (flowOff) FLOW.t.value += dt; syncFlow(); });
  app.on('scenery', syncFlow); document.addEventListener('visibilitychange', syncFlow);
  if (reduced.addEventListener) reduced.addEventListener('change', syncFlow);
  const flowState = () => ({ enabled: flowEnabled, running: !!flowOff, flowing: [...flowing].map(t => t.id), visibleFlowing: [...flowing].filter(t => shown(t.meshes[0])).length, taps: [...taps] });
  const setFlowAnimation = on => { flowEnabled = !!on; syncFlow(); app.requestRender(); app.emit('flow', flowState()); return flowEnabled; };
  const tapList = () => nodes.filter(t => TAP_TYPES.has(t.d.type)).map(t => ({ id: t.id, label: t.d.label, type: t.d.type, open: taps.has(t.id), live: t.live }));
  function setTap(id, open) {
    const t = things.get(id); if (!t || !TAP_TYPES.has(t.d.type)) throw new Error('"' + id + '" is not a tap or an appliance that draws water. Use tapList() to see them.');
    if (open === undefined) open = !taps.has(id); open ? taps.add(id) : taps.delete(id); recompute(); return taps.has(id);
  }

  // ---------- look: live, dead, highlight, fade ----------
  let iso = null;
  // The look of a thing is written into its batch: live or dead colour, a tint (selected, traced, scenario), faded
  // (another system is isolated), translucent (x-ray on the pre-wall) or glowing (a lamp that is on).
  const cA = new THREE.Color(), cB = new THREE.Color(), cE = new THREE.Color();
  function refresh(t) {
    for (const m of t.meshes) {
      const el = m.userData.el, pr = m.userData.mats; if (!el) continue;
      const base = t.live ? pr.live.color : pr.dead.color;
      let color = base, alpha = null, emissive = null;
      if (t.tint != null && !m.userData.lamp) { color = cA.copy(base).lerp(cB.setHex(t.tint), 0.35); emissive = cE.setHex(t.tint).multiplyScalar(0.85); }
      else if (iso && t.system !== iso) alpha = 0.07;
      else if (m.userData.glow > 0 && pr.glowColor) emissive = cE.set(pr.glowColor).multiplyScalar(m.userData.glow);
      if ((t.d.type === 'pre-wall' || t.d.type === 'plant-house') && xray && !(iso && t.system !== iso)) alpha = xrayLevel;
      if (t.modeHex != null && t.tint == null && !m.userData.lamp) { color = cA.copy(base).lerp(cB.setHex(t.modeHex), t.glow ? 0.6 : 0.9); if (t.glow) emissive = cE.setHex(t.modeHex).multiplyScalar(0.6); }   // structure colour modes, load paths, what lost its support (structure.js)
      if (m.userData.irrHex != null && t.tint == null && !iso) emissive = cE.setHex(m.userData.irrHex).multiplyScalar(0.9);   // the panels coloured by the sun they get now (energy.js)
      if (t.d.type === 'meter-cabinet' && xray && alpha == null && t.tint == null) alpha = 0.22;   // the fuse and the meter inside are seen
      el.set.setLook(el, { color, alpha, emissive });
    }
  }
  function dynFor(t) {
    const s = stateOf(t), type = t.d.type, d = t.dyn;
    if (d.lever && d.lever.userData.ls !== s) {
      d.lever.userData.ls = s;
      if (type === 'valve' || type === 'flue-damper' || type === 'backflow-valve' || d.lever.userData.rotates) d.lever.rotation.z = s === 'open' ? 0 : Math.PI / 2; else d.lever.position.z = s === 'on' ? 0.02 : -0.02;
      if (d.lever.userData.el) d.lever.userData.el.set.pose(d.lever.userData.el);
    }
    dynExtra(t, s, { refresh, svc });
    if (type === 'battery-storage') {   // the bar shows the state of charge, three lamps the mode: charging, discharging, idle
      const on = t.live && s !== 'off', e = energyLive, w = e ? e.batteryW : 0, soc = e ? e.soc : 50, mode = !on ? 'off' : w > 5 ? 'charging' : w < -5 ? 'discharging' : 'idle';
      let ch = false; const set = (m, v) => { if (m && m.userData.glow !== v) { m.userData.glow = v; ch = true; } };
      set(d.ledCh, mode === 'charging' ? 2 : 0); set(d.ledDis, mode === 'discharging' ? 2 : 0); set(d.ledIdle, mode === 'idle' ? 1.4 : 0);
      for (let i = 1; i <= 5; i++) set(d['led' + i], on && soc >= i * 20 - 10 ? 1.5 : 0);
      t.mode = mode; if (ch) refresh(t);
    }
    if (d.lamp) {
      const pair = d.lamp.userData.mats;
      const lit = t.live && (INDOOR_LIGHTS.has(type) || type === 'light-outdoor' ? s === 'on' : type === 'smoke-detector' ? true : LEDS.has(type) ? (s == null || s === 'on') : type === 'cooker-hood' ? s !== 'off' : LIT[type] ? LIT[type](s) : false);
      const glow = lit ? (d.lamp.userData.glowOn != null ? d.lamp.userData.glowOn : GLOW[type] != null ? GLOW[type] : type === 'smoke-detector' ? (s === 'alarm' ? 3 : 0.6) : INDOOR_LIGHTS.has(type) || type === 'light-outdoor' ? 2.2 : 1.6) : 0;
      t.lit = lit;
      if (d.lamp.userData.glow !== glow) { d.lamp.userData.glow = glow; refresh(t); }
    }
  }
  const tints = { select: new Set(), trace: new Set(), result: new Set(), scen: new Map() };
  function retint() {
    for (const t of things.values()) {
      const id = t.id; let c = null;
      if (tints.select.has(id)) c = COL.select; else if (tints.trace.has(id)) c = COL.trace; else if (tints.scen.has(id)) c = tints.scen.get(id); else if (tints.result.has(id)) c = COL.result;
      if (c !== t.tint) { t.tint = c; refresh(t); if (c != null && t.d.type === 'floor-loop') setFloorLoops(true); }
    }
    syncInWall(); app.requestRender();
  }
  // Runs inside the house lie in the walls and floors (the contract's laying 'in-building', or none recorded for the old data): drawn on the room's surface
  // they would look as if they were fixed to it, so they show only in x-ray, with isolate, where a section cut is on, and for the thing selected, traced,
  // in a result or a scenario (and the runs that end at the selected thing). Outdoor and overhead runs, the pole's drop and everything that sits on a
  // surface (plates, sockets, switches, lights, radiators, the PV array, the poles) stay visible. A run with props.embedded === false stays visible too.
  // The data says how every run is laid (props.laying, 2026-11-30): in-wall, in-floor, in-ceiling, in-screed, in-duct (and 'in-building', a run through ceiling and wall) are hidden by default; 'surface' runs are visible.
  // Data without `laying` (before 2026-11-30): hidden, as before.
  const HIDDEN_LAYING = new Set(['in-wall', 'in-floor', 'in-ceiling', 'in-screed', 'in-duct', 'in-building']);
  const inWallRuns = runs.filter(t => { const p = t.d.props || {}, l = p.laying; return p.embedded !== false && (p.embedded === true || l === undefined || HIDDEN_LAYING.has(l)); });
  const sectionOn = () => !!(app.section && app.section.get && ['x', 'y', 'z'].some(a => app.section.get()[a].enabled));
  const inWallNodes = nodes.filter(t => t.d.type === 'conduit-pull-box');   // the flush pull boxes of the conduits (2026-12-03) are in the wall with the runs: seen with them (x-ray, section, selected, traced, in a result) or when the conduit they belong to is seen
  function syncInWall() {
    if (!inWallRuns.length) return;
    const all = !!(app.svc && (app.svc.isXray() || app.svc.isolated)) || sectionOn(), sel = tints.select; let ch = false;
    for (const t of inWallRuns) {
      const id = t.id, on = all || sel.has(id) || tints.trace.has(id) || tints.result.has(id) || tints.scen.has(id) || sel.has(t.d.from) || sel.has(t.d.to) || !!t.flowHot;
      if (on !== t.obj.visible) { t.obj.visible = on; ch = true; }
    }
    for (const t of inWallNodes) {
      const id = t.id, cr = things.get(t.d.props && t.d.props.conduitRun), on = all || sel.has(id) || tints.trace.has(id) || tints.result.has(id) || tints.scen.has(id) || !!(cr && cr.obj.visible);
      if (on !== t.obj.visible) { t.obj.visible = on; ch = true; }
    }
    if (ch) { sb.changed = true; app.requestRender(); }
  }
  const setTint = (kind, ids, col) => { const m = tints[kind]; m.clear?.(); ids.forEach(i => (m instanceof Map ? m.set(i, col(i)) : m.add(i))); retint(); };

  // ---------- real light: a point light per room, driven by the fixtures that are on ----------
  const lights = new THREE.Group(); lights.name = 'svcLights'; app.scene.add(lights);
  const roomLights = new Map();
  for (const l of app.interiorLightGroup.children) { const pl = new THREE.PointLight(0xffd9a8, 0, l.distance, l.decay); pl.userData.base = l.userData.base; pl.position.copy(l.position); pl.userData.home = l.position.clone(); lights.add(pl); roomLights.set(l.userData.room, pl); }
  app.interiorLightGroup.visible = false;
  // The outdoor fixtures have no room, so they get no room light: each has a real warm point light at the fixture (a short range,
  // no shadows) and a soft halo for the bulb. Both follow `t.lit` (the switch is on and the circuit is live), so a switch, a breaker,
  // the RCD or a power cut puts them out. The lights are made once, with intensity 0 when off (the shader programs never change).
  const outdoorLights = [], outGroup = new THREE.Group(); outGroup.name = 'svcOutdoorLights'; app.scene.add(outGroup);   // apart from svcLights: the room lights are what the room checks count
  const haloTex = (() => {
    const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'), r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.18, 'rgba(255,240,210,.65)'); r.addColorStop(0.5, 'rgba(255,220,160,.18)'); r.addColorStop(1, 'rgba(255,220,160,0)');
    g.fillStyle = r; g.fillRect(0, 0, 64, 64); const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace; return tx;
  })();
  for (const t of nodes) {
    if (t.d.type !== 'light-outdoor') continue;
    const dir = t.d.dir ? new THREE.Vector3(t.d.dir[0], t.d.dir[1], 0).normalize() : new THREE.Vector3(0, 0, 1);
    const pos = t.obj.position.clone().addScaledVector(dir, 0.28); pos.z -= 0.03;
    const pl = new THREE.PointLight(0xffd7a0, 0, 12, 1.4); pl.position.copy(pos); outGroup.add(pl);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex, color: 0xffe0a8, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, opacity: 0 }));
    sp.scale.set(0.9, 0.9, 1); sp.position.copy(pos); sp.renderOrder = 9; sp.visible = false; outGroup.add(sp);
    outdoorLights.push({ t, pl, sp });
  }
  function updateOutdoor() {
    const dayF = app.lastSun ? app.lastSun.day : 1;
    for (const o of outdoorLights) { const on = !!o.t.lit; o.pl.intensity = on ? 9 : 0; o.sp.visible = on && dayF < 0.95; o.sp.material.opacity = on ? 0.6 * (1 - dayF) : 0; }
  }
  app.on('sunlight', () => { updateOutdoor(); });
  const roomName = new Map(); app.roomByGuid.forEach((r, g) => roomName.set(r.label, g));
  function updateLights() {
    const acc = new Map();
    for (const t of nodes) {
      if (!INDOOR_LIGHTS.has(t.d.type) || !t.d.room) continue;
      const a = acc.get(t.d.room) || acc.set(t.d.room, { tot: 0, on: 0, c: new THREE.Vector3() }).get(t.d.room), w = t.d.props?.powerW || 10;
      a.tot += w; if (t.lit) { a.on += w; a.c.x += t.d.p[0] * w; a.c.y += t.d.p[1] * w; a.c.z += t.d.p[2] * w; }
    }
    roomLights.forEach((pl, guid) => {
      const a = acc.get(guid);
      if (!a || !a.on) { pl.intensity = 0; return; }
      pl.position.set(a.c.x / a.on, a.c.y / a.on, a.c.z / a.on - 0.3);
      pl.intensity = pl.userData.base * (0.35 + 0.65 * a.on / a.tot);
    });
    updateOutdoor();
    const cb = document.getElementById('lightsCb'); if (cb) cb.checked = anyIndoorOn();
    if (app.updateGlass) app.updateGlass();   // the windows glow at night while a light is on
    app.requestRender();
  }
  const anyIndoorOn = () => nodes.some(t => INDOOR_LIGHTS.has(t.d.type) && t.hasState && stateOf(t) === 'on');
  function driveInterior(on) {
    busy = true;
    try { for (const t of nodes) if (INDOOR_LIGHTS.has(t.d.type) && t.hasState && stateOf(t) !== (on ? 'on' : 'off')) app.setState(t.id, on ? 'on' : 'off'); for (const sw of nodes.filter(t => t.d.type === 'switch')) { const l = controls.get(sw.id) || []; const any = l.some(x => app.getState(x) === 'on'); if (app.getState(sw.id) !== (any ? 'on' : 'off')) app.setState(sw.id, any ? 'on' : 'off'); } }
    finally { busy = false; }
    nodes.forEach(dynFor); recompute();
  }
  const origSetInterior = app.setInteriorLights;
  app.setInteriorLights = (on, auto) => { origSetInterior(on, auto); driveInterior(!!on); };
  app.getInteriorLights = anyIndoorOn;
  app.on('lights', e => driveInterior(e.on));
  let lastNight = null;
  const outdoor = () => {
    const night = app.sun.get().elevation < 4; if (night === lastNight) return; lastNight = night;
    busy = true; try { for (const t of nodes) if (t.d.type === 'light-outdoor' && t.hasState) app.setState(t.id, night ? 'on' : 'off'); } finally { busy = false; }
    nodes.forEach(dynFor); recompute();
  };
  app.on('time', outdoor); app.on('site', outdoor);

  // ---------- pick, select ----------
  const hintOf = t => () => {
    const nm = nameOf(t).split(',')[0];
    if (t.d.type === 'switch') return tr(app.getState(t.id) === 'on' ? 'Switch off the light' : 'Switch on the light');
    if (t.hasState && t.kind === 'node' && ['breaker', 'rcd', 'valve'].includes(t.d.type)) return tr(app.getState(t.id) === 'on' || app.getState(t.id) === 'open' ? 'Switch off {name}' : 'Switch on {name}', { name: nm });
    if (TAP_TYPES.has(t.d.type)) return tr(taps.has(t.id) ? 'Stop the water at {name}' : 'Run the water at {name}', { name: nm });
    return tr('Use {name}', { name: nm });
  };
  for (const t of things.values()) app.registerPickable(t.obj, t.id, { label: t.d.label, kind: t.kind === 'run' ? t.d.kind : t.d.type, system: t.system, hint: hintOf(t) });
  app.on('interact', e => { const t = things.get(e.id); if (t && t.d.type === 'switch') app.toggleState(t.id); else if (t && TAP_TYPES.has(t.d.type)) setTap(t.id); });
  app.on('select', e => {
    const t = e.kind === 'pickable' ? things.get(e.id) : null;
    tints.select = new Set(t && !(app.outline && app.outline.on()) ? [t.id] : []); retint();   // outline mode: the thing keeps its look, outline.js draws its border
    underSel = !!(t && t.meshes.some(m => m.userData.under)); setUnder();
    if (t) {
      const lay = layers.get(t.system); if (lay && !lay.isVisible()) lay.setVisible(true);
      if (t.room && app.mode === 'orbit' && !xray) setXrayUser(true);   // a thing inside a room is only seen through the walls
    }
  });
  app.on('state', () => {});
  app.on('highlight', () => { const si = app.selectedInfo && app.selectedInfo(), t = si && si.kind === 'pickable' ? things.get(si.id) : null; tints.select = new Set(t && !(app.outline && app.outline.on()) ? [t.id] : []); retint(); });

  // the meter pit has the supplier's stop valve in it, below ground: its state and a button are on the pit's card
  { const w = data.services && data.services.water; if (w && w.pit && w.stopValve && things.get(w.stopValve)) app.registerInfo(thing => {
    if (thing.kind !== 'pickable' || thing.id !== w.pit) return null;
    const v = things.get(w.stopValve), box = document.createElement('div'), row = document.createElement('div'); row.className = 'kv';
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; const st = stateOf(v); b.textContent = tr(st === 'open' ? 'Close the stop valve' : 'Open the stop valve'); b.onclick = () => { app.toggleState(v.id); app.refreshInfo && app.refreshInfo(); };
    row.innerHTML = '<b></b> <span></span> '; row.firstChild.textContent = tr('Outdoor stop valve:'); row.children[1].textContent = dl('stateValues', st, st); row.appendChild(b); box.appendChild(row); return box;
  }); }

  // ---------- layers ----------
  const layers = new Map();
  // First load: every service system is shown (not the structure, which is no service) except the underfloor loops of the heating
  // system. Showing the heating layer again later (the All button, a link, a tool) shows the loops too; setFloorLoops does it by hand.
  const loopThings = nodes.filter(t => t.d.type === 'floor-loop'); let loopsShown = true, firstLoad = true;
  function setFloorLoops(v) { v = !!v; if (v === loopsShown) return v; loopsShown = v; loopThings.forEach(t => { t.obj.visible = v; }); syncFlow(); app.requestRender(); app.emit('floorloops', { visible: v }); return v; }
  const layerSet = layers.set.bind(layers);
  layers.set = (id, h) => {
    layerSet(id, h);
    if (id === 'heating') { const o = h.setVisible.bind(h); h.setVisible = v => { const r = o(v); if (v && !firstLoad) setFloorLoops(true); return r; }; }
    if (id !== 'structure' && !h.isVisible()) h.setVisible(true);
    if (id === sysList[sysList.length - 1].id) firstLoad = false;
    return layers;
  };
  setFloorLoops(false);
  const counts = id => nodes.filter(t => t.system === id).length + runs.filter(t => t.system === id).length;
  // (the layer rows are made by systems-ui.js; this is the model)
  function setLayer(sysId, vis) { const l = layers.get(sysId); if (!l) throw new Error('No system "' + sysId + '". Systems: ' + sysList.map(s => s.id).join(', ') + '.'); l.setVisible(!!vis); return l.isVisible(); }
  function layerState() { return sysList.map(s => ({ id: s.id, label: s.label, color: s.color, visible: layers.get(s.id) ? layers.get(s.id).isVisible() : false, nodes: nodes.filter(t => t.system === s.id).length, runs: runs.filter(t => t.system === s.id).length })); }

  // ---------- x-ray and isolate ----------
  let xray = false, xrayLevel = 0.08, xrayWanted = false;
  const shell = new Set(['IfcWallStandardCase', 'IfcSlab']);
  const origPaint = app.paint;
  const isShell = o => { let p = o; while (p && !p.userData.guid) p = p.parent; const n = p && app.nodeByGuid.get(p.userData.guid); return n && (iso ? n.k !== 'Space' && n.c !== 'IfcOpeningElement' : shell.has(n.c)); };
  // flat floor slabs stay a little more opaque than walls and roof in x-ray: the sun and shade on them (the shadow pass casts
  // as if the house were opaque, batch.js) are then readable through the walls
  const flatSlab = new Map(), bx = new THREE.Box3(), bs = new THREE.Vector3();
  const isFlatSlab = o => { let p = o; while (p && !p.userData.guid) p = p.parent; const g = p && p.userData.guid, n = g && app.nodeByGuid.get(g); if (!n || n.c !== 'IfcSlab') return false; let v = flatSlab.get(g); if (v === undefined) { bx.setFromObject(p); v = bx.getSize(bs).z < 0.45; flatSlab.set(g, v); } return v; };
  app.paint = (obj, style) => {
    if (xray && isShell(obj) && !(style && (style.color != null || style.emissive != null))) style = { ...(style || {}), opacity: Math.min(isFlatSlab(obj) ? Math.max(xrayLevel, iso ? 0.1 : 0.24) : xrayLevel, style && style.opacity != null ? style.opacity : 1) };
    return origPaint(obj, style);
  };
  // What is below the ground (the water main and the pit, the buried service cable and pipe) is drawn without a depth test, so it shows on the lawn,
  // but only while the ground is see-through: x-ray, a ground cutaway ("trench" or "hidden"), or a buried thing selected. Its proxies are hidden
  // the rest of the time, so nothing below the lawn can be picked through it.
  let underOn = null, cut = 'none', underSel = false;
  const underMeshes = [], dashMeshes = []; for (const t of things.values()) for (const m of t.meshes) { if (m.userData.under) underMeshes.push(m); else if (m.userData.noFlow) dashMeshes.push(m); }
  function setUnder() {
    const want = xray || cut !== 'none' || underSel; if (want === underOn) return;
    underOn = want; for (const m of underMeshes) m.visible = want; for (const h of underHits) h.visible = want;
    for (const m of dashMeshes) m.visible = cut !== 'hidden';   // the route marker lies on the lawn: with no lawn it would float
    app.requestRender(); app.emit('under', { on: want });
  }
  app.on('cutaway', e => { cut = (e && e.mode) || 'none'; setUnder(); });
  function setXray(on) {
    xray = !!on; xrayLevel = iso ? 0.04 : 0.08;
    if (app.roomFloors) app.roomFloors.children.forEach(f => { const el = f.userData.els && f.userData.els[0]; if (el) el.set.setStyle(el, xray ? { opacity: 0.2 } : null); });
    nodes.forEach(t => { if (t.d.type === 'pre-wall' || t.d.type === 'meter-cabinet' || t.d.type === 'plant-house') refresh(t); });   // the plant house too (refresh() makes it translucent in x-ray): without it the pool's plant house stayed see-through after x-ray went off
    setUnder();
    app.restyle && app.restyle(); app.requestRender(); app.emit('xray', { on: xray }); return xray;
  }
  function isolate(sysId) {
    if (sysId != null && !sysById.has(sysId)) throw new Error('No system "' + sysId + '". Systems: ' + sysList.map(s => s.id).join(', ') + '.');
    iso = sysId || null;
    if (iso) { const l = layers.get(iso); if (l && !l.isVisible()) l.setVisible(true); }
    for (const [id, l] of layers) { if (iso && id !== iso && !l.isVisible()) l.setVisible(true); }   // faded systems stay in the picture
    nodes.forEach(refresh); runs.forEach(refresh);
    setXray(xrayWanted || !!iso);
    app.emit('isolate', { system: iso }); return iso;
  }
  const setXrayUser = on => { xrayWanted = !!on; return setXray(xrayWanted || !!iso); };

  // ---------- trace ----------
  function trace(id) {
    const t = things.get(id); if (!t) throw new Error('No service thing "' + id + '". Use list_devices to find one.');
    const startId = t.kind === 'run' ? t.d.from : id;
    const sys = sysById.get(things.get(startId)?.system), goals = new Set(sys ? sys.sources : []);
    const prev = new Map([[startId, null]]), q = [startId]; let found = null;
    while (q.length) {
      const x = q.shift(); if (goals.has(x) && x !== startId) { found = x; break; }
      for (const p of parents.get(x) || []) if (!prev.has(p)) { prev.set(p, x); q.push(p); }
    }
    if (!found) { // no goal reachable: follow to a root
      let x = startId; const seen = new Set([x]); while ((parents.get(x) || []).length) { const p = parents.get(x).find(y => !seen.has(y)); if (!p) break; prev.set(p, x); seen.add(p); x = p; } found = x;
    }
    const path = []; for (let x = found; x != null; x = prev.get(x)) path.push(x);   // from the source down to the start
    path.reverse(); const fromStart = path.slice().reverse();                        // start ... source
    const runIds = [];
    for (let i = 0; i + 1 < fromStart.length; i++) { const a = fromStart[i], b = fromStart[i + 1]; for (const r of runs) if ((r.d.from === a && r.d.to === b) || (r.d.from === b && r.d.to === a)) runIds.push(r.id); }
    if (t.kind === 'run' && !runIds.includes(id)) runIds.unshift(id);
    return { id, path: fromStart, source: found, runs: runIds, labels: fromStart.map(x => things.get(x)?.d.label || x) };
  }
  let lastTrace = null;
  function showTrace(id) {
    const tr = trace(id); lastTrace = tr;
    setTint('trace', [...tr.path, ...tr.runs]); app.emit('trace', tr);
    const objs = [...tr.path, ...tr.runs].map(x => things.get(x)?.obj).filter(Boolean);
    for (const x of tr.path) { const l = layers.get(things.get(x)?.system); if (l && !l.isVisible()) l.setVisible(true); }
    if (app.mode === 'orbit') app.focus(objs); return tr;
  }
  const clearTrace = () => { lastTrace = null; setTint('trace', []); app.emit('trace', null); };

  // ---------- scenarios ----------
  const scenById = new Map(data.scenarios.map(s => [s.id, s]));
  const defaults = new Map(); for (const t of nodes) if (t.hasState) defaults.set(t.id, t.d.state || app.states(t.id)[0]);
  const openingDefaults = (data.openings || []).map(o => [o.guid, o.state || 'closed']);
  let active = null, baseDead = new Set();
  // what a scenario affects: not live now and not the thing switched off, and not dead anyway before it (the sensor whose plug is out by default) unless it is downstream of an `off` thing by feeds (the data lists those)
  const downOf = s => { const d = new Set(), st = [...s.off]; while (st.length) { const x = st.pop(); for (const c of children.get(x) || []) if (!d.has(c)) { d.add(c); st.push(c); } } return d; };
  const affects = (s, down) => t => !t.live && !s.off.includes(t.id) && (!baseDead.has(t.id) || down.has(t.id));
  function resetStates({ openings = true } = {}) {
    const wasBatch = app.batchChanging; app.batchChanging = true;   // the state events of a reset or of a scenario are not a person's choices (pool.js tells them apart)
    busy = true;
    try { for (const [id, s] of defaults) if (app.getState(id) !== s) app.setState(id, s); if (openings) for (const [g, s] of openingDefaults) { try { if (app.getState(g) && app.getState(g) !== s) app.setState(g, s); } catch { /* fixed windows */ } } }
    finally { busy = false; }
    if (app.structure) app.structure.clearScenario();
    cutSet.clear(); nodes.forEach(dynFor); recompute(); active = null; setTint('scen', [], null); app.batchChanging = wasBatch; app.emit('scenario', null); return true;
  }
  function applyScenario(id) {
    const s = scenById.get(id); if (!s) throw new Error('No scenario "' + id + '". Scenarios: ' + data.scenarios.map(x => x.id).join(', ') + '.');
    app.batchChanging = true;
    resetStates({ openings: false });
    baseDead = new Set([...nodes, ...runs].filter(t => !t.live).map(t => t.id));   // dead before the scenario (the sensor whose plug is out by default): not an effect of it
    if (s.kind === 'structure') {   // removing a wall, a lintel, a purlin: the structure module computes what loses its support (same result shape)
      const r = app.structure.applyScenario(id); active = r; app.batchChanging = false; return r;
    }
    // what `off` means in the data: the thing is cut, whatever its type (the closure of brick:feeds behind it is what the scenario affects); a thing with a state also goes to the one that does not do its job
    busy = true; try { for (const o of s.off) { const t = things.get(o); if (t && t.hasState) app.setState(o, OFFS(t)); if (t) cutSet.add(o); } } finally { busy = false; }
    const rv = app.reservoir; if (rv && rv.suspend) rv.suspend(true);   // the scenario's effect is what depends on the cut (the data's list); the reservoir's reserve is shown by the live state afterwards
    nodes.forEach(dynFor); recompute();
    // a redundant supply (kind `redundant-supply`): nothing downstream is lost; what CHANGES is affected: the changeover regulator and the other feeder (the reserve cylinder takes over)
    const swapped = []; for (const [node, alt] of anyOf) { const cut = [...alt].filter(a => s.off.includes(a)), rest = [...alt].filter(a => !s.off.includes(a) && things.get(a) && things.get(a).live); if (cut.length && rest.length && things.get(node) && things.get(node).live) swapped.push(node, ...rest); }
    const down = downOf(s), affected = [...new Set([...nodes.filter(affects(s, down)).map(t => t.id), ...swapped.filter(x => !s.off.includes(x))])];
    const expect = new Set(s.affected), got = new Set(affected);
    const result = { id, label: s.label, description: s.description, off: s.off, affected, affectedRuns: runs.filter(r => !r.live && (!baseDead.has(r.id) || down.has(r.id))).map(r => r.id), expected: s.affected.length, same: expect.size === got.size && [...expect].every(x => got.has(x)), sparql: s.sparql };
    active = result;
    if (rv && rv.suspend) { rv.suspend(false); recompute(); }
    const offSet = new Set(s.off);
    setTint('scen', [...affected, ...s.off, ...result.affectedRuns], i => (offSet.has(i) ? COL.scenOff : COL.scen));
    for (const x of [...affected, ...s.off]) { const l = layers.get(things.get(x)?.system); if (l && !l.isVisible()) l.setVisible(true); }
    app.batchChanging = false; app.emit('scenario', result); return result;
  }
  const byRoom = ids => { const g = {}; for (const id of ids) { const r = things.get(id)?.room || 'Outside or no room'; (g[r] = g[r] || []).push(id); } return g; };
  async function runScenarioQuery(id) {
    const s = scenById.get(id); if (!s) throw new Error('No scenario "' + id + '".');
    const { runSparql, toResult } = await import('./queries.js');
    const j = await runSparql(s.sparql);
    const base = data.base, ids = new Set(); for (const r of j.rows) { const t = String(r.thing || ''); if (t.startsWith('<' + base)) ids.add(t.slice(base.length + 1, -1)); }
    if (s.kind === 'structure') {   // the query is an approximation (everything that bears on the removed element, a superset): the exact set is the stored list
      const model = new Set(app.structure.state().unsupported.map(u => u.id)), contains = [...model].every(x => ids.has(x));
      return { graphCount: ids.size, modelCount: model.size, same: contains, approximate: true, note: 'The graph query lists everything that bears on the removed element; the exact set is the things with no path left.', result: toResult(s.label + ' (graph)', j), rows: j.rows.length, graphUrl: app.graphSource || null };
    }
    if (s.exact === false) {   // the data's `exact: false` (redundant supply): the query lists everything downstream, which a missing reserve would take along; the exact set is the stored list
      const model = new Set(s.affected);
      return { graphCount: ids.size, modelCount: model.size, same: true, approximate: true, note: 'The graph query lists everything downstream, which would be lost without a reserve; the exact set is what changes over.', result: toResult(s.label + ' (graph)', j), rows: j.rows.length, graphUrl: app.graphSource || null };
    }
    const rv = app.reservoir, held = rv && rv.suspend && rv.suspended && !rv.suspended(); if (held) { rv.suspend(true); recompute(); }   // the data's list is what depends on the cut, without the reserve
    const model = new Set(nodes.filter(affects(s, downOf(s))).map(t => t.id));
    if (held) { rv.suspend(false); recompute(); }
    const same = ids.size === model.size && [...ids].every(x => model.has(x));
    return { graphCount: ids.size, modelCount: model.size, same, result: toResult(s.label + ' (graph)', j), rows: j.rows.length, graphUrl: app.graphSource || null };
  }

  // ---------- queries over things ----------
  const info = t => {
    const d = t.d, o = { id: t.id, label: d.label, system: t.system, kind: t.kind };
    if (t.kind === 'node' && t.system === 'structure' && app.structure) { try { o.structure = app.structure.info(t.id); } catch { /* not an element */ } }
    if (t.kind === 'node') { Object.assign(o, { type: d.type, ifc: d.ifc, room: t.room, storey: d.storey, position: d.p.map(v => +v.toFixed(3)) }); if (t.hasState) { o.state = stateOf(t); o.allowed = app.states(t.id); } o.live = t.live; if (t.standby) o.standby = true; if (t.rest) o.rest = true; if (!t.live && t.why) o.why = t.why.text; }
    else { Object.assign(o, { runKind: d.kind, from: d.from, to: d.to, diameterM: d.d, live: t.live }); if (!t.live && t.why) o.why = t.why.text; }
    o.props = d.props || {};
    return o;
  };
  function find({ system, type, room, text, kind } = {}) {
    const txt = text ? String(text).toLowerCase() : null, tv = txt ? searchVariants(txt) : [], rm = room ? String(room).toLowerCase() : null;
    const pool = kind === 'runs' ? runs : kind === 'nodes' ? nodes : [...nodes, ...runs];
    return pool.filter(t => (!system || t.system === system) && (!type || t.d.type === type || t.d.kind === type) && (!rm || (t.room && t.room.toLowerCase().startsWith(rm)) || t.d.room === room) && (!txt || tv.some(v => t.d.label.toLowerCase().includes(v) || t.id.includes(v) || (lang !== 'en' && [t.d.labels && t.d.labels[lang], t.d.type && dl('nodeTypes', t.d.type, '')].some(x => x && String(x).toLowerCase().includes(v))))));
  }

  svc = {
    data, things, nodes, runs, sys: sysById, sysList, parents, children, controls, controlledBy, groupsOf, groupById, nodeById, runById, roomLabel, layers, sysGroup, report,
    GATING, INDOOR_LIGHTS, FURNITURE, lampThings, anyOf,
    isCut: id => cutSet.has(id), setCut: (id, on) => { if (on) cutSet.add(id); else cutSet.delete(id); recompute(); },   // a thing with no state that a scenario cuts (scenarios.js)
    isLive: id => { const t = things.get(id); if (!t) throw new Error('No service thing "' + id + '".'); return t.live; },
    isStandby: id => { const t = things.get(id); if (!t) throw new Error('No service thing "' + id + '".'); return !!t.standby; },   // a normally closed branch at rest (2026-12-03): not live, not a failure
    normallyClosed, wasteRequested,
    // names for the screen, in the current language (everything else here answers with the English of the data)
    names: {
      system: id => dl('systems', id, (sysById.get(id) || {}).label || String(id)),
      thing: id => { const t = things.get(id); return t ? nameOf(t) : String(id); },
      type: id => dl('nodeTypes', id, String(id)),
      state: v => dl('stateValues', v, v),
      why: id => { const t = things.get(id); if (!t || t.live) return null; return t.kind === 'run' ? (whyDisplay(t.d.to) || whyDisplay(t.d.from)) : whyDisplay(id); },
    },
    why: id => things.get(id)?.why || null, getState: stateOf, info, find, byRoom,
    setState(id, s) { const t = things.get(id); if (!t || !t.hasState) throw new Error(`"${id}" has no state to set.` + (t ? ` (${t.d.type})` : '')); app.setState(id, s); return { id, state: app.getState(id), live: t.live, why: t.why && t.why.text }; },
    toggle(id) { const t = things.get(id); if (!t || !t.hasState) throw new Error(`"${id}" has no state to toggle.`); return app.toggleState(id); },
    stateOf, recompute, refresh, retint, setTint, tints,
    trace, showTrace, clearTrace, get lastTrace() { return lastTrace; },
    scenarios: data.scenarios, applyScenario, resetStates, runScenarioQuery, byRoomOf: byRoom, get activeScenario() { return active; },
    setLayer, layerState, counts, setXray: setXrayUser, isXray: () => xray, isolate, get isolated() { return iso; },
    get xrayWanted() { return xrayWanted; },
    updateLights, driveInterior, has: id => things.has(id), batch: sb,
    outdoorLights: () => outdoorLights.map(o => ({ id: o.t.id, on: !!o.t.lit, intensity: o.pl.intensity })),
    setEnergyLive(o) { energyLive = o || null; for (const t of nodes) if (t.d.type === 'battery-storage') dynFor(t); updateFlows(); app.requestRender(); }, energyLive: () => energyLive, underState: () => ({ on: !!underOn, meshes: underMeshes.length }), sunOnArray,
    setFlowAnimation, isFlowAnimation: () => flowEnabled, flowState, setTap, tapList, setFloorLoops, floorLoopsVisible: () => loopsShown,
    thingFor: id => things.get(id),
    pickIds: () => [...things.keys()],
  };
  // The PV modules lie on the roof: they are shown when the roof element they sit on is (the Roof toggle, the storey filter, its class, hiding it by hand).
  // A section cut clips them with the rest of the services (their materials carry the same clipping planes as the roof tiles).
  const pvThings = nodes.filter(t => t.d.type === 'pv-module' && t.d.roofElement);
  const chainVisible = o => { for (; o; o = o.parent) if (o.visible === false) return false; return true; };
  const syncPv = () => { let ch = false; for (const t of pvThings) { const r = app.meshByGuid.get(t.d.roofElement), on = !r || chainVisible(r); if (t.pvShown !== on) { t.pvShown = on; t.obj.visible = on; ch = true; } } if (ch) app.requestRender(); };
  if (pvThings.length) { app.on('visibility', syncPv); syncPv(); }
  for (const ev of ['xray', 'isolate', 'section', 'trace', 'scenario']) app.on(ev, syncInWall);
  app.on('layer', syncInWall);
  // reset: taps shut (states), the flow animation as the page opens (view)
  const flowDefault = flowEnabled;
  app.registerReset('states', () => { let c = false; for (const x of tapList()) if (x.open) { setTap(x.id, false); c = true; } return c ? 'taps' : false; }, 'taps', () => tapList().filter(x => x.open).map(x => x.id));
  app.registerReset('view', () => { if (flowEnabled === flowDefault) return false; setFlowAnimation(flowDefault); return true; }, 'flow animation', () => flowEnabled);
  app.svc = svc; syncInWall();
  initThings(svc, data); initStation(svc, data); initPool(svc, data);
  try { initGas(svc, data); } catch (e) { console.warn('[building] the gas hob and the extract hood did not start', e); }   // gas-live.js: propane, burners, detectors, the hood's interlock, the kitchen air
  try { initRain(svc, data); } catch (e) { console.warn('[building] the rainwater did not start', e); }   // rain-live.js: the barrel, the diverter, the water in the downpipes
  try { initKit(svc, data); } catch (e) { console.warn('[building] the CO2 kit did not start', e); }   // kit.js: the LED that the living room's CO2 asks for, the kit's card in the inspector, app.kit
  if (data.structure) initStructure(svc, data);
  setUnder(); recompute(); nodes.forEach(dynFor); updateLights();
  outdoor();
  if (bootLights) driveInterior(true);
  return svc;
}
export const services = () => svc;
