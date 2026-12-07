// SPARQL: the catalogue of ready examples at run time (examples.js holds the data), the lazy wasm engine (the house + services file, the weather
// file, or both merged into one store in the browser) and turning an engine answer into a result the page can show and highlight.
import { app } from './app.js';
import { pretty } from './classes.js';
import { PREFIXES } from './shared.js';
import { t, L, dl, has as hasT, lang, fmtNum } from './i18n.js';
import { catalogue, withPrefixes, sampleSelection, IRI_BASE as CAT_IRI } from './examples.js';
import './session-graph.js';   // app.session: the graph of what the page computes (built only when asked)

// ---------- names that come from the data, in the current language ----------
// English keeps the source text exactly as it is (the checks read it); other languages take the data's own translations
// (`labels` on a thing, the tables of app.systems.i18n) and fall back to the English text when one is missing.
export const nameOf = (x, fb) => (x == null ? (fb ?? '') : lang === 'en' ? (x.label ?? fb ?? '') : L(x, x.label ?? fb ?? ''));
export const dn = (table, id, fb) => (lang === 'en' && fb != null ? fb : dl(table, id, fb));
export const houseName = n => dn(n.k === 'Space' ? 'rooms' : 'houseElements', n.n, n.l);
export const ifcName = c => dn('ifcClasses', c, pretty(c));
export const stateName = v => dn('stateValues', v, v);
// state variables, their levels and values, units: the data's own `labels`, else the tables by id
export const varName = d => (lang === 'en' ? d.label : d.labels ? L(d) : dl('stateVariables', d.id, d.label));
export const levelName = l => (lang === 'en' ? l.label : l.labels ? L(l) : dl('levels', l.id, l.label));
export const valueName = o => (lang === 'en' ? o.label : o.labels ? L(o) : dl('stateValues', o.value, o.label));
export const unitName = d => (lang === 'en' ? (d.unitLabel || '') : dl('units', d.unit, d.unitLabel || ''));
// the name on screen of anything that has an id: a house element or room (guid), a thing of the services layer (a device, a run, a
// structural element). English keeps the text the code has (`fb`, else the model's own label); other languages take the data's names.
export const thingName = (id, fb) => {
  const n = app.nodeByGuid && app.nodeByGuid.get(id), th = n ? null : app.svc && app.svc.thingFor && app.svc.thingFor(id);
  if (lang === 'en') return fb ?? (n ? n.l : th ? th.d.label : String(id ?? ''));
  return n ? houseName(n) : th ? nameOf(th.d, fb) : (fb ?? String(id ?? ''));
};
export const scenarioName = (id, fb) => { const s = app.systems && app.systems.scenarios && app.systems.scenarios.find(x => x.id === id); return s ? nameOf(s, fb) : (fb ?? String(id ?? '')); };
// a free-text value of the data (a material, a note) the page has a translation for; anything else as it is
export const textName = s => (lang !== 'en' && typeof s === 'string' && hasT(s) ? t(s) : s);
export const roomLabel = lbl => { const r = app.systems && app.systems.rooms && app.systems.rooms.find(x => x.label === lbl); return r ? nameOf(r, lbl) : lbl; };
export const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
// a number with the language's separators; English keeps the plain digits
export const fx = (v, d = 1) => (lang === 'en' ? (+v).toFixed(d) : fmtNum(+v, { minimumFractionDigits: d, maximumFractionDigits: d }));
export const nf = v => (lang === 'en' ? String(v) : fmtNum(v));

export const RETE = 'https://data.graphplaza.com/cad/fzk-haus-2016-12-21.rete';
// With the services layer the engine reads the combined graph (house + services + thermal inputs) and
// falls back to the house-only file when that one is not there.
export const PRE_SERVICES = `
PREFIX brick: <https://brickschema.org/schema/Brick#>
PREFIX sys: <https://w3id.org/rete/cad/sys#>
PREFIX s: <https://w3id.org/rete/cad/fzk-haus/sys/>`;
export const IRI_BASE = 'https://w3id.org/rete/cad/fzk-haus/';
export const QNS = `PREFIX bot: <https://w3id.org/bot#>
PREFIX cad: <https://w3id.org/rete/cad#>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geo3: <https://w3id.org/rete/geo3#>
PREFIX geof3: <https://w3id.org/rete/geo3/function/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>`;

const nodes = () => app.graph.nodes;
const floorOf = n => (n.st >= 0 && app.graph.storeys[n.st]) ? dn('storeys', n.st, app.graph.storeys[n.st].l) : '—';
export { floorOf };

// ---------- the catalogue at run time ----------
// The thing the user selected, as a graph IRI: { iri, kind: 'room' | 'house' | 'svc', label }, or null.
export function currentSelection() {
  const s = app.selectedInfo && app.selectedInfo(); if (!s) return null;
  if (s.kind === 'pickable') { const b = app.systems && app.systems.base; return b ? { iri: b + s.id, kind: 'svc', label: s.label } : null; }
  return { iri: CAT_IRI + s.id, kind: s.kind === 'room' ? 'room' : 'house', label: s.label };
}
const STORE_NOTE = { all: '# Store: the house, the services and the weather in one store (built in the page from the two .rete files).', weather: '# Store: the weather file alone.',
  session: '# Store: the session graph alone (what the page computes: sun, thermal day, energy day, weather used, live state, measurements; built when asked).',
  allsession: '# Store: the house, the services, the weather and the session graph in one store (built in the page on demand; Rebuild after something changed).' };
// [{ id, category, title, description, label, desc, graph, store, level, needs, ready, query, text, q, highlight, hide, link, labelCols, expect, min }]
// `query` and `text` follow the selection (getters); `text` is what the console shows: notes, PREFIX lines and the query; `q` is the same for list_examples.
export function makeExamples() {
  const cache = new Map();
  const at = sel => { const k = sel ? sel.iri : ''; let l = cache.get(k); if (!l) { l = catalogue({ t, lang, sel }); cache.set(k, l); if (cache.size > 8) cache.delete(cache.keys().next().value); } return l; };
  const base = at(null);
  return base.map((b, i) => {
    const live = () => {
      const sel = currentSelection(), ok = !b.needs || (!!sel && (b.needs !== 'room' || sel.kind === 'room'));
      const use = b.needs ? (ok ? sel : sampleSelection(b.sample)) : null;
      return { ok, sel: use, entry: at(use)[i] };
    };
    const e = { id: b.id, category: b.category, title: b.title, description: b.description, label: b.title, desc: b.description, graph: b.graph, store: b.store, level: b.level, needs: b.needs,
      highlight: b.highlight, hide: b.hide, link: b.link, labelCols: b.labelCols, expect: b.expect, min: b.min, allowEmpty: b.allowEmpty, sample: b.sample, prepare: b.prepare, prepareLabel: b.prepareLabel };
    Object.defineProperties(e, {
      ready: { get: () => live().ok, enumerable: true },
      selection: { get: () => live().sel, enumerable: false },
      query: { get: () => live().entry.query, enumerable: true },
      text: { get: () => { const l = live(), notes = [];
        if (b.needs) notes.push(l.ok ? `# ${t('Selection')}: ${l.sel.label} <${l.sel.iri}>` : `# ${t('Nothing is selected: the sample is used')}: ${l.sel ? l.sel.label : ''}. ${t('Select something and open the example again.')}`);
        if (STORE_NOTE[b.store]) notes.push(STORE_NOTE[b.store]);
        return (notes.length ? notes.join('\n') + '\n' : '') + withPrefixes(l.entry.query); }, enumerable: true },
      q: { get: () => e.text, enumerable: true },
    });
    return e;
  });
}
// can the page run this example (the services layer and the weather are optional)?
export const exampleAvailable = e => (![].concat(e.graph).includes('services') || !!app.systems) && (![].concat(e.graph).includes('land') || !!app.land) && (![].concat(e.graph).includes('weather') || !!app.weather) && (![].concat(e.graph).includes('session') || !!app.session);
// run one catalogue entry: the answer as a result (highlights, hidden helper columns, links), or { needsSelection: true }
export async function runEntry(e, onMsg, opts = {}) {
  if (!e.ready) return { needsSelection: true, needs: e.needs };
  const text = e.text, j = await runSparql(text, onMsg, { store: e.store, quiet: opts.quiet });
  const r = toResult(e.title, j, { highlight: e.highlight, hide: e.hide, link: e.link });
  r.query = text; r.source = 'ready'; r.entry = e.id; r.store = e.store; r.category = e.category; return r;
}

// ---------- the engine ----------
// Three stores: 'main' is the house, the services and the thermal inputs (ONE .rete), 'weather' is the weather file, 'all' is both merged into one store in
// the browser: the quads of both files are exported (Graph.quads) and built again (build_bytes, N-Quads): ~0.65 s and ~0.16 GB of heap in Node for 111,011 quads.
let wasmMod = null, mainEngine = null, mainLoading = null, mainBytes = null, weatherEngine = null, landEngine = null, allEngine = null, allLoading = null, storeMode = 'main';
const storeInfos = {};
export const getStore = () => storeMode;
export function setStore(mode) { if (!['main', 'weather', 'land', 'all', 'session', 'allsession', 'analysis'].includes(mode)) throw new Error('store must be main, weather, land, all, session, allsession or analysis'); if (mode === storeMode) return; storeMode = mode; app.queryStore = mode; app.emit('store', { store: mode }); }
export const storeInfo = mode => storeInfos[mode] || null;
let wasmLoading = null;   // one flight: a second caller must not get the module before its wasm is initialised
async function wasm() { if (!wasmMod) { if (!wasmLoading) wasmLoading = (async () => { const m = await import('../engine/rete_wasm.js'); await m.default(); wasmMod = m; })(); await wasmLoading; } return wasmMod; }
async function fetchBytes(urls) {
  for (const url of urls) { try { const r = await fetch(url); if (!r.ok) continue; return { url, bytes: new Uint8Array(await r.arrayBuffer()) }; } catch { /* try the next */ } }
  return null;
}
export function getEngine(onMsg, store = 'main') {
  if (store === 'weather') return weatherGraph(onMsg);
  if (store === 'land') return landGraph(onMsg);   // the land file alone (terrain, covers, soils, plants, root zones, conflicts), fetched when asked; with the house, services and weather it is the 'all' store (allGraph)
  if (store === 'all') return allGraph(onMsg);
  if (store === 'session') return sessionGraph();
  if (store === 'allsession') return allSessionGraph(onMsg);
  if (store === 'analysis') return analysisGraph(onMsg);
  if (mainEngine) return Promise.resolve(mainEngine);
  if (mainLoading) return mainLoading;
  mainLoading = (async () => {
    if (onMsg) onMsg(t('loading the query engine + graph (~9 MB, once)…'));
    const m = await wasm();
    const got = await fetchBytes(app.systems && app.SYSTEMS_RETE ? [app.SYSTEMS_RETE, RETE] : [RETE]);
    if (!got) throw new Error(t('could not load the graph file.'));
    const { url, bytes } = got; app.graphSource = url; mainBytes = bytes;
    const t0 = performance.now();
    mainEngine = new m.Graph(bytes); if (onMsg) onMsg('');
    let triples = null; try { triples = JSON.parse(mainEngine.info()).quads; } catch { /* older engine */ }
    let card = null; try { card = JSON.parse(mainEngine.card()); } catch { /* no card */ }
    app.graphInfo = { url, combined: /systems/.test(url || ''), triples, bytes: bytes.length, card };
    storeInfos.main = { triples, bytes: bytes.length, url };
    if (app.log) app.log('info', 'data', `${t('Graph opened: {name}', { name: String(url).split('/').pop() })} · ${t('{n} bytes', { n: bytes.length })} · ${triples != null ? t('{n} triples', { n: triples }) + ' · ' : ''}${Math.round(performance.now() - t0)} ms`);
    app.emit('graph', app.graphInfo);
    return mainEngine;
  })();
  mainLoading.catch(() => { mainLoading = null; });
  return mainLoading;
}
async function landGraph(onMsg) {
  if (landEngine) return landEngine;
  if (onMsg) onMsg(t('loading the land graph…'));
  const m = await wasm(), got = await fetchBytes(app.LAND_RETE && app.land ? [app.LAND_RETE] : []);
  if (!got) throw new Error(t('could not load the graph file.'));
  landEngine = new m.Graph(got.bytes); storeInfos.land = { triples: JSON.parse(landEngine.info()).quads, bytes: got.bytes.length, url: got.url }; if (onMsg) onMsg('');
  app.emit('graph', app.graphInfo); return landEngine;
}
let weatherLoading = null;   // one load at a time: the weather panel (weather.js) and this panel share the store
function weatherGraph(onMsg) {
  if (weatherEngine) return Promise.resolve(weatherEngine);
  if (weatherLoading) return weatherLoading;
  if (onMsg) onMsg(t('loading the weather graph…'));
  weatherLoading = (async () => {
    const m = await wasm(), got = await fetchBytes(app.WEATHER_RETE ? [app.WEATHER_RETE] : []);
    if (!got) throw new Error(t('could not load the graph file.'));
    weatherEngine = new m.Graph(got.bytes); storeInfos.weather = { triples: JSON.parse(weatherEngine.info()).quads, bytes: got.bytes.length, url: got.url }; if (onMsg) onMsg('');
    app.emit('graph', app.graphInfo); return weatherEngine;
  })();
  weatherLoading.catch(() => {}).then(() => { weatherLoading = null; });
  return weatherLoading;
}
function allGraph(onMsg) {
  if (allEngine) return Promise.resolve(allEngine);
  if (allLoading) return allLoading;
  allLoading = (async () => {
    const main = await getEngine(onMsg, 'main'), m = await wasm();
    if (onMsg) onMsg(t('building one store from the house, services and weather files…'));
    const t0 = performance.now(), got = await fetchBytes(app.WEATHER_RETE ? [app.WEATHER_RETE] : []);
    if (!got) throw new Error(t('could not load the graph file.'));
    const wg = new m.Graph(got.bytes); let text = '';
    const lgot = app.land && app.LAND_RETE ? await fetchBytes([app.LAND_RETE]) : null, lg = lgot ? new m.Graph(lgot.bytes) : null;   // the land graph joins the store when the land file is there (read only by this store, lazily)
    for (const g of [main, wg, lg].filter(Boolean)) { const c = g.quads(null, null, null, null); try { for (;;) { const part = c.next_nquads(50000); if (!part) break; text += part; } } finally { c.free(); } }
    wg.free(); if (lg) lg.free();
    const bytes = m.build_bytes(new TextEncoder().encode(text), 'nq', '', '');
    allEngine = new m.Graph(bytes); text = '';
    let triples = null; try { triples = JSON.parse(allEngine.info()).quads; } catch { /* older engine */ }
    const ms = Math.round(performance.now() - t0); storeInfos.all = { triples, bytes: bytes.length, ms };
    if (app.log) app.log('info', 'data', `${t('One store built from the house, services and weather files')} · ${t('{n} triples', { n: triples })} · ${t('{n} bytes', { n: bytes.length })} · ${ms} ms`);
    if (onMsg) onMsg(''); app.emit('graph', app.graphInfo);
    return allEngine;
  })();
  allLoading.catch(() => { allLoading = null; });
  return allLoading;
}
// ---- the session graph (session-graph.js) alone, and merged with the house, the services and the weather ----
// The merged store costs a few hundred ms to a second to build (the quads of the two files are exported and built again with the session's N-Triples), so it is
// built on demand and NOT on every change: after the session changed it stays as it was, `sessionStale()` says so and `rebuildStore('allsession')` builds it again.
let allSessEngine = null, allSessLoading = null, allBaseText = null, allSessKey = '';
const sessionKey = () => { const s = app.session && app.session.stats(); return s && s.built ? s.builds + '|' + s.at : ''; };
async function sessionGraph() {
  const g = await app.session.graph(); const s = app.session.stats(); storeInfos.session = { triples: s.triples, bytes: s.bytes, ms: s.ms, buildMs: s.buildMs, stale: false }; return g;
}
export const sessionStale = mode => (mode === 'session' ? !!app.session && app.session.dirty() : mode === 'allsession' ? !!allSessEngine && (allSessKey !== sessionKey() || app.session.dirty()) : false);
export async function rebuildStore(mode, onMsg) { if (mode === 'session') { await app.session.rebuild(); await sessionGraph(); app.emit('graph', app.graphInfo); return storeInfos.session; } if (mode === 'allsession') { await allSessionGraph(onMsg, true); return storeInfos.allsession; } return null; }
function allSessionGraph(onMsg, force) {
  if (allSessEngine && !force) return Promise.resolve(allSessEngine);
  if (allSessLoading) return allSessLoading;
  allSessLoading = (async () => {
    await app.session.graph();   // a fresh session (rebuilt when something changed)
    const m = await wasm(), t0 = performance.now();
    if (!allBaseText) {
      const main = await getEngine(onMsg, 'main'), got = await fetchBytes(app.WEATHER_RETE ? [app.WEATHER_RETE] : []), wg = got ? new m.Graph(got.bytes) : null; let text = '';
      const lgot = app.land && app.LAND_RETE ? await fetchBytes([app.LAND_RETE]) : null, lg = lgot ? new m.Graph(lgot.bytes) : null;
      if (onMsg) onMsg(t('building one store from the house, services and weather files…'));
      for (const g of [main, wg, lg].filter(Boolean)) { const c = g.quads(null, null, null, null); try { for (;;) { const part = c.next_nquads(50000); if (!part) break; text += part; } } finally { c.free(); } }
      if (wg) wg.free(); if (lg) lg.free(); allBaseText = text;
    }
    const bytes = m.build_bytes(new TextEncoder().encode(allBaseText + app.session.nt()), 'nq', '', ''), g = new m.Graph(bytes), old = allSessEngine; allSessEngine = g; allSessKey = sessionKey();
    if (old) { try { old.free(); } catch { /* gone */ } }
    let triples = null; try { triples = JSON.parse(g.info()).quads; } catch { /* older engine */ }
    const ms = Math.round(performance.now() - t0); storeInfos.allsession = { triples, bytes: bytes.length, ms };
    if (app.log) app.log('info', 'data', `${t('One store built from the house, services, weather and session graphs')} · ${t('{n} triples', { n: triples })} · ${t('{n} bytes', { n: bytes.length })} · ${ms} ms`);
    if (onMsg) onMsg(''); app.emit('graph', app.graphInfo);
    return g;
  })();
  allSessLoading.then(() => { allSessLoading = null; }, () => { allSessLoading = null; });
  return allSessLoading;
}
// ---- the analysis store (analysis-graph.js): the house and services graph, the tracked fea/analysis.rete (vocabulary, material table, equations) and what the
// analyses of this session wrote (models, runs, results), in one store. Built when asked and built again when a part changed since (a second or less).
let anaEngine = null, anaLoading = null, anaBaseText = null, anaKey = '';
export const engineModule = () => wasm();
export const analysisStale = () => !!anaEngine && !!app.analysis && anaKey !== app.analysis.key();
async function analysisGraph(onMsg) {
  if (!app.analysis) await import('./analysis-graph.js');
  if (anaEngine && anaKey === app.analysis.key()) return anaEngine;
  if (anaLoading) return anaLoading;
  anaLoading = (async () => {
    const m = await wasm(), t0 = performance.now();
    if (!anaBaseText) {
      const main = await getEngine(onMsg, 'main'), table = await app.analysis.table(); let text = '';
      if (onMsg) onMsg(t('building one store from the house, the services and the analyses…'));
      for (const g of [main, table]) { const c = g.quads(null, null, null, null); try { for (;;) { const part = c.next_nquads(50000); if (!part) break; text += part; } } finally { c.free(); } }
      anaBaseText = text;
    }
    const key = app.analysis.key(), bytes = m.build_bytes(new TextEncoder().encode(anaBaseText + app.analysis.nt()), 'nq', '', ''), g = new m.Graph(bytes), old = anaEngine; anaEngine = g; anaKey = key;
    if (old) { try { old.free(); } catch { /* gone */ } }
    let triples = null; try { triples = JSON.parse(g.info()).quads; } catch { /* older engine */ }
    const ms = Math.round(performance.now() - t0); storeInfos.analysis = { triples, bytes: bytes.length, ms };
    if (app.log) app.log('info', 'data', `${t('One store built from the house, the services and the analyses')} · ${t('{n} triples', { n: triples })} · ${t('{n} bytes', { n: bytes.length })} · ${ms} ms`);
    if (onMsg) onMsg(''); app.emit('graph', app.graphInfo);
    return g;
  })();
  anaLoading.then(() => { anaLoading = null; }, () => { anaLoading = null; });
  return anaLoading;
}
export const cleanTerm = t => {
  if (t == null) return ''; if (String(t)[0] === '<') return String(t).slice(1, -1);
  const m = String(t).match(/^"([\s\S]*)"(?:@[\w-]+|\^\^.*)?$/); return m ? m[1] : String(t);
};
// a thing of the services layer: <base + id>
export const pickOf = t => { if (!t || String(t)[0] !== '<') return null; const b = app.systems && app.systems.base; const iri = String(t).slice(1, -1); return b && iri.startsWith(b) ? iri.slice(b.length) : null; };
// a thing a result can name and light up: a thing of the services layer, or a room or the door of the designed cellar (basement.js)
export const isPick = id => !!((app.svc && app.svc.has(id)) || (app.basement && app.basement.has(id)));
export const pickKind = id => { if (app.basement && app.basement.isRoom(id)) return 'rooms'; const th = app.svc && app.svc.thingFor(id); return th && th.kind === 'run' ? 'runs' : th && th.system === 'structure' ? 'structure' : 'devices'; };
export const resolveNode = t => {
  if (!t || String(t)[0] !== '<') return null; const iri = String(t).slice(1, -1);
  return iri.startsWith(IRI_BASE) ? app.nodeByGuid.get(iri.slice(IRI_BASE.length)) : null;
};
// run a query; returns the engine's JSON ({kind, vars, rows} or {kind:'ask', boolean})
export async function runSparql(q, onMsg, opts = {}) {
  const store = opts.store || storeMode;
  const brief = String(q).replace(/PREFIX[^\n]*\n?/g, '').replace(/^#[^\n]*\n/gm, '').replace(/\s+/g, ' ').trim().slice(0, 160);
  let j, t0;
  try {
    if (store === 'weather' && app.weather && app.weather.sparql) { j = await app.weather.sparql(q); t0 = performance.now() - (j.ms || 0); }
    else { const g = await getEngine(onMsg, store); t0 = performance.now(); j = JSON.parse(g.query(q, 'json')); }
  }
  catch (e) { if (app.log) app.log('error', 'query', t('Query failed: {m}', { m: String(e.message || e).slice(0, 200) }), { query: brief }); throw e; }
  j.ms = Math.round(performance.now() - t0);
  if (app.log && !opts.quiet) app.log('info', 'query', `${lang !== 'en' && j.kind ? String(j.kind).toUpperCase() : (j.kind || t('query'))}: ${j.rows ? t('{n} rows', { n: j.rows.length }) : j.boolean != null ? String(j.boolean) : ''} · ${j.ms} ms`, { query: brief });
  return j;
}
// the facts of one IRI, as a DESCRIBE would give them: what it says (first 200) and what points at it (first 100)
export async function describeIri(iri) {
  const o = await runSparql(`SELECT ?p ?o WHERE { <${iri}> ?p ?o } LIMIT 201`), i = await runSparql(`SELECT ?s ?p WHERE { ?s ?p <${iri}> } LIMIT 100`);
  return { iri, out: o.rows.slice(0, 200).map(r => ({ p: r.p, o: r.o })), in: i.rows.map(r => ({ s: r.s, p: r.p })), truncated: o.rows.length > 200, source: String(app.graphSource || '').split('/').pop() };
}
function prefixParts(i) { for (const [ns, p] of Object.entries(PREFIXES)) if (i.startsWith(ns)) { const rest = i.slice(ns.length); if (/^[A-Za-z0-9_-]+$/.test(rest)) return [p, ns, rest]; } return null; }
export function toTurtle(iri, d) {
  const used = new Map(); const term = t => { t = String(t); if (t[0] === '<') { const i = t.slice(1, -1), pf = prefixParts(i); if (pf) { used.set(pf[0], pf[1]); return pf[0] + ':' + pf[2]; } return t; } return t; };
  const lines = d.out.map(x => `  ${term(x.p)} ${term(x.o)}`);
  const inc = d.in.map(x => `${term(x.s)} ${term(x.p)} <${iri}> .`);
  const head = [...used].map(([p, ns]) => `@prefix ${p}: <${ns}> .`).join('\n');
  return (head ? head + '\n\n' : '') + (lines.length ? `<${iri}>\n` + lines.join(' ;\n') + ' .\n' : '') + (inc.length ? '\n' + inc.join('\n') + '\n' : '');
}
// engine answer -> the shape the result table and the 3D highlight use
//   opts.highlight: the columns whose things light up in 3D (all columns when absent); opts.hide: helper columns left out of the table;
//   opts.link: { visible column: hidden column }, the visible cell stands for the thing of the hidden one (click, select).
//   The result also says how many things of each kind it holds (kinds): house rooms and elements, devices, runs, structure parts.
export function toResult(label, j, opts = {}) {
  const hide = new Set(opts.hide || []), only = opts.highlight && opts.highlight.length ? new Set(opts.highlight) : null, link = opts.link || {};
  const cols = j.vars.filter(v => !hide.has(v)).map(v => ({ k: v, h: v }));
  const idxs = [], seen = new Set(), picks = [], seenP = new Set(), kinds = { rooms: 0, elements: 0, devices: 0, runs: 0, structure: 0 };
  const rows = j.rows.map(row => {
    const r = {}, refs = {};
    for (const v of j.vars) {
      r[v] = cleanTerm(row[v]); const nn = resolveNode(row[v]); if (nn) refs[v] = { i: nn.i };
      const pid = pickOf(row[v]); if (pid && isPick(pid)) { r[v] = 's:' + pid; refs[v] = { p: pid }; }
    }
    for (const [vis, src] of Object.entries(link)) if (refs[src] && !refs[vis]) refs[vis] = refs[src];
    let first = null;
    for (const v of j.vars) {
      if (only && !only.has(v)) continue; const ref = refs[v]; if (!ref) continue; if (!first) first = ref;
      if (ref.i != null) { if (!seen.has(ref.i)) { seen.add(ref.i); idxs.push(ref.i); if (app.graph.nodes[ref.i].k === 'Space') kinds.rooms++; else kinds.elements++; } }
      else if (!seenP.has(ref.p)) { seenP.add(ref.p); picks.push(ref.p); kinds[pickKind(ref.p)]++; }
    }
    if (Object.keys(refs).length) r.__ref = refs;
    if (first) { if (first.i != null) r.__i = first.i; else r.__p = first.p; }
    return r;
  });
  return { label, cols, rows, idxs, picks, kinds, ms: j.ms };
}
// "rooms 3 · house elements 5 · devices 2 · cables and pipes 4 · structure parts 1": what a result lights up, by kind
export function kindsText(r) {
  let k = r.kinds;
  if (!k) { k = { rooms: 0, elements: 0, devices: 0, runs: 0, structure: 0 };   // a result that did not come from toResult (a scenario, a validation): count what it holds
    for (const i of r.idxs || []) { const n = app.graph.nodes[i]; if (n && n.k === 'Space') k.rooms++; else k.elements++; }
    for (const id of r.picks || []) k[pickKind(id)]++; }
  const parts = [[k.rooms, t('rooms')], [k.elements, t('house elements')], [k.devices, t('devices')], [k.runs, t('cables and pipes')], [k.structure, t('structure parts')]];
  return parts.filter(p => p[0]).map(p => p[1] + ' ' + p[0]).join(' · ');
}
