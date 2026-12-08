// The Materials section: the building's material list, each material identified and characterised in the graph (services file 2026-11-30, `materials`).
//   - the side panel (rail "Materials"): the catalogue as cards with a sample, search, category chips, sort, "only what the IFC names"; a click opens one material
//     (properties with units and the source class of each value, where it is used, its quantities, its purchase lines, the SPARQL that lists the same facts)
//   - the sheet over the bottom panel (not a tab: the strip has ten): Build-ups (a to-scale section with the temperature through the layers), Quantities (the bill
//     of quantities by material or by element group, with a mass chart) and Purchase list (grouped by trade, a waste factor and whole packs as what-ifs, ticks,
//     print, CSV)
// The values are typical textbook values and a designed build-up; the quantities are computed from the model's geometry with stated yields and waste. Not product
// data and not a quote: the panel says so. The page loads this module when the panel opens (or an element with a material is selected); the lines of the bill of
// quantities (the services file's .quantities.json, main.js SYSTEMS_JSON) when the sheet's Quantities view opens.
// app.materialsUi = { open(id), openSheet(view), sectionFor(id), mainMaterial(id), api, state() }; app.materialSwatch(id) (from materials-boot.js) uses this data.
import { app } from './app.js';
import { t, L, lang, fmtNum, dl } from './i18n.js';
import { $, esc, ui, saveUi, nf } from './shared.js';
import { icon } from './icons.js';
import { codeBlock } from './console.js';
import { houseName, nameOf } from './queries.js';
import { swatchCanvas, swatchUrl, swatchColour } from './swatches.js';

// ---------------------------------------------------------------- the data
let M = null, MAT = new Map(), CATS = [], CAT = new Map(), BU = new Map(), BYEL = {}, ELOF = new Map();   // ELOF: material id -> [element ids]
export function init() {
  const m = app.systems && app.systems.materials; if (!m || !m.catalogue) { M = null; return false; }
  if (M === m) return true;
  M = m; MAT = new Map(m.catalogue.map(x => [x.id, x])); CATS = (m.categories || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0)); CAT = new Map(CATS.map(c => [c.id, c]));
  BU = new Map((m.buildUps || []).map(x => [x.id, x])); BYEL = m.byElement || {}; ELOF = new Map();
  for (const [el, v] of Object.entries(BYEL)) for (const id of v.materials || []) { if (!ELOF.has(id)) ELOF.set(id, []); ELOF.get(id).push(el); }
  return true;
}
export const available = () => init();
export const data = () => (init() ? M : null);
const mat = id => MAT.get(id);
const mname = x => (x ? L(x.labels || x, x.id) : '');
const catName = id => { const c = CAT.get(id); return c ? L(c.labels, id) : String(id); };
const buName = id => { const b = BU.get(id); return b ? L(b.labels, id) : String(id); };
const catOrder = id => (CAT.has(id) ? CAT.get(id).order || 0 : 99);

// numbers in the page language
const N = (v, d = 2) => (v == null || !isFinite(v) ? '—' : fmtNum(+v, { minimumFractionDigits: 0, maximumFractionDigits: d, useGrouping: false }));
const NG = (v, d = 0) => (v == null || !isFinite(v) ? '—' : fmtNum(+v, { minimumFractionDigits: d, maximumFractionDigits: d }));
const kgText = kg => (kg == null ? '—' : Math.abs(kg) >= 10000 ? NG(kg / 1000, 1) + ' t' : NG(kg, kg < 100 ? 1 : 0) + ' kg');
const unitText = u => String(u || '').replace(/m3/g, 'm³').replace(/m2/g, 'm²');
const pct = (v, d = 0) => nf(100 * v, d) + ' %';

const PROP_ORDER = ['density', 'lambda', 'cp', 'mu', 'arealMass', 'ug', 'g', 'lightTransmittance', 'strength', 'fire', 'steelKgM3', 'mixKgM3', 'bulkDensity', 'efficiencyPct', 'massPerM', 'coverageM2PerL', 'coats', 'sdr', 'wallM', 'copperKgPerM2mm', 'yieldNote', 'note'];
const PROP_LABEL = { density: 'Density', lambda: 'Thermal conductivity λ', cp: 'Specific heat', mu: 'Vapour resistance factor μ', arealMass: 'Mass per area', ug: 'Glazing U-value Ug', g: 'Solar factor g', lightTransmittance: 'Light transmittance', strength: 'Strength class', fire: 'Reaction to fire',
  steelKgM3: 'Reinforcement content', mixKgM3: 'Site mix per m³', bulkDensity: 'Bulk density', efficiencyPct: 'Module efficiency', massPerM: 'Mass per metre', coverageM2PerL: 'Coverage', coats: 'Coats', sdr: 'SDR (diameter / wall)', wallM: 'Wall thickness', copperKgPerM2mm: 'Copper per mm² and metre', yieldNote: 'Yield', note: 'Note' };
const propLabel = k => (PROP_LABEL[k] ? t(PROP_LABEL[k]) : k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase()));
const UNIT_OF = { steelKgM3: 'kg/m³', mixKgM3: 'kg/m³', bulkDensity: 'kg/m³', efficiencyPct: '%', massPerM: 'kg/m', coverageM2PerL: 'm²/l', wallM: 'm', copperKgPerM2mm: 'kg/(m·mm²)', lightTransmittance: '' };
const SRC = { standardTypical: ['T', 'typical value from a standard or textbook', 'src-t'], assumption: ['A', 'an assumption of this model', 'src-a'], fromIfc: ['I', 'read from the IFC model', 'src-i'] };
const srcChip = s => { const x = SRC[s] || ['?', String(s), 'src-t']; return `<span class="mt-src ${x[2]}" title="${esc(t(x[1]))}" data-src="${esc(s)}">${x[0]}</span>`; };
function propValueText(p) {
  const v = p.value;
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k} ${N(x, 1)}`).join(' · ');
  if (typeof v === 'number') return N(v, 4);
  return String(v);
}
const propUnit = (k, p) => unitText(p.unitLabel && p.unitLabel !== '1' ? p.unitLabel : UNIT_OF[k] || '');
const propEntries = m => Object.entries(m.props || {}).filter(([, p]) => p && p.value != null && !(typeof p.value === 'string' && /^yieldNote|note$/.test('') )).sort((a, b) => (PROP_ORDER.indexOf(a[0]) + 100) % 100 - (PROP_ORDER.indexOf(b[0]) + 100) % 100);
const headline = m => {
  const p = m.props || {}, out = [];
  if (p.density) out.push(`ρ ${N(p.density.value, 0)} kg/m³`);
  if (p.lambda) out.push(`λ ${N(p.lambda.value, 3)}`);
  if (p.ug) out.push(`Ug ${N(p.ug.value, 2)}`);
  if (p.strength && typeof p.strength.value === 'string') out.push(p.strength.value);
  else if (p.arealMass && out.length < 2) out.push(`${N(p.arealMass.value, 1)} kg/m²`);
  return out.slice(0, 3).join(' · ');
};

// ---------------------------------------------------------------- the elements of a material and a build-up
const labelOfElement = id => {
  if (String(id).startsWith('cables:')) return t('Cables') + ' ' + id.slice(7);
  if (String(id).startsWith('pipes:')) return t('Pipes') + ' ' + id.slice(6);
  const n = app.nodeByGuid.get(id); if (n) return houseName(n);
  const th = app.svc && app.svc.thingFor && app.svc.thingFor(id); if (th) return nameOf(th.d);
  return String(id);
};
const elementClass = id => {
  if (String(id).includes(':')) return { cls: id.split(':')[0], storey: null, system: 'runs' };
  const n = app.nodeByGuid.get(id); if (n) return { cls: n.c, storey: n.st >= 0 ? n.st : null, system: 'house' };
  const th = app.svc && app.svc.thingFor && app.svc.thingFor(id); if (th) return { cls: th.d.type || th.d.kind || 'thing', storey: th.d.storey != null ? th.d.storey : null, system: th.system || 'services' };
  return { cls: 'other', storey: null, system: 'other' };
};
const selectable = id => !!(app.nodeByGuid.get(id) || (app.svc && app.svc.has && app.svc.has(id)));
export const elementsOf = matId => (ELOF.get(matId) || []).filter(selectable);
export const elementsOfBuildUp = buId => Object.entries(BYEL).filter(([, v]) => (v.buildUps || []).includes(buId)).map(([k]) => k).filter(selectable);
// the main material of an element: the thickest structural layer of its build-up, else the first material
export function mainMaterial(id) {
  if (!init()) return null; const e = BYEL[id], se = app.systems && app.systems.structure && (app.systems.structure.elements || []).find(x => (x.guid || x.id) === id), op = (app.systems.openings || []).find(x => x.guid === id);
  const bu = e && e.buildUps && BU.get(e.buildUps[0]);
  if (bu) { const ls = bu.layers.filter(l => l.function === 'structure'), pool = ls.length ? ls : bu.layers; const l = pool.slice().sort((a, b) => b.thicknessM * (b.areaFraction || 0.5) - a.thicknessM * (a.areaFraction || 0.5))[0]; if (l) return mat(l.material); }
  const mid = (e && e.materials && e.materials[0]) || (se && (se.materials && se.materials[0] || se.material)) || (op && (op.materials && op.materials[0] || op.material));
  return mid ? mat(mid) : null;
}
// show a set of things as the page shows a query result: highlighted in 3D, listed in Results
export function showElements(ids, label, matId) {
  const idxs = [], picks = [], rows = [], kinds = { rooms: 0, elements: 0, devices: 0, runs: 0, structure: 0 };
  for (const id of ids) {
    const n = app.nodeByGuid.get(id), row = { element: labelOfElement(id), material: matId ? mname(mat(matId)) : '' };
    if (n) { if (!idxs.includes(n.i)) { idxs.push(n.i); kinds.elements++; } row.__i = n.i; row.__ref = { element: { i: n.i } }; }
    else if (app.svc && app.svc.has && app.svc.has(id)) { if (!picks.includes(id)) { picks.push(id); const th = app.svc.thingFor(id); if (th && th.kind === 'run') kinds.runs++; else if (th && th.system === 'structure') kinds.structure++; else kinds.devices++; } row.__p = id; row.__ref = { element: { p: id } }; row.element = 's:' + id; }
    else continue;
    rows.push(row);
  }
  const r = { label, cols: [{ k: 'element', h: t('Element') }, ...(matId ? [{ k: 'material', h: t('Material') }] : [])], rows, idxs, picks, kinds, ms: 0, query: '', source: 'materials' };
  if (app.showResult) app.showResult(r, { open: false });
  return r;
}

// ---------------------------------------------------------------- the steady-state temperature through a build-up (1-D, R_si + R_se = 0.17 m²K/W as in the data's convention)
const RSI = 0.13, RSE = 0.04;
export function thermalOf(bu) {
  const pos = [];
  for (const l of bu.layers) { if (l.samePositionAsPrevious && pos.length) pos[pos.length - 1].layers.push(l); else pos.push({ layers: [l] }); }
  let R = RSI + RSE, ok = true;
  for (const p of pos) {
    const part = p.layers.filter(l => l.inUValue); p.d = p.layers[0].thicknessM;
    if (!part.length) { p.lambda = null; p.R = 0; p.skipped = true; continue; }
    let lam = 0, f = 0; for (const l of part) { const m = mat(l.material), la = m && m.props && m.props.lambda && m.props.lambda.value; if (!la) { ok = false; continue; } const fr = l.areaFraction == null ? 1 : l.areaFraction; lam += fr * la; f += fr; }
    p.lambda = f ? lam / f : null; p.R = p.lambda ? p.d / p.lambda : 0; R += p.R;
  }
  const U = 1 / R, dc = bu.uValue && bu.uValue.computed, within = dc != null && Math.abs(U - dc) / dc <= 0.03;
  return { positions: pos, R, U, ok, dataU: dc, within, gradient: ok && within && /^(wall-ext|roof)/.test(bu.thermalConstruction || '') };
}
// temperatures at the interfaces, from the outside air to the inside air: [{x (m from the outside face), T}] plus the surface values
export function profile(bu, Ti, Te) {
  const th = thermalOf(bu), q = (Ti - Te) / th.R; let x = 0, T = Te + q * RSE; const pts = [{ x: 0, T, what: 'se' }];
  for (const p of th.positions) { x += p.d; T += q * p.R; pts.push({ x, T }); }
  return { th, q, Tse: pts[0].T, Tsi: Ti - q * RSI, pts, Ti, Te };
}

// ---------------------------------------------------------------- the bill of quantities
let QTY = null, QP = null;
export function loadQuantities() {
  if (QTY) return Promise.resolve(QTY);
  if (QP) return QP;
  init();
  if (M && M.quantities && M.quantities.length) { QTY = M.quantities; return Promise.resolve(QTY); }
  QP = (async () => {
    const base = String(app.SYSTEMS_JSON || '').replace(/[^/]*$/, ''), file = (M && M.quantitiesFile) || String(app.SYSTEMS_JSON || '').replace(/^.*\//, '').replace(/\.json$/, '.quantities.json');
    const r = await fetch(base + file); if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + file);
    const j = await r.json(); QTY = j.quantities || []; app.emit('materials-quantities', { n: QTY.length }); return QTY;
  })().catch(e => { QP = null; throw e; });
  return QP;
}
export const quantitiesLoaded = () => !!QTY;
const SUM = ['volumeM3', 'areaM2', 'lengthM', 'count', 'massKg'];
const addTo = (o, l) => { for (const k of SUM) if (l[k] != null) o[k] = (o[k] || 0) + l[k]; o.lines = (o.lines || 0) + 1; return o; };
// the lines under the filters {storey, cls, system, q}
export function filterLines(f = {}) {
  return (QTY || []).filter(l => {
    if (f.material && l.material !== f.material) return false;
    if (f.category && l.category !== f.category) return false;
    if (f.element && l.element !== f.element) return false;
    if (f.storey != null && f.storey !== 'all' || f.cls && f.cls !== 'all' || f.system && f.system !== 'all') {
      const i = l.group ? { cls: l.group, storey: null, system: 'runs' } : elementClass(l.element);
      if (f.storey != null && f.storey !== 'all' && String(i.storey == null ? 'none' : i.storey) !== String(f.storey)) return false;
      if (f.cls && f.cls !== 'all' && i.cls !== f.cls) return false;
      if (f.system && f.system !== 'all' && i.system !== f.system) return false;
    }
    return true;
  });
}
export function totalsOf(lines) { const o = {}; for (const l of lines) addTo(o, l); return o; }
export function byMaterial(lines) { const m = new Map(); for (const l of lines) { if (!m.has(l.material)) m.set(l.material, { material: l.material, category: l.category }); addTo(m.get(l.material), l); } return [...m.values()]; }
export function byGroup(lines) { const m = new Map(); for (const l of lines) { const i = l.group ? { cls: l.group } : elementClass(l.element), k = i.cls; if (!m.has(k)) m.set(k, { key: k }); addTo(m.get(k), l); } return [...m.values()]; }

// ---------------------------------------------------------------- the purchase list
export const TRADES = [['concrete', 'Concrete and mortar'], ['masonry', 'Masonry'], ['roof', 'Roof'], ['timber', 'Timber'], ['insulation', 'Insulation and membranes'], ['finishes', 'Finishes'], ['doors', 'Doors and windows'], ['electrical', 'Electrical'], ['plumbing', 'Plumbing, heating and ventilation'], ['pv', 'Photovoltaic'], ['flue', 'Flue'], ['other', 'Other']];
export function tradeOf(p) {
  const c = p.category, s = p.system || '', id = p.id;
  if (s === 'flue' || /flue|chimney|stove|damper/.test(id)) return 'flue';
  if (c === 'photovoltaic' || /pv-|inverter|battery|feed-in|dc-isolator/.test(id)) return 'pv';
  if (c === 'concrete' || c === 'aggregates') return 'concrete';
  if (c === 'mortar-plaster') return /mortar|screed|adhesive/.test(id) ? 'concrete' : 'finishes';
  if (c === 'masonry') return 'masonry';
  if (c === 'roofing' || /batten/.test(id)) return 'roof';
  if (c === 'timber') return 'timber';
  if (c === 'insulation' || c === 'membrane-sealing') return 'insulation';
  if (c === 'finishes' || c === 'flooring') return 'finishes';
  if (c === 'doors-windows' || c === 'glazing' || c === 'metal') return 'doors';
  if (['electrical', 'network', 'lighting', 'energy', 'tv', 'weather-station', 'safety'].includes(s)) return 'electrical';
  if (['water-cold', 'water-hot', 'drainage', 'heating', 'ventilation', 'cooling'].includes(s)) return 'plumbing';
  return 'other';
}
const what = { waste: 1, round: true };   // the what-ifs: never written to the graph
export function orderOf(p, w = what.waste, round = what.round) {
  const gross = p.net * (1 + (p.wastePct || 0) * w / 100), size = p.pack && p.pack.size > 0 ? p.pack.size : 0;
  if (!round || !size) return { order: Math.round(gross * 1000) / 1000, packs: size ? gross / size : null };
  const packs = Math.ceil(gross / size - 1e-9); return { order: Math.round(packs * size * 1000) / 1000, packs };
}
export const whatIf = () => ({ ...what });
export function setWhatIf(o) { if (o.waste != null) what.waste = Math.max(0, Math.min(5, +o.waste)); if (o.round != null) what.round = !!o.round; if (view === 'buy') drawSheet(); return whatIf(); }
const TICK_KEY = 'reteBuilding.materials.ticks.v1';
let ticks = new Set();
try { ticks = new Set(JSON.parse(localStorage.getItem(TICK_KEY) || '[]')); } catch { /* no storage */ }
const saveTicks = () => { try { localStorage.setItem(TICK_KEY, JSON.stringify([...ticks])); } catch { /* private window */ } };
export const tickedIds = () => [...ticks];
export function purchaseLines() { return init() ? M.purchase.map(p => ({ ...p, trade: tradeOf(p), ...orderOf(p) })) : []; }
const packText = p => { const o = orderOf(p); if (o.packs == null || !p.pack) return ''; const lab = L(p.pack.labels, p.pack.unit); return (what.round ? NG(o.packs, 0) : N(o.packs, 1)) + ' × ' + lab; };
function csvCell(v) { const s = v == null ? '' : String(v); return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
export function purchaseCsv() {
  const head = ['trade', 'item', 'material', 'unit', 'net', 'waste_pct', 'to_order', 'pack', 'packs', 'basis'];
  const rows = purchaseLines().map(p => [t(TRADES.find(x => x[0] === p.trade)[1]), L(p.labels, p.id), p.material ? mname(mat(p.material)) : '', p.unit, p.net, p.wastePct * what.waste, p.order, p.pack ? L(p.pack.labels, p.pack.unit) : '', p.packs == null ? '' : p.packs, p.basis]);
  return [head, ...rows].map(r => r.map(csvCell).join(',')).join('\n') + '\n';
}
export function quantitiesCsv(f = {}) {
  const head = ['material', 'category', 'element', 'build_up', 'layer', 'volume_m3', 'area_m2', 'length_m', 'count', 'mass_kg', 'basis'];
  const rows = filterLines(f).map(l => [mname(mat(l.material)), catName(l.category), labelOfElement(l.element), l.buildUp ? buName(l.buildUp) : '', l.layer == null ? '' : l.layer, l.volumeM3 ?? '', l.areaM2 ?? '', l.lengthM ?? '', l.count ?? '', l.massKg ?? '', l.basis]);
  return [head, ...rows].map(r => r.map(csvCell).join(',')).join('\n') + '\n';
}
export function downloadText(name, text, type = 'text/csv') { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
export async function exportPurchaseCsv() { init(); const csv = purchaseCsv(); downloadText('fzk-haus-purchase-list.csv', csv); app.notify && app.notify(t('Purchase list exported ({n} lines)', { n: M.purchase.length })); return csv.trim().split('\n').length - 1; }
export async function exportQuantitiesCsv() { await loadQuantities(); const csv = quantitiesCsv(qf); downloadText('fzk-haus-bill-of-quantities.csv', csv); app.notify && app.notify(t('Bill of quantities exported ({n} lines)', { n: filterLines(qf).length })); return csv.trim().split('\n').length - 1; }

// ---------------------------------------------------------------- state
const S = { q: '', cat: 'all', sort: 'name', ifc: false, sel: null };
let view = null, buSel = null, qBy = 'material', qSort = ['massKg', -1], qf = { storey: 'all', cls: 'all', system: 'all' }, buyQ = '', tempIn = null, tempOut = null;
let side = null, sheet = null, sheetTop = false;

// ---------------------------------------------------------------- styles
function css() {
  if (document.getElementById('mt-css')) return;
  const s = document.createElement('style'); s.id = 'mt-css';
  s.textContent = `
.mt{padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-3)}
.mt .honest{font-size:var(--fs-xs);color:var(--dim);line-height:1.45;margin:0}
.mt-views{display:flex;gap:6px;flex-wrap:wrap}.mt-views .btn{flex:1 1 auto}
.mt-tools{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.mt-tools .inp{flex:1 1 120px;min-width:0}
.mt-chips{display:flex;gap:5px;flex-wrap:wrap;max-height:60px;overflow-y:auto;padding-right:2px}
.mt-chip{display:inline-flex;align-items:center;gap:5px;padding:0 9px;min-height:24px;border:1px solid var(--line);border-radius:99px;background:var(--s2);color:var(--ink2);font-size:var(--fs-xs);cursor:pointer}
.mt-chip b{font-weight:600;color:var(--dim);font-variant-numeric:tabular-nums}.mt-chip:hover{border-color:var(--line2)}.mt-chip[aria-pressed=true]{background:var(--accent-weak);border-color:var(--accent);color:var(--ink)}
.mt-h{display:flex;align-items:center;gap:6px;margin:var(--sp-2) 0 4px;font-size:var(--fs-xs);font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--dim)}
.mt-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(236px,1fr));gap:6px}
.mt-card{display:flex;gap:10px;align-items:center;text-align:left;padding:7px;border:1px solid var(--line);border-radius:var(--r2);background:var(--s2);min-width:0;font:inherit;color:var(--ink)}
.mt-card:hover{border-color:var(--line2);background:var(--s3)}.mt-card[aria-current=true]{border-color:var(--accent);background:var(--accent-weak)}
.mt-card canvas,.mt-sw{border-radius:5px;flex:none;box-shadow:0 0 0 1px rgba(0,0,0,.25) inset;background:var(--s3)}
.mt-card .tx{min-width:0;display:flex;flex-direction:column;gap:2px}
.mt-card .nm{font-size:var(--fs-sm);font-weight:600;line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.mt-card .hl{font-size:var(--fs-xs);color:var(--ink2);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-card .tg{display:flex;gap:4px;flex-wrap:wrap}
.mt-tag{font-size:10px;line-height:15px;padding:0 6px;border-radius:99px;background:var(--s3);color:var(--ink2);white-space:nowrap}.mt-tag.ifc{background:var(--accent-weak);color:var(--ink)}
.mt-back{display:inline-flex;align-items:center;gap:4px;align-self:flex-start}
.mt-top{display:flex;gap:12px;align-items:flex-start}.mt-top canvas{border-radius:8px;box-shadow:0 0 0 1px rgba(0,0,0,.3),var(--shadow-1)}
.mt-top h3{margin:0 0 4px;font-size:var(--fs-lg);line-height:1.25}
.mt-props{display:grid;grid-template-columns:minmax(0,1.4fr) auto minmax(0,.9fr) auto;gap:3px 8px;font-size:var(--fs-sm);margin:0;align-items:baseline}
.mt-props dt{color:var(--dim)}.mt-props dd{margin:0}.mt-props .n{text-align:right;font-variant-numeric:tabular-nums;font-weight:600}.mt-props .u{color:var(--dim);font-size:var(--fs-xs)}.mt-props .rg{color:var(--dim);font-size:var(--fs-xs);grid-column:2/-1;margin-top:-2px}
.mt-src{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;font-size:9px;font-weight:700;color:var(--accent-ink)}
.mt-src.src-t{background:var(--ok)}.mt-src.src-a{background:var(--warn)}.mt-src.src-i{background:var(--accent)}
.mt-key{display:flex;gap:10px;flex-wrap:wrap;font-size:var(--fs-xs);color:var(--dim)}.mt-key span{display:inline-flex;gap:4px;align-items:center}
.mt-sec{border-top:1px solid var(--line);padding-top:var(--sp-2)}.mt-sec>h4{margin:0 0 6px;font-size:var(--fs-sm);display:flex;align-items:center;gap:6px}
.mt-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:3px;font-size:var(--fs-sm)}
.mt-list li{display:flex;align-items:center;gap:6px;min-width:0}.mt-list li .grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mt-lnk{background:none;border:0;padding:0;color:var(--accent);text-align:left;font:inherit;cursor:pointer}.mt-lnk:hover{text-decoration:underline}
.mt-bar{height:8px;border-radius:4px;background:var(--s3);overflow:hidden;margin:4px 0}.mt-bar i{display:block;height:100%;background:var(--accent)}
.mt-acts{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
.mt-dot{display:inline-block;width:11px;height:11px;border-radius:3px;box-shadow:0 0 0 1px rgba(0,0,0,.3) inset;vertical-align:-1px;flex:none}
/* the sheet */
.mts-bar{display:flex;gap:8px;align-items:center;padding:6px var(--sp-3);border-bottom:1px solid var(--line);flex-wrap:wrap}
.mts-bar .seg{flex:none}.mts-bar .grow{flex:1}
.mts-bar{flex:none}.mts-body{flex:1;min-height:0;overflow:auto;padding:var(--sp-3)}
.mts-body.mta{display:flex;flex-direction:column;overflow:hidden;padding:var(--sp-2) var(--sp-3)}.mts-body.mta #mtaTop{flex:none;max-height:46%;overflow:auto;padding-bottom:2px}.mts-body.mta #mtaTable{flex:1;min-height:120px;overflow:auto}
.mta-bar{border:1px solid var(--line);border-radius:var(--r2);padding:2px 8px;margin-bottom:6px}.mta-bar[open]{padding-bottom:6px}.mta-sum{cursor:pointer;font-size:var(--fs-sm);font-weight:600;padding:3px 0}.mta-bar[open]>.mta-sum{margin-bottom:6px}.mt-ctl.mta-acts{margin:0 0 6px}
.mts-body.mta .mt-chips{flex-wrap:nowrap;overflow-x:auto;max-height:none;padding-bottom:3px}.mts-body.mta .mt-chip{flex:none}
.mt-presets{align-items:center;margin-bottom:6px}.mt-presets .mt-chip{background:var(--s3)}
.mta-rng{display:inline-flex;gap:4px;align-items:center;white-space:nowrap}.mta-rng .inp{width:62px}
.mta-cols{position:relative}.mta-cols summary{list-style:none;cursor:pointer}.mta-colbox{position:absolute;z-index:8;top:110%;left:0;background:var(--s1);border:1px solid var(--line2);border-radius:var(--r2);padding:8px 10px;display:flex;flex-direction:column;gap:4px;box-shadow:var(--shadow-2);min-width:190px}
.mta-cards{padding:2px}.mta-sw canvas{display:block}.mt-tbl tfoot td{position:sticky;bottom:0;background:var(--s1)}
#mtaQuery .mta-qbar{display:flex;gap:8px;align-items:flex-start;justify-content:space-between}#mtaQuery details{flex:1;min-width:0}
#mtaDet summary{cursor:pointer;font-size:var(--fs-sm);color:var(--ink2);margin:4px 0}
.mts-bu{display:grid;grid-template-columns:minmax(200px,260px) minmax(0,1fr);gap:var(--sp-4)}
.mts-bu>*{min-width:0}@media (max-width:760px){.mts-bu{grid-template-columns:minmax(0,1fr)}.mts-bar>.muted{display:none}.mts-bu .lst{flex-direction:row;overflow-x:auto;padding-bottom:4px}.mts-bu .lst button{flex:0 0 200px}}
.mts-bu .lst{display:flex;flex-direction:column;gap:4px}
.mts-bu .lst button{display:flex;flex-direction:column;align-items:flex-start;gap:1px;text-align:left;padding:6px 8px;border:1px solid var(--line);border-radius:var(--r2);background:var(--s2);font-size:var(--fs-sm);color:var(--ink)}
.mts-bu .lst button small{color:var(--dim);font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
.mts-bu .lst button[aria-current=true]{border-color:var(--accent);background:var(--accent-weak)}
.mt-svg{width:100%;height:auto;max-width:760px;display:block;color:var(--ink)}
.mt-svg text{fill:var(--ink2);font:11px var(--font)}.mt-svg .big{font-size:12px;font-weight:600;fill:var(--ink)}
.mt-kpis{display:flex;gap:var(--sp-4);flex-wrap:wrap;margin:6px 0}.mt-kpi{display:flex;flex-direction:column}.mt-kpi b{font-size:var(--fs-xl);font-variant-numeric:tabular-nums}.mt-kpi small{color:var(--dim);font-size:var(--fs-xs)}
.mt-note{font-size:var(--fs-sm);padding:6px 10px;border-left:3px solid var(--warn);background:var(--s2);border-radius:0 var(--r2) var(--r2) 0;margin:6px 0}
.mt-tbl{border-collapse:collapse;width:100%;font-size:var(--fs-sm);font-variant-numeric:tabular-nums}
.mt-tbl th,.mt-tbl td{padding:4px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
.mt-tbl th:first-child,.mt-tbl td:first-child,.mt-tbl .l{text-align:left;white-space:normal}
.mt-tbl th{position:sticky;top:0;background:var(--s1);color:var(--dim);font-weight:600;font-size:var(--fs-xs);cursor:pointer;user-select:none;z-index:1}
.mt-tbl tr.cat td{background:var(--s2);font-weight:600}.mt-tbl tr.tot td{font-weight:700;border-top:2px solid var(--line2)}
.mt-tbl tr.tick td{color:var(--dim);text-decoration:line-through}
.mt-tbl .lbl{display:flex;gap:7px;align-items:center}
.mt-tw{overflow:auto;max-width:100%}
.mt-stack{display:flex;height:22px;border-radius:5px;overflow:hidden;margin:6px 0;box-shadow:0 0 0 1px var(--line) inset}.mt-stack i{display:block;height:100%;min-width:2px}
.mt-leg{display:flex;gap:4px 12px;flex-wrap:wrap;font-size:var(--fs-xs);color:var(--ink2)}.mt-leg span{display:inline-flex;gap:5px;align-items:center}
.mt-ctl{display:flex;gap:10px 14px;flex-wrap:wrap;align-items:center;margin:0 0 8px;font-size:var(--fs-sm)}
.mt-ctl label{display:inline-flex;gap:6px;align-items:center}.mt-ctl .rng{width:120px}
.mt-what{font-size:var(--fs-xs);color:var(--warn);border:1px dashed var(--line2);border-radius:99px;padding:0 8px}
.mt-pack{color:var(--dim);font-size:var(--fs-xs)}
.mt-det td{white-space:normal !important;text-align:left !important;color:var(--ink2);font-size:var(--fs-xs);background:var(--s2)}
@media print{body>*:not(#mtPrint){display:none !important}#mtPrint{display:block !important;color:#000;background:#fff;padding:12mm}#mtPrint table{border-collapse:collapse;width:100%;font:11px sans-serif}#mtPrint th,#mtPrint td{border-bottom:1px solid #999;padding:2px 6px;text-align:left}#mtPrint td.r{text-align:right}}
`;
  document.head.append(s);
}

// ---------------------------------------------------------------- the side panel
function mount() {
  const host = $('mtBody'); if (!host) return false; css();
  if (!init()) { host.innerHTML = `<div class="mt"><p class="note">${esc(t('The materials need the services file of 2026-11-30 or later (it has the materials section).'))}</p></div>`; return false; }
  if (!side) { side = host; side.addEventListener('click', onSideClick); side.addEventListener('input', onSideInput); side.addEventListener('change', onSideInput); }
  return true;
}
const honesty = () => esc(t('Typical textbook values and a designed build-up, quantities computed from the model\'s geometry with stated yields and waste. Not product data and not a quote; no prices.'));
function listEntries() {
  const q = S.q.trim().toLowerCase(); let out = M.catalogue.filter(m => {
    if (S.cat !== 'all' && m.category !== S.cat) return false;
    if (S.ifc && !m.fromIfc) return false;
    if (!q) return true;
    const hay = [m.id, ...Object.values(m.labels || {}), ...(m.ifcNames || []), catName(m.category)].join('\n').toLowerCase();
    return q.split(/\s+/).every(w => hay.includes(w));
  });
  const key = { name: (a, b) => mname(a).localeCompare(mname(b)), mass: (a, b) => (b.totals.massKg || 0) - (a.totals.massKg || 0), lambda: (a, b) => (a.props.lambda ? a.props.lambda.value : 1e9) - (b.props.lambda ? b.props.lambda.value : 1e9), density: (a, b) => (b.props.density ? b.props.density.value : -1) - (a.props.density ? a.props.density.value : -1) }[S.sort];
  return out.sort(key);
}
function cardHtml(m) {
  return `<button type="button" class="mt-card" data-mat="${esc(m.id)}" ${S.sel === m.id ? 'aria-current="true"' : ''}><span class="sw"></span><span class="tx"><span class="nm">${esc(mname(m))}</span><span class="hl">${esc(headline(m)) || '&nbsp;'}</span><span class="tg"><span class="mt-tag">${esc(catName(m.category))}</span><span class="mt-tag ${m.fromIfc ? 'ifc' : ''}">${esc(m.fromIfc ? t('from the IFC') : t('designed'))}</span></span></span></button>`;
}
function drawList() {
  const host = $('mtBody'); if (!host || !M) return;
  const list = listEntries(), byCat = new Map(); for (const m of list) { if (!byCat.has(m.category)) byCat.set(m.category, []); byCat.get(m.category).push(m); }
  const total = M.catalogue.length;
  host.innerHTML = `<div class="mt" data-view="list"><p class="honest">${honesty()}</p>
    <div class="mt-views">${[['all', 'Table of all materials'], ['buildups', 'Build-ups'], ['qty', 'Quantities'], ['buy', 'Purchase list']].map(([v, n]) => `<button class="btn sm" type="button" data-sheet="${v}">${esc(t(n))}</button>`).join('')}</div>
    <div class="mt-tools"><input class="inp" type="search" id="mtQ" value="${esc(S.q)}" placeholder="${esc(t('Search materials'))}" aria-label="${esc(t('Search materials'))}"><select class="sel" id="mtSort" aria-label="${esc(t('Sort by'))}">${[['name', 'Name'], ['mass', 'Mass in the house'], ['lambda', 'Conductivity λ'], ['density', 'Density']].map(([v, n]) => `<option value="${v}" ${S.sort === v ? 'selected' : ''}>${esc(t(n))}</option>`).join('')}</select></div>
    <label class="muted" style="display:flex;gap:6px;align-items:center;font-size:var(--fs-sm)"><input type="checkbox" id="mtIfc" ${S.ifc ? 'checked' : ''}> ${esc(t('Only what the IFC names'))}</label>
    <div class="mt-chips" role="group" aria-label="${esc(t('Categories'))}"><button class="mt-chip" type="button" data-cat="all" aria-pressed="${S.cat === 'all'}">${esc(t('All'))} <b>${total}</b></button>${CATS.filter(c => M.catalogue.some(m => m.category === c.id)).map(c => `<button class="mt-chip" type="button" data-cat="${esc(c.id)}" aria-pressed="${S.cat === c.id}">${esc(L(c.labels))} <b>${M.catalogue.filter(m => m.category === c.id).length}</b></button>`).join('')}</div>
    <div id="mtCount" class="muted" style="font-size:var(--fs-xs)">${esc(t('{n} of {total} materials', { n: list.length, total }))}</div>
    <div id="mtGrid">${list.length ? [...byCat.entries()].sort((a, b) => catOrder(a[0]) - catOrder(b[0])).map(([c, ms]) => `<div class="mt-h" data-catgrp="${esc(c)}">${esc(catName(c))} <span class="badge">${ms.length}</span></div><div class="mt-cards">${ms.map(cardHtml).join('')}</div>`).join('') : `<div class="empty">${esc(t('No material matches.'))}</div>`}</div></div>`;
  host.querySelectorAll('.mt-card').forEach(b => { b.querySelector('.sw').replaceWith(swatchCanvas(mat(b.dataset.mat), 52)); });
}
function drawDetail(id) {
  const host = $('mtBody'), m = mat(id); if (!host || !m) return; S.sel = id;
  const used = [...BU.values()].filter(b => b.layers.some(l => l.material === id)), els = elementsOf(id), tot = m.totals || {}, share = M.totals.massKgTotal ? (tot.massKg || 0) / M.totals.massKgTotal : 0;
  const lines = M.purchase.filter(p => p.material === id), P = propEntries(m);
  const sw = swatchCanvas(m, 112);
  const props = P.map(([k, p]) => { const v = propValueText(p), u = propUnit(k, p); return `<dt>${esc(propLabel(k))}</dt><dd class="n" data-prop="${esc(k)}" data-value="${esc(typeof p.value === 'object' ? JSON.stringify(p.value) : p.value)}" data-unit="${esc(p.unitLabel || '')}" data-source="${esc(p.source)}">${esc(v)}</dd><dd class="u">${esc(u)}</dd><dd>${srcChip(p.source)}</dd>${p.range ? `<dd class="rg">${esc(t('range'))} ${esc(N(p.range[0], 4))} – ${esc(N(p.range[1], 4))} ${esc(unitText(p.unitLabel && p.unitLabel !== '1' ? p.unitLabel : ''))}</dd>` : ''}${p.note ? `<dd class="rg">${esc(p.note)}</dd>` : ''}`; }).join('');
  const sparql = `SELECT ?property ?value ?unit ?source WHERE {\n  s:${id} sys:hasProperty ?p .\n  ?p sys:propertyName ?property ; qudt:value ?value ; qudt:unit ?unit ; sys:valueSource ?source .\n} ORDER BY ?property`;
  const sparql2 = `SELECT ?element ?label ?volume ?area ?mass WHERE {\n  ?q sys:ofMaterial s:${id} ; sys:quantityOf ?element .\n  OPTIONAL { ?q sys:netVolumeM3 ?volume } OPTIONAL { ?q sys:areaM2 ?area } OPTIONAL { ?q sys:massKg ?mass }\n  OPTIONAL { ?element rdfs:label ?label . FILTER(LANG(?label) = "${lang}") }\n} ORDER BY DESC(?mass) LIMIT 50`;
  host.innerHTML = `<div class="mt" data-view="detail" data-mat="${esc(id)}">
    <button class="btn sm ghost mt-back" type="button" data-back>${icon('chevronLeft')}${esc(t('All materials'))}</button>
    <div class="mt-top"><span id="mtBig"></span><div style="min-width:0"><h3>${esc(mname(m))}</h3><div class="mt-card tg" style="border:0;background:none;padding:0;flex-wrap:wrap;display:flex;gap:4px"><span class="mt-tag">${esc(catName(m.category))}</span><span class="mt-tag ${m.fromIfc ? 'ifc' : ''}">${esc(m.fromIfc ? t('from the IFC') : t('designed'))}</span></div>
      <p class="note" style="margin:6px 0 0">${m.fromIfc ? esc(t('The IFC names it:')) + ' <span data-model-name>' + esc((m.ifcNames || []).join(', ')) + '</span>' + (m.ifcNote && lang === 'en' ? '<span data-model-name>' + esc(' — ' + m.ifcNote) + '</span>' : '') : esc(t('Not in the IFC: part of the designed build-up.') + (m.ifcNote && lang === 'en' ? ' ' + m.ifcNote : ''))}</p></div></div>
    <div class="mt-sec"><h4>${esc(t('Properties'))}</h4><dl class="mt-props">${props}</dl><div class="mt-key">${['standardTypical', 'assumption', 'fromIfc'].map(k => `<span>${srcChip(k)} ${esc(t(SRC[k][1]))}</span>`).join('')}</div></div>
    <div class="mt-sec" data-fea-slot hidden></div>
    <div class="mt-sec"><h4>${esc(t('Used in build-ups'))} <span class="badge">${used.length}</span></h4>${used.length ? `<ul class="mt-list">${used.map(b => { const ls = b.layers.filter(l => l.material === id); return `<li><button class="mt-lnk grow" type="button" data-bu="${esc(b.id)}">${esc(buName(b.id))}</button><span class="muted">${ls.map(l => t('layer {n}', { n: l.order }) + ', ' + N(l.thicknessM * 1000, 1) + ' mm').join(' · ')}</span></li>`; }).join('')}</ul>` : `<p class="note">${esc(t('Not in a build-up: it is used as a whole element.'))}</p>`}</div>
    <div class="mt-sec"><h4>${esc(t('Elements made of it'))} <span class="badge">${els.length}</span></h4>
      <div class="mt-acts"><button class="btn sm" type="button" data-show3d ${els.length ? '' : 'disabled'}>${icon('eye')}${esc(t('Show in 3D'))}</button></div>
      <ul class="mt-list" id="mtEls">${els.slice(0, 8).map(e => `<li><button class="mt-lnk grow" type="button" data-el="${esc(e)}">${esc(labelOfElement(e))}</button><button class="ibtn" type="button" data-goto="${esc(e)}" title="${esc(t('Go to it'))}" aria-label="${esc(t('Go to it'))}">${icon('eye')}</button></li>`).join('')}</ul>${els.length > 8 ? `<p class="note">${esc(t('and {n} more: Show in 3D lists them all in Results.', { n: els.length - 8 }))}</p>` : ''}</div>
    <div class="mt-sec"><h4>${esc(t('Quantities in the house'))}</h4>
      <div class="mt-kpis">${[['volumeM3', 'm³', 'Volume', 3], ['areaM2', 'm²', 'Area', 1], ['lengthM', 'm', 'Length', 1]].filter(([k]) => tot[k]).map(([k, u, n, d]) => `<div class="mt-kpi"><b data-q="${k}">${esc(N(tot[k], d))}</b><small>${esc(t(n))} (${u})</small></div>`).join('')}<div class="mt-kpi"><b data-q="massKg">${esc(kgText(tot.massKg))}</b><small>${esc(t('Mass'))}</small></div></div>
      <div class="mt-bar" role="img" aria-label="${esc(t('{p} of the house mass', { p: pct(share, 1) }))}"><i style="width:${Math.max(0.5, share * 100)}%"></i></div><div class="muted" style="font-size:var(--fs-xs)">${esc(t('{p} of the house mass ({total})', { p: pct(share, 1), total: kgText(M.totals.massKgTotal) }))}</div></div>
    <div class="mt-sec"><h4>${esc(t('Purchase lines'))} <span class="badge">${lines.length}</span></h4>${lines.length ? `<ul class="mt-list">${lines.map(p => `<li><span class="grow">${esc(L(p.labels, p.id))}</span><span class="muted">${esc(NG(p.order, p.order < 10 ? 1 : 0))} ${esc(unitText(p.unit))}</span></li>`).join('')}</ul><div class="mt-acts"><button class="btn sm" type="button" data-sheet="buy">${esc(t('Open the purchase list'))}</button></div>` : `<p class="note">${esc(t('Nothing is bought for it on its own: it is part of a delivered element or of the structure.'))}</p>`}</div>
    <div class="mt-sec"><h4>${esc(t('SPARQL for this'))}</h4>${codeBlock(sparql, { label: t('SPARQL for this') })}<div class="mt-acts"><button class="btn sm" type="button" data-sparql="1">${icon('query')}${esc(t('Open in SPARQL'))}</button></div>
      <details><summary class="muted">${esc(t('and the elements and quantities'))}</summary>${codeBlock(sparql2)}<div class="mt-acts"><button class="btn sm" type="button" data-sparql="2">${icon('query')}${esc(t('Open in SPARQL'))}</button></div></details></div></div>`;
  $('mtBig').replaceWith(sw); sw.id = 'mtBig'; sw.dataset.big = '1';
  host._sparql = { 1: sparql, 2: sparql2 };
  import('./fea-materials-ui.js').then(m => m.fillMaterialSlot(host.querySelector('[data-fea-slot]'), id)).catch(e => { const s = host.querySelector('[data-fea-slot]'); if (s) s.remove(); console.warn('[building] analysis properties', e && e.message); });   // the analysis properties of the material (fea-materials-ui.js), when it has an analysis class
}
// where the catalogue was when a material was opened, so Back puts it there and focus on that card
const paneScroller = () => { const h = $('mtBody'); return h && (h.closest('.pane-body') || h.parentElement); };
let listMemo = { top: 0, id: null };
function showDetail(id) {
  const sc = paneScroller(), fromList = !!(document.querySelector('#mtBody [data-view="list"]'));
  if (fromList && sc) listMemo = { top: sc.scrollTop, id };
  drawDetail(id);
  const h = document.querySelector('#mtBody [data-view="detail"] h3'); if (sc) sc.scrollTop = 0;
  if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
  if (sc) sc.scrollTop = 0;   // the focus must not move it
}
function showList() {
  S.sel = null; drawList(); const sc = paneScroller(); if (sc) sc.scrollTop = listMemo.top;
  const c = listMemo.id && document.querySelector('#mtBody .mt-card[data-mat="' + listMemo.id + '"]'); if (c) c.focus({ preventScroll: true });
}
const drawSide = () => { if (!mount()) return; if (S.sel && mat(S.sel)) showDetail(S.sel); else { S.sel = null; drawList(); } };
function onSideInput(e) {
  const x = e.target;
  if (x.id === 'mtQ') { S.q = x.value; drawGridOnly(); } else if (x.id === 'mtSort') { S.sort = x.value; drawGridOnly(); } else if (x.id === 'mtIfc') { S.ifc = x.checked; drawGridOnly(); }
}
function drawGridOnly() {   // keep the search box focused while typing: only the grid and the count are redrawn
  const g = $('mtGrid'), c = $('mtCount'); if (!g) return; const list = listEntries(), byCat = new Map(); for (const m of list) { if (!byCat.has(m.category)) byCat.set(m.category, []); byCat.get(m.category).push(m); }
  g.innerHTML = list.length ? [...byCat.entries()].sort((a, b) => catOrder(a[0]) - catOrder(b[0])).map(([cc, ms]) => `<div class="mt-h" data-catgrp="${esc(cc)}">${esc(catName(cc))} <span class="badge">${ms.length}</span></div><div class="mt-cards">${ms.map(cardHtml).join('')}</div>`).join('') : `<div class="empty">${esc(t('No material matches.'))}</div>`;
  g.querySelectorAll('.mt-card').forEach(b => { b.querySelector('.sw').replaceWith(swatchCanvas(mat(b.dataset.mat), 52)); });
  c.textContent = t('{n} of {total} materials', { n: list.length, total: M.catalogue.length });
  side.querySelectorAll('.mt-chip').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.cat === S.cat)));
}
function onSideClick(e) {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.cat) { S.cat = b.dataset.cat; drawGridOnly(); }
  else if (b.dataset.mat) openMaterial(b.dataset.mat);
  else if ('back' in b.dataset) { showList(); app.emit('materials', { open: null }); }
  else if (b.dataset.sheet) openSheet(b.dataset.sheet);
  else if (b.dataset.bu) openSheet('buildups', b.dataset.bu);
  else if ('show3d' in b.dataset) { const id = S.sel; showElements(elementsOf(id), t('Made of {name}', { name: mname(mat(id)) }), id); }
  else if (b.dataset.el) { try { app.select(b.dataset.el); } catch { /* not in 3D */ } }
  else if (b.dataset.goto) import('./inspector.js').then(m => m.viewIt(b.dataset.goto));
  else if (b.dataset.sparql) { const q = $('mtBody')._sparql[b.dataset.sparql]; openSparql(q); }
}
async function openSparql(q) {
  const { withPrefixes } = await import('./examples.js'); const text = withPrefixes(q);
  try { app.shell.openTab('console'); } catch { /* no tab */ }
  if (app.console && app.console.setText) app.console.setText(text);
}
export function openMaterial(id) {
  if (!init()) return false; const m = mat(id) || [...MAT.values()].find(x => mname(x).toLowerCase() === String(id).toLowerCase() || x.id.endsWith(String(id))); if (!m) return false;
  S.sel = m.id; app.shell.openSide('materials'); drawSide(); app.emit('materials', { open: m.id }); return m.id;
}

// ---------------------------------------------------------------- the tab: all materials, build-ups, quantities, purchase list
// The bottom-panel tab "Materials" (after Scenarios) holds four sub-views in one body: All materials (a sortable, filterable table or cards, with the SPARQL of the
// current filters), Build-ups, Quantities, Purchase list. openSheet(view, id) opens the tab at a sub-view (the side panel's buttons and the inspector use it).
let tabWired = false;
function ensureSheet() {
  sheet = $('tp-materials'); if (!sheet) return null; css();
  if (!tabWired) {
    tabWired = true; sheet.addEventListener('click', onSheetClick); sheet.addEventListener('input', onSheetInput); sheet.addEventListener('change', onSheetInput);
    sheet.addEventListener('toggle', e => { if (e.target.id === 'mtaDet') T2.sparqlOpen = e.target.open; }, true);
  }
  return sheet;
}
const TAB_LABELS = { all: 'All materials', buildups: 'Build-ups', qty: 'Quantities', buy: 'Purchase list' };
export function drawTab() {
  if (!init()) return false; if (!ensureSheet()) return false;
  if (!view) view = 'all'; if (view === 'buildups' && !buSel) buSel = M.buildUps[0].id;
  if (ui.botH < 400 && !ui.botMax) { ui.botH = 440; app.shell.maximiseBottom(false); }   // a table needs room
  sheetTop = true; drawSheet(); return true;
}
export function openSheet(v, id) {
  if (!init()) return false; if (!ensureSheet()) return false; view = v in TAB_LABELS ? v : 'all';
  if (view === 'buildups' && id && BU.has(id)) buSel = id; if (view === 'buildups' && !buSel) buSel = M.buildUps[0].id;
  if (ui.botH < 380) ui.botH = 420;
  sheetTop = true;
  if (ui.botOpen && ui.botTab === 'materials') { app.shell.maximiseBottom(false); drawSheet(); } else app.shell.openTab('materials');   // the tab's hook draws it
  app.emit('materials', { sheet: view }); return true;
}
export function closeSheet() { if (ui.botOpen && ui.botTab === 'materials') app.shell.closeBottom(); app.emit('materials', { sheet: null }); }
export const sheetView = () => (ui.botOpen && ui.botTab === 'materials' ? view : null);
function drawSheet() {
  if (!sheet || !view) return;
  sheet.innerHTML = `<div class="mts-bar"><span class="seg" role="tablist" aria-label="${esc(t('Materials'))}">${Object.entries(TAB_LABELS).map(([k, n]) => `<button class="segb" type="button" role="tab" data-v="${k}" aria-selected="${k === view}" aria-pressed="${k === view}">${esc(t(n))}</button>`).join('')}</span><span class="grow"></span><span class="muted" style="font-size:var(--fs-xs)">${esc(t('Typical values and a designed build-up: not product data, not a quote.'))}</span></div><div class="mts-body" id="mtsBody"></div>`;
  const body = sheet.querySelector('#mtsBody'); body.classList.toggle('mta', view === 'all');
  if (view === 'all') drawAll(body); else if (view === 'buildups') drawBuildups(body); else if (view === 'qty') drawQuantities(body); else drawPurchase(body);
  if (sheetTop) {   // a build-up or a view was opened: its top, its heading focused (on a phone the heading is below the list: bring it up)
    sheetTop = false; body.scrollTop = 0;
    const h = body.querySelector('[data-bu-detail] h3') || body.querySelector('h3'); if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); if (h.getBoundingClientRect().top - body.getBoundingClientRect().top > 80) h.scrollIntoView({ block: 'start' }); }
  }
}
function onSheetClick(e) {
  const b = e.target.closest('button, th, a'); if (!b) return;
  if ('x' in b.dataset) closeSheet();
  else if (b.dataset.v) { view = b.dataset.v; sheetTop = true; if (view === 'buildups' && !buSel) buSel = M.buildUps[0].id; drawSheet(); app.emit('materials', { sheet: view }); }
  else if (b.dataset.bu) { buSel = b.dataset.bu; sheetTop = true; drawSheet(); }
  else if ('showbu' in b.dataset) showElements(elementsOfBuildUp(buSel), t('Built with {name}', { name: buName(buSel) }));
  else if (b.dataset.mat) openMaterial(b.dataset.mat);
  else if (b.dataset.sort) { qSort = [b.dataset.sort, qSort[0] === b.dataset.sort ? -qSort[1] : (b.dataset.sort === 'name' ? 1 : -1)]; drawSheet(); }
  else if (b.dataset.by) { qBy = b.dataset.by; drawSheet(); }
  else if ('csvq' in b.dataset) exportQuantitiesCsv();
  else if ('csvp' in b.dataset) exportPurchaseCsv();
  else if ('print' in b.dataset) printPurchase();
  else if ('resetw' in b.dataset) { what.waste = 1; what.round = true; drawSheet(); }
  else if ('showline' in b.dataset) { const p = M.purchase.find(x => x.id === b.dataset.showline); if (p && p.material) showElements(elementsOf(p.material), L(p.labels, p.id), p.material); }
  else if (b.dataset.det) { const r = sheet.querySelector(`[data-detrow="${CSS.escape(b.dataset.det)}"]`); if (r) r.hidden = !r.hidden; }
  else if ('reset-temps' in b.dataset) { tempIn = tempOut = null; drawSheet(); }
  // the All materials view
  else if (b.dataset.cat2) { T2.cat = b.dataset.cat2; T2.preset = null; drawAll(sheet.querySelector('#mtsBody'), true); }
  else if (b.dataset.preset) applyPreset(b.dataset.preset);
  else if (b.dataset.sort2) { const k = b.dataset.sort2; T2.sort = [k, T2.sort[0] === k ? -T2.sort[1] : (k === 'name' || k === 'category' || k === 'fire' || k === 'lambda' ? 1 : -1)]; T2.preset = null; drawAll(sheet.querySelector('#mtsBody'), true); }
  else if (b.dataset.mode) { T2.mode = b.dataset.mode; drawAll(sheet.querySelector('#mtsBody'), true); }
  else if ('clear2' in b.dataset) { resetTable(); drawAll(sheet.querySelector('#mtsBody')); }
  else if ('csvm' in b.dataset) exportMaterialsCsv();
  else if ('sparqlopen' in b.dataset) openSparql(sparqlFor(T2));
  else if ('show3dset' in b.dataset) { const rows = tableRows(), ids = [...new Set(rows.flatMap(r => elementsOf(r.id)))]; showElements(ids, t('Made of the {n} materials listed', { n: rows.length })); }
  else if (b.dataset.show3drow) { const id = b.dataset.show3drow; showElements(elementsOf(id), t('Made of {name}', { name: mname(mat(id)) }), id); }
}
function onSheetInput(e) {
  const x = e.target;
  if (x.id === 'mtWaste') { what.waste = +x.value; drawPurchase(sheet.querySelector('#mtsBody'), true); }
  else if (x.id === 'mtRound') { what.round = x.checked; drawPurchase(sheet.querySelector('#mtsBody'), true); }
  else if (x.id === 'mtBuyQ') { buyQ = x.value; drawPurchase(sheet.querySelector('#mtsBody'), true); }
  else if (x.dataset && x.dataset.tick) { if (x.checked) ticks.add(x.dataset.tick); else ticks.delete(x.dataset.tick); saveTicks(); const tr = x.closest('tr'); if (tr) tr.classList.toggle('tick', x.checked); const c = sheet.querySelector('#mtTicked'); if (c) c.textContent = t('{n} of {total} ticked', { n: ticks.size, total: M.purchase.length }); }
  else if (x.id === 'mtTin' || x.id === 'mtTout') { const v = parseFloat(String(x.value).replace(',', '.')); if (isFinite(v)) { if (x.id === 'mtTin') tempIn = v; else tempOut = v; refreshGradient(sheet.querySelector('#mtsBody')); } }
  else if (x.dataset && x.dataset.qf) { qf[x.dataset.qf] = x.value; drawSheet(); }
  else if (x.id === 'mtaQ') { T2.q = x.value; T2.preset = null; drawAll(sheet.querySelector('#mtsBody'), true); }
  else if (x.id === 'mtaIfc') { T2.ifc = x.checked; T2.preset = null; drawAll(sheet.querySelector('#mtsBody'), true); }
  else if (x.dataset && x.dataset.rng) { const [k, w] = x.dataset.rng.split(':'), v = x.value.trim() === '' ? null : parseFloat(x.value.replace(',', '.')); setRange(k, w, isFinite(v) ? v : null); T2.preset = null; drawAll(sheet.querySelector('#mtsBody'), true); }
  else if (x.dataset && x.dataset.col) { if (x.checked) T2.cols.add(x.dataset.col); else T2.cols.delete(x.dataset.col); saveCols(); drawAll(sheet.querySelector('#mtsBody'), true); }
}

// ---- All materials: the table, the filters, the SPARQL of the filters
const COLKEY = 'reteBuilding.materials.cols.v1';
const COLS = [['category', 'Category'], ['used', 'Used in'], ['density', 'Density (kg/m³)'], ['lambda', 'λ (W/m K)'], ['cp', 'cp (J/kg K)'], ['mu', 'μ'], ['fire', 'Fire class'], ['qty', 'Net quantity'], ['mass', 'Mass (kg)'], ['lines', 'Purchase lines']];
const COLS_DEFAULT = ['category', 'used', 'density', 'lambda', 'fire', 'qty', 'mass', 'lines'];
const loadCols = () => { try { const a = JSON.parse(localStorage.getItem(COLKEY) || 'null'); if (Array.isArray(a)) return new Set(a.filter(k => COLS.some(c => c[0] === k))); } catch { /* none */ } return new Set(COLS_DEFAULT); };
const saveCols = () => { try { localStorage.setItem(COLKEY, JSON.stringify([...T2.cols])); } catch { /* private window */ } };
// ranges: key -> [predicate in the graph, SPARQL variable, label]
const RNG = { density: ['sys:densityKgM3', 'density', 'ρ kg/m³'], lambda: ['sys:thermalConductivityWmK', 'lambda', 'λ'], cp: ['sys:specificHeatJkgK', 'cp', 'cp'], mu: ['sys:vapourResistanceFactor', 'mu', 'μ'], mass: ['sys:totalMassKg', 'mass', 'kg'], volume: ['sys:totalVolumeM3', 'volume', 'm³'] };
const T2DEF = () => ({ q: '', cat: 'all', ifc: false, ranges: {}, buildUp: null, noFire: false, multi: false, limit: null, sort: ['name', 1], preset: null });
const T2 = Object.assign(T2DEF(), { cols: loadCols(), mode: 'table', sparqlOpen: false });
function resetTable() { Object.assign(T2, T2DEF()); }
function setRange(k, which, v) {
  const r = T2.ranges[k] || (T2.ranges[k] = {}); r[which] = v; if (r.min == null && r.max == null) delete T2.ranges[k];
}
const PRESETS = [
  ['insulation', 'Insulation by conductivity', () => ({ cat: 'insulation', ranges: { lambda: {} }, sort: ['lambda', 1] })],
  ['heaviest', 'The ten heaviest materials', () => ({ ranges: { mass: {} }, sort: ['mass', -1], limit: 10 })],
  ['wall', 'The exterior wall, layer by layer', () => (BU.has('bu-wall-ext') ? { buildUp: 'bu-wall-ext', sort: ['order', 1] } : null)],
  ['roof', 'What the roof is made of', () => (BU.has('bu-roof') ? { buildUp: 'bu-roof', sort: ['order', 1] } : null)],
  ['timber', 'Timber with its volume', () => ({ cat: 'timber', ranges: { volume: { min: 0.0001 } }, sort: ['volume', -1] })],
  ['nofire', 'No declared fire class', () => ({ noFire: true })],
  ['multi', 'Used by more than one build-up', () => ({ multi: true })],
  ['lowlambda', 'Conductivity up to 0.05', () => ({ ranges: { lambda: { max: 0.05 } }, sort: ['lambda', 1] })],
];
const presetList = () => PRESETS.filter(p => p[2]());
export function applyPreset(id) {
  const p = PRESETS.find(x => x[0] === id), patch = p && p[2](); if (!patch) return false;
  resetTable(); Object.assign(T2, patch, { preset: id }); if (view === 'all' && sheet) drawAll(sheet.querySelector('#mtsBody')); return true;
}
// one row per material: what the table shows and filters on
let ROWS = null, ROWS_FOR = null;
function rowsOf() {
  if (ROWS && ROWS_FOR === M) return ROWS; ROWS_FOR = M;
  const bus = new Map(); for (const b of M.buildUps) for (const l of b.layers) { if (!bus.has(l.material)) bus.set(l.material, new Set()); bus.get(l.material).add(b.id); }
  const lines = new Map(); for (const p of M.purchase) if (p.material) lines.set(p.material, (lines.get(p.material) || 0) + 1);
  ROWS = M.catalogue.map(m => { const p = m.props || {}, tt = m.totals || {}; return { id: m.id, m, name: mname(m), v: { density: p.density ? p.density.value : null, lambda: p.lambda ? p.lambda.value : null, cp: p.cp ? p.cp.value : null, mu: p.mu ? p.mu.value : null, fire: p.fire ? String(p.fire.value) : null, mass: tt.massKg == null ? null : tt.massKg, volume: tt.volumeM3 == null ? null : tt.volumeM3, area: tt.areaM2 || 0, length: tt.lengthM || 0, elements: m.usedBy ? m.usedBy.elements : 0, bus: (bus.get(m.id) || new Set()).size, lines: lines.get(m.id) || 0 }, bu: bus.get(m.id) || new Set() }; });
  return ROWS;
}
const qtyOf = r => (r.v.volume > 0 ? [r.v.volume, 'm³', 3] : r.v.area > 0 ? [r.v.area, 'm²', 1] : r.v.length > 0 ? [r.v.length, 'm', 1] : null);
export function tableRows(S2 = T2) {
  init(); const q = S2.q.trim().toLowerCase(), lay = S2.buildUp && BU.get(S2.buildUp);
  const order = new Map(); if (lay) for (const l of lay.layers) if (!order.has(l.material)) order.set(l.material, l.order);
  let out = rowsOf().filter(r => {
    if (S2.cat !== 'all' && r.m.category !== S2.cat) return false;
    if (S2.ifc && !r.m.fromIfc) return false;
    if (q && !r.name.toLowerCase().includes(q)) return false;
    for (const [k, rg] of Object.entries(S2.ranges)) { const v = r.v[k]; if (v == null) return false; if (rg.min != null && v < rg.min) return false; if (rg.max != null && v > rg.max) return false; }
    if (S2.noFire && r.v.fire != null) return false;
    if (S2.multi && r.v.bus < 2) return false;
    if (lay && !order.has(r.id)) return false;
    return true;
  }).map(r => (lay ? { ...r, order: order.get(r.id) } : r));
  const [k, d] = S2.sort, key = x => (k === 'name' ? x.name : k === 'category' ? catName(x.m.category) : k === 'used' ? x.v.elements : k === 'qty' ? x.v.volume : k === 'order' ? x.order : k === 'fire' ? x.v.fire : x.v[k]);
  out.sort((a, b) => { const x = key(a), y = key(b); if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1; return (typeof x === 'string' ? x.localeCompare(y) : x - y) * d; });
  return S2.limit ? out.slice(0, S2.limit) : out;
}
// the SPARQL that lists the same materials as the table (the first column ?m is the material)
export function sparqlFor(S2 = T2) {
  const L2 = [], vars = ['?m', '?label'], shown = ['density', 'lambda', 'mass'];
  L2.push('  ?m a sys:Material ; rdfs:label ?label . FILTER(LANG(?label) = "' + lang + '")');
  if (S2.cat !== 'all') L2.push('  ?m sys:category s:matcat-' + S2.cat + ' .');
  if (S2.ifc) L2.push('  ?m sys:fromIfc true .');
  const req = new Set(Object.keys(S2.ranges));
  for (const k of Object.keys(RNG)) {
    const [pred, v] = RNG[k], on = req.has(k), disp = shown.includes(k); if (!on && !disp) continue; if (disp) vars.push('?' + v);
    if (on) { L2.push('  ?m ' + pred + ' ?' + v + ' .'); const r = S2.ranges[k]; if (r.min != null) L2.push('  FILTER(?' + v + ' >= ' + r.min + ')'); if (r.max != null) L2.push('  FILTER(?' + v + ' <= ' + r.max + ')'); } else L2.push('  OPTIONAL { ?m ' + pred + ' ?' + v + ' }');
  }
  if (S2.noFire) L2.push('  FILTER NOT EXISTS { ?m sys:fireClass ?fire }');
  if (S2.multi) L2.push('  { SELECT ?m WHERE { ?bu sys:hasLayer ?l . ?l sys:layerMaterial ?m } GROUP BY ?m HAVING (COUNT(DISTINCT ?bu) > 1) }');
  if (S2.buildUp) { vars.push('?order'); L2.push('  s:' + S2.buildUp + ' sys:hasLayer ?l . ?l sys:layerMaterial ?m ; sys:layerOrder ?order .'); }
  if (S2.q.trim()) L2.push('  FILTER(CONTAINS(LCASE(STR(?label)), "' + S2.q.trim().toLowerCase().replace(/["\\]/g, '') + '"))');
  const [k, d] = S2.sort, ov = k === 'order' && S2.buildUp ? '?order' : k === 'name' ? '?label' : shown.includes(k) || req.has(k) ? '?' + (RNG[k] ? RNG[k][1] : k) : '?label';
  return 'SELECT ' + [...new Set(vars)].join(' ') + ' WHERE {\n' + L2.join('\n') + '\n} ORDER BY ' + (d < 0 ? 'DESC(' + ov + ')' : ov) + (S2.limit ? ' LIMIT ' + S2.limit : '');
}
const cellVal = (r, k) => {
  const v = r.v;
  switch (k) {
    case 'category': return esc(catName(r.m.category));
    case 'used': return `${v.elements} ${esc(v.elements === 1 ? t('element') : t('elements'))} · ${v.bus} ${esc(v.bus === 1 ? t('build-up') : t('build-ups'))}`;
    case 'density': return v.density == null ? '' : esc(N(v.density, 0));
    case 'lambda': return v.lambda == null ? '' : esc(N(v.lambda, 3));
    case 'cp': return v.cp == null ? '' : esc(N(v.cp, 0));
    case 'mu': return v.mu == null ? '' : esc(N(v.mu, 0));
    case 'fire': return esc(v.fire || '');
    case 'qty': { const q = qtyOf(r); return q ? esc(N(q[0], q[2]) + ' ' + q[1]) : ''; }
    case 'mass': return v.mass == null ? '' : esc(NG(v.mass, v.mass < 100 ? 1 : 0));
    case 'lines': return v.lines ? String(v.lines) : '';
  }
  return '';
};
const SORTK = { category: 'category', used: 'used', density: 'density', lambda: 'lambda', cp: 'cp', mu: 'mu', fire: 'fire', qty: 'qty', mass: 'mass', lines: 'lines' };
function tableHtml(rows) {
  const cols = COLS.filter(c => T2.cols.has(c[0])), th = (k, n, cls = '') => `<th class="${cls}" data-sort2="${k}" title="${esc(t('Sort'))}">${esc(n)}${T2.sort[0] === k ? (T2.sort[1] < 0 ? ' ↓' : ' ↑') : ''}</th>`;
  const mass = rows.reduce((a, r) => a + (r.v.mass || 0), 0);
  if (T2.mode === 'cards') return `<div class="mt-cards mta-cards">${rows.map(r => cardHtml(r.m)).join('') || `<div class="empty">${esc(t('No material matches.'))}</div>`}</div>`;
  return `<table class="mt-tbl" id="mtaTbl"><thead><tr><th></th>${th('name', t('Material'), 'l')}${T2.buildUp ? th('order', t('Layer')) : ''}${cols.map(c => th(SORTK[c[0]], t(c[1]), c[0] === 'category' || c[0] === 'used' ? 'l' : '')).join('')}<th></th></tr></thead>
    <tbody>${rows.map(r => `<tr data-mat-row="${esc(r.id)}"><td><span class="mta-sw" data-sw="${esc(r.id)}"></span></td><td class="l"><button class="mt-lnk" type="button" data-mat="${esc(r.id)}">${esc(r.name)}</button></td>${T2.buildUp ? `<td>${r.order}</td>` : ''}${cols.map(c => `<td class="${c[0] === 'category' || c[0] === 'used' ? 'l' : ''}" data-k="${c[0]}">${cellVal(r, c[0])}</td>`).join('')}<td><button class="ibtn" type="button" data-show3drow="${esc(r.id)}" title="${esc(t('Show in 3D'))}" aria-label="${esc(t('Show in 3D'))}">${icon('eye')}</button></td></tr>`).join('') || `<tr><td colspan="${cols.length + 3}" class="l">${esc(t('No material matches.'))}</td></tr>`}</tbody>
    <tfoot><tr class="tot"><td></td><td class="l">${esc(t('Total'))} · ${esc(rows.length === 1 ? t('1 material') : t('{n} materials', { n: rows.length }))}</td>${T2.buildUp ? '<td></td>' : ''}${cols.map(c => `<td data-k="${c[0]}" ${c[0] === 'mass' ? 'data-total-mass' : ''}>${c[0] === 'mass' ? esc(NG(mass, 0)) : ''}</td>`).join('')}<td></td></tr></tfoot></table>`;
}
function drawAll(body, partial) {
  const rows = tableRows(), sp = sparqlFor(T2), total = M.catalogue.length;
  const countTxt = t('{n} of {total} materials', { n: rows.length, total });
  const queryHtml = `<div id="mtaQuery"><div class="mta-qbar"><details id="mtaDet" ${T2.sparqlOpen ? 'open' : ''}><summary>${esc(t('SPARQL of this view'))}</summary><div id="mtaSparql" data-q="${esc(sp)}">${codeBlock(sp, { label: t('SPARQL of this view') })}</div></details><button class="btn sm" type="button" data-sparqlopen>${icon('query')}${esc(t('Open in SPARQL'))}</button></div></div>`;
  const chipsHtml = `<div class="mt-chips" id="mtaChips" role="group" aria-label="${esc(t('Categories'))}"><button class="mt-chip" type="button" data-cat2="all" aria-pressed="${T2.cat === 'all'}">${esc(t('All'))} <b>${total}</b></button>${CATS.filter(c => M.catalogue.some(m => m.category === c.id)).map(c => `<button class="mt-chip" type="button" data-cat2="${esc(c.id)}" aria-pressed="${T2.cat === c.id}">${esc(L(c.labels))} <b>${M.catalogue.filter(m => m.category === c.id).length}</b></button>`).join('')}</div>`;
  const tableRegion = `<div id="mtaTable" class="mt-tw">${tableHtml(rows)}</div>`;
  if (partial && body.querySelector('#mtaTable')) {
    const tmp = document.createElement('div'); tmp.innerHTML = queryHtml + chipsHtml + tableRegion + `<span id="mtaCount">${esc(countTxt)}</span>`;
    for (const id of ['mtaQuery', 'mtaChips', 'mtaTable', 'mtaCount']) { const a = body.querySelector('#' + id), b = tmp.querySelector('#' + id); if (a && b) a.replaceWith(b); }
    body.querySelectorAll('.mt-presets .mt-chip').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.preset === T2.preset)));
  } else {
    const rg = (k, lab) => { const r = T2.ranges[k] || {}; return `<span class="mta-rng">${esc(lab)} <input class="inp" type="text" inputmode="decimal" data-rng="${k}:min" placeholder="${esc(t('min'))}" value="${r.min == null ? '' : r.min}"> – <input class="inp" type="text" inputmode="decimal" data-rng="${k}:max" placeholder="${esc(t('max'))}" value="${r.max == null ? '' : r.max}"></span>`; };
    // ONE collapsible bar holds the questions, the filters, the categories and the SPARQL; the line under it (count, Show in 3D, CSV, the view) stays, and the table takes the rest.
    // Open by default only when the tab is tall enough for both (a remembered choice wins)
    const barOpen = T2.barOpen != null ? T2.barOpen : (body.clientHeight || 0) >= 430;
    body.innerHTML = `<div id="mtaTop"><details id="mtaBar" class="mta-bar" ${barOpen ? 'open' : ''}><summary class="mta-sum">${esc(t('Questions and filters'))}</summary>
      <div class="mt-presets mt-chips" role="group" aria-label="${esc(t('Questions'))}"><span class="muted" style="font-size:var(--fs-xs)">${esc(t('Questions'))}:</span>${presetList().map(p => `<button class="mt-chip" type="button" data-preset="${p[0]}" aria-pressed="${T2.preset === p[0]}">${esc(t(p[1]))}</button>`).join('')}</div>
      <div class="mt-ctl"><input class="inp" id="mtaQ" type="search" value="${esc(T2.q)}" placeholder="${esc(t('Filter the list'))}" aria-label="${esc(t('Filter the list'))}" style="min-width:150px">
        <label><input type="checkbox" id="mtaIfc" ${T2.ifc ? 'checked' : ''}> ${esc(t('Only what the IFC names'))}</label>${rg('lambda', 'λ')}${rg('density', 'ρ')}${rg('mass', 'kg')}
        <details class="mta-cols"><summary class="btn sm">${esc(t('Columns'))}</summary><div class="mta-colbox">${COLS.map(c => `<label><input type="checkbox" data-col="${c[0]}" ${T2.cols.has(c[0]) ? 'checked' : ''}> ${esc(t(c[1]))}</label>`).join('')}<p class="note">${esc(t('Embodied values: the data has none.'))}</p></div></details>
        <button class="btn sm" type="button" data-clear2>${esc(t('Clear'))}</button></div>
      ${chipsHtml}${queryHtml}</details>
      <div class="mt-ctl mta-acts"><span class="seg" role="group" aria-label="${esc(t('View'))}">${[['table', 'Table'], ['cards', 'Cards']].map(([v, n]) => `<button class="segb" type="button" data-mode="${v}" aria-pressed="${T2.mode === v}">${esc(t(n))}</button>`).join('')}</span>
        <span class="grow"></span><span class="muted" id="mtaCount" style="font-size:var(--fs-xs)">${esc(countTxt)}</span>
        <button class="btn sm" type="button" data-show3dset>${icon('eye')}${esc(t('Show these in 3D'))}</button><button class="btn sm" type="button" data-csvm>${icon('download')}${esc(t('Export the visible rows (CSV)'))}</button></div></div>${tableRegion}`;
    const bar = body.querySelector('#mtaBar'); if (bar) bar.addEventListener('toggle', () => { T2.barOpen = bar.open; });
  }
  body.querySelectorAll('[data-sw]').forEach(s => { s.replaceWith(swatchCanvas(mat(s.dataset.sw), 28)); });
}
export function materialsCsv(rows = tableRows()) {
  const cols = COLS.filter(c => T2.cols.has(c[0]));
  const head = ['id', 'material', ...cols.map(c => c[1].replace(/[²³]/g, x => ({ '²': '2', '³': '3' })[x]))];
  const body = rows.map(r => [r.id, r.name, ...cols.map(c => { const k = c[0]; if (k === 'category') return catName(r.m.category); if (k === 'used') return r.v.elements + ' elements; ' + r.v.bus + ' build-ups'; if (k === 'qty') { const q = qtyOf(r); return q ? q[0] + ' ' + q[1] : ''; } const v = r.v[k]; return v == null ? '' : v; })]);
  return [head, ...body].map(r => r.map(csvCell).join(',')).join('\n') + '\n';
}
export function exportMaterialsCsv() { init(); const rows = tableRows(), csv = materialsCsv(rows); downloadText('fzk-haus-materials.csv', csv); app.notify && app.notify(t('Materials exported ({n} rows)', { n: rows.length })); return rows.length; }
export const tableState = () => ({ ids: tableRows().map(r => r.id), sparql: sparqlFor(T2), preset: T2.preset, mode: T2.mode, state: JSON.parse(JSON.stringify({ ...T2, cols: [...T2.cols] })), total: M ? M.catalogue.length : 0 });
export function setTable(patch) { Object.assign(T2, patch, { preset: null }); if (view === 'all' && sheet) drawAll(sheet.querySelector('#mtsBody')); return tableState(); }
export const presetIds = () => (init() ? presetList().map(p => p[0]) : []);

// ---- build-ups
function indoor() {
  if (tempIn != null) return { v: tempIn, from: t('set here') };
  const s = app.selectedInfo && app.selectedInfo(); if (s && app.statevars && app.roomByGuid.has(s.id)) { try { const sp = app.statevars.setpointOf(s.id); if (isFinite(sp)) return { v: sp, from: t('set point of {room}', { room: s.label || '' }) }; } catch { /* no set point */ } }
  return { v: 20, from: t('a typical room') };
}
function outdoor() {
  if (tempOut != null) return { v: tempOut, from: t('set here') };
  try { const w = app.weather && app.weather.active && app.weather.active() && app.weather.now(); if (w && isFinite(w.T)) return { v: Math.round(w.T * 10) / 10, from: t('the weather now') }; } catch { /* no weather */ }
  const d = app.systems && app.systems.energy && app.systems.energy.climate && app.systems.energy.climate.designOutdoorC; return { v: d != null ? d : -12, from: t('the design temperature') };
}
// the section of a build-up as SVG: layers outside (left) to inside (right), to scale (a hairline layer keeps 1.5 px); the temperature line when it is drawn
export function sectionSvg(bu, o = {}) {
  const th = thermalOf(bu), W = o.width || 640, pad = 34, inner = W - 2 * pad - 60, total = th.positions.reduce((a, p) => a + p.d, 0) || 1, H = o.height || 120, top = o.gradient ? 44 : 30;
  let x0 = pad + 30, defs = '', bands = '', marks = '', ids = new Set(); const pos = [];
  const widths = th.positions.map(p => Math.max(1.5, p.d / total * inner)), sc = inner / widths.reduce((a, b) => a + b, 0), wpx = widths.map(w => w * sc);
  th.positions.forEach((p, i) => {
    const w = wpx[i], l0 = p.layers[0], m0 = mat(l0.material); let y = top;
    const hMain = H;
    for (const l of p.layers) {
      const m = mat(l.material), fr = p.layers.length > 1 ? (l.areaFraction == null ? 0.2 : l.areaFraction) : 1, h = hMain * fr;
      if (!m) continue; ids.add(m.id);
      bands += `<rect x="${x0.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(3, h).toFixed(1)}" fill="url(#mtp-${m.id})" ${l.inUValue === false ? 'opacity=".8"' : ''}><title>${esc(mname(m))}, ${N(l.thicknessM * 1000, 1)} mm</title></rect>`;
      y += Math.max(3, h);
    }
    bands += `<rect x="${x0.toFixed(1)}" y="${top}" width="${w.toFixed(1)}" height="${hMain}" fill="none" stroke="currentColor" stroke-opacity=".35"/>`;
    pos.push({ x: x0, w, p, i });
    const cx = x0 + w / 2, ly = top - 8 - (w < 14 && i % 2 ? 14 : 0);
    marks += `<g data-layer="${p.layers[0].order}"><circle cx="${cx.toFixed(1)}" cy="${(top - 12 - (w < 14 && i % 2 ? 15 : 0)).toFixed(1)}" r="8" fill="var(--s3)" stroke="var(--line2)"/><text x="${cx.toFixed(1)}" y="${(ly - 0 + 0.5).toFixed(1)}" text-anchor="middle" style="font-size:10px;font-weight:600">${p.layers[0].order}</text></g>`;
    x0 += w;
  });
  for (const id of ids) { const m = mat(id); defs += `<pattern id="mtp-${id}" patternUnits="userSpaceOnUse" width="72" height="72"><image href="${swatchUrl(m, 96)}" width="72" height="72"/></pattern>`; }
  const xEnd = x0, xStart = pad + 30;
  let grad = '', labels = '';
  const sides = o.sides || ['outside', 'inside'];
  labels += `<text x="${pad + 28}" y="${top + H + 18}" text-anchor="end" style="font-size:11px">${esc(t(sides[0]))}</text><text x="${xEnd + 2}" y="${top + H + 18}" text-anchor="start" style="font-size:11px">${esc(t(sides[1]))}</text>`;
  labels += `<text x="${(xStart + xEnd) / 2}" y="${top + H + 18}" text-anchor="middle" style="font-size:11px">${esc(t('{mm} mm', { mm: N(total * 1000, 0) }))}</text>`;
  if (o.gradient && th.gradient) {
    const pr = profile(bu, o.Ti, o.Te), lo = Math.min(pr.Te, pr.Ti, 0) - 2, hi = Math.max(pr.Te, pr.Ti) + 2, yT = T => top + H + 0 - (T - lo) / (hi - lo) * H;
    const pts = [[xStart, yT(pr.Te)], ...pr.pts.map((pt, i) => [xStart + (i === 0 ? 0 : pos.slice(0, i).reduce((a, q) => a + q.w, 0)), yT(pt.T)]), [xEnd, yT(pr.Tsi)]];
    // the air films: the line is drawn from the outside surface to the inside surface; the film drops are shown by short dashed ends
    const path = pr.pts.map((pt, i) => { const xx = xStart + (i === 0 ? 0 : pos.slice(0, i).reduce((a, q) => a + q.w, 0)); return `${xx.toFixed(1)},${yT(pt.T).toFixed(1)}`; }).join(' ') + ` ${xEnd.toFixed(1)},${yT(pr.Tsi).toFixed(1)}`;
    const zeroY = yT(0);
    grad = `<line x1="${xStart - 28}" x2="${xEnd + 28}" y1="${zeroY.toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="var(--line2)" stroke-dasharray="3 3"/><text x="${xEnd + 30}" y="${(zeroY + 3).toFixed(1)}" style="font-size:10px">0 °C</text>
      <polyline fill="none" stroke="var(--c-elem)" stroke-width="2.4" stroke-linejoin="round" points="${path}"/>
      <line x1="${xStart - 28}" x2="${xStart}" y1="${yT(pr.Te).toFixed(1)}" y2="${yT(pr.Te).toFixed(1)}" stroke="var(--c-elem)" stroke-width="2" stroke-dasharray="3 2"/><line x1="${xEnd}" x2="${xEnd + 28}" y1="${yT(pr.Ti).toFixed(1)}" y2="${yT(pr.Ti).toFixed(1)}" stroke="var(--c-elem)" stroke-width="2" stroke-dasharray="3 2"/>
      ${pr.pts.map((pt, i) => `<circle cx="${(xStart + (i === 0 ? 0 : pos.slice(0, i).reduce((a, q) => a + q.w, 0))).toFixed(1)}" cy="${yT(pt.T).toFixed(1)}" r="2.6" fill="var(--c-elem)"/>`).join('')}
      <circle cx="${xEnd}" cy="${yT(pr.Tsi).toFixed(1)}" r="3" fill="var(--c-elem)"/>
      <text class="big" data-tse x="${xStart - 2}" y="${(yT(pr.Tse) - 8).toFixed(1)}" text-anchor="end">${esc(nf(pr.Tse, 1))} °C</text><text class="big" data-tsi x="${xEnd + 4}" y="${(yT(pr.Tsi) - 8).toFixed(1)}" text-anchor="start">${esc(nf(pr.Tsi, 1))} °C</text>
      <text x="${xStart - 30}" y="${(yT(pr.Te) + 14).toFixed(1)}" text-anchor="start" style="font-size:10px">Te ${esc(nf(pr.Te, 1))}</text><text x="${xEnd + 30}" y="${(yT(pr.Ti) + 14).toFixed(1)}" text-anchor="end" style="font-size:10px">Ti ${esc(nf(pr.Ti, 1))}</text>`;
  }
  return `<svg class="mt-svg" viewBox="0 0 ${W} ${top + H + 28}" role="img" aria-label="${esc(buName(bu.id))}" data-bu="${esc(bu.id)}"><defs>${defs}</defs>${bands}${marks}${labels}${grad}</svg>`;
}
// the temperatures changed: only the drawing, the note and the source line are drawn again (the number boxes keep their focus)
function refreshGradient(body) {
  const bu = BU.get(buSel) || M.buildUps[0], Ti = indoor(), Te = outdoor(), th = thermalOf(bu); if (!th.gradient) return;
  const pr = profile(bu, Ti.v, Te.v), svg = body.querySelector('svg.mt-svg'), note = body.querySelector('[data-surf]'), src = body.querySelector('[data-tsrc]');
  const tmp = document.createElement('div'); tmp.innerHTML = sectionSvg(bu, { gradient: true, Ti: Ti.v, Te: Te.v }); if (svg) svg.replaceWith(tmp.firstElementChild);
  if (note) note.textContent = surfNote(pr, th); if (src) src.textContent = t('inside: {a} · outside: {b}', { a: Ti.from, b: Te.from });
}
const surfNote = (pr, th) => t('Surface temperatures in steady state: outside {a} °C, inside {b} °C (U {u} W/m²K, heat flow {q} W/m²). Condensation (the dew point against the vapour resistances) is not computed here.', { a: nf(pr.Tse, 1), b: nf(pr.Tsi, 1), u: N(th.U, 3), q: nf(pr.q, 1) });
function drawBuildups(body, keep) {
  const bu = BU.get(buSel) || M.buildUps[0], Ti = indoor(), Te = outdoor(), th = thermalOf(bu), pr = th.gradient ? profile(bu, Ti.v, Te.v) : null;
  const els = elementsOfBuildUp(bu.id), u = bu.uValue || {}, total = bu.totalThicknessM, sum = bu.layerThicknessSumM;
  const scroll = body.scrollTop;
  body.innerHTML = `<div class="mts-bu"><div class="lst" role="list">${M.buildUps.map(b => `<button type="button" data-bu="${esc(b.id)}" ${b.id === bu.id ? 'aria-current="true"' : ''}>${esc(buName(b.id))}<small>${esc(t('{n} layers', { n: b.layers.length }))} · ${esc(N(b.totalThicknessM * 1000, 0))} mm · ${b.uValue && b.uValue.computed != null ? 'U ' + N(b.uValue.computed, 3) : esc(t('no U-value'))}</small></button>`).join('')}</div>
    <div data-bu-detail="${esc(bu.id)}"><h3 style="margin:0 0 4px">${esc(buName(bu.id))}</h3>
    <div class="mt-kpis"><div class="mt-kpi"><b data-u="computed">${u.computed != null ? esc(N(u.computed, 3)) : '—'}</b><small>${esc(t('U computed (W/m²K)'))}</small></div><div class="mt-kpi"><b data-u="declared">${u.declared != null ? esc(N(u.declared, 3)) : '—'}</b><small>${esc(t('U declared (thermal part or IFC)'))}</small></div><div class="mt-kpi"><b data-u="deviation">${u.deviationPct != null ? esc((u.deviationPct > 0 ? '+' : '') + N(u.deviationPct, 1) + ' %') : '—'}</b><small>${esc(t('deviation'))}</small></div>${u.computedWithRafters != null ? `<div class="mt-kpi"><b>${esc(N(u.computedWithRafters, 3))}</b><small>${esc(t('with the rafters as a parallel path'))}</small></div>` : ''}<div class="mt-kpi"><b data-total>${esc(N(total * 1000, 0))} mm</b><small>${esc(t('thickness'))}${Math.abs(total - sum) < 0.0005 ? '' : ' (' + esc(N(sum * 1000, 1)) + ' mm ' + esc(t('in layers')) + ')'}</small></div></div>
    ${bu.notes ? `<div class="mt-note">${esc(L(bu.notes))}${u.computedWithRafters != null && u.computedWithRaftersNote ? '<br>' + esc(L(u.computedWithRaftersNote)) : ''}</div>` : ''}
    ${th.gradient ? `<div class="mt-ctl"><label>${esc(t('Inside'))} <input class="inp" id="mtTin" type="number" step="0.5" value="${esc(String(Ti.v))}" style="width:72px"> °C</label><label>${esc(t('Outside'))} <input class="inp" id="mtTout" type="number" step="0.5" value="${esc(String(Te.v))}" style="width:72px"> °C</label><span class="muted" data-tsrc style="font-size:var(--fs-xs)">${esc(t('inside: {a} · outside: {b}', { a: Ti.from, b: Te.from }))}</span>${tempIn != null || tempOut != null ? `<button class="btn sm" type="button" data-reset-temps>${esc(t('Back to the page\'s values'))}</button>` : ''}</div>` : ''}
    ${sectionSvg(bu, { gradient: th.gradient, Ti: Ti.v, Te: Te.v, sides: ['outside', 'inside'].map(x => (/^floor/.test(bu.thermalConstruction || bu.id.replace(/^bu-/, '')) ? (x === 'outside' ? 'top' : 'bottom') : x)) })}
    ${pr ? `<p class="note" data-surf>${esc(surfNote(pr, th))}</p>` : `<p class="note">${esc(th.gradient === false && !th.within ? t('No temperature line for this construction: it is not a plain stack of layers (glazing and frame, parallel paths, air films), so the layer sum would not reproduce its U-value.') : t('No temperature line: both sides of this construction are not outside and inside.'))}</p>`}
    <div class="mt-tw"><table class="mt-tbl"><thead><tr><th>#</th><th class="l">${esc(t('Layer'))}</th><th class="l">${esc(t('Function'))}</th><th>${esc(t('Thickness (mm)'))}</th><th>λ</th><th>${esc(t('Share of area'))}</th></tr></thead><tbody>${bu.layers.map(l => { const m = mat(l.material), la = m && m.props.lambda; return `<tr data-layer-row="${l.order}"${l.samePositionAsPrevious ? ' data-same="1"' : ''}><td>${l.order}</td><td class="l"><span class="lbl"><i class="mt-dot" style="background:${esc(swatchColour(m))}"></i><button class="mt-lnk" type="button" data-mat="${esc(l.material)}">${esc(mname(m))}</button></span></td><td class="l">${esc(L(l.functionLabels, l.function))}</td><td data-thick>${esc(N(l.thicknessM * 1000, 1))}</td><td>${la ? esc(N(la.value, 3)) : '—'}</td><td>${l.areaFraction != null ? esc(pct(l.areaFraction, 0)) : '—'}${l.inUValue === false ? ' ' + esc(t('(not in U)')) : ''}</td></tr>`; }).join('')}</tbody></table></div>
    <div class="mt-acts"><button class="btn sm" type="button" data-showbu ${els.length ? '' : 'disabled'}>${icon('eye')}${esc(els.length === 1 ? t('Show the element in 3D') : t('Show the {n} elements in 3D', { n: els.length }))}</button></div>
    <div class="muted" style="font-size:var(--fs-xs)">${esc(t('Applies to'))}: ${esc((bu.appliesTo || []).join(', '))}</div></div></div>`;
  body.scrollTop = scroll;
}

// ---- bill of quantities
function stackBar(items, total) { return `<div class="mt-stack" role="img" aria-label="${esc(t('Mass by category'))}">${items.map(([c, v]) => `<i style="width:${(100 * v / total).toFixed(2)}%;background:${catColour(c)}" title="${esc(catName(c))}: ${esc(kgText(v))}"></i>`).join('')}</div><div class="mt-leg">${items.filter(([, v]) => v / total > 0.004).map(([c, v]) => `<span><i class="mt-dot" style="background:${catColour(c)}"></i>${esc(catName(c))} ${esc(kgText(v))}</span>`).join('')}</div>`; }
const PAL = ['#7a8aa6', '#c98c4b', '#9a6f8f', '#5a9e8f', '#b5524a', '#7d9e4a', '#3d78b8', '#d1a63e', '#8a6fb5', '#4aa0b0', '#c06c84', '#8c8c5a', '#5f7f5f', '#a0724c', '#6a6a8f'];
const catColour = c => PAL[Math.max(0, CATS.findIndex(x => x.id === c)) % PAL.length];
function drawQuantities(body) {
  if (!QTY) {
    body.innerHTML = `<div class="empty" style="padding:var(--sp-4)">${esc(t('Loading the quantity lines…'))}</div>`;
    loadQuantities().then(() => { if (view === 'qty') drawSheet(); }).catch(e => { if (view === 'qty') body.innerHTML = `<div class="mt-note">${esc(t('The quantity lines could not be loaded: {error}. The totals per material are still in the catalogue; the lines are in the file next to the services file (…systems-2026-11-30.quantities.json).', { error: e.message || e }))}</div>`; });
    return;
  }
  const lines = filterLines(qf), tot = totalsOf(lines), allTot = totalsOf(QTY);
  const storeys = (app.graph && app.graph.storeys) || [], classes = [...new Set(QTY.map(l => (l.group ? l.group : elementClass(l.element).cls)))].sort(), systems = [...new Set(QTY.map(l => (l.group ? 'runs' : elementClass(l.element).system)))].sort();
  const sel = (k, opts) => `<select class="sel" data-qf="${k}" aria-label="${esc(k)}">${opts.map(([v, n]) => `<option value="${esc(v)}" ${String(qf[k]) === String(v) ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
  const cats = new Map(); for (const l of lines) cats.set(l.category, (cats.get(l.category) || 0) + (l.massKg || 0));
  const catItems = [...cats.entries()].sort((a, b) => b[1] - a[1]);
  let rows;
  if (qBy === 'material') {
    const ms = byMaterial(lines).map(r => ({ ...r, name: mname(mat(r.material)) })), key = qSort[0];
    ms.sort((a, b) => (key === 'name' ? a.name.localeCompare(b.name) : ((a[key] || 0) - (b[key] || 0))) * qSort[1]);
    const grp = new Map(); for (const r of ms) { if (!grp.has(r.category)) grp.set(r.category, []); grp.get(r.category).push(r); }
    rows = [...grp.entries()].sort((a, b) => catOrder(a[0]) - catOrder(b[0])).map(([c, rs]) => { const st = totalsOf(rs); return `<tr class="cat" data-cat-row="${esc(c)}"><td class="l">${esc(catName(c))}</td>${cells(st)}</tr>` + rs.map(r => `<tr data-mat-row="${esc(r.material)}"><td class="l"><span class="lbl"><i class="mt-dot" style="background:${esc(swatchColour(mat(r.material)))}"></i><button class="mt-lnk" type="button" data-mat="${esc(r.material)}">${esc(r.name)}</button></span></td>${cells(r)}</tr>`).join(''); }).join('');
  } else {
    const gs = byGroup(lines).map(r => ({ ...r, name: r.key.replace(/^Ifc/, '') })), key = qSort[0];
    gs.sort((a, b) => (key === 'name' ? a.name.localeCompare(b.name) : ((a[key] || 0) - (b[key] || 0))) * qSort[1]);
    rows = gs.map(r => `<tr><td class="l">${esc(r.name)}</td>${cells(r)}</tr>`).join('');
  }
  function cells(r) { return ['volumeM3', 'areaM2', 'lengthM', 'count', 'massKg'].map(k => `<td data-k="${k}">${r[k] == null ? '' : k === 'massKg' ? esc(NG(r[k], 0)) : k === 'count' ? esc(NG(r[k], 0)) : esc(NG(r[k], k === 'volumeM3' ? 3 : 1))}</td>`).join('') + `<td>${r.lines || ''}</td>`; }
  const th = (k, n) => `<th data-sort="${k}" title="${esc(t('Sort'))}">${esc(n)}${qSort[0] === k ? (qSort[1] < 0 ? ' ↓' : ' ↑') : ''}</th>`;
  const T = M.totals;
  body.innerHTML = `<div class="mt-kpis" data-totals><div class="mt-kpi"><b data-t="mass">${esc(NG(allTot.massKg / 1000, 1))} t</b><small>${esc(t('total mass'))} (${esc(t('data'))}: ${esc(NG(T.massTonnes, 1))} t)</small></div><div class="mt-kpi"><b data-t="concrete">${esc(NG(T.concreteM3, 1))} m³</b><small>${esc(t('concrete'))}</small></div><div class="mt-kpi"><b data-t="timber">${esc(NG(T.timberM3, 2))} m³</b><small>${esc(t('timber'))}</small></div><div class="mt-kpi"><b>${esc(NG(T.masonryM3, 1))} m³</b><small>${esc(t('masonry'))}</small></div><div class="mt-kpi"><b>${esc(NG(T.roofTilesNet, 0))} → ${esc(NG(T.roofTilesOrder, 0))}</b><small>${esc(t('roof tiles, net → to order'))}</small></div><div class="mt-kpi"><b>${esc(NG(T.reinforcementKg, 0))} kg</b><small>${esc(t('reinforcement'))}</small></div></div>
    ${stackBar(catItems, tot.massKg || 1)}
    <div class="mt-ctl"><span class="seg" role="group" aria-label="${esc(t('Group by'))}">${[['material', 'By material'], ['group', 'By kind of element']].map(([v, n]) => `<button class="segb" type="button" data-by="${v}" aria-pressed="${qBy === v}">${esc(t(n))}</button>`).join('')}</span>
      ${sel('storey', [['all', t('All storeys')], ...storeys.map((s, i) => [String(i), dl('storeys', String(i), s.l || String(i))]), ['none', t('Outside the storeys')]])}${sel('cls', [['all', t('All kinds')], ...classes.map(c => [c, c.replace(/^Ifc/, '')])])}${sel('system', [['all', t('House and services')], ...systems.map(s => [s, s === 'house' ? t('House') : s === 'runs' ? t('Cables, pipes and ducts') : dl('systems', s, s)])])}
      <span class="grow"></span><button class="btn sm" type="button" data-csvq>${icon('download')}${esc(t('Export the bill of quantities (CSV)'))}</button></div>
    <div class="mt-tw"><table class="mt-tbl" id="mtQty"><thead><tr>${th('name', qBy === 'material' ? t('Material') : t('Element'))}${th('volumeM3', 'm³')}${th('areaM2', 'm²')}${th('lengthM', 'm')}${th('count', t('count'))}${th('massKg', 'kg')}<th title="${esc(t('lines'))}">#</th></tr></thead><tbody>${rows}<tr class="tot" data-total-row><td class="l">${esc(t('Total'))} · ${esc(t('{n} lines', { n: lines.length }))}</td>${cells(tot)}</tr></tbody></table></div>
    <p class="note">${esc(t('Computed from the IFC geometry and the design: the basis of every line is in the file and in the graph (sys:QuantityLine). Walls: net face area times layer thickness; roof: slope area; services: summed run lengths. Beams embedded in walls and slabs displace their host, so no volume is counted twice.'))}</p>`;
}

// ---- purchase list
function drawPurchase(body, keepFocus) {
  const q = buyQ.trim().toLowerCase(), all = purchaseLines(), lines = all.filter(p => !q || (L(p.labels, '') + ' ' + p.id + ' ' + (p.material ? mname(mat(p.material)) : '')).toLowerCase().includes(q));
  const byTrade = new Map(); for (const p of lines) { if (!byTrade.has(p.trade)) byTrade.set(p.trade, []); byTrade.get(p.trade).push(p); }
  const changed = what.waste !== 1 || !what.round;
  const scroll = body.scrollTop;
  const tradeRows = TRADES.filter(([k]) => byTrade.has(k)).map(([k, name]) => {
    const ps = byTrade.get(k), mass = ps.reduce((a, p) => a + massOfLine(p), 0);
    return `<tr class="cat" data-trade="${k}"><td class="l" colspan="2">${esc(t(name))} <span class="badge">${ps.length}</span></td><td colspan="4" class="mt-pack" title="${esc(t('Net mass of the lines given in kg, t or m³; the others are counted, not weighed.'))}">${esc(t('{n} lines', { n: ps.length }))}${mass ? ' · ' + esc(kgText(mass)) : ''}</td><td></td></tr>` + ps.map(p => {
      const m = p.material ? mat(p.material) : null, tk = ticks.has(p.id), o = p;
      return `<tr data-line="${esc(p.id)}" class="${tk ? 'tick' : ''}"><td><input type="checkbox" data-tick="${esc(p.id)}" ${tk ? 'checked' : ''} aria-label="${esc(t('Ticked off'))}"></td><td class="l"><span class="lbl">${m ? `<i class="mt-dot" style="background:${esc(swatchColour(m))}"></i>` : '<i class="mt-dot" style="background:var(--line2)"></i>'}<button class="mt-lnk" type="button" data-det="${esc(p.id)}" title="${esc(t('Basis'))}">${esc(L(p.labels, p.id))}</button></span></td>
        <td data-k="net">${esc(NG(p.net, p.net < 10 ? 2 : p.net < 100 ? 1 : 0))} ${esc(unitText(p.unit))}</td><td data-k="waste">${esc(N(p.wastePct * what.waste, 1))} %</td><td data-k="order"><b>${esc(NG(o.order, o.order < 10 ? 2 : o.order < 100 ? 1 : 0))}</b> ${esc(unitText(p.unit))}</td><td class="l mt-pack">${esc(packText(p))}</td><td>${m ? `<button class="ibtn" type="button" data-showline="${esc(p.id)}" title="${esc(t('Show in 3D'))}" aria-label="${esc(t('Show in 3D'))}">${icon('eye')}</button>` : ''}</td></tr>
        <tr class="mt-det" data-detrow="${esc(p.id)}" hidden><td colspan="7">${esc(p.basis || '')}${p.readyMix ? ' · ' + esc(t('ready-mix, delivered')) : ''}</td></tr>`;
    }).join('');
  }).join('');
  const html = `<div class="mt-ctl"><input class="inp" id="mtBuyQ" type="search" value="${esc(buyQ)}" placeholder="${esc(t('Search the list'))}" aria-label="${esc(t('Search the list'))}" style="min-width:160px">
      <label>${esc(t('Waste factor'))} <input class="rng" id="mtWaste" type="range" min="0" max="3" step="0.25" value="${what.waste}"> <b data-waste>×${esc(N(what.waste, 2))}</b></label><label><input type="checkbox" id="mtRound" ${what.round ? 'checked' : ''}> ${esc(t('Round up to whole packs'))}</label><span id="mtWhatBox" style="display:contents">${changed ? `<span class="mt-what" data-what>${esc(t('what-if: not the graph\'s data'))}</span><button class="btn sm" type="button" data-resetw>${esc(t('Reset'))}</button>` : ''}</span>
      <span class="grow"></span><span class="muted" id="mtTicked" style="font-size:var(--fs-xs)">${esc(t('{n} of {total} ticked', { n: ticks.size, total: M.purchase.length }))}</span><button class="btn sm" type="button" data-print>${esc(t('Print'))}</button><button class="btn sm" type="button" data-csvp>${icon('download')}${esc(t('Export the purchase list (CSV)'))}</button></div>
    <p class="note" style="margin:0 0 6px">${esc(t('There are no prices in this list: quantities only. The what-if controls change this view and the CSV, never the graph. Each line\'s order is the net quantity plus waste, rounded up to whole packs; click an item for its basis.'))}</p>
    <div class="mt-tw" id="mtBuyTable"><table class="mt-tbl" id="mtBuy"><thead><tr><th></th><th class="l">${esc(t('Item'))}</th><th>${esc(t('Net'))}</th><th>${esc(t('Waste'))}</th><th>${esc(t('To order'))}</th><th class="l">${esc(t('Pack'))}</th><th></th></tr></thead><tbody>${tradeRows || `<tr><td colspan="7" class="l">${esc(t('No line matches.'))}</td></tr>`}</tbody></table></div>
    <div class="mt-kpis" id="mtBuyKpis" style="margin-top:10px"><div class="mt-kpi"><b data-t="lines">${all.length}</b><small>${esc(t('lines'))}</small></div>${TRADES.filter(([k]) => all.some(p => p.trade === k)).map(([k, n]) => `<div class="mt-kpi"><b>${all.filter(p => p.trade === k).length}</b><small>${esc(t(n))}</small></div>`).join('')}</div>`;
  if (keepFocus && body.querySelector('#mtBuyTable')) {   // the controls stay (the search box keeps its focus and the slider its drag): the table, the badge and the counts change
    const tmp = document.createElement('div'); tmp.innerHTML = html;
    for (const id of ['mtBuyTable', 'mtWhatBox', 'mtBuyKpis']) { const a = body.querySelector('#' + id), b = tmp.querySelector('#' + id); if (a && b) a.innerHTML = b.innerHTML; }
    const w = body.querySelector('[data-waste]'), w2 = tmp.querySelector('[data-waste]'); if (w && w2) w.textContent = w2.textContent;
    const r = body.querySelector('#mtRound'); if (r) r.checked = what.round; const rg = body.querySelector('#mtWaste'); if (rg && +rg.value !== what.waste) rg.value = what.waste;
    return;
  }
  body.innerHTML = html; body.scrollTop = scroll;
}
// the mass of a line where its unit says it: kg, tonnes, or m³ times the density (the other lines are counted, not weighed)
const massOfLine = p => { const m = p.material ? mat(p.material) : null, d = m && m.props && m.props.density ? m.props.density.value : 0; return p.unit === 'kg' ? p.net : p.unit === 't' ? p.net * 1000 : p.unit === 'm3' && d ? p.net * d : 0; };
function printPurchase() {
  const old = document.getElementById('mtPrint'); if (old) old.remove();
  const d = document.createElement('div'); d.id = 'mtPrint'; d.style.display = 'none';
  d.innerHTML = `<h2>${esc(t('Purchase list'))} — FZK-Haus</h2><p>${esc(t('Typical values and a designed build-up: not product data, not a quote. No prices.'))}${what.waste !== 1 || !what.round ? ' ' + esc(t('what-if: not the graph\'s data')) + ' (×' + N(what.waste, 2) + (what.round ? '' : ', ' + t('not rounded to packs')) + ')' : ''}</p><table><thead><tr><th>✓</th><th>${esc(t('Item'))}</th><th>${esc(t('Net'))}</th><th>${esc(t('Waste'))}</th><th>${esc(t('To order'))}</th><th>${esc(t('Pack'))}</th></tr></thead><tbody>${purchaseLines().map(p => `<tr><td>${ticks.has(p.id) ? '☑' : '☐'}</td><td>${esc(L(p.labels, p.id))}</td><td class="r">${esc(NG(p.net, 2))} ${esc(unitText(p.unit))}</td><td class="r">${esc(N(p.wastePct * what.waste, 1))} %</td><td class="r">${esc(NG(p.order, 2))} ${esc(unitText(p.unit))}</td><td>${esc(packText(p))}</td></tr>`).join('')}</tbody></table>`;
  document.body.append(d); const done = () => { d.remove(); window.removeEventListener('afterprint', done); }; window.addEventListener('afterprint', done); setTimeout(() => { try { window.print(); } catch { done(); } }, 30);
}

// ---------------------------------------------------------------- the inspector's section: the build-up and the materials of one element
export function sectionFor(id) {
  if (!init()) return null; const e = BYEL[id]; if (!e || !(e.buildUps || e.materials)) return null;
  css(); const box = document.createElement('div'); box.className = 'mt-ins';
  const bu = e.buildUps && BU.get(e.buildUps[0]);
  const chips = (e.materials || []).map(mid => { const m = mat(mid); return m ? `<button type="button" class="mt-lnk" data-mat="${esc(mid)}" style="display:inline-flex;gap:5px;align-items:center;margin:0 10px 3px 0"><i class="mt-dot" style="background:${esc(swatchColour(m))}"></i>${esc(mname(m))}</button>` : ''; }).join('');
  box.innerHTML = `${bu ? `<div style="font-weight:600;margin-bottom:2px">${esc(buName(bu.id))}</div>${sectionSvg(bu, { width: 360, height: 70 })}<div class="muted" style="font-size:var(--fs-xs)">${bu.uValue && bu.uValue.computed != null ? 'U ' + esc(N(bu.uValue.computed, 3)) + ' W/m²K' : ''}${bu.uValue && bu.uValue.declared != null ? ' · ' + esc(t('declared')) + ' ' + esc(N(bu.uValue.declared, 3)) : ''}</div>` : ''}<div style="margin-top:4px">${chips}</div>${bu ? `<div class="mt-acts"><button class="btn sm" type="button" data-open-bu="${esc(bu.id)}">${esc(t('Open the build-up'))}</button></div>` : ''}`;
  box.addEventListener('click', ev => { const b = ev.target.closest('button'); if (!b) return; if (b.dataset.mat) openMaterial(b.dataset.mat); else if (b.dataset.openBu) openSheet('buildups', b.dataset.openBu); });
  return box;
}

// ---------------------------------------------------------------- what tools and the terminal ask
const find = key => { init(); const k = String(key || '').toLowerCase().trim(); return mat(key) || MAT.get('mat-' + key) || M.catalogue.find(m => Object.values(m.labels).some(l => l.toLowerCase() === k)) || M.catalogue.find(m => m.id.toLowerCase().endsWith(k) || Object.values(m.labels).some(l => l.toLowerCase().includes(k))) || null; };
const findBu = key => { init(); const k = String(key || '').toLowerCase(); if (BU.has(key)) return BU.get(key); if (BYEL[key] && BYEL[key].buildUps) return BU.get(BYEL[key].buildUps[0]); return M.buildUps.find(b => b.id.endsWith(k) || Object.values(b.labels).some(l => l.toLowerCase().includes(k))) || null; };
export const api = {
  categories: () => { init(); return CATS.map(c => ({ id: c.id, label: L(c.labels), count: M.catalogue.filter(m => m.category === c.id).length })); },
  listMaterials({ category, query, fromIfc } = {}) {
    init(); const q = String(query || '').toLowerCase();
    return M.catalogue.filter(m => (!category || m.category === category) && (fromIfc == null || m.fromIfc === !!fromIfc) && (!q || (m.id + ' ' + Object.values(m.labels).join(' ') + ' ' + (m.ifcNames || []).join(' ')).toLowerCase().includes(q)))
      .map(m => ({ id: m.id, label: m.labels.en, category: m.category, fromIfc: !!m.fromIfc, designed: !!m.designed, densityKgM3: m.props.density ? m.props.density.value : null, lambdaWmK: m.props.lambda ? m.props.lambda.value : null, strength: m.props.strength ? m.props.strength.value : null, massKgInHouse: m.totals.massKg, elements: m.usedBy ? m.usedBy.elements : 0 }));
  },
  getMaterial(key) {
    const m = find(key); if (!m) throw new Error(`No material "${key}". Use list_materials to find ids.`);
    return { id: m.id, iri: m.iri, labels: m.labels, category: m.category, fromIfc: !!m.fromIfc, designed: !!m.designed, ifcNames: m.ifcNames, ifcNote: m.ifcNote, props: Object.fromEntries(Object.entries(m.props).map(([k, p]) => [k, { value: p.value, unit: p.unitLabel || null, source: p.source, range: p.range || null, note: p.note || null }])), swatch: m.swatch, usedInBuildUps: m.usedBy ? m.usedBy.buildUps : [], elementCount: (ELOF.get(m.id) || []).length, totals: m.totals, purchase: M.purchase.filter(p => p.material === m.id).map(p => ({ id: p.id, label: p.labels.en, unit: p.unit, net: p.net, wastePct: p.wastePct, order: p.order })) };
  },
  listBuildUps() { init(); return M.buildUps.map(b => ({ id: b.id, label: b.labels.en, layers: b.layers.length, thicknessM: b.totalThicknessM, uComputed: b.uValue ? b.uValue.computed : null, uDeclared: b.uValue ? b.uValue.declared : null, deviationPct: b.uValue ? b.uValue.deviationPct : null, appliesTo: b.appliesTo, elements: elementsOfBuildUp(b.id).length })); },
  getBuildUp(key, o = {}) {
    const b = findBu(key); if (!b) throw new Error(`No build-up "${key}". Use list_buildups, or an element id.`);
    const out = { id: b.id, labels: b.labels, appliesTo: b.appliesTo, totalThicknessM: b.totalThicknessM, uValue: b.uValue, notes: b.notes, layers: b.layers.map(l => ({ order: l.order, material: l.material, label: (mat(l.material) || { labels: {} }).labels.en, thicknessM: l.thicknessM, function: l.function, areaFraction: l.areaFraction, inUValue: l.inUValue, lambdaWmK: mat(l.material) && mat(l.material).props.lambda ? mat(l.material).props.lambda.value : null })), elements: elementsOfBuildUp(b.id).length };
    const th = thermalOf(b); out.uFromLayers = Math.round(th.U * 1000) / 1000; out.temperatureLine = th.gradient;
    if (th.gradient) { const Ti = o.insideC != null ? +o.insideC : indoor().v, Te = o.outsideC != null ? +o.outsideC : outdoor().v, pr = profile(b, Ti, Te); out.steady = { insideC: Ti, outsideC: Te, surfaceOutsideC: Math.round(pr.Tse * 100) / 100, surfaceInsideC: Math.round(pr.Tsi * 100) / 100, heatFluxWm2: Math.round(pr.q * 100) / 100, interfaces: pr.pts.map(p => ({ xM: Math.round(p.x * 10000) / 10000, tC: Math.round(p.T * 100) / 100 })) }; }
    return out;
  },
  async getQuantities({ material, category, limit = 60 } = {}) {
    await loadQuantities(); init(); let mid = null; if (material) { const m = find(material); if (!m) throw new Error(`No material "${material}".`); mid = m.id; }
    const lines = filterLines({ material: mid, category }); const tot = totalsOf(lines);
    return { filter: { material: mid, category: category || null }, lines: lines.length, totals: { volumeM3: r3(tot.volumeM3), areaM2: r3(tot.areaM2), lengthM: r3(tot.lengthM), count: tot.count || 0, massKg: r3(tot.massKg) }, houseTotals: M.totals, byMaterial: byMaterial(lines).sort((a, b) => (b.massKg || 0) - (a.massKg || 0)).slice(0, limit).map(r => ({ material: r.material, category: r.category, volumeM3: r3(r.volumeM3), areaM2: r3(r.areaM2), lengthM: r3(r.lengthM), count: r.count, massKg: r3(r.massKg), lines: r.lines })), sample: lines.slice(0, Math.min(10, limit)).map(l => ({ element: l.element, material: l.material, volumeM3: l.volumeM3, areaM2: l.areaM2, lengthM: l.lengthM, count: l.count, massKg: l.massKg, basis: l.basis })) };
  },
  getPurchaseList({ trade, query, waste, round } = {}) {
    init(); const w = waste != null ? +waste : what.waste, rd = round != null ? !!round : what.round, q = String(query || '').toLowerCase();
    const lines = M.purchase.map(p => ({ ...p, trade: tradeOf(p), ...orderOf(p, w, rd) })).filter(p => (!trade || p.trade === trade) && (!q || (p.labels.en + ' ' + p.id).toLowerCase().includes(q)));
    return { note: 'Quantities only, no prices. Typical values and a designed build-up; not a quote.', waste: w, roundedToPacks: rd, trades: TRADES.map(([k]) => k), lines: lines.length, items: lines.map(p => ({ id: p.id, trade: p.trade, label: p.labels.en, material: p.material, unit: p.unit, net: p.net, wastePct: p.wastePct, order: p.order, packs: p.packs, pack: p.pack && p.pack.labels ? p.pack.labels.en : null, basis: p.basis })) };
  },
};
const r3 = v => (v == null ? null : Math.round(v * 1000) / 1000);

// ---------------------------------------------------------------- start
export function initMaterialsUi() {
  if (app.materialsUi && app.materialsUi.ready) return app.materialsUi;
  init(); css();
  app.on('theme', () => { if (view === 'buildups') drawSheet(); });
  app.on('panel', e => { if (e && e.side === 'materials' && S.sel == null) { /* list stays as it was */ } });
  app.on('select', () => { if (sheetView() === 'buildups' && sheet) drawBuildups(sheet.querySelector('#mtsBody')); });
  const ui2 = { ready: true, open: openMaterial, openSheet, closeSheet, sectionFor, mainMaterial, api, available, draw: drawSide, state: () => ({ ...S, sheet: sheetView(), buildUp: buSel, by: qBy, whatIf: whatIf(), ticked: tickedIds(), quantitiesLoaded: quantitiesLoaded() }), setState: o => { Object.assign(S, o); drawSide(); }, orderOf, tradeOf, purchaseLines, thermalOf, profile, loadQuantities, filterLines, totalsOf, exportPurchaseCsv, exportQuantitiesCsv, purchaseCsv, quantitiesCsv, setWhatIf, setBuildUp: id => { if (BU.has(id)) { buSel = id; if (view === 'buildups') drawSheet(); } }, openId: () => S.sel, drawTab, tableState, setTable, applyPreset, presetIds, tableRows, sparqlFor, exportMaterialsCsv, materialsCsv, elementsOf, elementsOfBuildUp, showElements, catName, mname };
  app.materialsUi = Object.assign(app.materialsUi || {}, ui2);
  drawSide();
  return app.materialsUi;
}
export const drawPanel = drawSide;
