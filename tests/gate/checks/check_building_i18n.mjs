// The FZK-Haus page in Spanish and German (docs/building/i18n.js and i18n/*.js).
// Static part (no browser): every literal passed to t() in docs/building/*.js has a Spanish and a German text, the two
//   languages have the same keys in every pack, and placeholders ({n}) are the same on both sides.
// Browser part: with ?lang=es and ?lang=de the page starts, <html lang> is set, the shell shows translated text, names owned
//   by the data come out in that language, opening every panel, tab and menu asks for no text that lacks a translation, and
//   the language switch saves the choice and reloads into it. In English nothing is looked up.
// Needs the network (data.graphplaza.com). Usage: PGPORT=8090 node check_building_i18n.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const PORT = process.env.PGPORT || "8090";
const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../docs/building");
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

// ---------- static ----------
const packs = {};
for (const f of (await readdir(join(DIR, "i18n"))).filter((x) => x.endsWith(".js"))) packs[f] = (await import("data:text/javascript;charset=utf-8," + encodeURIComponent(await readFile(join(DIR, "i18n", f), "utf8")))).default;   // a data: URL is a module on every Node; a bare .js here is CommonJS on Node 18
const all = { es: {}, de: {} };
for (const [f, p] of Object.entries(packs)) {
  const es = Object.keys(p.es || {}), de = Object.keys(p.de || {});
  const onlyEs = es.filter((k) => !(k in p.de)), onlyDe = de.filter((k) => !(k in p.es));
  check(onlyEs.length === 0 && onlyDe.length === 0, `${f}: the same keys in es and de (only es: ${onlyEs.slice(0, 5).join(" | ")}; only de: ${onlyDe.slice(0, 5).join(" | ")})`);
  const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
  const badPh = es.filter((k) => ph(k) !== ph(p.es[k]) || (k in p.de && ph(k) !== ph(p.de[k])));
  check(badPh.length === 0, `${f}: placeholders kept in the translations: ${badPh.slice(0, 5).join(" | ")}`);
  const empty = [...es.filter((k) => !String(p.es[k]).trim()), ...de.filter((k) => !String(p.de[k]).trim())];
  check(empty.length === 0, `${f}: no empty translation: ${empty.slice(0, 5).join(" | ")}`);
  Object.assign(all.es, p.es); Object.assign(all.de, p.de);
}
notes.keys = Object.keys(all.es).length;
const used = new Set();
for (const f of (await readdir(DIR)).filter((x) => x.endsWith(".js"))) {
  const src = await readFile(join(DIR, f), "utf8");
  for (const m of src.matchAll(/(?<![\w.$])t\(\s*'((?:[^'\\\n]|\\.)*)'/g)) used.add(m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
  for (const m of src.matchAll(/(?<![\w.$])t\(\s*"((?:[^"\\\n]|\\.)*)"/g)) used.add(m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
}
const lacking = [...used].filter((k) => k && !(k in all.es && k in all.de));
notes.literals = used.size;
check(lacking.length === 0, `every literal passed to t() has es and de (${lacking.length} lack one): ${lacking.slice(0, 12).join(" | ")}`);

// ---------- browser ----------
const browser = await launchBrowser({ args: FZK_ARGS });
const open = async (lang, saved) => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 880 }, locale: "en-US" });
  const page = await ctx.newPage();
  await routeFzkData(page);
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  if (saved) await page.addInitScript((l) => { try { if (!sessionStorage.getItem("__once")) { localStorage.setItem("reteBuilding.lang", l); sessionStorage.setItem("__once", "1"); } } catch { /* */ } }, saved);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { ctx, page, errs };
};
// open every side panel, every bottom tab and every menu once, select a door, a structural element, a room and a device, open the
// context menu of the door and the first-person view in front of it, then give the page a moment. It returns every text and every
// title / aria-label / placeholder the page showed on the way, minus the places where data or code is shown as it is (SKIP below):
// the log's data column and source, code and pre, the console, results and validate tabs (SPARQL and its answers are data), the
// scenarios tab and the scenario / example buttons (the data's texts embed model names), the graph card (the stored triples) and the explanations of the ready
// queries (the buttons: they say which literal the query asks for, e.g. "Wohnen"), the graph's flow select (predicate IRIs).
const tour = (page) => page.evaluate(async () => {
  const A = window.reteBuilding, S = A.shell, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SKIP = ".dat, .src, code, select.eq-code, pre, kbd, #tp-console, #tp-results, #tp-validate, #tp-scenarios, .gv-card, #tp-graph select, .scen-btn, [data-model-name]";   // [data-model-name]: the "Name in the model" line shows the original on purpose (check_building_names)
  const seen = new Set();
  const col = () => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) { const p = n.parentElement; if (!p || /^(SCRIPT|STYLE)$/.test(p.tagName) || p.closest(SKIP)) continue; const v = n.nodeValue.replace(/\s+/g, " ").trim(); if (v) seen.add(v); }
    for (const el of document.querySelectorAll("[title],[aria-label],[placeholder]")) { if (el.closest(SKIP)) continue; for (const a of ["title", "aria-label", "placeholder"]) { const v = el.getAttribute(a); if (v && !/^(Name in the model|Nombre en el modelo|Name im Modell):/.test(v)) seen.add(v); } }
  };
  for (const [id] of S.RAIL) { S.openSide(id); await sleep(150); col(); }
  for (const [id] of S.TABS) { S.openTab(id); await sleep(id === "graph" ? 1500 : 250); col(); }
  for (const b of document.querySelectorAll("#menubar [aria-haspopup]")) { b.click(); await sleep(120); col(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await sleep(60); }
  const sel = async (id) => { try { A.select(id); await sleep(250); col(); } catch { /* */ } };
  const door = A.graph.nodes.find((n) => n.c === "IfcDoor" && /Haustuer/.test(n.l)) || A.graph.nodes.find((n) => n.c === "IfcDoor");
  await sel(door ? door.n : "Haustuer");
  const room = [...A.roomByGuid.values()][0]; if (room) await sel(room.guid);
  const se = A.structure && A.structure.list ? A.structure.list() : [];
  const strip = se.find((e) => /strip/.test(e.role)) || se.find((e) => !e.fromIfc) || se[0]; if (strip) await sel(strip.id || strip.guid);
  const wall = se.find((e) => e.fromIfc && /bearing/.test(e.role)); if (wall) await sel(wall.id || wall.guid);
  const dev = A.systems && A.systems.nodes.find((n) => n.type === "socket"); if (dev) await sel(dev.id);
  const thing = A.systems && A.systems.nodes.find((n) => n.type === "thermostat"); if (thing) await sel(thing.id);
  if (A.contextMenu && A.contextMenu.itemsFor && door) {
    try { for (const i of A.contextMenu.itemsFor({ id: door.n })) for (const v of [i.label, i.detail]) if (v) seen.add(String(v)); } catch { /* */ }
    try { A.contextMenu.open(300, 300, { id: door.n }); await sleep(300); col(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await sleep(100); } catch { /* */ }
  }
  A.clearSelection();
  let hud = null;
  if (A.walk && door) {   // first person: the page opens it in front of the front door, so the "use" hint names the door
    try { await A.walk.enter({}); await sleep(1000); col(); hud = [...document.querySelectorAll(".wk-target, .wk-use")].map((e) => e.textContent.trim()).join(" | "); await A.walk.leave(); await sleep(400); } catch { /* */ }
  }
  S.openSide("explore"); S.closeBottom();
  await sleep(300); col();
  // what must not show up: the model's own names where the language has another one, and raw type / role / property ids
  const dl = A.i18n.dl, esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // a model name that is also an ordinary word of the language (the German "First" is the ridge of a roof, the name of the ridge beam) is not a leak when the language's own texts of the data use it
  // (only the strings the data holds under this language's own key, `labels.de`, `descriptions.de`, are the language's words)
  const lex = new Set(); { const walkI = (o, d, inLang) => { if (d > 8 || o == null) return; if (typeof o === "string") { if (inLang) for (const w of o.split(/[^\p{L}]+/u)) if (w.length >= 4) lex.add(w); return; } if (typeof o === "object") for (const [k, v] of Object.entries(o)) walkI(v, d + 1, inLang || k === A.i18n.lang); }; walkI(A.systems || {}, 0, false); }
  const isWord = (name) => A.i18n.lang !== "en" && !/\s/.test(name) && lex.has(name);
  const raw = [...new Set(A.graph.nodes.filter((n) => String(n.l).length >= 5 && dl(n.k === "Space" ? "rooms" : "houseElements", n.n, n.l) !== n.l && !isWord(n.l)).map((n) => n.l))];
  const I = (A.systems && A.systems.i18n) || {};
  const ids = new Set();
  for (const t of ["nodeTypes", "roles", "stateVariables", "levels", "systems", "surfaceKinds", "boundaryKinds"]) for (const k of Object.keys(I[t] || {})) if (/[a-z][A-Z]|-/.test(k)) ids.add(k);
  for (const k of Object.keys(I.ifcClasses || {})) ids.add(k);
  for (const n of (A.systems ? A.systems.nodes : [])) for (const k of Object.keys(n.props || {})) if (/[a-z][A-Z]/.test(k)) ids.add(k);
  const reId = [...ids].map((k) => [k, new RegExp("(^|[^\\w-])" + esc(k) + "($|[^\\w-])")]);
  const rawRe = raw.map((r) => [r, new RegExp("(^|[^\\p{L}\\d])" + esc(r) + "($|[^\\p{L}\\d])", "u")]);
  // some of the data's own texts embed model names ("Retirar la correa de cumbrera (First)", the PV array on "Dach-2"): the data owns
  // them, so a text that holds one of them whole passes. Everything the page builds itself is still checked.
  const own = [], walk = (o, d) => { if (d > 7 || o == null) return; if (typeof o === "string") { if (o.length > 12 && rawRe.some((r) => r[1].test(o))) own.push(o); return; } if (typeof o === "object") for (const k of Object.keys(o)) { if (!["i18n", "label", "name", "en"].includes(k)) walk(o[k], d + 1); } };
  walk(A.systems, 0);
  const hits = [];
  for (const s of seen) {
    if (own.some((o) => s.includes(o))) continue;
    for (const r of rawRe) if (r[1].test(s)) { hits.push("name " + r[0] + " in: " + s.slice(0, 90)); break; }
    for (const [k, re] of reId) if (re.test(s)) { hits.push("id " + k + " in: " + s.slice(0, 90)); break; }
  }
  return { n: seen.size, raw: raw.length, ids: ids.size, hits: hits.slice(0, 30), nHits: hits.length, doorHint: hud, doorName: door ? dl("houseElements", door.n, door.l) : null };
});
const read = (page) => page.evaluate(() => {
  const A = window.reteBuilding, I = A.i18n, sys = A.systems;
  const txt = (sel) => { const e = document.querySelector(sel); return e ? e.textContent.trim() : null; };
  return {
    lang: I.lang, htmlLang: document.documentElement.lang, missing: [...I.missing],
    rail: [...document.querySelectorAll("#rail .rb")].map((b) => b.getAttribute("aria-label")),
    tabs: [...document.querySelectorAll("#btTabs [role=tab]")].map((b) => b.textContent.trim()),
    menus: [...document.querySelectorAll("#menubar [aria-haspopup]")].map((b) => b.textContent.trim()),
    status: txt("#status") || txt("[role=status]"),
    sysName: sys ? I.dl("systems", "heating") : null, sysEn: sys ? sys.i18n.systems.heating.en : null,
    closed: sys ? I.dl("stateValues", "closed") : null,
    devLabel: sys ? I.L(sys.nodes[0]) : null, devWant: sys ? sys.nodes[0].labels : null,
    tools: window.reteBuildingTools ? window.reteBuildingTools.list().map((t) => t.name).length : null,
  };
});

const WANT = { es: { rail: "Explorar", tab: "SPARQL", menu: "Vista" }, de: { rail: "Erkunden", tab: "SPARQL", menu: "Ansicht" } };
// the running line over the top bar (building.html #mq, filled by marquee.js): the sequence laid out at least twice (the copies hidden from assistive technology, their links
// out of the tab order), the visible width covered by text at two moments, every tip of marquee.js TIPS shown in the page's language, the label, the links, no horizontal scroll
const MQ_LINKS = "https://dotrete.io https://h4ck1ng.science";
const readMq = (page) => page.evaluate(async () => {
  const M = await import("/building/marquee.js"), I = await import("/building/i18n.js"), mq = document.getElementById("mq"), tr = mq && mq.querySelector(".mq-t.mq-js"); if (!tr) return null;
  const units = [...tr.querySelectorAll(".mq-u")], R = mq.getBoundingClientRect();
  const cover = () => { const r0 = units[0].getBoundingClientRect(), r1 = units[units.length - 1].getBoundingClientRect(); return r0.left <= R.left + 0.5 && r1.right >= R.right - 0.5; };
  const c1 = cover(); await new Promise((r) => setTimeout(r, 1500)); const c2 = cover();
  const shown = [...units[0].querySelectorAll(".mq-i")].map((e) => e.textContent.trim());
  return { units: units.length, cover: [c1, c2], lang: I.lang, tips: M.TIPS.map((k) => ({ k, v: I.t(k), shown: shown.includes(I.t(k)) })), intro: shown.slice(0, 2),
    copies: units.slice(1).every((u) => u.getAttribute("aria-hidden") === "true" && [...u.querySelectorAll("a")].every((a) => a.tabIndex === -1)) && units[0].getAttribute("aria-hidden") !== "true" && [...units[0].querySelectorAll("a")].every((a) => a.tabIndex === 0),
    aria: mq.getAttribute("aria-label"), links: [...units[0].querySelectorAll("a")].map((a) => a.getAttribute("href")), scrollW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), w: innerWidth };
});
const mqOk = (mq, en) => mq && mq.units >= 2 && mq.cover.every(Boolean) && mq.copies && mq.links.join(" ") === MQ_LINKS && mq.scrollW <= mq.w && mq.tips.every((x) => x.shown && (en ? x.v === x.k : x.v !== x.k)) && (en ? mq.aria === "About this page" : mq.aria && mq.aria !== "About this page");
const mqWhy = (mq) => JSON.stringify(mq && { ...mq, tips: mq.tips.filter((x) => !x.shown || x.v === x.k).map((x) => x.k) });
for (const lang of ["es", "de"]) {
  const { ctx, page, errs } = await open(lang);
  const tr = await tour(page);
  const r = await read(page);
  notes[lang] = { missing: r.missing.length, rail: r.rail, tabs: r.tabs, menus: r.menus };
  check(r.lang === lang && r.htmlLang === lang, `${lang}: the page runs in that language and says so on <html>: ` + JSON.stringify([r.lang, r.htmlLang]));
  check(r.rail.includes(WANT[lang].rail) && r.tabs.includes(WANT[lang].tab) && r.menus.includes(WANT[lang].menu), `${lang}: rail, tabs and menus are translated: ` + JSON.stringify([r.rail, r.tabs, r.menus]));
  check(r.sysName && r.sysName !== r.sysEn && r.devLabel === r.devWant[lang] && r.closed && r.closed !== "closed", `${lang}: names owned by the data come out in the language: ` + JSON.stringify([r.sysName, r.devLabel, r.closed]));
  check(r.missing.length === 0, `${lang}: a tour of every panel, tab and menu asks for no untranslated text (${r.missing.length}): ` + r.missing.slice(0, 15).join(" | "));
  check(errs.length === 0, `${lang}: no page errors: ` + errs.join(" | "));
  notes[lang].seen = tr.n; notes[lang].sentinels = [tr.raw, tr.ids];
  check(tr.raw > 5 && tr.ids > 20, `${lang}: the sentinel lists were built from the data (names ${tr.raw}, ids ${tr.ids})`);
  check(tr.nHits === 0, `${lang}: no raw model name or type / role / property id in the text of the tour (${tr.nHits}): ` + tr.hits.slice(0, 12).join(" || "));
  // the running line over the top bar: both texts and its label in the language, its two links as they are
  const mq = await readMq(page);
  check(mqOk(mq, false), `${lang}: the running line over the top bar is in the language (every tip translated), always full of text, its copies hidden from assistive technology, its two links, no horizontal scroll: ` + mqWhy(mq));
  // first person now starts at the garden gate (first entry), so the hint under the crosshair names what is in front of the walker there, not the front door: it must be in the language and not the English "Use"
  check(tr.doorName && tr.doorName !== "Haustuer" && /(Usar|Abrir|Benutzen|Öffnen|Tür|Puerta|puerta|Tor|portón|Verja|verja)/.test(tr.doorHint || "") && !/(^| )Use( |$)/.test(tr.doorHint || ""), `${lang}: the first-person hint under the crosshair is in the language (the front door's name is ${tr.doorName}): ` + tr.doorHint);
  // one concept, one word: the glossary wins over the data's own names, and the search knows the everyday words
  const gl = await page.evaluate(async () => {
    const a = window.reteBuilding, I = await import("/building/i18n.js"), o = {};
    o.breakerType = a.svc.names.type("breaker"); o.rcdType = a.svc.names.type("rcd"); o.socketType = a.svc.names.type("socket");
    o.breakerLabel = I.L(a.systems.nodes.find((n) => n.type === "breaker").labels, "");
    o.finds = Object.fromEntries(["enchufe", "toma de corriente", "magnetotérmico", "automático", "Steckdose", "Tür", "Sicherung", "FI-Schalter"].map((q) => [q, a.svc.find({ text: q.toLowerCase() }).length]));
    o.inspector = (a.select("sock-buero-1"), document.getElementById("info").textContent);
    return o;
  });
  const GW = { es: { breaker: /interruptor automático/i, rcd: /diferencial/i, socket: /toma de corriente/i, find: ["enchufe", "toma de corriente", "magnetotérmico", "automático"] }, de: { breaker: /Leitungsschutzschalter/, rcd: /FI-Schutzschalter/, socket: /Steckdose/, find: ["Steckdose", "Tür", "Sicherung", "FI-Schalter"] } }[lang];
  check(GW.breaker.test(gl.breakerType) && GW.rcd.test(gl.rcdType) && GW.socket.test(gl.socketType) && !/magnetot|Fehlerstromschutzschalter/.test(gl.breakerType + gl.rcdType + gl.breakerLabel + gl.inspector), `${lang}: breaker, RCD and socket have one word each, the data's other words are replaced: ` + JSON.stringify([gl.breakerType, gl.rcdType, gl.socketType, gl.breakerLabel]));
  check(GW.find.every((q) => gl.finds[q] > 0 || q === "Tür"), `${lang}: the search finds sockets and breakers by the everyday words: ` + JSON.stringify(gl.finds));
  // the tools an agent sees stay English
  const tool = await page.evaluate(() => window.reteBuildingTools.call("get_state", {}).then((v) => JSON.stringify(v).slice(0, 4000)));
  check(/"mode":\s*"orbit"/.test(tool) || /orbit/.test(tool), `${lang}: WebMCP results keep their English values`);
  await ctx.close();
}

// English: nothing is looked up, the packs are not fetched
{
  const { ctx, page, errs } = await open("");
  const reqs = await page.evaluate(() => performance.getEntriesByType("resource").map((e) => e.name).filter((n) => /\/i18n\/\w+\.js/.test(n)));
  const r = await read(page);
  check(r.lang === "en" && r.missing.length === 0 && reqs.length === 0 && r.rail.includes("Explore"), "en: the default, no pack fetched, English text: " + JSON.stringify([r.lang, reqs, r.rail]));
  const mq = await readMq(page);
  check(mqOk(mq, true), "en: the running line over the top bar says what the page is and every tip, always full of text, its copies hidden from assistive technology, its two links: " + mqWhy(mq));
  check(errs.length === 0, "en: no page errors: " + errs.join(" | "));
  // the switch: saves, reloads, comes back in German with the view kept
  const before = await page.evaluate(() => { const A = window.reteBuilding; A.setVisibility && A.setVisibility({ roof: false }); return { has: !!(A.shell && A.shell.changeLang), btn: !!document.getElementById("langBtn") }; });
  check(before.has && before.btn, "the language switch exists (top bar button and app.shell.changeLang): " + JSON.stringify(before));
  if (before.has) {
    await Promise.all([page.waitForEvent("load", { timeout: 60000 }), page.evaluate(() => { window.reteBuilding.shell.changeLang("de"); })]);
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
    const a = await page.evaluate(() => ({ lang: window.reteBuilding.i18n.lang, saved: localStorage.getItem("reteBuilding.lang"), roof: window.reteBuilding.getVisibility().roof, q: location.search }));
    check(a.lang === "de" && a.saved === "de" && !/lang=/.test(a.q), "changing the language saves it and reloads into it: " + JSON.stringify(a));
    check(a.roof === false, "the view survives the language change (the roof stays hidden): " + JSON.stringify(a));
  }
  await ctx.close();
}
await browser.close();
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
process.exit(fails.length ? 1 : 0);
