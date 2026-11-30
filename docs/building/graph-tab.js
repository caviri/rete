// The Graph tab: graphview.js mounted lazily on first open, wired both ways to the 3D scene.
//   3D selection -> focus in the graph (when the tab is visible, else on the next visit); graph selection -> select in 3D;
//   highlights of results, scenarios and traces; state tints (live or dead, removed, temperature level) through stateOf;
//   groupings that give every kind of thing a meaningful group.
// Supply flow (option flowAnim, default on; not the flow LAYOUT of the view): the edges of live supply carry moving dots, cut-off ones are
// dashed with a red x. flowOf below answers for one feeds / from / to edge with the services model's own rule (systems.js: a run flowing, a
// cable that is live with a load drawing below it, water while a tap is open ...); it answers nothing while the 3D flow animation is off.
// app.graphTab = { focus(iri, grouping), focusOn(id, hops), mounted, controller, state(), setOptions(o), getOptions() }
//   focusOn(id, hops = 1): open the tab, select the thing and show only it and the things within 1 or 2 hops (option focus; hops 0 leaves
//   that mode). The mode is in getOptions().focus and in state().options.focus, so it is part of the tab's state.
//   The grouping starts as "by room" (ui.graphGroup is the saved choice); a click on the empty canvas clears the selection, here and in 3D.
//   Sources: "House and services" (the page's graph, default) and "Weather" (the weather file in its own engine instance, app.weather.sparql,
//   opened on the first switch; grouped by source, kind of data, observed property or month; the site is the hinge between the two, each
//   one's card links to the other; series cards show the decoded series, never the literal). app.graphTab.setSource(id), .source, .weather
//   (the weather view's controller); the choice is saved (ui.graphSource). A toolbar switch does the same.
//   Pictures: option nodeArt (none | icon | thumbnail) draws the kind icons of pathview.js (ICON_PATHS) or small tiles; thumbnails use
//   app.thumbnail(id) (an ImageBitmap of about 96 px) and app.materialSwatch(id) when the 3D side provides them. Option edgeStrength
//   (subtle | normal | strong). A right click, a long press or the Menu key opens the graph's context menu (same look as the 3D one).
//   setOptions({shape, edges, layout, direction, edgeLabels, labelsLow, colorBy, sizeByDegree, edgeStrength, nodeArt}) / getOptions(): how the graph looks
//   (see graphview.js). The choice is saved in the page's saved state (ui.graphOpts) and applies when the view mounts; the event
//   'graphoptions' (the options) fires on every change, from the toolbar's Display pop-over too.
import { app } from './app.js';
import { $, esc, ui, saveUi } from './shared.js';
import { runSparql, setStore, nameOf, houseName, stateName, ifcName, dn, textName, fx } from './queries.js';
import { t, L, lang, locale } from './i18n.js';
import { ICON_PATHS, iconKeyOf } from './pathview.js';
import { valueOf, levelOf, defsAll } from './statevars-ui.js';

const HOUSE = 'https://w3id.org/rete/cad/fzk-haus/';
const SYS = 'https://w3id.org/rete/cad/sys#', BOT = 'https://w3id.org/bot#', CAD = 'https://w3id.org/rete/cad#', SOSA = 'http://www.w3.org/ns/sosa/';
const NS = `PREFIX bot: <${BOT}> PREFIX cad: <${CAD}> PREFIX sys: <${SYS}> PREFIX sosa: <${SOSA}> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>`;
// The built-in "system" grouping leaves everything that has no sys:system in "(none)". This one names the rest: a table of
// [group, label, types]; a thing that has no system and none of these types still lands in "Other", so no "(none)" cluster remains.
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', OWL = 'http://www.w3.org/2002/07/owl#', RDFS = 'http://www.w3.org/2000/01/rdf-schema#', GEO3 = 'https://w3id.org/rete/geo3#';
// the cluster key (first) stays English: it is an id; the label (second) is shown
const ROOT_GROUPS = [
  ['House spaces', t('House: rooms, storeys, site'), [BOT + 'Space', BOT + 'Storey', BOT + 'Building', BOT + 'Site'], 'FILTER NOT EXISTS { ?n cad:ifcClass ?c0 }'],
  ['Thermal model', t('Thermal model'), [SYS + 'Zone', SYS + 'Surface', SYS + 'Construction', SYS + 'Glazing', SYS + 'Shading', SYS + 'Site']],
  ['State definitions', t('State definitions and rules'), [SYS + 'StateVariable', SYS + 'Level', SYS + 'StateValue', SYS + 'Rule', SYS + 'BlockingState']],
  ['Observations', t('Observations (state values)'), [SOSA + 'Observation']],
  ['Geometry', t('Geometry (3D shapes)'), [GEO3 + 'Geometry3D']],
  ['Vocabulary', t('Vocabulary and dataset description'), [SYS + 'System', OWL + 'Class', OWL + 'ObjectProperty', OWL + 'DatatypeProperty', OWL + 'SymmetricProperty', OWL + 'AnnotationProperty', OWL + 'Ontology', RDFS + 'Class', RDF + 'Property', 'http://www.w3.org/ns/dcat#Dataset']],
];
const NO_SYS = 'FILTER NOT EXISTS { ?n sys:system ?x0 }';
const lit = s => String(s).replace(/["\\]/g, '\\$&');   // a translated name inside a SPARQL literal
const iriList = ts => ts.map(t => '<' + t + '>').join(', ');
const SYSTEM_SPARQL = `${NS} SELECT DISTINCT ?n ?g ?gl WHERE {
  { ?n sys:system ?g . OPTIONAL { ?g rdfs:label ?gl . FILTER(LANG(?gl) = "${lang}" || LANG(?gl) = "") } }
  UNION { ?n cad:ifcClass ?c . ${NO_SYS} BIND("House elements" AS ?g) BIND("${lit(t('House elements (by IFC class)'))}" AS ?gl) }
  ${ROOT_GROUPS.map(([g, l, types, extra]) => `UNION { ?n a ?t . FILTER(?t IN (${iriList(types)})) ${NO_SYS} ${extra || ''} BIND("${g}" AS ?g) BIND("${lit(l)}" AS ?gl) }`).join(' ')}
  UNION { ?n a ?t . FILTER(?t NOT IN (${iriList(ROOT_GROUPS.flatMap(x => x[2]))})) ${NO_SYS} FILTER NOT EXISTS { ?n cad:ifcClass ?c1 } BIND("Other" AS ?g) BIND("${lit(t('Other things'))}" AS ?gl) }
}`;
const SYSTEM_GROUPING = { id: 'system', label: t('System'), requires: [SYS + 'system'], levels: [{ label: t('System'), sparql: SYSTEM_SPARQL }, { type: 'class', label: t('Class') }] };

// the defaults of graphview.js (DISPLAY_DEFAULTS), kept here so the options can be read before the view is loaded
const DISPLAY = { shape: 'box', edges: 'orthogonal', layout: 'grid', direction: 'auto', edgeLabels: false, labelsLow: false, colorBy: 'group', sizeByDegree: true, focus: 0, flowAnim: true, minLegend: false, minCard: false, toolbarMin: false, edgeStrength: 'subtle', nodeArt: 'icon' };
const savedOpts = () => { const o = ui.graphOpts; const out = { ...DISPLAY }; if (o && typeof o === 'object') for (const k of Object.keys(DISPLAY)) if (o[k] !== undefined) out[k] = o[k]; return out; };
// "By room" (the default): one cluster per room with what is in it or bounds it, its devices and fixtures, the runs that start in it, its
// surfaces, zone and observations. What has no room goes to named clusters: the building and site, the thermal model, state definitions,
// observations of other things, geometry, vocabulary; devices outside the rooms ("Outside or no room"); runs that start outside a room
// ("Between rooms"); the building shell (roof, slabs and structure with no room). A room cluster wins over a named one (the view picks the
// smallest key and room IRIs sort before the literals), so the sizes add up to the typed things.
const ROOM_TYPES = {
  'Building and site': [BOT + 'Building', BOT + 'Storey', BOT + 'Site', SYS + 'Site', SYS + 'Ground', SYS + 'Construction', SYS + 'Glazing', SYS + 'Shading'],
  'State definitions': [SYS + 'StateVariable', SYS + 'Level', SYS + 'StateValue', SYS + 'Rule', SYS + 'BlockingState'],
  'Geometry': [GEO3 + 'Geometry3D'],
  'Vocabulary': [SYS + 'System', OWL + 'Class', OWL + 'ObjectProperty', OWL + 'DatatypeProperty', OWL + 'SymmetricProperty', OWL + 'AnnotationProperty', OWL + 'Ontology', RDFS + 'Class', RDF + 'Property', 'http://www.w3.org/ns/dcat#Dataset'],
};
const ROOM_LABELS = { 'Building and site': t('Building and site'), 'State definitions': t('State definitions and rules'), 'Geometry': t('Geometry (3D shapes)'), 'Vocabulary': t('Vocabulary and dataset description'),
  'Between rooms': t('Between rooms (runs that start outside a room)'), 'Building shell': t('Building shell (no room)'), 'Observations': t('Observations (state values)'), 'Outside': t('Outside or no room'), 'Other things': t('Other things') };
const ROOM_SPARQL = `${NS} PREFIX sosa2: <${SOSA}> SELECT DISTINCT ?n ?g ?gl WHERE {
  { ?g a bot:Space . ?g bot:containsElement ?n }
  UNION { ?n cad:boundsSpace ?g }
  UNION { ?n sys:room ?g }
  UNION { ?n a bot:Space . BIND(?n AS ?g) }
  UNION { ?n sosa:hasFeatureOfInterest ?f . { ?f sys:room ?g } UNION { ?g a bot:Space . ?g bot:containsElement ?f } UNION { ?f a bot:Space . BIND(?f AS ?g) } }
  UNION { ?n a sys:Run . ?n sys:from ?f . ?g a bot:Space . ?g bot:containsElement ?f }
  ${Object.entries(ROOM_TYPES).map(([g, ts]) => `UNION { ?n a ?t . FILTER(?t IN (${iriList(ts)})) BIND("${g}" AS ?g) BIND("${lit(ROOM_LABELS[g])}" AS ?gl) }`).join(' ')}
  UNION { ?n a sys:Run . BIND("Between rooms" AS ?g) BIND("${lit(ROOM_LABELS['Between rooms'])}" AS ?gl) }
  UNION { ?n a sosa:Observation . BIND("Observations" AS ?g) BIND("${lit(ROOM_LABELS.Observations)}" AS ?gl) }
  UNION { ?n sys:system ?x0 . BIND("Outside" AS ?g) BIND("${lit(ROOM_LABELS.Outside)}" AS ?gl) }
  UNION { ?n a sys:StructuralElement . BIND("Building shell" AS ?g) BIND("${lit(ROOM_LABELS['Building shell'])}" AS ?gl) }
  UNION { ?n cad:ifcClass ?c0 . BIND("Building shell" AS ?g) BIND("${lit(ROOM_LABELS['Building shell'])}" AS ?gl) }
  UNION { ?n a ?t . FILTER(?t NOT IN (${iriList([...Object.values(ROOM_TYPES).flat(), SOSA + 'Observation', SYS + 'Run', SYS + 'StructuralElement'])})) FILTER NOT EXISTS { ?n sys:system ?x1 } FILTER NOT EXISTS { ?n cad:ifcClass ?c1 }
    FILTER NOT EXISTS { ?n a bot:Space } FILTER NOT EXISTS { ?n sys:room ?r1 } FILTER NOT EXISTS { ?n sosa:hasFeatureOfInterest ?f1 } FILTER NOT EXISTS { ?n cad:boundsSpace ?b1 } FILTER NOT EXISTS { ?s1 bot:containsElement ?n }
    BIND("Other things" AS ?g) BIND("${lit(ROOM_LABELS['Other things'])}" AS ?gl) }
}`;
const ROOM_GROUPING = { id: 'room', label: t('Room'), requires: [BOT + 'containsElement'], levels: [{ label: t('Room'), sparql: ROOM_SPARQL }, { type: 'class', label: t('Class') }] };

// ---------- pictures on the nodes: the kind icons of the inspector (pathview.js), tiles for "thumbnails" ----------
const ICON_NAMES = {
  door: 'Door', window: 'Window', wall: 'Wall', room: 'Room', roof: 'Roof', stair: 'Stairs', slab: 'Slab', socket: 'Socket', switch: 'Switch', light: 'Light', breaker: 'Breaker', panel: 'Panel', meter: 'Meter', pole: 'Pole', ground: 'Earthing',
  valve: 'Valve', drop: 'Water', tap: 'Tap', pipe: 'Pipe', duct: 'Duct', cable: 'Cable', beam: 'Beam', post: 'Column', foundation: 'Foundation', pv: 'PV module', battery: 'Battery', inverter: 'Inverter', fan: 'Fan', heatpump: 'Heat pump',
  radiator: 'Radiator', tank: 'Tank', wifi: 'Network access', sensor: 'Sensor', sink: 'Sink', drain: 'Drain', wc: 'Toilet', shower: 'Shower', appliance: 'Appliance', ac: 'Air conditioner', junction: 'Junction', net: 'Network', site: 'Site',
  building: 'Building', chart: 'Series or value', route: 'Rule or route', power: 'Power', generic: 'Other', more: 'More',
};
const TYPE_ICON = [[/^(Space|Zone)$/, 'room'], [/^Storey$/, 'slab'], [/^Building$/, 'building'], [/^Site$/, 'site'], [/^(Surface|Construction)$/, 'wall'], [/^Glazing$/, 'window'], [/^Shading$/, 'roof'], [/^Ground$/, 'ground'],
  [/^(StateVariable|Level|StateValue|ClimateMonth|Observation|HourlySeries|ObservationCollection)$/, 'chart'], [/^(Rule|BlockingState|Procedure)$/, 'route'], [/^(System|Dataset|WeatherSource)$/, 'net'], [/^Run$/, 'cable'], [/^(ObservableProperty|Sensor)$/, 'sensor'], [/^StructuralElement$/, 'beam']];
const SYS_ICON = [[/electr|power|lighting|socket/i, 'power'], [/water|plumb/i, 'drop'], [/drain|sewer|waste/i, 'drain'], [/heat|hydronic|radiator/i, 'radiator'], [/vent|air/i, 'fan'], [/data|network|telecom/i, 'net'], [/pv|solar/i, 'pv']];
const localOf = iri => String(iri || '').split(/[#/]/).pop();
const typeIcon = type => { const l = localOf(type); for (const [re, k] of TYPE_ICON) if (re.test(l)) return k; return null; };
function iconOfIri(iri, info) {
  const x = thingOfIri(iri);
  if (x && x.pick) { const th = app.svc && app.svc.thingFor && app.svc.thingFor(x.id); if (th) return iconKeyOf(th.d.type, th.d.kind); }
  else if (x) { const n = app.nodeByGuid.get(x.id); if (n) return n.k === 'Space' ? 'room' : iconKeyOf(n.c); }
  if (iri === WX_SITE || iri === HOUSE + 'sys/site') return 'site';
  return typeIcon(info && info.type) || 'generic';
}
const CLUSTER_NAMED = { 'Building and site': 'building', 'State definitions': 'chart', 'Vocabulary': 'generic', 'Geometry': 'generic', 'Between rooms': 'cable', 'Building shell': 'wall', 'Observations': 'chart', 'Outside': 'site', 'Vocabulary and dataset': 'net', 'House elements': 'wall' };
function clusterIconOf(info) {
  const key = String(info.key || ''), g = info.grouping;
  if (g === 'room' && info.level === 0) return /^https?:/.test(key) ? 'room' : CLUSTER_NAMED[key.replace(/^lit:/, '')] || null;
  if (g === 'storey' && info.level === 0) return 'slab'; if (g === 'storey' && info.level === 1) return 'room';
  if (g === 'system' && info.level === 0 && /^https?:/.test(key)) { for (const [re, k] of SYS_ICON) if (re.test(key + ' ' + info.label)) return k; return null; }
  if (info.levelType === 'class') return typeIcon(key) || null;
  if (g === 'wsource' && info.level === 0 || g === 'wmonth' && info.level === 0 || g === 'wprop' && info.level === 1) return 'net';
  if (g === 'wprop' && info.level === 0) return 'sensor';
  return null;
}
const hueOf = s => { let h = 0; for (const c of String(s || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `hsl(${h % 360},${ui.theme === 'light' ? 55 : 50}%,${ui.theme === 'light' ? 50 : 48}%)`; };
const planCache = new Map();
function planOf(guid) {
  if (planCache.has(guid)) return planCache.get(guid);
  const r = app.systems && Array.isArray(app.systems.rooms) ? app.systems.rooms.find(x => x.guid === guid) : null;
  const poly = r && Array.isArray(r.polygon) && r.polygon.length >= 3 ? r.polygon.map(p => [+p[0], -(+p[1])]) : null; planCache.set(guid, poly); return poly;
}
// a tile for a thing: an image when the 3D side has one (app.thumbnail(id): an ImageBitmap of about 96 px, cached on its side), else its material
// swatch (app.materialSwatch(id): a canvas, an ImageBitmap or a css colour), else a plan outline for a room, the system colour for a device, the class colour
function thumbOfIri(iri, info) {
  if (!iri) return null;
  const x = thingOfIri(iri), id = x && x.id;
  if (id) {
    try { const b = app.thumbnail && app.thumbnail(id); if (b && typeof b === 'object' && typeof b.then !== 'function') return { image: b }; } catch { /* no thumbnail */ }
    try { const s = app.materialSwatch && app.materialSwatch(id); if (s) return typeof s === 'string' ? { color: s } : { image: s }; } catch { /* no swatch */ }
  }
  if (x && !x.pick) { const n = app.nodeByGuid.get(x.id); if (n && n.k === 'Space') { const plan = planOf(x.id); return { plan, color: hueOf('Space') }; } if (n) return { color: hueOf(n.c) }; }
  if (x && x.pick) { const c = colorOf(iri); if (c) return { color: c }; }
  if (iri === WX_SITE) return { color: '#ffb02e' };
  return info && info.type ? { color: hueOf(info.type) } : null;
}
const ART = { paths: ICON_PATHS, iconOf: iconOfIri, clusterIconOf, thumbOf: thumbOfIri, nameOf: key => t(ICON_NAMES[key] || 'Other') };
const notify = msg => { try { app.notify && app.notify(msg, { ms: 2200 }); } catch { /* no status bar */ } };

// ---------- the weather graph as a second source (its own file, its own engine: app.weather.sparql) ----------
const WX_SITE = HOUSE + '0KMpiAlnb52RgQuM1CwVfd', W = 'https://w3id.org/rete/cad/weather#', TIME = 'http://www.w3.org/2006/time#', SOSA_NS = SOSA;
const WNS = `PREFIX sosa: <${SOSA}> PREFIX w: <${W}> PREFIX time: <${TIME}> PREFIX bot: <${BOT}> PREFIX dcat: <http://www.w3.org/ns/dcat#> PREFIX qudt: <http://qudt.org/schema/qudt/>`;
const W_SOURCE = `${WNS} SELECT DISTINCT ?n ?g ?gl WHERE {
  { ?n w:source ?g } UNION { ?n a w:WeatherSource . BIND(?n AS ?g) }
  UNION { ?n a ?t . FILTER(?t IN (sosa:ObservableProperty, sosa:Sensor, sosa:Procedure)) BIND("Vocabulary" AS ?g) BIND("${lit(t('Properties, sensors and procedures'))}" AS ?gl) }
  UNION { ?n a ?t . FILTER(?t = dcat:Dataset) FILTER NOT EXISTS { ?n a w:WeatherSource } BIND("Site" AS ?g) BIND("${lit(t('The site and the dataset'))}" AS ?gl) }
  UNION { VALUES ?n { <${WX_SITE}> } BIND("Site" AS ?g) BIND("${lit(t('The site and the dataset'))}" AS ?gl) }
  UNION { ?n a ?t . FILTER(?t IN (time:Interval, time:Instant)) BIND("Time" AS ?g) BIND("${lit(t('Days, months and instants'))}" AS ?gl) }
}`;
const W_LEVEL = `${WNS} SELECT DISTINCT ?n ?g ?gl WHERE {
  { ?n a w:HourlySeries BIND("1" AS ?g) BIND("${lit(t('Hourly series'))}" AS ?gl) }
  UNION { ?c w:aggregationPeriod time:unitDay . ?c sosa:hasMember ?n BIND("2" AS ?g) BIND("${lit(t('Daily observations'))}" AS ?gl) }
  UNION { ?c w:aggregationPeriod time:unitMonth . ?c sosa:hasMember ?n BIND("3" AS ?g) BIND("${lit(t('Monthly observations'))}" AS ?gl) }
  UNION { ?c w:aggregationPeriod time:unitYear . ?c sosa:hasMember ?n BIND("4" AS ?g) BIND("${lit(t('Annual observations'))}" AS ?gl) }
  UNION { ?n a sosa:ObservationCollection . FILTER NOT EXISTS { ?n a w:HourlySeries } BIND("5" AS ?g) BIND("${lit(t('Collections of observations'))}" AS ?gl) }
}`;
const monthNames = () => { try { const f = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }); return Array.from({ length: 12 }, (_, i) => { const s = f.format(new Date(Date.UTC(2025, i, 15))); return String(i + 1).padStart(2, '0') + ' · ' + s.charAt(0).toUpperCase() + s.slice(1); }); } catch { return Array.from({ length: 12 }, (_, i) => String(i + 1)); } };
const W_MONTH = () => `${WNS} SELECT DISTINCT ?n ?g ?gl WHERE {
  { ?n w:calendarMonth ?m . VALUES (?m ?gl) { ${monthNames().map((n, i) => `(${i + 1} "${lit(n)}")`).join(' ')} } BIND(?m AS ?g) }
  UNION { ?n w:source ?s0 . FILTER NOT EXISTS { ?n w:calendarMonth ?m0 } BIND("zz" AS ?g) BIND("${lit(t('No month (series, collections, annual)'))}" AS ?gl) }
}`;
const W_PROP = { predicate: SOSA + 'observedProperty', label: t('Observed property') };
const WX_GROUPINGS = [
  { id: 'wsource', label: t('Source'), requires: [W + 'source'], levels: [{ label: t('Source'), sparql: W_SOURCE }, { label: t('Kind of data'), sparql: W_LEVEL }, W_PROP, { type: 'class', label: t('Class') }] },
  { id: 'wmonth', label: t('Month'), requires: [W + 'calendarMonth'], levels: [{ label: t('Source'), sparql: W_SOURCE }, { label: t('Month'), sparql: W_MONTH() }, W_PROP, { type: 'class', label: t('Class') }] },
  { id: 'wprop', label: t('Property'), requires: [SOSA + 'observedProperty'], levels: [W_PROP, { label: t('Source'), sparql: W_SOURCE }, { label: t('Kind of data'), sparql: W_LEVEL }, { type: 'class', label: t('Class') }] },
];
const WX_EDGES = /^(observedProperty|hasFeatureOfInterest|madeBySensor|phenomenonTime|source|hasMember|hasWeather)$/;
const TYPES_Q = 'SELECT ?s ?t WHERE { ?s a ?t }';
// the weather file does not type the site (the house graph does): the view adds that one statement and a label, so the observations have an end to reach
async function wxQuery(q) {
  const w = app.weather; if (!w || typeof w.sparql !== 'function') throw new Error(t('The weather graph is not loaded.'));
  const j = await w.sparql(q); let rows = j.rows || [];
  if (q === TYPES_Q) rows = rows.concat([{ s: `<${WX_SITE}>`, t: `<${BOT}Site>` }]);
  else if (q.startsWith('PREFIX rdfs') && q.includes('SELECT ?s ?l')) rows = rows.concat([{ s: `<${WX_SITE}>`, l: `"${lit(t('Site of the house'))}"` }]);
  return { vars: j.vars || [], rows };
}
const wxColor = iri => (iri === WX_SITE ? '#ffb02e' : undefined);
const UNIT = { 'DEG_C': '°C', 'W-PER-M2': 'W/m²', 'PERCENT_RH': '% rh', 'PERCENT': '%', 'M-PER-SEC': 'm/s', 'DEG': '°', 'HectoPA': 'hPa', 'MilliM': 'mm', 'KiloW-HR-PER-M2': 'kWh/m²', 'NUM': '' };
const unitText = u => (UNIT[u] !== undefined ? UNIT[u] : u);
const lv = s => { const m = /^"([\s\S]*?)"(?:@[\w-]+|\^\^<[^>]*>)?$/.exec(s || ''); return m ? m[1] : s; };
const seriesCache = new Map();
// the decoding rule of the weather file (VOCAB.md): space separated integers; int-delta = running sum; value = integer / scale; a token n is missing
function decodeSeries(text, enc, scale) {
  const tok = text.split(' '), out = new Float32Array(tok.length); let acc = 0, mn = Infinity, mx = -Infinity;
  for (let i = 0; i < tok.length; i++) { if (tok[i] === 'n') { out[i] = NaN; continue; } const v = parseInt(tok[i], 10); acc = enc === 'int-delta' ? acc + v : v; const x = acc / scale; out[i] = x; if (x < mn) mn = x; if (x > mx) mx = x; }
  return { vals: out, min: mn, max: mx };
}
async function seriesOf(iri) {
  if (seriesCache.has(iri)) return seriesCache.get(iri);
  const j = await wxQuery(`${WNS} SELECT ?p ?o WHERE { <${iri}> ?p ?o . FILTER(?p IN (w:values, w:scale, w:encoding, qudt:unit)) }`), r = {};
  for (const x of j.rows) r[localOf(String(x.p).slice(1, -1))] = x.o;
  let s = null; if (r.values) { const d = decodeSeries(lv(r.values), lv(r.encoding), +lv(r.scale) || 1); s = { ...d, unit: unitText(localOf(String(r.unit || '').slice(1, -1))), n: d.vals.length }; }
  seriesCache.set(iri, s); return s;
}
function sparkline(s, theme) {
  const cv = document.createElement('canvas'); cv.width = 460; cv.height = 92; const c = cv.getContext('2d'), W2 = cv.width, H2 = cv.height, n = s.n, pad = 4;
  const ink = theme === 'light' ? '#1f6fd0' : '#5db0ff', span = (s.max - s.min) || 1; c.fillStyle = ink; c.globalAlpha = 0.25;
  const cols = Math.min(W2 - 2 * pad, n); const lo = new Float32Array(cols).fill(Infinity), hi = new Float32Array(cols).fill(-Infinity);
  for (let i = 0; i < n; i++) { const v = s.vals[i]; if (v !== v) continue; const k = Math.min(cols - 1, Math.floor(i * cols / n)); if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  const X = k => pad + k * (W2 - 2 * pad) / Math.max(1, cols - 1), Y = v => H2 - pad - (v - s.min) / span * (H2 - 2 * pad);
  c.globalAlpha = 0.9; c.strokeStyle = ink; c.lineWidth = 1.5; c.beginPath(); let first = true;
  for (let k = 0; k < cols; k++) { if (hi[k] < lo[k]) continue; const y = Y((hi[k] + lo[k]) / 2); if (first) { c.moveTo(X(k), y); first = false; } else c.lineTo(X(k), y); } c.stroke();
  c.globalAlpha = 0.25; c.lineWidth = 1; c.beginPath(); for (let k = 0; k < cols; k++) { if (hi[k] < lo[k]) continue; c.moveTo(X(k), Y(hi[k])); c.lineTo(X(k), Y(lo[k])); } c.stroke();
  cv.setAttribute('role', 'img'); cv.setAttribute('aria-label', t('Sparkline of the hourly values, from {a} to {b}', { a: fx(s.min), b: fx(s.max) })); return cv;
}
async function wxCard(iri, info) {
  const box = document.createElement('div');
  if (iri === WX_SITE) { const b = document.createElement('button'); b.type = 'button'; b.textContent = t('Open the site in the house graph'); b.addEventListener('click', () => { openSiteInHouse(); }); box.append(b); return box; }
  const isSeries = /HourlySeries$/.test(info.type || '') || /\/series-/.test(iri);
  if (isSeries) {
    const s = await seriesOf(iri); if (!s) return null;
    const p = document.createElement('div'); p.className = 'note';
    const first = Array.from(s.vals.slice(0, 6), v => fx(v)).join(', ');
    p.textContent = t('{n} hourly values, first 6: {v}', { n: s.n.toLocaleString(locale), v: first + (s.unit ? ' ' + s.unit : '') });
    const q = document.createElement('div'); q.className = 'note'; q.textContent = t('min {a}, max {b}', { a: fx(s.min) + (s.unit ? ' ' + s.unit : ''), b: fx(s.max) + (s.unit ? ' ' + s.unit : '') });
    box.append(p, sparkline(s, info.theme), q); return box;
  }
  const j = await wxQuery(`${WNS} SELECT ?p ?o WHERE { <${iri}> ?p ?o . FILTER(?p IN (sosa:hasSimpleResult, qudt:unit)) }`), r = {};
  for (const x of j.rows) r[localOf(String(x.p).slice(1, -1))] = x.o;
  if (r.hasSimpleResult) { const p = document.createElement('div'); p.className = 'note'; p.textContent = t('Value: {v}', { v: lv(r.hasSimpleResult) + (r.unit ? ' ' + unitText(localOf(String(r.unit).slice(1, -1))) : '') }); box.append(p); return box; }
  return null;
}
const wxLiteral = (p, text) => { const k = String(p).split(/[#/]/).pop(); if (k === 'values') { let n = 1; for (let i = text.indexOf(' '); i >= 0; i = text.indexOf(' ', i + 1)) n++; return t('{n} hourly values (see below)', { n: n.toLocaleString(locale) }); } return undefined; };

// ---------- the graph's context menu: what the page's own menu offers for the same thing, plus the graph's items ----------
function menuFor(source, tg, items) {
  const out = items.slice(), at = id => out.findIndex(i => i.id === id), put = (i, extra) => { if (i >= 0) out.splice(i + 1, 0, ...extra); else out.push(...extra); };
  const mk = (id, label, run) => ({ id, label, run: () => { try { return run(); } catch (e) { notify(String(e && e.message || e)); } } });
  const consoleItem = iri => (app.console && app.console.setText ? [mk('console', t('Open in SPARQL'), () => {
    const q = `SELECT ?p ?o WHERE { <${iri}> ?p ?o } LIMIT 200`; try { app.shell && app.shell.openTab && app.shell.openTab('console'); } catch { /* no console tab */ }
    if (source === 'session') { try { setStore('session'); } catch { /* no store */ } }
    app.console.setText((source === 'weather' ? '# ' + t('run this on the weather graph') + '\n' : source === 'session' ? '# ' + t('run this on the session graph') + '\n' : '') + q);
  })] : []);
  if (tg.type === 'node') {
    const x = source === 'house' || source === 'session' ? thingOfIri(tg.iri) : null, extra = [];
    if (x && app.select) {
      extra.push(mk('show3d', t('Show in the 3D view'), () => app.select(x.id)));
      let cm = []; try { cm = app.contextMenu && app.contextMenu.itemsFor ? app.contextMenu.itemsFor({ id: x.id }) : []; } catch { cm = []; }
      for (const it of cm) if (it.id === 'inspect' || it.id.startsWith('state:') || it.id === 'trace' || it.id === 'readings') extra.push({ id: it.id, label: it.label, disabled: it.disabled, run: it.run });
    }
    if (source === 'session' && (x || tg.iri === WX_SITE)) extra.push(mk('house-link', t('Open in the house graph'), () => focusIri(tg.iri)));
    if (source !== 'session' && (tg.iri === WX_SITE || tg.iri === HOUSE + 'sys/site')) extra.push(mk('site-link', source === 'weather' ? t('Open the site in the house graph') : t('Open the weather graph'), () => (source === 'weather' ? openSiteInHouse() : setSource('weather'))));
    put(at('select'), extra);
    const ci = consoleItem(tg.iri); const k = at('copy-name'); if (ci.length) put(k, ci);
  }
  return out;
}
const whyOf = (sIri, oIri) => {
  const b = thingOfIri(oIri), B = b && app.svc && app.svc.thingFor && app.svc.thingFor(b.id); if (!B || !B.why || !B.why.text) return null;
  return lang !== 'en' && app.svc.names && typeof app.svc.names.why === 'function' ? (app.svc.names.why(B.id) || B.why.text) : B.why.text;
};

// ---------- the two views: house and services (default), weather ----------
async function openSiteInHouse() {
  await setSource('house'); const g = gv; if (!g) return false;
  syncing = true; try { const ok = await g.focus(WX_SITE); if (ok) return true; return await g.focus(HOUSE + 'sys/site'); } finally { syncing = false; }
}
function houseSiteCard() { if (!app.WEATHER_RETE) return null; const box = document.createElement('div'), b = document.createElement('button'); b.type = 'button'; b.textContent = t('Open the weather graph'); b.addEventListener('click', () => { setSource('weather'); }); box.append(b); return box; }
function sourcesList() { const l = app.WEATHER_RETE ? [{ id: 'house', label: t('House and services') }, { id: 'weather', label: t('Weather') }] : [{ id: 'house', label: t('House and services') }]; if (app.session) l.push({ id: 'session', label: t('Session (computed)') }); return l.length > 1 ? l : []; }
const MIRROR = ['shape', 'edges', 'layout', 'direction', 'edgeLabels', 'labelsLow', 'sizeByDegree', 'edgeStrength', 'nodeArt', 'minLegend', 'minCard', 'toolbarMin'];
function onOpts(from, o) {
  ui.graphOpts = o; saveUi(); app.emit('graphoptions', o);
  for (const to of [gv, gvW, gvS]) {
    if (!to || to === from) continue;
    const cur = to.getOptions(), diff = {}; for (const k of MIRROR) if (o[k] !== cur[k]) diff[k] = o[k];
    if (Object.keys(diff).length) to.setOptions(diff);
  }
}
async function mountWeather() {
  if (gvW) return gvW; if (mountWP) return mountWP;
  mountWP = (async () => {
    const [{ mountGraphView }] = await Promise.all([import('./graphview.js')]);
    const div = document.createElement('div'); div.className = 'gvh gvw'; div.style.display = 'none'; host.append(div); wDiv = div;
    gvW = mountGraphView(div, {
      query: wxQuery, theme: ui.theme === 'light' ? 'light' : 'dark', display: savedOpts(), literalOf: wxLiteral, colorOf: wxColor, groupings: WX_GROUPINGS, grouping: 'wsource', edgesOn: WX_EDGES,
      art: ART, cardExtra: wxCard, menuItems: (tg, items) => menuFor('weather', tg, items), notify, sources: sourcesList(), source: 'weather', onSource: setSource,
    });
    gvW.on('options', o => onOpts(gvW, o));
    await gvW.ready; return gvW;
  })();
  mountWP.catch(e => { mountWP = null; if (gvW) { try { gvW.destroy(); } catch { /* gone */ } gvW = null; } if (wDiv) { wDiv.remove(); wDiv = null; } notify(t('The weather graph could not be opened: {m}', { m: String(e && e.message || e).slice(0, 120) })); });
  return mountWP;
}
export async function setSource(id) {
  id = id === 'weather' ? 'weather' : id === 'session' && app.session ? 'session' : 'house';
  await mount();
  const hide = () => { for (const d of [houseDiv, wDiv, sDiv]) if (d) d.style.display = 'none'; };
  if (id === 'weather') {
    try { await mountWeather(); } catch { return src; }
    hide(); if (wDiv) wDiv.style.display = ''; src = 'weather'; gvW.resize();
  } else if (id === 'session') {
    try { await mountSession(); } catch { return src; }
    hide(); if (sDiv) sDiv.style.display = ''; src = 'session'; gvS.resize();
    if (app.session.dirty()) { try { await app.session.rebuild(); } catch { /* keep the old one */ } }   // the page changed since: build it again (the view refreshes on the event)
  } else { hide(); if (houseDiv) houseDiv.style.display = ''; src = 'house'; if (gv) gv.resize(); }
  ui.graphSource = src; saveUi(); app.emit('graphsource', { source: src }); return src;
}

let clearing = false;
// state of the supply along one edge, for graphview.js: null (not a supply edge or the page's flow animation is off) | {state, boundary, color}
let runPairs = null;
function pairRuns() { if (runPairs) return runPairs; runPairs = new Map(); for (const r of (app.svc && app.svc.runs) || []) { const k = r.d.from + '>' + r.d.to; (runPairs.get(k) || runPairs.set(k, []).get(k)).push(r); } return runPairs; }
function flowOf(sIri, local, oIri) {
  const svc = app.svc; if (!svc || typeof svc.isFlowAnimation !== 'function' || !svc.isFlowAnimation()) return null;
  const a = thingOfIri(sIri), b = thingOfIri(oIri); if (!a || !b || !a.pick || !b.pick) return null;
  const A = svc.thingFor(a.id), B = svc.thingFor(b.id); if (!A || !B) return null;
  const color = (svc.sys.get(A.system) || {}).color;
  if (local === 'feeds') {
    if (!B.live) return { state: 'cut', boundary: !!A.live || (A.hasState && /^(off|closed)$/.test(svc.stateOf(A))), color };   // the x sits where the supply stops: into the thing that is off, or out of it
    const runs = pairRuns().get(a.id + '>' + b.id) || [];
    if (runs.some(r => r.flowing) || B.flowing) return { state: 'flow', color };
    if (!runs.length && svc.runs.some(r => r.flowing && r.d.from === b.id)) return { state: 'flow', color };
    return { state: 'idle', color };
  }
  // a run node and one of its ends: the run is fed from its "from" end and feeds its "to" end
  const run = A;   // the subject of a from / to edge is the run
  if (!run || run.kind !== 'run') return null;
  if (!run.live) return { state: 'cut', boundary: false, color };
  return { state: run.flowing ? 'flow' : 'idle', color };
}

let gvW = null, mountWP = null, houseDiv = null, wDiv = null, src = 'house';
// ---------- the session graph as a third source (what the page computes: session-graph.js; built when this source is first opened) ----------
// Grouped by kind of result (sun and moon, thermal, energy, weather used, state, measurements) -> feature of interest (site, rooms, strings, things) -> observed property -> observations.
// A room's card draws the sparkline of its day from the numbers the build kept (app.session.series), never by querying 24 nodes.
const SESN = 'https://w3id.org/rete/cad/session#', SES_SITE = WX_SITE, SNS = `PREFIX sosa: <${SOSA}> PREFIX ses: <${SESN}> PREFIX bot: <${BOT}> PREFIX sys: <${SYS}>`;
const S_KIND = () => `${SNS} SELECT DISTINCT ?n ?g ?gl WHERE {
  { VALUES (?k ?g ?gl) { ${[['sun', '1', t('Sun and moon')], ['moon', '1', t('Sun and moon')], ['thermal', '2', t('Thermal day')], ['energy', '3', t('Energy')], ['weather', '4', t('Weather used')], ['state', '5', t('State')], ['measurement', '6', t('Measurements')]].map(x => `("${x[0]}" "${x[1]}" "${lit(x[2])}")`).join(' ')} } ?n ses:kind ?k }
  UNION { ?n a bot:Space BIND("7" AS ?g) BIND("${lit(t('Rooms and site'))}" AS ?gl) }
  UNION { VALUES ?n { <${SES_SITE}> } BIND("7" AS ?g) BIND("${lit(t('Rooms and site'))}" AS ?gl) }
  UNION { ?n sys:isLive ?l BIND("8" AS ?g) BIND("${lit(t('Things (live state)'))}" AS ?gl) }
  UNION { ?n a ?c FILTER(?c IN (sosa:Procedure, sosa:ObservableProperty, sosa:Sensor, sosa:Platform, <http://www.w3.org/ns/prov#Activity>, <http://www.w3.org/ns/prov#Entity>, <http://www.w3.org/ns/prov#SoftwareAgent>)) BIND("9" AS ?g) BIND("${lit(t('Runs, procedures and properties'))}" AS ?gl) }
}`;
// inputs on the left, model runs in the middle, results on the right (group order 1, 2, 3); a click on an input lights what is downstream, a click on a result lights the inputs it depends on
const S_IO = () => `${SNS} PREFIX prov: <http://www.w3.org/ns/prov#> SELECT DISTINCT ?n ?g ?gl WHERE {
  { ?n a ses:Input BIND("1" AS ?g) BIND("${lit(t('Inputs'))}" AS ?gl) }
  UNION { ?n a prov:Activity BIND("2" AS ?g) BIND("${lit(t('Model runs'))}" AS ?gl) }
  UNION { ?n a sosa:Observation BIND("3" AS ?g) BIND("${lit(t('Results'))}" AS ?gl) }
}`;
const SES_GROUPINGS = () => [
  { id: 'sinputs', label: t('Inputs → runs → results'), requires: [SESN + 'scope'], levels: [{ label: t('Inputs → runs → results'), sparql: S_IO() }, { predicate: SESN + 'scope', label: t('Kind of input') }, { predicate: SESN + 'kind', label: t('Kind of result') }] },
  { id: 'skind', label: t('Kind of result'), requires: [SESN + 'kind'], levels: [{ label: t('Kind of result'), sparql: S_KIND() }, { predicate: SOSA + 'hasFeatureOfInterest', label: t('Feature of interest') }, { predicate: SOSA + 'observedProperty', label: t('Observed property') }] },
  { id: 'sproc', label: t('Procedure'), requires: [SOSA + 'usedProcedure'], levels: [{ predicate: SOSA + 'usedProcedure', label: t('Procedure') }, { predicate: SESN + 'kind', label: t('Kind of result') }, { predicate: SOSA + 'observedProperty', label: t('Observed property') }] },
  { id: 'sprop', label: t('Property'), requires: [SOSA + 'observedProperty'], levels: [{ predicate: SOSA + 'observedProperty', label: t('Observed property') }, { predicate: SOSA + 'hasFeatureOfInterest', label: t('Feature of interest') }] },
];
const SES_EDGES = /^(observedProperty|hasFeatureOfInterest|usedProcedure|wasGeneratedBy|madeBySensor|isHostedBy|hourlyTemperature|inRoom|wasDerivedFrom|activeScenario|changed|affected|used|ofKind|ofThing)$/;
async function sesDepends(iri) {   // the nodes a click should light: downstream of an input, upstream of a result or a run
  const P = 'PREFIX prov: <http://www.w3.org/ns/prov#> PREFIX ses: <' + SESN + '> ';
  const q = iri.includes('/input-') || iri.includes('/dataset-') ? `SELECT DISTINCT ?x WHERE { { ?x prov:used <${iri}> } UNION { ?r prov:used <${iri}> . ?x prov:wasGeneratedBy ?r } }`
    : `SELECT DISTINCT ?x WHERE { { <${iri}> prov:wasGeneratedBy ?x } UNION { <${iri}> prov:wasGeneratedBy ?r . ?r prov:used ?x } UNION { <${iri}> prov:used ?x } }`;
  try { const j = await sesQuery(P + q); return j.rows.map(r => String(r.x).slice(1, -1)); } catch { return []; }
}
async function sesQuery(q) { const j = await app.session.query(q); return { vars: j.vars || [], rows: j.rows || [] }; }
const sesLabel = iri => (iri === SES_SITE ? t('Site of the house') : (app.session && app.session.labelOf(iri)) || labelOf(iri));
// the day of one room: the line of its 24 hourly temperatures, the comfortable band of its set point, the day's min and max
function daySpark(s, theme) {
  const cv = document.createElement('canvas'); cv.width = 460; cv.height = 110; const c = cv.getContext('2d'), W2 = cv.width, H2 = cv.height, pad = 6, ink = theme === 'light' ? '#c2410c' : '#ffb26b';
  // the scale is the day's own range (at least 1 K), so a heated room that stays within a few tenths of its set point still shows its course; the set-point band is clipped to the plot
  const tmin = Math.min(...s.temp), tmax = Math.max(...s.temp), mid = (tmin + tmax) / 2, half = Math.max(0.5, (tmax - tmin) / 2 * 1.15), lo = mid - half, hi = mid + half, span = hi - lo;
  const top = 6, bot = H2 - 14, X = i => pad + 30 + i * (W2 - 2 * pad - 30) / 23, Y = v => bot - (v - lo) / span * (bot - top), cy = v => Math.min(bot, Math.max(top, v));
  c.fillStyle = theme === 'light' ? 'rgba(30,140,60,.14)' : 'rgba(80,200,120,.16)'; { const y1 = cy(Y(s.setpoint + 1.5)), y2 = cy(Y(s.setpoint - 1.5)); if (y2 > y1) c.fillRect(pad + 30, y1, W2 - 2 * pad - 30, y2 - y1); }
  c.strokeStyle = ink; c.lineWidth = 1.8; c.beginPath(); s.temp.forEach((v, i) => (i ? c.lineTo(X(i), Y(v)) : c.moveTo(X(i), Y(v)))); c.stroke();
  c.fillStyle = theme === 'light' ? '#444' : '#aab'; c.font = '10px sans-serif'; for (const h of [0, 6, 12, 18, 23]) c.fillText(String(h).padStart(2, '0') + ':00', X(h) - (h === 23 ? 26 : 0), H2 - 2);
  c.fillText(fx(tmax) + ' °', pad, Y(tmax) + 4); if (tmax - tmin > 0.05) c.fillText(fx(tmin) + ' °', pad, Y(tmin) + 4);
  cv.setAttribute('role', 'img'); cv.setAttribute('aria-label', t('Air temperature of the day by hour, from {a} to {b} °C', { a: fx(Math.min(...s.temp)), b: fx(Math.max(...s.temp)) })); return cv;
}
async function sesCard(iri, info) {
  const box = document.createElement('div'), s = app.session && app.session.series(iri);
  if (s) {
    const n = document.createElement('div'); n.className = 'note'; n.textContent = t('{room}: day of the thermal model, {a} to {b} °C, set point {sp} °C (green band: set point ±1.5 K)', { room: labelOf(iri) || s.label, a: fx(Math.min(...s.temp)), b: fx(Math.max(...s.temp)), sp: fx(s.setpoint) });
    box.append(n, daySpark(s, info.theme));
  }
  if (iri === SES_SITE && app.session.aboutBlock) box.append(app.session.aboutBlock());
  else if (iri.includes('/input-') && app.session.inputsBlock) box.append(app.session.inputsBlock());
  if (iri === SES_SITE || thingOfIri(iri)) { const b = document.createElement('button'); b.type = 'button'; b.textContent = t('Open in the house graph'); b.addEventListener('click', () => { focusIri(iri); }); box.append(b); }
  return box.childNodes.length ? box : null;
}
let gvS = null, mountSP = null, sDiv = null, sesOff = null;
async function mountSession() {
  if (gvS) return gvS; if (mountSP) return mountSP;
  mountSP = (async () => {
    notify(t('Building the session graph…')); await app.session.graph();
    const [{ mountGraphView }] = await Promise.all([import('./graphview.js')]);
    const div = document.createElement('div'); div.className = 'gvh gvs'; div.style.display = 'none'; host.append(div); sDiv = div;
    gvS = mountGraphView(div, {
      query: sesQuery, theme: ui.theme === 'light' ? 'light' : 'dark', display: savedOpts(), labelOf: sesLabel, colorOf: iri => (iri === SES_SITE ? '#ffb02e' : colorOf(iri)), groupings: SES_GROUPINGS(), grouping: 'skind', edgesOn: SES_EDGES,
      art: ART, cardExtra: sesCard, menuItems: (tg, items) => menuFor('session', tg, items), notify, sources: sourcesList(), source: 'session', onSource: setSource,
      onSelect: iri => { if (iri && gvS && /\/ses\//.test(iri)) sesDepends(iri).then(l => { if (gvS) gvS.highlight(l); }); if (clearing || syncing || !iri) return; const x = thingOfIri(iri); if (x) { syncing = true; try { app.select(x.id); } catch { /* not in 3D */ } finally { syncing = false; } } },
    });
    gvS.on('options', o => onOpts(gvS, o));
    sesOff = app.session.onChange(e => { if (e && e.built && src === 'session' && gvS) gvS.refresh(); });
    await gvS.ready; return gvS;
  })();
  mountSP.catch(e => { mountSP = null; if (gvS) { try { gvS.destroy(); } catch { /* gone */ } gvS = null; } if (sDiv) { sDiv.remove(); sDiv = null; } notify(t('The session graph could not be opened: {m}', { m: String(e && e.message || e).slice(0, 120) })); });
  return mountSP;
}
const curV = () => (src === 'weather' && gvW ? gvW : src === 'session' && gvS ? gvS : gv);

let gv = null, mountP = null, host = null, pendingIri = null, syncing = false, hlOn = false, tintT = 0;
const visible = () => ui.botOpen && ui.botTab === 'graph';
const iriForSel = e => (!e || !e.id ? null : e.kind === 'pickable' ? (app.systems && app.systems.base || HOUSE + 'sys/') + e.id : HOUSE + e.id);
function thingOfIri(iri) {
  if (!iri) return null; const base = app.systems && app.systems.base;
  if (base && iri.startsWith(base)) return { id: iri.slice(base.length), pick: true };
  if (iri.startsWith(HOUSE)) { const g = iri.slice(HOUSE.length); if (app.nodeByGuid.has(g)) return { id: g }; }
  return null;
}
const labelOf = iri => { const x = thingOfIri(iri); if (!x) return undefined; if (x.pick) { const th = app.svc && app.svc.thingFor(x.id); return th ? nameOf(th.d) : undefined; } const n = app.nodeByGuid.get(x.id); return n ? houseName(n) : undefined; };
// how the node card shows the literals of the data that are ids (a node type, a role, a state, an IFC class): the data's display names
const literalOf = (p, text, subject) => {
  if (lang === 'en') return undefined;
  const k = String(p).split(/[#/]/).pop();
  if (k === 'nodeType' || k === 'forNodeType' || k === 'appliesToNodeType') return dn('nodeTypes', text, text);
  if (k === 'role') return dn('roles', text, text);
  if (k === 'ifcClass') return ifcName(text);
  if (k === 'state' || k === 'value' || k === 'defaultValue') return stateName(text);
  if (k === 'boundary') return dn('boundaryKinds', text, text);
  if (k === 'appliesToKind') return dn('surfaceKinds', text, text);
  if (k === 'ifcName') { const x = thingOfIri(subject), n = x && !x.pick && app.nodeByGuid.get(x.id); return n ? houseName(n) : undefined; }
  if (k === 'material' || k === 'lintelType' || k === 'laying' || k === 'direction') return textName(text);
  return undefined;
};
const colorOf = iri => { const t = thingOfIri(iri); if (t && t.pick && app.svc) { const th = app.svc.thingFor(t.id); if (th) return app.svc.sys.get(th.system).color; } return undefined; };
function structState(id) {   // removed, or lost its support (structure.js)
  if (!app.structure || typeof app.structure.stateOf !== 'function') return null;
  try { if (app.structure.stateOf(id) === 'removed') return { label: stateName('removed'), color: '#ff9f43' }; const u = app.structure.state().unsupported.find(x => x.id === id || x.guid === id); if (u) return { label: t('unsupported: {reason}', { reason: u.reason || '' }), color: '#ff5a5a' }; } catch { /* not a structural thing */ }
  return null;
}
function stateOf(iri) {
  const x = thingOfIri(iri); if (!x) return undefined;
  if (x.pick) {
    const sr = structState(x.id); if (sr) return sr;
    const th = app.svc && app.svc.thingFor(x.id); if (!th) return undefined;
    if (!th.live) { const why = th.why && (lang !== 'en' && app.svc.names && typeof app.svc.names.why === 'function' ? (app.svc.names.why(th.id) || th.why.text) : th.why.text); return { label: th.why ? t('no supply: {why}', { why }) : t('no supply'), color: '#ff5a5a' }; }
    if (th.hasState && /^(off|closed)$/.test(app.svc.stateOf(th))) return { label: stateName(app.svc.stateOf(th)), color: '#9aa4b2' };
    return undefined;
  }
  const n = app.nodeByGuid.get(x.id); if (!n) return undefined;
  const sr2 = structState(x.id); if (sr2) return sr2;
  if (n.k === 'Space') {   // the temperature level of the room: from the last thermal run when there is one, else the initial value
    const d = defsAll().find(x => x.id === 'room-air-temperature'); if (!d) return undefined;
    let v = null; const th = app.thermal;
    if (th && th.last && th.last() && th.zones) { try { const T = th.tempsAt(app.sun.get().time), z = th.zones.find(x => x.guid === n.n); if (z) v = T[z.i]; } catch { /* no run */ } }
    if (v == null) v = valueOf(n.n, d);
    const lv = levelOf(d, v, n.n); return lv ? { label: `${lang === 'en' ? lv.label : L(lv, lv.label)} (${fx(v)} °C)`, color: lv.color } : undefined;
  }
  const s = app.getState(n.n); if (s === 'open' || s === 'tilted') return { label: stateName(s), color: '#5aa9ff' };
  return undefined;
}
export function refreshFlows() { if (gv) { try { gv.updateFlows(); } catch { /* destroyed */ } } }
export function refreshTints() { if (!gv) return; clearTimeout(tintT); tintT = setTimeout(() => { try { gv.updateStates(); } catch { /* destroyed */ } }, 120); }

function irisOfResult(r) {
  const out = []; for (const i of r.idxs || []) { const n = app.graph.nodes[i]; if (n) out.push(HOUSE + n.n); }
  const base = app.systems && app.systems.base; for (const p of r.picks || []) out.push((base || HOUSE + 'sys/') + p);
  return out;
}
function highlightFrom(ids) { if (!gv) return; const base = app.systems && app.systems.base || HOUSE + 'sys/'; gv.highlight(ids.map(x => (x.startsWith('http') ? x : base + x))); hlOn = ids.length > 0; }

async function mount() {
  if (gv) { curV().resize(); applyPending(); return gv; }
  if (mountP) return mountP;
  const root = $('tp-graph');
  root.innerHTML = `<div id="graphHost"><div class="gmsg" id="gmsg">${esc(t('Loading the graph…'))}</div></div>`;
  host = $('graphHost'); const t0 = performance.now();
  mountP = (async () => {
    const [{ mountGraphView }] = await Promise.all([import('./graphview.js')]);
    const query = async q => { const j = await runSparql(q, null, { quiet: true }); return { vars: j.vars || [], rows: j.rows || [] }; };
    await query('ASK { ?s ?p ?o }');   // the engine and the graph are loaded before the view asks
    const div = document.createElement('div'); div.className = 'gvh'; host.append(div); houseDiv = div;
    gv = mountGraphView(div, {
      query, theme: ui.theme === 'light' ? 'light' : 'dark', display: savedOpts(), labelOf, literalOf, colorOf, stateOf, flowOf, groupings: [SYSTEM_GROUPING, ROOM_GROUPING], grouping: ui.graphGroup || 'room',
      art: ART, cardExtra: (iri, info) => (iri === WX_SITE || iri === HOUSE + 'sys/site' ? houseSiteCard() : null), menuItems: (tg, items) => menuFor('house', tg, items), notify, whyOf, sources: sourcesList(), source: 'house', onSource: setSource,
      onSelect: iri => { if (clearing || (syncing && iri)) return; const x = thingOfIri(iri); if (!iri) { clearing = true; try { if (app.selectedInfo && app.selectedInfo() && app.clearSelection) app.clearSelection(); } catch { /* nothing selected */ } finally { clearing = false; } return; } if (x) { syncing = true; try { app.select(x.id); } catch { /* not in 3D */ } finally { syncing = false; } } else if (/\/sys\/surf-/.test(iri)) { import('./inspector.js').then(m => { try { m.inspectSurface(iri.split('/').pop()); } catch { /* unknown surface */ } }); } },
    });
    app.graphView = gv;
    gv.on('grouping', e => { ui.graphGroup = e.id; saveUi(); });
    gv.on('options', o => onOpts(gv, o));
    await gv.ready; const g = $('gmsg'); if (g) g.remove();
    const st = gv.getState();
    if (app.log) app.log('info', 'data', `${t('Graph view ready: {n} nodes in {g} groups', { n: st.universe, g: st.counts.clusters })} · ${Math.round(performance.now() - t0)} ms`);
    applyPending(); if (ui.graphSource === 'weather' && app.WEATHER_RETE) setSource('weather').catch(() => {});
    return gv;
  })();
  mountP.catch(e => { host.innerHTML = `<div class="gmsg">${esc(t('The graph view could not start: {m}', { m: e.message || e }))}</div>`; mountP = null; if (app.log) app.log('error', 'data', t('Graph view failed: {m}', { m: e.message || e })); });
  return mountP;
}
function applyPending() {
  const sel = app.selectedInfo && app.selectedInfo(); const iri = pendingIri || iriForSel(sel); pendingIri = null;
  if (iri && gv) { syncing = true; gv.focus(iri).finally(() => { syncing = false; }); }
}
export async function focusIri(iri, grouping) {
  pendingIri = iri; app.shell.openTab('graph'); const g = await mount(); if (src !== 'house') await setSource('house');
  if (grouping) { try { await g.setGrouping(grouping); } catch { /* unknown grouping */ } }
  syncing = true; try { return await g.focus(iri); } finally { syncing = false; pendingIri = null; }
}
export async function setOptions(o) {
  if (gv) return curV().setOptions(o);
  const next = { ...savedOpts() }; for (const k of Object.keys(DISPLAY)) if (o && o[k] !== undefined) next[k] = o[k];
  ui.graphOpts = next; saveUi(); app.emit('graphoptions', next); return next;
}
// show only the thing and what is within 1 or 2 hops of it (hops 0: back to the whole graph)
export async function focusOn(id, hops = 1) {
  const iri = id && String(id).startsWith('http') ? id : iriForSel({ id, kind: (app.svc && app.svc.has(id)) ? 'pickable' : 'element' });
  app.shell.openTab('graph'); const g = await mount(); if (src !== 'house') await setSource('house');
  syncing = true;
  try {
    await g.setOptions({ focus: hops === 2 ? 2 : hops === 0 ? 0 : 1 }); if (iri) await g.focus(iri);
    const cur = app.selectedInfo && app.selectedInfo(); if (iri && id && (!cur || cur.id !== id)) { try { app.select(id); } catch { /* not in 3D */ } }   // the page selection follows
  } finally { syncing = false; }
  return g.getOptions().focus;
}
export function getOptions() { return gv ? curV().getOptions() : savedOpts(); }
export function initGraphTab() {
  app.shell.onTab('graph', () => { mount().then(() => { const g = curV(); if (g) g.resize(); }); });
  app.on('select', e => { if (!e || !e.id) { if (gv && !clearing && gv.getState().selected) { clearing = true; try { gv.select(null); } finally { clearing = false; } } pendingIri = null; return; } const iri = iriForSel(e); if (!gv || !visible()) { pendingIri = iri; return; } if (syncing) return; syncing = true; gv.focus(iri).finally(() => { syncing = false; }); });
  app.on('result', e => { if (!gv) return; const r = app.uiView && app.uiView.result; if (r) highlightFrom(irisOfResult(r)); });
  app.on('resultclear', () => { if (gv && hlOn) { gv.highlight([]); hlOn = false; } });
  app.on('scenario', r => { if (!gv) return; if (r) highlightFrom([...r.off, ...r.affected, ...(r.affectedRuns || [])]); else if (hlOn) { gv.highlight([]); hlOn = false; } });
  app.on('trace', t => { if (!gv) return; if (t) highlightFrom([...t.path, ...t.runs]); else if (hlOn) { gv.highlight([]); hlOn = false; } });
  for (const ev of ['svclive', 'state', 'thermal', 'thermalview', 'structure', 'statevar', 'reset', 'xray']) app.on(ev, refreshTints);
  for (const ev of ['svclive', 'flow', 'scenario', 'reset']) app.on(ev, refreshFlows);   // the supply flow follows at once
  let tt = 0; app.on('time', () => { if (gv && app.thermal && app.thermal.last && app.thermal.last()) { clearTimeout(tt); tt = setTimeout(refreshTints, 250); } });
  app.on('shellresize', () => { if (gv) gv.resize(); if (gvW) gvW.resize(); if (gvS) gvS.resize(); });
  app.on('theme', async () => { if (!gv) return; const iri = gv.getState().selected, wasW = src === 'weather'; gv.destroy(); gv = null; mountP = null; app.graphView = null; if (houseDiv) { houseDiv.remove(); houseDiv = null; } if (gvW) { try { gvW.destroy(); } catch { /* gone */ } gvW = null; mountWP = null; } if (wDiv) { wDiv.remove(); wDiv = null; } if (gvS) { try { gvS.destroy(); } catch { /* gone */ } gvS = null; mountSP = null; if (sesOff) { sesOff(); sesOff = null; } } if (sDiv) { sDiv.remove(); sDiv = null; } src = 'house'; if (visible()) { await mount(); if (iri) gv.focus(iri); if (wasW) await setSource('weather'); } });
  app.graphTab = { setOptions, getOptions, focusOn, focus: focusIri, ready: mount, get mounted() { return !!gv; }, get controller() { return gv; }, state: () => { const g = curV(); return g ? { ...g.getState(), source: src } : null; }, setSource, get source() { return src; }, get weather() { return gvW; }, get session() { return gvS; }, refresh: refreshTints };
}
