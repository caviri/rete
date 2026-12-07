// Clustered, drill-down graph view of a knowledge graph. Plain ES module, no libraries, no build step.
// Layout: ./graphview-layout.js. Everything is read through options.query, so it works on any graph.
//
// import { mountGraphView } from './graphview.js';
// const gv = mountGraphView(container, options);        // container: an element with a height (100% or fixed)
//
// options
//   query     async (sparql) => ({vars, rows})  REQUIRED. rows are objects keyed by var, values are N-Triples
//                                               terms ('<iri>', '"lit"@en', '"1"^^<xsd:integer>', '_:b0').
//   onSelect  (iri|null) => void                a node was selected in the view (click, keyboard, search, card)
//   onHover   (iri|null) => void                the pointer is over a node
//   labelOf   (iri) => string|undefined         label override (else rdfs:label, skos:prefLabel, schema:name ... , else the IRI tail)
//   literalOf (predicateIri, text, subjectIri) => string|undefined   how the side card shows a literal (a display name for an id); undefined: as stored
//   colorOf   (iri) => string|undefined         CSS colour override for a node, a class or a group IRI
//   stateOf   (iri) => {label, color}|undefined tints a node (live/dead, warm/cold); call updateStates() after the state changed
//   groupings [{id, label, requires?: [predicateIri], levels: [Level]}]   host groupings, added to the built-in ones
//             (same id replaces). A Level is one of
//               {sparql: 'SELECT ?n ?g ?gl WHERE {...}'}  ?n a node, ?g its group (IRI or literal), ?gl optional label
//               {predicate: iri, inverse?: bool}          the group is the object of n-predicate-g (inverse: g-predicate-n)
//               {type: 'class'}                           most specific class (the one with the fewest instances)
//               {type: 'classRoot'}                       top of the rdfs:subClassOf chain of that class
//               {type: 'namespace'}                       IRI up to the last # or /
//             each level may carry a `label`. Level i+1 splits the clusters of level i. A level that does not split
//             a cluster is skipped. `requires` hides the grouping when a predicate is absent from the graph.
//   theme     'dark' (default) | 'light'
//   small     number of members under which an expanded cluster shows its nodes (default 60)
//   art       {paths: {key: '<path d=.../><rect .../>' (24 x 24 stroke icons)}, iconOf(iri, {kind, type, grouping}) -> key, clusterIconOf({grouping, level, levelType, key, label, type}, firstMemberIri) -> key,
//              thumbOf(iri|null, info) -> {image?, plan?, color?}, nameOf(key) -> string (the legend)}  icons are drawn as Path2D, cached per key; art is asked once per item and scene
//   edgesOn   RegExp on the predicate local names drawn by default (else the built-in house/services list)
//   cardExtra (iri, {label, type, theme}) -> Element|null|Promise   a block in the details card of a node (after the buttons)
//   sources, source, onSource   [{id, label}], the current id, (id) => void: a "Graph source" switch in the toolbar; the host swaps the views
//
// controller (every method that changes the view returns a promise that resolves when the scene is rebuilt)
//   ready                      promise, resolves when the first scene is on screen (rejects if the graph cannot be read)
//   refresh()                  re-read the graph, keep grouping/filters/expanded clusters where they still exist
//   focus(iri)                 reveal the node (expands the clusters that contain it), select it, centre on it; resolves true
//                              when the node is in the view, false for an IRI that is not a typed resource (or is filtered out)
//   select(iri|null)           alias of focus; null clears the selection
//   highlight(iris[])          ring these nodes (a cluster shows how many of its members are highlighted); [] clears
//   (mount option `grouping`: the grouping to start with; event 'grouping' {id})
//   setGrouping(id)            'class' | 'namespace' | 'system' | 'storey' | 'room' | 'circuit' | a host id
//   setFilter({predicates?, classes?, text?})
//        predicates: array of predicate IRIs to draw (null = the defaults); classes: array of class IRIs, only nodes of
//        these classes are in the view; text: only nodes whose label or IRI contains it. Omitted keys keep their value;
//        classes/text rebuild the clusters (all collapsed).
//   setFlow(predicateIri|null) order the layout left to right along this predicate (sources left, sinks right)
//   expand(clusterId) / collapse(clusterId)   by the ids in getState().clusters (shift-click on a cluster = expandAll)
//   expandAll(clusterId, maxNodes=600)   expand it and everything below it down to nodes, while at most maxNodes nodes show
//   setOptions(o) / getOptions()   how the graph looks (the "Display" pop-over has the same controls); o keys, all optional:
//                               shape       'box' (default: rounded rectangle with the name inside, a stripe in the colour, a count badge
//                                           on clusters) | 'circle' | 'square' (small squares, the label beside)
//                               edges       'orthogonal' (default: right angles in the gutters between boxes, rounded corners, ports spread
//                                           along the sides, parallel runs on tracks, a count on bundles) | 'straight' (pairs of opposite
//                                           links bow apart) | 'curved'
//                               layout      'grid' (default: tidy rows and columns per cluster) | 'force' (clustered) | 'layered' (block
//                                           diagram: one layer per step along the links, edges routed in the gaps)
//                               focus       0 (default) | 1 | 2: around the selection only: the selected node and the things within 1 or 2
//                                           hops over the enabled edge types (first 12 / 6 per edge type, then a "+k more" stub that
//                                           expands on click); with nothing selected a hint and the normal graph
//                               minLegend, minCard, toolbarMin   minimised legend / details card / toolbar (saved with the others)
//                               direction   'auto' (default: left to right in a wide view, top down in a tall one) | 'right' | 'down'
//                               edgeLabels  false (default) | true: the predicate on each edge
//                               labelsLow   false (default) | true: node labels at low zoom too, as many as fit (false: only when
//                                           zoomed in or for the selection, the hover, the highlight and the neighbours)
//                               colorBy     'group' (default) | 'class' | 'system' | 'state'
//                               sizeByDegree true (default) | false
//                               edgeStrength 'subtle' (default) | 'normal' | 'strong': how loud the edges are. Drawn under the nodes in a muted colour
//                                           (subtle: about 42 % opacity), hairlines when zoomed out (about 0.7 px below 30 % zoom, today's width at 100 %,
//                                           bundles on a log scale), the selection's edges and the hovered edge at full colour and drawn last
//                               nodeArt     'icon' (default) | 'thumbnail' | 'none': a kind icon on every node (needs options.art), or a small tile: an image
//                                           (art.thumbOf may return {image: ImageBitmap|canvas}), a plan outline ({plan: [[x,y]..]}) or a colour ({color})
//                               Returns a promise; emits 'options' with the new options. Options can also be given at mount as
//                               `display`. The layered and grid layouts are computed once per scene (items, links, shape,
//                               direction) and the routed edges are cached with them.
//   (option flowAnim, default true, with options.flowOf: supply flow on the edges. Not the same as setFlow, the flow LAYOUT.
//    flowOf(subjectIri, predicateLocalName, objectIri) -> null | {state: 'flow'|'idle'|'cut', boundary?: bool, color?: css}
//    is asked for every edge whose predicate is feeds (subject feeds object), from (a run is fed from the object) or to (a run
//    feeds the object); 'flow' draws dots that travel from supplier to consumer along the edge (constant speed in screen pixels,
//    about 60 px/s, at most 30 frames/s, one requestAnimationFrame loop only while an edge flows, the view is visible, the page is
//    not hidden and prefers-reduced-motion is not set: then static dots), 'idle' is supplied but not drawing: drawn as usual,
//    'cut' is dimmed and dashed, with a red x on the edge where the supply stops (boundary). Between clusters an edge flows if
//    any member edge that crosses flows; the dot density follows how many. updateFlows() asks again after something changed.)
//   updateFlows()              ask options.flowOf again for every edge (supply changed) and repaint
//   up()                       one step up: leave ego view, else collapse the cluster expanded last (Backspace)
//   fit()                      fit the whole scene in the view
//   whenIdle()                 promise: queued changes applied and the layout settled (for tests and agents)
//   collapseAll()              back to the top level (also clears ego view and pulled-out nodes)
//   expandNeighbours(iri?)     pull the neighbours of the selected node (or iri) out of their clusters around it
//   ego(iri, hops=1) / exitEgo()   ego view: the node and its 1 or 2 hop neighbourhood (at most 300 nodes), with a way back
//   search(text)               [{iri, label, type}] from the cached label index (the UI box uses the same)
//   clusterMembers(clusterId)  IRIs of all members of a cluster
//   setList(bool)              the plain table of the current level instead of the canvas
//   updateStates()             repaint after options.stateOf changed
//   resize()                   after the container changed size
//   getState()                 {grouping, groupings, universe, expanded, path, clusters[{id,label,count,internal,highlight,...}],
//                               nodes[{iri,label,cluster,...}], edges[{from,to,predicate,count,kind,sel}], counts, selected,
//                               predicates, enabledPredicates, ego, flow, list, layout{alpha,active}, rendering, frames, ...}
//   on(event, fn) -> off       events 'select' (iri|null), 'expand' ({id,label,count}), 'collapse' ({id,label}), 'options' (the options)
//   destroy()
//
// Data model. Nodes are the typed resources (subjects with an rdf:type). Edges are triples between two nodes whose
// predicate is not rdf:type; literals are attributes (shown in the side card), not edges. Clusters partition the nodes:
// the member counts of the top-level clusters add up to the number of nodes. Edges between clusters are aggregated:
// one per direction and predicate family (colour), width by the number of links, a tooltip lists the predicates.
// Limits: the whole type, label and edge tables are fetched once (three queries) and cached; very large graphs
// (a few hundred thousand nodes) would need a server-side aggregate instead.
//
// Flow layout draws only the flow predicate (plus the links of the selected node); things not on any flow path sit dimmed in
// a free group at the right. In flow mode the cluster outlines are not drawn (the layout is flat); the colours still show them.
// At most 32 clusters are shown side by side; the smallest are merged into 'Other (n)', which expands into them.
//
// Keyboard (canvas focused): arrows move to a neighbour, Enter expands (cluster) or pulls neighbours (node),
// Backspace goes up (leaves ego view or collapses the last expanded cluster), / focuses the search, Esc clears.

import { Layout, flowRanks, hash32, rng, arrange } from './graphview-layout.js';
import { t, lang } from './i18n.js';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const SYS = 'https://w3id.org/rete/cad/sys#', BOT = 'https://w3id.org/bot#', CAD = 'https://w3id.org/rete/cad#';
const PFX = {
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#': 'rdf', 'http://www.w3.org/2000/01/rdf-schema#': 'rdfs', 'http://www.w3.org/2002/07/owl#': 'owl',
  'http://www.w3.org/2001/XMLSchema#': 'xsd', [BOT]: 'bot', [CAD]: 'cad', [SYS]: 'sys', 'https://brickschema.org/schema/Brick#': 'brick',
  'https://w3id.org/rete/geo3#': 'geo3', 'https://w3id.org/rete/cad/fzk-haus/sys/': 's', 'https://w3id.org/rete/cad/fzk-haus/': 'fzk',
  'http://www.w3.org/ns/sosa/': 'sosa', 'http://www.w3.org/2004/02/skos/core#': 'skos', 'http://qudt.org/schema/qudt/': 'qudt',
  'http://schema.org/': 'schema', 'https://schema.org/': 'schema', 'http://purl.org/dc/terms/': 'dct', 'http://xmlns.com/foaf/0.1/': 'foaf',
};
const GENERIC_CLASS = new Set(['http://www.w3.org/2002/07/owl#NamedIndividual', 'http://www.w3.org/2000/01/rdf-schema#Resource', 'http://www.w3.org/2002/07/owl#Thing']);
const MAX_TOP = 32; // most clusters shown side by side; the smallest are merged into "Other (n)"
const NONE = { k: '∅', l: t('(none)') };
export const DISPLAY_DEFAULTS = { shape: 'box', edges: 'orthogonal', layout: 'grid', direction: 'auto', edgeLabels: false, labelsLow: false, colorBy: 'group', sizeByDegree: true, focus: 0, flowAnim: true, minLegend: false, minCard: false, toolbarMin: false, edgeStrength: 'subtle', nodeArt: 'icon' };
const CHOICES = { shape: ['circle', 'box', 'square'], edges: ['straight', 'curved', 'orthogonal'], layout: ['force', 'layered', 'grid'], direction: ['auto', 'right', 'down'], colorBy: ['group', 'class', 'system', 'state'], edgeStrength: ['subtle', 'normal', 'strong'], nodeArt: ['none', 'icon', 'thumbnail'] };
// edge look: a = opacity of a quiet edge, mix = how far its colour is pulled toward the theme's neutral tone, wm = width factor
const EDGE_STRENGTH = { subtle: { a: 0.42, mix: 0.52, wm: 0.9 }, normal: { a: 0.62, mix: 0.3, wm: 1 }, strong: { a: 0.9, mix: 0.08, wm: 1.25 } };
const ART_P2D = new Map(), DASH_G = [5, 4], DASH_C = [4, 3], DASH_H = [4, 3], NODASH = [];
const ALIAS = { layout: { clustered: 'force' }, edges: { ortho: 'orthogonal', right: 'orthogonal' } };
const FONT = 'ui-sans-serif,system-ui,sans-serif';
const TAU = Math.PI * 2;
export function normDisplay(o, base = DISPLAY_DEFAULTS) {
  const out = { ...base };
  for (const k of Object.keys(DISPLAY_DEFAULTS)) {
    if (!o || o[k] === undefined) continue; let v = o[k];
    if (k === 'focus') { v = Number(v); if (v === 0 || v === 1 || v === 2) out.focus = v; continue; }
    if (CHOICES[k]) { v = (ALIAS[k] && ALIAS[k][v]) || v; if (CHOICES[k].includes(v)) out[k] = v; } else out[k] = !!v;
  }
  return out;
}

// ---------- small helpers ----------
const termIri = (t) => (t == null ? null : t[0] === '<' ? t.slice(1, -1) : t.startsWith('_:') ? t : null);
const UESC = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };   // N-Triples escapes the engine keeps verbatim in a literal: \u00F3, \U0001F600, \n ...
const unesc = (s) => (s.indexOf('\\') < 0 ? s : s.replace(/\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})|\\([nrt"\\])/g, (_, a, b, c) => (c ? UESC[c] : String.fromCodePoint(parseInt(a || b, 16)))));
const termLit = (t) => { if (t == null) return null; const m = /^"([\s\S]*)"(?:@[\w-]+|\^\^.*)?$/.exec(t); return m ? unesc(m[1]) : t; };
const termLang = (t) => { const m = /"@([\w-]+)$/.exec(t || ''); return m ? m[1] : ''; };
const localName = (iri) => { const m = /[^#/]*$/.exec(iri); return m && m[0] ? m[0] : iri; };
const nsOf = (iri) => { const i = Math.max(iri.lastIndexOf('#'), iri.lastIndexOf('/')); return i > 0 ? iri.slice(0, i + 1) : iri; };
const short = (iri) => { const ns = nsOf(iri); const p = PFX[ns]; return p ? p + ':' + iri.slice(ns.length) : localName(iri); };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const FAM = [
  ['flow', /^(feeds|from|to|drainsTo|supplies|connectsTo|next|flowsTo)$/i, '#5db0ff', t('supply / flow')],
  ['control', /^(controls|thermostat|breaker|rcd|regulates|switches)$/i, '#ff9f43', t('control')],
  ['group', /^(hasMember|member\w*|inCircuit|hasPart|partOf|belongsTo|system)$/i, '#4ade80', t('membership')],
  ['spatial', /(contains|inStorey|hasSpace|hasStorey|adjacent|bounds|room|location|within|bearsOn|mountedOn|fillsWall|penetrates|hasElement|aggregates)/i, '#c084fc', t('spatial / structure')],
];
const FAM_OTHER = ['other', null, '#8b97ad', t('other')];
const famOf = (local) => FAM.find((f) => f[1].test(local)) || FAM_OTHER;
const DEFAULT_ON = /^(feeds|controls|drainsTo|hasMember|containsElement|hasSpace|hasStorey|hasElement|bearsOn|mountedOn|contains|hasPart|supplies)$/i;

const THEMES = {
  dark: { bg: '#0b0e14', panel: '#121826', panel2: '#0e1420', line: '#1e2636', ink: '#e6ecf5', dim: '#8b97ad', accent: '#5db0ff', sel: '#ffd54a', hl: '#33d6ff', halo: 'rgba(11,14,20,.92)', tone: '#cfd6e4' },
  light: { bg: '#f4f6fa', panel: '#ffffff', panel2: '#eef1f6', line: '#d5dbe6', ink: '#1a2233', dim: '#5b6678', accent: '#1f6fd0', sel: '#c98a00', hl: '#0a8fb5', halo: 'rgba(244,246,250,.92)', tone: '#1a2233' },
};

const CSS = `
.gv{--bg:#0b0e14;--panel:#121826;--panel2:#0e1420;--line:#1e2636;--ink:#e6ecf5;--dim:#8b97ad;--accent:#5db0ff;--sel:#ffd54a;--hl:#33d6ff;
 position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:var(--bg);color:var(--ink);font:12px/1.35 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow:hidden}
.gv[data-theme=light]{--bg:#f4f6fa;--panel:#fff;--panel2:#eef1f6;--line:#d5dbe6;--ink:#1a2233;--dim:#5b6678;--accent:#1f6fd0;--sel:#c98a00;--hl:#0a8fb5}
.gv *{box-sizing:border-box}
.gv button,.gv select,.gv input{font:inherit;color:var(--ink);background:var(--panel2);border:1px solid var(--line);border-radius:5px;padding:2px 7px;height:24px}
.gv button{cursor:pointer;white-space:nowrap}.gv button:hover{border-color:var(--accent)}
.gv button[aria-pressed=true],.gv button.on{border-color:var(--accent);color:var(--accent)}
.gv :focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.gv-bar{display:flex;gap:5px;align-items:center;padding:4px 6px;background:var(--panel);border-bottom:1px solid var(--line);flex:none;overflow-x:auto;scrollbar-width:thin}
.gv-bar>*{flex:none}
.gv-bar label{color:var(--dim);display:flex;align-items:center;gap:4px}
.gv-search{position:relative}.gv-search input{width:150px}
.gv-hits{position:absolute;left:0;top:26px;z-index:6;width:280px;max-height:220px;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.35)}
.gv-hits button{display:flex;width:100%;justify-content:space-between;gap:8px;border:0;border-radius:0;height:auto;padding:4px 8px;background:transparent;text-align:left;white-space:normal}
.gv-hits button:hover,.gv-hits button.cur{background:var(--panel2)}.gv-hits small{color:var(--dim);flex:none}
.gv-crumbs{display:flex;gap:3px;align-items:center;padding:2px 8px;border-bottom:1px solid var(--line);color:var(--dim);flex:none;overflow-x:auto;white-space:nowrap;min-height:22px;scrollbar-width:none}
.gv-crumbs button{border:0;background:transparent;padding:0 3px;height:18px;color:var(--accent)}.gv-crumbs b{color:var(--ink);font-weight:600}
.gv-crumbs .sp{flex:1}.gv-crumbs .st{color:var(--dim);font-variant-numeric:tabular-nums}
.gv-main{position:relative;flex:1;min-height:0}
.gv-main canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab}
.gv-main canvas.over{cursor:pointer}.gv-main canvas.drag{cursor:grabbing}
.gv-disp{left:6px;top:4px;z-index:5;padding:6px 8px;max-height:calc(100% - 8px);overflow:auto;width:min(310px,calc(100% - 12px))}
.gv-disp h4{margin:7px 0 3px;font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--dim);font-weight:600}.gv-disp h4:first-child{margin-top:0}
.gv-disp .seg{display:flex;flex-wrap:wrap;gap:3px}.gv-disp .seg button{height:24px}
.gv-disp label{display:flex;gap:6px;align-items:center;padding:1px 0}.gv-disp input[type=checkbox]{height:auto;width:auto}.gv-disp select{width:100%}
.gv-disp .hint{color:var(--dim);margin-top:2px}
.gv [hidden]{display:none!important}
.gv-optbtn{font-weight:600}.gv-bar.min>*:not(.gv-optbtn){display:none}
.gv-ph{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:-2px 0 4px;font-weight:600}
.gv .gv-min{height:20px;padding:0 7px;line-height:1}
.gv-chips{position:absolute;left:6px;bottom:6px;z-index:6;display:flex;gap:4px;flex-wrap:wrap;max-width:calc(100% - 12px)}
.gv .gv-chip{border-radius:12px;background:var(--panel);box-shadow:0 2px 8px rgba(0,0,0,.3)}
.gv[data-chips] .gv-legend{bottom:38px}
.gv-card .x.m{right:26px}
.gv-hint{position:absolute;left:50%;top:8px;transform:translateX(-50%);z-index:3;padding:4px 12px;background:var(--panel);border:1px solid var(--line);border-radius:12px;color:var(--dim);pointer-events:none;white-space:nowrap}
.gv-pop,.gv-disp,.gv-legend,.gv-card,.gv-tip,.gv-msg{position:absolute;background:var(--panel);border:1px solid var(--line);border-radius:7px;box-shadow:0 6px 20px rgba(0,0,0,.35)}
.gv-pop{left:6px;top:4px;z-index:5;padding:6px 8px;max-height:calc(100% - 8px);overflow:auto;min-width:230px}
.gv-pop h4,.gv-card h4,.gv-legend h4{margin:6px 0 3px;font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--dim);font-weight:600}
.gv-pop label{display:flex;gap:6px;align-items:center;padding:1px 0}.gv-pop label span.n{margin-left:auto;color:var(--dim);font-variant-numeric:tabular-nums}
.gv-pop input[type=checkbox]{height:auto;width:auto}.gv-pop .sw{width:10px;height:3px;border-radius:2px;flex:none}
.gv-legend{left:6px;bottom:6px;padding:5px 8px;max-width:260px;max-height:70%;overflow:auto;z-index:3}
.gv-legend div{display:flex;align-items:center;gap:6px;white-space:nowrap}.gv-legend i{width:9px;height:9px;border-radius:50%;flex:none}.gv-legend i.ln{width:14px;height:3px;border-radius:2px}
.gv-legend .gv-note{display:block;white-space:normal;color:var(--dim);margin-top:4px;max-width:230px}.gv-legend .gv-q{margin-top:4px;height:20px;padding:0 7px}.gv-legend .gv-ic{display:inline-flex;color:var(--ink);flex:none}
.gv-card .extra{margin:4px 0}.gv-card .extra canvas{position:static;inset:auto;cursor:default;display:block;width:100%;height:46px;margin:3px 0;border:1px solid var(--line);border-radius:5px;background:var(--panel2)}.gv-card .extra .note{color:var(--dim)}
.gv-src{max-width:150px}
.gv-card{right:6px;top:6px;bottom:6px;width:250px;z-index:4;overflow:auto;padding:8px 10px}
.gv-card h3{margin:0 0 2px;font-size:13px;word-break:break-word}.gv-card .iri{color:var(--dim);font-size:10px;word-break:break-all}
.gv-card .x{position:absolute;right:4px;top:4px;border:0;background:transparent;height:20px}
.gv-card .chips{display:flex;flex-wrap:wrap;gap:3px;margin:4px 0}.gv-card .chip{border:1px solid var(--line);border-radius:9px;padding:0 6px;color:var(--dim)}
.gv-card .acts{display:flex;gap:4px;flex-wrap:wrap;margin:6px 0}
.gv-card ul{list-style:none;margin:0;padding:0}.gv-card li button{border:0;background:transparent;color:var(--accent);height:auto;padding:1px 0;text-align:left;white-space:normal}
.gv-card .pr{display:flex;justify-content:space-between;gap:6px;color:var(--ink);cursor:pointer;padding:1px 0}.gv-card .pr span:last-child{color:var(--dim)}
.gv-card dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:1px 8px}.gv-card dt{color:var(--dim)}.gv-card dd{margin:0;word-break:break-word}
.gv[data-narrow] .gv-card{left:6px;right:6px;top:auto;width:auto;height:auto;max-height:46%;bottom:6px}
.gv-tip{z-index:7;pointer-events:none;padding:3px 7px;max-width:260px;white-space:pre-line}
.gv-msg{left:50%;top:50%;transform:translate(-50%,-50%);padding:8px 14px;color:var(--dim);z-index:8}
.gv[data-card]:not([data-narrow]) .gv-list{right:258px}
.gv-list{position:absolute;inset:0;overflow:auto;background:var(--bg);z-index:3}
.gv-list table{border-collapse:collapse;width:100%}.gv-list th{position:sticky;top:0;background:var(--panel);text-align:left;color:var(--dim);font-weight:600;padding:3px 8px;border-bottom:1px solid var(--line)}
.gv-list td{padding:2px 8px;border-bottom:1px solid var(--line)}.gv-list tr[tabindex]{cursor:pointer}.gv-list tr:hover td,.gv-list tr:focus-visible td{background:var(--panel2)}.gv-list td.num{text-align:right;font-variant-numeric:tabular-nums}
.gv-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
`;
let cssDone = false;
function injectCss() {
  if (cssDone || typeof document === 'undefined') return; cssDone = true;
  const s = document.createElement('style'); s.setAttribute('data-graphview', ''); s.textContent = CSS; document.head.appendChild(s);
}
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}

// ---------- groupings ----------
const Q_NS = `PREFIX bot: <${BOT}> PREFIX cad: <${CAD}> PREFIX sys: <${SYS}>`;
export const BUILTIN_GROUPINGS = [
  { id: 'class', label: t('Class'), levels: [{ type: 'classRoot', label: t('Class') }, { type: 'class', label: t('Class') }] },
  { id: 'namespace', label: t('Namespace'), levels: [{ type: 'namespace', label: t('Namespace') }, { type: 'class', label: t('Class') }] },
  { id: 'system', label: t('System'), requires: [SYS + 'system'], levels: [{ predicate: SYS + 'system', label: t('System') }, { type: 'class', label: t('Device type') }] },
  { id: 'storey', label: t('Storey'), requires: [CAD + 'inStorey'], levels: [
    { label: t('Storey'), sparql: `${Q_NS} SELECT ?n ?g WHERE { { ?n cad:inStorey ?g } UNION { ?g bot:hasSpace ?n } UNION { ?g a bot:Storey . BIND(?g AS ?n) } }` },
    { label: t('Room'), sparql: `${Q_NS} SELECT ?n ?g WHERE { { ?g bot:containsElement ?n } UNION { ?n a bot:Space . BIND(?n AS ?g) } }` },
    { type: 'class', label: t('Class') }] },
  { id: 'room', label: t('Room'), requires: [BOT + 'containsElement'], levels: [
    { label: t('Room'), sparql: `${Q_NS} SELECT ?n ?g WHERE { { ?g bot:containsElement ?n } UNION { ?n a bot:Space . BIND(?n AS ?g) } }` },
    { type: 'class', label: t('Class') }] },
  { id: 'circuit', label: t('Circuit / group'), requires: [SYS + 'hasMember'], levels: [
    { label: t('Circuit'), sparql: `${Q_NS} SELECT ?n ?g WHERE { { ?n sys:inCircuit ?g } UNION { ?g sys:hasMember ?n } }` },
    { type: 'class', label: t('Class') }] },
];

// ---------- the graph, as read through options.query ----------
class Store {
  constructor(query, edgesOn) { this.query = query; this.qc = new Map(); this.edgesOn = edgesOn instanceof RegExp ? edgesOn : DEFAULT_ON; }
  async q(sparql) {
    if (this.qc.has(sparql)) return this.qc.get(sparql);
    const r = await this.query(sparql); const rows = (r && r.rows) || []; this.qc.set(sparql, rows); return rows;
  }
  async load(labelOf) {
    this.qc.clear();
    const [ty, lb, ed] = await Promise.all([
      this.q('SELECT ?s ?t WHERE { ?s a ?t }'),
      this.q(`PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> PREFIX schema: <http://schema.org/> PREFIX dct: <http://purl.org/dc/terms/> PREFIX foaf: <http://xmlns.com/foaf/0.1/>
        SELECT ?s ?l WHERE { { ?s rdfs:label ?l } UNION { ?s skos:prefLabel ?l } UNION { ?s schema:name ?l } UNION { ?s dct:title ?l } UNION { ?s foaf:name ?l } }`),
      this.q(`SELECT ?s ?p ?o WHERE { ?s ?p ?o . FILTER(!isLiteral(?o)) FILTER(?p != <${RDF_TYPE}>) }`),
    ]);
    const ids = new Map(); this.iri = []; this.types = [];
    for (const r of ty) {
      const s = termIri(r.s), t = termIri(r.t); if (!s || !t) continue;
      let i = ids.get(s); if (i === undefined) { i = this.iri.length; ids.set(s, i); this.iri.push(s); this.types.push([]); }
      this.types[i].push(t);
    }
    this.ids = ids; const n = this.iri.length; this.n = n;
    const cnt = new Map(); for (const ts of this.types) for (const t of ts) cnt.set(t, (cnt.get(t) || 0) + 1);
    this.classCount = cnt;
    this.primary = this.types.map((ts) => {
      let best = null, bc = Infinity;
      for (const t of ts) { if (GENERIC_CLASS.has(t)) continue; const c = cnt.get(t); if (c < bc || (c === bc && t < best)) { best = t; bc = c; } }
      return best || ts[0];
    });
    // labels: prefer no language or English
    this.label = new Array(n).fill(null); const lrank = new Array(n).fill(9);
    for (const r of lb) {
      const i = ids.get(termIri(r.s)); if (i === undefined) continue; const lg = termLang(r.l);
      const rk = lg === lang ? 0 : lg === '' ? 1 : lg === 'en' ? 2 : 3; if (rk < lrank[i]) { lrank[i] = rk; this.label[i] = termLit(r.l); }
    }
    this.display = this.iri.map((u, i) => (labelOf && labelOf(u)) || this.label[i] || localName(u));
    // edges between nodes
    const preds = new Map(), seen = new Set(); this.preds = []; this.edges = [];
    this.out = Array.from({ length: n }, () => []); this.inn = Array.from({ length: n }, () => []);
    for (const r of ed) {
      const s = ids.get(termIri(r.s)), o = ids.get(termIri(r.o)); if (s === undefined || o === undefined) continue;
      const pi = termIri(r.p); const key = s + ' ' + pi + ' ' + o; if (seen.has(key)) continue; seen.add(key);
      let p = preds.get(pi);
      if (p === undefined) { const ln = localName(pi); const f = famOf(ln); p = this.preds.length; preds.set(pi, p); this.preds.push({ iri: pi, local: ln, short: short(pi), count: 0, fam: f[0], color: f[2], on: this.edgesOn.test(ln) }); }
      this.preds[p].count++;
      const e = { s, p, o }; const ei = this.edges.length; this.edges.push(e); this.out[s].push(ei); this.inn[o].push(ei);
    }
    if (!this.preds.some((p) => p.on)) [...this.preds].sort((a, b) => b.count - a.count).slice(0, 6).forEach((p) => { p.on = true; });
    this.predIdx = preds;
    this.degree = new Int32Array(n); for (const e of this.edges) { this.degree[e.s]++; this.degree[e.o]++; }
    // search index
    this.sidx = this.iri.map((u, i) => (this.display[i] + ' ' + (this.label[i] || '') + ' ' + localName(u)).toLowerCase());
  }
  nodeId(iri) { const i = this.ids.get(iri); return i === undefined ? -1 : i; }
}

// ---------- the view ----------
class GraphView {
  constructor(container, opts) {
    injectCss();
    this.c = container; this.o = opts || {}; this.store = new Store(opts.query, opts.edgesOn);
    this.theme = THEMES[this.o.theme] ? this.o.theme : 'dark';
    this.small = this.o.small || 60;
    this.groupings = BUILTIN_GROUPINGS.map((g) => ({ ...g }));
    for (const g of this.o.groupings || []) { const i = this.groupings.findIndex((x) => x.id === g.id); if (i >= 0) this.groupings[i] = g; else this.groupings.push(g); }
    this.avail = new Map(); this.grp = null;
    this.layout = new Layout(); this.items = []; this.edges = []; this.owner = null;
    this.posCache = new Map(); this.view = { x: 0, y: 0, k: 1 }; this.W = 0; this.H = 0; this.dpr = 1;
    this.byId = new Map(); this.roots = []; this.assignCache = new Map();
    this.pulled = new Map(); this.hl = new Set(); this.enabled = new Set(); this.filter = { classes: null, text: '' };
    this.sel = null; this.hover = null; this.ego = null; this.flow = -1; this.listMode = false; this.universe = null;
    this.sub = new Map(); this.q = Promise.resolve(); this.raf = 0; this.frames = 0; this.anim = null; this.pendingFit = null;
    this.colorIdx = new Map(); this.attrCache = new Map(); this.chips = []; this.dead = false; this.expandOrder = [];
    this.stepCount = 0; this.edgeGeom = []; this._artVer = 0; this._artDrawn = 0; this._seg = null; this._muteC = null; this._ord = null; this._gs = null; this._ordItems = null; this._gsItems = null;
    this.opt = normDisplay(this.o.display); this.min = { legend: this.opt.minLegend, edges: false, display: false, card: this.opt.minCard }; this.focusMore = new Set(); this._focusStubs = []; this._focusHop = new Map(); this._focusParent = new Map(); this._focusHidden = 0; this.focusActive = false; this.sysMap = null; this._arr = null; this.routes = null; this.posVer = 0; this._tw = new Map(); this._aspect = 0;
    this.flowMap = null; this.flowAny = false; this._flowCounts = { edges: 0, flowing: 0, cut: 0 }; this.drawMs = 0; this._flT = 0;
    this.rm = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
    this._vis = () => this.requestDraw(); if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this._vis);
    this._build();
    this.ready = this._init();
    this.ready.catch(() => {});
  }

  // ----- DOM -----
  _build() {
    const T = THEMES[this.theme];
    this.root = h('section', { class: 'gv', 'data-theme': this.theme, role: 'region', 'aria-label': t('Graph view: clustered knowledge graph') });
    this.selGroup = h('select', { 'aria-label': t('Grouping'), title: t('Group the graph by') });
    this.selGroup.addEventListener('change', () => this.setGrouping(this.selGroup.value));
    this.selFlow = h('select', { 'aria-label': t('Flow layout'), title: t('Order the layout along a predicate') });
    this.selFlow.addEventListener('change', () => this.setFlow(this.selFlow.value || null));
    this.btnBar = h('button', { type: 'button', class: 'gv-optbtn', 'aria-expanded': 'true', title: t('Show or hide the toolbar'), onclick: () => this.setOptions({ toolbarMin: !this.opt.toolbarMin }) }, t('Options'));
    this.selFocus = h('select', { 'aria-label': t('Around the selection'), title: t('Show only the selection and the things connected to it') },
      ...[[0, t('Around selection: off')], [1, t('Around selection: 1 hop')], [2, t('Around selection: 2 hops')]].map(([v, n]) => h('option', { value: String(v), selected: this.opt.focus === v }, n)));
    this.selFocus.addEventListener('change', () => this.setOptions({ focus: +this.selFocus.value }));
    this.hint = h('div', { class: 'gv-hint', hidden: true, role: 'status' }, t('Select something to see its connections'));
    this.chipBox = h('div', { class: 'gv-chips' });
    this.btnEdges = h('button', { type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', onclick: () => this._togglePop() }, t('Edges ▾'));
    this.btnDisp = h('button', { type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', title: t('Shape, edges, layout and colours of the graph'), onclick: () => this._toggleDisp() }, t('Display ▾'));
    this.inSearch = h('input', { type: 'search', placeholder: t('Search (/)'), 'aria-label': t('Search nodes by label or IRI'), autocomplete: 'off' });
    this.hits = h('div', { class: 'gv-hits', role: 'listbox', hidden: true });
    this.inSearch.addEventListener('input', () => this._onSearch());
    this.inSearch.addEventListener('keydown', (e) => this._searchKey(e));
    this.inSearch.addEventListener('blur', () => setTimeout(() => { this.hits.hidden = true; }, 160));
    this.btnList = h('button', { type: 'button', 'aria-pressed': 'false', title: t('Show the current level as a table'), onclick: () => this.setList(!this.listMode) }, t('List'));
    this.btnLegend = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => this._toggleLegend() }, t('Legend'));
    this.btnFit = h('button', { type: 'button', title: t('Fit to view'), onclick: () => this.fit(true) }, t('Fit'));
    this.btnAll = h('button', { type: 'button', title: t('Collapse everything'), onclick: () => this.collapseAll() }, t('Collapse'));
    const srcs = this.o.sources || [];
    this.selSource = srcs.length > 1 ? h('select', { class: 'gv-src', 'aria-label': t('Graph source'), title: t('Which graph to show'), onchange: (e) => { const v = e.target.value; e.target.value = this.o.source; if (this.o.onSource) this.o.onSource(v); } },
      ...srcs.map((s) => h('option', { value: s.id, selected: s.id === this.o.source }, s.label))) : null;
    this.bar = h('div', { class: 'gv-bar', role: 'toolbar', 'aria-label': t('Graph view controls') },
      this.btnBar, this.selSource, this.selGroup, this.selFlow, this.selFocus, this.btnEdges, this.btnDisp,
      h('div', { class: 'gv-search' }, this.inSearch, this.hits), this.btnList, this.btnLegend, this.btnFit, this.btnAll);
    this.crumbs = h('nav', { class: 'gv-crumbs', 'aria-label': t('Path') });
    this.canvas = h('canvas', { tabindex: '0', role: 'img', 'aria-label': t('Clustered graph') });
    this.ctx = this.canvas.getContext('2d');
    this.main = h('div', { class: 'gv-main' }, this.canvas);
    this.tip = h('div', { class: 'gv-tip', hidden: true, role: 'tooltip' });
    this.msg = h('div', { class: 'gv-msg', role: 'status' }, t('Loading the graph…'));
    this.live = h('div', { class: 'gv-sr', 'aria-live': 'polite' });
    this.main.append(this.tip, this.msg, this.live, this.hint, this.chipBox);
    this.root.append(this.bar, this.crumbs, this.main);
    this.c.replaceChildren(this.root);
    const cv = this.canvas;
    cv.addEventListener('pointerdown', (e) => this._down(e)); cv.addEventListener('pointermove', (e) => this._move(e));
    cv.addEventListener('pointerup', (e) => this._up(e)); cv.addEventListener('pointercancel', (e) => this._up(e, true));
    cv.addEventListener('pointerleave', () => { if (!this.ptr.size) this._setHover(null); this.tip.hidden = true; });
    cv.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
    cv.addEventListener('keydown', (e) => this._key(e));
    cv.addEventListener('contextmenu', (e) => { e.preventDefault(); if (performance.now() - (this._cmAt || 0) < 700) return; this.openMenu(e.clientX, e.clientY, this._menuTarget(this._local(e))); });
    this.ptr = new Map(); this.drag = null;
    this.ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => this.resize()) : null;
    if (this.ro) this.ro.observe(this.main);
    this._T = T; this._applyBar();
    this.resize();
  }

  // ----- init -----
  async _init() {
    try {
      await this.store.load(this.o.labelOf);
      const S = this.store;
      this.enabled = new Set(S.preds.map((p, i) => (p.on ? i : -1)).filter((i) => i >= 0));
      this.universe = new Uint8Array(S.n).fill(1);
      await Promise.all(this.groupings.map(async (g) => {
        let ok = true;
        for (const p of g.requires || []) { const rows = await S.q(`SELECT ?x WHERE { ?x <${p}> ?y } LIMIT 1`); if (!rows.length) { ok = false; break; } }
        this.avail.set(g.id, ok);
      }));
      const first = this.groupings.find((g) => g.id === this.o.grouping && this.avail.get(g.id)) || this.groupings.find((g) => this.avail.get(g.id));
      this.grp = first || this.groupings[0];
      this._fillSelects(); if (this.opt.colorBy === 'system') await this._ensureSysMap();
      if (!S.n) { this.msg.textContent = t('No typed resources in this graph.'); this.msg.hidden = false; return this; }
      await this._buildRoots();
      this._scene({ initial: true });
      this.msg.hidden = true; this.fit(false);
      return this;
    } catch (e) { this.msg.textContent = t('Could not read the graph: {m}', { m: e && e.message || e }); this.msg.hidden = false; throw e; }
  }

  _fillSelects() {
    this.selGroup.replaceChildren(...this.groupings.filter((g) => this.avail.get(g.id) !== false).map((g) => h('option', { value: g.id, selected: g === this.grp }, t('by {name}', { name: g.label }))));
    this.selGroup.value = this.grp.id;
    this._fillFlow();
  }
  _fillFlow() {
    const S = this.store; const on = [...this.enabled].sort((a, b) => S.preds[b].count - S.preds[a].count);
    this.selFlow.replaceChildren(h('option', { value: '' }, t('flow: off')), ...on.map((p) => h('option', { value: S.preds[p].iri }, t('flow: {p}', { p: S.preds[p].short }))));
    this.selFlow.value = this.flow >= 0 && this.enabled.has(this.flow) ? S.preds[this.flow].iri : '';
  }

  enqueue(fn) { const r = this.q.then(() => (this.dead ? undefined : fn())); this.q = r.catch(() => {}); return r; }

  // ----- clusters -----
  async _assign(g, L) {
    const key = g.id + ':' + L; if (this.assignCache.has(key)) return this.assignCache.get(key);
    const S = this.store, lv = g.levels[L], out = new Map();
    const setG = (n, k, l) => { const cur = out.get(n); if (!cur || k < cur.k) out.set(n, { k, l }); };
    if (lv.type === 'class') for (let i = 0; i < S.n; i++) setG(i, S.primary[i], short(S.primary[i]).replace(/^[a-z0-9]+:/, ''));
    else if (lv.type === 'classRoot') {
      const rows = await S.q('SELECT ?c ?d WHERE { ?c <http://www.w3.org/2000/01/rdf-schema#subClassOf> ?d . FILTER(!isLiteral(?d)) }');
      const up = new Map(); for (const r of rows) { const c = termIri(r.c), d = termIri(r.d); if (c && d && c !== d && !up.has(c)) up.set(c, d); }
      const root = (c) => { let x = c, n = 0; while (up.has(x) && n++ < 30) x = up.get(x); return x; };
      for (let i = 0; i < S.n; i++) {
        const p = S.primary[i]; let top = p;
        if (!up.has(p)) { let bc = S.classCount.get(p); for (const t of S.types[i]) { if (GENERIC_CLASS.has(t)) continue; const c = S.classCount.get(t); if (c > bc) { bc = c; top = t; } } }
        const r = root(top); setG(i, r, short(r).replace(/^[a-z0-9]+:/, ''));
      }
    } else if (lv.type === 'namespace') for (let i = 0; i < S.n; i++) { const ns = nsOf(S.iri[i]); setG(i, ns, PFX[ns] ? PFX[ns] + ':' : trunc(ns.replace(/^https?:\/\//, ''), 34)); }
    else {
      const sparql = lv.sparql || (lv.inverse
        ? `SELECT ?n ?g WHERE { ?g <${lv.predicate}> ?n }` : `SELECT ?n ?g WHERE { ?n <${lv.predicate}> ?g }`);
      const rows = await S.q(sparql);
      for (const r of rows) {
        const n = S.nodeId(termIri(r.n)); if (n < 0 || r.g == null) continue;
        const gi = termIri(r.g); const k = gi != null ? gi : 'lit:' + termLit(r.g);
        const gn = gi != null ? S.nodeId(gi) : -1;
        const l = (r.gl != null && termLit(r.gl)) || (gn >= 0 ? S.display[gn] : gi != null ? localName(gi) : termLit(r.g));
        setG(n, k, l);
      }
    }
    this.assignCache.set(key, out); return out;
  }

  _mkCluster(key, label, members, L, parent, usedClass) {
    const c = { id: (parent ? parent.id : '') + '/' + L + ':' + key, key, label, members, level: L, parent, children: null, leaf: false, expanded: false, usedClass, mset: null, internal: 0 };
    this.byId.set(c.id, c); return c;
  }
  async _partition(members, from, parent) {
    const g = this.grp;
    for (let L = from; L < g.levels.length; L++) {
      const a = await this._assign(g, L); const by = new Map();
      for (const id of members) { const x = a.get(id) || NONE; let c = by.get(x.k); if (!c) { c = { k: x.k, l: x.l, m: [] }; by.set(x.k, c); } c.m.push(id); }
      const last = L === g.levels.length - 1;
      if (by.size > 1 || (!parent && last)) {
        const used = (parent ? parent.usedClass : false) || g.levels[L].type === 'class';
        const list = [...by.values()].sort((x, y) => y.m.length - x.m.length || (x.l < y.l ? -1 : 1)).map((x) => this._mkCluster(x.k, x.l, x.m, L, parent, used));
        if (list.length <= MAX_TOP) return list;
        const rest = list.splice(MAX_TOP - 1); const all = [].concat(...rest.map((x) => x.members));
        const other = this._mkCluster('…other', t('Other ({n})', { n: rest.length }), all, L, parent, used); other.rest = rest; rest.forEach((x) => { x.parent = other; });
        list.push(other); return list;
      }
    }
    return null;
  }
  async _buildRoots() {
    this.byId.clear(); this.expandOrder = []; this.topMap = null;
    const members = []; for (let i = 0; i < this.store.n; i++) if (this.universe[i]) members.push(i);
    this.roots = members.length ? (await this._partition(members, 0, null)) || [] : [];
    if (this.roots.length === 1 && this.roots[0].members.length > this.small && this.grp.levels.length > 1) { /* one cluster: leave it, the user expands it */ }
    this.colorIdx = new Map(); this.roots.forEach((c, i) => this.colorIdx.set(c.key, i));
  }
  async _children(c) {
    if (c.children || c.leaf) return;
    if (c.rest) { c.children = c.rest; return; }
    const m = c.members;
    if (m.length <= this.small) { c.leaf = true; return; }
    const p = await this._partition(m, c.level + 1, c);
    if (p) { c.children = p; return; }
    if (m.length <= 150) { c.leaf = true; return; }
    if (!c.usedClass) {
      const by = new Map(); for (const id of m) { const k = this.store.primary[id]; let x = by.get(k); if (!x) by.set(k, x = []); x.push(id); }
      if (by.size > 1) { c.children = [...by.entries()].sort((a, b) => b[1].length - a[1].length).map(([k, ms]) => this._mkCluster(k, short(k).replace(/^[a-z0-9]+:/, ''), ms, c.level + 1, c, true)); return; }
    }
    const sorted = [...m].sort((a, b) => (this.store.display[a] < this.store.display[b] ? -1 : 1)); const ch = [];
    for (let i = 0; i < sorted.length; i += 50) { const part = sorted.slice(i, i + 50); ch.push(this._mkCluster('chunk' + i, trunc(this.store.display[part[0]], 14) + ' … ' + trunc(this.store.display[part[part.length - 1]], 14), part, c.level + 1, c, true)); }
    c.children = ch;
  }
  _mset(c) { if (!c.mset) c.mset = new Set(c.members); return c.mset; }
  _ancestors(c) { const a = []; for (let x = c; x; x = x.parent) a.unshift(x); return a; }
  _topOf(c) { let x = c; while (x.parent) x = x.parent; return x; }

  // ----- scene: visible items and edges -----
  _savePos() { for (const it of this.layout.items) this.posCache.set(it.key, { x: it.x, y: it.y, r: it.r }); }
  _colorKey(key, iri) {
    const T = this._T; const ov = iri && this.o.colorOf && this.o.colorOf(iri); if (ov) return ov;
    let i = this.colorIdx.get(key); if (i === undefined) { i = 100 + (hash32(key) % 200); this.colorIdx.set(key, i); }
    return `hsl(${(i * 137.508 + 20) % 360},${this.theme === 'dark' ? 58 : 62}%,${this.theme === 'dark' ? 60 : 46}%)`;
  }
  _clusterR(count) { return clamp(15 + 4.3 * Math.sqrt(count), 18, 74); }
  _nodeR(id) { const a = this.opt.shape !== 'box' && this._artOn(); return this.opt.sizeByDegree ? (a ? 8 : 4.6) + Math.min(a ? 3.6 : 5.4, Math.sqrt(this.store.degree[id]) * 0.75) : (a ? 9.5 : 6.5); }
  _static() { return this.opt.layout !== 'force' || !!(this.ego && this.ego.auto); }
  // "around the selection": the selected node becomes an automatic ego view over the enabled edge types
  _syncFocus() {
    const f = this.opt.focus, sel = this.sel;
    if (f > 0 && sel && sel.type === 'node' && this.universe && this.universe[sel.id]) {
      if (!this.ego || !this.ego.auto || this.ego.id !== sel.id || this.ego.hops !== f) { if (!this.ego || !this.ego.auto || this.ego.id !== sel.id) this.focusMore.clear(); this.ego = { id: sel.id, hops: f, auto: true }; }
      this.focusActive = true;
    } else { if (this.ego && this.ego.auto) this.ego = null; this.focusActive = false; if (!f) this.focusMore.clear(); }
  }
  // the node and what is within 1 or 2 hops, as individual nodes: at most 12 (hop 1) or 6 (hop 2) per edge type and direction and node,
  // the rest as a "+k more" stub that a click expands (focusMore); 160 nodes in all
  _focusNodes() {
    const S = this.store, ego = this.ego, N = [12, 6], CAP = 160;
    const hop = new Map([[ego.id, 0]]), parent = new Map(), order = [ego.id], stubs = []; let front = [ego.id], hidden = 0;
    for (let hp = 1; hp <= ego.hops; hp++) {
      const next = [];
      for (const u of front) {
        const groups = new Map();
        for (const [list, dir] of [[S.out[u], '>'], [S.inn[u], '<']]) for (const ei of list) {
          const e = S.edges[ei]; if (!this.enabled.has(e.p)) continue; const v = e.s === u ? e.o : e.s;
          if (v === u || !this.universe[v] || hop.has(v)) continue;
          const key = e.p + dir; let g = groups.get(key); if (!g) groups.set(key, g = { p: e.p, dir, ids: [] }); if (!g.ids.includes(v)) g.ids.push(v);
        }
        for (const [k, g] of groups) {
          g.ids.sort((a, b) => (S.display[a] < S.display[b] ? -1 : S.display[a] > S.display[b] ? 1 : a - b));
          const mk = u + ':' + k; let take = this.focusMore.has(mk) ? Math.min(g.ids.length, 120) : Math.min(g.ids.length, N[hp - 1]);
          take = Math.min(take, Math.max(0, CAP - order.length)); let got = 0;
          for (const v of g.ids.slice(0, take)) { if (hop.has(v)) continue; hop.set(v, hp); parent.set(v, u); order.push(v); next.push(v); got++; }
          const rest = g.ids.length - got; if (rest > 0) { stubs.push({ key: mk, parent: u, p: g.p, dir: g.dir, n: rest, hop: hp }); hidden += rest; }
        }
      }
      front = next;
    }
    this._focusHop = hop; this._focusParent = parent; this._focusStubs = stubs; this._focusHidden = hidden; return order;
  }
  // the selection in the middle (or the first column), hop 1 and hop 2 around it (or in the next columns)
  _focusArrange() {
    const items = this.items, dir = this._dir(), right = dir === 'right', layered = this.opt.layout === 'layered', a = this._area();
    const hopOf = (it) => (it.kind === 'node' ? (this._focusHop.get(it.id) || 0) : it.cluster.stub.hop);
    const parentKey = (it) => { const p = it.kind === 'node' ? this._focusParent.get(it.id) : it.cluster.stub.parent; return p === undefined ? -1 : p; };
    const idOf = (it) => (it.kind === 'node' ? it.id : -2);
    const cols = [[], [], []]; for (const it of items) cols[Math.min(2, hopOf(it))].push(it);
    const ord = new Map(); const label = (it) => String(it.sort || '');
    if (layered) {
      let u = 0;
      cols.forEach((list, ci) => {
        if (!list.length) return;
        if (ci > 0) list.sort((x, y) => (ord.get(parentKey(x)) ?? 0) - (ord.get(parentKey(y)) ?? 0) || (label(x) < label(y) ? -1 : 1));
        const th = Math.max(...list.map((it) => (right ? it.w : it.h))), gap = 14, ext = (it) => (right ? it.h : it.w);
        let tot = -gap; for (const it of list) tot += ext(it) + gap; let v = -tot / 2;
        list.forEach((it, i) => { const c = v + ext(it) / 2; v += ext(it) + gap; if (right) { it.x = u + th / 2; it.y = c; } else { it.y = u + th / 2; it.x = c; } if (idOf(it) >= 0) ord.set(idOf(it), i); });
        u += th + 96;
      });
    } else {
      // two-sided: the selection in the middle, hop 1 split over the two sides, hop 2 outside of its parent. In a wide area the sides
      // are columns left and right; in a tall one blocks above and below (a few boxes per row)
      const wide = a.w >= a.h * 0.9, gap = 12, side = new Map(), ego = cols[0][0];
      const sortBy = (list, pr) => list.sort((x, y) => (pr ? (ord.get(parentKey(x)) ?? 0) - (ord.get(parentKey(y)) ?? 0) : 0) || (label(x) < label(y) ? -1 : 1));
      sortBy(cols[1], false).forEach((it, i) => { side.set(idOf(it), i % 2 ? -1 : 1); it._side = i % 2 ? -1 : 1; });
      for (const it of cols[2]) it._side = side.get(parentKey(it)) || 1;
      if (ego) { ego.x = 0; ego.y = 0; }
      if (wide) {
        let reach = { '-1': (ego ? ego.w : 0) / 2, '1': (ego ? ego.w : 0) / 2 };
        for (const lvl of [1, 2]) for (const sd of [-1, 1]) {
          const list = cols[lvl].filter((it) => it._side === sd); if (!list.length) continue;
          if (lvl === 2) sortBy(list, true); else sortBy(list, false);
          const cw = Math.max(...list.map((it) => it.w)), x = sd * (reach[sd] + 70 + cw / 2); reach[sd] += 70 + cw;
          let tot = -gap; for (const it of list) tot += it.h + gap; let y = -tot / 2;
          list.forEach((it, i) => { it.x = x; it.y = y + it.h / 2; y += it.h + gap; if (idOf(it) >= 0) ord.set(idOf(it), i); });
        }
      } else {
        const bw = Math.max(60, ...items.map((it) => it.w)), nc = Math.max(1, Math.floor((a.w - 20) / (bw + 14)));
        let reach = { '-1': (ego ? ego.h : 0) / 2, '1': (ego ? ego.h : 0) / 2 };
        for (const lvl of [1, 2]) for (const sd of [-1, 1]) {
          const list = cols[lvl].filter((it) => it._side === sd); if (!list.length) continue;
          if (lvl === 2) sortBy(list, true); else sortBy(list, false);
          const rows = Math.ceil(list.length / nc), rh = [];
          for (let r = 0; r < rows; r++) rh.push(Math.max(...list.slice(r * nc, r * nc + nc).map((it) => it.h)));
          let y = reach[sd] + 46; const base = y;
          for (let r = 0; r < rows; r++) {
            const row = list.slice(r * nc, r * nc + nc); const tw = row.reduce((acc, it) => acc + it.w + 14, -14); let x = -tw / 2;
            row.forEach((it) => { it.x = x + it.w / 2; it.y = sd * (y + rh[r] / 2); x += it.w + 14; });
            y += rh[r] + 12;
          }
          reach[sd] = y - 12 + (y > base ? 0 : 0);
          list.forEach((it, i) => { if (idOf(it) >= 0) ord.set(idOf(it), i); });
        }
      }
    }
    this.layout.setStatic(new Map()); this.routes = null; this._arrDir = dir; this._arrAspect = a.w / Math.max(1, a.h); this.posVer++;
    if (this.pendingFit) this._settled();
  }
  _dir() { const d = this.opt.direction; if (d !== 'auto') return d; const a = this._area(); return a.w >= a.h * 0.9 ? 'right' : 'down'; }
  _textW(s, font) { const k = font + '|' + s; let w = this._tw.get(k); if (w === undefined) { this.ctx.font = font; w = this.ctx.measureText(s).width; this._tw.set(k, w); } return w; }
  // the footprint of every item for the chosen shape (world units); r stays the radius the force layout works with
  _measure(items) {
    const S = this.store, shape = this.opt.shape, f = `11px ${FONT}`, fb = `600 11px ${FONT}`, art = this._artOn(); this._artVer++;
    for (const it of items) {
      it.shape = shape; it.sort = it.kind === 'node' ? S.display[it.id] : it.cluster.label; it.iw = 0;
      if (shape === 'box') {
        const a = art ? this._artOf(it) : null, has = !!(a && (a.icon || a.thumb));
        if (it.kind === 'node') { it.h = this.ego && this.ego.id === it.id ? 26 : 20; it.iw = has ? Math.round(it.h * 0.7) + 4 : 0; it.text = trunc(S.display[it.id], 26); it.w = clamp(this._textW(it.text, f) + 20 + it.iw, 54, 230); }
        else { it.h = 28; it.iw = has ? Math.round(it.h * 0.7) + 4 : 0; it.text = trunc(it.cluster.label, 24); it.badge = String(it.count); it.w = this._textW(it.text, fb) + this._textW(it.badge, f) + 34 + it.iw; }
        it.r = Math.hypot(it.w, it.h) / 2;
      } else { it.w = it.h = it.r * 2; }
    }
  }

  _scene(o = {}) {
    const S = this.store; if (!S.n) return;
    this._syncFocus();
    const items = [], owner = new Int32Array(S.n).fill(-1), stubIdx = []; this.owner = owner;
    const posOf = (key, c) => { const p = this.posCache.get(key); if (p) return { x: p.x, y: p.y }; for (let a = c; a; a = a.parent) { const q = this.posCache.get('c:' + a.id); if (q) return { x: q.x, y: q.y, seed: q }; } return {}; };
    const pulled = this.pulled;
    const addNode = (id, path, c) => {
      const key = 'n:' + id; const p = posOf(key, c); const idx = items.length;
      items.push({ key, kind: 'node', id, r: this._nodeR(id) + (this.ego && this.ego.id === id ? 4 : 0), path, x: p.x, y: p.y, seed: p.seed, top: this._topKeyOf(id), pin: false });
      owner[id] = idx;
    };
    if (this.ego) {
      const ids = this.ego.auto ? this._focusNodes() : this._egoNodes();
      for (const id of ids) addNode(id, [], null);
      if (this.ego.auto) for (const st of this._focusStubs) {
        const c = { id: 'stub:' + st.key, key: st.key, label: t('+{n} more', { n: st.n }) + ' · ' + S.preds[st.p].local, members: [], level: 0, parent: null, children: null, leaf: true, expanded: false, stub: st };
        stubIdx.push([items.length, st]); items.push({ key: 'c:' + c.id, kind: 'cluster', cluster: c, id: c.id, count: st.n, r: 20, path: [], top: S.preds[st.p].fam, pin: false });
      }
    } else {
      const emit = (c, path) => {
        if (!c.expanded) {
          const key = 'c:' + c.id; const p = posOf(key, c.parent); const idx = items.length; let n = 0;
          for (const m of c.members) { if (pulled.has(m)) continue; owner[m] = idx; n++; }
          items.push({ key, kind: 'cluster', cluster: c, id: c.id, count: n, r: this._clusterR(n), path, x: p.x, y: p.y, seed: p.seed, top: this._topOf(c).key, pin: false });
          return;
        }
        const gp = path.concat('g:' + c.id);
        if (c.leaf) { for (const m of c.members) if (!pulled.has(m)) addNode(m, gp, c); } else for (const ch of c.children) emit(ch, gp);
      };
      for (const c of this.roots) emit(c, []);
      const anchorPath = (a) => { const i = owner[a]; return i >= 0 && items[i].kind === 'node' ? items[i].path : []; };
      for (const [m, a] of pulled) if (this.universe[m]) addNode(m, anchorPath(a), null), items[owner[m]].seed = items[owner[m]].seed || (owner[a] >= 0 ? { x: items[owner[a]].x, y: items[owner[a]].y, r: 40 } : undefined);
    }
    for (const it of items) { it.vx = 0; it.vy = 0; if (!this.layout.items.length && it.x == null) { /* initial */ } }
    for (const it of items) { it.cpath = it.path; if (this.flow >= 0) it.path = []; }
    this.items = items; this.hoverEdge = null; this._measure(items); this._edges();
    for (const [idx, st] of stubIdx) {   // the "+k more" stubs hang on the node they hide the rest of
      const pa = owner[st.parent]; if (pa < 0) continue; const Pd = S.preds[st.p];
      this.edges.push({ a: st.dir === '>' ? pa : idx, b: st.dir === '>' ? idx : pa, n: st.n, preds: new Map([[st.p, st.n]]), fam: Pd.fam, color: Pd.color, both: false, sel: false, p: -1, off: 0, stub: true });
    }
    const links = []; const seen = new Map();
    for (const e of this.edges) { const k = e.a < e.b ? e.a + ',' + e.b : e.b + ',' + e.a; if (seen.has(k)) seen.get(k).w += 1; else { const l = { a: e.a, b: e.b, w: 1 }; seen.set(k, l); links.push(l); } }
    this.links = links; this._applyFlow();
    this._ranks();
    this.layout.aspect = clamp(this.W / Math.max(1, this.H), 0.6, 4); this._aspect = this.layout.aspect;
    this.layout.set(items, links, this.ranks);
    this.posVer++;
    if (this._static()) this._arrange();
    else {
      this.layout.clearStatic(); this.routes = null;
      this.layout.wake(o.initial ? 1 : o.alpha || 0.7);
      if (o.initial || o.prerun) this.layout.run(o.initial ? 90 : 60);
    }
    this._renderUi(); this.requestDraw();
  }

  // the directed links that decide the layers: the enabled predicates between the items, whatever is selected
  _structLinks() {
    const S = this.store, owner = this.owner, seen = new Set(), out = [];
    for (const e of S.edges) {
      if (!this.enabled.has(e.p) || (this.flow >= 0 && e.p !== this.flow)) continue;
      const a = owner[e.s], b = owner[e.o]; if (a < 0 || b < 0 || a === b) continue;
      const k = a * 65536 + b; if (seen.has(k)) continue; seen.add(k); out.push({ a, b });
    }
    return out;
  }
  // layered and grid layouts: computed once per scene shape, kept while only the selection or the highlight changes
  _arrange() {
    if (this.ego && this.ego.auto) { this._focusArrange(); return; }
    const items = this.items, dir = this._dir(), mode = this.opt.layout, a = this._area();
    const aspect = clamp(a.w / Math.max(1, a.h), 0.4, 4);
    const dl = this._structLinks();
    const sig = hash32([mode, dir, this.opt.shape, Math.round(aspect * 4), items.map((i) => i.key + ':' + Math.round(i.w) + 'x' + Math.round(i.h) + ':' + i.path.join('/')).join('|'), dl.map((l) => l.a + '>' + l.b).join(',')].join('#'));
    let res = this._arr;
    if (res && res.sig === sig) { for (const it of items) { const p = res.pos.get(it.key); if (p) { it.x = p.x; it.y = p.y; } } }
    else {
      const r = arrange(items, dl, { mode, dir, aspect });
      res = this._arr = { sig, pos: new Map(items.map((it) => [it.key, { x: it.x, y: it.y }])), rects: r.rects, routes: r.routes };
    }
    this.layout.setStatic(res.rects); this.routes = res.routes;
    this._arrDir = dir; this._arrAspect = aspect; this.posVer++;
    if (this.pendingFit) this._settled();
  }
  // the edge between two items as a right-angled polyline (world units), cached for the current positions
  _route(e) {
    const key = this.posVer + this.opt.shape; if (e._rv === key && e._poly) return e._poly;
    let pts = this.routes && this.routes.get(e.a + '>' + e.b);
    if (!pts) {
      const A = this.items[e.a], B = this.items[e.b], ahw = A.w / 2, ahh = A.h / 2, bhw = B.w / 2, bhh = B.h / 2, dx = B.x - A.x, dy = B.y - A.y;
      if (Math.abs(dx) / (ahw + bhw + 1) >= Math.abs(dy) / (ahh + bhh + 1)) {
        const sx = dx >= 0 ? 1 : -1, x0 = A.x + sx * ahw, x1 = B.x - sx * bhw, xm = (x0 + x1) / 2 + (e.off || 0) * 60;
        pts = Math.abs(A.y - B.y) < 1 ? [[x0, A.y], [x1, B.y]] : [[x0, A.y], [xm, A.y], [xm, B.y], [x1, B.y]];
      } else {
        const sy = dy >= 0 ? 1 : -1, y0 = A.y + sy * ahh, y1 = B.y - sy * bhh, ym = (y0 + y1) / 2 + (e.off || 0) * 60;
        pts = Math.abs(A.x - B.x) < 1 ? [[A.x, y0], [B.x, y1]] : [[A.x, y0], [A.x, ym], [B.x, ym], [B.x, y1]];
      }
    }
    e._poly = pts; e._rv = key; return pts;
  }
  _relayout() {
    clearTimeout(this._rlT);
    this._rlT = setTimeout(() => { if (this.dead) return; this.enqueue(() => { if (!this.items.length) return; this._savePos(); this._scene({ alpha: 0.5 }); this.fit(true); }); }, 140);
  }
  async _ensureSysMap() {
    const g = this.groupings.find((x) => x.id === 'system'); if (!g || this.avail.get('system') === false || this.sysMap) return;
    const a = await this._assign(g, 0); this.sysMap = new Map([...a].map(([n, v]) => [n, v.k]));
  }
  getOptions() { return { ...this.opt }; }
  setOptions(o) {
    return this.enqueue(async () => {
      const prev = this.opt, next = normDisplay(o, prev), changed = Object.keys(next).filter((k) => next[k] !== prev[k]);
      if (!changed.length) return this.getOptions();
      const focusChange = changed.includes('focus');
      if (focusChange && prev.focus === 0 && o.edgeLabels === undefined) { this._labelsBefore = next.edgeLabels; next.edgeLabels = true; }
      if (focusChange && next.focus === 0 && this._labelsBefore !== undefined && o.edgeLabels === undefined) { next.edgeLabels = this._labelsBefore; this._labelsBefore = undefined; }
      this.opt = next;
      if (changed.includes('toolbarMin')) this._applyBar();
      if (changed.includes('minLegend') || changed.includes('minCard')) { this.min.legend = next.minLegend; this.min.card = next.minCard; this._applyMin(); }
      if (focusChange) this.selFocus.value = String(next.focus);
      if (next.colorBy === 'system') await this._ensureSysMap();
      if (focusChange && this.items.length) {
        if (prev.focus === 0 && !this._viewBefore) this._viewBefore = { ...this.view };
        this._savePos(); this._scene({ alpha: 0.9, prerun: true });
        if (this.focusActive) this.fit(true); else if (next.focus === 0 && this._viewBefore) { this._animate(this._viewBefore, 400); this._viewBefore = null; }
      } else if (this.items.length && changed.some((k) => k === 'shape' || k === 'layout' || k === 'sizeByDegree' || (k === 'nodeArt' && (next.shape === 'box' || prev.nodeArt === 'none' || next.nodeArt === 'none')) || (k === 'direction' && next.layout !== 'force'))) { this._savePos(); this._scene({ alpha: 0.9, prerun: true }); this.fit(true); }
      else { for (const e of this.edges) e._rv = null; if (changed.includes('nodeArt')) this._artVer++; if (changed.includes('flowAnim')) this._applyFlow(); if (this.legend) this._renderLegend(); this.requestDraw(); }
      this._fillDisp(); this._emit('options', this.getOptions()); return this.getOptions();
    });
  }

  _ranks() {
    this.ranks = null; if (this.flow < 0) return;
    const S = this.store, links = [], seen = new Set();
    for (const e of S.edges) { if (e.p !== this.flow) continue; const a = this.owner[e.s], b = this.owner[e.o]; if (a < 0 || b < 0 || a === b) continue; const k = a + ',' + b; if (!seen.has(k)) { seen.add(k); links.push({ a, b }); } }
    if (!links.length) return;
    const r = flowRanks(this.items.length, links); let mx = 0; for (const x of r) if (x != null && x > mx) mx = x;
    this.items.forEach((it, i) => { it.noflow = r[i] == null; if (r[i] == null) r[i] = mx + 1; });
    this.ranks = r;
  }

  _edges() {
    const S = this.store, items = this.items, owner = this.owner, agg = new Map(); this.edges = [];
    for (const it of items) it.internal = 0;
    const selId = this.sel && this.sel.type === 'node' ? this.sel.id : -1;
    for (const e of S.edges) {
      if (!this.enabled.has(e.p) || e.s === selId || e.o === selId || (this.flow >= 0 && e.p !== this.flow)) continue;
      const a = owner[e.s], b = owner[e.o]; if (a < 0 || b < 0) continue;
      if (a === b) { items[a].internal++; continue; }
      const both = items[a].kind === 'node' && items[b].kind === 'node'; const P = S.preds[e.p];
      const key = a + '>' + b + (both ? '#' + e.p : '~' + P.fam);
      let x = agg.get(key); if (!x) { x = { a, b, n: 0, preds: new Map(), fam: P.fam, color: P.color, both, sel: false, p: both ? e.p : -1 }; agg.set(key, x); }
      x.n++; x.preds.set(e.p, (x.preds.get(e.p) || 0) + 1);
    }
    if (selId >= 0) {
      for (const list of [S.out[selId], S.inn[selId]]) for (const ei of list) {
        const e = S.edges[ei]; const a = owner[e.s], b = owner[e.o]; if (a < 0 || b < 0) continue;
        if (a === b) { if (items[a].kind === 'cluster') items[a].internal++; continue; }
        const P = S.preds[e.p]; const key = 's' + a + '>' + b + '#' + e.p;
        let x = agg.get(key); if (!x) { x = { a, b, n: 0, preds: new Map(), fam: P.fam, color: P.color, both: false, sel: true, p: e.p }; agg.set(key, x); }
        x.n++; x.preds.set(e.p, (x.preds.get(e.p) || 0) + 1);
      }
    }
    this.edges = [...agg.values()];
    const pair = new Map();
    for (const e of this.edges) { const k = e.a < e.b ? e.a + ',' + e.b : e.b + ',' + e.a; let l = pair.get(k); if (!l) pair.set(k, l = []); l.push(e); }
    for (const l of pair.values()) l.forEach((e, i) => { e.off = (i - (l.length - 1) / 2) * 0.22; });
  }

  _egoNodes() {
    const S = this.store, ego = this.ego, seen = new Set([ego.id]); let front = [ego.id]; const order = [ego.id];
    for (let hop = 0; hop < ego.hops; hop++) {
      const next = [];
      for (const u of front) for (const list of [S.out[u], S.inn[u]]) for (const ei of list) {
        const e = S.edges[ei]; if (!this.enabled.has(e.p) && hop > 0) continue; const v = e.s === u ? e.o : e.s;
        if (seen.has(v) || !this.universe[v] || order.length >= 300) continue; seen.add(v); order.push(v); next.push(v);
      }
      front = next;
    }
    return order;
  }

  // ----- tree operations (all async, queued) -----
  async _expandCluster(c, o = {}) {
    if (c.expanded) return; await this._children(c);
    this._savePos(); c.expanded = true; this.expandOrder.push(c.id);
    this._emit('expand', { id: c.id, label: c.label, count: c.members.length });
    if (!o.quiet) { this.pendingFit = c.id; this._scene({ alpha: 0.75 }); }
  }
  _collapseCluster(c, o = {}) {
    if (!c.expanded) return;
    this._savePos();
    const g = this.layout.group('g:' + c.id); if (g) this.posCache.set('c:' + c.id, { x: g.x, y: g.y, r: this._clusterR(c.members.length) });
    const kill = (x) => { if (x.expanded) { x.expanded = false; this.expandOrder = this.expandOrder.filter((i) => i !== x.id); } if (x.children) x.children.forEach(kill); };
    kill(c);
    this._emit('collapse', { id: c.id, label: c.label });
    if (!o.quiet) this._scene({ alpha: 0.6 });
  }
  expand(id) { return this.enqueue(async () => { const c = this.byId.get(id); if (c) await this._expandCluster(c); }); }
  // expand a cluster and everything below it down to nodes, as long as at most maxNodes nodes would show
  expandAll(id, maxNodes = 600) {
    return this.enqueue(async () => {
      const c = this.byId.get(id); if (!c) return; let nodes = this.items.filter((i) => i.kind === 'node').length; const q = [c];
      while (q.length) {
        const x = q.shift(); if (!x.expanded) { await this._children(x); if (nodes + x.members.length > maxNodes && x !== c && !x.children) continue; await this._expandCluster(x, { quiet: true }); }
        if (x.children) { for (const ch of x.children) q.push(ch); } else nodes += x.members.length;
      }
      this.pendingFit = c.id; this._scene({ alpha: 0.9 });
    });
  }
  collapse(id) { return this.enqueue(() => { const c = this.byId.get(id); if (c) this._collapseCluster(c); }); }
  collapseAll() {
    return this.enqueue(() => {
      this._savePos(); this.ego = null; this.pulled.clear();
      for (const c of this.roots) { const g = this.layout.group('g:' + c.id); if (g) this.posCache.set('c:' + c.id, { x: g.x, y: g.y, r: this._clusterR(c.members.length) }); }
      const kill = (x) => { x.expanded = false; if (x.children) x.children.forEach(kill); };
      this.roots.forEach(kill); this.expandOrder = [];
      this._scene({ alpha: 0.8 }); this.fit(true);
    });
  }
  // the path of cluster ids from the top to the last expanded cluster
  _path() {
    const last = this.expandOrder.length ? this.byId.get(this.expandOrder[this.expandOrder.length - 1]) : null;
    return last ? this._ancestors(last).filter((c) => c.expanded) : [];
  }
  _crumbTo(c) { // collapse everything under c, keep c expanded; null = all
    return this.enqueue(() => {
      if (!c) { this.roots.forEach((r) => this._collapseCluster(r, { quiet: true })); this._scene({ alpha: 0.7 }); this.fit(true); return; }
      if (c.children) c.children.forEach((x) => this._collapseCluster(x, { quiet: true }));
      this.expandOrder = this.expandOrder.filter((i) => !this.byId.get(i) || this._ancestors(this.byId.get(i)).some((a) => a === c) === false || i === c.id);
      this.pendingFit = c.id; this._scene({ alpha: 0.6 });
    });
  }

  // reveal a node: expand the cluster items that contain it until it is an item itself
  async _reveal(id) {
    if (this.ego) { if (this.owner[id] < 0 || this.items[this.owner[id]].kind !== 'node') { this.ego = null; this._scene({ alpha: 0.7 }); } }
    for (let guard = 0; guard < 12; guard++) {
      const i = this.owner[id]; if (i >= 0 && this.items[i].kind === 'node') return true;
      if (i < 0) return false;
      const c = this.items[i].cluster; await this._expandCluster(c);
    }
    return false;
  }
  focus(iri) {
    if (iri == null) return this.select(null);
    return this.enqueue(async () => {
      const id = this.store.nodeId(iri); if (id < 0 || !this.universe[id]) return false;
      if (this.opt.focus > 0) { this._setSel({ type: 'node', id }, true); if (this.focusActive) this.fit(true); return true; }
      const ok = await this._reveal(id); this._setSel({ type: 'node', id }, true);
      const it = this.items[this.owner[id]];
      if (ok && it) { this._centerOn(it.key, Math.max(this.view.k, 1.5)); }
      return ok;
    });
  }
  select(iri) { if (iri == null) { this._setSel(null, false); return Promise.resolve(true); } return this.focus(iri); }
  expandNeighbours(iri) {
    return this.enqueue(async () => {
      const id = iri ? this.store.nodeId(iri) : this.sel && this.sel.type === 'node' ? this.sel.id : -1; if (id < 0) return;
      if (this.owner[id] < 0 || this.items[this.owner[id]].kind !== 'node') await this._reveal(id);
      const S = this.store, nb = new Set();
      for (const list of [S.out[id], S.inn[id]]) for (const ei of list) { const e = S.edges[ei]; const v = e.s === id ? e.o : e.s; if (v !== id && this.universe[v]) nb.add(v); }
      this._savePos();
      let n = 0; for (const v of [...nb].sort((a, b) => a - b)) { if (n >= 60) break; const it = this.items[this.owner[v]]; if (it && it.kind === 'node') continue; this.pulled.set(v, id); n++; }
      this._scene({ alpha: 0.8 });
    });
  }
  egoView(iri, hops) {
    return this.enqueue(() => {
      const id = this.store.nodeId(iri); if (id < 0) return; this._savePos(); this.ego = { id, hops: hops === 2 ? 2 : 1 };
      this._setSel({ type: 'node', id }, true); this._scene({ alpha: 1, prerun: true }); this.fit(true);
    });
  }
  exitEgo() { return this.enqueue(() => { if (!this.ego) return; this._savePos(); this.ego = null; this._scene({ alpha: 0.7 }); this.fit(true); }); }

  setGrouping(id) {
    return this.enqueue(async () => {
      const g = this.groupings.find((x) => x.id === id); if (!g || this.avail.get(id) === false) return false;
      this.grp = g; this.selGroup.value = id; this.ego = null; this.pulled.clear(); this.posCache.clear(); this.layout = new Layout();
      await this._buildRoots(); this._scene({ initial: true }); this.fit(false); this._emit('grouping', { id }); return true;
    });
  }
  setFilter(f = {}) {
    return this.enqueue(async () => {
      const S = this.store; let rebuild = false;
      if ('predicates' in f) {
        this.enabled = new Set(f.predicates == null ? S.preds.map((p, i) => (p.on ? i : -1)).filter((i) => i >= 0) : f.predicates.map((p) => S.predIdx.get(p)).filter((i) => i !== undefined));
        if (this.flow >= 0 && !this.enabled.has(this.flow)) this.flow = -1; this._fillFlow(); this._fillPop();
      }
      if ('classes' in f) { this.filter.classes = f.classes && f.classes.length ? new Set(f.classes) : null; rebuild = true; }
      if ('text' in f) { this.filter.text = String(f.text || '').trim().toLowerCase(); rebuild = true; }
      if (rebuild) {
        const { classes, text } = this.filter;
        for (let i = 0; i < S.n; i++) this.universe[i] = !(this._hidden && this._hidden.has(i)) && (!classes || S.types[i].some((t) => classes.has(t))) && (!text || S.sidx[i].includes(text) || S.iri[i].toLowerCase().includes(text)) ? 1 : 0;
        this.pulled.clear(); this.posCache.clear(); this.layout = new Layout(); this.ego = null;
        await this._buildRoots(); this._scene({ initial: true }); this.fit(false);
      } else { this._savePos(); this._scene({ alpha: 0.5 }); }
    });
  }
  setFlow(iri) {
    return this.enqueue(() => {
      const p = iri ? this.store.predIdx.get(iri) : undefined; this.flow = p === undefined ? -1 : p;
      if (this.flow >= 0) this.enabled.add(this.flow);
      this.selFlow.value = this.flow >= 0 ? iri : ''; this._savePos(); this._scene({ alpha: 1, prerun: true }); this.fit(true);
    });
  }
  highlight(iris) { this.hl = new Set((iris || []).map((i) => this.store.nodeId(i)).filter((i) => i >= 0)); this._renderUi(); this.requestDraw(); return Promise.resolve(); }
  setList(on) { this.listMode = !!on; this.btnList.setAttribute('aria-pressed', String(this.listMode)); this._renderUi(); this.requestDraw(); return Promise.resolve(); }
  updateStates() { this._artVer++; this.requestDraw(); }
  // the supply state of every feeds / from / to edge as options.flowOf says it, counted per pair of items (supplier > consumer)
  _buildFlow() {
    const fo = this.o.flowOf, S = this.store; this.flowMap = null;
    if (!fo || !this.opt.flowAnim || !this.owner || !S.edges) return;
    const m = new Map(), owner = this.owner;
    for (const e of S.edges) {
      const L = S.preds[e.p].local; if (L !== 'feeds' && L !== 'from' && L !== 'to') continue;
      let r = null; try { r = fo(S.iri[e.s], L, S.iri[e.o]); } catch { r = null; } if (!r) continue;
      const a = owner[L === 'from' ? e.o : e.s], b = owner[L === 'from' ? e.s : e.o]; if (a < 0 || b < 0 || a === b) continue;
      const k = a + '>' + b; let x = m.get(k); if (!x) m.set(k, x = { flow: 0, idle: 0, cut: 0, boundary: 0, color: null });
      x[r.state]++; if (r.boundary) x.boundary++; if (r.state === 'flow' && !x.color) x.color = r.color || null;
    }
    this.flowMap = m;
  }
  _applyFlow() {
    this._buildFlow(); const S = this.store; let edges = 0, flowing = 0, cut = 0;
    for (const e of this.edges) {
      e._fl = null; if (!this.flowMap || e.stub) continue;
      if (e.p >= 0 ? !/^(feeds|from|to)$/.test(S.preds[e.p].local) : e.fam !== 'flow') continue;
      let x = this.flowMap.get(e.a + '>' + e.b), back = false; const y = this.flowMap.get(e.b + '>' + e.a);
      if (y && (!x || y.flow > x.flow)) { x = y; back = true; }
      if (!x) continue;
      e._fl = { ...x, back }; edges++; if (x.flow) flowing++; else if (x.cut && !x.idle) cut++;
    }
    this.flowAny = flowing > 0; this._flowCounts = { edges, flowing, cut };
  }
  updateFlows() { if (!this.items || !this.items.length) return; this._applyFlow(); if (this.legend) this._renderLegend(); this.requestDraw(); }
  refresh() {
    return this.enqueue(async () => {
      const keep = [...this.expandOrder], sel = this.sel && this.sel.type === 'node' ? this.store.iri[this.sel.id] : null;
      await this.store.load(this.o.labelOf); this.assignCache.clear(); this.attrCache.clear();
      const S = this.store; this.enabled = new Set([...this.enabled].map((p) => p).filter((p) => p < S.preds.length));
      this.enabled = new Set(S.preds.map((p, i) => (p.on ? i : -1)).filter((i) => i >= 0));
      this.universe = new Uint8Array(S.n).fill(1); this.pulled.clear(); this.posCache.clear(); this.layout = new Layout();
      await this._buildRoots(); this._fillFlow(); this._fillPop();
      for (const id of keep) { const c = this.byId.get(id); if (c) await this._expandCluster(c, { quiet: true }); }
      this.sel = null; this._scene({ initial: true }); this.fit(false);
      if (sel) { const id = S.nodeId(sel); if (id >= 0) this._setSel({ type: 'node', id }, true); }
    });
  }
  clusterMembers(id) { const c = this.byId.get(id); return c ? c.members.map((m) => this.store.iri[m]) : []; }
  search(text) {
    const S = this.store; const t = String(text || '').trim().toLowerCase(); if (!t || !S.sidx) return [];
    const toks = t.split(/\s+/), hits = [];
    for (let i = 0; i < S.n; i++) {
      if (!this.universe[i]) continue; const s = S.sidx[i]; let sc = 0, ok = true;
      for (const k of toks) { const j = s.indexOf(k); if (j < 0) { ok = false; break; } sc += j === 0 ? 3 : s[j - 1] === ' ' || s[j - 1] === '-' || s[j - 1] === '_' ? 2 : 1; }
      if (ok) hits.push([sc, i]);
    }
    hits.sort((a, b) => b[0] - a[0] || S.display[a[1]].length - S.display[b[1]].length || a[1] - b[1]);
    return hits.slice(0, 40).map(([, i]) => ({ iri: S.iri[i], label: S.display[i], type: short(S.primary[i]) }));
  }

  // ----- events -----
  on(ev, fn) { let l = this.sub.get(ev); if (!l) this.sub.set(ev, l = new Set()); l.add(fn); return () => l.delete(fn); }
  _emit(ev, p) { const l = this.sub.get(ev); if (l) for (const f of [...l]) { try { f(p); } catch (e) { console.error(e); } } }
  _setSel(sel, fromApi) {
    const same = (!sel && !this.sel) || (sel && this.sel && sel.type === this.sel.type && sel.id === this.sel.id);
    this.sel = sel; const iri = sel && sel.type === 'node' ? this.store.iri[sel.id] : null;
    if (!same) { this._savePos(); this._scene({ alpha: 0.35 }); }
    this._card();
    if (!same && (sel === null || sel.type === 'node')) { this._emit('select', iri); if (this.o.onSelect) { try { this.o.onSelect(iri); } catch (e) { console.error(e); } } }
    this.requestDraw();
  }
  _setHover(it) {
    const k = it ? it.key : null; if (k === this.hover) return; this.hover = k;
    this.canvas.classList.toggle('over', !!it);
    if (this.o.onHover) { try { this.o.onHover(it && it.kind === 'node' ? this.store.iri[it.id] : null); } catch (e) { console.error(e); } }
    this.requestDraw();
  }

  // ----- rendering loop -----
  requestDraw() { if (!this.raf && !this.dead) this.raf = requestAnimationFrame((t) => this._frame(t)); }
  _frame(ts) {
    this.raf = 0; if (this.dead) return;
    let busy = false;
    if (this.anim) {
      const a = this.anim; const t = clamp((ts - a.t0) / a.dur, 0, 1), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      let to = a.to; if (a.follow) { const it = this.layout._pos.get(a.follow); if (it) to = this._viewFor(it.x, it.y, a.to.k); }
      this.view = { x: a.from.x + (to.x - a.from.x) * e, y: a.from.y + (to.y - a.from.y) * e, k: a.from.k + (to.k - a.from.k) * e };
      if (t >= 1) this.anim = null; else busy = true;
    }
    if (this.layout.alpha > 0) {
      for (let i = 0; i < 2; i++) { this.stepCount++; if (!this.layout.step()) break; }
      this.posVer++;
      if (this.layout.active) busy = true; else this._settled();
    }
    if (this._flowRunning()) { if (!busy && ts - this._flT < 30) { this.requestDraw(); return; } this._flT = ts; busy = true; }   // the supply flow: about 30 frames/s
    const t0 = performance.now(); this._draw(); this.drawMs = this.drawMs ? this.drawMs * 0.9 + (performance.now() - t0) * 0.1 : performance.now() - t0; this.frames++;
    if (busy) this.requestDraw();
  }
  _flowRunning() { return !!(this.opt.flowAnim && this.flowAny && !this.rm.matches && !document.hidden && !this.dead && !this.listMode && this.root.offsetParent !== null); }
  _settled() {
    if (this.pendingFit) {
      const id = this.pendingFit; this.pendingFit = null; const g = this.layout.group('g:' + id);
      if (g) { const b = g.rect ? { ...g.rect } : { x0: g.x - g.r, y0: g.y - g.r, x1: g.x + g.r, y1: g.y + g.r }; const v = this._viewForBounds(b, 0.9, 3); const sw = (g.r * 2 * this.view.k) / Math.min(this.W, this.H);
        const out = this._outside(b); if (out || sw < 0.4) this._animate(v, 450); }
    }
    else if (this.refit) { this.refit = false; const b = this.layout.bounds(); if (b) this._animate(this._viewForBounds(b), 400); }
    this.requestDraw();
  }
  // the part of the canvas not covered by the side card
  _applyBar() { const m = !!this.opt.toolbarMin; this.bar.classList.toggle('min', m); this.btnBar.setAttribute('aria-expanded', String(!m)); this.btnBar.textContent = m ? t('Options ▸') : t('Options'); }
  _ph(kind, title) { return h('div', { class: 'gv-ph' }, h('span', null, title), h('button', { type: 'button', class: 'gv-min', 'aria-expanded': 'true', 'aria-label': t('Minimise {name}', { name: title }), title: t('Minimise'), onclick: () => this._setMin(kind, true) }, '–')); }
  _setMin(kind, on) {
    this.min[kind] = on; this._applyMin();
    if (kind === 'legend') this.setOptions({ minLegend: on }); else if (kind === 'card') this.setOptions({ minCard: on });
    if (!on) { const el = { legend: this.legend, edges: this.pop, display: this.disp, card: this.cardEl }[kind]; const b = el && el.querySelector('.gv-min'); if (b) b.focus(); }
  }
  // a minimised panel is hidden and leaves a small labelled chip in the corner
  _applyMin() {
    const P = { legend: [this.legend, t('Legend')], edges: [this.pop, t('Edges')], display: [this.disp, t('Display')], card: [this.cardEl, t('Details')] }, chips = [];
    for (const [k, [el, name]] of Object.entries(P)) { if (!el) continue; el.hidden = !!this.min[k]; if (this.min[k]) chips.push(h('button', { type: 'button', class: 'gv-chip', 'aria-expanded': 'false', 'aria-label': t('Show {name}', { name }), onclick: () => this._setMin(k, false) }, name + ' +')); }
    this.chipBox.replaceChildren(...chips); this.root.toggleAttribute('data-chips', chips.length > 0);
    if (this.cardEl) { if (this.cardEl.hidden) this.root.removeAttribute('data-card'); else this.root.setAttribute('data-card', ''); }
  }
  _area() {
    const c = this.cardEl && !this.cardEl.hidden ? this.cardEl : null; let w = this.W, h = this.H;
    if (c) { if (this.root.hasAttribute('data-narrow')) h = Math.max(60, h - c.offsetHeight - 8); else w = Math.max(120, w - 262); }
    return { w, h };
  }
  _outside(b) { const v = this.view, m = 8, a = this._area(); return b.x0 * v.k + v.x < m || b.y0 * v.k + v.y < m || b.x1 * v.k + v.x > a.w - m || b.y1 * v.k + v.y > a.h - m; }
  _viewFor(x, y, k) { const a = this._area(); return { x: a.w / 2 - x * k, y: a.h / 2 - y * k, k }; }
  _viewForBounds(b, fill = 0.88, maxK = 2.2) {
    const a = this._area(); const w = Math.max(b.x1 - b.x0, 40), hh = Math.max(b.y1 - b.y0, 40);
    const k = clamp(Math.min((a.w * fill - 24) / w, (a.h * fill - 34) / hh), 0.05, maxK);
    return { x: a.w / 2 - ((b.x0 + b.x1) / 2) * k, y: a.h / 2 - ((b.y0 + b.y1) / 2) * k - 6, k };
  }
  _animate(to, dur, follow) { if (!dur) { this.view = to; this.anim = null; this.requestDraw(); return; } this.anim = { t0: performance.now(), dur, from: { ...this.view }, to, follow }; this.requestDraw(); }
  _centerOn(key, k) { const it = this.layout._pos.get(key); if (!it) return; this._animate(this._viewFor(it.x, it.y, k), 500, key); }
  fit(animate) {
    if (!this.W) return; const b = this.layout.bounds(); if (!b) return;
    const to = this._viewForBounds(b); this.anim = null; this.refit = !this._static(); if (animate) this._animate(to, 400); else { this.view = to; this.requestDraw(); }
  }
  resize() {
    const r = this.main.getBoundingClientRect(); const W = Math.max(1, Math.round(r.width)), H = Math.max(1, Math.round(r.height));
    const dpr = Math.min(2.5, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);
    this.root.toggleAttribute('data-narrow', W < 560);
    if (W === this.W && H === this.H && dpr === this.dpr) return;
    const first = !this.W || this.W < 60 || this.H < 60; const dW = W - this.W, dH = H - this.H;
    if (!first && this.W) {
      this.view = { ...this.view, x: this.view.x + dW / 2, y: this.view.y + dH / 2 };
      if (this.anim) { const sh = (v) => ({ ...v, x: v.x + dW / 2, y: v.y + dH / 2 }); this.anim = { ...this.anim, from: sh(this.anim.from), to: sh(this.anim.to) }; }   // keep the move going, shifted with the area
    }
    this.W = W; this.H = H; this.dpr = dpr;
    this.canvas.width = Math.round(W * dpr); this.canvas.height = Math.round(H * dpr);
    if (first && this.items.length) this.fit(false);
    else if (this.items.length && this.dpr) {
      // a different shape of the area (docked as a tall column, the bottom panel maximised): lay out again for it
      const a = this._area(), asp = clamp(a.w / Math.max(1, a.h), 0.4, 4);
      if (this._static()) { if (this._dir() !== this._arrDir || Math.abs(Math.log(asp / (this._arrAspect || asp))) > 0.3) this._relayout(); }
      else if (Math.abs(Math.log(asp / (this._aspect || asp))) > 0.35) { this._aspect = asp; this.layout.aspect = clamp(asp, 0.6, 4); this.layout.wake(0.5); this.refit = true; }
    }
    this.requestDraw();
  }
}

Object.assign(GraphView.prototype, {
  _topKeyOf(id) {
    if (!this.topMap) { this.topMap = new Map(); for (const c of this.roots) for (const m of c.members) this.topMap.set(m, c.key); }
    return this.topMap.get(id) || this.store.primary[id];
  },
  _itemColor(it) {
    const S = this.store, mode = this.opt.colorBy;
    if (it.kind === 'cluster' && it.cluster.stub) return this._T.dim;
    if (mode === 'class') {
      if (it.kind === 'node') return this._colorKey(S.primary[it.id], null);
      const c = it.cluster; return this._colorKey(this.grp.levels[c.level] && this.grp.levels[c.level].type === 'class' ? c.key : S.primary[c.members[0]], null);
    }
    if (mode === 'state') { const st = it.kind === 'node' ? this._stateOf(it) : null; return st ? st.color : this._T.dim; }
    if (mode === 'system' && this.sysMap) {
      const id = it.kind === 'node' ? it.id : it.cluster.members[0], ov = it.kind === 'node' && this.o.colorOf && this.o.colorOf(S.iri[id]);
      if (ov) return ov; const k = this.sysMap.get(id); return k !== undefined ? this._colorKey('sys:' + k, null) : this._T.dim;
    }
    if (it.kind === 'node') { const ov = this.o.colorOf && this.o.colorOf(S.iri[it.id]); if (ov) return ov; }
    else { const ov = this.o.colorOf && this.o.colorOf(it.cluster.key); if (ov) return ov; }
    return this._colorKey(it.top, null);
  },
  _stateOf(it) { if (it.kind !== 'node' || !this.o.stateOf) return null; try { return this.o.stateOf(this.store.iri[it.id]) || null; } catch { return null; } },
  _selIdx() {
    if (!this.sel) return -1;
    if (this.sel.type === 'node') return this.owner ? this.owner[this.sel.id] : -1;
    return this.items.findIndex((i) => i.key === 'c:' + this.sel.id);
  },
  _neighbourSet(idx) { const s = new Set([idx]); for (const e of this.edges) { if (e.a === idx) s.add(e.b); else if (e.b === idx) s.add(e.a); } return s; },

  // dots that travel along a polyline (screen pixels) from its start to its end, or the other way when fl.back; constant speed.
  // Reuses one segment buffer (no allocation per frame); u (0..1) is the zoom factor: the dots shrink and thin out when zoomed out.
  _dots(ctx, P, fl, color, ring, u) {
    const m = P ? P.length : 0; if (m < 2) return;
    const seg = this._seg || (this._seg = []); let L = 0;
    for (let i = 1; i < m; i++) { const a = P[i - 1], b = P[i], d = Math.hypot(b[0] - a[0], b[1] - a[1]); seg[i - 1] = d; L += d; }
    if (L < 16) return;
    const back = !!fl.back, n = fl.flow, sz = 0.55 + 0.45 * u;
    const spacing = clamp(30 - 3 * Math.log2(n + 1), 14, 30) * (1 + (1 - u) * 0.9), r = (2.0 + Math.min(1.4, Math.log2(n) * 0.4)) * sz;
    const off = this.rm.matches ? spacing / 2 : (performance.now() * 0.06) % spacing;
    ctx.globalAlpha = 1; ctx.fillStyle = fl.color || color; ctx.strokeStyle = ring; ctx.lineWidth = 0.6 + 0.4 * sz;
    let i = 0, acc = 0;
    for (let d = off; d < L; d += spacing) {
      while (i < m - 2 && acc + seg[back ? m - 2 - i : i] < d) { acc += seg[back ? m - 2 - i : i]; i++; }
      const si = back ? m - 2 - i : i, a = back ? P[si + 1] : P[si], b = back ? P[si] : P[si + 1], sl = seg[si];
      const q = sl ? (d - acc) / sl : 0, x = a[0] + (b[0] - a[0]) * q, y = a[1] + (b[1] - a[1]) * q;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill(); ctx.stroke();
    }
  },
  // the outline of an item's shape around a screen centre (a circle, a rounded box or a small square), grown by pad
  _shapePath(ctx, it, cx, cy, pad) {
    ctx.beginPath();
    if (it.shape === 'circle') { ctx.arc(cx, cy, it._rs + pad, 0, TAU); return; }
    const hw = it._sw / 2 + pad, hh = it._sh / 2 + pad, r = Math.min(it.shape === 'box' ? 6 * clamp(this.view.k, 0.5, 1.4) : 2.5, hh, hw);
    if (ctx.roundRect) ctx.roundRect(cx - hw, cy - hh, hw * 2, hh * 2, r); else ctx.rect(cx - hw, cy - hh, hw * 2, hh * 2);
  },
  // an edge colour that recedes: the family colour mixed toward the theme's neutral tone (cached)
  _mute(color) {
    const key = this.theme + this.opt.edgeStrength + color, c = this._muteC || (this._muteC = new Map()); let v = c.get(key); if (v !== undefined) return v;
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color); v = color;
    if (m) {
      const x = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1], rgb = [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16));
      const tone = [0, 2, 4].map((i) => parseInt(this._T.tone.slice(1 + i, 3 + i), 16)), s = EDGE_STRENGTH[this.opt.edgeStrength] || EDGE_STRENGTH.subtle, mix = clamp(s.mix + (this.theme === 'light' ? 0.18 : 0), 0, 0.9);
      v = `rgb(${rgb.map((q, i) => Math.round(q * (1 - mix) + tone[i] * mix)).join(',')})`;
    }
    c.set(key, v); return v;
  },

  // ----- icons and thumbnails (options.art: {paths, iconOf, clusterIconOf, thumbOf, nameOf}) -----
  _artOn() { return this.opt.nodeArt !== 'none' && !!(this.o.art && this.o.art.paths); },
  _p2d(key) {
    const P = this.o.art && this.o.art.paths; if (!P || typeof Path2D !== 'function') return null;
    let p = ART_P2D.get(P[key]); if (p !== undefined) return p; p = null; const src = P[key];
    if (src) {
      p = new Path2D();
      for (const m of src.matchAll(/<(path|rect|circle)\b([^>]*)>/g)) {
        const a = {}; for (const x of m[2].matchAll(/([\w-]+)="([^"]*)"/g)) a[x[1]] = x[2];
        if (m[1] === 'path') p.addPath(new Path2D(a.d || ''));
        else if (m[1] === 'rect') { const rx = +(a.rx || 0); if (rx && p.roundRect) p.roundRect(+a.x, +a.y, +a.width, +a.height, rx); else p.rect(+a.x, +a.y, +a.width, +a.height); }
        else { p.moveTo(+a.cx + +a.r, +a.cy); p.arc(+a.cx, +a.cy, +a.r, 0, TAU); }
      }
    }
    ART_P2D.set(src, p); return p;
  },
  // what an item shows: {icon: key|null, thumb: {image?, color?, plan?}|null}; asked once per scene (_artVer)
  _artOf(it) {
    if (it._artV === this._artVer) return it._art;
    const A = this.o.art, S = this.store; let a = { icon: null, thumb: null };
    if (A) {
      try {
        const thumb = this.opt.nodeArt === 'thumbnail' && A.thumbOf;
        if (it.kind === 'node') {
          const iri = S.iri[it.id], info = { kind: 'node', type: S.primary[it.id], grouping: this.grp && this.grp.id };
          a = { icon: (A.iconOf && A.iconOf(iri, info)) || null, thumb: (thumb && A.thumbOf(iri, info)) || null };
        } else if (it.cluster.stub) a = { icon: 'more', thumb: null };
        else {
          const c = it.cluster, lv = this.grp.levels[c.level] || {}, m0 = c.members[0], iri0 = m0 != null ? S.iri[m0] : null;
          const info = { kind: 'cluster', grouping: this.grp.id, level: c.level, levelType: lv.type || (lv.predicate ? 'predicate' : 'sparql'), key: c.key, label: c.label, type: m0 != null ? S.primary[m0] : null, members: c.members.length };
          const icon = (A.clusterIconOf && A.clusterIconOf(info, iri0)) || (iri0 && A.iconOf && A.iconOf(iri0, { kind: 'node', type: info.type, grouping: info.grouping })) || null;
          a = { icon, thumb: (thumb && A.thumbOf(/^https?:/.test(String(c.key)) ? c.key : null, info)) || null };
        }
      } catch { a = { icon: null, thumb: null }; }
    }
    it._art = a; it._artV = this._artVer; return a;
  },
  _icon(ctx, key, cx, cy, size, color, alpha, halo) {
    const p = this._p2d(key); if (!p || size < 9) return false;
    const sc = size / 24, lw = clamp(size / 11, 1, 1.8) / sc;
    ctx.save(); ctx.translate(cx - size / 2, cy - size / 2); ctx.scale(sc, sc); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (halo) { ctx.globalAlpha = alpha * 0.5; ctx.strokeStyle = halo; ctx.lineWidth = lw + 1.8 / sc; ctx.stroke(p); }
    ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.stroke(p); ctx.restore(); return true;
  },
  // a rounded tile (or a disc) with the thumbnail: an image, a plan outline or a colour; returns true when the icon should go on it
  _tile(ctx, a, cx, cy, s, col, alpha, round) {
    const T = this._T, x = cx - s / 2, y = cy - s / 2, th = a.thumb; let plain = true;
    ctx.save(); ctx.globalAlpha = alpha; ctx.beginPath();
    if (round) ctx.arc(cx, cy, s / 2, 0, TAU); else if (ctx.roundRect) ctx.roundRect(x, y, s, s, Math.max(2, s * 0.22)); else ctx.rect(x, y, s, s);
    ctx.clip();
    if (th && th.image) { try { ctx.drawImage(th.image, x, y, s, s); plain = false; } catch { ctx.fillStyle = th.color || col; ctx.fillRect(x, y, s, s); } }
    else if (th && th.plan && th.plan.length > 2) {
      ctx.fillStyle = T.panel2; ctx.fillRect(x, y, s, s);
      let bb = th._bb; if (!bb) { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const q of th.plan) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); } bb = th._bb = { x0, y0, w: Math.max(1e-6, x1 - x0), h: Math.max(1e-6, y1 - y0) }; }
      const sc = (s - 4) / Math.max(bb.w, bb.h), ox = cx - (bb.w * sc) / 2, oy = cy - (bb.h * sc) / 2;
      ctx.beginPath(); th.plan.forEach((q, i) => { const px = ox + (q[0] - bb.x0) * sc, py = oy + (q[1] - bb.y0) * sc; if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py); }); ctx.closePath();
      ctx.globalAlpha = alpha * 0.45; ctx.fillStyle = th.color || col; ctx.fill(); ctx.globalAlpha = alpha; ctx.strokeStyle = th.color || col; ctx.lineWidth = 1.2; ctx.stroke(); plain = false;
    } else { ctx.fillStyle = (th && th.color) || col; ctx.fillRect(x, y, s, s); }
    ctx.restore();
    ctx.globalAlpha = alpha * 0.55; ctx.strokeStyle = T.ink; ctx.lineWidth = 0.8; ctx.beginPath();
    if (round) ctx.arc(cx, cy, s / 2, 0, TAU); else if (ctx.roundRect) ctx.roundRect(x, y, s, s, Math.max(2, s * 0.22)); else ctx.rect(x, y, s, s);
    ctx.stroke(); ctx.globalAlpha = 1; return plain;
  },
  // the art of an item at a screen centre; returns true when something was drawn. onFill: the item is a coloured disc or square (icon in white)
  _drawArt(ctx, it, cx, cy, size, col, alpha, onFill, round) {
    const a = this._artOf(it); if (!a || (!a.icon && !a.thumb)) return false;
    let done = false;
    if (this.opt.nodeArt === 'thumbnail' && size >= 6) {
      const plain = this._tile(ctx, a, cx, cy, size, col, alpha, round); done = true;
      if (plain && a.icon && size >= 11) this._icon(ctx, a.icon, cx, cy, size * 0.66, '#ffffff', alpha, 'rgba(0,0,0,.7)');
    } else if (a.icon) done = this._icon(ctx, a.icon, cx, cy, size, onFill ? '#ffffff' : this._T.ink, alpha, onFill ? 'rgba(0,0,0,.7)' : null);
    if (done) this._artDrawn++;
    return done;
  },

  // ----- drawing -----
  // order: cluster backgrounds, edges (quiet ones, flowing ones, the selection's, the hovered one), nodes, labels, overlays (group tabs, cut marks, edge labels)
  _draw() {
    const ctx = this.ctx, T = this._T, v = this.view, W = this.W, H = this.H, dpr = this.dpr, items = this.items, S = this.store;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    if (!items.length) return;
    const k = v.k, X = (x) => x * k + v.x, Y = (y) => y * k + v.y; this._artDrawn = 0;
    const hoverIdx = this.hover ? items.findIndex((i) => i.key === this.hover) : -1, selIdx = this._selIdx();
    const focusIdx = hoverIdx >= 0 ? hoverIdx : (this.focusActive ? -1 : selIdx); const focusSet = focusIdx >= 0 ? this._neighbourSet(focusIdx) : null;
    const hlc = new Map(); if (this.hl.size) for (const id of this.hl) { const i = this.owner[id]; if (i >= 0) hlc.set(i, (hlc.get(i) || 0) + 1); }
    ctx.lineJoin = 'round';
    // 1. expanded clusters: the tinted box; the tab with the name is drawn last (overlay)
    const tabs = [], chipsNow = []; this.chips = chipsNow;
    if (this._gsV !== this.posVer || this._gsItems !== items) { this._gs = [...this.layout.groups.values()].filter((g) => g.key).sort((a, b) => a.depth - b.depth); this._gsV = this.posVer; this._gsItems = items; }
    ctx.font = '600 11px ui-sans-serif,system-ui,sans-serif'; ctx.textBaseline = 'middle';
    for (const g of this._gs) {
      const c = this.byId.get(g.key.slice(2)); if (!c) continue; const col = this._colorKey(this._topOf(c).key, null);
      const q = this.layout.rects && this.layout.rects.get(g.key);
      const cx = X(g.x), cy = Y(g.y), r = g.r * k; if (cx + r < 0 || cy + r < 0 || cx - r > W || cy - r > H) continue;
      ctx.beginPath();
      if (q) { const rx = X(q.x0), ry = Y(q.y0), rw = (q.x1 - q.x0) * k, rh = (q.y1 - q.y0) * k; if (ctx.roundRect) ctx.roundRect(rx, ry, rw, rh, Math.min(12, 12 * k)); else ctx.rect(rx, ry, rw, rh); } else ctx.arc(cx, cy, r, 0, 6.2832);
      ctx.globalAlpha = 0.07; ctx.fillStyle = col; ctx.fill();
      ctx.globalAlpha = 0.5; ctx.strokeStyle = col; ctx.lineWidth = 1.2; ctx.setLineDash(DASH_G); ctx.stroke(); ctx.setLineDash(NODASH); ctx.globalAlpha = 1;
      const txt = '▾ ' + trunc(c.label, 26) + ' · ' + c.members.length; const w = ctx.measureText(txt).width + 12, hh = 17;
      let bx = q ? X(q.x0) + 10 : cx - w / 2, by = q ? Y(q.y0) - 1 : cy - r - hh / 2 - 1; if (by < 2) by = clamp(q ? Y(q.y0) + 3 : cy - r + 3, 2, H - hh - 2);
      bx = clamp(bx, 2, Math.max(2, W - w - 2));
      tabs.push({ bx, by, w, hh, txt, col }); chipsNow.push({ x: bx, y: by, w, h: hh, id: c.id });
    }
    // 2. edges: straight, curved or right-angled; the ends sit on the outline of the shape. Quiet, muted and thin when zoomed out
    const style = this.opt.edges, labelQ = [], cutMarks = [], ES = EDGE_STRENGTH[this.opt.edgeStrength] || EDGE_STRENGTH.subtle;
    const u = clamp((Math.log(k) - Math.log(0.3)) / -Math.log(0.3), 0, 1), grow = k > 1 ? clamp(1 + 0.18 * Math.log(k), 1, 1.3) : 1, HAIR = 0.7, flowOn = this.opt.flowAnim;
    const anchor = (it, cx, cy, tx, ty, pad) => {
      let dx = tx - cx, dy = ty - cy; const d = Math.hypot(dx, dy) || 1; dx /= d; dy /= d;
      if (it.shape === 'circle') { const r = Math.max(it.r * k, it.kind === 'node' ? 2.2 : 6) + pad; return [cx + dx * r, cy + dy * r]; }
      const hw = Math.max(it.w * k / 2, it.kind === 'node' ? 2.2 : 6) + pad, hh = Math.max(it.h * k / 2, it.kind === 'node' ? 1.6 : 4) + pad;
      const s = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity); return [cx + dx * s, cy + dy * s];
    };
    const geo = (e) => {
      const A = items[e.a], B = items[e.b]; const ax = X(A.x), ay = Y(A.y), bx = X(B.x), by = Y(B.y);
      let dx = bx - ax, dy = by - ay; const d = Math.hypot(dx, dy) || 1; dx /= d; dy /= d;
      const sgn = e.a < e.b ? 1 : -1; const nx = -dy * sgn, ny = dx * sgn, off = e.off + (style === 'curved' ? 0.2 : 0);
      const cx = (ax + bx) / 2 + nx * off * d, cy = (ay + by) / 2 + ny * off * d;
      const [x0, y0] = anchor(A, ax, ay, cx, cy, 0), [x1, y1] = anchor(B, bx, by, cx, cy, 1);
      const ul = Math.hypot(x1 - cx, y1 - cy) || 1;
      e._g = { x0, y0, cx, cy, x1, y1, ex: (x1 - cx) / ul, ey: (y1 - cy) / ul, len: d }; e._sp = null;
      return e._g;
    };
    // a polyline with rounded corners
    const corner = Math.max(3, Math.min(9, 8 * k));
    const roundPoly = (p) => {
      ctx.beginPath(); ctx.moveTo(p[0][0], p[0][1]);
      for (let i = 1; i < p.length - 1; i++) {
        const a = p[i - 1], b = p[i], c = p[i + 1], r = Math.min(corner, Math.hypot(b[0] - a[0], b[1] - a[1]) / 2, Math.hypot(c[0] - b[0], c[1] - b[1]) / 2);
        ctx.arcTo(b[0], b[1], c[0], c[1], r);
      }
      const l = p[p.length - 1]; ctx.lineTo(l[0], l[1]);
    };
    // pixel alignment of the right-angled runs: an odd number of device pixels is centred on a pixel, an even one on a pixel edge
    const snap = (x, nd) => (nd % 2 ? (Math.floor(x * dpr) + 0.5) / dpr : Math.round(x * dpr) / dpr);
    const drawEdges = (pass) => {
      for (const e of this.edges) {
        const hov = e === this.hoverEdge, fl = flowOn ? e._fl : null, inc = focusIdx >= 0 && (e.a === focusIdx || e.b === focusIdx);
        const ep = hov ? 3 : e.sel || inc ? 2 : fl && fl.flow ? 1 : 0; if (ep !== pass) continue;
        const inFocus = !focusSet || e.sel || (focusSet.has(e.a) && focusSet.has(e.b) && (e.a === focusIdx || e.b === focusIdx));
        const cl = !e.both && !e.sel, strong = hov || e.sel || inc;
        const wd = e.sel ? 1.4 + Math.min(1.6, Math.log2(e.n + 1) * 0.5) : cl ? 0.9 + 1.2 * Math.log10(e.n + 1) : 0.9 + Math.min(1.2, Math.log2(e.n) * 0.45);
        let w = e.sel ? 1.1 + (wd - 1.1) * u : (Math.min(HAIR, wd) + (wd * ES.wm - Math.min(HAIR, wd)) * u); w = Math.min(w * grow, cl || e.sel ? 6 : 3.4);
        if (inc && !e.sel) w = Math.max(w, 1.1 + 0.5 * u);
        if (hov) w = Math.max(w, 1.4) + 1.2;
        let al = strong ? 0.95 : inFocus ? ES.a : 0.06;
        const fstate = fl ? (fl.flow ? 'flow' : fl.cut && !fl.idle ? 'cut' : 'idle') : null;
        if (fstate === 'cut') { if (!strong) al *= 0.7; ctx.setLineDash(DASH_C); } else if (fstate === 'flow' && !strong) { al = Math.min(1, al + 0.12); w += 0.2; }
        ctx.globalAlpha = al; ctx.strokeStyle = strong ? e.color : this._mute(e.color); ctx.lineWidth = w;
        const nd = Math.max(1, Math.round(w * dpr));
        let ex, ey, ux, uy, len, lx, ly, pts;
        if (style === 'orthogonal') {
          const poly = this._route(e); let sp = e._sp;
          if (!sp || e._spP !== this.posVer || e._spX !== v.x || e._spY !== v.y || e._spK !== k || e._spN !== nd || e._spL !== poly.length) {
            if (!sp || sp.length !== poly.length) sp = e._sp = poly.map(() => [0, 0]);
            for (let i = 0; i < poly.length; i++) { sp[i][0] = snap(X(poly[i][0]), nd); sp[i][1] = snap(Y(poly[i][1]), nd); }
            e._spP = this.posVer; e._spX = v.x; e._spY = v.y; e._spK = k; e._spN = nd; e._spL = poly.length;
          }
          e._g = null; roundPoly(sp); ctx.stroke(); pts = sp;
          const m = sp.length; ex = sp[m - 1][0]; ey = sp[m - 1][1]; const ddx = ex - sp[m - 2][0], ddy = ey - sp[m - 2][1], dl = Math.hypot(ddx, ddy) || 1; ux = ddx / dl; uy = ddy / dl;
          len = 0; let best = 0; for (let i = 1; i < m; i++) { const sl = Math.hypot(sp[i][0] - sp[i - 1][0], sp[i][1] - sp[i - 1][1]); len += sl; if (sl > best) { best = sl; lx = (sp[i][0] + sp[i - 1][0]) / 2; ly = (sp[i][1] + sp[i - 1][1]) / 2; } }
        } else {
          const G = geo(e); ctx.beginPath(); ctx.moveTo(G.x0, G.y0); ctx.quadraticCurveTo(G.cx, G.cy, G.x1, G.y1); ctx.stroke();
          ex = G.x1; ey = G.y1; ux = G.ex; uy = G.ey; len = G.len; lx = 0.25 * G.x0 + 0.5 * G.cx + 0.25 * G.x1; ly = 0.25 * G.y0 + 0.5 * G.cy + 0.25 * G.y1;
          if (fstate === 'flow') { const cp = e._cp || (e._cp = Array.from({ length: 15 }, () => [0, 0])); for (let i = 0; i <= 14; i++) { const q = i / 14, r = 1 - q; cp[i][0] = r * r * G.x0 + 2 * r * q * G.cx + q * q * G.x1; cp[i][1] = r * r * G.y0 + 2 * r * q * G.cy + q * q * G.y1; } pts = cp; }
        }
        if (fstate === 'cut') ctx.setLineDash(NODASH);
        const ah = (3.2 + w * 1.1) * (0.5 + 0.5 * u);
        if (len > 26 && (inFocus || hov) && (ah >= 3.6 || strong)) {
          const as = Math.max(ah, 3.6); ctx.fillStyle = strong ? e.color : this._mute(e.color); ctx.beginPath(); ctx.moveTo(ex, ey);
          ctx.lineTo(ex - ux * as - uy * as * 0.5, ey - uy * as + ux * as * 0.5); ctx.lineTo(ex - ux * as + uy * as * 0.5, ey - uy * as - ux * as * 0.5); ctx.fill();
        }
        if (fstate === 'flow' && (inFocus || hov)) this._dots(ctx, pts, fl, e.color, T.bg, u);
        else if (fstate === 'cut' && fl.boundary && inFocus && lx != null) cutMarks.push(lx, ly);
        if (this.opt.edgeLabels && (inFocus || hov) && (k >= 0.7 || strong) && len > 56 && lx > -40 && ly > -20 && lx < W + 40 && ly < H + 20) {
          const top = [...e.preds.entries()].sort((a, b) => b[1] - a[1])[0];
          labelQ.push({ x: lx, y: ly, text: S.preds[top[0]].local + (e.n > 1 ? ' ×' + e.n : ''), color: e.color, hov, sel: e.sel });
        }
      }
      ctx.globalAlpha = 1;
    };
    drawEdges(0); drawEdges(1); drawEdges(2); drawEdges(3);
    // 3. clusters then nodes: an opaque plate first, so nothing under a node (an edge, a tint) shows through it
    const labels = [], box = this.opt.shape === 'box', fpx = 11 * k, textOn = fpx >= (this.opt.labelsLow ? 4 : 5.5), artOn = this._artOn();
    if (this._ordItems !== items) { this._ord = [...items.keys()].sort((a, b) => (items[a].kind === 'node') - (items[b].kind === 'node')); this._ordItems = items; }
    for (const i of this._ord) {
      const it = items[i]; const sx = X(it.x), sy = Y(it.y);
      let rs, sw, sh;
      if (it.shape === 'circle') { rs = Math.max(it.r * k, it.kind === 'node' ? 2.2 : 6); sw = sh = rs * 2; }
      else { sw = Math.max(it.w * k, it.kind === 'node' ? 4.4 : it.shape === 'box' ? 16 : 12); sh = Math.max(it.h * k, it.kind === 'node' ? 3.2 : it.shape === 'box' ? 9 : 12); rs = Math.max(sw, sh) / 2; }
      it._sx = sx; it._sy = sy; it._rs = rs; it._sw = sw; it._sh = sh;
      if (sx + sw / 2 < -20 || sy + sh / 2 < -20 || sx - sw / 2 > W + 20 || sy - sh / 2 > H + 20) { it._off = true; continue; } it._off = false;
      const dim = (focusSet && !focusSet.has(i)) || (it.noflow && this.flow >= 0 && !hlc.has(i) && i !== selIdx); const col = this._itemColor(it); const st = this._stateOf(it);
      ctx.globalAlpha = 1; this._shapePath(ctx, it, sx, sy, 0); ctx.fillStyle = T.bg; ctx.fill();
      ctx.globalAlpha = dim ? 0.22 : 1;
      const showSel = i === selIdx || i === hoverIdx, da = dim ? 0.3 : 1;
      if (it.kind === 'cluster') {
        this._shapePath(ctx, it, sx, sy, 0); ctx.fillStyle = col; ctx.globalAlpha = dim ? 0.06 : box ? 0.2 : 0.24; ctx.fill(); ctx.globalAlpha = dim ? 0.3 : 1; ctx.strokeStyle = col; ctx.lineWidth = 1.8; ctx.stroke();
        const h = hlc.get(i); if (h) { ctx.strokeStyle = T.hl; ctx.lineWidth = 2.4; ctx.setLineDash(DASH_H); this._shapePath(ctx, it, sx, sy, 3); ctx.stroke(); ctx.setLineDash(NODASH); }
        if (box && textOn) {
          ctx.globalAlpha = da; const fs = clamp(fpx, 5, 30), padx = 9 * k; let tx = sx - sw / 2 + padx;
          if (artOn && it.iw && this._drawArt(ctx, it, sx - sw / 2 + 7 * k + (it.iw - 4) * k / 2, sy, (it.iw - 4) * k, col, da, false, false)) tx += it.iw * k;
          ctx.font = `600 ${fs}px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillStyle = T.ink; ctx.globalAlpha = da;
          const bw = ctx.measureText(it.badge).width + 10 * k; ctx.fillText(it.text, tx, sy + 0.5);
          const bx = sx + sw / 2 - padx / 2 - bw, bh = sh * 0.56; ctx.globalAlpha = dim ? 0.1 : 0.35; ctx.fillStyle = col; ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(bx, sy - bh / 2, bw, bh, bh / 2); else ctx.rect(bx, sy - bh / 2, bw, bh); ctx.fill();
          ctx.globalAlpha = da; ctx.fillStyle = T.ink; ctx.font = `${fs}px ${FONT}`; ctx.textAlign = 'center'; ctx.fillText(it.badge, bx + bw / 2, sy + 0.5);
          const hh = hlc.get(i); if (hh) { ctx.textAlign = 'right'; ctx.fillStyle = T.hl; ctx.fillText(hh + '★', bx - 3, sy + 0.5); }
        } else if (box && artOn && it.iw) this._drawArt(ctx, it, sx - sw / 2 + 7 * k + (it.iw - 4) * k / 2, sy, (it.iw - 4) * k, col, da, false, false);
      } else if (box) {
        this._shapePath(ctx, it, sx, sy, 0); ctx.fillStyle = T.panel; ctx.fill();
        if (st) { ctx.globalAlpha = dim ? 0.06 : 0.28; ctx.fillStyle = st.color; ctx.fill(); ctx.globalAlpha = dim ? 0.22 : 1; }
        ctx.save(); this._shapePath(ctx, it, sx, sy, 0); ctx.clip(); ctx.fillStyle = col; ctx.fillRect(sx - sw / 2, sy - sh / 2, clamp(5 * k, 2, 8), sh); ctx.restore();
        this._shapePath(ctx, it, sx, sy, 0); ctx.lineWidth = st ? 2 : 1; ctx.strokeStyle = st ? st.color : col; ctx.globalAlpha = dim ? 0.22 : st ? 1 : 0.7; ctx.stroke(); ctx.globalAlpha = dim ? 0.22 : 1;
        if (hlc.has(i)) { ctx.strokeStyle = T.hl; ctx.lineWidth = 2.4; this._shapePath(ctx, it, sx, sy, 3); ctx.stroke(); }
        let tx = sx - sw / 2 + clamp(5 * k, 2, 8) + 5 * k + 1;
        if (artOn && it.iw && (textOn || showSel)) { const isz = (it.iw - 4) * k; if (this._drawArt(ctx, it, sx - sw / 2 + 8 * k + isz / 2, sy, isz, col, dim ? 0.3 : 1, false, false)) tx += it.iw * k; }
        else if (artOn && it.iw) this._drawArt(ctx, it, sx - sw / 2 + 8 * k + (it.iw - 4) * k / 2, sy, (it.iw - 4) * k, col, dim ? 0.3 : 1, false, false);
        if (textOn || showSel) {
          const fs = clamp(Math.max(fpx, showSel ? 8 : 0), 5, 30); ctx.font = `${fs}px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillStyle = T.ink;
          ctx.fillText(it.text, tx, sy + 0.5);
        }
      } else {
        this._shapePath(ctx, it, sx, sy, 0); ctx.fillStyle = st ? st.color : col; ctx.fill();
        ctx.lineWidth = st ? 2 : 1; ctx.strokeStyle = st ? col : T.bg; ctx.stroke();
        if (artOn && rs >= 7) this._drawArt(ctx, it, sx, sy, it.shape === 'circle' ? rs * 1.25 : sw * 0.72, col, dim ? 0.3 : 1, true, it.shape === 'circle');
        if (hlc.has(i)) { ctx.strokeStyle = T.hl; ctx.lineWidth = 2.4; this._shapePath(ctx, it, sx, sy, 3); ctx.stroke(); }
      }
      if (i === selIdx) { ctx.globalAlpha = 1; ctx.strokeStyle = T.sel; ctx.lineWidth = 2.6; this._shapePath(ctx, it, sx, sy, 4); ctx.stroke(); }
      else if (i === hoverIdx) { ctx.globalAlpha = 1; ctx.strokeStyle = T.ink; ctx.lineWidth = 1.6; this._shapePath(ctx, it, sx, sy, 3); ctx.stroke(); }
      ctx.globalAlpha = 1;
      const pr = i === selIdx ? 9 : i === hoverIdx ? 8 : hlc.has(i) ? 6 : it.kind === 'cluster' ? 5 : (focusSet && focusSet.has(i)) ? 4 : 2;
      const baseName = it.kind === 'cluster' ? it.cluster.label : S.display[it.id];
      if (box) continue;   // the name is inside the box
      if (it.kind === 'cluster') { const h = hlc.get(i); labels.push({ i, it, pr, name: baseName, count: it.count, hl: h || 0, dim }); }
      else if (pr > 2 || (!dim && (this.opt.labelsLow || (rs >= 6.5 && k >= 1.1)))) labels.push({ i, it, pr, name: baseName, dim });
    }
    // 4. labels with a halo, placed greedily by priority
    labels.sort((a, b) => b.pr - a.pr || (b.it.count || 0) - (a.it.count || 0));
    const placed = []; const hit = (r) => { for (const p of placed) if (r.x < p.x + p.w && r.x + r.w > p.x && r.y < p.y + p.h && r.y + r.h > p.y) return true; return false; };
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineWidth = 3.2; ctx.strokeStyle = T.halo;
    for (const L of labels) {
      const it = L.it, sx = it._sx, sy = it._sy, rs = it._rs; if (it._off) continue;
      ctx.globalAlpha = L.dim ? 0.3 : 1;
      if (it.kind === 'cluster') {
        const inside = rs >= 24, ic = inside && artOn && this._artOf(it).icon && rs >= 27; ctx.font = `600 ${inside ? clamp(rs / 3.2, 10, 13) : 11}px ui-sans-serif,system-ui,sans-serif`;
        let name = trunc(L.name, inside ? Math.max(6, Math.floor(rs / 3.6)) : 26);
        if (inside) {
          if (ic) this._drawArt(ctx, it, sx, sy - rs * 0.42, Math.min(rs * 0.6, 20), this._itemColor(it), L.dim ? 0.3 : 1, false, false);
          const dy = ic ? 5 : 0; ctx.globalAlpha = L.dim ? 0.3 : 1; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillStyle = T.ink; ctx.fillText(name, sx, sy - 6 + dy); ctx.font = '11px ui-sans-serif,system-ui,sans-serif'; ctx.fillStyle = T.dim; ctx.fillText(String(L.count) + (L.hl ? ' · ' + L.hl + '★' : ''), sx, sy + 8 + dy);
        } else {
          if (rs >= 9) { ctx.font = '10px ui-sans-serif,system-ui,sans-serif'; ctx.fillStyle = T.ink; ctx.fillText(String(L.count), sx, sy); ctx.font = '600 11px ui-sans-serif,system-ui,sans-serif'; }
          const txt = rs >= 9 ? name : name + ' · ' + L.count; const w = ctx.measureText(txt).width + 4, r = { x: sx - w / 2, y: sy + rs + 2, w, h: 13 };
          if (L.pr > 5 || !hit(r)) { placed.push(r); ctx.strokeText(txt, sx, r.y + 7); ctx.fillStyle = T.ink; ctx.fillText(txt, sx, r.y + 7); }
        }
      } else {
        ctx.font = (L.pr >= 8 ? '600 ' : '') + '11px ui-sans-serif,system-ui,sans-serif'; const txt = trunc(L.name, 30); const w = ctx.measureText(txt).width + 4;
        const side = it.shape === 'square'; const r = side ? { x: sx + it._sw / 2 + 3, y: sy - 6.5, w, h: 13 } : { x: sx - w / 2, y: sy + rs + 3, w, h: 13 };
        if (L.pr >= 8 || !hit(r)) { placed.push(r); ctx.textAlign = side ? 'left' : 'center'; const tx = side ? r.x + 2 : sx; ctx.strokeText(txt, tx, r.y + 7); ctx.fillStyle = T.ink; ctx.fillText(txt, tx, r.y + 7); ctx.textAlign = 'center'; }
      }
    }
    // 5. overlays: the tabs of expanded clusters, where the supply stops (a red x on the cut edge), the edge labels
    ctx.globalAlpha = 1; ctx.font = '600 11px ui-sans-serif,system-ui,sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (const q of tabs) {
      ctx.fillStyle = T.panel; ctx.globalAlpha = 0.92; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(q.bx, q.by, q.w, q.hh, 8) : ctx.rect(q.bx, q.by, q.w, q.hh); ctx.fill(); ctx.globalAlpha = 1;
      ctx.strokeStyle = q.col; ctx.lineWidth = 1; ctx.stroke(); ctx.fillStyle = T.ink; ctx.fillText(q.txt, q.bx + 6, q.by + q.hh / 2 + 0.5);
    }
    const cr = 5 + 2 * u;
    for (let i = 0; i < cutMarks.length; i += 2) { const mx = cutMarks[i], my = cutMarks[i + 1], a = cr * 0.43; ctx.globalAlpha = 1; ctx.fillStyle = '#ff5a5a'; ctx.beginPath(); ctx.arc(mx, my, cr, 0, TAU); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6 + 0.4 * u; ctx.beginPath(); ctx.moveTo(mx - a, my - a); ctx.lineTo(mx + a, my + a); ctx.moveTo(mx + a, my - a); ctx.lineTo(mx - a, my + a); ctx.stroke(); }
    if (labelQ.length) {
      ctx.font = `10px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineWidth = 3.2; ctx.strokeStyle = T.halo;
      labelQ.sort((a, b) => (b.hov || b.sel) - (a.hov || a.sel));
      for (const q of labelQ) {
        const w = ctx.measureText(q.text).width + 4, r = { x: q.x - w / 2, y: q.y - 6, w, h: 12 };
        if (!(q.hov || q.sel) && hit(r)) continue;
        let over = false; for (const it of items) { if (it._off) continue; if (r.x < it._sx + it._sw / 2 && r.x + r.w > it._sx - it._sw / 2 && r.y < it._sy + it._sh / 2 && r.y + r.h > it._sy - it._sh / 2) { over = true; break; } }
        if (over) continue; placed.push(r);
        ctx.globalAlpha = 1; ctx.strokeText(q.text, q.x, q.y); ctx.fillStyle = q.color; ctx.fillText(q.text, q.x, q.y);
      }
    }
    ctx.globalAlpha = 1;
  },

  // ----- hit testing, pointer, keys -----
  _local(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; },
  _hitItem(p) {
    let best = null, bd = Infinity;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i]; if (it._off || it._sx == null) continue; const d = Math.hypot(it._sx - p.x, it._sy - p.y); const R = it._rs + (it.kind === 'node' ? 4 : 2); const m = it.kind === 'node' ? 4 : 2;
      const inside = it.shape === 'circle' ? d <= R : Math.abs(p.x - it._sx) <= it._sw / 2 + m && Math.abs(p.y - it._sy) <= it._sh / 2 + m;
      if (inside && (it.kind === 'node' ? d - 100 : d) < bd) { bd = it.kind === 'node' ? d - 100 : d; best = it; }
    }
    return best;
  },
  _hitChip(p) { for (let i = this.chips.length - 1; i >= 0; i--) { const c = this.chips[i]; if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) return c; } return null; },
  _hitEdge(p) {
    let best = null, bd = 6;
    for (const e of this.edges) {
      if (e._sp) { const sp = e._sp; for (let i = 1; i < sp.length; i++) { const [ax, ay] = sp[i - 1], [bx, by] = sp[i], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1, u = clamp(((p.x - ax) * dx + (p.y - ay) * dy) / l2, 0, 1); const d = Math.hypot(ax + u * dx - p.x, ay + u * dy - p.y); if (d < bd) { bd = d; best = e; } } continue; }
      const G = e._g; if (!G) continue;
      for (let t = 0.1; t < 1; t += 0.1) {
        const u = 1 - t, x = u * u * G.x0 + 2 * u * t * G.cx + t * t * G.x1, y = u * u * G.y0 + 2 * u * t * G.cy + t * t * G.y1; const d = Math.hypot(x - p.x, y - p.y);
        if (d < bd) { bd = d; best = e; }
      }
    }
    return best;
  },
  _world(p) { return { x: (p.x - this.view.x) / this.view.k, y: (p.y - this.view.y) / this.view.k }; },
  _down(e) {
    if (e.button === 2) return;   // the right button is the menu, not a drag
    if (e.pointerType === 'touch' && e.isPrimary) { clearTimeout(this._lp); const x0 = e.clientX, y0 = e.clientY; this._lpXY = [x0, y0]; this._lp = setTimeout(() => { this._lpFired = true; this.drag = null; this.openMenu(x0, y0, this._menuTarget(this._local({ clientX: x0, clientY: y0 })), { touch: true }); }, 550); }
    this.canvas.focus({ preventScroll: true }); this._shift = e.shiftKey;
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    const p = this._local(e); this.ptr.set(e.pointerId, p); this.tip.hidden = true; this.anim = null; this.refit = false;
    if (this.ptr.size === 2) { const [a, b] = [...this.ptr.values()]; this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: this.view.k, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, vx: this.view.x, vy: this.view.y }; this.drag = null; return; }
    const chip = this._hitChip(p); if (chip) { this.drag = { mode: 'chip', chip, p0: p, moved: false }; return; }
    const it = this._hitItem(p);
    if (it) { this.drag = { mode: 'item', it, p0: p, moved: false, off: { x: it.x - this._world(p).x, y: it.y - this._world(p).y } }; }
    else this.drag = { mode: 'pan', p0: p, v0: { ...this.view }, moved: false };
    this.canvas.classList.add('drag');
  },
  _move(e) {
    const p = this._local(e);
    if (this._lp && this._lpXY && Math.hypot(e.clientX - this._lpXY[0], e.clientY - this._lpXY[1]) > 10) { clearTimeout(this._lp); this._lp = 0; }
    if (this.ptr.has(e.pointerId)) this.ptr.set(e.pointerId, p);
    if (this.pinch && this.ptr.size >= 2) {
      const [a, b] = [...this.ptr.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y) || 1; const k = clamp(this.pinch.k * d / this.pinch.d, 0.05, 6);
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2; const wx = (this.pinch.mx - this.pinch.vx) / this.pinch.k, wy = (this.pinch.my - this.pinch.vy) / this.pinch.k;
      this.view = { k, x: mx - wx * k, y: my - wy * k }; this.requestDraw(); return;
    }
    const dr = this.drag;
    if (dr) {
      if (!dr.moved && Math.hypot(p.x - dr.p0.x, p.y - dr.p0.y) > 4) dr.moved = true;
      if (dr.moved) {
        if (dr.mode === 'pan') { this.view = { k: dr.v0.k, x: dr.v0.x + p.x - dr.p0.x, y: dr.v0.y + p.y - dr.p0.y }; this.requestDraw(); }
        else if (dr.mode === 'item') { const w = this._world(p); dr.it.pin = true; dr.it.x = w.x + dr.off.x; dr.it.y = w.y + dr.off.y; this.posVer++; if (this._static()) this.routes = null; else this.layout.wake(0.35); this.requestDraw(); }
      }
      return;
    }
    // hover
    const it = this._hitItem(p); this._setHover(it);
    let edge = null; if (!it) edge = this._hitEdge(p);
    if (edge !== this.hoverEdge) { this.hoverEdge = edge; this.requestDraw(); }
    if (it || edge) { this._showTip(it, edge, p); } else this.tip.hidden = true;
  },
  _up(e, cancel) {
    clearTimeout(this._lp); if (this._lpFired) { this._lpFired = false; this.ptr.delete(e.pointerId); this.canvas.classList.remove('drag'); this.drag = null; return; }
    const p = this._local(e); this.ptr.delete(e.pointerId); if (this.ptr.size < 2) this.pinch = null;
    try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* ok */ }
    this.canvas.classList.remove('drag');
    const dr = this.drag; this.drag = null; if (!dr || cancel) return;
    if (dr.mode === 'item') { dr.it.pin = false; }
    if (dr.moved) return;
    if (dr.mode === 'chip') { this.collapse(dr.chip.id); return; }
    if (dr.mode === 'item') {
      const now = performance.now(), it = dr.it;
      if (it.kind === 'node' && !this.focusActive && this.lastClick && this.lastClick.key === it.key && now - this.lastClick.t < 380) { this.lastClick = null; this.egoView(this.store.iri[it.id], 1); return; }
      this.lastClick = { key: it.key, t: now }; this._activate(it); return;
    }
    if (this.sel) this._setSel(null, false);
  },
  _activate(it) {
    if (it.kind === 'cluster' && it.cluster.stub) { this.focusMore.add(it.cluster.stub.key); this.enqueue(() => { this._savePos(); this._scene({ alpha: 0.5 }); this.fit(true); }); return; }
    if (it.kind === 'cluster') { if (!it.cluster.expanded) { if (this._shift) this.expandAll(it.cluster.id); else this.expand(it.cluster.id); } }
    else this.focusNode(it.id);
  },
  focusNode(id) { // select a visible node (no reveal needed)
    this._setSel({ type: 'node', id }, false);
  },
  _wheel(e) {
    e.preventDefault(); this.refit = false; const p = this._local(e); const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)); const k = clamp(this.view.k * f, 0.05, 6);
    const wx = (p.x - this.view.x) / this.view.k, wy = (p.y - this.view.y) / this.view.k; this.anim = null;
    this.view = { k, x: p.x - wx * k, y: p.y - wy * k }; this.requestDraw();
  },
  _showTip(it, edge, p) {
    const S = this.store; let txt = '';
    if (it) {
      if (it.kind === 'node') txt = S.display[it.id] + '\n' + short(S.primary[it.id]) + ' · ' + t('{n} links', { n: S.degree[it.id] });
      else txt = it.cluster.label + ' · ' + it.count + ' ' + (it.count === 1 ? t('member') : t('members')) + '\n' + ((this.grp.levels[it.cluster.level] || {}).label || t('cluster')) + (it.internal ? ' · ' + t('{n} links inside', { n: it.internal }) : '') + '\n' + t('click to expand');
    } else {
      const A = this.items[edge.a], B = this.items[edge.b], nm = (x) => (x.kind === 'node' ? S.display[x.id] : x.cluster.label);
      txt = nm(A) + ' → ' + nm(B) + '\n' + [...edge.preds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([pi, n]) => S.preds[pi].short + ' ×' + n).join('\n');
    }
    this.tip.textContent = txt; this.tip.hidden = false;
    const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    this.tip.style.left = clamp(p.x + 12, 2, Math.max(2, this.W - tw - 2)) + 'px'; this.tip.style.top = clamp(p.y + 14, 2, Math.max(2, this.H - th - 2)) + 'px';
  },
  _key(e) {
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); this._menuAtItem(); return; }
    if (e.key === '/' || (e.key === 'f' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); this.inSearch.focus(); this.inSearch.select(); return; }
    if (e.key === 'Escape') { this._setSel(null, false); this.hl = new Set(); this.inSearch.value = ''; this.hits.hidden = true; this._closePop(); this._closeDisp(); this.requestDraw(); return; }
    if (e.key === 'Backspace') { e.preventDefault(); this.up(); return; }
    if (e.key === 'Enter') {
      e.preventDefault(); const i = this._selIdx(); const it = i >= 0 ? this.items[i] : null;
      if (it && it.kind === 'cluster' && it.cluster.stub) this._activate(it); else if (it && it.kind === 'cluster') this.expand(it.cluster.id); else if (this.sel && this.sel.type === 'node') this.expandNeighbours();
      return;
    }
    if (e.key === '+' || e.key === '=') { this._zoomBy(1.25); return; } if (e.key === '-') { this._zoomBy(0.8); return; } if (e.key === '0') { this.fit(true); return; }
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (dir) { e.preventDefault(); this._nav(dir); }
  },
  _zoomBy(f) { const k = clamp(this.view.k * f, 0.05, 6), cx = this.W / 2, cy = this.H / 2, wx = (cx - this.view.x) / this.view.k, wy = (cy - this.view.y) / this.view.k; this.view = { k, x: cx - wx * k, y: cy - wy * k }; this.requestDraw(); },
  up() {
    return this.enqueue(() => {
      if (this.ego) { this._savePos(); this.ego = null; this._scene({ alpha: 0.7 }); this.fit(true); return; }
      const id = this.expandOrder[this.expandOrder.length - 1]; const c = id && this.byId.get(id); if (c) this._collapseCluster(c);
    });
  },
  _nav(dir) {
    const items = this.items; if (!items.length) return; let cur = this._selIdx();
    if (cur < 0) { // nearest to the centre
      const cx = (this.W / 2 - this.view.x) / this.view.k, cy = (this.H / 2 - this.view.y) / this.view.k; let bd = Infinity;
      items.forEach((it, i) => { const d = Math.hypot(it.x - cx, it.y - cy); if (d < bd) { bd = d; cur = i; } });
      this._pickIdx(cur); return;
    }
    if (this.opt.layout === 'grid' || (this.ego && this.ego.auto)) {   // by position: the nearest in that direction, else the nearest side, else wrap to the far end
      const A = items[cur]; let best = -1;
      for (const lim of [0.5, 0.05]) { let bs = Infinity; items.forEach((it, i) => { if (i === cur) return; const dx = it.x - A.x, dy = it.y - A.y, d = Math.hypot(dx, dy) || 1, cos = (dx * dir[0] + dy * dir[1]) / d; if (cos < lim) return; const sc = d * (2 - cos); if (sc < bs) { bs = sc; best = i; } }); if (best >= 0) break; }
      if (best < 0) { let bs = Infinity; items.forEach((it, i) => { if (i === cur) return; const sc = (it.x * dir[0] + it.y * dir[1]) + 0.6 * Math.abs((it.x - A.x) * dir[1] - (it.y - A.y) * dir[0]); if (sc < bs) { bs = sc; best = i; } }); }
      if (best >= 0) this._pickIdx(best); return;
    }
    const nb = this._neighbourSet(cur); nb.delete(cur); const pool = nb.size ? [...nb] : items.map((_, i) => i).filter((i) => i !== cur);
    const A = items[cur]; let best = -1, bs = Infinity;
    const run = (list, maxAng) => {
      for (const i of list) {
        const dx = items[i].x - A.x, dy = items[i].y - A.y, d = Math.hypot(dx, dy) || 1; const cos = (dx * dir[0] + dy * dir[1]) / d; if (cos < maxAng) continue;
        const s = d * (2 - cos); if (s < bs) { bs = s; best = i; }
      }
    };
    run(pool, 0.4); if (best < 0 && nb.size) run(items.map((_, i) => i).filter((i) => i !== cur), 0.5);
    if (best >= 0) this._pickIdx(best);
  },
  _pickIdx(i) {
    const it = this.items[i]; if (!it) return;
    if (it.kind === 'node') this._setSel({ type: 'node', id: it.id }, false); else this._setSel({ type: 'cluster', id: it.cluster.id }, false);
    const sx = it.x * this.view.k + this.view.x, sy = it.y * this.view.k + this.view.y;
    if (sx < 20 || sy < 20 || sx > this.W - 20 || sy > this.H - 20) this._centerOn(it.key, this.view.k);
  },

  // ----- toolbar, crumbs, list, card, legend -----
  _renderUi() {
    if (!this.items) return; const S = this.store;
    // breadcrumb
    const kids = [];
    if (this.focusActive) {
      const id = this.ego.id, shown = this.items.filter((i) => i.kind === 'node').length;
      kids.push(h('button', { type: 'button', onclick: () => this.setOptions({ focus: 0 }) }, t('← Back to the graph')), h('span', null, t('Around the selection:')), h('b', null, S.display[id]),
        h('button', { type: 'button', class: this.ego.hops === 1 ? 'on' : '', onclick: () => this.setOptions({ focus: 1 }) }, t('1 hop')), h('button', { type: 'button', class: this.ego.hops === 2 ? 'on' : '', onclick: () => this.setOptions({ focus: 2 }) }, t('2 hops')),
        h('span', { class: 'st' }, this._focusHidden ? t('{n} things shown, {k} more behind the + stubs', { n: shown, k: this._focusHidden }) : t('{n} things shown', { n: shown })));
    } else if (this.ego) {
      const id = this.ego.id, [egoPre, egoPost] = t('Ego view of {name}', { name: '\u0000' }).split('\u0000');
      kids.push(h('button', { type: 'button', onclick: () => this.exitEgo() }, t('← Back')), h('span', null, egoPre), h('b', null, S.display[id]), ...(egoPost ? [h('span', null, egoPost)] : []),
        h('button', { type: 'button', class: this.ego.hops === 1 ? 'on' : '', onclick: () => this.egoView(S.iri[id], 1) }, t('1 hop')),
        h('button', { type: 'button', class: this.ego.hops === 2 ? 'on' : '', onclick: () => this.egoView(S.iri[id], 2) }, t('2 hops')));
    } else {
      const path = this._path();
      kids.push(path.length ? h('button', { type: 'button', onclick: () => this._crumbTo(null) }, t('All')) : h('b', null, t('All')));
      path.forEach((c, i) => { kids.push(h('span', null, '›'), i === path.length - 1 ? h('b', null, c.label) : h('button', { type: 'button', onclick: () => this._crumbTo(c) }, c.label)); });
    }
    const nc = this.items.filter((i) => i.kind === 'cluster').length, nn = this.items.length - nc;
    kids.push(h('span', { class: 'sp' }), h('span', { class: 'st' }, t('{c} clusters · {n} nodes · {e} edges', { c: nc, n: nn, e: this.edges.length })));
    this.crumbs.replaceChildren(...kids);
    this.hint.hidden = !(this.opt.focus > 0 && !this.focusActive);
    this.canvas.setAttribute('aria-label', t('Clustered graph, grouped by {g}: {c} clusters, {n} nodes, {e} edges shown. Use the List button for a table.', { g: this.grp.label, c: nc, n: nn, e: this.edges.length }));
    this._renderList(); if (this.legend) this._renderLegend(); this._card();
  },
  _renderList() {
    if (this.listEl) { this.listEl.remove(); this.listEl = null; }
    if (!this.listMode) return; const S = this.store;
    const links = new Map(); for (const e of this.edges) { links.set(e.a, (links.get(e.a) || 0) + e.n); links.set(e.b, (links.get(e.b) || 0) + e.n); }
    const rows = this.items.map((it, i) => {
      const cl = it.kind === 'cluster'; const tr = h('tr', { tabindex: '0', role: 'button', 'data-key': it.key, 'data-kind': it.kind, onclick: () => this._activate(it), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this._activate(it); } } },
        h('td', null, cl ? it.cluster.label : S.display[it.id]), h('td', null, cl ? t('cluster') : t('node')),
        h('td', null, cl ? ((this.grp.levels[it.cluster.level] || {}).label || t('cluster')) : short(S.primary[it.id])),
        h('td', { class: 'num' }, cl ? String(it.count) : ''), h('td', { class: 'num' }, String((links.get(i) || 0) + (it.internal || 0))));
      return tr;
    });
    this.listEl = h('div', { class: 'gv-list' }, h('table', { 'aria-label': t('Current level of the graph') },
      h('thead', null, h('tr', null, ...[t('Name'), t('Kind'), t('Type'), lang === 'en' ? 'Members' : t('Cluster members'), t('Links')].map((x) => h('th', { scope: 'col' }, x)))), h('tbody', null, ...rows)));
    this.main.append(this.listEl);
  },
  _toggleLegend() { if (this.legend) { this.legend.remove(); this.legend = null; this.btnLegend.setAttribute('aria-pressed', 'false'); this._applyMin(); } else { this.legend = h('div', { class: 'gv-legend' }); this.main.append(this.legend); this.btnLegend.setAttribute('aria-pressed', 'true'); this._renderLegend(); } },
  _renderLegend() {
    const S = this.store; const used = new Map();
    for (const it of this.items) if (!used.has(it.top)) used.set(it.top, it);
    const lv = this.grp.levels[0] || {}; const kids = [h('h4', null, this.opt.colorBy === 'group' ? lv.label || t('Groups') : t('Colour by') + ': ' + ({ class: t('Class'), system: t('System'), state: t('State') }[this.opt.colorBy] || ''))];
    let n = 0; if (this.opt.colorBy === 'group') for (const c of this.roots) { if (!used.has(c.key)) continue; if (n++ >= 14) { kids.push(h('div', null, '…')); break; } kids.push(h('div', null, h('i', { style: `background:${this._colorKey(c.key, null)}` }), trunc(c.label, 24) + ' ' + c.members.length)); }
    if (this.o.flowOf && this.opt.flowAnim) {
      const sw = (bg) => h('i', { class: 'ln', style: 'background:' + bg });
      kids.push(h('h4', null, t('Supply flow')), h('div', null, sw('repeating-linear-gradient(90deg,var(--accent) 0 3px,transparent 3px 7px)'), t('flowing: dots travel from supplier to load')), h('div', null, sw('var(--dim)'), t('supplied, idle: no movement')), h('div', null, sw('repeating-linear-gradient(90deg,#ff5a5a 0 3px,transparent 3px 6px)'), t('cut off: dashed, a red x where it stops')));
    }
    kids.push(h('h4', null, t('Links')));
    const fams = new Map(); for (const i of this.enabled) { const P = S.preds[i]; fams.set(P.fam, P.color); }
    for (const f of [...FAM, FAM_OTHER]) if (fams.has(f[0])) kids.push(h('div', null, h('i', { class: 'ln', style: `background:${f[2]}` }), f[3]));
    kids.push(h('div', { class: 'gv-note' }, this.o.flowOf && this.opt.flowAnim ? t('Faint lines recede, the selected thing\'s links are strong. Dots: supply flow. Dashed with a red x: cut off.') : t('Faint lines recede, the selected thing\'s links are strong.')));
    if (this.o.art && this.opt.nodeArt !== 'none') {
      kids.push(h('button', { type: 'button', class: 'gv-q', 'aria-expanded': String(!!this._legendIcons), title: t('Which icon is which'), onclick: () => { this._legendIcons = !this._legendIcons; this._renderLegend(); } }, '? ' + t('Icons')));
      if (this._legendIcons) {
        const seen = new Map(); for (const it of this.items) { const a = this._artOf(it); if (a && a.icon && !seen.has(a.icon)) seen.set(a.icon, 1); }
        for (const key of seen.keys()) { const ic = h('span', { class: 'gv-ic' }); ic.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${this.o.art.paths[key] || ''}</svg>`; kids.push(h('div', null, ic, (this.o.art.nameOf && this.o.art.nameOf(key)) || key)); }
      }
    }
    this.legend.replaceChildren(this._ph('legend', t('Legend')), ...kids); this._applyMin();
  },
  _toggleDisp() {
    if (this.disp) { this._closeDisp(); return; }
    this._closePop(); this.disp = h('div', { class: 'gv-disp', role: 'dialog', 'aria-label': t('Display') });
    this.disp.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); this._closeDisp(); this.btnDisp.focus(); } });
    this.min.display = false; this.main.append(this.disp); this.btnDisp.setAttribute('aria-expanded', 'true'); this._fillDisp();
    const f = this.disp.querySelector('button'); if (f) f.focus();
  },
  _closeDisp() { if (this.disp) { this.disp.remove(); this.disp = null; this.min.display = false; this.btnDisp.setAttribute('aria-expanded', 'false'); this._applyMin(); } },
  _fillDisp() {
    if (!this.disp) return; const o = this.opt;
    const NAMES = {
      shape: [['circle', t('Circles')], ['box', t('Boxes')], ['square', t('Squares')]],
      edges: [['straight', t('Straight')], ['curved', t('Curved')], ['orthogonal', t('Right-angled')]],
      layout: [['force', t('Clustered')], ['layered', t('Layered')], ['grid', t('Grid layout')]],
      direction: [['auto', t('Automatic')], ['right', t('Left to right')], ['down', t('Top down')]],
      edgeStrength: [['subtle', t('Subtle')], ['normal', t('Normal')], ['strong', t('Strong')]],
      nodeArt: [['none', t('None')], ['icon', t('Icons')], ['thumbnail', t('Thumbnails')]],
    };
    const seg = (key, label) => [h('h4', null, label), h('div', { class: 'seg', role: 'group', 'aria-label': label, 'data-key': key }, ...NAMES[key].map(([v, name]) => h('button', { type: 'button', 'data-v': v, 'aria-pressed': String(o[key] === v), class: o[key] === v ? 'on' : '', onclick: () => this.setOptions({ [key]: v }) }, name)))];
    const chk = (key, label) => h('label', null, h('input', { type: 'checkbox', 'data-key': key, checked: !!o[key], onchange: (e) => this.setOptions({ [key]: e.target.checked }) }), h('span', null, label));
    const colour = h('select', { 'aria-label': t('Colour by'), 'data-key': 'colorBy', onchange: (e) => this.setOptions({ colorBy: e.target.value }) },
      ...[['group', t('Group (as grouped)')], ['class', t('Class')], ['system', t('System')], ['state', t('State')]].map(([v, name]) => h('option', { value: v, selected: o.colorBy === v }, name)));
    this.disp.replaceChildren(this._ph('display', t('Display')), ...seg('shape', t('Nodes')), ...(this.o.art ? seg('nodeArt', t('Pictures on nodes')) : []), ...seg('edges', t('Edges')), ...seg('edgeStrength', t('Edge strength')), ...seg('layout', t('Layout')),
      ...(o.layout === 'force' ? [] : seg('direction', t('Direction'))),
      h('h4', null, t('Colour by')), colour,
      h('h4', null, t('Show')), chk('edgeLabels', t('Edge labels')), chk('labelsLow', t('Node labels when zoomed out')), chk('sizeByDegree', t('Size by number of links')), ...(this.o.flowOf ? [chk('flowAnim', t('Animate the supply flow on the edges'))] : []),
      h('div', { class: 'acts', style: 'display:flex;gap:4px;margin-top:6px' }, h('button', { type: 'button', onclick: () => this.setOptions(DISPLAY_DEFAULTS) }, t('Defaults')), h('button', { type: 'button', onclick: () => { this._closeDisp(); this.btnDisp.focus(); } }, t('Close'))));
  },
  _togglePop() { this._closeDisp(); if (this.pop) this._closePop(); else { this.min.edges = false; this.pop = h('div', { class: 'gv-pop', role: 'dialog', 'aria-label': t('Edges') }); this.main.append(this.pop); this.btnEdges.setAttribute('aria-expanded', 'true'); this._fillPop(); } },
  _closePop() { if (this.pop) { this.pop.remove(); this.pop = null; this.min.edges = false; this.btnEdges.setAttribute('aria-expanded', 'false'); this._applyMin(); } },
  _fillPop() {
    if (!this.pop) return; const S = this.store; const st = this.pop.scrollTop;
    const rows = S.preds.map((p, i) => ({ p, i })).sort((a, b) => b.p.count - a.p.count);
    const mk = ({ p, i }) => h('label', null, h('input', { type: 'checkbox', checked: this.enabled.has(i), 'data-pred': p.iri, onchange: (e) => { const s = new Set(this.enabled); if (e.target.checked) s.add(i); else s.delete(i); this.setFilter({ predicates: [...s].map((j) => S.preds[j].iri) }); } }),
      h('span', { class: 'sw', style: `background:${p.color}` }), h('span', { title: p.iri }, p.short), h('span', { class: 'n' }, String(p.count)));
    const text = h('input', { type: 'search', placeholder: t('only nodes containing…'), value: this.filter.text, 'aria-label': t('Filter nodes by text') });
    let tm = 0; text.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(() => this.setFilter({ text: text.value }), 350); });
    this.pop.replaceChildren(this._ph('edges', t('Edges')), h('h4', null, t('Edges drawn (links between nodes)')), ...rows.map(mk),
      h('div', { class: 'acts', style: 'display:flex;gap:4px;margin-top:6px' }, h('button', { type: 'button', onclick: () => this.setFilter({ predicates: null }) }, t('Defaults')),
        h('button', { type: 'button', onclick: () => this.setFilter({ predicates: S.preds.map((p) => p.iri) }) }, t('All')), h('button', { type: 'button', onclick: () => this.setFilter({ predicates: [] }) }, t('None')),
        h('button', { type: 'button', onclick: () => this._closePop() }, t('Close'))), h('h4', null, t('Nodes')), text,
      h('div', { style: 'color:var(--dim);margin-top:4px' }, t('Literal properties are attributes, not edges. rdf:type is never an edge.')));
    this.pop.scrollTop = st;
  },
  _onSearch() {
    const hits = this.search(this.inSearch.value); this.hitList = hits; this.hitCur = -1;
    this.hits.replaceChildren(...hits.map((x, i) => h('button', { type: 'button', role: 'option', 'data-iri': x.iri, onmousedown: (e) => { e.preventDefault(); this._pickHit(x); } }, h('span', null, x.label), h('small', null, x.type))));
    this.hits.hidden = !hits.length;
  },
  _searchKey(e) {
    const btns = [...this.hits.children];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!btns.length) return; this.hitCur = clamp((this.hitCur ?? -1) + (e.key === 'ArrowDown' ? 1 : -1), 0, btns.length - 1); btns.forEach((b, i) => b.classList.toggle('cur', i === this.hitCur)); btns[this.hitCur].scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'Enter') { e.preventDefault(); const x = (this.hitList || [])[Math.max(0, this.hitCur)]; if (x) this._pickHit(x); }
    else if (e.key === 'Escape') { this.inSearch.value = ''; this.hits.hidden = true; this.canvas.focus(); }
  },
  _pickHit(x) { this.hits.hidden = true; this.inSearch.value = x.label; this.focus(x.iri).then(() => this.canvas.focus({ preventScroll: true })); },

  _card() {
    if (this.cardEl) { this.cardEl.remove(); this.cardEl = null; }
    this.root.removeAttribute('data-card');
    const S = this.store, sel = this.sel; if (!sel) return;
    queueMicrotask(() => { if (this.cardEl && !this.cardEl.hidden) this.root.setAttribute('data-card', ''); });
    const close = h('button', { type: 'button', class: 'x', 'aria-label': t('Close'), onclick: () => this._setSel(null, false) }, '✕');
    const minb = h('button', { type: 'button', class: 'x m gv-min', 'aria-expanded': 'true', 'aria-label': t('Minimise {name}', { name: t('Details') }), title: t('Minimise'), onclick: () => this._setMin('card', true) }, '–');
    if (sel.type === 'cluster') {
      const c = this.byId.get(sel.id); if (!c) return; const by = new Map(); for (const m of c.members) { const k = short(S.primary[m]); by.set(k, (by.get(k) || 0) + 1); }
      this.cardEl = h('aside', { class: 'gv-card', 'aria-label': t('Cluster details') }, close, minb, h('h3', null, c.label), h('div', { class: 'iri' }, `${t('{n} members', { n: c.members.length })} · ${((this.grp.levels[c.level] || {}).label) || t('cluster')}`),
        h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => this.expand(c.id) }, t('Expand')), h('button', { type: 'button', onclick: () => this.expandAll(c.id) }, t('Expand all'))),
        h('h4', null, t('Types')), h('dl', null, ...[...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).flatMap(([k, n]) => [h('dt', null, k), h('dd', null, String(n))])));
      this.main.append(this.cardEl); this._applyMin(); return;
    }
    const id = sel.id, iri = S.iri[id];
    const groups = new Map();
    for (const [list, dir] of [[S.out[id], '→'], [S.inn[id], '←']]) for (const ei of list) {
      const e = S.edges[ei]; const other = dir === '→' ? e.o : e.s; const key = dir + ' ' + S.preds[e.p].short; let g = groups.get(key); if (!g) groups.set(key, g = { key, n: [], color: S.preds[e.p].color }); g.n.push(other);
    }
    const gl = [...groups.values()].sort((a, b) => b.n.length - a.n.length);
    const open = gl.length <= 4;
    const links = gl.map((g) => h('details', { open: open && g.n.length <= 8 }, h('summary', { class: 'pr' }, h('span', { style: `border-left:3px solid ${g.color};padding-left:5px` }, g.key), h('span', null, String(g.n.length))),
      h('ul', null, ...g.n.slice(0, 40).map((o) => h('li', null, h('button', { type: 'button', 'data-iri': S.iri[o], onclick: () => this.focus(S.iri[o]) }, S.display[o]))), g.n.length > 40 ? h('li', { style: 'color:var(--dim)' }, t('+{n} more', { n: g.n.length - 40 })) : null)));
    const attrs = h('dl', { 'data-attrs': '' });
    this.cardEl = h('aside', { class: 'gv-card', 'aria-label': t('Node details') }, close, minb, h('h3', null, S.display[id]), h('div', { class: 'iri' }, short(iri)),
      h('div', { class: 'chips' }, ...S.types[id].filter((t) => !GENERIC_CLASS.has(t)).map((t) => h('span', { class: 'chip' }, short(t)))),
      h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => this.expandNeighbours() }, t('Expand neighbours')), h('button', { type: 'button', onclick: () => this.egoView(iri, 1) }, t('Ego 1 hop')), h('button', { type: 'button', onclick: () => this.egoView(iri, 2) }, t('Ego 2 hops'))),
      h('h4', null, t('Links ({n})', { n: S.out[id].length + S.inn[id].length })), ...(links.length ? links : [h('div', { style: 'color:var(--dim)' }, t('none'))]), h('h4', null, t('Attributes')), attrs);
    this.main.append(this.cardEl); this._applyMin();
    if (this.o.cardExtra) {   // the host's own block in the card (a link to the other graph, a chart of a series)
      const slot = h('div', { class: 'extra' }); const ac = this.cardEl.querySelector('.acts'); if (ac) ac.after(slot);
      Promise.resolve().then(() => this.o.cardExtra(iri, { label: S.display[id], type: S.primary[id], theme: this.theme })).then((x) => { if (x && slot.isConnected) slot.append(x); }).catch(() => {});
    }
    const fill = (rows) => { if (this.cardEl && attrs.isConnected) attrs.replaceChildren(...rows.filter((r) => lang === 'en' || !termLang(r.o) || termLang(r.o) === lang).flatMap((r) => [h('dt', null, short(termIri(r.p))), h('dd', null, trunc(String((this.o.literalOf && this.o.literalOf(termIri(r.p), termLit(r.o), iri)) ?? termLit(r.o)), 120))])); };
    if (this.attrCache.has(iri)) fill(this.attrCache.get(iri));
    else S.q(`SELECT ?p ?o WHERE { <${iri}> ?p ?o . FILTER(isLiteral(?o)) } LIMIT 40`).then((rows) => { this.attrCache.set(iri, rows); fill(rows); }).catch(() => {});
  },

  // ----- context menu: the markup and keys of the page's own (.cmenu, menu > menuitem, arrows, Home, End, Enter, Space, Esc, Tab) -----
  // options.menuItems(target, items) -> items lets the host add, replace or drop items. target: {type: 'node'|'cluster'|'chip'|'edge'|'bg', iri?, id?, name?, kind?, cluster?, edge?}
  // item: {id, label, detail?, heading?, sep?, disabled?: bool|string, run}
  _menuTarget(p) {
    const S = this.store, chip = this._hitChip(p); if (chip) { const c = this.byId.get(chip.id); if (c) return { type: 'chip', cluster: c, name: c.label }; }
    const it = this._hitItem(p);
    if (it) return it.kind === 'node' ? { type: 'node', id: it.id, iri: S.iri[it.id], name: S.display[it.id], item: it } : { type: 'cluster', cluster: it.cluster, name: it.cluster.label, item: it };
    const e = this._hitEdge(p); if (e) return { type: 'edge', edge: e };
    return { type: 'bg' };
  },
  _copyText(text) {
    const done = () => this._say(t('Copied: {id}', { id: text.length > 60 ? text.slice(0, 57) + '…' : text }));
    try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, () => this._legacyCopy(text, done)); return; } } catch { /* fall through */ }
    this._legacyCopy(text, done);
  },
  _legacyCopy(text, done) { const a = document.createElement('textarea'); a.value = text; a.style.cssText = 'position:fixed;left:-999px;top:0'; document.body.appendChild(a); a.select(); try { if (document.execCommand('copy')) done(); } catch { /* not allowed */ } a.remove(); },
  _say(msg) { this.live.textContent = msg; if (this.o.notify) { try { this.o.notify(msg); } catch { /* none */ } } },
  _levelQuery(c) {
    const lv = this.grp.levels[c.level] || {};
    if (lv.sparql) return lv.sparql;
    if (lv.predicate) return lv.inverse ? `SELECT ?n ?g WHERE { ?g <${lv.predicate}> ?n }` : `SELECT ?n ?g WHERE { ?n <${lv.predicate}> ?g }`;
    if (lv.type === 'class') return 'SELECT ?n ?g WHERE { ?n a ?g }';
    if (lv.type === 'namespace') return 'SELECT ?n WHERE { ?n a ?c }  # grouped by the IRI up to the last # or /';
    return null;
  },
  _menuItems(tg) {
    const S = this.store, items = [], item = (id, label, run, o = {}) => items.push({ id, label, run, ...o });
    const sep = () => { if (items.length && !items[items.length - 1].sep) items.push({ id: 'sep' + items.length, sep: true }); };
    const nm = (x) => (x.kind === 'node' ? S.display[x.id] : x.cluster.label);
    const aroundIn = (id, n) => this.enqueue(async () => { this._setSel({ type: 'node', id }, false); }).then(() => this.setOptions({ focus: n }));
    if (tg.type === 'node') {
      const id = tg.id, sel = this.sel && this.sel.type === 'node' && this.sel.id === id;
      items.push({ id: 'header', heading: true, label: tg.name, detail: short(S.primary[id]) });
      item('select', t('Select'), () => this.focusNode(id), { disabled: sel ? t('already selected') : false });
      sep();
      item('around1', t('Around this: 1 hop'), () => aroundIn(id, 1)); item('around2', t('Around this: 2 hops'), () => aroundIn(id, 2));
      if (!this.focusActive) item('neighbours', t('Expand its neighbours here'), () => this.expandNeighbours(tg.iri));
      sep();
      item('hide', t('Hide this node'), () => this._hideNodes([id]));
      item('copy-iri', t('Copy IRI'), () => this._copyText(tg.iri)); item('copy-name', t('Copy name'), () => this._copyText(tg.name));
    } else if (tg.type === 'cluster' || tg.type === 'chip') {
      const c = tg.cluster, n = tg.item ? tg.item.count : c.members.length;
      items.push({ id: 'header', heading: true, label: c.label, detail: `${t('{n} members', { n })} · ${((this.grp.levels[c.level] || {}).label) || t('cluster')}` });
      if (c.stub) item('open', t('Open'), () => this._activate(tg.item));
      else {
        if (tg.type === 'chip' || c.expanded) item('collapse', t('Collapse'), () => this.collapse(c.id));
        else { item('open', t('Open'), () => this.expand(c.id)); item('open-all', t('Open all levels'), () => this.expandAll(c.id)); }
        item('list', t('List its members'), () => this.enqueue(async () => { if (!c.expanded) await this._expandCluster(c); }).then(() => this.setList(true)));
        const q = this._levelQuery(c); if (q) { sep(); item('copy-query', t('Copy the grouping query'), () => this._copyText(q)); }
      }
    } else if (tg.type === 'edge') {
      const e = tg.edge, A = this.items[e.a], B = this.items[e.b], pr = [...e.preds.entries()].sort((a, b) => b[1] - a[1]);
      items.push({ id: 'header', heading: true, label: pr.length ? S.preds[pr[0][0]].short + (pr.length > 1 ? ' +' + (pr.length - 1) : '') : t('Link'), detail: nm(A) + ' → ' + nm(B) });
      const pick = (x) => (x.kind === 'node' ? () => this.focusNode(x.id) : () => this._activate(x));
      item('select-source', t('Select the source'), pick(A)); item('select-target', t('Select the target'), pick(B));
      if (!e.stub) {
        sep();
        const ids = [...e.preds.keys()];
        item('hide-type', t('Hide this edge type'), () => this.setFilter({ predicates: [...this.enabled].filter((p) => !ids.includes(p)).map((p) => S.preds[p].iri) }));
        item('only-type', t('Show only this edge type'), () => this.setFilter({ predicates: ids.map((p) => S.preds[p].iri) }));
      }
      const fl = this.opt.flowAnim ? e._fl : null;
      if (fl) {
        sep(); let why = fl.flow ? t('Supply flows along it.') : fl.cut && !fl.idle ? t('Cut off: no supply.') : t('Supplied, nothing flowing.');
        if (!fl.flow && this.o.whyOf && A.kind === 'node' && B.kind === 'node') { try { const w = this.o.whyOf(S.iri[A.id], S.iri[B.id]); if (w) why = w; } catch { /* none */ } }
        items.push({ id: 'why', heading: false, label: why, disabled: true, run: () => {} });
      }
    } else {
      items.push({ id: 'header', heading: true, label: t('Graph'), detail: this.grp ? t('by {name}', { name: this.grp.label }) : '' });
      item('fit', t('Fit'), () => this.fit(true)); item('collapse-all', t('Collapse all'), () => this.collapseAll());
      item('display', t('Display options…'), () => { if (!this.disp) this._toggleDisp(); });
      if (this.opt.focus > 0) item('around-off', t('Around selection: off'), () => this.setOptions({ focus: 0 }));
      for (const s of this.o.sources || []) if (s.id !== this.o.source) item('source:' + s.id, t('Show: {name}', { name: s.label }), () => this.o.onSource && this.o.onSource(s.id));
      sep(); item('png', t('Export the view as PNG'), () => this._exportPng());
      const hid = this._hidden ? this._hidden.size : 0; if (hid) item('showhidden', t('Show {n} hidden nodes', { n: hid }), () => this._showHidden());
    }
    if (this.o.menuItems) { try { const r = this.o.menuItems(tg, items); if (Array.isArray(r)) { while (r.length && r[r.length - 1].sep) r.pop(); return r; } } catch { /* the host's items are optional */ } }
    return items;
  },
  _hideNodes(ids) {
    return this.enqueue(async () => {
      if (!this._hidden) this._hidden = new Set(); for (const i of ids) { this._hidden.add(i); this.universe[i] = 0; }
      if (this.sel && this.sel.type === 'node' && this._hidden.has(this.sel.id)) this._setSel(null, false);
      this.pulled.clear(); this.posCache.clear(); this.layout = new Layout(); this.ego = null; await this._buildRoots(); this._scene({ initial: true }); this.fit(false);
    });
  },
  _showHidden() {
    return this.enqueue(async () => {
      const H = this._hidden; if (!H || !H.size) return; for (const i of H) this.universe[i] = 1; H.clear();
      const { classes, text } = this.filter, S = this.store; for (let i = 0; i < S.n; i++) if (this.universe[i]) this.universe[i] = (!classes || S.types[i].some((x) => classes.has(x))) && (!text || S.sidx[i].includes(text) || S.iri[i].toLowerCase().includes(text)) ? 1 : 0;
      this.pulled.clear(); this.posCache.clear(); this.layout = new Layout(); await this._buildRoots(); this._scene({ initial: true }); this.fit(false);
    });
  },
  _exportPng() {
    const c = document.createElement('canvas'); c.width = this.canvas.width; c.height = this.canvas.height; const x = c.getContext('2d');
    x.fillStyle = this._T.bg; x.fillRect(0, 0, c.width, c.height); x.drawImage(this.canvas, 0, 0);
    c.toBlob((b) => { if (!b) return; const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'graph.png'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }, 'image/png');
  },
  closeMenu(restore = true) {
    const m = this._menu; if (!m) return; this._menu = null; m.el.remove();
    for (const [ev, fn, cap] of m.off) document.removeEventListener(ev, fn, cap);
    removeEventListener('blur', m.onBlur); if (restore) { try { this.canvas.focus({ preventScroll: true }); } catch { /* gone */ } }
  },
  isMenuOpen() { return !!this._menu; },
  openMenu(x, y, tg, o = {}) {
    if (!this.items || !this.items.length || this.dead) return null;
    this.tip.hidden = true; this.closeMenu(false); if (o.touch) this._cmAt = performance.now();   // a long press may also raise a contextmenu event: that one is ignored
    if (!document.getElementById('cmenuStyle')) {
      const st = document.createElement('style'); st.id = 'cmenuStyle';
      st.textContent = `.cmenu{position:fixed;z-index:80;min-width:210px;max-width:min(340px,92vw);max-height:min(76vh,640px);overflow:auto;padding:4px;background:var(--s1,#121826);border:1px solid var(--line2,#2a3550);border-radius:var(--r3,8px);box-shadow:var(--shadow-2,0 8px 24px rgba(0,0,0,.4));color:var(--ink,#e6ecf5);font-family:var(--font,ui-sans-serif,system-ui,sans-serif);font-size:13px;-webkit-touch-callout:none;user-select:none}
.cmenu .mi{display:flex;align-items:center;width:100%;min-height:30px;padding:0 12px;background:transparent;border:0;border-radius:6px;color:inherit;font:inherit;text-align:left;cursor:pointer}.cmenu .mi:hover,.cmenu .mi:focus{background:var(--s3,#1e2636);outline:none}.cmenu .mi[aria-disabled="true"]{color:var(--dim,#8b97ad);cursor:not-allowed}
.cmenu .msep{height:1px;background:var(--line,#1e2636);margin:4px 0}
.cmenu .ch{padding:6px 12px;margin-bottom:4px;border-bottom:1px solid var(--line,#1e2636);overflow-wrap:anywhere}.cmenu .ch b{display:block;font-weight:600}.cmenu .ch span{display:block;font-size:11px;color:var(--dim,#8b97ad)}`;
      document.head.appendChild(st);
    }
    const items = this._menuItems(tg || { type: 'bg' }), el = document.createElement('div');
    el.className = 'cmenu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', (items[0] && items[0].label) || t('Menu')); el.dataset.gvMenu = tg ? tg.type : 'bg';
    if (this.theme === 'light') el.dataset.theme = 'light';
    for (const it of items) {
      if (it.sep) { const s = document.createElement('div'); s.className = 'msep'; s.setAttribute('role', 'separator'); el.append(s); continue; }
      if (it.heading) { const hd = document.createElement('div'); hd.className = 'ch'; hd.setAttribute('role', 'presentation'); const b = document.createElement('b'); b.textContent = it.label; hd.append(b); if (it.detail) { const s = document.createElement('span'); s.textContent = it.detail; hd.append(s); } el.append(hd); continue; }
      const b = document.createElement('button'); b.type = 'button'; b.className = 'mi'; b.setAttribute('role', 'menuitem'); b.tabIndex = -1; b.dataset.id = it.id; b.textContent = it.label;
      if (it.disabled) { b.setAttribute('aria-disabled', 'true'); b.title = typeof it.disabled === 'string' ? it.disabled : ''; }
      b._it = it; el.append(b);
    }
    document.body.append(el);
    const w = el.offsetWidth, hh = el.offsetHeight; if (o.touch) y += 28;
    const px = Math.max(4, Math.min(x, innerWidth - w - 4)); let py = y + hh > innerHeight - 4 ? Math.max(4, y - hh - (o.touch ? 56 : 0)) : y; py = Math.max(4, Math.min(py, innerHeight - hh - 4));
    el.style.left = px + 'px'; el.style.top = py + 'px';
    const live = () => [...el.querySelectorAll('.mi')], enabled = () => live().filter((b) => b.getAttribute('aria-disabled') !== 'true');
    const focusAt = (list, i) => { if (!list.length) return; const b = list[(i + list.length) % list.length]; b.focus({ preventScroll: true }); if (b.offsetTop < el.scrollTop) el.scrollTop = b.offsetTop - 4; else if (b.offsetTop + b.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = b.offsetTop + b.offsetHeight - el.clientHeight + 4; };
    const activate = (b) => { const it = b && b._it; if (!it || b.getAttribute('aria-disabled') === 'true') return; this.closeMenu(true); try { const r = it.run(); if (r && r.catch) r.catch(() => {}); } catch { /* guarded */ } };
    const hold = !!o.touch, t0 = performance.now(); let released = hold ? 0 : -1e9;
    el.addEventListener('click', (e) => { if (hold && performance.now() - released < 450) return; const b = e.target.closest && e.target.closest('.mi'); if (b) activate(b); });
    el.addEventListener('keydown', (e) => {
      const l = enabled(), i = l.indexOf(document.activeElement), k = e.key;
      if (k === 'ArrowDown') { e.preventDefault(); focusAt(l, i < 0 ? 0 : i + 1); } else if (k === 'ArrowUp') { e.preventDefault(); focusAt(l, i < 0 ? -1 : i - 1); }
      else if (k === 'Home') { e.preventDefault(); focusAt(l, 0); } else if (k === 'End') { e.preventDefault(); focusAt(l, l.length - 1); }
      else if ((k === 'Enter' || k === ' ') && i >= 0) { e.preventDefault(); activate(l[i]); }
      else if (k === 'Escape') { e.preventDefault(); this.closeMenu(true); } else if (k === 'Tab') { e.preventDefault(); focusAt(l, i + (e.shiftKey ? -1 : 1)); }
      e.stopPropagation();
    });
    const onDown = (e) => { if (this._menu && !this._menu.el.contains(e.target)) { this.closeMenu(false); if (e.target === this.canvas && e.button === 0) { e.stopPropagation(); } } };
    const onWheel = (e) => { if (this._menu && !this._menu.el.contains(e.target)) this.closeMenu(false); };
    const onScroll = (e) => { if (this._menu && !this._menu.el.contains(e.target) && performance.now() - t0 > 400) this.closeMenu(false); };
    const onUp = () => { released = performance.now(); };
    const off = [['pointerdown', onDown, true], ['wheel', onWheel, { capture: true, passive: true }], ['scroll', onScroll, true], ['pointerup', onUp, true]];
    for (const [ev, fn, cap] of off) document.addEventListener(ev, fn, cap);
    const onBlur = () => this.closeMenu(false); addEventListener('blur', onBlur);
    this._menu = { el, items, off, onBlur };
    focusAt(enabled(), 0); this._emit('menu', { open: true, type: tg ? tg.type : 'bg', items: items.map((i) => i.id) });
    return items;
  },
  _menuAtItem() {   // the keyboard: next to the selected thing, else the middle of the canvas
    const r = this.canvas.getBoundingClientRect(), i = this._selIdx(), it = i >= 0 ? this.items[i] : null;
    const ok = !!it && Number.isFinite(it.x) && Number.isFinite(it.y), v = this.view; let x = ok ? r.left + it.x * v.k + v.x : r.left + this.W / 2, y = ok ? r.top + it.y * v.k + v.y + (it.h || 0) * v.k / 2 : r.top + this.H / 2; x = Math.max(r.left + 8, Math.min(r.right - 8, x)); y = Math.max(r.top + 8, Math.min(r.bottom - 8, y));
    const tg = it ? (it.kind === 'node' ? { type: 'node', id: it.id, iri: this.store.iri[it.id], name: this.store.display[it.id], item: it } : { type: 'cluster', cluster: it.cluster, name: it.cluster.label, item: it }) : { type: 'bg' };
    this.openMenu(x, y, tg);
  },

  // ----- state, teardown -----
  getState() {
    const S = this.store, items = this.items || []; const clusters = [], nodes = [];
    const nm = (it) => (it.kind === 'cluster' ? 'c:' + it.cluster.id : S.iri[it.id]);
    items.forEach((it) => {
      if (it.kind === 'cluster') clusters.push({ id: it.cluster.id, label: it.cluster.label, count: it.count, members: it.cluster.members.length, internal: it.internal || 0, level: it.cluster.level, highlight: [...this.hl].filter((m) => this.owner[m] === items.indexOf(it)).length, x: it.x, y: it.y });
      else nodes.push({ iri: S.iri[it.id], label: S.display[it.id], type: S.primary[it.id], cluster: it.cpath && it.cpath.length ? it.cpath[it.cpath.length - 1].slice(2) : null, x: it.x, y: it.y });
    });
    const edges = this.edges.map((e) => ({ from: nm(items[e.a]), to: nm(items[e.b]), predicate: e.both || e.sel ? S.preds[e.p].iri : e.fam, predicates: [...e.preds.entries()].map(([p, n]) => ({ iri: S.preds[p].iri, count: n })), count: e.n, kind: e.sel ? 'selected' : e.both ? 'node' : 'cluster', sel: e.sel }));
    const inner = items.reduce((a, it) => a + (it.internal || 0), 0);
    const total = items.reduce((a, it) => a + (it.kind === 'cluster' ? it.count : 1), 0);
    return {
      grouping: this.grp && this.grp.id, groupings: this.groupings.map((g) => ({ id: g.id, label: g.label, available: this.avail.get(g.id) !== false, levels: g.levels.length })),
      universe: S.n ? this.universe.reduce((a, b) => a + b, 0) : 0, nodeCount: S.n,
      expanded: [...this.expandOrder], path: this._path().map((c) => ({ id: c.id, label: c.label })), ego: this.ego ? { iri: S.iri[this.ego.id], hops: this.ego.hops } : null,
      clusters, nodes, edges,
      counts: { clusters: clusters.length, nodes: nodes.length, edges: edges.length, links: edges.reduce((a, e) => a + e.count, 0), innerLinks: inner, members: total, pulled: this.pulled.size },
      selected: this.sel ? (this.sel.type === 'node' ? S.iri[this.sel.id] : 'c:' + this.sel.id) : null, highlight: [...this.hl].map((i) => S.iri[i]),
      predicates: S.preds.map((p, i) => ({ iri: p.iri, label: p.short, count: p.count, family: p.fam, on: this.enabled.has(i) })), enabledPredicates: [...this.enabled].map((i) => S.preds[i].iri),
      flow: this.flow >= 0 ? S.preds[this.flow].iri : null, list: this.listMode, view: { ...this.view }, size: { w: this.W, h: this.H },
      options: { ...this.opt }, source: this.o.source || null, art: { on: this._artOn(), mode: this.opt.nodeArt, drawn: this._artDrawn }, flowAnim: { on: !!(this.opt.flowAnim && this.o.flowOf), running: this._flowRunning(), ...this._flowCounts, drawMs: Math.round(this.drawMs * 100) / 100 }, focus: { active: this.focusActive, hops: this.focusActive ? this.ego.hops : 0, hidden: this._focusHidden, stubs: this._focusStubs.length }, direction: this._static() ? this._arrDir || null : null, routed: this.routes ? this.routes.size : 0,
      layout: { alpha: this.layout.alpha, active: this.layout.active, steps: this.stepCount }, rendering: !!this.raf, frames: this.frames,
      listRows: this.listEl ? this.listEl.querySelectorAll('tbody tr').length : null, filter: { text: this.filter.text, classes: this.filter.classes ? [...this.filter.classes] : null },
    };
  },
  // a development aid: a point (canvas pixels) on the middle of each drawn edge
  edgeSample() { const o = []; for (const e of this.edges || []) { let p = null; if (e._sp && e._sp.length > 1) { let b = 0; for (let i = 1; i < e._sp.length; i++) { const l = Math.hypot(e._sp[i][0] - e._sp[i - 1][0], e._sp[i][1] - e._sp[i - 1][1]); if (l > b) { b = l; p = { x: (e._sp[i][0] + e._sp[i - 1][0]) / 2, y: (e._sp[i][1] + e._sp[i - 1][1]) / 2 }; } } } else if (e._g) p = { x: (e._g.x0 + e._g.x1) / 2, y: (e._g.y0 + e._g.y1) / 2 }; if (p) o.push({ ...p, a: e.a, b: e.b }); } return o; },
  // a development aid: the mean time of n full redraws (ms)
  bench(n = 30) { const t0 = performance.now(); for (let i = 0; i < n; i++) this._draw(); return (performance.now() - t0) / n; },
  // how many routed edges pass under a box that is not one of their ends (the box covers them when drawn); right-angled edges only
  routeStats() {
    const items = this.items || []; let edges = 0, crossing = 0, total = 0;
    for (const e of this.edges || []) {
      if (e.stub) continue; edges++; let n = 0; const P = this._route(e);
      for (let i = 1; i < P.length; i++) {
        const x0 = Math.min(P[i - 1][0], P[i][0]), x1 = Math.max(P[i - 1][0], P[i][0]), y0 = Math.min(P[i - 1][1], P[i][1]), y1 = Math.max(P[i - 1][1], P[i][1]);
        for (let j = 0; j < items.length; j++) { if (j === e.a || j === e.b) continue; const it = items[j]; if (x1 > it.x - it.w / 2 + 1 && x0 < it.x + it.w / 2 - 1 && y1 > it.y - it.h / 2 + 1 && y0 < it.y + it.h / 2 - 1) n++; }
      }
      if (n) { crossing++; total += n; }
    }
    return { edges, crossing, crossings: total, boxes: items.length };
  },
  destroy() {
    this.dead = true; if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._vis); if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; if (this.ro) this.ro.disconnect();
    clearTimeout(this._rlT); clearTimeout(this._lp); this.closeMenu(false); this.root.remove(); this.sub.clear();
  },
});

function makeController(v) {
  const c = {
    ready: v.ready.then(() => c),
    refresh: () => v.refresh(), focus: (i) => v.focus(i), select: (i) => v.select(i), highlight: (a) => v.highlight(a), setGrouping: (i) => v.setGrouping(i),
    setFilter: (f) => v.setFilter(f), setFlow: (p) => v.setFlow(p), expand: (i) => v.expand(i), expandAll: (i, n) => v.expandAll(i, n), collapse: (i) => v.collapse(i), collapseAll: () => v.collapseAll(),
    expandNeighbours: (i) => v.expandNeighbours(i), ego: (i, n) => v.egoView(i, n), exitEgo: () => v.exitEgo(), search: (t) => v.search(t), clusterMembers: (i) => v.clusterMembers(i),
    setList: (b) => v.setList(b), updateStates: () => v.updateStates(), updateFlows: () => v.updateFlows(), resize: () => v.resize(), getState: () => v.getState(), on: (e, f) => v.on(e, f), destroy: () => v.destroy(),
    setOptions: (o) => v.setOptions(o), getOptions: () => v.getOptions(), routeStats: () => v.routeStats(), bench: (n) => v.bench(n), edgeSample: () => v.edgeSample(),
    openMenu: (x, y, tg) => v.openMenu(x, y, tg), closeMenu: () => v.closeMenu(), isMenuOpen: () => v.isMenuOpen(),
    up: () => v.up(), fit: () => v.fit(true), whenIdle: () => v.q.then(() => new Promise((r) => { const t = () => (v.layout.active || v.anim ? setTimeout(t, 40) : r()); t(); })),
  };
  c.ready.catch(() => {});
  return c;
}

export function mountGraphView(container, options) { return makeController(new GraphView(container, options || {})); }
