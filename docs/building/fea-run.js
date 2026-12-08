// The structural analysis of the page: derive the model from the house (fea-model.js), mesh and solve it off the main thread (fea/worker.js), reduce the results (fea/results.js),
// keep them, and write the analysis graph part `fea` (README "Analysis panes"). SIMULATED, linear small-strain statics for illustration, not a structural design check.
//
// app.fea (after `await app.loadFea()`):
//   params()                 the parameters of the model with their defaults and info (fea-model.js DEFAULTS, PARAM_INFO); setParam(k, v)
//   run(opts)                -> Promise<run record>; opts {params, onProgress(fraction, stage), force}; results are cached per input hash (same inputs: the same record, no solve). run.cancel() on the promise
//   runs()                   the records, oldest first: {n, id, iri, hash, status, startedAt, endedAt, ms, params, overrides, desc, built, results, summary, checks, cached}; desc/built/results are kept for the last two runs only
//   current()                the last record
//   sets(run?)               [{id, kind: 'case'|'combo', label, factors}]
//   summary(setId, run?)     {members, plates, supports, walls}: fea/results.js reductions of a set (memoised)
//   cancel(), busy(), progress()
//   usage(matId)             the entities of the current model that use a material, for the material cards
// Events on app: 'fea' {type: 'start' | 'progress' | 'done' | 'error' | 'cancelled', run?}.
import { app } from './app.js';
import { t, L } from './i18n.js';
import { analysis, NS, I, lit, ltag, num, int, bool, iso, labels } from './analysis-graph.js';
import { DEFAULTS, PARAM_INFO, mergeParams } from './fea-model.js';
import { summariseMembers, summarisePlates, summariseSupports, summariseWalls, setOf } from './fea/results.js';

const AN = NS.an, AX = NS.ax, EQ = NS.eqn, SOLVER = 'fea/fem.js (direct envelope Cholesky on the scaled matrix; Timoshenko 3D frames, MITC4 flat shells, springs)', SOLVER_VERSION = '1';
const EQUATIONS = ['virtual-work', 'stiffness-system', 'global-assembly', 'cholesky-factor', 'relative-residual', 'equilibrium-error', 'strain-energy', 'work-of-loads', 'energy-error', 'load-combination', 'combination-response',
  'frame-axial-stiffness', 'frame-torsion-stiffness', 'timoshenko-shear-parameter', 'frame-bending-stiffness', 'frame-static-condensation', 'frame-max-stress', 'frame-shear-stress', 'utilisation-ratio', 'relative-deflection',
  'cracking-indicator', 'self-weight-line', 'self-weight-area', 'projected-line-load', 'projected-area-load', 'spring-force', 'winkler-nodal-spring', 'winkler-pressure', 'wall-line-support', 'plate-moment-curvature', 'plate-surface-stress',
  'plane-stress-hooke', 'von-mises-plane', 'shear-modulus-isotropic', 'mitc4-tying-xi', 'mitc4-tying-eta', 'plate-bending-stiffness', 'rect-section-modulus-y', 'rect-section-modulus-z'];
const BY_QUANTITY = { utilisation: 'utilisation-ratio', deflection: 'relative-deflection', N: 'frame-max-stress', M: 'frame-max-stress', V: 'frame-shear-stress', sigma: 'frame-max-stress', plateW: 'plate-moment-curvature', reaction: 'winkler-nodal-spring', cracking: 'cracking-indicator' };
const cacheText = new Map();
const state = { runs: [], seq: 0, params: {}, busy: null, progress: { fraction: 0, stage: '' }, client: null, cache: new Map(), memo: new Map() };
const GUID = /^[0-9A-Za-z_$]{22}$/;
const elementIri = id => (GUID.test(id) ? NS.house + id : (app.systems && app.systems.base || NS.s) + id);
const slug = s => String(s).replace(/[^A-Za-z0-9_.-]/g, '-');
const setIri = (id, kind) => AX + 'fea-' + (kind === 'combo' ? 'combo-' : 'case-') + slug(id);
const memberIri = id => AX + 'fea-member-' + slug(id), plateIri = id => AX + 'fea-plate-' + slug(id), wallIri = id => AX + 'fea-wall-' + slug(id);

// a hash that changes with every input of the run
function hashOf(text) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
function client() {
  if (state.client) return state.client;
  return import('./fea/client.js').then(m => (state.client = m.createFeaClient(new URL('./fea/worker.js', import.meta.url).href)));
}
const L3 = o => o || {};
const sets = run => { const r = run || current(); return r ? [...r.results.cases.map(s => ({ id: s.id, kind: 'case', factors: s.factors })), ...r.results.combos.map(s => ({ id: s.id, kind: 'combo', factors: s.factors }))].map(s => ({ ...s, label: setLabel(r.desc, s) })) : []; };
function setLabel(desc, s) {
  if (s.kind === 'case') { const lc = desc.loads.find(l => l.id === s.id); return lc ? L(lc.label) : String(s.id); }
  return s.id === 'uls' ? t('Ultimate: factored G + Q + S (illustration)') : s.id === 'char' ? t('Characteristic: G + Q + S') : String(s.id);
}
const current = () => state.runs[state.runs.length - 1] || null;

function summary(setId, run) {
  const r = run || current(); if (!r || !r.results) return null;
  const key = r.n + '|' + setId; if (state.memo.has(key)) return state.memo.get(key);
  const out = { members: summariseMembers(r.desc, r.built, r.results, setId), plates: summarisePlates(r.desc, r.built, r.results, setId), supports: summariseSupports(r.desc, r.built, r.results, setId), walls: summariseWalls(r.desc, r.built, r.results, setId) };
  state.memo.set(key, out); return out;
}

// ---------- the run ----------
function run(opts = {}) {
  if (state.busy) return state.busy.promise;
  const params = mergeParams(Object.assign({}, state.params, opts.params || {}));
  let cancelled = false, cancelFn = null;
  const promise = (async () => {
    await app.loadFeaMaterials();
    const M = app.feaMaterials, desc = (await import('./fea-model.js')).describeStructure(app, M, params);
    const hash = hashOf(JSON.stringify({ h: desc.hashSource, p: params, o: M.hash(), v: SOLVER_VERSION })), prev = state.runs.find(r => r.hash === hash && r.results);
    if (prev && !opts.force) { const rec = Object.assign({}, prev, { cached: true }); app.emit('fea', { type: 'done', run: prev, cached: true }); return rec; }
    const n = ++state.seq, startedAt = Date.now(); app.emit('fea', { type: 'start', n });
    const c = await client();
    const job = c.solve('structure-desc', desc, { onProgress: (fraction, stage) => { state.progress = { fraction, stage }; if (opts.onProgress) opts.onProgress(fraction, stage); app.emit('fea', { type: 'progress', fraction, stage }); } });
    cancelFn = () => job.cancel();
    if (cancelled) job.cancel();
    const out = await job, endedAt = Date.now();
    const built = { model: out.model, map: out.map, stats: out.stats }, results = out.results;
    const checks = verify(desc, built, results);
    const rec = { n, id: 'fea-run-' + n, iri: AX + 'fea-run-' + n, hash, status: checks.ok ? 'verified' : 'unverified', startedAt, endedAt, ms: endedAt - startedAt, params, overrides: M.overrides(), desc, built, results, checks, cached: false, mem: memoryEstimate(results) };
    state.runs.push(rec);
    for (const old of state.runs.slice(0, -2)) { old.results = null; old.built = null; old.desc = slim(old.desc); }
    for (const k of [...state.memo.keys()]) if (!state.runs.slice(-2).some(r => k.startsWith(r.n + '|'))) state.memo.delete(k);
    rec.stats = built.stats; rec.dofs = results.stats.dofs; rec.kinds = Object.fromEntries(sets(rec).map(s => [s.id, s.kind]));
    rec.summaries = {}; for (const s of sets(rec)) rec.summaries[s.id] = reduceForGraph(rec, s);
    cacheText.set(rec.n, runTriples(rec));
    analysis.touch('fea'); app.emit('fea', { type: 'done', run: rec });
    return rec;
  })();
  const wrapped = promise.catch(e => { state.busy = null; app.emit('fea', { type: e && e.cancelled ? 'cancelled' : 'error', error: e }); throw e; }).then(r => { state.busy = null; return r; });
  wrapped.cancel = () => { cancelled = true; if (cancelFn) cancelFn(); };
  state.busy = { promise: wrapped }; return wrapped;
}
const slim = d => (d && d.slim ? d : d && { slim: true, loads: d.loads, combinations: d.combinations, assumptions: d.assumptions, notModelled: d.notModelled, params: d.params, members: d.members, plates: d.plates, walls: d.walls, materials: d.materials, sumGraphWeightN: d.sumGraphWeightN, grid: d.grid });
const memoryEstimate = results => { let b = 0; for (const s of [...results.cases, ...results.combos]) for (const k of ['u', 'f', 'reactionVec']) if (s[k]) b += s[k].byteLength; return b; };

// what a run must satisfy to be called verified: global equilibrium, a positive definite matrix, and the self weight of the model = the weight the graph gives
function verify(desc, built, results) {
  const sets = [...results.cases, ...results.combos], worstEq = Math.max(...sets.map(s => s.equilibriumError)), worstRes = Math.max(...sets.map(s => s.residual)), worstEnergy = Math.max(...sets.map(s => s.energyError));
  const g1 = results.cases.find(s => s.id === 'G1'), w = desc.sumGraphWeightN && desc.sumGraphWeightN.G1;
  const weightErr = g1 && w ? Math.abs(-g1.sumApplied[2] - w) / w : NaN;
  const ok = results.stats.positiveDefinite && worstEq < 1e-5 && worstRes < 1e-8 && (!(weightErr >= 0) || weightErr < 1e-6);
  return { ok, equilibriumError: worstEq, residual: worstRes, energyError: worstEnergy, selfWeightError: weightErr, positiveDefinite: results.stats.positiveDefinite, tolerance: { equilibrium: 1e-5, residual: 1e-8, selfWeight: 1e-6 } };
}

// the per-set numbers that go to the graph
function reduceForGraph(rec, s) {
  const sm = summary(s.id, rec); return { members: sm.members.map(m => ({ id: m.id, util: m.utilisation, N: m.N.absMax, M: Math.max(m.My.absMax, m.Mz.absMax), V: Math.max(m.Vy.absMax, m.Vz.absMax), sigma: m.sigma, defl: m.deflection, rel: m.relDeflection })),
    plates: sm.plates.map(p => ({ id: p.id, w: p.w.value, util: p.utilisation, m: Math.max(Math.abs(p.mx.min), Math.abs(p.mx.max), Math.abs(p.my.min), Math.abs(p.my.max)), crack: p.cracking })), supports: sm.supports, walls: sm.walls.map(w => ({ id: w.id, perM: w.perMetreN, total: w.totalN })) };
}

// ---------- the graph part ----------
const ST = (s, p, o) => `${I(s)} ${I(p)} ${o} .`;
const T = (s, o) => ST(s, NS.rdf + 'type', I(o));
function runTriples(rec) {
  const out = [], run = rec.iri, model = AX + 'fea-model-' + rec.n, mesh = AX + 'fea-mesh-' + rec.n, d = rec.desc, A = (p, o) => out.push(ST(run, AN + p, o));
  out.push(T(run, AN + 'Run'), T(run, NS.prov + 'Activity'), ST(run, NS.rdfs + 'label', ltag('Structural analysis run ' + rec.n, 'en')), ST(run, NS.rdfs + 'label', ltag('Ejecución del análisis estructural ' + rec.n, 'es')), ST(run, NS.rdfs + 'label', ltag('Lauf der Tragwerksanalyse ' + rec.n, 'de')));
  out.push(ST(run, NS.prov + 'startedAtTime', iso(rec.startedAt)), ST(run, NS.prov + 'endedAtTime', iso(rec.endedAt)), ST(run, NS.prov + 'wasAssociatedWith', I(AX + 'page')));
  A('solver', lit(SOLVER)); A('solverVersion', lit(SOLVER_VERSION)); A('inputHash', lit(rec.hash)); A('status', lit(rec.status)); A('residual', num(rec.checks.residual)); A('equilibriumError', num(rec.checks.equilibriumError));
  A('positiveDefinite', bool(rec.checks.positiveDefinite)); A('tolerance', num(rec.checks.tolerance.equilibrium)); A('dofCount', int(rec.results ? rec.results.stats.dofs : rec.dofs || 0)); A('solveMilliseconds', int(rec.ms)); A('ofModel', I(model)); A('simulated', bool(true));
  out.push(ST(run, NS.prov + 'used', I(model)));
  for (const e of EQUATIONS) out.push(ST(run, NS.prov + 'used', I(EQ + e)));
  for (const o of rec.overrides) out.push(ST(run, NS.prov + 'used', I(app.feaMaterials.overrideIri(o))));
  for (const [k, v] of Object.entries(rec.params)) { const p = run + '-param-' + k; out.push(T(p, AN + 'Parameter'), ST(p, NS.rdfs + 'label', lit(k)), ST(p, AN + 'value', typeof v === 'number' ? num(v) : lit(v)), ST(run, NS.prov + 'used', I(p)), ST(p, AN + 'origin', I(AN + (PARAM_INFO[k] && PARAM_INFO[k].origin === 'data' ? 'FromData' : 'AssumedValue')))); }
  out.push(T(model, AN + 'StructuralModel'), T(model, AN + 'AnalysisModel'), ST(model, NS.rdfs + 'label', ltag('Structural model of the house', 'en')), ST(model, NS.rdfs + 'label', ltag('Modelo estructural de la casa', 'es')), ST(model, NS.rdfs + 'label', ltag('Tragwerksmodell des Hauses', 'de')), ST(model, AN + 'simulated', bool(true)), ST(model, AN + 'hasMesh', I(mesh)));
  const st = rec.stats || {};
  out.push(T(mesh, AN + 'Mesh'), ST(mesh, AN + 'elementCount', int((st.shells || 0) + (st.frames || 0) + (st.springs || 0))), ST(mesh, AN + 'nodeCount', int(st.nodes || 0)), ST(mesh, AN + 'meshSize', num(rec.params.meshSizeM)), ST(mesh, AN + 'maxAspectRatio', num(st.shellAspect ? st.shellAspect.max : 0)), ST(mesh, AN + 'elementFormulation', I(AN + 'ShellMITC4')), ST(mesh, AN + 'elementFormulation', I(AN + 'Frame3DTimoshenko')), ST(mesh, AN + 'elementFormulation', I(AN + 'AxialSpring')));
  for (const a of d.assumptions || []) { const s = AX + 'fea-assumption-' + slug(a.id); out.push(T(s, AN + 'Assumption'), ST(model, AN + 'hasAssumption', I(s)), ...labels(I(s), I(NS.rdfs + 'label'), a.text), ST(s, AN + 'weight', lit(a.weight || ''))); }
  for (const m of d.notModelled || []) { const s = AX + 'fea-notmodelled-' + slug(m.element); out.push(ST(model, AN + 'notModelled', I(elementIri(m.element))), ST(s, AN + 'idealises', I(elementIri(m.element))), ...labels(I(s), I(AN + 'reason'), m.reason)); }
  for (const m of d.members) {
    const s = memberIri(m.id); out.push(T(s, AN + 'CurveMember'), ST(model, AN + 'hasMember', I(s)), ...labels(I(s), I(NS.rdfs + 'label'), m.label), ST(s, AN + 'role', lit(m.role || '')), ST(s, AN + 'length', num(m.length || 0)), ST(s, AN + 'simulated', bool(true)));
    for (const e of m.elements || []) out.push(ST(s, AN + 'idealises', I(elementIri(e))));
    if (m.material) out.push(ST(s, AN + 'hasMaterial', I(NS.s + m.material)));
    if (m.section && m.section.b) { const sec = s + '-section'; out.push(T(sec, AN + 'Section'), ST(s, AN + 'hasSection', I(sec)), ST(sec, AN + 'width', num(m.section.b)), ST(sec, AN + 'depth', num(m.section.h)), ST(sec, AN + 'area', num(m.section.b * m.section.h))); }
  }
  for (const p of d.plates) { const s = plateIri(p.id); out.push(T(s, AN + 'SurfaceMember'), ST(model, AN + 'hasMember', I(s)), ...labels(I(s), I(NS.rdfs + 'label'), p.label), ST(s, AN + 'thickness', num(p.t)), ST(s, AN + 'simulated', bool(true))); for (const e of p.elements || []) out.push(ST(s, AN + 'idealises', I(elementIri(e)))); if (p.material) out.push(ST(s, AN + 'hasMaterial', I(NS.s + p.material))); }
  for (const w of d.walls) { const s = wallIri(w.id); out.push(T(s, AN + 'LineSupport'), ST(model, AN + 'hasMember', I(s)), ...labels(I(s), I(NS.rdfs + 'label'), w.label), ST(s, AN + 'thickness', num(w.t)), ST(s, AN + 'simulated', bool(true))); for (const e of w.elements || []) out.push(ST(s, AN + 'idealises', I(elementIri(e)))); }
  const ORIGIN = { data: 'FromData', standard: 'StandardClassValue', typical: 'TypicalValue', assumption: 'AssumedValue' };
  for (const lc of d.loads) {
    const s = setIri(lc.id, 'case'); out.push(T(s, AN + 'LoadCase'), ST(model, AN + 'hasMember', I(s)), ...labels(I(s), I(NS.rdfs + 'label'), lc.label), ST(s, NS.qudt + 'numericValue', num(lc.totalN / 1000)), ST(s, NS.qudt + 'unit', I(NS.unit + 'KiloN')));
    out.push(ST(s, AN + 'actionType', I('https://standards.buildingsmart.org/IFC/DEV/IFC4/ADD2_TC1/OWL#' + (lc.id === 'G1' || lc.id === 'G2' ? 'PERMANENT_G' : 'VARIABLE_Q'))), ST(s, AN + 'actionSource', I('https://standards.buildingsmart.org/IFC/DEV/IFC4/ADD2_TC1/OWL#' + ({ G1: 'DEAD_LOAD_G', G2: 'DEAD_LOAD_G', Q: 'LIVE_LOAD_Q', S: 'SNOW_S' }[lc.id] || 'USERDEFINED'))));
    for (const it of lc.items) { const l = AX + 'fea-load-' + slug(it.id); out.push(T(l, AN + 'Load'), ST(l, AN + 'inCase', I(s)), ...(it.label && typeof it.label === 'object' ? labels(I(l), I(NS.rdfs + 'label'), it.label) : [ST(l, NS.rdfs + 'label', lit(it.label || it.id))]), ST(l, NS.qudt + 'numericValue', num(it.totalN / 1000)), ST(l, NS.qudt + 'unit', I(NS.unit + 'KiloN')), ST(l, AN + 'origin', I(AN + (ORIGIN[it.origin] || 'AssumedValue'))), ST(l, AN + 'justification', ltag(typeof it.source === 'string' ? it.source : String(L(it.source) || ''), 'en'))); if (it.element) out.push(ST(l, AN + 'onEntity', I(elementIri(it.element)))); }
  }
  for (const c of d.combinations) { const s = setIri(c.id, 'combo'); out.push(T(s, AN + 'LoadCombination'), ST(s, NS.rdfs + 'label', lit(c.id)), ST(model, AN + 'hasMember', I(s))); for (const [k, f] of Object.entries(c.factors)) { const term = s + '-' + k; out.push(T(term, AN + 'CombinationTerm'), ST(s, AN + 'hasTerm', I(term)), ST(term, AN + 'inCase', I(setIri(k, 'case'))), ST(term, AN + 'factor', `"${f}"^^<${NS.xsd}decimal>`)); } }
  // results: per set, per member and plate (never per node), the largest value of the member
  const res = (id, feature, prop, v, unit, set, eq) => out.push(T(id, AN + 'Result'), T(id, NS.sosa + 'Observation'), ST(id, NS.sosa + 'hasFeatureOfInterest', I(feature)), ST(id, NS.sosa + 'observedProperty', I(AN + prop)), ST(id, NS.sosa + 'hasSimpleResult', num(v, 5)), ST(id, NS.qudt + 'unit', I(NS.unit + unit)), ST(id, NS.prov + 'wasGeneratedBy', I(run)), ST(id, AN + 'inCase', I(set)), ST(id, AN + 'byEquation', I(EQ + eq)), ST(id, AN + 'simulated', bool(true)));
  for (const [setId, red] of Object.entries(rec.summaries || {})) {
    const kind = rec.results ? (setOf(rec.results, setId) || {}).kind : (rec.kinds && rec.kinds[setId]) || 'case', set = setIri(setId, kind), base = run + '-r-' + slug(setId) + '-';
    for (const m of red.members) {
      const f = memberIri(m.id), k = base + slug(m.id) + '-';
      if (Number.isFinite(m.util)) res(k + 'util', f, 'utilisation', m.util, 'UNITLESS', set, 'utilisation-ratio');
      res(k + 'N', f, 'axialForce', m.N / 1000, 'KiloN', set, 'frame-max-stress'); res(k + 'M', f, 'bendingMoment', m.M / 1000, 'KiloN-M', set, 'frame-max-stress'); res(k + 'V', f, 'shearForce', m.V / 1000, 'KiloN', set, 'frame-shear-stress');
      res(k + 'sig', f, 'normalStress', m.sigma / 1e6, 'MegaPA', set, 'frame-max-stress'); res(k + 'def', f, 'maxDeflection', m.defl * 1000, 'MilliM', set, 'relative-deflection');
    }
    for (const p of red.plates) { const f = plateIri(p.id), k = base + slug(p.id) + '-'; res(k + 'w', f, 'maxDeflection', p.w * 1000, 'MilliM', set, 'plate-moment-curvature'); res(k + 'm', f, 'plateMoment', p.m / 1000, 'KiloN-M-PER-M', set, 'plate-moment-curvature'); if (Number.isFinite(p.util)) res(k + 'u', f, 'utilisation', p.util, 'UNITLESS', set, 'utilisation-ratio'); if (Number.isFinite(p.crack)) res(k + 'c', f, 'crackingIndicator', p.crack, 'UNITLESS', set, 'cracking-indicator'); }
    for (const w of red.walls) { const f = wallIri(w.id); res(base + slug(w.id) + '-wall', f, 'wallForcePerLength', w.perM / 1000, 'KiloN-PER-M', set, 'wall-line-support'); }
    for (const g of red.supports.groups) { const id = base + 'reaction-' + slug(g.id); res(id, model, 'reactionForce', g.fz / 1000, 'KiloN', set, 'winkler-nodal-spring'); out.push(T(id, AN + 'Reaction'), ST(id, NS.rdfs + 'label', lit(g.id))); }
    res(base + 'total-applied', model, 'totalAppliedLoad', red.supports.appliedN / 1000, 'KiloN', set, 'work-of-loads'); res(base + 'total-reaction', model, 'totalReaction', red.supports.reactionN / 1000, 'KiloN', set, 'equilibrium-error');
  }
  return out.join('\n') + '\n';
}
function part() { let text = ''; for (const r of state.runs) text += cacheText.get(r.n) || ''; return text; }

// ---------- API ----------
export async function initFea() {
  if (app.fea) return app.fea;
  if (!app.loadFeaMaterials) app.loadFeaMaterials = async () => (await import('./fea-materials.js')).initFeaMaterials();
  await app.loadFeaMaterials();
  analysis.registerPart('fea', part);
  app.fea = {
    params: () => Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, { value: state.params[k] != null ? state.params[k] : DEFAULTS[k], default: DEFAULTS[k], ...PARAM_INFO[k] }])),
    setParam(k, v) { if (!(k in DEFAULTS)) throw new Error('Unknown parameter "' + k + '". Parameters: ' + Object.keys(DEFAULTS).join(', ') + '.'); if (v == null || v === DEFAULTS[k]) delete state.params[k]; else state.params[k] = k === 'eaves' ? v : +v; app.emit('fea', { type: 'params' }); },
    run, runs: () => state.runs.slice(), current, sets, summary, busy: () => !!state.busy, progress: () => ({ ...state.progress }), cancel: () => { if (state.busy) state.busy.promise.cancel(); },
    usage(matId) { const r = current(); if (!r || !r.desc) return null; return { members: r.desc.members.filter(m => m.material === matId).map(m => m.id), plates: r.desc.plates.filter(p => p.material === matId).map(p => p.id), walls: r.desc.walls.filter(w => w.material === matId).map(w => w.id) }; },
    equationFor: q => EQ + BY_QUANTITY[q], EQUATIONS: EQUATIONS.slice(), setIri, memberIri, plateIri, wallIri, elementIri, graphPart: part,
  };
  return app.fea;
}

