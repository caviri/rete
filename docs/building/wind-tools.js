// The WebMCP tools and the ready queries of the wind simulation. Small on purpose: this module is imported at boot (webmcp-modules.js delegatedTools) and loads the simulation (wind.js) only
// when a tool is called, so the page with the layer off pays for none of it. Tools: run_wind, get_wind, get_wind_cp, get_wind_pressures, probe_wind, set_wind_view.
// Same conventions as the other tools: results are JSON of a few KB, in English, errors say what to do. The ready queries are in examples.js (cross-graph, ids cross.wind-*). Everything is SIMULATED (a coarse illustrative large-eddy-style run).
import { app } from './app.js';
import { t } from './i18n.js';
import './analysis-graph.js';   // app.analysis exists from boot (a small module: it fetches and builds nothing until a query asks)

const round = (o, d = 3) => { if (typeof o === 'number') return Number.isFinite(o) ? +o.toFixed(d) : o; if (Array.isArray(o)) return o.map(x => round(x, d)); if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v, d)])); return o; };
const brief = (o, max = 15000) => { const s = JSON.stringify(o); if (s.length <= max) return o; return { truncated: true, note: 'The answer was cut at ' + max + ' characters.', head: s.slice(0, max) }; };
const load = async () => { if (!app.houseBox) throw new Error('The house is not loaded yet.'); return (await import('./wind.js')).initWind(); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function windTools() {
  const ro = { readOnlyHint: true };
  const obj = (properties, required) => ({ type: 'object', properties: properties || {}, required: required || [], additionalProperties: false });
  return [
    { name: 'run_wind',
      description: 'Run the wind simulation round the house (SIMULATED: a coarse lattice Boltzmann large-eddy-style flow at a low effective Reynolds number, a pattern of the flow and relative pressures, not a wind-engineering assessment). Without arguments it follows the weather source of the page (speed at 10 m and the direction the wind comes FROM, degrees clockwise from true north). speed (m/s) and fromDeg set the wind by hand; quality low (0.8 m cells), medium (0.5 m) or high (0.4 m); roughness is the roughness length z0 in metres (default 0.3). With wait true (the default) the call waits up to maxSeconds (default 240) for the run to finish; otherwise it returns at once and get_wind shows the progress. The layer is off until this is called: the house is drawn as before.',
      inputSchema: obj({ speed: { type: 'number', minimum: 0, maximum: 45 }, fromDeg: { type: 'number', minimum: 0, maximum: 360 }, follow: { type: 'boolean' }, quality: { type: 'string', enum: ['low', 'medium', 'high'] }, roughness: { type: 'number', minimum: 0.005, maximum: 2 }, wait: { type: 'boolean' }, maxSeconds: { type: 'number', minimum: 5, maximum: 1200 }, show: { type: 'boolean', description: 'Open the Wind pane.' } }),
      execute: async a => {
        a = a || {}; const w = await load(); if (a.show !== false && app.shell && app.shell.openSide) { try { app.shell.openSide('wind'); } catch { /* the rail is not there */ } }
        w.start({ speed: a.speed, fromDeg: a.fromDeg, follow: a.follow, quality: a.quality, z0: a.roughness });
        if (a.wait !== false) { const ms = (a.maxSeconds || 240) * 1000; await Promise.race([w.finished(), sleep(ms)]); }
        const s = w.summary(); return brief(round({ status: s.status, conditions: s.conditions, method: s.method && { cellSizeM: s.method.cellSizeM, grid: s.method.grid, timeStepS: s.method.timeStepS, effectiveReynolds: s.method.effectiveReynolds, msPerStep: s.method.msPerStep, memoryBytes: s.method.memoryBytes }, progress: s.progress, reference: s.reference, headline: headline(w), error: s.error }));
      } },
    { name: 'get_wind', annotations: ro,
      description: 'The wind simulation: its state and progress, the parameters it ran with (wind speed and direction with where they came from, roughness, cell size, grid, time step, steps, averaging window, effective Reynolds number), the reference wind at the height of the house, and the results per facade, roof plane and window (mean pressure coefficient Cp and mean pressure in Pa), the strongest wind at 1.5 m in the garden. SIMULATED. Says so when no run has been made.',
      inputSchema: obj({ full: { type: 'boolean', description: 'Include every house element with its Cp.' } }),
      execute: async a => { const w = await load(), s = w.summary(); if (!s.ran) return { status: s.status, ran: false, message: 'No wind simulation has been run. Call run_wind.' }; if (!(a && a.full) && s.results) { const r = { ...s.results }; delete r.elements; s.results = r; } return brief(round(s)); } },
    { name: 'get_wind_cp', annotations: ro,
      description: 'The mean pressure coefficient Cp and the mean pressure (Pa) of one surface of the house in the last wind run: id is an element id (a window, a door, a wall, a slab: see list_elements or get_wind), or a surface key from get_wind (facade:0, roof:2 ...). Cp is relative to the free stream and the dynamic pressure of the wind at the height of the house.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      execute: async a => { const w = await load(), R = w.results(); if (!R.available) throw new Error('There is no wind result yet (status ' + R.status + '). Call run_wind first.'); const id = String(a.id), all = [...R.facades, ...R.roofPlanes, ...R.windows, ...R.doors, ...R.undersides, ...R.elements.map(e => ({ ...e, key: e.id }))]; const g = all.find(x => x.id === id || x.key === id) || all.find(x => String(x.label).toLowerCase() === id.toLowerCase()); if (!g) throw new Error('No surface "' + id + '". Use get_wind to list them.'); return round({ id: g.id || g.key, kind: g.kind, label: g.label, meanCp: g.meanCp, minCp: g.minCp, maxCp: g.maxCp, meanPressurePa: g.meanPressurePa, areaM2: g.areaM2, referenceDynamicPressurePa: R.reference.dynamicPressurePa, referenceHeightM: R.reference.heightM, averaged: R.averaged, simulated: true }); } },
    { name: 'get_wind_pressures', annotations: ro,
      description: 'The wind load on the surfaces of the house for another model to use (the structural analysis, the air model): the mean pressure of each facade, roof plane, window and door in Pa, relative to the free stream, with the reference dynamic pressure and its height. SIMULATED and relative to the page\'s coarse run.',
      inputSchema: obj({ elements: { type: 'boolean', description: 'Also every house element.' } }),
      execute: async a => { const w = await load(), p = w.pressures(); if (!(a && a.elements)) delete p.elements; return brief(round(p)); } },
    { name: 'probe_wind', annotations: ro,
      description: 'Read the wind field of the last run at a point of the model (x, y, z in metres, the page\'s model frame): speed, the direction it comes FROM (true bearing), vertical speed, pressure in Pa, Cp and the speed against the undisturbed wind at that height.',
      inputSchema: obj({ x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, ['x', 'y', 'z']),
      execute: async a => { const w = await load(); if (!w.state().available) throw new Error('There is no wind field yet. Call run_wind first.'); return round(w.probe([a.x, a.y, a.z]) || { inside: false }); } },
    { name: 'set_wind_view', description: 'What the wind layer draws once a field exists: skin (pressure on the house), streamlines, tracers, plane (off, horizontal, along, across), planePos 0 to 1, planeQuantity (speed, ratio, cp), arrows, pedestrian (the garden at 1.5 m), pedQuantity (speed, ratio), box. Returns the settings.',
      inputSchema: obj({ skin: { type: 'boolean' }, streamlines: { type: 'boolean' }, tracers: { type: 'boolean' }, plane: { type: 'string', enum: ['off', 'horizontal', 'along', 'across'] }, planePos: { type: 'number', minimum: 0, maximum: 1 }, planeQuantity: { type: 'string', enum: ['speed', 'ratio', 'cp'] }, arrows: { type: 'boolean' }, pedestrian: { type: 'boolean' }, pedQuantity: { type: 'string', enum: ['speed', 'ratio'] }, box: { type: 'boolean' } }),
      execute: async a => { const w = await load(); return w.show(a && Object.keys(a).length ? a : undefined); } },
  ];
}
function headline(w) { const R = w.results(); if (!R.available) return null; const f = R.facades.slice().sort((a, b) => b.meanCp - a.meanCp), o = {}; if (f.length) { o.mostPressedFacade = { label: f[0].label, meanCp: f[0].meanCp }; o.mostSuctionFacade = { label: f[f.length - 1].label, meanCp: f[f.length - 1].meanCp }; } if (R.roofPlanes.length) o.roofMeanCp = R.roofPlanes.reduce((s, g) => s + g.meanCp * g.areaM2, 0) / R.roofPlanes.reduce((s, g) => s + g.areaM2, 0); if (R.pedestrian) o.strongestGardenWindMs = R.pedestrian.maxSpeedMs; return o; }
