// The equations of the page as an API: every formula the models compute with, read from the tracked fea/analysis.rete (README "Analysis panes", "Equations").
// Nothing is fetched until someone asks; the first call loads the equations and their symbols with two queries on the small tracked file, the values of the symbols and the runs
// that used an equation are read from the analysis store (the house, the services, the tracked file and what the analyses of this session wrote).
//
// app.equations = {
//   list(opts)               Promise of [{iri, id, label, comment, domain, domainLabel, implementedIn, module, symbolCount, source, checkOnly, latex}] in the page language;
//                            opts: {domain, module, quantityKind, q (text), limit}
//   get(iriOrId, opts)       Promise of one equation in full: latex, contentMathml, presentationMathml, symbols (role, quantity kind, unit, valueFrom, value, a resolved value),
//                            assumptions, validity, source, runs that used it (opts.runs false skips them), equations that share a quantity kind with it
//   forResult(x)             Promise of the equations behind a result (an IRI of an an:Result or an an:Run) or the equations named in an array of IRIs / ids
//   card(x, opts)            a DOM node, at once, filled when the data is there: the formula (native MathML) and one line per symbol with its meaning and its CURRENT value.
//                            opts.values {symbol name | symbol IRI: value} values the caller knows, opts.context {element, material, run} IRIs a symbol's value is read for,
//                            opts.title false leaves the heading out. The node has .ready, a Promise.
//   domains(), modules(), quantityKinds()   what the filters of the pane offer, with counts
//   resolve(symbol, context) Promise of the value of one symbol: {kind: 'fixed' | 'value' | 'range' | 'none', value, min, max, n, unit, text, property}
//   whereFromQuery(symbol)   the SPARQL text of "where does this value come from" for a symbol
//   show(iri)                opens the Equations pane on one equation
// Strings go through t(); the labels and comments come from the graph in the page language (en, es, de).
import { app } from './app.js';
import { t, lang } from './i18n.js';
import { ANS, val, iri as irOf, langOf, NS } from './analysis-graph.js';
import { contentToPresentation, identifiersOf } from './fea/mathml.js';

const AN = NS.an, EQN = NS.eqn, local = s => String(s || '').replace(/^.*[#/]/, '');
const pickLang = m => (m ? (m[lang] ?? m.en ?? Object.values(m)[0] ?? '') : '');
const KIND_KEY = { Width: 'Width (quantity)', Time: 'Time (quantity)', Irradiance: 'Irradiance (quantity)' };   // the English word means something else in another pack
const words = s => { const w = local(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/-PER-/g, ' per ').replace(/-/g, ' '); return lang === 'en' ? w : t(KIND_KEY[w] || w); };   // the QUDT names of quantity kinds are keys of i18n/equations.js
const UNITS = { PA: 'Pa', MegaPA: 'MPa', GigaPA: 'GPa', KiloPA: 'kPa', M: 'm', M2: 'm2', M3: 'm3', MilliM: 'mm', N: 'N', KiloN: 'kN', 'N-M': 'N m', 'KiloN-M': 'kN m', 'W-PER-M-K': 'W/(m K)', 'W-PER-M2-K': 'W/(m2 K)', 'M2-K-PER-W': 'm2 K/W', 'W-PER-M2': 'W/m2', W: 'W', KiloW: 'kW', K: 'K', DEG_C: 'degC', UNITLESS: '1', 'KiloGM-PER-M3': 'kg/m3', 'N-PER-M2': 'N/m2', 'N-PER-M': 'N/m', 'N-M-PER-M': 'N m/m', 'KiloN-M-PER-M': 'kN m/m', 'KiloN-PER-M3': 'kN/m3', 'N-PER-M3': 'N/m3', S: 's', 'M-PER-SEC': 'm/s', 'M-PER-SEC2': 'm/s2', 'J-PER-KiloGM-K': 'J/(kg K)', KiloGM: 'kg', HZ: 'Hz', DEG: 'deg', RAD: 'rad', 'W-PER-M': 'W/m', 'KiloGM-PER-M2': 'kg/m2', PerMetre: '1/m', MetrePerSecondSquared: 'm/s2', EuroPerKilowattHour: '€/kWh' };
const TOK = { KiloGM: 'kg', GM: 'g', KiloW: 'kW', W: 'W', HR: 'h', SEC: 's', SEC2: 's2', MIN: 'min', DAY: 'd', M: 'm', M2: 'm2', M3: 'm3', M4: 'm4', CentiM: 'cm', MilliM: 'mm', MilliSEC: 'ms', MilliV: 'mV', V: 'V', A: 'A', K: 'K', J: 'J', KiloJ: 'kJ', L: 'l', N: 'N', KiloN: 'kN', PA: 'Pa', KiloPA: 'kPa', MegaPA: 'MPa', RAD: 'rad', DEG: 'deg', PERCENT: '%', PPM: 'ppm', BAR: 'bar', DeciB: 'dB' };
const unitSide = x => x.split('-').map(k => TOK[k] ?? k).join(' ');
export const unitText = u => { if (u == null) return ''; if (UNITS[u] !== undefined) return UNITS[u]; const l = local(u), [n, d] = l.split('-PER-'); return d == null ? unitSide(l) : (n ? unitSide(n) : '1') + '/' + (/[ ]/.test(unitSide(d)) ? '(' + unitSide(d) + ')' : unitSide(d)); };
export const fmtUi = v => (lang === 'en' || typeof v !== 'number' || !Number.isFinite(v) ? fmt(v) : fmt(v).replace('.', ','));
export const fmt = v => { if (typeof v !== 'number' || !Number.isFinite(v)) return String(v); const a = Math.abs(v); if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(3).replace(/\.?0+e/, 'e').replace('e+', 'e'); return String(+v.toPrecision(5)); };

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
// a symbol name "R_si" or "x^2" as markup
export function symbolNode(name) {
  const m = /^([^_^]+)(?:_([^^]+))?(?:\^(.+))?$/.exec(String(name)), out = el('span', 'eq-sym');
  if (!m) { out.textContent = name; return out; }
  out.append(el('i', '', m[1])); if (m[2]) out.append(el('sub', '', m[2])); if (m[3]) out.append(el('sup', '', m[3])); return out;
}

// ---------------------------------------------------------------- the model: equations and symbols from the tracked file
let modelP = null;
export const load = () => modelP || (modelP = build().catch(e => { modelP = null; throw e; }));
async function build() {
  if (!app.analysis) await import('./analysis-graph.js');
  const A = app.analysis, t0 = performance.now();
  const [j1, j2, j3] = await Promise.all([
    A.tableQuery(`${ANS}\nSELECT ?e ?p ?o WHERE { ?e a an:Equation ; ?p ?o . FILTER (?p IN (rdfs:label, rdfs:comment, an:latex, an:contentMathml, an:domain, an:implementedIn, an:assumption, an:validity, dcterms:source, an:hasSymbol, an:output)) }`),
    A.tableQuery(`${ANS}\nSELECT ?e ?s ?p ?o WHERE { ?e a an:Equation ; an:hasSymbol ?s . ?s ?p ?o . FILTER (?p IN (an:symbol, an:latexSymbol, rdfs:label, an:role, qudt:hasQuantityKind, qudt:unit, an:valueFrom, an:value, an:valueSource, an:quantityKindNote)) }`),
    A.tableQuery(`${ANS}\nSELECT ?d ?l WHERE { ?d a an:ModelDomain ; rdfs:label ?l }`)]);
  const doms = new Map();
  for (const r of j3.rows) { const d = irOf(r.d); if (!doms.has(d)) doms.set(d, { iri: d, id: local(d), labels: {} }); doms.get(d).labels[langOf(r.l) || 'en'] = val(r.l); }
  const eqs = new Map(), syms = new Map(), add = (m, k, l, v) => { if (!m[k]) m[k] = {}; m[k][l] = v; };
  const getEq = i => { let e = eqs.get(i); if (!e) { e = { iri: i, id: local(i), labels: {}, comments: {}, latex: '', contentMathml: '', domain: null, implementedIn: '', assumptions: {}, validity: {}, source: '', symbols: [], outputs: [] }; eqs.set(i, e); } return e; };
  for (const r of j1.rows) {
    const e = getEq(irOf(r.e)), p = local(irOf(r.p)), o = r.o, l = langOf(o) || 'en';
    if (p === 'label') e.labels[l] = val(o); else if (p === 'comment') e.comments[l] = val(o); else if (p === 'latex') e.latex = String(val(o)); else if (p === 'contentMathml') e.contentMathml = String(val(o));
    else if (p === 'domain') e.domain = irOf(o); else if (p === 'implementedIn') e.implementedIn = String(val(o)); else if (p === 'source') e.source = String(val(o));
    else if (p === 'assumption') { (e.assumptions[l] = e.assumptions[l] || []).push(val(o)); } else if (p === 'validity') { (e.validity[l] = e.validity[l] || []).push(val(o)); }
    else if (p === 'output') e.outputs.push(irOf(o));
  }
  for (const r of j2.rows) {
    const si = irOf(r.s), eq = getEq(irOf(r.e));
    let s = syms.get(si);
    if (!s) { s = { iri: si, id: local(si), eq: eq.iri, name: '', latex: '', labels: {}, role: '', kind: null, unit: null, valueFrom: null, value: undefined, valueSource: '', notes: {} }; syms.set(si, s); eq.symbols.push(s); }
    const p = local(irOf(r.p)), o = r.o, l = langOf(o) || 'en';
    if (p === 'symbol') s.name = String(val(o)); else if (p === 'latexSymbol') s.latex = String(val(o)); else if (p === 'label') s.labels[l] = val(o); else if (p === 'role') s.role = String(val(o));
    else if (p === 'hasQuantityKind') s.kind = irOf(o); else if (p === 'unit') s.unit = irOf(o); else if (p === 'valueFrom') s.valueFrom = irOf(o);
    else if (p === 'value') s.value = val(o); else if (p === 'valueSource') s.valueSource = String(val(o)); else if (p === 'quantityKindNote') s.notes[l] = val(o);
  }
  const list = [...eqs.values()].filter(e => e.latex || e.symbols.length);
  for (const e of list) {
    let order = []; try { order = identifiersOf(e.contentMathml); } catch { /* keep the file order */ }
    const at = s => { const i = order.indexOf(s.name); return i < 0 ? 999 : i; };
    e.symbols.sort((a, b) => at(a) - at(b) || a.name.localeCompare(b.name));
    e.module = (e.implementedIn.split(/\s+/)[0] || '').trim();
    e.checkOnly = /^tests?\/|check/i.test(e.implementedIn);
    for (const s of e.symbols) s.outputOf = e.outputs.includes(s.iri);
  }
  const byIri = new Map(list.map(e => [e.iri, e]));
  const byKind = new Map();
  for (const e of list) for (const s of e.symbols) if (s.kind && s.role !== 'index') { if (!byKind.has(s.kind)) byKind.set(s.kind, new Set()); byKind.get(s.kind).add(e.iri); }
  return { eqs: list, byIri, doms, byKind, symbolCount: list.reduce((a, e) => a + e.symbols.length, 0), ms: Math.round(performance.now() - t0) };
}

const domLabel = (M, d) => (d && M.doms.has(d) ? pickLang(M.doms.get(d).labels) : d ? words(d) : '');
const textOf = e => [Object.values(e.labels).join(' '), Object.values(e.comments).join(' '), e.id, e.implementedIn, e.symbols.map(s => s.name + ' ' + Object.values(s.labels).join(' ') + ' ' + local(s.kind)).join(' ')].join(' ').toLowerCase();
function summary(M, e) {
  return { iri: e.iri, id: e.id, label: pickLang(e.labels), comment: pickLang(e.comments), domain: e.domain, domainLabel: domLabel(M, e.domain), implementedIn: e.implementedIn, module: e.module,
    symbolCount: e.symbols.length, source: e.source || null, checkOnly: e.checkOnly, latex: e.latex, outputs: e.symbols.filter(s => s.outputOf).map(s => s.name) };
}
const matchDomain = (M, e, d) => { if (!d) return true; const x = String(d).toLowerCase(); return e.domain === d || local(e.domain).toLowerCase() === x || domLabel(M, e.domain).toLowerCase() === x || Object.values((M.doms.get(e.domain) || { labels: {} }).labels).some(l => l.toLowerCase() === x); };
export async function list(opts = {}) {
  const M = await load(), q = String(opts.q || '').trim().toLowerCase(), qk = opts.quantityKind ? local(opts.quantityKind).toLowerCase() : '';
  let out = M.eqs.filter(e => matchDomain(M, e, opts.domain) && (!opts.module || e.module === opts.module) && (!q || q.split(/\s+/).every(w => textOf(e).includes(w))) && (!qk || e.symbols.some(s => local(s.kind).toLowerCase() === qk)));
  out = out.map(e => summary(M, e)).sort((a, b) => a.domainLabel.localeCompare(b.domainLabel) || a.label.localeCompare(b.label));
  return opts.limit ? out.slice(0, opts.limit) : out;
}
export async function domains() { const M = await load(), c = new Map(); for (const e of M.eqs) c.set(e.domain, (c.get(e.domain) || 0) + 1); return [...c].map(([d, n]) => ({ iri: d, id: local(d), label: domLabel(M, d), n })).sort((a, b) => a.label.localeCompare(b.label)); }
export async function modules() { const M = await load(), c = new Map(); for (const e of M.eqs) c.set(e.module, (c.get(e.module) || 0) + 1); return [...c].map(([m, n]) => ({ module: m, n })).sort((a, b) => a.module.localeCompare(b.module)); }
export async function quantityKinds() { const M = await load(); return [...M.byKind].map(([k, s]) => ({ iri: k, id: local(k), label: words(k), n: s.size })).sort((a, b) => a.label.localeCompare(b.label)); }
export async function count() { const M = await load(); return { equations: M.eqs.length, symbols: M.symbolCount }; }

const findEq = (M, x) => { const s = String(x || ''); return M.byIri.get(s) || M.byIri.get(EQN + s.replace(/^eqn:/, '')) || M.eqs.find(e => e.id === s); };

// ---------------------------------------------------------------- values of symbols
const resolved = new Map();   // property|context -> Promise
const dcs = s => '<' + s + '>';
export function whereFromQuery(sym) {
  const P = dcs(typeof sym === 'string' ? sym : (sym.valueFrom && sym.valueFrom.iri) || sym.valueFrom);
  return `${ANS}\nSELECT ?source ?value ?unit ?origin WHERE {\n  { ?source ${P} ?v . OPTIONAL { ?v qudt:numericValue ?nv } OPTIONAL { ?v qudt:unit ?unit } BIND (COALESCE(?nv, ?v) AS ?value) }\n  UNION { ?source an:hasPropertyValue ?pv . ?pv an:property ${P} ; qudt:numericValue ?value ; qudt:unit ?unit . OPTIONAL { ?pv an:origin ?origin } }\n  UNION { ?source sosa:observedProperty ${P} ; sosa:hasSimpleResult ?value . OPTIONAL { ?source qudt:unit ?unit } }\n}\nORDER BY ?source\nLIMIT 500`;
}
function valueQuery(P, ctx) {
  const subj = [ctx && ctx.element, ctx && ctx.material, ctx && ctx.run].filter(Boolean);
  const p = dcs(P);
  if (subj.length) return `${ANS}\nSELECT ?v ?u WHERE { VALUES ?x { ${subj.map(dcs).join(' ')} }\n  { ?x ${p} ?v } UNION { ?x ${p} ?n . ?n qudt:numericValue ?v . OPTIONAL { ?n qudt:unit ?u } }\n  UNION { ?x an:materialClass ?c . ?c an:hasPropertyValue ?pv . ?pv an:property ${p} ; qudt:numericValue ?v ; qudt:unit ?u }\n  UNION { ?x an:hasMaterial ?m . ?m an:assumedClass ?c . ?c an:hasPropertyValue ?pv . ?pv an:property ${p} ; qudt:numericValue ?v ; qudt:unit ?u }\n  UNION { ?o sosa:hasFeatureOfInterest ?x ; sosa:observedProperty ${p} ; sosa:hasSimpleResult ?v } } LIMIT 50`;
  return `${ANS}\nSELECT ?v ?u WHERE {\n  { ?s ${p} ?v } UNION { ?s ${p} ?n . ?n qudt:numericValue ?v . OPTIONAL { ?n qudt:unit ?u } }\n  UNION { ?c an:hasPropertyValue ?pv . ?pv an:property ${p} ; qudt:numericValue ?v ; qudt:unit ?u }\n  UNION { ?o sosa:observedProperty ${p} ; sosa:hasSimpleResult ?v } } LIMIT 20000`;
}
const numOf = term => { const s = String(term); if (s[0] !== '"') return null; const v = val(term); return typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) ? +v : null); };
// the value of one symbol: a fixed number of the code, the value for a thing of the context, or the range of the values the graph holds
export async function resolve(sym, context) {
  const M = await load();
  if (typeof sym === 'string') { for (const e of M.eqs) { const s = e.symbols.find(x => x.iri === sym); if (s) { sym = s; break; } } if (typeof sym === 'string') throw new Error('No symbol ' + sym); }
  const unit = sym.unit ? unitText(local(sym.unit)) : '';
  if (sym.value !== undefined && sym.value !== '' && !sym.valueFrom) { const n = typeof sym.value === 'number' ? sym.value : (Number.isFinite(+sym.value) ? +sym.value : null); return { kind: 'fixed', value: n != null ? n : sym.value, unit, text: (n != null ? fmt(n) : String(sym.value)) + (unit && unit !== '1' ? ' ' + unit : '') }; }
  if (!sym.valueFrom) return { kind: 'none', unit, text: '' };
  const P = sym.valueFrom, key = P + '|' + JSON.stringify(context || null) + '|' + (app.analysis ? app.analysis.key() : '');
  if (!resolved.has(key)) resolved.set(key, (async () => {
    const A = app.analysis, run = async c => { const j = await A.query(valueQuery(P, c), { quiet: true }); const nums = [], units = new Set(), texts = new Set(); for (const r of j.rows) { const n = numOf(r.v); if (n != null) { nums.push(n); if (r.u) units.add(unitText(local(irOf(r.u)))); } else if (String(r.v)[0] === '"') texts.add(String(val(r.v))); } return { nums, units: [...units], texts: [...texts] }; };
    let g = context && (context.element || context.material || context.run) ? await run(context) : null, scoped = !!(g && (g.nums.length || g.texts.length));
    if (!scoped) g = await run(null);
    const u = g.units.length === 1 ? g.units[0] : g.units.length > 1 ? g.units.join(' / ') : unit, us = u && u !== '1' ? ' ' + u : '';
    if (g.nums.length) {
      const min = Math.min(...g.nums), max = Math.max(...g.nums), n = g.nums.length;
      if (scoped && min === max) return { kind: 'value', value: min, unit: u, n, property: P, text: fmt(min) + us };
      if (scoped) return { kind: 'range', min, max, n, unit: u, property: P, scoped: true, text: fmt(min) + ' – ' + fmt(max) + us };
      return { kind: min === max && n === 1 ? 'value' : 'range', value: min === max ? min : undefined, min, max, n, unit: u, property: P, scoped: false, text: (min === max ? fmt(min) : fmt(min) + ' – ' + fmt(max)) + us };
    }
    if (g.texts.length) return { kind: 'value', value: g.texts[0], n: g.texts.length, unit: u, property: P, scoped, text: g.texts.slice(0, 3).join(', ') };
    return { kind: 'none', unit: u, property: P, text: '' };
  })());
  return resolved.get(key);
}
// the sentence a card or a table shows for a resolved value
export function valueText(sym, r, given) {
  if (given != null) return '= ' + (typeof given === 'number' ? fmtUi(given) : given) + (sym.unit && unitText(local(sym.unit)) !== '1' ? ' ' + unitText(local(sym.unit)) : '') + ' (' + t('given') + ')';
  if (!r) return '';
  const us = r.unit && r.unit !== '1' ? ' ' + r.unit : '', one = typeof r.value === 'number' ? fmtUi(r.value) + us : r.text, many = typeof r.min === 'number' ? (r.min === r.max ? fmtUi(r.min) : fmtUi(r.min) + ' – ' + fmtUi(r.max)) + us : r.text;
  if (r.kind === 'fixed') return '= ' + (typeof r.value === 'number' ? fmtUi(r.value) + us : r.text) + ' (' + t('constant of the code') + ')';
  if (r.kind === 'value') return '= ' + one + (r.scoped === false ? ' (' + t('in the graph') + ': ' + local(r.property) + ')' : ' (' + local(r.property) + ')');
  if (r.kind === 'range') return (r.scoped ? '' : t('in the graph') + ' ') + many + ' (' + t('{n} values of {p}', { n: r.n, p: local(r.property) }) + ')';
  return r.property ? t('property {p}: no value in the graph yet', { p: local(r.property) }) : '';
}

// ---------------------------------------------------------------- runs and results
export async function runsUsing(eqIris) {
  if (!app.analysis) await import('./analysis-graph.js');
  const A = app.analysis, one = eqIris && eqIris.length === 1 ? dcs(eqIris[0]) : null;
  const j = await A.query(`${ANS}\nSELECT DISTINCT ?eq ?run ?t ?status ?solver WHERE { ?run a an:Run ; prov:used ?eq . ?eq a an:Equation . ${one ? 'FILTER (?eq = ' + one + ')' : ''} OPTIONAL { ?run prov:startedAtTime ?t } OPTIONAL { ?run an:status ?status } OPTIONAL { ?run an:solver ?solver } } ORDER BY DESC(?t)`, { quiet: true });
  const out = new Map();
  for (const r of j.rows) { const e = irOf(r.eq); if (!out.has(e)) out.set(e, []); out.get(e).push({ run: irOf(r.run), id: local(irOf(r.run)), startedAt: r.t ? String(val(r.t)) : null, status: r.status ? String(val(r.status)) : null, solver: r.solver ? String(val(r.solver)) : null }); }
  return out;
}
function sharing(M, e) {
  const out = [];
  for (const s of e.symbols) {
    if (!s.kind || s.role === 'index') continue;
    const others = [...(M.byKind.get(s.kind) || [])].filter(i => i !== e.iri);
    if (others.length && !out.some(o => o.kind === s.kind)) out.push({ kind: s.kind, kindText: words(s.kind), symbol: s.name, equations: others.slice(0, 12).map(i => ({ iri: i, id: local(i), label: pickLang(M.byIri.get(i).labels) })), more: Math.max(0, others.length - 12) });
  }
  return out;
}
export async function get(x, opts = {}) {
  const M = await load(), e = findEq(M, x);
  if (!e) throw new Error('No equation "' + x + '". Use list_equations to see them.');
  let presentation = null; try { presentation = contentToPresentation(e.contentMathml); } catch (err) { presentation = null; }
  const symbols = [];
  for (const s of e.symbols) {
    const o = { iri: s.iri, id: s.id, name: s.name, latex: s.latex, label: pickLang(s.labels), role: s.role, quantityKind: s.kind ? { iri: s.kind, name: local(s.kind), text: words(s.kind) } : null, unit: s.unit ? { iri: s.unit, name: local(s.unit), text: unitText(local(s.unit)) } : null,
      valueFrom: s.valueFrom ? { iri: s.valueFrom, name: local(s.valueFrom) } : null, value: s.value === undefined ? null : s.value, valueSource: s.valueSource || null, note: pickLang(s.notes) || null, isOutput: !!s.outputOf };
    if (opts.values !== false && (s.valueFrom || s.value !== undefined)) { try { o.resolved = await resolve(s, opts.context); } catch (err) { o.resolved = { kind: 'none', error: String(err.message || err) }; } }
    symbols.push(o);
  }
  const out = { ...summary(M, e), labels: e.labels, contentMathml: e.contentMathml, presentationMathml: presentation, symbols, assumptions: e.assumptions[lang] || e.assumptions.en || [], validity: e.validity[lang] || e.validity.en || [], sharesQuantityKind: sharing(M, e) };
  if (opts.runs !== false) { try { out.runs = (await runsUsing([e.iri])).get(e.iri) || []; } catch (err) { out.runs = []; out.runsError = String(err.message || err); } }
  return out;
}
// the equations behind a result: its own an:byEquation, else the equations the run that made it used; an array names equations directly
export async function forResult(x, opts = {}) {
  const M = await load();
  if (Array.isArray(x)) return Promise.all(x.map(i => get(i, { runs: false, ...opts })));
  const direct = findEq(M, x); if (direct) return [await get(direct.iri, { runs: false, ...opts })];
  if (!app.analysis) await import('./analysis-graph.js');
  const A = app.analysis, r = dcs(String(x).replace(/^<|>$/g, ''));
  let j = await A.query(`${ANS}\nSELECT DISTINCT ?eq WHERE { ${r} an:byEquation ?eq }`, { quiet: true });
  if (!j.rows.length) j = await A.query(`${ANS}\nSELECT DISTINCT ?eq WHERE { { ${r} prov:wasGeneratedBy ?run . ?run prov:used ?eq } UNION { ${r} prov:used ?eq } UNION { ${r} an:ofModel ?m . ?m an:usesEquation ?eq } ?eq a an:Equation }`, { quiet: true });
  return Promise.all(j.rows.map(row => get(irOf(row.eq), { runs: false, ...opts })));
}
// the SPARQL text that finds what feeds a result: the equation behind it, its symbols and the property of each
export const behindQuery = result => `${ANS}\nSELECT ?equation ?symbol ?meaning ?property ?kind WHERE {\n  <${result}> an:byEquation ?eq .\n  ?eq rdfs:label ?equation ; an:hasSymbol ?s . ?s an:symbol ?symbol ; rdfs:label ?meaning .\n  OPTIONAL { ?s an:valueFrom ?property } OPTIONAL { ?s qudt:hasQuantityKind ?kind }\n  FILTER (LANG(?equation) = "${lang}" && LANG(?meaning) = "${lang}")\n} ORDER BY ?equation ?symbol`;

// ---------------------------------------------------------------- the formula and the card
export function mathNode(presentation, block = true) {
  const box = el('div', 'eq-math');
  if (presentation) box.innerHTML = block ? presentation.replace('<math ', '<math display="block" ') : presentation; else box.append(el('code', '', '?'));
  return box;
}
function cardEquation(e, o) {
  const box = el('section', 'eq-cardeq'); box.dataset.equation = e.iri;
  if (o.title !== false) { const h = el('h4', 'eq-cardtitle', e.label); if (e.domainLabel) h.append(el('span', 'eq-dom', e.domainLabel)); box.append(h); }
  box.append(mathNode(e.presentationMathml));
  if (e.checkOnly) box.append(el('p', 'note', t('A textbook formula the page uses only to check a result.')));
  const ul = el('ul', 'eq-symlist'); box.append(ul);
  for (const s of e.symbols) {
    if (s.role === 'index') continue;
    const li = el('li'); li.dataset.symbol = s.name;
    li.append(symbolNode(s.name), el('span', 'eq-mean', ' ' + s.label));
    const uk = [s.quantityKind && s.quantityKind.text, s.unit && s.unit.text && s.unit.text !== '1' ? s.unit.text : ''].filter(Boolean).join(', ');
    if (uk) li.append(el('span', 'eq-unit muted', ' [' + uk + ']'));
    const v = el('span', 'eq-val'); li.append(' ', v);
    const given = o.values && (o.values[s.name] ?? o.values[s.iri]);
    if (given != null) { v.textContent = valueText({ unit: s.unit && s.unit.name }, null, given); v.dataset.kind = 'given'; v.dataset.value = String(given); }
    else if (s.resolved && s.resolved.kind !== 'none' || s.valueFrom) { const r = s.resolved; v.textContent = valueText({ unit: null }, r); if (r) { v.dataset.kind = r.kind; if (r.min != null) { v.dataset.min = String(r.min); v.dataset.max = String(r.max); } if (r.value != null) v.dataset.value = String(r.value); } }
    ul.append(li);
  }
  return box;
}
// a DOM node for the inspector (and any other pane): the formula and one line per symbol. Returned at once; .ready resolves when the data is drawn.
export function card(x, o = {}) {
  const root = el('div', 'eq-card'); root.dataset.state = 'loading';
  root.ready = (async () => {
    try {
      const list = await forResult(x, { context: o.context });
      root.textContent = '';
      if (!list.length) root.append(el('p', 'note', t('No equation is recorded for this result.')));
      for (const e of list) root.append(cardEquation(e, o));
      root.dataset.state = 'ready'; root.dataset.count = String(list.length);
    } catch (err) { root.textContent = ''; root.append(el('p', 'note', t('The equations could not be read: {m}', { m: String(err.message || err).slice(0, 160) }))); root.dataset.state = 'error'; }
    return root;
  })();
  return root;
}
export async function show(x) {
  if (app.shell && app.shell.openSide) app.shell.openSide('equations');
  const m = await import('./equations-ui.js'); const b = document.getElementById('eqSec'); if (b) m.openEquationsPane(b); if (x) await m.focusEquation(x); return true;
}

export const equations = { list, get, forResult, card, domains, modules, quantityKinds, count, resolve, whereFromQuery, behindQuery, runsUsing, show, load, symbolNode, mathNode, valueText, unitText, fmt };
app.equations = equations;
export default equations;
