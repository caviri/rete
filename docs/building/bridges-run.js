// The thermal bridge analysis as a service of the page: parameters, conductivity overrides, runs in the FEA worker, results cached per input hash, the analysis graph part
// (`bridges`: models, sections, runs, results as PROV and SOSA, README "Analysis panes") and app.bridges. Imported by the pane (bridges-ui.js) and by the tools (bridges-tools.js)
// when they need it; nothing runs until someone asks. The model (what is computed) is bridges-model.js, the solver fea/heat2d.js in fea/worker.js.
import { app } from './app.js';
import { analysis, NS, I, lit, ltag, num, int, iso, bool } from './analysis-graph.js';
import { makeContext, defaultParams, buildSection, inputHash, runSection, SECTION_IDS, SOLVER, FILMS, FRSI_THRESHOLD } from './bridges-model.js';

const AN = NS.an, A = I(NS.rdf + 'type');
const EQ = { u: 'wall-u-value', weak: 'steady-heat-weak-form', film: 'film-coefficient', psi: 'linear-thermal-transmittance', fRsi: 'temperature-factor', l2d: 'coupling-coefficient-2d', bflow: 'boundary-heat-flow', cons: 'heat-conservation-error', q4: 'q4-conductance-matrix' };
const TITLE = { 'wall-plain': 'Plain exterior wall', 'slab-edge': 'Slab edge over the cellar', window: 'Window jamb', cellar: 'Cellar wall and floor on the soil' };
const NOT_MODELLED = '3D corners and the third dimension, moisture, thermal mass and time, convection and radiation in cavities, the spacer and the cavities of the frame, thermal bridges of fixings and of the mortar joints';
const UNITS = { uValue: 'W-PER-M2-K', L2D: 'W-PER-M-K', psiValue: 'W-PER-M-K', minSurfaceTemperature: 'DEG_C', fRsi: 'UNITLESS', heatFlowPerLength: 'W-PER-M' };
const MAX_RUNS = 24;
let lastMs = 0;
const tick = () => { lastMs = Math.max(Date.now(), lastMs + 1); return lastMs; };   // a time of its own for every run, so that "the last run" is well defined
const stamp = ms => '"' + new Date(ms).toISOString() + '"^^<' + NS.xsd + 'dateTime>';   // always with milliseconds: the text sorts as the time does

const S = { params: null, local: new Map(), runs: [], n: 0, cache: new Map(), client: null, current: null, busy: false, cancelled: false, last: {}, ready: null, view: null };
let fm = null;

const filmNumbers = () => { const f = fm.films(), o = {}; for (const [k, v] of Object.entries(f)) o[k] = v.value; return { ...FILMS, ...o }; };
const lam = id => { const l = S.local.get(id); if (l) return l.value; const m = fm && fm.get(id); return m && m.lambda ? m.lambda : undefined; };
const ctx = () => makeContext(app.systems, { lambda: lam, films: filmNumbers() });
const catalogue = id => app.systems.materials.catalogue.find(m => m.id === id);
const outsideNow = () => { try { const w = app.weather && app.weather.active && app.weather.active() && app.weather.now(); if (w && isFinite(w.T)) return Math.round(w.T * 10) / 10; } catch { /* no weather */ } return null; };
export const pageParams = () => { const p = defaultParams(app.systems), te = outsideNow(); if (te != null) p.Te = te; return p; };

function ensureClient() {
  if (S.client) return S.client;
  return import('./fea/client.js').then(m => { S.client = m.createFeaClient(new URL('./fea/worker.js', import.meta.url).href); return S.client; });
}

// ---------------------------------------------------------------- conductivity of a material
export function materialsOf(id) {
  const c = ctx(), def = buildSection(c, id, S.params), out = [];
  for (const m of def.materials) {
    const cat = catalogue(m.id), p = cat && cat.props && cat.props.lambda, fmat = fm.get(m.id), loc = S.local.get(m.id);
    const dflt = p ? p.value : null, now = lam(m.id) != null ? lam(m.id) : dflt, derived = m.derived === 'ug';
    out.push({
      id: m.id, labels: cat && cat.labels || { en: m.id }, rects: m.rects, lambda: now, default: dflt, overridden: !!(loc || (fmat && fmat.props.lambda && fmat.props.lambda.overridden)),
      via: fmat && fmat.props.lambda ? 'fea' : 'local', origin: p ? (p.source === 'assumption' ? 'assumption' : 'typical') : 'data', note: p && p.note || '', range: p && p.range || null, derived,
      ug: derived && cat.props.ug ? { value: cat.props.ug.value, origin: cat.props.ug.source === 'assumption' ? 'assumption' : 'typical' } : null, iri: NS.s + m.id,
    });
  }
  return out;
}
export function setLambda(matId, v) {
  const cat = catalogue(matId); if (!cat || !cat.props.lambda) throw new Error('The material "' + matId + '" has no thermal conductivity in the data.');
  const fmat = fm.get(matId);
  if (fmat && fmat.props.lambda) fm.setValue(matId, 'lambda', v == null ? null : +v);
  else if (v == null || +v === cat.props.lambda.value) S.local.delete(matId);
  else { if (!(+v > 0) || !Number.isFinite(+v)) throw new Error('A conductivity must be a positive number.'); S.local.set(matId, { material: matId, value: +v, default: cat.props.lambda.value, at: Date.now() }); }
  analysis.touch('bridges'); app.emit('bridges', { what: 'lambda', material: matId }); return lam(matId);
}
export const localOverrides = () => [...S.local.values()];
const overrideList = ids => [
  ...fm.overrides().filter(o => o.kind === 'value' && o.key === 'lambda' && ids.includes(o.material)).map(o => ({ iri: fm.overrideIri(o), material: o.material, value: o.value, default: o.default })),
  ...[...S.local.values()].filter(o => ids.includes(o.material)).map(o => ({ iri: NS.ax + 'override-material-' + o.material + '-lambda', material: o.material, value: o.value, default: o.default })),
];

// ---------------------------------------------------------------- runs
export function inputsFor(id, extra) { const p = { ...S.params, ...(extra || {}) }, c = ctx(), def = buildSection(c, id, p); return { params: p, ctx: c, def, hash: inputHash(c, def, p, p.level || 2) }; }

export async function run(id, o = {}) {
  await ready();
  const { params, ctx: c, def, hash } = inputsFor(id, o.params);
  const hit = S.cache.get(hash);
  if (hit && !o.force) {   // the same input: no solve, but a run of its own in the graph that was informed by the first one, so the last run of a section is the one the pane shows
    const again = { ...hit, cached: true, started: tick(), ended: tick() }, rec = record(again, c, def); rec.fromRun = hit.run; again.run = rec.n;
    S.last[id] = again; analysis.touch('bridges'); app.emit('bridges', { what: 'result', section: id, cached: true, run: rec.n }); return again;
  }
  if (S.busy) throw new Error('A thermal bridge run is already in progress.');
  S.busy = true; S.cancelled = false; const started = tick();
  try {
    const client = await ensureClient();
    const solve = (input, onP) => { const p = client.solve('heat', input, { onProgress: f => { if (onP) onP(f); } }); S.current = p; return p; };
    const res = await runSection(c, id, params, solve, { onProgress: o.onProgress, shouldCancel: () => S.cancelled });
    res.cached = false; res.started = started; res.ended = tick();
    const rec = record(res, c, def); res.run = rec.n;
    S.cache.set(res.hash, res); if (S.cache.size > 12) S.cache.delete(S.cache.keys().next().value);
    S.last[id] = res; analysis.touch('bridges'); app.emit('bridges', { what: 'result', section: id, run: rec.n, hash });
    return res;
  } finally { S.busy = false; S.current = null; }
}
export function cancel() { S.cancelled = true; if (S.current && S.current.cancel) S.current.cancel(); }

function record(res, c, def) {
  const ids = def.materials.map(m => m.id), n = ++S.n;
  const rec = { n, section: res.section, hash: res.hash, started: res.started, ended: res.ended, status: res.verified ? 'verified' : 'unverified', level: res.level, params: Object.fromEntries(def.temps.map(k => [k, res.params[k]])), threshold: res.params.threshold,
    mats: ids.map(id => ({ id, lambda: lam(id) != null ? lam(id) : catalogue(id).props.lambda.value })), overrides: overrideList(ids), films: filmNumbers(), r: { psi: res.psi, L2D: res.L2D, Phi: res.Phi, uPlain: res.plainCheck.uFlow, tsi: res.tsiMin, tsiMould: res.tsiMinMould, fRsi: res.fRsi, cons: res.conservationError, plainErr: res.plainCheck.relError, cells: res.grid.cells, nodes: res.grid.nodes, ms: res.ms, solveMs: res.solveMs }, plane: def.plane, idealises: def.idealises };
  S.runs.push(rec); if (S.runs.length > MAX_RUNS) S.runs.shift(); return rec;
}

// psi at three refinements, run through the worker (each is a run of its own, kept in the graph)
export async function refinement(id, levels = [1, 2, 3], o = {}) {
  const out = [];
  for (const level of levels) { const r = await run(id, { params: { level }, onProgress: (f, s) => o.onProgress && o.onProgress((out.length + f) / levels.length, s) }); out.push({ level, psi: r.psi, L2D: r.L2D, cells: r.grid.cells, ms: r.ms, tsi: r.tsiMin && r.tsiMin.T, hash: r.hash }); }
  out.forEach((x, i) => { x.change = i ? (x.psi - out[i - 1].psi) / Math.max(Math.abs(out[i - 1].psi), 1e-12) : null; });
  return out;
}

// ---------------------------------------------------------------- the analysis graph part
const point3 = (plane, u, v) => plane.origin.map((o, k) => o + u * plane.axisU[k] + v * plane.axisV[k]);
const sN = n => NS.ax + 'tb-' + n;
function part() {
  const out = [], T = (s, p, o) => out.push(`${s} ${p} ${o} .`), a = I(NS.rdf + 'type'), done = new Set(), iriFilm = k => (fm.films()[k] && fm.films()[k].iri) || NS.amat + 'film-' + k;
  for (const r of S.runs) {
    const model = I(sN('model-' + r.section)), sec = I(sN('section-' + r.section)), run = I(sN('run-' + r.n));
    if (!done.has(r.section)) {
      done.add(r.section);
      T(model, a, I(AN + 'HeatConductionModel')); T(model, a, I(NS.prov + 'Entity')); T(model, I(NS.rdfs + 'label'), ltag(TITLE[r.section] + ': 2D steady heat conduction model', 'en')); T(model, I(AN + 'simulated'), bool(true));
      T(model, I(AN + 'notModelled'), lit(NOT_MODELLED)); T(model, I(AN + 'reason'), lit('A 2D steady conduction model for illustration, not a building physics design check.'));
      T(model, I(AN + 'elementFormulation'), I(AN + 'ConductionQ4')); T(model, I(AN + 'hasMember'), sec);
      T(sec, a, I(AN + 'Section2D')); T(sec, I(NS.rdfs + 'label'), ltag(TITLE[r.section], 'en')); T(sec, I(AN + 'simulated'), bool(true));
      const w = r.plane.where || {}, pl = r.plane; T(sec, I(AN + 'atPlane'), lit(`plane through (${pl.origin.map(x => +x.toFixed(3)).join(', ')}) m, axes u = (${pl.axisU.join(', ')}), v = (${pl.axisV.join(', ')}), u ${pl.u[0].toFixed(3)} to ${pl.u[1].toFixed(3)} m, v ${pl.v[0].toFixed(3)} to ${pl.v[1].toFixed(3)} m` + (w.wall ? '; wall ' + w.wall : '')));
      for (const e of r.idealises) { T(sec, I(AN + 'cutsElement'), I(e.iri)); T(sec, I(AN + 'idealises'), I(e.iri)); T(model, I(AN + 'idealises'), I(e.iri)); }
    }
    T(run, a, I(AN + 'Run')); T(run, a, I(NS.prov + 'Activity')); T(run, I(NS.rdfs + 'label'), lit('Thermal bridge run ' + r.n + ': ' + TITLE[r.section]));
    T(run, I(NS.prov + 'startedAtTime'), stamp(r.started)); T(run, I(NS.prov + 'endedAtTime'), stamp(r.ended)); T(run, I(AN + 'solver'), lit(SOLVER.name)); T(run, I(AN + 'solverVersion'), lit(SOLVER.version));
    T(run, I(AN + 'inputHash'), lit(r.hash)); T(run, I(AN + 'status'), lit(r.status)); T(run, I(AN + 'ofModel'), model); T(run, I(AN + 'equilibriumError'), num(r.r.cons, 4)); T(run, I(AN + 'tolerance'), num(1e-9, 2));
    T(run, I(AN + 'dofCount'), int(r.r.nodes || 0)); T(run, I(AN + 'solveMilliseconds'), num(r.r.ms, 4)); T(run, I(AN + 'simulated'), bool(true)); T(run, I(NS.prov + 'wasAssociatedWith'), I(NS.ax + 'page'));
    T(run, I(NS.prov + 'used'), model); if (r.fromRun) T(run, I(NS.prov + 'wasInformedBy'), I(sN('run-' + r.fromRun)));
    for (const k of Object.values(EQ)) T(run, I(NS.prov + 'used'), I(NS.eqn + k));
    for (const m of r.mats) T(run, I(NS.prov + 'used'), I(NS.s + m.id));
    for (const o of r.overrides) T(run, I(NS.prov + 'used'), I(o.iri));
    const par = (key, label, v, unit) => { const p = I(sN('run-' + r.n + '-param-' + key)); T(p, a, I(AN + 'Parameter')); T(p, I(NS.rdfs + 'label'), ltag(label, 'en')); T(p, I(AN + 'value'), num(v, 6)); if (unit) T(p, I(NS.qudt + 'unit'), I(NS.unit + unit)); T(run, I(NS.prov + 'used'), p); };
    par('level', 'refinement level', r.level); par('threshold', 'temperature factor threshold (typical, user input)', r.threshold || FRSI_THRESHOLD);
    for (const [k, v] of Object.entries(r.params)) par(k, ({ Ti: 'indoor temperature', Te: 'outdoor temperature', Tc: 'cellar air temperature (assumed)', Tg: 'ground temperature (assumed)' })[k], v, 'DEG_C');
    for (const [k, v] of Object.entries(r.films)) { const f = I(iriFilm(k)); T(run, I(NS.prov + 'used'), f); void v; }
    // the boundary conditions of this run: the temperature on each reservoir
    const bcs = [['room', 'Ti', 'indoor air'], ['out', 'Te', 'outdoor air'], ['cellar', 'Tc', 'cellar air'], ['ground', 'Tg', 'ground']];
    for (const [key, tk, label] of bcs) if (tk in r.params) { const b = I(sN('run-' + r.n + '-bc-' + key)); T(b, a, I(AN + 'BoundaryCondition')); T(b, I(NS.rdfs + 'label'), ltag('Boundary: ' + label, 'en')); T(b, I(AN + 'temperature'), num(r.params[tk], 5)); T(b, I(AN + 'boundaryKind'), lit(key === 'ground' ? 'dirichlet' : 'robin')); if (key !== 'ground') T(b, I(AN + 'hasCoefficient'), I(iriFilm(key === 'out' ? 'outside' : 'inside'))); T(run, I(NS.prov + 'used'), b); T(model, I(AN + 'hasBoundary'), b); }
    const res = (key, prop, label, v, eqs, extra) => {
      if (v == null || !Number.isFinite(v)) return; const o = I(sN('run-' + r.n + '-' + key)); T(o, a, I(AN + 'Result')); T(o, a, I(NS.sosa + 'Observation')); T(o, I(NS.rdfs + 'label'), ltag(label, 'en'));
      T(o, I(NS.sosa + 'hasFeatureOfInterest'), sec); T(o, I(NS.sosa + 'observedProperty'), I(AN + prop)); T(o, I(NS.sosa + 'hasSimpleResult'), num(v, 8)); T(o, I(NS.qudt + 'unit'), I(NS.unit + UNITS[prop]));
      T(o, I(NS.prov + 'wasGeneratedBy'), run); T(o, I(AN + 'ofModel'), model); T(o, I(AN + 'simulated'), bool(true)); for (const e of eqs) T(o, I(AN + 'byEquation'), I(NS.eqn + e)); if (extra) extra(o);
    };
    res('uPlain', 'uValue', 'Plain wall U-value from the heat flow', r.r.uPlain, [EQ.u, EQ.weak]);
    res('L2D', 'L2D', 'Coupling coefficient L2D', r.r.L2D, [EQ.l2d, EQ.weak, EQ.film]);
    res('psi', 'psiValue', 'Linear thermal transmittance psi', r.r.psi, [EQ.psi, EQ.l2d]);
    res('Phi', 'heatFlowPerLength', 'Heat flow through the section per metre', r.r.Phi, [EQ.bflow, EQ.cons]);
    if (r.r.tsi) res('tsiMin', 'minSurfaceTemperature', 'Minimum inner surface temperature', r.r.tsi.T, [EQ.weak, EQ.film], o => { const p = point3(r.plane, r.r.tsi.at[0], r.r.tsi.at[1]); T(o, I(AN + 'atPoint'), lit(`POINT(${p.map(x => +x.toFixed(3)).join(' ')})`)); });
    res('fRsi', 'fRsi', 'Temperature factor fRsi (indicator, not a mould or condensation assessment)', r.r.fRsi, [EQ.fRsi]);
  }
  const seen = new Set();   // the overrides this module owns (the others are written by fea-materials.js)
  for (const o of S.local.values()) { const s = I(NS.ax + 'override-material-' + o.material + '-lambda'); if (seen.has(s)) continue; seen.add(s);
    T(s, a, I(AN + 'Override')); T(s, a, I(NS.prov + 'Entity')); T(s, I(AN + 'onMaterial'), I(NS.s + o.material)); T(s, I(NS.prov + 'generatedAtTime'), iso(o.at)); T(s, I(AN + 'simulated'), bool(true));
    T(s, I(AN + 'ofInput'), I(NS.sys + 'lambda')); T(s, I(AN + 'defaultValue'), num(o.default)); T(s, I(AN + 'value'), num(o.value)); T(s, I(NS.qudt + 'unit'), I(NS.unit + 'W-PER-M-K')); T(s, I(NS.rdfs + 'label'), lit(o.material + ': lambda ' + o.default + ' -> ' + o.value + ' W/(m K)')); }
  return out.join('\n');
}

// ---------------------------------------------------------------- the service
export function ready() {
  if (S.ready) return S.ready;
  S.ready = (async () => {
    if (!app.systems || !app.systems.materials) throw new Error('The thermal bridges need the services data (materials and basement).');
    fm = await app.loadFeaMaterials(); S.params = pageParams();
    analysis.registerPart('bridges', part);
    if (app.registerReset) app.registerReset('simulation', ch => { if (S.local.size) { S.local.clear(); analysis.touch('bridges'); ch.push('bridge conductivity overrides'); return true; } return false; }, 'bridge conductivity overrides', () => [...S.local.values()].map(o => o.material + '=' + o.value));
    app.bridges = api; return api;
  })();
  S.ready.catch(() => { S.ready = null; });
  return S.ready;
}
export const params = () => ({ ...S.params });
export function setParams(p) { S.params = { ...S.params, ...p }; app.emit('bridges', { what: 'params' }); return { ...S.params }; }
export const resetParams = () => { S.params = pageParams(); app.emit('bridges', { what: 'params' }); return { ...S.params }; };
export const last = id => S.last[id] || null;
export const runs = () => S.runs.slice();
export const busy = () => S.busy;
export const sections = () => { const c = ctx(); return SECTION_IDS.map(id => { const d = buildSection(c, id, S.params); return { id, title: TITLE[id], temps: d.temps, plane: d.plane, idealises: d.idealises, assumptions: d.assumptions, fRsi: d.fRsi }; }); };
export const sectionDef = id => buildSection(ctx(), id, S.params);
export const viewSlot = () => S.view; export const setViewSlot = v => { S.view = v; };
export const summary = res => res && ({ section: res.section, run: res.run, status: res.verified ? 'verified' : 'unverified', level: res.level, cells: res.grid.cells, hash: res.hash, simulated: true, inputs: Object.fromEntries(res.def.temps.map(k => [k, res.params[k]])), uPlainWallFromFlow: res.plainCheck.uFlow, uPlainWallPage: res.plainCheck.uPage, L2D: res.L2D, psi: res.psi, heatFlowWPerM: res.Phi, minInnerSurfaceC: res.tsiMin && res.tsiMin.T, minAt: res.tsiMin && res.tsiMin.at, fRsi: res.fRsi, fRsiNote: 'an indicator, not a mould or condensation assessment', conservationError: res.conservationError, ms: res.ms, components: res.comps.map(c => ({ id: c.id, U: c.U, lengthM: c.l, otherSideC: res.params[c.other] })) });
export const TITLES = TITLE;
const api = { ready, params, setParams, resetParams, run, cancel, last, runs, refinement, sections, sectionDef, materialsOf, setLambda, localOverrides, summary, busy, SECTION_IDS };
