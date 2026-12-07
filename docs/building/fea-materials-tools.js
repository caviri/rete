// The page-start part of the material analysis properties (README "Material analysis properties"): small, loads nothing.
//   - the inspector block: an info provider (app.registerInfo) that answers with an empty slot and fills it from fea-materials-ui.js when an element with a material is shown
//   - the WebMCP tools get_material_properties and set_material_property, added once the page's tools are wired (fea-materials.js loads only when one is called)
// initFeaMaterialsBoot() is called by shell-init.js. Strings of the block: i18n/feamaterials.js.
import { app } from './app.js';

let booted = false;
const obj = (properties, required) => ({ type: 'object', properties: properties || {}, required: required || [], additionalProperties: false });
const round = (v, d = 6) => (typeof v === 'number' && Number.isFinite(v) ? +v.toPrecision(d) : v);

// ---------- the inspector ----------
function infoFor(thing) {
  if (!thing || (thing.kind !== 'element' && thing.kind !== 'pickable') || typeof thing.id !== 'string') return null;
  const M = app.systems && app.systems.materials; if (!M || !M.byElement || !M.byElement[thing.id]) return null;
  const slot = document.createElement('div'); slot.className = 'fm-slot'; slot.hidden = true; slot.dataset.feaSlot = thing.id;
  import('./fea-materials-ui.js').then(u => u.fillElementSlot(slot, thing.id)).catch(e => { console.warn('[building] the analysis properties did not load', e && e.message); slot.remove(); });
  return slot;
}

// ---------- the tools ----------
async function load() { return app.loadFeaMaterials(); }
const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
function resolve(fm, q) {
  const all = fm.list(), want = fold(q).trim(); if (!want) throw new Error('Which material? Give an id or a name; call get_material_properties without arguments to list them.');
  const hit = all.find(m => fold(m.id) === want || fold(m.id) === 'mat-' + want) || all.find(m => Object.values(m.labels || {}).some(l => fold(l) === want))
    || all.find(m => fold(m.id).includes(want) || Object.values(m.labels || {}).some(l => fold(l).includes(want)));
  if (!hit) throw new Error('No material "' + q + '" has an analysis class. Materials: ' + all.map(m => m.id).join(', ') + '.');
  return hit;
}
function describe(fm, m) {
  const ov = fm.overrides().filter(o => o.material === m.id).map(o => ({ kind: o.kind, property: o.key, default: o.kind === 'class' ? o.default : round(o.default), value: o.kind === 'class' ? o.value : round(o.value), unit: o.unitLabel || o.unit || '' }));
  return {
    id: m.id, label: m.label, simulated: true, note: 'Assumed and typical values for illustration; not measurements, not product data, not a design check.',
    class: { id: m.cls, label: m.clsLabel && (m.clsLabel.en || m.cls), origin: m.classOrigin, default: m.classDefault, reason: m.classReason && m.classReason.en, alternatives: m.alternatives.map(a => a.id) },
    simplification: m.simplification && m.simplification.en,
    properties: Object.values(m.props).map(p => ({ key: p.key, value: round(p.value), unit: p.unitLabel, origin: p.origin, source: p.origin === 'standard' ? p.source : (p.dataSource || undefined), default: p.overridden ? round(p.default) : undefined, overridden: p.overridden, note: p.note && p.note.en })),
    overrides: ov,
    ranUsingThese: 'A change applies to the next run of the analyses; runs already made keep their values.',
  };
}
export function feaMaterialsTools() {
  return [
    { name: 'get_material_properties', annotations: { readOnlyHint: true },
      description: 'The analysis properties of a material of the house (SIMULATED and assumed, not measured): the assumed class (with the reason and whether the data names it or it is an assumption), E, G, nu, density, conductivity, specific heat, strengths with value, unit and origin (data, standard value with its source, typical, assumption, derived), the stated simplification, the other classes one can choose and the overrides made. Without arguments it lists every material that has an analysis class.',
      inputSchema: obj({ material: { type: 'string', description: 'A material id (mat-concrete-rc-c25-30) or a name (concrete, timber).' } }),
      execute: async a => {
        const fm = await load();
        if (!a || !a.material) return { simulated: true, materials: fm.list().map(m => ({ id: m.id, label: m.label, class: m.cls, classOrigin: m.classOrigin, E_MPa: m.E == null ? null : round(m.E / 1e6), nu: m.nu, overrides: fm.overrides().filter(o => o.material === m.id).length })), classes: fm.classes().map(c => c.id), totalOverrides: fm.overrides().length };
        return describe(fm, resolve(fm, a.material));
      } },
    { name: 'set_material_property',
      description: 'Change one analysis property of a material (an override, recorded in the analysis graph as an an:Override with the default and the new value; the next run of the analyses reads it, runs already made keep their values), or choose another class of the table, or reset. Give property and value (in the unit get_material_properties shows, e.g. E in MPa), or class (a class id from get_material_properties), or reset: true with a property to reset it (without a property: the whole material). Values must be positive and finite.',
      inputSchema: obj({ material: { type: 'string' }, property: { type: 'string', description: 'E, G, nu, rho, lambda, cp, ks, kE, fk, fc, ft, fv or E90, as get_material_properties lists them for the material.' }, value: { type: 'number', exclusiveMinimum: 0 }, class: { type: 'string' }, reset: { type: 'boolean' } }, ['material']),
      execute: async a => {
        const fm = await load(), m = resolve(fm, a.material);
        if (a.reset) { if (a.property) fm.setValue(m.id, String(a.property), null); else { fm.setClass(m.id, null); for (const o of fm.overrides().filter(x => x.material === m.id)) fm.setValue(m.id, o.key, null); } }
        else if (a.class != null) fm.setClass(m.id, String(a.class));
        else if (a.property != null) { if (!(typeof a.value === 'number' && a.value > 0 && Number.isFinite(a.value))) throw new Error('Give a positive finite value for ' + a.property + ' (in the unit get_material_properties shows).'); fm.setValue(m.id, String(a.property), a.value); }
        else throw new Error('Nothing to do: give property and value, class, or reset.');
        return describe(fm, fm.get(m.id));
      } },
  ];
}

export function initFeaMaterialsBoot() {
  if (booted) return; booted = true;
  if (app.registerInfo) app.registerInfo(infoFor);
  let done = false;
  const go = () => { if (done) return; done = true; document.removeEventListener('rete:webmcp', go); import('./webmcp.js').then(W => W.addTools(feaMaterialsTools())).catch(e => console.warn('[building] the material analysis tools did not register', e && e.message)); };
  if (window.reteBuildingTools) go(); else document.addEventListener('rete:webmcp', go);
}
