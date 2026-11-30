// The state graph: the house in one scenario as a small RDF graph, built in the browser, so that SHACL shapes written by the person (what must still
// hold) and SPARQL queries (what is off right now) have something to run on. The graph files of the page are read-only and the engine has no SPARQL
// UPDATE (INSERT DATA / DELETE WHERE fail to parse: "expected CONSTRUCT"), so the state of a scenario is not written INTO them: it is built NEXT to them,
// as N-Triples, with the engine's own builder (build_bytes, ~25 ms for 2,000 triples), opened as a Graph, and `shacl(shapes)` / `query(sparql)` run on it.
//
// The vocabulary (namespace sys: https://w3id.org/rete/cad/sys#, things are s: https://w3id.org/rete/cad/fzk-haus/sys/<id>, house elements fzk:<guid>):
//   a thing        a sys:Device and a class of its type (sys:Breaker, sys:SmokeDetector, sys:Socket, sys:LightCeiling ...), sys:Door or sys:Window for an opening,
//                  sys:StructuralElement for a part of the structure that is not a device;  sys:nodeType "breaker";  rdfs:label "..."@en
//   sys:ofSystem   the system (s:system-electrical ...), also as sys:system (the data's own predicate);  sys:inRoom the room (fzk:<guid>)
//   sys:state      the state in this scenario ("off", "closed", "open", "removed" ...), only for things that have one;  sys:defaultState the normal state
//   sys:isLive     xsd:boolean: it still gets what its system supplies (power, water, heat, air, data) or, for a structural element, still has a path to the ground
//   sys:changed    true when the scenario itself set it;  sys:affected true when it lost its supply (or support) because of what was changed
//   sys:reason     why it is not live, in English ("no power: breaker C1 is off");  sys:cause the thing that cuts it off
//   a room         a bot:Space with rdfs:label, sys:inStorey, sys:deviceCount, sys:liveDeviceCount, sys:lightCount, sys:liveLightCount (a light that still has power),
//                  sys:setpointC, and while the scenario runs and the thermal model has a day: sys:minAirTemperatureC, sys:maxAirTemperatureC, sys:meanAirTemperatureC
//   the scenario   my:scenario a sys:ScenarioState: rdfs:label, sys:running, sys:changedCount, sys:affectedCount
// Runs (cables and pipes) are not nodes. Core SHACL only: the engine ignores sh:sparql.
import { app } from './app.js';
import { t, lang } from './i18n.js';
import { IRI_BASE, pickOf, resolveNode, runSparql, toResult } from './queries.js';
import { prefixLines } from './shared.js';
import * as S from './scenarios.js';

const SYS = 'https://w3id.org/rete/cad/sys#', RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', RDFS = 'http://www.w3.org/2000/01/rdf-schema#', XSD = 'http://www.w3.org/2001/XMLSchema#', BOT = 'https://w3id.org/bot#';
const SCEN = 'urn:rete:building:scenario:';
export const VOCAB = [
  ['sys:Device + sys:<Type>', 'a thing and its class: sys:Breaker, sys:Rcd, sys:SmokeDetector, sys:Socket, sys:SocketAppliance, sys:LightCeiling, sys:Sink ...; sys:Door, sys:Window for the openings; sys:StructuralElement'],
  ['sys:nodeType', 'the type word of the data: "breaker", "smoke-detector" ...'],
  ['sys:ofSystem, sys:system', 'the system: s:system-electrical, -lighting, -safety, -network, -water-cold, -water-hot, -drainage, -heating, -ventilation, -cooling, -structure, -energy'],
  ['sys:inRoom', 'the room of the thing (fzk:<guid>, a bot:Space)'],
  ['sys:state, sys:defaultState', 'the state in this scenario and the normal one, for things that have a state'],
  ['sys:isLive', 'xsd:boolean: the thing still has what its system supplies (power, water, heat ...), or a path to the ground for structure'],
  ['sys:changed, sys:affected', 'xsd:boolean: set by the scenario itself / lost its supply or support because of it'],
  ['sys:reason, sys:cause', 'why a thing is not live (English text) and the thing that cuts it off'],
  ['bot:Space', 'a room: rdfs:label, sys:inStorey, sys:deviceCount, sys:liveDeviceCount, sys:lightCount, sys:liveLightCount, sys:setpointC'],
  ['sys:minAirTemperatureC ...', 'per room, only while the scenario runs and the thermal model has run its day: the lowest, highest and mean air temperature of the model day'],
  ['sys:ScenarioState', 'my:scenario: sys:running, sys:changedCount, sys:affectedCount'],
];
const lit = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '') + '"';
const bool = v => `"${v ? 'true' : 'false'}"^^<${XSD}boolean>`;
const int = v => `"${Math.round(v)}"^^<${XSD}integer>`;
const dec = v => `"${+(+v).toFixed(3)}"^^<${XSD}decimal>`;

// N-Triples text of a state model (scenarios.js stateModel)
export function toNTriples(model, { id = 'scenario', label = '', running = false } = {}) {
  const out = [], T = (s, p, o) => out.push(`<${s}> <${p}> ${o} .`), I = x => `<${x}>`, base = app.systems.base;
  for (const x of model.things) {
    const s = x.iri;
    for (const c of x.classes) T(s, RDF + 'type', I(SYS + c));
    T(s, SYS + 'nodeType', lit(x.nodeType)); T(s, RDFS + 'label', lit(x.label) + '@en');
    T(s, SYS + 'ofSystem', I(base + 'system-' + x.system)); T(s, SYS + 'system', I(base + 'system-' + x.system));
    if (x.roomIri) T(s, SYS + 'inRoom', I(x.roomIri));
    if (x.state != null) { T(s, SYS + 'state', lit(x.state)); T(s, SYS + 'defaultState', lit(x.def)); }
    T(s, SYS + 'isLive', bool(x.live)); T(s, SYS + 'changed', bool(x.changed)); T(s, SYS + 'affected', bool(x.affected));
    if (x.reason) T(s, SYS + 'reason', lit(x.reason));
    if (x.cause) T(s, SYS + 'cause', I(x.cause));
  }
  for (const r of model.rooms) {
    const s = r.iri; T(s, RDF + 'type', I(BOT + 'Space')); T(s, RDFS + 'label', lit(r.label) + '@en'); T(s, SYS + 'inStorey', int(r.storey));
    T(s, SYS + 'deviceCount', int(r.deviceCount)); T(s, SYS + 'liveDeviceCount', int(r.liveDeviceCount));
    if (r.lightCount) { T(s, SYS + 'lightCount', int(r.lightCount)); T(s, SYS + 'liveLightCount', int(r.liveLightCount)); }
    for (const k of ['setpointC', 'minAirTemperatureC', 'maxAirTemperatureC', 'meanAirTemperatureC']) if (Number.isFinite(r[k])) T(s, SYS + k, dec(r[k]));
  }
  const me = SCEN + id.replace(/[^\w-]/g, '-');
  T(me, RDF + 'type', I(SYS + 'ScenarioState')); T(me, RDFS + 'label', lit(label || id)); T(me, SYS + 'running', bool(running));
  T(me, SYS + 'changedCount', int(model.imp.changed.length)); T(me, SYS + 'affectedCount', int(model.imp.affected.length));
  return { text: out.join('\n') + '\n', triples: out.length };
}

// ---------------------------------------------------------------- the engine on the built graph
let wasmMod = null; const engines = new Map();
async function wasm() { if (!wasmMod) { wasmMod = await import('../engine/rete_wasm.js'); await wasmMod.default(); } return wasmMod; }
export async function buildGraph(ntText) {
  const hit = engines.get(ntText); if (hit) return hit;
  const m = await wasm(), t0 = performance.now(); if (typeof m.build_bytes !== 'function') throw new Error(t('This engine build cannot build a graph in the browser.'));
  const bytes = m.build_bytes(new TextEncoder().encode(ntText), 'nt', '', ''), g = new m.Graph(bytes), rec = { graph: g, ms: Math.round(performance.now() - t0), bytes: bytes.length };
  engines.set(ntText, rec); while (engines.size > 3) { const k = engines.keys().next().value; try { engines.get(k).graph.free(); } catch { /* gone */ } engines.delete(k); }
  return rec;
}
const idOfIri = iri => { const p = pickOf('<' + iri + '>'); if (p) return p; if (iri.startsWith(IRI_BASE)) return iri.slice(IRI_BASE.length); return null; };
// The engine returns every sh:message of a result as plain strings (the language tags are lost, the order is alphabetical): the tag of each text is read from the
// shapes themselves, and the text in the page language (else English, else the first) is shown.
const messageIn = (msgs, shapes) => {
  const list = (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean); if (list.length < 2) return list.join(' ');
  const tag = new Map(); for (const m of String(shapes).matchAll(/"((?:[^"\\]|\\.)*)"@([a-zA-Z-]+)/g)) tag.set(m[1].replace(/\\(["\\])/g, '$1'), m[2].toLowerCase());
  return list.find(x => tag.get(x) === lang) || list.find(x => tag.get(x) === 'en') || list[0];
};
export async function validateShapes(ntText, shapes) {
  const rec = await buildGraph(ntText), t0 = performance.now();
  if (typeof rec.graph.shacl !== 'function') throw new Error(t('This engine build has no SHACL validation.'));
  const rep = JSON.parse(rec.graph.shacl(shapes, null, 'json')), ms = Math.round(performance.now() - t0);
  const violations = (rep.results || []).map(r => {
    const iri = String(r.focusNode || '').replace(/^<|>$/g, ''), id = idOfIri(iri), msgs = r.resultMessage || r.messages || [];
    return { focus: iri, id, message: messageIn(msgs, shapes), path: r.resultPath || '', value: r.value != null ? r.value : r.valueNode, severity: String(r.resultSeverity || r.severity || '').split(/[#/]/).pop(), component: String(r.sourceConstraintComponent || '').split(/[#/]/).pop() };
  });
  return { conforms: !!rep.conforms, count: violations.length, violations, ms, buildMs: rec.ms, raw: rep };
}
// a SPARQL query on the state graph: { vars, rows (plain), picks (thing ids), ms }
export async function queryState(ntText, text) {
  const rec = await buildGraph(ntText), add = prefixLines(text), q = (add.length ? add.join('\n') + '\n' : '') + text, t0 = performance.now(), j = JSON.parse(rec.graph.query(q, 'json'));
  if (j.kind === 'ask') return { vars: ['ASK'], rows: [{ ASK: String(j.boolean) }], picks: [], ms: Math.round(performance.now() - t0), kind: 'ask' };
  if (j.kind !== 'select') throw new Error(t('Only SELECT and ASK queries run here.'));
  const picks = [], rows = j.rows.map(r => { const o = {}; for (const v of j.vars) { const term = String(r[v] ?? ''), id = term[0] === '<' ? idOfIri(term.slice(1, -1)) : null; if (id) { if (!picks.includes(id)) picks.push(id); o[v] = id; } else o[v] = term.replace(/^"([\s\S]*)"(@[\w-]+|\^\^.*)?$/, '$1').replace(/^<|>$/g, ''); } return o; });
  return { vars: j.vars, rows, picks, ms: Math.round(performance.now() - t0), kind: 'select', offset: add.length };
}

// ---------------------------------------------------------------- per scenario
async function modelOf(doc, { thermal } = {}) {
  const running = S.isRunning(doc.id), p = await S.plan(doc);
  if (p.errors.length) throw new Error(p.errors[0]);
  const model = S.core.stateModel(p.assign, { running, thermal: !!thermal && running });
  return { model, running, plan: p };
}
export async function stateGraphOf(idOrDoc, { thermal = false } = {}) {
  const doc = typeof idOrDoc === 'string' ? S.get(idOrDoc) : idOrDoc; if (!doc) throw new Error(`No scenario "${idOrDoc}".`);
  const t0 = performance.now(), { model, running } = await modelOf(doc, { thermal }), nt = toNTriples(model, { id: doc.id || 'scenario', label: S.docName(doc), running });
  return { text: nt.text, triples: nt.triples, things: model.things.length, rooms: model.rooms.length, running, ms: Math.round(performance.now() - t0), model };
}
const needsThermal = shapes => /AirTemperatureC/.test(shapes);
// the expectations of a scenario against its state: { conforms, count, violations, ms, ... } or { skipped }
export async function evaluate(doc, opts = {}) {
  const shapes = (doc.expect && doc.expect.shaclTurtle) || ''; if (!shapes.trim()) return { skipped: true, reason: 'none', conforms: null, count: 0, violations: [] };
  const running = S.isRunning(doc.id), thermal = needsThermal(shapes);
  if (thermal && running) { try { const th = app.thermal || await app.loadThermal(); th.run(); } catch (e) { /* the model day is not available */ } }
  const { model } = await modelOf(doc, { thermal }), nt = toNTriples(model, { id: doc.id || 'scenario', label: S.docName(doc), running });
  const rep = await validateShapes(nt.text, shapes);
  return { ...rep, triples: nt.triples, running, thermalNeedsRun: thermal && !running, skipped: false };
}
const shapeProbe = `<urn:x:a> <urn:x:p> "x" .\n`;
export async function checkShapes(shapes) {
  if (!String(shapes).trim()) return null;
  try { const rec = await buildGraph(shapeProbe); rec.graph.shacl(shapes, null, 'json'); return null; } catch (e) { return String(e.message || e); }
}
// the whole document: steps (unknown thing, state not allowed, query errors with line and column) and shapes (do they parse)
export async function validateDoc(doc) {
  const p = await S.plan(doc), errors = p.errors.slice(), warnings = p.warnings.slice();
  if (!S.docName(doc) || !(doc.labels && (doc.labels.en || doc.labels[lang]))) warnings.push(t('The scenario has no name.'));
  if (!doc.steps.length) errors.push(t('The scenario has no steps.'));
  const sh = doc.expect && doc.expect.shaclTurtle; if (sh && sh.trim()) { const e = await checkShapes(sh); if (e) errors.push(t('The shapes do not parse: {m}', { m: e })); }
  return { ok: !errors.length, errors, warnings, steps: p.steps };
}
export { toResult, runSparql };
