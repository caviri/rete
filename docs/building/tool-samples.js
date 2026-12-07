// What each handheld instrument reads (tools.js owns the hotbar and the hand, tool-models.js the 3D instruments and their screens).
// Every sampler is a function of the page's own models and answers one reading:
//   { ok, value, unit, big, lines[], level?: {text, color}, status, note?, tag?: 'simulated'|'estimated'|'', point?: [x,y,z], target?, ... }
// Where the page has no model for a quantity the reading says so (tag 'simulated' / 'estimated') and the rule is in `note`; nothing here
// invents a number and shows it as a measurement.
//   ray(o)            the ray of a measurement: the crosshair, or {origin, dir}, or {point} (from the eye), or {ndc}
//   cast(origin, dir, far)   first hit against the house (walls, slabs, doors, windows, fixtures) and the ground: {point, normal, dist, guid, node, pickId, th, kind}
//   SAMPLERS.<id>(ctx)       ctx = {ray, hit, eye, dir, state}
import * as THREE from 'three';
import { app } from './app.js';
import { t, fmtNum } from './i18n.js';
import { ui } from './shared.js';
import { roomName, elemName } from './classes.js';
import { castVisible } from './batch.js';

const V3 = THREE.Vector3;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const nf = (v, d = 1) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
const rc = new THREE.Raycaster();

// ---------- ray casting ----------
let solidList = null;
function solid() {
  if (solidList) return solidList;
  solidList = [];
  for (const n of app.graph.nodes) { if (n.k === 'Space' || n.c === 'IfcOpeningElement') continue; const o = app.meshByGuid.get(n.n); if (o) solidList.push(o); }
  return solidList;
}
export const resetSolid = () => { solidList = null; };
export function castAll(origin, dir, far = 80) {   // every hit, nearest first (the fixtures and the house), then the ground
  app.house.updateMatrixWorld(true);
  rc.set(origin, dir); rc.far = far; rc.camera = app.camera;   // sprites (the markers of fixtures) need the camera to be ray cast
  const list = solid().filter(o => o.visible).concat(app.pickables ? [...app.pickables.keys()] : []);
  const hits = castVisible(rc, list).filter(h => { for (let o = h.object; o; o = o.parent) if (!o.visible) return false; return !h.object.isSprite && !h.object.isLine; });
  const out = [];
  for (const h of hits) {
    let o = h.object, guid = null, pick = null, thing = null;
    while (o) { if (o.userData.pickId && !pick) pick = o.userData.pickId; if (o.userData.thingId && !thing) thing = o.userData.thingId; if (o.userData.guid) { guid = o.userData.guid; break; } o = o.parent; }
    const nrm = h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : new V3(0, 0, 1);
    if (nrm.dot(dir) > 0) nrm.negate();
    out.push({ point: h.point.clone(), normal: nrm, dist: h.distance, guid, node: guid ? app.nodeByGuid.get(guid) : null, pickId: pick || thing, kind: 'house', object: h.object });
  }
  if (dir.z < -1e-6 && origin.z > 0.001) {   // the lawn and the street: the plane z = 0
    const d = (0.001 - origin.z) / dir.z;
    if (d > 0 && d <= far) out.push({ point: origin.clone().addScaledVector(dir, d), normal: new V3(0, 0, 1), dist: d, guid: null, node: null, pickId: null, kind: 'ground' });
  }
  out.sort((a, b) => a.dist - b.dist);
  return out;
}
export function cast(origin, dir, far = 80) {
  const h = castAll(origin, dir, far)[0] || null;
  if (h) { const id = h.pickId; h.th = id && app.svc && app.svc.thingFor ? app.svc.thingFor(id) || null : null; }
  return h;
}
export function ray(o = {}) {
  const c = app.camera; c.updateMatrixWorld(true);
  const origin = o.origin ? new V3(...o.origin) : c.position.clone();
  let dir;
  if (o.dir) dir = new V3(...o.dir).normalize();
  else if (o.point) dir = new V3(...o.point).sub(origin).normalize();
  else if (o.ndc) { rc.setFromCamera(new THREE.Vector2(o.ndc.x, o.ndc.y), c); dir = rc.ray.direction.clone(); }
  else dir = c.getWorldDirection(new V3());
  return { origin, dir };
}

// ---------- the surroundings ----------
export const walkInfo = () => (app.walk && app.walk.info ? app.walk.info() : { active: false });
const sv = (id, thing) => { try { return app.statevars ? app.statevars.getValue(id, thing) : null; } catch { return null; } };
const lvl = (id, thing, v) => { try { return app.statevars ? app.statevars.levelOf(id, thing, v) : null; } catch { return null; } };
export const roomsData = () => (app.systems && app.systems.rooms) || [];
export const roomGuidAt = p => {   // the room whose box holds the point (smallest first)
  let best = null, ba = 1e9;
  app.roomByGuid.forEach(r => { const b = r.box; if (p.x >= b.min.x && p.x <= b.max.x && p.y >= b.min.y && p.y <= b.max.y && p.z >= b.min.z - 0.05 && p.z <= b.max.z + 0.05) { const a = (b.max.x - b.min.x) * (b.max.y - b.min.y); if (a < ba) { ba = a; best = r; } } });
  return best;
};
const roomLabel = r => (r ? roomName(r.guid, r.label) : t('Outside'));
export function outdoor() {   // outdoor air: the weather source when it is on, else the thermal day's own typical climate
  const w = app.weather && app.weather.active && app.weather.active() ? app.weather.now() : null;
  if (w && Number.isFinite(w.T)) return { T: w.T, RH: w.RH, wind: w.wind, windDir: w.windDir, w, src: 'weather' };
  const th = app.thermal && app.thermal.last && app.thermal.last();
  if (th && th.tOut) { const g = app.sun.get(); return { T: th.tOut[clamp(Math.round(g.time * 6), 0, th.tOut.length - 1)], RH: null, wind: null, windDir: null, w: null, src: 'thermal' }; }
  return null;
}
export const groundT = () => { const th = app.thermal && app.thermal.last && app.thermal.last(); if (th && th.tOut) { const m = th.tOut.reduce((a, v) => a + v, 0) / th.tOut.length; return 10.5 + 0.3 * (m - 10.5); } return 10.5; };
export async function ensureThermal() {
  try {
    if (!app.svc) return null;
    if (!app.thermal) await app.loadThermal();
    if (!app.thermal.last()) app.thermal.run();
    app.thermal.publish && app.thermal.publish();
  } catch (e) { console.warn('[tools] the thermal model did not start', e); }
  return app.thermal || null;
}
const units = () => ui.units === 'imperial';
export const tempBig = c => (units() ? nf(c * 9 / 5 + 32, 1) : nf(c, 1));
export const tempUnit = () => (units() ? '°F' : '°C');
const lenBig = m => (units() ? nf(m * 3.28084, 1) : nf(m, 2));
const lenUnit = () => (units() ? 'ft' : 'm');

// ---------- the infrared thermometer ----------
// Surface temperature at the crosshair. The thermal model has one air temperature per room (room-air-temperature state variable, published by
// thermal.js) and a U value per surface, so the surface is derived with the standard surface resistances of EN ISO 6946:
//   inside face   T_si = T_in - Rsi * U * (T_in - T_other)       Rsi: wall/door/window 0.13, floor 0.17, ceiling/roof 0.10 m2K/W
//   outside face  T_se = T_other + Rse * U * (T_in - T_other)    Rse 0.04 m2K/W (no sun on it: sol-air is not added)
// T_other is the outdoor air (outside), the ground temperature of the thermal model (ground), the other room's air (room) or the mean of the
// room and the outdoor air (unheated). A surface is found as the thermal surface whose plane the hit lies in and whose normal agrees with the hit.
export const RSI = { wall: 0.13, door: 0.13, window: 0.13, open: 0.13, floor: 0.17, ceiling: 0.10, roof: 0.10 }, RSE = 0.04;
export function surfaceAt(hit) {
  const th = app.systems && app.systems.thermal; if (!th || !hit || hit.kind === 'ground') return null;
  const p = hit.point, n = hit.normal; let best = null, bd = 0.08;
  for (const s of th.surfaces) {
    if (!s.polygon || !s.normal) continue;
    const sn = s.normal, a = s.polygon[0], d = Math.abs((p.x - a[0]) * sn[0] + (p.y - a[1]) * sn[1] + (p.z - a[2]) * sn[2]);
    if (d > bd || Math.abs(sn[0] * n.x + sn[1] * n.y + sn[2] * n.z) < 0.85) continue;
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (const q of s.polygon) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); z0 = Math.min(z0, q[2]); z1 = Math.max(z1, q[2]); }
    if (p.x < x0 - 0.1 || p.x > x1 + 0.1 || p.y < y0 - 0.1 || p.y > y1 + 0.1 || p.z < z0 - 0.1 || p.z > z1 + 0.1) continue;
    bd = d; best = s;
  }
  if (!best) return null;
  const sn = best.normal, facing = sn[0] * n.x + sn[1] * n.y + sn[2] * n.z;   // < 0: the viewer is in the surface's room (its inside face)
  return { s: best, face: facing < 0 ? 'in' : 'out' };
}
export function surfaceTemp(s, face) {
  const Tin = sv('room-air-temperature', s.room), o = outdoor(); if (!Number.isFinite(Tin) || !o) return null;
  let To;
  if (s.boundary === 'outside') To = o.T; else if (s.boundary === 'ground') To = groundT();
  else if (s.boundary === 'unheated') To = (Tin + o.T) / 2;
  else { const T2 = sv('room-air-temperature', s.otherRoom); To = Number.isFinite(T2) ? T2 : Tin; }
  const U = s.uValue, rsi = RSI[s.kind] ?? 0.13;
  const T = face === 'in' || s.boundary === 'room' || s.boundary === 'open' ? Tin - rsi * U * (Tin - To) : To + RSE * U * (Tin - To);
  return { T, Tin, To, U, rsi, face };
}
const thingTemperature = th => {   // a device that carries a temperature in the data
  const d = th.d, p = d.props || {};
  if (p.targetTemperatureC != null && th.live) return { T: p.targetTemperatureC, what: t('set point of the water heater (data)') };
  return null;
};
function irSample(c) {
  const h = c.hit, o = outdoor(), r = { ok: true, unit: tempUnit(), tag: '', emissivity: 0.95 };
  if (!o) return { ok: false, big: '--', unit: tempUnit(), lines: [t('no thermal model')], status: t('Start the thermal model'), tag: '' };
  if (!h) {
    r.value = o.T; r.big = tempBig(o.T); r.status = t('sky: outdoor air'); r.lines = [t('Outdoor air temperature from the weather')]; r.target = { id: 'sky', name: t('Sky') };
    return r;
  }
  r.point = h.point.toArray(); r.dist = h.dist;
  const th = h.th, tt = th ? thingTemperature(th) : null;
  if (th && tt) { r.value = tt.T; r.big = tempBig(tt.T); r.status = app.svc.names.thing(th.id); r.lines = [tt.what]; r.target = { id: th.id, name: r.status, room: th.room }; return r; }
  // a device that is warm while it runs (the lit stove and its flue, a lamp that is on, the television): the same value the thermal camera paints (deviceSurfaceTemp),
  // a stated typical figure, not a measurement. A device that is off or not warm by nature falls through to the room air below.
  if (th) {
    let dv = null; try { dv = deviceSurfaceTemp(th); } catch { dv = null; }
    if (dv && dv.kind !== 'ambient' && Number.isFinite(dv.T)) {
      r.value = dv.T; r.big = tempBig(dv.T); r.status = app.svc.names.thing(th.id); r.target = { id: th.id, name: r.status, room: th.room }; r.device = dv.kind;
      if (dv.kind === 'typical') { r.lines = [t('Typical value for this kind of device while it runs, not a measurement')]; r.tag = 'estimated'; } else r.lines = [t('Temperature from the data')];
      return r;
    }
  }
  const sf = surfaceAt(h);
  if (sf) {
    const st = surfaceTemp(sf.s, sf.face);
    if (st) {
      r.value = st.T; r.big = tempBig(st.T);
      const el = h.node ? elemName(h.node) : sf.s.kind;
      r.status = el; r.lines = [(sf.face === 'in' ? t('inside face') : t('outside face')) + ' · U ' + nf(st.U, 2) + ' W/m²K', t('air {a}  other side {b}', { a: tempBig(st.Tin) + tempUnit(), b: tempBig(st.To) + tempUnit() })];
      r.target = { id: h.guid || sf.s.id, name: el, room: roomLabel(app.roomByGuid.get(sf.s.room)), surface: sf.s.id }; r.surface = { id: sf.s.id, face: sf.face, ...st };
      r.note = t('Surface temperature derived from the room air, U and Rsi/Rse (EN ISO 6946); emissivity 0.95');
      return r;
    }
  }
  if (h.kind === 'ground') { r.value = o.T; r.big = tempBig(o.T); r.status = t('ground'); r.lines = [t('No ground surface model: outdoor air shown')]; r.target = { id: 'ground', name: t('Ground') }; r.tag = 'estimated'; return r; }
  const rm = roomGuidAt(h.point.clone().addScaledVector(h.normal, 0.05)), T = rm ? sv('room-air-temperature', rm.guid) : o.T;
  r.value = T; r.big = tempBig(T); r.status = th ? app.svc.names.thing(th.id) : h.node ? elemName(h.node) : t('Surface');
  r.lines = [th ? t('No temperature in the data: room air shown') : t('Room air near the surface')]; r.tag = 'estimated';
  r.target = { id: h.pickId || h.guid || '', name: r.status, room: roomLabel(rm) };
  return r;
}

// ---------- the air quality meter ----------
// Where you stand. Indoors: the room's state variables room-air-temperature, room-relative-humidity and room-co2 (app.statevars) with their levels.
// Outdoors: the weather's temperature and humidity; CO2 is an outdoor baseline of 420 ppm, an assumption (the page has no outdoor CO2 data).
export const CO2_OUTDOOR = 420;
function airSample(c) {
  const e = c.eye, rm = roomGuidAt(new V3(e.x, e.y, Math.min(e.z, 2.3))), o = outdoor();
  const r = { ok: true, unit: tempUnit(), tag: '', lines: [] };
  if (rm) {
    const T = sv('room-air-temperature', rm.guid), RH = sv('room-relative-humidity', rm.guid), C = sv('room-co2', rm.guid);
    if (!Number.isFinite(T)) return { ok: false, big: '--', unit: tempUnit(), lines: [t('no state variables')], status: roomLabel(rm), tag: '' };
    const lt = lvl('room-air-temperature', rm.guid), lh = lvl('room-relative-humidity', rm.guid), lc = lvl('room-co2', rm.guid);
    Object.assign(r, { value: T, big: tempBig(T), temp: T, rh: RH, co2: C, level: lt ? { text: lt.label, color: lt.color } : null, status: roomLabel(rm), target: { id: rm.guid, name: roomLabel(rm), room: roomLabel(rm) } });
    r.rows = [[t('Temperature'), tempBig(T) + ' ' + tempUnit(), lt], [t('Humidity'), nf(RH, 0) + ' %', lh], ['CO₂', nf(C, 0) + ' ppm', lc]];
    r.lines = r.rows.map(x => x[0] + ' ' + x[1] + (x[2] ? ' · ' + x[2].label : ''));
    r.note = t('From the room state variables (app.statevars)');
    return r;
  }
  if (!o) return { ok: false, big: '--', unit: tempUnit(), lines: [t('no weather')], status: t('Outside'), tag: '' };
  const lc = lvl('room-co2', roomsData()[0] && roomsData()[0].guid, CO2_OUTDOOR);
  Object.assign(r, { value: o.T, big: tempBig(o.T), temp: o.T, rh: o.RH, co2: CO2_OUTDOOR, status: t('Outside'), tag: 'estimated', target: { id: 'outside', name: t('Outside'), room: t('Outside') } });
  r.rows = [[t('Temperature'), tempBig(o.T) + ' ' + tempUnit(), null], [t('Humidity'), o.RH != null ? nf(o.RH, 0) + ' %' : '--', null], ['CO₂', CO2_OUTDOOR + ' ppm', lc]];
  r.lines = r.rows.map(x => x[0] + ' ' + x[1]); r.note = t('Outdoors: weather temperature and humidity; CO₂ {n} ppm is an assumed outdoor baseline', { n: CO2_OUTDOOR });
  return r;
}

// ---------- the laser distance meter ----------
// The distance from the eye to the first surface along the crosshair ray (the house and the ground), no reach limit.
function laserSample(c) {
  const h = c.hit;
  if (!h) return { ok: true, value: null, big: '--', unit: lenUnit(), lines: [t('no target')], status: t('Out of range'), tag: '' };
  return { ok: true, value: h.dist, big: lenBig(h.dist), unit: lenUnit(), lines: [], status: h.node ? elemName(h.node) : h.th ? app.svc.names.thing(h.th.id) : h.kind === 'ground' ? t('Ground') : t('Surface'), point: h.point.toArray(), dist: h.dist, tag: '',
    target: { id: h.pickId || h.guid || 'ground', name: h.node ? elemName(h.node) : h.th ? app.svc.names.thing(h.th.id) : t('Ground'), room: roomLabel(roomGuidAt(h.point.clone().addScaledVector(h.normal, 0.05))) } };
}
export function heightWidth(eye, dir) {   // up + down through the eye, and along the heading both ways
  const d = (v, far = 40) => { const h = cast(eye, v, far); return h ? h.dist : null; };
  const up = d(new V3(0, 0, 1)), dn = d(new V3(0, 0, -1)), hd = new V3(dir.x, dir.y, 0).normalize(), right = new V3(hd.y, -hd.x, 0);
  const l = d(right.clone().negate()), r = d(right);
  return { height: up != null && dn != null ? up + dn : null, width: l != null && r != null ? l + r : null, up, down: dn };
}

// ---------- the lux meter ----------
// Illuminance on a plane that faces where you look, at the device. Estimated, not measured:
//   daylight outdoors  E = 110 lm/W * [ DNI * max(0, n.s) * (1 if the ray to the sun is free) + DHI * (1 + n_z)/2 + 0.2 * GHI * (1 - n_z)/2 ]
//                      (DNI, DHI, GHI from the weather source, else the clear sky of thermal.js; n the sensor normal, s the sun direction)
//   daylight indoors   E = DHI_h * 110 lm/W * DF,  DF = Aw * 0.65 * 0.9 / (A_total * (1 - 0.5^2))   (BRE average daylight factor; Aw the glazing of the room)
//   interior lights    E = 1.3 * sum over the lit lights of the room of (P * 100 lm/W / 4 pi) * max(0, n . r) / d^2   (isotropic; 1.3 room factor)
export const EFFICACY_SUN = 110, EFFICACY_LED = 100;
export function sunLight() {
  const g = app.sun.get(), o = outdoor(); let dni = 0, dhi = 0, ghi = 0;
  if (g.elevation > 0.2) {
    if (o && o.w) { dni = o.w.DNI || 0; dhi = o.w.DHI || 0; ghi = o.w.GHI || 0; }
    else if (app.thermal && app.thermal.clearSky) { const c = app.thermal.clearSky(g.date, g.elevation); dni = c.dni; dhi = c.dhi; ghi = c.ghi; }
  }
  return { dni, dhi, ghi, dir: g.direction, elevation: g.elevation };
}
export function luxAt(p, n, roomRec) {
  const s = sunLight(); let direct = 0, diffuse = 0, interior = 0, indoors = !!roomRec;
  if (!indoors) {
    const cs = Math.max(0, n.dot(s.dir)), lit = cs > 0 && s.elevation > 0 && !cast(p.clone().addScaledVector(s.dir, 0.05), s.dir, 120);
    direct = EFFICACY_SUN * s.dni * cs * (lit ? 1 : 0); diffuse = EFFICACY_SUN * (s.dhi * (1 + n.z) / 2 + 0.2 * s.ghi * (1 - n.z) / 2);
  } else {
    const th = app.systems && app.systems.thermal, rd = roomsData().find(r => r.guid === roomRec.guid);
    if (th && rd) {
      // a window behind closed façade shutters lets 15 % through (the thermal model's SHUTTER_K, simulated), the roof window its blind's solar factor of the data
      const winLight = x => { let k = 1; try { const lab = (app.nodeByGuid.get(x.element) || {}).l, sh = app.facade && app.facade.shutters ? app.facade.shutters().find(s => s.window === lab) : null; if (sh && sh.closed) k *= 0.15; const b = x.tiltedWindow && app.systems.roofWindow && app.systems.roofWindow.blind; if (b && b.solarFactor) { const f = b.solarFactor[app.getState(b.node)]; if (typeof f === 'number') k *= f; } } catch { /* as it is */ } return k; };
      const aw = th.surfaces.filter(x => x.room === rd.guid && x.kind === 'window').reduce((a, x) => a + x.areaM2 * winLight(x), 0), at = th.surfaces.filter(x => x.room === rd.guid).reduce((a, x) => a + x.areaM2, 0) || 1;
      diffuse = EFFICACY_SUN * s.dhi * (aw * 0.65 * 0.9 / (at * 0.75));
    }
    if (app.svc) for (const l of app.svc.nodes) {
      if (l.system !== 'lighting' || !/^light/.test(l.d.type) || !l.lit || l.d.room !== roomRec.guid) continue;
      const P = (l.d.props && l.d.props.powerW) || 0, q = new V3(...l.d.p), r = q.clone().sub(p), d = Math.max(0.15, r.length());
      interior += 1.3 * (P * EFFICACY_LED / (4 * Math.PI)) * Math.max(0, n.dot(r.normalize())) / (d * d);
    }
  }
  return { lux: direct + diffuse + interior, direct, diffuse, interior, indoors };
}
function luxSample(c) {
  const p = c.eye.clone().addScaledVector(c.dir, 0.15), rm = roomGuidAt(new V3(c.eye.x, c.eye.y, Math.min(c.eye.z, 2.3))), L = luxAt(p, c.dir, rm);
  const lv = rm ? lvl('room-illuminance', rm.guid, L.lux) : null;
  return { ok: true, value: L.lux, big: L.lux >= 1000 ? nf(L.lux, 0) : L.lux >= 100 ? nf(L.lux, 0) : nf(L.lux, 1), unit: 'lx', tag: 'estimated', level: lv ? { text: lv.label, color: lv.color } : null, parts: L,
    status: rm ? roomLabel(rm) : t('Outside'), lines: [t('sun {a}  sky {b}  lamps {c}', { a: nf(L.direct, 0), b: nf(L.diffuse, 0), c: nf(L.interior, 0) })],
    note: t('Estimated: sun and sky model, lamp power at 100 lm/W, inverse square; not a measurement'), target: { id: rm ? rm.guid : 'outside', name: rm ? roomLabel(rm) : t('Outside'), room: roomLabel(rm) }, point: p.toArray() };
}

// ---------- the multimeter ----------
// An electrical thing under the crosshair: socket, switch, light, breaker, junction, a cable run. Voltage is 230 V when the thing is live in the
// supply logic of the page (app.svc: every thing upstream is on), else 0 V and the reason is the page's own `why`. The breaker and RCD are the
// first ones on the trace to the source. Current I = P / 230 V from the data's rated power while the thing is on. PV: the energy model's power now.
const ELEC = new Set(['electrical', 'safety', 'lighting', 'energy']);
export function circuitOf(id) {
  try {
    const tr = app.svc.trace(id), nodes = tr.path.map(x => app.svc.things.get(x)).filter(Boolean);
    const br = nodes.find(n => n.d.type === 'breaker' && !(n.d.props && n.d.props.main)), rcd = nodes.find(n => n.d.type === 'rcd');
    return { breaker: br ? br.d : null, rcd: rcd ? rcd.d : null, path: tr.path };
  } catch { return { breaker: null, rcd: null, path: [] }; }
}
export const NOM_V = 230;
function multiSample(c) {
  const h = c.hit, th = h && h.th;
  const none = (status, lines) => ({ ok: true, value: null, big: '--', unit: 'V', lines: lines || [], status, tag: '' });
  if (!app.svc) return none(t('no services layer'));
  if (!th) return none(h ? t('Aim at an electrical thing') : t('no target'), [t('socket, switch, light, breaker, cable')]);
  const d = th.d, name = app.svc.names.thing(th.id), r = { ok: true, unit: 'V', tag: '', point: h.point.toArray(), target: { id: th.id, name, room: th.room } };
  r.status = name;
  if (th.kind === 'node' && /^pv-module$/.test(d.type)) {
    const en = app.energy && app.energy.current ? app.energy.current() : null;
    if (!en) { r.value = null; r.big = '--'; r.lines = [t('Open the Energy tab to start the energy model')]; return r; }
    const mods = app.svc.nodes.filter(n => n.d.type === 'pv-module' && n.d.string === d.string), all = app.svc.nodes.filter(n => n.d.type === 'pv-module'), peak = x => x.reduce((a, n) => a + n.d.props.peakW, 0);
    const P = en.pvW * peak(mods) / peak(all), V = 37 * mods.length, I = V > 0 ? P / V : 0;
    Object.assign(r, { value: V, big: nf(V, 0), unit: 'V DC', lines: [t('{p} W · {i} A (string {s})', { p: nf(P, 0), i: nf(I, 1), s: d.string }), t('modules {n} × 37 V assumed')], tag: 'estimated', mode: 'dc', power: P, current: I });
    r.lines[1] = t('modules {n} × 37 V assumed', { n: mods.length }); r.note = t('PV power now from the energy model, split by peak power; Vmp 37 V per module is an assumption'); return r;
  }
  const sys = th.system;
  if (!ELEC.has(sys) && !/water|heat|drain|vent|cool/.test(sys)) return none(name);
  if (/water|heating|drain|ventilation|cooling/.test(sys) && !/pump|unit|heater|hood|ac-|floor-loop|hrv/.test(d.type || '')) return { ok: true, value: null, big: '--', unit: '', lines: [t('Not electrical')], status: name, tag: '', target: r.target, point: r.point };
  const live = th.live, wy = !live ? (app.svc.names.why(th.id) || th.why) : null, why = wy ? (typeof wy === 'string' ? wy : wy.text || '') : '', cc = circuitOf(th.id);
  r.value = live ? NOM_V : 0; r.big = nf(r.value, 0); r.live = live; r.why = why; r.breaker = cc.breaker ? cc.breaker.id : null; r.rcd = cc.rcd ? cc.rcd.id : null;
  const lines = [];
  if (cc.breaker) { const p = cc.breaker.props || {}; lines.push(t('{c} · breaker {k}{a} A', { c: p.circuit || cc.breaker.id, k: p.curve || '', a: p.ratingA })); }
  if (!live) lines.push(why || t('no voltage'));
  else if (th.kind === 'node') {
    const st = app.getState ? app.getState(th.id) : null, P = (d.props && d.props.powerW) || 0;
    if (d.type === 'switch') { r.unit = ''; r.value = st === 'on' ? 0 : NOM_V; r.big = st === 'on' ? t('is closed') : t('is open'); r.mode = 'continuity'; lines.unshift(t('Continuity: {s}', { s: st === 'on' ? t('is closed') : t('is open') })); }
    else if (d.type === 'breaker') { r.mode = 'state'; lines.unshift(t('Breaker {s}', { s: st === 'on' ? t('is on') : t('is off') })); }
    else if (P && (/^light/.test(d.type) ? !!th.lit : true)) { const I = P / NOM_V; r.current = I; r.power = P; lines.push(t('{p} W · {i} A (rated, data)', { p: nf(P, 0), i: nf(I, 2) })); }
    else if (P) lines.push(t('rated {p} W · off', { p: nf(P, 0) }));
  }
  r.lines = lines; r.note = t('230 V when live in the supply logic of the page; I = P / 230 V from the rated power of the data');
  return r;
}

// ---------- the wall scanner ----------
// What lies inside the wall, floor or ceiling near the aim point: every in-wall run (cable, pipe, duct) of the services data whose polyline passes
// within SCAN_R of the point, plus the underfloor loops under it and the structural members (lintels, ring beams, posts) within the radius.
// The hit's plane gives the section's axes (u along the wall, v up or along it) and the depth of each point below the face.
export const SCAN_R = 0.45;
export function segDist(p, a, b) {
  const ab = b.clone().sub(a), l2 = ab.lengthSq(), tt = l2 ? clamp(p.clone().sub(a).dot(ab) / l2, 0, 1) : 0;
  return p.distanceTo(a.clone().addScaledVector(ab, tt));
}
export const polyDist = (p, pts) => { let m = 1e9; for (let i = 0; i + 1 < pts.length; i++) m = Math.min(m, segDist(p, pts[i], pts[i + 1])); return m; };
export function scanAt(point, normal) {
  const out = { runs: [], members: [], loops: [] };
  if (!app.svc) return out;
  const p = point;
  for (const th of app.svc.runs) {
    const pts = th.d.path.map(q => new V3(...q)); if (pts.length < 2) continue;
    const m = polyDist(p, pts); if (m > SCAN_R) continue;
    const props = th.d.props || {}, lay = props.laying;
    out.runs.push({ id: th.id, system: th.system, kind: th.d.kind, live: th.live, d: th.d.d || 0.012, dist: m, name: app.svc.names.thing(th.id), inWall: !(lay === 'overhead' || lay === 'buried' || lay === 'in-pit' || lay === 'surface' || props.embedded === false), pts });
  }
  out.runs.sort((a, b) => a.dist - b.dist || (a.id < b.id ? -1 : 1));
  for (const th of app.svc.nodes) {
    const d = th.d;
    if (d.type === 'floor-loop' && d.size && d.dir) {
      const a = Math.atan2(d.dir[1], d.dir[0]), dx = p.x - d.p[0], dy = p.y - d.p[1], lx = dx * Math.cos(a) + dy * Math.sin(a), ly = -dx * Math.sin(a) + dy * Math.cos(a);
      if (Math.abs(lx) <= d.size[1] / 2 + SCAN_R / 2 && Math.abs(ly) <= d.size[0] / 2 + SCAN_R / 2 && Math.abs(p.z - d.p[2]) <= 0.35) out.loops.push({ id: th.id, live: th.live, name: app.svc.names.thing(th.id), depth: Math.abs(p.z - d.p[2]) });
    } else if (th.system === 'structure' && d.p && !d.corners) {
      const m = p.distanceTo(new V3(...d.p));
      if (m <= SCAN_R && /^(lintel|wall-head|ring-beam|post|trimmer|collar-tie|bracing)$/.test(d.type)) out.members.push({ id: th.id, type: d.type, dist: m, name: app.svc.names.thing(th.id), p: d.p });
    }
  }
  out.members.sort((a, b) => a.dist - b.dist);
  return out;
}
export const SCAN_COLOR = (r, dim) => {
  if (r.system === 'electrical' || r.system === 'safety' || r.system === 'lighting') return r.live ? '#ff4b4b' : '#8a8f99';
  if (r.system === 'water-cold') return '#3b8cff'; if (r.system === 'water-hot') return '#ff8a3b'; if (r.system === 'heating') return '#ffb020';
  if (r.system === 'drainage') return '#b07a4a'; if (r.system === 'network') return '#35c26a'; if (r.system === 'ventilation') return '#9bb0c4';
  return dim || '#c0c8d4';
};
function scanSample(c) {
  const h = c.hit;
  if (!h) return { ok: true, value: null, big: '--', unit: '', lines: [t('no target')], status: t('Aim at a wall, floor or ceiling'), tag: '', scan: null };
  const sc = scanAt(h.point, h.normal), n = sc.runs.length + sc.loops.length + sc.members.length;
  const live = sc.runs.filter(r => (r.system === 'electrical' || r.system === 'safety' || r.system === 'lighting') && r.live).length;
  return { ok: true, value: n, big: String(n), unit: t('inside'), lines: [], status: h.node ? elemName(h.node) : h.kind === 'ground' ? t('Ground') : t('Surface'), tag: '', scan: { ...sc, point: h.point.toArray(), normal: h.normal.toArray() }, live, point: h.point.toArray(), dist: h.dist,
    target: { id: h.guid || h.pickId || 'ground', name: h.node ? elemName(h.node) : t('Surface'), room: roomLabel(roomGuidAt(h.point.clone().addScaledVector(h.normal, 0.05))) },
    note: t('Runs of the services data within {r} m of the point; live cable red, water blue', { r: SCAN_R }) };
}

// ---------- the Geiger counter (simulated) ----------
// There is no radiation data in the model: a SIMULATED natural background. Rule: 0.10 uSv/h outdoors; indoors x1.25 on the ground floor (slab and
// masonry: radon, building materials), x1.0 upstairs, plus up to +25 % within 0.5 m of masonry and concrete (exp(-d/0.5 m)); then Poisson counting
// noise on a 60 s window at 150 counts per minute per uSv/h. setRadiationModel(fn) replaces the dose rate (fn({indoors, storey, nearM, point}) -> uSv/h).
export const GEIGER = { base: 0.10, groundFloor: 1.25, nearMax: 0.25, nearScale: 0.5, cpmPerUsv: 150 };
let radModel = null;
export const setRadiationModel = fn => { radModel = typeof fn === 'function' ? fn : null; };
export function expectedDose(eye) {
  const rm = roomGuidAt(new V3(eye.x, eye.y, Math.min(eye.z, 2.3))), indoors = !!rm;
  let near = 99;
  if (indoors) for (const v of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) { const h = cast(eye, new V3(...v), 3); if (h && h.dist < near) near = h.dist; }
  const storey = rm ? rm.storey : 0;
  if (radModel) { try { const v = radModel({ indoors, storey, nearM: near, point: eye.toArray() }); if (Number.isFinite(v)) return { dose: v, indoors, near, custom: true }; } catch { /* the hook failed: the rule */ } }
  const f = indoors ? (storey === 0 ? GEIGER.groundFloor : 1) * (1 + GEIGER.nearMax * Math.exp(-near / GEIGER.nearScale)) : 1;
  return { dose: GEIGER.base * f, indoors, near, custom: false };
}
const poisson = l => { if (l > 40) { const u = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()); return Math.max(0, Math.round(l + Math.sqrt(l) * u)); } let L = Math.exp(-l), k = 0, p = 1; do { k++; p *= Math.random(); } while (p > L); return k - 1; };
export function geigerSample(c) {
  const e = expectedDose(c.eye), cpm = poisson(e.dose * GEIGER.cpmPerUsv), dose = cpm / GEIGER.cpmPerUsv;
  return { ok: true, value: dose, big: nf(dose, 2), unit: 'µSv/h', cpm, expected: e.dose, tag: 'simulated', lines: [nf(cpm, 0) + ' cpm'], status: t('simulated: natural background'), indoors: e.indoors, near: e.near,
    note: t('Simulated: natural background {b} µSv/h, ×{f} on the ground floor, up to +{n} % near masonry, Poisson noise; the page has no radiation data', { b: nf(GEIGER.base, 2), f: nf(GEIGER.groundFloor, 2), n: nf(GEIGER.nearMax * 100, 0) }),
    point: c.eye.toArray(), target: { id: 'background', name: t('Natural background'), room: roomLabel(roomGuidAt(new V3(c.eye.x, c.eye.y, Math.min(c.eye.z, 2.3)))) } };
}

// ---------- extra instruments (second page) ----------
function anemoSample(c) {
  const rm = roomGuidAt(new V3(c.eye.x, c.eye.y, Math.min(c.eye.z, 2.3))), o = outdoor();
  if (rm) return { ok: true, value: 0, big: '0.0', unit: 'm/s', lines: [t('indoors: still air')], status: roomLabel(rm), tag: 'estimated', note: t('Indoors the air is taken as still (no airflow model)') };
  if (!o || o.wind == null) return { ok: false, big: '--', unit: 'm/s', lines: [t('no weather')], status: t('Outside'), tag: '' };
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  // the weather's wind is at 10 m: at the hand it is less, by the log profile the garden station uses (station.js heightFactor, roughness length 0.03 m)
  const gz = app.groundZ ? app.groundZ(c.eye.x, c.eye.y) : 0, h = clamp(c.eye.z - 0.15 - gz, 0.3, 10);
  const k = app.station && app.station.heightFactor ? app.station.heightFactor(h) : Math.log(h / 0.03) / Math.log(10 / 0.03), u = o.wind * k;
  return { ok: true, value: u, big: nf(u, 1), unit: 'm/s', lines: [t('from {d} ({a}°)', { d: dirs[Math.round(o.windDir / 45) % 8], a: nf(o.windDir, 0) }), t('at {h} m: {k} of the wind at 10 m', { h: nf(h, 1), k: nf(k, 2) })], status: t('Outside'), tag: 'estimated', note: t('Wind of the weather source, brought down from 10 m to the height of the instrument (log profile)'), wind10: o.wind, heightM: +h.toFixed(2), heightFactor: +k.toFixed(3) };
}
function levelSample(c) {
  const h = c.hit; if (!h) return { ok: true, value: null, big: '--', unit: '°', lines: [t('no target')], status: t('no target'), tag: '' };
  const n = h.normal, tilt = Math.acos(clamp(Math.abs(n.z), 0, 1)) * 180 / Math.PI;
  const vertical = Math.abs(n.z) < 0.5, dev = vertical ? Math.abs(90 - tilt) : Math.min(tilt, 180 - tilt);
  return { ok: true, value: dev, big: nf(dev, 1), unit: '°', lines: [vertical ? t('wall: out of plumb') : t('floor or ceiling: out of level')], status: h.node ? elemName(h.node) : t('Surface'), tag: '', point: h.point.toArray(), normal: n.toArray() };
}
function clampSample(c) {
  const h = c.hit, th = h && h.th; if (!th || th.kind !== 'run' || !/^(electrical|safety)$/.test(th.system)) return { ok: true, value: null, big: '--', unit: 'A', lines: [t('Aim at a cable run')], status: h ? t('not a cable') : t('no target'), tag: '' };
  const live = th.live; let I = 0;
  if (live) for (const n of app.svc.nodes) { const P = n.d.props && n.d.props.powerW; if (P && n.live && (n.d.type === 'socket-appliance' || (/^light/.test(n.d.type) && n.lit))) { try { if (app.svc.trace(n.id).runs.includes(th.id)) I += P / NOM_V; } catch { /* no trace */ } } }
  return { ok: true, value: I, big: nf(I, 2), unit: 'A', lines: [live ? t('sum of the lit lights and appliance sockets downstream (rated)') : t('no voltage')], status: app.svc.names.thing(th.id), tag: 'estimated', point: h.point.toArray(), target: { id: th.id, name: app.svc.names.thing(th.id), room: '' } };
}
// a water thing: the system id says water, or the data says so (the house water reservoir's system `reservoir`: props.waterSystem on every node of the set)
const isWater = th => /water/.test(th.system || '') || !!(th.d && th.d.props && th.d.props.waterSystem) || th.system === 'reservoir';
function waterSample(c) {
  const h = c.hit, th = h && h.th;
  { const g = th && app.poolDrain ? app.poolDrain.gauge(th.id) : null;   // the pool draining plant (pool-drain.js): the flow in a pipe, valve or pump of it and at the auto-fill valve, simulated
    if (g) return { ok: true, value: g.value, big: g.big, unit: g.unit, lines: g.lines, status: app.svc.names.thing(th.id), tag: 'simulated', point: h.point.toArray(), target: { id: th.id, name: app.svc.names.thing(th.id), room: th.room || '' } }; }
 { const g = th && app.reservoir ? app.reservoir.gauge(th.id) : null;   // the house water reservoir (reservoir.js): level, flow, pressure, simulated
    if (g) return { ok: true, value: g.value, big: g.big, unit: g.unit, lines: g.lines, status: app.svc.names.thing(th.id), tag: 'simulated', point: h.point.toArray(), target: { id: th.id, name: app.svc.names.thing(th.id), room: th.room || '' } }; }
 if (!th || !isWater(th)) return { ok: true, value: null, big: '--', unit: '', lines: [t('Aim at a tap, valve or pipe')], status: h ? t('not water') : t('no target'), tag: '' };
  const st = app.getState ? app.getState(th.id) : null, flow = th.live && (th.kind === 'run' || st === 'open' || st == null);
  return { ok: true, value: flow ? 1 : 0, big: st ? (st === 'open' ? t('is open') : t('is closed')) : (flow ? t('flow') : t('no flow')), unit: '', lines: [flow ? t('water can flow') : th.live ? t('no flow') : t('no supply'), t('pressure is not modelled')], status: app.svc.names.thing(th.id), tag: '', point: h.point.toArray(), target: { id: th.id, name: app.svc.names.thing(th.id), room: th.room || '' } };
}
function moistSample(c) {
  const rm = roomGuidAt(new V3(c.eye.x, c.eye.y, Math.min(c.eye.z, 2.3))), g = app.weather && app.weather.ground ? app.weather.ground() : null;
  if (rm) return { ok: true, value: 0, big: t('dry'), unit: '', lines: [t('Indoors: simulated, always dry')], status: roomLabel(rm), tag: 'simulated' };
  return { ok: true, value: g ? g.wetness : null, big: g && g.wetness != null ? nf(g.wetness * 100, 0) : '--', unit: '%', lines: [t('ground wetness of the weather')], status: t('Outside'), tag: g ? '' : 'simulated' };
}

// ---------- the surface temperature of a device (the thermal camera, tool-samples <-> thermalcam.js) ----------
// Where the data has a temperature the camera shows it and says so (kind 'data'): the water heater's set point (the same as the infrared thermometer reads), the tank,
// the floor loop's flow temperature (state variable loop-flow-temperature). Everywhere else a stated TYPICAL value that is marked ESTIMATED (kind 'typical'): a lit lamp, a
// running television, the hot stove. A device that is off, or not warm by nature, is at the temperature of the air around it ('ambient').
//   the floor of a heated loop   T_air + 0.30 (T_flow - T_air) (a floor at 35 C flow and 20 C air is at about 24.5 C), only while the room's heat from the thermal model is on
//   a lit ceiling LED lamp 45 C, a spot 55 C, a wall lamp 40 C, a running TV 38 C (standby: air + 1 K), a router, switch or access point 36 C, the hybrid inverter 45 C while
//   the array produces (else air + 3 K), the battery air + 2 K, the stove 180 C when lit, its chimney 90 C when lit, the towel radiator 45 C while the room is heated,
//   the heat pump indoor unit 30 C running, the outdoor unit outdoor + 6 K running, a PV module outdoor + 0.0275 x the horizontal irradiance (NOCT 45 C).
export const TYPICAL = { 'light-ceiling': 45, 'light-spot': 55, 'light-wall': 40, 'light-outdoor': 45, 'tv-set': 38, router: 36, 'net-switch': 36, 'access-point': 36, 'hybrid-inverter': 45, 'wood-stove': 180, chimney: 90, 'towel-radiator': 45, 'heat-pump-indoor': 30 };
export function roomHeat(guid) {   // the thermal model's heat into a room at the page's time, W (null without a run for the page's date)
  const th = app.thermal, L = th && th.last && th.last(); if (!L || !th.zones) return null;
  const g = app.sun.get(); if (L.date !== g.date) return null;
  const z = th.zones.find(x => x.guid === guid); if (!z || !L.heat || !L.heat[z.i]) return null;
  return L.heat[z.i][clamp(Math.round(g.time * 6), 0, L.heat[z.i].length - 1)];
}
const heatedNow = guid => { const q = roomHeat(guid); if (q != null) return q > 10; const o = outdoor(); return !!o && o.T < 15; };
export function deviceSurfaceTemp(th) {
  const d = th.d, type = d.type || '', p = d.props || {}, o = outdoor(), Tout = o ? o.T : 10;
  const rg = th.room ? (roomsData().find(x => x.label === th.room || x.guid === th.room) || {}).guid || null : null;   // a thing names its room by label
  const air = rg ? sv('room-air-temperature', rg) : null, amb = Number.isFinite(air) ? air : Tout, st = th.hasState && app.svc ? app.svc.stateOf(th) : null;
  const on = th.live !== false && st !== 'off' && st !== 'standby' && st !== 'out' && st !== 'idle', ambient = { T: amb, kind: 'ambient' };
  const typ = T => ({ T, kind: 'typical' });
  if (p.targetTemperatureC != null && th.live) return { T: p.targetTemperatureC, kind: 'data' };
  if (type === 'buffer-tank') { const v = sv('tank-temperature', th.id); return Number.isFinite(v) ? { T: v, kind: 'data' } : ambient; }
  if (type === 'floor-loop') {
    if (!(th.live && st === 'open' && rg && heatedNow(rg))) return ambient;
    const f = sv('loop-flow-temperature', th.id); return Number.isFinite(f) ? { T: amb + 0.3 * (f - amb), kind: 'data' } : typ(amb + 0.3 * (35 - amb));
  }
  if (type === 'wood-stove') return st === 'lit' ? typ(TYPICAL['wood-stove']) : ambient;
  if (type === 'stove-door') { const s = app.svc && app.svc.thingFor && app.svc.thingFor('stove'); return s && app.svc.stateOf(s) === 'lit' ? typ(TYPICAL['wood-stove']) : ambient; }   // the glass door (2026-12-04) is part of the stove's hot face
  if (type === 'chimney' || type === 'chimney-tee' || type === 'flue-damper') { const s = app.svc && app.svc.thingFor && app.svc.thingFor('stove'); return s && app.svc.stateOf(s) === 'lit' ? typ(TYPICAL.chimney) : rg ? ambient : { T: Tout, kind: 'ambient' }; }
  if (type === 'towel-radiator') return th.live && rg && heatedNow(rg) ? typ(TYPICAL[type]) : ambient;
  if (type === 'heat-pump-indoor') return on ? typ(TYPICAL[type]) : ambient;
  if (type === 'heat-pump-outdoor') return on ? typ(Tout + 6) : { T: Tout, kind: 'ambient' };
  if (type.startsWith('light-')) return th.lit ? typ(TYPICAL[type] ?? 45) : ambient;
  if (type === 'tv-set') return st === 'on' ? typ(TYPICAL[type]) : st === 'standby' ? typ(amb + 1) : ambient;
  if (type === 'router' || type === 'net-switch' || type === 'access-point') return on ? typ(TYPICAL[type]) : ambient;
  if (type === 'hybrid-inverter') { const pv = th.live ? (sv('pv-power', th.id) ?? 0) : 0; return pv > 50 ? typ(TYPICAL[type]) : typ(amb + 3); }
  if (type === 'battery-storage') return typ(amb + 2);
  // the gas hob (2026-12-01): a lit burner's cap about 220 C at the highest level (120 C low, 170 C medium), the hob plate round it warms to air + 35 K while any burner burns; the hood's grease filter and cover
  // are air + 4 K while the fan extracts; the detector and the solenoid coil are air + 5 K
  if (type === 'gas-burner') { const g = app.gas, lit = g && g.lit && g.lit(th.id); return lit ? typ({ low: 120, medium: 170, high: 220 }[st] || 120) : ambient; }
  if (type === 'gas-hob') { const g = app.gas; return g && g.powerKw && g.powerKw() > 0 ? typ(amb + 35) : ambient; }
  if (type === 'cooker-hood') return app.hood && app.hood.running && app.hood.running() ? typ(amb + 4) : ambient;
  if (type === 'gas-solenoid' || type === 'gas-detector') return th.live ? typ(amb + 5) : ambient;
  if (type === 'pv-module') { const w = o && o.w; const G = w && Number.isFinite(w.GHI) ? w.GHI : 0; return typ(Tout + 0.0275 * G); }
  if (!rg) return { T: Tout, kind: 'ambient' };
  return ambient;
}
export const thermalFallback = () => { const o = outdoor(); return o ? o.T : 10; };

export const SAMPLERS = { ir: irSample, air: airSample, laser: laserSample, lux: luxSample, multi: multiSample, scan: scanSample, geiger: geigerSample, anemo: anemoSample, level: levelSample, clamp: clampSample, water: waterSample, moisture: moistSample };
export const lengthParts = { big: lenBig, unit: lenUnit };
