// Readings: gauges and plots of what a thing reads, from the state variables of the data and from what happens while the page is open.
//
// What it is NOT: sensor data. The data ships no observations. "Model day" is the thermal model's day for a room (thermal.js, typical-day
// outdoor temperature, clear sky); "Since the page opened" is the history this module records itself from the page's own events.
//
// API (app.readings; started by contextmenu.js' init, which is loaded right after the house is interactive):
//   has(id)               true when the thing has something to read (a room, a thermostat, a window or door with more than one state, a device with a
//                         state, a breaker / RCD / meter / panel / grid connection with a load, a device with numeric variables)
//   list()                [{id, name, kinds: ['gauge'|'state'|'load'|'power'|'supply'|'chip']}] of every thing that has readings
//   open(id, {x, y}?)     show the card (false when the thing has no readings). Unpinned cards replace each other, pinned ones stay.
//   close(id?)            close that card, or all of them;  isOpen(id?)
//   resolve(target)       the id readings exist for: the target itself, else the room under a point on a floor (a pick answer has `point`), else null
//   panel(id, {max})      the readings of a thing as a live block for the inspector: {el, update, dispose, count} (rows with value, level chip, band bar, sparkline;
//                         follows the page's events, lets go of them in dispose()); null without readings.  mini(id) is its node
//   minimise(id, bool)    shrink a card to a small tile (name, main reading, sparkline) and back;  isMinimised(id)
//                         events 'readings' {open, id, minimised}
//   history(key)          [[ms, value]] of one recorded series (keys: s|<id> state, v|<variable>|<thing> number, p|<id> load or power W, l|<id> supply)
//   load(id)              {w, max, nominal} the connected load of a circuit breaker, RCD, meter, panel or grid connection; null otherwise
//   resolve / series(id)  the description of the readings (what the card draws)
// Recorder: starts with initReadings(), listens to the page's events (state, value, statevalues, svclive) and keeps a ring buffer of at most
// 600 points per series. It records changes only, keeps no timer, and a series' first point is the value at page load when it is known.
// Card: while at least one card is open one 1 s timer redraws what changed (and the time axis every 10 s); with no card open nothing runs.
// Load = the design load (data: powerW of the members) of what is supplied and not switched off; a socket with a stateful device behind it
// (heat pump, ventilation unit, air conditioner, hood) draws when that device is on. It is the model's number, not a measurement.
import { app } from './app.js';
import { t, lang, fmtNum, fmtDate, L } from './i18n.js';
import { fmt, ui, nf, esc, stateName, saveUi } from './shared.js';
import { roomName, elemName, pretty } from './classes.js';

const T0 = Date.now(), CAP = 600;
const hist = new Map();   // key -> {t: [ms], v: [value], dropped}
let rev = 0, started = false;
const providers = new Map();   // id -> { id, type, name(), series() }: things that are not in the house graph (the weather) and have readings
// register(provider): { id, type?, name: () => string, series: () => [series] }; a series is {kind: 'gauge' | 'state' | 'chip' | 'load' | 'power', key, label, get, ...}
// (the same shape seriesOf() builds). Returns the function that takes it out again.
export function register(p) { providers.set(p.id, p); return () => providers.delete(p.id); }

// ---------- recorder ----------
function rec(key, v, o = {}) {
  const now = o.t ?? Date.now(); let h = hist.get(key);
  if (!h) { h = { t: [], v: [], dropped: false }; hist.set(key, h); if (o.base !== undefined && o.base !== null && o.base !== v) { h.t.push(T0); h.v.push(o.base); } }
  const n = h.v.length;
  if (n) {
    const last = h.v[n - 1];
    if (typeof v === 'number' ? Math.abs(v - last) <= (o.eps || 0) : v === last) return false;
    if (typeof v === 'number' && n > 1 && now - h.t[n - 1] < 250) { h.v[n - 1] = v; h.t[n - 1] = now; rev++; return true; }   // a burst (the time slider) is one point
  }
  h.t.push(now); h.v.push(v);
  if (h.v.length > CAP) { h.t.shift(); h.v.shift(); h.dropped = true; }
  rev++; return true;
}
const num = x => typeof x === 'number' && Number.isFinite(x);

// room variables worth reading: numeric, written by the simulation or a sensor, and not sitting at their minimum with nothing writing them
function roomVars(roomId) {
  const SV = app.statevars; if (!SV) return [];
  const out = [];
  for (const v of SV.variables({ thing: roomId })) {
    if (v.kind !== 'numeric' || !v.appliesTo || v.appliesTo.kind !== 'room' || !v.levels || !v.levels.length) continue;
    if (v.setBy !== 'simulation' && v.setBy !== 'sensor') continue;
    let val = null; try { val = SV.getValue(v.id, roomId); } catch { /* not applicable */ }
    if (!num(val)) continue;
    if (v.setBy !== 'simulation' && val <= v.min) continue;   // illuminance at 0 lux: nothing drives it in the model
    out.push(v);
  }
  out.sort((a, b) => (b.relativeTo ? 1 : 0) - (a.relativeTo ? 1 : 0));   // the air temperature first
  return out;
}
function sampleRooms(at) {
  const SV = app.statevars; if (!SV) return;
  for (const r of SV.things('room')) {
    for (const v of roomVars(r.id)) { try { rec('v|' + v.id + '|' + r.id, SV.getValue(v.id, r.id), { t: at, eps: v.id === 'room-air-temperature' ? 0.02 : 0.01 }); } catch { /* ignore */ } }
    try { rec('v|room-setpoint|' + r.id, SV.getValue('room-setpoint', r.id), { t: at }); } catch { /* ignore */ }
  }
}

// ----- loads -----
let circuits = null;
function circuitList() {
  if (circuits) return circuits;
  const svc = app.svc; if (!svc) return [];
  circuits = svc.data.groups.filter(g => g.kind === 'circuit').map(g => ({ id: g.id, group: g, breaker: g.props && g.props.breaker, rcd: g.props && g.props.rcd, nominal: (g.props && g.props.loadW) || 0, cap: (g.props && g.props.capacityW) || 0, members: g.members }));
  return circuits;
}
const NO_POWER_KIND = /^(light|switch)/;
// the watts one node draws now: supplied, not switched off; a socket draws what is plugged into it (powerW), through a stateful device behind it when there is one
function drawOf(id) {
  const svc = app.svc, th = svc && svc.thingFor(id); if (!th || th.kind !== 'node' || !th.live) return 0;
  const p = th.d.props && th.d.props.powerW; if (!p) return 0;
  const st = app.getState(id); if (st === 'off' || st === 'closed') return 0;
  if (th.d.type === 'socket-appliance') {
    const kids = (svc.children.get(id) || []).map(k => svc.thingFor(k)).filter(k => k && k.kind === 'node' && k.hasState);
    if (kids.length) return kids.some(k => k.live && app.getState(k.id) !== 'off') ? p : 0;
  }
  return p;
}
const circuitDraw = c => c.members.reduce((s, m) => s + drawOf(m), 0);
export function load(id) {
  const svc = app.svc, th = svc && svc.thingFor(id); if (!th || th.kind !== 'node') return null;
  const ty = th.d.type, cs = circuitList(); if (!cs.length) return null;
  let sel = null;
  if (ty === 'breaker' && th.d.props && th.d.props.main) sel = cs;
  else if (ty === 'breaker') { const c = cs.find(x => x.breaker === id); sel = c ? [c] : null; }
  else if (ty === 'rcd') sel = cs.filter(x => x.rcd === id);
  else if (ty === 'meter' || ty === 'panel' || ty === 'grid-connection') sel = cs;
  if (!sel || !sel.length) return null;
  const w = sel.reduce((s, c) => s + circuitDraw(c), 0), nominal = sel.reduce((s, c) => s + c.nominal, 0);
  return { w, nominal, max: sel.length === 1 && sel[0].cap ? sel[0].cap : nominal, circuits: sel.length };
}
const loadKey = id => { const th = app.svc.thingFor(id); return 'p|' + (th && ['meter', 'panel', 'grid-connection'].includes(th.d.type) || (th && th.d.props && th.d.props.main) ? 'total' : id); };
let loadIds = null;   // things with a load or a power series
function sampleLoads(at) {
  const svc = app.svc; if (!svc) return;
  if (!loadIds) loadIds = svc.nodes.filter(n => load(n.id) || hasPower(n)).map(n => n.id);
  for (const id of loadIds) {
    const l = load(id);
    if (l) rec(loadKey(id), l.w, { t: at, eps: 0.5 });
    else rec('p|' + id, drawOf(id), { t: at, eps: 0.5 });
  }
}
const lastLive = new Map();
function sampleLive(at) {
  const svc = app.svc; if (!svc) return;
  for (const n of svc.nodes) {
    const v = n.live ? 'live' : 'cut', was = lastLive.get(n.id); lastLive.set(n.id, v);
    if (was === undefined) rec('l|' + n.id, v, { t: at });
    else if (was !== v) rec('l|' + n.id, v, { base: was });
  }
}
let pend = false;
function scheduleSample() { if (pend) return; pend = true; queueMicrotask(() => { pend = false; try { sampleLoads(); sampleLive(); } catch (e) { console.warn('[building] readings sample', e); } }); }

function startRecorder() {
  if (started) return; started = true;
  const base = () => { try { sampleRooms(T0); if (app.svc) { sampleLoads(T0); sampleLive(T0); } } catch (e) { console.warn('[building] readings baseline', e); } };
  app.on('state', e => { if (e && e.id) rec('s|' + e.id, e.state, { base: e.prev }); scheduleSample(); });
  app.on('svclive', () => scheduleSample());
  app.on('value', e => { if (e && num(e.value)) rec('v|' + e.variable + '|' + e.thing, e.value, { base: e.prev, eps: e.variable === 'room-air-temperature' ? 0.02 : 0 }); scheduleSample(); });
  const sim = () => { sampleRooms(); };
  app.on('statevalues', sim); app.on('values', sim); app.on('energy', recPv);
  if (app.ready) base(); else app.on('ready', base);
}

// ---------- what a thing reads ----------
const hasPower = n => !!(n && n.d && n.d.props && n.d.props.powerW && n.hasState && !NO_POWER_KIND.test(n.d.type));
const kindOf = id => { try { return app.statevars ? app.statevars.thingKind(id) : null; } catch { return null; } };
const roomLabelOf = guid => { const r = app.systems && app.systems.rooms && app.systems.rooms.find(x => x.guid === guid); return r ? r.label : String(guid); };
export function nameOf(id) {
  const P = providers.get(id); if (P) return P.name();
  const svc = app.svc, th = svc && svc.thingFor ? svc.thingFor(id) : null;
  if (th) return svc.names.thing(id);
  const node = app.nodeByGuid && app.nodeByGuid.get(id);
  if (node) return node.k === 'Space' ? roomName(node.n, node.l) : elemName(node);
  try { return app.statevars.names.thing(id); } catch { return String(id); }
}
const roomNameOf = guid => roomName(guid, roomLabelOf(guid));

// order of the lanes of a state plot: the quiet state at the bottom
const RANK = { off: 0, closed: 0, ok: 0, cut: 0, intact: 0, tilted: 1, on: 2, open: 2, alarm: 2, live: 2 };
const laneOrder = vals => vals.map((v, i) => [v, RANK[v] ?? 1 + i / 10]).sort((a, b) => a[1] - b[1]).map(x => x[0]);

// a PV module reads its output now: the energy model's irradiance on it (energy.js) times area and efficiency, an estimate, DC
const isPv = id => !!(app.energy && app.energy.modules && app.energy.modules.some(m => m.id === id));
const pvPeakW = th => { const p = (th && th.d && th.d.props) || {}; return p.peakW || (p.areaM2 || 1.944) * (p.efficiency || 0.2161) * 1000; };
function pvModuleW(id) {
  const en = app.energy, svc = app.svc, th = svc && svc.thingFor ? svc.thingFor(id) : null;
  if (!en || !en.current || !en.modules || !th) return null;
  const i = en.modules.findIndex(m => m.id === id); if (i < 0) return null;
  try {
    const c = en.current(), S = c.day.series, n = en.modules.length, x = clamp(c.time / en.DT - 0.5, 0, en.NS - 1), a = Math.floor(x), b = Math.min(en.NS - 1, a + 1), f = x - a;
    const G = S.moduleWm2[a * n + i] * (1 - f) + S.moduleWm2[b * n + i] * f, p = th.d.props || {};
    return Math.max(0, G) * (p.areaM2 || 1.944) * (p.efficiency || 0.2161);
  } catch { return null; }
}
function recPv() { const en = app.energy; if (!en || !en.modules) return; for (const m of en.modules) { const w = pvModuleW(m.id); if (w != null) rec('p|' + m.id, w, { eps: 0.5 }); } }

function seriesOf(id) {
  const P = id && providers.get(id); if (P) return P.series();
  const SV = app.statevars, svc = app.svc; if (!SV || !id) return [];
  const kind = kindOf(id); if (!kind || kind === 'surface' || kind === 'structure') return [];
  const out = [];
  const gauge = (vid, tid, o = {}) => {
    let v; try { v = SV.variable(vid); } catch { return; }
    out.push({ kind: 'gauge', key: 'v|' + vid + '|' + tid, vid, tid, v, temp: v.unit === 'DEG_C', label: SV.names.variable(vid), primary: !!o.primary, room: o.room || null, get: () => SV.getValue(vid, tid) });
  };
  const roomGauges = rid => { roomVars(rid).forEach((v, i) => gauge(v.id, rid, { primary: i === 0 && !!v.relativeTo, room: rid })); };
  const stateSeries = (key, vals, get, label) => out.push({ kind: 'state', key, label, vals: laneOrder(vals), get });
  if (kind === 'room') { roomGauges(id); return out; }
  const th = svc && svc.thingFor ? svc.thingFor(id) : null;
  if (th && th.kind === 'node' && th.d.type === 'thermostat') {
    roomGauges(th.d.room);
    const g = svc.data.groups.find(x => x.kind === 'zone' && x.props && x.props.thermostat === id);
    const loops = g ? g.members.filter(m => { const n = svc.nodeById.get(m); return n && n.type === 'floor-loop'; }) : [];
    if (loops.length) out.push({ kind: 'chip', key: 'loops', label: t('Heating loops'), get: () => { const o = loops.filter(m => app.getState(m) === 'open').length; return { text: t('{open} of {n} open', { open: o, n: loops.length }), tone: o ? 'on' : 'off' }; } });
  }
  if (kind === 'opening' || kind === 'device') {
    const vals = app.states(id);
    if (vals.length > 1) stateSeries('s|' + id, SV.allowedStates(id) || vals, () => app.getState(id), t('State'));
  }
  if (th && th.kind === 'node') {
    const l = load(id);
    if (l) out.push({ kind: 'load', id, key: loadKey(id), label: t('Connected load'), get: () => (load(id) || { w: 0 }).w, max: () => (load(id) || { max: 1 }).max, nominal: () => (load(id) || { nominal: 0 }).nominal });
    else if (hasPower(th)) out.push({ kind: 'power', key: 'p|' + id, label: t('Power'), get: () => drawOf(id), max: () => th.d.props.powerW });
    if (isPv(id)) out.push({ kind: 'power', key: 'p|' + id, label: t('Power'), get: () => pvModuleW(id) || 0, max: () => pvPeakW(th) });
    for (const vid of SV.appliesTo(id)) {
      let v; try { v = SV.variable(vid); } catch { continue; }
      if (v.kind !== 'numeric') continue;
      let val = null; try { val = SV.getValue(vid, id); } catch { /* none */ }
      if (num(val)) gauge(vid, id);
    }
    if (!out.some(s => s.kind === 'state') && out.length) { stateSeries('l|' + id, ['cut', 'live'], () => (th.live ? 'live' : 'cut'), t('Supply')); out[out.length - 1].name = v => (v === 'live' ? t('live') : t('cut off')); }
  }
  return out;
}
export const series = id => seriesOf(id);
// the values now, for the get_readings tool: [{label, kind, value}]
export function values(id) {
  return seriesOf(id).map(s => { let v = null; try { v = s.get(); } catch { /* none */ } if (v && typeof v === 'object') v = v.text != null ? v.text : JSON.stringify(v); return { label: s.label, kind: s.kind, value: typeof v === 'number' ? Math.round(v * 100) / 100 : v }; });
}
export const has = id => { try { return seriesOf(id).length > 0; } catch { return false; } };
export function list() {
  const ids = new Set(), out = [];
  const SV = app.statevars; if (!SV) return out;
  for (const k of ['room', 'opening', 'device']) for (const x of SV.things(k)) ids.add(x.id);
  for (const id of ids) { let s = []; try { s = seriesOf(id); } catch { /* skip */ } if (s.length) out.push({ id, name: nameOf(id), type: kindOf(id), kinds: [...new Set(s.map(x => x.kind))] }); }
  for (const p of providers.values()) { let s = []; try { s = p.series(); } catch { /* skip */ } if (s.length) out.push({ id: p.id, name: p.name(), type: p.type || 'site', kinds: [...new Set(s.map(x => x.kind))] }); }
  return out;
}
// the id readings exist for: the target, or the room under a click on its floor
export function resolve(tg) {
  const id = typeof tg === 'string' ? tg : tg && tg.id; if (!id) return null;
  if (has(id)) return id;
  const pt = tg && tg.point, node = app.nodeByGuid && app.nodeByGuid.get(id);
  if (pt && node && (node.c === 'IfcSlab' || node.c === 'IfcCovering') && app.roomByGuid) {
    let best = null;
    for (const r of app.roomByGuid.values()) {
      const b = r.box; if (!b || pt[0] < b.min.x || pt[0] > b.max.x || pt[1] < b.min.y || pt[1] > b.max.y) continue;
      if (pt[2] < r.floorZ - 0.45 || pt[2] > r.floorZ + 0.35) continue;
      if (!best || (b.max.x - b.min.x) * (b.max.y - b.min.y) < best.a) best = { id: r.guid, a: (b.max.x - b.min.x) * (b.max.y - b.min.y) };
    }
    if (best && has(best.id)) return best.id;
  }
  return null;
}

// ---------- values, units, levels ----------
const conv = c => (ui.units === 'imperial' ? c * 9 / 5 + 32 : c);
const tUnit = () => (ui.units === 'imperial' ? '°F' : '°C');
const unitOf = vid => { try { return app.statevars.names.unit(vid); } catch { return ''; } };
const showVal = (s, x) => (s.temp ? fmt.temp(x) : fmtNum(x, { maximumFractionDigits: Math.abs(x) < 10 ? 1 : 0 }) + (unitOf(s.vid) ? ' ' + unitOf(s.vid) : ''));
const shortVal = (s, x) => (s.temp ? fmtNum(conv(x), { maximumFractionDigits: 0 }) + '°' : fmtNum(x, { maximumFractionDigits: 1 }));
const watts = w => fmtNum(Math.round(w)) + ' W';
const hhmm = h => { const m = Math.round(((h % 24) + 24) % 24 * 60) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
const relTime = ms => { const s = Math.max(0, ms) / 1000; return s < 90 ? t('{n} s', { n: fmtNum(Math.round(s)) }) : s < 5400 ? t('{n} min', { n: fmtNum(Math.round(s / 60)) }) : t('{n} h', { n: fmtNum(Math.round(s / 360) / 10) }); };
const clock = ms => fmtDate(new Date(ms), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function gaugeSpec(s) {   // range, bands (absolute), current
  const SV = app.statevars, v = s.v, val = s.get();
  const sp = v.relativeTo ? SV.setpointOf(s.tid) : null;
  let lo = v.min, hi = v.max;
  if (v.relativeTo) { const c = num(sp) ? sp : 20; lo = c - 6; hi = c + 6; }
  else { const ls = v.levels || [], last = ls[ls.length - 1]; if (last && last.min > 0 && last.max > 2.5 * last.min) hi = Math.min(hi, last.min * 1.5); }
  if (!v.relativeTo && num(val) && val > hi) hi = Math.min(v.max, Math.ceil(val * 1.15));   // the needle stays on the scale (an unbounded top band is drawn only up to 1.5 x its lower edge)
  const off = v.relativeTo && num(sp) ? sp : 0;
  const bands = (v.levels || []).map(l => ({ id: l.id, from: Math.max(lo, l.min + off), to: Math.min(hi, l.max + off), color: l.color, name: SV.names.level(s.vid, l.id) })).filter(b => b.to > b.from);
  let level = null; try { level = SV.levelOf(s.vid, s.tid); } catch { /* none */ }
  return { lo, hi, sp: num(sp) ? sp : null, bands, val, level, levelName: level ? SV.names.level(s.vid, level.id) : '' };
}
function loadSpec(s) {   // bands from the capacity: up to 80 % ordinary, to 100 % close, above it over
  const max = Math.max(1, s.max()), w = s.get(), hi = Math.max(max * 1.25, w * 1.05);
  const bands = [{ from: 0, to: max * 0.8, color: 'var(--ok)', name: t('within the rating') }, { from: max * 0.8, to: max, color: 'var(--warn)', name: t('close to the rating') }, { from: max, to: hi, color: 'var(--bad)', name: t('over the rating') }];
  const b = bands.find(x => w >= x.from && w < x.to) || bands[0];
  return { lo: 0, hi, sp: null, bands, val: w, levelName: b.name, max };
}
function powerSpec(s) {
  const max = Math.max(1, s.max()), w = s.get();
  return { lo: 0, hi: max, sp: null, bands: [{ from: 0, to: max, color: 'var(--accent)', name: t('rated power') }], val: w, levelName: w > 0 ? t('running') : t('not running'), max };
}

// ---------- tiny SVG helpers ----------
function niceTicks(lo, hi, max = 5) {
  if (!(hi > lo)) hi = lo + 1;
  let p = Math.pow(10, Math.floor(Math.log10((hi - lo) / max)) - 1);
  for (let k = 0; k < 40; k++, p *= 10) for (const m of [1, 2, 2.5, 5]) {
    const step = m * p, a = Math.ceil(lo / step - 1e-9), b = Math.floor(hi / step + 1e-9);
    if (b - a + 1 <= max && b >= a) { const o = []; for (let i = a; i <= b; i++) o.push(+(i * step).toFixed(10)); if (o.length >= 2) return o; }
  }
  return [lo, hi];
}
const f1 = x => (Math.round(x * 10) / 10).toString();
function arcPath(cx, cy, r, f0, f1_) {
  const p = f => { const a = Math.PI * (1 - f); return [cx + r * Math.cos(a), cy - r * Math.sin(a)]; };
  const [x0, y0] = p(f0), [x1, y1] = p(f1_);
  return `M${x0.toFixed(2)},${y0.toFixed(2)}A${r},${r} 0 0 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
}
function gaugeSvg(s, g) {
  const W = 168, H = 96, cx = 84, cy = 76, r = 62, span = g.hi - g.lo || 1, fr = x => clamp((x - g.lo) / span, 0, 1);
  let o = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true" class="rdgauge">`;
  o += `<path d="${arcPath(cx, cy, r, 0, 1)}" class="rdtrack" stroke-width="12" fill="none"/>`;
  for (const b of g.bands) o += `<path d="${arcPath(cx, cy, r, fr(b.from), fr(b.to))}" style="stroke:${b.color}" stroke-width="10" fill="none" class="rdband"/>`;
  if (g.sp != null) { const a = Math.PI * (1 - fr(g.sp)), c = Math.cos(a), sn = Math.sin(a); o += `<line x1="${(cx + (r - 9) * c).toFixed(2)}" y1="${(cy - (r - 9) * sn).toFixed(2)}" x2="${(cx + (r + 8) * c).toFixed(2)}" y2="${(cy - (r + 8) * sn).toFixed(2)}" class="rdsp"/>`; }
  const a = Math.PI * (1 - fr(g.val)), nx = cx + (r - 14) * Math.cos(a), ny = cy - (r - 14) * Math.sin(a);
  o += `<line x1="${cx}" y1="${cy}" x2="${nx.toFixed(2)}" y2="${ny.toFixed(2)}" class="rdneedle"/><circle cx="${cx}" cy="${cy}" r="4.5" class="rdhub"/>`;
  const lab = x => (s.kind === 'gauge' ? shortVal(s, x) : fmtNum(Math.round(x)));
  o += `<text x="${cx - r}" y="${cy + 16}" text-anchor="middle" class="rdtx">${esc(lab(g.lo))}</text><text x="${cx + r}" y="${cy + 16}" text-anchor="middle" class="rdtx">${esc(lab(g.hi))}</text></svg>`;
  return o;
}

// ---------- the plot ----------
// cfg: {w, h, x0, x1, y0, y1, xticks:[{x,label}], yticks:[{y,label}], yunit, bands:[{y0,y1,color}], lines:[{pts:[[x,y]], step, cls}], vlines:[{x,cls,label}],
//       stops:[x], at(x) -> {x, rows:[[label,text]], dots:[[x,y,cls]]}, summary}
function makePlot(host, name) {
  host.classList.add('rdplot');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('class', 'rdsvg'); svg.setAttribute('tabindex', '0'); svg.setAttribute('role', 'group'); svg.setAttribute('aria-label', name);
  const tip = document.createElement('div'); tip.className = 'rdtip'; tip.hidden = true;
  const sum = document.createElement('div'); sum.className = 'rdsum';
  const live = document.createElement('div'); live.className = 'rdsr'; live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
  const sid = 'rdsum' + Math.random().toString(36).slice(2, 8); sum.id = sid; svg.setAttribute('aria-describedby', sid);
  host.append(svg, tip, sum, live);
  let cfg = null, cur = null, active = false, keyed = false;
  const X = x => cfg.m.l + (x - cfg.x0) / (cfg.x1 - cfg.x0 || 1) * (cfg.w - cfg.m.l - cfg.m.r);
  const Y = y => cfg.h - cfg.m.b - (y - cfg.y0) / (cfg.y1 - cfg.y0 || 1) * (cfg.h - cfg.m.t - cfg.m.b);
  const inv = px => cfg.x0 + (px - cfg.m.l) / (cfg.w - cfg.m.l - cfg.m.r) * (cfg.x1 - cfg.x0);
  function path(ln) {
    const pts = ln.pts; if (!pts.length) return '';
    let d = `M${X(pts[0][0]).toFixed(1)},${Y(pts[0][1]).toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) d += ln.step ? `H${X(pts[i][0]).toFixed(1)}V${Y(pts[i][1]).toFixed(1)}` : `L${X(pts[i][0]).toFixed(1)},${Y(pts[i][1]).toFixed(1)}`;
    if (ln.step && ln.extend !== false) d += `H${X(cfg.x1).toFixed(1)}`;
    return d;
  }
  function cursorSvg() {
    if (cur == null) return '';
    const r = cfg.at(cur); if (!r) return '';
    let o = `<line class="rdrule" x1="${X(r.x).toFixed(1)}" x2="${X(r.x).toFixed(1)}" y1="${cfg.m.t}" y2="${cfg.h - cfg.m.b}"/>`;
    for (const [dx, dy, cls] of r.dots) o += `<circle class="rddot ${cls || ''}" cx="${X(dx).toFixed(1)}" cy="${Y(dy).toFixed(1)}" r="3.5"/>`;
    return o;
  }
  function showTip() {
    if (cur == null || !cfg) { tip.hidden = true; return; }
    const r = cfg.at(cur); if (!r) { tip.hidden = true; return; }
    tip.innerHTML = r.rows.map(([a, b]) => `<div><span>${esc(a)}</span> <b>${esc(b)}</b></div>`).join('');
    tip.hidden = false;
    const k = svg.getBoundingClientRect().width / cfg.w, px = X(r.x) * k, tw = tip.offsetWidth;
    tip.style.left = clamp(px - tw / 2, 0, Math.max(0, host.clientWidth - tw)) + 'px';
  }
  function paintCursor() { const g = svg.querySelector('.rdcur'); if (g) g.innerHTML = cursorSvg(); showTip(); }
  function render(c) {
    cfg = c; const W = c.w, H = c.h;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', W); svg.setAttribute('height', H);
    let o = '';
    for (const b of c.bands || []) { const hi = clamp(b.y1, c.y0, c.y1), lo = clamp(b.y0, c.y0, c.y1); if (hi > lo) o += `<rect x="${c.m.l}" width="${W - c.m.l - c.m.r}" y="${Y(hi).toFixed(1)}" height="${(Y(lo) - Y(hi)).toFixed(1)}" fill="${b.color}" opacity="${b.op || 0.2}"/>`; }
    for (const y of c.yticks) o += `<line class="rdgrid" x1="${c.m.l}" x2="${W - c.m.r}" y1="${Y(y.y).toFixed(1)}" y2="${Y(y.y).toFixed(1)}"/><text class="rdtx" x="${c.m.l - 5}" y="${(Y(y.y) + 4).toFixed(1)}" text-anchor="end">${esc(y.label)}</text>`;
    for (const x of c.xticks) o += `<line class="rdtick" x1="${X(x.x).toFixed(1)}" x2="${X(x.x).toFixed(1)}" y1="${H - c.m.b}" y2="${H - c.m.b + 3}"/><text class="rdtx" x="${X(x.x).toFixed(1)}" y="${H - c.m.b + 15}" text-anchor="${x.anchor || 'middle'}">${esc(x.label)}</text>`;
    o += `<line class="rdaxis" x1="${c.m.l}" x2="${W - c.m.r}" y1="${H - c.m.b}" y2="${H - c.m.b}"/>`;
    if (c.yunit) o += `<text class="rdtx rdu" x="${c.m.l - 5}" y="${c.m.t - 4}" text-anchor="end">${esc(c.yunit)}</text>`;
    for (const v of c.vlines || []) { o += `<line class="rdvl ${v.cls || ''}" x1="${X(v.x).toFixed(1)}" x2="${X(v.x).toFixed(1)}" y1="${c.m.t}" y2="${H - c.m.b}"/>`; if (v.label) o += `<text class="rdtx rdvt ${v.cls || ''}" x="${X(v.x).toFixed(1)}" y="${c.m.t - 4}" text-anchor="middle">${esc(v.label)}</text>`; }
    for (const ln of c.lines) o += `<path class="rdline ${ln.cls || ''}" d="${path(ln)}" fill="none"/>`;
    o += `<g class="rdcur">${cursorSvg()}</g>`;
    svg.innerHTML = o; sum.textContent = c.summary || '';
    if (active && cur != null) showTip(); else tip.hidden = true;
  }
  const snap = x => { const st = cfg.stops; if (!st || !st.length) return x; let b = st[0]; for (const s of st) if (Math.abs(s - x) < Math.abs(b - x)) b = s; return b; };
  svg.addEventListener('pointermove', e => { if (!cfg) return; const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * (cfg.w / r.width); active = true; cur = clamp(cfg.free ? inv(px) : snap(inv(px)), cfg.x0, cfg.x1); paintCursor(); });
  svg.addEventListener('pointerleave', () => { if (document.activeElement === svg) return; active = false; cur = null; paintCursor(); });
  svg.addEventListener('focus', () => { active = true; if (cur == null && cfg) cur = cfg.start != null ? cfg.start : cfg.x1; paintCursor(); });
  svg.addEventListener('blur', () => { active = false; cur = null; keyed = false; paintCursor(); });
  svg.addEventListener('keydown', e => {
    if (!cfg || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault(); e.stopPropagation();
    const st = cfg.stops && cfg.stops.length ? cfg.stops : [cfg.x0, cfg.x1]; let i = st.indexOf(snap(cur ?? cfg.x1));
    if (e.key === 'ArrowLeft') i = Math.max(0, i - 1); else if (e.key === 'ArrowRight') i = Math.min(st.length - 1, i + 1); else if (e.key === 'Home') i = 0; else i = st.length - 1;
    cur = st[i]; keyed = true; paintCursor();
    const r = cfg.at(cur); if (r) live.textContent = r.rows.map(x => x.join(' ')).join(', ');
  });
  return { render, get active() { return active; }, get keyed() { return keyed; } };
}

// time axis of the session: ticks counted back from now
function sessionTicks(now, x0) {
  const span = now - x0, steps = [2e3, 5e3, 10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 1800e3, 3600e3, 7200e3, 21600e3];
  const st = steps.find(s => span / s <= 4) || steps[steps.length - 1], out = [{ x: now, label: t('now'), anchor: 'end' }];
  for (let k = 1; k * st <= span + 1; k++) out.push({ x: now - k * st, label: '−' + relTime(k * st) });
  return out.filter(x => x.x >= x0 - 1).slice(0, 5);
}
// the recorded points of a key, with the first one at page load and a last one at now
function pointsOf(key, cur) {
  const h = hist.get(key), now = Date.now();
  if (!h || !h.v.length) return { pts: [[T0, cur]], changes: 0, x0: T0, now, h: null };
  const pts = h.t.map((tt, i) => [tt, h.v[i]]);
  const x0 = h.dropped ? h.t[0] : Math.min(T0, h.t[0]);
  if (pts[0][0] > x0) pts.unshift([x0, pts[0][1]]);
  return { pts, changes: h.v.length - 1, x0, now, h };
}
const valueAt = (pts, x) => { let v = pts[0][1]; for (const p of pts) { if (p[0] <= x) v = p[1]; else break; } return v; };

function niceDomain(lo, hi, pad, minSpan) {
  if (hi - lo < minSpan) { const m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; }
  const p = Math.max((hi - lo) * 0.12, pad); return [lo - p, hi + p];
}

// session plot of a series: lines for numbers, steps for states and loads
function sessionConfig(s, w, cur) {
  const SV = app.statevars, { pts, changes, x0, now } = pointsOf(s.key, cur), M = { l: 44, r: 12, t: 16, b: 24 }, H = 118;
  const cfg = { w, h: H, m: M, x0, x1: now, xticks: sessionTicks(now, x0), bands: [], lines: [], stops: [], vlines: [] };
  let yfun, fmtv, lane = null, lines2 = null, sum;
  const rel = x => t('{n} ago', { n: relTime(now - x) });
  if (s.kind === 'state') {
    const vals = s.vals, idx = v => Math.max(0, vals.indexOf(v));
    cfg.y0 = -0.6; cfg.y1 = vals.length - 0.4; cfg.yticks = vals.map((v, i) => ({ y: i, label: sname(s, v) }));
    cfg.m = { ...M, l: 62 };
    cfg.lines.push({ pts: pts.map(p => [p[0], idx(p[1])]), step: true, cls: 'main' });
    yfun = x => idx(valueAt(pts, x)); fmtv = v => sname(s, v); lane = true;
    const last = pts[pts.length - 1];
    sum = changes ? t('Since the page opened (changes: {n}): now {state} for {time}.', { n: fmtNum(changes), state: sname(s, last[1]), time: relTime(now - last[0]) }) : t('Since the page opened: no change, {state}.', { state: sname(s, last[1]) });
    cfg.at = x => { const v = valueAt(pts, x); return { x, rows: [[clock(x) + ' (' + rel(x) + ')', sname(s, v)]], dots: [[x, idx(v), 'main']] }; };
  } else {
    const isW = s.kind === 'load' || s.kind === 'power', tconv = s.temp ? conv : (x => x);
    const vs = pts.map(p => tconv(p[1])); let spts = null;
    if (s.temp) { const sp = pointsOf('v|room-setpoint|' + s.tid, SV.setpointOf ? SV.setpointOf(s.tid) : null); if (sp.h) spts = sp.pts.map(p => [p[0], conv(p[1])]); }
    const all = vs.concat(spts ? spts.map(p => p[1]) : []);
    let lo = Math.min(...all), hi = Math.max(...all);
    if (isW) { lo = 0; hi = Math.max(hi, s.kind === 'power' ? s.max() : 1) * 1.08; if (s.kind === 'load') hi = Math.max(hi, 10); } else [lo, hi] = niceDomain(lo, hi, s.temp ? 0.5 : (hi - lo || 1) * 0.1, s.temp ? 2 : 0);
    const ticks = niceTicks(lo, hi, 5); cfg.y0 = isW ? 0 : lo; cfg.y1 = hi;
    cfg.yticks = ticks.map(y => ({ y, label: isW ? fmtNum(Math.round(y)) : fmtNum(y, { maximumFractionDigits: s.temp ? 1 : 2 }) }));
    cfg.yunit = isW ? 'W' : s.temp ? tUnit() : unitOf(s.vid);
    if (spts) cfg.lines.push({ pts: spts, step: true, cls: 'set' });
    cfg.lines.push({ pts: pts.map((p, i) => [p[0], vs[i]]), step: isW, cls: 'main' });
    yfun = x => tconv(valueAt(pts, x)); fmtv = v => (isW ? watts(v) : s.temp ? fmt.temp(v) : showVal(s, v));
    const mn = Math.min(...pts.map(p => p[1])), mx = Math.max(...pts.map(p => p[1])), last = pts[pts.length - 1][1];
    sum = changes ? t('Since the page opened (changes: {n}): min {min}, max {max}, now {now}.', { min: fmtv(mn), max: fmtv(mx), now: fmtv(last), n: fmtNum(changes) }) : t('Since the page opened: no change, {now}.', { now: fmtv(last) });
    cfg.at = x => { const v = valueAt(pts, x); return { x, rows: [[clock(x) + ' (' + rel(x) + ')', fmtv(v)]], dots: [[x, tconv(v), 'main']] }; };
  }
  cfg.stops = [...new Set(pts.map(p => p[0]).concat([now]))].sort((a, b) => a - b);
  cfg.free = true; cfg.start = now; cfg.summary = sum; void yfun; void lane; void lines2;
  return cfg;
}

// the model's day of a room: hourly curve, outdoor, comfortable band, now, sunrise and sunset
function dayData(roomId) {
  const th = app.thermal, last = th && th.last && th.last(); if (!last) return null;
  const z = th.zones.find(q => q.guid === roomId); if (!z) return null;
  const cur = app.sun.get(); if (last.date !== cur.date) return { stale: last.date, date: cur.date };
  const hours = [], tin = [], tout = [];
  for (let h = 0; h <= 24; h++) { hours.push(h); tin.push(last.temps[z.i][h * 6]); tout.push(last.tOut[h * 6]); }
  const st = app.sun.sunTimes(last.date) || {};
  return { date: last.date, hours, tin, tout, sunrise: st.sunrise, sunset: st.sunset, now: cur.time, set: z.set };
}
function dayConfig(s, d, w) {
  const SV = app.statevars, M = { l: 44, r: 12, t: 18, b: 24 };
  const sp = SV.setpointOf(s.tid), c = num(sp) ? sp : d.set;
  let comfy = null; for (const l of s.v.levels) if (l.min < 0 && l.max > 0 && s.v.relativeTo) comfy = l;
  const band = comfy ? [{ y0: conv(c + comfy.min), y1: conv(c + comfy.max), color: comfy.color, op: 0.2 }] : [];
  const ti = d.tin.map(conv), to = d.tout.map(conv);
  const lo0 = Math.min(...ti, ...to, ...(band.length ? [band[0].y0] : [])), hi0 = Math.max(...ti, ...to, ...(band.length ? [band[0].y1] : []));
  const [lo, hi] = niceDomain(lo0, hi0, 0.6, 3), ticks = niceTicks(lo, hi, 5);
  const cfg = { w, h: 150, m: M, x0: 0, x1: 24, y0: lo, y1: hi, bands: band, xticks: [0, 6, 12, 18, 24].map(h => ({ x: h, label: h === 24 ? '24:00' : hhmm(h), anchor: h === 0 ? 'start' : h === 24 ? 'end' : 'middle' })), yticks: ticks.map(y => ({ y, label: fmtNum(y, { maximumFractionDigits: 1 }) })), yunit: tUnit(),
    lines: [{ pts: d.hours.map((h, i) => [h, to[i]]), cls: 'out' }, { pts: d.hours.map((h, i) => [h, ti[i]]), cls: 'main' }], vlines: [], stops: d.hours };
  if (num(d.sunrise)) cfg.vlines.push({ x: d.sunrise, cls: 'sun', label: hhmm(d.sunrise) });
  if (num(d.sunset)) cfg.vlines.push({ x: d.sunset, cls: 'sun', label: hhmm(d.sunset) });
  cfg.vlines.push({ x: d.now, cls: 'now' });
  cfg.start = Math.round(d.now);
  const f = x => fmt.temp(x);
  cfg.at = h => { const i = clamp(Math.round(h), 0, 24); return { x: i, rows: [[hhmm(i), f(ti[i])], [t('Outdoor'), f(to[i])]], dots: [[i, ti[i], 'main'], [i, to[i], 'out']] }; };
  let imin = 0, imax = 0; d.tin.forEach((v, i) => { if (v < d.tin[imin]) imin = i; if (v > d.tin[imax]) imax = i; });
  const nowT = d.tin[Math.min(24, Math.floor(d.now))] + (d.tin[Math.min(24, Math.floor(d.now) + 1)] - d.tin[Math.min(24, Math.floor(d.now))]) * (d.now - Math.floor(d.now));
  cfg.summary = t('Model day {date}: min {min} at {tmin}, max {max} at {tmax}; outdoor {omin} to {omax}; now {now} at {at}. Sunrise {sr}, sunset {ss}.', { date: dateText(d.date), min: f(ti[imin]), tmin: hhmm(imin), max: f(ti[imax]), tmax: hhmm(imax), omin: f(Math.min(...to)), omax: f(Math.max(...to)), now: f(nowT), at: hhmm(d.now), sr: num(d.sunrise) ? hhmm(d.sunrise) : '–', ss: num(d.sunset) ? hhmm(d.sunset) : '–' });
  return cfg;
}
const dateText = ds => { const [y, m, dd] = String(ds).split('-').map(Number); return fmtDate(new Date(Date.UTC(y, m - 1, dd, 12)), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };

// ---------- the card ----------
const cards = new Map();   // id -> card
let z = 60, timer = 0, lastRev = -1, lastDraw = 0, cssDone = false, forceAll = false, prevFocus = null;
const whatLine = ser => { const l = ser.map(x => x.label).filter((v, i, a) => a.indexOf(v) === i); return l.slice(0, 3).join(' · ') + (l.length > 3 ? ' · +' + (l.length - 3) : ''); };
const sname = (s, v) => (s.name ? s.name(v) : stateName(v));
const tone = v => (v === 'alarm' ? 'bad' : v === 'on' || v === 'open' || v === 'live' ? 'on' : v === 'tilted' ? 'mid' : 'off');

function css() {
  if (cssDone) return; cssDone = true;
  const st = document.createElement('style'); st.id = 'readingsStyle';
  st.textContent = `.rdc{position:fixed;z-index:60;width:min(360px,calc(100vw - 16px));max-height:min(60vh,560px);display:flex;flex-direction:column;background:var(--s1);color:var(--ink);border:1px solid var(--line2);border-radius:var(--r3);box-shadow:var(--shadow-2);font:var(--fs-md)/1.35 var(--font);font-variant-numeric:tabular-nums}
.rdc:focus{outline:none}.rdc:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.rdh{display:flex;align-items:flex-start;gap:var(--sp-2);padding:var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-3);border-bottom:1px solid var(--line);cursor:grab;touch-action:none;user-select:none}
.rdc.drag .rdh{cursor:grabbing}
.rdt{flex:1;min-width:0}.rdt b{display:block;font-size:var(--fs-lg);font-weight:600;overflow-wrap:anywhere}.rdt span{display:block;font-size:var(--fs-sm);color:var(--dim)}
.rdt .rdw{font-size:var(--fs-xs)}
.rdh button{flex:none;width:var(--hit);height:var(--hit);display:grid;place-items:center;background:none;border:0;border-radius:var(--r2);color:var(--dim);cursor:pointer}
.rdh button:hover{background:var(--s3);color:var(--ink)}.rdh button:focus-visible{outline:2px solid var(--accent)}.rdh button[aria-pressed=true]{color:var(--accent);background:var(--accent-weak)}
.rdb{overflow:auto;padding:var(--sp-2) var(--sp-3) var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-3);overscroll-behavior:contain}
.rds{display:flex;flex-direction:column;gap:6px}.rds+.rds{border-top:1px solid var(--line);padding-top:var(--sp-3)}
.rds h4{margin:0;font-size:var(--fs-sm);font-weight:600;color:var(--ink2)}
.rds h5{margin:2px 0 0;font-size:var(--fs-xs);font-weight:500;color:var(--dim)}
.rdg{display:flex;align-items:center;gap:var(--sp-3)}
.rdg>div:first-child:has(.rdgauge){flex:none;width:min(168px,50%)}
.rdgauge{display:block;width:100%;height:auto}
.rdtrack{stroke:var(--s3)}.rdneedle{stroke:var(--ink);stroke-width:2.2;stroke-linecap:round}.rdhub{fill:var(--ink)}.rdsp{stroke:var(--ink);stroke-width:2;stroke-linecap:round}
.rdtx{fill:var(--dim);font-size:11px;font-family:var(--font);font-variant-numeric:tabular-nums}
.rdv{display:flex;flex-direction:column;gap:3px;min-width:0}.rdv b{font-size:22px;line-height:1.1;font-weight:600}.rdv small{font-size:var(--fs-xs);color:var(--dim)}
.rdg>.rdv>.rdchip:only-child{font-size:var(--fs-lg);padding:3px 12px}
.rdchip{display:inline-flex;align-items:center;gap:5px;align-self:flex-start;padding:1px 8px;border-radius:99px;border:1px solid var(--line2);font-size:var(--fs-sm);color:var(--ink2);background:var(--s2)}
.rdchip i{width:8px;height:8px;border-radius:50%;background:var(--dim);flex:none}.rdchip.on i{background:var(--accent)}.rdchip.mid i{background:var(--warn)}.rdchip.bad i{background:var(--bad)}.rdchip.bad{color:var(--bad)}
.rdleg{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:var(--fs-xs);color:var(--dim)}.rdleg span{display:inline-flex;align-items:center;gap:4px}.rdleg i{width:9px;height:9px;border-radius:2px;flex:none}
.rdsup{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:var(--fs-sm);color:var(--ink2)}
.rdplot{position:relative}
.rdsvg{display:block;width:100%;height:auto;overflow:visible;border-radius:var(--r2)}.rdsvg:focus{outline:none}.rdsvg:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.rdgrid{stroke:var(--line);stroke-width:1}.rdaxis{stroke:var(--line2);stroke-width:1}.rdtick{stroke:var(--line2)}
.rdline{stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.rdline.main{stroke:var(--accent)}.rdline.out{stroke:var(--dim);stroke-width:1.5;opacity:.85}.rdline.set{stroke:var(--ink2);stroke-width:1.25;stroke-dasharray:4 3}
.rdvl{stroke:var(--line2);stroke-width:1;stroke-dasharray:2 3}.rdvl.now{stroke:var(--ink2);stroke-dasharray:none;stroke-width:1.25}.rdvt{font-size:10px}
.rdrule{stroke:var(--ink2);stroke-width:1}.rddot{fill:var(--s1);stroke-width:2}.rddot.main{stroke:var(--accent)}.rddot.out{stroke:var(--dim)}
.rdtip{position:absolute;top:2px;z-index:2;pointer-events:none;background:var(--s2);border:1px solid var(--line2);border-radius:var(--r2);padding:3px 7px;font-size:var(--fs-xs);white-space:nowrap;box-shadow:var(--shadow-1)}.rdtip span{color:var(--dim)}
.rdsum{font-size:var(--fs-xs);color:var(--dim);margin-top:3px}
.rdsr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.rdbtn{align-self:flex-start;padding:4px 10px;border-radius:var(--r2);border:1px solid var(--line2);background:var(--s2);color:var(--ink);font:inherit;font-size:var(--fs-sm);cursor:pointer;min-height:var(--hit)}.rdbtn:hover{background:var(--s3)}.rdbtn:focus-visible{outline:2px solid var(--accent)}
.rdnote{font-size:var(--fs-xs);color:var(--dim)}
.rdc.sm{width:min(280px,calc(100vw - 16px))}.rdc.sm .rdw{display:none}
.rdm{display:none}
.rdc.min{width:200px;height:64px;max-height:none;overflow:hidden;cursor:grab;touch-action:none;user-select:none;border-left:3px solid var(--rdlv,var(--line2));box-shadow:var(--shadow-1)}
.rdc.min.drag{cursor:grabbing}
.rdc.min .rdh,.rdc.min .rdb{display:none}
.rdc.min .rdm{display:flex;flex-direction:column;justify-content:space-between;box-sizing:border-box;width:100%;height:100%;padding:3px 3px 6px 8px;min-width:0}
.rdm-t{display:flex;align-items:center;gap:2px;min-width:0}
.rdm-n{flex:1;min-width:0;font-size:var(--fs-sm);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rdm-t button{flex:none;width:24px;height:24px;display:grid;place-items:center;padding:0;background:none;border:0;border-radius:var(--r2);color:var(--dim);cursor:pointer}
.rdm-t button:hover{background:var(--s3);color:var(--ink)}.rdm-t button:focus-visible{outline:2px solid var(--accent)}
.rdm-v{display:flex;align-items:center;gap:6px;min-width:0;padding-right:5px}
.rdm-val{flex:none;font-size:20px;font-weight:600;line-height:1;white-space:nowrap}
.rdm-lv{flex:1;min-width:0;display:flex;align-items:center;gap:4px;font-size:var(--fs-xs);color:var(--dim);overflow:hidden;white-space:nowrap}.rdm-lv i{width:8px;height:8px;border-radius:50%;flex:none}
.rdm-sp{flex:none;width:44px;height:20px}.rdm-sp svg{display:block;width:100%;height:100%}
.rdsl{fill:none;stroke:var(--accent);stroke-width:1.5;stroke-linejoin:round}.rdsl.flat{stroke:var(--dim);stroke-dasharray:3 3;opacity:.7}.rdsn{stroke:var(--ink2);stroke-width:1}
.rdp{display:flex;flex-direction:column;font-variant-numeric:tabular-nums}
.rdi{display:flex;flex-direction:column;gap:3px;padding:6px 0}.rdi+.rdi{border-top:1px solid var(--line)}.rdi:first-child{padding-top:0}
.rdi-h{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.rdi-l{min-width:0;color:var(--dim);overflow-wrap:anywhere}
.rdi-v{flex:none;font-size:var(--fs-lg);font-weight:600;white-space:nowrap}
.rdi-c{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
.rdi-sp svg{display:block;width:100%;height:24px}
.rdbar{position:relative;height:6px;margin:5px 0 4px;border-radius:3px;background:var(--s3)}
.rdbar i{position:absolute;top:0;bottom:0;opacity:.85}.rdbar i:first-child{border-radius:3px 0 0 3px}.rdbar i:last-of-type{border-radius:0 3px 3px 0}
.rdbar b{position:absolute;top:-4px;width:3px;height:14px;margin-left:-1.5px;border-radius:1px;background:var(--ink);box-shadow:0 0 0 1px var(--s1)}
.rdbar u{position:absolute;top:-2px;width:0;height:10px;border-left:2px dotted var(--ink2);margin-left:-1px;text-decoration:none}
.rdp-f{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
@media (max-width:640px){.rdc,.rdc.sm{left:0!important;right:0;top:auto!important;bottom:54px;width:auto;max-height:60vh;border-radius:var(--r3) var(--r3) 0 0}.rdh{cursor:default}.rdgauge{max-width:100%}
.rdc.min{left:0!important;right:0;top:auto!important;bottom:calc(54px + var(--rdi,0) * 42px);width:auto;height:40px;border-radius:var(--r3) var(--r3) 0 0;cursor:pointer}
.rdc.min .rdm{flex-direction:row;align-items:center;gap:8px;padding:2px 4px 2px 8px}.rdc.min .rdm-t{display:contents}.rdc.min .rdm-n{order:0}.rdc.min .rdm-v{order:1;flex:none;padding:0}.rdc.min .rdm-t button{order:2}.rdc.min .rdm-sp,.rdc.min .rdm-lv{display:none}.rdsz{display:none!important}}
@media (pointer:coarse){.rdm-t button{width:32px;height:32px}}`;
  document.head.appendChild(st);
}

const ICON_PIN = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M10 1.5l4.5 4.5-1.8.6-2.4 2.4.3 3.2-1 1L6.2 9.8 2.5 13.5l-.7-.7 3.7-3.7L2.3 5.9l1-1 3.2.3 2.4-2.4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
const ICON_X = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function chipHtml(text, tn) { return `<span class="rdchip ${tn || ''}"><i></i>${esc(text)}</span>`; }

// builds the DOM of one series, returns {el, update()}
function buildSection(s, card) {
  const sec = document.createElement('section'); sec.className = 'rds';
  const width = () => Math.max(220, (card.body.clientWidth || 300) - 0);
  const h4 = document.createElement('h4'); h4.textContent = s.label; sec.append(h4);
  const upd = [];
  const addPlot = (title, builder, aria) => {
    const wrap = document.createElement('div'), cap = document.createElement('h5'), slot = document.createElement('div'), host = document.createElement('div');
    wrap.append(cap, slot, host); sec.append(wrap);
    const p = makePlot(host, aria); let sig = '';
    upd.push(force => {
      const r = builder(); if (!r) { wrap.hidden = true; return; } wrap.hidden = false;
      cap.textContent = r.title;
      if (r.node) { if (!slot.firstChild) slot.replaceChildren(r.node()); host.hidden = true; sig = ''; return; }
      slot.replaceChildren(); host.hidden = false;
      if ((p.active || p.keyed) && !force) return;
      const w = Math.round(width()), key = r.sig + '|' + w;
      if (key === sig && !force) return; sig = key;
      p.render(r.cfg());
    });
    return p;
  };
  if (s.kind === 'chip') {
    const el = document.createElement('div'); sec.append(el);
    upd.push(() => { const c = s.get(); el.innerHTML = chipHtml(c.text, c.tone); });
  } else if (s.kind === 'state') {
    const row = document.createElement('div'); row.className = 'rdg'; sec.append(row);
    upd.push(() => { const v = s.get(); row.innerHTML = `<div class="rdv">${chipHtml(sname(s, v), tone(v))}</div>`; });
    const key = s.key; void key;
    addPlot('', () => { const v = s.get(), pp = pointsOf(s.key, v); return { title: t('Since the page opened'), sig: pp.pts.length + '|' + pp.pts[pp.pts.length - 1][1] + '|' + Math.floor(Date.now() / 10000) + '|' + lang, cfg: () => sessionConfig(s, width(), v) }; }, s.label + ' · ' + t('Since the page opened'));
  } else {
    // a gauge (numeric variable, load or power)
    const row = document.createElement('div'); row.className = 'rdg'; const gh = document.createElement('div'), vv = document.createElement('div'); vv.className = 'rdv'; row.append(gh, vv);
    const leg = document.createElement('div'); leg.className = 'rdleg'; sec.append(row, leg);
    const spec = () => (s.kind === 'gauge' ? gaugeSpec(s) : s.kind === 'load' ? loadSpec(s) : powerSpec(s));
    let gsig = '';
    upd.push(force => {
      const g = spec(), sg = [g.val, g.sp, g.lo, g.hi, ui.units, lang, g.levelName].join('|'); if (sg === gsig && !force) return; gsig = sg;
      gh.innerHTML = gaugeSvg(s, g);
      const vt = s.kind === 'gauge' ? showVal(s, g.val) : watts(g.val);
      const tn = s.kind === 'load' ? (g.val > g.max ? 'bad' : g.val > g.max * 0.8 ? 'mid' : 'on') : s.kind === 'power' ? (g.val > 0 ? 'on' : 'off') : (g.level && /hot|cold|damp|poor|freez|condens|low|dry/.test(g.level.id) ? 'mid' : 'on');
      let sub = '';
      if (g.sp != null) sub = `<small>${esc(t('Set point {v}', { v: s.temp ? fmt.temp(g.sp) : showVal(s, g.sp) }))}</small>`;
      else if (s.kind === 'load') sub = `<small>${esc(((load(s.id) || {}).circuits || 1) > 1 ? t('of {max} connected in all', { max: watts(g.max) }) : t('of {max} rated', { max: watts(g.max) }))}</small>`;
      else if (s.kind === 'power') sub = `<small>${esc(t('of {max} rated', { max: watts(g.max) }))}</small>`;
      vv.innerHTML = `<b>${esc(vt)}</b>${g.levelName ? chipHtml(g.levelName, tn) : ''}${sub}`;
      gh.firstChild && gh.firstChild.setAttribute('role', 'img');
      leg.innerHTML = g.bands.map(b => `<span><i style="background:${b.color}"></i>${esc(b.name)}</span>`).join('');
      gh.setAttribute('aria-label', `${s.label}: ${vt}${g.levelName ? ', ' + g.levelName : ''}`);
    });
    // plots
    if (s.kind === 'gauge' && s.temp && s.room) {
      addPlot('', () => {
        const d = dayData(s.tid);
        if (!d || d.stale) autoRun();
        if (!d) return { title: t('Model day'), node: () => dayButton(null, s, card) };
        if (d.stale) return { title: t('Model day'), node: () => dayButton(d, s, card) };
        return { title: t('Model day {date}', { date: dateText(d.date) }) + ' · ' + t('thermal model, not measured'), sig: [d.date, d.now.toFixed(2), ui.units, lang, d.tin[12].toFixed(2), s.get().toFixed(2), (app.statevars.setpointOf(s.tid) || 0)].join('|'), cfg: () => dayConfig(s, d, width()) };
      }, s.label + ' · ' + t('Model day'));
      legendDay(sec);
    }
    const hasSession = () => { const h = hist.get(s.key); return (h && h.v.length > 1) || s.primary || s.kind !== 'gauge'; };
    addPlot('', () => {
      if (!hasSession()) return null;
      const v = s.get(), pp = pointsOf(s.key, v);
      return { title: t('Since the page opened'), sig: pp.pts.length + '|' + pp.pts[pp.pts.length - 1][1] + '|' + Math.floor(Date.now() / 10000) + '|' + ui.units + '|' + lang + '|' + (s.temp ? (hist.get('v|room-setpoint|' + s.tid) || { v: [] }).v.length : 0), cfg: () => sessionConfig(s, width(), v) };
    }, s.label + ' · ' + t('Since the page opened'));
  }
  return { el: sec, update: force => upd.forEach(f => f(force)) };
}
function legendDay(sec) {
  const el = document.createElement('div'); el.className = 'rdleg';
  el.innerHTML = `<span><i style="background:var(--accent)"></i>${esc(t('Room'))}</span><span><i style="background:var(--dim)"></i>${esc(t('Outdoor'))}</span><span><i style="background:#4caf50;opacity:.5"></i>${esc(t('Comfortable range'))}</span>`;
  sec.append(el);
}
// the model's day takes about 0.1 s: it is run when a card needs it (once at a time; a failure leaves the button)
let runState = 0, runFailed = '';   // 0 idle, 1 running
function autoRun() {
  if (runState || runFailed || !app.loadThermal || !app.svc) return;
  runState = 1;
  setTimeout(async () => { try { const th = await app.loadThermal(); th.run(); runFailed = ''; } catch (e) { runFailed = String(e && e.message || e); } finally { runState = 0; } }, 30);
}
function dayButton(d, s, card) {
  const w = document.createElement('div'); w.style.cssText = 'display:flex;flex-direction:column;gap:6px';
  const b = document.createElement('button'); b.type = 'button'; b.className = 'rdbtn';
  const date = app.sun.get().date;
  b.textContent = d && d.stale ? t('Run the thermal day for {date}', { date: dateText(date) }) : t('Run the thermal day');
  const n = document.createElement('div'); n.className = 'rdnote'; n.textContent = d && d.stale ? t('The last run was for {date}.', { date: dateText(d.stale) }) : t('The curve is the thermal model for this room: it needs one run.');
  if (runFailed) n.textContent = runFailed;
  else if (runState) { b.disabled = true; b.textContent = t('Running…'); }
  b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = t('Running…'); runFailed = '';
    try { const th = await app.loadThermal(); await new Promise(r => setTimeout(r, 30)); th.run(); } catch (e) { n.textContent = runFailed = String(e && e.message || e); b.disabled = false; b.textContent = t('Run the thermal day'); }
  });
  w.append(b, n); void card; void s; return w;
}

const isNarrow = () => matchMedia('(max-width:640px)').matches;
const MIN_W = 200, MIN_H = 64, GAP = 8;
const pinMem = new Map();   // id -> {min}: a pinned card closed in this session comes back as it was (pinned, small or not)
let minSeq = 0;
const ICON_MIN = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 12h9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>';
const ICON_EXP = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>';
const ICON_SZ = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M2.5 7h11" stroke="currentColor" stroke-width="1.3"/></svg>';

// the free area of the page the tiles may stack in: the 3D stage
const stageRect = () => { const c = app.renderer && app.renderer.domElement, p = c && c.parentElement, r = (p || document.body).getBoundingClientRect(); return { left: Math.max(0, r.left), top: Math.max(0, r.top), right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom) }; };
// (the first-person HUD is one overlay over the whole view: its parts are the obstacles, not the overlay; the same for the flight's)
const OBSTACLES = ['#minimap', '#clock', '#compass', '#legend', '#hud', '#walkUi .wk-room', '#walkUi .wk-target', '#walkUi .wk-help', '#walkUi .wk-exit', '#walkUi .wk-use', '#walkUi .wk-stick', '#walkUi .wk-free', '#walkUi .wk-flying', '#walkUi .wk-capture', '.fy-help', '.fy-speed', '.fy-pos', '.fy-stick', '.fy-slider', '#rail'];
function obstacles() {
  const out = [];
  for (const sel of OBSTACLES) {
    const e = document.querySelector(sel); if (!e || e.hidden) continue;
    const r = e.getBoundingClientRect(), cs = getComputedStyle(e); if (r.width < 4 || r.height < 4 || cs.display === 'none' || cs.visibility === 'hidden') continue;
    out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  }
  return out;
}
const hit = (a, b) => a.left < b.right + 4 && a.right > b.left - 4 && a.top < b.bottom + 4 && a.bottom > b.top - 4;
const tileAt = (l, tp) => ({ left: l, top: tp, right: l + MIN_W, bottom: tp + MIN_H });
const coversCentre = r => { const s = stageRect(), cx = (s.left + s.right) / 2, cy = (s.top + s.bottom) / 2; return cx >= r.left - 12 && cx <= r.right + 12 && cy >= r.top - 12 && cy <= r.bottom + 12; };
// the tiles of minimised cards: one the user put somewhere stays there; the others stack down the right edge of the stage, each in the first
// place that touches neither another tile nor the minimap, the clock, the compass, the legend or the first-person HUD. At 640 px they are slim bars above the rail.
function layoutMin() {
  const mins = [...cards.values()].filter(c => c.min).sort((a, b) => a.minSeq - b.minSeq);
  if (!mins.length) return;
  if (isNarrow()) { mins.forEach((c, i) => c.el.style.setProperty('--rdi', String(i))); return; }
  const st = stageRect(), placed = obstacles();
  for (const c of mins) if (c.kept) { const r = c.el.getBoundingClientRect(); placed.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }); }
  for (const c of mins) {
    if (c.kept) continue;
    let spot = null;
    for (let col = 0; col < 6 && !spot; col++) for (let row = 0; row < 14; row++) {
      const l = st.right - GAP - MIN_W - col * (MIN_W + GAP), tp = st.top + GAP + row * (MIN_H + GAP);
      if (l < st.left + GAP || tp + MIN_H > st.bottom - GAP) break;
      const r = tileAt(l, tp); if (!placed.some(o => hit(r, o))) { spot = r; break; }
    }
    if (!spot) spot = tileAt(clamp(st.right - GAP - MIN_W, GAP, innerWidth - MIN_W - GAP), st.top + GAP);
    c.el.style.left = spot.left + 'px'; c.el.style.top = spot.top + 'px'; placed.push(spot);
  }
}

function placeCard(c, x, y, beside) {
  const el = c.el, r = el.getBoundingClientRect(), W = innerWidth, H = innerHeight;
  if (isNarrow()) { el.style.left = el.style.top = ''; return; }
  let px, py;
  if (beside) { px = beside.left - r.width - 12; py = y == null ? beside.top : y; }   // to the left of the inspector, at the height of what was clicked
  else { px = x == null ? W - r.width - 16 : x + 14; py = y == null ? 64 : y + 8; }
  px = clamp(px, 8, Math.max(8, W - r.width - 8)); py = clamp(py, 8, Math.max(8, H - Math.min(r.height, H - 16) - 8));
  el.style.left = px + 'px'; el.style.top = py + 'px';
}
function keepInside(c) {
  if (isNarrow()) return;
  const el = c.el, r = el.getBoundingClientRect();
  el.style.left = clamp(r.left, 8, Math.max(8, innerWidth - r.width - 8)) + 'px'; el.style.top = clamp(r.top, 8, Math.max(8, innerHeight - r.height - 8)) + 'px';
}
function applySize() {
  const sm = !!ui.rdSmall;
  for (const c of cards.values()) { c.el.classList.toggle('sm', sm); if (c.szBtn) c.szBtn.setAttribute('aria-pressed', String(sm)); }
  requestAnimationFrame(() => { for (const c of cards.values()) if (!c.min) { keepInside(c); try { c.update(true); } catch (e) { console.warn('[building] readings size', e); } } });
}

export function open(id, o = {}) {
  css(); startRecorder();
  const ser = seriesOf(id); if (!ser.length) return false;
  const ex = cards.get(id);
  if (ex) { if (ex.min) minimise(id, false); ex.el.style.zIndex = ++z; if ((o.x != null || o.beside) && !ex.moved) placeCard(ex, o.x, o.y, o.beside); ex.el.focus({ preventScroll: true }); ex.update(true); return true; }
  for (const [k, c] of [...cards]) if (!c.pinned && !c.min) closeCard(k, false);
  prevFocus = document.activeElement;
  const el = document.createElement('div'); el.className = 'rdc' + (ui.rdSmall ? ' sm' : ''); el.setAttribute('role', 'dialog'); el.tabIndex = -1; el.style.zIndex = ++z; el.dataset.id = id;
  const name = nameOf(id), th = app.svc && app.svc.thingFor ? app.svc.thingFor(id) : null, node = app.nodeByGuid && app.nodeByGuid.get(id);
  const kind = kindOf(id);
  let type = kind === 'room' ? t('Room') : th ? app.svc.names.type(th.d.type) : node ? pretty(node.c) : '';
  const rid = kind === 'room' ? null : th && th.d.room ? th.d.room : null;
  const sub = [type, rid ? roomNameOf(rid) : ''].filter(Boolean).join(' · ');
  const bt = (cls, label, icon, pressed) => `<button type="button" class="${cls}"${pressed != null ? ` aria-pressed="${pressed}"` : ''} title="${esc(label)}" aria-label="${esc(label)}">${icon}</button>`;
  el.setAttribute('aria-label', t('Readings: {name}', { name }));
  el.innerHTML = `<div class="rdh"><div class="rdt"><b>${esc(name)}</b><span>${esc(sub)}</span><span class="rdw">${esc(whatLine(ser))}</span></div>${bt('rdsz', t('Small card'), ICON_SZ, !!ui.rdSmall)}${bt('rdmin', t('Minimise'), ICON_MIN, false)}${bt('rdpin', t('Keep this card open'), ICON_PIN, false)}${bt('rdx', t('Close'), ICON_X)}</div><div class="rdb"></div>`
    + `<div class="rdm"><div class="rdm-t"><b class="rdm-n">${esc(name)}</b>${bt('rdm-exp', t('Expand'), ICON_EXP)}${bt('rdm-x', t('Close'), ICON_X)}</div><div class="rdm-v"></div></div>`;
  const body = el.querySelector('.rdb'), mv = el.querySelector('.rdm-v');
  const card = { id, el, body, pinned: false, moved: false, min: false, kept: false, minMoved: false, minSeq: 0, exp: null, secs: [], update: null, main: ser.find(s => s.primary) || ser.find(s => s.kind !== 'chip') || ser[0], mhtml: '' };
  document.body.append(el);
  if (th && th.kind === 'node' && !ser.some(x => x.key === 'l|' + id)) {
    const sup = document.createElement('div'); sup.className = 'rdsup'; body.append(sup);
    card.sup = () => { const live = th.live, why = app.svc.names.why(id); sup.innerHTML = `<span>${esc(t('Supply'))}</span>${chipHtml(live ? t('live') : (why ? why.text : t('no supply')), live ? 'on' : 'bad')}`; };
  }
  for (const s of ser) { const sec = buildSection(s, card); card.secs.push(sec); body.append(sec.el); }
  card.full = force => { if (card.sup) card.sup(); for (const s of card.secs) s.update(force); };
  card.updateMini = () => {
    let r; try { r = rowSpec(card.main); } catch { return; }
    const col = r.level ? r.level.color : TONE_COLOR[r.tone] || 'var(--line2)', lv = r.level ? `<i style="background:${col}"></i>${esc(r.level.name)}` : esc(r.kind === 'state' ? r.since : r.sub || r.label);
    const h = `<span class="rdm-val">${esc(r.text)}</span><span class="rdm-lv">${lv}</span><span class="rdm-sp">${r.spark ? sparkSvg(r.spark, 44, 20) : ''}</span>`;
    el.style.setProperty('--rdlv', col);
    if (h !== card.mhtml) { card.mhtml = h; mv.innerHTML = h; el.setAttribute('aria-label', t('Readings: {name}', { name }) + ': ' + r.text); }
  };
  card.update = force => (card.min ? card.updateMini() : card.full(force));
  cards.set(id, card);
  card.update(true); placeCard(card, o.x, o.y, o.beside); card.update(true);
  card.pinBtn = el.querySelector('.rdpin'); card.minBtn = el.querySelector('.rdmin'); card.szBtn = el.querySelector('.rdsz');
  card.pinBtn.addEventListener('click', () => { card.pinned = !card.pinned; card.pinBtn.setAttribute('aria-pressed', String(card.pinned)); });
  card.minBtn.addEventListener('click', () => minimise(id, true));
  card.szBtn.addEventListener('click', () => { ui.rdSmall = !ui.rdSmall; saveUi(); applySize(); });
  el.querySelector('.rdx').addEventListener('click', () => closeCard(id, true));
  el.querySelector('.rdm-x').addEventListener('click', () => closeCard(id, true));
  el.querySelector('.rdm-exp').addEventListener('click', () => minimise(id, false));
  el.addEventListener('pointerdown', () => { el.style.zIndex = ++z; }, true);
  el.addEventListener('dblclick', e => { if (card.min && !e.target.closest('button')) minimise(id, false); });
  el.addEventListener('click', e => { if (card.min && isNarrow() && !e.target.closest('button')) minimise(id, false); });
  el.addEventListener('keydown', e => { if (card.min && e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); minimise(id, false); } });
  let dg = null;
  el.addEventListener('pointerdown', e => {
    if (e.target.closest('button') || isNarrow() || e.button > 0) return;
    if (!card.min && !e.target.closest('.rdh')) return;
    const r = el.getBoundingClientRect(); dg = { dx: e.clientX - r.left, dy: e.clientY - r.top, id: e.pointerId, sx: e.clientX, sy: e.clientY, on: false }; el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', e => {
    if (!dg || e.pointerId !== dg.id) return;
    if (!dg.on) { if (Math.hypot(e.clientX - dg.sx, e.clientY - dg.sy) < 4) return; dg.on = true; el.classList.add('drag'); }
    const r = el.getBoundingClientRect();
    el.style.left = clamp(e.clientX - dg.dx, card.min ? 4 : 8 - r.width + 80, card.min ? innerWidth - r.width - 4 : innerWidth - 80) + 'px'; el.style.top = clamp(e.clientY - dg.dy, 8, innerHeight - (card.min ? r.height + 4 : 40)) + 'px';
    if (card.min) { card.minMoved = true; card.kept = true; } else card.moved = true;
  });
  const end = e => { if (dg && e.pointerId === dg.id) { const was = dg.on; dg = null; el.classList.remove('drag'); if (was) { keepInside(card); if (card.min) layoutMin(); } } };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  el.focus({ preventScroll: true }); keepInside(card);
  const pm = pinMem.get(id);
  if (pm) { card.pinned = true; card.pinBtn.setAttribute('aria-pressed', 'true'); if (pm.min) minimise(id, true); }
  ensureTimer(); app.emit('readings', { open: true, id, minimised: card.min });
  return true;
}
// the small tile of a card (about 200 x 64 px: name, the main reading, a sparkline); false when there is no such card. It stays where the user put it
// unless that covers the middle of the view; the others stack along the right edge. Not closed by Esc.
export function minimise(id, on = true) {
  const c = cards.get(id); if (!c) return false;
  on = !!on; if (c.min === on) return true;
  const el = c.el, r = el.getBoundingClientRect();
  if (on) {
    c.exp = { left: r.left, top: r.top }; c.min = true; c.minSeq = ++minSeq; c.minMoved = false;
    el.classList.add('min'); el.tabIndex = 0; c.minBtn.setAttribute('aria-pressed', 'true');
    c.kept = !isNarrow() && c.moved && !coversCentre(tileAt(c.exp.left, c.exp.top));
    if (c.kept) { el.style.left = c.exp.left + 'px'; el.style.top = c.exp.top + 'px'; keepInside(c); }
    c.mhtml = ''; c.updateMini();
  } else {
    const pos = c.kept && c.minMoved ? { left: r.left, top: r.top } : c.exp;
    c.min = false; c.kept = false; c.minMoved = false; el.classList.remove('min'); el.tabIndex = -1; c.minBtn.setAttribute('aria-pressed', 'false'); el.style.removeProperty('--rdi');
    if (!isNarrow() && pos) { el.style.left = pos.left + 'px'; el.style.top = pos.top + 'px'; }
    keepInside(c); c.update(true); el.focus({ preventScroll: true });
  }
  layoutMin(); app.emit('readings', { open: true, id, minimised: on });
  return true;
}
function closeCard(id, restore) {
  const c = cards.get(id); if (!c) return false;
  if (c.pinned) pinMem.set(id, { min: c.min }); else pinMem.delete(id);
  cards.delete(id); c.el.remove();
  if (restore && !cards.size && prevFocus && prevFocus.isConnected && prevFocus.focus) { try { prevFocus.focus({ preventScroll: true }); } catch { /* gone */ } }
  if (!cards.size) stopTimer(); else layoutMin();
  app.emit('readings', { open: false, id }); return true;
}
export function close(id) { if (id) return closeCard(id, true); let n = false; for (const k of [...cards.keys()]) n = closeCard(k, true) || n; return n; }
export const isOpen = id => (id ? cards.has(id) : cards.size > 0);
export const isMinimised = id => !!(cards.get(id) || {}).min;

function ensureTimer() { if (timer || !cards.size) return; timer = setInterval(tick, 1000); }
function stopTimer() { if (timer) { clearInterval(timer); timer = 0; } }
function tick() {
  if (!cards.size) { stopTimer(); return; }
  if (document.hidden) return;
  const now = Date.now();
  if (rev === lastRev && !forceAll && now - lastDraw < 10000) return;
  lastRev = rev; lastDraw = now; const f = forceAll; forceAll = false;
  for (const c of cards.values()) { try { c.update(f); } catch (e) { console.warn('[building] readings update', e); } }
}
function bump(force) { rev++; if (force) forceAll = true; }

// ---------- one reading as a row: the inspector's section and the small tile of a minimised card draw from the same description ----------
const TONE_COLOR = { on: 'var(--accent)', bad: 'var(--bad)', mid: 'var(--warn)', off: 'var(--dim)' };
const chipC = (text, color) => `<span class="rdchip"><i style="background:${color}"></i>${esc(text)}</span>`;
const clockAt = ms => fmtDate(new Date(ms), { hour: '2-digit', minute: '2-digit' });
const bandAt = (g, v) => g.bands.find(b => v >= b.from && v <= b.to) || g.bands[g.bands.length - 1] || null;
const askedDay = new Set();

// the points a sparkline draws: the model day of a room's temperature when it has been run, else what the page recorded
function sparkSpec(s, cur) {
  if (s.kind === 'gauge' && s.temp && s.room) {
    const d = dayData(s.tid);
    if (d && !d.stale) {
      const sp = app.statevars.setpointOf(s.tid), c = num(sp) ? sp : d.set; let comfy = null;
      for (const l of s.v.levels) if (l.min < 0 && l.max > 0 && s.v.relativeTo) comfy = l;
      return { pts: d.hours.map((h, i) => [h, conv(d.tin[i])]), x0: 0, x1: 24, now: d.now, band: comfy ? [conv(c + comfy.min), conv(c + comfy.max), comfy.color] : null, day: true };
    }
    const k = app.sun && app.sun.get ? app.sun.get().date : ''; if (!askedDay.has(k)) { askedDay.add(k); autoRun(); }   // the model day: one run, then the curve
  }
  const pp = pointsOf(s.key, cur), vals = s.kind === 'state' ? pp.pts.map(q => Math.max(0, s.vals.indexOf(q[1]))) : pp.pts.map(q => (s.temp ? conv(q[1]) : q[1]));
  return { pts: pp.pts.map((q, i) => [q[0], vals[i]]), step: s.kind !== 'gauge', x0: pp.x0, x1: pp.now, flat: pp.pts.length < 2, day: false };
}
function sparkSvg(sp, W, H) {
  const ys = sp.pts.map(p => p[1]); if (sp.band) ys.push(sp.band[0], sp.band[1]);
  let lo = Math.min(...ys), hi = Math.max(...ys); if (!(hi - lo > 1e-9)) { lo -= 1; hi += 1; }
  const pad = 3, span = (sp.x1 - sp.x0) || 1, X = x => ((x - sp.x0) / span * W).toFixed(1), Y = y => (H - pad - (y - lo) / (hi - lo) * (H - 2 * pad)).toFixed(1);
  let o = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true" focusable="false">`;
  if (sp.band) o += `<rect x="0" width="${W}" y="${Y(sp.band[1])}" height="${Math.max(0, Y(sp.band[0]) - Y(sp.band[1])).toFixed(1)}" fill="${sp.band[2]}" opacity=".2"/>`;
  let d = `M${X(sp.pts[0][0])},${Y(sp.pts[0][1])}`;
  for (let k = 1; k < sp.pts.length; k++) d += sp.step ? `H${X(sp.pts[k][0])}V${Y(sp.pts[k][1])}` : `L${X(sp.pts[k][0])},${Y(sp.pts[k][1])}`;
  if (sp.step) d += `H${W}`; else if (sp.flat) d += `H${W}`;
  o += `<path d="${d}" class="rdsl${sp.flat ? ' flat' : ''}" vector-effect="non-scaling-stroke"/>`;
  if (sp.now != null) o += `<line x1="${X(sp.now)}" x2="${X(sp.now)}" y1="0" y2="${H}" class="rdsn" vector-effect="non-scaling-stroke"/>`;
  return o + '</svg>';
}
// what one series says now: {text, level: {name, color}, tone, bar, sub, since, spark, note}
function rowSpec(s) {
  let v = null; try { v = s.get(); } catch { /* none */ }
  const r = { s, kind: s.kind, label: s.label, text: '', level: null, tone: 'off', bar: null, sub: '', since: '', spark: null, note: '' };
  if (s.kind === 'chip') { const c = v && typeof v === 'object' ? v : { text: '—', tone: 'off' }; r.text = c.text; r.tone = c.tone; return r; }
  if (s.kind === 'state') {
    r.text = sname(s, v); r.tone = tone(v);
    const h = hist.get(s.key); r.since = t('since {time}', { time: clockAt(h && h.v.length > 1 ? h.t[h.t.length - 1] : T0) });
    r.spark = sparkSpec(s, v); r.note = t('Since the page opened'); return r;
  }
  const g = s.kind === 'gauge' ? gaugeSpec(s) : s.kind === 'load' ? loadSpec(s) : powerSpec(s);
  r.text = s.kind === 'gauge' ? showVal(s, g.val) : watts(g.val); r.bar = g;
  const b = bandAt(g, g.val), col = s.kind === 'gauge' ? (g.level && g.level.color) || (b && b.color) : b && b.color;
  if (g.levelName) r.level = { name: g.levelName, color: col || 'var(--accent)' };
  if (g.sp != null) r.sub = t('Set point {v}', { v: s.temp ? fmt.temp(g.sp) : showVal(s, g.sp) });
  else if (s.kind === 'load') r.sub = ((load(s.id) || {}).circuits || 1) > 1 ? t('of {max} connected in all', { max: watts(g.max) }) : t('of {max} rated', { max: watts(g.max) });
  else if (s.kind === 'power') r.sub = t('of {max} rated', { max: watts(g.max) });
  r.spark = sparkSpec(s, v); r.note = r.spark.day ? t('Model day') + ' · ' + t('thermal model, not measured') : t('Since the page opened');
  return r;
}
function barHtml(g) {
  const span = g.hi - g.lo || 1, pc = x => clamp((x - g.lo) / span, 0, 1) * 100;
  let o = '<div class="rdbar" aria-hidden="true">';
  if (g.bands.length === 1) o += `<i style="left:0;width:${pc(g.val).toFixed(1)}%;background:${g.bands[0].color}"></i>`;   // one band (a rated power): a bar that fills up to the value
  else for (const b of g.bands) o += `<i style="left:${pc(b.from).toFixed(1)}%;width:${(pc(b.to) - pc(b.from)).toFixed(1)}%;background:${b.color}"></i>`;
  if (g.sp != null) o += `<u style="left:${pc(g.sp).toFixed(1)}%"></u>`;
  return o + `<b style="left:${pc(g.val).toFixed(1)}%"></b></div>`;
}
function rowHtml(r) {
  const lab = `<span class="rdi-l">${esc(r.label)}</span>`, sp = r.spark ? `<div class="rdi-sp">${sparkSvg(r.spark, 120, 24)}</div>` : '', note = r.note ? `<div class="rdnote">${esc(r.note)}</div>` : '';
  if (r.kind === 'chip') return `<div class="rdi-h">${lab}</div><div class="rdi-c">${chipHtml(r.text, r.tone)}</div>`;
  if (r.kind === 'state') return `<div class="rdi-h">${lab}</div><div class="rdi-c">${chipHtml(r.text, r.tone)}<span class="rdnote">${esc(r.since)}</span></div>${sp}${note}`;
  return `<div class="rdi-h">${lab}<b class="rdi-v">${esc(r.text)}</b></div><div class="rdi-c">${r.level ? chipC(r.level.name, r.level.color) : ''}${r.sub ? `<span class="rdnote">${esc(r.sub)}</span>` : ''}</div>${r.bar ? barHtml(r.bar) : ''}${sp}${note}`;
}

// ---------- the readings of a thing as a live block (the inspector's section) ----------
// panel(id, {max}) -> {el, update, dispose, count} or null without readings. It listens to the page's own events (coalesced to one animation frame, never
// requesting a 3D frame) and lets go of them in dispose(), or by itself once it has been in the page and is not any more.
const PANEL_EVENTS = ['time', 'value', 'values', 'statevalues', 'state', 'svclive', 'site', 'thermal', 'units', 'theme', 'energy', 'weather'];
export function panel(id, o = {}) {
  css(); startRecorder();
  const ser = seriesOf(id); if (!ser.length) return null;
  const max = o.max || 5, shown = ser.slice(0, max), extra = ser.length - shown.length;
  const el = document.createElement('div'); el.className = 'rdp'; el.setAttribute('role', 'group'); el.setAttribute('aria-label', t('Readings: {name}', { name: nameOf(id) }));
  const rows = shown.map(s => { const d = document.createElement('div'); d.className = 'rdi'; el.append(d); return { s, d, html: '' }; });
  const foot = document.createElement('div'); foot.className = 'rdp-f'; el.append(foot);
  const openCard = ev => { const b = ev.currentTarget, ins = b.closest('#inspector') || b.closest('.pane-body') || b; open(id, { beside: ins.getBoundingClientRect(), y: Math.max(48, b.getBoundingClientRect().top - 120) }); };
  if (extra > 0) { const m = document.createElement('button'); m.type = 'button'; m.className = 'rdbtn rdmore'; m.textContent = t('+ {n} more', { n: extra }); m.addEventListener('click', openCard); foot.append(m); }
  const b = document.createElement('button'); b.type = 'button'; b.className = 'rdbtn rdopen'; b.textContent = t('Open the readings card'); b.addEventListener('click', openCard); foot.append(b);
  let raf = 0, off = [], seen = false, dead = false;
  const update = () => { for (const r of rows) { let h = ''; try { h = rowHtml(rowSpec(r.s)); } catch (e) { console.warn('[building] readings row', e); } if (h !== r.html) { r.html = h; r.d.innerHTML = h; } } };
  const dispose = () => { if (dead) return; dead = true; off.forEach(f => f()); off = []; if (raf) cancelAnimationFrame(raf); raf = 0; };
  const sched = () => {
    if (raf || dead) return;
    raf = requestAnimationFrame(() => { raf = 0; if (dead) return; if (!el.isConnected) { if (seen) dispose(); return; } seen = true; if (!document.hidden) update(); });
  };
  update();
  for (const ev of PANEL_EVENTS) off.push(app.on(ev, sched));
  requestAnimationFrame(() => { if (!dead && el.isConnected) seen = true; });
  return { el, update, dispose, count: ser.length, id };
}
// kept for the old name: the node of a panel
export function mini(id) { const p = panel(id); return p ? p.el : null; }

export function initReadings() {
  if (app.readings) return app.readings;
  startRecorder();
  for (const ev of ['time', 'value', 'values', 'statevalues', 'state', 'svclive', 'site']) app.on(ev, () => bump(false));
  for (const ev of ['mode', 'layout', 'shellresize']) app.on(ev, () => { if (cards.size) for (const ms of [80, 800, 2000]) setTimeout(layoutMin, ms); });   // (entering first person shows its HUD a moment later)   // the first-person HUD or another layout changes what the tiles must keep clear
  for (const ev of ['thermal', 'units', 'theme']) app.on(ev, () => { bump(true); if (cards.size) queueMicrotask(tick); });
  addEventListener('keydown', e => {
    if (e.key !== 'Escape' || ![...cards.values()].some(c => !c.min) || e.defaultPrevented) return;   // a minimised card is not closed by Esc
    if (app.contextMenu && app.contextMenu.isOpen && app.contextMenu.isOpen()) return;
    const top = [...cards.values()].filter(c => !c.min).sort((a, b) => +b.el.style.zIndex - +a.el.style.zIndex)[0];
    if (top && (top.el.contains(document.activeElement) || document.activeElement === document.body)) { e.preventDefault(); e.stopPropagation(); closeCard(top.id, true); }
  });
  addEventListener('resize', () => { for (const c of cards.values()) keepInside(c); layoutMin(); forceAll = true; });
  app.registerReset('view', () => { let n = false; for (const [k, c] of [...cards]) if (!c.pinned) n = closeCard(k, false) !== false || n; return n ? 'readings cards' : false; }, 'readings cards', () => [...cards.keys()].sort());
  app.readings = { register, values, has, list, open, close, isOpen, resolve, mini, panel, minimise, isMinimised, history: key => { const h = hist.get(key); return h ? h.t.map((tt, i) => [tt, h.v[i]]) : []; }, load, series: id => seriesOf(id).map(s => ({ kind: s.kind, key: s.key, label: s.label })), name: nameOf, startedAt: T0 };
  app.emit('readings-ready', {});
  return app.readings;
}
void L; void nf;
