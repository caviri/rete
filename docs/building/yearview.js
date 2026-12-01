// The year summary: one row per day (365) for a set of channels, simulated on the page's active weather source and what-if settings. No DOM
// (yearview-ui.js draws it).
//
//   app.yearview = { compute({source, force, thermalDays}), progress(), data(), channel(id), channels(), registerChannel(def), exportCsv(), onProgress(fn), ... }
//   events: 'year' { what: 'progress' | 'done' | 'stale' | 'channels' | 'open' | 'close' }
//
// Where each channel comes from (also in its `src`): 'data' = the weather data's own daily values (weather.js `daily`), 'calc' = the sun module, 'sim' = the
// energy model (energy.js runDay: 3 runs a day: solar + battery, solar only, no solar) and the thermal model (thermal.js run, one day each), or the data's own
// profile (the pool). Everything 'sim' is a simple model on that weather: not a forecast and not a quote.
//
// The simulated year is the calendar of YEAR (2026, the dates energy.js also uses for its representative days). The weather of a date is the same month and day of the
// source (29 February does not exist). A day of the weather year is run with its own shading (runYear borrows the shading of the month's middle day, so the totals
// differ from runYear's by that: well under 1 %, said in the header of the check).
//
// Computing is progressive, in slices of at most about 12 ms between two yields (a thermal day is one slice of 100 to 200 ms: the model cannot be cut):
//   1. static   the weather channels, sun, degree days, the estimate of the thermal channels (degree-day line of the data), the pool (all 365 days, a few ms)
//   2. energy   365 days x 3 runs, 20 to 30 ms a day, in date order
//   3. thermal  one run a day in a low-discrepancy order (any prefix is spread over the year); each model value replaces its estimate cell by cell
// thermal.js run() has side effects (it replaces thermal.last(), emits 'thermal' and 'statevalues', writes state variables): the year loop calls it with those two events
// swallowed for the duration of the synchronous call (app.emit is put back in a finally) and, when it is done or paused, puts thermal.last() back as it was (or drops it
// when there was none). The page's clock is never touched. The hook that would make this clean: thermal.run({ date, silent: true }) that leaves last() and the events alone.
//
// Cache: in memory by signature (weather source and what-if, energy parameters and live state, thermal inputs, data versions), and in IndexedDB (complete years only).
import { app } from './app.js';
import { t } from './i18n.js';
import { ui } from './shared.js';
import { roomName } from './classes.js';

export const YEAR = 2026;
export const DIM = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const N = 365;
const pad = n => String(n).padStart(2, '0');
export const DATES = [], MONTH = new Uint8Array(N), DOM = new Uint8Array(N), DOW = new Uint8Array(N);   // DOW: 0 = Monday
export const MSTART = [];
{ let i = 0; for (let m = 0; m < 12; m++) { MSTART.push(i); for (let d = 1; d <= DIM[m]; d++, i++) { DATES.push(YEAR + '-' + pad(m + 1) + '-' + pad(d)); MONTH[i] = m; DOM[i] = d; DOW[i] = (new Date(Date.UTC(YEAR, m, d)).getUTCDay() + 6) % 7; } } }
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fin = Number.isFinite;
const UPPER_C = 26, UNDER_K = 2, CDD_BASE = 18;   // the comfort band of the thermal channels: a room above 26 C, or 2 K below its set point; cooling degree days from 18 C

// ---------- groups, scales ----------
export const GROUPS = [
  { id: 'weather', en: 'Weather', hue: 'blue' }, { id: 'energy', en: 'Energy', hue: 'amber' }, { id: 'cost', en: 'Cost', hue: 'div' }, { id: 'thermal', en: 'Thermal', hue: 'rose' },
  { id: 'rooms', en: 'Rooms', hue: 'rose' }, { id: 'pool', en: 'Pool', hue: 'teal' }, { id: 'other', en: 'Other', hue: 'violet' },
];
const hex = h => [1, 3, 5].map(k => parseInt(h.slice(k, k + 2), 16));
const RAMPS = {
  dark: { blue: ['#16243a', '#1f4a7a', '#2f7fc4', '#5fb0ee', '#b7e0ff'], amber: ['#2b2110', '#6a4a0e', '#b27a12', '#f0aa22', '#ffe08a'], rose: ['#2e1a1d', '#6d2530', '#b0383f', '#ea6a4a', '#ffc0a0'], teal: ['#14292a', '#175a5a', '#1e8f86', '#4cc8b4', '#b4f0e0'], violet: ['#221d33', '#4a3d80', '#7a62c0', '#ab93ea', '#ddd0ff'] },
  light: { blue: ['#f1f6fc', '#c6dcf2', '#7fb2e0', '#2f7fc4', '#0f3d73'], amber: ['#fbf5e6', '#f6dfa6', '#eeb94a', '#c47f0b', '#6a4208'], rose: ['#fbf0ee', '#f4cdc4', '#e9907a', '#c8412f', '#6e1a14'], teal: ['#eef8f6', '#bfe7df', '#6cc3b4', '#1e8f86', '#0d4a48'], violet: ['#f4f1fb', '#d8cdf2', '#a692df', '#6a52b8', '#352770'] },
};
// diverging blue <-> orange, from a neutral that is the page's surface: further from the centre is lighter on dark, darker on light (the same rule as the single hues)
const DIV = { dark: { neg: ['#26303f', '#2b5d8f', '#4f9be0', '#a7d6ff'], pos: ['#26303f', '#8a4d12', '#e08a2c', '#ffd08a'] }, light: { neg: ['#f1f3f6', '#a9cdee', '#4d8fd0', '#0f3d73'], pos: ['#f1f3f6', '#f5c996', '#e07f1a', '#7a3300'] } };
for (const th of ['dark', 'light']) { for (const k of Object.keys(RAMPS[th])) RAMPS[th][k] = RAMPS[th][k].map(hex); DIV[th].neg = DIV[th].neg.map(hex); DIV[th].pos = DIV[th].pos.map(hex); }
const ramp = (stops, x) => { const p = clamp(x, 0, 1) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(p)), f = p - i, a = stops[i], b = stops[i + 1]; return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)]; };
export const theme = () => (ui.theme === 'light' ? 'light' : 'dark');
// the colour of a value on a scale: scale {type: 'seq' | 'div' | 'temp', hue, flip?}, domain {lo, hi, center}; [r, g, b]
export function colourOf(v, scale, dom, th = theme()) {
  if (!fin(v)) return null;
  if (scale.type === 'seq') return ramp(RAMPS[th][scale.hue || 'violet'], dom.hi > dom.lo ? (v - dom.lo) / (dom.hi - dom.lo) : 0);
  const c = dom.center ?? 0; let neg = v < c;
  const x = neg ? (c - v) / Math.max(1e-9, c - dom.lo) : (v - c) / Math.max(1e-9, dom.hi - c);
  if (scale.flip) neg = !neg;
  return ramp(neg ? DIV[th].neg : DIV[th].pos, x);
}
export const rgb = c => (c ? 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')' : null);
export const chroma = c => (c ? Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) : 0);
// for a legend: n stops of a scale
export const gradientOf = (scale, dom, n = 9, th = theme()) => Array.from({ length: n }, (_, k) => rgb(colourOf(dom.lo + (dom.hi - dom.lo) * k / (n - 1), scale, dom, th)));
const pct = (a, p) => { const x = a.filter(fin).sort((u, v) => u - v); return x.length ? x[Math.min(x.length - 1, Math.floor(p * (x.length - 1) + 0.5))] : NaN; };
export function domainOf(def, vals) {
  const sc = def.scale || { type: 'seq', hue: 'violet' }; let lo = Infinity, hi = -Infinity;
  for (const v of vals) if (fin(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (!fin(lo)) return { lo: 0, hi: 1, center: sc.center ?? 0, n: 0 };
  if (sc.type === 'seq') { const h = sc.fixed ? sc.fixed[1] : pct(vals, 0.98); lo = sc.fixed ? sc.fixed[0] : (lo >= 0 ? 0 : lo); hi = fin(h) && h > lo ? h : Math.max(hi, lo + 1e-6); return { lo, hi, center: lo, n: 1 }; }
  const c = sc.center ?? 0;
  if (sc.type === 'temp') { if (!(lo < c)) lo = c - 1; if (!(hi > c)) hi = c + 1; return { lo, hi, center: c, n: 1 }; }
  const m = Math.max(Math.abs(lo - c), Math.abs(hi - c), 1e-6); return { lo: c - m, hi: c + m, center: c, n: 1 };
}
export function diffDomain(vals) { const m = pct(vals.map(Math.abs), 0.98); const mm = fin(m) && m > 0 ? m : 1e-6; return { lo: -mm, hi: mm, center: 0, n: 1 }; }
export const DIFF_SCALE = { type: 'div' };

// ---------- the channels ----------
const CH = new Map();   // id -> definition, in registration order
const seq = hue => ({ type: 'seq', hue });
let rev = 0;
function put(o) { const d = { decimals: 1, agg: 'sum', group: 'other', src: 'sim', phase: 'custom', scale: seq('violet'), unit: '', ...o }; if (!d.label) d.label = d.en || d.id; CH.set(d.id, d); rev++; return d; }
const tt = en => ({ en, label: t(en) });
let defsFor = '';
function builtins() {
  const E = app.systems && app.systems.energy, hp = E && E.loads && E.loads.heatPump, lim = hp ? hp.heatDemand.heatingLimitC : 15, hasEn = !!E, hasTh = !!(app.systems && app.systems.thermal);
  const poolModel = !!(app.energy && !app.energy.stub && app.energy.params && app.energy.params().pool != null), key = [hasEn, hasTh, lim, (E && E.loads && E.loads.pool) ? 1 : 0, poolModel].join();
  if (key === defsFor) return; defsFor = key;
  for (const id of [...CH.keys()]) if (CH.get(id).builtin && !CH.get(id).dyn) CH.delete(id);
  const B = (o) => put({ builtin: true, ...o });
  const W = { group: 'weather', phase: 'static', src: 'data', needsWeather: true, scale: seq('blue') };
  B({ id: 'tmean', ...tt('Outdoor temperature, mean'), unit: '°C', agg: 'mean', ...W, scale: { type: 'temp', center: 12 }, essential: true });
  B({ id: 'tmin', ...tt('Outdoor temperature, minimum'), unit: '°C', agg: 'min', ...W, scale: { type: 'temp', center: 12 } });
  B({ id: 'tmax', ...tt('Outdoor temperature, maximum'), unit: '°C', agg: 'max', ...W, scale: { type: 'temp', center: 12 } });
  B({ id: 'ghi', ...tt('Solar irradiation (global, horizontal)'), unit: 'kWh/m²', decimals: 2, agg: 'sum', ...W, essential: true });
  B({ id: 'wind', ...tt('Wind speed, mean'), unit: 'm/s', agg: 'mean', ...W });
  B({ id: 'precip', ...tt('Precipitation'), unit: 'mm', agg: 'sum', ...W, only: 'y2025' });
  B({ id: 'cloud', ...tt('Cloud cover, mean'), unit: '%', decimals: 0, agg: 'mean', ...W, only: 'y2025', scale: { type: 'seq', hue: 'blue', fixed: [0, 100] } });
  B({ id: 'hdd', label: t('Heating degree days (base {n} °C)', { n: lim }), en: 'Heating degree days (base ' + lim + ' °C)', unit: 'K·d', agg: 'sum', ...W });
  B({ id: 'cdd', label: t('Cooling degree days (base {n} °C)', { n: CDD_BASE }), en: 'Cooling degree days (base ' + CDD_BASE + ' °C)', unit: 'K·d', agg: 'sum', ...W });
  B({ id: 'frost', ...tt('Frost day (minimum below 0 °C)'), unit: 'days', decimals: 0, agg: 'sum', ...W, scale: { type: 'seq', hue: 'blue', fixed: [0, 1] } });
  B({ id: 'daylight', ...tt('Daylight'), unit: 'h', agg: 'mean', ...W, src: 'calc', needsWeather: false });
  B({ id: 'noonel', ...tt('Sun elevation at noon'), unit: '°', decimals: 0, agg: 'mean', ...W, src: 'calc', needsWeather: false });
  if (hasEn) {
    const A = { group: 'energy', phase: 'energy', scale: seq('amber'), needsEnergy: true };
    B({ id: 'pv', ...tt('PV production'), unit: 'kWh', ...A, essential: true });
    B({ id: 'yield', ...tt('Specific yield'), unit: 'kWh/kWp', decimals: 2, ...A });
    B({ id: 'cons', ...tt('House consumption'), unit: 'kWh', ...A, essential: true });
    const GL = { household: 'Household appliances', lighting: 'Lighting', 'always-on': 'Always-on devices', ventilation: 'Ventilation', 'inverter-standby': 'Inverter standby', cooling: 'Cooling', 'hot-water-heat-pump': 'Hot water (heat pump)', 'heat-pump-space-heating': 'Heat pump electricity, space heating: energy model (in the bill)' };   // the thermal group's th_hp is the other figure: the thermal model's estimate
    const groups = Object.keys(E.loads.profiles || {}).concat(['heat-pump-space-heating']);
    for (const g of groups) B({ id: 'cons_' + g, ...tt(GL[g] || g), unit: 'kWh', ...A, group: 'energy', sub: 'cons' });
    B({ id: 'self', ...tt('Self-consumed solar'), unit: 'kWh', ...A });
    B({ id: 'selfpct', ...tt('Self-consumption'), unit: '%', decimals: 0, ...A, scale: { type: 'seq', hue: 'amber', fixed: [0, 100] }, agg: 'ratio', uses: ['self', 'pv'], ratio: s => 100 * s.self / s.pv });
    B({ id: 'autarky', ...tt('Autarky'), unit: '%', decimals: 0, ...A, scale: { type: 'seq', hue: 'amber', fixed: [0, 100] }, agg: 'ratio', uses: ['cons', 'imp'], ratio: s => 100 * (s.cons - s.imp) / s.cons });
    B({ id: 'batt', ...tt('Battery charged'), unit: 'kWh', ...A });
    B({ id: 'socmin', ...tt('Battery state of charge, lowest'), unit: '%', decimals: 0, ...A, agg: 'min', scale: { type: 'seq', hue: 'amber', fixed: [0, 100] } });
    B({ id: 'socmax', ...tt('Battery state of charge, highest'), unit: '%', decimals: 0, ...A, agg: 'max', scale: { type: 'seq', hue: 'amber', fixed: [0, 100] } });
    B({ id: 'imp', ...tt('Grid import'), unit: 'kWh', ...A, essential: true });
    B({ id: 'exp', ...tt('Grid export'), unit: 'kWh', ...A, essential: true });
    B({ id: 'netgrid', ...tt('Net grid flow (import minus export)'), unit: 'kWh', ...A, scale: { type: 'div', center: 0 } });
    B({ id: 'peakimp', ...tt('Peak import power'), unit: 'kW', decimals: 2, ...A, agg: 'max' });
    B({ id: 'shade', ...tt('Shading loss'), unit: 'kWh', decimals: 2, ...A });
    B({ id: 'mismatch', ...tt('Mismatch loss'), unit: 'kWh', decimals: 2, ...A });
    const C = { group: 'cost', phase: 'energy', unit: '€', decimals: 2, scale: { type: 'div', center: 0 }, needsEnergy: true };
    B({ id: 'bill', ...tt('Bill (solar and battery)'), ...C, essential: true });
    B({ id: 'billSolar', ...tt('Bill with solar, no battery'), ...C });
    B({ id: 'billNoSolar', ...tt('Bill without solar'), ...C });
    B({ id: 'savings', ...tt('Savings from solar and battery'), ...C, scale: { type: 'div', center: 0, flip: true }, essential: true });
    B({ id: 'savingsBatt', ...tt('Savings from the battery'), ...C, scale: { type: 'div', center: 0, flip: true } });
    B({ id: 'costImport', ...tt('Import cost'), ...C });
    B({ id: 'costExport', ...tt('Export revenue'), ...C, scale: { type: 'div', center: 0, flip: true } });
    B({ id: 'costStanding', ...tt('Standing charge'), ...C });
    B({ id: 'cumBill', ...tt('Bill, cumulative (solar and battery)'), ...C, agg: 'last', cumulative: true, hidden: true });
    B({ id: 'cumBillSolar', ...tt('Bill, cumulative (solar, no battery)'), ...C, agg: 'last', cumulative: true, hidden: true });
    B({ id: 'cumBillNoSolar', ...tt('Bill, cumulative (no solar)'), ...C, agg: 'last', cumulative: true, hidden: true });
    if (E.loads.pool && E.loads.pool.monthlyKwh && !poolModel) B({ id: 'pool', ...tt('Pool electricity (data profile, not in the bill)'), unit: 'kWh', group: 'pool', phase: 'static', src: 'data', scale: seq('teal') });
  }
  if (hasTh) {
    const R = { group: 'thermal', phase: 'thermal', scale: seq('rose'), needsThermal: true };
    B({ id: 'th_heat', ...tt('Heat demand (thermal)'), unit: 'kWh', ...R, estimate: true, essential: true });
    B({ id: 'th_hp', ...tt('Heat pump electricity, space heating: thermal model (estimate)'), unit: 'kWh', ...R, estimate: true });
    B({ id: 'th_tmax', ...tt('Warmest room, daily maximum'), unit: '°C', ...R, agg: 'max', scale: { type: 'temp', center: 21 } });
    B({ id: 'th_tmin', ...tt('Coldest room, daily minimum'), unit: '°C', ...R, agg: 'min', scale: { type: 'temp', center: 21 } });
    B({ id: 'th_over', label: t('Overheating hours (a room above {n} °C)', { n: UPPER_C }), en: 'Overheating hours (a room above ' + UPPER_C + ' °C)', unit: 'h', ...R, essential: true });
    B({ id: 'th_under', label: t('Underheating hours (a room {n} K below its set point)', { n: UNDER_K }), en: 'Underheating hours (a room ' + UNDER_K + ' K below its set point)', unit: 'h', ...R });
    B({ id: 'th_solar', ...tt('Solar gains through the windows'), unit: 'kWh', ...R });
    for (const z of (app.systems.thermal.zones || [])) { const room = (app.systems.rooms || []).find(r => r.guid === z.room); B({ id: 'room_' + z.room, label: t('Room {name}, daily maximum', { name: roomName(z.room, room ? room.label : z.room) }), en: 'Room ' + (room ? room.label : z.room) + ', daily maximum', unit: '°C', group: 'rooms', phase: 'thermal', scale: { type: 'temp', center: 21 }, agg: 'max', needsThermal: true, hidden: true, room: z.room }); }
  }
}
export const channelList = () => { builtins(); return [...CH.values()]; };
export const channelDef = id => { builtins(); return CH.get(id) || null; };
// other modules add their own: { id, group, label, unit, scale, daily(dayIndex, ctx) -> number | compute(days) -> Promise<number[365]>, aggregate }
export function registerChannel(d) {
  if (!d || !d.id || typeof d.id !== 'string') throw new Error('registerChannel({ id, group, label, unit, scale, daily(i) | compute(days), aggregate }) needs an id.');
  if (typeof d.daily !== 'function' && typeof d.compute !== 'function') throw new Error('Channel "' + d.id + '" needs daily(dayIndex) or compute(days) -> Promise.');
  builtins();
  if (CH.has(d.id) && CH.get(d.id).builtin) throw new Error('"' + d.id + '" is one of the page\'s own channels.');
  const grp = GROUPS.find(g => g.id === d.group), sc = d.scale || (grp && grp.hue === 'div' ? { type: 'div', center: 0 } : { type: 'seq', hue: (grp && grp.hue) || 'violet' });
  const def = put({ id: d.id, group: d.group || 'other', label: d.label || d.id, en: d.en || d.label || d.id, unit: d.unit || '', decimals: d.decimals ?? 1, agg: d.aggregate || d.agg || 'sum', scale: sc, src: d.src || 'sim', phase: 'custom', daily: d.daily, compute: d.compute, custom: true, essential: !!d.essential });
  for (const e of entries.values()) { if (e.ch) { e.ch.delete && e.ch.delete(def.id); } fillCustom(e, def); }
  notify({ what: 'channels', id: d.id }); return () => { CH.delete(d.id); rev++; notify({ what: 'channels', id: d.id, removed: true }); };
}
function fillCustom(e, def) {
  const a = arr(e, def.id);
  if (def.daily) { for (let i = 0; i < N; i++) { try { const v = def.daily(i, { entry: e, date: DATES[i], source: e.source }); a[i] = fin(v) ? v : NaN; } catch { a[i] = NaN; } } e.done[def.id] = 1; }
  else if (def.compute && !e.pendingCustom[def.id]) {
    e.pendingCustom[def.id] = true;
    Promise.resolve().then(() => def.compute(DATES.slice(), { entry: e, source: e.source })).then(v => { for (let i = 0; i < N; i++) a[i] = fin(v && v[i]) ? v[i] : NaN; e.done[def.id] = 1; notify({ what: 'channels', id: def.id }); }).catch(() => { e.done[def.id] = -1; });
  }
}

// ---------- entries: one per signature ----------
const entries = new Map();   // sig -> entry (the last 4)
let current = null, wanted = false, background = false;
function newEntry(sig, source) {
  return { sig, restSig: sig.slice(sig.indexOf('|', 4) + 1), source, ch: new Map(), est: new Map(), done: {}, pendingCustom: {}, staticDone: false, energyDone: new Uint8Array(N), thermalDone: new Uint8Array(N), hourly: null, roomsH: null, roomIds: [], created: Date.now(), complete: false, meta: {} };
}
const arr = (e, id) => { let a = e.ch.get(id); if (!a) { a = new Float32Array(N).fill(NaN); e.ch.set(id, a); } return a; };
const estOf = (e, id) => { let a = e.est.get(id); if (!a) { a = new Uint8Array(N); e.est.set(id, a); } return a; };
const HOURLY = [['h_T', 'Outdoor temperature', '°C', { type: 'temp', center: 12 }, 'T'], ['h_ghi', 'Solar irradiance (global, horizontal)', 'W/m²', seq('blue'), 'ghi'], ['h_pv', 'PV power', 'kW', seq('amber'), 'pv'], ['h_load', 'House load', 'kW', seq('amber'), 'load'], ['h_import', 'Grid import power', 'kW', seq('amber'), 'imp'], ['h_export', 'Grid export power', 'kW', seq('amber'), 'exp']];
export const hourlyList = () => HOURLY.map(([id, en, unit, scale, key]) => ({ id, en, label: t(en), unit, scale, key, group: key === 'T' || key === 'ghi' ? 'weather' : 'energy' }));

// ---------- the signature ----------
function signature(source) {
  const en = app.energy && !app.energy.stub ? app.energy : null, w = app.weather, th = app.thermal;
  return ['yv1', source, w ? w.version : '-', app.systems ? app.systems.version : '-', en ? JSON.stringify(en.params()) : '-', en ? JSON.stringify(en.live()) : '-', en ? JSON.stringify(en.obstacles()) : '-', w ? JSON.stringify(w.scenario()) : '-', th ? JSON.stringify(th.inputs) : '-',
    app.scenery && app.scenery.on ? String(app.scenery.on()) : '-', JSON.stringify(app.sun.site)].join('|');
}
const activeSource = () => (app.weather && app.weather.active() ? app.weather.source() : 'off');
export const currentSignature = () => signature(activeSource());
export function sourceLabel(src = activeSource()) {
  if (src === 'off' || !app.weather) return t('Monthly averages');
  if (src === 'tmy') return t('Typical year (PVGIS)'); if (src === 'y2025') return t('2025 (ERA5)');
  const s = app.weather.sources().find(x => x.id === src); return s ? s.label : src;
}

// ---------- the job ----------
let job = null, lastInput = 0, listeners = new Set();
const notify = o => { app.emit('year', o); if (o.what === 'progress' || o.what === 'done') for (const f of [...listeners]) { try { f(progress()); } catch (e) { console.error('[building] year listener failed', e); } } };
export const onProgress = fn => { listeners.add(fn); return () => listeners.delete(fn); };
export function progress() {
  const e = job ? job.entry : current, sum = a => { let n = 0; for (let i = 0; i < N; i++) n += a[i] ? 1 : 0; return n; };
  const o = { state: job ? (job.paused ? 'paused' : 'running') : (current && current.complete ? 'done' : 'idle'), phase: job ? job.phase : null, source: e ? e.source : activeSource(), static: e && e.staticDone ? N : 0, energy: e ? sum(e.energyDone) : 0, thermal: e ? sum(e.thermalDone) : 0, total: N, thermalTarget: job ? job.thermalTarget : N, complete: !!(e && e.complete), hasEnergy: !!(e && e.meta.energy), hasThermal: !!(e && e.meta.thermal) };
  o.text = o.state === 'done' || o.complete ? '' : o.phase === 'thermal' || (o.energy === N && o.thermal < o.thermalTarget) ? t('thermal: {n} / {total} days', { n: o.thermal, total: o.thermalTarget }) : o.phase === 'energy' || o.energy < N ? t('energy: {n} / {total} days', { n: o.energy, total: N }) : '';
  return o;
}
async function ensureModels() {
  const E = app.systems && app.systems.energy;
  if (app.svc && E && (!app.energy || app.energy.stub)) await app.loadEnergy();
  if (app.svc && app.systems && app.systems.thermal && !app.thermal) await app.loadThermal();
  builtins();
}
const hpCopFn = () => { const c = app.systems.energy.loads.heatPump.cop; return T => clamp(c.etaCarnot * (c.supplyTempC + 273.15) / (c.supplyTempC - T), c.copMin, c.copMax); };
const hpConf = () => { const h = app.systems.energy.loads.heatPump; return { limit: h.heatDemand.heatingLimitC, design: h.heatDemand.designOutdoorC, load: h.heatDemand.designHeatLoadW, rated: h.ratedElectricW }; };
const climateMean = i => { const E = app.systems.energy; return E && E.climate ? E.climate.monthly[MONTH[i]].tempMeanC : NaN; };

function fillStatic(e, i) {
  const date = DATES[i], set = (id, v) => { arr(e, id)[i] = fin(v) ? v : NaN; }, wx = e.source !== 'off' && app.weather;
  let tmean = NaN;
  if (wx) {
    const d = app.weather.daily(date, e.source);
    if (d) {
      tmean = d.tmean; const lim = app.systems && app.systems.energy ? hpConf().limit : 15;
      set('tmean', d.tmean); set('tmin', d.tmin); set('tmax', d.tmax); set('ghi', d.ghi); set('wind', d.wind); if (d.precip != null) set('precip', d.precip); if (d.cloud != null) set('cloud', d.cloud);
      set('hdd', Math.max(0, lim - d.tmean)); set('cdd', Math.max(0, d.tmean - CDD_BASE)); set('frost', d.tmin < 0 ? 1 : 0);
    }
  }
  const st = app.sun.sunTimes(date); set('daylight', st.sunrise == null ? (st.polar === 'day' ? 24 : 0) : st.sunset - st.sunrise);
  set('noonel', app.sun.position({ date, time: st.solarNoon ?? 12 }).elevation);
  const E = app.systems && app.systems.energy;
  if (CH.has('pool') && E && E.loads.pool && E.loads.pool.monthlyKwh) set('pool', E.loads.pool.monthlyKwh[MONTH[i]] / DIM[MONTH[i]]);
  if (E && app.systems.thermal && E.loads.heatPump) {   // the estimate of the thermal channels: the degree-day line of the data at the day's mean temperature
    const tm = fin(tmean) ? tmean : climateMean(i), c = hpConf(), q = c.load * Math.max(0, (c.limit - tm) / (c.limit - c.design)) * 24 / 1000, cop = hpCopFn()(tm);
    if (fin(tm)) { for (const [id, v] of [['th_heat', q], ['th_hp', Math.min(q / cop, c.rated * 24 / 1000)]]) { if (!e.thermalDone[i]) { arr(e, id)[i] = v; estOf(e, id)[i] = 1; } } }
  }
  for (const d of CH.values()) if (d.daily && !d.builtin) { const v = (() => { try { return d.daily(i, { entry: e, date, source: e.source }); } catch { return NaN; } })(); arr(e, d.id)[i] = fin(v) ? v : NaN; }
}
const sumKwh = (a, step) => { let s = 0; for (let k = 0; k < a.length; k++) s += a[k]; return s * step / 1000; };
function fillEnergy(e, i) {
  const en = app.energy, date = DATES[i], ov = { _store: false, useThermal: false, lite: true };
  const a = en.runDay(date, ov), b = en.runDay(date, { ...ov, noBattery: true }), c = en.runDay(date, { ...ov, noPv: true, noBattery: true });
  const S = a.series, st = a.step, set = (id, v) => { arr(e, id)[i] = fin(v) ? v : NaN; }, T = a.totals, kwp = e.meta.kwp;
  const prod = T.productionKwh, expo = T.exportedKwh, imp = T.importedKwh, cons = T.consumptionKwh, used = prod - expo - T.curtailedKwh;
  set('pv', prod); set('yield', kwp ? prod / kwp : NaN); set('cons', cons); set('self', used); set('batt', T.toBatteryKwh); set('imp', imp); set('exp', expo); set('netgrid', imp - expo);
  for (const g of Object.keys(S.groups)) { const id = groupChannel(g); set(id, sumKwh(S.groups[g], st)); }
  const hasBat = a.batteryConnected && a.params.batteryScale > 0 && !a.params.noBattery;
  let mn = Infinity, mx = -Infinity, pk = 0; for (let k = 0; k < S.socPct.length; k++) { mn = Math.min(mn, S.socPct[k]); mx = Math.max(mx, S.socPct[k]); pk = Math.max(pk, S.importW[k]); }
  set('socmin', hasBat ? mn : NaN); set('socmax', hasBat ? mx : NaN); set('peakimp', pk / 1000); set('shade', a.shadeLossKwh); set('mismatch', a.mismatchKwh);
  set('selfpct', prod > 0.05 ? 100 * used / prod : NaN); set('autarky', cons > 0 ? 100 * (cons - imp) / cons : NaN);
  set('bill', T.bill.total); set('billSolar', b.totals.bill.total); set('billNoSolar', c.totals.bill.total); set('savings', c.totals.bill.total - T.bill.total); set('savingsBatt', b.totals.bill.total - T.bill.total);
  set('costImport', T.bill.importCost); set('costExport', T.bill.exportRevenue); set('costStanding', T.bill.standing);
  const h = e.hourly, o = i * 24, per = S.pvW.length / 24;
  const avg = (x, f) => { const r = new Float32Array(24); for (let k = 0; k < 24; k++) { let s = 0; for (let j = 0; j < per; j++) s += x[k * per + j]; r[k] = s / per * f; } return r; };
  const hv = { T: avg(S.tAmbC, 1), ghi: avg(S.ghiWm2, 1), pv: avg(S.pvW, 0.001), load: avg(S.loadW, 0.001), imp: avg(S.importW, 0.001), exp: avg(S.exportW, 0.001) };
  for (const k of Object.keys(hv)) h[k].set(hv[k], o);
  e.energyDone[i] = 1;
}
// a load group the energy model reports that the data's profiles do not list (the pool, say) gets its channel when it first appears
function groupChannel(g) {
  const id = 'cons_' + g; if (!CH.has(id)) { const pool = g === 'pool', lab = pool ? tt('Pool electricity') : { en: g, label: g }; put({ builtin: true, dyn: true, id, ...lab, unit: 'kWh', group: pool ? 'pool' : 'energy', phase: 'energy', scale: seq(pool ? 'teal' : 'amber'), needsEnergy: true, sub: 'cons' }); } return id;
}
function finishCumulative(e) {
  const pairs = [['cumBill', 'bill'], ['cumBillSolar', 'billSolar'], ['cumBillNoSolar', 'billNoSolar']];
  for (const [c, b] of pairs) { const a = arr(e, c), s = arr(e, b); let acc = 0; for (let i = 0; i < N; i++) { acc += fin(s[i]) ? s[i] : 0; a[i] = acc; } }
}
// thermal.js run() with its two page events swallowed (see the header)
function silently(fn) {
  const emit = app.emit, rr = app.requestRender; app.emit = function (name, ...rest) { if (name === 'thermal' || name === 'statevalues') return undefined; return emit.call(this, name, ...rest); }; app.requestRender = () => {};
  try { return fn(); } finally { app.emit = emit; app.requestRender = rr; }
}
function thermalSnapshot() { const th = app.thermal; const l = th && th.last && th.last(); return l ? { date: l.date, clearness: l.clearness, tmin: l.tmin, tmax: l.tmax, heating: l.heating, blinds: l.blinds, summerBypass: l.summerBypass, nightVent: l.nightVent, useWeather: l.weather && l.weather.source !== 'off' } : null; }
function restoreThermal() {
  if (!job || !job.thermalDirty) return; job.thermalDirty = false; const th = app.thermal, b = job.thermalBefore; if (!th) return;
  try { if (b) th.run({ date: b.date, heating: b.heating, blinds: b.blinds, summerBypass: b.summerBypass, nightVent: b.nightVent, ...(b.useWeather ? {} : { clearness: b.clearness, tmin: b.tmin, tmax: b.tmax }) }); else if (th.last()) th.invalidate(); } catch (err) { console.warn('[building] year view: the thermal day could not be put back', err); }
}
function fillThermal(e, i) {
  const th = app.thermal, date = DATES[i], r = silently(() => th.run({ date })), cop = hpCopFn(), c = hpConf(), nz = r.rows.length, steps = r.heat[0].length, set = (id, v) => { const a = arr(e, id); a[i] = fin(v) ? v : NaN; const m = e.est.get(id); if (m) m[i] = 0; };
  let el = 0, over = 0, under = 0, tmax = -Infinity, tmin = Infinity;
  for (let s = 0; s < steps; s++) {
    let q = 0, o = false, u = false;
    for (let k = 0; k < nz; k++) { q += r.heat[k][s]; const tk = r.temps[k][s + 1]; if (tk > UPPER_C) o = true; if (tk < r.rows[k].setpointC - UNDER_K) u = true; }
    el += Math.min(q / cop(r.tOut[s + 1]), c.rated) * 600 / 3.6e6; if (o) over++; if (u) under++;
  }
  for (const w of r.rows) { tmax = Math.max(tmax, w.maxC); tmin = Math.min(tmin, w.minC); }
  set('th_heat', r.totals.heatingKWh); set('th_hp', el); set('th_tmax', tmax); set('th_tmin', tmin); set('th_over', over / 6); set('th_under', under / 6); set('th_solar', r.totals.solarKWh);
  r.rows.forEach((w, k) => { set('room_' + w.guid, w.maxC); const base = (i * nz + k) * 24, tk = r.temps[k]; for (let h = 0; h < 24; h++) { let s = 0; for (let j = 1; j <= 6; j++) s += tk[h * 6 + j]; e.roomsH[base + h] = s / 6; } });
  if (!e.roomIds.length) e.roomIds = r.rows.map(w => w.guid);
  e.thermalDone[i] = 1; job.thermalDirty = true;
}
const GOLD = 0.6180339887498949;
function thermalOrder() { const seen = new Set(), out = []; for (let k = 0; out.length < N; k++) { const i = Math.floor(((k + 1) * GOLD % 1) * N); if (!seen.has(i)) { seen.add(i); out.push(i); } if (k > 20 * N) break; } for (let i = 0; i < N && out.length < N; i++) if (!seen.has(i)) out.push(i); return out; }

function pump() {
  if (!job || job.paused) return;
  job.timer = 0; const t0 = performance.now(); let guard = 0;
  if (performance.now() - lastInput < 500 && job.phase !== 'static') { job.timer = setTimeout(pump, 120); return; }   // somebody is using the 3D view
  try {
    while (job && !job.paused) {
      const more = job.step(); if (!more) { finishJob(); return; }
      if (++guard > 5000 || performance.now() - t0 > 11) break;
    }
  } catch (err) { console.error('[building] year view: compute failed', err); failJob(err); return; }
  const now = performance.now(); if (now - job.lastNotify > 200) { job.lastNotify = now; notify({ what: 'progress' }); }
  if (job && !job.paused) job.timer = setTimeout(pump, 0);
}
function schedule() { if (job && !job.paused && !job.timer) job.timer = setTimeout(pump, 0); }
function finishJob() {
  const j = job; if (!j) return; const e = j.entry;
  if (e.energyDone.every(Boolean) && e.meta.energy) finishCumulative(e);
  restoreThermal(); e.complete = (!e.meta.energy || e.energyDone.every(Boolean)) && (!e.meta.thermal || e.thermalDone.every(Boolean)) && e.staticDone;
  job = null; current = e; if (e.complete) idbPut(e);
  for (const w of j.waiters) w({ state: 'done', complete: e.complete, source: e.source, progress: progress() });
  notify({ what: 'progress' }); notify({ what: 'done', source: e.source, complete: e.complete });
}
function failJob(err) { const j = job; if (j) restoreThermal(); job = null; if (j) { for (const w of j.waiters) w({ state: 'error', error: String(err && err.message || err) }); } notify({ what: 'done', error: String(err && err.message || err) }); }
function cancelJob(why) {
  const j = job; if (!j) return; clearTimeout(j.timer); restoreThermal(); job = null;
  for (const w of j.waiters) w({ state: 'cancelled', why, progress: progress() });
}
export function pause() { if (job && !job.paused) { job.paused = true; clearTimeout(job.timer); job.timer = 0; restoreThermal(); notify({ what: 'progress' }); } }
export function resume() { if (job && job.paused && !document.hidden) { job.paused = false; schedule(); notify({ what: 'progress' }); } }
export function setWanted(v) { wanted = !!v; if (!wanted && !background) pause(); else if (wanted) resume(); }
export function setBackground(v) { background = !!v; if (!wanted && !background) pause(); else resume(); }

function startJob(e, o) {
  const j = { entry: e, paused: false, timer: 0, waiters: [], phase: 'static', lastNotify: 0, thermalDirty: false, thermalBefore: thermalSnapshot(), thermalTarget: Math.min(N, o.thermalDays ?? N), step: null };
  const order = thermalOrder(); let si = 0, ei = 0, ti = 0;
  const doEnergy = !!e.meta.energy && o.energy !== false, doThermal = !!e.meta.thermal;
  j.step = () => {
    if (j.phase === 'static') { if (si < N) { fillStatic(e, si++); return true; } e.staticDone = true; j.phase = 'energy'; return true; }
    if (j.phase === 'energy') {
      if (!doEnergy) { j.phase = 'thermal'; return true; }
      while (ei < N && e.energyDone[ei]) ei++;
      if (ei < N) { fillEnergy(e, ei++); return true; }
      finishCumulative(e); j.phase = 'thermal'; notify({ what: 'progress' }); return true;
    }
    if (j.phase === 'thermal') {
      if (!doThermal) return false;
      let done = 0; for (let i = 0; i < N; i++) done += e.thermalDone[i];
      if (done >= j.thermalTarget) return false;
      while (ti < N && e.thermalDone[order[ti]]) ti++;
      if (ti >= N) return false; fillThermal(e, order[ti++]); return true;
    }
    return false;
  };
  job = j; return j;
}

// ---------- compute ----------
export async function compute(o = {}) {
  await ensureModels();
  if (o.source && app.weather && o.source !== activeSource()) { app.weather.setSource(o.source); }
  const source = activeSource(), sig = signature(source); sigNow = sig;
  let e = entries.get(sig);
  if (!e && !o.force) { const c = await idbGet(sig); if (c && signature(activeSource()) === sig) { e = c; entries.set(sig, e); } }
  if (e && o.force) { entries.delete(sig); e = null; }
  if (!e) { e = newEntry(sig, source); entries.set(sig, e); while (entries.size > 4) { const k = entries.keys().next().value; if (k === sig) break; entries.delete(k); } }
  if (!e.meta.setup) {
    e.meta.setup = true; e.meta.energy = !!(app.energy && !app.energy.stub); e.meta.thermal = !!app.thermal; e.meta.kwp = app.systems && app.systems.energy ? app.systems.energy.pv.arrays[0].peakKw : null;
    e.hourly = e.hourly || Object.fromEntries(HOURLY.map(h => [h[4], new Float32Array(N * 24)]));
    const nz = e.meta.thermal ? app.thermal.zones.length : 0; e.roomsH = e.roomsH || new Float32Array(N * Math.max(1, nz) * 24); e.meta.nz = nz;
    e.meta.tariff = e.meta.energy ? app.energy.params().tariff : null; e.meta.params = e.meta.energy ? app.energy.params() : null; e.meta.scenario = app.weather ? app.weather.describeScenario() : '';
    e.meta.label = sourceLabel(source); e.meta.attribution = source !== 'off' && app.weather ? app.weather.attribution(source) : ''; e.meta.year = source === 'y2025' ? 2025 : null;
  }
  if (job && job.entry !== e) cancelJob('another year');
  current = e;
  const need = !e.staticDone || (e.meta.energy && o.energy !== false && !e.energyDone.every(Boolean)) || (e.meta.thermal && (() => { let d = 0; for (let i = 0; i < N; i++) d += e.thermalDone[i]; return d < Math.min(N, o.thermalDays ?? N); })());
  if (!need) { e.complete = (!e.meta.thermal || e.thermalDone.every(Boolean)) && (!e.meta.energy || e.energyDone.every(Boolean)); notify({ what: 'done', source, complete: e.complete, cached: true }); return { state: 'done', cached: true, complete: e.complete, source, progress: progress() }; }
  for (const d of CH.values()) if (d.custom && !d.daily) fillCustom(e, d);
  const wasJob = job && job.entry === e ? job : null;
  const j = wasJob || startJob(e, o); if (wasJob) { j.thermalTarget = Math.max(j.thermalTarget, Math.min(N, o.thermalDays ?? N)); }
  const p = new Promise(res => j.waiters.push(res));
  if (!document.hidden && (wanted || background || o.run !== false)) { j.paused = false; schedule(); } else j.paused = true;
  notify({ what: 'progress' });
  return p;
}

// ---------- what changed: the entry for the old signature stays, the job stops, the view restarts when it is open ----------
let sigNow = '', changeTimer = 0;
function checkSig() {
  if (!app.weather && !app.energy) return; if (!entries.size && !wanted) return; let s; try { s = currentSignature(); } catch { return; }
  if (s === sigNow) return; const first = !sigNow; sigNow = s; if (first) return;
  if (job && job.entry.sig !== s) cancelJob('input changed');
  notify({ what: 'stale' });
  if (wanted || background) { clearTimeout(changeTimer); changeTimer = setTimeout(() => { compute({}).catch(err => console.warn('[building] year view', err)); }, 400); }
}
export function watch() {
  sigNow = (() => { try { return currentSignature(); } catch { return ''; } })();
  const lazy = () => { clearTimeout(lazy.t); lazy.t = setTimeout(checkSig, 120); };
  app.on('weather', e => { if (e && e.what === 'fx') return; lazy(); });
  app.on('energy', e => { if (e && ['params', 'invalidate', 'site', 'scenery', 'state', 'supply'].includes(e.reason)) lazy(); });
  app.on('state', lazy); app.on('scenery', lazy); app.on('site', lazy); app.on('thermal', lazy); app.on('svclive', lazy);
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else if (wanted || background) resume(); });
  document.addEventListener('pointerdown', ev => { const st = document.getElementById('stage'); if (st && ev.target && st.contains(ev.target) && !(ev.target.closest && ev.target.closest('.yv'))) lastInput = performance.now(); }, true);
  document.addEventListener('wheel', ev => { const st = document.getElementById('stage'); if (st && ev.target && st.contains(ev.target) && !(ev.target.closest && ev.target.closest('.yv'))) lastInput = performance.now(); }, { capture: true, passive: true });
}

// ---------- reading ----------
export const entry = (source) => { if (!source) return current; for (const e of entries.values()) if (e.source === source && current && e.restSig === current.restSig) return e; return null; };
export const isStale = () => { try { return !!current && current.sig !== currentSignature(); } catch { return false; } };
export function available(id, e = current) {
  const d = channelDef(id); if (!d || !e) return false;
  if (d.only && d.only !== e.source) return false;
  if (d.needsWeather && e.source === 'off') return false;
  if (d.needsEnergy && !e.meta.energy) return false;
  if (d.needsThermal && !e.meta.thermal) return false;
  return true;
}
export function values(id, e = current) { const d = channelDef(id); if (!d || !e || !available(id, e)) return null; return e.ch.get(id) || (arr(e, id)); }
export const estimates = (id, e = current) => (e && e.est.get(id)) || null;
// month aggregates: { v: Float64Array(12), n: Uint8Array(12) (days with a value), est: Uint8Array(12) (days that are estimates) } and the year { v, n, est }
export function aggregate(id, e = current, vals) {
  const d = channelDef(id); const a = vals || values(id, e); if (!d || !a) return null;
  const es = e && e.est.get(id), rule = d.agg, uses = rule === 'ratio' ? d.uses.map(u => [u, values(u, e)]) : null;
  const month = (m) => {
    const lo = m == null ? 0 : MSTART[m], hi = m == null ? N : MSTART[m] + DIM[m]; let n = 0, ne = 0, s = 0, mn = Infinity, mx = -Infinity, last = NaN;
    for (let i = lo; i < hi; i++) { const v = a[i]; if (!fin(v)) continue; n++; s += v; if (v < mn) mn = v; if (v > mx) mx = v; last = v; if (es && es[i]) ne++; }
    let v = NaN;
    if (n) v = rule === 'sum' ? s : rule === 'mean' ? s / n : rule === 'min' ? mn : rule === 'max' ? mx : rule === 'last' ? last : NaN;
    if (rule === 'ratio') { const sums = {}; let ok = true; for (const [u, ua] of uses) { if (!ua) { ok = false; continue; } let q = 0, c = 0; for (let i = lo; i < hi; i++) if (fin(ua[i])) { q += ua[i]; c++; } if (!c) ok = false; sums[u] = q; } v = ok ? d.ratio(sums) : NaN; if (!fin(v)) v = NaN; }
    return { v, n, ne };
  };
  const mv = new Float64Array(12), mn_ = new Uint8Array(12), me = new Uint8Array(12); for (let m = 0; m < 12; m++) { const r = month(m); mv[m] = r.v; mn_[m] = r.n; me[m] = r.ne; }
  const y = month(null); return { v: mv, n: mn_, est: me, year: y.v, yearN: y.n, yearEst: y.ne, rule };
}
export function diffValues(id, a = current, b) {
  const d = channelDef(id); if (!d || !a) return null; const o = b || partner(a); if (!o) return null;
  const hi = a.source === 'y2025' ? a : o, lo = a.source === 'y2025' ? o : a, x = values(id, hi), y = values(id, lo); if (!x || !y) return null;
  const out = new Float32Array(N); let any = false; for (let i = 0; i < N; i++) { out[i] = x[i] - y[i]; if (fin(out[i])) any = true; } return any ? out : null;
}
// the other year (same what-if), when it is cached: 2025 against the typical year
export function partner(a = current) { if (!a) return null; const want = a.source === 'y2025' ? 'tmy' : a.source === 'tmy' ? 'y2025' : null; if (!want) return null; for (const e of entries.values()) if (e.source === want && e.restSig === a.restSig && e.staticDone) return e; return null; }
export function colourFor(id, i, o = {}) {
  const d = channelDef(id), e = o.entry || current; if (!d || !e) return null;
  let vals = values(id, e), sc = d.scale, dom;
  if (o.diff) { vals = diffValues(id, e); sc = DIFF_SCALE; if (!vals) return null; dom = diffDomain(vals); } else { if (!vals) return null; dom = domainOf(d, vals); }
  const c = colourOf(vals[i], sc, dom, o.theme || theme()); return c ? { rgb: c, css: rgb(c), chroma: chroma(c), value: vals[i] } : null;
}
// the n highest or lowest days of a channel
export function find(id, dir = 'top', n = 5, e = current) {
  const a = values(id, e); if (!a) return []; const idx = []; for (let i = 0; i < N; i++) if (fin(a[i])) idx.push(i);
  idx.sort((x, y) => (dir === 'top' ? a[y] - a[x] : a[x] - a[y])); return idx.slice(0, n).map(i => ({ i, date: DATES[i], value: a[i] }));
}
export function summary(e = current) {
  if (!e) return null; const A = id => aggregate(id, e), Y = id => { const a = A(id); return a ? a.year : NaN; }, one = (id, dir) => { const f = find(id, dir, 1, e)[0]; return f || null; };
  return { source: e.source, label: e.meta.label, complete: e.complete, production: Y('pv'), consumption: Y('cons'), import: Y('imp'), export: Y('exp'), selfConsumptionPct: Y('selfpct'), autarkyPct: Y('autarky'), bill: Y('bill'), billNoSolar: Y('billNoSolar'), billSolarOnly: Y('billSolar'), savings: Y('savings'),
    heatDemandKwh: Y('th_heat'), heatDemandIsEstimate: !!((aggregate('th_heat', e) || {}).yearEst), heatPumpKwh: Y('th_hp'), overheatingHours: Y('th_over'), frostDays: Y('frost'), ghiKwhM2: Y('ghi'), poolKwh: fin(Y('cons_pool')) ? Y('cons_pool') : Y('pool'),
    sunniest: one('ghi', 'top'), hottest: one('tmax', 'top'), coldest: one('tmin', 'bottom'), mostExpensive: one('bill', 'top'), cheapest: one('bill', 'bottom'), highestProduction: one('pv', 'top') };
}
export function exportCsv(o = {}, e = current) {
  if (!e) return ''; const ids = (o.ids && o.ids.length ? o.ids : channelList().map(d => d.id)).filter(id => available(id, e) && values(id, e)), q = v => (fin(v) ? String(+v.toFixed(4)) : '');
  const rows = [['date', ...ids.map(id => id + ' [' + channelDef(id).unit + ']')].join(',')];
  for (let i = 0; i < N; i++) rows.push([DATES[i], ...ids.map(id => q(values(id, e)[i]))].join(','));
  return rows.join('\n');
}
export function dataOut(o = {}, e = current) {
  if (!e) return null; const ch = {};
  for (const d of channelList()) { if (!available(d.id, e)) continue; const a = values(d.id, e), ag = aggregate(d.id, e); const x = { group: d.group, label: d.label, unit: d.unit, aggregate: d.agg, source: d.src, monthly: Array.from(ag.v, v => (fin(v) ? +v.toFixed(3) : null)), year: fin(ag.year) ? +ag.year.toFixed(3) : null, estimateDays: ag.yearEst }; if (o.values !== false) x.values = Array.from(a, v => (fin(v) ? +v.toFixed(3) : null)); ch[d.id] = x; }
  return { source: e.source, label: e.meta.label, attribution: e.meta.attribution, year: YEAR, complete: e.complete, days: o.values === false ? undefined : DATES.slice(), channels: ch, progress: progress() };
}

// ---------- IndexedDB (complete years only) ----------
const DB = 'reteBuilding.year.v1';
function idb() { return new Promise(res => { try { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore('years'); r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onblocked = () => res(null); } catch { res(null); } }); }
async function idbGet(sig) {
  const db = await idb(); if (!db) return null;
  return new Promise(res => { try { const rq = db.transaction('years').objectStore('years').get(sig); rq.onsuccess = () => { const v = rq.result; db.close(); res(v && v.v === 1 ? rehydrate(v) : null); }; rq.onerror = () => { db.close(); res(null); }; } catch { res(null); } });
}
function rehydrate(v) {
  const e = newEntry(v.sig, v.source); for (const [k, a] of Object.entries(v.ch)) e.ch.set(k, a); for (const [k, a] of Object.entries(v.est)) e.est.set(k, a);
  for (const k of Object.keys(v.ch)) if (k.startsWith('cons_')) groupChannel(k.slice(5));
  e.energyDone = v.energyDone; e.thermalDone = v.thermalDone; e.hourly = v.hourly; e.roomsH = v.roomsH; e.roomIds = v.roomIds; e.meta = { ...v.meta, setup: true }; e.staticDone = true; e.complete = true; return e;
}
async function idbPut(e) {
  const db = await idb(); if (!db) return;
  try {
    const rec = { v: 1, sig: e.sig, source: e.source, saved: Date.now(), ch: Object.fromEntries(e.ch), est: Object.fromEntries(e.est), energyDone: e.energyDone, thermalDone: e.thermalDone, hourly: e.hourly, roomsH: e.roomsH, roomIds: e.roomIds, meta: e.meta };
    const tx = db.transaction('years', 'readwrite'), os = tx.objectStore('years'); os.put(rec, e.sig);
    const ks = os.getAllKeys(); ks.onsuccess = () => { const all = ks.result; if (all.length > 6) for (const k of all.slice(0, all.length - 6)) if (k !== e.sig) os.delete(k); };
    tx.oncomplete = () => db.close(); tx.onerror = () => db.close();
  } catch { try { db.close(); } catch { /* gone */ } }
}

// ---------- the API object ----------
export function createApi() {
  const api = {
    compute, progress, onProgress, pause, resume, registerChannel, exportCsv: (o) => exportCsv(o), summary: () => summary(), find: (id, dir, n) => find(id, dir, n),
    data: o => dataOut(o), channel: id => { const d = channelDef(id); const e = current; if (!d) return null; const ag = e && available(id, e) ? aggregate(id, e) : null; return { id: d.id, group: d.group, label: d.label, unit: d.unit, decimals: d.decimals, aggregate: d.agg, source: d.src, available: !!(e && available(id, e)), values: e && values(id, e) ? Array.from(values(id, e)) : null, monthly: ag ? Array.from(ag.v) : null, year: ag ? ag.year : null, estimates: e && e.est.get(id) ? Array.from(e.est.get(id)) : null }; },
    channels: () => channelList().map(d => ({ id: d.id, group: d.group, label: d.label, unit: d.unit, aggregate: d.agg, source: d.src, available: !!(current && available(d.id, current)) })),
    colour: (id, i, o) => colourFor(id, i, o), diff: id => { const v = diffValues(id); return v ? Array.from(v) : null; }, partner: () => { const p = partner(); return p ? { source: p.source, complete: p.complete } : null; },
    hourly: (key, day) => { const e = current; if (!e || !e.hourly || !e.hourly[key]) return null; return Array.from(e.hourly[key].subarray(day * 24, day * 24 + 24)); },
    isStale, signature: currentSignature, dates: () => DATES.slice(), YEAR, setWanted, setBackground, cacheKeys: () => [...entries.keys()].map(k => k.slice(0, 80)),
    entry: () => current && { source: current.source, complete: current.complete, staticDone: current.staticDone, energyDays: current.energyDone.reduce((a, b) => a + b, 0), thermalDays: current.thermalDone.reduce((a, b) => a + b, 0), estimateCells: [...current.est.values()].reduce((a, m) => a + m.reduce((x, y) => x + y, 0), 0), meta: { ...current.meta, params: undefined } },
  };
  return api;
}
