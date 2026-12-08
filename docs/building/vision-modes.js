// The built-in vision modes: Thermal, Noise and Air (CO2). Each is one object given to vision.js registerMode(); nothing here draws. See README.md, "Vision modes", for the interface.
//   Thermal  the surface temperatures of the page's thermal model, the same numbers and warm devices as the thermal camera (thermalcam.js, tool-samples.js), in an inferno-like ramp
//            (iron and grey on the palette button); the auto range is the 2nd to 98th percentile of what is shown: ESTIMATED. The cellar is not in the thermal model: it has no value
//            (the "not modelled" grey), except a device there that has a value of its own in the data or a stated typical one
//   Noise    the level in dB(A) that acoustics.js gives each room (Sabine and the room equation with typical values): SIMULATED; the range is automatic (the 2nd to 98th percentile,
//            at least 15 dB) with the fixed 20 to 80 as the other choice. The rings round a source are a picture of that
//            result (radius and brightness follow the level of the room, they stop at the walls and come through an open door or an open boundary as the model's `via` says);
//            there is no wave and no new acoustic calculation here
//   Air      the CO2 in ppm of each room (air.js), banded by the thresholds of the data's state variable room-co2: SIMULATED
import * as THREE from 'three';
import { app } from './app.js';
import { t, fmtNum } from './i18n.js';
import { roomName, elemName } from './classes.js';
import * as S from './tool-samples.js';
import * as TC from './thermalcam.js';
import { registerMode, hex } from './vision.js';

const V3 = THREE.Vector3;
const nf = (v, d = 0) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
const roomsData = () => (app.systems && app.systems.rooms) || [];
const roomByLabel = () => new Map(roomsData().flatMap(r => [[r.label, r.guid], [r.guid, r.guid]]));
const needSvc = () => (app.systems && app.systems.thermal && app.svc ? true : t('needs the services layer and its thermal data'));
export const nameOfRoom = guid => { const r = roomsData().find(x => x.guid === guid); if (r) return roomName(r.guid, r.label); const b = app.basement && app.basement.room ? app.basement.room(guid) : null; return b ? b.name : String(guid || ''); };
const nameOfThing = id => { try { return app.svc.names.thing(id); } catch { return id; } };
export function thingPos(id) {
  const th = app.svc && app.svc.thingFor && app.svc.thingFor(id); if (!th) return null;
  const o = th.obj || (th.meshes && th.meshes[0]);
  if (o) { try { o.updateWorldMatrix(true, false); const b = new THREE.Box3().setFromObject(o); if (!b.isEmpty()) return b.getCenter(new V3()).toArray(); } catch { /* none */ } }
  const d = th.d; return d && Array.isArray(d.position) ? d.position : d && Array.isArray(d.p) ? d.p : null;
}
const thingRoomGuid = (() => { let map = null, key = ''; return id => { const k = String(roomsData().length); if (!map || key !== k) { map = roomByLabel(); key = k; } try { const th = app.svc.thingFor(id); return th && th.room ? map.get(th.room) || null : null; } catch { return null; } }; })();
// what a texel of a surface, a room or a device belongs to: a room guid, or null (the outside)
const roomOfMeta = m => (m.kind === 'surface' || m.kind === 'room' || m.kind === 'element' ? m.room || null : m.kind === 'thing' ? thingRoomGuid(m.thing) : null);
export function describe(m) {
  const room = roomOfMeta(m), rn = room ? nameOfRoom(room) : null;
  if (m.kind === 'surface') {
    const n = app.nodeByGuid.get(m.element), nm = n ? elemName(n) : m.s.kind, face = m.face === 'in' ? t('inside face') : t('outside face');
    return { what: nm + ' · ' + face, room: rn };
  }
  if (m.kind === 'room') return { what: t('Object in {room}', { room: rn || '' }), room: rn };
  if (m.kind === 'element') { const n = app.nodeByGuid.get(m.element); return { what: n ? elemName(n) : t('Object in {room}', { room: rn || '' }), room: rn }; }
  if (m.kind === 'thing') return { what: nameOfThing(m.thing), room: rn };
  return { what: m.kind === 'ground' ? t('Ground') : t('Outdoor air'), room: null };
}
const lerp3 = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
// Palettes are authored in sRGB, 17 stops each, sampled to the 256 entry lookup of vision.js; the pass shaders write them without conversion, so the pixel is the legend's colour.
// inferno: matplotlib's inferno at every 1/16 (perceptually uniform, lightness rises with the value); viridis: the same for viridis (uniform, and readable with the common colour vision deficiencies).
const INFERNO = [[0, 0, 4], [11, 7, 36], [33, 12, 74], [61, 9, 101], [87, 16, 110], [113, 25, 110], [138, 34, 106], [163, 44, 97], [188, 55, 84], [210, 70, 68], [228, 90, 49], [241, 115, 29], [249, 142, 9], [252, 172, 17], [249, 203, 53], [242, 234, 105], [252, 255, 164]];
const VIRIDIS = [[68, 1, 84], [72, 24, 106], [71, 45, 123], [66, 64, 134], [59, 82, 139], [51, 99, 141], [44, 114, 142], [38, 130, 142], [33, 145, 140], [31, 160, 136], [40, 174, 128], [63, 188, 115], [94, 201, 98], [132, 212, 75], [173, 220, 48], [216, 226, 25], [253, 231, 37]];
const stopsRamp = p => x => { const f = Math.min(1, Math.max(0, x)) * (p.length - 1), i = Math.min(p.length - 2, Math.floor(f)); return lerp3(p[i], p[i + 1], f - i); };

// ---------- thermal ----------
function pins() {   // warm devices, the pool and the people: marks on the picture, not colours
  const out = [];
  try {
    // the temperatures are the texel table that the mode just filled (prepare): no second refresh of the thermal model here, which costs tens of ms
    const T = tk ? tk.temps() : null;
    for (const q of T ? tk.prov : []) {
      if (q.meta.kind !== 'thing' || !(T[q.i] >= 40)) continue;
      const id = q.meta.thing; let dv = null; try { dv = S.deviceSurfaceTemp(app.svc.thingFor(id)); } catch { dv = null; }
      if (!dv || dv.kind === 'ambient' || (cellarThing(id) && !Number.isFinite(cellarDeviceT(id)))) continue;
      const p = thingPos(id); if (!p) continue;
      out.push({ id, kind: 'device', pos: p, T: dv.T, text: nameOfThing(id) + ' · ' + S.tempBig(dv.T) + ' ' + S.tempUnit() + (dv.kind === 'typical' ? ' · ' + t('typical') : '') });
    }
  } catch { /* the thermal model is not there */ }
  out.sort((a, b) => b.T - a.T); out.length = Math.min(out.length, 6);
  try {
    const occ = app.air && app.air.occupancy ? app.air.occupancy() : {};
    for (const r of roomsData()) if (occ[r.guid] > 0) { const c = roomCentre(r); out.push({ id: 'people-' + r.guid, kind: 'person', pos: [c[0], c[1], r.z0 + 1.1], text: t('{n} persons in {room}: not drawn warm, the model has no surface temperature for people', { n: nf(occ[r.guid]), room: roomName(r.guid, r.label) }) }); }
  } catch { /* none */ }
  return out;
}
const cellarRows = () => (app.basement && app.basement.rooms ? app.basement.rooms().map(r => ({ id: r.id, name: r.name, value: null, text: t('not modelled') })) : []);   // the cellar is in none of the three models
export const roomCentre = r => { const n = r.polygon.length; let x = 0, y = 0; for (const p of r.polygon) { x += p[0]; y += p[1]; } return [x / n, y / n]; };
let tk = null, palName = 'inferno';
// The surfaces of a heated house in winter are two groups, the cold outside and the warm inside, and the warm devices are far above both. The colour bar gives the lower 35 % of the range the dark
// 15 % of the palette, so the inside faces (a few kelvin apart) get a wide stretch of it: a wall, a window and a floor differ, and a stove or a radiator is the palest colour. The legend is drawn with this ramp.
const KNEE = 0.35, KNEE_TO = 0.15, warp = x => (x < KNEE ? x * KNEE_TO / KNEE : KNEE_TO + (x - KNEE) * (1 - KNEE_TO) / (1 - KNEE));
const THERMAL_PALS = { inferno: stopsRamp(INFERNO), iron: x => TC.palAt('iron', x), grey: x => TC.palAt('grey', x) }, PAL_ORDER = ['inferno', 'iron', 'grey'];
// a device of the cellar (or its stairwell): the thermal model has no air for it, so the camera's fall back (the outdoor air) is not a reading. It has a value only when the data states one or
// the page has a stated typical value for the kind of device (a lamp that is on); the temperature of the air round it is not a value.
const cellarThing = id => { try { const th = app.svc.thingFor(id), d = th && th.d; return !!d && (d.room === 'cellar' || d.storey === -1 || th.room === 'cellar'); } catch { return false; } };
const cellarDeviceT = id => { try { const r = S.deviceSurfaceTemp(app.svc.thingFor(id)); return r && r.kind !== 'ambient' && Number.isFinite(r.T) ? r.T : null; } catch { return null; } };
const thermal = {
  id: 'thermal', label: () => t('Thermal'), tag: 'estimated', unit: () => S.tempUnit(),
  available: needSvc,
  events: ['time', 'weather', 'state', 'svclive', 'statevalues', 'value', 'values', 'thermal', 'units', 'scenario', 'scenery', 'lights'],
  range: { auto: true, minSpan: 6, skip: m => m.kind === 'outdoor', preset: [-10, 30] },
  ramp: x => THERMAL_PALS[palName](warp(x)),
  palette: () => palName,
  cyclePalette: () => { palName = PAL_ORDER[(PAL_ORDER.indexOf(palName) + 1) % PAL_ORDER.length]; return palName; },
  prepare: kit => { tk = kit; kit.refresh(); },
  valueOf: (m, i) => { if (m.kind === 'thing' && cellarThing(m.thing)) return cellarDeviceT(m.thing); const v = tk ? tk.temps()[i] : NaN; return Number.isFinite(v) ? v : null; },
  format: (v, tick) => (v == null ? '--' : S.tempBig(v) + (tick ? '' : ' ' + S.tempUnit())),
  describe: describe,
  ticks: rg => [0, 0.25, 0.5, 0.75, 1].map(f => ({ v: rg[0] + f * (rg[1] - rg[0]), text: S.tempBig(rg[0] + f * (rg[1] - rg[0])) })),
  rooms: () => [...roomsData().map(r => { let T = null; try { T = app.statevars.getValue('room-air-temperature', r.guid); } catch { /* none */ } return { id: r.guid, name: roomName(r.guid, r.label), value: Number.isFinite(T) ? +T.toFixed(1) : null, text: Number.isFinite(T) ? S.tempBig(T) + ' ' + S.tempUnit() : '--' }; }),
    ...cellarRows()],
  roomValue: g => { try { const v = app.statevars.getValue('room-air-temperature', g); if (Number.isFinite(v)) return v; } catch { /* none */ } return null; },
  poolValue: () => { try { const w = app.pool && app.pool.state().waterC; return Number.isFinite(w) ? w : null; } catch { return null; } },
  pins,
  note: () => t('False colour from the page\'s thermal model, not a measurement: the temperatures of the surfaces as the thermal camera paints them; no sun boost outdoors; the cellar is not in the thermal model and has no value'),
};

// ---------- noise ----------
let lv = new Map();
const acRooms = () => (app.acoustics ? app.acoustics.rooms() : []);
function noiseEmitters() {
  const ac = app.acoustics; if (!ac) return [];
  const rooms = acRooms(), seps = new Map(((app.systems.acoustics && app.systems.acoustics.separations) || []).map(s => [s.id, s])), links = new Map(((app.systems.air && app.systems.air.connections) || []).map(c => [c.id, c]));
  const doorOpen = s => { try { return s.kind === 'door' && app.getState(s.element) === 'open'; } catch { return false; } };
  const out = [];
  for (const s of ac.sources()) {
    if (!s.on) continue;
    const src = ((app.systems.acoustics.sources || []).find(x => x.id === s.id)) || {}, pos = src.position || thingPos(s.node), lw = (src.lwDbaByMode || {})[s.mode] ?? null, rings = [];
    const name = nameOfThing(s.node);
    if (s.outdoors) { out.push({ id: s.id, kind: 'source', pos, text: name + ' · ' + (lw != null ? nf(lw) + ' dB(A) Lw' : ''), outdoors: true, lw, rings: [{ room: null, from: pos ? [pos[0], pos[1]] : null, level: lw, rmax: Math.min(14, Math.max(2, Math.pow(10, ((lw || 50) - 43) / 20))) }] }); continue; }
    for (const r of rooms) {
      const mine = (r.sources || []).filter(e => e.source === s.id); if (!mine.length) continue;
      if (r.id === s.room) { const L = Math.max(...mine.map(e => e.levelDbA)); rings.push({ room: r.id, from: pos ? [pos[0], pos[1]] : null, level: L, rmax: ringRadius(L), own: true }); continue; }
      for (const e of mine) {   // a room reached through an open door or an open boundary: the rings come in at the opening
        const last = e.via && e.via[e.via.length - 1], sep = seps.get(last), link = links.get(last);
        if (sep && doorOpen(sep)) { const o = app.meshByGuid.get(sep.element); if (o) { const b = new THREE.Box3().setFromObject(o), c = b.getCenter(new V3()); rings.push({ room: r.id, from: [c.x, c.y], level: e.levelDbA, rmax: ringRadius(e.levelDbA), via: last }); } }
        else if (link && link.kind === 'open-boundary') { const m = boundaryPoint(link.rooms); if (m) rings.push({ room: r.id, from: m, level: e.levelDbA, rmax: ringRadius(e.levelDbA), via: last }); }
      }
    }
    out.push({ id: s.id, kind: 'source', pos, text: name + ' · ' + (lw != null ? nf(lw) + ' dB(A) Lw' : ''), lw, rings });
  }
  return out;
}
const ringRadius = L => Math.min(8, Math.max(1.5, 1.5 + 0.12 * (L - 30)));
function boundaryPoint(guids) {   // the middle of the closest stretch of the two room outlines
  const a = roomsData().find(r => r.guid === guids[0]), b = roomsData().find(r => r.guid === guids[1]); if (!a || !b) return null;
  const sample = r => { const o = []; for (let i = 0; i < r.polygon.length; i++) { const p = r.polygon[i], q = r.polygon[(i + 1) % r.polygon.length], n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 0.1)); for (let k = 0; k < n; k++) o.push([p[0] + (q[0] - p[0]) * k / n, p[1] + (q[1] - p[1]) * k / n]); } return o; };
  const A = sample(a), B = sample(b); let best = 1e9, pa = null, pb = null;
  for (const p of A) for (const q of B) { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d < best) { best = d; pa = p; pb = q; } }
  const near = []; for (const p of A) for (const q of B) if (Math.hypot(p[0] - q[0], p[1] - q[1]) < best + 0.15) near.push([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
  if (!near.length) return pa ? [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2] : null;
  return [near.reduce((s, p) => s + p[0], 0) / near.length, near.reduce((s, p) => s + p[1], 0) / near.length];
}
const noise = {
  id: 'noise', label: () => t('Noise'), tag: 'simulated', unit: () => 'dB(A)',
  available: () => (app.acoustics && needSvc() === true ? true : t('needs the room acoustics of the data (2026-12-04 or later)')),
  events: ['acoustics', 'state', 'svclive', 'scenario', 'reset'],
  range: { auto: true, minSpan: 15, preset: [20, 80] },   // automatic by default (every room sits within a few dB, so the fixed 20 to 80 is one green); the legend's second button fixes 20 to 80
  stops: VIRIDIS,
  prepare: () => { lv = new Map(acRooms().map(r => [r.id, r.levelDbA])); },
  valueOf: m => { const g = roomOfMeta(m); if (!g) return null; const v = lv.get(g); return Number.isFinite(v) ? v : null; },
  format: (v, tick) => (v == null ? '--' : nf(v, tick ? 0 : 1) + (tick ? '' : ' dB(A)')),
  describe,
  ticks: rg => [0, 0.25, 0.5, 0.75, 1].map(f => { const v = Math.round(rg[0] + f * (rg[1] - rg[0])); return { v, text: nf(v) }; }),
  rooms: () => [...acRooms().map(r => ({ id: r.id, name: r.name, value: r.levelDbA == null ? null : +r.levelDbA.toFixed(1), text: r.levelDbA == null ? t('no level') : nf(r.levelDbA, 1) + ' dB(A)', reverberationS: r.t500 })), ...cellarRows()],
  roomValue: g => (lv.has(g) ? lv.get(g) : (acRooms().find(r => r.id === g) || {}).levelDbA ?? null),
  emitters: noiseEmitters,
  note: () => t('Simulated: the level of each room from the room acoustics model (typical sound power levels, Sabine, the separations of the data). The rings are a picture of that result, not a sound simulation: they stop at the walls and come through an open door.'),
};

// ---------- air ----------
const levels = () => { try { return (app.statevars.variable('room-co2').levels || []).slice().sort((a, b) => a.order - b.order); } catch { return []; } };
const levelName = l => { try { return app.statevars.names.level('room-co2', l.id); } catch { return l.label; } };
let co2 = new Map();
function airRamp(lo, hi) {
  const L = levels(), cols = L.map(l => hex(parseInt(String(l.color).replace('#', ''), 16)));
  return x => {
    const v = lo + x * (hi - lo); if (!L.length) return stopsRamp([[40, 160, 80], [240, 160, 60], [210, 80, 80]])(x);
    let i = L.findIndex(l => v >= l.min && v < l.max); if (i < 0) i = v < L[0].min ? 0 : L.length - 1;
    const w = 70;   // the edge between two bands is a short blend, so a threshold reads as a step
    if (i > 0 && v - L[i].min < w) return lerp3(cols[i - 1], cols[i], 0.5 + (v - L[i].min) / (2 * w));
    if (i < L.length - 1 && L[i].max - v < w) return lerp3(cols[i], cols[i + 1], 0.5 - (L[i].max - v) / (2 * w));
    return cols[i];
  };
}
function airPins() {
  const out = [], st = app.air ? app.air.state() : null; if (!st) return out;
  for (const r of roomsData()) {
    const x = st.rooms[r.guid]; if (!x) continue; const so = x.sources, c = roomCentre(r);
    if (so.persons > 0) out.push({ id: 'people-' + r.guid, kind: 'person', pos: [c[0], c[1], r.z0 + 1.1], text: t('{n} persons in {room}: CO₂ {rate} m³/h', { n: nf(so.persons), room: roomName(r.guid, r.label), rate: nf(so.peopleCo2M3h, 3) }) });
    if (so.hobCo2M3h > 0) { const p = thingPos('gas-hob') || thingPos('hob') || [c[0], c[1], r.z0 + 0.9]; out.push({ id: 'hob', kind: 'source', pos: p, text: t('Gas hob: CO₂ {rate} m³/h', { rate: nf(so.hobCo2M3h, 3) }) }); }
    if (so.stoveCo2M3h > 0) { const p = thingPos('stove') || [c[0], c[1], r.z0 + 0.9]; out.push({ id: 'stove', kind: 'source', pos: p, text: t('Wood stove, door open: CO₂ {rate} m³/h', { rate: nf(so.stoveCo2M3h, 3) }) }); }
  }
  return out;
}
const air = {
  id: 'air', label: () => t('Air (CO₂)'), tag: 'simulated', unit: () => 'ppm',
  available: () => (app.air && needSvc() === true ? true : t('needs the air model of the data (2026-12-04 or later)')),
  events: ['air', 'state', 'svclive', 'scenario', 'reset', 'value'],
  range: { auto: false, fixed: [400, 2000] },
  ramp: x => airRamp(400, 2000)(x),
  prepare: () => { const s = app.air ? app.air.state() : null; co2 = new Map(s ? Object.entries(s.rooms).map(([g, r]) => [g, r.co2Ppm]) : []); },
  valueOf: m => { const g = roomOfMeta(m); if (!g) return null; const v = co2.get(g); return Number.isFinite(v) ? v : null; },
  format: (v, tick) => (v == null ? '--' : nf(v) + (tick ? '' : ' ppm')),
  describe,
  ticks: rg => [rg[0], ...levels().slice(1).map(l => l.min), rg[1]].filter(v => v >= rg[0] && v <= rg[1]).map(v => ({ v, text: nf(v) })),
  bands: () => levels().map(l => ({ from: l.min, to: l.max, color: l.color, text: levelName(l) })),
  rooms: () => { const s = app.air ? app.air.state() : null; return s ? roomsData().filter(r => s.rooms[r.guid]).map(r => { const x = s.rooms[r.guid]; let lvl = null; try { lvl = app.statevars.levelOf('room-co2', r.guid, x.co2Ppm); } catch { /* none */ } return { id: r.guid, name: roomName(r.guid, r.label), value: x.co2Ppm, text: nf(x.co2Ppm) + ' ppm' + (lvl ? ' · ' + levelName(lvl) : ''), level: lvl ? lvl.id : null, persons: x.sources.persons }; }).concat(cellarRows()) : []; },
  roomValue: g => (co2.has(g) ? co2.get(g) : (app.air && app.air.state().rooms[g] ? app.air.state().rooms[g].co2Ppm : null)),
  pins: airPins,
  note: () => t('Simulated: a simple zone model of the air (CO₂ per room, wind and stack through the open windows and doors), not a measurement. Bands are the thresholds of the data.'),
};

export function registerBuiltinModes() { for (const d of [thermal, noise, air]) registerMode(d); }
export { thermal, noise, air };
