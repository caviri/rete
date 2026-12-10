// The interface language: English, Spanish or German.
//   t('Open SPARQL')                 the English text is the key; without a translation it is shown as it is
//   placeholders: a key like '{n} elements' with { n: 12 } as the second argument; they are filled after the lookup
//   dl('systems', 'heating')         a display name owned by the data (app.systems.i18n[table][id])
//                                    (houseElements: the 2026-11-30 data has every house element)
//   L(thing)                         a thing's own name: thing.labels[lang], else thing.label
// The translations are in i18n/*.js, one file per group of modules, each `export default { es: {...}, de: {...} }`.
// They are fetched only when the language is not English, and before any module that imports this one runs.
// Changing the language reloads the page (setLang): every module draws its text once, at start.
// What is never translated: ids, state values used in logic, SPARQL, IRIs, WebMCP tool names and descriptions.
import { app } from './app.js';
import { modelText } from './names.js';

export const LANGS = [['en', 'English'], ['es', 'Español'], ['de', 'Deutsch']];
const KEY = 'reteBuilding.lang';
const known = l => LANGS.some(x => x[0] === l);

function pick() {
  try { const q = new URLSearchParams(location.search).get('lang'); if (known(q)) return q; } catch { /* no location */ }
  try { const s = localStorage.getItem(KEY); if (known(s)) return s; } catch { /* no storage */ }
  const n = String((typeof navigator !== 'undefined' && navigator.language) || 'en').slice(0, 2).toLowerCase();
  return known(n) ? n : 'en';
}
export const lang = pick();
export const locale = { en: 'en-GB', es: 'es-ES', de: 'de-DE' }[lang];
if (typeof document !== 'undefined') document.documentElement.lang = lang;

const dict = {};
export const missing = new Set();   // English texts asked for in another language and not found (for the check)
const PACKS = ['shell', 'panels', 'view', 'scene', 'interact', 'energy', 'weather', 'minimap', 'features', 'tools', 'terminal', 'scenarios', 'materials', 'session', 'photos', 'year', 'signals', 'pool', 'clouds', 'roofwindow', 'facade', 'land', 'extras', 'trees', 'gas', 'conduits', 'tour', 'kit', 'basement', 'pooldrain', 'cellar', 'reservoir', 'air', 'acoustics', 'topics', 'names', 'analysis', 'wind', 'structure', 'bridges', 'equations', 'fearun', 'feamaterials', 'vision', 'brick'];
if (lang !== 'en') {
  const mods = await Promise.all(PACKS.map(p => import(`./i18n/${p}.js`).catch(e => { console.warn('i18n: ' + p + ' did not load', e); return null; })));
  for (const m of mods) if (m && m.default && m.default[lang]) Object.assign(dict, m.default[lang]);
}

export function t(s, vars) {
  let o = s;
  if (lang !== 'en') { const x = dict[s]; if (x != null) o = x; else if (s) missing.add(s); }
  if (vars) o = String(o).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  return o;
}
export const has = s => lang === 'en' || dict[s] != null;

// a { en, es, de } object, or a thing that carries one as `labels`
// Search words that mean the same thing as the page's word (lower case): "enchufe" finds the sockets ("toma de corriente"), a search for the old word still finds
// what the data calls by it. searchVariants('enchufe') -> ['enchufe', 'toma de corriente']
const SYN = {
  es: [['enchufe', 'toma de corriente'], ['enchufe', 'toma'], ['magnetotérmico', 'automático'], ['magnetotermico', 'automático'], ['automático', 'magnetotérmico'], ['automatico', 'automático'], ['diferencial', 'rcd'], ['llave de paso', 'válvula'], ['grifo', 'toma de agua']],
  de: [['stecker', 'steckdose'], ['dose', 'steckdose'], ['sicherung', 'leitungsschutzschalter'], ['ls-schalter', 'leitungsschutzschalter'], ['fi-schalter', 'fi-schutzschalter'], ['fi', 'fi-schutzschalter'], ['tuer', 'tür'], ['tür', 'tuer'], ['fenster', 'fenster'], ['lampe', 'leuchte']],
};
export function searchVariants(q) { const out = new Set([q]); for (const [a, b] of SYN[lang] || []) if (q.includes(a)) out.add(q.replace(a, b)); return [...out]; }
export function L(x, fallback) {
  if (x == null) return fallback ?? '';
  if (typeof x === 'string') return modelText(x, lang);
  const o = x.labels || x;
  return modelText(o[lang] ?? o.en ?? x.label ?? fallback ?? "", lang);   // names.js: the model's own words inside a data text come out in the language
}
// a display name from the data's tables: systems, nodeTypes, roles, surfaceKinds, boundaryKinds, stateValues, levels,
// stateVariables, units, rooms, storeys, ifcClasses, houseElements
export function dl(table, id, fallback) {
  const tb = app.systems && app.systems.i18n && app.systems.i18n[table], e = tb && tb[id];
  if (e == null) return modelText(fallback ?? String(id ?? ''), lang);
  return modelText(typeof e === "string" ? e : (e[lang] ?? e.en ?? fallback ?? String(id)), lang);
}

// static markup: data-i18n (text), data-i18n-title, data-i18n-aria (aria-label), data-i18n-ph (placeholder).
// The attribute's value is the English text; an empty data-i18n takes the element's own text.
export function applyStatic(root = document) {
  if (lang === 'en') return;
  root.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n || el.textContent.trim()); });
  for (const [d, a] of [['i18nTitle', 'title'], ['i18nAria', 'aria-label'], ['i18nPh', 'placeholder']])
    root.querySelectorAll('[data-' + d.replace(/[A-Z]/g, c => '-' + c.toLowerCase()) + ']').forEach(el => { el.setAttribute(a, t(el.dataset[d] || el.getAttribute(a) || '')); });
}

export const fmtDate = (d, opts) => new Intl.DateTimeFormat(locale, opts || { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
export const fmtNum = (v, opts) => new Intl.NumberFormat(locale, opts).format(v);

// Save the choice and reload. `url` lets the caller keep the view (a shareable link); `lang` in it wins over the saved one.
export function setLang(l, url) {
  if (!known(l) || l === lang) return false;
  try { localStorage.setItem(KEY, l); } catch { /* private window */ }
  const u = new URL(url || location.href); u.searchParams.delete('lang');
  // a URL that differs only in its #fragment is a same-document navigation: the page would not reload
  if (u.origin + u.pathname + u.search === location.origin + location.pathname + location.search) { try { history.replaceState(null, '', u); } catch { /* sandboxed */ } location.reload(); }
  else location.replace(u);
  return true;
}

app.i18n = { lang, locale, LANGS, t, L, dl, has, missing, setLang, applyStatic, modelText };
