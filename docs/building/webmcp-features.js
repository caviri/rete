// WebMCP tools of the later features: energy, weather, readings, graph options, display switches, language, context actions.
// Same conventions as webmcp.js (wrapTool adds timing, logging and the status pill; results are JSON well under the size cap, in English).
// A tool for a layer that is not there (no weather file, no energy section in the systems file) throws a message that says so.
import { app } from './app.js';
import { lang, LANGS } from './i18n.js';

const r2 = v => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
const round = o => { if (Array.isArray(o)) return o.map(round); if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v)])); return r2(o); };
const scalars = o => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v == null || ['number', 'string', 'boolean'].includes(typeof v)).map(([k, v]) => [k, r2(v)]));
const text = v => (v && typeof v === 'object' ? v.en || Object.values(v)[0] : v);

export function featureTools() {
  const ro = { readOnlyHint: true };
  const obj = (properties, required) => ({ type: 'object', properties: properties || {}, required: required || [], additionalProperties: false });
  const energy = async () => {
    if (!(app.systems && app.systems.energy)) throw new Error('This page has no energy model: the services file has no energy section.');
    return app.loadEnergy();
  };
  const weather = () => { if (!app.weather) throw new Error('This page has no weather layer: the weather file is not there.'); return app.weather; };
  const totals = t => (t ? { productionKwh: r2(t.productionKwh), consumptionKwh: r2(t.consumptionKwh), importedKwh: r2(t.importedKwh), exportedKwh: r2(t.exportedKwh), selfConsumptionPct: r2(t.selfConsumptionPct), autarkyPct: r2(t.autarkyPct), billEur: r2(t.bill && t.bill.total != null ? t.bill.total : t.billEur) } : null);
  const wxLabel = w => (w ? { source: w.source, label: text(w.label), scenario: w.scenario, simulated: w.simulated } : null);
  return [
    // ---- energy
    { name: 'get_energy_now', annotations: ro,
      description: 'The energy model at the moment the sun clock shows: solar production, house consumption, battery power and charge, grid import or export, and the outage state. A simple model on typical climate or on the active weather source (see the weather field), not a measurement.',
      inputSchema: obj(),
      execute: async () => { const en = await energy(); const c = en.current(); return { ...round(scalars(c)), weather: wxLabel(en.get().day && en.get().day.weather) }; } },
    { name: 'run_energy_day', annotations: ro,
      description: 'Run the energy model for one day (15 minute steps) with the current state of the house and the current what-if parameters. Returns the day totals (solar production, consumption, import, export, self-consumption, autarky, bill) and which weather it used. date is YYYY-MM-DD, default the sun clock\'s date; over may override parameters for this run only (see get_energy_params).',
      inputSchema: obj({ date: { type: 'string' }, over: { type: 'object', description: 'Parameter overrides for this run, for example {"tariff":"tou","batteryScale":0}.' } }),
      execute: async a => { const en = await energy(); const r = en.runDay(a.date, a.over); return { date: r.date, weekend: r.weekend, outage: r.outage, weather: wxLabel(r.weather), totals: totals(r.totals), ghiDayKwhM2: r2(r.ghiDayKwhM2), ms: r.ms }; } },
    { name: 'run_energy_year', annotations: ro,
      description: 'Run the energy model for the year: with a weather source on, every day of its year; without, one typical day a month. Returns the three set-ups (no solar, solar, solar plus battery) with energy, self-consumption, autarky and the bill, the specific yield, the months and which weather it used. over overrides parameters for this run only.',
      inputSchema: obj({ over: { type: 'object' } }),
      execute: async a => { const en = await energy(); const y = en.runYear(a.over); return { weather: wxLabel(y.weather), daysRun: y.daysRun, peakKwp: r2(y.peakKwp), specificYieldKwhPerKwp: r2(y.specificYieldKwhPerKwp), shadingLossPct: r2(y.shadingLossPct), annualGhiKwhM2: r2(y.annualGhiKwhM2), totals: { noPv: totals(y.totals.noPv), pvOnly: totals(y.totals.pvOnly), pvBattery: totals(y.totals.pvBattery) }, months: y.months.map(m => ({ month: m.month, productionKwh: r2(m.productionKwh), consumptionKwh: r2(m.consumptionKwh), importedKwh: r2(m.importedKwh), exportedKwh: r2(m.exportedKwh), billEur: r2(m.billEur) })), ms: y.ms, note: 'A simple model, not a yield forecast and not a quote.' }; } },
    { name: 'get_energy_params', annotations: ro,
      description: 'The what-if parameters of the energy model now (tariff, battery size, shading, persons, strings on or off ...) and their defaults.',
      inputSchema: obj(),
      execute: async () => { const en = await energy(); return { params: round(en.params()), defaults: round(en.defaults()) }; } },
    { name: 'set_energy_params',
      description: 'Change what-if parameters of the energy model (the keys of get_energy_params); the Energy tab and the next run use them. reset: true puts the defaults back first. Returns the parameters now.',
      inputSchema: obj({ params: { type: 'object' }, reset: { type: 'boolean' } }),
      execute: async a => { const en = await energy(); if (a.reset) en.reset(); if (a.params) en.setParams(a.params); return { params: round(en.params()) }; } },
    { name: 'open_energy',
      description: 'Open the Energy tab of the bottom panel.',
      inputSchema: obj(),
      execute: async () => { await energy(); app.shell.openTab('energy'); return { open: true }; } },
    // ---- weather
    { name: 'get_weather', annotations: ro,
      description: 'The weather at the house for the moment the sun clock shows, from the active source (typical year, the real year 2025, or off): temperature, humidity, wind, irradiance, cloud, precipitation, snow depth, conditions; the source, any what-if, and the required attribution of the data. Reanalysis on a grid, not a station at the house.',
      inputSchema: obj(),
      execute: async () => {
        const W = weather(), on = W.active(), w = on ? W.now() : null, g = on ? W.ground() : null;
        return { source: W.source(), active: on, scenario: W.scenario(), simulated: W.simulated(), now: w ? round(scalars(w)) : null, ground: g ? round(scalars(g)) : null, sources: W.sources().map(s => ({ id: s.id, label: text(s.label), licence: s.licence, attribution: s.attribution })), fx: W.fx() };
      } },
    { name: 'set_weather_source',
      description: 'Choose the weather source: tmy (typical year), y2025 (the real year 2025) or off (the page\'s own typical day). The sun, the thermal day, the energy model and the 3D look follow.',
      inputSchema: obj({ source: { type: 'string', enum: ['tmy', 'y2025', 'off'] } }, ['source']),
      execute: async a => { const W = weather(); W.setSource(a.source); return { source: W.source(), active: W.active() }; } },
    { name: 'set_weather_scenario',
      description: 'Simulate weather on top of the source: a preset (data, clear, overcast, rain, snow, fog, heatwave, coldsnap, storm) or a custom change (dT in K, cloud 0..1, rain mm/h, wind m/s, windDir degrees, tCap in C). preset "data" removes the what-if. Returns the scenario now.',
      inputSchema: obj({ preset: { type: 'string' }, dT: { type: 'number' }, cloud: { type: ['number', 'null'] }, rain: { type: ['number', 'null'] }, wind: { type: ['number', 'null'] }, windDir: { type: ['number', 'null'] }, tCap: { type: ['number', 'null'] } }),
      execute: async a => { const W = weather(); const keys = Object.keys(a || {}); if (keys.length === 1 && a.preset) W.setScenario(a.preset); else if (keys.length) W.setScenario(a); else W.resetScenario(); return { scenario: W.scenario(), simulated: W.simulated() }; } },
    { name: 'get_weather_day', annotations: ro,
      description: 'One day of the active weather source in 3 hour steps (temperature, irradiance, wind, cloud, precipitation) and its daily summary. date is YYYY-MM-DD (any year: the month and day pick the day of the source), default the sun clock\'s date.',
      inputSchema: obj({ date: { type: 'string' } }),
      execute: async a => { const W = weather(); if (!W.active()) throw new Error('The weather is off: set_weather_source first.'); const date = a.date || app.sun.get().date; const steps = W.irradianceDay(date, { stepMinutes: 180 }); return { date, source: W.source(), steps: steps.map(s => round({ h: s.h, T: s.T, ghi: s.ghi, dni: s.dni, dhi: s.dhi, wind: s.wind, cloud: s.cloud, precip: s.precip })), daily: round(scalars(W.daily(date))) }; } },
    { name: 'find_weather_day', annotations: ro,
      description: 'Find a day in the active source: hottest, coldest, sunniest, dullest, windiest or wettest. jump: true also sets the sun clock to that day.',
      inputSchema: obj({ kind: { type: 'string', enum: ['hottest', 'coldest', 'sunniest', 'dullest', 'windiest', 'wettest'] }, jump: { type: 'boolean' } }, ['kind']),
      execute: async a => { const W = weather(); if (!W.active()) throw new Error('The weather is off: set_weather_source first.'); const d = a.jump ? W.jumpTo(a.kind) : W.findDay(a.kind); if (!d) throw new Error('This source has no ' + a.kind + ' day (the typical year has no measured precipitation).'); return round(typeof d === 'object' ? scalars(d) : { date: d }); } },
    // ---- readings
    { name: 'get_readings', annotations: ro,
      description: 'What a thing reads, from the state variables and what the page has recorded since it opened (a model, not sensor data). With id (a room, an opening, a device, or "weather"): the values now. Without: the things that have readings.',
      inputSchema: obj({ id: { type: 'string' } }),
      execute: async a => {
        if (!app.readings) throw new Error('The readings are not loaded yet.');
        if (!a.id) return { things: app.readings.list().slice(0, 60).map(x => ({ id: x.id, name: x.name, kinds: x.kinds })) };
        const id = app.readings.resolve(a.id); if (!id) throw new Error('No readings for "' + a.id + '". Use get_readings without an id to list them.');
        return { id, name: app.readings.name(id), values: app.readings.values(id) };
      } },
    // ---- graph
    { name: 'set_graph_options',
      description: 'Set options of the Graph tab (the keys of its settings: shape box|dot..., edges orthogonal|..., layout grid|..., focus 0|1|2, flowAnim, edgeLabels ... as returned without an option). Without an option the current ones are returned.',
      inputSchema: obj({ options: { type: 'object' } }),
      execute: async a => { if (!app.graphTab) throw new Error('The Graph tab is not loaded.'); if (a.options && Object.keys(a.options).length) await app.graphTab.setOptions(a.options); return { options: app.graphTab.getOptions() }; } },
    { name: 'focus_graph',
      description: 'Show only a thing and what is within 1 or 2 hops of it in the Graph tab (hops 0: the whole graph again). id is an element GUID or label, a device id or an IRI.',
      inputSchema: obj({ id: { type: 'string' }, hops: { type: 'integer', enum: [0, 1, 2] } }, ['id']),
      execute: async a => { if (!app.graphTab) throw new Error('The Graph tab is not loaded.'); const h = await app.graphTab.focusOn(a.id, a.hops ?? 1); return { focus: h, state: app.graphTab.state() && { selected: app.graphTab.state().selected } }; } },
    // ---- display, language, context
    { name: 'set_display',
      description: 'Change one switch of the Display panel as key=value, for example "layer:electrical=off", "xray=on", "minimap=on", "sunpath=on", "moonpath=off", "sunyear=on", "flow=on", "loops=on", "roof=off", "quality=low", "layout=quad", "wx:rain=off". Returns the value now.',
      inputSchema: obj({ setting: { type: 'string', description: 'key=value' } }, ['setting']),
      execute: async a => { const m = await import('./display-panel.js'); const v = await m.applySetting(a.setting); return { setting: a.setting, now: v }; } },
    { name: 'get_language', annotations: ro,
      description: 'The interface language (en, es or de) and the ones available. The language is changed in the page (it reloads the page), not by a tool.',
      inputSchema: obj(),
      execute: async () => ({ language: lang, available: LANGS.map(x => x[0]) }) },
    { name: 'get_context_actions', annotations: ro,
      description: 'The actions the right-click menu offers for a thing (an element, room or device id), or for empty ground and sky when id is left out. Returns their ids and labels (in the page language) and whether each is disabled.',
      inputSchema: obj({ id: { type: 'string' } }),
      execute: async a => { const m = await import('./contextmenu.js'); const guid = a.id && !app.nodeByGuid.has(a.id) ? ((app.graph.nodes.find(n => n.l === a.id) || {}).n || a.id) : a.id; const items = m.itemsFor(a.id ? { id: guid } : null); return { id: a.id || null, actions: items.filter(x => !x.sep).map(x => ({ id: x.id, label: x.label, heading: !!x.heading, disabled: x.disabled || false })) }; } },
  ];
}
