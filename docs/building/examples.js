// The catalogue of ready SPARQL examples: one list, as data, for the Queries panel, the console and the WebMCP tool list_examples.
// No imports: `catalogue(env)` is a pure function, so a script can build it and run every query against the engine.
//   env = { t, lang, sel, point, sample }   t: the page's t(); lang: 'en' | 'es' | 'de' (labels are asked for in it);
//         sel: the selected thing { iri, kind: 'room' | 'house' | 'svc', label } or null; point: [x, y, z] metres (a point of the house)
// An entry: { id, category, title, description, graph: 'house' | 'services' | 'weather' | [..], store: 'main' | 'weather' | 'all',
//             level: 'basic' | 'advanced', needs: null | 'selection' | 'room', sample, query, highlight: [columns with things of the model],
//             link: { visible column: IRI column } (the IRI column is hidden and its thing is linked from the visible one), labelCols, expect, min }
// The house, the services layer and the thermal inputs are ONE graph (one .rete): a join of a room to its sockets or of a wall to the
// cables through it is a plain query. Only the weather is a separate file: examples that join it (store 'all') run on a store the page builds from
// both files in the browser (queries.js, setStore('all')), and the ones that read only the weather (store 'weather') on the weather file.

export const CATEGORIES = [
  { id: 'spaces', title: 'Spaces and architecture' },
  { id: 'structure', title: 'Structure' },
  { id: 'electrical', title: 'Electrical and lighting' },
  { id: 'water', title: 'Water and drainage' },
  { id: 'hvac', title: 'Heating, cooling and ventilation' },
  { id: 'network', title: 'Network' },
  { id: 'energy', title: 'Energy' },
  { id: 'safety', title: 'Safety' },
  { id: 'thermal', title: 'Thermal envelope' },
  { id: 'states', title: 'States and rules' },
  { id: 'geometry', title: 'Geometry and proximity' },
  { id: 'weather', title: 'Weather' },
  { id: 'cross', title: 'Cross-graph' },
  { id: 'land', title: 'Land' },
  { id: 'materials', title: 'Materials and quantities' },
  { id: 'gas', title: 'Gas and extract air' },
  { id: 'kit', title: 'The CO2 monitor kit' },
  { id: 'brick', title: 'Brick' },
  { id: 'equations', title: 'Equations' },
  { id: 'checks', title: 'Checks' },
  { id: 'session', title: 'Session' },
];
export const CATEGORY_NOTES = {
  spaces: 'Rooms, storeys, adjacency, openings and the envelope.',
  structure: 'Bearing walls, foundations, lintels, rafters and what rests on what.',
  electrical: 'Circuits, breakers, loads, switches, sockets and the supply path to the street.',
  water: 'Fixtures, valves, pipes and drainage to the sewer.',
  hvac: 'Heat pump, floor loops, heat loads and ventilation.',
  network: 'Outlets, router and the telephone entry.',
  energy: 'Solar modules, strings, battery, tariffs and the utility chain.',
  safety: 'Smoke detectors and residual-current protection.',
  thermal: 'Surfaces by orientation, U-values, windows and daylight.',
  states: 'State variables, levels, rules and states at the start.',
  geometry: 'The nearest things, what is in a room, on a wall, above or below.',
  weather: 'Hourly weather at the house: the typical year against 2025.',
  cross: 'Joins that read the weather together with the house and the services.',
  land: 'The land (designed and typical): trees, ground, soil and root space, and joins with the services and the weather in the merged store.',
  materials: 'What the house is made of: materials, build-ups with their U-values, the bill of quantities and the purchase list.',
  gas: 'The propane installation of the kitchen, its path and states, and the extract hood with its make-up air (services file of 2026-12-02).',
  brick: 'Brick 1.5.0 next to the sys: terms (services file of 2026-12-09): equipment, points, places, systems and what feeds, meters and controls, by Brick class.',
  equations: 'The equations the models of the page compute with: which analysis run used them, what feeds each symbol, which use a quantity kind, by model family.',
  checks: 'Yes or no design questions, one verdict per row.',
  session: 'What the page computes (sun, thermal day, energy day, weather used, live state, measurements) as a graph built when asked, joined to the other three.',
};

const PFX = {
  bot: 'https://w3id.org/bot#', cad: 'https://w3id.org/rete/cad#', geo: 'http://www.opengis.net/ont/geosparql#', geo3: 'https://w3id.org/rete/geo3#',
  geof3: 'https://w3id.org/rete/geo3/function/', rdfs: 'http://www.w3.org/2000/01/rdf-schema#', brick: 'https://brickschema.org/schema/Brick#',
  sys: 'https://w3id.org/rete/cad/sys#', s: 'https://w3id.org/rete/cad/fzk-haus/sys/', xsd: 'http://www.w3.org/2001/XMLSchema#', skos: 'http://www.w3.org/2004/02/skos/core#',
  dcat: 'http://www.w3.org/ns/dcat#', ses: 'https://w3id.org/rete/cad/session#', sx: 'https://w3id.org/rete/cad/fzk-haus/ses/', prov: 'http://www.w3.org/ns/prov#',
  rec: 'https://w3id.org/rec#', sosa: 'http://www.w3.org/ns/sosa/', qudt: 'http://qudt.org/schema/qudt/', w: 'https://w3id.org/rete/cad/weather#', wx: 'https://w3id.org/rete/cad/fzk-haus/wx/', time: 'http://www.w3.org/2006/time#',
};
// the PREFIX lines of a query: the six the console always offers (bot, cad, geo, geo3, geof3, rdfs), then the ones the query uses, in a fixed order
const BASE = ['bot', 'cad', 'geo', 'geo3', 'geof3', 'rdfs'];
export function withPrefixes(q) {
  const used = Object.keys(PFX).filter(p => BASE.includes(p) || new RegExp('(^|[^\\w<:/#.-])' + p + ':').test(q.replace(/<[^>]*>/g, '').replace(/"[^"\n]*"/g, '""')));
  return used.map(p => `PREFIX ${p}: <${PFX[p]}>`).join('\n') + '\n' + q;
}
export const IRI_BASE = 'https://w3id.org/rete/cad/fzk-haus/';
export const SYS_BASE = 'https://w3id.org/rete/cad/fzk-haus/sys/';
// the sample thing of an example that needs a selection (used when nothing is selected, and by the check): kind:name -> the IRI in the data
const SAMPLES = { 'room:Wohnen': ['room', '0Lt8gR_E9ESeGH5uY_g9e9'], 'room:Küche': ['room', '17JZcMFrf5tOftUTidA0d3'], 'room:Bad': ['room', '0e_hbkIQ5DMQlIJ_2V3j_m'], 'house:Wand-Ext-ERDG-2': ['house', '1bzfVsJqn8De5PukCrqylz'] };
export function sampleSelection(sample) {
  if (!sample) return null; const i = sample.indexOf(':'), k = sample.slice(0, i), n = sample.slice(i + 1);
  if (k === 'svc') return { iri: SYS_BASE + n, kind: 'svc', label: n };
  const g = SAMPLES[sample]; return g ? { iri: IRI_BASE + g[1], kind: g[0], label: n } : null;
}

// ---------- the nearest-things family ----------
// Everything with a place: the elements of the house and the devices (geo3:x/y/z, the centre) and the runs (a polyline). One query, one graph.
const EL = `{ ?thing a bot:Element ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z ; cad:ifcClass ?type .
    BIND(STRDT(CONCAT("POINT Z(", STR(?x), " ", STR(?y), " ", STR(?z), ")"), geo3:wktLiteral3D) AS ?w) }`;
const RUN = `{ ?thing a sys:Run ; geo3:asWKT3D ?w ; a ?rc . FILTER(?rc IN (sys:Cable, sys:Pipe, sys:Duct)) BIND(STRAFTER(STR(?rc), "#") AS ?type) }`;
// elements and devices are measured from their centre, runs from the nearest point of their polyline
const THINGS = mode => (mode === 'runs' ? RUN : mode === 'both' ? EL + '\n  UNION\n  ' + RUN : EL);
// a reference place: ?rp (a point, or a polyline for a run) and ?self (the thing itself, left out of the answer)
function refBlock(ref) {
  if (ref.kind === 'point') return `BIND(STRDT("POINT Z(${ref.xyz.join(' ')})", geo3:wktLiteral3D) AS ?rp)\n  BIND(<urn:none> AS ?self)`;
  const sel = ref.kind === 'class' ? `?self cad:ifcClass "${ref.cls}" .` : `BIND(<${ref.iri}> AS ?self)`;
  return `${sel}\n  { ?self geo3:x ?x0 ; geo3:y ?y0 ; geo3:z ?z0 .\n    BIND(STRDT(CONCAT("POINT Z(", STR(?x0), " ", STR(?y0), " ", STR(?z0), ")"), geo3:wktLiteral3D) AS ?rp) }\n  UNION { ?self geo3:asWKT3D ?rp }`;
}
function nearest(env, ref, { limit = 10, within = null, mode = 'elements' } = {}) {
  const hs = env.lang;
  return `SELECT ?thing ?label ?type ?part ?m WHERE {
  ${refBlock(ref)}
  ${THINGS(mode)}
  ?thing rdfs:label ?label .
  OPTIONAL { ?thing sys:system ?sy . ?sy rdfs:label ?sl . FILTER(LANG(?sl) = "${hs}") }
  BIND(COALESCE(?sl, "${env.t('House')}") AS ?part)
  BIND(ROUND(geof3:distance3D(?rp, ?w) * 100) / 100 AS ?m)
  FILTER(?thing != ?self && LANG(?label) = "${hs}" && !(?type IN ("IfcOpeningElement", "IfcAnnotation", "IfcVirtualElement"))${within != null ? ` && ?m <= ${within}` : ''})
} ORDER BY ?m ?label LIMIT ${limit}`;
}
const NEAR_COLS = { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'] };

export function catalogue(env) {
  const { t, lang } = env, L = `"${lang}"`, sel = env.sel || null, P = env.point || [5.85, 2.005, 1.25];
  const E = [];
  const add = (category, id, title, description, graph, query, o = {}) => {
    const g = Array.isArray(graph) ? graph : [graph];
    const store = o.store || (g.includes('session') ? (g.length > 1 ? 'allsession' : 'session') : g.includes('weather') ? (g.length > 1 ? 'all' : 'weather') : 'main');
    E.push({ id: category + '.' + id, category, title, description, graph: g.length === 1 ? g[0] : g, store, level: o.level || 'basic', needs: o.needs || null, sample: o.sample || null,
      query, highlight: o.highlight || [], hide: o.hide || [], link: o.link || {}, labelCols: o.labelCols || [], expect: o.expect || '', min: o.min ?? 1, allowEmpty: !!o.allowEmpty, cols: o.cols || null, pageSide: o.pageSide || '', prepare: o.prepare || '', prepareLabel: o.prepareLabel || '' });
  };
  const noSel = needs => needs;
  const S = sel ? `<${sel.iri}>` : null;   // the selected thing as an IRI (queries marked needs: 'selection')
  const none = '<urn:nothing-selected>';
  const sx = S || none;

  // ======================= Spaces and architecture =======================
  add('spaces', 'floors', t('Rooms on each floor'), t("The building's spatial breakdown: every storey and the rooms it aggregates (BOT bot:hasSpace)."), 'house',
    `SELECT ?floor ?room ?r WHERE {\n  ?s a bot:Storey ; rdfs:label ?floor ; bot:hasSpace ?r .\n  ?r rdfs:label ?room .\n  FILTER(LANG(?floor) = ${L} && LANG(?room) = ${L})\n} ORDER BY ?floor ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['floor', 'room'], expect: 'the seven rooms of the house on two storeys and, with the 2026-12-05 services data, the two designed cellar rooms on storey -1', min: 7 });
  add('spaces', 'areas', t('Floor area, volume and window area of each room'), t('The thermal zone of every room: floor area, air volume and glazed area, largest first.'), ['house', 'services'],
    `SELECT ?room ?area ?volume ?windows ?r WHERE {\n  ?z a sys:Zone ; sys:room ?r ; sys:floorAreaM2 ?area ; sys:volumeM3 ?volume ; sys:windowAreaM2 ?windows .\n  ?r rdfs:label ?room . FILTER(LANG(?room) = ${L})\n} ORDER BY DESC(?area)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'seven rooms', min: 7 });
  add('spaces', 'adjacent', t('Rooms next to the living room'), t('Spatial topology: rooms sharing a boundary with the living room, via cad:adjacentSpace derived from IFC space boundaries.'), 'house',
    `SELECT ?neighbour ?n WHERE {\n  ?w cad:ifcName "Wohnen" ; cad:adjacentSpace ?n .\n  ?n rdfs:label ?neighbour . FILTER(LANG(?neighbour) = ${L})\n} ORDER BY ?neighbour`,
    { highlight: ['n'], hide: ['n'], link: { neighbour: 'n' }, labelCols: ['neighbour'], expect: 'six neighbours', min: 5 });
  add('spaces', 'kitchen-walls', t('Walls that enclose the kitchen'), t('Which walls physically bound the kitchen: IfcRelSpaceBoundary as cad:boundsSpace.'), 'house',
    `SELECT ?wall ?e WHERE {\n  ?k cad:ifcName "Küche" .\n  ?e cad:boundsSpace ?k ; cad:ifcClass "IfcWallStandardCase" ; rdfs:label ?wall .\n  FILTER(LANG(?wall) = ${L})\n} ORDER BY ?wall`,
    { highlight: ['e'], hide: ['e'], link: { wall: 'e' }, labelCols: ['wall'], expect: 'the walls round the kitchen', min: 3 });
  add('spaces', 'walls-per-room', t('How many walls enclose each room'), t('A per-room wall count: the enclosure degree of every space, from the boundary graph.'), 'house',
    `SELECT ?room (COUNT(?e) AS ?walls) ?r WHERE {\n  ?e cad:boundsSpace ?r ; cad:ifcClass "IfcWallStandardCase" .\n  ?r rdfs:label ?room . FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY DESC(?walls) ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'one row per room', min: 6 });
  add('spaces', 'doors', t('Doors: which rooms they connect'), t('Every door with its type, width and the rooms it joins (sys:connectsRoom); the doors light up.'), ['house', 'services'],
    `SELECT ?door ?type ?width ?room ?d WHERE {\n  ?d a cad:IfcDoor ; rdfs:label ?door ; sys:doorType ?type ; sys:widthM ?width ; sys:connectsRoom ?r .\n  ?r rdfs:label ?room .\n  FILTER(LANG(?door) = ${L} && LANG(?room) = ${L})\n} ORDER BY ?door ?room`,
    { highlight: ['d'], hide: ['d'], link: { door: 'd' }, labelCols: ['door', 'room'], expect: 'the five doors of the house and, with the 2026-12-05 services data, the cellar door', min: 5 });
  add('spaces', 'windows', t('Windows of each room, with size'), t('Every window with the room it lights, its width, height and glazed area; the windows light up.'), ['house', 'services'],
    `SELECT ?room ?window ?width ?height (ROUND(?width * ?height * 100) / 100 AS ?area) ?w WHERE {\n  ?w a cad:IfcWindow ; rdfs:label ?window ; sys:widthM ?width ; sys:heightM ?height ; sys:connectsRoom ?r .\n  ?r rdfs:label ?room .\n  FILTER(LANG(?window) = ${L} && LANG(?room) = ${L})\n} ORDER BY ?room DESC(?area)`,
    { highlight: ['w'], hide: ['w'], link: { window: 'w' }, labelCols: ['room', 'window'], expect: 'the eleven windows', min: 11 });
  add('spaces', 'exterior-walls', t('Exterior walls: thickness, material and weight'), t('The walls of the envelope with their thickness and material and the self-weight the structural layer gives them.'), ['house', 'services'],
    `SELECT ?wall ?thickness ?material ?kN ?w WHERE {\n  ?w a cad:IfcWallStandardCase ; cad:ifcName ?name ; rdfs:label ?wall ; sys:thicknessM ?thickness ; sys:material ?material ; sys:selfWeightKN ?kN .\n  FILTER(STRSTARTS(?name, "Wand-Ext") && LANG(?wall) = ${L})\n} ORDER BY ?wall`,
    { highlight: ['w'], hide: ['w'], link: { wall: 'w' }, labelCols: ['wall'], expect: 'the exterior walls', min: 4 });
  add('spaces', 'inventory', t('Everything in the building, by class and by system'), t('One table: the IFC elements of the house by class, then the designed services things by system and type.'), ['house', 'services'],
    `SELECT ?graph ?system ?type (COUNT(?e) AS ?count) WHERE {\n  { ?e a bot:Element ; cad:ifcClass ?type . MINUS { ?e a sys:Device } BIND("${t('House')}" AS ?graph) BIND("IFC" AS ?system) }\n  UNION\n  { ?e a sys:Device ; sys:nodeType ?type ; sys:system ?sy . ?sy rdfs:label ?system . FILTER(LANG(?system) = ${L}) BIND("${t('Services')}" AS ?graph) }\n} GROUP BY ?graph ?system ?type ORDER BY ?graph ?system DESC(?count) ?type`,
    { expect: 'a row for every class and every device type', min: 30, level: 'advanced' });

  // ======================= Structure =======================
  add('structure', 'bearing-walls', t('Walls: load-bearing or not'), t('Every wall with its role, thickness and self-weight; load-bearing ones are the walls the load path goes through.'), ['house', 'services'],
    `SELECT ?wall ?bearing ?thickness ?kN ?w WHERE {\n  ?w sys:role ?role ; sys:loadBearing ?bearing ; rdfs:label ?wall ; sys:thicknessM ?thickness ; sys:selfWeightKN ?kN .\n  FILTER(LANG(?wall) = ${L})\n} ORDER BY DESC(?bearing) ?wall`,
    { highlight: ['w'], hide: ['w'], link: { wall: 'w' }, labelCols: ['wall'], expect: 'the walls with their role', min: 10 });
  add('structure', 'foundations', t('Strip foundations: width and base level'), t('The strip foundations under the bearing walls with their width and the level of their base.'), 'services',
    `SELECT ?foundation ?width ?baseZ ?f WHERE {\n  ?f sys:nodeType "strip-foundation" ; rdfs:label ?foundation ; sys:widthM ?width ; sys:baseZ ?baseZ .\n  FILTER(LANG(?foundation) = ${L})\n} ORDER BY ?foundation`,
    { highlight: ['f'], hide: ['f'], link: { foundation: 'f' }, labelCols: ['foundation'], expect: 'eight strip foundations', min: 8 });
  add('structure', 'lintels', t('Lintels: span, type and the wall each bears on'), t('The sixteen lintels over doors and windows with their span, type and the wall that carries them.'), 'services',
    `SELECT ?lintel ?span ?type ?wall ?l WHERE {\n  ?l sys:nodeType "lintel" ; rdfs:label ?lintel ; sys:spanM ?span ; sys:lintelType ?type ; sys:bearsOn ?w .\n  ?w rdfs:label ?wall . FILTER(LANG(?lintel) = ${L} && LANG(?wall) = ${L})\n} ORDER BY ?span ?lintel`,
    { highlight: ['l'], hide: ['l'], link: { lintel: 'l' }, labelCols: ['lintel', 'wall'], expect: 'sixteen lintels', min: 16 });
  add('structure', 'roof-members', t('Timber roof members by role and strength class'), t('Rafters, purlins and the ridge beam counted by role and strength class.'), 'services',
    `SELECT ?role ?class (COUNT(?m) AS ?n) WHERE {\n  ?m sys:strengthClass ?class ; sys:woodRole ?role .\n} GROUP BY ?role ?class ORDER BY DESC(?n)`,
    { expect: 'a few roles', min: 3 });
  add('structure', 'rafter-path', t('What carries a rafter, down to the ground'), t('The whole load path under the first rafter: purlins, ring beams, walls, foundations; the supports light up.'), 'services',
    `SELECT ?support ?label ?x WHERE {\n  ?r cad:ifcName "Sparren-1" ; sys:bearsOn+ ?x .\n  ?x rdfs:label ?label . FILTER(LANG(?label) = ${L})\n  BIND(?label AS ?support)\n} ORDER BY ?label`,
    { highlight: ['x'], hide: ['x'], link: { support: 'x' }, labelCols: ['support', 'label'], expect: 'about sixty supports', min: 20 });
  add('structure', 'wall-carries', t('What the north exterior wall carries'), t('Everything that rests on the north exterior wall, directly or through other parts.'), 'services',
    `SELECT ?thing ?label ?x WHERE {\n  ?w cad:ifcName "Wand-Ext-ERDG-2" . ?x sys:bearsOn+ ?w .\n  ?x rdfs:label ?label . FILTER(LANG(?label) = ${L})\n  BIND(?label AS ?thing)\n} ORDER BY ?label`,
    { highlight: ['x'], hide: ['x'], link: { thing: 'x' }, labelCols: ['thing', 'label'], expect: 'about seventy parts', min: 20 });
  add('structure', 'carried-by', t('What carries the selected thing'), t('Every support below the selected element, all the way down the sys:bearsOn chain. Select a wall, a beam or a rafter first.'), 'services',
    `SELECT ?support ?label ?x WHERE {\n  ${sx} sys:bearsOn+ ?x .\n  ?x rdfs:label ?label . FILTER(LANG(?label) = ${L})\n  BIND(?label AS ?support)\n} ORDER BY ?label`,
    { needs: 'selection', sample: 'house:Wand-Ext-ERDG-2', highlight: ['x'], hide: ['x'], link: { support: 'x' }, labelCols: ['support', 'label'], expect: 'its supports down to the ground', min: 2 });
  add('structure', 'carries', t('What rests on the selected thing'), t('Everything that bears on the selected element, directly or through other parts. Select a wall, a foundation or a beam first.'), 'services',
    `SELECT ?thing ?label ?x WHERE {\n  ?x sys:bearsOn+ ${sx} .\n  ?x rdfs:label ?label . FILTER(LANG(?label) = ${L})\n  BIND(?label AS ?thing)\n} ORDER BY ?label`,
    { needs: 'selection', sample: 'house:Wand-Ext-ERDG-2', highlight: ['x'], hide: ['x'], link: { thing: 'x' }, labelCols: ['thing', 'label'], expect: 'what the thing carries', min: 2 });
  add('structure', 'lintel-removed', t('What loses its support without a window lintel'), t('The parts that would be left without support if the lintel over a ground-floor window were removed (the Scenarios tab does the same).'), 'services',
    `SELECT ?thing ?label ?x WHERE {\n  s:lintel-eg-fenster-2 ^sys:bearsOn+ ?x .\n  ?x rdfs:label ?label . FILTER(LANG(?label) = ${L})\n  BIND(?label AS ?thing)\n} ORDER BY ?label`,
    { highlight: ['x'], hide: ['x'], link: { thing: 'x' }, labelCols: ['thing', 'label'], expect: 'the wall head and what is above', min: 2, level: 'advanced' });
  // ======================= Electrical and lighting =======================
  add('electrical', 'load-vs-breaker', t('Load per circuit against its breaker'), t('Connected load of every circuit against what its breaker allows at 230 V; the breakers light up.'), 'services',
    `SELECT ?label ?loadW ?ratingA (ROUND(100 * ?loadW / (?ratingA * 230)) AS ?percent) ?cb WHERE {\n  ?g a sys:Circuit ; rdfs:label ?label ; sys:loadW ?loadW ; sys:ratingA ?ratingA ; sys:breaker ?cb . FILTER(LANG(?label) = ${L})\n} ORDER BY DESC(?loadW)`,
    { highlight: ['cb'], hide: ['cb'], link: { label: 'cb' }, labelCols: ['label'], expect: 'nineteen breakers', min: 19 });
  add('electrical', 'sockets-per-room', t('Sockets per room'), t('How many wall sockets each room has (sys:nodeType "socket"); the rooms light up.'), 'services',
    `SELECT ?room (COUNT(?s) AS ?sockets) ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?s .\n  ?s sys:nodeType "socket" . FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY DESC(?sockets)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'the rooms with sockets', min: 5 });
  add('electrical', 'sockets-in-room', t('Sockets of the living room, with their place'), t('Each socket of the living room with its coordinates in the IFC frame (geo3:x/y/z); the sockets light up.'), 'services',
    `SELECT ?socket ?x ?y ?z ?s WHERE {\n  ?r cad:ifcName "Wohnen" ; bot:containsElement ?s .\n  ?s sys:nodeType "socket" ; rdfs:label ?socket ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z . FILTER(LANG(?socket) = ${L})\n} ORDER BY ?y ?x`,
    { highlight: ['s'], hide: ['s'], link: { socket: 's' }, labelCols: ['socket'], expect: 'the sockets of the living room', min: 4 });
  add('electrical', 'rcd-protects', t('What RCD 1 protects, by kind'), t('Counts of the things behind residual-current device 1, by type (brick:feeds, transitive).'), 'services',
    `SELECT ?type (COUNT(?thing) AS ?n) WHERE {\n  s:rcd-1 brick:feeds+ ?thing . ?thing sys:nodeType ?type .\n} GROUP BY ?type ORDER BY DESC(?n)`,
    { expect: 'a count per type', min: 10 });
  add('electrical', 'kitchen-breaker', t('What the kitchen breaker feeds'), t('Everything downstream of breaker C10 by brick:feeds, with its room.'), 'services',
    `SELECT ?label ?room ?thing WHERE {\n  s:cb-10 brick:feeds+ ?thing . ?thing rdfs:label ?label . FILTER(LANG(?label) = ${L})\n  OPTIONAL { ?r bot:containsElement ?thing . ?r rdfs:label ?room . FILTER(LANG(?room) = ${L}) }\n} ORDER BY ?label`,
    { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label', 'room'], expect: 'what hangs on C10', min: 3 });
  add('electrical', 'switch-controls', t('What each switch controls'), t('Switches with the lights they switch and the room they are in; the switches light up.'), 'services',
    `SELECT ?switch ?light ?room ?sw WHERE {\n  ?sw a sys:Switch ; sys:controls ?lt ; rdfs:label ?switch . ?lt rdfs:label ?light .\n  OPTIONAL { ?r bot:containsElement ?sw . ?r rdfs:label ?room . FILTER(LANG(?room) = ${L}) }\n  FILTER(LANG(?switch) = ${L} && LANG(?light) = ${L})\n} ORDER BY ?room ?switch`,
    { highlight: ['sw'], hide: ['sw'], link: { switch: 'sw' }, labelCols: ['switch', 'light', 'room'], expect: 'each switch with its lights', min: 11 });
  add('electrical', 'lights-per-room', t('Lights per room'), t('Ceiling lights, spots and wall lights counted in each room; the rooms light up.'), 'services',
    `SELECT ?room (COUNT(?l) AS ?lights) ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?l . ?l sys:system s:system-lighting .\n  FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY DESC(?lights)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'the rooms with lights', min: 5 });
  add('electrical', 'big-loads', t('Devices by rated power'), t('Everything rated at 1 kW or more, largest first: cooker, heat pump, water heater, charger and so on.'), 'services',
    `SELECT ?label ?w ?d WHERE {\n  ?d a sys:Device ; sys:powerW ?w ; rdfs:label ?label . FILTER(?w >= 1000 && LANG(?label) = ${L})\n} ORDER BY DESC(?w)`,
    { highlight: ['d'], hide: ['d'], link: { label: 'd' }, labelCols: ['label'], expect: 'about eleven big loads', min: 5 });
  add('electrical', 'supply-path', t('What a socket depends on, back to the street'), t('Everything upstream of the selected thing along brick:feeds: breaker, RCD, meter, service pole. Select a socket, a light or any device.'), 'services',
    `SELECT ?up ?label ?type ?x WHERE {\n  ?x brick:feeds+ ${sx} .\n  OPTIONAL { ?x rdfs:label ?label . FILTER(LANG(?label) = ${L}) }\n  OPTIONAL { ?x sys:nodeType ?type }\n  BIND(COALESCE(?label, STR(?x)) AS ?up)\n} ORDER BY ?type ?up`,
    { needs: 'selection', sample: 'svc:sock-wohnen-1', highlight: ['x'], hide: ['x'], link: { up: 'x' }, labelCols: ['up', 'label'], expect: 'the chain of suppliers', min: 5 });

  // ======================= Water and drainage =======================
  add('water', 'fixtures', t('Water fixtures by room'), t('Taps, basins, WCs, showers and appliances connected to water, with the room they are in; the fixtures light up.'), 'services',
    `SELECT ?room ?fixture ?type ?f WHERE {\n  ?f sys:system s:system-water-cold ; sys:nodeType ?type ; rdfs:label ?fixture .\n  FILTER(?type IN ("tap", "sink", "basin", "wc", "shower", "bathtub", "washing-machine", "dishwasher", "outdoor-tap") && LANG(?fixture) = ${L})\n  OPTIONAL { ?r bot:containsElement ?f . ?r rdfs:label ?room . FILTER(LANG(?room) = ${L}) }\n} ORDER BY ?room ?type`,
    { highlight: ['f'], hide: ['f'], link: { fixture: 'f' }, labelCols: ['room', 'fixture'], expect: 'the fixtures', min: 6 });
  add('water', 'drain-to-sewer', t('Fixtures that drain to the sewer'), t('Which fixtures reach the sewer connection through the drainage network.'), 'services',
    `SELECT ?label ?fixture WHERE {\n  ?fixture sys:drainsTo ?d . ?d brick:feeds+ s:sewer-connection .\n  ?fixture rdfs:label ?label . FILTER(LANG(?label) = ${L})\n}`,
    { highlight: ['fixture'], hide: ['fixture'], link: { label: 'fixture' }, labelCols: ['label'], expect: 'the fixtures with a drain that reaches the sewer', min: 5 });
  add('water', 'valves', t('Valves and what each one shuts'), t('Every valve with the number of things it controls and its place; the valves light up.'), 'services',
    `SELECT ?valve ?type (COUNT(?x) AS ?controls) ?v WHERE {\n  ?v a sys:Valve ; sys:nodeType ?type ; rdfs:label ?valve .\n  OPTIONAL { ?v sys:controls ?x }\n  FILTER(LANG(?valve) = ${L})\n} GROUP BY ?v ?valve ?type ORDER BY DESC(?controls) ?valve`,
    { highlight: ['v'], hide: ['v'], link: { valve: 'v' }, labelCols: ['valve'], expect: 'the valves', min: 8 });
  add('water', 'curb-valve', t('What stops when the outdoor stop valve is closed'), t('Everything downstream of the curb valve in the meter pit, by kind of thing.'), 'services',
    `SELECT ?type (COUNT(?thing) AS ?n) WHERE {\n  s:valve-curb brick:feeds+ ?thing . ?thing sys:nodeType ?type .\n} GROUP BY ?type ORDER BY DESC(?n) ?type`,
    { expect: 'a count per kind', min: 5 });
  add('water', 'reservoir-sizing', t('The house water reservoir: how it is sized'), t('Persons, litres per person and day, days of autonomy, the usable volume and the tank (designed values): the arithmetic behind the reservoir in the cellar.'), 'services',
    `SELECT ?persons ?litres ?days ?volume ?height ?diameter WHERE {
  s:reservoir-sizing sys:persons ?persons ; sys:litresPerPersonDay ?litres ; sys:autonomyDays ?days ;
    sys:usableVolumeM3 ?volume ; sys:usableHeightM ?height ; sys:insideDiameterM ?diameter
}`,
    { expect: 'one row: 4 persons, 125 l, 2 days, 1 m3', min: 1 });
  add('water', 'reservoir-set', t('The things of the house water reservoir'), t('The tank, float valve, booster pump, pressure vessel and switch, valves and the bypass of the reservoir set in the cellar and the hall; they light up.'), 'services',
    `SELECT ?label ?type ?x WHERE {
  ?x sys:system s:system-reservoir ; sys:nodeType ?type ; rdfs:label ?label .
  FILTER(LANG(?label) = ${L})
} ORDER BY ?type ?label`,
    { highlight: ['x'], hide: ['x'], link: { label: 'x' }, labelCols: ['label'], expect: 'the nodes of the reservoir set', min: 8 });
  add('water', 'meter-feeds', t('What the water meter feeds'), t('Everything downstream of the water meter along the supply links, by kind of thing: the set and the bypass both lead to the house.'), 'services',
    `SELECT ?type (COUNT(?thing) AS ?n) WHERE {
  s:water-meter brick:feeds+ ?thing . ?thing sys:nodeType ?type .
} GROUP BY ?type ORDER BY DESC(?n) ?type`,
    { expect: 'a count per kind', min: 8 });
  add('water', 'pipes-by-diameter', t('Pipes by system and diameter'), t('Number and total length of the pipes of every system, grouped by nominal diameter.'), 'services',
    `SELECT ?system ?diameterMm (COUNT(?p) AS ?pipes) (ROUND(SUM(?len) * 10) / 10 AS ?metres) WHERE {\n  ?p a sys:Pipe ; sys:system ?sy ; sys:nominalDiameterMm ?diameterMm ; sys:lengthM ?len .\n  ?sy rdfs:label ?system . FILTER(LANG(?system) = ${L})\n} GROUP BY ?system ?diameterMm ORDER BY ?system ?diameterMm`,
    { labelCols: ['system'], expect: 'a row per system and diameter', min: 8 });
  add('water', 'hot-water', t('What the hot-water tank serves'), t('Everything downstream of the domestic hot-water tank along the supply links.'), 'services',
    `SELECT ?label ?type ?thing WHERE {\n  s:dhw-tank brick:feeds+ ?thing . ?thing rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})\n} ORDER BY ?type ?label`,
    { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'the draw-off points', min: 3 });
  add('water', 'longest-pipes', t('The ten longest pipes'), t('Pipes ranked by length, with system and diameter; the pipes light up.'), 'services',
    `SELECT ?pipe ?system ?metres ?diameterMm ?p WHERE {\n  ?p a sys:Pipe ; rdfs:label ?pipe ; sys:system ?sy ; sys:lengthM ?metres ; sys:nominalDiameterMm ?diameterMm .\n  ?sy rdfs:label ?system . FILTER(LANG(?pipe) = ${L} && LANG(?system) = ${L})\n} ORDER BY DESC(?metres) LIMIT 10`,
    { highlight: ['p'], hide: ['p'], link: { pipe: 'p' }, labelCols: ['pipe', 'system'], expect: 'ten pipes', min: 10 });

  // ======================= Heating, cooling and ventilation =======================
  add('hvac', 'heat-load', t('Rooms by design heat load'), t('Design heat load and floor area of each room (simplified EN 12831), largest first.'), 'services',
    `SELECT ?label ?load ?area ?r WHERE {\n  ?z a sys:Zone ; sys:room ?r ; sys:heatLoadW ?load ; sys:floorAreaM2 ?area .\n  ?r rdfs:label ?label . FILTER(LANG(?label) = ${L})\n} ORDER BY DESC(?load)`,
    { highlight: ['r'], hide: ['r'], link: { label: 'r' }, labelCols: ['label'], expect: 'seven rooms', min: 7 });
  add('hvac', 'loops-per-room', t('Underfloor loops per room'), t('Number of heating loops, their pipe length and heat output in each room; the rooms light up.'), 'services',
    `SELECT ?room (COUNT(?l) AS ?loops) (ROUND(SUM(?len)) AS ?pipeMetres) (SUM(?w) AS ?watts) ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?l . ?l a sys:FloorLoop ; sys:pipeLengthM ?len ; sys:powerW ?w .\n  FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY DESC(?watts)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'the heated rooms', min: 5 });
  add('hvac', 'thermostats', t('Thermostats, set points and the loops they control'), t('Each room thermostat with the room set point and how many floor loops it opens and closes.'), 'services',
    `SELECT ?thermostat ?room ?setpointC (COUNT(?l) AS ?loops) ?th WHERE {\n  ?th a sys:Thermostat ; rdfs:label ?thermostat ; sys:controls ?l .\n  ?r bot:containsElement ?th ; rdfs:label ?room ; sys:setpointC ?setpointC .\n  FILTER(LANG(?thermostat) = ${L} && LANG(?room) = ${L})\n} GROUP BY ?th ?thermostat ?room ?setpointC ORDER BY ?room`,
    { highlight: ['th'], hide: ['th'], link: { thermostat: 'th' }, labelCols: ['thermostat', 'room'], expect: 'seven thermostats', min: 7 });
  add('hvac', 'heat-pump-off', t('What stops when the heat pump is off'), t('Everything downstream of the outdoor heat pump unit: the buffer tank, the water heater and the floor loops.'), 'services',
    `SELECT ?label ?type ?thing WHERE {\n  s:hp-outdoor brick:feeds+ ?thing . ?thing rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})\n} ORDER BY ?type ?label`,
    { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'the heating side', min: 10 });
  add('hvac', 'ventilation', t('Ventilation: supply and extract per room'), t('How many supply and extract terminals each room has and the air they move; the rooms light up.'), 'services',
    `SELECT ?room (COUNT(?v) AS ?terminals) (SUM(?air) AS ?airM3h) ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?v . ?v sys:nodeType ?t . FILTER(?t IN ("vent-supply", "vent-extract") && LANG(?room) = ${L})\n  OPTIONAL { ?v sys:flowM3h ?air }\n} GROUP BY ?r ?room ORDER BY DESC(?terminals)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'the ventilated rooms', min: 3 });
  add('hvac', 'hrv-off', t('What the ventilation unit serves'), t('Everything downstream of the heat-recovery unit: the supply and extract points of the house.'), 'services',
    `SELECT ?label ?type ?thing WHERE {\n  s:hrv-unit brick:feeds+ ?thing . ?thing rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})\n} ORDER BY ?type ?label`,
    { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'the air terminals', min: 5 });
  add('hvac', 'cooling', t('Cooling units and where they sit'), t('Indoor and outdoor air-conditioning units with the room and rated power; the units light up.'), 'services',
    `SELECT ?unit ?room ?powerW ?u WHERE {\n  ?u sys:nodeType ?t ; rdfs:label ?unit . FILTER(?t IN ("ac-indoor", "ac-outdoor") && LANG(?unit) = ${L})\n  OPTIONAL { ?u sys:powerW ?powerW }\n  OPTIONAL { ?r bot:containsElement ?u . ?r rdfs:label ?room . FILTER(LANG(?room) = ${L}) }\n} ORDER BY ?unit`,
    { highlight: ['u'], hide: ['u'], link: { unit: 'u' }, labelCols: ['unit', 'room'], expect: 'the cooling units', min: 2 });

  // ======================= Network =======================
  add('network', 'data-outlets', t('Data outlets per room'), t('Network sockets counted in each room; the rooms light up.'), 'services',
    `SELECT ?room (COUNT(?o) AS ?outlets) ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?o . ?o sys:nodeType "data-outlet" . FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY DESC(?outlets) ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'the rooms with data outlets', min: 3 });
  add('network', 'router-off', t('What loses the network when the router is off'), t('Everything fed by the router: the switch, the access points and the outlets, with the room.'), 'services',
    `SELECT ?label ?type ?room ?thing WHERE {\n  s:router brick:feeds+ ?thing . ?thing rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})\n  OPTIONAL { ?r bot:containsElement ?thing . ?r rdfs:label ?room . FILTER(LANG(?room) = ${L}) }\n} ORDER BY ?room ?type`,
    { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label', 'room'], expect: 'the network devices', min: 4 });
  add('network', 'router-chain', t('From the telephone pole to the router'), t('What enters the house on the telephone line and everything downstream of it.'), 'services',
    `SELECT ?label ?type ?thing WHERE {\n  s:street-telecom brick:feeds+ ?thing . ?thing rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})\n} ORDER BY ?type ?label`,
    { highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'router, switch and outlets', min: 5 });
  add('network', 'access-points', t('Access points and network groups'), t('The VLANs of the network and how many devices each one holds.'), 'services',
    `SELECT ?group ?vlan (COUNT(?m) AS ?members) WHERE {\n  ?g sys:groupKind "vlan" ; rdfs:label ?group ; sys:vlanId ?vlan ; sys:hasMember ?m . FILTER(LANG(?group) = ${L})\n} GROUP BY ?group ?vlan ORDER BY ?vlan`,
    { labelCols: ['group'], expect: 'two VLANs', min: 2, level: 'advanced' });

  // ======================= Energy =======================
  add('energy', 'pv-strings', t('Solar modules by string'), t('Which module sits in which string and which inverter it feeds; the modules light up.'), 'services',
    `SELECT ?string ?module ?inverter ?m WHERE {\n  ?m sys:inString ?string ; rdfs:label ?module ; brick:feeds+ ?i . ?i sys:nodeType "hybrid-inverter" ; rdfs:label ?inverter .\n  FILTER(LANG(?module) = ${L} && LANG(?inverter) = ${L})\n} ORDER BY ?string ?module`,
    { highlight: ['m'], hide: ['m'], link: { module: 'm' }, labelCols: ['module', 'inverter'], expect: 'twenty-four modules', min: 24 });
  add('energy', 'pv-peak', t('Peak power per string'), t('Number of modules and total peak power in watts, per string.'), 'services',
    `SELECT ?string (COUNT(?m) AS ?modules) (SUM(?wp) AS ?peakW) WHERE {\n  ?m sys:nodeType "pv-module" ; sys:peakW ?wp ; sys:inString ?string .\n} GROUP BY ?string ORDER BY ?string`,
    { expect: 'three strings', min: 3 });
  add('energy', 'battery', t('What the battery can cover'), t('Usable energy, maximum power and the hours it lasts at a 400 W load.'), 'services',
    `SELECT ?usable ?maxKw ?hoursAt400W WHERE {\n  s:battery sys:usableKwh ?usable ; sys:maxDischargeKw ?maxKw . BIND(?usable / 0.4 AS ?hoursAt400W)\n}`,
    { expect: 'one row', min: 1 });
  add('energy', 'tariffs', t('Electricity tariffs'), t('The two tariffs of the design: import, off-peak and peak prices, feed-in price and standing charge.'), 'services',
    `SELECT ?tariff ?import ?peak ?offPeak ?export ?standing WHERE {\n  ?x a sys:Tariff ; rdfs:label ?tariff ; sys:exportPerKwh ?export ; sys:standingPerMonth ?standing .\n  OPTIONAL { ?x sys:importPerKwh ?import } OPTIONAL { ?x sys:importPeakPerKwh ?peak } OPTIONAL { ?x sys:importOffPeakPerKwh ?offPeak }\n  FILTER(LANG(?tariff) = ${L})\n} ORDER BY ?tariff`,
    { labelCols: ['tariff'], expect: 'two tariffs', min: 2 });
  add('energy', 'climate-months', t('Solar irradiation by month in the design'), t('The monthly climate figures the energy design uses: irradiation per day and mean temperature.'), 'services',
    `SELECT ?month ?ghiKwhM2Day ?tempMeanC WHERE {\n  ?c a sys:ClimateMonth ; sys:month ?month ; sys:ghiKwhM2Day ?ghiKwhM2Day ; sys:tempMeanC ?tempMeanC .\n} ORDER BY ?month`,
    { expect: 'twelve months', min: 12 });

  add('energy', 'pv-orientation', t('Roof array: tilt, azimuth and size'), t('The array on the roof plane: module count, peak power, tilt and azimuth from true north.'), 'services',
    `SELECT ?array ?modules ?peakW ?tilt ?azimuth WHERE {\n  s:array-se rdfs:label ?array ; sys:moduleCount ?modules ; sys:peakW ?peakW ; sys:tiltDeg ?tilt ; sys:azimuthDeg ?azimuth . FILTER(LANG(?array) = ${L})\n}`,
    { labelCols: ['array'], expect: 'one array', min: 1 });

  // ======================= Safety =======================
  add('safety', 'smoke-per-room', t('Smoke detectors per room'), t('How many smoke detectors each room has; the rooms light up.'), 'services',
    `SELECT ?room (COUNT(?d) AS ?detectors) ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?d . ?d sys:nodeType "smoke-detector" . FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'four rooms with detectors', min: 4 });
  add('safety', 'rcd-coverage', t('Which RCD protects each room'), t('The sockets of every room with the residual-current device upstream of them.'), 'services',
    `SELECT ?room ?rcd (COUNT(?s) AS ?sockets) WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?s . ?s sys:nodeType "socket" .\n  ?rc a sys:Rcd ; rdfs:label ?rcd ; brick:feeds+ ?s .\n  FILTER(LANG(?room) = ${L} && LANG(?rcd) = ${L})\n} GROUP BY ?room ?rcd ORDER BY ?room ?rcd`,
    { labelCols: ['room', 'rcd'], expect: 'rooms with their RCD', min: 5 });
  add('safety', 'smoke-detectors', t('Smoke detectors, where and on which circuit'), t('Each detector with its room and the circuit that powers it; the detectors light up.'), 'services',
    `SELECT ?detector ?room ?circuit ?d WHERE {\n  ?d sys:nodeType "smoke-detector" ; rdfs:label ?detector . ?r bot:containsElement ?d ; rdfs:label ?room .\n  OPTIONAL { ?g sys:hasMember ?d ; a sys:Circuit ; rdfs:label ?circuit . FILTER(LANG(?circuit) = ${L}) }\n  FILTER(LANG(?detector) = ${L} && LANG(?room) = ${L})\n} ORDER BY ?room`,
    { highlight: ['d'], hide: ['d'], link: { detector: 'd' }, labelCols: ['detector', 'room', 'circuit'], expect: 'four detectors', min: 4 });
  add('safety', 'alarms', t('Alarms, detectors and their state at the start'), t('Smoke and CO detectors with their state (ok or alarm).'), 'services',
    `SELECT ?detector ?type ?state ?d WHERE {\n  ?d sys:nodeType ?type ; rdfs:label ?detector ; cad:state ?state . FILTER(?type IN ("smoke-detector", "co-detector") && LANG(?detector) = ${L})\n} ORDER BY ?type ?detector`,
    { highlight: ['d'], hide: ['d'], link: { detector: 'd' }, labelCols: ['detector'], expect: 'the detectors', min: 4 });

  // ======================= Thermal envelope =======================
  add('thermal', 'south-windows', t('South-facing windows: area and g-value'), t('Windows whose outward normal points between 135 and 225 degrees from true north, with area and solar transmittance; the windows light up.'), 'services',
    `SELECT ?label ?az ?area ?g ?w WHERE {\n  ?s a sys:Surface ; sys:kind "window" ; sys:azimuthDeg ?az ; sys:areaM2 ?area ; sys:gValue ?g ; sys:element ?w .\n  ?w rdfs:label ?label . FILTER(?az >= 135 && ?az <= 225 && LANG(?label) = ${L})\n} ORDER BY ?az`,
    { highlight: ['w'], hide: ['w'], link: { label: 'w' }, labelCols: ['label'], expect: 'the south-facing windows', min: 3 });
  add('thermal', 'surfaces-bathroom', t('Surfaces of the bathroom with U-values'), t('Every surface that bounds the bathroom: kind, what is on the other side, area and U-value; the walls and slabs light up.'), 'services',
    `SELECT ?kind ?boundary ?area ?u ?e WHERE {\n  ?room cad:ifcName "Bad" .\n  ?s sys:room ?room ; sys:kind ?kind ; sys:boundary ?boundary ; sys:areaM2 ?area .\n  OPTIONAL { ?s sys:uValue ?u } OPTIONAL { ?s sys:element ?e }\n} ORDER BY ?kind`,
    { highlight: ['e'], hide: ['e'], link: { kind: 'e' }, expect: 'the surfaces of the bathroom', min: 5 });
  add('thermal', 'surfaces-of-room', t('Surfaces of the selected room'), t('Kind, orientation, area and U-value of every surface of the selected room. Select a room first.'), 'services',
    `SELECT ?kind ?boundary ?azimuth ?area ?u ?e WHERE {\n  ?s sys:room ${sx} ; sys:kind ?kind ; sys:boundary ?boundary ; sys:areaM2 ?area .\n  OPTIONAL { ?s sys:azimuthDeg ?azimuth } OPTIONAL { ?s sys:uValue ?u } OPTIONAL { ?s sys:element ?e }\n} ORDER BY ?kind ?azimuth`,
    { needs: 'room', sample: 'room:Wohnen', highlight: ['e'], hide: ['e'], link: { kind: 'e' }, expect: 'the surfaces of the room', min: 5 });
  add('thermal', 'by-orientation', t('Envelope area by orientation'), t('Exterior wall and window area added up by compass direction of the outward normal (true north).'), 'services',
    `SELECT ?direction ?kind (COUNT(?s) AS ?surfaces) (ROUND(SUM(?area) * 10) / 10 AS ?areaM2) WHERE {\n  ?s a sys:Surface ; sys:boundary "outside" ; sys:kind ?kind ; sys:azimuthDeg ?az ; sys:areaM2 ?area . FILTER(?kind IN ("wall", "window", "door"))\n  BIND(IF(?az >= 315 || ?az < 45, "N", IF(?az < 135, "E", IF(?az < 225, "S", "W"))) AS ?direction)\n} GROUP BY ?direction ?kind ORDER BY ?direction ?kind`,
    { expect: 'a row per direction and kind', min: 6 });
  add('thermal', 'glazing-per-room', t('Window area and g-value per room'), t('Glazed area of each room, the average solar transmittance of its windows and the share of the floor area.'), 'services',
    `SELECT ?room (ROUND(SUM(?area) * 100) / 100 AS ?glazedM2) (ROUND(AVG(?g) * 100) / 100 AS ?avgG) ?r WHERE {\n  ?s a sys:Surface ; sys:kind "window" ; sys:room ?r ; sys:areaM2 ?area ; sys:gValue ?g .\n  ?r rdfs:label ?room . FILTER(LANG(?room) = ${L})\n} GROUP BY ?r ?room ORDER BY DESC(?glazedM2)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'the rooms with windows', min: 4 });
  add('thermal', 'daylight', t('Daylight ratio of each room'), t('Window area as a share of floor area, and the illuminance the model starts with; the rooms light up.'), 'services',
    `SELECT ?room ?daylightRatio ?windowAreaM2 ?illuminanceLx ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; sys:daylightRatio ?daylightRatio ; sys:windowAreaM2 ?windowAreaM2 ; sys:illuminanceLx ?illuminanceLx .\n  FILTER(LANG(?room) = ${L})\n} ORDER BY DESC(?daylightRatio)`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'seven rooms', min: 7 });
  add('thermal', 'u-values', t('U-values of the constructions'), t('The wall, roof, floor and glazing build-ups with their U-value and heat capacity, best insulated first.'), 'services',
    `SELECT ?construction ?uValue ?heatCapacity WHERE {\n  ?c a sys:Construction ; rdfs:label ?construction ; sys:uValue ?uValue . OPTIONAL { ?c sys:arealHeatCapacity ?heatCapacity }\n  FILTER(LANG(?construction) = ${L})\n} ORDER BY ?uValue`,
    { labelCols: ['construction'], expect: 'seven constructions', min: 5 });

  // ======================= States and rules =======================
  add('states', 'room-variables', t('State variables a room can have'), t('Name, range and unit of the variables that apply to rooms.'), 'services',
    `SELECT ?label ?min ?max ?unit ?default WHERE {\n  ?v a sys:StateVariable ; sys:appliesToClass bot:Space ; rdfs:label ?label ; sys:min ?min ; sys:max ?max ; sys:unitLabel ?unit .\n  OPTIONAL { ?v sys:defaultValue ?default } FILTER(LANG(?label) = ${L})\n} ORDER BY ?label`,
    { labelCols: ['label'], expect: 'the room variables', min: 6 });
  add('states', 'levels', t('Levels of the room air temperature'), t('The bands of the air temperature as offsets from the room set point: cold, cool, comfortable, warm, hot.'), 'services',
    `SELECT ?order ?label ?lower ?upper ?color WHERE {\n  ?l sys:levelOf s:var-room-air-temperature ; sys:order ?order ; rdfs:label ?label ; sys:lowerOffset ?lower ; sys:upperOffset ?upper ; sys:color ?color .\n  FILTER(LANG(?label) = ${L})\n} ORDER BY ?order`,
    { labelCols: ['label'], expect: 'five bands', min: 5 });
  add('states', 'comfortable', t('Rooms at a comfortable temperature'), t('Rooms whose air temperature is within the comfortable band around their set point; the rooms light up.'), 'services',
    `SELECT ?label ?t ?setpoint ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?label ; sys:airTemperatureC ?t ; sys:setpointC ?setpoint .\n  s:lvl-room-air-temperature-comfortable sys:lowerOffset ?lo ; sys:upperOffset ?hi .\n  FILTER(?t - ?setpoint >= ?lo && ?t - ?setpoint < ?hi && LANG(?label) = ${L})\n} ORDER BY ?label`,
    { highlight: ['r'], hide: ['r'], link: { label: 'r' }, labelCols: ['label'], expect: 'the rooms at set point', min: 3 });
  add('states', 'room-readings', t('Room readings at the start'), t('Air temperature, humidity, CO2 and occupancy the model starts every room with.'), 'services',
    `SELECT ?room ?airTemperatureC ?relativeHumidityPct ?co2Ppm ?occupancy ?r WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; sys:airTemperatureC ?airTemperatureC ; sys:relativeHumidityPct ?relativeHumidityPct ; sys:co2Ppm ?co2Ppm ; sys:occupancy ?occupancy .\n  FILTER(LANG(?room) = ${L})\n} ORDER BY ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'seven rooms', min: 7 });
  add('states', 'rules', t('The behaviour rules'), t('Every rule of the model with its kind and what it says, in your language.'), 'services',
    `SELECT ?rule ?kind ?text WHERE {\n  ?x a sys:Rule ; rdfs:label ?rule ; sys:ruleKind ?kind ; rdfs:comment ?text .\n  FILTER(LANG(?rule) = ${L} && LANG(?text) = ${L})\n} ORDER BY ?kind ?rule`,
    { labelCols: ['rule'], expect: 'fifteen rules', min: 10, level: 'advanced' });
  add('states', 'off-at-start', t('Things that start off or closed'), t('Devices whose default state is off or closed, counted by type.'), 'services',
    `SELECT ?type ?state (COUNT(?d) AS ?n) WHERE {\n  ?d a sys:Device ; sys:nodeType ?type ; cad:state ?state . FILTER(?state IN ("off", "closed", "idle"))\n} GROUP BY ?type ?state ORDER BY DESC(?n)`,
    { expect: 'types that start off', min: 3 });
  // ======================= Geometry and proximity =======================
  add('geometry', 'near-stair', t('The 10 things nearest the staircase'), t('Ranked by geof3:distance3D from the centre of the spiral stair: walls, beams, sockets, lights and pipe fittings of the whole graph in one query, each measured from its centre.'), ['house', 'services'],
    nearest(env, { kind: 'class', cls: 'IfcStair' }), { ...NEAR_COLS, expect: 'ten things of the house and of the services', min: 10 });
  add('geometry', 'near-stair-runs', t('The 10 cables and pipes nearest the staircase'), t('Runs have no centre, so they are ranked by the distance from the stair to the nearest point of their polyline (geo3:asWKT3D).'), 'services',
    nearest(env, { kind: 'class', cls: 'IfcStair' }, { mode: 'runs' }), { ...NEAR_COLS, expect: 'ten cables and pipes', min: 10 });
  add('geometry', 'near-selected', t('The 10 things nearest the selected thing'), t('The ten closest elements and devices of the house and the services to what you selected, from centre to centre. Select anything first.'), ['house', 'services'],
    nearest(env, { kind: 'iri', iri: sel ? sel.iri : IRI_BASE + 'none' }), { ...NEAR_COLS, needs: 'selection', sample: 'room:Wohnen', expect: 'ten things around the selection', min: 10 });
  add('geometry', 'within-2m', t('Everything within 2 m of the selected thing'), t('All elements, devices and runs at most two metres from what you selected, nearest first (a run counts by its nearest point). Select anything first.'), ['house', 'services'],
    nearest(env, { kind: 'iri', iri: sel ? sel.iri : IRI_BASE + 'none' }, { limit: 300, within: 2, mode: 'both' }), { ...NEAR_COLS, needs: 'selection', sample: 'svc:sock-wohnen-1', expect: 'the things within two metres', min: 3 });
  add('geometry', 'near-point', t('The 10 things nearest a point'), t('Ten closest things to the centre of the living room (5.85, 2.005, 1.25 m); edit the POINT in the SPARQL tab.'), ['house', 'services'],
    nearest(env, { kind: 'point', xyz: P }), { ...NEAR_COLS, expect: 'ten things round the point', min: 10 });
  add('geometry', 'in-room', t('What is in the selected room'), t('The elements, devices and cable or pipe runs of the selected room (bot:containsElement, and runs whose two ends are in it). Select a room first.'), ['house', 'services'],
    `SELECT ?thing ?label ?type ?part WHERE {
  { ${sx} bot:containsElement ?thing . ?thing cad:ifcClass ?type }
  UNION
  { ?thing a sys:Run ; sys:from ?a ; sys:to ?b ; a ?rc . ${sx} bot:containsElement ?a , ?b . FILTER(?rc IN (sys:Cable, sys:Pipe, sys:Duct)) BIND(STRAFTER(STR(?rc), "#") AS ?type) }
  ?thing rdfs:label ?label .
  OPTIONAL { ?thing sys:system ?sy . ?sy rdfs:label ?sl . FILTER(LANG(?sl) = ${L}) }
  BIND(COALESCE(?sl, "${t('House')}") AS ?part)
  FILTER(LANG(?label) = ${L} && !(?type IN ("IfcOpeningElement", "IfcAnnotation", "IfcVirtualElement")))
} ORDER BY ?part ?type ?label`,
    { needs: 'room', sample: 'room:Küche', highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'what lies inside the room', min: 5 });
  add('geometry', 'on-wall', t('What is on the selected wall'), t('Doors and windows set in the wall, cables and pipes that pass through it and parts that bear on it. Select a wall first.'), ['house', 'services'],
    `SELECT ?thing ?label ?relation WHERE {
  { ?thing cad:fillsWall ${sx} BIND("${t('set in the wall')}" AS ?relation) }
  UNION { ?thing sys:penetrates ${sx} BIND("${t('passes through')}" AS ?relation) }
  UNION { ?thing sys:bearsOn ${sx} BIND("${t('rests on it')}" AS ?relation) }
  ?thing rdfs:label ?label . FILTER(LANG(?label) = ${L})
} ORDER BY ?relation ?label`,
    { needs: 'selection', sample: 'house:Wand-Ext-ERDG-2', highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'what is set in, through or on the wall', min: 2 });
  add('geometry', 'above-room', t('What is above the selected room'), t('Things whose centre lies over the footprint of the room box (above its top). The box is the bounding box of the room boundary, so open-plan rooms overlap. Select a room first.'), ['house', 'services'],
    `SELECT ?thing ?label ?type WHERE {
  ${sx} geo:hasGeometry/geo3:box ?box ; geo3:z ?rz .
  BIND(xsd:decimal(REPLACE(STR(?box), "^.* ([-0-9.]+)[)]$", "$1")) AS ?top)
  ?thing a bot:Element ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z ; rdfs:label ?label ; cad:ifcClass ?type .
  FILTER(?z > ?top && geof3:contains3D(?box, STRDT(CONCAT("POINT Z(", STR(?x), " ", STR(?y), " ", STR(?rz), ")"), geo3:wktLiteral3D)) && LANG(?label) = ${L} && !(?type IN ("IfcOpeningElement", "IfcAnnotation", "IfcVirtualElement")))
} ORDER BY ?z ?label`,
    { needs: 'room', sample: 'room:Bad', highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'what lies above', min: 3 });
  add('geometry', 'below-room', t('What is below the selected room'), t('Things whose centre lies under the footprint of the room box (below its floor): slabs, layers, foundations. The box is the bounding box of the room boundary. Select a room first.'), ['house', 'services'],
    `SELECT ?thing ?label ?type WHERE {
  ${sx} geo:hasGeometry/geo3:box ?box ; geo3:z ?rz .
  BIND(xsd:decimal(REPLACE(STR(?box), "^BOX3D[(][-0-9.]+ [-0-9.]+ ([-0-9.]+),.*$", "$1")) AS ?bottom)
  ?thing a bot:Element ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z ; rdfs:label ?label ; cad:ifcClass ?type .
  FILTER(?z < ?bottom && geof3:contains3D(?box, STRDT(CONCAT("POINT Z(", STR(?x), " ", STR(?y), " ", STR(?rz), ")"), geo3:wktLiteral3D)) && LANG(?label) = ${L} && !(?type IN ("IfcOpeningElement", "IfcAnnotation", "IfcVirtualElement")))
} ORDER BY DESC(?z) ?label`,
    { needs: 'room', sample: 'room:Wohnen', highlight: ['thing'], hide: ['thing'], link: { label: 'thing' }, labelCols: ['label'], expect: 'what lies below', min: 1 });
  // ======================= Weather (the weather file) =======================
  add('weather', 'hottest-day', t('The hottest day of 2025'), t('The day with the highest daily maximum, its irradiation and mean temperature.'), 'weather',
    `SELECT ?date ?tmax_C ?ghi_kWh_m2 ?tmean_C WHERE {\n  wx:coll-y2025-day-tmax sosa:hasMember ?o . ?o sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?tmax_C .\n  wx:coll-y2025-day-ghi sosa:hasMember ?g . ?g sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?ghi_kWh_m2 .\n  wx:coll-y2025-day-tmean sosa:hasMember ?m . ?m sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?tmean_C .\n  ?day time:hasBeginning ?b . ?b time:inXSDDateTimeStamp ?date .\n} ORDER BY DESC(?tmax_C) LIMIT 1`,
    { expect: 'one day', min: 1 });
  add('weather', 'irradiation-months', t('Irradiation per month: typical year against 2025'), t('Global horizontal irradiation per calendar month in kWh/m², the real year each typical month comes from.'), 'weather',
    `SELECT ?month ?tmy_kWh_m2 ?tmy_from_year ?y2025_kWh_m2 (ROUND((?y - ?t) * 10) / 10 AS ?diff_kWh_m2) WHERE {\n  wx:coll-tmy-month-ghi sosa:hasMember ?a . ?a w:calendarMonth ?month ; w:sourceYear ?tmy_from_year ; sosa:hasSimpleResult ?t .\n  wx:coll-y2025-month-ghi sosa:hasMember ?b . ?b w:calendarMonth ?month ; sosa:hasSimpleResult ?y .\n  BIND(?t AS ?tmy_kWh_m2) BIND(?y AS ?y2025_kWh_m2)\n} ORDER BY ?month`,
    { expect: 'twelve months', min: 12 });
  add('weather', 'sunniest-days', t('The five sunniest days of 2025'), t('The days with the highest global irradiation, with their mean temperature.'), 'weather',
    `SELECT ?date ?ghi_kWh_m2 ?tmean_C WHERE {\n  wx:coll-y2025-day-ghi sosa:hasMember ?o . ?o sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?ghi_kWh_m2 .\n  wx:coll-y2025-day-tmean sosa:hasMember ?m . ?m sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?tmean_C .\n  ?day time:hasBeginning ?b . ?b time:inXSDDateTimeStamp ?date .\n} ORDER BY DESC(?ghi_kWh_m2) LIMIT 5`,
    { expect: 'five days', min: 5 });
  add('weather', 'frost-days', t('Frost days of 2025 by month'), t('Days with a daily minimum below 0 °C, counted per month, with the coldest minimum of the month.'), 'weather',
    `SELECT ?month (COUNT(?o) AS ?frost_days) (MIN(?tmin) AS ?coldest_C) WHERE {\n  wx:coll-y2025-day-tmin sosa:hasMember ?o . ?o w:calendarMonth ?month ; sosa:hasSimpleResult ?tmin . FILTER(?tmin < 0)\n} GROUP BY ?month ORDER BY ?month`,
    { expect: 'the frosty months', min: 3 });
  add('weather', 'coldest-day', t('The coldest day of the typical year and of 2025'), t('The lowest daily minimum of each source and the date it happened.'), 'weather',
    `SELECT ?source ?date ?tmin_C WHERE {\n  { SELECT ?src (MIN(?v) AS ?tmin_C) WHERE { ?c w:aggregationPeriod time:unitDay ; w:aggregation w:agg-Minimum ; w:source ?src ; sosa:hasMember ?o . ?o sosa:hasSimpleResult ?v } GROUP BY ?src }\n  ?c2 w:aggregationPeriod time:unitDay ; w:aggregation w:agg-Minimum ; w:source ?src ; sosa:hasMember ?o2 .\n  ?o2 sosa:hasSimpleResult ?tmin_C ; sosa:phenomenonTime ?d . ?d time:hasBeginning ?b . ?b time:inXSDDateTimeStamp ?date .\n  ?src rdfs:label ?source . FILTER(LANG(?source) = ${L})\n} ORDER BY ?tmin_C`,
    { labelCols: ['source'], expect: 'one day per source', min: 2, level: 'advanced' });
  add('weather', 'typical-months', t('Which real year each typical month comes from'), t('The year each month of the typical meteorological year was taken from, with its mean temperature and irradiation.'), 'weather',
    `SELECT ?month ?from_year ?tmean_C ?ghi_kWh_m2 WHERE {\n  ?tm a w:TypicalMonth ; w:calendarMonth ?month ; w:sourceYear ?from_year .\n  wx:coll-tmy-month-tmean sosa:hasMember ?t . ?t w:calendarMonth ?month ; sosa:hasSimpleResult ?tmean_C .\n  wx:coll-tmy-month-ghi sosa:hasMember ?g . ?g w:calendarMonth ?month ; sosa:hasSimpleResult ?ghi_kWh_m2 .\n} ORDER BY ?month`,
    { expect: 'twelve months', min: 12, level: 'advanced' });
  // ======================= Cross-graph (house + services + weather in one store) =======================
  add('cross', 'rooms-coldest-day', t('The rooms against the coldest day of 2025'), t('Each room of the house with the outdoor temperature observed at the site on the coldest day of 2025. The hinge is the site IRI.'), ['house', 'weather'],
    `SELECT ?room ?storey ?date ?outdoor_tmin_C ?outdoor_tmean_C WHERE {
  ?site a bot:Site ; bot:hasSubElement ?building . ?building bot:hasStorey ?st . ?st bot:hasSpace ?r .
  ?r cad:ifcName ?room . ?st cad:ifcName ?storey .
  { SELECT (MIN(?v) AS ?outdoor_tmin_C) WHERE { wx:coll-y2025-day-tmin sosa:hasMember ?o0 . ?o0 sosa:hasSimpleResult ?v } }
  wx:coll-y2025-day-tmin sosa:hasMember ?o . ?o sosa:hasSimpleResult ?outdoor_tmin_C ; sosa:hasFeatureOfInterest ?site ; sosa:phenomenonTime ?day .
  wx:coll-y2025-day-tmean sosa:hasMember ?m . ?m sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?outdoor_tmean_C .
  ?day time:hasBeginning ?b . ?b time:inXSDDateTimeStamp ?date .
} ORDER BY ?storey ?room`,
    { store: 'all', expect: 'a row per room', min: 7, level: 'advanced' });
  add('cross', 'heat-load-vs-outdoor', t('Heat load and set point against the coldest night'), t('Room design heat load and set point beside the coldest outdoor minimum of 2025: how far the heating has to lift each room.'), ['services', 'weather'],
    `SELECT ?room ?heatLoadW ?setpointC ?outdoor_tmin_C (ROUND((?setpointC - ?outdoor_tmin_C) * 10) / 10 AS ?lift_K) ?r WHERE {
  ?r a bot:Space ; rdfs:label ?room ; sys:heatLoadW ?heatLoadW ; sys:setpointC ?setpointC . FILTER(LANG(?room) = ${L})
  { SELECT (MIN(?v) AS ?outdoor_tmin_C) WHERE { wx:coll-y2025-day-tmin sosa:hasMember ?o0 . ?o0 sosa:hasSimpleResult ?v } }
} ORDER BY DESC(?lift_K) ?room`,
    { store: 'all', highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'a row per room', min: 7, level: 'advanced' });
  add('cross', 'pv-best-month', t('The solar array and the best month of irradiation'), t('The roof array (peak power, tilt, azimuth) with the month of highest irradiation at the site, in 2025 and in the typical year.'), ['services', 'weather'],
    `SELECT ?array ?peak_W ?tilt ?azimuth ?source ?best_month ?ghi_kWh_m2 ?climate_ghi_kWh_m2_day WHERE {
  s:array-se sys:peakW ?peak_W ; sys:tiltDeg ?tilt ; sys:azimuthDeg ?azimuth ; rdfs:label ?array . FILTER(LANG(?array) = ${L})
  s:site skos:exactMatch ?site .
  { SELECT ?coll (MAX(?v) AS ?ghi_kWh_m2) WHERE {
      VALUES ?coll { wx:coll-y2025-month-ghi wx:coll-tmy-month-ghi } ?coll sosa:hasMember ?o0 . ?o0 sosa:hasSimpleResult ?v } GROUP BY ?coll }
  ?coll w:source ?src ; sosa:hasMember ?o . ?o sosa:hasFeatureOfInterest ?site ; w:calendarMonth ?best_month ; sosa:hasSimpleResult ?ghi_kWh_m2 .
  ?src rdfs:label ?source . FILTER(LANG(?source) = ${L})
  ?cm a sys:ClimateMonth ; sys:month ?best_month ; sys:ghiKwhM2Day ?climate_ghi_kWh_m2_day .
} ORDER BY ?source`,
    { store: 'all', labelCols: ['array', 'source'], expect: 'one row per source', min: 2, level: 'advanced' });
  add('cross', 'pv-yield', t('Rough solar yield per month, 2025'), t('Peak power of the array times the irradiation of the month at the site and a performance ratio of 0.8: a first estimate in kWh.'), ['services', 'weather'],
    `SELECT ?month ?ghi_kWh_m2 ?peakKw (ROUND(?peakKw * ?ghi_kWh_m2 * 0.8) AS ?yield_kWh) WHERE {
  s:array-se sys:peakW ?peakW . BIND(?peakW / 1000 AS ?peakKw)
  wx:coll-y2025-month-ghi sosa:hasMember ?o . ?o w:calendarMonth ?month ; sosa:hasSimpleResult ?ghi_kWh_m2 .
} ORDER BY ?month`,
    { store: 'all', expect: 'twelve months', min: 12, level: 'advanced' });
  // ======================= Materials and quantities (the services file of 2026-11-30 and later) =======================
  add('materials', 'mass-by-material', t('Mass of each material in the house'), t('Every quantity line summed by material: the heaviest materials of the building, in kg.'), 'services',
    `SELECT ?material (SUM(?m) AS ?massKg) WHERE {
  ?q a sys:QuantityLine ; sys:ofMaterial ?mat ; sys:massKg ?m .
  ?mat rdfs:label ?material . FILTER(LANG(?material) = ${L})
} GROUP BY ?material ORDER BY DESC(?massKg) LIMIT 15`,
    { labelCols: ['material'], expect: 'the fifteen heaviest materials', min: 15 });
  add('materials', 'purchase-list', t('The purchase list'), t('Every item to buy: net quantity, waste allowance, quantity to order (whole packs) and the number of packs. No prices.'), 'services',
    `SELECT ?item ?unit ?net ?waste ?order ?packs WHERE {
  ?p a sys:PurchaseItem ; rdfs:label ?item ; sys:unit ?unit ; sys:netQuantity ?net ; sys:wastePercent ?waste ; sys:orderQuantity ?order ; sys:orderPacks ?packs .
  FILTER(LANG(?item) = ${L})
} ORDER BY ?item`,
    { labelCols: ['item'], expect: 'one row per purchase item', min: 100 });
  add('materials', 'concrete-elements', t('Elements made with concrete'), t('Elements that are a concrete material, or have a concrete layer in their build-up; they light up in 3D.'), ['house', 'services'],
    `SELECT DISTINCT ?label ?el WHERE {
  { ?el sys:madeOf ?m } UNION { ?el sys:hasBuildUp ?bu . ?bu sys:hasLayer ?l . ?l sys:layerMaterial ?m }
  ?m sys:category s:matcat-concrete .
  ?el rdfs:label ?label . FILTER(LANG(?label) = ${L})
} ORDER BY ?label`,
    { highlight: ['el'], hide: ['el'], link: { label: 'el' }, labelCols: ['label'], expect: 'the concrete elements', min: 20 });
  add('materials', 'wall-buildup', t('The exterior wall build-up with its conductivities'), t('The layers of the exterior wall from the outside in: material, thickness and conductivity λ, with the computed and the declared U-value.'), 'services',
    `SELECT ?order ?material ?thickness ?lambda ?uComputed ?uDeclared WHERE {
  s:bu-wall-ext sys:hasLayer ?l ; sys:uValueComputed ?uComputed ; sys:uValueDeclared ?uDeclared .
  ?l sys:layerOrder ?order ; sys:layerMaterial ?m ; sys:thicknessM ?thickness .
  ?m rdfs:label ?material ; sys:thermalConductivityWmK ?lambda . FILTER(LANG(?material) = ${L})
} ORDER BY ?order`,
    { labelCols: ['material'], expect: 'five layers', min: 5 });
  add('materials', 'roof-tiles', t('How many roof tiles'), t('Roof, ridge and verge tiles: the net count and what to order.'), 'services',
    `SELECT ?item ?net ?order WHERE {
  VALUES ?p { s:buy-roof-tiles s:buy-ridge-tiles s:buy-verge-tiles }
  ?p rdfs:label ?item ; sys:netQuantity ?net ; sys:orderQuantity ?order . FILTER(LANG(?item) = ${L})
} ORDER BY ?item`,
    { labelCols: ['item'], expect: 'three tile kinds', min: 3 });
  add('materials', 'cutting-list', t('The timber cutting list'), t('Sawn timber by cross-section and piece length: how many pieces of each.'), 'services',
    `SELECT ?section ?length ?pieces WHERE {
  ?p a sys:PurchaseItem ; sys:category s:matcat-timber ; sys:section ?section ; sys:pieceLengthM ?length ; sys:netQuantity ?pieces .
  FILTER(CONTAINS(STR(?p), "buy-cut-"))
} ORDER BY ?section ?length`,
    { expect: 'one row per section and length', min: 5 });
  add('materials', 'cable-metres', t('Cable metres by cross-section'), t('Every cable type with its conductor cross-section, the metres needed and the metres to buy.'), 'services',
    `SELECT ?cable ?mm2 ?net ?order WHERE {
  ?p a sys:PurchaseItem ; sys:crossSectionMm2 ?mm2 ; rdfs:label ?cable ; sys:netQuantity ?net ; sys:orderQuantity ?order .
  FILTER(CONTAINS(STR(?p), "buy-cable-") && LANG(?cable) = ${L})
} ORDER BY DESC(?mm2) ?cable`,
    { labelCols: ['cable'], expect: 'one row per cable type', min: 15 });
  add('materials', 'heaviest-elements', t('The ten heaviest elements'), t('Quantity lines summed by element: where the mass of the house is; the elements light up.'), ['house', 'services'],
    `SELECT ?label (SUM(?m) AS ?massKg) ?el WHERE {
  ?q a sys:QuantityLine ; sys:quantityOf ?el ; sys:massKg ?m .
  ?el rdfs:label ?label . FILTER(LANG(?label) = ${L})
} GROUP BY ?el ?label ORDER BY DESC(?massKg) LIMIT 10`,
    { highlight: ['el'], hide: ['el'], link: { label: 'el' }, labelCols: ['label'], expect: 'ten elements', min: 10 });
  add('materials', 'wool-elements', t('Where the mineral wool is'), t('Elements with mineral wool: its net volume and area in each, from the quantity lines.'), ['house', 'services'],
    `SELECT ?label ?volume ?area ?el WHERE {
  ?q sys:ofMaterial s:mat-insulation-mineral-wool ; sys:quantityOf ?el ; sys:netVolumeM3 ?volume ; sys:areaM2 ?area .
  OPTIONAL { ?el rdfs:label ?label . FILTER(LANG(?label) = ${L}) }
} ORDER BY ?label`,
    { highlight: ['el'], hide: ['el'], link: { label: 'el' }, labelCols: ['label'], expect: 'the elements with mineral wool', min: 2, level: 'advanced' });
  // ======================= Gas, extract air and rainwater (the services file of 2026-12-01 and 2026-12-02; the expected rows are the data's own: queries-2026-12-02/example-56 to 67) =======================
  const gcyl = 'VALUES ?c { s:gas-cyl-1 s:gas-cyl-2 }';
  add('gas', 'fed-by-cylinders', t('What the two propane cylinders feed'), t('Everything downstream of the cylinders along the gas path: regulator, valves, solenoid, shut-off, socket, hob and burners.'), 'services',
    `SELECT DISTINCT ?label WHERE {
  ${gcyl}
  ?c brick:feeds+ ?t . ?t rdfs:label ?label . FILTER(LANG(?label) = ${L})
} ORDER BY ?label`, { expect: '10 things', min: 10 });
  add('gas', 'gas-path-order', t('The gas path in order'), t('The steps of the gas path from the cylinders to the burners (sys:gasPathStep 1 to 8).'), 'services',
    `SELECT ?step ?label WHERE {
  ?n sys:gasPathStep ?step ; rdfs:label ?label . FILTER(LANG(?label) = ${L})
} ORDER BY ?step ?label`, { expect: '12 rows: steps 1 to 8', min: 12 });
  add('gas', 'near-the-gas-pipe', t('What lies within 1 m of the gas pipe'), t('Everything other than the gas installation within one metre of a point of a gas pipe (squared distances: the engine has no square root).'), 'services',
    `SELECT DISTINCT ?label WHERE {
  ?pt a sys:PipePoint ; sys:pointOf ?run ; geo3:x ?px ; geo3:y ?py ; geo3:z ?pz .
  ?t a sys:Device ; sys:system ?sys ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z ; rdfs:label ?label .
  FILTER(?sys != s:system-gas && ?sys != s:system-structure && LANG(?label) = ${L} && ((?x - ?px) * (?x - ?px) + (?y - ?py) * (?y - ?py) + (?z - ?pz) * (?z - ?pz)) < 1.0)
} ORDER BY ?label`, { expect: '47 things', min: 47, level: 'advanced' });
  add('gas', 'needs-combustion-air', t('Appliances that need combustion air, in rooms with an extract device'), t('The room-air dependent appliance (the gas hob), its room and the extract point of that room.'), 'services',
    `SELECT ?appliance ?room ?extract WHERE {
  ?a sys:roomAirDependent true ; rdfs:label ?appliance .
  ?r bot:containsElement ?a ; bot:containsElement ?e ; rdfs:label ?room .
  ?e sys:nodeType "vent-extract" ; rdfs:label ?extract .
  FILTER(LANG(?appliance) = ${L} && LANG(?room) = ${L} && LANG(?extract) = ${L})
}`, { expect: 'one row', min: 1 });
  add('gas', 'valves-and-states', t('The gas valves and their states'), t('The entry valve, the solenoid valve, the thermal shut-off and the appliance socket with the state they start in.'), 'services',
    `SELECT ?type ?label ?state WHERE {
  ?v sys:nodeType ?type ; cad:state ?state ; rdfs:label ?label .
  FILTER(?type IN ("gas-valve", "gas-solenoid", "gas-tae", "gas-socket") && LANG(?label) = ${L})
} ORDER BY ?type`, { expect: '4 rows', min: 4 });
  add('gas', 'both-empty-by-kind', t('What stops when both cylinders are empty, by kind of thing'), t('Everything downstream of the cylinders counted by node type.'), 'services',
    `SELECT ?type (COUNT(DISTINCT ?t) AS ?n) WHERE {
  ${gcyl}
  ?c brick:feeds+ ?t . ?t sys:nodeType ?type
} GROUP BY ?type ORDER BY ?type`, { expect: '7 kinds', min: 7 });
  add('gas', 'cylinders', t('The cylinders with role, content and capacity'), t('The service and the reserve cylinder with the propane they hold now.'), 'services',
    `SELECT ?label ?role ?kg ?capacity WHERE {
  ?c sys:nodeType "gas-cylinder" ; rdfs:label ?label ; sys:cylinderRole ?role ; sys:contentKg ?kg ; sys:capacityKg ?capacity . FILTER(LANG(?label) = ${L})
} ORDER BY ?role`, { expect: '2 cylinders', min: 2 });
  add('gas', 'propane-per-burner', t('Propane per burner on high (kg/h)'), t('Each burner with its input in kW and the propane it uses on high: kW x 0.0776 kg/h (Hi 12.88 kWh/kg).'), 'services',
    `SELECT ?label ?kw ?kgh WHERE {
  ?b sys:nodeType "gas-burner" ; rdfs:label ?label ; sys:nominalKw ?kw . BIND(?kw * 0.0776 AS ?kgh) FILTER(LANG(?label) = ${L})
} ORDER BY DESC(?kw)`, { expect: '4 burners', min: 4 });
  add('gas', 'exhaust-path', t('The exhaust path of the hood in order'), t('Hood, backdraught damper, outlet (sys:exhaustStep 1 to 3).'), 'services',
    `SELECT ?step ?label WHERE {
  ?n sys:exhaustStep ?step ; rdfs:label ?label . FILTER(LANG(?label) = ${L})
} ORDER BY ?step`, { expect: '3 rows', min: 3 });
  add('gas', 'outlets-near-the-cabinet', t('Exhaust and make-up air terminals near the propane cabinet'), t('The hood outlet, the make-up air flap, the air intake, the exhaust and the vent stack with their squared distance to the cabinet: none within 1.5 m.'), 'services',
    `SELECT ?label ?d2 WHERE {
  s:gas-cabinet geo3:x ?cx ; geo3:y ?cy ; geo3:z ?cz .
  ?t sys:nodeType ?type ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z ; rdfs:label ?label .
  FILTER(?type IN ("exhaust-outlet", "makeup-air-flap", "air-intake", "air-exhaust", "vent-stack", "chimney-cap") && LANG(?label) = ${L})
  BIND((?x - ?cx) * (?x - ?cx) + (?y - ?cy) * (?y - ?cy) + (?z - ?cz) * (?z - ?cz) AS ?d2)
} ORDER BY ?d2`, { expect: '6 rows', min: 6, level: 'advanced' });
  add('gas', 'make-up-air', t('Devices that remove air from a room and what replaces it'), t('The extract hood with its make-up air flap; the extract points of the ventilation unit have none (the unit is balanced).'), 'services',
    `SELECT ?device ?replacement WHERE {
  ?d a sys:Device ; sys:nodeType ?type . FILTER(?type IN ("cooker-hood", "vent-extract"))
  BIND(STRAFTER(STR(?d), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?device)
  OPTIONAL { ?d sys:makeUpAirBy ?f . BIND(STRAFTER(STR(?f), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?replacement) }
} ORDER BY ?device`, { expect: '3 rows', min: 3 });
  add('gas', 'what-the-hood-needs', t('What the hood needs to run'), t('Its direct suppliers: the socket and the make-up air flap.'), 'services',
    `SELECT ?label ?type WHERE {
  ?u brick:feeds s:cooker-hood ; rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})
} ORDER BY ?type`, { expect: '2 rows', min: 2 });
  // ======================= Conduits, openings that clash with runs, openable openings (the services file of 2026-12-03; the expected rows are the data's own: queries-2026-12-03/example-68 to 72) =======================
  add('network', 'conduit-runs', t('Data and television cables in conduits'), t('The 16 data and antenna cables inside the house with the size of their conduit and how they are laid: all concealed in the wall; the cables light up.'), 'services',
    `SELECT ?run ?size ?laying ?r WHERE {
  ?r a sys:Cable ; sys:signal ?sig ; sys:conduitSize ?size ; sys:laying ?laying . FILTER(?sig IN ("data", "antenna"))
  BIND(STRAFTER(STR(?r), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?run)
} ORDER BY ?run`, { highlight: ['r'], hide: ['r'], link: { run: 'r' }, labelCols: [], expect: '16 cables, all concealed (M20, one M32 for the satellite coax); the two of the cellar go down through the floor', min: 16 });
  add('network', 'outlets-with-sockets', t('Data and TV outlets in the same wall as a power socket'), t('Each data or television outlet with the circuits of the sockets in the same wall: the conduit of a signal cable and the mains share a wall, never a conduit.'), 'services',
    `SELECT DISTINCT ?outlet ?circuit ?o WHERE {
  ?o sys:nodeType ?t ; sys:onWall ?w . FILTER(?t IN ("data-outlet", "tv-outlet"))
  ?s sys:nodeType "socket" ; sys:onWall ?w .
  ?c a sys:Circuit ; sys:hasMember ?s .
  BIND(STRAFTER(STR(?o), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?outlet)
  BIND(STRAFTER(STR(?c), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?circuit)
} ORDER BY ?outlet ?circuit`, { highlight: ['o'], hide: ['o'], link: { outlet: 'o' }, labelCols: [], expect: '15 rows', min: 15, level: 'advanced' });
  add('network', 'spare-conduits', t('The spare conduits'), t('The empty conduits with a pull cord laid for later: size and the two things they join (dashed in x-ray).'), 'services',
    `SELECT ?run ?size ?from ?to ?r WHERE {
  ?r a sys:Duct ; sys:spare true ; sys:conduitSize ?size ; sys:from ?a ; sys:to ?b .
  BIND(STRAFTER(STR(?r), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?run)
  BIND(STRAFTER(STR(?a), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?from)
  BIND(STRAFTER(STR(?b), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?to)
} ORDER BY ?run`, { highlight: ['r'], hide: ['r'], link: { run: 'r' }, labelCols: [], expect: '2 spare conduits', min: 2 });
  add('checks', 'runs-across-openings', t('Does any run cross a window or a door?'), t('Path segments whose box overlaps the checking box of an opening (the clear rectangle, 0.35 m either side of the wall, doors above the floor). Necessary for a valid design, not sufficient: none is the right answer.'), 'services',
    `SELECT ?run ?opening WHERE {
  ?seg a sys:PathSegment ; sys:segmentOf ?r ; sys:minX ?sx0 ; sys:maxX ?sx1 ; sys:minY ?sy0 ; sys:maxY ?sy1 ; sys:minZ ?sz0 ; sys:maxZ ?sz1 .
  ?o sys:clashMinX ?ox0 ; sys:clashMaxX ?ox1 ; sys:clashMinY ?oy0 ; sys:clashMaxY ?oy1 ; sys:clashMinZ ?oz0 ; sys:clashMaxZ ?oz1 .
  FILTER(?sx0 <= ?ox1 && ?sx1 >= ?ox0 && ?sy0 <= ?oy1 && ?sy1 >= ?oy0 && ?sz0 <= ?oz1 && ?sz1 >= ?oz0)
  BIND(STRAFTER(STR(?r), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?run)
  BIND(STRAFTER(STR(?o), "https://w3id.org/rete/cad/fzk-haus/") AS ?opening)
} ORDER BY ?run ?opening`, { expect: 'no rows: no run crosses an opening', min: 0, allowEmpty: true, level: 'advanced' });
  add('spaces', 'openable-openings', t('Openable openings with their open angle and free area'), t('The roof window and the two round gable windows: the angle in the open state and the effective free area for ventilation (m2).'), 'services',
    `SELECT ?opening ?angle ?area ?o WHERE {
  ?o a sys:OpenableOpening ; sys:angleOpenDeg ?angle ; rdfs:label ?l .
  OPTIONAL { ?o sys:freeAreaOpenM2 ?a0 . } OPTIONAL { ?o sys:effectiveAreaOpenM2 ?a1 . }
  BIND(COALESCE(?a0, ?a1) AS ?area) BIND(STR(?l) AS ?opening) FILTER(LANG(?l) = ${L})
} ORDER BY ?opening`, { highlight: ['o'], hide: ['o'], link: { opening: 'o' }, labelCols: ['opening'], expect: '3 rows: the roof window and the two round windows', min: 3 });
  // ======================= The homemade CO2 monitor kit (the services file of 2026-12-04; the expected rows are the data's own: queries-2026-12-04/example-82 to 85) =======================
  add('kit', 'red-led-pin', t('Which pin drives the red LED?'), t('The pin of the board that is wired through a resistor to the red LED, and the colour of the jumper wire: D10, a white wire.'), 'services',
    `SELECT ?pin ?colour ?w WHERE {
  ?w a sys:Wire ; sys:from ?bp ; sys:to ?ra ; sys:colour ?colour .
  ?bp sys:pinOf s:kit-board ; sys:pinName ?pin .
  ?ra sys:pinOf s:kit-resistor-red .
  ?rb sys:pinOf s:kit-resistor-red ; sys:contactWith ?la . ?la sys:pinOf s:kit-led-red
}`, { highlight: ['w'], hide: ['w'], link: { pin: 'w' }, labelCols: [], expect: 'one row: D10, white', min: 1 });
  add('kit', 'sensor-wiring', t('What is wired to the CO2 sensor?'), t('Each pin of the sensor module with the pin it is wired to, on which part, and the colour of the wire.'), 'services',
    `SELECT ?sensorPin ?otherPin ?otherPart ?colour ?w WHERE {
  ?w a sys:Wire ; sys:colour ?colour ; sys:from ?a ; sys:to ?b .
  { ?a sys:pinOf s:kit-sensor ; sys:pinName ?sensorPin . ?b sys:pinName ?otherPin ; sys:pinOf ?op } UNION { ?b sys:pinOf s:kit-sensor ; sys:pinName ?sensorPin . ?a sys:pinName ?otherPin ; sys:pinOf ?op }
  BIND(STRAFTER(STR(?op), "https://w3id.org/rete/cad/fzk-haus/sys/") AS ?otherPart)
} ORDER BY ?sensorPin`, { highlight: ['w'], hide: ['w'], link: { sensorPin: 'w' }, labelCols: [], expect: '4 rows: Vin, GND, TX and RX', min: 4 });
  add('kit', 'firmware', t('The firmware of the kit'), t('The language, the licence and the length of the sketch that runs on the board. The source text is in the inspector of the kit.'), 'services',
    `SELECT ?language ?licence (STRLEN(?code) AS ?characters) WHERE {
  ?f a sys:Firmware ; sys:runsOn s:kit-board ; sys:language ?language ; <http://purl.org/dc/terms/license> ?licence ; sys:sourceCode ?code
}`, { labelCols: [], expect: 'one row: C++ (Arduino), CC0-1.0, 3324 characters', min: 1 });
  add('kit', 'what-powers-the-kit', t('Everything the board needs, back to the street'), t('Everything that feeds the board, up to the street supply: the power supply, the socket, the breaker and the RCD in the chain.'), 'services',
    `SELECT ?label ?type ?up WHERE {
  ?up brick:feeds+ s:kit-board ; rdfs:label ?label ; sys:nodeType ?type . FILTER(LANG(?label) = ${L})
} ORDER BY ?type ?label`, { highlight: ['up'], hide: ['up'], link: { label: 'up' }, labelCols: ['label'], expect: '46 things, from the street line to the USB power supply', min: 46 });
  // ======================= Brick 1.5.0 (the services file of 2026-12-09; the queries, their rows and their order are the data's own: section `brick.queries`, numbers 97 to 105) =======================
  // The SPARQL is the data's, word for word, except the one language value of `VALUES ?lang { }` (the data says which: `langValue`), which follows the page language like `${L}` in the other examples (the check compares them).
  add('brick', 'equipment-by-class', t("Every piece of equipment by Brick class, with the number of things (a thing with two Brick classes counts in both)"), t("Every class of equipment in the house with the number of things typed with it. Brick's class hierarchy is in the graph, so the subclasses of Equipment are found."), 'services',
    `SELECT ?class (COUNT(DISTINCT ?e) AS ?n) WHERE {
  ?e a ?c . ?c rdfs:subClassOf* brick:Equipment . BIND(STRAFTER(STR(?c), "https://brickschema.org/schema/Brick#") AS ?class)
} GROUP BY ?class ORDER BY DESC(?n) ?class`,
    { labelCols: [], level: 'basic', expect: '65 rows (example 97 of the data)', min: 65 });
  add('brick', 'points-kitchen', t("All points of the kitchen (of the room itself and of the equipment in it) with their Brick class and QUDT unit"), t("The points of the kitchen: its own and those of the equipment located in it, with their Brick class and QUDT unit. Every value is simulated."), 'services',
    `SELECT ?point ?class ?unit WHERE {
  VALUES ?lang { ${L} } ?room a rec:CookingRoom . { ?p brick:isPointOf ?room } UNION { ?e brick:hasLocation ?room . ?p brick:isPointOf ?e } ?p a ?c . ?c rdfs:subClassOf* brick:Point . ?p rdfs:label ?pl . FILTER(LANG(?pl) = ?lang) OPTIONAL { ?p brick:hasUnit ?u } BIND(STR(?pl) AS ?point) BIND(STRAFTER(STR(?c), "https://brickschema.org/schema/Brick#") AS ?class) BIND(COALESCE(STRAFTER(STR(?u), "http://qudt.org/vocab/unit/"), "") AS ?unit)
} ORDER BY ?point`,
    { labelCols: ['point'], level: 'basic', expect: '30 rows (example 98 of the data)', min: 30 });
  add('brick', 'temperature-sensors', t("All temperature sensor points of the house with what they belong to and the room it is in (a room temperature belongs to the room itself)"), t("Every temperature sensor point with the thing it belongs to and the room that thing is in. A room temperature belongs to the room itself."), 'services',
    `SELECT ?point ?class ?owner ?room WHERE {
  VALUES ?lang { ${L} } ?p a ?c . ?c rdfs:subClassOf* brick:Temperature_Sensor . ?p rdfs:label ?pl . FILTER(LANG(?pl) = ?lang) ?p brick:isPointOf ?o . ?o rdfs:label ?ol . FILTER(LANG(?ol) = ?lang) OPTIONAL { ?o brick:hasLocation ?r . ?r rdfs:label ?rl . FILTER(LANG(?rl) = ?lang) } BIND(STR(?pl) AS ?point) BIND(STRAFTER(STR(?c), "https://brickschema.org/schema/Brick#") AS ?class) BIND(STR(?ol) AS ?owner) BIND(COALESCE(STR(?rl), "") AS ?room)
} ORDER BY ?class ?point`,
    { labelCols: ['point', 'owner', 'room'], level: 'basic', expect: '23 rows (example 99 of the data)', min: 23 });
  add('brick', 'main-disconnect-feeds', t("What the main disconnect switch feeds, by Brick class (everything downstream over brick:feeds)"), t("Everything downstream of the main disconnect switch over brick:feeds, counted by Brick class."), 'services',
    `SELECT ?class (COUNT(DISTINCT ?x) AS ?n) WHERE {
  ?m a brick:Main_Disconnect_Switch . ?m brick:feeds+ ?x . ?x a ?c . ?c rdfs:subClassOf* brick:Equipment . BIND(STRAFTER(STR(?c), "https://brickschema.org/schema/Brick#") AS ?class)
} GROUP BY ?class ORDER BY DESC(?n) ?class`,
    { labelCols: [], level: 'advanced', expect: '45 rows (example 100 of the data)', min: 45 });
  add('brick', 'pv-array', t("The PV array and its panels (Brick PV_Array, rec:includes, PV_Panel)"), t("The PV array (a Brick collection) and the panels it includes through rec:includes."), 'services',
    `SELECT ?array ?panel WHERE {
  VALUES ?lang { ${L} } ?a a brick:PV_Array ; rdfs:label ?al ; rec:includes ?p . ?p a brick:PV_Panel ; rdfs:label ?pl . FILTER(LANG(?al) = ?lang) FILTER(LANG(?pl) = ?lang) BIND(STR(?al) AS ?array) BIND(STR(?pl) AS ?panel)
} ORDER BY ?panel`,
    { labelCols: ['array', 'panel'], level: 'basic', expect: '24 rows (example 101 of the data)', min: 24 });
  add('brick', 'equipment-by-room-type', t("How much equipment is located in each kind of room (RealEstateCore room class, brick:hasLocation)"), t("How many things are located in each kind of room (RealEstateCore class) through brick:hasLocation."), 'services',
    `SELECT ?roomType (COUNT(DISTINCT ?e) AS ?n) WHERE {
  ?e brick:hasLocation ?r . ?r a ?t . FILTER(STRSTARTS(STR(?t), "https://w3id.org/rec#")) BIND(STRAFTER(STR(?t), "https://w3id.org/rec#") AS ?roomType)
} GROUP BY ?roomType ORDER BY DESC(?n) ?roomType`,
    { labelCols: [], level: 'advanced', expect: '7 rows (example 102 of the data)', min: 7 });
  add('brick', 'meters', t("The meters and what they meter (brick:meters is given for the two building meters only)"), t("Every meter and what it meters; brick:meters is given for the two building meters only."), 'services',
    `SELECT ?meter ?metered WHERE {
  VALUES ?lang { ${L} } ?m a ?c . ?c rdfs:subClassOf* brick:Meter . ?m rdfs:label ?ml . FILTER(LANG(?ml) = ?lang) OPTIONAL { ?m brick:meters ?x . ?x rdfs:label ?xl . FILTER(LANG(?xl) = ?lang) } BIND(STR(?ml) AS ?meter) BIND(COALESCE(STR(?xl), "") AS ?metered)
} GROUP BY ?m ?meter ?metered ORDER BY ?meter`,
    { labelCols: ['meter', 'metered'], level: 'basic', expect: '4 rows (example 103 of the data)', min: 4 });
  add('brick', 'systems', t("The Brick systems of the house and how much equipment each includes (rec:includes)"), t("The Brick systems of the house with the number of things each one includes through rec:includes."), 'services',
    `SELECT ?system ?class (COUNT(DISTINCT ?e) AS ?equipment) WHERE {
  VALUES ?lang { ${L} } ?s a ?c . ?c rdfs:subClassOf* brick:System . ?s rdfs:label ?sl . FILTER(LANG(?sl) = ?lang) ?s rec:includes ?e . BIND(STR(?sl) AS ?system) BIND(STRAFTER(STR(?c), "https://brickschema.org/schema/Brick#") AS ?class)
} GROUP BY ?s ?system ?class ORDER BY ?system ?class`,
    { labelCols: ['system'], level: 'advanced', expect: '11 rows (example 104 of the data)', min: 11 });
  add('brick', 'controls', t("What a Brick controller or thermostat controls (brick:controls)"), t("What a Brick controller controls through brick:controls: the pool control box and what it runs."), 'services',
    `SELECT ?controller ?controlled WHERE {
  VALUES ?lang { ${L} } ?a brick:controls ?b . ?a rdfs:label ?al . ?b rdfs:label ?bl . FILTER(LANG(?al) = ?lang) FILTER(LANG(?bl) = ?lang) BIND(STR(?al) AS ?controller) BIND(STR(?bl) AS ?controlled)
} ORDER BY ?controller ?controlled`,
    { labelCols: ['controller', 'controlled'], level: 'basic', expect: '5 rows (example 105 of the data)', min: 5 });
  // ======================= Checks =======================
  add('checks', 'bathroom-rcd', t('Is every bathroom socket behind an RCD?'), t('Each socket of the bathroom with the residual-current device that protects it; an empty RCD cell would be a fault. The Validate tab has the SHACL version.'), 'services',
    `SELECT ?socket ?rcd ?verdict ?s WHERE {
  ?r cad:ifcName "Bad" ; bot:containsElement ?s . ?s sys:nodeType "socket" ; rdfs:label ?socket . FILTER(LANG(?socket) = ${L})
  OPTIONAL { ?rc a sys:Rcd ; brick:feeds+ ?s ; rdfs:label ?rcd . FILTER(LANG(?rcd) = ${L}) }
  BIND(IF(BOUND(?rcd), "${t('yes')}", "${t('NO')}") AS ?verdict)
} ORDER BY ?socket`,
    { highlight: ['s'], hide: ['s'], link: { socket: 's' }, labelCols: ['socket', 'rcd'], expect: 'every bathroom socket with its RCD', min: 1 });
  add('checks', 'room-data', t('Does every room have a data outlet?'), t('Each room with its number of data outlets and a verdict.'), 'services',
    `SELECT ?room (COUNT(?o) AS ?outlets) (IF(COUNT(?o) > 0, "${t('yes')}", "${t('NO')}") AS ?verdict) ?r WHERE {
  ?r a bot:Space ; rdfs:label ?room . FILTER(LANG(?room) = ${L})
  OPTIONAL { ?r bot:containsElement ?o . ?o sys:nodeType "data-outlet" }
} GROUP BY ?r ?room ORDER BY ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'a verdict per room', min: 7 });
  add('checks', 'room-smoke', t('Does every room have a smoke detector?'), t('Each room with its number of smoke detectors and a verdict; rooms without one are the gaps.'), 'services',
    `SELECT ?room (COUNT(?d) AS ?detectors) (IF(COUNT(?d) > 0, "${t('yes')}", "${t('NO')}") AS ?verdict) ?r WHERE {
  ?r a bot:Space ; rdfs:label ?room . FILTER(LANG(?room) = ${L})
  OPTIONAL { ?r bot:containsElement ?d . ?d sys:nodeType "smoke-detector" }
} GROUP BY ?r ?room ORDER BY ?room`,
    { highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'a verdict per room', min: 7 });
  add('checks', 'circuit-load', t('Is every circuit loaded below 80 % of its breaker?'), t('Load as a share of what the breaker allows at 230 V, with a verdict (dedicated circuits may run at 100 %).'), 'services',
    `SELECT ?circuit ?loadW ?capacityW (ROUND(100 * ?loadW / ?capacityW) AS ?percent) (IF(?loadW <= 0.8 * ?capacityW, "${t('yes')}", "${t('NO')}") AS ?verdict) ?cb WHERE {
  ?g a sys:Circuit ; rdfs:label ?circuit ; sys:loadW ?loadW ; sys:capacityW ?capacityW ; sys:breaker ?cb . FILTER(LANG(?circuit) = ${L})
} ORDER BY DESC(?percent)`,
    { highlight: ['cb'], hide: ['cb'], link: { circuit: 'cb' }, labelCols: ['circuit'], expect: 'a verdict per circuit', min: 19 });
  add('checks', 'walls-on-foundation', t('Does every bearing wall stand on a foundation?'), t('Each load-bearing wall with the strip foundations below it along the load path and a verdict.'), 'services',
    `SELECT ?wall (COUNT(DISTINCT ?f) AS ?foundations) (IF(COUNT(?f) > 0, "${t('yes')}", "${t('NO')}") AS ?verdict) ?w WHERE {
  ?w sys:loadBearing true ; sys:role "load-bearing-wall" ; rdfs:label ?wall . FILTER(LANG(?wall) = ${L})
  OPTIONAL { ?w sys:bearsOn+ ?f . ?f sys:nodeType "strip-foundation" }
} GROUP BY ?w ?wall ORDER BY ?wall`,
    { highlight: ['w'], hide: ['w'], link: { wall: 'w' }, labelCols: ['wall'], expect: 'a verdict per bearing wall', min: 8 });
  add('checks', 'modules-to-inverter', t('Does every solar module reach the inverter?'), t('Each module with a verdict: is the hybrid inverter downstream of it along brick:feeds?'), 'services',
    `SELECT ?module ?string (IF(BOUND(?i), "${t('yes')}", "${t('NO')}") AS ?verdict) ?m WHERE {
  ?m sys:nodeType "pv-module" ; rdfs:label ?module ; sys:inString ?string . FILTER(LANG(?module) = ${L})
  OPTIONAL { ?m brick:feeds+ ?i . ?i sys:nodeType "hybrid-inverter" }
} ORDER BY ?string ?module`,
    { highlight: ['m'], hide: ['m'], link: { module: 'm' }, labelCols: ['module'], expect: 'a verdict per module', min: 24 });
  add('checks', 'lintel-bearing', t('Does every lintel bear on a wall?'), t('Each lintel with the wall it rests on and a verdict.'), 'services',
    `SELECT ?lintel ?wall (IF(BOUND(?w), "${t('yes')}", "${t('NO')}") AS ?verdict) ?l WHERE {
  ?l sys:nodeType "lintel" ; rdfs:label ?lintel . FILTER(LANG(?lintel) = ${L})
  OPTIONAL { ?l sys:bearsOn ?w . ?w a cad:IfcWallStandardCase ; rdfs:label ?wall . FILTER(LANG(?wall) = ${L}) }
} ORDER BY ?lintel`,
    { highlight: ['l'], hide: ['l'], link: { lintel: 'l' }, labelCols: ['lintel', 'wall'], expect: 'a verdict per lintel', min: 16 });

  // ======================= Session (what the page computes: session-graph.js; built when asked) =======================
  // ses:kind is only on the session's observations: the pattern starts there (with "a sosa:Observation" first the merged store, which holds the weather graph's
  // year of observations, was walked for every one of them: 2.4 s for the warmest room at 15:00)
  const SES_PICK = `?o ses:kind "thermal" ; sosa:observedProperty s:var-room-air-temperature ; sosa:hasFeatureOfInterest ?r ; sosa:hasSimpleResult ?t ; ses:hour ?hour . FILTER NOT EXISTS { ?o ses:aggregation ?ag }`;
  // ---- Land: the land graph alone, and joined with the services and the weather in the merged store (the queries of the land data set, with its expected row counts)
  add('land', 'trees', t("Every tree with its species, height, stem diameter and age"), t("The land graph alone: the 8 trees of the garden, tallest first (the age comes from the species' growth curve and the soil unit's site index)."), 'land', `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX ld: <https://w3id.org/rete/cad/fzk-haus/land/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX geo3: <https://w3id.org/rete/geo3#>
# Every tree with its species, height, stem diameter and age (the age comes from the species growth curve and the soil unit's site index).
SELECT ?tree ?species ?scientific ?height_m ?dbh_cm ?age_years WHERE {
  ?t a l:Tree ; rdfs:label ?tree ; l:species ?sp ; l:height ?height_m ; l:dbh ?dbh_cm ; l:age ?age_years .
  ?sp dwc:scientificName ?scientific ; dwc:vernacularName ?species .
  FILTER(LANG(?tree) = "en" && LANG(?species) = "en")
} ORDER BY DESC(?height_m)`, { store: 'land', min: 8, expect: '8 rows' });
  add('land', 'made-ground', t("Plants on or rooting into made ground"), t("The land graph alone: which plants stand on, or send roots into, the made ground round the house."), 'land', `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX ld: <https://w3id.org/rete/cad/fzk-haus/land/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX geo3: <https://w3id.org/rete/geo3#>
# What is planted on disturbed soil, or roots into it: plants whose root zone covers made ground (backfill around the house and the pool) or service-trench backfill, with the share of the root zone's surface area.
SELECT ?plant ?species ?soil ?share_of_root_zone WHERE {
  ?p l:rootZone ?rz ; rdfs:label ?plant ; l:species ?sp . ?sp dwc:vernacularName ?species .
  ?rz l:soilShare ?sh . ?sh l:ofSoil ?su ; l:fraction ?share_of_root_zone . ?su rdfs:label ?soil .
  FILTER(?su = ld:soil-made-ground || ?su = ld:soil-trench-backfill)
  FILTER(LANG(?plant) = "en" && LANG(?species) = "en" && LANG(?soil) = "en")
} ORDER BY DESC(?share_of_root_zone) ?plant`, { store: 'land', min: 6, expect: '6 rows' });
  add('land', 'covers', t("The plot's kinds of ground by area and albedo"), t("The land graph alone: lawn, gravel, paving and the others, with their area and how much light they reflect."), 'land', `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX ld: <https://w3id.org/rete/cad/fzk-haus/land/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX geo3: <https://w3id.org/rete/geo3#>
# The surface covers of the plot: area inside the plot, albedo, runoff coefficient, sealed or not.
SELECT ?cover ?area_in_plot_m2 ?albedo ?runoff ?sealed WHERE {
  ld:plot l:hasCover ?c . ?c rdfs:label ?cover ; l:areaInPlotM2 ?area_in_plot_m2 ; l:albedo ?albedo ; l:runoffCoefficient ?runoff ; l:sealed ?sealed .
  FILTER(LANG(?cover) = "en")
} ORDER BY DESC(?area_in_plot_m2)`, { store: 'land', min: 12, expect: '12 rows' });
  add('land', 'runs-in-roots', t("Buried pipes and cables that pass through a plant's roots"), t("TWO GRAPHS (land and services, the merged store): the plant, the run, its system, the clearance to the trunk and the length of run inside the root zone."), ['land', 'services'], `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX ld: <https://w3id.org/rete/cad/fzk-haus/land/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX geo3: <https://w3id.org/rete/geo3#>
PREFIX sys: <https://w3id.org/rete/cad/sys#>
PREFIX s: <https://w3id.org/rete/cad/fzk-haus/sys/>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
# TWO GRAPHS (land + services): buried runs that pass through a plant's root protection area or main rooting body: the plant, the run, its system, the clearance to the trunk and the length of run inside the zone.
SELECT ?plant ?kind ?run ?system ?clearance_m ?overlap_m ?risk WHERE {
  ?c a l:Conflict ; l:kind ?k ; l:party1 ?t ; l:party2 ?r ; l:distanceM ?clearance_m ; l:overlapM ?overlap_m ; l:risk ?rk .
  FILTER(?k = l:kind-root-zone-run || ?k = l:kind-root-protection-area-run)
  ?t rdfs:label ?plant . ?k skos:prefLabel ?kind . ?rk skos:prefLabel ?risk .
  ?r rdfs:label ?run ; sys:system ?sy . ?sy rdfs:label ?system .
  FILTER(LANG(?plant) = "en" && LANG(?kind) = "en" && LANG(?risk) = "en" && LANG(?run) = "en" && LANG(?system) = "en")
} ORDER BY DESC(?overlap_m)`, { store: 'all', min: 3, expect: '3 rows' });
  add('land', 'crown-conflicts', t("Crowns that reach the roof, the solar array, the dish or the overhead lines"), t("TWO GRAPHS (land and services, the merged store): the clearance now and at maturity."), ['land', 'services'], `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX ld: <https://w3id.org/rete/cad/fzk-haus/land/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX geo3: <https://w3id.org/rete/geo3#>
PREFIX sys: <https://w3id.org/rete/cad/sys#>
PREFIX s: <https://w3id.org/rete/cad/fzk-haus/sys/>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
# TWO GRAPHS (land + services): crown conflicts with the roof, the PV array, the dish and the overhead lines, now or at maturity.
SELECT ?tree ?kind ?thing ?clearance_m ?at_maturity ?risk WHERE {
  ?c a l:Conflict ; l:kind ?k ; l:party1 ?t ; l:party2 ?o ; l:distanceM ?clearance_m ; l:atMaturity ?at_maturity ; l:risk ?rk .
  FILTER(?k = l:kind-crown-near-overhead-line || ?k = l:kind-crown-overhangs-roof || ?k = l:kind-crown-overhangs-pv || ?k = l:kind-crown-in-dish-cone)
  ?t rdfs:label ?tree . ?k skos:prefLabel ?kind . ?rk skos:prefLabel ?risk . ?o rdfs:label ?thing .
  FILTER(LANG(?tree) = "en" && LANG(?kind) = "en" && LANG(?risk) = "en" && (LANG(?thing) = "en" || LANG(?thing) = ""))
} ORDER BY ?clearance_m`, { store: 'all', min: 4, expect: '4 rows' });
  add('land', 'frost-species', t("Frost days of 2025 and the frost-sensitive species"), t("TWO GRAPHS (land and weather, the merged store): the number of frost days of the real year against the species that suffer from frost."), ['land', 'weather'], `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX ld: <https://w3id.org/rete/cad/fzk-haus/land/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX geo3: <https://w3id.org/rete/geo3#>
PREFIX sosa: <http://www.w3.org/ns/sosa/>
PREFIX w: <https://w3id.org/rete/cad/weather#>
PREFIX wx: <https://w3id.org/rete/cad/fzk-haus/wx/>
# TWO GRAPHS (land + weather): nights below 0 C in March to May 2025 and the species whose new leaves are sensitive to late frost (sensitivity 0.7 or more), with their forcing requirement of budburst.
SELECT ?month ?frost_nights ?coldest_C ?species ?sensitivity ?forcing_degC_days WHERE {
  { SELECT ?month (COUNT(?o) AS ?frost_nights) (MIN(?tmin) AS ?coldest_C) WHERE {
      wx:coll-y2025-day-tmin sosa:hasMember ?o . ?o w:calendarMonth ?month ; sosa:hasSimpleResult ?tmin . FILTER(?tmin < 0 && ?month >= 3 && ?month <= 5) } GROUP BY ?month }
  ?sp a l:Species ; l:lateFrostSensitivity ?sensitivity ; dwc:vernacularName ?species ; l:phenology ?pm . ?pm l:forcingRequirement ?forcing_degC_days .
  FILTER(?sensitivity >= 0.7 && LANG(?species) = "en")
} ORDER BY ?month ?forcing_degC_days`, { store: 'all', min: 3, expect: '3 rows' });
  add('session', 'warmest-at-15', t('Which room is warmest at 15:00 today, and how warm is it outside?'), t('The thermal day of the page (session graph) joined to the room names of the house and to the weather: every room at 15:00, warmest first, with the outdoor temperature the models used at that hour and the daily mean of the weather graph it comes from.'), ['session', 'house', 'weather'],
    `SELECT ?room (ROUND(?t * 10) / 10 AS ?room_C) (ROUND(?out * 10) / 10 AS ?outside_C) ?daily_mean_C ?weather_source ?r WHERE {
  ${SES_PICK} FILTER(?hour = 15)
  ?r rdfs:label ?room . FILTER(LANG(?room) = ${L})
  ?w ses:kind "weather" ; sosa:observedProperty wx:prop-air-temperature ; ses:hour ?hw ; sosa:hasSimpleResult ?out ; prov:wasGeneratedBy ?wrun . FILTER(?hw = 15)
  OPTIONAL { ?w prov:wasDerivedFrom ?d . ?d sosa:hasSimpleResult ?daily_mean_C . ?d w:source ?src . BIND(STRAFTER(STR(?src), "src-") AS ?weather_source) }
} ORDER BY DESC(?t)`,
    { store: 'allsession', highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'a row per room, the warmest first', min: 7, level: 'advanced' });
  add('session', 'solar-over-load', t('Hours today when solar production exceeds the house load'), t('Each daylight hour of the energy day of the page: the roof array against the house load, with a verdict (hourly means of the 15 minute model).'), 'session',
    `SELECT ?hour (ROUND(?pv) AS ?solar_W) (ROUND(?ld) AS ?load_W) (IF(?pv > ?ld, "${t('yes')}", "${t('no')}") AS ?exceeds) WHERE {
  ?p a sosa:Observation ; ses:kind "energy" ; sosa:observedProperty s:var-pv-power ; ses:hour ?hour ; sosa:hasSimpleResult ?pv . FILTER NOT EXISTS { ?p ses:dc true } FILTER NOT EXISTS { ?p ses:aggregation ?a0 }
  ?l a sosa:Observation ; ses:kind "energy" ; sosa:observedProperty s:var-house-load ; ses:hour ?hl ; sosa:hasSimpleResult ?ld . FILTER(?hl = ?hour) FILTER(?pv > 0)
} ORDER BY ?hour`,
    { expect: 'the hours with sun', min: 1, allowEmpty: true, level: 'advanced' });
  add('session', 'sun-highest', t("The sun's highest elevation today and when"), t('The highest of the hourly sun elevations of the page\'s date (NOAA position), with the hour, the UTC instant and the solar noon of the day.'), 'session',
    `SELECT (ROUND(?e * 10) / 10 AS ?elevation_deg) ?hour ?utc ?solar_noon WHERE {
  ?o a sosa:Observation ; ses:kind "sun" ; sosa:observedProperty sx:prop-sun-elevation ; sosa:hasSimpleResult ?e ; ses:hour ?hour ; sosa:resultTime ?utc . FILTER NOT EXISTS { ?o ses:isNow true }
  OPTIONAL { sx:obs-sun-solar-noon ses:clock ?solar_noon }
} ORDER BY DESC(?e) LIMIT 1`,
    { expect: 'one row', min: 1 });
  add('session', 'band-hours', t('Rooms outside the comfortable band and for how many hours'), t('Hours of the thermal day below and above the comfortable band (the set point of the room +-1.5 K, the "comfortable" level of the services graph), worst room first.'), ['session', 'house'],
    `SELECT ?room ?hours_below ?hours_above (?hours_below + ?hours_above AS ?hours_outside) ?r WHERE {
  ?b a sosa:Observation ; sosa:observedProperty sx:prop-hours-below-band ; sosa:hasFeatureOfInterest ?r ; sosa:hasSimpleResult ?hours_below .
  ?a a sosa:Observation ; sosa:observedProperty sx:prop-hours-above-band ; sosa:hasFeatureOfInterest ?r ; sosa:hasSimpleResult ?hours_above .
  ?r rdfs:label ?room . FILTER(LANG(?room) = ${L})
} ORDER BY DESC(?hours_outside) ?room`,
    { store: 'allsession', highlight: ['r'], hide: ['r'], link: { room: 'r' }, labelCols: ['room'], expect: 'a row per room', min: 7, level: 'advanced' });
  add('session', 'off-now', t('What is off right now and why'), t('The live state of the page: every thing whose state is "off" or that lost its supply, with the reason (a breaker, a valve, a switch). Change a state in the 3D view and ask again.'), 'session',
    `SELECT ?thing ?type ?state ?live ?why WHERE {
  ?x sys:state ?state ; sys:isLive ?live ; sys:nodeType ?type ; rdfs:label ?en . FILTER(LANG(?en) = "en")
  OPTIONAL { ?x rdfs:label ?loc . FILTER(LANG(?loc) = ${L}) }
  OPTIONAL { ?x sys:reason ?reason }
  BIND(COALESCE(?loc, ?en) AS ?thing) BIND(COALESCE(?reason, "${t('switched off')}") AS ?why)
  FILTER(?state = "off" || ?live = false)
} ORDER BY ?type ?thing LIMIT 300`,
    { expect: 'the things that are off', min: 1 });
  add('session', 'bill-and-flows', t("Today's bill and where the energy went"), t('The day totals of the energy model of the page: produced, used at once, stored, sent to the grid, bought, the bill and its parts.'), 'session',
    `SELECT ?flow (ROUND(?v * 100) / 100 AS ?value) (REPLACE(STR(?u), "^.*/", "") AS ?unit) WHERE {
  ?o a sosa:Observation ; ses:kind "energy" ; ses:flow ?flow ; sosa:hasSimpleResult ?v ; qudt:unit ?u .
} ORDER BY ?unit ?flow`,
    { expect: 'the totals of the day', min: 8 });
  add('session', 'readings-by-room', t('Readings taken with instruments, by room'), t('Every reading you took with a handheld instrument, and the histories of the ones stuck on a wall, with the room, the value and the instrument. Empty until you take a reading (first person, keys 1 to 9).'), ['session', 'house'],
    `SELECT ?room ?instrument ?value ?unit ?time ?qualifier WHERE {
  ?o a sosa:Observation ; ses:kind "measurement" ; sosa:madeBySensor ?s ; sosa:hasSimpleResult ?value ; ses:unitLabel ?unit ; sosa:resultTime ?time .
  ?s rdfs:label ?instrument .
  OPTIONAL { ?o ses:inRoom ?r . ?r rdfs:label ?room . FILTER(LANG(?room) = ${L}) }
  OPTIONAL { ?o sys:qualifier ?qualifier }
} ORDER BY ?room ?time LIMIT 300`,
    { store: 'allsession', expect: 'one row per reading', min: 0, allowEmpty: true, level: 'advanced' });
  add('session', 'hottest-day-2025', t('For the hottest day of 2025: the hottest room and the hour'), t('The query on the hottest day of 2025: the date of the page must be that day and the weather source 2025 (use the button "Set the date and run", which sets both, rebuilds the session and runs this). It shows the warmest room-hour of the thermal day and the hottest daily maximum of the weather graph beside it.'), ['session', 'house', 'weather'],
    `SELECT ?date ?source ?room (ROUND(?t * 10) / 10 AS ?room_C) ?hour (ROUND(?out * 10) / 10 AS ?outside_C) ?hottest_2025_tmax_C WHERE {
  ${SES_PICK}
  ?r rdfs:label ?room . FILTER(LANG(?room) = ${L})
  ?o prov:wasGeneratedBy ?run . ?run ses:date ?date ; ses:weatherSource ?source .
  ?w ses:kind "weather" ; sosa:observedProperty wx:prop-air-temperature ; ses:hour ?hw ; sosa:hasSimpleResult ?out . FILTER(?hw = ?hour)
  { SELECT (MAX(?v) AS ?hottest_2025_tmax_C) WHERE { wx:coll-y2025-day-tmax sosa:hasMember ?o0 . ?o0 sosa:hasSimpleResult ?v } }
} ORDER BY DESC(?t) LIMIT 1`,
    { store: 'allsession', expect: 'one row: the warmest room-hour of the day', min: 1, level: 'advanced', prepare: 'hottest-2025', prepareLabel: t('Set the date and run') });
  add('session', 'soc-at-sunset', t('Battery state of charge at sunset'), t('The charge of the battery at the sunset of the page\'s date (interpolated between the 15 minute steps of the energy model), with the sunset time.'), 'session',
    `SELECT (ROUND(?soc * 10) / 10 AS ?soc_percent) ?sunset ?hour WHERE {
  sx:obs-energy-soc-sunset sosa:hasSimpleResult ?soc ; ses:hour ?hour .
  OPTIONAL { sx:obs-sun-sunset ses:clock ?sunset }
}`,
    { expect: 'one row', min: 1 });
  add('session', 'what-is-in-it', t('What is in the session graph'), t('Observations by kind and by procedure: sun, moon, thermal, energy, weather used, state and measurements, and the model that produced each.'), 'session',
    `SELECT ?kind ?procedure (COUNT(?o) AS ?observations) WHERE {
  ?o a sosa:Observation ; ses:kind ?kind ; sosa:usedProcedure ?p . BIND(STRAFTER(STR(?p), "procedure-") AS ?procedure)
} GROUP BY ?kind ?procedure ORDER BY ?kind ?procedure`,
    { expect: 'one row per kind and procedure', min: 6 });

  // ---- the external inputs of the models (session-inputs.js): what each number depends on
  add('session', 'inputs-changed', t('Inputs changed from their defaults'), t('The external inputs of the models whose value differs from its default (parameters, weather drivers, states set from outside, the active scenario), with the value, the default and where in the page it is set. On a fresh page there are none: change a parameter and ask again.'), 'session',
    `SELECT ?scope ?input ?value ?default ?set_in WHERE {
  ?i a ses:Input ; ses:changed true ; ses:scope ?scope ; rdfs:label ?input ; ses:value ?value ; ses:setIn ?set_in . FILTER(LANG(?input) = ${L})
  OPTIONAL { ?i ses:defaultValue ?default }
} ORDER BY ?scope ?input`,
    { expect: 'one row per changed input; none on a fresh page', min: 0, allowEmpty: true, level: 'advanced' });
  add('session', 'bill-depends-on', t('What does the bill depend on'), t("From the bill of the energy day, to the run that produced it, to every input that run read: the tariff, the battery, the wiring, the weather drivers, the site, the date, the states of the devices, the datasets."), 'session',
    `SELECT ?scope ?input ?value ?set_in WHERE {
  sx:obs-energy-total-bill prov:wasGeneratedBy ?run . ?run prov:used ?i . ?i ses:scope ?scope ; rdfs:label ?input ; ses:value ?value ; ses:setIn ?set_in . FILTER(LANG(?input) = ${L})
} ORDER BY ?scope ?input`,
    { expect: 'the inputs of the energy run', min: 20, level: 'advanced' });
  add('session', 'overridden-weather', t('Results that used an overridden weather value'), t('Results by kind and by whether the run that produced them read a weather driver that is a what-if (a preset or an offset) instead of the data. On the plain page everything says "no"; set a weather preset and ask again.'), 'session',
    `SELECT ?kind ?weather_overridden (COUNT(DISTINCT ?o) AS ?results) WHERE {
  ?o a sosa:Observation ; ses:kind ?kind ; prov:wasGeneratedBy ?run .
  OPTIONAL { ?run prov:used ?d . ?d a ses:Driver ; ses:simulatedInput true }
  BIND(IF(BOUND(?d), "${t('yes')}", "${t('no')}") AS ?weather_overridden)
} GROUP BY ?kind ?weather_overridden ORDER BY ?kind`,
    { expect: 'one row per kind of result', min: 5, level: 'advanced' });
  add('session', 'states-set-from-outside', t('States set by the user or a scenario and the runs that read them'), t('The things whose state differs from its rest value (and a summary node that is always there), who set them, the value it replaced and the runs that read the state.'), 'session',
    `SELECT ?input ?value ?original ?set_by ?run WHERE {
  ?i ses:scope "states" ; rdfs:label ?input ; ses:value ?value ; ses:setBy ?set_by . FILTER(LANG(?input) = ${L})
  OPTIONAL { ?i ses:originalValue ?original } ?r prov:used ?i . BIND(STRAFTER(STR(?r), "run-") AS ?run)
} ORDER BY ?input ?run`,
    { expect: 'the summary node and every changed state, with the runs that read them', min: 3, level: 'advanced' });
  add('session', 'datasets-used', t('Which datasets and versions this session used'), t('The files the models read, with their version and address, and the sources the weather file was made from (PVGIS typical year, the ERA5-based archive) with their attribution.'), 'session',
    `SELECT ?dataset ?file ?version ?url ?attribution WHERE {
  ?i ses:scope "datasets" ; rdfs:label ?dataset ; ses:value ?file . FILTER(LANG(?dataset) = ${L})
  OPTIONAL { ?i ses:version ?version } OPTIONAL { ?i dcat:downloadURL ?url }
  OPTIONAL { ?i prov:wasDerivedFrom ?src . ?src ses:attribution ?attribution }
} ORDER BY ?dataset`,
    { expect: 'one row per dataset', min: 1, level: 'advanced' });
  add('session', 'energy-parameters', t('Parameters of the energy model with units and defaults'), t('The what-if parameters of the energy model (tariff prices, standing charge, battery scale, PV wiring, persons, pool season, shading switches): value, default, unit, and whether changed.'), 'session',
    `SELECT ?parameter ?value ?default ?unit ?changed WHERE {
  ?i ses:scope "energy" ; rdfs:label ?parameter ; ses:value ?value . FILTER(LANG(?parameter) = ${L})
  OPTIONAL { ?i ses:defaultValue ?default } OPTIONAL { ?i ses:unitLabel ?unit } OPTIONAL { ?i ses:changed ?changed }
} ORDER BY ?parameter`,
    { expect: 'one row per parameter', min: 10, level: 'advanced' });
  add('session', 'downstream-of-outdoor-temperature', t('Everything downstream of the outdoor temperature'), t('From the weather driver "air temperature" to the runs that read it and the number of results each run produced: what would change if the temperature changed.'), 'session',
    `SELECT ?run ?kind (COUNT(?o) AS ?results) WHERE {
  ?r prov:used sx:input-drivers-air-temperature . ?o prov:wasGeneratedBy ?r ; ses:kind ?kind . BIND(STRAFTER(STR(?r), "run-") AS ?run)
} GROUP BY ?run ?kind ORDER BY ?run ?kind`,
    { expect: 'the runs that read the temperature and their results', min: 2, level: 'advanced' });

  // ======================= Material analysis properties (fea-materials-ui.js; the analysis store: house, services, the tracked analysis table and what the analyses wrote) =======================
  add('cross', 'analysis-properties', t('Material properties used by the analyses and where they come from'), t('For each material with an analysis class: the class, then every property the structural and thermal analyses take (value, unit, origin: standard value, typical, assumption, or the data, and the source of a standard value), and the value you changed it to, if any. SIMULATED and assumed values, not measurements.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
PREFIX dcterms: <http://purl.org/dc/terms/>
SELECT ?material ?class ?property ?value ?unit ?origin ?source ?changed_to WHERE {
  ?m an:assumedClass ?cls . ?m rdfs:label ?material . FILTER(LANG(?material) = ${L})
  ?cls rdfs:label ?class . FILTER(LANG(?class) = ${L})
  { ?cls an:hasPropertyValue ?pv . ?pv an:property ?prop ; qudt:numericValue ?value ; qudt:unit ?u ; an:origin ?o .
    OPTIONAL { ?pv dcterms:source ?source }
    OPTIONAL { ?ov a an:Override ; an:onMaterial ?m ; an:ofInput ?pv ; an:value ?changed_to }
    BIND(STRAFTER(STR(?prop), "#") AS ?property) BIND(REPLACE(STR(?u), "^.*/", "") AS ?unit) BIND(STRAFTER(STR(?o), "#") AS ?origin) }
  UNION
  { ?m sys:hasProperty ?p . ?p sys:propertyName ?property ; qudt:value ?value ; qudt:unit ?u2 ; sys:valueSource ?origin .
    FILTER(?property IN ("densityKgM3", "thermalConductivityWmK", "specificHeatJkgK")) BIND(REPLACE(STR(?u2), "^.*/", "") AS ?unit) }
} ORDER BY ?material ?property`,
    { store: 'analysis', labelCols: ['material'], expect: 'one row per property of every material that has an analysis class', min: 20, level: 'advanced' });
  add('cross', 'analysis-overrides', t('What did I override in the material properties'), t('Every analysis property or class you changed: the material, the property, the default and the new value with its unit, in the order you made them. Empty until you change one in a material card or with the tool set_material_property.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?material ?what ?default_value ?new_value ?unit ?when WHERE {
  ?ov a an:Override ; an:onMaterial ?m ; an:ofInput ?in ; an:defaultValue ?default_value ; an:value ?new_value ; prov:generatedAtTime ?when .
  ?m rdfs:label ?material . FILTER(LANG(?material) = ${L})
  OPTIONAL { ?ov an:property ?prop }
  OPTIONAL { ?ov qudt:unit ?u }
  BIND(COALESCE(STRAFTER(STR(?prop), "#"), "class") AS ?what) BIND(REPLACE(STR(?u), "^.*/", "") AS ?unit)
} ORDER BY ?when`,
    { store: 'analysis', labelCols: ['material'], expect: 'one row per override, none until you change a value', min: 0, allowEmpty: true, level: 'advanced' });

  // ======================= Wind (wind-graph.js; the analysis store: what the last wind run wrote). SIMULATED: a coarse run, nothing before the first run =======================
  const WNOTE = t('Run the wind simulation first (Wind pane); the answer is the last run.');
  const WPRE = `PREFIX an: <https://w3id.org/rete/cad/analysis#>
PREFIX sosa: <http://www.w3.org/ns/sosa/>
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX qudt: <http://qudt.org/schema/qudt/>`;
  const WLAST = `?run a an:WindRun ; prov:startedAtTime ?t . FILTER NOT EXISTS { ?other a an:WindRun ; prov:startedAtTime ?t2 . FILTER (?t2 > ?t) }`;
  add('cross', 'wind-facades', t('Facades and roof planes by mean pressure coefficient'), t('The wall and roof elements of each facade or roof plane of the last wind run, the most pressed first: the mean Cp and mean pressure of the surface they belong to. SIMULATED. {note}', { note: WNOTE }), 'analysis',
    `${WPRE}
SELECT ?surface ?cp ?pa ?el WHERE {
  ${WLAST}
  ?obs a sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanPressureCoefficient ; sosa:hasFeatureOfInterest ?s ; sosa:hasSimpleResult ?cp .
  ?s rdfs:label ?surface ; an:windConsistsOf ?el . FILTER(LANG(?surface) = ${L})
  OPTIONAL { ?pobs prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanWindPressure ; sosa:hasFeatureOfInterest ?s ; sosa:hasSimpleResult ?pa }
} ORDER BY DESC(?cp)`,
    { store: 'analysis', highlight: ['el'], link: { element: 'el' }, labelCols: ['surface'], expect: 'one row per wall or roof element of a facade or roof plane of the last wind run; none before the first run', min: 0, allowEmpty: true, level: 'basic' });
  add('cross', 'wind-windows', t('Windows on the windward side'), t('The windows and doors of the last wind run with a positive mean pressure coefficient (the wind presses on them), the most pressed first, with the mean pressure in Pa. SIMULATED. {note}', { note: WNOTE }), 'analysis',
    `${WPRE}
SELECT ?name ?cp ?pa ?w WHERE {
  ${WLAST}
  ?obs a sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanPressureCoefficient ; sosa:hasFeatureOfInterest ?w ; sosa:hasSimpleResult ?cp .
  ?w rdfs:label ?name ; a ?cls . FILTER(?cls IN (cad:IfcWindow, cad:IfcDoor)) FILTER(?cp > 0) FILTER(LANG(?name) = ${L})
  OPTIONAL { ?pobs prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanWindPressure ; sosa:hasFeatureOfInterest ?w ; sosa:hasSimpleResult ?pa }
} ORDER BY DESC(?cp)`,
    { store: 'analysis', highlight: ['w'], link: { window: 'w' }, labelCols: ['name'], expect: 'the windows and doors the wind of the last run presses on; none before the first run', min: 0, allowEmpty: true, level: 'basic' });
  add('cross', 'wind-pedestrian', t('Where is the pedestrian-level wind strongest'), t('The strongest wind 1.5 m above the ground in the garden of the last run, its speed against the undisturbed wind and where it is (x, y in the model frame). SIMULATED. {note}', { note: WNOTE }), 'analysis',
    `${WPRE}
SELECT ?speed ?ratio ?x ?y WHERE {
  ${WLAST}
  ?obs a sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMaximumPedestrianSpeed ; sosa:hasSimpleResult ?speed ; an:windAtX ?x ; an:windAtY ?y .
  ?robs prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMaximumSpeedUpRatio ; sosa:hasSimpleResult ?ratio .
}`,
    { store: 'analysis', expect: 'one row: the strongest wind at 1.5 m of the last run; none before the first run', min: 0, allowEmpty: true, level: 'basic' });
  add('cross', 'wind-parameters', t('Parameters of the last wind run'), t('Every parameter of the last wind run with its value and unit: the wind (speed, direction, roughness), the grid (cell size, box), the time step, the steps, the averaging window and the effective Reynolds number. SIMULATED. {note}', { note: WNOTE }), 'analysis',
    `${WPRE}
SELECT ?parameter ?value ?u WHERE {
  ${WLAST}
  ?run ?p ?node . ?node qudt:numericValue ?value ; qudt:unit ?unit . FILTER(STRSTARTS(STR(?p), "https://w3id.org/rete/cad/analysis#wind"))
  BIND(STRAFTER(STR(?p), "#") AS ?parameter) BIND(STRAFTER(STR(?unit), "vocab/unit/") AS ?u)
} ORDER BY ?parameter`,
    { store: 'analysis', expect: 'one row per parameter of the last wind run; none before the first run', min: 0, allowEmpty: true, level: 'advanced' });
  add('cross', 'wind-equations', t('Equations the last wind run used'), t('The equations the last wind run read, with their LaTeX: the lattice Boltzmann equation, the equilibrium, the viscosity, the Smagorinsky closure, the moments, the inflow profile, the pressure coefficient. SIMULATED. {note}', { note: WNOTE }), 'analysis',
    `${WPRE}
SELECT ?equation ?latex WHERE {
  ${WLAST}
  ?run prov:used ?eq . ?eq a an:Equation ; rdfs:label ?equation ; an:latex ?latex . FILTER(LANG(?equation) = ${L})
} ORDER BY ?equation`,
    { store: 'analysis', expect: 'the 17 equations the last wind run read; none before the first run', min: 0, allowEmpty: true, level: 'advanced' });


  // ======================= Thermal bridges (bridges-run.js; the analysis store; empty until a section has been run in the Bridges pane or with run_bridge) =======================
  add('cross', 'bridges-psi', t('Junctions by psi (thermal bridges)'), t('The thermal bridge sections you ran, by linear thermal transmittance psi in W/(m K), the largest first, with the building elements each one idealises (highlighted in 3D). The last run of each section. SIMULATED 2D steady conduction, not a building physics design check. Empty until you run a section in the Bridges pane.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?junction ?psi ?run ?el WHERE {
  { SELECT ?sec (MAX(STR(?t0)) AS ?tm) WHERE { ?o0 sosa:observedProperty an:psiValue ; sosa:hasFeatureOfInterest ?sec ; prov:wasGeneratedBy ?r0 . ?r0 prov:startedAtTime ?t0 } GROUP BY ?sec }
  ?o sosa:observedProperty an:psiValue ; sosa:hasSimpleResult ?psi ; sosa:hasFeatureOfInterest ?sec ; prov:wasGeneratedBy ?run .
  ?run prov:startedAtTime ?t . FILTER(STR(?t) = ?tm)
  ?sec rdfs:label ?junction ; an:idealises ?el .
} ORDER BY DESC(?psi)`,
    { store: 'analysis', highlight: ['el'], hide: ['el'], link: { junction: 'el' }, labelCols: ['junction'], expect: 'one row per element of each section run, none until a section has been run', min: 0, allowEmpty: true, level: 'advanced' });
  add('cross', 'bridges-fRsi', t('Minimum inner surface temperature and fRsi by junction'), t('For the last run of each thermal bridge section: the lowest temperature of the inner surface in degrees C and the temperature factor fRsi (an indicator, not a mould or condensation assessment), the lowest first, with the elements the section idealises. SIMULATED. Empty until you run a section in the Bridges pane.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?junction ?min_temperature_c ?fRsi ?el WHERE {
  { SELECT ?sec (MAX(STR(?t0)) AS ?tm) WHERE { ?o0 sosa:observedProperty an:minSurfaceTemperature ; sosa:hasFeatureOfInterest ?sec ; prov:wasGeneratedBy ?r0 . ?r0 prov:startedAtTime ?t0 } GROUP BY ?sec }
  ?o sosa:observedProperty an:minSurfaceTemperature ; sosa:hasSimpleResult ?min_temperature_c ; sosa:hasFeatureOfInterest ?sec ; prov:wasGeneratedBy ?run .
  ?run prov:startedAtTime ?t . FILTER(STR(?t) = ?tm)
  ?sec rdfs:label ?junction ; an:idealises ?el .
  OPTIONAL { ?f sosa:observedProperty an:fRsi ; prov:wasGeneratedBy ?run ; sosa:hasSimpleResult ?fRsi }
} ORDER BY ?min_temperature_c`,
    { store: 'analysis', highlight: ['el'], hide: ['el'], link: { junction: 'el' }, labelCols: ['junction'], expect: 'one row per element of each section run, none until a section has been run', min: 0, allowEmpty: true, level: 'advanced' });

  // ======================= Structure (fea-run.js; the analysis store; empty until the analysis has been run in the Structure pane or with run_structure) =======================
  add('structure', 'fea-utilisation', t('Members by utilisation (structural analysis)'), t('The members and slabs of the last structural run, in the ultimate combination, by utilisation: the largest normal stress over the characteristic strength of the material class, in per cent, with the building element each one idealises. SIMULATED, an indicator of the model, not a code check. Empty until you run the analysis in the Structure pane.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?member ?utilisation_percent ?stress_mpa ?el WHERE {
  ?o sosa:observedProperty an:utilisation ; sosa:hasSimpleResult ?u ; sosa:hasFeatureOfInterest ?m ; prov:wasGeneratedBy ?run ; an:inCase <https://w3id.org/rete/cad/fzk-haus/an/fea-combo-uls> .
  ?run an:ofModel ?mdl_run . ?mdl_run a an:StructuralModel . ?run prov:startedAtTime ?t_run .
  { SELECT (MAX(STR(?ts)) AS ?tmax) WHERE { ?rr an:ofModel ?mm . ?mm a an:StructuralModel . ?rr prov:startedAtTime ?ts } } FILTER(STR(?t_run) = ?tmax)
  OPTIONAL { ?s sosa:observedProperty an:normalStress ; sosa:hasFeatureOfInterest ?m ; prov:wasGeneratedBy ?run ; an:inCase <https://w3id.org/rete/cad/fzk-haus/an/fea-combo-uls> ; sosa:hasSimpleResult ?stress_mpa }
  ?m an:idealises ?el ; rdfs:label ?member . FILTER(LANG(?member) = ${L})
  BIND(ROUND(?u * 1000) / 10 AS ?utilisation_percent)
} ORDER BY DESC(?u) LIMIT 40`,
    { store: 'analysis', highlight: ['el'], hide: ['el'], link: { member: 'el' }, labelCols: ['member'], expect: 'one row per building element of each member, none until the analysis has run', min: 0, allowEmpty: true, level: 'advanced' });
  add('structure', 'fea-reactions', t('Support reactions and their sum against the total load'), t('For every load case and combination of the last structural run: the total applied load in kN, the total of the support reactions in kN and the difference in per cent (global equilibrium). Empty until you run the analysis.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?case ?applied_kn ?reaction_kn ?difference_percent WHERE {
  ?a sosa:observedProperty an:totalAppliedLoad ; sosa:hasSimpleResult ?applied_kn ; an:inCase ?c ; prov:wasGeneratedBy ?run .
  ?b sosa:observedProperty an:totalReaction ; sosa:hasSimpleResult ?reaction_kn ; an:inCase ?c ; prov:wasGeneratedBy ?run .
  ?run an:ofModel ?mdl_run . ?mdl_run a an:StructuralModel . ?run prov:startedAtTime ?t_run .
  { SELECT (MAX(STR(?ts)) AS ?tmax) WHERE { ?rr an:ofModel ?mm . ?mm a an:StructuralModel . ?rr prov:startedAtTime ?ts } } FILTER(STR(?t_run) = ?tmax)
  OPTIONAL { ?c rdfs:label ?l . FILTER(LANG(?l) = ${L}) }
  BIND(COALESCE(?l, STRAFTER(STR(?c), "fea-")) AS ?case)
  BIND(ROUND(ABS(?applied_kn - ?reaction_kn) / ?applied_kn * 1e8) / 1e6 AS ?difference_percent)
} ORDER BY ?case`,
    { store: 'analysis', labelCols: ['case'], expect: 'one row per load case and combination, none until the analysis has run', min: 0, allowEmpty: true, level: 'advanced' });
  add('structure', 'fea-stressed-elements', t('Which building elements does the most stressed member represent'), t('The member of the last run with the highest utilisation in the ultimate combination, the building elements of the house graph it idealises (they are highlighted in 3D) and their material. Empty until you run the analysis.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?member ?utilisation_percent ?el ?material WHERE {
  { SELECT ?m ?u WHERE {
      ?o sosa:observedProperty an:utilisation ; sosa:hasSimpleResult ?u ; sosa:hasFeatureOfInterest ?m ; prov:wasGeneratedBy ?run ; an:inCase <https://w3id.org/rete/cad/fzk-haus/an/fea-combo-uls> .
      ?run an:ofModel ?mdl_run . ?mdl_run a an:StructuralModel . ?run prov:startedAtTime ?t_run .
  { SELECT (MAX(STR(?ts)) AS ?tmax) WHERE { ?rr an:ofModel ?mm . ?mm a an:StructuralModel . ?rr prov:startedAtTime ?ts } } FILTER(STR(?t_run) = ?tmax)
    } ORDER BY DESC(?u) LIMIT 1 }
  ?m an:idealises ?el ; rdfs:label ?member . FILTER(LANG(?member) = ${L})
  OPTIONAL { ?m an:hasMaterial ?mat . ?mat rdfs:label ?material . FILTER(LANG(?material) = ${L}) }
  BIND(ROUND(?u * 1000) / 10 AS ?utilisation_percent)
}`,
    { store: 'analysis', highlight: ['el'], hide: ['el'], link: { member: 'el' }, labelCols: ['member'], expect: 'the building elements of the most stressed member, none until the analysis has run', min: 0, allowEmpty: true, level: 'advanced' });
  add('structure', 'fea-run-diff', t('What changed between two structural runs'), t('For each member whose utilisation differs between the last run and an earlier one: the two values in per cent and the change in percentage points, the largest change first. Run the analysis, change a parameter or a material property, and run again. Empty until there are two runs.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?member ?earlier_run ?earlier_percent ?last_run ?last_percent ?change_points WHERE {
  ?o2 sosa:observedProperty an:utilisation ; sosa:hasSimpleResult ?u2 ; sosa:hasFeatureOfInterest ?m ; prov:wasGeneratedBy ?run2 ; an:inCase <https://w3id.org/rete/cad/fzk-haus/an/fea-combo-uls> .
  ?o1 sosa:observedProperty an:utilisation ; sosa:hasSimpleResult ?u1 ; sosa:hasFeatureOfInterest ?m ; prov:wasGeneratedBy ?run1 ; an:inCase <https://w3id.org/rete/cad/fzk-haus/an/fea-combo-uls> .
  ?run2 an:ofModel ?mdl_run2 . ?mdl_run2 a an:StructuralModel . ?run2 prov:startedAtTime ?t_run2 .
  { SELECT (MAX(STR(?ts)) AS ?tmax) WHERE { ?rr an:ofModel ?mm . ?mm a an:StructuralModel . ?rr prov:startedAtTime ?ts } } FILTER(STR(?t_run2) = ?tmax)
  ?run1 an:ofModel ?mdl1 . ?mdl1 a an:StructuralModel . FILTER(?run1 != ?run2)
  ?m rdfs:label ?member . FILTER(LANG(?member) = ${L})
  BIND(STRAFTER(STR(?run1), "fea-run-") AS ?earlier_run) BIND(STRAFTER(STR(?run2), "fea-run-") AS ?last_run)
  BIND(ROUND(?u1 * 1000) / 10 AS ?earlier_percent) BIND(ROUND(?u2 * 1000) / 10 AS ?last_percent) BIND(ROUND((?u2 - ?u1) * 1000) / 10 AS ?change_points)
  FILTER(ABS(?u2 - ?u1) > 0.0005)
} ORDER BY DESC(ABS(?u2 - ?u1)) LIMIT 40`,
    { store: 'analysis', labelCols: ['member'], expect: 'a row per member that changed, none until two runs differ', min: 0, allowEmpty: true, level: 'advanced' });
  add('structure', 'fea-run-inputs', t('Parameters and material changes behind each structural run'), t('Every structural run of this session with the parameters it used (mesh size, soil modulus, loads, factors) and its status, solver and input hash; the material overrides it used are the ones in the question about overrides. Empty until you run the analysis.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?run ?status ?parameter ?value ?hash WHERE {
  ?r a an:Run ; an:ofModel ?mdl ; an:status ?status ; an:inputHash ?hash ; prov:used ?p . ?mdl a an:StructuralModel .
  ?p a an:Parameter ; rdfs:label ?parameter ; an:value ?value .
  BIND(STRAFTER(STR(?r), "fea-run-") AS ?run)
} ORDER BY ?run ?parameter`,
    { store: 'analysis', labelCols: ['run'], expect: 'a row per parameter of each run, none until the analysis has run', min: 0, allowEmpty: true, level: 'advanced' });

  // ======================= Equations (equations-ui.js; the analysis store: the tracked analysis file holds the equations, the runs of this session are parts of it) =======================
  const eqRun = t('Run an analysis first (Structure, Bridges or Wind pane); the answer is the latest run.');
  add('equations', 'used-by-run', t('Equations used by this run'), t('The equations the latest analysis run read: label, LaTeX and the module and function that compute them. {note}', { note: eqRun }), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?equation ?latex ?implemented_in ?run WHERE {
  ?run a an:Run ; prov:startedAtTime ?t . FILTER NOT EXISTS { ?other a an:Run ; prov:startedAtTime ?t2 . FILTER (?t2 > ?t) }
  ?run prov:used ?eq . ?eq a an:Equation ; rdfs:label ?equation ; an:latex ?latex ; an:implementedIn ?implemented_in .
  FILTER (LANG(?equation) = ${L})
} ORDER BY ?equation`,
    { store: 'analysis', expect: 'the equations of the latest run, none until an analysis has been run', min: 0, allowEmpty: true, level: 'advanced' });
  add('equations', 'value-origin', t('Where does this value come from'), t('For each kind of result of the analyses: the equation that produced it, the symbols of that equation and the property of the graph that feeds each symbol. {note}', { note: eqRun }), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT DISTINCT ?result_kind ?equation ?symbol ?meaning ?property WHERE {
  ?obs a an:Result ; an:byEquation ?eq ; sosa:observedProperty ?kind .
  ?eq rdfs:label ?equation ; an:hasSymbol ?s . ?s an:symbol ?symbol ; rdfs:label ?meaning . OPTIONAL { ?s an:valueFrom ?from }
  BIND (STRAFTER(STR(?kind), "#") AS ?result_kind) BIND (COALESCE(STRAFTER(STR(?from), "#"), "") AS ?property)
  FILTER (LANG(?equation) = ${L} && LANG(?meaning) = ${L})
} ORDER BY ?result_kind ?equation ?symbol`,
    { store: 'analysis', expect: 'one row per symbol of the equation behind each kind of result, none until an analysis has been run', min: 0, allowEmpty: true, level: 'advanced' });
  add('equations', 'thermal-conductivity', t('All equations that use thermal conductivity'), t('Every symbol with the quantity kind thermal conductivity, the equation it belongs to, the model family and the module that computes it.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
PREFIX quantitykind: <http://qudt.org/vocab/quantitykind/>
SELECT ?equation ?symbol ?meaning ?model_family ?implemented_in WHERE {
  ?s qudt:hasQuantityKind quantitykind:ThermalConductivity ; an:symbol ?symbol ; rdfs:label ?meaning .
  ?eq an:hasSymbol ?s ; rdfs:label ?equation ; an:implementedIn ?implemented_in ; an:domain ?d . ?d rdfs:label ?model_family .
  FILTER (LANG(?equation) = ${L} && LANG(?meaning) = ${L} && LANG(?model_family) = ${L})
} ORDER BY ?model_family ?equation`,
    { store: 'analysis', expect: 'the equations of heat conduction and of the room model that take a conductivity', min: 3 });
  add('equations', 'by-family', t('Equations by model family'), t('How many equations and symbols each model family of the page has.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?model_family (COUNT(DISTINCT ?eq) AS ?equations) (COUNT(DISTINCT ?s) AS ?symbols) WHERE {
  ?eq a an:Equation ; an:domain ?d ; an:hasSymbol ?s . ?d rdfs:label ?model_family . FILTER (LANG(?model_family) = ${L})
} GROUP BY ?model_family ORDER BY DESC(?equations)`,
    { store: 'analysis', expect: 'one row per model family of the page', min: 5 });
  add('equations', 'symbols-without-property', t('Symbols without a graph property'), t('The inputs and parameters of the equations that no property of the graph feeds: the model code sets them. They are where the graph and the code are not yet linked.'), 'analysis',
    `PREFIX an: <https://w3id.org/rete/cad/analysis#>
SELECT ?equation ?symbol ?meaning ?role ?quantity_kind WHERE {
  ?eq a an:Equation ; rdfs:label ?equation ; an:hasSymbol ?s . ?s an:symbol ?symbol ; rdfs:label ?meaning ; an:role ?role .
  OPTIONAL { ?s qudt:hasQuantityKind ?k } BIND (COALESCE(STRAFTER(STR(?k), "quantitykind/"), "") AS ?quantity_kind)
  FILTER (?role IN ("input", "parameter") && LANG(?equation) = ${L} && LANG(?meaning) = ${L})
  FILTER NOT EXISTS { ?s an:valueFrom ?x } FILTER NOT EXISTS { ?s an:value ?v }
} ORDER BY ?equation ?symbol`,
    { store: 'analysis', expect: 'the input symbols that the model code sets itself', min: 20, level: 'advanced' });

  return E;
}

// the text of an entry as the console shows it: its PREFIX lines, then the query
export const textOf = e => withPrefixes(e.query);
