// FZK-Haus translation audit: finds text of the page's OWN interface that is in the wrong language, in English, Spanish and German.
// Names that come from the model and the data (rooms, elements, storeys, materials, device labels) are not this check's business:
// they are excluded through the names of the house graph and, when present, tests/gate/.cache/tr-names-inventory.json.
//
// Static part (no browser, Node 18 safe; `--static` runs only this part, `--write` writes the findings):
//   S1  a literal passed to t() that lacks an es or de text
//   S2  a pack key that is no t() literal and no known label of the page (orphan), by pack
//   S3  a translation equal to its English source, unless the word is legitimately the same (SAME below)
//   S4  the same key in two packs with different translations
//   S5  user-facing literals that never go through t(): .textContent / .title / .placeholder / setAttribute('aria-label'...) / toast and
//       status helpers / label: title: text: hint: detail: options / >Text< inside a template; a literal that is a pack key is covered
//       (the consumer translates it), so only literals nobody translates are reported (the list UNTRANSLATED_OK holds the justified ones)
//   S6  in html: text nodes and title / aria-label / placeholder of docs/building.html without data-i18n
// Browser part: for each language every surface is opened (rail panes, tabs, menus, palette, settings, about, tour, hotbar readouts,
// context menu, inspector per kind, dashboard tabs, scenario editor, 390 px phone layout) and all visible text, title, aria-label and
// placeholder are collected; in es / de text that equals an English source or consists of English words only is a finding, in en text with
// Spanish or German-only characters or that equals a translation is a finding.
// Findings go to tests/gate/.cache/tr-ui-findings.json (git-ignored) with counts per language and surface. The check fails on any finding.
// Usage: PGPORT=8090 node check_building_i18n_audit.mjs [--static] [--write]
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, "../../../docs/building");
const CACHE = join(HERE, "..", ".cache");
const ONLY_STATIC = process.argv.includes("--static"), WRITE = process.argv.includes("--write") || !ONLY_STATIC;   // --static alone writes nothing (CI mounts the repo read-only)
const PORT = process.env.PGPORT || "8090";
const orphans = {}, fails = [], findings = { static: {}, es: {}, de: {}, en: {} }, notes = {};
const add = (bucket, surface, what) => { (bucket[surface] ||= []).push(what); };

// words and phrases that are legitimately the same in Spanish / German as in English (a justification beside each group)
const SAME = new Set([
  // units, symbols, formats and technical codes
  "SPARQL", "SHACL", "Turtle", "N-Triples", "JSON", "CSV", "RDF", "IFC", "IRI", "WebMCP", "GPS", "Wi-Fi", "WiFi", "DAB+", "FM", "RSSI", "HDOP", "CO₂", "CO2", "pH", "LED", "RCD", "FI", "PV", "OK", "RETE", ".rete", "URL", "ID", "3D", "2D", "HTML", "SVG", "PNG", "PDF", "API", "BIM", "GUID", "HVAC", "WLAN", "TV", "USB", "AC", "DC",
  // product and proper names
  "FZK-Haus", "Galileo", "Rete", "KIT", "Karlsruhe", "Kraichgau", "Odenwald", "Vosges", "Rhine", "Claude", "Three.js",
  // words spelled the same in the language (cognates)
  "Total", "total", "Normal", "normal", "Radio", "radio", "Gas", "gas", "Sensor", "sensor", "Terminal", "terminal", "Menu", "Menü", "Standard", "standard", "Modus", "Real", "real", "Vertical", "vertical", "Horizontal", "horizontal", "Final", "Original", "original", "Color", "Ventilator", "Solar", "solar", "Plan", "plan", "Bar", "bar", "Hand", "hand", "Test", "Info", "Bus", "Mono", "No", "Alarm", "alarm", "Mini", "Dock", "Fax", "Foto", "Panel", "panel", "Wind", "Pool", "Garage", "Terrasse", "Balkon", "Kamin", "Gas", "Boiler", "Server", "Router", "Video", "Stand-by", "Display", "Filter", "filter", "Batterie", "Detail", "Details", "Element", "Elemente", "Material", "Materialien", "Prozent", "Format", "Version", "Status", "Kontakt", "Position", "Distanz", "Interaktion", "Klima", "Temperatur", "Energie", "Information", "Aktion", "Kategorie", "Kapazität", "Name", "Typ", "Start", "Stopp", "Ende", "Mix", "Gruppe", "Rolle", "Kamera", "Orbit", "Fly", "Layout", "Sonne", "Foto", "Hobby",
]);
// words that are the same in the language (a justification per group): units and symbols, file formats, loan words and cognates spelled alike
const UNITS = "min max kwh kwp kw bytes byte hz db lux era era5 ph rete sparql shacl json csv turtle".split(" ");
// "brick": the name of the Brick ontology (https://brickschema.org), written the same in every language
const COGNATES = {
  es: "brick axial zinc editor control error general inspector visible factor redox router global dir sat gases firmware material cable cables detector horizontal solar internet no total radio gas sensor terminal normal real vertical final original color panel plan hobby mono".split(" "),
  de: "brick solar signal string substring standby pins firmware editor system zone position ports thermostat ellipse polygon text graph imperial band wind horizontal global test info mix name start status format version detail details element material filter display server router video alarm bus panel pool garage balkon rete symbol parameter index simulation".split(" "),
};
// a terminal usage line ("download current|house|services|weather") is the command's own syntax and stays English
const sameOk = (k, l) => { const w = k.replace(/\{\w+\}/g, " ").toLowerCase().match(/\p{L}{2,}/gu) || []; return SAME.has(k) || SAME.has(k.replace(/[.…:]+$/, "")) || !w.some((x) => x.length >= 3 && !UNITS.includes(x)) || /^[\p{Lu}\d\s+.\-/_·:]+$/u.test(k) || (k.includes("|") && /^[a-z]/.test(k)) || w.every((x) => UNITS.includes(x) || (COGNATES[l] || []).includes(x) || x.length < 3); };

// literals that are user-facing in the heuristics of S5 but are not translated on purpose (file, file:text, reason)
const UNTRANSLATED_OK = new Set([
  "about.js: FZK-Haus", "inspector.js: FZK-Haus", "scenario-editor.js: Turtle",   // brand and format names
  "menus.js: Enter",   // the Enter key cap: written like that on most keyboards
  "bridges-tools.js: No thermal bridge has been run yet. Call run_bridge.", "wind-tools.js: No wind simulation has been run. Call run_wind.",   // WebMCP tool results are English by design (README, "Add a WebMCP tool")
]);
// whole-line patterns of S5 that are code or CSS and never text
const CODE_LINE = /^\s*(?:\.|#|@media|@keyframes|const |let |var |import |export |if |for |return )/;

// ---------- read the packs ----------
const packs = {};
for (const f of (await readdir(join(DIR, "i18n"))).filter((x) => x.endsWith(".js")).sort()) packs[f] = (await import("data:text/javascript;charset=utf-8," + encodeURIComponent(await readFile(join(DIR, "i18n", f), "utf8")))).default;
const all = { es: {}, de: {} }, owner = {};
const dupe = [];
for (const [f, p] of Object.entries(packs)) for (const l of ["es", "de"]) for (const [k, v] of Object.entries(p[l] || {})) {
  if (k in all[l] && all[l][k] !== v) dupe.push(`${l}: "${k}" is "${all[l][k]}" in ${owner[l + k]} and "${v}" in ${f}`);
  all[l][k] = v; owner[l + k] = f;
}
const KEYS = new Set([...Object.keys(all.es), ...Object.keys(all.de)]);
notes.keys = KEYS.size;

// ---------- read the sources ----------
const srcs = {};
for (const f of (await readdir(DIR)).filter((x) => x.endsWith(".js") && x !== "i18n.js")) srcs[f] = await readFile(join(DIR, f), "utf8");
const html = await readFile(join(DIR, "..", "building.html"), "utf8");

const unesc = (s) => s.replace(/\\(['"`\\])/g, "$1").replace(/\\n/g, "\n");
const used = new Map();   // key -> file
for (const [f, src] of Object.entries(srcs)) {
  const tn = f === "about.js" ? "[tT]" : "t";   // about.js calls t() through a local T(); elsewhere T is a tool call or a triple
  for (const m of src.matchAll(new RegExp("(?<![\\w.$])" + tn + "\\(\\s*'((?:[^'\\\\\\n]|\\\\.)*)'", "g"))) used.set(unesc(m[1]), f);
  for (const m of src.matchAll(new RegExp("(?<![\\w.$])" + tn + '\\(\\s*"((?:[^"\\\\\\n]|\\\\.)*)"', "g"))) used.set(unesc(m[1]), f);
  for (const m of src.matchAll(new RegExp("(?<![\\w.$])" + tn + "\\(\\s*`((?:[^`\\\\$]|\\\\.)*)`", "g"))) used.set(unesc(m[1]), f);
}
for (const m of html.matchAll(/data-i18n(?:-title|-aria|-ph)?="([^"]*)"/g)) if (m[1]) used.set(m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'"), "building.html");

// S1
for (const k of used.keys()) { if (!k) continue; for (const l of ["es", "de"]) if (!(k in all[l])) add(findings.static, "S1 t() key without " + l, k + "   [" + used.get(k) + "]"); }
// S3
for (const l of ["es", "de"]) for (const [k, v] of Object.entries(all[l])) if (v === k && !sameOk(k, l)) add(findings.static, "S3 translation equals English (" + l + ")", k + "   [" + owner[l + k] + "]");
// S4
for (const d of dupe) add(findings.static, "S4 key differs between packs", d);
// S5
const usedList = [...used.keys(), ...KEYS];
const strip = (s) => s.replace(/\$\{[^}]*\}/g, "").replace(/<[^>]+>/g, " ").replace(/&\w+;/g, " ");
const WORDY = (s) => { const x = strip(s).trim(); return !/^(PREFIX|SELECT|ASK|CONSTRUCT)\b/.test(x) && !/^[\w-]+(:[\w-]*)+$/.test(x) && /\p{L}{3}/u.test(x) && (/\p{L}{2,}[ ,.:;!?'’-]+\p{L}{2,}/u.test(x) || /^\p{Lu}\p{Ll}{3,}/u.test(x)) && !/^[\w.\-/]+\.(js|json|rete|css|html|ttl|nt|csv|png)$/i.test(x) && !/^(https?:|#|\.|\/)/.test(x) && !/[{};]/.test(x); };
const PATS = [
  /\b(?:fillText|strokeText|measureText)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g,   // text drawn into a canvas
  /\b(?:say|announce|setLabel|setHint|setTitle|showHint|hint)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g,
  /\.(?:textContent|innerText|title|placeholder|alt)\s*=\s*(['"`])((?:\\.|(?!\1).)*)\1/g,
  /setAttribute\(\s*['"](?:title|aria-label|placeholder|alt)['"]\s*,\s*(['"`])((?:\\.|(?!\1).)*)\1/g,
  /\b(?:toast|notify|setStatus|status|flash|alert|confirm|announce)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g,
  /\b(?:label|title|text|hint|detail|tip|caption|placeholder|aria|summary|msg|message|error|warn|reason):\s*(['"`])((?:\\.|(?!\1).)*)\1/g,
];
for (const [f, src] of Object.entries(srcs)) {
  src.split("\n").forEach((raw, i) => {
    if (/^\s*(\/\/|\*)/.test(raw) || CODE_LINE.test(raw)) return;
    const line = raw.replace(/(^|[^:'"`])\/\/ .*$/, "$1");
    const seen = new Set();
    const hit = (s) => { s = unesc(s); if (seen.has(s) || KEYS.has(s) || used.has(s) || /labelLocal/.test(line) || /^PREFIX/.test(s) || usedList.some((u) => u.includes(s)) || !WORDY(s) || UNTRANSLATED_OK.has(f + ": " + s)) return; seen.add(s); add(findings.static, "S5 literal not passed through t()", `${f}:${i + 1}  ${s.slice(0, 110)}`); };
    for (const p of PATS) for (const m of line.matchAll(p)) { if (/^\s*t\(/.test(m[2])) continue; hit(m[2]); }
    // text inside tags of a template literal: >Word words<
    for (const m of line.matchAll(/>\s*([A-Z][A-Za-z]+(?:[ ,.'-]+[A-Za-z]+)*[.:!?]?)\s*</g)) hit(m[1]);
  });
}
// S6
{
  const body = html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ");
  for (const m of body.matchAll(/<([a-z0-9]+)\b([^>]*)>([^<]+)</gi)) {
    const [, tag, attrs, txt] = m; const s = txt.replace(/\s+/g, " ").trim();
    if (!WORDY(s) || /data-i18n(?!-)/.test(attrs) || KEYS.has(s) || /^(code|kbd|pre|title)$/i.test(tag) || /^(FZK-Haus|dotrete\.io|h4ck1ng\.science)$/.test(s)) continue;   // the page's name and its two links are names
    add(findings.static, "S6 building.html text without data-i18n", `<${tag}> ${s.slice(0, 100)}`);
  }
  for (const m of body.matchAll(/<[a-z0-9]+\b([^>]*)>/gi)) for (const a of ["title", "aria-label", "placeholder"]) {
    const v = new RegExp("(?:^|\\s)" + a + '="([^"]+)"').exec(m[1]); if (!v) continue;
    if (!WORDY(v[1]) || new RegExp("data-i18n-(?:" + { title: "title", "aria-label": "aria", placeholder: "ph" }[a] + ")").test(m[1]) || KEYS.has(v[1])) continue;
    add(findings.static, "S6 building.html " + a + " without data-i18n", v[1].slice(0, 100));
  }
}
// S2 orphans: a pack key that no source mentions as a literal at all (a key may be built or looked up from a table, so the whole key is searched as text)
{
  const big = Object.values(srcs).join("\n") + "\n" + html;
  const q = (k) => k.replace(/'/g, "\\'");
  for (const l of ["es"]) for (const k of Object.keys(all[l])) {
    if (used.has(k) || big.includes(k) || big.includes(q(k)) || big.includes(k.replace(/"/g, '\\"')) || big.includes(k.replace(/\n/g, "\\n"))) continue;
    // a key built from parts (a word of a table): looked for by its first four words
    const head = k.split(/\s+/).slice(0, 3).join(" ");
    if (head.length > 8 && big.includes(head)) continue;
    // a name made from an id of the data ("Peak W" from peakW, "battery Scale" from batteryScale): looked up in camelCase and in kebab-case
    const ws = k.split(/\s+/), camel = ws.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w[0].toLowerCase() + w.slice(1))).join(""), kebab = ws.map((w) => w.toLowerCase()).join("-"), snake = ws.map((w) => w.toLowerCase()).join("_");
    if (ws.length <= 6 && (big.includes(camel) || big.includes(kebab) || big.includes(snake))) continue;
    add(orphans, owner[l + k], k.slice(0, 100));
  }
}

// S2 is information, not a verdict: a pack key may be looked up from the data (a material, a property id) and no source line says so
notes.orphans = Object.fromEntries(Object.entries(orphans).map(([k, v]) => [k, v.length]));
const countOf = (b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.length]));
notes.static = countOf(findings.static);

// ---------- browser ----------
const CORE = ["en", "es", "de"];
if (!ONLY_STATIC) {
  const { launchBrowser } = await import("./_browser.mjs");
  const { routeFzkData, FZK_ARGS } = await import("./_fzk_data.mjs");
  const { installAnalysisDriver } = await import("./_analysis_panes.mjs");
  let inventory = null;
  try { inventory = JSON.parse(await readFile(join(CACHE, "tr-names-inventory.json"), "utf8")); } catch { /* the other agent's list is not there yet */ }
  const flat = (o, out = []) => { if (typeof o === "string") out.push(o); else if (Array.isArray(o)) o.forEach((x) => flat(x, out)); else if (o && typeof o === "object") Object.values(o).forEach((x) => flat(x, out)); return out; };
  const invNames = inventory ? flat(inventory).filter((s) => s.length >= 2 && s.length <= 80) : [];
  notes.inventory = invNames.length;

  // the words of the English source texts that are not words of the other language: the stop-list of "English-looking" text
  const wordsOf = (s) => (s.replace(/\{\w+\}/g, " ").toLowerCase().match(/\p{L}{3,}/gu) || []);
  const enWords = new Set(Object.keys(all.es).flatMap(wordsOf));
  const langWords = { es: new Set(Object.values(all.es).flatMap(wordsOf)), de: new Set(Object.values(all.de).flatMap(wordsOf)) };
  // frequent words that are English and also a word or an identifier of the page everywhere: never evidence
  const NEUTRAL = new Set(["the", "for", "and", "per", "via", "min", "max", "avg", "sum", "lux", "cad", "mac", "pro", "fzk", "sun", "net", "fan", "gas", "wind", "radio", "solar", "pool", "test", "mode"]);
  const enOnly = (l) => new Set([...enWords].filter((w) => !langWords[l].has(w) && !NEUTRAL.has(w)));
  const EN_ONLY = { es: enOnly("es"), de: enOnly("de") };
  const esVals = new Set(Object.entries(all.es).filter(([k, v]) => v !== k && v.length >= 4).map(([, v]) => v));
  const deVals = new Set(Object.entries(all.de).filter(([k, v]) => v !== k && v.length >= 4).map(([, v]) => v));

  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang, w = 1400, h = 880) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, locale: "en-US", hasTouch: w < 500, isMobile: w < 500 });
    const page = await ctx.newPage();
    await routeFzkData(page);
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
    await page.goto(`http://localhost:${PORT}/building.html${lang !== "en" ? "?lang=" + lang : "?lang=en"}`, { waitUntil: "load" });
    const cerrs = []; page.on("console", (m) => { if (m.type() === "error") cerrs.push("console: " + m.text().slice(0, 160)); });
    try { await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 }); } catch (e) { throw new Error("the page did not become ready in " + lang + " (" + w + " px): " + [...errs, ...cerrs].slice(0, 6).join(" | ")); }
    return { ctx, page, errs };
  };

  // every surface: returns { surface: [strings] } (text nodes and title / aria-label / placeholder, whole and trimmed)
  const surfaces = (page, phone) => page.evaluate(async (phone) => {
    const A = window.reteBuilding, S = A.shell, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {}; let cur = "start";
    const SKIP = ".dat, .src, code, pre, kbd, #tp-results, #tp-console .out, .gv-card, #tp-graph select, canvas, [data-quoted]";   // [data-quoted]: Brick's own class labels, definitions and class names, quoted in English from Brick 1.5.0 (docs/building/brick.js); nothing else carries it
    // a text is reported once, on the surface where it first shows up (the page keeps most of its text on screen from one surface to the next)
    const everSeen = new Set(), notices = [];
    { const orig = A.notify; A.notify = (m, o) => { if (m) notices.push(String(m)); return orig && orig.call(A, m, o); }; }
    const col = () => {
      const s = (out[cur] ||= new Set());
      const put = (v) => { if (v && !everSeen.has(v)) { everSeen.add(v); s.add(v); } };
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
      while ((n = w.nextNode())) { const p = n.parentElement; if (!p || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.tagName) || p.closest(SKIP)) continue; put(n.nodeValue.replace(/\s+/g, " ").trim()); }
      for (const el of document.querySelectorAll("[title],[aria-label],[placeholder],[alt]")) { if (el.closest(SKIP)) continue; for (const a of ["title", "aria-label", "placeholder", "alt"]) { const v = el.getAttribute(a); if (v) put(v.replace(/\s+/g, " ").trim()); } }
      for (const el of document.querySelectorAll("select")) for (const o of el.options) put(o.textContent.trim());
    };
    const putText = (v) => { const s = (out[cur] ||= new Set()); for (const x of [].concat(v == null ? [] : v)) { const t = typeof x === "string" ? x : Array.isArray(x) ? x.join(" ") : JSON.stringify(x); const q = t.replace(/\s+/g, " ").trim(); if (q && !everSeen.has(q)) { everSeen.add(q); s.add(q); } } };
    const surf = async (name, fn, wait = 200) => { cur = name; try { await fn(); await sleep(wait); col(); } catch (e) { (out["errors"] ||= new Set()).add(name + ": " + String(e).slice(0, 120)); } };
    const esc = () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return sleep(80); };
    for (const [id] of S.RAIL) await surf("rail:" + id, async () => S.openSide(id), 250);
    // every <details> and collapsed section of the open pane
    for (const [id] of S.RAIL) await surf("rail-open:" + id, async () => { S.openSide(id); await sleep(150); document.querySelectorAll("#side details, #sidebar details, aside details").forEach((d) => { d.open = true; }); }, 250);
    for (const [id] of S.TABS) await surf("tab:" + id, async () => S.openTab(id), id === "graph" ? 1500 : 350);
    for (const [id] of S.TABS) await surf("tab-open:" + id, async () => { S.openTab(id); await sleep(200); document.querySelectorAll("#bottom details, #btBody details, [id^=tp-] details").forEach((d) => { d.open = true; }); }, 300);
    for (const b of document.querySelectorAll("#menubar [aria-haspopup]")) { await surf("menu:" + b.textContent.trim(), async () => { b.click(); await sleep(150); for (const sub of document.querySelectorAll("[role=menu] [aria-haspopup]")) { sub.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); sub.click(); await sleep(80); col(); } }, 120); await esc(); }
    await surf("palette", async () => { await A.commands.run("palette"); await sleep(300); col(); const inp = document.querySelector("#palette input"); if (inp) for (const q of ["", "show", "export", "tool", "sun"]) { inp.value = q; inp.dispatchEvent(new Event("input", { bubbles: true })); await sleep(200); col(); } }, 100);
    await esc(); await esc();
    await surf("settings", async () => { S.openSettings(); await sleep(300); });
    await esc();
    for (const k of ["page", "shortcuts", "webmcp", "data"]) { await surf("about:" + k, async () => { const m = await import("/building/about.js"); await m.openAbout(k); await sleep(500); }, 300); await esc(); document.querySelectorAll(".dlg").forEach((d) => d.remove()); }
    // tour: every step
    if (A.tour) {
      try { await A.tour.start(); for (let i = 0; i < 9; i++) { await surf("tour:" + i, async () => { await sleep(900); }, 100); const st = A.tour.state(); if (!st.active || st.step >= st.steps - 1) break; await A.tour.next(); } await A.tour.stop(); } catch (e) { (out.errors ||= new Set()).add("tour " + String(e).slice(0, 100)); }
    }
    // selection: one element of each kind
    const sel = async (name, id) => surf("inspector:" + name, async () => { A.select(id); await sleep(350); document.querySelectorAll("#info details").forEach((d) => { d.open = true; }); });
    const nodes = A.graph.nodes;
    const door = nodes.find((n) => n.c === "IfcDoor"), win = nodes.find((n) => n.c === "IfcWindow"), wall = nodes.find((n) => /IfcWall/.test(n.c)), slab = nodes.find((n) => n.c === "IfcSlab"), roof = nodes.find((n) => n.c === "IfcRoof"), stair = nodes.find((n) => /IfcStair/.test(n.c));
    for (const [nm, n] of [["door", door], ["window", win], ["wall", wall], ["slab", slab], ["roof", roof], ["stair", stair]]) if (n) await sel(nm, n.n);
    const room = [...A.roomByGuid.values()][0]; if (room) await sel("room", room.guid);
    const sysNodes = (A.systems && A.systems.nodes) || [];
    const kinds = new Set();
    for (const n of sysNodes) { if (kinds.has(n.type)) continue; kinds.add(n.type); if (kinds.size > 30) break; await sel("device:" + n.type, n.id); }
    A.clearSelection && A.clearSelection();
    // the cellar: its room, every thing the data puts in it (the door, the plant, the reservoir, the lights, the drains) and what the three cellar tools return, as text of the page
    if (A.basement && A.basement.data) {
      for (const r of A.basement.rooms()) await sel("cellar-room:" + r.id, r.id);
      for (const r of A.basement.data.rooms) for (const id of r.nodes) await sel("cellar-thing:" + id, id);
      A.clearSelection && A.clearSelection();
      if (window.reteBuildingTools) for (const [n, a] of [["get_basement", {}], ["get_reservoir", {}], ["get_pool_drain", {}]]) { cur = "webmcp:" + n; try { const r = await window.reteBuildingTools.call(n, a), strs = []; const walkR = (o, k, d) => { if (d > 8 || o == null) return; if (typeof o === "string") { if (!/^(id|thing|tool|kind|state|unit|tag|route|goal|storey|material|system|type)$/.test(k) && !/Id$/.test(k)) strs.push(o); } else if (typeof o === "object") for (const [kk, v] of Object.entries(o)) walkR(v, kk, d + 1); }; walkR(r, "", 0); putText(strs); } catch (e) { (out.errors ||= new Set()).add(n + " " + String(e).slice(0, 80)); } }
    }
    // the analysis panes with a result in them (Structure with its legend, Bridges, Wind with its tables, Equations with one open, the analysis properties of a material): desktop only, the text is the same on a phone
    if (!phone && window.__driveAnalysis) { try { await window.__driveAnalysis(surf); } catch (e) { (out.errors ||= new Set()).add("analysis: " + String(e).slice(0, 160)); } }
    // context menu: wall, door, device, garden item, terrain
    if (A.contextMenu) {
      const tryCtx = async (name, target) => surf("context:" + name, async () => { A.contextMenu.open(320, 300, target); await sleep(300); }, 100);
      if (door) await tryCtx("door", { id: door.n }); await esc();
      if (wall) await tryCtx("wall", { id: wall.n }); await esc();
      const dev = sysNodes.find((n) => n.type === "socket"); if (dev) await tryCtx("device", { id: dev.id }); await esc();
      const garden = (A.land && A.land.items && A.land.items()) || []; if (garden[0]) await tryCtx("garden", { id: garden[0].id }); await esc();
      await tryCtx("terrain", { terrain: true, point: [0, 0, 0] }); await esc();
    }
    // dashboards and scenarios
    for (const id of ["dashboard", "energy", "weather", "scenarios", "validate", "graph", "console", "terminal"]) if (S.TABS.some((x) => x[0] === id)) { await surf("deep-tab:" + id, async () => { S.openTab(id); await sleep(400); document.querySelectorAll("#bottom button, #btBody [role=tab]").forEach((b) => { /* only tab-like buttons */ if (b.getAttribute("role") === "tab") { b.click(); } }); await sleep(300); }, 400); }
    if (A.scenarioEditor && A.scenarioEditor.open) await surf("scenario-editor", async () => { await A.scenarioEditor.open(); await sleep(400); });
    // the terminal help
    await surf("terminal-help", async () => { S.openTab("terminal"); await sleep(300); if (A.terminal && A.terminal.run) { for (const c of ["help", "ls", "help tools"]) { await A.terminal.run(c); await sleep(200); col(); } } });
    // first person with every tool and its readout
    if (A.walk && A.tools) {
      try {
        await A.walk.enter({}); await sleep(900); cur = "walk"; col();
        for (const tl of A.tools.list()) {
          cur = "tool:" + tl.id;
          try { A.tools.select(tl.id); await sleep(250); col(); const sc = A.tools.screen && A.tools.screen(); if (sc && sc.text) putText(sc.text); } catch (e) { (out.errors ||= new Set()).add("tool " + tl.id + " " + String(e).slice(0, 80)); }
          try { const sf = A.tools.screenFor && A.tools.screenFor(tl.id); if (sf && sf.text) putText(sf.text); } catch { /* no sample */ }
        }
        try { A.tools.panel && A.tools.panel(true); await sleep(300); cur = "hotbar-panel"; col(); } catch { /* */ }
        await A.walk.leave(); await sleep(300);
      } catch (e) { (out.errors ||= new Set()).add("walk " + String(e).slice(0, 100)); }
    }
    // minimap, pool, basement, drain
    for (const [name, fn] of [["minimap", () => A.minimap && A.minimap.setVisible && A.minimap.setVisible(true)], ["pool", () => A.commands.run("sim.pool")], ["land", () => A.commands.run("sim.land")], ["acoustics", () => A.commands.run("sim.acoustics")], ["gases", () => A.commands.run("sim.gases")], ["signals", () => A.commands.run("sim.signals")]]) await surf(name, async () => { await fn(); await sleep(500); }, 300);
    // every command (title, group, why it is disabled), the ones without side effects run once so their notices and log lines show
    try {
      const C = await import("/building/commands.js");
      cur = "commands"; const cs = C.listCommands(); putText(cs.flatMap((c) => [c.title, c.group, C.disabledReason(c)]));
      const RISKY = /download|export|reset|lang\.|fullscreen|copy|tour|about|settings|palette|print|save|clear|undo|screenshot|photo|record|reload|delete|remove|upload|share|mcp|help|import|load/i;
      cur = "command-notices";
      for (const c of cs) { if (RISKY.test(c.id) || RISKY.test(c.titleEn || "")) continue; try { await Promise.race([C.runCommand(c.id), sleep(400)]); } catch { /* a command that needs an argument */ } await sleep(40); }
      putText(notices);
    } catch (e) { (out.errors ||= new Set()).add("commands " + String(e).slice(0, 100)); }
    try { cur = "logs-all"; if (A.logs && A.logs.query) { const items = A.logs.query({ limit: 3000 }); putText((items.items || items).map((x) => x.message || x.msg || x.text)); } } catch (e) { (out.errors ||= new Set()).add("logs " + String(e).slice(0, 100)); }
    // hover titles of buttons rendered by canvas are not reachable here: the toolbar text is read from the DOM above
    const res = {}; for (const [k, v] of Object.entries(out)) res[k] = [...v];
    return res;
  }, phone);

  const model = (page) => page.evaluate(() => {
    const A = window.reteBuilding, names = new Set(), add = (x) => { if (typeof x === "string" && x.length >= 2) names.add(x); };
    for (const n of A.graph.nodes) { add(n.l); add(n.n); }
    const walkO = (o, d) => { if (d > 6 || o == null) return; if (typeof o === "string") { add(o); return; } if (typeof o === "object") for (const [k, v] of Object.entries(o)) { if (k === "i18n" || k === "labels" || k === "label" || k === "descriptions" || k === "name") walkO(v, d + 1); else if (d < 3) walkO(v, d + 1); } };
    if (A.systems) { walkO(A.systems.nodes, 0); walkO(A.systems.i18n, 0); }
    // every word of every string the data holds (the services, the land): what the data says is the data's, in whatever language
    const words = new Set(), seenO = new Set();
    const deep = (o, d) => { if (d > 9 || o == null) return; if (typeof o === "string") { for (const w of o.toLowerCase().match(/\p{L}{3,}/gu) || []) words.add(w); return; } if (typeof o !== "object" || seenO.has(o)) return; seenO.add(o); for (const v of Object.values(o)) deep(v, d + 1); };
    deep(A.systems, 0); deep(A.land && A.land.data, 0); for (const n of A.graph.nodes) deep(n.l, 0);
    return { names: [...names].filter((s) => s.length <= 80), words: [...words] };
  });

  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const isNoise = (s) => !/\p{L}{3}/u.test(s.replace(/\{\w+\}/g, "")) || /^[\w.+-]+@[\w.-]+$/.test(s) || /^(https?:\/\/|\/|#|\.)/.test(s) || /^[\w.\-/]+\.(js|json|rete|css|html|ttl|nt|csv|png)( \(\d+\))?$/i.test(s) || /^[A-Z]{2,}[\w-]*$/.test(s) || /^[\d\s.,:;%°²³/+\-×·µΩ]+[\p{L}/²³°%µΩ.]{0,6}$/u.test(s);
  const verdict = (lang, s, names, nameWords, surface) => {
    if (isNoise(s) || names.has(s)) return null;
    if (/^[a-z]+(_[a-z0-9]+)+$/.test(s)) return null;   // a WebMCP tool name: English by design
    if (/\\[A-Za-z,;:!]/.test(s)) return null;   // the LaTeX source of a formula (the annotation of its MathML) is code, written with a decimal point in every language
    if (surface === "terminal-help" && (/^[a-z][a-z0-9-]*$/.test(s) || /[|<]/.test(s))) return null;   // a terminal command and its usage line are code
    // WebMCP tool descriptions (the "WebMCP tools" section of About) are English by design: agents read them; the section's own texts are covered by the static part
    if (surface === "about:webmcp") return null;
    const toks = (s.toLowerCase().match(/\p{L}{3,}/gu) || []).filter((w) => !nameWords.has(w));
    if (!toks.length) return null;   // only names and words of the data: the data owns it
    // a number with a decimal point where the language writes a comma. Not: a thousands group (1.400, 60.496), a version or standard (1.4404, CC0-1.0), a cable size (3×2.5), an address, a file name
    if (lang !== "en") { const rest = s.replace(/\b(?:table|tabla|Tabelle|clause|apartado|Abschnitt)\s+\d+(?:\.\d+)+/gi, " ").replace(/\b\d{1,3}(\.\d{3})+(?![\d.])/g, " ").replace(/\b1\.4\d{3}\b/g, " "); if (/(^|[^\d.\w×-])\d+\.\d{1,4}(?![\d.]|\w)/.test(rest) && !/https?:|\.\w{2,4}\b|\bv\d|\d\.\d+\.\d/.test(rest.replace(/\d+\.\d+/g, ""))) return "decimal point"; }
    if (lang === "en") {
      if ((s.match(/\p{L}+/gu) || []).some((w) => /[ñ¿¡äöüßÄÖÜáéíóúÁÉÍÓÚ]/.test(w) && !nameWords.has(w.toLowerCase()))) return "Spanish/German characters";
      if ((esVals.has(s) && !(s in all.es)) || (deVals.has(s) && !(s in all.de))) return "equals a translation";
      return null;
    }
    const tr = lang === "es" ? all.es : all.de;
    if (s in all.es && !(s in tr)) return null;
    if (s in tr && tr[s] !== s && !sameOk(s, lang)) return "equals English source (translation: " + tr[s].slice(0, 40) + ")";
    const eo = EN_ONLY[lang];
    if (toks.length >= 2 && toks.every((w) => eo.has(w) || NEUTRAL.has(w)) && toks.some((w) => eo.has(w))) return "English words";
    if (toks.length === 1 && toks[0].length >= 5 && eo.has(toks[0]) && !(COGNATES[lang] || []).includes(toks[0])) return "English word";
    return null;
  };

  for (const lang of CORE) {
    for (const phone of [false, true]) {
      const { ctx, page, errs } = await open(lang, phone ? 390 : 1400, phone ? 844 : 880);
      const tag = lang + (phone ? "@390" : "");
      const mdl = await model(page), names = new Set([...mdl.names, ...invNames]), dataWords = new Set([...mdl.words, ...invNames.flatMap((n) => n.toLowerCase().match(/\p{L}{3,}/gu) || [])]);
      const nameWords = dataWords;
      let surf;
      if (!phone) await page.evaluate(installAnalysisDriver);
      try { surf = await surfaces(page, phone); } catch (e) { fails.push(`${tag}: surfaces failed: ${String(e).slice(0, 200)}`); surf = {}; }
      const bucket = findings[lang];
      let n = 0;
      for (const [sf, list] of Object.entries(surf)) {
        if (sf === "errors") { for (const e of list) { notes[tag + " enumeration"] = (notes[tag + " enumeration"] || []).concat(e); if (/^analysis/.test(e)) fails.push(`${tag}: the analysis panes could not be driven: ${e}`); } continue; }
        for (const s0 of list) { const s = norm(s0); n++; const v = verdict(lang, s, names, nameWords, sf.replace(/^phone:/, "")); if (v) add(bucket, (phone ? "phone:" : "") + sf, `${v}: ${s.slice(0, 140)}`); }
      }
      await writeFile(join(CACHE, "tr-ui-texts-" + tag.replace("@", "-") + ".json"), JSON.stringify(surf));
      notes[tag] = { texts: n, surfaces: Object.keys(surf).length, pageErrors: errs.length };
      if (errs.length) fails.push(`${tag}: page errors: ${errs.slice(0, 3).join(" | ")}`);
      await ctx.close();
    }
  }
  await browser.close();
}

// ---------- report ----------
const total = { static: 0, es: 0, de: 0, en: 0 };
for (const k of Object.keys(total)) total[k] = Object.values(findings[k]).reduce((a, b) => a + b.length, 0);
const counts = Object.fromEntries(Object.keys(findings).map((k) => [k, countOf(findings[k])]));
if (WRITE) await mkdir(CACHE, { recursive: true });
if (WRITE) await writeFile(join(CACHE, "tr-ui-findings.json"), JSON.stringify({ at: new Date().toISOString(), total, counts, findings, orphans }, null, 1));
for (const [k, n] of Object.entries(total)) if (n) fails.push(`${k}: ${n} wrong-language or untranslated texts (tests/gate/.cache/tr-ui-findings.json): ` + Object.entries(findings[k]).slice(0, 4).map(([s, v]) => s + " -> " + v.slice(0, 2).join(" ; ")).join(" || ").slice(0, 700));
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", total, notes, fails }, null, 2));
process.exit(fails.length ? 1 : 0);
