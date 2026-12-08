// The EXTERNAL INPUTS of the session graph: everything that drives the page's models from outside, as explicit, queryable nodes, linked to the runs that read them.
// session-graph.js calls inputsPart(b, c, H) after the parts that compute (so the runs and the observations exist) and before the meta part.
//
// Vocabulary (standard first: PROV-O, SSN, DCAT; our ses: only for what is missing)
//   sx:input-<scope>-<key>   a ses:Input, and one of ses:Parameter (a number or switch the person or the data sets), ses:Driver (a weather series the models consume),
//                            ses:Override (a value that differs from its default or from the data: ses:originalValue keeps what it was; ses:simulatedInput true for a weather what-if),
//                            ses:Reference (a node of the services graph the model reads: prov:wasDerivedFrom <its IRI>, no copy), ses:Dataset (a file: also prov:Entity and dcat:Distribution)
//     ses:scope        energy | weather | thermal | pool | signals | land | site | time | datasets | drivers | states | scenario | constants
//     ses:value        the value now;  ses:defaultValue the default where the module exposes one;  ses:changed true | false (only where a default is known)
//     ses:setIn        where in the page the person sets it (a label);  ses:setBy "user" | "scenario" | "default" | "data";  prov:wasAttributedTo sx:agent-user | sx:agent-scenario-<id>
//     ses:unitLabel, qudt:unit where known;  rdfs:label in English and in the page language;  ses:ofKind sx:kind-<scope> (a ses:InputKind)
//   sx:run-<part>            prov:used exactly the inputs its model reads (RUN_SCOPES below); a weather driver that equals the weather data says prov:wasDerivedFrom the weather graph's
//                            daily observation (wx:obs-<source>-day-<stat>-<date>) instead of copying values; only the daily mean and the value now are kept here
//   sx:procedure-<id>        ssn:hasInput the kinds it reads (sx:kind-<scope>), ssn:hasOutput the observed properties it writes
//   states set from outside  one sx:input-states node (count) and one sx:input-state-<thing> Override per thing whose state differs from its rest value: ses:originalValue the rest value,
//                            ses:ofThing the thing, prov:wasAttributedTo the user or the active scenario
// "What did this number depend on": observation -> prov:wasGeneratedBy -> run -> prov:used -> inputs. "What changes if I change that input": the reverse path.
// Limits: the pool, signals and land models have no run in the session graph yet (their inputs are listed, used by no run, except land years -> energy through the tree crowns);
// states carry the page clock of the build, not the moment they were set (the page keeps no per-state time); labels are English plus the page language.
import { app } from './app.js';
import { t, lang, has } from './i18n.js';

const SSN = 'http://www.w3.org/ns/ssn/', DCAT = 'http://www.w3.org/ns/dcat#';
// which scopes each run reads
export const RUN_SCOPES = {
  'sun-moon': ['site', 'time', 'datasets'],
  thermal: ['site', 'time', 'drivers', 'weather', 'thermal', 'states', 'scenario', 'datasets', 'constants'],
  energy: ['site', 'time', 'drivers', 'weather', 'energy', 'land', 'states', 'scenario', 'datasets', 'constants'],
  weather: ['site', 'time', 'weather', 'datasets'],
  state: ['states', 'scenario', 'datasets'],
  measurements: ['time', 'states', 'datasets'],
};
const PROC_RUN = { 'solar-position-noaa': 'sun-moon', 'lunar-meeus': 'sun-moon', 'thermal-model': 'thermal', 'energy-model': 'energy', 'state-store': 'state', 'handheld-instrument': 'measurements', 'placed-instrument': 'measurements' };
export const SCOPE_LABEL = {   // t() keys: the translations are in i18n/session.js
  energy: 'Energy model parameters', weather: 'Weather what-if', thermal: 'Thermal model parameters', pool: 'Pool settings', signals: 'Signals settings', land: 'Land', site: 'Site', time: 'Date and time',
  datasets: 'Datasets', drivers: 'Weather drivers', states: 'States set from outside', scenario: 'Active scenario', constants: 'Model constants (nodes of the services graph)',
};
const SET_IN = { energy: 'Energy tab', weather: 'Weather panel', thermal: 'Thermal panel', pool: 'Pool panel', signals: 'Signals panel', land: 'Land panel', site: 'Sun panel (site)', time: 'Sun panel (date and time)', datasets: 'Fixed by the page', drivers: 'Weather panel', states: 'The 3D view or the States tab', scenario: 'Scenarios tab', constants: 'Fixed by the data' };
const THERMAL_DEFAULT = { useWeather: true, clearness: 1, heating: true, blinds: true, summerBypass: true, nightVent: true };   // thermal.js `inputs` at start (the module exposes no defaults)
const UNITS = [[/PerKwh$|^prices\.tou/, 'EUR/kWh', 'EUR'], [/standingPerMonth/, 'EUR/month', 'EUR'], [/Pct$|^cloud$|^rh$/, '%', 'PERCENT'], [/^dT$|tCap/, 'K', null], [/^wind$/, 'm/s', 'M-PER-SEC'], [/^rain$/, 'mm/h', null],
  [/latitude|longitude|Deg$|Azimuth|windDir|bearing/i, '°', 'DEG'], [/ElevationM|^elevationM|heightM|Height/, 'm', 'M'], [/years/, 'years', null], [/batteryScale|clearness|Eta$/, '', 'UNITLESS']];
const unitOf = k => { for (const [re, label, q] of UNITS) if (re.test(k)) return [label, q]; return null; };
const human = k => String(k).replace(/\./g, ' / ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/-/g, ' ');
// the key in the page's language: the whole phrase when the pack has it, else word by word from the glossary of i18n/session.js (lower-case words; ids and numbers stay)
const humanLocal = k => { const ph = human(k); if (lang === 'en') return ph; if (has(ph)) return t(ph); return ph.split(' ').map(w => { const l = w.toLowerCase(); return has(l) ? t(l) : w; }).join(' '); };

function flatten(o, pre, out, depth = 0) {
  for (const [k, v] of Object.entries(o || {})) {
    const p = pre ? pre + '.' + k : k; if (v == null || typeof v === 'function') continue;
    if (Array.isArray(v)) { if (v.length <= 6 && v.every(x => typeof x !== 'object')) out.set(p, v.join(',')); continue; }
    if (typeof v === 'object') { if (depth < 2) flatten(v, p, out, depth + 1); continue; }
    out.set(p, v);
  }
  return out;
}
// the getters the page's modules expose: { scope: { cur(), def() | null, runs } }
export function getters() {
  const G = {};
  if (app.energy && !app.energy.stub && app.energy.params) G.energy = { cur: () => app.energy.params(), def: () => (app.energy.defaults ? app.energy.defaults() : null) };
  if (app.weather && app.weather.scenario) G.weather = { cur: () => app.weather.scenario(), def: () => ({ preset: 'data', dT: 0, thunder: false }) };   // the what-if's own resting values (null keys: "as in the data", not listed)
  if (app.thermal && app.thermal.inputs) G.thermal = { cur: () => app.thermal.inputs, def: () => THERMAL_DEFAULT };
  if (app.pool && app.pool.settings) G.pool = { cur: () => app.pool.settings(), def: () => { try { return app.pool.params().settingsDefault; } catch { return null; } } };
  if (app.signals && app.signals.params) G.signals = { cur: () => app.signals.params(), def: () => (app.signals.paramsDefault ? app.signals.paramsDefault() : null) };
  if (app.land && app.land.years) G.land = { cur: () => ({ years: app.land.years() }), def: () => ({ years: 0 }) };
  return G;
}
export const inventoryKeys = () => { const out = {}; for (const [s, g] of Object.entries(getters())) { try { out[s] = [...flatten(g.cur(), '', new Map()).keys()]; } catch { out[s] = []; } } return out; };

export function inputsPart(b, c, H) {
  const { I, lit, ltag, num, bool, SX, SES, SYS, PROV, RDF, RDFS, XSD, QUDT, UNIT, SOSA, SITE, thingIri, baseOf } = H;
  const inputs = [], scopeIris = new Map();   // in-memory list for the Inputs card and the check
  const T = (s, p, o) => b.T(s, p, o);
  const val = v => (typeof v === 'number' ? num(v, 4) : typeof v === 'boolean' ? bool(v) : lit(v));
  const label = (iri, en, local) => { T(iri, I(RDFS + 'label'), ltag(en, 'en')); if (lang !== 'en') T(iri, I(RDFS + 'label'), ltag(local, lang)); };
  const user = I(SX + 'agent-user');
  T(user, I(RDF + 'type'), I(PROV + 'Agent')); label(user, 'The person using the page', t('The person using the page'));
  const kind = scope => { const k = I(SX + 'kind-' + scope); if (!scopeIris.has(scope)) { scopeIris.set(scope, []); T(k, I(RDF + 'type'), I(SES + 'InputKind')); label(k, SCOPE_LABEL[scope], t(SCOPE_LABEL[scope])); } return k; };
  // one input node; o = { scope, key, value, def, classes: [...], label, extra: [[p, o]] }
  function node(o) {
    // changed: the value differs from the module's default (compared as text: 1 and "1" are the same value); an Override without a default (a what-if value where the data has one) is changed by definition
    const isOver = (o.classes || []).includes('Override'), iri = SX + 'input-' + o.scope + '-' + String(o.key).replace(/[^A-Za-z0-9_.-]+/g, '-'), n = I(iri), changed = o.def !== undefined ? String(o.def) !== String(o.value) : isOver ? true : undefined;
    T(n, I(RDF + 'type'), I(SES + 'Input')); for (const cl of o.classes || ['Parameter']) T(n, I(RDF + 'type'), I(SES + cl));
    T(n, I(SES + 'ofKind'), kind(o.scope)); T(n, I(SES + 'scope'), lit(o.scope)); T(n, I(SES + 'value'), val(o.value));
    const lab = o.label || SCOPE_LABEL[o.scope] + ': ' + human(o.key); label(n, lab, o.labelLocal || t(SCOPE_LABEL[o.scope]) + ': ' + humanLocal(o.key));
    if (o.def !== undefined) T(n, I(SES + 'defaultValue'), val(o.def));
    if (changed !== undefined) T(n, I(SES + 'changed'), bool(changed));
    T(n, I(SES + 'setIn'), lit(SET_IN[o.scope])); const by = o.setBy || (changed ? 'user' : 'default'); T(n, I(SES + 'setBy'), lit(by));
    if (by === 'user') T(n, I(PROV + 'wasAttributedTo'), user);
    const u = o.unit || unitOf(String(o.key)); if (u) { T(n, I(SES + 'unitLabel'), lit(u[0])); if (u[1]) T(n, I(QUDT + 'unit'), I(UNIT + u[1])); }
    for (const [p, v] of o.extra || []) T(n, I(p), v);
    scopeIris.get(o.scope).push(iri); inputs.push({ iri, scope: o.scope, key: o.key, label: lab, value: o.value, def: o.def, changed: !!changed, override: !!(o.classes || []).includes('Override'), setIn: SET_IN[o.scope] });
    return n;
  }
  // (b) site and time
  const g = app.sun.get(), site = app.sun.site || {};
  for (const [k, v] of flatten({ latitude: site.latitude, longitude: site.longitude, elevationM: site.elevationM, northAzimuthDeg: site.northAzimuthDeg, timezone: site.timezone, name: site.name }, '', new Map())) {
    const n = node({ scope: 'site', key: k, value: v, setBy: 'data' }); T(n, I(PROV + 'wasDerivedFrom'), I(baseOf() + 'site'));
  }
  node({ scope: 'time', key: 'date', value: g.date, label: 'Simulated date', labelLocal: t('Simulated date') }); node({ scope: 'time', key: 'clockHour', value: +g.time.toFixed(3), label: 'Clock hour of the page', labelLocal: t('Clock hour of the page'), unit: ['h', 'HR'] });
  node({ scope: 'time', key: 'calendarYearAssumption', value: 'the date picks the same month, day and hour of 2025 (source y2025) or of the typical year (tmy), whatever year the clock shows', setBy: 'data' });
  // (d) the parameters of the modules, from their own getters
  for (const [scope, gt] of Object.entries(getters())) {
    let cur, def; try { cur = flatten(gt.cur(), '', new Map()); def = gt.def ? flatten(gt.def(), '', new Map()) : null; } catch { continue; }
    for (const [k, v] of cur) {
      const hasDef = def && (def.has(k) || scope === 'weather'), d = hasDef ? (def.has(k) ? def.get(k) : null) : undefined;
      const over = scope === 'weather' && hasDef && String(d) !== String(v), cls = over ? ['Parameter', 'Override'] : ['Parameter'];   // a what-if key the data has no value for (d null: "as in the data") is an override of the data
      node({ scope, key: k, value: v, def: d === null ? undefined : d, classes: cls, extra: over ? [[SES + 'simulatedInput', bool(true)], [SES + 'originalValue', lit(d == null ? 'as in the data' : d)]] : [] });
    }
  }
  // (c) the weather drivers of the day: distinct from the computed results; equal to the data they point at it, a what-if keeps the original
  const w = app.weather;
  if (w && w.active && w.active()) {
    const src = w.source(), sim = w.simulated(), date = g.date, daily = w.daily(date, src), H24 = Array.from({ length: 24 }, (_, h) => h);
    const mean = (k, data) => { let s = 0, n = 0; for (const h of H24) { const v = w.at(date, h, data ? { data: true } : {}); if (v && v[k] != null && Number.isFinite(+v[k])) { s += +v[k]; n++; } } return n ? s / n : null; };
    const DR = [['T', 'air-temperature', '°C', 'DEG_C', 'tmean'], ['RH', 'relative-humidity', '% rh', 'PERCENT_RH', 'rh'], ['GHI', 'global-horizontal-irradiance', 'W/m²', 'W-PER-M2', 'ghi'], ['DNI', 'direct-normal-irradiance', 'W/m²', 'W-PER-M2', 'dni'],
      ['DHI', 'diffuse-horizontal-irradiance', 'W/m²', 'W-PER-M2', 'dhi'], ['wind', 'wind-speed', 'm/s', 'M-PER-SEC', 'wind'], ['windDir', 'wind-direction', '°', 'DEG', null], ['cloud', 'cloud-cover', '%', 'PERCENT', 'cloud'], ['precip', 'precipitation', 'mm/h', null, 'precip']];
    const srcIri = SX + 'dataset-weather-' + src;
    for (const [k, slugp, ul, uq, stat] of DR) {
      const m = mean(k, false); if (m == null) continue; const o = mean(k, true), over = sim && o != null && Math.abs(o - m) > 1e-6;
      const ex = [[SES + 'valueNow', num(w.at(date, g.time)[k] ?? 0, 3)], [SES + 'dayMean', num(m, 3)], [SES + 'source', lit(src)], [SOSA + 'observedProperty', I('https://w3id.org/rete/cad/fzk-haus/wx/prop-' + slugp)], [PROV + 'wasDerivedFrom', I(srcIri)]];
      if (stat && daily && !sim) ex.push([PROV + 'wasDerivedFrom', I(`https://w3id.org/rete/cad/fzk-haus/wx/obs-${src}-day-${stat}-${daily.date}`)]);
      if (over) ex.push([SES + 'simulatedInput', bool(true)], [SES + 'originalValue', num(o, 3)]);
      node({ scope: 'drivers', key: slugp, value: +m.toFixed(3), def: o == null ? undefined : +o.toFixed(3), classes: over ? ['Driver', 'Override'] : ['Driver'], label: 'Weather driver: ' + human(slugp), labelLocal: t('Weather driver') + ': ' + humanLocal(slugp), unit: [ul, uq], setBy: over ? 'user' : 'data', extra: ex });
    }
  }
  // (a) datasets: the files, with their sources
  const files = [['house', app.graphSource, 'House graph', app.graphInfo && app.graphInfo.card && app.graphInfo.card.version], ['services', app.SYSTEMS_RETE, 'Services graph', app.systems && app.systems.version], ['weather', app.WEATHER_RETE, 'Weather graph', w && w.version], ['land', app.land && app.LAND_RETE, 'Land graph', app.land && app.land.data && app.land.data.version]];
  const seenF = new Set();
  for (const [id, f, lab, ver] of files) {
    if (!f) continue; const u = String(new URL(f, location.href)); if (seenF.has(u)) continue; seenF.add(u);
    const n = I(u); T(n, I(RDF + 'type'), I(PROV + 'Entity')); T(n, I(RDF + 'type'), I(DCAT + 'Distribution')); T(n, I(DCAT + 'downloadURL'), I(u)); if (ver) T(n, I(SES + 'version'), lit(String(ver)));
    T(n, I(RDF + 'type'), I(SES + 'Input')); T(n, I(RDF + 'type'), I(SES + 'Dataset')); T(n, I(SES + 'ofKind'), kind('datasets')); T(n, I(SES + 'scope'), lit('datasets')); T(n, I(SES + 'value'), lit(u.split('/').pop())); T(n, I(SES + 'setIn'), lit(SET_IN.datasets)); T(n, I(SES + 'setBy'), lit('data'));
    label(n, lab + ': ' + u.split('/').pop(), t(lab) + ': ' + u.split('/').pop()); scopeIris.get('datasets').push(u); inputs.push({ iri: u, scope: 'datasets', key: id, label: lab, value: u.split('/').pop(), changed: false, override: false, setIn: SET_IN.datasets });
  }
  if (w && w.sources) for (const s of w.sources()) {
    const n = I(SX + 'dataset-weather-' + s.id); T(n, I(RDF + 'type'), I(PROV + 'Entity')); T(n, I(RDF + 'type'), I(DCAT + 'Dataset')); T(n, I(RDFS + 'label'), lit(String(s.label)));
    if (s.url) T(n, I(DCAT + 'downloadURL'), I(String(s.url))); if (s.landing) T(n, I(DCAT + 'landingPage'), I(String(s.landing))); if (s.attribution) T(n, I(SES + 'attribution'), lit(s.attribution)); if (s.licence) T(n, I(SES + 'licence'), lit(s.licence));
    if (app.WEATHER_RETE) T(I(String(new URL(app.WEATHER_RETE, location.href))), I(PROV + 'wasDerivedFrom'), n);
  }
  // (e) states set from outside, and the active scenario
  const ch = c.changedStates || [], sc = c.scenario;
  const gn = node({ scope: 'states', key: 'set-from-outside', value: ch.length, def: 0, label: 'States set from outside', labelLocal: t('States set from outside'), unit: ['things', null], setBy: ch.length ? (sc ? 'scenario' : 'user') : 'default' });
  const ag = sc ? I(SX + 'agent-scenario-' + String(sc).replace(/[^\w-]/g, '-')) : user;
  if (sc) { T(ag, I(RDF + 'type'), I(PROV + 'Agent')); label(ag, 'Scenario ' + sc, t('Scenario') + ' ' + sc); node({ scope: 'scenario', key: String(sc), value: String(sc), def: 'none', label: 'Active scenario: ' + sc, labelLocal: t('Active scenario') + ': ' + sc, classes: ['Override'], setBy: 'user', extra:[[SES + 'ofScenario', I('urn:rete:building:scenario:' + String(sc).replace(/[^\w-]/g, '-'))]] }); }
  else node({ scope: 'scenario', key: 'none', value: 'none', def: 'none', label: 'Active scenario: none', labelLocal: t('Active scenario') + ': ' + t('none') });
  for (const x of ch.slice(0, 150)) node({ scope: 'states', key: x.id, value: x.state, def: x.def, classes: ['Override'], label: 'State of ' + x.label, labelLocal: t('State of') + ' ' + (x.name || x.label), setBy: sc ? 'scenario' : 'user',
    extra: [[SES + 'ofThing', I(thingIri(x.id))], [SES + 'originalValue', lit(x.def)], [SES + 'since', lit(g.date + 'T' + String(Math.floor(g.time)).padStart(2, '0') + ':' + String(Math.round((g.time % 1) * 60) % 60).padStart(2, '0'))], [PROV + 'wasAttributedTo', ag], [PROV + 'specializationOf', gn]] });
  // (f) model constants: references to the services graph's own nodes, no copies
  const refs = []; try { const E = app.systems && app.systems.energy; if (E) for (const id of [E.pv && E.pv.arrays && E.pv.arrays[0] && E.pv.arrays[0].id, E.inverter && E.inverter.id, E.battery && E.battery.id, E.meter && E.meter.id]) if (id) refs.push(['energy', id]); } catch { /* no energy */ }
  for (const z of (app.thermal && app.thermal.zones) || []) refs.push(['thermal', z.guid]);
  for (const [model, id] of refs) { const iri = id.length > 15 && !/-/.test(id) ? 'https://w3id.org/rete/cad/fzk-haus/' + id : thingIri(id); const n = node({ scope: 'constants', key: model + '-' + id, value: id, classes: ['Reference'], label: 'Model constant: ' + id, labelLocal: t('Model constant') + ': ' + id, setBy: 'data' }); T(n, I(PROV + 'wasDerivedFrom'), I(iri)); scopeIris.get('constants'); b.refModel = b.refModel || new Map(); b.refModel.set(SX + 'input-constants-' + (model + '-' + id).replace(/[^A-Za-z0-9_.-]+/g, '-'), model); }
  // the runs and the procedures
  const used = (run, scope) => { const arr = scopeIris.get(scope) || []; for (const iri of arr) { if (scope === 'constants' && b.refModel) { const m = b.refModel.get(iri); if (m && m !== run) continue; } T(I(SX + 'run-' + run), I(PROV + 'used'), I(iri)); } };
  for (const [run, scopes] of Object.entries(RUN_SCOPES)) for (const s of scopes) used(run, s);
  for (const [proc, run] of Object.entries(PROC_RUN)) for (const s of RUN_SCOPES[run]) if (scopeIris.has(s)) T(I(SX + 'procedure-' + proc), I(SSN + 'hasInput'), I(SX + 'kind-' + s));
  for (const proc of ['weather-source-tmy', 'weather-source-y2025', 'weather-source-simulated']) for (const s of RUN_SCOPES.weather) if (scopeIris.has(s)) T(I(SX + 'procedure-' + proc), I(SSN + 'hasInput'), I(SX + 'kind-' + s));
  if (b.outs) for (const [proc, props] of b.outs) for (const p of props) T(I(SX + 'procedure-' + proc), I(SSN + 'hasOutput'), I(p));
  void SYS; void XSD;
  return inputs;
}
