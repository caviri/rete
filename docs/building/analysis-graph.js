// The ANALYSIS GRAPH: what the analyses of this session wrote (models, runs, load cases, results, overrides) as RDF, next to the tracked
// fea/analysis.rete (the analysis vocabulary, the material property table, the equations). README "Analysis panes" has the conventions.
//
// app.analysis:
//   registerPart(id, fn)   fn() returns the module's triples as N-Triples text (one statement per line). Called only when the store is built.
//   touch(id)              the part changed: the next query on the store 'analysis' builds it again
//   key()                  changes whenever a part was touched (queries.js compares it)
//   nt()                   all parts as one N-Triples text
//   table()                Promise of the engine Graph of the tracked fea/analysis.rete alone (small; the material table and the equations are read from it)
//   tableQuery(sparql)     Promise of the engine's JSON for a query on that graph: {vars, rows}; rows hold terms as the engine prints them
//   query(sparql)          the same on the whole store 'analysis' (house, services, tracked file, parts)
//   stats()                {parts: [{id, triples, bytes}], triples, table: {triples, bytes} | null}
//   val(term), iri(term)   an engine term as a plain value / as an IRI string
// Helpers for writers of a part (N-Triples): the exports I, lit, ltag, num, int, bool, iso, NS.
// Nothing is fetched or built until someone asks.
import { app } from './app.js';

export const NS = {
  an: 'https://w3id.org/rete/cad/analysis#', ax: 'https://w3id.org/rete/cad/fzk-haus/an/', eqn: 'https://w3id.org/rete/cad/equations/', amat: 'https://w3id.org/rete/cad/analysis/material/',
  house: 'https://w3id.org/rete/cad/fzk-haus/', s: 'https://w3id.org/rete/cad/fzk-haus/sys/', sys: 'https://w3id.org/rete/cad/sys#',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', rdfs: 'http://www.w3.org/2000/01/rdf-schema#', xsd: 'http://www.w3.org/2001/XMLSchema#', dcterms: 'http://purl.org/dc/terms/',
  prov: 'http://www.w3.org/ns/prov#', sosa: 'http://www.w3.org/ns/sosa/', qudt: 'http://qudt.org/schema/qudt/', unit: 'http://qudt.org/vocab/unit/', quantitykind: 'http://qudt.org/vocab/quantitykind/', bot: 'https://w3id.org/bot#',
};
// the PREFIX block for queries on the analysis store
export const ANS = ['an', 'ax', 'eqn', 'amat', 's', 'sys', 'rdfs', 'dcterms', 'prov', 'sosa', 'qudt', 'unit', 'quantitykind', 'bot', 'xsd'].map(p => `PREFIX ${p}: <${NS[p]}>`).join('\n') + `\nPREFIX fzk: <${NS.house}>`;
export const TABLE_URL = new URL('./fea/analysis.rete', import.meta.url).href;

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '').replace(/\t/g, '\\t');
export const I = x => '<' + x + '>';
export const lit = s => '"' + esc(s) + '"';
export const ltag = (s, l) => lit(s) + '@' + l;
export const num = (v, d = 6) => '"' + (Number.isFinite(+v) ? +(+v).toPrecision(Math.max(1, d)) : 0) + '"^^<' + NS.xsd + 'double>';
export const dec = (v, d = 3) => '"' + (+(+v).toFixed(d)) + '"^^<' + NS.xsd + 'decimal>';
export const int = v => '"' + Math.round(v) + '"^^<' + NS.xsd + 'integer>';
export const bool = v => '"' + (v ? 'true' : 'false') + '"^^<' + NS.xsd + 'boolean>';
export const iso = ms => '"' + new Date(ms).toISOString().replace('.000Z', 'Z') + '"^^<' + NS.xsd + 'dateTime>';
// a label object {en, es, de} as three language-tagged literals of one predicate: lines for subject s
export const labels = (s, p, o) => (o ? ['en', 'es', 'de'].filter(l => o[l]).map(l => `${s} ${p} ${ltag(o[l], l)} .`) : []);
// an engine term (as printed in a result row) -> plain value, or the IRI
export const val = t => { if (t == null) return null; t = String(t); if (t[0] === '<') return t.slice(1, -1); const m = t.match(/^"([\s\S]*)"(?:@[\w-]+|\^\^<([^>]*)>)?$/); if (!m) return t; const v = m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\'); return m[2] && /#(double|decimal|integer|float|int|long)$/.test(m[2]) ? Number(v) : m[2] && /#boolean$/.test(m[2]) ? v === 'true' : v; };
export const iri = t => (t != null && String(t)[0] === '<' ? String(t).slice(1, -1) : null);
export const langOf = t => { const m = String(t || '').match(/"@([\w-]+)$/); return m ? m[1] : ''; };

const parts = new Map();   // id -> { fn, rev }
let rev = 0, tableGraph = null, tableLoading = null, tableInfo = null, lastStats = null;
function registerPart(id, fn) { parts.set(id, { fn, rev: ++rev }); return () => { parts.delete(id); rev++; }; }
function touch(id) { const p = parts.get(id); if (p) p.rev = ++rev; else rev++; app.emit('analysisgraph', { part: id }); }
const key = () => rev + '|' + parts.size;
function nt() {
  let out = ''; const st = [];
  for (const [id, p] of parts) { let text = ''; try { text = p.fn() || ''; } catch (e) { console.error('[building] the analysis part ' + id + ' failed', e); } if (text && !text.endsWith('\n')) text += '\n'; st.push({ id, triples: text ? text.split('\n').length - 1 : 0, bytes: text.length }); out += text; }
  lastStats = st; return out;
}
function table() {
  if (tableGraph) return Promise.resolve(tableGraph);
  if (tableLoading) return tableLoading;
  tableLoading = (async () => {
    const q = await import('./queries.js'), m = await q.engineModule(), r = await fetch(TABLE_URL);
    if (!r.ok) throw new Error('fea/analysis.rete: HTTP ' + r.status);
    const bytes = new Uint8Array(await r.arrayBuffer()); tableGraph = new m.Graph(bytes);
    let triples = null; try { triples = JSON.parse(tableGraph.info()).quads; } catch { /* older engine */ }
    tableInfo = { triples, bytes: bytes.length }; return tableGraph;
  })();
  tableLoading.then(() => { tableLoading = null; }, () => { tableLoading = null; });
  return tableLoading;
}
async function tableQuery(sparql) { const g = await table(); return JSON.parse(g.query(sparql, 'json')); }
async function query(sparql, opts = {}) { const q = await import('./queries.js'); return q.runSparql(sparql, null, { store: 'analysis', quiet: opts.quiet !== false }); }
const stats = () => { const p = lastStats || [...parts.keys()].map(id => ({ id, triples: null, bytes: null })); return { parts: p, triples: p.reduce((a, x) => a + (x.triples || 0), 0), table: tableInfo }; };

app.analysis = { registerPart, touch, key, nt, table, tableQuery, query, stats, val, iri, NS, ANS, TABLE_URL };
export const analysis = app.analysis;
