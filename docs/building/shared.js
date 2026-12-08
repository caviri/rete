// Small helpers the shell modules share: escaping, IRI prefixes, units, the saved UI state.
import { app } from './app.js';
import { t, L, dl, lang, fmtNum } from './i18n.js';

// a number with a fixed count of decimals: as toFixed in English, in the language's own format otherwise
export const nf = (v, d = 1) => (lang === 'en' ? (+v).toFixed(d) : fmtNum(+v, { minimumFractionDigits: d, maximumFractionDigits: d }));
// the same for a number in exponent form (1.2e-10): the decimal separator of the language
export const nx = (v, d = 1) => (lang === 'en' ? (+v).toExponential(d) : (+v).toExponential(d).replace('.', ','));
// a display name from the data's tables, in the page language (English too: the data has an English name for what the model names in German)
export const dn = (table, id, fallback) => dl(table, id, fallback);
// the state values the shell knows by name (doors, windows, devices); a value it does not know is shown as it is
export const stateName = s => dn('stateValues', s, { open: t('open'), closed: t('closed'), tilted: t('tilted'), on: t('on'), off: t('off') }[s] || s);
// a thing of the data (a scenario, a device) by its own name: its labels[lang]
export const Lx = x => L(x);
// the reset scopes
export const scopeName = s => ({ view: t('view'), states: t('states'), time: t('time'), simulation: t('simulation'), all: t('all') }[s] || s);

export const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export const $ = id => document.getElementById(id);

export const PREFIXES = {
  'https://w3id.org/rete/cad/fzk-haus/sys/': 's', 'https://w3id.org/rete/cad/fzk-haus/': 'fzk', 'https://w3id.org/rete/cad/sys#': 'sys', 'https://w3id.org/rete/cad#': 'cad',
  'https://w3id.org/bot#': 'bot', 'https://brickschema.org/schema/Brick#': 'brick', 'https://w3id.org/rete/geo3#': 'geo3', 'https://w3id.org/rete/geo3/function/': 'geof3',
  'http://www.opengis.net/ont/geosparql#': 'geo', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#': 'rdf', 'http://www.w3.org/2000/01/rdf-schema#': 'rdfs', 'http://www.w3.org/2001/XMLSchema#': 'xsd',
  'http://www.w3.org/2002/07/owl#': 'owl', 'http://www.w3.org/ns/sosa/': 'sosa', 'http://qudt.org/schema/qudt/': 'qudt', 'http://qudt.org/vocab/unit/': 'unit', 'http://qudt.org/vocab/quantitykind/': 'qk',
  'http://www.w3.org/ns/shacl#': 'sh', 'https://w3id.org/rete/cad/session#': 'ses', 'https://w3id.org/rete/cad/fzk-haus/ses/': 'sx', 'http://www.w3.org/ns/prov#': 'prov',
};
const PFX = Object.entries(PREFIXES).sort((a, b) => b[0].length - a[0].length);
export function shortIri(iri) {
  const s = String(iri); for (const [ns, p] of PFX) if (s.startsWith(ns) && s.length > ns.length) return p + ':' + s.slice(ns.length);
  return s;
}
// an N-Triples term -> short display text
export function shortTerm(t) {
  t = String(t ?? '');
  if (t[0] === '<') return shortIri(t.slice(1, -1));
  const m = t.match(/^"([\s\S]*)"(?:@([\w-]+)|\^\^<(.*)>)?$/);
  if (m) return m[1] + (m[2] ? ' @' + m[2] : m[3] && !/XMLSchema#(string|integer|decimal|double)$/.test(m[3]) ? ' ^' + shortIri(m[3]) : '');
  return t;
}
export const prefixLines = text => { const used = []; for (const [ns, p] of Object.entries(PREFIXES)) if (new RegExp('(^|[^\\w])' + p + ':').test(text) && !new RegExp('PREFIX\\s+' + p + ':', 'i').test(text)) used.push(`PREFIX ${p}: <${ns}>`); return used; };

// ---- the saved UI state ----
const KEY = 'reteBuilding.ui.v1';
export const DEFAULTS = { side: 'explore', sideW: 296, insp: false, inspW: 330, botOpen: false, botH: 340, botTab: 'console', botMax: false, theme: 'dark', density: 'compact', units: 'metric', inspClosed: false,
  dock: 'bottom', dockW: 380,   // where the bottom panel sits ('bottom' | 'right') and its width when on the right
  zen: null };                  // "focus the viewport": what was open before ({side, insp, bot}), null when not focused
export const ui = { ...DEFAULTS };
try { Object.assign(ui, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { /* no storage */ }
let st = 0;
export function saveUi() { clearTimeout(st); st = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(ui)); } catch { /* private window */ } }, 150); }

// ---- units: values stay metric inside, these format for display ----
export const fmt = {
  len: m => (ui.units === 'imperial' ? nf(m * 3.28084, 1) + ' ft' : nf(m, 2) + ' m'),
  area: m2 => (ui.units === 'imperial' ? nf(m2 * 10.7639, 0) + ' ft²' : nf(m2, 1) + ' m²'),
  temp: c => (ui.units === 'imperial' ? nf(c * 9 / 5 + 32, 1) + ' °F' : nf(c, 1) + ' °C'),
  num: (v, d = 2) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : nf(v, d)) : String(v)),
};
export const isNarrow = () => matchMedia('(max-width:640px)').matches;
export const isMedium = () => matchMedia('(max-width:900px)').matches;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
// The rectangle (client px) of the 3D view, for walk and fly: the touch zones (stick, look) are measured in it and a pointer outside it is not theirs.
// viewport.js makes canvas.getBoundingClientRect() answer with the 3D pane's rectangle in the four-view layout (the whole canvas in the single one),
// so this is that call; it is one place to change if that ever stops being true.
export const rect3d = canvas => canvas.getBoundingClientRect();
// a feature of the other agent's rendering API, or null: has('viewport.setLayout')
export function api(path) {
  let o = app; for (const k of path.split('.')) { if (o == null) return null; o = o[k]; }
  return typeof o === 'function' ? o : (o === undefined ? null : o);
}
export const has = path => { let o = app; const ks = path.split('.'); for (const k of ks) { if (o == null) return false; o = o[k]; } return typeof o === 'function'; };
