// The SESSION GRAPH: what the page COMPUTES, as a queryable RDF graph in the vocabulary of the weather graph, so the four graphs join.
// The house, the services and the weather are files; the sun and the moon of the page's date, the thermal day, the energy day and year, the weather the
// models consumed, the live state of every thing, the measurements taken with instruments and the active scenario live only in memory. This module writes
// them down, as N-Triples text, builds a Graph from it in the browser (build_bytes, like state-graph.js) and keeps it until something it contains changes.
// Nothing is built at load: only listeners that set a flag. The graph is built when someone asks (app.session.graph(), the SPARQL tab's store select, the
// Graph tab's source), in chunks that yield to the page between parts.
//
// Vocabulary (prefixes: sx: https://w3id.org/rete/cad/fzk-haus/ses/ instances, ses: https://w3id.org/rete/cad/session# terms; the others as in the weather graph)
//   an observation   sosa:Observation with sosa:hasFeatureOfInterest (the thing's OWN IRI in the house / services graph: fzk:<guid> for a room, s:<id> for a device,
//                    the site bot:Site fzk:0KMpiAlnb52RgQuM1CwVfd), sosa:observedProperty (the weather graph's wx:prop-... where the same quantity exists, the services
//                    graph's s:var-... for a state variable, else sx:prop-<slug>), sosa:hasSimpleResult, qudt:unit, sosa:resultTime (UTC), sosa:usedProcedure
//                    (sx:procedure-<id>), prov:wasGeneratedBy (sx:run-<part>), ses:kind (sun | moon | thermal | energy | weather | state | measurement)
//                    and, for a value of the page's day, ses:hour (local decimal hour 0..23.99) and ses:isNow true on the instant of the page's clock.
//   procedures       sx:procedure-solar-position-noaa, lunar-meeus, thermal-model, energy-model, state-store, handheld-instrument, placed-instrument,
//                    weather-source-tmy | weather-source-y2025 | weather-source-simulated
//   a run            sx:run-<part> a prov:Activity: prov:startedAtTime, ses:date (local date of the page), ses:weatherSource, ses:weatherScenario, ses:energyParams (JSON),
//                    ses:pageVersion, prov:used the data of the page (the .rete files, the weather daily observation of the day), prov:wasAssociatedWith sx:page.
//   thermal          per room and hour (24): the room air temperature (s:var-room-air-temperature), sx:prop-heat-demand W, sx:prop-solar-gain W; per room the day:
//                    ses:aggregation min | max | mean on the temperature, sx:prop-hours-below-band and hours-above-band (band = the room's set point +-1.5 K, the
//                    "comfortable" level of the services graph); <room> ses:hourlyTemperature <observation> (24 per room, for SHACL)
//   energy           per hour (24): s:var-pv-power on the inverter and on each string (DC), s:var-house-load on the panel, s:var-battery-soc and s:var-battery-power on the
//                    battery, s:var-grid-power on the meter (+ import, - export); the day's totals (sx:prop-energy-*: kWh and EUR, ses:flow) and, when a year run exists,
//                    per month (w:calendarMonth, the same join key as the weather graph's monthly observations)
//   weather used     the 24 hourly values the models consumed (wx:prop-air-temperature, -relative-humidity, -global-horizontal-irradiance, -wind-speed) with
//                    prov:wasDerivedFrom the weather graph's daily observation of the same date (wx:obs-<source>-day-<stat>-<source date>) when the source is data,
//                    ses:simulated true when a what-if is on (the activity then names the what-if)
//   sun and moon     per hour and for the page's clock: elevation and azimuth (from true north) in degrees (sx:prop-sun-elevation, sun-azimuth, moon-altitude,
//                    moon-azimuth), ses:daylight, sunrise / solar noon / sunset / moonrise / moonset (ses:hour, resultTime), the moon's illuminated fraction and phase
//   state            the state graph of state-graph.js (sys:isLive, sys:state, sys:reason ... on every thing, bot:Space rooms) for the live house, one observation per
//                    stateful thing (s:var-state-<type>, result the state), the numeric state variables of rooms, devices and the site with their level (ses:level)
//   measurements     each reading taken with a handheld instrument and the history of each placed one: a sosa:Sensor (sx:sensor-...) sosa:isHostedBy the walker
//                    (sx:walker) or the surface it is stuck on, ses:atPoint (WKT point), ses:inRoom, sys:qualifier "simulated" | "estimated" when the instrument says so
//   scenario         the active scenario: ses:activeScenario on the scenario state (urn:rete:building:scenario:<id>), ses:changed / ses:affected on the things it touches
// Budget: ~15,000 to 25,000 triples for a typical session. The merged store of all four graphs is built on demand (queries.js), never on every change.
import { app } from './app.js';
import { t, lang, locale } from './i18n.js';
import { inputsPart, RUN_SCOPES, SCOPE_LABEL, getters as inputGetters, inventoryKeys } from './session-inputs.js';

const HOUSE = 'https://w3id.org/rete/cad/fzk-haus/', SX = HOUSE + 'ses/', WX = HOUSE + 'wx/', SES = 'https://w3id.org/rete/cad/session#', SYS = 'https://w3id.org/rete/cad/sys#';
const SOSA = 'http://www.w3.org/ns/sosa/', RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', RDFS = 'http://www.w3.org/2000/01/rdf-schema#', XSD = 'http://www.w3.org/2001/XMLSchema#';
const PROV = 'http://www.w3.org/ns/prov#', QUDT = 'http://qudt.org/schema/qudt/', UNIT = 'http://qudt.org/vocab/unit/', QK = 'http://qudt.org/vocab/quantitykind/', BOT = 'https://w3id.org/bot#';
const GEO3 = 'https://w3id.org/rete/geo3#', W = 'https://w3id.org/rete/cad/weather#', SCEN = 'urn:rete:building:scenario:';
export const SITE = HOUSE + '0KMpiAlnb52RgQuM1CwVfd';
export const NS = { sx: SX, ses: SES, wx: WX };
const BAND_K = 1.5;
const I = x => '<' + x + '>';
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '').replace(/\t/g, '\\t');
const lit = s => '"' + esc(s) + '"';
const ltag = (s, l) => lit(s) + '@' + l;
const num = (v, d = 3) => '"' + (+(+v).toFixed(d)) + '"^^<' + XSD + 'decimal>';
const int = v => '"' + Math.round(v) + '"^^<' + XSD + 'integer>';
const bool = v => '"' + (v ? 'true' : 'false') + '"^^<' + XSD + 'boolean>';
const isoOf = ms => '"' + new Date(ms).toISOString().replace('.000Z', 'Z') + '"^^<' + XSD + 'dateTime>';
const pad = n => String(n).padStart(2, '0');
const hhmm = h => pad(Math.floor(h)) + ':' + pad(Math.round((h % 1) * 60) % 60);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const HOURS = Array.from({ length: 24 }, (_, h) => h);

// ---------- what an observed property is (own ones are declared in the graph) ----------
const PROPS = {   // slug: [label, unit, quantity kind]
  'sun-elevation': ['Sun elevation above the horizon', 'DEG', 'Angle'], 'sun-azimuth': ['Sun azimuth, from true north', 'DEG', 'Angle'],
  'sunrise': ['Sunrise', 'HR', 'Time'], 'sunset': ['Sunset', 'HR', 'Time'], 'solar-noon': ['Solar noon', 'HR', 'Time'],
  'moon-altitude': ['Moon altitude above the horizon', 'DEG', 'Angle'], 'moon-azimuth': ['Moon azimuth, from true north', 'DEG', 'Angle'], 'moon-illumination': ['Moon illuminated fraction', 'PERCENT', 'DimensionlessRatio'],
  'moonrise': ['Moonrise', 'HR', 'Time'], 'moonset': ['Moonset', 'HR', 'Time'],
  'heat-demand': ['Heat supplied to the room (thermal model)', 'W', 'Power'], 'solar-gain': ['Solar gain through the windows (thermal model)', 'W', 'Power'],
  'hours-below-band': ['Hours below the comfortable band', 'HR', 'Time'], 'hours-above-band': ['Hours above the comfortable band', 'HR', 'Time'],
  'energy-production': ['Energy produced by the roof array', 'KiloW-HR', 'Energy'], 'energy-consumption': ['Energy used by the house', 'KiloW-HR', 'Energy'],
  'energy-self-consumed': ['Produced and used at once', 'KiloW-HR', 'Energy'], 'energy-to-battery': ['Energy stored in the battery', 'KiloW-HR', 'Energy'], 'energy-from-battery': ['Energy taken from the battery', 'KiloW-HR', 'Energy'],
  'energy-exported': ['Energy sent to the grid', 'KiloW-HR', 'Energy'], 'energy-imported': ['Energy bought from the grid', 'KiloW-HR', 'Energy'], 'energy-curtailed': ['Energy not used (curtailed)', 'KiloW-HR', 'Energy'],
  'energy-bill': ['Bill (import - export + standing charge)', 'EUR', 'Currency'], 'energy-import-cost': ['Cost of the energy bought', 'EUR', 'Currency'], 'energy-export-revenue': ['Revenue of the energy sent', 'EUR', 'Currency'],
};
const UNITIRI = { DEG: UNIT + 'DEG', HR: UNIT + 'HR', PERCENT: UNIT + 'PERCENT', W: UNIT + 'W', 'KiloW-HR': UNIT + 'KiloW-HR', EUR: 'http://qudt.org/vocab/currency/EUR', DEG_C: UNIT + 'DEG_C', UNITLESS: UNIT + 'UNITLESS',
  'W-PER-M2': UNIT + 'W-PER-M2', 'M-PER-SEC': UNIT + 'M-PER-SEC', PERCENT_RH: UNIT + 'PERCENT_RH', M: UNIT + 'M', LUX: UNIT + 'LUX', PPM: UNIT + 'PPM' };
const unitOfText = u => ({ '°C': 'DEG_C', '°F': 'DEG_C', '°': 'DEG', 'lx': 'LUX', 'm': 'M', 'ft': 'M', '%': 'PERCENT', 'm/s': 'M-PER-SEC', 'W/m²': 'W-PER-M2', 'ppm': 'PPM', 'V': 'UNITLESS', 'V DC': 'UNITLESS', 'µSv/h': 'UNITLESS' }[String(u || '').trim()] || null);
const PROCEDURES = {
  'solar-position-noaa': 'NOAA solar position: declination, equation of time and hour angle for the site and the local date and time',
  'lunar-meeus': 'The Moon\'s position and phase from the truncated series of Meeus, Astronomical Algorithms',
  'thermal-model': 'The thermal model of the page: one temperature node per room, clear-sky or weather-file sun, a thermostat on the underfloor heating (10 minute steps)',
  'energy-model': 'The energy model of the page: PV array per substring, hybrid inverter, battery dispatch, tariff (15 minute steps; typical climate or the weather source)',
  'state-store': 'The state of every thing of the page (states.js, systems.js) and the state variables (statevars.js) read at the moment of the build',
  'handheld-instrument': 'A reading taken with a handheld instrument of the hotbar: the instrument reads the page\'s own models (tool-samples.js)',
  'placed-instrument': 'A reading of an instrument stuck on a surface: the same models, sampled while the instrument was on',
  'weather-source-tmy': 'Weather of the typical meteorological year (PVGIS) read by weather.js for the page\'s date',
  'weather-source-y2025': 'Weather of the real year 2025 (reanalysis) read by weather.js for the page\'s date',
  'weather-source-simulated': 'Weather of the source with a what-if applied (temperature offset, cloud, rain, wind): not data',
};

// ---------- the state of the module ----------
let rec = null, graphP = null, building = false, quietUntil = 0, rev = 0, builtRev = -1, wasmMod = null, last = null, listeners = [], reasons = new Set(), softStale = false;
let data = { thermal: new Map(), energy: null, weather: null, inputs: [] };   // what the Graph tab draws sparklines from, kept in memory with the build
const info = { builds: 0 };
const emit = r => { for (const f of listeners) { try { f(r); } catch (e) { console.warn(e); } } try { app.emit('session', r); } catch { /* no bus */ } };
function touch(why, internal) {
  if (building || (internal && performance.now() < quietUntil)) return;
  rev++; reasons.add(why); if (rec) emit({ dirty: true, reason: why });
}
const yieldUi = () => new Promise(r => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => r(), { timeout: 60 }) : setTimeout(r, 0)));
async function wasm() { if (!wasmMod) { wasmMod = await import('../engine/rete_wasm.js'); await wasmMod.default(); } return wasmMod; }

// ---------- the writer ----------
class W3 {
  constructor() { this.out = []; this.counts = {}; this.props = new Map(); this.seen = new Set(); this.labels = new Map(); }
  T(s, p, o) { this.out.push(`${s} ${p} ${o} .`); }
  get n() { return this.out.length; }
  // one observation; o = { key, kind, foi, prop (IRI), own (slug of an own property), res (term), unit (key of UNITIRI or an IRI), time (ms), proc (slug), run, hour, now, extra: [[p, o]] }
  obs(o) {
    const id = I(SX + 'obs-' + o.key); if (this.seen.has(o.key)) return id; this.seen.add(o.key);
    const prop = o.own ? I(SX + 'prop-' + o.own) : I(o.prop); if (o.own) this.props.set(o.own, true);
    this.T(id, I(RDF + 'type'), I(SOSA + 'Observation')); this.T(id, I(SES + 'kind'), lit(o.kind));
    this.T(id, I(SOSA + 'hasFeatureOfInterest'), I(o.foi)); this.T(id, I(SOSA + 'observedProperty'), prop); this.T(id, I(SOSA + 'hasSimpleResult'), o.res);
    this.T(id, I(QUDT + 'unit'), I(UNITIRI[o.unit] || o.unit)); if (o.time != null) this.T(id, I(SOSA + 'resultTime'), isoOf(o.time));
    this.T(id, I(SOSA + 'usedProcedure'), I(SX + 'procedure-' + o.proc)); this.T(id, I(PROV + 'wasGeneratedBy'), I(SX + 'run-' + o.run));
    if (o.hour != null) this.T(id, I(SES + 'hour'), num(o.hour, 3)); if (o.now) this.T(id, I(SES + 'isNow'), bool(true));
    for (const [p, v] of o.extra || []) this.T(id, I(p), v);
    this.counts[o.kind] = (this.counts[o.kind] || 0) + 1; this.procs && this.procs.add(o.proc);
    (this.outs || (this.outs = new Map())).set(o.proc, (this.outs.get(o.proc) || new Set()).add(prop.slice(1, -1)));
    this.labels.set(SX + 'obs-' + o.key, o.lab || nameOfObs(o));
    return id;
  }
}
// the name an observation has in the Graph tab (not stored in the graph): "15:00 · air temperature 23.9 °C"
const UT = { DEG_C: '°C', DEG: '°', W: 'W', PERCENT: '%', 'KiloW-HR': 'kWh', EUR: '€', 'W-PER-M2': 'W/m²', 'M-PER-SEC': 'm/s', HR: 'h', PERCENT_RH: '% rh' };
function nameOfObs(o) {
  const spec = o.own && PROPS[o.own], prop = spec ? t(spec[0]) : String(o.own || o.prop).replace(/^.*[/#](prop|var)-/, '').replace(/^tool-/, '').replace(/-/g, ' ');
  const m = /^"([\s\S]*?)"/.exec(o.res || ''), v = m ? m[1] : '', ev = o.unit === 'HR' ? '' : (UT[o.unit] ? ' ' + UT[o.unit] : '');
  return (o.hour != null && o.unit !== 'HR' && !o.now ? hhmm(o.hour) + ' · ' : o.now ? t('now') + ' · ' : '') + prop + ' ' + v + ev;
}
const roomIri = guid => HOUSE + guid;
const baseOf = () => (app.systems && app.systems.base) || HOUSE + 'sys/';
// the roof window is an opening of the services JSON with its own subject in the graph: 2026-12-03 names it (`roofWindow.graphSubject.iri`, typed bot:Element / cad:IfcWindow / sys:OpenableOpening); the services base + id is only an alias of it
const graphSubject = id => { const rw = app.systems && app.systems.roofWindow, g = rw && rw.id === id && rw.graphSubject; return g && g.iri ? g.iri : null; };
const thingIri = id => graphSubject(id) || (app.nodeByGuid && app.nodeByGuid.has(id) ? HOUSE + id : baseOf() + id);
const roomName = (guid, fb) => { const r = app.systems && app.systems.rooms && app.systems.rooms.find(x => x.guid === guid); return r ? (lang === 'en' ? (r.label_en || r.labels && r.labels.en || r.label) : (r.labels && r.labels[lang]) || r.label) : fb; };

// ---------- the parts ----------
function sunMoon(b, c) {
  const { date, run } = c, site = SITE;
  const at = h => app.sun.utcMs(date, h);
  const sunObs = (key, h, now) => {
    const p = app.sun.position({ date, time: h }), base = { kind: 'sun', foi: site, unit: 'DEG', time: at(h), proc: 'solar-position-noaa', run, hour: h, now };
    b.obs({ ...base, key: 'sun-elevation-' + key, own: 'sun-elevation', res: num(p.elevation, 2), extra: [[SES + 'daylight', bool(p.isDay)]] });
    b.obs({ ...base, key: 'sun-azimuth-' + key, own: 'sun-azimuth', res: num(p.azimuth, 2) });
  };
  const moonObs = (key, h, now) => {
    const p = app.moon.position({ date, time: h }), base = { kind: 'moon', foi: site, unit: 'DEG', time: at(h), proc: 'lunar-meeus', run, hour: h, now };
    b.obs({ ...base, key: 'moon-altitude-' + key, own: 'moon-altitude', res: num(p.altitude, 2), extra: [[SES + 'above', bool(p.altitude > -0.833)]] });
    b.obs({ ...base, key: 'moon-azimuth-' + key, own: 'moon-azimuth', res: num(p.azimuth, 2) });
  };
  for (const h of HOURS) { sunObs('h' + pad(h), h, false); moonObs('h' + pad(h), h, false); }
  const g = app.sun.get(); sunObs('now', g.time, true); moonObs('now', g.time, true);
  const st = app.sun.sunTimes(date);
  for (const [k, h] of [['sunrise', st.sunrise], ['solar-noon', st.solarNoon], ['sunset', st.sunset]]) if (h != null) b.obs({ key: 'sun-' + k, kind: 'sun', foi: site, own: k, res: num(h, 3), unit: 'HR', time: at(h), proc: 'solar-position-noaa', run, hour: h, extra: [[SES + 'clock', lit(hhmm(h))]] });
  if (st.polar) b.T(I(SX + 'run-' + run), I(SES + 'polar'), lit(st.polar));
  const mt = app.moon.times(date), mg = app.moon.get(), mp = app.moon.position({ date, time: 12 });
  for (const [k, h] of [['moonrise', mt.rise], ['moonset', mt.set]]) if (h != null) b.obs({ key: 'moon-' + k, kind: 'moon', foi: site, own: k, res: num(h, 3), unit: 'HR', time: at(h), proc: 'lunar-meeus', run, hour: h, extra: [[SES + 'clock', lit(hhmm(h))]] });
  b.obs({ key: 'moon-illumination', kind: 'moon', foi: site, own: 'moon-illumination', res: num(mp.phase * 100, 1), unit: 'PERCENT', time: at(12), proc: 'lunar-meeus', run, hour: 12,
    extra: [[SES + 'phase', lit(mg.phaseName)], [SES + 'phaseLabel', lit(mg.phaseLabel)], [SES + 'waxing', bool(mp.waxing)]] });
}
async function thermalPart(b, c) {
  const th = app.thermal || (app.loadThermal ? await app.loadThermal() : null); if (!th) { c.skipped.push('thermal'); return; }
  let L0 = th.last(); if (!L0 || L0.date !== c.date) { quietUntil = performance.now() + 800; L0 = th.run(); }
  const { run, date } = c, mom = HOURS.map(h => app.sun.utcMs(date, h)), z0 = new Map();
  for (const z of th.zones) {
    const foi = roomIri(z.guid), T = L0.temps[z.i], sp = z.set ?? 20, H = L0.heat[z.i], S = L0.solar[z.i], series = { temp: [], heat: [], solar: [] };
    for (const h of HOURS) {
      let hs = 0, ss = 0; for (let k = 0; k < 6; k++) { hs += H[6 * h + k] || 0; ss += S[6 * h + k] || 0; }
      const base = { kind: 'thermal', foi, proc: 'thermal-model', run, hour: h, time: mom[h] }, tv = T[6 * h];
      const o = b.obs({ ...base, key: `thermal-${z.guid}-temp-h${pad(h)}`, prop: baseOf() + 'var-room-air-temperature', res: num(tv, 2), unit: 'DEG_C', extra: [[SYS + 'setpointC', num(sp, 1)]] });
      b.T(I(foi), I(SES + 'hourlyTemperature'), o);
      b.obs({ ...base, key: `thermal-${z.guid}-heat-h${pad(h)}`, own: 'heat-demand', res: num(hs / 6, 1), unit: 'W' });
      b.obs({ ...base, key: `thermal-${z.guid}-solar-h${pad(h)}`, own: 'solar-gain', res: num(ss / 6, 1), unit: 'W' });
      series.temp.push(tv); series.heat.push(hs / 6); series.solar.push(ss / 6);
    }
    let mn = 1e9, mx = -1e9, sm = 0, below = 0, above = 0; const N = T.length - 1;
    for (let s = 0; s < N; s++) { const v = T[s]; mn = Math.min(mn, v); mx = Math.max(mx, v); sm += v; if (v < sp - BAND_K) below++; else if (v > sp + BAND_K) above++; }
    const sb = { kind: 'thermal', foi, proc: 'thermal-model', run, time: app.sun.utcMs(date, 12) }, tp = baseOf() + 'var-room-air-temperature';
    for (const [k, v] of [['min', mn], ['max', mx], ['mean', sm / N]]) b.obs({ ...sb, key: `thermal-${z.guid}-temp-${k}`, prop: tp, res: num(v, 2), unit: 'DEG_C', extra: [[SES + 'aggregation', lit(k)], [SYS + 'setpointC', num(sp, 1)]] });
    b.obs({ ...sb, key: `thermal-${z.guid}-below`, own: 'hours-below-band', res: num(below / 6, 2), unit: 'HR', extra: [[SES + 'aggregation', lit('sum')]] });
    b.obs({ ...sb, key: `thermal-${z.guid}-above`, own: 'hours-above-band', res: num(above / 6, 2), unit: 'HR', extra: [[SES + 'aggregation', lit('sum')]] });
    z0.set(foi, { label: z.label, guid: z.guid, setpoint: sp, ...series });
  }
  data.thermal = z0; c.thermalDate = L0.date;
}
async function energyPart(b, c) {
  if (!(app.systems && app.systems.energy)) { c.skipped.push('energy'); return; }
  const en = app.energy && !app.energy.stub ? app.energy : (app.loadEnergy ? await app.loadEnergy() : null); if (!en) { c.skipped.push('energy'); return; }
  const { run, date } = c, day = en.runDay(date, { _store: false }), S = day.series, E = en.data, base = baseOf();
  const inv = E.inverter.id, bat = E.battery.id, met = E.meter.id, panel = (app.svc && app.svc.nodes.find(x => x.d.type === 'panel') || { id: 'panel-main' }).id;
  const avg = (a, h) => { let s = 0; for (let k = 0; k < 4; k++) s += a[4 * h + k]; return s / 4; }, ends = (a, h) => a[4 * h + 3];
  const D = day.array, nS = D && D.nS, strP = D && D.strP, sets = D && D.set, ser = { pv: [], load: [], soc: [], grid: [], batt: [] };
  for (const h of HOURS) {
    const bs = { kind: 'energy', proc: 'energy-model', run, hour: h, time: app.sun.utcMs(date, h + 0.5) }, pv = avg(S.pvW, h), ld = avg(S.loadW, h), soc = ends(S.socPct, h), grid = avg(S.importW, h) - avg(S.exportW, h), bp = avg(S.chargeW, h) - avg(S.dischargeW, h);
    b.obs({ ...bs, key: `energy-pv-h${pad(h)}`, foi: thingIri(inv), prop: base + 'var-pv-power', res: num(pv, 1), unit: 'W' });
    b.obs({ ...bs, key: `energy-load-h${pad(h)}`, foi: thingIri(panel), prop: base + 'var-house-load', res: num(ld, 1), unit: 'W' });
    b.obs({ ...bs, key: `energy-soc-h${pad(h)}`, foi: thingIri(bat), prop: base + 'var-battery-soc', res: num(soc, 1), unit: 'PERCENT' });
    b.obs({ ...bs, key: `energy-batt-h${pad(h)}`, foi: thingIri(bat), prop: base + 'var-battery-power', res: num(bp, 1), unit: 'W', extra: [[SES + 'sign', lit('+ charging, - discharging')]] });
    b.obs({ ...bs, key: `energy-grid-h${pad(h)}`, foi: thingIri(met), prop: base + 'var-grid-power', res: num(grid, 1), unit: 'W', extra: [[SES + 'sign', lit('+ import, - export')]] });
    if (strP) sets.forEach((st, ki) => { let sp = 0; for (let k = 0; k < 4; k++) sp += strP[(4 * h + k) * nS + ki]; b.obs({ ...bs, key: `energy-${st.id}-h${pad(h)}`, foi: thingIri(st.id), prop: base + 'var-pv-power', res: num(sp / 4, 1), unit: 'W', extra: [[SES + 'dc', bool(true)]] }); });
    ser.pv.push(pv); ser.load.push(ld); ser.soc.push(soc); ser.grid.push(grid); ser.batt.push(bp);
  }
  // the battery at sunset (interpolated between the 15 minute steps the model keeps): one value, the question people ask
  const st = app.sun.sunTimes(date);
  if (st.sunset != null) { const x = Math.min(95, Math.max(0, st.sunset / 0.25 - 0.5)), i = Math.floor(x), f = x - i, v = S.socPct[i] * (1 - f) + S.socPct[Math.min(95, i + 1)] * f;
    b.obs({ key: 'energy-soc-sunset', kind: 'energy', foi: thingIri(bat), prop: base + 'var-battery-soc', res: num(v, 1), unit: 'PERCENT', time: app.sun.utcMs(date, st.sunset), proc: 'energy-model', run, hour: st.sunset, extra: [[SES + 'event', lit('sunset')]] }); }
  const T = day.totals, tb = { kind: 'energy', proc: 'energy-model', run, time: app.sun.utcMs(date, 12), extra: [[SES + 'aggregation', lit('sum')]] };
  const tot = (k, own, foi, v, unit, flow) => b.obs({ ...tb, key: 'energy-total-' + k, foi: thingIri(foi), own, res: num(v, 3), unit, extra: [[SES + 'aggregation', lit('sum')], [SES + 'flow', lit(flow)]] });
  tot('production', 'energy-production', inv, T.productionKwh, 'KiloW-HR', 'produced'); tot('consumption', 'energy-consumption', panel, T.consumptionKwh, 'KiloW-HR', 'used');
  tot('self', 'energy-self-consumed', inv, T.selfConsumedKwh, 'KiloW-HR', 'produced to load'); tot('tobattery', 'energy-to-battery', bat, T.toBatteryKwh, 'KiloW-HR', 'produced to battery');
  tot('frombattery', 'energy-from-battery', bat, T.fromBatteryKwh, 'KiloW-HR', 'battery to load'); tot('exported', 'energy-exported', met, T.exportedKwh, 'KiloW-HR', 'to the grid');
  tot('imported', 'energy-imported', met, T.importedKwh, 'KiloW-HR', 'from the grid'); tot('curtailed', 'energy-curtailed', inv, T.curtailedKwh, 'KiloW-HR', 'curtailed');
  tot('bill', 'energy-bill', met, T.bill.total, 'EUR', 'bill'); tot('importcost', 'energy-import-cost', met, T.bill.importCost, 'EUR', 'import cost'); tot('exportrevenue', 'energy-export-revenue', met, T.bill.exportRevenue, 'EUR', 'export revenue');
  const yr = en.get().year;
  if (yr && yr.months) for (const m of yr.months) {
    const yb = { kind: 'energy', proc: 'energy-model', run, extra: [[W + 'calendarMonth', int(m.month)], [SES + 'aggregation', lit('sum')]] };
    const y = (k, own, foi, v, unit) => b.obs({ ...yb, key: `energy-month${pad(m.month)}-${k}`, foi: thingIri(foi), own, res: num(v, 2), unit });
    y('production', 'energy-production', inv, m.productionKwh, 'KiloW-HR'); y('consumption', 'energy-consumption', panel, m.consumptionKwh, 'KiloW-HR'); y('imported', 'energy-imported', met, m.importedKwh, 'KiloW-HR');
    y('exported', 'energy-exported', met, m.exportedKwh, 'KiloW-HR'); y('bill', 'energy-bill', met, m.billEur, 'EUR');
  }
  data.energy = { ...ser, totals: T, date, year: !!(yr && yr.months), params: day.params }; c.energyParams = { tariff: day.tariff, wiring: day.wiring, batteryScale: day.params && day.params.batteryScale, persons: day.params && day.params.persons, weather: day.weather };
}
function weatherPart(b, c) {
  const w = app.weather; if (!w || !w.active || !w.active()) { c.skipped.push('weather'); return; }
  const { run, date } = c, src = w.source(), sim = w.simulated(), daily = w.daily(date, src), procId = sim ? 'weather-source-simulated' : 'weather-source-' + src;
  if (!PROCEDURES[procId]) PROCEDURES[procId] = 'Weather source "' + src + '" read by weather.js';
  const specs = [['T', 'air-temperature', 'DEG_C', 'tmean', 1], ['RH', 'relative-humidity', 'PERCENT_RH', 'rh', 0], ['GHI', 'global-horizontal-irradiance', 'W-PER-M2', 'ghi', 0], ['wind', 'wind-speed', 'M-PER-SEC', 'wind', 1]];
  const series = {};
  for (const h of HOURS) {
    const v = w.at(date, h); if (!v) continue;
    for (const [k, slugp, unit, stat, d] of specs) {
      if (v[k] == null) continue; const ex = [];
      if (sim) ex.push([SES + 'simulated', bool(true)]);
      if (daily && !sim) ex.push([PROV + 'wasDerivedFrom', I(`${WX}obs-${src}-day-${stat}-${daily.date}`)]);
      b.obs({ key: `weather-${slugp}-h${pad(h)}`, kind: 'weather', foi: SITE, prop: WX + 'prop-' + slugp, res: num(v[k], d + 1), unit, time: app.sun.utcMs(date, h), proc: procId, run, hour: h, extra: ex });
      (series[k] || (series[k] = [])).push(v[k]);
    }
  }
  data.weather = { date, source: src, simulated: sim, series };
  c.weather = { source: src, simulated: sim, scenario: w.scenario(), describe: w.describeScenario ? w.describeScenario() : '', dailyDate: daily && daily.date };
  if (daily && !sim) for (const stat of ['tmean', 'rh', 'ghi', 'wind']) b.T(I(SX + 'run-' + run), I(PROV + 'used'), I(`${WX}obs-${src}-day-${stat}-${daily.date}`));
}
async function statePart(b, c) {
  const SG = await import('./state-graph.js'), S = await import('./scenarios.js'), { run, date } = c;
  const model = S.core.stateModel(new Map(), { running: true, thermal: false }), nt = SG.toNTriples(model, { id: 'live', label: t('The live state of the page'), running: true });
  // the rooms are the house graph's own IRIs: their labels are the house graph's ("Hall"@en), not the data's German name tagged @en (that would be a second label in the merged store)
  // a structural part is s:<guid> in the state graph but its own IRI (fzk:<guid>) in the house graph: the session graph says it with the house graph's IRI
  const roomIris = new Set(model.rooms.map(r => r.iri)), lbl = I(RDFS + 'label'), remap = new Map(model.things.filter(x => thingIri(x.id) !== x.iri).map(x => [x.iri, thingIri(x.id)]));
  for (let l of nt.text.split('\n')) {
    if (!l) continue; const m = /^<([^>]+)> <[^>]*rdf-schema#label> /.exec(l); if (m && roomIris.has(m[1])) continue;
    if (remap.size) l = l.replace(/<(https:[^>]+)>/g, (w, u) => (remap.has(u) ? '<' + remap.get(u) + '>' : w));
    b.out.push(l);
  }
  for (const r of (app.systems && app.systems.rooms) || []) { const o = r.labels || {}; for (const lg of ['en', 'es', 'de']) if (o[lg]) b.T(I(roomIri(r.guid)), lbl, ltag(o[lg], lg)); }
  const now = Date.now(); let n = 0; const Q = lang !== 'en' ? await import('./queries.js') : null;
  for (const x of model.things) {
    if (Q) { const nm = Q.thingName(x.id, x.label); if (nm && nm !== x.label) b.T(I(thingIri(x.id)), I(RDFS + 'label'), ltag(nm, lang)); }
    if (x.state == null) continue; n++;
    b.obs({ key: 'state-' + x.id, lab: (Q ? Q.thingName(x.id, x.label) : x.label) + ' = ' + x.state, kind: 'state', foi: thingIri(x.id), prop: baseOf() + 'var-state-' + x.nodeType, res: lit(x.state), unit: 'UNITLESS', time: now, proc: 'state-store', run, extra: [[SES + 'default', lit(x.def)], [SYS + 'isLive', bool(x.live)]] });
  }
  // set from outside: a person, a scenario, an agent; a state a model's own rule set (app.isModelState: the pool on auto, the station's reading flags) is not an input
  c.stateful = n; c.changedStates = model.things.filter(x => x.state != null && x.def != null && x.state !== x.def && !(app.isModelState && app.isModelState(x.id))).map(x => ({ id: x.id, state: x.state, def: x.def, label: x.label }));
  const SV = app.statevars, un = new Map();
  if (SV) {
    const defs = SV.variables().filter(v => v.kind !== 'enumerated' && v.unit); let k = 0;
    const things = SV.things().filter(x => x.kind !== 'surface' && x.kind !== 'structure');
    for (const th of things) {
      let ids; try { ids = SV.appliesTo(th.id); } catch { continue; }
      for (const d of defs) {
        if (!ids.includes(d.id) || d.live) continue; let v; try { v = SV.getValue(d.id, th.id); } catch { continue; } if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const ex = []; try { const lv = SV.levelOf(d.id, th.id, v); if (lv) ex.push([SES + 'level', I(baseOf() + 'lvl-' + lv.id)], [SES + 'levelLabel', lit(lv.label)]); } catch { /* no levels */ }
        const iri = th.kind === 'room' ? roomIri(th.id) : thingIri(th.id), uk = d.unit in UNITIRI ? d.unit : (d.unitIri || UNIT + d.unit);
        b.obs({ key: `var-${d.id}-${th.id}`, kind: 'state', foi: iri, prop: baseOf() + 'var-' + d.id, res: num(v, 3), unit: uk, time: now, proc: 'state-store', run, extra: ex }); k++;
      }
    }
    c.variables = k;
  }
  const a = S.active && S.active();
  if (a) {
    const sc = I(SCEN + String(a.id).replace(/[^\w-]/g, '-')), r = a.result || {};
    b.T(I(SX + 'run-' + run), I(SES + 'activeScenario'), sc);
    for (const id of (r.off || []).slice(0, 400)) b.T(sc, I(SES + 'changed'), I(id.includes('-') || !(app.nodeByGuid && app.nodeByGuid.has(id)) ? baseOf() + id : HOUSE + id));
    for (const id of (r.affected || []).slice(0, 400)) b.T(sc, I(SES + 'affected'), I(baseOf() + id));
    c.scenario = a.id;
  }
}
function measurementPart(b, c) {
  const T = app.tools; if (!T || !T.measurements) return; const run = c.run, rooms = (app.systems && app.systems.rooms) || [];
  const roomOf = label => { const r = rooms.find(x => x.label === label || (x.labels && Object.values(x.labels).includes(label))); return r ? roomIri(r.guid) : null; };
  const sensors = new Set(); let n = 0;
  const sensor = (id, label, host) => { if (sensors.has(id)) return; sensors.add(id); b.T(I(id), I(RDF + 'type'), I(SOSA + 'Sensor')); b.T(I(id), I(RDFS + 'label'), lit(label)); b.T(I(id), I(SOSA + 'isHostedBy'), I(host)); };
  b.T(I(SX + 'walker'), I(RDF + 'type'), I(SOSA + 'Platform')); b.T(I(SX + 'walker'), I(RDFS + 'label'), lit('The walker (first person)'));
  const wkt = p => lit('POINT Z(' + p.map(v => +(+v).toFixed(3)).join(' ') + ')') + '^^<' + GEO3 + 'wktLiteral3D>';
  const unitFor = u => { const k = unitOfText(u); return k ? UNITIRI[k] : SX + 'unit-' + (slug(u || 'unitless') || 'unitless'); };
  for (const m of T.measurements()) {
    const sid = SX + 'sensor-' + m.tool; sensor(sid, m.toolName || m.tool, SX + 'walker');
    const val = Number.isFinite(+m.value) && m.value !== '' && m.value != null ? num(m.value, 3) : lit(m.text || ''), foi = m.thing ? thingIri(m.thing) : (roomOf(m.room) || SITE);
    const ex = [[SOSA + 'madeBySensor', I(sid)], [SES + 'unitLabel', lit(m.unit || '')], [RDFS + 'comment', lit(m.text || '')]];
    if (m.point) ex.push([SES + 'atPoint', wkt(m.point)]); const ri = roomOf(m.room); if (ri) ex.push([SES + 'inRoom', I(ri)]); if (m.where) ex.push([RDFS + 'label', lit(m.where)]);
    if (m.tag) ex.push([SYS + 'qualifier', lit(m.tag)]); if (m.note) ex.push([SES + 'note', lit(m.note)]);
    b.obs({ key: `measure-${m.n}`, lab: (m.toolName || m.tool) + ' ' + (m.text || ''), kind: 'measurement', foi, own: 'tool-' + m.tool, res: val, unit: unitFor(m.unit), time: m.t, proc: 'handheld-instrument', run, extra: ex }); n++;
  }
  let placed = []; try { placed = T.placed ? T.placed() : []; } catch { placed = []; }
  for (const p of placed) {
    const sid = SX + 'sensor-' + p.id, host = p.element ? thingIri(p.element) : (p.roomId ? roomIri(p.roomId) : SITE); sensor(sid, p.name || p.id, host);
    let hist = []; try { hist = T.placedHistory(p.id) || []; } catch { hist = []; } if (hist.length > 60) hist = hist.slice(-60);
    hist.forEach(([tm, v, co2], i) => {
      if (!Number.isFinite(v)) return; const ex = [[SOSA + 'madeBySensor', I(sid)], [SES + 'unitLabel', lit(p.reading.unit || '')]];
      if (p.point) ex.push([SES + 'atPoint', wkt(p.point)]); if (p.roomId) ex.push([SES + 'inRoom', I(roomIri(p.roomId))]); if (p.reading.tag) ex.push([SYS + 'qualifier', lit(p.reading.tag)]);
      b.obs({ key: `placed-${p.id}-${i}`, kind: 'measurement', foi: host, own: 'tool-' + p.tool, res: num(v, 3), unit: unitFor(p.reading.unit), time: tm, proc: 'placed-instrument', run, extra: ex }); n++;
    });
  }
  c.measurements = n;
}
// the activities, the procedures, the own properties and the data the session refers to
function meta(b, c) {
  const now = Date.now(), g = app.sun.get(), pv = app.version, page = I(SX + 'page');
  b.T(page, I(RDF + 'type'), I(PROV + 'SoftwareAgent')); b.T(page, I(RDFS + 'label'), lit('The FZK-Haus page')); b.T(page, I(SES + 'pageVersion'), lit(String(pv ?? 'dev')));
  for (const part of ['sun-moon', 'thermal', 'energy', 'weather', 'state', 'measurements']) {
    const r = I(SX + 'run-' + part); b.T(r, I(RDF + 'type'), I(PROV + 'Activity')); b.T(r, I(RDFS + 'label'), lit('Session run: ' + part)); b.T(r, I(PROV + 'startedAtTime'), isoOf(now)); b.T(r, I(PROV + 'wasAssociatedWith'), page);
    b.T(r, I(SES + 'date'), '"' + g.date + '"^^<' + XSD + 'date>'); b.T(r, I(SES + 'clockHour'), num(g.time, 3));
    b.T(r, I(SES + 'pageVersion'), lit(String(pv ?? 'dev')));
    if (c.weather) { b.T(r, I(SES + 'weatherSource'), lit(c.weather.source)); b.T(r, I(SES + 'weatherScenario'), lit(c.weather.simulated ? (c.weather.describe || c.weather.scenario.preset) : 'as in the data')); }
    if (part === 'energy' && c.energyParams) b.T(r, I(SES + 'energyParams'), lit(JSON.stringify(c.energyParams)));
    if (part === 'state' && c.scenario) b.T(r, I(SES + 'activeScenarioId'), lit(c.scenario));
    for (const f of [app.graphSource, app.SYSTEMS_RETE, app.WEATHER_RETE]) if (f) b.T(r, I(PROV + 'used'), I(String(new URL(f, location.href))));
  }
  for (const f of [app.graphSource, app.SYSTEMS_RETE, app.WEATHER_RETE]) if (f) { const u = String(new URL(f, location.href)); b.T(I(u), I(RDF + 'type'), I(PROV + 'Entity')); b.T(I(u), I(RDFS + 'label'), lit(u.split('/').pop())); }
  for (const [id, text] of Object.entries(PROCEDURES)) { const p = I(SX + 'procedure-' + id); b.T(p, I(RDF + 'type'), I(SOSA + 'Procedure')); b.T(p, I(RDFS + 'label'), lit(text)); }
  for (const slugp of b.props.keys()) {
    const spec = PROPS[slugp], p = I(SX + 'prop-' + slugp); b.T(p, I(RDF + 'type'), I(SOSA + 'ObservableProperty'));
    if (spec) { b.T(p, I(RDFS + 'label'), ltag(spec[0], 'en')); if (lang !== 'en' && t(spec[0]) !== spec[0]) b.T(p, I(RDFS + 'label'), ltag(t(spec[0]), lang)); b.T(p, I(QUDT + 'unit'), I(UNITIRI[spec[1]])); b.T(p, I(QUDT + 'hasQuantityKind'), I(QK + spec[2])); }
    else if (slugp.startsWith('tool-')) { b.T(p, I(RDFS + 'label'), lit('Reading of the instrument "' + slugp.slice(5) + '"')); }
  }
  b.T(I(SITE), I(RDFS + 'comment'), lit('The site of the house: the feature of interest of the sun, the moon and the weather of the session graph.'));
}

// ---------- build ----------
export async function rebuild() {
  if (graphP) return graphP;
  graphP = (async () => {
    building = true; const t0 = performance.now(), b = new W3(), c = { run: '', date: app.sun.get().date, skipped: [], errors: [] }, parts = {}, ms = {};
    b.procs = new Set(); data = { thermal: new Map(), energy: null, weather: null, inputs: [] };
    try {
      const step = async (name, fn, run) => { await yieldUi(); const n0 = b.n, a = performance.now(); c.run = run || name; try { await fn(); } catch (e) { c.errors.push(name + ': ' + String(e && e.message || e)); console.warn('[session]', name, e); } parts[name] = b.n - n0; ms[name] = Math.round(performance.now() - a); };
      await step('weather', () => weatherPart(b, c), 'weather');
      await step('sun-moon', () => sunMoon(b, c), 'sun-moon');
      await step('thermal', () => thermalPart(b, c), 'thermal');
      await step('energy', () => energyPart(b, c), 'energy');
      await step('state', () => statePart(b, c), 'state');
      await step('measurements', () => measurementPart(b, c), 'measurements');
      await step('inputs', () => { data.inputs = inputsPart(b, c, { I, lit, ltag, num, bool, SX, SES, SYS, PROV, RDF, RDFS, XSD, QUDT, UNIT, SOSA, SITE, thingIri, baseOf }); }, 'inputs');
      await step('meta', () => meta(b, c), 'meta');
      await yieldUi();
      const text = b.out.join('\n') + '\n', m = await wasm(), tb = performance.now();
      if (typeof m.build_bytes !== 'function') throw new Error(t('This engine build cannot build a graph in the browser.'));
      const bytes = m.build_bytes(new TextEncoder().encode(text), 'nt', '', ''), g = new m.Graph(bytes), buildMs = Math.round(performance.now() - tb);
      let triples = b.n; try { triples = JSON.parse(g.info()).quads; } catch { /* older engine */ }
      if (rec) { try { rec.graph.free(); } catch { /* gone */ } }
      info.builds++;
      rec = { graph: g, bytes, text, labels: b.labels, triples, written: b.n, parts, partMs: ms, counts: { ...b.counts }, observations: Object.values(b.counts).reduce((a, x) => a + x, 0), at: Date.now(), date: c.date, ms: Math.round(performance.now() - t0), buildMs, skipped: c.skipped, errors: c.errors,
        stateful: c.stateful || 0, variables: c.variables || 0, weather: c.weather || null, scenario: c.scenario || null, measurements: c.measurements || 0, versions: [...new Set([app.graphSource, app.SYSTEMS_RETE, app.WEATHER_RETE].filter(Boolean).map(u => String(u).split('/').pop()))], rev: 0 };
      builtRev = rev; reasons = new Set(); softStale = false; last = rec;
      try { app.log && app.log('info', 'data', `${t('Session graph built')} · ${t('{n} triples', { n: triples })} · ${rec.ms} ms`); } catch { /* no log */ }
      emit({ built: true, triples, ms: rec.ms });
      return g;
    } finally { building = false; quietUntil = performance.now() + 700; graphP = null; }
  })();
  return graphP;
}
export const dirty = () => !rec || builtRev !== rev;
export async function graph() { if (!rec || dirty()) await rebuild(); else if (graphP) await graphP; return rec.graph; }
export const nt = () => (rec ? rec.text : '');
// the inputs the last build wrote (changed first), and "what did this number depend on": the inputs of the run that generated an observation or the run itself
export const inputs = () => (data.inputs || []).slice().sort((a, b) => (b.changed - a.changed) || (b.override - a.override) || a.scope.localeCompare(b.scope));
export async function explain(iri) {
  const Q = 'PREFIX prov: <http://www.w3.org/ns/prov#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX ses: <' + SES + '> SELECT DISTINCT ?run ?input ?label ?value ?scope WHERE { { <' + iri + '> prov:wasGeneratedBy ?run } UNION { BIND(<' + iri + '> AS ?run) } ?run prov:used ?input . ?input ses:scope ?scope ; ses:value ?value ; rdfs:label ?label . FILTER(LANG(?label) = "en") } ORDER BY ?scope ?label';
  const j = await query(Q); return { iri, inputs: j.rows.map(r => ({ run: r.run, input: r.input, label: String(r.label).replace(/^"|"(@\w+)?$/g, ''), value: r.value, scope: r.scope })) };
}
export const inputKeys = () => inventoryKeys();
export const labelOf = iri => (rec && rec.labels ? rec.labels.get(iri) : undefined);
export const stats = () => rec ? { built: true, dirty: dirty(), why: [...reasons], triples: rec.triples, observations: rec.observations, bytes: rec.bytes.length, ms: rec.ms, buildMs: rec.buildMs, at: rec.at, date: rec.date, parts: { ...rec.parts }, partMs: { ...rec.partMs }, counts: { ...rec.counts },
  skipped: rec.skipped.slice(), errors: rec.errors.slice(), stateful: rec.stateful, variables: rec.variables, measurements: rec.measurements, versions: rec.versions.slice(), builds: info.builds, scenario: rec.scenario } : { built: false, dirty: true, builds: info.builds, why: [...reasons] };
export async function query(sparql) { const g = await graph(); const t0 = performance.now(), j = JSON.parse(g.query(sparql, 'json')); j.ms = Math.round(performance.now() - t0); return j; }
export const SHAPES = {
  inputs: `@prefix sh: <http://www.w3.org/ns/shacl#> .\n@prefix prov: <http://www.w3.org/ns/prov#> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n@prefix ses: <${SES}> .\n@prefix ex: <urn:example:> .\nex:RunUsesInput a sh:NodeShape ; sh:targetClass prov:Activity ;\n  sh:property [ sh:path prov:used ; sh:minCount 1 ; sh:message "A run needs at least one input"@en ] .\nex:InputHasValue a sh:NodeShape ; sh:targetClass ses:Input ;\n  sh:property [ sh:path ses:value ; sh:minCount 1 ; sh:message "An input needs a value"@en ] ;\n  sh:property [ sh:path rdfs:label ; sh:minCount 1 ; sh:message "An input needs a label"@en ] .\n`,
  hourly: `@prefix sh: <http://www.w3.org/ns/shacl#> .\n@prefix bot: <https://w3id.org/bot#> .\n@prefix ses: <${SES}> .\n@prefix ex: <urn:example:> .\nex:RoomHasDay a sh:NodeShape ; sh:targetClass bot:Space ;\n  sh:property [ sh:path ses:hourlyTemperature ; sh:minCount 24 ; sh:maxCount 24 ; sh:message "A room needs 24 hourly temperatures for the day"@en ] .\n`,
  units: `@prefix sh: <http://www.w3.org/ns/shacl#> .\n@prefix sosa: <http://www.w3.org/ns/sosa/> .\n@prefix qudt: <http://qudt.org/schema/qudt/> .\n@prefix ex: <urn:example:> .\nex:ObservationHasUnit a sh:NodeShape ; sh:targetClass sosa:Observation ;\n  sh:property [ sh:path qudt:unit ; sh:minCount 1 ; sh:message "An observation needs a unit"@en ] ;\n  sh:property [ sh:path sosa:usedProcedure ; sh:minCount 1 ; sh:message "An observation needs a procedure"@en ] .\n`,
};
// SHACL on the session graph (or on a copy of its N-Triples: opts.nt): { conforms, count, violations, ms }
export async function validate(shapes, opts = {}) {
  const text = opts.nt != null ? opts.nt : (await graph(), rec.text), SG = await import('./state-graph.js');
  return SG.validateShapes(text, SHAPES[shapes] || shapes);
}
// set the page up for an example that needs it: the hottest day of 2025 (the 2025 weather source, the date of its daily maximum, the hour of the day's peak), then rebuild
export async function prepare(kind) {
  if (kind !== 'hottest-2025') throw new Error('Unknown preparation "' + kind + '".');
  const w = app.weather; if (!w) throw new Error(t('The weather layer is not loaded.'));
  w.setSource('y2025'); w.resetScenario(); const r = w.jumpTo('hottest', 'y2025'); if (!r) throw new Error(t('The weather file has no 2025 data.'));
  await rebuild(); return { date: r.date, time: r.time, maxC: r.value };
}
export function download(kind = 'nt') {
  if (!rec) throw new Error(t('The session graph is not built yet: ask for it first.'));
  const stamp = rec.date + '-' + new Date(rec.at).toISOString().slice(11, 16).replace(':', ''), name = `fzk-haus-session-${stamp}`;
  const blob = kind === 'rete' ? new Blob([rec.bytes], { type: 'application/octet-stream' }) : new Blob([rec.text], { type: 'application/n-triples' });
  const file = name + (kind === 'rete' ? '.rete' : '.nt');
  if (typeof document !== 'undefined') { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500); }
  return { file, bytes: blob.size, kind };
}
// what the Graph tab draws a room's sparkline from (the build's own numbers, not a query)
export const series = iri => { const r = data.thermal.get(iri); return r ? { label: r.label, setpoint: r.setpoint, temp: r.temp.slice(), heat: r.heat.slice(), solar: r.solar.slice() } : null; };
export const energySeries = () => (data.energy ? { pv: data.energy.pv.slice(), load: data.energy.load.slice(), soc: data.energy.soc.slice() } : null);
export const help = () => ({ vocabulary: HEADER_VOCAB, shapes: SHAPES });
const HEADER_VOCAB = [
  ['sosa:Observation', 'every value: sosa:hasFeatureOfInterest (the thing\'s own IRI), sosa:observedProperty, sosa:hasSimpleResult, qudt:unit, sosa:resultTime, sosa:usedProcedure, prov:wasGeneratedBy'],
  ['ses:kind', 'sun | moon | thermal | energy | weather | state | measurement'], ['ses:hour', 'local hour of the page\'s date (0 to 23.99); ses:isNow true on the instant of the page\'s clock'],
  ['sx:procedure-…', 'solar-position-noaa, lunar-meeus, thermal-model, energy-model, state-store, handheld-instrument, placed-instrument, weather-source-*'],
  ['sx:run-…', 'a prov:Activity per part: ses:date, ses:weatherSource, ses:weatherScenario, ses:energyParams, prov:used the data files'],
  ['wx:prop-… / s:var-…', 'the weather graph\'s and the services graph\'s own properties are reused, so the four graphs join on them and on the site and room IRIs'],
  ['ses:hourlyTemperature', 'a room to its 24 hourly temperature observations'],
  ['ses:Input', 'an external input of the models: ses:Parameter, ses:Driver, ses:Override (ses:originalValue kept, ses:simulatedInput for a weather what-if), ses:Reference (prov:wasDerivedFrom a services node), ses:Dataset (prov:Entity, dcat:Distribution)'],
  ['ses:value, ses:defaultValue, ses:changed, ses:setIn, ses:setBy, ses:scope', 'the value now, the default, whether it differs, where in the page it is set, by whom (prov:wasAttributedTo the user or a scenario), and its group'],
  ['prov:used, ssn:hasInput, ssn:hasOutput', 'a run uses exactly the inputs its model reads; a procedure declares the kinds it reads (sx:kind-*) and the observed properties it writes'],
];
// the "Inputs" card: what drives the models from outside, the ones changed from their defaults first
export function inputsBlock() {
  const box = document.createElement('div'), list = inputs(), h = document.createElement('strong'); box.className = 'session-inputs'; h.textContent = t('Inputs') + ' (' + list.length + ')'; box.append(h);
  const ch = list.filter(x => x.changed || x.override); const p = document.createElement('div'); p.className = 'note'; p.textContent = ch.length ? t('Changed from the default: {n}', { n: ch.length }) : t('Nothing is changed from its default'); box.append(p);
  const ul = document.createElement('ul'); ul.style.margin = '2px 0 4px 16px'; ul.style.padding = '0';
  for (const x of list.filter(y => y.scope !== 'constants').slice(0, 60)) { const li = document.createElement('li'); li.className = 'note'; li.style.fontWeight = x.changed || x.override ? '700' : '400'; li.textContent = x.label + ' = ' + String(x.value).slice(0, 60) + (x.def !== undefined && x.changed ? ' (' + t('default') + ' ' + String(x.def).slice(0, 30) + ')' : '') + ' · ' + t(x.setIn); ul.append(li); }
  const d = document.createElement('details'), s = document.createElement('summary'); s.textContent = t('All inputs'); d.append(s, ul); box.append(d); return box;
}
// the "About this graph" block: counts, when, what it contains, the data it refers to, the two shapes with a Run button
export function aboutBlock() {
  const box = document.createElement('div'); box.className = 'session-about'; const s = stats();
  const row = (k, v) => { const p = document.createElement('div'); p.className = 'note'; p.textContent = k + ': ' + v; return p; };
  const h = document.createElement('strong'); h.textContent = t('About the session graph'); box.append(h);
  const intro = document.createElement('p'); intro.className = 'note'; intro.textContent = t('What the page computes, as a graph: the sun and the moon, the thermal day, the energy day, the weather the models used, the live state of every thing and the measurements. Built when asked, in the vocabulary of the weather graph.'); box.append(intro);
  if (!s.built) { box.append(row(t('State'), t('not built yet'))); return box; }
  box.append(row(t('Triples'), s.triples.toLocaleString(locale) + ' · ' + s.observations.toLocaleString(locale) + ' ' + t('observations')), row(t('Built'), new Date(s.at).toLocaleTimeString(locale) + ' · ' + s.ms + ' ms' + (s.dirty ? ' · ' + t('stale') : '')),
    row(t('Contains'), Object.entries(s.counts).map(([k, v]) => k + ' ' + v).join(' · ')), row(t('Data it refers to'), s.versions.join(', ') || '—'));
  const voc = document.createElement('details'), vs = document.createElement('summary'), ul = document.createElement('ul'); vs.textContent = t('Vocabulary'); ul.style.margin = '4px 0 4px 16px'; ul.style.padding = '0';
  for (const [k, v] of HEADER_VOCAB) { const li = document.createElement('li'); li.className = 'note'; li.textContent = k + ': ' + v; ul.append(li); } voc.append(vs, ul); box.append(voc);
  box.append(inputsBlock());
  for (const [id, label] of [['hourly', t('Every room has 24 hourly temperatures')], ['units', t('No observation lacks a unit and a procedure')], ['inputs', t('Every run uses an input and every input has a value and a label')]]) {
    const bt = document.createElement('button'); bt.type = 'button'; bt.className = 'btn'; bt.textContent = t('Check: {s}', { s: label }); const out = document.createElement('span'); out.className = 'note'; out.style.marginLeft = '8px';
    bt.onclick = async () => { out.textContent = '…'; try { const r = await validate(id); out.textContent = r.conforms ? t('conforms') : t('{n} violations', { n: r.count }); } catch (e) { out.textContent = String(e && e.message || e); } };
    const line = document.createElement('div'); line.append(bt, out); box.append(line);
  }
  return box;
}

// ---------- the API and the listeners (no work until asked) ----------
export function initSession() {
  if (app.session) return app.session;
  const soft = () => { softStale = true; };
  app.on('time', e => { if (rec && e && e.date && e.date !== rec.date) touch('date'); else soft(); });
  app.on('thermal', () => touch('thermal', true));
  app.on('energy', e => { if (e && ['params', 'invalidate', 'state', 'supply', 'scenery', 'site', 'weather', 'thermal'].includes(e.reason)) touch('energy', e.reason !== 'params'); });
  app.on('weather', e => { if (!(e && e.what === 'fx')) touch('weather'); });
  for (const ev of ['pool', 'signals', 'land', 'site', 'scenery']) app.on(ev, () => touch('input'));
  app.on('state', () => touch('state')); app.on('svclive', () => touch('state')); app.on('scenario', () => touch('scenario'));
  app.on('tool', e => { if (e && (e.measurement || e.placed || e.removed)) touch('tool'); });
  app.on('statevalues', () => { /* the thermal publish: derived from the day, already covered */ });
  app.session = { graph, nt, stats, dirty, rebuild, query, validate, download, prepare, onChange: fn => { listeners.push(fn); return () => { listeners = listeners.filter(f => f !== fn); }; }, series, energySeries, help, aboutBlock, inputsBlock, inputs, explain, inputKeys, runScopes: RUN_SCOPES, labelOf, shapes: SHAPES, SITE, ns: NS, get staleClock() { return softStale; } };
  return app.session;
}
// the terminal word `explain <iri>`: what a result of the session graph depends on (the run that made it and the inputs that run read)
function regExplain() {
  if (!app.terminal || !app.terminal.register) return false;
  app.terminal.register({ name: 'explain', summary: t('What a result of the session graph depends on: its run and the inputs it read'), usage: 'explain <iri>', group: 'session',
    async run(args, io) {
      const w = (Array.isArray(args) ? args : (args && args._ ? args._ : [])).map(String), iri = (w[0] || '').replace(/^<|>$/g, '');
      if (!/^https?:\/\//.test(iri)) { io.error(t('Give the IRI of an observation of the session graph.'), 'explain ' + SX + 'obs-energy-total-bill'); return; }
      const r = await explain(iri);
      if (!r.inputs.length) { io.error(t('Nothing in the session graph says how this was made.'), iri); return; }
      const v = x => String(x == null ? '' : x).replace(/^"|"(\^\^.*|@\w+)?$/g, '');
      io.table([t('Model run'), t('Input'), t('Value'), t('Scope')], r.inputs.map(x => ({ r: String(x.run).replace(/^<|>$/g, '').split('/').pop(), l: x.label, v: v(x.value), s: v(x.scope) })), { keys: ['r', 'l', 'v', 's'] });
    } });
  return true;
}
if (!regExplain()) app.on('terminal-ready', regExplain);
// reset('simulation'): the graph of what the page computed is forgotten, as on a fresh load (it is built again when asked)
export function clear() { const had = !!rec; rec = null; graphP = null; reasons = new Set(); softStale = false; builtRev = -1; last = null; return had; }
initSession();
if (app.registerReset) app.registerReset('simulation', () => (clear() ? 'session graph' : false), 'session graph', () => ({ built: !!rec }));
