// Names the data owns, in the page's language: the display layer for what the IFC model and the services data call things.
// The house is a German IFC sample: its rooms, storeys and elements carry German model names ("Wohnen", "Innentuer-1", "EG-Fenster-4", "Wand-Ext-ERDG-1") and a few
// texts of the published data (frozen, not edited here) embed them ("Antenna outlet TV/SAT/radio, Wohnen, south wall"). The data's `labels` and its `i18n` tables
// give a name in en, es and de for nearly everything; this module covers what they do not:
//   modelText(s)   a text with the model's own names inside it, in the page language: a whole model name through the tables of the data (house elements,
//                  rooms, openings, structure), a numbered family by its rule (Innentuer-3, EG-Fenster-4, Sparren-12, Wand-Ext-ERDG-2, Dach-1),
//                  and the model's room, storey and part words inside a longer text. It is the last step of L() and dl() in i18n.js, so every name that
//                  comes from the data passes it; plain text without a model name is returned as it is.
//   modelName(s)   the same for a string that IS a model name (no word replacement outside the families and the exact names)
//   isModelName(s) whether a string is a model name this module knows (used by the check)
// The model's own spelling is never lost: the inspector has a "Name in the model" line, the search and the terminal take the original and the translated name,
// WebMCP tools keep `name` and add `displayName`. German is shown with its umlauts ("Innentür 1", "Büro") as the data's own German texts have them.
// To add a name: a word of the model goes into WORDS (en, es, de), a numbered family into FAMILIES; a name of the house itself needs nothing (the data's i18n tables
// have it). Never edit the published data.
import { app } from './app.js';

// [en, es, de] in the page language of each model word; capitalised as the start of a name
export const WORDS = {
  Wohnen: ['Living room', 'Salón', 'Wohnen'], Schlafzimmer: ['Bedroom', 'Dormitorio', 'Schlafzimmer'], Buero: ['Office', 'Despacho', 'Büro'], 'Büro': ['Office', 'Despacho', 'Büro'],
  Kueche: ['Kitchen', 'Cocina', 'Küche'], 'Küche': ['Kitchen', 'Cocina', 'Küche'], Bad: ['Bathroom', 'Baño', 'Bad'], Flur: ['Hall', 'Pasillo', 'Flur'], Galerie: ['Gallery', 'Galería', 'Galerie'],
  Gelaende: ['Site', 'Terreno', 'Gelände'], 'Gelände': ['Site', 'Terreno', 'Gelände'],
  Erdgeschoss: ['Ground floor', 'Planta baja', 'Erdgeschoss'], Dachgeschoss: ['Attic floor', 'Planta bajo cubierta', 'Dachgeschoss'], Obergeschoss: ['Upper floor', 'Planta alta', 'Obergeschoss'], Keller: ['Cellar', 'Sótano', 'Keller'],
  Haustuer: ['Front door', 'Puerta de entrada', 'Haustür'], Terrassentuer: ['Terrace sliding door', 'Puerta corredera de la terraza', 'Terrassen-Schiebetür'],
  Wendeltreppe: ['Spiral stair', 'Escalera de caracol', 'Wendeltreppe'], Bodenplatte: ['Ground slab', 'Solera de cimentación', 'Bodenplatte'], Geschossdecke: ['Upper floor slab', 'Forjado de planta alta', 'Geschossdecke'],
  Leichtbeton: ['lightweight concrete', 'hormigón ligero', 'Leichtbeton'], Hausanschlusskasten: ['grid connection box', 'caja general de protección', 'Hausanschlusskasten'],
  'Zählerschrank': ['meter cabinet', 'cuadro de contadores', 'Zählerschrank'], Haupterdungsschiene: ['main earthing bar', 'barra principal de tierra', 'Haupterdungsschiene'],
  Dachfenster: ['Roof window', 'Ventana de tejado', 'Dachfenster'], Unterzug: ['beam', 'viga', 'Unterzug'],
};
// numbered families: [pattern, [en, es, de] as a whole name, [en, es, de] inside a longer text]; $1.. are the pattern's groups. The short form leaves out what the
// text around it already says ("the kitchen window EG-Fenster-6" is "the kitchen window 6"): see modelText.
export const FAMILIES = [
  [/^EG-Fenster-(\d+)$/, ['Window $1, ground floor', 'Ventana $1, planta baja', 'Fenster $1, Erdgeschoss'], ['window $1', 'ventana $1', 'Fenster $1']],
  [/^OG-Fenster-(\d+)$/, ['Round window $1, gallery', 'Ventana circular $1, galería', 'Rundfenster $1, Galerie'], ['round window $1', 'ventana circular $1', 'Rundfenster $1']],
  [/^Innentuer-(\d+)$/, ['Interior door $1', 'Puerta interior $1', 'Innentür $1'], ['interior door $1', 'puerta interior $1', 'Innentür $1']],
  [/^Sparren-(\d+)$/, ['Rafter $1', 'Par $1', 'Sparren $1'], ['rafter $1', 'par $1', 'Sparren $1']],
  [/^Wand-Ext-ERDG-(\d+)$/, ['Exterior wall $1, ground floor', 'Muro exterior $1, planta baja', 'Außenwand $1, Erdgeschoss'], ['exterior wall $1 (ground floor)', 'muro exterior $1 (planta baja)', 'Außenwand $1 (Erdgeschoss)']],
  [/^Wand-Int-ERDG-(\d+)$/, ['Interior wall $1, ground floor', 'Muro interior $1, planta baja', 'Innenwand $1, Erdgeschoss'], ['interior wall $1 (ground floor)', 'muro interior $1 (planta baja)', 'Innenwand $1 (Erdgeschoss)']],
  [/^Wand-Ext-OG-(\d+)$/, ['Exterior wall $1, upper floor', 'Muro exterior $1, planta alta', 'Außenwand $1, Obergeschoss'], ['exterior wall $1 (upper floor)', 'muro exterior $1 (planta alta)', 'Außenwand $1 (Obergeschoss)']],
  [/^Dach-(\d+)$/, ['Roof plane $1', 'Faldón $1', 'Dachfläche $1'], ['roof plane $1', 'faldón $1', 'Dachfläche $1']],
  [/^Pfette-(\d+)-(\d+)$/, ['Purlin $1-$2', 'Correa $1-$2', 'Pfette $1-$2'], ['purlin $1-$2', 'correa $1-$2', 'Pfette $1-$2']],
  [/^Unterzug-(\d+)$/, ['Beam $1', 'Viga $1', 'Unterzug $1'], ['beam $1', 'viga $1', 'Unterzug $1']],
];
// a model name that is also an ordinary word (the ridge purlin is called "First"): translated only as a whole name, never inside a text
const WHOLE_ONLY = { First: ['Ridge purlin', 'Correa de cumbrera', 'Firstpfette'], 'Slab-1': ['Upper floor slab', 'Forjado de planta alta', 'Geschossdecke'] };
const IDX = { en: 0, es: 1, de: 2 };
const LANG = () => (app.i18n && app.i18n.lang) || 'en';

// the data's own names for model strings, built once the house and the services data are there: raw model name -> {en, es, de}
let built = null, builtKey = null;
function aliases() {
  const I = app.systems && app.systems.i18n, g = app.graph;
  if (!g || !I || !I.houseElements) return null;
  if (built && builtKey === I) return built;
  const map = new Map(), put = (raw, e) => { if (typeof raw === 'string' && raw && e && e.en && !map.has(raw) && !/^Dach-\d+$/.test(raw)) map.set(raw, e); };
  for (const n of g.nodes) put(n.l, n.k === 'Space' ? (I.rooms && I.rooms[n.n]) || I.houseElements[n.n] : I.houseElements[n.n]);
  for (const r of (app.systems.rooms || [])) put(r.label, r.labels);
  for (const o of (app.systems.openings || [])) put(o.label, o.labels);
  for (const s of (g.storeys || [])) put(s.l, I.storeys && I.storeys[String(g.storeys.indexOf(s))]);
  const st = app.systems.structure; for (const e of (st && st.elements) || []) put(e.name, e.labels);
  built = map; builtKey = I; cache.clear(); return map;
}

const lower = (w) => w.charAt(0).toLowerCase() + w.slice(1);
const ALL = Object.keys(WORDS).concat(Object.keys(WHOLE_ONLY).filter((k) => !/-/.test(k) && k !== 'First'));
const WORD_RE = new RegExp('(?<![\\p{L}\\d_-])(' + ALL.sort((a, b) => b.length - a.length).join('|') + ')(?![\\p{L}\\d_])', 'gu');
const FAM_RE = new RegExp('(?<![\\p{L}\\d_-])(?:' + FAMILIES.map((f) => f[0].source.replace(/^\^|\$$/g, '')).join('|') + ')(?![\\p{L}\\d_-])', 'gu');

export function modelName(s, lang = LANG()) {
  if (typeof s !== 'string' || !s) return s;
  const i = IDX[lang];
  const a = aliases(); const e = a && a.get(s); if (e && e[lang]) return e[lang];
  for (const f of FAMILIES) { const m = f[0].exec(s); if (m) return f[1][i].replace(/\$(\d)/g, (x, k) => m[+k]); }
  if (WHOLE_ONLY[s]) return WHOLE_ONLY[s][i];
  const w = WORDS[s]; if (w) return w[i];
  return s;
}
export const isModelName = (s) => modelName(s, 'en') !== s || modelName(s, 'de') !== s;

const cache = new Map();
export function modelText(s, lang = LANG()) {
  if (typeof s !== 'string' || s.length < 3) return s;
  const key = lang + '\u0001' + s; aliases(); let o = cache.get(key); if (o !== undefined) return o;
  o = s;
  const i = IDX[lang];
  const whole = modelName(s, lang);
  if (whole !== s) o = whole;
  else {
    o = s.replace(FAM_RE, (m, ...r) => {
      const at = r[r.length - 2], f = FAMILIES.find((x) => x[0].test(m)); if (!f) return m;
      const g = f[0].exec(m);
      let v = f[2][i].replace(/\$(\d)/g, (x, k) => g[+k]);
      // the text already names the thing: "rafter Sparren-7" is "rafter 7", not "rafter rafter 7"
      const noun = v.split(' ')[0], before = s.slice(Math.max(0, at - noun.length - 1), at);
      if (before.toLowerCase() === noun.toLowerCase() + ' ') v = v.slice(noun.length + 1);
      return v;
    });
    if (lang === 'en') o = o.replace(/roof plane (\d+) roof plane/g, 'roof plane $1').replace(/ridge purlin \(First\)/g, 'ridge purlin');
    if (lang !== 'en') o = o.replace(/azimuth (-?[\d.]+) deg, tilt (-?[\d.]+) deg/g, (m, a, b) => (lang === 'es' ? 'azimut ' + a.replace('.', ',') + ' °, inclinación ' + b.replace('.', ',') + ' °' : 'Azimut ' + a.replace('.', ',') + ' °, Neigung ' + b.replace('.', ',') + ' °'));
    o = o.replace(WORD_RE, (m, w, at) => {
      const v = WORDS[w][i], prev = o.slice(Math.max(0, at - 2), at);
      // in the middle of a sentence the English and Spanish names of a room are lower case, as the data's own texts write them ("Socket, hall, wall to office")
      return lang !== 'de' && /[a-zñáéíóú,] $/i.test(prev) && !/^[A-Z]{2}/.test(v) && !/zone $/i.test(o.slice(Math.max(0, at - 6), at)) ? lower(v) : v;
    });
  }
  if (cache.size > 4000) cache.clear();
  cache.set(key, o);
  return o;
}
