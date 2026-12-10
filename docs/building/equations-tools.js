// The WebMCP tools of the Equations pane (its ready queries are in examples.js, category Equations). Small on purpose: webmcp-modules.js imports this file at boot (delegatedTools); the equations themselves
// (equations-core.js) are loaded when a tool is called or the pane opens, so the page with the pane closed pays for none of it.
// Tools: list_equations, get_equation, equations_for_result. app.equations is a thin stand-in until equations-core.js is loaded (it replaces it).
import { app } from './app.js';
import { lang } from './i18n.js';

const core = () => import('./equations-core.js');
const brief = (o, max = 15000) => { const s = JSON.stringify(o); if (s.length <= max) return o; return { truncated: true, note: 'The answer was cut at ' + max + ' characters. Narrow it with filters or ask for one equation.', head: s.slice(0, max) }; };

// a list that is too long for one answer loses its last items and says so, instead of being cut in the middle of the JSON
const fit = (o, key, max = 15000) => { while (JSON.stringify(o).length > max && o[key].length > 1) { o[key] = o[key].slice(0, Math.floor(o[key].length * 0.8)); o.truncated = true; o.shown = o[key].length; } return o; };

// before the core is loaded: the same methods, loading it on first use (card returns its node at once and fills it later)
if (!app.equations) {
  const lazy = name => (...a) => core().then(m => m.equations[name](...a));
  app.equations = { list: lazy('list'), get: lazy('get'), forResult: lazy('forResult'), domains: lazy('domains'), modules: lazy('modules'), quantityKinds: lazy('quantityKinds'), count: lazy('count'), resolve: lazy('resolve'), show: lazy('show'),
    card: (x, o) => { const box = document.createElement('div'); box.className = 'eq-card'; box.dataset.state = 'loading'; box.ready = core().then(m => { const c = m.card(x, o); return c.ready.then(() => { box.replaceWith(c); return c; }); }); return box; } };
}

export function equationsTools() {
  const ro = { readOnlyHint: true };
  const obj = (properties, required) => ({ type: 'object', properties: properties || {}, required: required || [], additionalProperties: false });
  return [
    { name: 'list_equations', annotations: ro,
      description: 'The equations the models of this page compute with, from the graph (fea/analysis.rete): id, label and comment in the page language, model family (domain), the module and function that implement it, number of symbols, source when there is one, LaTeX. Filters: query (words in the labels, comments, symbols and file names), domain (a model family: StructuralMechanics, HeatConduction, Loads, MaterialsModel, RoomThermalModel, AirModel, AcousticsModel, PoolModel, ReservoirModel, EnergyModel, SolarGeometry, GasModel, RainModel, SignalModel, WindDomain, or its label), module (a file such as fea/fem.js), quantityKind (a QUDT name such as ThermalConductivity), limit (default 60). Also says how many equations and symbols there are.',
      inputSchema: obj({ query: { type: 'string' }, domain: { type: 'string' }, module: { type: 'string' }, quantityKind: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 300 } }),
      execute: async a => {
        a = a || {}; const m = await core(), E = m.equations, all = await E.list({ q: a.query, domain: a.domain, module: a.module, quantityKind: a.quantityKind }), n = await E.count();
        return fit({ total: n.equations, symbols: n.symbols, matching: all.length, language: lang, equations: all.slice(0, a.limit || 60).map(e => ({ id: e.id, iri: e.iri, label: e.label, domain: e.domainLabel, implementedIn: e.implementedIn, symbols: e.symbolCount, outputs: e.outputs, source: e.source, checkOnly: e.checkOnly || undefined, latex: e.latex })) }, 'equations');
      } },
    { name: 'get_equation', annotations: ro,
      description: 'One equation in full: LaTeX, content MathML, its symbols (name, meaning, role, QUDT quantity kind, unit, the graph property that feeds it, the current value or the range of values the graph holds for it), assumptions, validity, source, the module and function that implement it, the runs of this session that used it and the equations that share a quantity kind with it. id is the local name (wall-u-value) or the IRI from list_equations. Optional element and material (IRIs) make the values those of that element or material.',
      inputSchema: obj({ id: { type: 'string' }, element: { type: 'string' }, material: { type: 'string' } }, ['id']),
      execute: async a => { const m = await core(); const e = await m.equations.get(a.id, { context: a.element || a.material ? { element: a.element, material: a.material } : null }); delete e.presentationMathml; return brief(e); } },
    { name: 'equations_for_result', annotations: ro,
      description: 'The equations behind a result: result is the IRI of an analysis result (an:Result, which says an:byEquation) or of a run (the equations it used), as given by a query on the analysis store; or equations is a list of equation ids. Returns each equation with its symbols and their current values (element and material IRIs scope the values).',
      inputSchema: obj({ result: { type: 'string' }, equations: { type: 'array', items: { type: 'string' }, maxItems: 20 }, element: { type: 'string' }, material: { type: 'string' } }),
      execute: async a => {
        a = a || {}; if (!a.result && !(a.equations && a.equations.length)) throw new Error('Give a result IRI or a list of equation ids.');
        const m = await core(), list = await m.equations.forResult(a.equations && a.equations.length ? a.equations : a.result, { context: a.element || a.material ? { element: a.element, material: a.material } : null });
        return brief({ count: list.length, equations: list.map(e => { const o = { ...e }; delete o.presentationMathml; delete o.contentMathml; return o; }) });
      } },
  ];
}
