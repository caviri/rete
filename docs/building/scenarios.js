// Scenarios: the model behind the overview (scenario-view.js) and the editor (scenario-editor.js). No DOM here.
//
// A scenario has three parts, each in the technology that fits it:
//   1. WHAT CHANGES   a list of steps: `select` (ids, or a SPARQL SELECT whose rows are the things) + `set` {state}, or a `param` (weather, date and time, energy).
//                     The graph files are read-only (the engine has no SPARQL UPDATE): a SELECT chooses the targets, the page's state store changes them.
//   2. WHAT FOLLOWS   computed by the page's own mechanisms: supply propagation over brick:feeds (the rule of the data), structural support over sys:bearsOn,
//                     the thermal model. `impactOf(assign)` is the PURE version (nothing in the page changes); `run` applies it.
//   3. WHAT MUST HOLD SHACL shapes (core SHACL, Turtle) run on a small STATE GRAPH built in the browser from the scenario (state-graph.js).
//
// The document: { id, source: 'data' | 'mine', labels {en,es,de}, description, descriptions {en,es,de}, category, icon, tags[],
//                 steps: [{ select: {ids[]} | {sparql}, set: {state} } | { param: {weather} | {time} | {energy} }],
//                 expect: { shaclTurtle, labels } }
//
// app.scenarios = { list, get, run, stop, reset, preview, clearPreview, impact, plan, save, remove, duplicate, create, export, import, edit, record,
//                   stateGraph, validate, expect, parseUpdate, toUpdate, categories, templates, summary, linkParam, active, thingMeta }
// events: 'scenarios' { what } when the list changes; 'scenario' (shared with systems.js) when one starts or ends; 'scenariorecord' { on, steps }
import { app } from './app.js';
import { t, lang, L, dl } from './i18n.js';
import { thingName, runSparql, pickOf, resolveNode, IRI_BASE, nameOf } from './queries.js';
import { PREFIXES, prefixLines } from './shared.js';
import { defineCommands } from './commands.js';

const SYS = 'https://w3id.org/rete/cad/sys#', CAD = 'https://w3id.org/rete/cad#';
export const CATS = [
  { id: 'electrical', label: 'Electrical', color: '#f5b301' }, { id: 'water', label: 'Water', color: '#2f9bd6' }, { id: 'climate', label: 'Heating and ventilation', color: '#f97316' },
  { id: 'network', label: 'Network', color: '#3b82f6' }, { id: 'structure', label: 'Structure', color: '#8d99ae' }, { id: 'weather', label: 'Weather', color: '#5fb3c9' },
  { id: 'energy', label: 'Energy', color: '#2fbf71' }, { id: 'mixed', label: 'Mixed', color: '#a78bfa' },
];
const SYS_CAT = { electrical: 'electrical', lighting: 'electrical', safety: 'electrical', 'water-cold': 'water', 'water-hot': 'water', reservoir: 'water', drainage: 'water', heating: 'climate', ventilation: 'climate', cooling: 'climate', network: 'network', structure: 'structure', energy: 'energy', flue: 'climate', tv: 'network', 'weather-station': 'weather' };
const NO_WORD = { electrical: 'no power', lighting: 'no power', safety: 'no power', network: 'no connection', 'water-cold': 'no water', reservoir: 'no water', 'water-hot': 'no hot water', drainage: 'no drainage', heating: 'no heat', ventilation: 'no air', cooling: 'no cooling', tv: 'no TV signal', 'weather-station': 'no reading', flue: 'no draught' };
const EXTRA_BLOCK = { 'street-supply': ['off'], 'street-telecom': ['off'] };   // the same two sources systems.js lets the page switch
const TAP_TYPES = new Set(['sink', 'basin', 'shower', 'wc', 'outdoor-tap', 'dishwasher', 'washing-machine']);
const KEY = 'reteBuilding.scenarios.v1';
const clone = o => JSON.parse(JSON.stringify(o));
const uniq = a => [...new Set(a)];

let svc = null, data = null, builtins = [], mine = [], BLOCK = null, structMap = null, openingMap = null, roomByLabel = null, baseline = null, roomTotals = null;
let cur = null, lastEvent = null, applying = false, previewing = false;
const resolvedCache = new Map(), impactCache = new Map();

// ---------------------------------------------------------------- the things a scenario can act on
const structIds = () => {
  if (structMap || !app.structure) return structMap || new Map();
  structMap = new Map(); for (const e of app.structure.list()) { structMap.set(e.id, e.id); if (e.ifc) structMap.set(e.ifc, e.id); }
  return structMap;
};
const openings = () => (openingMap || (openingMap = new Map(((app.systems && app.systems.openings) || []).map(o => [o.guid, o]))));
const tapSet = () => new Set((svc.tapList ? svc.tapList() : []).map(x => x.id));
// A thing with no state that a scenario of the data cuts (the pull box of the weather station: "the cable is cut"). In the data `off` means the thing is cut, whatever its type: what lies
// behind it over brick:feeds is the scenario's affected set. The page gives such a thing two states, live and cut, so that it can be set, recorded and run like any other.
let cutIdSet = null;
const offIds = () => cutIdSet || (cutIdSet = new Set(((data && data.scenarios) || []).flatMap(s => s.off || [])));
const statelessCut = id => { const th = svc.thingFor(id); return !!th && th.kind === 'node' && !th.hasState && offIds().has(id); };
export function kindOf(id) {
  if (id !== 'ground' && structIds().has(id)) return 'structure';
  const th = svc.thingFor(id);
  if (th && th.kind === 'node' && th.hasState) return 'device';
  if (statelessCut(id)) return 'device';
  if (openings().has(id) && app.states(id).length) return 'opening';
  if (th && th.kind === 'node' && TAP_TYPES.has(th.d.type)) return 'tap';
  return null;
}
const structId = id => structIds().get(id);
export const clearImpactCache = () => impactCache.clear();
export function statesOf(id) {
  const k = kindOf(id);
  if (k === 'structure') return ['intact', 'removed'];
  if (k === 'tap') return ['closed', 'open'];
  if (k === 'device' && statelessCut(id)) return ['live', 'cut'];
  return k ? app.states(id) : [];
}
export function defaultState(id) {
  const k = kindOf(id);
  if (k === 'structure') return 'intact';
  if (k === 'tap') return 'closed';
  if (k === 'opening') return openings().get(id).state || 'closed';
  if (k === 'device' && statelessCut(id)) return 'live';
  const th = svc.thingFor(id); if (!th) return (openings().get(id) || {}).state || 'closed';   // a fixed window has no state to choose
  return th.d.state || app.states(id)[0];
}
// The state the pure model counts from: the data's default, except that a device the data starts in a state the supply rule blocks on (the anemometer's plug connector starts
// `disconnected`) counts from its first state that does not block. The data's affected counts are measured from the all-live house, so a scenario that cuts such a device (unplugging the
// anemometer) is a change, and what lies behind it is affected, not 'already off'.
const CUT = '__cut';
const restsClosed = id => { const th = svc.thingFor(id); return !!th && th.system === 'reservoir' && !!svc.normallyClosed && svc.normallyClosed.has(id); };
export function liveState(id) {
  const d = defaultState(id); if (kindOf(id) !== 'device') return d;
  // a valve of the house water reservoir that rests closed on purpose (`props.normallyClosed`: the bypass valve and the drain cock) counts from its rest state, as in the page. (The pool's waste branch
  // is the data's standby branch and is counted as before.)
  if (restsClosed(id)) return d;
  const th = svc.thingFor(id), b = (BLOCK && th && (BLOCK[th.d.type] || EXTRA_BLOCK[th.d.type])) || [];
  return b.includes(d) ? (app.states(id).find(x => !b.includes(x)) || d) : d;
}
export function currentState(id) {
  const k = kindOf(id);
  if (k === 'structure') return app.structure.stateOf(structId(id));
  if (k === 'tap') return svc.tapList().find(x => x.id === id).open ? 'open' : 'closed';
  if (k === 'device' && statelessCut(id)) return svc.isCut && svc.isCut(id) ? 'cut' : 'live';
  return app.getState(id);
}
function setCurrent(id, v) {
  const k = kindOf(id);
  if (k === 'structure') { if (v === 'removed') app.structure.remove(structId(id)); else app.structure.restore(structId(id)); }
  else if (k === 'tap') svc.setTap(id, v === 'open');
  else if (k === 'device' && statelessCut(id)) svc.setCut(id, v === 'cut');
  else { try { app.setState(id, v); } catch { /* a fixed window has one state */ } }
}
function labelOf(id) {
  const k = kindOf(id);
  if (k === 'structure' && app.structure.names) return app.structure.names.element(id);
  return thingName(id);
}
export function thingMeta(id) {
  const k = kindOf(id); if (!k) return null;
  const th = svc.thingFor(id), o = k === 'opening' ? openings().get(id) : null;
  const room = th ? th.room : o && o.rooms && o.rooms[0] ? (data.rooms.find(r => r.guid === o.rooms[0]) || {}).label || null : null;
  return { id, kind: k, label: labelOf(id), system: th ? th.system : k === 'structure' ? 'structure' : 'house', type: th ? th.d.type : o ? o.kind : null, room, states: statesOf(id), def: defaultState(id) };
}
// a name for any id the page knows: a thing of the services, an opening, a room (a SHACL focus node can be any of them)
export function nameForId(id) {
  const m = thingMeta(id); if (m) return m.label;
  const r = data && data.rooms.find(x => x.guid === id); return r ? nameOf(r, r.label) : thingName(id);
}
export const allStateful = () => uniq([...svc.nodes.filter(x => kindOf(x.id)).map(x => x.id), ...[...openings().keys()].filter(kindOf), ...[...structIds().keys()].filter(i => !svc.thingFor(i))]);
const sysLabel = id => (id === 'house' ? t('House') : app.svc && app.svc.names ? app.svc.names.system(id) : id);
export const systemName = sysLabel;
const PRESET_LABELS = { data: 'As in the data', clear: 'Clear sky', overcast: 'Overcast', rain: 'Rain', snow: 'Snow', fog: 'Fog', heatwave: 'Heat wave', coldsnap: 'Cold snap', storm: 'Thunderstorm' };   // the names the Weather panel uses (weather.js)
export const presetName = id => (id === 'custom' ? t('custom') : PRESET_LABELS[id] ? t(PRESET_LABELS[id]) : String(id));
export function categoryOf(id) { return SYS_CAT[id] || null; }

// ---------------------------------------------------------------- documents
const labelsOf = s => ({ en: s.label || '', es: (s.labels && s.labels.es) || '', de: (s.labels && s.labels.de) || '' });
// the state a scenario puts a thing in to cut it: the one the supply rule blocks on (off for a breaker, closed for a valve, disconnected for a plug connector,
// misaligned for the dish ...), else off, else closed
function cutState(id) {
  if (statelessCut(id)) return 'cut';
  const st = app.states(id), th = svc && svc.thingFor && svc.thingFor(id), b = (th && app.statevars && app.statevars.supplyBlocking ? app.statevars.supplyBlocking()[th.d.type] : null) || [];
  return b.find(x => st.includes(x)) || (app.cutStates && st.includes(app.cutStates[th && th.d.type]) ? app.cutStates[th.d.type] : null) || (st.includes('off') ? 'off' : 'closed');
}
function fromData(s) {
  const groups = new Map();
  for (const id of s.off) { const st = s.kind === 'structure' ? 'removed' : cutState(id); (groups.get(st) || groups.set(st, []).get(st)).push(id); }
  const doc = { id: s.id, source: 'data', kind: s.kind || 'supply', labels: { ...labelsOf(s), en: s.label }, description: s.description || '', descriptions: { en: s.description || '', es: (s.descriptions && s.descriptions.es) || '', de: (s.descriptions && s.descriptions.de) || '' },
    category: '', icon: s.kind === 'structure' ? 'layers' : 'bolt', tags: [], steps: [...groups].map(([state, ids]) => ({ select: { ids }, set: { state } })), expect: { shaclTurtle: '', labels: {} }, _data: s };
  doc.category = docCategory(doc);
  return doc;
}
export function docCategory(doc) {
  if (doc.category) return doc.category;
  const cats = new Set();
  for (const st of doc.steps || []) {
    if (st.param) cats.add(st.param.weather ? 'weather' : st.param.energy ? 'energy' : 'weather');
    else if (st.select && st.select.ids) for (const id of st.select.ids) { const m = id && kindOf(id) ? thingMeta(id) : null; cats.add(m ? (SYS_CAT[m.system] || 'mixed') : 'mixed'); }
    else cats.add('mixed');
  }
  return cats.size === 1 ? [...cats][0] : 'mixed';
}
export const catOf = doc => { const c = docCategory(doc); return CATS.find(x => x.id === c) || CATS[CATS.length - 1]; };
export const docName = doc => (doc._data ? nameOf(doc._data) : (doc.labels && (doc.labels[lang] || doc.labels.en)) || doc.id || t('Untitled scenario'));
export const docDesc = doc => (doc._data ? L(doc._data.descriptions, doc.description) : (doc.descriptions && (doc.descriptions[lang] || doc.descriptions.en)) || doc.description || '');
export function blank(over = {}) { return { id: '', source: 'mine', labels: { en: '', es: '', de: '' }, description: '', descriptions: { en: '', es: '', de: '' }, category: '', icon: 'bolt', tags: [], steps: [], expect: { shaclTurtle: '', labels: {} }, ...over }; }
const slug = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'scenario';
export function newId(base) { let id = 'my-' + slug(base), n = 1; const have = new Set([...builtins, ...mine].map(d => d.id)); while (have.has(id)) id = 'my-' + slug(base) + '-' + (++n); return id; }
export const list = () => [...builtins, ...mine];
export const get = id => { const d = list().find(x => x.id === id); return d || null; };
const need = id => { const d = get(id); if (!d) throw new Error(`No scenario "${id}". Scenarios: ${list().map(x => x.id).join(', ')}.`); return d; };
export const publicDoc = doc => { const o = clone(doc); delete o._data; delete o.source; return o; };

// ---------------------------------------------------------------- SPARQL targets
const PRE = { sys: SYS, s: 'https://w3id.org/rete/cad/fzk-haus/sys/', fzk: IRI_BASE, brick: 'https://brickschema.org/schema/Brick#', cad: CAD, bot: 'https://w3id.org/bot#', rdfs: 'http://www.w3.org/2000/01/rdf-schema#', rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', geo3: 'https://w3id.org/rete/geo3#', xsd: 'http://www.w3.org/2001/XMLSchema#' };
export const withPrefixes = text => { const add = prefixLines(text); return { text: (add.length ? add.join('\n') + '\n' : '') + text, offset: add.length }; };
// the engine reports "error at line:col" for the text it was given; the person wrote the text without the PREFIX lines added in front
const fixPos = (m, offset) => String(m).replace(/error at (\d+):(\d+)/, (x, l, c) => `error at ${Math.max(1, +l - offset)}:${c}`);
const idOfTerm = term => {
  const p = pickOf(term); if (p && kindOf(p)) return p;
  const n = resolveNode(term); if (n && kindOf(n.n)) return n.n;
  if (term && term[0] === '<') { const iri = term.slice(1, -1); if (iri.startsWith(IRI_BASE)) { const g = iri.slice(IRI_BASE.length); if (kindOf(g)) return g; } }
  return null;
};
export async function runSelect(text) {
  const key = text; if (resolvedCache.has(key)) return resolvedCache.get(key);
  const { text: q, offset } = withPrefixes(text);
  let j; try { j = await runSparql(q, null, { store: 'main', quiet: true }); } catch (e) { const m = fixPos(e.message || e, offset); throw new Error(m.length > 200 ? m.slice(0, 200).replace(/\s+\S*$/, '') + ' …' : m); }
  if (j.kind !== 'select') throw new Error(t('The query must be a SELECT.'));
  const v = j.vars.includes('thing') ? 'thing' : j.vars[0], ids = [], skipped = [];
  for (const row of j.rows) { const id = idOfTerm(row[v]); if (id) ids.push(id); else skipped.push(row[v]); }
  const out = { ids: uniq(ids), skipped, vars: j.vars, v, rows: j.rows, ms: j.ms };
  resolvedCache.set(key, out); if (resolvedCache.size > 60) resolvedCache.delete(resolvedCache.keys().next().value);
  return out;
}
const targetsOf = async step => { const s = step.select || {}; if (s.sparql != null) { if (!String(s.sparql).trim()) throw new Error(t('Write a SELECT query.')); return (await runSelect(s.sparql)).ids; } return (s.ids || []).slice(); };

// ---------------------------------------------------------------- the plan: steps -> assignments and parameters
export function checkParam(p) {
  if (p.weather) { if (!app.weather) throw new Error(t('This page has no weather data.')); const w = p.weather; if (w.preset && !(app.weather.presets || {})[w.preset] && w.preset !== 'custom') throw new Error(t('Unknown weather preset "{x}".', { x: w.preset })); for (const k of ['dT', 'cloud', 'rain', 'wind']) if (w[k] != null && !Number.isFinite(+w[k])) throw new Error(t('{k} must be a number.', { k })); }
  else if (p.time) { if (!/^\d{4}-\d{2}-\d{2}$/.test(p.time.date || '') || !(+p.time.time >= 0 && +p.time.time <= 24)) throw new Error(t('The date must be YYYY-MM-DD and the hour from 0 to 24.')); }
  else if (p.energy) { if (typeof p.energy !== 'object' || Array.isArray(p.energy)) throw new Error(t('The energy parameters must be an object.')); if (app.energy && app.energy.defaults) { const d = app.energy.defaults(); for (const k of Object.keys(p.energy)) if (!(k in d)) throw new Error(t('Unknown energy parameter "{k}". Known: {list}.', { k, list: Object.keys(d).slice(0, 12).join(', ') })); } }
  else throw new Error(t('A parameter step needs weather, time or energy.'));
}
export async function plan(doc) {
  const assign = new Map(), steps = [], params = [], errors = [], warnings = [];
  if (doc._data && doc._data.off) assign.cut = new Set(doc._data.off);
  for (const [i, st] of (doc.steps || []).entries()) {
    const rec = { i, kind: st.param ? 'param' : st.select && st.select.sparql != null ? 'query' : 'things', ids: [], skipped: [], unknown: [], error: null };
    steps.push(rec);
    if (st.param) { try { if (st.param.energy && !(app.energy && app.energy.defaults) && app.loadEnergy) await app.loadEnergy(); checkParam(st.param); params.push(st.param); rec.param = st.param; } catch (e) { rec.error = e.message; errors.push(t('Step {n}: {m}', { n: i + 1, m: e.message })); } continue; }
    let ids; try { ids = await targetsOf(st); } catch (e) { rec.error = String(e.message || e); errors.push(t('Step {n}: {m}', { n: i + 1, m: rec.error })); continue; }
    const state = st.set && st.set.state;
    if (!state) { rec.error = t('Choose the state to set.'); errors.push(t('Step {n}: {m}', { n: i + 1, m: rec.error })); continue; }
    if (!ids.length) warnings.push(t('Step {n} selects nothing.', { n: i + 1 }));
    for (const id of ids) {
      const m = thingMeta(id); if (!m) { rec.unknown.push(id); continue; }
      if (!m.states.includes(state)) rec.skipped.push(id); else { assign.set(id, state); rec.ids.push(id); }
    }
    if (rec.unknown.length) { rec.error = t('Unknown thing "{id}".', { id: rec.unknown[0] }) + (rec.unknown.length > 1 ? ' +' + (rec.unknown.length - 1) : ''); errors.push(t('Step {n}: {m}', { n: i + 1, m: rec.error })); }
    if (rec.skipped.length) {
      const m = thingMeta(rec.skipped[0]), msg = t('"{state}" is not a state of {name} (it can be {list}).', { state, name: m.label, list: m.states.join(', ') }) + (rec.skipped.length > 1 ? ' ' + t('{n} targets skipped.', { n: rec.skipped.length }) : '');
      if (rec.ids.length) warnings.push(t('Step {n}: {m}', { n: i + 1, m: msg })); else { rec.error = msg; errors.push(t('Step {n}: {m}', { n: i + 1, m: msg })); }
    }
  }
  return { assign, steps, params, errors, warnings };
}

// ---------------------------------------------------------------- the pure supply and structure model
function liveModel(assign) {
  const memo = new Map();
  const stateIn = th => (assign.has(th.id) ? assign.get(th.id) : th.hasState ? liveState(th.id) : null);
  const enabled = th => {
    const type = th.d.type;
    if (assign.get(th.id) === CUT || assign.get(th.id) === 'cut' || (assign.cut && assign.cut.has(th.id))) return false;   // a thing without a state that a scenario cuts (the pull box of the weather station): the data's scenarios do this, systems.js keeps them in its cut set
    if (BLOCK) { const b = BLOCK[type] || EXTRA_BLOCK[type]; if (!b) return true; const s = stateIn(th); return s == null || !b.includes(s); }
    if (!svc.GATING.has(type)) return true; const s = stateIn(th); return s === 'on' || s === 'open' || s == null;
  };
  const live = id => {
    if (memo.has(id)) return memo.get(id);
    memo.set(id, true); const th = svc.thingFor(id); let ok = !th || enabled(th);
    if (ok) ok = blockers(id).length === 0;
    memo.set(id, ok); return ok;
  };
  // the feeders that stop a thing: all of them, except the alternatives of a `supply-any-of` rule (the changeover regulator needs ONE cylinder)
  // 2026-12-03: a normally closed branch (the pool's waste port, tee, gully) that is not live only because its port rests closed is STANDBY: what is fed by it and by something else does not wait for it (systems.js)
  const nc = id => !!(svc.normallyClosed && svc.normallyClosed.has(id));
  const standbyIn = id => { if (!nc(id) || (svc.wasteRequested && svc.wasteRequested()) || live(id)) return false; return blockers(id).every(p => nc(p) && standbyIn(p)); };   // anything outside the branch that holds it back too (a cut upstream of the port) makes it dead
  const blockers = id => { const alt = svc.anyOf && svc.anyOf.get(id), ps = svc.parents.get(id) || [], out = [], ncChild = nc(id); let altLive = false; for (const p of ps) { const l = live(p); if (alt && alt.has(p)) altLive = altLive || l; else if (!l && !(!ncChild && standbyIn(p))) out.push(p); } if (alt && !altLive) out.push(...ps.filter(p => alt.has(p))); return out; };
  const culprit = (id, seen = new Set()) => {
    if (seen.has(id)) return null; seen.add(id); const th = svc.thingFor(id); if (th && !enabled(th)) return id;
    for (const p of blockers(id)) { const c = culprit(p, seen); if (c) return c; }
    return null;
  };
  return { live, culprit, stateIn };
}
const shortLabel = th => { const m = /^(?:cb|rcd)-(\d+)/.exec(th.id); return m ? (th.d.type === 'breaker' ? 'C' : '') + m[1] : th.d.label; };
// why a thing is not live: { by, text (English), display (the page language) }
function reasonOf(lm, id) {
  const c = lm.culprit(id); if (!c) return null;
  const ct = svc.thingFor(c), s = lm.stateIn(ct), kindWord = /^(breaker|rcd)$/.test(ct.d.type);
  const lab = kindWord ? `${ct.d.type === 'rcd' ? 'RCD' : 'breaker'} ${shortLabel(ct)}` : (ct.d.label.length > 34 ? ct.d.label.slice(0, 34) + '…' : ct.d.label);
  const word = NO_WORD[ct.system] || 'not live';
  return { by: c, text: `${word}: ${lab} is ${s}`, display: t('{word}: {lab} is {state}', { word: t(word), lab: kindWord ? `${t(ct.d.type === 'rcd' ? 'RCD' : 'breaker')} ${shortLabel(ct)}` : labelOf(c), state: dl('stateValues', s, s) }), state: s };
}
function baselineModel() {
  if (baseline) return baseline;
  const lm = liveModel(new Map());
  baseline = { deadNodes: new Set(svc.nodes.filter(x => !lm.live(x.id)).map(x => x.id)), deadRuns: new Set(svc.runs.filter(r => !(lm.live(r.d.from) && lm.live(r.d.to))).map(r => r.id)) };
  roomTotals = new Map(); for (const x of svc.nodes) if (x.room) roomTotals.set(x.room, (roomTotals.get(x.room) || 0) + 1);
  return baseline;
}
// what the assignments do, WITHOUT touching the page: { changed, affected, affectedRuns, unsupported, bySystem, byRoom, systems, rooms, lm, reasonFor(id) }
export function impactOf(assign) {
  const base = baselineModel(), lm = liveModel(assign);
  const changed = uniq([...[...assign].filter(([id, v]) => v !== liveState(id)).map(([id]) => id), ...(assign.cut ? [...assign.cut] : [])]), ch = new Set(changed);   // a thing the data's scenario cuts counts as changed whatever its state
  const dead = svc.nodes.filter(x => !lm.live(x.id) && !base.deadNodes.has(x.id) && !ch.has(x.id)).map(x => x.id);
  // a thing that rests closed on purpose (the bypass valve and the drain cock of the water set) is dead at rest, and the data counts it as affected when everything that feeds it is cut (the mains):
  // nothing flows through it anyway, but the scenario takes its supply away
  if (svc.normallyClosed) for (const id of svc.normallyClosed) {
    const ps = svc.parents.get(id) || [];
    if (restsClosed(id) && base.deadNodes.has(id) && !ch.has(id) && !dead.includes(id) && ps.length && ps.every(p => !lm.live(p)) && ps.some(p => !base.deadNodes.has(p))) dead.push(id);
  }
  const deadRuns = svc.runs.filter(r => !(lm.live(r.d.from) && lm.live(r.d.to)) && !base.deadRuns.has(r.id)).map(r => r.id);
  const removed = changed.filter(id => kindOf(id) === 'structure' && assign.get(id) === 'removed').map(structId);
  const unsupported = removed.length && app.structure ? app.structure.unsupportedFor(removed).filter(id => !ch.has(id)) : [];
  // a redundant supply (kind `redundant-supply`, 2026-12-01: one of two cylinders runs empty): nothing downstream is lost, but the things that CHANGE to carry on are affected: the changeover regulator
  // and the other feeder (the reserve cylinder becomes the service one). The data lists exactly these two (`exact: false`: the SPARQL lists everything that a missing reserve would take along).
  // (the cut ones are the ones the assignment names, also after the scenario was applied and the page already changed over: then they are no longer "changed")
  const swapped = []; if (svc.anyOf) { const named = new Set([...assign.keys(), ...(assign.cut ? assign.cut : [])]); for (const [node, alt] of svc.anyOf) { const cut = [...alt].filter(a => named.has(a) && !lm.live(a)), rest = [...alt].filter(a => !named.has(a) && lm.live(a)); if (cut.length && rest.length && lm.live(node)) swapped.push(node, ...rest); } }
  const affected = uniq([...dead, ...swapped.filter(id => !ch.has(id) && !dead.includes(id)), ...unsupported.filter(id => !dead.includes(id))]);
  const bySystem = {}, byRoom = {}, roomHit = new Map();
  const note = id => { const th = svc.thingFor(id), m = th ? null : thingMeta(id), sys = th ? th.system : m ? m.system : 'structure', room = th ? th.room : m ? m.room : null; return { sys, room }; };
  for (const id of affected) { const { sys, room } = note(id); bySystem[sys] = (bySystem[sys] || 0) + 1; if (room) { byRoom[room] = (byRoom[room] || 0) + 1; roomHit.set(room, (roomHit.get(room) || 0) + 1); } }
  for (const id of changed) { const { sys, room } = note(id); if (!(sys in bySystem)) bySystem[sys] = 0; if (room) { if (!(room in byRoom)) byRoom[room] = 0; roomHit.set(room, (roomHit.get(room) || 0) + 1); } }
  const roomFrac = {}; for (const [r, n] of roomHit) roomFrac[r] = Math.min(1, n / (roomTotals.get(r) || n));
  return { changed, affected, affectedRuns: deadRuns, unsupported, bySystem, byRoom, roomFrac, systems: Object.keys(bySystem), rooms: Object.keys(byRoom), lm, reasonFor: id => reasonOf(lm, id) };
}
// the assignments of a doc that has no query step to resolve (a stored scenario, an ids-only scenario): synchronous, for the cards
function assignSync(doc) {
  const a = new Map(); if (doc._data && doc._data.off) a.cut = new Set(doc._data.off);
  for (const st of doc.steps || []) { if (st.param || !st.select || st.select.sparql != null || !st.set) continue; for (const id of st.select.ids || []) { if (kindOf(id) && statesOf(id).includes(st.set.state)) a.set(id, st.set.state); else if (kindOf(id) === 'device' && !statesOf(id).length) a.set(id, CUT); } }
  return a;
}
export const hasQuery = doc => (doc.steps || []).some(s => s.select && s.select.sparql != null);
export const params = doc => (doc.steps || []).filter(s => s.param).map(s => s.param);

// the summary the cards and the table show (cached per document revision)
const sig = doc => JSON.stringify([doc.id, doc.steps, doc.expect && doc.expect.shaclTurtle]);
export function summary(doc, { resolved } = {}) {
  const k = sig(doc), hit = impactCache.get(doc.id);
  if (hit && hit.sig === k && (!hasQuery(doc) || hit.full)) return hit.s;
  if (hasQuery(doc) && !resolved) return hit ? hit.s : null;
  const a = resolved || assignSync(doc), imp = impactOf(a);
  const s = { id: doc.id, things: imp.affected.length, runs: imp.affectedRuns.length, changed: imp.changed.length, systems: imp.systems, bySystem: imp.bySystem, rooms: imp.rooms, byRoom: imp.byRoom, roomFrac: imp.roomFrac, params: params(doc).length };
  impactCache.set(doc.id, { sig: k, s, full: true });
  return s;
}
export async function summaryAsync(doc) { if (!hasQuery(doc)) return summary(doc); const p = await plan(doc); return summary(doc, { resolved: p.assign }); }

// ---------------------------------------------------------------- run, stop, reset
const tintFor = (changed, affected, runs) => { const c = new Set(changed); svc.setTint('scen', [...affected, ...changed, ...runs], i => (c.has(i) ? 0xffa13d : 0xff5a5a)); };
const SPARQL_PRE = 'PREFIX brick: <https://brickschema.org/schema/Brick#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX bot: <https://w3id.org/bot#> PREFIX cad: <https://w3id.org/rete/cad#> PREFIX geo3: <https://w3id.org/rete/geo3#> PREFIX sys: <https://w3id.org/rete/cad/sys#> PREFIX s: <https://w3id.org/rete/cad/fzk-haus/sys/>';
// the same question as the built-in scenarios ask of the graph: what lies downstream, over brick:feeds, of the things this scenario switches off
export function feedsSparql(changed, assign) {
  const src = changed.filter(id => { const th = svc.thingFor(id); if (!th || kindOf(id) !== 'device') return false; const b = (BLOCK && (BLOCK[th.d.type] || EXTRA_BLOCK[th.d.type])) || null; return b && b.includes(assign.get(id)); });
  if (!src.length) return null;
  return `${SPARQL_PRE} SELECT ?thing ?label ?room WHERE { VALUES ?lang { "${lang}" } VALUES ?src { ${src.map(i => 's:' + i).join(' ')} } ?src brick:feeds+ ?thing . ?thing rdfs:label ?label . FILTER(LANG(?label) = ?lang) OPTIONAL { ?r bot:containsElement ?thing . ?r rdfs:label ?room . FILTER(LANG(?room) = ?lang) } } ORDER BY ?thing`;
}
const wx = () => app.weather;
function snapshotParams() { return { weather: wx() ? { sim: wx().simulated(), scenario: clone(wx().scenario()) } : null, time: app.sun ? clone(app.sun.get()) : null, energy: app.energy && app.energy.params ? clone(app.energy.params()) : null }; }
async function applyParams(list) {
  const prev = snapshotParams(), done = {};
  for (const p of list) {
    if (p.weather) { const w = p.weather, o = { ...w }; if (o.preset && Object.keys(o).length === 1) wx().setScenario(o.preset); else wx().setScenario({ preset: 'custom', ...o }); done.weather = true; }
    else if (p.time) { app.sun.playDay && app.sun.playDay(false); app.sun.set({ date: p.time.date, time: +p.time.time }); done.time = true; }
    else if (p.energy) { const en = app.energy && app.energy.setParams ? app.energy : await app.loadEnergy(); en.setParams(p.energy); done.energy = true; prev.energy = prev.energy || (en.defaults ? en.defaults() : null); }
  }
  return { prev, done };
}
function restoreParams(c) {
  if (!c || !c.params) return; const { prev, done } = c.params;
  try {
    if (done.weather && wx() && prev.weather) { if (prev.weather.sim) wx().setScenario({ ...prev.weather.scenario }); else wx().resetScenario(); }
    if (done.time && prev.time) app.sun.set({ date: prev.time.date, time: prev.time.time });
    if (done.energy && app.energy && app.energy.setParams && prev.energy) app.energy.setParams(prev.energy);
  } catch (e) { console.warn('[building] scenario parameters could not be put back', e); }
}
function endCurrent() { if (!cur) return; const c = cur; cur = null; restoreParams(c); }
const resultOf = (doc, p, imp) => ({ id: doc.id, kind: 'mine', source: 'mine', label: docName(doc), description: docDesc(doc), off: imp.changed, affected: imp.affected, affectedRuns: imp.affectedRuns, expected: null, same: null, sparql: feedsSparql(imp.changed, p.assign), unsupported: imp.unsupported, params: p.params });
export async function run(idOrDoc) {
  const doc = typeof idOrDoc === 'string' ? need(idOrDoc) : idOrDoc;
  if (doc.source === 'data') { endCurrent(); const r = svc.applyScenario(doc.id); lastEvent = r; logRun(doc, r); return r; }
  const p = await plan(doc); if (p.errors.length) throw new Error(p.errors[0]);
  endCurrent(); applying = true;
  try {
    svc.resetStates({ openings: true });
    for (const [id, v] of p.assign) setCurrent(id, v);
    const params = await applyParams(p.params);
    const imp = impactOf(p.assign), result = resultOf(doc, p, imp);
    tintFor(imp.changed, imp.affected, imp.affectedRuns);
    for (const id of [...imp.affected, ...imp.changed]) { const th = svc.thingFor(id), l = th && svc.layers.get(th.system); if (l && !l.isVisible()) l.setVisible(true); }
    cur = { doc, result, assign: p.assign, params }; lastEvent = result; logRun(doc, result);
    app.emit('scenario', result); return result;
  } finally { applying = false; }
}
const logRun = (doc, r) => { if (app.log) app.log('info', 'scenario', t('Scenario started: {name} ({n} things affected)', { name: docName(doc), n: r.affected.length }), { id: doc.id }); };
export function stop() {
  const was = !!(cur || (lastEvent && lastEvent.id));
  if (was && app.log) app.log('info', 'scenario', t('Scenario stopped'), { id: lastEvent && lastEvent.id });
  const c = cur; cur = null; svc.resetStates({ openings: true }); restoreParams(c); lastEvent = null; return was;
}
export function reset() { const c = cur; cur = null; restoreParams(c); lastEvent = null; svc.resetStates({ openings: true }); if (app.reset) app.reset('states'); return true; }
export function active() { const r = lastEvent || svc.activeScenario; return r ? { id: r.id, source: r.source === 'mine' ? 'mine' : 'data', result: r } : null; }
export const isRunning = id => { const a = active(); return !!a && a.id === id; };
app.on && app.on('scenario', r => { lastEvent = r || null; if (!r || (cur && r !== cur.result)) endCurrent(); app.emit('scenarios', { what: 'active' }); });

// ---------------------------------------------------------------- preview without applying
export async function preview(idOrDoc) {
  const doc = typeof idOrDoc === 'string' ? need(idOrDoc) : idOrDoc;
  let imp;
  if (doc.source === 'data') imp = impactOf(assignSync(doc));
  else { const p = await plan(doc); imp = impactOf(p.assign); }
  previewing = true;
  const c = new Set(imp.changed); svc.setTint('scen', [...imp.affected, ...imp.changed, ...imp.affectedRuns], i => (c.has(i) ? 0xffd08a : 0xff9a9a));
  return { changed: imp.changed, affected: imp.affected, affectedRuns: imp.affectedRuns };
}
export function clearPreview() {
  if (!previewing) return; previewing = false;
  const a = active(); const r = a && a.result;
  if (r) tintFor(r.off || [], r.affected || [], r.affectedRuns || []); else svc.setTint('scen', [], null);
}
export const impact = async doc => { const p = await plan(typeof doc === 'string' ? need(doc) : doc); const imp = impactOf(p.assign); return { ...imp, lm: undefined, reasonFor: undefined, plan: p }; };

// ---------------------------------------------------------------- the state model (what state-graph.js turns into a graph)
const pascal = s => String(s).split('-').map(x => x.charAt(0).toUpperCase() + x.slice(1)).join('');
const BASE = () => svc.data.base;
export function stateModel(assign, { running = false, thermal = false } = {}) {
  const imp = impactOf(assign), lm = imp.lm, ch = new Set(imp.changed), aff = new Set(imp.affected), unsup = new Set(imp.unsupported);
  const stateAt = id => (running ? currentState(id) : assign.has(id) ? assign.get(id) : defaultState(id));
  const roomIri = new Map((data.rooms || []).map(r => [r.label, IRI_BASE + r.guid])), things = [];
  const live = id => (running ? svc.isLive(id) : lm.live(id));
  for (const th of svc.nodes) {
    if (th.d.type === 'pre-wall') continue;
    const k = kindOf(th.id), id = th.id, isLive = live(id) && !unsup.has(id), reason = !live(id) ? (running && th.why ? { by: th.why.by, text: th.why.text } : reasonOf(lm, id)) : null;
    things.push({ id, iri: BASE() + id, kind: k || 'node', classes: ['Device', pascal(th.d.type)], nodeType: th.d.type, system: th.system, label: th.d.label, room: th.room, roomIri: th.room ? roomIri.get(th.room) : null, state: k ? stateAt(id) : null, def: k ? defaultState(id) : null, live: isLive, changed: ch.has(id), affected: aff.has(id) && !ch.has(id), reason: reason ? reason.text : null, cause: reason ? BASE() + reason.by : null });
  }
  for (const [g, o] of openings()) { const room = o.rooms && o.rooms[0] ? (data.rooms.find(r => r.guid === g || r.guid === o.rooms[0]) || {}).label : null; things.push({ id: g, iri: IRI_BASE + g, kind: 'opening', classes: [o.kind === 'door' ? 'Door' : 'Window'], nodeType: o.kind, system: 'house', label: o.label, room: room || null, roomIri: room ? roomIri.get(room) : null, state: kindOf(g) ? stateAt(g) : null, def: defaultState(g), live: true, changed: ch.has(g), affected: false, reason: null, cause: null }); }
  for (const id of structIds().keys()) { if (svc.thingFor(id) || things.some(x => x.id === id) || !app.structure) continue; if (id !== structId(id)) continue; things.push({ id, iri: BASE() + id, kind: 'structure', classes: ['StructuralElement'], nodeType: 'structural-element', system: 'structure', label: id, room: null, roomIri: null, state: stateAt(id), def: 'intact', live: !unsup.has(id) && stateAt(id) !== 'removed', changed: ch.has(id), affected: unsup.has(id), reason: unsup.has(id) ? 'no complete load path to the ground' : null, cause: null }); }
  const byId = new Map(things.map(x => [x.id, x])), th = thermal && app.thermal && app.thermal.last ? app.thermal.last() : null;
  const rooms = (data.rooms || []).map(r => {
    const mine = things.filter(x => x.room === r.label), lights = mine.filter(x => ['light-ceiling', 'light-spot', 'light-wall'].includes(x.nodeType));
    const o = { iri: IRI_BASE + r.guid, label: r.label, storey: r.storey, deviceCount: mine.length, liveDeviceCount: mine.filter(x => x.live).length, lightCount: lights.length, liveLightCount: lights.filter(x => x.live).length };
    if (app.statevars) { try { const sp = app.statevars.setpointOf(r.guid); if (Number.isFinite(sp)) o.setpointC = sp; } catch { /* no set point */ } }
    if (th && th.rows) { const row = th.rows.find(x => x.guid === r.guid); if (row) { o.minAirTemperatureC = row.minC; o.maxAirTemperatureC = row.maxC; o.meanAirTemperatureC = row.meanC; } }
    return o;
  });
  return { things, rooms, byId, imp, thermal: !!th };
}

// ---------------------------------------------------------------- store (the browser) and the formats
const loadMine = () => { try { const j = JSON.parse(localStorage.getItem(KEY) || 'null'); return j && Array.isArray(j.scenarios) ? j.scenarios.filter(d => d && d.id && Array.isArray(d.steps)) : []; } catch { return []; } };
const persist = () => { try { localStorage.setItem(KEY, JSON.stringify({ version: 1, scenarios: mine.map(publicDoc).map((d, i) => ({ ...d, source: 'mine' })) })); return true; } catch { return false; } };
export function save(doc) {
  const d = clone(doc); delete d._data; d.source = 'mine';
  if (!d.id || /^_draft/.test(d.id)) d.id = newId(d.labels && (d.labels.en || d.labels[lang]) || 'scenario');
  if (builtins.some(b => b.id === d.id)) throw new Error(t('"{id}" is a scenario of the data and cannot be changed. Duplicate it first.', { id: d.id }));
  const i = mine.findIndex(x => x.id === d.id); if (i >= 0) mine[i] = d; else mine.push(d);
  impactCache.delete(d.id); const ok = persist(); app.emit('scenarios', { what: 'save', id: d.id }); return { id: d.id, stored: ok };
}
export function remove(id) {
  const d = need(id); if (d.source === 'data') throw new Error(t('"{id}" is a scenario of the data and cannot be deleted.', { id }));
  mine = mine.filter(x => x.id !== id); impactCache.delete(id); persist(); app.emit('scenarios', { what: 'remove', id }); return true;
}
export function duplicate(id) {
  const d = need(id), c = clone(d); delete c._data; c.source = 'mine'; c.id = newId(docName(d) + ' copy'); c.labels = { en: (d.labels.en || docName(d)) + ' (copy)', es: d.labels.es ? d.labels.es + ' (copia)' : '', de: d.labels.de ? d.labels.de + ' (Kopie)' : '' };
  c.descriptions = { ...(d.descriptions || {}), en: d.descriptions && d.descriptions.en || d.description || '' }; c.description = c.descriptions.en; c.category = d.category || docCategory(d);
  return c;   // not stored until the person saves it
}
const q3 = s => '"""' + String(s).replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"') + '"""';
const q1 = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '') + '"';
const unq1 = s => s.replace(/\\(["\\nrt])/g, (m, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
const thingTerm = id => (svc.thingFor(id) && /^[A-Za-z0-9_-]+$/.test(id) ? 's:' + id : '<' + IRI_BASE + id + '>');
// the document as Turtle: a sys:Scenario, its steps and the shapes; `sys:document` carries the same document as JSON so that an import is lossless
export function toTurtle(doc) {
  const d = publicDoc(doc), me = 'scn:' + slug(d.id || 'scenario'), L1 = [];
  L1.push('@prefix sys: <' + SYS + '> .', '@prefix s: <' + PRE.s + '> .', '@prefix scn: <urn:rete:building:scenario:> .', '@prefix rdfs: <' + PRE.rdfs + '> .', '@prefix xsd: <' + PRE.xsd + '> .', '', '# A scenario of the FZK-Haus viewer. sys:Scenario and the terms below are an extension of the vocabulary of the data (the data has none);', '# the steps are read by the page, not executed as SPARQL UPDATE: a SELECT chooses the things, the page changes their state.', '');
  const lab = ['en', 'es', 'de'].filter(l => d.labels && d.labels[l]).map(l => `${q1(d.labels[l])}@${l}`);
  const dsc = ['en', 'es', 'de'].filter(l => d.descriptions && d.descriptions[l]).map(l => `${q1(d.descriptions[l])}@${l}`);
  const parts = [`${me} a sys:Scenario`];
  if (lab.length) parts.push(`  rdfs:label ${lab.join(', ')}`); if (dsc.length) parts.push(`  rdfs:comment ${dsc.join(', ')}`);
  parts.push(`  sys:category ${q1(docCategory(d))}`); if ((d.tags || []).length) parts.push(`  sys:tag ${d.tags.map(q1).join(', ')}`);
  const steps = d.steps.map((st, i) => {
    const b = ['a sys:ScenarioStep', `sys:order ${i + 1}`];
    if (st.select && st.select.ids) b.push('sys:selectThing ' + st.select.ids.map(thingTerm).join(', '));
    if (st.select && st.select.sparql != null) b.push('sys:selectQuery ' + q3(st.select.sparql));
    if (st.set) b.push('sys:setState ' + q1(st.set.state));
    if (st.param && st.param.weather) { const w = st.param.weather; if (w.preset) b.push('sys:weatherPreset ' + q1(w.preset)); for (const k of ['dT', 'cloud', 'rain', 'wind']) if (w[k] != null) b.push(`sys:weather${k.charAt(0).toUpperCase() + k.slice(1)} ${+w[k]}`); }
    if (st.param && st.param.time) b.push(`sys:onDate "${st.param.time.date}"^^xsd:date`, `sys:atHour ${+st.param.time.time}`);
    if (st.param && st.param.energy) b.push('sys:energyParameters ' + q1(JSON.stringify(st.param.energy)));
    return '[ ' + b.join(' ; ') + ' ]';
  });
  if (steps.length) parts.push('  sys:hasStep ' + steps.join(' ,\n    '));
  const shapes = (d.expect && d.expect.shaclTurtle) || '', names = uniq([...shapes.matchAll(/^\s*([\w:-]+|<[^>]+>)\s+a\s+sh:NodeShape/gm)].map(m => m[1]).map(n => (n.startsWith('my:') ? '<urn:rete:building:shape:' + n.slice(3) + '>' : n)).filter(n => n[0] === '<'));
  if (names.length) parts.push('  sys:expects ' + names.join(', '));
  parts.push('  sys:document ' + q1(JSON.stringify(d)));
  L1.push(parts.join(' ;\n') + ' .');
  if (shapes.trim()) L1.push('', '# ---- what must still hold: the shapes graph (core SHACL), run on the state graph of the scenario ----', shapes.trim());
  return L1.join('\n') + '\n';
}
export function fromTurtle(text) {
  const m = /sys:document\s+"((?:[^"\\]|\\.)*)"/.exec(text); if (!m) throw new Error(t('This Turtle has no sys:document: only a file exported by this editor can be imported.'));
  return JSON.parse(unq1(m[1]));
}
export const toJson = doc => JSON.stringify({ format: 'rete-building-scenario', version: 1, scenario: publicDoc(doc) }, null, 2);
export function importText(text, name = '') {
  let d; const s = String(text).trim();
  try { d = /^\s*\{/.test(s) ? JSON.parse(s) : fromTurtle(s); } catch (e) { throw new Error(t('The file is not a scenario: {m}', { m: e.message })); }
  if (d && d.format === 'rete-building-scenario') d = d.scenario;
  if (!d || !Array.isArray(d.steps)) throw new Error(t('The file is not a scenario: it has no steps.'));
  const out = { ...blank(), ...d, source: 'mine' }; out.labels = { en: '', es: '', de: '', ...(d.labels || {}) }; out.expect = { shaclTurtle: '', labels: {}, ...(d.expect || {}) };
  out.id = newId(d.id || out.labels.en || name || 'imported'); delete out._data;
  return out;
}

// ---------------------------------------------------------------- the UPDATE-shaped text (a FORMAT for a step, translated by the page, never executed as an update)
const STATE_PREDS = new Set([SYS + 'state', CAD + 'state']);
const expand = (tok, pre) => { tok = tok.trim(); if (tok[0] === '<') return tok.slice(1, -1); const i = tok.indexOf(':'); return i > 0 && pre[tok.slice(0, i)] ? pre[tok.slice(0, i)] + tok.slice(i + 1) : tok; };
export function parseUpdate(text) {
  const src = String(text).replace(/^\s*#.*$/gm, ''), pre = { ...PRE }, plines = [];
  src.replace(/^\s*PREFIX\s+([\w-]*)\s*:\s*<([^>]*)>\s*$/gim, (m, p, ns) => { pre[p] = ns; plines.push(m.trim()); return ''; });
  const body = src.replace(/^\s*PREFIX\s+[\w-]*\s*:\s*<[^>]*>\s*$/gim, '').trim();
  const form = t('Only this form is accepted: DELETE { ?x sys:state ?old } INSERT { ?x sys:state "off" } WHERE { … } (the DELETE part is optional), or INSERT DATA { s:cb-1 sys:state "off" }.');
  if (!body) throw new Error(t('Write an update first. {form}', { form }));
  const bad = /^\s*(DELETE\s+DATA|DELETE\s+WHERE|LOAD|CLEAR|DROP|CREATE|COPY|MOVE|ADD|WITH|USING)\b/i.exec(body);
  if (bad) throw new Error(t('{kw} is not accepted. {form}', { kw: bad[1].toUpperCase(), form }));
  const dataM = /^\s*INSERT\s+DATA\s*\{([\s\S]*)\}\s*$/i.exec(body);
  if (dataM) {
    const by = new Map();
    for (const tr of dataM[1].split(/\s\.\s|\.\s*$|\n/).map(x => x.trim()).filter(Boolean)) {
      const mm = /^(<[^>]+>|[\w-]*:[\w.-]+)\s+(<[^>]+>|[\w-]*:\w+)\s+"([^"]*)"\s*\.?$/.exec(tr);
      if (!mm) throw new Error(t('Cannot read "{x}". {form}', { x: tr.slice(0, 60), form }));
      if (!STATE_PREDS.has(expand(mm[2], pre))) throw new Error(t('The only property that can be set is sys:state (got {p}).', { p: mm[2] }));
      const iri = expand(mm[1], pre), id = iri.startsWith(PRE.s) ? iri.slice(PRE.s.length) : iri.startsWith(IRI_BASE) ? iri.slice(IRI_BASE.length) : null;
      if (!id) throw new Error(t('"{x}" is not a thing of this house.', { x: mm[1] }));
      (by.get(mm[3]) || by.set(mm[3], []).get(mm[3])).push(id);
    }
    if (!by.size) throw new Error(t('Write an update first. {form}', { form }));
    return [...by].map(([state, ids]) => ({ select: { ids }, set: { state } }));
  }
  const m = /^\s*(?:DELETE\s*\{([^{}]*)\}\s*)?INSERT\s*\{([^{}]*)\}\s*WHERE\s*\{([\s\S]*)\}\s*$/i.exec(body);
  if (!m) throw new Error(t('This is not an accepted update. {form}', { form }));
  const ins = /^\s*\?(\w+)\s+(<[^>]+>|[\w-]*:\w+)\s+"([^"]*)"\s*\.?\s*$/.exec(m[2]);
  if (!ins) throw new Error(t('The INSERT part must be one pattern: ?thing sys:state "value". {form}', { form }));
  if (!STATE_PREDS.has(expand(ins[2], pre))) throw new Error(t('The only property that can be set is sys:state (got {p}).', { p: ins[2] }));
  if (m[1] != null) { const del = /^\s*\?(\w+)\s+(<[^>]+>|[\w-]*:\w+)\s+\?(\w+)\s*\.?\s*$/.exec(m[1]); if (!del || del[1] !== ins[1] || !STATE_PREDS.has(expand(del[2], pre))) throw new Error(t('The DELETE part must be ?{v} sys:state ?old, on the same variable as the INSERT.', { v: ins[1] })); }
  if (!new RegExp('\\?' + ins[1] + '\\b').test(m[3])) throw new Error(t('The WHERE part must bind ?{v}.', { v: ins[1] }));
  return [{ select: { sparql: (plines.length ? plines.join('\n') + '\n' : '') + `SELECT DISTINCT ?${ins[1]} WHERE {${m[3].replace(/\s+$/, '')}\n}` }, set: { state: ins[3] } }];
}
// a step as UPDATE text (when it has that shape), else null
export function toUpdate(step) {
  if (!step || !step.set) return null;
  if (step.select && step.select.ids) return `PREFIX sys: <${SYS}>\nPREFIX s: <${PRE.s}>\nINSERT DATA {\n${step.select.ids.map(i => `  ${thingTerm(i)} sys:state ${q1(step.set.state)} .`).join('\n')}\n}`;
  const m = step.select && /^([\s\S]*?)SELECT\s+(?:DISTINCT\s+)?\?(\w+)\s+WHERE\s*\{([\s\S]*)\}\s*$/i.exec(step.select.sparql);
  if (!m) return null;
  const pl = m[1].trim(), pf = pl.split('\n').filter(l => /^\s*PREFIX/i.test(l)); if (!/PREFIX\s+sys:/i.test(pl)) pf.unshift(`PREFIX sys: <${SYS}>`);
  return `${pf.join('\n')}\nDELETE { ?${m[2]} sys:state ?old }\nINSERT { ?${m[2]} sys:state ${q1(step.set.state)} }\nWHERE {${m[3].replace(/\s+$/, '')}\n}`;
}

// ---------------------------------------------------------------- record: what the person does in the page becomes steps
const rec = { on: false, base: null, order: [], off: [] };
const taps0 = () => (svc.tapList ? svc.tapList().filter(x => x.open).map(x => x.id) : []);
function recSnap() {
  const states = {}; for (const id of allStateful()) { try { states[id] = currentState(id); } catch { /* none */ } }
  return { states, params: snapshotParams() };
}
const onRecState = e => { if (!rec.on || applying || !e || !e.id) return; if (kindOf(e.id) && !rec.order.includes(e.id)) rec.order.push(e.id); };
const onRecWeather = e => { if (rec.on && !applying && e && e.what !== 'fx') rec.wx = true; };
const onRecStructure = () => { if (rec.on && !applying) for (const id of structIds().keys()) if (structId(id) === id && app.structure.stateOf(id) === 'removed' && !rec.order.includes(id)) rec.order.push(id); };
// a weather scenario of the page as a parameter: the preset by name when nothing else differs from it, else the fields
function weatherParam(s) {
  const o = {}; for (const k of ['dT', 'cloud', 'rain', 'wind', 'windDir', 'rh', 'tCap', 'thunder']) if (s[k] !== null && s[k] !== undefined && s[k] !== 0 && s[k] !== false) o[k] = s[k];
  const P = (app.weather.presets || {})[s.preset];
  if (s.preset && s.preset !== 'custom' && P && Object.keys(o).every(k => P[k] === o[k])) return { preset: s.preset };
  return { preset: 'custom', ...o };
}
function recStepsNow() {
  const steps = [], p = snapshotParams(), b = rec.base;
  for (const id of rec.order) { let v; try { v = currentState(id); } catch { continue; } if (v !== b.states[id]) steps.push({ select: { ids: [id] }, set: { state: v } }); }
  for (const id of taps0()) if (b.states[id] !== 'open' && !rec.order.includes(id)) steps.push({ select: { ids: [id] }, set: { state: 'open' } });
  if (wx() && p.weather && p.weather.sim && JSON.stringify(p.weather.scenario) !== JSON.stringify(b.params.weather && b.params.weather.scenario)) steps.push({ param: { weather: weatherParam(p.weather.scenario) } });
  if (p.time && b.params.time && (p.time.date !== b.params.time.date || Math.abs(p.time.time - b.params.time.time) > 1e-6)) steps.push({ param: { time: { date: p.time.date, time: +(+p.time.time).toFixed(2) } } });
  if (p.energy && b.params.energy && JSON.stringify(p.energy) !== JSON.stringify(b.params.energy)) { const e = {}; for (const k of Object.keys(p.energy)) if (JSON.stringify(p.energy[k]) !== JSON.stringify(b.params.energy[k])) e[k] = p.energy[k]; if (Object.keys(e).length) steps.push({ param: { energy: e } }); }
  return steps;
}
export const record = {
  start() {
    if (rec.on) return false; stop(); rec.on = true; rec.order = []; rec.wx = false; rec.base = recSnap();
    rec.off = [app.on('state', onRecState), app.on('weather', onRecWeather), app.on('structure', onRecStructure)]; app.emit('scenariorecord', { on: true, steps: 0 }); return true;
  },
  steps: () => (rec.on ? recStepsNow() : []),
  stop() {
    if (!rec.on) return []; const steps = recStepsNow(); rec.on = false; rec.off.forEach(f => f && f()); rec.off = [];
    app.emit('scenariorecord', { on: false, steps: steps.length }); return steps;
  },
  cancel() { if (!rec.on) return; rec.on = false; rec.off.forEach(f => f && f()); rec.off = []; app.emit('scenariorecord', { on: false, steps: 0 }); },
  isOn: () => rec.on,
};

// ---------------------------------------------------------------- the link: only the scenarios of the data travel in it
export const linkParam = () => { const a = active(); return a && a.source === 'data' ? 'sc=' + a.id : ''; };
function wrapLink() {
  if (!app.link || app.link._sc) return;
  const enc = app.link.encode, url = app.link.url;
  app.link.encode = () => { const x = enc(), s = linkParam(); return s && !/(^|&)sc=/.test(x) ? x + '&' + s : x; };
  app.link.url = () => { const u = url(), s = linkParam(); return s && !/[#&]sc=/.test(u) ? u + (u.includes('#') ? '&' : '#') + s : u; };
  app.link._sc = true;
}
function openFromHash() {
  const m = /[#&]sc=([\w-]+)/.exec(location.hash); if (!m) return; const d = get(m[1]);
  if (d && d.source === 'data' && !isRunning(d.id)) { try { run(d.id); } catch { /* unknown scenario */ } }
}

// ---------------------------------------------------------------- init
export const categories = () => CATS.map(c => ({ ...c, count: list().filter(d => docCategory(d) === c.id).length }));
export function initScenarios(service) {
  if (app.scenarios && app.scenarios.list) return app.scenarios;
  svc = service; data = svc.data; BLOCK = app.statevars ? app.statevars.supplyBlocking() : null;
  builtins = data.scenarios.map(fromData); mine = loadMine();
  mine.forEach(d => { d.source = 'mine'; d.expect = d.expect || { shaclTurtle: '', labels: {} }; d.labels = d.labels || { en: d.id }; });
  app.registerReset('simulation', () => { const c = cur; if (!c) return false; svc.resetStates({ openings: false }); return true; }, 'scenario', () => (cur ? cur.doc.id : null));
  defineCommands([
    { id: 'scenario.new', title: 'New scenario', group: 'Scenarios', run: async () => { app.shell.openTab('scenarios'); (await import('./scenario-editor.js')).openEditor(null); } },
    { id: 'scenario.record', title: 'Record a scenario', group: 'Scenarios', run: async () => { app.shell.openTab('scenarios'); (await import('./scenario-editor.js')).openEditor(null, { record: true }); } },
    { id: 'scenario.stop', title: 'Stop the scenario', group: 'Scenarios', run: () => stop() },
  ]);
  wrapLink(); app.on('interactive', wrapLink); app.on('ready', () => { wrapLink(); openFromHash(); }); window.addEventListener('hashchange', openFromHash);
  const api = { list, get, run, stop, reset, preview, clearPreview, impact, plan, save, remove, duplicate, create: blank, export: (id, fmt = 'json') => { const d = need(id); return fmt === 'ttl' || fmt === 'turtle' ? toTurtle(d) : toJson(d); }, import: importText, edit: async (id, o) => { const m = await import('./scenario-editor.js'); app.shell.openTab('scenarios'); return m.openEditor(id, o); },
    record, stateGraph: async (id, o) => (await import('./state-graph.js')).stateGraphOf(id, o), validate: async doc => (await import('./state-graph.js')).validateDoc(typeof doc === 'string' ? need(doc) : doc), expect: async (id, o) => (await import('./state-graph.js')).evaluate(need(id), o),
    parseUpdate, toUpdate, categories, templates: async () => (await import('./scenario-templates.js')).templates(), summary, thingMeta, active, toTurtle, fromTurtle, linkParam, impactOf, stateModel, docName, docDesc, docCategory, catOf, runSelect, kindOf };
  app.scenarios = api; return api;
}
export const core = { get svc() { return svc; }, get data() { return data; }, setCurrent, clone, hasCur: () => !!cur, plan, impactOf, stateModel, defaultState, currentState, thingMeta, reasonOf, labelOf, allStateful, kindOf, statesOf, uniq, structId, mineList: () => mine, builtinList: () => builtins, previewTint: tintFor };
