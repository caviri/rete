// The analysis properties of the materials: what the structural and heat conduction models take for each material of the data, and where each number comes from.
// Nothing is typed in here: the mechanical properties are READ FROM THE GRAPH (the tracked fea/analysis.rete, source fea/materials.ttl: for each material of the data
// the class it is assumed to be and that class's property values, each with unit, origin and source), the density, the conductivity and the specific heat from the
// services data (materials.catalogue). A person can choose another class for a material or type another value: that is an OVERRIDE, kept here, used by the next
// run and written to the analysis graph (part 'fea-materials': an:Override nodes).
//
// app.feaMaterials (after `await app.loadFeaMaterials()`):
//   get(matId)        null, or { id, iri, label, cls, clsIri, clsLabel:{en,es,de}, family, classOrigin, classReason:{..}, simplification:{..}, alternatives:[{id, iri, label}],
//                       E (Pa, the stiffness the elements use: E0 x the stiffness factor), E0 (Pa, the class value), G (Pa), nu, rho (kg/m3), lambda (W/(m K)), cp (J/(kg K)),
//                       ks (N/m3, soils), kE (stiffness factor), strength: {value (Pa), kind, key} | null, tensile: {value (Pa)} | null, props: {key: P} }
//                     P = { key, label, propIri, iri (the property value node, or null for a value of the data), value (in `unit`), unit (QUDT local name), unitLabel, si,
//                           origin: 'data' | 'standard' | 'typical' | 'assumption' | 'derived', source, note:{..}, quantityKind, default (the value before an override), overridden }
//   list()            every material that has a class, as get() gives it
//   classes()         every class of the table: [{id, iri, label:{..}, family}]
//   setClass(matId, clsId | null), setValue(matId, key, value | null)   an override (null takes it away); value in the unit get() shows
//   overrides()       [{id, material, kind: 'class' | 'value', key, value, default, unit, iri, at}]
//   clearOverrides(), hash() (a string that changes with every override), films() ({inside, insideDown, insideUp, outside, mould, ground}: each {value (m2 K/W), origin, source, label, iri})
// Event on app: 'feamaterials' {material, key}.
import { app } from './app.js';
import { L } from './i18n.js';
import { analysis, NS, ANS, I, lit, num, iso, val, iri as iriOf, langOf } from './analysis-graph.js';

const AN = NS.an, AMAT = NS.amat, SBASE = NS.s;
const KEY = { youngsModulus: 'E', shearModulus: 'G', poissonRatio: 'nu', characteristicStrength: 'fk', compressiveStrength: 'fc', tensileStrength: 'ft', shearStrength: 'fv', youngsModulusAcross: 'E90', stiffnessFactor: 'kE', subgradeModulus: 'ks', surfaceResistance: 'Rs' };
const TO_SI = { PA: 1, MegaPA: 1e6, GigaPA: 1e9, UNITLESS: 1, 'KiloN-PER-M3': 1e3, 'N-PER-M3': 1, 'M2-K-PER-W': 1, 'KiloGM-PER-M3': 1, 'W-PER-M-K': 1, 'J-PER-KiloGM-K': 1 };
const UNIT_LABEL = { PA: 'Pa', MegaPA: 'MPa', GigaPA: 'GPa', UNITLESS: '', 'KiloN-PER-M3': 'kN/m³', 'N-PER-M3': 'N/m³', 'M2-K-PER-W': 'm²K/W', 'KiloGM-PER-M3': 'kg/m³', 'W-PER-M-K': 'W/(m·K)', 'J-PER-KiloGM-K': 'J/(kg·K)' };
const ORIGIN = { FromData: 'data', StandardClassValue: 'standard', TypicalValue: 'typical', AssumedValue: 'assumption' };
const DATA_ORIGIN = { standardTypical: 'data', assumption: 'data', fromIfc: 'data' };
const local = (x, base) => (x && x.startsWith(base) ? x.slice(base.length) : x);

let table = null;            // { classes: Map id -> {...}, byMaterial: Map matId -> {cls, origin, reason, alternatives}, films }
const over = new Map();      // 'mat|key' or 'mat|class' -> {id, material, kind, key, value, default, unit, iri, at}
let seq = 0;

async function texts(pred) {
  const j = await analysis.tableQuery(`${ANS}\nSELECT ?s ?o WHERE { ?s ${pred} ?o }`), out = new Map();
  for (const r of j.rows) { const s = iriOf(r.s), l = langOf(r.o) || 'en'; if (!out.has(s)) out.set(s, {}); out.get(s)[l] = val(r.o); }
  return out;
}
async function load() {
  const [label, simp, note, reason] = await Promise.all([texts('rdfs:label'), texts('an:simplification'), texts('an:note'), texts('an:classReason')]);
  const classes = new Map();
  const cj = await analysis.tableQuery(`${ANS}\nSELECT ?cls ?family WHERE { ?cls a an:MaterialClass . OPTIONAL { ?cls an:family ?family } }`);
  for (const r of cj.rows) { const ci = iriOf(r.cls), id = local(ci, AMAT); classes.set(id, { id, iri: ci, label: label.get(ci) || { en: id }, family: val(r.family) || '', simplification: simp.get(ci) || null, props: {} }); }
  const pj = await analysis.tableQuery(`${ANS}\nSELECT ?cls ?pv ?prop ?v ?unit ?qk ?origin ?source ?kind WHERE { ?cls a an:MaterialClass ; an:hasPropertyValue ?pv . ?pv an:property ?prop ; qudt:numericValue ?v ; qudt:unit ?unit ; qudt:hasQuantityKind ?qk ; an:origin ?origin . OPTIONAL { ?pv dcterms:source ?source } OPTIONAL { ?pv an:strengthKind ?kind } }`);
  for (const r of pj.rows) {
    const c = classes.get(local(iriOf(r.cls), AMAT)); if (!c) continue;
    const pl = local(iriOf(r.prop), AN), key = KEY[pl] || pl, unit = local(iriOf(r.unit), NS.unit), v = +val(r.v), pvIri = iriOf(r.pv);
    c.props[key] = { key, propIri: iriOf(r.prop), iri: pvIri, value: v, unit, unitLabel: UNIT_LABEL[unit] != null ? UNIT_LABEL[unit] : unit, si: v * (TO_SI[unit] || 1), origin: ORIGIN[local(iriOf(r.origin), AN)] || 'assumption', source: val(r.source) || '', note: note.get(pvIri) || null, quantityKind: iriOf(r.qk), strengthKind: val(r.kind) || '', default: v, overridden: false };
  }
  const byMaterial = new Map();
  const mj = await analysis.tableQuery(`${ANS}\nSELECT ?m ?cls ?o WHERE { ?m an:assumedClass ?cls . OPTIONAL { ?m an:classOrigin ?o } }`);
  for (const r of mj.rows) { const mi = iriOf(r.m), id = local(mi, SBASE); byMaterial.set(id, { id, iri: mi, cls: local(iriOf(r.cls), AMAT), origin: ORIGIN[local(iriOf(r.o) || '', AN)] || 'assumption', reason: reason.get(mi) || null, alternatives: [] }); }
  const aj = await analysis.tableQuery(`${ANS}\nSELECT ?m ?cls WHERE { ?m an:alternativeClass ?cls }`);
  for (const r of aj.rows) { const m = byMaterial.get(local(iriOf(r.m), SBASE)); if (m) m.alternatives.push(local(iriOf(r.cls), AMAT)); }
  const films = {}, FILM = { 'film-inside': 'inside', 'film-inside-down': 'insideDown', 'film-inside-up': 'insideUp', 'film-outside': 'outside', 'film-inside-mould': 'mould', 'film-ground': 'ground' };
  const fj = await analysis.tableQuery(`${ANS}\nSELECT ?f ?v ?origin ?source WHERE { ?f a an:BoundaryCoefficient ; qudt:numericValue ?v ; an:origin ?origin . OPTIONAL { ?f dcterms:source ?source } }`);
  for (const r of fj.rows) { const fi = iriOf(r.f), k = FILM[local(fi, AMAT)]; if (k) films[k] = { value: +val(r.v), unit: 'M2-K-PER-W', unitLabel: UNIT_LABEL['M2-K-PER-W'], origin: ORIGIN[local(iriOf(r.origin), AN)] || 'assumption', source: val(r.source) || '', label: label.get(fi) || { en: k }, note: note.get(fi) || null, iri: fi }; }
  if (!classes.size || !byMaterial.size) throw new Error('fea/analysis.rete has no material table');
  table = { classes, byMaterial, films };
}

const catalogue = id => { const c = app.systems && app.systems.materials && app.systems.materials.catalogue; return c ? c.find(m => m.id === id) : null; };
function dataProp(mat, name, key) {
  const p = mat && mat.props && mat.props[name]; if (!p || typeof p.value !== 'number') return null;
  const unit = p.unit || '', v = p.value;
  return { key, propIri: NS.sys + name, iri: null, value: v, unit, unitLabel: p.unitLabel || UNIT_LABEL[unit] || unit, si: v * (TO_SI[unit] || 1), origin: DATA_ORIGIN[p.source] || 'data', dataSource: p.source || '', source: p.note || '', note: null, quantityKind: p.quantityKind ? NS.quantitykind + p.quantityKind : null, default: v, overridden: false };
}
function get(matId) {
  if (!table) throw new Error('fea-materials: not loaded');
  const map = table.byMaterial.get(matId); if (!map) return null;
  const oc = over.get(matId + '|class'), clsId = oc ? oc.value : map.cls, cls = table.classes.get(clsId); if (!cls) return null;
  const cat = catalogue(matId), props = {};
  for (const [k, p] of Object.entries(cls.props)) props[k] = { ...p };
  for (const [name, key] of [['density', 'rho'], ['lambda', 'lambda'], ['cp', 'cp']]) { const p = dataProp(cat, name, key); if (p) props[key] = p; }
  for (const p of Object.values(props)) { const o = over.get(matId + '|' + p.key); if (o) { p.default = p.value; p.value = o.value; p.si = o.value * (TO_SI[p.unit] || 1); p.overridden = true; } }
  if (!props.G && props.E && props.nu) { const g = props.E.value / (2 * (1 + props.nu.value)); props.G = { key: 'G', propIri: AN + 'shearModulus', iri: null, value: +g.toPrecision(5), unit: props.E.unit, unitLabel: props.E.unitLabel, si: props.E.si / (2 * (1 + props.nu.value)), origin: 'derived', source: 'G = E / (2 (1 + ν))', note: null, quantityKind: NS.quantitykind + 'ShearModulus', default: +g.toPrecision(5), overridden: false, equation: NS.eqn + 'shear-modulus-isotropic' }; }
  const si = k => (props[k] ? props[k].si : null), kE = props.kE ? props.kE.value : 1;
  const fk = props.fk || null;
  return {
    id: matId, iri: map.iri, label: cat && cat.labels ? L(cat.labels) : matId, labels: cat && cat.labels || null, cls: cls.id, clsIri: cls.iri, clsLabel: cls.label, family: cls.family, classOrigin: oc ? 'override' : map.origin, classDefault: map.cls, classReason: map.reason, simplification: cls.simplification,
    alternatives: [map.cls, ...map.alternatives].filter((x, i, a) => a.indexOf(x) === i).map(id => ({ id, iri: AMAT + id, label: (table.classes.get(id) || {}).label || { en: id } })),
    E: si('E') != null ? si('E') * kE : null, E0: si('E'), G: si('G') != null ? si('G') * kE : null, nu: props.nu ? props.nu.value : null, rho: si('rho'), lambda: si('lambda'), cp: si('cp'), ks: si('ks'), kE,
    strength: fk ? { value: fk.si, kind: fk.strengthKind || 'strength', key: 'fk' } : null, tensile: props.ft ? { value: props.ft.si } : null, props,
  };
}
const list = () => [...table.byMaterial.keys()].map(get).filter(Boolean);
const classes = () => [...table.classes.values()].map(c => ({ id: c.id, iri: c.iri, label: c.label, family: c.family }));
function changed(material, key) { analysis.touch('fea-materials'); app.emit('feamaterials', { material, key }); }
function setClass(matId, clsId) {
  const map = table.byMaterial.get(matId); if (!map) throw new Error('No analysis class for the material "' + matId + '".');
  if (clsId != null && !table.classes.has(clsId)) throw new Error('No class "' + clsId + '" in the table. Classes: ' + [...table.classes.keys()].join(', ') + '.');
  for (const k of [...over.keys()]) if (k.startsWith(matId + '|') && !k.endsWith('|class')) over.delete(k);   // the typed values belonged to the old class
  if (clsId == null || clsId === map.cls) over.delete(matId + '|class');
  else over.set(matId + '|class', { id: ++seq, material: matId, kind: 'class', key: 'class', value: clsId, default: map.cls, unit: '', iri: map.iri, at: Date.now() });
  changed(matId, 'class'); return get(matId);
}
function setValue(matId, key, value) {
  const m = get(matId); if (!m) throw new Error('No analysis class for the material "' + matId + '".');
  const p = m.props[key]; if (!p) throw new Error('The material "' + matId + '" has no property "' + key + '". Properties: ' + Object.keys(m.props).join(', ') + '.');
  const def = p.overridden ? p.default : p.value;
  if (value == null || +value === def) over.delete(matId + '|' + key);
  else { if (!(+value > 0) || !Number.isFinite(+value)) throw new Error('A property value must be a positive number.'); over.set(matId + '|' + key, { id: ++seq, material: matId, kind: 'value', key, value: +value, default: def, unit: p.unit, unitLabel: p.unitLabel, iri: p.iri || (m.iri + '#' + key), propIri: p.propIri, at: Date.now() }); }
  changed(matId, key); return get(matId);
}
const overrides = () => [...over.values()].sort((a, b) => a.id - b.id).map(o => ({ ...o }));
function clearOverrides() { if (!over.size) return false; over.clear(); changed(null, null); return true; }
const hash = () => (over.size ? [...over.entries()].map(([k, o]) => k + '=' + o.value).sort().join(';') : 'default');
const films = () => table.films;

// the overrides as triples (README "Analysis panes": an:Override)
export const overrideIri = o => NS.ax + 'override-material-' + o.material + '-' + o.key;
function part() {
  const out = [], a = I(NS.rdf + 'type');
  for (const o of overrides()) {
    const s = I(overrideIri(o));
    out.push(`${s} ${a} ${I(AN + 'Override')} .`, `${s} ${a} ${I(NS.prov + 'Entity')} .`, `${s} ${I(AN + 'onMaterial')} ${I(SBASE + o.material)} .`, `${s} ${I(NS.prov + 'generatedAtTime')} ${iso(o.at)} .`, `${s} ${I(AN + 'simulated')} "true"^^<${NS.xsd}boolean> .`);
    if (o.kind === 'class') out.push(`${s} ${I(AN + 'ofInput')} ${I(AN + 'assumedClass')} .`, `${s} ${I(AN + 'defaultValue')} ${I(AMAT + o.default)} .`, `${s} ${I(AN + 'value')} ${I(AMAT + o.value)} .`, `${s} ${I(NS.rdfs + 'label')} ${lit(o.material + ': class ' + o.default + ' -> ' + o.value)} .`);
    else out.push(`${s} ${I(AN + 'ofInput')} ${I(o.iri)} .`, `${s} ${I(AN + 'property')} ${I(o.propIri)} .`, `${s} ${I(AN + 'defaultValue')} ${num(o.default)} .`, `${s} ${I(AN + 'value')} ${num(o.value)} .`, o.unit ? `${s} ${I(NS.qudt + 'unit')} ${I(NS.unit + o.unit)} .` : '', `${s} ${I(NS.rdfs + 'label')} ${lit(o.material + ': ' + o.key + ' ' + o.default + ' -> ' + o.value + (o.unitLabel ? ' ' + o.unitLabel : ''))} .`);
  }
  return out.filter(Boolean).join('\n');
}

export async function initFeaMaterials() {
  if (app.feaMaterials) return app.feaMaterials;
  await load();
  analysis.registerPart('fea-materials', part);
  app.feaMaterials = { get, list, classes, setClass, setValue, overrides, clearOverrides, hash, films, overrideIri };
  if (app.registerReset) app.registerReset('simulation', ch => { if (clearOverrides()) { ch.push('analysis material overrides'); return true; } return false; }, 'analysis material overrides', () => overrides().map(o => o.material + '|' + o.key + '=' + o.value));
  return app.feaMaterials;
}
