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
  const materials = async () => { if (!(app.systems && app.systems.materials)) throw new Error('This page has no materials section: the services file is older than 2026-11-30.'); return app.loadMaterials(); };
  return [
    // ---- materials (the services file of 2026-11-30): the material list, build-ups, bill of quantities, purchase list. Typical values, designed build-ups, no prices.
    { name: 'list_materials', annotations: ro,
      description: 'The materials of the house (about 54, in 15 categories): id, name, category, whether the IFC names it or it is designed, density, conductivity, strength class, its mass in the house and how many elements use it. Typical textbook values, not product data. Filter by category id, a text, or fromIfc.',
      inputSchema: obj({ category: { type: 'string', description: 'A category id, for example concrete, timber, insulation, roofing.' }, query: { type: 'string' }, fromIfc: { type: 'boolean' } }),
      execute: async a => { const u = await materials(); return { categories: u.api.categories(), materials: u.api.listMaterials(a || {}) }; } },
    { name: 'get_material', annotations: ro,
      description: 'One material with all its properties (value, unit, source class standardTypical / assumption / fromIfc, range), the build-ups it is in, its quantities in the house and its purchase lines. The id (mat-...) or a name.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      execute: async a => { const u = await materials(); return u.api.getMaterial(String(a.id)); } },
    { name: 'list_buildups', annotations: ro,
      description: 'The constructions of the house (wall, floors, roof, window, doors, chimney, plinth): layers, thickness, the computed and the declared U-value with the deviation, and how many elements use each.',
      inputSchema: obj(), execute: async () => { const u = await materials(); return { buildUps: u.api.listBuildUps() }; } },
    { name: 'get_buildup', annotations: ro,
      description: 'One build-up (an id such as bu-wall-ext, a name, or the id of an element): its layers from outside to inside with material, thickness, function and conductivity, the U-values, the note, and for the exterior wall and the roof the steady-state temperature through the layers for an inside and an outside temperature (defaults: the page\'s). Typical values.',
      inputSchema: obj({ id: { type: 'string' }, insideC: { type: 'number' }, outsideC: { type: 'number' }, show: { type: 'boolean', description: 'Open it in the Materials sheet. Default false.' } }, ['id']),
      execute: async a => { const u = await materials(); const r = u.api.getBuildUp(String(a.id), a); if (a.show) u.openSheet('buildups', r.id); return r; } },
    { name: 'get_quantities', annotations: ro,
      description: 'The bill of quantities: volume, area, length, count and mass summed by material, for the whole house or one material or category. Computed from the IFC geometry and the design; each line states its basis. Fetches the quantity lines on first use.',
      inputSchema: obj({ material: { type: 'string' }, category: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 60 } }),
      execute: async a => { const u = await materials(); return u.api.getQuantities(a || {}); } },
    { name: 'get_purchase_list', annotations: ro,
      description: 'The purchase list (about 180 lines): item, material, unit, net quantity, waste %, quantity to order (rounded up to whole packs) and the pack. Quantities only, there are no prices. Filter by trade (concrete, masonry, roof, timber, insulation, finishes, doors, electrical, plumbing, pv, flue) or a text; waste is a what-if factor on the waste percentages (default 1) and round false skips the whole packs.',
      inputSchema: obj({ trade: { type: 'string' }, query: { type: 'string' }, waste: { type: 'number', minimum: 0, maximum: 5 }, round: { type: 'boolean' } }),
      execute: async a => { const u = await materials(); return u.api.getPurchaseList(a || {}); } },
    // ---- the terminal, the instruments of first person, scenarios and the state graph
    { name: 'run_terminal_command',
      description: 'Run one line of the Terminal tab (the same commands as the tools: type "help"). Returns whether it worked, the text it printed and any data. Commands that change the page do so, as they do for a person.',
      inputSchema: obj({ line: { type: 'string', maxLength: 2000 } }, ['line']),
      execute: async a => { if (!app.terminal) throw new Error('The terminal is not loaded.'); const r = await app.terminal.run(String(a.line)); let data = null; try { data = r.data === undefined ? null : JSON.parse(JSON.stringify(r.data)); } catch { data = null; } if (data != null && JSON.stringify(data).length > 12000) data = { truncated: true }; return { ok: !!r.ok, output: String(r.output == null ? '' : r.output).slice(0, 6000), data }; } },
    { name: 'list_instruments', annotations: ro,
      description: 'The hotbar instruments of first person (hand, infrared thermometer, air quality, laser distance, multimeter, wall scanner, lux meter, simulated Geiger counter, flashlight, ...): id, name, slot page, and the one selected. The Geiger counter and the weather station are simulated. Loads first person on first use.',
      inputSchema: obj(), execute: async () => { await app.loadWalk(); const T = app.tools; return { selected: T.selected(), visible: T.visible(), instruments: T.list().map(x => ({ id: x.id, name: (x.labels && x.labels.en) || x.name || x.id, page: x.page || 1 })) }; } },
    { name: 'select_instrument',
      description: 'Put an instrument in the hand (an id from list_instruments).',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      execute: async a => { await app.loadWalk(); const T = app.tools; if (!T.list().some(x => x.id === a.id)) throw new Error('No instrument "' + a.id + '". Use list_instruments.'); T.select(String(a.id)); return { selected: T.selected(), visible: T.visible() }; } },
    { name: 'take_measurement',
      description: 'Take a reading with the instrument in the hand at the crosshair, as a click does: it is logged, listed in get_measurements and marked in the 3D view. Needs first person (call walk first); the reading is the model\'s, the Geiger counter is simulated.',
      inputSchema: obj({ id: { type: 'string', description: 'Select this instrument first (optional).' } }),
      execute: async a => { await app.loadWalk(); const T = app.tools; if (a && a.id) T.select(String(a.id)); if (!T.visible()) throw new Error('The instruments are in first person: call the walk tool first.'); const r = T.use(); if (!r) throw new Error('Nothing to measure here, or the hand is empty.'); return r.partial ? { partial: true, note: r.note } : { tool: r.tool, value: r.value, unit: r.unit, text: r.text, thing: r.thing, room: r.room, where: r.where }; } },
    { name: 'get_measurements', annotations: ro,
      description: 'The measurements taken with the instruments in this session (value, unit, text, where).',
      inputSchema: obj({ clear: { type: 'boolean', description: 'Remove the markers and the list afterwards.' } }),
      execute: async a => { await app.loadWalk(); const T = app.tools, m = T.measurements().map(x => ({ n: x.n, tool: x.tool, value: x.value, unit: x.unit, text: x.text, thing: x.thing, room: x.room, where: x.where })); if (a && a.clear) T.clearMeasurements(); return { count: m.length, measurements: m }; } },
    { name: 'set_flying',
      description: 'Fly (true) or land (false) in first person: no gravity, up and down with the keys; the page lands on the right storey. Needs first person.',
      inputSchema: obj({ on: { type: 'boolean' } }, ['on']),
      execute: async a => { await app.loadWalk(); if (!app.walk.active) throw new Error('Flying is a first person mode: call the walk tool first.'); const m = await import('./walk.js'); return { flying: !!m.setFlying(!!a.on) }; } },
    { name: 'preview_scenario',
      description: 'Tint what a scenario (a built-in or your own id from list_scenarios) would change and affect, without changing any state. Returns the counts; clear_preview: true removes the tint.',
      inputSchema: obj({ id: { type: 'string' }, clear_preview: { type: 'boolean' } }, ['id']),
      execute: async a => { if (!app.scenarios) throw new Error('The scenarios need the services layer.'); if (a.clear_preview) { app.scenarios.clearPreview(); return { cleared: true }; } const r = await app.scenarios.preview(String(a.id)); return { id: a.id, changed: r.changed.length, affected: r.affected.length, affectedRuns: r.affectedRuns.length }; } },
    { name: 'check_expectations', annotations: ro,
      description: 'Check the SHACL expectations of a scenario against the state it produces: conforms or not, how many violations, and the first ones. A scenario without expectations is skipped.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      execute: async a => { if (!app.scenarios) throw new Error('The scenarios need the services layer.'); const r = await app.scenarios.expect(String(a.id)); return { id: a.id, skipped: !!r.skipped, conforms: r.conforms, count: r.count, violations: (r.violations || []).slice(0, 10).map(v => ({ focus: v.id || v.focusNode || null, message: v.message || v.resultMessage || null })) }; } },
    { name: 'query_state_graph', annotations: ro,
      description: 'The state graph of a scenario: how many triples describe the house in that scenario, and the first ones, so a SPARQL or SHACL question can be asked of the state.',
      inputSchema: obj({ id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['id']),
      execute: async a => { if (!app.scenarios) throw new Error('The scenarios need the services layer.'); const g = await app.scenarios.stateGraph(String(a.id)); const text = String((g && (g.text || g.nt)) || ''), lines = text.split('\n').filter(Boolean); return { id: a.id, triples: g && g.triples != null ? g.triples : lines.length, sample: lines.slice(0, a.limit || 40) }; } },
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
      description: 'Change what-if parameters of the energy model (the keys of get_energy_params): strings, batteryScale, tariff (flat|tou), persons, treesShade, houseRays, useThermal, date, skyView, wiring, stringing, mpptGlobal, mpptWindow, mpptCurrentLimit, treeHeightM, optimiserEta, microEta, microLimitW, prices. The Energy tab and the next run use them. reset: true puts the defaults back first. Returns the parameters now.',
      inputSchema: obj({ params: { type: 'object', description: 'Any of the keys listed in the description.', properties: { wiring: { type: 'string' }, stringing: { type: 'string' }, treesShade: { type: 'boolean' }, treeHeightM: { type: ['number', 'null'] }, mpptGlobal: { type: 'boolean' }, mpptWindow: { type: 'boolean' }, mpptCurrentLimit: { type: 'boolean' }, batteryScale: { type: 'number' }, tariff: { type: 'string' }, persons: { type: 'number' } } }, reset: { type: 'boolean' } }),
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
    // ---- the homemade CO2 monitor kit of the 2026-12-04 data (kit.js)
    { name: 'get_kit', annotations: ro,
      description: 'The homemade CO2 monitor kit on the side table next to the wood stove in the living room (a designed, homemade example that is not part of the house controls): its parts, the 30 pins, the 12 wires (colour, from pin, to pin), the thresholds (green below 800 ppm, amber 800 to 1200, red above), the firmware source text, the CO2 of the living room now, whether the kit has power, and which LED is lit. Set the living room CO2 with set_value (variable room-co2) to see the LED change; trip RCD 1 and the kit is dark. Pass firmware: false to leave the source text out.',
      inputSchema: obj({ firmware: { type: 'boolean', description: 'Include the firmware source text. Default true.' } }),
      execute: async a => { if (!app.kit) throw new Error('This page has no CO2 kit: the services file is older than 2026-12-04.'); return app.kit.describe({ firmware: !a || a.firmware !== false }); } },
    // ---- air and acoustics (air.js, acoustics.js; the services file of 2026-12-04): SIMULATED simple models
    { name: 'get_air', annotations: ro,
      description: 'The air model (SIMULATED, a simple multi-zone model, not a flow simulation): CO2 in ppm, air changes per hour and the flows in m3/h of each room, the flows through each open or tilted opening and between rooms (direction, what drives it: wind, stack or both), the wind it uses (speed m/s and the direction it comes from, degrees from true north) and the formulas in words. Needs the services file of 2026-12-04.',
      inputSchema: obj(),
      execute: async () => { if (!app.air) throw new Error('This page has no air model: the services file is older than 2026-12-04 (no air section).'); return round({ simulated: true, wind: app.air.wind(), ...app.air.state(), flows: app.air.flows().filter(f => f.m3h > 0.05 || f.singleSidedExchangeM3h > 0), formulas: app.air.formulas() }); } },
    { name: 'run_air',
      description: 'Advance the air model by some minutes with the CURRENT states of the windows, doors, people (room-occupancy), hood, ventilation unit and weather, without moving the page clock, and return the CO2 of every room afterwards. Simulated.',
      inputSchema: obj({ minutes: { type: 'number', minimum: 0.1, maximum: 1440, description: 'Minutes to advance. Default 10.' } }),
      execute: async a => { if (!app.air) throw new Error('This page has no air model: the services file is older than 2026-12-04 (no air section).'); const m = a && a.minutes != null ? +a.minutes : 10; const s = app.air.step(m * 60); return round({ simulated: true, minutes: m, wind: app.air.wind(), rooms: Object.fromEntries(Object.entries(s.rooms).map(([g, r]) => [g, { name: r.name, co2Ppm: r.co2Ppm, airChangePerHour: r.airChangePerHour }])) }); } },
    { name: 'get_acoustics', annotations: ro,
      description: 'Room acoustics (SIMULATED, textbook formulas with typical values): per room the reverberation time at 500 Hz and 1 kHz by Sabine (with the data design values, the word dry / normal / echoing and the absorption area), the sound level in dB(A) now (null when no source is on and none is next door) and what makes it, the sound sources with their mode and power level, and the formulas and what is ignored. Needs the services file of 2026-12-04.',
      inputSchema: obj(),
      execute: async () => { if (!app.acoustics) throw new Error('This page has no acoustics model: the services file is older than 2026-12-04 (no acoustics section).'); return round({ simulated: true, rooms: app.acoustics.rooms(), sources: app.acoustics.sources(), words: app.acoustics.words, formulas: app.acoustics.formulas() }); } },
    { name: 'get_sound_between', annotations: ro,
      description: 'Two rooms: the separating elements between them (walls, floors, doors by their state, open boundaries) with their sound reduction Rw, the effective Rw, and the level difference D = Rw_eff + 10 log10(A_receiving / S) from the first room into the second and back. Simulated. Rooms by name or id from get_acoustics.',
      inputSchema: obj({ roomA: { type: 'string' }, roomB: { type: 'string' } }, ['roomA', 'roomB']),
      execute: async a => { if (!app.acoustics) throw new Error('This page has no acoustics model: the services file is older than 2026-12-04 (no acoustics section).'); return round({ simulated: true, ...app.acoustics.between(String(a.roomA), String(a.roomB)) }); } },
    // ---- the garden of the land data 2026-12-04 (land.js garden(), facade.js items()): everything on the plot and hanging on the house besides the trees; designed, typical
    { name: 'list_garden', annotations: ro,
      description: 'The garden and the decoration of the outside of the house from the land data (designed, typical, not a survey): the fence, rocks, shrubs outside the plot, patches, the stone path, the terrace deck, table, chairs, parasol, pots, planters, lamps, the sundial, the flag, the weathervane and what hangs on the house (shutters, flower boxes, number plate and more). Per kind: how many; with kind: every item of that kind with its id, label, 3D box (x0 y0 z0 x1 y1 z1, metres, house frame), the house element it is attached to and what it stands on. kind "backdrop" says what stays page scenery on purpose.',
      inputSchema: obj({ kind: { type: 'string', description: 'One kind, for example shutter, flowerbox, rock, fence-section, stone, deck, table, chair, lamp, flag, weathervane, number, pot, planter, shrub. Without it: the counts by kind.' } }),
      execute: async a => {
        const g = app.land && app.land.garden && app.land.garden(); if (!g) throw new Error('This page has no garden data: the land file is not there or older than 2026-12-04 (no garden section), so the page draws its own layout.');
        if (a && a.kind === 'backdrop') return { backdrop: g.backdrop, note: 'These stay page scenery on purpose: not in the graph, no position or size.' };
        if (!a || !a.kind) return { count: g.items.length, kinds: g.kinds, fence: { sections: g.fence.sections, lengthM: g.fence.lengthM, gate: g.fence.gate }, drawnByServices: g.drawnByServices, backdrop: { farTrees: g.backdrop.far_trees, birds: g.backdrop.birds, fireflies: g.backdrop.fireflies }, version: g.version, designed: true };
        const l = g.items.filter(i => i.kind === a.kind); if (!l.length) throw new Error('No garden items of kind "' + a.kind + '". Kinds: ' + Object.keys(g.kinds).join(', ') + '.');
        return round({ kind: a.kind, count: l.length, items: l.map(i => ({ id: i.id, label: text(i.labels), box: i.box, host: i.host || null, of: i.of || null, cover: i.cover, plotPosition: i.plotPosition })) });
      } },
    { name: 'get_garden_item', annotations: ro,
      description: 'One item of the garden data by its id (from list_garden, for example shutter:EG-Fenster-3, rock:07, deck, flag): kind, labels in the three languages, size, 3D box, the house element it is attached to, what it stands on (cover, soil, terrain height), the plot position, the nearest tree, the distance to the pool, the nearest buried run and whether it stands over one. Designed, typical values; the number plate "12" is invented.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      execute: async a => {
        const g = app.land && app.land.garden && app.land.garden(); if (!g) throw new Error('This page has no garden data: the land file is not there or older than 2026-12-04.');
        const i = g.byId[String(a.id)]; if (!i) throw new Error('No garden item "' + a.id + '". Use list_garden.');
        const { stems, stone, ...rest } = i; return round({ ...rest, stems: stems ? stems.length : undefined, stoneVertices: stone ? stone.verts.length : undefined, designed: true });
      } },
    // ---- the guided tour (tour.js, loaded on first use)
    { name: 'start_tour',
      description: 'Start the guided tour of the basics: about eight steps in which the page moves the point of view, sets what the step is about (the evening sun, x-ray, a tripped RCD, a ready query, rain, first person in the living room) and shows a short card. The person closes it with Esc or Close and the page is put back as it was. Optionally start at step (0-based). Returns the tour state and the steps.',
      inputSchema: obj({ step: { type: 'integer', minimum: 0, description: 'Step to start at. Default 0.' } }),
      execute: async a => { const m = await import('./tour.js'), tour = m.initTour(); if (!tour.state().active) await tour.start(); if (a && a.step) await tour.goTo(a.step); return { ...tour.state(), available: tour.steps() }; } },
    { name: 'get_tour', annotations: ro,
      description: 'The state of the guided tour (active, step 0-based or -1, number of steps, step id) and its steps (id, title, text) in the page language. The tour is started with start_tour.',
      inputSchema: obj(),
      execute: async () => { const m = await import('./tour.js'), tour = m.initTour(); return { ...tour.state(), available: tour.steps() }; } },
  ];
}
