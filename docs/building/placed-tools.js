// Instruments stuck on a surface and left there: they keep measuring at THEIR place (tools.js owns the hotbar and the registry of instruments).
//
// Placing: with an instrument in the hand T starts a preview (a green or red box where it would sit), T or a left click sticks it, Esc cancels; T (or E, or a click
// with the hand) on a placed instrument picks it up. Instruments are not used up: any number of copies up to CAP. In orbit the Measurements panel has "Place:"
// (a tool, then a click on a surface) and app.tools.place() does the same by API.
// Pose: the back on the surface (the hit normal), upright on a wall (world up projected onto the wall), facing the viewer's heading on a floor or ceiling, 3 mm off the
// surface on a small bracket (no coplanar faces), SCALE times the size in the hand so the screen can be read from the room. Fixed to a door or window leaf it
// moves with the leaf; it is hidden with its element and stays in x-ray.
// What it reads: the SAME samplers as the hand (tool-samples.js) with a context built from its pose: eye = its position 2 cm off the surface, dir = its normal.
//   air, lux, geiger, anemometer, moisture meter: at its position (the room that contains it, the weather outdoors);
//   infrared thermometer, laser level, multimeter, clamp meter, water gauge: CONTACT mode, the surface (thing) it is stuck on, written on the screen;
//   laser distance meter: along its normal to the opposite surface (a fixed gauge); flashlight: a lamp that lights what it faces; the wall scanner cannot be placed.
// The screen is the one of the hand, painted again only when its model changes. It listens to the page's events (time, weather, state, svclive, value, statevalues,
// thermal, lights, units, visibility); with nothing changing nothing is computed or drawn.
// Persistence: localStorage reteBuilding.placed (tool, pose relative to what it is stuck on, the door or window leaf, name, alarm thresholds).
// API (app.tools): place(toolId, {point, normal, element?, room?, name?}) -> {id, ...}, placed(), pickUp(id), clearPlaced(), onPlaced(fn), renamePlaced(id, name),
//   placedReading(id), setThreshold(id, {co2, tMin, tMax}), goTo(id), pickPlace(toolId) (orbit: the next click on a surface places it), event 'tool' {placed|removed|alarm, id}.
import * as THREE from 'three';
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';
import { buildModel, drawScreen, screenText } from './tool-models.js';
import * as S from './tool-samples.js';
import { roomName, elemName } from './classes.js';

const V3 = THREE.Vector3;
const KEY = "reteBuilding.placed", CAP = 24, SCALE = 2.6, REACH = 3.5, REACH_ZOOM = 15, LAMPS = 4, HIST = 300, GAP = 0.003, MIN_APART = 0.18;
const NOT_PLACEABLE = { scan: 'The wall scanner needs your hand: it cannot be stuck to a wall', hand: 'The hand cannot be stuck to a wall' };
const CONTACT = new Set(['ir', 'level', 'multi', 'clamp', 'water']);
const EVENTS = ['time', 'weather', 'state', 'svclive', 'value', 'statevalues', 'thermal', 'lights', 'units', 'visibility', 'layer', 'values'];
const list = [];   // the placed instruments
const subs = new Set();
const nf = (v, d = 1) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const isPlaced = id => typeof id === 'string' && id.startsWith('placed:');
const defOf = id => (app.tools && app.tools.defOf ? app.tools.defOf(id) : null);
const bracketMat = new THREE.MeshStandardMaterial({ color: 0x3a4048, roughness: 0.7, metalness: 0.3 });
let lampLights = 0, pend = false, saveT = 0, ghost = null, mode = null, off = [], started = false, hover = null;

// an instrument can say it cannot be stuck on a surface: register({ ..., placeable: false, notPlaceable: 'why (an English text, translated)' }) (the phone does)
const refusal = id => { if (NOT_PLACEABLE[id]) return NOT_PLACEABLE[id]; const d = defOf(id); return d && d.placeable === false ? (d.notPlaceable || 'This instrument cannot be stuck on a surface') : null; };
export const placeable = id => !refusal(id) && !!defOf(id);
export const cap = () => CAP;

// ---------- geometry of a pose ----------
function basisFor(tool, n, up) {
  if (tool === 'flash') { const Z = n.clone().negate(), X = new V3().crossVectors(up, Z).normalize(); return new THREE.Matrix4().makeBasis(X, new V3().crossVectors(Z, X).normalize(), Z); }   // the lens along the normal
  const Z = up.clone().negate(), X = new V3().crossVectors(n, Z).normalize();
  return new THREE.Matrix4().makeBasis(X, n, new V3().crossVectors(X, n).normalize());   // y = the normal (the screen faces out), the front of the model points up the wall
}
function upFor(n, heading) {
  if (Math.abs(n.z) > 0.8) { const u = new V3(heading.x, heading.y, 0); if (u.lengthSq() < 1e-6) u.set(0, 1, 0); return u.normalize(); }
  return new V3(0, 0, 1).addScaledVector(n, -n.z).normalize();
}
const heading = () => { const d = app.camera.getWorldDirection(new V3()); return new V3(d.x, d.y, 0); };
const solidHit = (o, d, far) => { const h = S.castAll(o, d, far).find(x => !isPlaced(x.pickId)); if (h) h.th = h.pickId && app.svc && app.svc.thingFor ? app.svc.thingFor(h.pickId) || null : null; return h || null; };

// the element a hit belongs to and, for a door or window leaf, the group that moves
function attachOf(hit) {
  let o = hit.object, leaf = null;   // a leaf mesh carries the guid too: the element group is the nearest Group with it
  while (o && !(o.isGroup && o.userData.guid)) o = o.parent;
  const grp = o || null;
  if (grp && hit.object.userData.moving) { for (let x = hit.object; x && x !== grp; x = x.parent) if (x.parent === grp) leaf = x; }
  return { guid: hit.guid || (grp && grp.userData.guid) || null, grp, leaf };
}

// ---------- the rules ----------
function why(tool, hit, reachOk) {
  if (refusal(tool)) return t(refusal(tool));
  if (!defOf(tool)) return t('Unknown instrument');
  if (!hit) return t('Not a surface');
  if (hit.object && hit.object.userData.role === 'glass') return t('Not on glass');
  if (!reachOk) return t('Too far: walk closer or hold the right button to zoom');
  const th = hit.th, sys = th && th.system;
  if (tool === 'multi' && !(th && (th.kind === 'node' || th.kind === 'run') && /^(electrical|safety|lighting|energy)$/.test(sys))) return t('The multimeter sticks on electrical things only: a socket, switch, light, breaker or cable');
  if (tool === 'clamp' && !(th && th.kind === 'run' && /^(electrical|safety)$/.test(sys))) return t('The clamp meter sticks on a cable run only');
  if (tool === 'water' && !(th && (/water/.test(sys || '') || sys === 'reservoir' || (th.d && th.d.props && th.d.props.waterSystem)))) return t('The water gauge sticks on a tap, valve or pipe only');
  if (list.length >= CAP) return t('Too many instruments: {n} is the most. Pick one up first', { n: CAP });
  if (tool === 'flash' && list.filter(p => p.tool === 'flash').length >= LAMPS) return t('Only {n} flashlights can be left on the wall', { n: LAMPS });
  return null;
}
function tooClose(pt, tool) { return list.some(p => p.tool === tool && !p.dying && wpose(p).pt.distanceTo(pt) < MIN_APART); }
const reachOf = () => (app.mode === 'walk' ? (app.tools && app.tools.zoomed && app.tools.zoomed() > 0.5 ? REACH_ZOOM : REACH) : 1e9);

// ---------- the world pose of a placed instrument ----------
const _m = new THREE.Matrix4();
function wpose(p) {
  p.group.updateMatrixWorld(true); _m.copy(p.group.matrixWorld);
  const e = _m.elements, flash = p.tool === 'flash';
  const n = flash ? new V3(-e[8], -e[9], -e[10]).normalize() : new V3(e[4], e[5], e[6]).normalize();
  return { pt: new V3(e[12], e[13], e[14]).addScaledVector(n, -GAP), n };
}
const ctxOf = p => {
  const { pt, n } = wpose(p), eye = pt.clone().addScaledVector(n, 0.02), c = { ray: { origin: eye, dir: n }, eye, dir: n, hit: null, state: p.st };
  if (CONTACT.has(p.tool)) c.hit = solidHit(pt.clone().addScaledVector(n, 0.05), n.clone().negate(), 0.3);
  else if (p.tool === 'laser') c.hit = solidHit(eye, n, 80);
  return c;
};

// ---------- reading, screen, history, alarm ----------
function roomOf(p) { const { pt, n } = wpose(p), r = S.roomGuidAt(pt.clone().addScaledVector(n, 0.05)); return r ? { guid: r.guid, name: roomName(r.guid, r.label) } : { guid: null, name: t('Outside') }; }
const nameOf = p => p.name || p.auto;
function renumber() {
  const groups = new Map();
  for (const p of list) { const d = defOf(p.tool), k = p.tool + '|' + p.roomName; p.base = (d ? L(d.labels) : p.tool) + ', ' + p.roomName; groups.set(k, [...(groups.get(k) || []), p]); }
  for (const g of groups.values()) g.forEach((p, i) => { p.auto = p.base + (g.length > 1 ? ' ' + (i + 1) : ''); const pk = app.pickables && p.group && app.pickables.get(p.group); if (pk) pk.meta.label = nameOf(p); });
}
function alarmOf(p, r) {
  if (p.tool !== 'air' || !r || !r.ok || r.co2 == null) return '';
  const th = p.thr;
  if (r.co2 > th.co2) return t('CO₂ above {n} ppm', { n: th.co2 });
  if (Number.isFinite(r.temp) && (r.temp < th.tMin || r.temp > th.tMax)) return t('Temperature outside {a} to {b} °C', { a: th.tMin, b: th.tMax });
  return '';
}
function measure(p) {
  const d = defOf(p.tool); if (!d) return null;
  const ctx = ctxOf(p); let r;
  try { r = d.sample(ctx); } catch (e) { r = { ok: false, big: '--', unit: '', lines: [String(e && e.message || e).slice(0, 40)], status: 'error', tag: '' }; }
  const sm = d.screen ? d.screen(r, d, ctx) : null;
  return { r, sm, ctx, d };
}
function refreshOne(p, force) {
  const m = measure(p); if (!m) return false;
  const { r, sm, d } = m, al = alarmOf(p, r), v = r && Number.isFinite(r.value) ? r.value : null;
  p.reading = r;
  if (sm) {
    if (CONTACT.has(p.tool)) { sm.lines = [t('contact probe'), ...(sm.lines || [])].slice(0, 2); sm.status = sm.status || ''; }
    if (p.tool === 'anemo' && !p.indoors) sm.status = t('10 m value of the weather');
    if (p.tool === 'laser') { sm.lines = [t('fixed gauge along its normal')]; sm.title = (sm.title || '').split(' · ')[0]; }
    sm.spark = p.hist.v.length > 2 ? p.hist.v.slice(-28) : null;
    if (al) { sm.status = '! ' + al; if (sm.rows) sm.rows = sm.rows.map((row, i) => (al.startsWith('CO') || /CO₂|ppm/.test(al) ? i === 2 : i === 0) ? [row[0], row[1], { label: al, color: '#ff4b4b' }] : row); else sm.level = { text: al, color: '#ff4b4b' }; }
  }
  const key = JSON.stringify([sm ? screenText(sm) : '', al, sm && sm.bar != null ? Math.round(sm.bar * 20) : 0]);
  const changed = key !== p.key; p.key = key; p.sm = sm;
  if (changed || force) {
    if (sm && p.screen) { drawScreen(p.screen, sm); p.screen.tex.needsUpdate = true; p.redraws++; }
    if (v != null) { const now = Date.now(), h = p.hist, n = h.v.length; if (n > 1 && now - h.t[n - 1] < 250) { h.v[n - 1] = v; h.t[n - 1] = now; h.c[n - 1] = r.co2 ?? null; } else if (!n || h.v[n - 1] !== v) { h.t.push(now); h.v.push(v); h.c.push(r.co2 ?? null); if (h.v.length > HIST) { h.t.shift(); h.v.shift(); h.c.shift(); } } }
    if (p.tool === 'flash') applyLamp(p);
  }
  if (al && al !== p.alarm) {   // once per crossing
    p.alarm = al; const msg = nameOf(p) + ': ' + al;
    try { app.log && app.log('warn', 'tool', msg, { tool: p.tool, id: p.id }); } catch { /* no log */ }
    try { app.notify && app.notify(msg, { ms: 3500 }); } catch { /* no status bar */ }
    app.emit('tool', { alarm: true, id: p.id, text: al });
  } else if (!al) p.alarm = '';
  return changed;
}
export function update(force) {
  let any = false;
  for (const p of list) if (!p.dying) { try { if (refreshOne(p, force)) any = true; } catch (e) { console.warn('[placed]', p.id, e); } }
  if (any || force) app.requestRender();
  return any;
}
const schedule = () => { if (pend || !list.length) return; pend = true; queueMicrotask(() => { pend = false; update(); }); };

// ---------- the object ----------
function lampOf(p) {
  if (!p.lamp) { p.lamp = new THREE.SpotLight(0xfff1d0, 0, 14, 0.5, 0.6, 2); p.lamp.castShadow = false; lampLights++; app.scene.add(p.lamp, p.lamp.target); }
  return p.lamp;
}
function applyLamp(p) {
  const l = lampOf(p), { pt, n } = wpose(p), on = !!p.lampOn;
  l.position.copy(pt).addScaledVector(n, 0.06); l.target.position.copy(pt).addScaledVector(n, 3); l.target.updateMatrixWorld(); l.intensity = on ? 6 : 0;
  const m = p.model && p.model.glow; if (m) m.material.color.set(on ? 0xfff4c8 : 0x6a6a55);
}
function buildGroup(p) {
  const d = defOf(p.tool), kind = typeof d.model === 'string' ? d.model : p.tool, m = buildModel(kind), G = new THREE.Group(), dev = m.group, s = SCALE * (m.scale || 1);
  G.name = 'placed-' + p.tool; dev.scale.setScalar(s);
  let plate;
  if (p.tool === 'flash') { dev.scale.setScalar(1.0); dev.position.z = -(0.004 + 0.124); plate = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 0.004), bracketMat); plate.position.z = -0.002; }   // the lens along the normal, the body on a plate
  else { dev.position.y = 0.004 + 0.018 * s; plate = new THREE.Mesh(new THREE.BoxGeometry(0.12 * SCALE, 0.004, 0.19 * SCALE), bracketMat); plate.position.y = 0.002; }
  G.add(plate, dev);
  dev.traverse(o => { if (o.isMesh) { o.castShadow = true; o.userData.placedOf = p.id; } });
  plate.castShadow = true;
  p.group = G; p.model = m; p.screen = m.screen; p.dev = dev; p.redraws = 0;
  return G;
}
function setPose(p, pt, n, up) {
  const G = p.group; G.parent && G.parent.updateMatrixWorld(true);
  const wm = basisFor(p.tool, n, up); wm.setPosition(pt.clone().addScaledVector(n, GAP));
  const par = G.parent || app.house; par.updateMatrixWorld(true);
  const local = new THREE.Matrix4().copy(par.matrixWorld).invert().multiply(wm);
  local.decompose(G.position, G.quaternion, G.scale); G.updateMatrixWorld(true);
}
function syncVisibility() {
  for (const p of list) {
    const o = p.guid ? app.meshByGuid.get(p.guid) : null; let vis = true;
    for (let x = o; x; x = x.parent) if (x.visible === false) { vis = false; break; }
    if (p.group.visible !== vis) p.group.visible = vis;
  }
  app.requestRender();
}

// ---------- saving ----------
function save() {
  clearTimeout(saveT); saveT = setTimeout(() => {
    try {
      const rows = list.filter(p => !p.dying).map(p => ({ tool: p.tool, name: p.name || '', thr: p.thr, guid: p.guid, leaf: p.leafIdx, lp: p.group.position.toArray(), lq: p.group.quaternion.toArray(), lamp: p.lampOn ? 1 : 0 }));
      if (rows.length) localStorage.setItem(KEY, JSON.stringify(rows)); else localStorage.removeItem(KEY);
    } catch { /* private window */ }
  }, 100);
}
export const saved = () => { try { const r = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(r) ? r : []; } catch { return []; } };

// ---------- placing ----------
let counter = 0;
function make(tool, hit, o = {}) {
  const p = { id: 'placed:' + (++counter), tool, name: o.name || '', thr: { co2: 1000, tMin: 18, tMax: 26, ...(o.thr || {}) }, st: {}, hist: { t: [], v: [], c: [] }, key: '', alarm: '', guid: null, leafIdx: -1, lampOn: !!o.lamp };
  buildGroup(p);
  const at = hit ? attachOf(hit) : { guid: o.guid, grp: o.guid ? app.meshByGuid.get(o.guid) : null, leaf: null };
  p.guid = at.guid || null;
  let parent = app.house;
  if (at.leaf) { parent = at.leaf; p.leafIdx = at.grp.children.indexOf(at.leaf); }
  parent.add(p.group); list.push(p);
  return p;
}
function finish(p) {
  const r = roomOf(p); p.roomName = r.name; p.roomGuid = r.guid; p.indoors = !!r.guid;
  renumber();
  app.registerPickable(p.group, p.id, { label: nameOf(p), placed: true });
  regReadings(p);
  update(true); syncVisibility(); save(); app.requestRender();
  schedule();
}
function regReadings(p) {
  if (!app.readings || !app.readings.register) { p.tries = (p.tries || 0) + 1; if (p.tries < 12) setTimeout(() => { if (!p.dying && !p.offRead && list.includes(p)) regReadings(p); }, 700); return; }   // readings.js starts after the house is interactive: a few retries at start-up only
  p.offRead = app.readings.register({ id: p.id, type: 'instrument', name: () => nameOf(p), series: () => [{ kind: 'chip', key: 'placed', label: nameOf(p), get: () => { const r = p.reading || {}, sm = p.sm; return { text: sm ? screenText(sm).slice(1, 3).join(' · ') : (r.big || '--'), tone: p.alarm ? 'bad' : 'on' }; } }] });
}
export function place(tool, pose = {}) {
  const d = defOf(tool); if (!d) throw new Error('No tool "' + tool + '".');
  if (refusal(tool)) throw new Error(refusal(tool) + '.');
  let hit = null, ok = true;
  if (pose.point) {
    const P = new V3(...pose.point);
    if (pose.normal) { const n = new V3(...pose.normal).normalize(); hit = solidHit(P.clone().addScaledVector(n, 0.05), n.clone().negate(), 0.3) || { point: P, normal: n, kind: 'house', dist: 0 }; hit.point = P; hit.normal = n; }
    else { const from = app.camera.position.clone(), dir = P.clone().sub(from).normalize(); hit = solidHit(from, dir, from.distanceTo(P) + 0.3); }
  } else if (pose.room) {
    const rm = app.roomByGuid && app.roomByGuid.get(pose.room), b = rm && rm.box;
    if (b) { const c = new V3((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, b.min.z + 1.4); let best = null; for (const v of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const h = solidHit(c, new V3(v[0], v[1], 0), 8); if (h && (!best || h.dist < best.dist)) best = h; } hit = best; }
  } else if (pose.element) {
    const o = app.meshByGuid.get(pose.element);
    if (o) { const box = new THREE.Box3().setFromObject(o), c = box.getCenter(new V3()); for (const v of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const dir = new V3(-v[0], -v[1], 0), h = solidHit(c.clone().addScaledVector(new V3(v[0], v[1], 0), 3), dir, 6); if (h && h.guid === pose.element) { hit = h; break; } } }
  }
  const why_ = why(tool, hit, true); if (why_) { notice(why_); throw new Error(why_); }
  if (tooClose(hit.point, tool)) { const m = t('Another one is already here'); notice(m); throw new Error(m); }
  const p = make(tool, hit, { name: pose.name });
  setPose(p, hit.point, hit.normal.clone().normalize(), pose.up ? new V3(...pose.up) : upFor(hit.normal, heading()));
  finish(p);
  const info = describe(p);
  for (const f of subs) { try { f(info); } catch (e) { console.warn(e); } }
  app.emit('tool', { placed: true, id: p.id });
  try { app.log && app.log('info', 'tool', t('{name} stuck on {where}', { name: nameOf(p), where: whereOf(p).surface }), { tool, id: p.id }); } catch { /* no log */ }
  return info;
}
function restore() {
  if (restore.done || !app.house) return; restore.done = true;
  for (const r of saved()) {
    if (!defOf(r.tool) || refusal(r.tool) || list.length >= CAP) continue;
    const grp = r.guid ? app.meshByGuid.get(r.guid) : null;
    const p = make(r.tool, null, { name: r.name, thr: r.thr, guid: r.guid, lamp: r.lamp });
    // make() parented it to the house: move it under its leaf when it had one
    if (grp && r.leaf >= 0 && grp.children[r.leaf]) { grp.children[r.leaf].add(p.group); p.leafIdx = r.leaf; }
    p.group.position.fromArray(r.lp); p.group.quaternion.fromArray(r.lq); p.group.updateMatrixWorld(true);
    finish(p);
  }
}

// ---------- describe / API ----------
function whereOf(p) {
  const { pt, n } = wpose(p), node = p.guid ? app.nodeByGuid.get(p.guid) : null;
  const th = p.reading && p.reading.target;
  let surface = node ? elemName(node) : t('Ground');
  if (!node) { const h = solidHit(pt.clone().addScaledVector(n, 0.05), n.clone().negate(), 0.3); if (h && h.th && app.svc) surface = app.svc.names.thing(h.th.id); else if (h && h.kind === 'ground') surface = t('Ground'); }
  void th;
  return { room: p.roomName, surface, height: +pt.z.toFixed(2), point: pt.toArray().map(v => +v.toFixed(3)), normal: n.toArray().map(v => +v.toFixed(3)) };
}
function describe(p) {
  const w = whereOf(p), r = p.reading || {}, d = defOf(p.tool);
  return { id: p.id, tool: p.tool, toolName: d ? L(d.labels) : p.tool, name: nameOf(p), room: w.room, roomId: p.roomGuid, element: p.guid, surface: w.surface, height: w.height, point: w.point, normal: w.normal, mode: CONTACT.has(p.tool) ? 'contact' : p.tool === 'laser' ? 'gauge' : 'position',
    reading: { value: r.value ?? null, big: r.big ?? '--', unit: r.unit || '', lines: r.lines || [], tag: r.tag || '', rows: r.rows || null, temp: r.temp, rh: r.rh, co2: r.co2, status: r.status || '', why: r.why }, screen: p.sm ? screenText(p.sm) : null, up: (() => { const e = p.group.matrixWorld.elements; return p.tool === 'flash' ? [e[4], e[5], e[6]] : [-e[8], -e[9], -e[10]]; })().map(v => +v.toFixed(3)), visible: p.group.visible, parentLeaf: p.leafIdx >= 0, alarm: p.alarm || '', redraws: p.redraws, history: p.hist.v.length, thresholds: { ...p.thr } };
}
export const placed = () => list.filter(p => !p.dying).map(describe);
const byId = id => list.find(p => p.id === id && !p.dying);
export const placedReading = id => { const p = byId(id); return p ? describe(p) : null; };
export const placedHistory = id => { const p = byId(id); return p ? p.hist.t.map((x, i) => [x, p.hist.v[i], p.hist.c[i]]) : null; };
export function pickUp(id) {
  const p = byId(id); if (!p) return false;
  p.dying = true;
  const done = () => {
    list.splice(list.indexOf(p), 1);
    if (p.group.parent) p.group.parent.remove(p.group);
    p.group.traverse(o => { if (o.geometry && o.geometry !== undefined) o.geometry.dispose(); if (o.material && o.material.map) o.material.map.dispose(); });
    if (p.lamp) { app.scene.remove(p.lamp, p.lamp.target); p.lamp.dispose && p.lamp.dispose(); lampLights--; p.lamp = null; }
    if (app.pickables) app.pickables.delete(p.group);
    p.offRead && p.offRead();
    if (app.selectedInfo && app.selectedInfo() && app.selectedInfo().id === id) try { app.clearSelection(); } catch { /* none */ }
    renumber(); save(); app.requestRender(); app.emit('tool', { removed: true, id });
  };
  if (reduced() || !app.addTicker) { done(); return true; }
  let k = 0; const s0 = p.group.scale.clone();
  app.addTicker(dt => { k += dt / 0.18; p.group.scale.copy(s0).multiplyScalar(Math.max(0.001, 1 - k * k)); if (k >= 1) { done(); return false; } });
  return true;
}
export function clearPlaced() { const ids = list.map(p => p.id); ids.forEach(id => { const p = byId(id); if (p) { p.dying = true; } }); const n = ids.length; ids.forEach(id => { const p = list.find(q => q.id === id); if (p) { list.splice(list.indexOf(p), 1); if (p.group.parent) p.group.parent.remove(p.group); if (p.lamp) { app.scene.remove(p.lamp, p.lamp.target); lampLights--; } if (app.pickables) app.pickables.delete(p.group); p.offRead && p.offRead(); app.emit('tool', { removed: true, id }); } }); try { localStorage.removeItem(KEY); } catch { /* none */ } app.requestRender(); return n; }
export function rename(id, name) { const p = byId(id); if (!p) return false; p.name = String(name || '').slice(0, 60); renumber(); const pk = app.pickables && app.pickables.get(p.group); if (pk) pk.meta.label = nameOf(p); save(); update(true); return nameOf(p); }
export function setThreshold(id, o) { const p = byId(id); if (!p) return false; for (const k of ['co2', 'tMin', 'tMax']) if (Number.isFinite(o[k])) p.thr[k] = o[k]; save(); update(true); return { ...p.thr }; }
export function goTo(id) {
  const p = byId(id); if (!p) return false; const { pt, n } = wpose(p);
  if (app.mode === 'walk' && app.walk && app.walk.teleport) { const q = pt.clone().addScaledVector(n, 1.2); app.walk.teleport(q.x, q.y, { yaw: Math.atan2(n.x, -n.y) + 0, pitch: 0 }); }
  else if (app.focus) app.focus(p.group);
  return true;
}
export const onPlaced = fn => { subs.add(fn); return () => subs.delete(fn); };
export function lamps() { return list.filter(p => p.tool === 'flash').map(p => ({ id: p.id, on: !!p.lampOn, intensity: p.lamp ? p.lamp.intensity : 0 })); }
export function toggleLamp(id) { const p = byId(id); if (!p || p.tool !== 'flash') return null; p.lampOn = !p.lampOn; applyLamp(p); save(); app.requestRender(); return p.lampOn; }
function notice(msg) { try { app.notify && app.notify(msg, { ms: 2600 }); } catch { /* no status bar */ } if (app.tools && app.tools.setPlaceHint) app.tools.setPlaceHint(msg, false); }

// ---------- the preview, the keys, the pick in orbit ----------
function ensureGhost() {
  if (ghost) return ghost;
  const g = new THREE.Group(), geo = new THREE.BoxGeometry(0.1 * SCALE + 0.01, 0.045, 0.16 * SCALE + 0.01);
  const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x37d67a, transparent: true, opacity: 0.28, depthWrite: false, depthTest: false, toneMapped: false }));
  const line = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0x37d67a, transparent: true, opacity: 0.95, depthTest: false, toneMapped: false }));
  fill.renderOrder = line.renderOrder = 20; g.add(fill, line); g.visible = false; g.userData.fill = fill; g.userData.line = line; app.scene.add(g); ghost = g; return g;
}
function aimNdc() {
  if (mode && mode.orbit) return mode.ndc;
  const w = app.walk && app.walk.state, r = app.renderer.domElement.getBoundingClientRect();
  if (w && w.free && w.ptr) return { x: ((w.ptr[0] - r.left) / r.width) * 2 - 1, y: -(((w.ptr[1] - r.top) / r.height) * 2 - 1) };
  return null;
}
function aimHit() {
  const r = S.ray(aimNdc() ? { ndc: aimNdc() } : {}), c = app.camera; c.updateMatrixWorld(true);
  const hit = solidHit(r.origin, r.dir, 80); return { hit, origin: r.origin, dir: r.dir };
}
export function hint(d) {
  if (!d || d.id === 'hand') return '';
  if (NOT_PLACEABLE[d.id]) return '';
  return mode ? t('T or click: stick it here · Esc: cancel') : t('T: stick to the surface');
}
function evaluate(tool) {
  const { hit, origin } = aimHit(); if (!hit) return { ok: false, reason: t('Not a surface') };
  const reachOk = hit.point.distanceTo(origin) <= reachOf();
  let reason = why(tool, hit, reachOk);
  if (!reason && tooClose(hit.point, tool)) reason = t('Another one is already here');
  return { ok: !reason, reason, hit };
}
function showGhost() {
  if (!mode) { if (ghost) ghost.visible = false; return; }
  const ev = evaluate(mode.tool), g = ensureGhost();
  mode.last = ev;
  if (!ev.hit) { g.visible = false; if (app.tools.setPlaceHint) app.tools.setPlaceHint(ev.reason, false); return; }
  const n = ev.hit.normal.clone().normalize(), up = upFor(n, heading()), m = basisFor(mode.tool, n, up);
  m.setPosition(ev.hit.point.clone().addScaledVector(n, GAP + 0.025));
  m.decompose(g.position, g.quaternion, g.scale); g.visible = true;
  const col = ev.ok ? 0x37d67a : 0xff4b4b; g.userData.fill.material.color.setHex(col); g.userData.line.material.color.setHex(col);
  if (app.tools.setPlaceHint) app.tools.setPlaceHint(ev.ok ? t('T or click: stick it here · Esc: cancel') : ev.reason, ev.ok);
}
export function startPlacing(tool, orbit = false) {
  if (!placeable(tool)) { notice(t(refusal(tool) || 'Unknown instrument')); return false; }
  mode = { tool, orbit, ndc: null }; ensureGhost(); showGhost(); app.requestRender(); return true;
}
export function stopPlacing() { mode = null; if (ghost) ghost.visible = false; if (app.tools && app.tools.setPlaceHint) app.tools.setPlaceHint('', true); app.requestRender(); }
export const placing = () => !!mode;
export function confirm() {
  if (!mode) return null;
  const ev = evaluate(mode.tool);
  if (!ev.ok) { notice(ev.reason); return { partial: true, note: ev.reason }; }
  try { const info = place(mode.tool, { point: ev.hit.point.toArray(), normal: ev.hit.normal.toArray() }); stopPlacing(); return { partial: true, note: t('Stuck: {name}', { name: info.name }), placed: info }; } catch (e) { return { partial: true, note: String(e.message) }; }
}
// the placed instrument under the aim, in reach
function aimedPlaced() {
  const r = S.ray(aimNdc() ? { ndc: aimNdc() } : {}), h = S.castAll(r.origin, r.dir, reachOf() > 100 ? 80 : reachOf()).find(x => isPlaced(x.pickId));
  return h ? h.pickId : null;
}
// T: pick up what you look at, else start (or finish) the preview of the instrument in the hand
export function onPlaceKey(tool) {
  if (mode) { const r = confirm(); return !!r; }
  const id = aimedPlaced(); if (id) { pickUp(id); return true; }
  if (!tool || tool === 'hand') { return false; }
  startPlacing(tool); return true;
}
export function onEscape() { if (mode) { stopPlacing(); return true; } return false; }
function onPointer() {
  const cv = app.renderer.domElement; let down = null;
  const moveOrbit = e => { if (!mode || !mode.orbit) return; const r = cv.getBoundingClientRect(); mode.ndc = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: -(((e.clientY - r.top) / r.height) * 2 - 1) }; showGhost(); app.requestRender(); };
  cv.addEventListener('pointermove', moveOrbit);
  cv.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY, e.button]; });
  cv.addEventListener('pointerup', e => { if (mode && mode.orbit && down && e.button === 0 && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) { moveOrbit(e); e.stopPropagation(); confirm(); } down = null; }, true);
  addEventListener('keydown', e => { if (e.key === 'Escape' && mode && mode.orbit) { stopPlacing(); } });
}
// pick up with the hand: E or a click on it (walk.js emits 'interact' with the pickable id)
function onInteract(e) { if (e && isPlaced(e.id) && app.tools && app.tools.holding && !app.tools.holding()) pickUp(e.id); }

// ---------- inspector, search, menu ----------
function sparkline(p) {
  const v = p.hist.v; if (v.length < 2) return null;
  const W = 240, H = 46, lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
  const pts = v.map((y, i) => (i / (v.length - 1) * W).toFixed(1) + ',' + (H - 4 - (y - lo) / span * (H - 8)).toFixed(1)).join(' ');
  const wrap = document.createElement('div');
  wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${t('Readings since the page opened')}"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg><small>${t('{n} points · min {a} · max {b}', { n: v.length, a: nf(lo, 1), b: nf(hi, 1) })}</small>`;
  return wrap;
}
const captionOf = p => { const r = p.reading || {}; return r.tag === 'simulated' ? t('simulated') : r.tag === 'estimated' ? t('estimated') : (p.tool === 'air' || p.tool === 'ir') && r.ok !== false ? t('thermal model, not measured') : ''; };
function infoFor(thing) {
  if (!thing || thing.kind !== 'pickable' || !isPlaced(thing.id)) return null;
  const p = byId(thing.id); if (!p) return null;
  const box = document.createElement('div'), row = (k, v) => { const d = document.createElement('div'); d.className = 'kv'; d.innerHTML = `<b>${esc(k)}</b> ${esc(v)}`; box.appendChild(d); };
  const w = whereOf(p), r = p.reading || {};
  row(t('Instrument:'), defOf(p.tool) ? L(defOf(p.tool).labels) : p.tool);
  row(t('Where:'), `${w.room} · ${w.surface} · ${nf(w.height, 2)} m`);
  row(t('Mode:'), CONTACT.has(p.tool) ? t('contact: the surface it is stuck on') : p.tool === 'laser' ? t('fixed gauge along its normal') : t('at its position'));
  row(t('Reading:'), (p.sm ? screenText(p.sm).slice(1, 4).join(' · ') : r.big) + (captionOf(p) ? ' (' + captionOf(p) + ')' : ''));
  if (p.alarm) row(t('Alarm:'), p.alarm);
  if (p.tool === 'air') row(t('Alarm thresholds:'), `CO₂ ${p.thr.co2} ppm · ${p.thr.tMin} to ${p.thr.tMax} °C`);
  const sp = sparkline(p); if (sp) { const h = document.createElement('div'); h.className = 'kv'; h.innerHTML = `<b>${esc(t('Since the page opened:'))}</b>`; h.appendChild(sp); box.appendChild(h); }
  const acts = document.createElement('div'); acts.className = 'kv';
  const btn = (label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = label; b.onclick = fn; acts.appendChild(b); };
  btn(t('Pick up'), () => pickUp(p.id));
  btn(t('Hold reading'), () => holdReading(p));
  if (app.readings && app.readings.open) btn(t('Show readings'), () => app.readings.open(p.id, {}));
  btn(t('Rename'), () => { const n = prompt(t('Name'), nameOf(p)); if (n != null) rename(p.id, n); });
  btn(t('Go to it'), () => goTo(p.id));
  if (p.tool === 'flash') btn(p.lampOn ? t('Turn off') : t('Turn on'), () => toggleLamp(p.id));
  box.appendChild(acts);
  return box;
}
function holdReading(p) {   // the reading goes to the Measurements list like a click with the instrument in the hand
  const r = p.reading || {}, txt = (p.sm ? screenText(p.sm).slice(1, 4).join(' · ') : r.big) + (r.unit && !p.sm ? ' ' + r.unit : '');
  if (app.tools && app.tools.record) app.tools.record({ tool: p.tool, toolName: nameOf(p), value: r.value ?? null, unit: r.unit || '', text: txt, point: wpose(p).pt.toArray(), where: whereOf(p).surface, room: p.roomName, tag: r.tag || '' });
  try { app.notify && app.notify(nameOf(p) + ': ' + txt, { ms: 2200 }); } catch { /* no status bar */ }
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const fold = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function menuItems(id) {
  const p = byId(id); if (!p) return [];
  return [{ id: 'pickup', label: t('Pick up'), run: () => pickUp(id) }, { id: 'hold', label: t('Hold reading'), run: () => holdReading(p) }, { id: 'readings', label: t('Show readings'), run: () => app.readings && app.readings.open(id, {}) },
    { id: 'rename', label: t('Rename'), run: () => { const n = prompt(t('Name'), nameOf(p)); if (n != null) rename(id, n); } }, { id: 'goto', label: t('Go to it'), run: () => goTo(id) }];
}

// ---------- start ----------
export function initPlaced() {
  if (started) return; started = true;
  for (const ev of EVENTS) app.on(ev, schedule);
  app.on('visibility', syncVisibility); app.on('layer', syncVisibility); app.on('state', syncVisibility);
  app.on('interact', onInteract);
  app.addBeforeRender(() => { if (mode) showGhost(); });
  if (app.renderer) onPointer();
  if (app.registerInfo) app.registerInfo(infoFor);
  if (app.registerSearch) app.registerSearch(q => { const f = fold(q); return list.filter(p => !p.dying && fold(nameOf(p)).includes(f)).map(p => ({ label: nameOf(p), tag: t('placed instrument'), run: () => { try { app.select(p.id, { focus: false }); } catch { /* not selectable */ } goTo(p.id); } })); });
  if (app.registerReset) app.registerReset('simulation', () => { for (const p of list) { p.hist.t.length = p.hist.v.length = p.hist.c.length = 0; p.alarm = ''; } return list.length ? t('{n} placed instruments kept', { n: list.length }) : false; }, 'placed instruments', () => list.length);
  if (app.contextMenu && app.contextMenu.itemsFor) {   // the menu of a placed instrument (contextmenu.js does not call this itself yet: see the report)
    const base = app.contextMenu.itemsFor;
    app.contextMenu.itemsFor = tg => { const id = typeof tg === 'string' ? tg : tg && tg.id, items = base(tg); if (isPlaced(id) && byId(id)) { const at = items.findIndex(x => x.id === 'copy'); items.splice(at < 0 ? items.length : at, 0, ...menuItems(id)); } return items; };
  }
  restore();
}
export function boot() {   // main.js: after `interactive`, only when something is saved (the hotbar and the instruments load with first person)
  if (!saved().length) return Promise.resolve(false);
  return Promise.resolve(app.loadWalk ? app.loadWalk() : null).then(() => true);
}
export const _state = () => ({ list, mode, lamps: lampLights });
