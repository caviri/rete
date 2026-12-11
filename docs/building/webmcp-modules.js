// WebMCP tools of the modules that came after the first feature set: photos, the session graph, the swimming pool, the land, the placed instruments, and (by
// delegation) the signals and the year overview, which keep their own tool arrays next to the code they call.
// Same conventions as webmcp-features.js: a tool for a layer that is not there throws a message that says so; results are JSON of a few KB, in English.
import { app } from './app.js';

const r2 = v => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
const round = o => { if (Array.isArray(o)) return o.map(round); if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v)])); return r2(o); };
const brief = (o, max = 12000) => { let s = JSON.stringify(o); if (s.length <= max) return o; return { truncated: true, note: 'The answer was cut at ' + max + ' characters.', head: s.slice(0, max) }; };

function visionAnswer() {
  const v = app.vision, on = v.active(), L = on ? v.legend() : null;
  return round({ mode: v.mode(), modes: v.modes(), legend: L && { label: L.label, unit: L.unit, tag: L.tag, range: L.range, auto: L.auto, locked: L.locked, ticks: L.ticks, bands: L.bands, palette: L.palette, note: L.note },
    rooms: on ? v.values() : [], storey: v.storey(), storeys: v.storeys(), explode: v.explode(), scanlines: v.fx().scan, simulated: L ? L.tag === 'simulated' : null, cost: on ? v.info().cost : null });
}

export function moduleTools() {
  const ro = { readOnlyHint: true };
  const obj = (properties, required) => ({ type: 'object', properties: properties || {}, required: required || [], additionalProperties: false });
  const photos = () => { if (!app.photos) throw new Error('The camera is not started yet (the page is still loading).'); return app.photos; };
  const pool = () => { if (!app.pool) throw new Error('This page has no swimming pool: the services file has no pool section.'); return app.pool; };
  const drain = () => { if (!app.poolDrain) throw new Error('This page has no pool draining plant: the services file is older than 2026-12-07.'); return app.poolDrain; };
  const gas = () => { if (!app.gas) throw new Error('This page has no gas installation: the services file is older than 2026-12-01.'); return app.gas; };
  const land = () => { if (!app.land) throw new Error('This page has no land layer: the land file is not there, the ground is flat.'); return app.land; };
  const session = () => { if (!app.session) throw new Error('The session graph is not loaded.'); return app.session; };
  const tools = () => { if (!app.tools || !app.tools.place) throw new Error('The instruments are loaded with first person: call the walk tool first.'); return app.tools; };
  const photoRef = async id => { const l = await photos().list(); const n = Number(id); const r = Number.isInteger(n) && String(n) === String(id) ? l[n - 1] : l.find(x => x.id === id || x.name === id); if (!r) throw new Error('No picture "' + id + '". Use list_photos (a number counts from 1, or an id or a name).'); return r; };
  return [
    // ---- photos: the camera of the 3D view; nothing is uploaded
    { name: 'take_photo',
      description: 'Take a picture of the 3D view as it is now (the date, time, camera, layers and weather are kept with it, in this browser only) and return its id, name and size. Options: name, size 1 or 2 (2 = twice the pixels), ratio asis, 4:3, 16:9 or 1:1, labels (room names in the picture).',
      inputSchema: obj({ name: { type: 'string', maxLength: 80 }, size: { type: 'integer', enum: [1, 2] }, ratio: { type: 'string', enum: ['asis', '4:3', '16:9', '1:1'] }, labels: { type: 'boolean' } }),
      execute: async a => { const p = await photos().take({ ...(a || {}), source: 'agent', silent: false }); return { id: p.id, name: p.name, width: p.width, height: p.height, taken: p.taken, meta: p.meta ? { date: p.meta.simDate, time: p.meta.simTime, room: p.meta.roomName, mode: p.meta.mode } : null }; } },
    { name: 'list_photos', annotations: ro,
      description: 'The pictures kept in this browser: number (from 1), id, name, size, when taken and the room, and the storage used. Pictures never leave the browser.',
      inputSchema: obj(),
      execute: async () => { const P = photos(), l = await P.list(), s = await P.stats(); return { count: l.length, storage: { bytes: s.bytes, maxCount: s.maxCount, maxBytes: s.maxBytes, persistent: s.persistent }, photos: l.slice(0, 60).map((r, i) => ({ n: i + 1, id: r.id, name: r.name, width: r.width, height: r.height, taken: r.taken, room: (r.meta && r.meta.roomName) || null })) }; } },
    { name: 'annotate_photo',
      description: 'Draw on a picture: shapes in picture pixels: {type: arrow|line|rect|ellipse|text|callout|blur, from/to [x,y] for arrow and line; x, y, w, h for the boxes; x, y, text for text; x, y, n, note for a numbered callout; color, width}. The picture keeps them (the original stays under them).',
      inputSchema: obj({ id: { type: 'string', description: 'A number from list_photos (from 1), an id or a name.' }, shapes: { type: 'array', items: { type: 'object' }, maxItems: 40 } }, ['id', 'shapes']),
      execute: async a => { const r = await photoRef(a.id); const n = await photos().addShapes(r.id, a.shapes); return { id: r.id, name: r.name, objects: n }; } },
    { name: 'export_photo',
      description: 'Save a picture as a PNG download (annotations on by default; caption true adds the date, room and weather as a line). Returns the file size. The browser may ask where to save it.',
      inputSchema: obj({ id: { type: 'string' }, annotated: { type: 'boolean' }, caption: { type: 'boolean' } }, ['id']),
      execute: async a => { const r = await photoRef(a.id); const b = await photos().export(r.id, { annotated: a.annotated !== false, caption: !!a.caption, download: true }); return { id: r.id, name: r.name, bytes: b.size, type: b.type }; } },
    // ---- the session graph
    { name: 'get_session_stats', annotations: ro,
      description: 'The session graph: what the page computed (sun, thermal day, energy day, the weather used, live state, measurements) as triples, built when asked. Says whether it is built, stale, how many triples and observations, and its parts. build: true builds or rebuilds it first.',
      inputSchema: obj({ build: { type: 'boolean' } }),
      execute: async a => { const S = session(); if (a && a.build) await S.rebuild(); const s = S.stats(); return s.built ? round({ built: true, dirty: S.dirty(), why: s.why, triples: s.triples, observations: s.observations, bytes: s.bytes, buildMs: s.buildMs, date: s.date, parts: s.parts, counts: s.counts }) : { built: false, note: 'Not built yet: pass build true, or run a query on it.' }; } },
    { name: 'query_session', annotations: ro,
      description: 'Run a SPARQL SELECT or ASK on the session graph (built first if needed). Prefixes sx:, ses: and wx: are NOT added: write the PREFIX lines (see get_session_stats / the Queries panel, category Session). Returns the engine\'s variables and rows (first 200).',
      inputSchema: obj({ query: { type: 'string', maxLength: 6000 } }, ['query']),
      execute: async a => { const j = await session().query(String(a.query)); return brief({ kind: j.kind, vars: j.vars, boolean: j.boolean, rows: j.rows ? j.rows.slice(0, 200) : undefined, rowCount: j.rows ? j.rows.length : undefined, ms: j.ms }); } },
    { name: 'get_session_inputs', annotations: ro,
      description: 'The external inputs of the page\'s models as the session graph lists them (parameters, weather drivers, states set from outside, the active scenario, datasets, model constants): scope, key, value, default and whether it differs from the default. changedOnly: true lists only the changed ones (none on a fresh page). Builds the graph first if it is not built or is stale.',
      inputSchema: obj({ changedOnly: { type: 'boolean' }, scope: { type: 'string', description: 'One scope only: energy, weather, thermal, pool, signals, land, site, time, datasets, drivers, states, scenario, constants.' } }),
      execute: async a => { const S = session(); await S.graph(); let list = S.inputs(); if (a && a.changedOnly) list = list.filter(x => x.changed); if (a && a.scope) list = list.filter(x => x.scope === a.scope); const txt = v => (v == null ? v : typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 60));   // compact, so the whole list (about 150 inputs) stays under the tools' answer size
        return round({ count: list.length, inputs: list.slice(0, 200).map(x => ({ scope: x.scope, key: String(x.key).slice(0, 60), value: txt(x.value), default: txt(x.def), changed: x.changed })) }); } },
    { name: 'explain_result', annotations: ro,
      description: 'What a number of the session graph depends on: give the IRI of an observation (for example https://w3id.org/rete/cad/fzk-haus/ses/obs-energy-total-bill, or one from query_session) and get the run that produced it and every input that run read, with their values.',
      inputSchema: obj({ iri: { type: 'string', maxLength: 400 } }, ['iri']),
      execute: async a => { const S = session(); const iri = String(a.iri).replace(/^<|>$/g, ''); if (!/^https?:\/\//.test(iri)) throw new Error('Give a full IRI (https://...), without angle brackets or with them.'); const r = await S.explain(iri); if (!r.inputs.length) throw new Error('Nothing in the session graph says how ' + iri + ' was made: is it an observation of the session graph (query_session lists them)?');
        // compact rows (the label, the value as text, the scope): the bill reads about a hundred inputs and the answer has to stay under the tools' size
        const lit = x => String(x == null ? '' : x).replace(/^"|"(\^\^.*|@\w+)?$/g, '').slice(0, 80), rows = r.inputs.map(x => ({ input: lit(x.label), value: lit(x.value), scope: lit(x.scope) }));
        return { iri, runs: [...new Set(r.inputs.map(x => String(x.run).replace(/^<|>$/g, '')))], count: rows.length, inputs: rows.slice(0, 160) }; } },
    { name: 'download_session',
      description: 'Download the session graph as N-Triples (kind nt) or as a .rete file (kind rete). Builds it first if it was not. Returns the file name and size.',
      inputSchema: obj({ kind: { type: 'string', enum: ['nt', 'rete'] } }),
      execute: async a => { const S = session(); await S.graph(); return S.download(a && a.kind === 'rete' ? 'rete' : 'nt'); } },
    // ---- the swimming pool (simulated)
    { name: 'get_pool_state', annotations: ro,
      description: 'The swimming pool now (SIMULATED on the weather source: not measured): water temperature, level, pH, redox, filter pressure, cover, valve, heat pump, today\'s heat and electricity, and the settings. Needs a weather source on.',
      inputSchema: obj(),
      execute: async () => { const P = pool(), s = P.state(); if (!s) throw new Error('The pool model needs a weather source: set_weather_source tmy or y2025 first.'); return round({ ...s, simulated: true }); } },
    { name: 'set_pool',
      description: 'Change a pool setting: pump auto|on|off, heatPump auto|on|off, setPoint (C), cover auto|open|closed, valve (multiport position), lights auto|on|off, autoFill true|false, season season|all|off. Returns the settings now.',
      inputSchema: obj({ settings: { type: 'object', properties: { pump: { type: 'string' }, heatPump: { type: 'string' }, setPoint: { type: 'number' }, cover: { type: 'string' }, valve: { type: 'string' }, lights: { type: 'string' }, autoFill: { type: 'boolean' }, season: { type: 'string' } }, additionalProperties: false } }, ['settings']),
      execute: async a => { const P = pool(); const r = P.set(a.settings || {}); return { settings: r && typeof r === 'object' ? r : P.settings() }; } },
    { name: 'run_pool_day', annotations: ro,
      description: 'Simulate one day of the pool with the current settings (nothing in the page changes): water temperature in and out, evaporation, make-up water, heat flows and the electricity of the heat pump, pump, dosing, lights and cover. date is YYYY-MM-DD, default the sun clock\'s.',
      inputSchema: obj({ date: { type: 'string' } }),
      execute: async a => { const P = pool(); if (!P.available()) throw new Error('The pool model needs a weather source: set_weather_source tmy or y2025 first.'); const r = P.day(a && a.date); return brief(round({ simulated: true, ...r })); } },
    { name: 'pool_backwash',
      description: 'Backwash the pool filter (3 minutes backwash, 1 minute rinse in model time; the page clock is moved on if it is not running). Returns the pool state.',
      inputSchema: obj(),
      execute: async () => { const P = pool(); P.backwash(); return round({ ...P.state(), simulated: true }); } },
    // ---- the land (designed and typical)
    { name: 'get_land_at',
      description: 'What the land layer says at a point of the plot (x, y in metres, the house frame): the ground height, the kind of ground (cover), the soil with its rooting depth, and the nearest plants. The land is designed and typical, not surveyed.',
      inputSchema: obj({ x: { type: 'number' }, y: { type: 'number' } }, ['x', 'y']),
      execute: async a => { const L = land(), x = +a.x, y = +a.y; const near = L.plants().map(p => ({ id: p.id, label: p.label, d: Math.hypot((p.x ?? p.pos?.[0] ?? 0) - x, (p.y ?? p.pos?.[1] ?? 0) - y) })).sort((p, q) => p.d - q.d).slice(0, 3).map(p => ({ id: p.id, label: p.label, distanceM: r2(p.d) })); return round({ x, y, groundZ: L.h(x, y), cover: L.coverAt(x, y), soil: L.soilAt(x, y), nearest: near }); } },
    { name: 'list_trees', annotations: ro,
      description: 'The trees (and with plants true also the shrubs) of the land layer at the age the years slider shows: id, species, height, crown, stem, age and the foliage stage on the date.',
      inputSchema: obj({ plants: { type: 'boolean' } }),
      execute: async a => { const L = land(); const l = a && a.plants ? L.plants() : L.trees(); return brief(round({ years: L.years(), count: l.length, trees: l.map(p => ({ id: p.id, label: p.label, species: p.species, heightM: p.heightM ?? p.height, crownM: p.crownM ?? p.crown, dbhCm: p.dbhCm ?? p.dbh, ageYears: p.ageYears ?? p.age, stage: p.stage })) })); } },
    { name: 'get_tree', annotations: ro,
      description: 'One plant of the land layer (id from list_trees): its state at the age shown, its root zone and the conflicts it is part of.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      execute: async a => { const L = land(), p = L.plant(String(a.id)); if (!p) throw new Error('No plant "' + a.id + '". Use list_trees.'); const cf = (L.conflicts() || []).filter(c => c.party1 === p.id || c.party2 === p.id || c.plant === p.id).slice(0, 12); return brief(round({ plant: p, conflicts: cf })); } },
    { name: 'set_land_years',
      description: 'Set the years slider of the land layer (0 to 60 years of growth beyond the data\'s age): trees and shrubs grow, their shade and roots with them. Returns the years now.',
      inputSchema: obj({ years: { type: 'integer', minimum: 0, maximum: 60 } }, ['years']),
      execute: async a => { const L = land(); return { years: L.setYears(a.years) }; } },
    { name: 'get_phenology', annotations: ro,
      description: 'The foliage stage of the species of the land layer on the sun clock\'s date (budburst, full leaf, peak colour, bare), from the active weather source (or the fallback calendar when none is on). With species: that one, with the dates of its four stages.',
      inputSchema: obj({ species: { type: 'string' } }),
      execute: async a => { const L = land(); return brief(round(L.phenology(a && a.species ? String(a.species) : undefined) || { note: 'Unknown species.' })); } },
    // ---- instruments you can put down
    { name: 'place_instrument',
      description: 'Put a measuring instrument down in the house (thermometer, air quality, lux ...; ids from list_instruments) at a point [x, y, z] with a surface normal [nx, ny, nz], or at the camera\'s aim. It reads on its own, logs its readings and stays across a reload.',
      inputSchema: obj({ id: { type: 'string' }, point: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, normal: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, name: { type: 'string', maxLength: 60 } }, ['id']),
      execute: async a => { await app.loadWalk(); const T = tools(); const p = T.place(String(a.id), { point: a.point, normal: a.normal, name: a.name }); return round(brief(p)); } },
    { name: 'list_placed_instruments', annotations: ro,
      description: 'The instruments put down in the house with their reading now, the room they are in and their alarm state.',
      inputSchema: obj(),
      execute: async () => { await app.loadWalk(); const l = tools().placed(); return brief(round({ count: l.length, instruments: l })); } },
    { name: 'remove_placed_instrument',
      description: 'Pick an instrument up (its id from list_placed_instruments) or, with all true, every placed instrument.',
      inputSchema: obj({ id: { type: 'string' }, all: { type: 'boolean' } }),
      execute: async a => { await app.loadWalk(); const T = tools(); if (a && a.all) return { removed: T.clearPlaced() }; if (!a || !a.id) throw new Error('Give an id (list_placed_instruments) or all: true.'); const ok = T.pickUp(String(a.id)); if (!ok) throw new Error('No placed instrument "' + a.id + '".'); return { removed: 1, id: a.id }; } },
    // ---- the designed cellar and the emptying of the pool (basement.js, pool-drain.js; data 2026-12-07)
    { name: 'get_basement', annotations: ro,
      description: 'The designed cellar (DESIGNED, not part of the KIT house model): one room under the whole footprint (storey -1, area, clear height, what is not modelled), the outside stair against the east facade (risers, going, guard, handrails, the opening cut in the ground, the stones not drawn), the exterior door with its state, whether the interior is drawn now and why (the visibility rule: the outside parts are always there, only the door leaf moves), the lights per switch group.',
      inputSchema: obj(),
      execute: async () => {
        const B = app.basement; if (!B) throw new Error('This page has no cellar: the services file is older than 2026-12-07.');
        const S = B.stair(), G = S.guard || {}, rooms = B.rooms().map(r => ({ id: r.id, name: r.name, storey: r.storey, area: r.area, volumeM3: r.volumeM3, floorZ: r.floorZ, ceilingZ: r.ceilingZ, designed: r.designed, modelled: r.modelled, typicalTemperatureC: r.typicalTemperatureC, things: r.nodes.length, box: r.box }));
        const stair = { risers: S.risers, treads: S.treadCount, riseM: S.riseM, goingM: S.goingM, pitchDeg: S.pitchDeg, clearWidthM: S.clearWidthM, landing: S.landing && { x0: S.landing.x0, x1: S.landing.x1, zTop: S.landing.zTop }, head: S.head && { x: S.head.x, groundZ: S.head.groundZ }, guard: { heightAboveKerbM: G.heightAboveKerbM, posts: (G.posts || []).length, rails: (G.rails || []).length, openingAtHead: G.openingAtHead && { x: G.openingAtHead.x, gapM: G.openingAtHead.gapM } }, handrails: (S.handrails || []).length, registeredForFirstPerson: S.registered, drain: S.drain && S.drain.node, light: S.light && S.light.node };
        return brief(round({ designed: true, rooms, outside: B.outside(), stair, door: B.door(), interiorDrawn: B.visible(), why: B.why(), terrain: B.terrain(), lights: B.lights().map(l => ({ switch: l.switch, lights: l.lights, intensity: l.intensity })), elements: B.elements().length, notModelled: B.notModelled() }));
      } },
    { name: 'get_pool_drain', annotations: ro,
      description: 'Emptying the pool through the designed plant in the cellar (SIMULATED with typical values, DESIGNED, no tank): water left in the pool and its level, the drain valve, the drain pump, the flow (m3/h), what went to the sewer, the time to empty from now and from full (the data figure), the auto-fill (locked while the drain valve is open or the pump runs), the next step of the procedure with its tool (hand, valve-key or water-gauge, goal drain or refill), the steps and the wrong-order cases with what happens.',
      inputSchema: obj({ goal: { type: 'string', enum: ['drain', 'refill'] } }),
      execute: async a => { const P = drain(); if (a && a.goal) P.goal(a.goal); return round({ ...P.state(), steps: P.steps(), wrongOrder: P.wrongOrder() }); } },
    { name: 'pool_drain_step',
      description: 'One step of emptying or refilling the pool, the way a person does it: thing drain-valve (tool must be valve-key: its square spindle does not turn by hand), drain-pump (by hand: on or off; off resets a trip), pool-pump (by hand: off or auto), pool-fill-valve (by hand: open or closed, the mains branch of the auto-fill). With tool water-gauge and thing a pipe or valve of the plant (for example pipe-drain-suction) or pool-autofill-valve it reads the gauge instead (the check steps of the procedure). minutes lets the page clock run afterwards (the water moves on the clock). A wrong order is harmless and answered with what happened. Returns the state and the next step.',
      inputSchema: obj({ thing: { type: 'string' }, state: { type: 'string' }, tool: { type: 'string', enum: ['hand', 'valve-key', 'water-gauge'] }, minutes: { type: 'number', minimum: 0, maximum: 600 } }),
      execute: async a => {
        const P = drain(), ids = P.ids; a = a || {}; let reading = null;
        if (a.thing) {
          const id = String(a.thing);
          if (a.tool === 'water-gauge') reading = P.readGauge(id);
          else {
            const ok = [ids.valve, ids.pump, ids.circ, ids.fillValve];
            if (!ok.includes(id)) throw new Error('Not a thing of the procedure: use one of ' + ok.join(', ') + ' (or tool water-gauge on a pipe of the plant).');
            if (P.needsKey(id) && a.tool !== 'valve-key') throw new Error('The ' + id + ' has a square spindle: it turns only with the valve key (tool: "valve-key").');
            if (id === ids.circ) pool().set({ pump: a.state === 'off' ? 'off' : a.state === 'on' ? 'on' : 'auto' });
            else { if (!app.states(id).includes(String(a.state))) throw new Error('State of ' + id + ': one of ' + app.states(id).join(', ') + '.'); app.setState(id, String(a.state)); }
          }
        }
        if (a.minutes > 0) P.run(a.minutes);
        return round({ ...P.state(), steps: P.steps(), ...(reading ? { gauge: reading } : {}) });
      } },
    // ---- the propane hob, the extract hood, the rainwater (gas-live.js, rain-live.js; data 2026-12-01 / 2026-12-02)
    { name: 'get_gas_state', annotations: ro,
      description: 'The propane installation of the kitchen (simulated on the page clock): the two cylinders (state, content in kg and as a fraction), the regulator, the entry valve, the solenoid valve, the detector (state, % of the lower explosion limit), the four burners (level, lit or not, by hand or with the spark), the heat input in kW and the propane use now in kg/h, propane used today in kg and kWh, the kitchen air (CO2 ppm, relative humidity, air change terms, what the hood captures), the extract hood (stage, phase, flow, flap) and the warnings. Needs the services file of 2026-12-01 or later.',
      inputSchema: obj(),
      execute: async () => { const G = gas(); const out = { ...G.state(), cylinders: G.cylinders(), burners: G.burners(), kitchen: G.kitchen(), today: G.today(), warnings: G.warnings(), constants: G.constants }; if (app.hood) out.hood = { stage: app.hood.stage(), phase: app.hood.phase(), running: app.hood.running(), flowM3h: app.hood.flow(), flapOpen: app.hood.flapOpen(), captureEfficiency: app.hood.capture(), fanW: app.hood.fanW(), today: app.hood.today() }; return round(out); } },
    { name: 'set_burner',
      description: 'Turn a gas burner to off, low, medium or high (burner 1 to 4 or its id gas-burner-N). It lights only when the gas path is live (cylinders, regulator, valves, solenoid, thermal shut-off, socket) and the spark has power or it is lit by hand; without gas it does not light. Returns whether it burns. Needs the services file of 2026-12-01 or later.',
      inputSchema: obj({ burner: { description: 'Number 1 to 4 or the node id.' }, level: { type: 'string', enum: ['off', 'low', 'medium', 'high'] } }, ['burner', 'level']),
      execute: async a => { const G = gas(); const b = /^\d+$/.test(String(a.burner)) ? Number(a.burner) : String(a.burner); return round({ ...G.setBurner(b, a.level), powerKw: G.powerKw(), cylinders: G.cylinders() }); } },
    { name: 'replace_cylinder',
      description: 'Exchange a propane cylinder for a full one (the cylinders are rented exchange items): gas-cyl-1 or gas-cyl-2. It becomes the reserve, or the service cylinder when the other is empty. Logged. Needs the services file of 2026-12-01 or later.',
      inputSchema: obj({ cylinder: { type: 'string', enum: ['gas-cyl-1', 'gas-cyl-2'] } }, ['cylinder']),
      execute: async a => { const G = gas(); G.replaceCylinder(a.cylinder); return round({ cylinders: G.cylinders(), state: G.state() }); } },
    { name: 'set_hood',
      description: 'Set the extract hood to off, stage-1, stage-2, stage-3 or boost (on = stage-2). Switching it on opens the make-up air flap first, then releases the fan; a flap that does not open (scenario hood-makeup-flap-stuck) or no power holds the hood off (the answer says phase held). Returns the phase (off, opening, running, held, blocked, run-on), the extract flow in m3/h and the capture efficiency. Needs the services file of 2026-12-02.',
      inputSchema: obj({ stage: { type: 'string', enum: ['off', 'on', 'stage-1', 'stage-2', 'stage-3', 'boost'] } }, ['stage']),
      execute: async a => { if (!app.hood) throw new Error('This page has no extract hood: the services file is older than 2026-12-02.'); const ph = app.hood.set(a.stage); return round({ stage: app.hood.stage(), phase: ph, running: app.hood.running(), flowM3h: app.hood.flow(), flapOpen: app.hood.flapOpen(), captureEfficiency: app.hood.capture(), kitchen: app.gas ? app.gas.kitchen() : null }); } },
    { name: 'get_rain_state', annotations: ro,
      description: 'The rainwater of the roof (simulated on the page clock): the rain now (mm/h), the barrel level in litres (of 250), the diverter state (to-barrel below 240 l), the share of the north-east downpipe that goes to the barrel, litres that reached the rain garden (data 2026-12-04 and later: none, no pipe leads there; `splash` then gives wet, flow and litres of each of the four splash blocks where the downpipes discharge), and which runs carry water. Optional water_garden litres takes that much from the barrel first. Needs the services file of 2026-12-01 or later.',
      inputSchema: obj({ water_garden: { type: 'number', minimum: 0, maximum: 250, description: 'Litres to take from the barrel for the garden.' } }),
      execute: async a => { if (!app.rain) throw new Error('This page has no rainwater: the services file is older than 2026-12-01.'); if (a && a.water_garden) app.rain.waterGarden(a.water_garden); const s = app.rain.state(); const runs = app.svc.runs.filter(r => app.rain.owns(r.id)).map(r => r.id).filter(id => app.rain.flowing(id)); return round({ ...s, litresPerMmOfRain: app.rain.litresPerMm, flowingRuns: runs }); } },
    // ---- vision modes: the house repainted by one quantity (vision.js), with the storeys as layers
    { name: 'set_vision_mode',
      description: 'Switch the 3D view to a vision mode: "normal", "thermal" (surface temperatures of the thermal model, estimated), "noise" (the level in dB(A) of each room from the room acoustics model, with rings round the sources that are on, simulated) or "air" (CO2 per room with the data\'s thresholds, simulated), "wind" (the pressure coefficient of each element from the last wind run, simulated) or "structure" (the utilisation from the last structural run, simulated; these two only after their run), or a mode another module registered. The house is drawn see-through in these modes, the storeys as layers: "storey" isolates one storey (a number from the list the answer gives, an id such as cellar, ground or attic, or "all"), "explode" (0 to 1) pulls the storeys apart in the orbit view, "lock_range" freezes or frees the colour range, "scanlines" switches the CSS overlay. Returns the same answer as get_vision_mode.',
      inputSchema: obj({ mode: { type: 'string', description: 'normal, thermal, noise, air, or a registered mode.' }, storey: { type: ['string', 'integer'], description: 'all, a storey index or id.' }, explode: { type: 'number', minimum: 0, maximum: 1 }, lock_range: { type: 'boolean' }, scanlines: { type: 'boolean' } }),
      execute: async a => {
        const v = app.vision; if (!v) throw new Error('The vision modes are not started yet (the page is still loading).'); await v.load();
        if (a && a.mode != null) await v.setMode(a.mode);
        if (a && a.storey != null) v.setStorey(a.storey);
        if (a && a.explode != null) v.setExplode(a.explode);
        if (a && a.lock_range != null) v.lockRange(a.lock_range);
        if (a && a.scanlines != null) v.setFx({ scan: a.scanlines });
        await new Promise(r => setTimeout(r, 60)); return visionAnswer();
      } },
    { name: 'get_vision_mode', annotations: ro,
      description: 'The vision mode now (normal, thermal, noise, air ...) with its legend (unit, range, ticks, bands, the palette, whether the range is automatic or locked), the honesty tag (simulated or estimated), the value of every room in the mode (surface air temperature, level in dB(A), CO2 in ppm), the storeys and which is shown, the explode setting, the modes that exist and which are available, and what a render costs (draw calls, milliseconds).',
      inputSchema: obj(), execute: async () => { if (!app.vision) throw new Error('The vision modes are not started yet (the page is still loading).'); return visionAnswer(); } },
  ];
}

// the tools that live next to their code: the signals (signals-ui.js webmcpTools) and the year overview (yearview-ui.js yearTools)
export async function delegatedTools() {
  const out = [];
  try { const m = await import('./signals-ui.js'); if (m.webmcpTools) out.push(...m.webmcpTools()); } catch (e) { console.warn('[building] the signals tools did not load', e && e.message); }
  try { if (app.reservoir && app.reservoir.webmcpTools) out.push(...app.reservoir.webmcpTools()); } catch (e) { console.warn('[building] the reservoir tools did not load', e && e.message); }   // reservoir.js: get_reservoir, run_reservoir
  try { if (app.brick && app.brick.webmcpTools) out.push(...app.brick.webmcpTools()); } catch (e) { console.warn('[building] the Brick tools did not load', e && e.message); }   // brick.js: get_brick
  try { const m = await import('./wind-tools.js'); out.push(...m.windTools()); } catch (e) { console.warn('[building] the wind tools did not load', e && e.message); }   // wind-tools.js: run_wind, get_wind ... (loads the simulation only when called)
  try { const m = await import('./equations-tools.js'); out.push(...m.equationsTools()); } catch (e) { console.warn('[building] the equations tools did not load', e && e.message); }   // equations-tools.js: list_equations, get_equation, equations_for_result; app.equations loads on first use
  try { const m = await import('./bridges-tools.js'); out.push(...m.bridgesTools()); } catch (e) { console.warn('[building] the thermal bridge tools did not load', e && e.message); }   // bridges-tools.js: list_bridges, run_bridge, bridge_results (loads the model only when called)
  try { const m = await import('./fea-materials-tools.js'); out.push(...m.feaMaterialsTools()); } catch (e) { console.warn('[building] the material tools did not load', e && e.message); }   // fea-materials-tools.js: get_material_properties, set_material_property
  try { const m = await import('./fea-tools.js'); out.push(...m.feaTools()); } catch (e) { console.warn('[building] the structure tools did not load', e && e.message); }   // fea-tools.js: list_analyses, run_structure, get_structure_results, structure_materials_used
  try { const m = await import('./yearview-ui.js'); if (m.yearTools) out.push(...m.yearTools()); } catch (e) { console.warn('[building] the year tools did not load', e && e.message); }
  return out;
}
