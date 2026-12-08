// The "Analysis properties" block of a material: what the structural and thermal analyses take for it, where each number comes from, and a way to change one.
// Loaded lazily: materials-ui.js imports it when a material card opens, fea-materials-tools.js when an inspected element has a material. Only here is the heavy
// module (fea-materials.js and the tracked fea/analysis.rete it reads) loaded, through app.loadFeaMaterials().
//   materialBlock(matId, { title })      Promise of a DOM node, or null when the material has no analysis class
//   fillMaterialSlot(slot, matId)        replaces `slot` with the block, or removes it
//   fillElementSlot(slot, elementId)     the same for an element of the house: the block of the first of its materials that has a class
//   materialsOfElement(elementId)        the material ids of an element, the main material first
// A change goes to app.feaMaterials (setValue / setClass): it is recorded there as an an:Override in the analysis graph and the next run of the analyses reads it.
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';
import { esc } from './shared.js';
import { sourceText } from './source-text.js';

const ORDER = ['E', 'G', 'nu', 'rho', 'lambda', 'cp', 'ks', 'kE', 'fk', 'fc', 'ft', 'fv', 'E90'];
const NAME = { E: "Young's modulus E", G: 'Shear modulus G', nu: "Poisson's ratio ν", rho: 'Density ρ', lambda: 'Thermal conductivity λ', cp: 'Specific heat cp', ks: 'Subgrade modulus ks', kE: 'Stiffness factor kE',
  fk: 'Characteristic strength', fc: 'Compressive strength', ft: 'Tensile strength', fv: 'Shear strength', E90: 'Modulus across the grain E90' };
const ORIGIN = { data: ['data', 'Read from the data of the house (the services file).'], standard: ['standard value', 'The tabulated value of a named class in a named standard.'], typical: ['typical', 'A typical textbook order of magnitude, no citation.'],
  assumption: ['assumption', 'An assumption of this page, not a measurement.'], derived: ['derived', 'Computed from other values by an equation.'] };
const DATA_SRC = { standardTypical: 'typical value from a standard or textbook', assumption: 'an assumption of this model', fromIfc: 'read from the IFC model' };
const CLASS_ORIGIN = { data: ['from the data', 'The data of the house names this class.'], assumption: ['assumption', 'The class is an assumption of this page.'], override: ['your choice', 'You chose this class instead of the assumed one.'] };

const fm = () => app.feaMaterials;
const numText = v => (v == null || !Number.isFinite(+v) ? '—' : fmtNum(+v, { maximumFractionDigits: 4, useGrouping: false }));
const inputText = v => String(+Number(v).toPrecision(8));
const propName = p => t(NAME[p.key] || p.key) + (p.key === 'fk' && p.strengthKind ? ' (' + t(p.strengthKind) + ')' : '');
const chip = o => { const x = ORIGIN[o] || ORIGIN.assumption; return `<span class="fm-chip fm-${esc(o)}" data-origin="${esc(o)}" title="${esc(t(x[1]))}">${esc(t(x[0]))}</span>`; };
const classLabel = id => { const c = fm().classes().find(x => x.id === id); return c ? L(c.label, id) : String(id); };

function css() {
  if (document.getElementById('fm-css')) return;
  const s = document.createElement('style'); s.id = 'fm-css';
  s.textContent = `
.fm{display:flex;flex-direction:column;gap:6px;min-width:0;max-width:100%}
.fm h4{margin:0;font-size:var(--fs-sm);display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.fm .fm-sim{font-size:10px;line-height:15px;padding:0 6px;border-radius:99px;border:1px dashed var(--line2);color:var(--warn);font-weight:600;letter-spacing:.03em;text-transform:uppercase}
.fm p{margin:0;font-size:var(--fs-xs);color:var(--dim);line-height:1.45}
.fm .fm-cls{display:flex;gap:6px 8px;flex-wrap:wrap;align-items:center;font-size:var(--fs-sm)}.fm .fm-cls .sel{max-width:100%;min-width:0}
.fm .fm-why{font-size:var(--fs-xs);color:var(--ink2)}
.fm-chip{display:inline-flex;align-items:center;padding:0 7px;min-height:16px;border-radius:99px;font-size:10px;line-height:16px;font-weight:600;white-space:nowrap;color:var(--accent-ink);background:var(--dim)}
.fm-chip.fm-data{background:var(--accent)}.fm-chip.fm-standard{background:var(--ok)}.fm-chip.fm-typical{background:var(--warn)}.fm-chip.fm-assumption{background:var(--warn)}.fm-chip.fm-derived{background:var(--line2);color:var(--ink)}
.fm-chg{font-size:10px;line-height:16px;padding:0 6px;border-radius:99px;border:1px solid var(--accent);color:var(--ink)}
.fm-rows{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.fm-row{display:flex;flex-direction:column;gap:2px;padding:5px 0;border-top:1px solid var(--line);min-width:0}
.fm-name{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:var(--fs-sm)}
.fm-val{display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0}.fm-val .inp{width:112px;min-width:0;text-align:right;font-variant-numeric:tabular-nums}.fm-val .inp[aria-invalid=true]{border-color:var(--bad,#d44)}
.fm-unit{font-size:var(--fs-xs);color:var(--dim)}
.fm-meta{font-size:var(--fs-xs);color:var(--dim);overflow-wrap:anywhere}.fm-src{color:var(--ink2)}
.fm-err{font-size:var(--fs-xs);color:var(--bad,#d44);min-height:0}
.fm-ovs{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:3px;font-size:var(--fs-sm)}.fm-ovs li{display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0}.fm-ovs .grow{flex:1 1 140px;min-width:0;overflow-wrap:anywhere}
.fm-acts{display:flex;gap:6px;flex-wrap:wrap}
.fm-sec{border-top:1px solid var(--line);padding-top:6px;display:flex;flex-direction:column;gap:4px}.fm-sec>b{font-size:var(--fs-xs);color:var(--dim);text-transform:uppercase;letter-spacing:.04em}
`;
  document.head.append(s);
}

function usedBy(id) {
  let u = null; try { u = app.fea && app.fea.usage ? app.fea.usage(id) : null; } catch { u = null; }
  if (u == null || u === '') return [];
  return (Array.isArray(u) ? u : [u]).map(x => (typeof x === 'string' ? x : x && (x.label || x.id || x.name) ? String(x.label || x.name || x.id) : '')).filter(Boolean);
}

function rowHtml(m, p) {
  const ov = p.overridden, unit = p.unitLabel ? `<span class="fm-unit">${esc(p.unitLabel)}</span>` : '', noteL = p.note ? L(p.note) : '';
  const dsrc = p.origin === 'data' && p.dataSource ? t(DATA_SRC[p.dataSource] || p.dataSource) : '';
  const meta = [];
  if (p.origin === 'standard' && p.source) meta.push(`<span class="fm-src" data-source>${esc(sourceText(p.source))}</span>`);
  if (dsrc) meta.push(`<span data-datasource>${esc(dsrc)}</span>`);
  if (p.origin === 'derived' && p.source) meta.push(`<span>${esc(p.source)}</span>`);
  if (noteL) meta.push(`<span data-note>${esc(noteL)}</span>`);
  return `<li class="fm-row" data-fm-prop="${esc(p.key)}" data-value="${esc(p.value)}" data-unit="${esc(p.unitLabel)}" data-origin="${esc(p.origin)}" data-overridden="${ov}">
    <div class="fm-name"><span>${esc(propName(p))}</span>${chip(p.origin)}${ov ? `<span class="fm-chg">${esc(t('value changed'))}</span>` : ''}</div>
    <div class="fm-val"><input class="inp" type="number" step="any" min="0" inputmode="decimal" data-fm-in="${esc(p.key)}" value="${esc(inputText(p.value))}" aria-label="${esc(propName(p) + (p.unitLabel ? ' (' + p.unitLabel + ')' : ''))}">${unit}${ov ? `<button class="btn sm ghost" type="button" data-fm-reset="${esc(p.key)}">${esc(t('Reset'))}</button>` : ''}</div>
    ${ov ? `<div class="fm-meta" data-default>${esc(t('default {v} {u}', { v: numText(p.default), u: p.unitLabel || '' }).trim())}</div>` : ''}
    ${meta.length ? `<div class="fm-meta">${meta.join(' · ')}</div>` : ''}
    <div class="fm-err" role="alert" data-fm-err="${esc(p.key)}"></div></li>`;
}

function ovHtml(o) {
  if (o.kind === 'class') return `<li data-ov="class"><span class="grow">${esc(t('Assumed class'))}: ${esc(classLabel(o.default))} → <b>${esc(classLabel(o.value))}</b></span><button class="btn sm ghost" type="button" data-fm-reset-class>${esc(t('Reset'))}</button></li>`;
  const m = fm().get(o.material), p = m && m.props[o.key];
  return `<li data-ov="${esc(o.key)}"><span class="grow">${esc(p ? propName(p) : o.key)}: ${esc(numText(o.default))} → <b>${esc(numText(o.value))}</b> ${esc(o.unitLabel || '')}</span><button class="btn sm ghost" type="button" data-fm-reset="${esc(o.key)}">${esc(t('Reset'))}</button></li>`;
}

function draw(root) {
  const id = root.dataset.mat, m = fm().get(id); if (!m) { root.innerHTML = ''; return; }
  const keys = ORDER.filter(k => m.props[k]).concat(Object.keys(m.props).filter(k => !ORDER.includes(k) && k !== 'Rs')), all = fm().overrides(), mine = all.filter(o => o.material === id), others = all.length - mine.length;
  const co = CLASS_ORIGIN[m.classOrigin] || CLASS_ORIGIN.assumption, simp = m.simplification ? L(m.simplification) : '', why = m.classReason ? L(m.classReason) : '', used = usedBy(id);
  const title = root._title || t('Analysis properties');
  root.innerHTML = `<h4>${esc(title)} <span class="fm-sim">${esc(t('simulated, assumed'))}</span></h4>
    <p>${esc(t('The numbers the analyses take for this material: not measurements and not product data. Each one says where it comes from.'))}</p>
    <div class="fm-cls" data-class="${esc(m.cls)}"><label for="fm-cls-${esc(id)}">${esc(t('Assumed class'))}</label>
      <select class="sel" id="fm-cls-${esc(id)}" data-fm-class ${m.alternatives.length < 2 ? 'disabled' : ''}>${m.alternatives.map(a => `<option value="${esc(a.id)}" ${a.id === m.cls ? 'selected' : ''}>${esc(L(a.label, a.id))}</option>`).join('')}</select>
      <span class="fm-chip fm-${m.classOrigin === 'override' ? 'data' : m.classOrigin === 'data' ? 'data' : 'assumption'}" data-class-origin="${esc(m.classOrigin)}" title="${esc(t(co[1]))}">${esc(t(co[0]))}</span></div>
    ${why ? `<div class="fm-why" data-why>${esc(why)}</div>` : ''}
    ${simp ? `<div class="fm-sec"><b>${esc(t('Simplification'))}</b><span class="fm-meta" data-simplification>${esc(simp)}</span></div>` : ''}
    <ul class="fm-rows">${keys.map(k => rowHtml(m, m.props[k])).join('')}</ul>
    <div class="fm-sec" data-overrides><b>${esc(t('What you changed'))}</b>${mine.length ? `<ul class="fm-ovs">${mine.map(ovHtml).join('')}</ul>` : `<span class="fm-meta">${esc(t('Nothing: the analyses use the values above.'))}</span>`}
      ${others ? `<span class="fm-meta">${esc(t('{n} more changed on other materials.', { n: others }))}</span>` : ''}</div>
    <p data-next>${esc(t('Changing a value changes the next run of the analyses (structure, thermal bridges); runs already made keep their values.'))}</p>
    ${used.length ? `<div class="fm-sec" data-usedby><b>${esc(t('Used by'))}</b><span class="fm-meta">${esc(used.join(', '))}</span></div>` : ''}
    <div class="fm-acts"><button class="btn sm" type="button" data-fm-reset-mat ${mine.length ? '' : 'disabled'}>${esc(t('Reset this material'))}</button>${all.length ? `<button class="btn sm" type="button" data-fm-reset-all>${esc(t('Reset all materials'))}</button>` : ''}
      <button class="btn sm" type="button" data-fm-open="structure">${esc(t('Open the structure analysis'))}</button><button class="btn sm" type="button" data-fm-open="bridges">${esc(t('Open the thermal bridges'))}</button></div>`;
}

function parse(x) { const s = String(x).trim().replace(',', '.'); return s === '' ? NaN : Number(s); }
function wire(root) {
  root.addEventListener('change', e => {
    const id = root.dataset.mat, x = e.target;
    if (x.matches('[data-fm-class]')) { try { fm().setClass(id, x.value); } catch (err) { app.notify && app.notify(String(err.message || err)); } return; }
    if (!x.matches('[data-fm-in]')) return;
    const key = x.dataset.fmIn, v = parse(x.value), err = root.querySelector(`[data-fm-err="${key}"]`);
    let msg = '';
    if (!Number.isFinite(v) || !(v > 0)) msg = t('Enter a positive number.'); else if (key === 'nu' && v >= 0.5) msg = t("Poisson's ratio must be below 0.5.");
    if (msg) { x.setAttribute('aria-invalid', 'true'); if (err) err.textContent = msg; return; }
    x.removeAttribute('aria-invalid'); if (err) err.textContent = '';
    try { fm().setValue(id, key, v); } catch (e2) { x.setAttribute('aria-invalid', 'true'); if (err) err.textContent = String(e2.message || e2); }
  });
  root.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || !root.contains(b)) return; const id = root.dataset.mat;
    try {
      if (b.dataset.fmReset) fm().setValue(id, b.dataset.fmReset, null);
      else if ('fmResetClass' in b.dataset) fm().setClass(id, null);
      else if ('fmResetMat' in b.dataset) { fm().setClass(id, null); for (const o of fm().overrides().filter(x => x.material === id)) fm().setValue(id, o.key, null); }
      else if ('fmResetAll' in b.dataset) fm().clearOverrides();
      else if (b.dataset.fmOpen) app.shell.openSide(b.dataset.fmOpen);
    } catch (err) { app.notify && app.notify(String(err.message || err)); }
  });
  let seen = false;
  const off = app.on('feamaterials', () => { if (root.isConnected) { seen = true; draw(root); } else if (seen) off(); });
}

// the block of one material, or null when it has no analysis class
export async function materialBlock(matId, o = {}) {
  await app.loadFeaMaterials(); css();
  if (!fm().get(matId)) return null;
  const root = document.createElement('section'); root.className = 'fm'; root.dataset.mat = matId; root.dataset.feaBlock = '1'; root.setAttribute('aria-label', t('Analysis properties'));
  if (o.title) root._title = o.title;
  draw(root); wire(root); return root;
}
export async function fillMaterialSlot(slot, matId) {
  if (!slot) return null;
  try { const n = await materialBlock(matId); if (!slot.isConnected) return null; if (n) { slot.replaceChildren(n); slot.hidden = false; return n; } slot.remove(); } catch (e) { console.warn('[building] the analysis properties did not load', e && e.message); slot.remove(); }
  return null;
}
// the materials of an element, the main one first
export async function materialsOfElement(elId) {
  const M = app.systems && app.systems.materials, e = M && M.byElement && M.byElement[elId], out = [];
  if (!e) return out;
  try { const u = app.loadMaterials ? await app.loadMaterials() : null, m = u && u.mainMaterial ? u.mainMaterial(elId) : null; if (m) out.push(m.id); } catch { /* the Materials module is not there */ }
  for (const id of e.materials || []) out.push(id);
  for (const bid of e.buildUps || []) { const bu = (M.buildUps || []).find(b => b.id === bid); if (bu) for (const l of bu.layers) out.push(l.material); }
  return out.filter((x, i, a) => x && a.indexOf(x) === i);
}
export async function fillElementSlot(slot, elId) {
  try {
    await app.loadFeaMaterials();
    const ids = (await materialsOfElement(elId)).filter(id => fm().get(id)); if (!ids.length || !slot.isConnected) { slot.remove(); return null; }
    const m = fm().get(ids[0]), n = await materialBlock(ids[0], { title: t('Analysis properties: {material}', { material: m.label }) });
    slot.replaceChildren(n); slot.hidden = false; slot.dataset.mat = ids[0]; return n;
  } catch (e) { console.warn('[building] the analysis properties did not load', e && e.message); slot.remove(); return null; }
}
