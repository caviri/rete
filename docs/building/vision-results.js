// Two vision modes that paint the result of an analysis pane on the house: Wind (the mean pressure coefficient of the outside face of each element, from app.wind) and Structure (the
// utilisation of each element from the last run of app.fea). Both only register themselves with vision.js registerMode; they solve nothing and own no palette code:
//   Wind       the RdBu map and the range of the Wind pane (wind-colors.js lut('cp'), wind-view.js CP_RANGE): blue is suction, red is pressure. SIMULATED. The pane draws the pressure on small
//              pieces of the surface; here the value of a texel is the mean over the outside face of its element (wind-surface.js `elements`), so a facade wall is one colour
//   Structure  the cividis-like map of the structure view (fea-view.js SEQ): utilisation = stress / characteristic strength, the larger of the member or slab entity that idealises the
//              element in the set the 3D result view shows (else the characteristic combination). An element the model does not idealise as a member or a slab (a window, a masonry wall
//              that only carries load as a line support) has no value: it is the "not modelled" grey. SIMULATED, an indicator, not a code check
// Each is available only while its result exists (vision-sources.js); the chip is disabled with a hint to run it first. `load()` imports the pane's own module on first use.
import { app } from './app.js';
import { t, fmtNum } from './i18n.js';
import { lut } from './wind-colors.js';
import { registerMode } from './vision.js';
import { describe } from './vision-modes.js';
import { windReady, structureRun, windWhy, structureWhy } from './vision-sources.js';

const nf = (v, d = 0) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
const stronger = (m, base) => (base[0] < 0.99 ? [0.55, 1] : base);   // an outside face or an element with a value is drawn fainter than a floor but readable

// ---------- wind ----------
let cpRange = [-0.9, 0.9], cpOf = new Map(), qH = null;
const wind = {
  id: 'wind', label: () => t('Wind'), title: () => t('Wind: pressure coefficient'), tag: 'simulated', unit: () => 'Cp',
  available: () => (windReady() ? true : windWhy()),
  availabilityEvents: ['wind'],
  events: ['wind'],
  load: async () => { const m = await import('./wind-view.js'); cpRange = m.CP_RANGE.slice(); },
  range: { auto: false, fixed: () => cpRange.slice() },
  ramp: x => lut('cp', x),
  noData: () => t('not evaluated'),
  prepare: () => {
    cpOf = new Map(); qH = null;
    const ev = app.wind && app.wind.evaluation ? app.wind.evaluation() : null; if (!ev) return;
    qH = ev.qH; for (const e of ev.elements || []) if (Number.isFinite(e.meanCp)) cpOf.set(e.id, e.meanCp);
  },
  valueOf: m => (m.kind === 'surface' && m.face === 'out' && cpOf.has(m.element) ? cpOf.get(m.element) : null),
  classOf: (m, base) => (m.kind === 'surface' && m.face === 'out' && cpOf.has(m.element) ? stronger(m, base) : base),
  format: (v, tick) => (v == null ? '--' : (tick ? '' : 'Cp ') + nf(v, tick ? 1 : 2) + (!tick && qH ? ' · ' + nf(v * qH, 1) + ' Pa' : '')),
  describe,
  ticks: rg => [-0.9, -0.6, -0.3, 0, 0.3, 0.6, 0.9].filter(v => v >= rg[0] - 1e-9 && v <= rg[1] + 1e-9).map(v => ({ v, text: nf(v, 1) })),
  rooms: () => { try { const r = app.wind.results(); return (r.facades || []).concat(r.roofPlanes || []).map(g => ({ id: g.key, name: g.label, value: g.meanCp, text: 'Cp ' + nf(g.meanCp, 2) + ' · ' + nf(g.meanPressurePa, 1) + ' Pa' })); } catch { return []; } },
  note: () => t('Simulated: a coarse lattice Boltzmann run of the wind round the house (Wind pane), the mean pressure coefficient Cp of the outside face of each element. Blue is suction, red is pressure. Not a measurement and not a wind engineering assessment.'),
};

// ---------- structure ----------
let SEQ = ['#00204d', '#ffea46'], util = new Map(), utilMax = 1, setLabel = '';
const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const seqRamp = x => { const p = SEQ.map(hexRgb), f = Math.min(1, Math.max(0, x)) * (p.length - 1), i = Math.min(p.length - 2, Math.floor(f)), k = f - i, a = p[i], b = p[i + 1]; return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]; };
function chosenSet(run) {
  const sets = app.fea.sets(run), shown = app.feaView && app.feaView.state && app.feaView.state().setId;
  return sets.find(s => String(s.id) === String(shown)) || sets.find(s => s.id === 'char') || sets[0] || null;
}
const structure = {
  id: 'structure', label: () => t('Structure'), title: () => t('Structure: utilisation'), tag: 'simulated', unit: () => '%',
  available: () => (structureRun() ? true : structureWhy()),
  availabilityEvents: ['fea'],
  events: ['fea'],
  load: async () => { const m = await import('./fea-view.js'); SEQ = m.SEQ.slice(); },
  range: { auto: false, fixed: () => [0, utilMax] },
  ramp: seqRamp,
  noData: () => t('not idealised'),
  prepare: () => {
    util = new Map(); utilMax = 0.1; setLabel = '';
    const run = structureRun(); if (!run) return; const set = chosenSet(run); if (!set) return;
    setLabel = String(set.label || set.id);
    const sm = app.fea.summary(set.id, run); if (!sm) return;
    for (const x of [...sm.members, ...sm.plates]) {
      if (!Number.isFinite(x.utilisation)) continue;
      for (const e of x.elements || []) { util.set(e, Math.max(util.get(e) || 0, x.utilisation)); utilMax = Math.max(utilMax, util.get(e)); }
    }
    utilMax = Math.ceil(utilMax * 20) / 20;   // a step of 5 %
  },
  valueOf: m => (m.kind === 'surface' && util.has(m.element) ? util.get(m.element) : m.kind === 'thing' && util.has(m.thing) ? util.get(m.thing) : null),
  classOf: (m, base) => ((m.kind === 'surface' && util.has(m.element)) || (m.kind === 'element' && util.has(m.element)) ? stronger(m, base) : base),
  elementValue: id => (util.has(id) ? util.get(id) : null),   // a rafter, a purlin or a beam (no thermal surface: vision.js gives it a texel of its own) and the pieces of the cellar (vision-extras.js)
  format: (v, tick) => (v == null ? '--' : nf(v * 100, 0) + (tick ? '' : ' %')),
  describe,
  ticks: rg => [0, 0.25, 0.5, 0.75, 1].map(f => ({ v: rg[0] + f * (rg[1] - rg[0]), text: nf((rg[0] + f * (rg[1] - rg[0])) * 100, 0) })),
  rooms: () => { const run = structureRun(); if (!run) return []; try { const set = chosenSet(run), sm = app.fea.summary(set.id, run); return [...sm.members, ...sm.plates].filter(x => Number.isFinite(x.utilisation)).sort((a, b) => b.utilisation - a.utilisation).slice(0, 12).map(x => ({ id: x.id, name: x.label, value: +(x.utilisation * 100).toFixed(1), text: nf(x.utilisation * 100, 0) + ' %' })); } catch { return []; } },
  note: () => t('Simulated: the utilisation (stress over characteristic strength) of the last structural run, load set {set}, an indicator and not a code check. Elements the model does not idealise as a member or a slab have no value.', { set: setLabel }),
};

export function registerResultModes() { for (const d of [wind, structure]) registerMode(d); }
export { wind, structure };
