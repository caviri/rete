// Shared by check_building_names.mjs and its inventory: the names the FZK-Haus data owns and the detector built from them.
// The published data (house, services, weather, land) is read from data.graphplaza.com (or the FZK_*_DIR folders of _fzk_data.mjs).
//   sourceTokens()   the German words of the model: every word of a raw `label` / `name` / model id of the data that the data's own English text does not use
//   inventory()      every distinct data-originated name with where it comes from and which languages the data holds
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { SYSTEMS_NAME, WEATHER_NAME, LAND_NAME, SYSTEMS_DIR, WEATHER_DIR, LAND_DIR } from "./_fzk_data.mjs";

const BASE = "https://data.graphplaza.com/cad/";
async function load(name, dir) {
  if (dir) return JSON.parse(await readFile(join(dir, name + ".json"), "utf8"));
  const r = await fetch(BASE + name + ".json"); if (!r.ok) throw new Error(name + " " + r.status);
  return r.json();
}
export async function loadData() {
  const [house, sys, weather, land] = await Promise.all([load("fzk-viewer", ""), load(SYSTEMS_NAME, SYSTEMS_DIR), load(WEATHER_NAME, WEATHER_DIR), load(LAND_NAME, LAND_DIR)]);
  return { house, sys, weather, land };
}
const words = (s) => String(s).split(/[^\p{L}]+/u).filter((w) => w.length >= 3);

// every string of the data under a key `en` (the data's English text), as a set of lower-case words, plus the English words of the page's own t() literals
async function englishWords(data, docsDir) {
  const en = new Set();
  const walk = (o, inEn) => { if (o == null) return; if (typeof o === "string") { if (inEn) for (const w of words(o)) en.add(w.toLowerCase()); return; } if (typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, inEn || k === "en"); };
  for (const d of [data.sys, data.land, data.weather]) walk(d, false);
  if (docsDir) for (const f of (await readdir(docsDir)).filter((x) => x.endsWith(".js"))) {
    const src = await readFile(join(docsDir, f), "utf8");
    for (const m of src.matchAll(/(?<![\w.$])t\(\s*'((?:[^'\\\n]|\\.){3,})'/g)) for (const w of words(m[1])) en.add(w.toLowerCase());
  }
  return en;
}

// [{ raw, en, es, de, where }] every raw model name of the data next to the language texts it has
export function collect(data) {
  const out = [];
  const add = (raw, labels, where) => { if (typeof raw === "string" && raw) out.push({ raw, en: labels && labels.en, es: labels && labels.es, de: labels && labels.de, where }); };
  const walk = (o, path) => {
    if (Array.isArray(o)) { o.forEach((x) => walk(x, path + "[]")); return; }
    if (!o || typeof o !== "object") return;
    const hasL = o.labels && typeof o.labels === "object" && "en" in o.labels;
    if (typeof o.label === "string") add(o.label, hasL ? o.labels : null, path);
    else if (typeof o.name === "string" && path !== "i18n") add(o.name, hasL ? o.labels : null, path);
    for (const [k, v] of Object.entries(o)) walk(v, path + "." + k);
  };
  for (const [k, d] of Object.entries({ sys: data.sys, land: data.land, weather: data.weather })) { const c = { ...d }; delete c.i18n; walk(c, k); }
  for (const n of data.house.nodes) out.push({ raw: n.l, en: (data.sys.i18n.houseElements[n.n] || {}).en, es: (data.sys.i18n.houseElements[n.n] || {}).es, de: (data.sys.i18n.houseElements[n.n] || {}).de, where: "house.nodes[" + n.c + "]" });
  for (const s of data.house.storeys) out.push({ raw: s.l, where: "house.storeys" });
  return out;
}

// The German words of the model: the words of the house elements' own names, the rooms, storeys, openings and the other model ids (everything the data
// keeps as one raw string with a translation beside it), plus the words of a raw services label that the data's own English text of that label does not use.
// Words that are also ordinary English (the page's own t() literals, the data's English texts) are not tokens, except when they are the model's own words.
export async function sourceTokens(data, docsDir) {
  const en = await englishWords(data, docsDir), all = collect(data), tok = new Map();
  const put = (w, raw) => { const lw = w.toLowerCase(); (tok.get(lw) || tok.set(lw, new Set()).get(lw)).add(raw); };
  const modelWords = new Set();
  for (const e of all) if (/^house|rooms[]|openings|storeys|thermal.zones|roundWindows|site|air.rooms|acoustics.rooms/.test(e.where)) for (const w of words(e.raw)) modelWords.add(w.toLowerCase());
  for (const w of modelWords) en.delete(w);
  for (const e of all) {
    const own = new Set(words(e.en || "").map((w) => w.toLowerCase()));
    for (const w of words(e.raw)) { const lw = w.toLowerCase(); if (modelWords.has(lw) || (!own.has(lw) && !en.has(lw))) put(w, e.raw); }
  }
  return tok;
}

// the raw model names that a language must not show whole (the house elements, rooms, storeys, openings, and the services' raw labels that differ from their English text)
export function rawNames(data) {
  const set = new Map();
  for (const e of collect(data)) {
    if (e.raw.length < 5 || /^\d/.test(e.raw)) continue;
    if (e.en && e.en === e.raw) continue;
    if (!/(^|[^p{L}])(Flur|Buero|Bad|Schlafzimmer|Wohnen|Küche|Galerie|Gelaende|Haustuer|Terrassentuer|Innentuer|Wendeltreppe|Bodenplatte|Sparren|Wand|Dach|Fenster|Pfette|Unterzug|Hausanschlusskasten|Zählerschrank|Haupterdungsschiene|Erdgeschoss|Dachgeschoss)([^p{L}]|$)/u.test(e.raw)) continue;   // only names that hold a German word of the model
    set.set(e.raw, e);
  }
  return set;
}
