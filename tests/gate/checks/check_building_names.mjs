// Names that come from the data (the IFC-derived house graph, the services, land and weather data), in the page's language, on every surface.
// The house is a German IFC sample: its rooms, storeys, elements, openings and many services labels are German model names ("Wohnen", "Innentuer-1",
// "EG-Fenster-4", "Wand-Ext-ERDG-1"). The data holds en / es / de texts for most of them; the page shows the one of the language (docs/building/names.js).
//   - the detector is built from the data: every German word of the model (_names_lib.mjs sourceTokens) and every raw model name;
//   - in English and Spanish none of them may appear in any text the page shows, except inside the "Name in the model" line, raw result literals,
//     and the explicit allow-list below (each entry justified); in German the model's ASCII spellings (Innentuer, Buero, Gelaende) may not appear;
//   - every room, storey and element of the house has a translation in en, es and de; the numbered families come out right;
//   - search finds by the model's name and by the translated name, in every language; the inspector keeps the original in its own line;
//   - the WebMCP tools keep the model's name as `name` and add `displayName`;
//   - a language switch (it reloads the page: modules draw their text once) comes back with the names of the new language; no page errors.
// NAMES_REPORT=1 prints every hit and writes the inventory to tests/gate/.cache/tr-names-inventory.json without failing.
// Needs the network (data.graphplaza.com). Usage: PGPORT=8090 node check_building_names.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import { loadData, sourceTokens, rawNames, collect } from "./_names_lib.mjs";
import { installAnalysisDriver } from "./_analysis_panes.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PORT = process.env.PGPORT || "8090";
const HERE = dirname(fileURLToPath(import.meta.url)), DOCS = join(HERE, "../../../docs/building");
const REPORT = process.env.NAMES_REPORT === "1";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

// words that look like model words but are not leaks, one by one:
const ALLOW = {
  first: "English 'First' (first person, first light); the German ridge purlin 'First' is shown as 'Ridge purlin' and is found by the raw-name test",
  fzk: "proper name of the house, the same in every language", haus: "part of the proper name 'FZK-Haus'", karlsruhe: "a city, the same in every language",
  roof: "ordinary English word in a model id ('Roof')", window: "ordinary English word", gallery: "ordinary English word", opening: "ordinary English word", from: "ordinary English word", slab: "ordinary English word",
  telecom: "technical term, the same in every language", autofill: "English word of the data", subboard: "English technical word", backdraft: "English technical word",
  int: "model id fragment 'Int-2' of a wall id (shown only with its whole id)", ext: "model id fragment", erdg: "model id fragment (checked whole)", ifcsite: "IFC class id", ifcrailing: "IFC class id",
};

const data = await loadData();
const tokens = await sourceTokens(data, DOCS);
for (const k of Object.keys(ALLOW)) tokens.delete(k);
const raws = rawNames(data);
for (const k of [...raws.keys()]) if (ALLOW[k.toLowerCase()] || k === "FZK-Haus") raws.delete(k);
notes.tokens = tokens.size; notes.rawNames = raws.size;

// ---------- the page ----------
const browser = await launchBrowser({ args: FZK_ARGS });
const open = async (lang, vp) => {
  const ctx = await browser.newContext({ viewport: vp || { width: 1400, height: 880 }, locale: "en-US" });
  const page = await ctx.newPage();
  await routeFzkData(page);
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  // every text drawn on a canvas (3D room labels, minimap, phone screen, annotations) is kept: it is as visible as DOM text
  await page.addInitScript(() => {
    window.__canvasText = new Set();
    for (const f of ["fillText", "strokeText"]) { const o = CanvasRenderingContext2D.prototype[f]; CanvasRenderingContext2D.prototype[f] = function (s, ...a) { try { window.__canvasText.add(String(s)); } catch { /* */ } return o.call(this, s, ...a); }; }
  });
  await page.goto(`http://localhost:${PORT}/building.html?lang=${lang}`, { waitUntil: "load" });
  // a page error at load stops the wait at once (a module that does not run leaves the page never ready)
  await Promise.race([page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 }), new Promise((_, rej) => { page.on("pageerror", (e) => setTimeout(() => rej(new Error("the page did not start: " + String(e).slice(0, 300))), 20000)); })]);
  return { ctx, page, errs };
};

// Walk the surfaces. Returns [[text, where]]. `modelLine` texts (the "Name in the model" line) and raw results are not collected.
const walk = (page, light) => page.evaluate(async (light) => {
  const A = window.reteBuilding, S = A.shell, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SKIP = ".dat, .src, code, pre, kbd, #tp-console, #tp-results, #tp-validate, .gv-card, #tp-graph select, [data-model-name], [data-quoted]";   // [data-quoted]: Brick's own class labels, definitions and class names, quoted in English from Brick 1.5.0 (docs/building/brick.js); nothing else carries it
  const seen = new Map(); let where = "start";
  const add = (v, w) => { v = String(v).replace(/\s+/g, " ").trim(); if (v && v.length < 600 && !seen.has(v)) seen.set(v, [v, w || where]); };
  const col = () => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) { const p = n.parentElement; if (!p || /^(SCRIPT|STYLE)$/.test(p.tagName) || p.closest(SKIP)) continue; add(n.nodeValue); }
    for (const el of document.querySelectorAll("[title],[aria-label],[placeholder],[alt]")) { if (el.closest(SKIP)) continue; for (const a of ["title", "aria-label", "placeholder", "alt"]) { const v = el.getAttribute(a); if (v && !/^(Name in the model|Nombre en el modelo|Name im Modell):/.test(v)) add(v); } }
    for (const el of document.querySelectorAll("input[type=text]")) if (!el.closest(SKIP) && el.id !== "search") add(el.value);
  };
  const step = async (w, fn, ms = 200) => { where = w; try { await fn(); } catch (e) { add("ERROR " + e.message, "walker:" + w); } await sleep(ms); col(); };
  for (const [id] of S.RAIL) await step("side:" + id, () => S.openSide(id), 150);
  for (const [id] of S.TABS) await step("tab:" + id, () => S.openTab(id), id === "graph" ? 1500 : 250);
  for (const b of document.querySelectorAll("#menubar [aria-haspopup]")) await step("menu:" + b.textContent.trim(), async () => { b.click(); await sleep(100); }, 100).then(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  const sel = (id, w) => step(w, () => A.select(id), 160);
  // every house element, room, opening
  const nodes = A.graph.nodes, seenSig = new Set();
  for (const n of nodes) { const sig = n.c + "|" + n.k + "|" + (light ? n.l.replace(/\d+/g, "#") : n.n);   /* the quick walk takes one of each numbered family, the full walk (NAMES_REPORT) every element */ if (seenSig.has(sig)) continue; seenSig.add(sig); await sel(n.n, "select:" + n.c + ":" + n.l); }
  for (const r of A.roomByGuid.values()) await sel(r.guid, "select:room:" + r.label);
  const sys = A.systems;
  if (sys) {
    const types = new Set();
    for (const n of sys.nodes) { if (types.has(n.type) && !light) continue; types.add(n.type); await sel(n.id, "select:device:" + n.type); if (light && types.size > 40) break; }
    const kinds = new Set();
    for (const r of sys.runs) { const k = r.system + "|" + r.kind; if (kinds.has(k)) continue; kinds.add(k); await sel(r.id, "select:run:" + k); }
    for (const e of (A.structure && A.structure.list ? A.structure.list() : [])) { const k = "st:" + e.role; if (kinds.has(k) && !light) continue; kinds.add(k); await sel(e.id || e.guid, "select:structure:" + e.role); }
  }
  // the cellar: its room, the things in it, and what the three cellar tools return
  if (A.basement && A.basement.data) {
    for (const r of A.basement.rooms()) await sel(r.id, "select:cellar-room:" + r.id);
    for (const r of A.basement.data.rooms) for (const id of r.nodes) await sel(id, "select:cellar-thing:" + id);
    if (window.reteBuildingTools) for (const n of ["get_basement", "get_reservoir", "get_pool_drain"]) await step("tool:" + n, async () => { const r = await window.reteBuildingTools.call(n, {}); const walkR = (o, d) => { if (d > 8 || o == null) return; if (typeof o === "string") add(o, "tool:" + n); else if (typeof o === "object") for (const v of Object.values(o)) walkR(v, d + 1); }; walkR(r, 0); }, 50);
  }
  // the analysis panes with a result in them (Structure, Bridges, Wind, Equations, the analysis properties of a material): their member, section and element names are the data's
  if (window.__driveAnalysis) { try { await window.__driveAnalysis(step); } catch (e) { add("ERROR " + e.message, "walker:analysis"); } }
  A.clearSelection();
  // search
  const search = document.getElementById("search"); S.openSide("explore");
  for (const q of ["Wohnen", "living", "Innentuer", "interior door", "salón", "Küche", "kitchen", "Erdgeschoss", "ground floor", "Sparren", "rafter"]) await step("search:" + q, async () => { search.value = q; search.dispatchEvent(new Event("input", { bubbles: true })); }, 200);
  search.value = ""; search.dispatchEvent(new Event("input", { bubbles: true }));
  // context menu, first person
  const door = nodes.find((n) => n.c === "IfcDoor");
  if (A.contextMenu && door) await step("contextmenu", async () => { A.contextMenu.open(300, 300, { id: door.n }); await sleep(300); });
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  if (A.walk) await step("walk", async () => { await A.walk.enter({}); await sleep(900); col(); await A.walk.leave(); await sleep(300); }, 100);
  // scenarios (cards, the result of a few), SHACL reports, the guided tour, the instruments in the hand, a tripped breaker's marks, a photo
  const T0 = window.reteBuildingTools;
  await step("tab:scenarios", async () => { S.openTab("scenarios"); await sleep(500); const b = [...document.querySelectorAll("#tp-scenarios .scen-btn")].slice(0, light ? 4 : 10); for (const x of b) { x.click(); await sleep(700); col(); } }, 100);
  if (T0) {
    await step("validate", async () => { S.openTab("validate"); for (const e of (A.validate ? A.validate.examples() : []).slice(0, light ? 2 : 4)) { try { await A.validate.run({ id: e.id }); } catch { /* */ } await sleep(400); col(); } }, 100);
    await step("marks", async () => { try { await T0.call("apply_scenario", { id: "trip-rcd-1" }); } catch { /* */ } await sleep(800); }, 100);
    await step("photo", async () => { try { await T0.call("take_photo", { name: "names" }); } catch { /* */ } await sleep(400); }, 100);
    await step("instruments", async () => { try { const li = await T0.call("list_instruments", {}); for (const i of (li.instruments || li.items || li || []).slice(0, 12)) { try { await T0.call("select_instrument", { id: i.id }); await sleep(150); await T0.call("take_measurement", {}); } catch { /* */ } await sleep(150); col(); } } catch { /* */ } }, 100);
  }
  if (A.tour) await step("tour", async () => { A.tour.start(); await sleep(600); for (let i = 0; i < 8; i++) { try { A.tour.goTo(i); } catch { /* */ } await sleep(900); col(); } A.tour.stop(); }, 100);
  try { A.reset && A.reset("all"); } catch { /* */ }
  // canvas text so far
  for (const s of window.__canvasText) add(s, "canvas");
  // WebMCP tool results (names and display names)
  const tools = {};
  if (window.reteBuildingTools) for (const [n, a] of [["list_rooms", {}], ["list_elements", { limit: 400 }], ["list_states", {}], ["list_systems", {}], ["list_devices", { limit: 400 }], ["list_structure", {}], ["list_scenarios", {}]]) { try { tools[n] = await window.reteBuildingTools.call(n, a); } catch (e) { tools[n] = { error: String(e).slice(0, 100) }; } }
  S.openSide("explore"); S.closeBottom();
  return { seen: [...seen.values()], tools };
}, light);

// a hit: [token or raw name, text, where]
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// a token right after a hyphen is part of a data id in lower case (cat-wohnen, valve-bad-cold, cab-tv-out-schlafzimmer): ids are not names
const tokRe = new RegExp("(?<![\\p{L}-])(" + [...tokens.keys()].map(esc).join("|") + ")(?![\\p{L}])", "iu");
const rawList = [...raws.keys()].filter((r) => r.length >= 5).sort((a, b) => b.length - a.length);
const rawRe = new RegExp("(?<![\\p{L}\\d])(" + rawList.map(esc).join("|") + ")(?![\\p{L}\\d-])", "u");
// words the language itself owns (the data's labels of that language): not leaks there
function ownWords(lang) {
  const set = new Set(), walkO = (o, inL) => { if (o == null) return; if (typeof o === "string") { if (inL) for (const w of o.split(/[^\p{L}]+/u)) if (w.length >= 3) set.add(w.toLowerCase()); return; } if (typeof o === "object") for (const [k, v] of Object.entries(o)) walkO(v, inL || k === lang); };
  for (const d of [data.sys, data.land, data.weather]) walkO(d, false);
  return set;
}
function hits(seen, lang) {
  const own = lang === "en" ? new Set() : ownWords(lang), out = [];
  for (const [text, where] of seen) {
    if (where.startsWith("walker:")) { out.push({ w: "walker error", text, where }); continue; }
    const plain = text.replace(/(?<![p{L}d-])[a-z][a-z0-9]*(?:-[a-z0-9]+)+(?![p{L}d])/gu, " ");   // lower-case hyphenated words are data ids (cat-wohnen, wohnen-1, valve-bad-cold), not names
    const m = tokRe.exec(plain), r = rawRe.exec(text);
    if (r && lang !== "de") { out.push({ w: r[1], text: text.slice(0, 120), where }); continue; }
    if (r && lang === "de" && /[a-z]ue|ae|oe|^EG-|^OG-|-Ext-|-Int-/.test(r[1]) && !own.has(r[1].toLowerCase())) { out.push({ w: r[1], text: text.slice(0, 120), where }); continue; }
    if (m && !own.has(m[1].toLowerCase())) out.push({ w: m[1], text: text.slice(0, 120), where });
  }
  return out;
}

const result = {};
const IE = data.sys.i18n;
// what a language must show for the model's first name of each thing (the data's own tables)
const WANT = (lang) => ({ rooms: Object.fromEntries(Object.entries(IE.rooms).map(([k, v]) => [k, v[lang]])), houseElements: Object.fromEntries(Object.entries(IE.houseElements).map(([k, v]) => [k, v[lang]])), storeys: Object.fromEntries(Object.entries(IE.storeys).map(([k, v]) => [k, v[lang]])) });
const SEARCH = { en: ["Wohnen", "living room", "Innentuer-1", "interior door 1", "Sparren-3", "rafter 3"], es: ["Wohnen", "salón", "Innentuer-1", "puerta interior 1", "Sparren-3", "par 3"], de: ["Wohnen", "Innentuer-1", "Innentür 1", "Büro", "Buero", "Sparren 3"] };
const MORE = (page, lang) => page.evaluate(async ({ want, queries }) => {
  const A = window.reteBuilding, S = A.shell, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), N = await import("/building/names.js").catch(() => null), out = { bad: [], notes: {} };
  const dl = A.i18n.dl;
  // 1. every room, storey and element of the house has the data's name in this language, never the model's own spelling unless the data says so
  for (const n of A.graph.nodes) {
    const tbl = n.k === "Space" ? "rooms" : "houseElements", w = want[tbl][n.n] || want.houseElements[n.n], got = dl(tbl, n.n, n.l);
    if (w && got !== w) out.bad.push("name of " + n.l + ": " + got + " (data: " + w + ")");
  }
  A.graph.storeys.forEach((s, i) => { const got = dl("storeys", String(i), s.l); if (want.storeys[i] && got !== want.storeys[i]) out.bad.push("storey " + s.l + ": " + got); });
  // 2. the numbered families of names.js agree with the data (except the roof planes, which the data names as coverings)
  let fam = 0;
  for (const n of N ? A.graph.nodes : []) { if (/^Dach-/.test(n.l) || n.k === "Space") continue; const m = N.modelName(n.l, A.i18n.lang), w = want.houseElements[n.n]; if (m !== n.l) { fam++; if (w && m !== w) out.bad.push("family " + n.l + ": " + m + " (data: " + w + ")"); } }
  out.notes.families = fam;
  // 3. the inspector: the translated name in the header, the model's name in its own line
  const door = A.graph.nodes.find((n) => n.c === "IfcDoor" && /^Innentuer-1$/.test(n.l)), room = A.graph.nodes.find((n) => n.l === "Wohnen");
  A.select(door.n); await sleep(300);
  let orig = document.querySelector("#info .ins-orig[data-model-name]"), head = document.querySelector("#info .ins-head .t");
  out.notes.door = { head: head && head.textContent, orig: orig && orig.textContent };
  if (!orig || !/Innentuer-1/.test(orig.textContent)) out.bad.push("inspector of Innentuer-1 has no 'Name in the model' line with the model's name: " + (orig && orig.textContent));
  if (!head || head.textContent !== want.houseElements[door.n]) out.bad.push("inspector header of Innentuer-1: " + (head && head.textContent));
  A.select(room.n); await sleep(300); orig = document.querySelector("#info .ins-orig[data-model-name]"); head = document.querySelector("#info .ins-head .t");
  if (want.rooms[room.n] !== "Wohnen" && (!orig || !/Wohnen/.test(orig.textContent))) out.bad.push("inspector of the living room has no model-name line: " + (orig && orig.textContent));
  if (!head || head.textContent !== want.rooms[room.n]) out.bad.push("inspector header of the living room: " + (head && head.textContent));
  A.clearSelection();
  // 4. the search finds by the model's name and by the translated one
  const search = document.getElementById("search"); S.openSide("explore");
  out.notes.search = {};
  for (const q of queries) { search.value = q; search.dispatchEvent(new Event("input", { bubbles: true })); await sleep(250); const n = document.querySelectorAll("#list li[role=option]").length; out.notes.search[q] = n; if (!n) out.bad.push("search '" + q + "' finds nothing"); }
  search.value = ""; search.dispatchEvent(new Event("input", { bubbles: true }));
  // 5. WebMCP keeps the model's name and adds the display name
  const T = window.reteBuildingTools;
  if (T) {
    const lr = await T.call("list_rooms", {}), r0 = (lr.rooms || [])[0], le = await T.call("list_elements", { limit: 5 }), e0 = (le.items || [])[0];
    out.notes.tools = { room: r0 && [r0.label, r0.displayName], el: e0 && [e0.label, e0.displayName] };
    if (!r0 || !r0.label || r0.displayName !== want.rooms[r0.id]) out.bad.push("list_rooms keeps label and adds displayName: " + JSON.stringify(r0 && [r0.label, r0.displayName]));
    if (!e0 || !e0.label || e0.displayName !== want.houseElements[e0.id]) out.bad.push("list_elements keeps label and adds displayName: " + JSON.stringify(e0 && [e0.label, e0.displayName]));
    // a tool takes the model's name and the translated one
    const r1 = lr.rooms[0], viaModel = await T.call("go_to_room", { room: r1.label }).catch((e) => ({ error: String(e) })), viaShown = await T.call("go_to_room", { room: r1.displayName }).catch((e) => ({ error: String(e) }));
    if (viaModel.error || viaShown.error) out.bad.push("go_to_room by the model's name or the shown one: " + JSON.stringify([viaModel.error, viaShown.error]));
  }
  return out;
}, { want: WANT(lang), queries: SEARCH[lang] });
const PALETTE = async (page, q) => { await page.keyboard.press("Control+K"); await page.waitForSelector("#palette input", { timeout: 5000 }); await page.keyboard.type(q, { delay: 20 }); await page.waitForTimeout(500); const t = await page.evaluate(() => document.getElementById("palList") ? document.getElementById("palList").textContent : ""); await page.keyboard.press("Escape"); await page.waitForTimeout(200); return t; };
for (const lang of ["en", "es", "de"]) {
  const { ctx, page, errs } = await open(lang);
  await page.evaluate(installAnalysisDriver);
  const w = await walk(page, REPORT ? false : true);
  const h = hits(w.seen, lang);
  result[lang] = { n: w.seen.length, hits: h, tools: w.tools, seen: REPORT ? w.seen : null };
  notes[lang] = { texts: w.seen.length, hits: h.length };
  check(h.length === 0, `${lang}: no data name in the wrong language on ${w.seen.length} texts (${h.length}): ` + h.slice(0, 25).map((x) => `${x.w} in "${x.text}" @${x.where}`).join(" || "));
  const m = await MORE(page, lang);
  notes[lang].more = m.notes;
  check(m.bad.length === 0, `${lang}: names of the data, the inspector line, search and tools (${m.bad.length}): ` + m.bad.slice(0, 12).join(" || "));
  // the command palette finds by the model's name and by the translated one
  const want = { en: ["Wohnen", "living room"], es: ["Wohnen", "salón"], de: ["Wohnen", "Innentür"] }[lang];
  for (const q of want) { const txt = await PALETTE(page, q); check(txt.trim().length > 0 && !/No results|Nothing/i.test(txt.slice(0, 40)), `${lang}: the command palette finds "${q}": ` + txt.slice(0, 80)); }
  check(errs.length === 0, `${lang}: no page errors: ` + errs.join(" | "));
  {   // the phone layout (390 px): the same surfaces, the same detector
    const ph = await open(lang, { width: 390, height: 844 }), pw = await walk(ph.page, true), pHits = hits(pw.seen, lang);
    notes[lang].phone = { texts: pw.seen.length, hits: pHits.length };
    check(pHits.length === 0, `${lang} at 390 px: no data name in the wrong language on ${pw.seen.length} texts (${pHits.length}): ` + pHits.slice(0, 15).map((x) => `${x.w} in "${x.text}" @${x.where}`).join(" || "));
    check(ph.errs.length === 0, `${lang} at 390 px: no page errors: ` + ph.errs.join(" | "));
    await ph.ctx.close();
  }
  if (lang === "en") {
    // a switch of language reloads the page and every name comes out in the new one (the modules draw their names once at start)
    await Promise.all([page.waitForEvent("load", { timeout: 60000 }), page.evaluate(() => { window.reteBuilding.shell.changeLang("es"); })]);
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
    const sw = await page.evaluate(() => { const A = window.reteBuilding, n = A.graph.nodes.find((x) => x.l === "Wohnen"); return { lang: A.i18n.lang, room: A.i18n.dl("rooms", n.n, n.l), tree: [...document.querySelectorAll("#list li span:first-child")].slice(0, 400).map((e) => e.textContent) }; });
    check(sw.lang === "es" && sw.room === IE.rooms[Object.keys(IE.rooms).find((k) => IE.rooms[k].en === "Living room")].es && sw.tree.length > 50 && !sw.tree.some((x) => /Innentuer|EG-Fenster|Sparren-\d|Wand-Ext/.test(x)), "switching the language en -> es: the names on screen are Spanish after the reload: " + JSON.stringify([sw.lang, sw.room, sw.tree.slice(0, 4)]));
  }
  await ctx.close();
}
if (REPORT) {
  const dir = join(HERE, "../.cache"); await mkdir(dir, { recursive: true });
  // every distinct name of the data: where it comes from, which languages the data holds, and the first surface on which it showed up (by its English name, else its raw one)
  const firstSeen = (needle) => { if (!needle || needle.length < 3) return null; const s = result.en.seen.find(([text]) => text.includes(needle)); return s ? s[1] : null; };
  const inv = collect(data).map((e) => ({ name: e.raw, source: e.where, languages: { en: !!e.en, es: !!e.es, de: !!e.de, single: !(e.en || e.es || e.de) }, shownAt: firstSeen(e.en) || firstSeen(e.raw) }));
  await writeFile(join(dir, "tr-names-inventory.json"), JSON.stringify({ tokens: [...tokens.keys()], rawNames: raws.size, counts: { names: inv.length, withThreeLanguages: inv.filter((x) => x.languages.en && x.languages.es && x.languages.de).length, singleString: inv.filter((x) => x.languages.single).length, shownOnAScreen: inv.filter((x) => x.shownAt).length }, inventory: inv, hits: Object.fromEntries(Object.entries(result).map(([l, r]) => [l, r.hits])) }, null, 1));
  console.log(JSON.stringify({ fails, notes, report: Object.fromEntries(Object.entries(result).map(([l, r]) => [l, { n: r.n, hits: r.hits.length }])), sample: Object.fromEntries(Object.entries(result).map(([l, r]) => [l, r.hits.slice(0, 3000)])) }, null, 1));
  await browser.close(); process.exit(0);
}
await browser.close();
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
process.exit(fails.length ? 1 : 0);
