// Weather at the site: the data (PVGIS typical year and the real year 2025, hourly), the state, the "simulate" layer on top of it and the
// state variables it defines. No DOM, no scene: weather-ui.js draws it, weather-fx.js shows it in the 3D view, thermal.js and energy.js use it.
//
//   app.weather = { source(), setSource(id), scenario(), setScenario(o|presetId), resetScenario(), simulated(), active(),
//                   at(date?, hour?, {source?, data?}), now(), day(date, {stepMinutes}), irradianceDay(date, {stepMinutes}),
//                   daysOfYear(year?), yearIterator({stepMinutes, year}), daily(date), monthly(), findDay(kind), jumpTo(kind),
//                   ground(date?, hour?), sources(), variables(), conventions(), attribution(), fx(), setFx(o), presets, sparql(q), ... }
//
// Time: every value of the file is indexed in UTC hours from 2025-01-01 00:00 (the TMY: the month, day and hour only). A page instant (local civil
// date and hour, from app.sun) becomes UTC with the sun module's own conversion (app.sun.utcMs). The page's date selects the same month, day and
// hour of 2025 (y2025) or of the typical year (tmy), whatever year the clock shows; 29 February is 28 February.
// What a value stands for (CONTRACT.md of the data), implemented in samp(): a value is read at a continuous sample coordinate x = hours + offset and
// interpolated linearly between samples:
//   instant (2025 temperature, humidity, pressure, wind, cloud, dew point)   sample i is the instant i                     offset  0
//   mean-preceding-hour / sum-preceding-hour (2025 irradiance, precipitation) sample i is the mean of (i-1, i], centre i-0.5  offset +0.5
//   hourly (TMY temperature, humidity, wind, pressure)                       sample i is the hour [i, i+1), centre i+0.5   offset -0.5
//   tmy-irradiance (TMY GHI, DNI, DHI)                                       sample i is the instant i + 0.18 h            offset -0.18
// Wind direction is interpolated as an angle. The TMY wraps around the year; 2025 is clamped at its ends. Irradiance is 0 while the sun is down.
import { app } from './app.js';
import { t, L, lang } from './i18n.js';
import { ui, saveUi } from './shared.js';
import { clearSky } from './thermal.js';

const H = 3600000, Y0 = Date.UTC(2025, 0, 1), DAY = 86400000;
const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const OFF = { instant: 0, 'mean-preceding-hour': 0.5, 'sum-preceding-hour': 0.5, hourly: -0.5, 'tmy-irradiance': -0.18 };
const pad = n => String(n).padStart(2, '0');

// ---- the simulate layer ----
// scenario: { preset, dT (K added to the temperature), cloud (0..1 or null = from the data), rain (mm/h or null), wind (m/s or null), windDir (deg the wind
// comes from, or null), rh (% or null), tCap (upper limit of the temperature in C, or null), thunder (bool) }
export const PRESETS = {
  data: {},
  clear: { cloud: 0, rain: 0 },
  overcast: { cloud: 0.95, rain: 0 },
  rain: { cloud: 0.95, rain: 4, dT: -2 },
  snow: { cloud: 1, rain: 2, tCap: -1.5 },
  heatwave: { dT: 8, cloud: 0.05, rain: 0, wind: 1.5 },
  coldsnap: { dT: -10, cloud: 0.2, rain: 0 },
  fog: { cloud: 0.7, rain: 0, rh: 98, wind: 1 },
  storm: { cloud: 1, rain: 14, wind: 15, dT: -3, thunder: true },
};
export const PRESET_ORDER = ['data', 'clear', 'overcast', 'rain', 'snow', 'fog', 'heatwave', 'coldsnap', 'storm'];
const BLANK = { preset: 'data', dT: 0, cloud: null, rain: null, wind: null, windDir: null, rh: null, tCap: null, thunder: false };
const mkScenario = (preset, extra) => ({ ...BLANK, ...(PRESETS[preset] || {}), preset, ...(extra || {}) });

let D = null, S = {}, state = { source: 'tmy', scenario: { ...BLANK }, fx: { light: true, clouds: true, rain: true, wind: true } };
let rev = 0, memo = null, gmemo = new Map(), cloudMemo = new Map();

// ---- calendar ----
const parseDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d)); if (!m) throw new Error('date must be YYYY-MM-DD, got "' + d + '".'); return [+m[1], +m[2], +m[3]]; };
// the date of 2025 with the same month and day (29 Feb is 28 Feb)
const mapDate = d => { const [, m, dd] = parseDate(d); return '2025-' + pad(m) + '-' + pad(m === 2 && dd === 29 ? 28 : dd); };
const doyOf = d => Math.round((Date.UTC(2025, +mapDate(d).slice(5, 7) - 1, +mapDate(d).slice(8, 10)) - Y0) / DAY);   // 0..364
const addDays = (d, n) => { const [y, m, dd] = parseDate(d); const x = new Date(Date.UTC(y, m - 1, dd + n)); return x.getUTCFullYear() + '-' + pad(x.getUTCMonth() + 1) + '-' + pad(x.getUTCDate()); };
export const hoursSince2025 = (date, h) => (app.sun.utcMs(mapDate(date), h) - Y0) / H;   // the UTC hour coordinate of a local instant

// ---- reading the series ----
function samp(src, id, th) {
  const s = S[src], a = s && s.v[id]; if (!a) return null;
  const n = s.n; let x = th + OFF[s.conv[id]], i, f;
  if (src === 'tmy') { x = ((x % n) + n) % n; i = Math.floor(x); f = x - i; return a[i] * (1 - f) + a[(i + 1) % n] * f; }
  x = cl(x, 0, n - 1); i = Math.floor(x); f = x - i; return a[i] * (1 - f) + a[Math.min(i + 1, n - 1)] * f;
}
function sampDir(src, id, th) {
  const s = S[src], a = s && s.v[id]; if (!a) return null;
  const n = s.n; let x = th + OFF[s.conv[id]], i, j, f;
  if (src === 'tmy') { x = ((x % n) + n) % n; i = Math.floor(x); f = x - i; j = (i + 1) % n; } else { x = cl(x, 0, n - 1); i = Math.floor(x); f = x - i; j = Math.min(i + 1, n - 1); }
  const sx = Math.sin(rad(a[i])) * (1 - f) + Math.sin(rad(a[j])) * f, cx = Math.cos(rad(a[i])) * (1 - f) + Math.cos(rad(a[j])) * f;
  return (deg(Math.atan2(sx, cx)) + 360) % 360;
}

// the cloudiness a typical-year day had, from its clearness (inverse of the Kasten-Czeplak relation), for the look only
const cloudFromKt = kt => cl(Math.pow(cl((1 - kt) / 0.75, 0, 1), 1 / 3.4), 0, 1);
function tmyDayCloud(date) {
  const k = date; if (cloudMemo.has(k)) return cloudMemo.get(k);
  let a = 0, n = 0;
  for (let h = 7; h <= 17; h++) { const p = app.sun.position({ date, time: h }); if (p.elevation < 10) continue; const c0 = clearSky(date, p.elevation), ghi = samp('tmy', 'GHI', hoursSince2025(date, h)); if (c0.ghi > 50) { a += cloudFromKt(cl(ghi / c0.ghi, 0, 1.1)); n++; } }
  const v = n ? a / n : 0.5; cloudMemo.set(k, v); return v;
}

// the data alone, no scenario: { T, RH, GHI, DNI, DHI, wind, windDir, pressure, precip, cloud (0..1), elevation, ... }
function rawAt(src, date, h) {
  const th = hoursSince2025(date, h), p = app.sun.position({ date, time: cl(h, 0, 24) }), el = p.elevation, v = S[src].v;
  const night = el <= 0;
  const o = { source: src, utcIndex: Math.round(th), utcHours: th, elevation: el, T: samp(src, 'T2m', th), RH: samp(src, 'RH', th), wind: samp(src, 'wind', th), windDir: sampDir(src, 'windDir', th), pressure: samp(src, 'pressure', th) };
  for (const k of ['GHI', 'DNI', 'DHI']) o[k] = night ? 0 : Math.max(0, samp(src, k, th));
  o.precip = v.precip ? Math.max(0, samp(src, 'precip', th)) : null;
  o.dew = v.dewPoint ? samp(src, 'dewPoint', th) : null;
  const c0 = el > 0.2 ? clearSky(date, el) : null;
  o.kt = c0 && c0.ghi > 20 ? cl(o.GHI / c0.ghi, 0, 1.2) : null; o.kb = c0 && c0.dni > 20 ? cl(o.DNI / c0.dni, 0, 1) : null;
  if (v.cloud) o.cloud = cl(samp(src, 'cloud', th) / 100, 0, 1);
  else o.cloud = el > 12 && o.kt != null ? cloudFromKt(Math.min(o.kt, 1)) : tmyDayCloud(date);   // apparent cloudiness of the typical year
  o.cloudApparent = !v.cloud;
  return o;
}
const precipType = (T, P, sc) => (!(P > 0.05) ? 'none' : sc.precipType === 'hail' ? 'hail' : T < 0.5 ? 'snow' : T < 2 ? 'sleet' : 'rain');

// the scenario on top of the data. Irradiance when the cloud cover is overridden (c = the cover, 0..1; rain forces c >= 0.9):
//   clear-sky values C (thermal.js clearSky: Kasten-Young, Meinel, ASHRAE) for the sun's elevation e
//   GHI = C.ghi (1 - 0.75 c^3.4)            Kasten and Czeplak: an overcast sky passes a quarter of the clear global
//   DNI = C.dni (1 - c)^2                    the beam fades faster than the global; limited so that the beam on the horizontal never exceeds 0.95 GHI
//   DHI = GHI - DNI sin e                    the rest is diffuse, so the diffuse share grows with c
// Without a cloud override the irradiance is the data's, untouched. Temperature + dT (and not above tCap). Rain: the rate is the override; the type
// follows the temperature (snow below 0.5 C, sleet to 2 C).
function applyScenario(b, date, h) {
  const sc = state.scenario, o = { ...b };
  let P = sc.rain != null ? sc.rain : (b.precip || 0);
  let c = null;
  if (sc.cloud != null) c = sc.cloud; else if (sc.rain > 0 && b.cloud < 0.9) c = 0.9;
  if (P > 0.05 && c != null) c = Math.max(c, 0.9);
  if (c != null) {
    const e = b.elevation, C = e > 0.2 ? clearSky(date, e) : null;
    if (C) {
      const ghi = C.ghi * (1 - 0.75 * Math.pow(c, 3.4)), s = Math.sin(rad(e)); let dni = C.dni * Math.pow(1 - c, 2);
      if (dni * s > 0.95 * ghi) dni = 0.95 * ghi / s;
      o.GHI = ghi; o.DNI = dni; o.DHI = Math.max(0, ghi - dni * s); o.kt = ghi / Math.max(C.ghi, 1); o.kb = dni / Math.max(C.dni, 1);
    } else { o.GHI = o.DNI = o.DHI = 0; }
    o.cloud = c; o.cloudApparent = false;
  }
  let T = b.T + (sc.dT || 0); if (sc.tCap != null) T = Math.min(T, sc.tCap); o.T = T;
  o.RH = sc.rh != null ? sc.rh : (P > 0.05 ? Math.max(b.RH, 92) : b.RH);
  if (sc.wind != null) o.wind = sc.wind; if (sc.windDir != null) o.windDir = sc.windDir;
  o.precip = P; o.precipKnown = sc.rain != null || b.precip != null;
  o.precipType = precipType(T, P, sc);
  o.fog = o.RH >= 95 && o.wind < 2 && P <= 0.05;
  o.thunder = !!sc.thunder || (P >= 7.6 && o.wind >= 10 && o.cloud >= 0.9);
  o.conditions = o.thunder ? 'thunderstorm' : o.precipType === 'snow' || o.precipType === 'sleet' ? 'snow' : P > 0.05 ? 'rain' : o.fog ? 'fog' : o.cloud >= 0.75 ? 'overcast' : o.cloud >= 0.25 ? 'partly-cloudy' : 'clear';
  o.simulated = simulated();
  o.scenario = state.scenario.preset;
  return o;
}

const nowArgs = () => { const g = app.sun.get(); return [g.date, g.time]; };
// the weather at a local civil date and hour, for the active source (null when off)
function at(date, hour, opts = {}) {
  if (date == null || hour == null) { const [d, h] = nowArgs(); date = date ?? d; hour = hour ?? h; }
  const src = opts.source || state.source; if (src === 'off' || !S[src]) return null;
  const key = src + '|' + date + '|' + hour + '|' + rev + '|' + (opts.data ? 1 : 0);
  if (memo && memo.key === key) return memo.v;
  const b = rawAt(src, date, hour), v = opts.data ? { ...b, precip: b.precip || 0, precipType: precipType(b.T, b.precip || 0, {}), conditions: null, simulated: false } : applyScenario(b, date, hour);
  memo = { key, v }; return v;
}
const now = () => at();

function day(date, o = {}) {
  const step = o.stepMinutes || 60, n = Math.round(1440 / step), out = [];
  for (let k = 0; k <= n; k++) { const h = k * step / 60, v = at(date, h, o); if (!v) return []; out.push({ ...v, h }); }
  return out;
}
// n steps of the local civil day; irradiance is the mean over the step (four samples), the rest at its middle
function irradianceDay(date, o = {}) {
  const step = o.stepMinutes || 60, n = Math.round(1440 / step), out = [], dh = step / 60;
  for (let k = 0; k < n; k++) {
    const h0 = k * dh; let g = 0, dn = 0, df = 0;
    for (let j = 0; j < 4; j++) { const v = at(date, h0 + (j + 0.5) * dh / 4, o); if (!v) return []; g += v.GHI; dn += v.DNI; df += v.DHI; }
    const m = at(date, h0 + dh / 2, o);
    out.push({ h: h0, ghi: g / 4, dni: dn / 4, dhi: df / 4, T: m.T, RH: m.RH, wind: m.wind, windDir: m.windDir, precip: m.precip, cloud: m.cloud, elevation: m.elevation });
  }
  return out;
}
const daysOfYear = (year = 2025) => { const out = []; for (let d = new Date(Date.UTC(year, 0, 1)); d.getUTCFullYear() === year; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())); return out; };
function* yearIterator(o = {}) { for (const date of daysOfYear(o.year || 2025)) yield { date, steps: irradianceDay(date, o) }; }

// ---- the snow lying on the ground and the wetness of the ground ----
// Hourly, from 24 h before local midnight of the simulated date, starting dry and bare (the weather of the day before is part of the simulated day):
//   snow depth += precipitation (mm of water, 10:1 so 1 mm = 1 cm) in the hours with T < 0.5 C; it melts 0.17 cm per degree-hour above 0 C
//   wetness (0..1) += min(1, 0.3 x rain mm/h) in rain; it dries 0.04 + 0.004 T(>0) + 0.008 wind per hour; melt wets 0.3 per cm melted (max 0.3 per hour)
function groundDay(date) {
  const key = state.source + '|' + date + '|' + rev; let g = gmemo.get(key); if (g) return g;
  if (gmemo.size > 40) gmemo.clear();
  const sd = new Float32Array(49), wt = new Float32Array(49); let d = 0, w = 0;
  for (let k = 0; k < 48; k++) {
    const v = at(k < 24 ? addDays(date, -1) : date, (k % 24) + 0.5); if (!v) break;
    const P = v.precip || 0, T = v.T; let melt = 0;
    if (P > 0.05 && T < 0.5) d += P * (T < 0 ? 1 : 0.6);
    if (T > 0 && d > 0) { melt = Math.min(d, 0.17 * T); d -= melt; }
    if (P > 0.05 && T >= 0.5) w = Math.min(1, w + Math.min(1, 0.3 * P)); else w = Math.max(0, w - (0.04 + 0.004 * Math.max(T, 0) + 0.008 * (v.wind || 0)));
    w = Math.min(1, w + Math.min(0.3, melt * 0.3));
    sd[k + 1] = d; wt[k + 1] = w;
  }
  g = { sd, wt }; gmemo.set(key, g); return g;
}
function ground(date, hour) {
  if (state.source === 'off') return { snowCm: 0, wet: 0 };
  if (date == null || hour == null) { const [d, h] = nowArgs(); date = date ?? d; hour = hour ?? h; }
  const g = groundDay(date), x = cl(24 + hour, 0, 48), i = Math.min(47, Math.floor(x)), f = x - i;
  return { snowCm: g.sd[i] * (1 - f) + g.sd[i + 1] * f, wet: g.wt[i] * (1 - f) + g.wt[i + 1] * f };
}
// the share of a surface under snow for a snow depth on the ground (cm): none under 3 mm, a smooth step to 95 % at 6 cm. ONE rule: the look (weather-fx.js: the ground, the roof tiles,
// the PV glass) and the energy model's what-if "snow on the modules" (energy.js snowOnModules) both use it, so what is drawn and what is lost agree. A simple rule, not a snow model.
export function snowCoverOf(snowCm) { const t = cl((snowCm - 0.3) / (6 - 0.3), 0, 1); return t * t * (3 - 2 * t) * 0.95; }
function snowCover(date, hour) { return snowCoverOf(ground(date, hour).snowCm); }

// ---- state ----
const simulated = () => { const s = state.scenario; return s.preset !== 'data' || s.dT !== 0 || s.cloud != null || s.rain != null || s.wind != null || s.windDir != null || s.rh != null || s.tCap != null || s.thunder; };
function save() { try { ui.wx = { source: state.source, scenario: state.scenario, fx: state.fx }; saveUi(); } catch { /* no storage */ } }
function changed(what) { rev++; memo = null; if (app.thermal && app.thermal.last && what !== 'fx') { /* thermal.js listens for the event */ } save(); app.emit('weather', { what, source: state.source, scenario: { ...state.scenario }, simulated: simulated() }); }
function setSource(id) {
  if (id !== 'off' && !S[id]) throw new Error('Unknown weather source "' + id + '". Sources: ' + Object.keys(S).join(', ') + ', off.');
  if (id === state.source) return id; state.source = id; changed('source'); return id;
}
function setScenario(o) {
  if (typeof o === 'string') { if (!PRESETS[o] && o !== 'custom') throw new Error('Unknown preset "' + o + '". Presets: ' + PRESET_ORDER.join(', ') + ', custom.'); state.scenario = o === 'custom' ? { ...state.scenario, preset: 'custom' } : mkScenario(o); changed('scenario'); return state.scenario; }
  const nx = { ...state.scenario };
  for (const k of ['dT', 'cloud', 'rain', 'wind', 'windDir', 'rh', 'tCap', 'thunder']) if (k in o) nx[k] = o[k];
  if (o.preset) { state.scenario = mkScenario(o.preset, Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'preset'))); }
  else { nx.preset = 'custom'; state.scenario = nx; }
  const s = state.scenario; s.dT = cl(+s.dT || 0, -30, 30); if (s.cloud != null) s.cloud = cl(+s.cloud, 0, 1); if (s.rain != null) s.rain = cl(+s.rain, 0, 100); if (s.wind != null) s.wind = cl(+s.wind, 0, 60);
  changed('scenario'); return state.scenario;
}
const resetScenario = () => setScenario('data');
function setFx(o) { for (const k of Object.keys(state.fx)) if (k in o) state.fx[k] = !!o[k]; save(); app.emit('weather', { what: 'fx', fx: { ...state.fx } }); return { ...state.fx }; }

// ---- the data, for the page ----
const lab = x => { const v = L(x, x && x.id); return typeof v === 'string' ? v : L(v, x && x.id); };   // a source's label is a {en, es, de} table of its own
const sources = () => D.sources.map(s => ({ id: s.id, kind: s.kind, year: s.year, label: lab(s), licence: s.licence, licenceUrl: s.licenceUrl, attribution: s.attribution, url: s.url, landing: s.landing, hours: S[s.id].n }));
const variables = () => D.variables.map(v => ({ id: v.id, label: lab(v), unit: v.unit, decimals: v.decimals, convention: v.convention, conventionText: Object.fromEntries(Object.entries(v.convention).map(([k, c]) => [k, D.conventions[c]])) }));
const attribution = (src = state.source) => (S[src] ? D.sources.find(s => s.id === src).attribution : '');
function daily(date, src = state.source) {
  if (!S[src]) return null; const i = doyOf(date), d = D.daily[src], o = { source: src, index: i, date: d.dates[i], utcDay: true };
  for (const k of Object.keys(d)) if (k !== 'dates') o[k] = d[k][i]; return o;
}
const monthly = (src = state.source) => (S[src] ? { ...D.monthly[src], units: D.monthly.units, months: D.monthly[src].months, sourceYears: D.months } : null);
// the day of the data that is the most something: kind = hottest | coldest | sunniest | dullest | windiest | wettest
function findDay(kind, src = state.source) {
  if (!S[src]) return null; const d = D.daily[src];
  const spec = { hottest: ['tmax', 1], coldest: ['tmin', -1], sunniest: ['ghi', 1], dullest: ['ghi', -1], windiest: ['wind', 1], wettest: ['precip', 1] }[kind];
  if (!spec || !d[spec[0]]) return null;
  const a = d[spec[0]]; let bi = 0; for (let i = 1; i < a.length; i++) if (a[i] * spec[1] > a[bi] * spec[1]) bi = i;
  const md = d.dates[bi].slice(5);
  return { kind, index: bi, sourceDate: d.dates[bi], monthDay: md, value: a[bi], variable: spec[0] };
}
// jump the page's date to that day (2025: the real date; the typical year: the clock's year); the hour of the temperature extreme or solar noon
function jumpTo(kind, src = state.source) {
  const f = findDay(kind, src); if (!f) return null;
  const yr = src === 'y2025' ? 2025 : +app.sun.get().date.slice(0, 4), date = yr + '-' + f.monthDay;
  let time = null;
  if (kind === 'hottest' || kind === 'coldest') { let best = null; for (let h = 0; h < 24; h++) { const v = at(date, h, { source: src, data: true }); if (v && (!best || (kind === 'hottest' ? v.T > best.T : v.T < best.T))) best = { h, T: v.T }; } time = best ? best.h : null; }
  else { const st = app.sun.sunTimes(date); time = st.solarNoon ?? 12; }
  app.sun.playDay && app.sun.playDay(false);
  app.sun.set(time != null ? { date, time } : { date });
  return { ...f, date, time };
}

// ---- state variables, defined by the page (not in the published graph yet) ----
const lv = (id, en, es, de, min, max, color) => ({ id, label: en, labels: { en, es, de }, min, max, color });
const ev = (id, en, es, de, order) => ({ id, label: en, value: id.replace(/^.*?:/, ''), order, labels: { en, es, de } });
const NOTE = 'Defined by the page, not yet in the published graph (weather dataset 2026-11-29).';
export const VARIABLES = [
  { id: 'weather-air-temperature', unit: 'DEG_C', unitLabel: '°C', min: -40, max: 50, step: 0.1, labels: { en: 'Outdoor air temperature', es: 'Temperatura del aire exterior', de: 'Außenlufttemperatur' }, get: w => w.T,
    levels: [lv('freezing', 'freezing', 'helada', 'frostig', -100, 0, '#4a6fd8'), lv('cold', 'cold', 'frío', 'kalt', 0, 8, '#7fb8e6'), lv('mild', 'mild', 'suave', 'mild', 8, 18, '#4caf50'), lv('warm', 'warm', 'cálido', 'warm', 18, 28, '#f2a33a'), lv('hot', 'hot', 'caluroso', 'heiß', 28, 100, '#d9534f')] },
  { id: 'weather-relative-humidity', unit: 'PERCENT', unitLabel: '%', min: 0, max: 100, step: 1, labels: { en: 'Outdoor relative humidity', es: 'Humedad relativa exterior', de: 'Relative Außenluftfeuchte' }, get: w => w.RH,
    levels: [lv('dry', 'dry', 'seco', 'trocken', 0, 40, '#e0b25a'), lv('comfortable', 'comfortable', 'confortable', 'behaglich', 40, 70, '#4caf50'), lv('humid', 'humid', 'húmedo', 'feucht', 70, 100.001, '#4a8fd8')] },
  { id: 'weather-wind-speed', unit: 'M-PER-SEC', unitLabel: 'm/s', min: 0, max: 60, step: 0.1, labels: { en: 'Wind speed (10 m)', es: 'Velocidad del viento (10 m)', de: 'Windgeschwindigkeit (10 m)' }, get: w => w.wind,
    levels: [lv('calm', 'calm (Beaufort 0-1)', 'calma (Beaufort 0-1)', 'windstill (Beaufort 0-1)', 0, 1.6, '#8fb8a0'), lv('breeze', 'breeze (Beaufort 2-5)', 'brisa (Beaufort 2-5)', 'Brise (Beaufort 2-5)', 1.6, 10.8, '#4caf50'), lv('windy', 'windy (Beaufort 6-7)', 'ventoso (Beaufort 6-7)', 'windig (Beaufort 6-7)', 10.8, 17.2, '#f2a33a'), lv('storm', 'storm (Beaufort 8 and more)', 'temporal (Beaufort 8 o más)', 'Sturm (Beaufort 8 und mehr)', 17.2, 100, '#d9534f')] },
  { id: 'weather-wind-direction', unit: 'DEG', unitLabel: '°', min: 0, max: 360, step: 1, labels: { en: 'Wind direction (from, clockwise from north)', es: 'Dirección del viento (de dónde viene, desde el norte)', de: 'Windrichtung (woher, im Uhrzeigersinn ab Nord)' }, get: w => w.windDir },
  { id: 'weather-global-irradiance', unit: 'W-PER-M2', unitLabel: 'W/m2', min: 0, max: 1400, step: 1, labels: { en: 'Global horizontal irradiance', es: 'Irradiancia global horizontal', de: 'Globalstrahlung (horizontal)' }, get: w => w.GHI,
    levels: [lv('night', 'night', 'noche', 'Nacht', 0, 5, '#2a3b78'), lv('dull', 'dull', 'apagado', 'trüb', 5, 200, '#7a8aa8'), lv('bright', 'bright', 'luminoso', 'hell', 200, 1400.001, '#ffd54a')] },
  { id: 'weather-cloud-cover', unit: 'PERCENT', unitLabel: '%', min: 0, max: 100, step: 1, labels: { en: 'Cloud cover', es: 'Nubosidad', de: 'Bewölkung' }, get: w => w.cloud * 100,
    levels: [lv('clear', 'clear', 'despejado', 'klar', 0, 25, '#4a9be8'), lv('partly-cloudy', 'partly cloudy', 'parcialmente nublado', 'teils bewölkt', 25, 75, '#9bb7d4'), lv('overcast', 'overcast', 'cubierto', 'bedeckt', 75, 100.001, '#7d8794')] },
  { id: 'weather-precipitation-rate', unit: 'MilliM-PER-HR', unitLabel: 'mm/h', min: 0, max: 100, step: 0.1, labels: { en: 'Precipitation rate', es: 'Intensidad de precipitación', de: 'Niederschlagsrate' }, get: w => w.precip,
    levels: [lv('none', 'none', 'ninguna', 'keiner', 0, 0.05, '#cfd8e3'), lv('light', 'light', 'débil', 'leicht', 0.05, 2.5, '#8fc3ee'), lv('moderate', 'moderate', 'moderada', 'mäßig', 2.5, 7.6, '#4a8fd8'), lv('heavy', 'heavy', 'fuerte', 'stark', 7.6, 100.001, '#2a55b8')] },
  { id: 'weather-precipitation-type', kind: 'enumerated', default: 'none', labels: { en: 'Precipitation type', es: 'Tipo de precipitación', de: 'Niederschlagsart' }, get: w => w.precipType,
    values: [ev('none', 'none', 'ninguna', 'keine', 1), ev('rain', 'rain', 'lluvia', 'Regen', 2), ev('sleet', 'sleet', 'aguanieve', 'Schneeregen', 3), ev('snow', 'snow', 'nieve', 'Schnee', 4), ev('hail', 'hail', 'granizo', 'Hagel', 5)] },
  { id: 'weather-snow-depth', unit: 'CentiM', unitLabel: 'cm', min: 0, max: 200, step: 0.1, labels: { en: 'Snow depth on the ground', es: 'Espesor de nieve en el suelo', de: 'Schneehöhe am Boden' }, ground: g => g.snowCm,
    levels: [lv('none', 'none', 'ninguna', 'keine', 0, 0.5, '#cfd8e3'), lv('thin', 'thin', 'fina', 'dünn', 0.5, 5, '#bfe0f5'), lv('deep', 'deep', 'espesa', 'hoch', 5, 200.001, '#ffffff')] },
  { id: 'weather-ground-wetness', unit: 'PERCENT', unitLabel: '%', min: 0, max: 100, step: 1, labels: { en: 'Ground wetness', es: 'Humedad del suelo', de: 'Bodennässe' }, ground: g => g.wet * 100,
    levels: [lv('dry', 'dry', 'seco', 'trocken', 0, 15, '#d9c58a'), lv('damp', 'damp', 'húmedo', 'feucht', 15, 50, '#8fb8c8'), lv('wet', 'wet', 'mojado', 'nass', 50, 100.001, '#3b6fa0')] },
  { id: 'weather-conditions', kind: 'enumerated', default: 'clear', labels: { en: 'Weather conditions', es: 'Condiciones meteorológicas', de: 'Wetterlage' }, get: w => w.conditions,
    values: [ev('clear', 'clear', 'despejado', 'klar', 1), ev('partly-cloudy', 'partly cloudy', 'parcialmente nublado', 'teils bewölkt', 2), ev('overcast', 'overcast', 'cubierto', 'bedeckt', 3), ev('fog', 'fog', 'niebla', 'Nebel', 4), ev('rain', 'rain', 'lluvia', 'Regen', 5), ev('snow', 'snow', 'nieve', 'Schnee', 6), ev('thunderstorm', 'thunderstorm', 'tormenta', 'Gewitter', 7)] },
];
export let SITE_THING = 'weather-site';   // 'site' when the data defines the weather variables (2026-11-30), else the page's own thing; a live binding
function registerVariables() {
  const SV = app.statevars; if (!SV || !SV.register) return false;
  const own = [];
  for (const v of VARIABLES) {
    const live = () => { const w = now(); if (!w) return v.kind === 'enumerated' ? v.default : null; if (v.ground) { const g = ground(); return +v.ground(g).toFixed(2); } const x = v.get(w); return v.kind === 'enumerated' ? (x ?? v.default) : (x == null ? null : +(+x).toFixed(2)); };
    if (SV.has && SV.has(v.id)) SV.provide(v.id, live, { by: 'weather', description: 'Read from the weather source (weather.js).' }); else own.push(v);
  }
  if (SV.has && SV.has(VARIABLES[0].id)) { SITE_THING = SV.siteThing(); if (!own.length) return true; }   // the data defines them: only the live provider is attached
  const defs = own.map(v => {
    const levels = v.levels && v.levels.map((l, i) => ({ ...l, id: v.id + '-' + l.id, order: i + 1 }));
    const values = v.values && v.values.map(x => ({ ...x, id: v.id + '-' + x.id }));
    const live = () => { const w = now(); if (!w) return v.kind === 'enumerated' ? v.default : null; if (v.ground) { const g = ground(); return +v.ground(g).toFixed(2); } const x = v.get(w); return v.kind === 'enumerated' ? (x ?? v.default) : (x == null ? null : +(+x).toFixed(2)); };
    return { id: v.id, label: v.labels.en, labels: v.labels, variableKind: v.kind || 'numeric', appliesTo: { kind: 'site', class: 'https://w3id.org/bot#Site' }, unit: v.unit, unitLabel: v.unitLabel, min: v.min, max: v.max, step: v.step, default: v.default ?? 0, setBy: 'weather', description: NOTE, levels, values, live };
  });
  SV.register(defs, [{ id: SITE_THING, kind: 'site', label: 'Weather at the site' }]);
  return true;
}

// ---- the graph of the weather (SPARQL on the .rete) ----
// the one weather store of the page, the query panel's (queries.js): it had its own copy here, so the file was downloaded and built twice
// (the first weather example of the panel paid a second download: 2.9 s from R2)
let eng = null;
async function engine() {
  if (eng) return eng;
  eng = import('./queries.js').then(Q => Q.getEngine(null, 'weather'));
  eng.catch(() => { eng = null; });
  return eng;
}
async function sparql(q) { const g = await engine(); const t0 = performance.now(); const j = JSON.parse(g.query(q, 'json')); j.ms = Math.round(performance.now() - t0); return j; }

// ---- start ----
export function initWeather(json) {
  D = json; S = {};
  for (const s of D.sources) {
    const ser = D.series[s.id]; if (!ser) continue;
    const conv = {}; for (const v of D.variables) if (v.convention[s.id]) conv[v.id] = v.convention[s.id];
    S[s.id] = { n: ser.n, v: ser.values, conv };
  }
  const saved = ui.wx;
  if (saved && (saved.source === 'off' || S[saved.source])) state.source = saved.source;
  else state.source = S.tmy ? 'tmy' : Object.keys(S)[0] || 'off';
  if (saved && saved.scenario && saved.scenario.preset) state.scenario = { ...BLANK, ...saved.scenario };
  if (saved && saved.fx) state.fx = { ...state.fx, ...saved.fx };
  const api = {
    loaded: true, version: D.version, site: D.site, presets: PRESETS, presetOrder: PRESET_ORDER, variableDefs: VARIABLES, stateVariablesRegistered: false,
    source: () => state.source, setSource, scenario: () => ({ ...state.scenario }), setScenario, resetScenario, simulated, active: () => state.source !== 'off' && !!S[state.source],
    at, now, day, irradianceDay, daysOfYear, yearIterator, daily, monthly, findDay, jumpTo, ground, snowCover, snowCoverOf, sources, variables, attribution, conventions: () => ({ ...D.conventions }),
    fx: () => ({ ...state.fx }), setFx, sparql, hoursSince2025, mapDate, sourceYears: () => D.months.slice(), series: (src, id) => (S[src] && S[src].v[id]) || null, hours: src => (S[src] ? S[src].n : 0),
    clearSky,
    describeScenario() {
      const s = state.scenario, a = [];
      if (s.preset !== 'data') a.push(s.preset === 'custom' ? t('custom') : t(PRESET_LABELS[s.preset]));
      if (s.dT) a.push((s.dT > 0 ? '+' : '−') + Math.abs(s.dT) + ' K');
      if (s.cloud != null && s.preset === 'custom') a.push(t('cloud {n} %', { n: Math.round(s.cloud * 100) }));
      if (s.rain != null && s.preset === 'custom') a.push(s.rain + ' mm/h');
      if (s.wind != null && s.preset === 'custom') a.push(s.wind + ' m/s');
      return a.join(', ');
    },
  };
  app.weather = api;
  // reset: the typical year, the data as it is (no what-if), the 3D look on
  const DEF_FX = { light: true, clouds: true, rain: true, wind: true };
  app.registerReset('simulation', () => {
    let c = false;
    if (state.source !== 'tmy' && S.tmy) { setSource('tmy'); c = true; }
    if (simulated()) { resetScenario(); c = true; }
    if (Object.keys(DEF_FX).some(k => state.fx[k] !== DEF_FX[k])) { setFx(DEF_FX); c = true; }
    return c ? 'weather' : false;
  }, 'weather', () => [state.source, state.scenario, state.fx]);
  app.on('statevars-ready', () => { api.stateVariablesRegistered = registerVariables(); });
  api.stateVariablesRegistered = registerVariables();
  return api;
}
export const PRESET_LABELS = { data: 'As in the data', clear: 'Clear sky', overcast: 'Overcast', rain: 'Rain', snow: 'Snow', fog: 'Fog', heatwave: 'Heat wave', coldsnap: 'Cold snap', storm: 'Thunderstorm' };
