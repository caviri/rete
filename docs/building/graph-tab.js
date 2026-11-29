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
//   setOptions({shape, edges, layout, direction, edgeLabels, labelsLow, colorBy, sizeByDegree}) / getOptions(): how the graph looks
//   (see graphview.js). The choice is saved in the page's saved state (ui.graphOpts) and applies when the view mounts; the event
//   'graphoptions' (the options) fires on every change, from the toolbar's Display pop-over too.
import { app } from './app.js';
import { $, esc, ui, saveUi } from './shared.js';
import { runSparql, nameOf, houseName, stateName, ifcName, dn, textName, fx } from './queries.js';
import { t, L, lang } from './i18n.js';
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
const DISPLAY = { shape: 'box', edges: 'orthogonal', layout: 'grid', direction: 'auto', edgeLabels: false, labelsLow: false, colorBy: 'group', sizeByDegree: true, focus: 0, flowAnim: true, minLegend: false, minCard: false, toolbarMin: false };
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
  if (gv) { gv.resize(); applyPending(); return gv; }
  if (mountP) return mountP;
  const root = $('tp-graph');
  root.innerHTML = `<div id="graphHost"><div class="gmsg" id="gmsg">${esc(t('Loading the graph…'))}</div></div>`;
  host = $('graphHost'); const t0 = performance.now();
  mountP = (async () => {
    const [{ mountGraphView }] = await Promise.all([import('./graphview.js')]);
    const query = async q => { const j = await runSparql(q, null, { quiet: true }); return { vars: j.vars || [], rows: j.rows || [] }; };
    await query('ASK { ?s ?p ?o }');   // the engine and the graph are loaded before the view asks
    const div = document.createElement('div'); div.className = 'gvh'; host.append(div);
    gv = mountGraphView(div, {
      query, theme: ui.theme === 'light' ? 'light' : 'dark', display: savedOpts(), labelOf, literalOf, colorOf, stateOf, flowOf, groupings: [SYSTEM_GROUPING, ROOM_GROUPING], grouping: ui.graphGroup || 'room',
      onSelect: iri => { if (clearing || (syncing && iri)) return; const x = thingOfIri(iri); if (!iri) { clearing = true; try { if (app.selectedInfo && app.selectedInfo() && app.clearSelection) app.clearSelection(); } catch { /* nothing selected */ } finally { clearing = false; } return; } if (x) { syncing = true; try { app.select(x.id); } catch { /* not in 3D */ } finally { syncing = false; } } else if (/\/sys\/surf-/.test(iri)) { import('./inspector.js').then(m => { try { m.inspectSurface(iri.split('/').pop()); } catch { /* unknown surface */ } }); } },
    });
    app.graphView = gv;
    gv.on('grouping', e => { ui.graphGroup = e.id; saveUi(); });
    gv.on('options', o => { ui.graphOpts = o; saveUi(); app.emit('graphoptions', o); });
    await gv.ready; const g = $('gmsg'); if (g) g.remove();
    const st = gv.getState();
    if (app.log) app.log('info', 'data', `${t('Graph view ready: {n} nodes in {g} groups', { n: st.universe, g: st.counts.clusters })} · ${Math.round(performance.now() - t0)} ms`);
    applyPending(); return gv;
  })();
  mountP.catch(e => { host.innerHTML = `<div class="gmsg">${esc(t('The graph view could not start: {m}', { m: e.message || e }))}</div>`; mountP = null; if (app.log) app.log('error', 'data', t('Graph view failed: {m}', { m: e.message || e })); });
  return mountP;
}
function applyPending() {
  const sel = app.selectedInfo && app.selectedInfo(); const iri = pendingIri || iriForSel(sel); pendingIri = null;
  if (iri && gv) { syncing = true; gv.focus(iri).finally(() => { syncing = false; }); }
}
export async function focusIri(iri, grouping) {
  pendingIri = iri; app.shell.openTab('graph'); const g = await mount();
  if (grouping) { try { await g.setGrouping(grouping); } catch { /* unknown grouping */ } }
  syncing = true; try { return await g.focus(iri); } finally { syncing = false; pendingIri = null; }
}
export async function setOptions(o) {
  if (gv) return gv.setOptions(o);
  const next = { ...savedOpts() }; for (const k of Object.keys(DISPLAY)) if (o && o[k] !== undefined) next[k] = o[k];
  ui.graphOpts = next; saveUi(); app.emit('graphoptions', next); return next;
}
// show only the thing and what is within 1 or 2 hops of it (hops 0: back to the whole graph)
export async function focusOn(id, hops = 1) {
  const iri = id && String(id).startsWith('http') ? id : iriForSel({ id, kind: (app.svc && app.svc.has(id)) ? 'pickable' : 'element' });
  app.shell.openTab('graph'); const g = await mount();
  syncing = true;
  try {
    await g.setOptions({ focus: hops === 2 ? 2 : hops === 0 ? 0 : 1 }); if (iri) await g.focus(iri);
    const cur = app.selectedInfo && app.selectedInfo(); if (iri && id && (!cur || cur.id !== id)) { try { app.select(id); } catch { /* not in 3D */ } }   // the page selection follows
  } finally { syncing = false; }
  return g.getOptions().focus;
}
export function getOptions() { return gv ? gv.getOptions() : savedOpts(); }
export function initGraphTab() {
  app.shell.onTab('graph', () => { mount().then(() => gv && gv.resize()); });
  app.on('select', e => { if (!e || !e.id) { if (gv && !clearing && gv.getState().selected) { clearing = true; try { gv.select(null); } finally { clearing = false; } } pendingIri = null; return; } const iri = iriForSel(e); if (!gv || !visible()) { pendingIri = iri; return; } if (syncing) return; syncing = true; gv.focus(iri).finally(() => { syncing = false; }); });
  app.on('result', e => { if (!gv) return; const r = app.uiView && app.uiView.result; if (r) highlightFrom(irisOfResult(r)); });
  app.on('resultclear', () => { if (gv && hlOn) { gv.highlight([]); hlOn = false; } });
  app.on('scenario', r => { if (!gv) return; if (r) highlightFrom([...r.off, ...r.affected, ...(r.affectedRuns || [])]); else if (hlOn) { gv.highlight([]); hlOn = false; } });
  app.on('trace', t => { if (!gv) return; if (t) highlightFrom([...t.path, ...t.runs]); else if (hlOn) { gv.highlight([]); hlOn = false; } });
  for (const ev of ['svclive', 'state', 'thermal', 'thermalview', 'structure', 'statevar', 'reset', 'xray']) app.on(ev, refreshTints);
  for (const ev of ['svclive', 'flow', 'scenario', 'reset']) app.on(ev, refreshFlows);   // the supply flow follows at once
  let tt = 0; app.on('time', () => { if (gv && app.thermal && app.thermal.last && app.thermal.last()) { clearTimeout(tt); tt = setTimeout(refreshTints, 250); } });
  app.on('shellresize', () => { if (gv) gv.resize(); });
  app.on('theme', async () => { if (!gv) return; const iri = gv.getState().selected; gv.destroy(); gv = null; mountP = null; app.graphView = null; if (visible()) { await mount(); if (iri) gv.focus(iri); } });
  app.graphTab = { setOptions, getOptions, focusOn, focus: focusIri, ready: mount, get mounted() { return !!gv; }, get controller() { return gv; }, state: () => (gv ? gv.getState() : null), refresh: refreshTints };
}
