// The ready SPARQL examples of the FZK-Haus viewer (docs/building/examples.js, queries.js, the Queries panel in ui.js, the console's pickers):
// every example of the catalogue runs on the live graphs and answers (no error, at least its stated number of rows, the things it names light up in 3D),
// the nearest-things example reads the house and the services in one query and equals a brute-force computation from the positions in the graph,
// the selection examples use what is selected (and say so when nothing is), the weather join recomputes from the weather data of the page, the labels
// come in the language of the page (English here; Spanish and German in check_building_queries_lang.mjs), the categories and their counts match the catalogue, list_examples sees them.
// Times: every store is loaded before the examples run (timed apart), and an example's time is bounded by BUDGET_FACTOR x a calibration query of the same page (a full scan of the merged store).
// Needs the network (data.graphplaza.com: the house, the services and the weather files; or FZK_SYSTEMS_DIR / FZK_WEATHER_DIR, see _fzk_data.mjs).
// Usage: PGPORT=8090 node check_building_queries.mjs        (about two minutes)
import { launchBrowser } from "./_browser.mjs";
import { FZK_ARGS } from "./_fzk_data.mjs";
import { open as openPage, RUN_ALL } from "./_fzk_queries.mjs";

const PORT = process.env.PGPORT || "8090";
// one example, from the click to the rows, at most this many times the calibration (a COUNT over every triple of the merged store, the best of three, measured in the same page):
// measured 2026-11-30 at normal speed, software GL: the calibration 16.5 ms and the slowest example (weather.hottest-day, a join of the year's daily collections) 532 ms, 32 times it;
// the factor leaves 2.5 times that for a slow runner's noise (both scale with the machine). The time to build a store (the merged one, the session ones) is reported apart (notes.calibration.stores)
const BUDGET_FACTOR = 80;
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const open = (browser, lang) => openPage(browser, lang, PORT);

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, bad } = await open(browser, "");
  const ev = (f, a) => page.evaluate(f, a);
  const call = (name, args) => page.evaluate(([n, a]) => window.reteBuildingTools.call(n, a).then((v) => ({ v }), (e) => ({ err: String(e.message || e) })), [name, args || {}]);
  check(await ev(() => !!window.reteBuilding.svc && !!window.reteBuilding.weather), "the services layer and the weather loaded (live files or FZK_SYSTEMS_DIR / FZK_WEATHER_DIR)");

  // ---- the catalogue and its categories
  const cat = await ev(async () => {
    const A = window.reteBuilding, X = await import("/building/examples.js"), Q = await import("/building/queries.js");
    const ex = A.examples, ids = ex.map((e) => e.id), by = {};
    for (const e of ex) by[e.category] = (by[e.category] || 0) + 1;
    const chips = {}; document.querySelectorAll(".qx-chip").forEach((b) => { chips[b.dataset.cat] = { n: +b.querySelector(".n").textContent, hidden: b.hidden }; });
    return { n: ex.length, unique: new Set(ids).size === ids.length, by, cats: X.CATEGORIES.map((c) => c.id), chips, avail: ex.filter(Q.exampleAvailable).length, rows: document.querySelectorAll(".qx-row").length, fields: ex.every((e) => e.id && e.category && e.title && e.description && e.graph && e.store && e.level && "needs" in e && Array.isArray(e.highlight) && typeof e.expect === "string"),
      graphs: [...new Set(ex.map((e) => JSON.stringify(e.graph)))], levels: [...new Set(ex.map((e) => e.level))], hasAll: Object.keys(chips).join() };
  });
  notes.examples = cat.n; notes.categories = cat.by;
  check(cat.n >= 60 && cat.n <= 200 && cat.unique && cat.fields, "the catalogue: " + cat.n + " examples with id, category, title, description, graph, store, level, needs, highlight, expect: " + JSON.stringify({ unique: cat.unique, fields: cat.fields }));
  check(cat.cats.every((c) => (cat.by[c] || 0) >= 4) && Object.keys(cat.by).every((c) => cat.cats.includes(c)), "every category has at least four examples and every example a known category: " + JSON.stringify(cat.by));
  check(cat.rows === cat.n && cat.avail === cat.n, `the panel has a row per example (${cat.rows}) and all of them are available with the services and the weather (${cat.avail})`);
  check(cat.hasAll.startsWith("all,") && cat.chips.all.n === cat.n && cat.cats.every((c) => cat.chips[c] && cat.chips[c].n === cat.by[c] && !cat.chips[c].hidden), "the chips: All first, then every category, each with its count of the catalogue: " + JSON.stringify(cat.chips));

  // ---- the Queries panel: chips filter, the search filters, the keyboard reaches the rows
  const pn = await ev(async () => {
    const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)), vis = () => [...document.querySelectorAll(".qx-row")].filter((r) => !r.hidden).length;
    A.shell.openSide("query"); await sl(200);
    const o = { all: vis() }, ch = (id) => document.querySelector(`.qx-chip[data-cat="${id}"]`);
    ch("structure").click(); await sl(50); o.structure = vis(); o.pressed = ch("structure").getAttribute("aria-pressed"); o.allPressed = ch("all").getAttribute("aria-pressed");
    const s = document.getElementById("qxSearch"); s.value = "socket"; s.dispatchEvent(new Event("input")); await sl(50); o.structureSocket = vis(); ch("all").click(); await sl(50); o.socket = vis(); o.socketChip = +ch("electrical").querySelector(".n").textContent;
    s.value = "zzzzqq"; s.dispatchEvent(new Event("input")); await sl(50); o.none = vis(); o.noneMsg = !document.getElementById("qxEmpty").hidden;
    s.value = ""; s.dispatchEvent(new Event("input")); await sl(50); o.back = vis();
    o.focusable = [...document.querySelectorAll(".qx-row .qbtn, .qx-row .qx-ed, .qx-chip, #qxSearch")].every((b) => b.tabIndex >= 0 && (b.tagName !== "BUTTON" || b.type === "button"));
    o.badges = [...document.querySelectorAll(".qx-row")].every((r) => r.querySelector(".qx-meta .badge")); o.needsMarks = document.querySelectorAll(".qx-meta .need").length;
    o.needsN = A.examples.filter((e) => e.needs).length; o.rowTitle = document.querySelector(".qx-row .qbtn").childNodes[0].textContent === A.examples[0].title;
    return o;
  });
  check(pn.all === cat.n && pn.structure === cat.by.structure && pn.pressed === "true" && pn.allPressed === "false", "chips: All shows everything, Structure only its examples, aria-pressed follows: " + JSON.stringify(pn));
  check(pn.structureSocket < pn.structure && pn.socket > 0 && pn.socket < pn.all && pn.none === 0 && pn.noneMsg && pn.back === pn.all, "search: it narrows the list by title and description, says so when nothing matches, and clears: " + JSON.stringify(pn));
  check(pn.focusable && pn.badges && pn.needsMarks === pn.needsN && pn.rowTitle, "rows: each has a graph badge, the ones that need a selection say so, buttons are keyboard reachable: " + JSON.stringify([pn.focusable, pn.badges, pn.needsMarks, pn.needsN]));

  // ---- every example, in English
  const runEn = await ev(RUN_ALL, "en"), en = runEn.recs, calMs = Math.max(1, runEn.calibration.ms), BUDGET_MS = Math.round(BUDGET_FACTOR * calMs); notes.calibration = { ...runEn.calibration, budgetMs: BUDGET_MS };
  const byId = Object.fromEntries(en.map((r) => [r.id, r]));
  const errsEx = en.filter((r) => r.err); check(errsEx.length === 0, "every example runs without an error: " + errsEx.slice(0, 5).map((r) => r.id + ": " + r.err).join(" | "));
  const few = en.filter((r) => !r.err && !r.allowEmpty && r.rows < r.minRows); check(few.length === 0, "every example returns at least the rows it states: " + few.slice(0, 6).map((r) => `${r.id} ${r.rows}<${r.minRows}`).join(" | "));
  // the Land category: the queries of the land data set (rete/data/cad/land/queries), with the row counts of their stored results, but crown-conflicts: the land data set's own file answers 5, the page's merged store 4 (one party's label is in a graph the page's merge does not hold; reported as a data note) (3 of them join the services or the weather in the merged store)
  const LAND_ROWS = { "land.trees": 8, "land.made-ground": 6, "land.covers": 12, "land.runs-in-roots": 3, "land.crown-conflicts": 4, "land.frost-species": 3 };
  check(Object.entries(LAND_ROWS).every(([id, n]) => byId[id] && byId[id].rows === n), "the Land examples return the row counts of the land data set's own results: " + JSON.stringify(Object.keys(LAND_ROWS).map((id) => [id, byId[id] && byId[id].rows])));
  const hl = en.filter((r) => !r.err && !(r.allowEmpty && r.rows === 0) && r.highlight && (r.idx + r.picks !== r.wantThings || r.wantThings === 0)); check(hl.length === 0, "the highlight is the distinct things of the highlight columns that exist in the page (and there are some): " + hl.slice(0, 6).map((r) => `${r.id} lit ${r.idx + r.picks} of ${r.wantThings}`).join(" | "));
  const hid = en.filter((r) => r.hiddenShown && r.hiddenShown.length); check(hid.length === 0, "the helper IRI columns are not in the table: " + hid.slice(0, 3).map((r) => r.id).join(","));
  const lang = en.filter((r) => !r.err && !(r.allowEmpty && r.rows === 0) && (r.nLabelBad > 0 || !r.queryLang)); check(lang.length === 0, "English: labels come out in the page language: " + lang.slice(0, 4).map((r) => r.id + " " + JSON.stringify(r.badLabels)).join(" | "));
  const clk = en.filter((r) => !r.err && !(r.allowEmpty && r.rows === 0) && r.highlight && r.clickable === 0); check(clk.length === 0, "the rows that name things are clickable (they carry a reference): " + clk.slice(0, 3).map((r) => r.id).join(","));
  const slow = en.filter((r) => r.ms > BUDGET_MS); check(slow.length === 0, `each example answers within ${BUDGET_FACTOR} x the calibration query (${calMs} ms): ${BUDGET_MS} ms: ` + slow.map((r) => r.id + " " + r.ms).join(" | "));
  notes.slowest = [...en].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 5).map((r) => `${r.id} ${r.ms} ms (${(r.ms / calMs).toFixed(1)} x; the engine ${r.qms} ms)`);
  notes.highlighting = en.filter((r) => r.highlight && !r.err).length; notes.noSelectionNeeded = en.filter((r) => !r.needs).length;

  // ---- the nearest things: house and services in one query, sorted, equal to a brute-force computation from the graph's positions
  const near = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), X = await import("/building/examples.js"), { cleanTerm, runSparql } = Q, base = X.IRI_BASE;
    A.clearSelection();
    const e = A.examples.find((x) => x.id === "geometry.near-stair"), r = await Q.runEntry(e, null, { quiet: true });
    const d = await runSparql(X.withPrefixes(`SELECT ?thing ?type ?x ?y ?z WHERE { ?thing a bot:Element ; cad:ifcClass ?type ; geo3:x ?x ; geo3:y ?y ; geo3:z ?z }`), null, { quiet: true });
    const all = d.rows.map((row) => ({ iri: row.thing.slice(1, -1), type: cleanTerm(row.type), p: [+cleanTerm(row.x), +cleanTerm(row.y), +cleanTerm(row.z)] }));
    const stair = all.find((x) => x.type === "IfcStair"), skip = new Set(["IfcOpeningElement", "IfcAnnotation", "IfcVirtualElement"]);
    const rank = all.filter((x) => x !== stair && !skip.has(x.type)).map((x) => ({ ...x, d: Math.hypot(x.p[0] - stair.p[0], x.p[1] - stair.p[1], x.p[2] - stair.p[2]) })).sort((a, b) => a.d - b.d);
    const m = r.rows.map((row) => +row.m), parts = r.rows.map((row) => row.part), refs = r.rows.map((row) => row.__ref && row.__ref.label);
    const top10 = rank.slice(0, 10), cut = top10[9].d - 0.02, mustHave = rank.filter((x) => x.d < cut).map((x) => x.iri);
    const got = new Set(refs.map((ref) => ref && (ref.i != null ? base + A.graph.nodes[ref.i].n : A.systems.base + ref.p)));
    // the services devices: the positions of the page (the JSON) are the positions in the graph
    let worst = 0, n = 0; for (const x of all) if (x.iri.startsWith(A.systems.base)) { const t = A.svc.thingFor(x.iri.slice(A.systems.base.length)); if (t && t.d.p) { n++; worst = Math.max(worst, Math.hypot(t.d.p[0] - x.p[0], t.d.p[1] - x.p[1], t.d.p[2] - x.p[2])); } }
    // the same, from the page's own index of the services (positions p) and the house's geo3 centres: the nearest services thing to the stair
    const sv = all.filter((x) => x.iri.startsWith(A.systems.base)).map((x) => ({ id: x.iri.slice(A.systems.base.length), d: Math.hypot(x.p[0] - stair.p[0], x.p[1] - stair.p[1], x.p[2] - stair.p[2]) })).sort((a, b) => a.d - b.d)[0];
    return { n: r.rows.length, sorted: m.every((v, i) => i === 0 || v >= m[i - 1]), parts: [...new Set(parts)], diff: Math.max(...m.map((v, i) => Math.abs(v - top10[i].d))), mustHave: mustHave.every((i) => got.has(i)), nMust: mustHave.length,
      house: parts.filter((p) => p === "House").length, services: parts.filter((p) => p !== "House").length, highlighted: [r.kinds.elements + r.kinds.rooms, r.kinds.devices + r.kinds.structure + r.kinds.runs], worst, devices: n, nearestService: sv, graphTotal: all.length, desc: e.description.length > 20, graph: e.graph };
  });
  notes.nearest = { parts: near.parts, devicesChecked: near.devices, worstPositionGapM: +near.worst.toFixed(4) };
  check(near.n === 10 && near.sorted && near.diff < 0.0101 && near.mustHave, "nearest the staircase: ten rows sorted by distance, equal to the brute force over the positions of the graph: " + JSON.stringify({ n: near.n, sorted: near.sorted, diff: near.diff, mustHave: near.mustHave, nMust: near.nMust }));
  check(near.house >= 1 && near.services >= 1 && near.parts.length >= 3 && Array.isArray(near.graph), "nearest the staircase: the answer holds house elements and services things of several systems in one table: " + JSON.stringify(near.parts));
  check(near.highlighted[0] >= 1 && near.highlighted[1] >= 1, "nearest the staircase: house elements and services things both light up: " + JSON.stringify(near.highlighted));
  check(near.devices >= 250 && near.worst < 0.02, `the positions of the services in the graph are the positions of the page (${near.devices} devices, worst gap ${near.worst.toFixed(4)} m)`);

  // ---- selection examples: the selection fills the query (real IRI), nothing selected says so, the results follow the selection
  const sel = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), X = await import("/building/examples.js"), sl = (ms) => new Promise((r) => setTimeout(r, ms)), o = {};
    A.clearSelection();
    const inRoom = A.examples.find((x) => x.id === "geometry.in-room"), w2 = A.examples.find((x) => x.id === "geometry.within-2m"), nearSel = A.examples.find((x) => x.id === "geometry.near-selected");
    o.noSelReady = inRoom.ready; o.noSelText = /Nothing is selected/.test(inRoom.text); const rn = await Q.runEntry(inRoom, null, { quiet: true }); o.noSelRun = !!rn.needsSelection;
    const room = [...A.graph.nodes].find((n) => n.k === "Space" && n.l === "Küche"); A.select(room);
    o.roomReady = inRoom.ready && nearSel.ready; o.hasIri = inRoom.text.includes("<" + X.IRI_BASE + room.n + ">") && nearSel.text.includes("<" + X.IRI_BASE + room.n + ">") && /# Selection/.test(inRoom.text);
    o.wallOnlyNeedsSel = A.examples.find((x) => x.id === "structure.carried-by").ready;
    const r = await Q.runEntry(inRoom, null, { quiet: true });
    // in the room: what the graph says is in it, from the page's side: the services things whose room is this one
    const mine = A.svc.nodes.filter((t) => t.d.room === room.n).map((t) => t.id), ids = new Set(r.picks);
    o.inRoomRows = r.rows.length; o.inRoomDevices = mine.length; o.inRoomAll = mine.every((id) => ids.has(id)); o.kinds = r.kinds;
    const rs = await Q.runEntry(nearSel, null, { quiet: true }), ms = rs.rows.map((x) => +x.m);
    o.nearSel = rs.rows.length; o.nearSelSorted = ms.every((v, i) => i === 0 || v >= ms[i - 1]); o.nearSelNotSelf = !rs.rows.some((x) => x.__ref && x.__ref.label && x.__ref.label.i === room.i);
    // a room is not a wall: the wall examples need no room, the room examples refuse a wall
    const wall = [...A.graph.nodes].find((n) => n.c === "IfcWallStandardCase"); A.select(wall); o.roomExampleOnWall = inRoom.ready;
    const onWall = A.examples.find((x) => x.id === "geometry.on-wall"), rw = await Q.runEntry(onWall, null, { quiet: true }); o.onWallRows = rw.rows.length;
    const dev = A.svc.nodes.find((t) => t.d.type === "socket"); A.select(dev.id);
    const rr = await Q.runEntry(w2, null, { quiet: true }), md = rr.rows.map((x) => +x.m);
    o.within = rr.rows.length; o.withinOk = md.every((v) => v <= 2) && md.every((v, i) => i === 0 || v >= md[i - 1]); o.withinHasRuns = rr.kinds.runs > 0;
    // through the panel: with a room selected, click the example and see the status line and the console text
    A.select(room); const k = A.examples.findIndex((x) => x.id === "geometry.in-room"); document.querySelectorAll(".qbtn")[k].click();
    for (let n = 0; n < 100 && !(A.results.get() && A.results.get().entry === "geometry.in-room"); n++) await sl(100);
    o.panelRows = A.results.get() && A.results.get().rows.length; o.meta = document.getElementById("qmeta").textContent; o.console = /# Selection: .*Küche|# Selection/.test(A.console.getText()) && A.console.getText().includes(X.IRI_BASE + room.n);
    o.last = /last run/.test(document.querySelectorAll(".qx-row")[k].textContent); o.layerMsg = /highlighted/.test(o.meta);
    // nothing selected, click the example: a message, no result
    A.clearSelection(); A.clearResult(); document.querySelectorAll(".qbtn")[k].click(); await sl(300);
    o.noSelMeta = document.getElementById("qmeta").textContent; o.noResult = !A.results.get();
    return o;
  });
  check(!sel.noSelReady && sel.noSelText && sel.noSelRun && sel.roomReady && sel.hasIri && !sel.wallOnlyNeedsSel === false, "selection examples: not ready with nothing selected (the text says which sample it uses), the real IRI and a # Selection note once a room is selected: " + JSON.stringify([sel.noSelReady, sel.noSelText, sel.noSelRun, sel.roomReady, sel.hasIri, sel.wallOnlyNeedsSel]));
  check(sel.inRoomRows > 5 && sel.inRoomAll && sel.inRoomDevices > 5 && sel.kinds.devices > 0, `what is in the selected room holds every services thing of the page that is in that room (${sel.inRoomDevices}) and the rows: ${sel.inRoomRows}`);
  check(sel.nearSel === 10 && sel.nearSelSorted && sel.nearSelNotSelf && !sel.roomExampleOnWall && sel.onWallRows >= 2, "nearest the selected thing: ten rows, sorted, not itself; a room example is not ready on a wall; what is on a wall answers: " + JSON.stringify([sel.nearSel, sel.nearSelSorted, sel.nearSelNotSelf, sel.roomExampleOnWall, sel.onWallRows]));
  check(sel.within >= 3 && sel.withinOk && sel.withinHasRuns, "within 2 m of a socket: sorted, all within two metres, cables and pipes included: " + JSON.stringify([sel.within, sel.withinOk, sel.withinHasRuns]));
  check(sel.panelRows > 5 && sel.console && sel.last && sel.layerMsg && /highlighted: /.test(sel.meta), "a click in the panel runs the example on the selection, loads its text in the console, remembers the last run and says what lit up: " + sel.meta);
  check(/Select a room first/.test(sel.noSelMeta) && sel.noResult, "a click with nothing selected says what to select and shows no result: " + sel.noSelMeta);

  // ---- show only these, layers switched on for the result, kinds in the status line
  const only = await ev(async () => {
    const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms));
    A.clearSelection(); A.clearResult(); await A.svc.layers.get("structure").setVisible(false);
    const k = A.examples.findIndex((x) => x.id === "structure.lintels"); document.querySelectorAll(".qbtn")[k].click();
    for (let n = 0; n < 100 && !(A.results.get() && A.results.get().entry === "structure.lintels"); n++) await sl(100);
    const o = { meta: document.getElementById("qmeta").textContent, structureOn: A.svc.layerState().find((l) => l.id === "structure").visible, btn: !!document.getElementById("qOnly") };
    document.getElementById("qOnly").click(); await sl(100);
    o.only = A.uiView.only; o.visibleLayers = A.svc.layerState().filter((l) => l.visible).map((l) => l.id); o.label = document.getElementById("qOnly").textContent;
    document.getElementById("qOnly").click(); await sl(100);
    o.back = !A.uiView.only; o.layersBack = A.svc.layerState().filter((l) => l.visible).length > 5;
    A.clearResult(); return o;
  });
  check(only.btn && only.structureOn && /structure parts 16/.test(only.meta) && /layers switched on: Structure/.test(only.meta), "a result of structure parts switches the hidden Structure layer on and says how many of each kind lit up: " + only.meta);
  check(only.only === true && only.visibleLayers.join() === "structure" && only.back && only.layersBack, "Show only these keeps the result's layers (and not the house outside it), Show everything puts them back: " + JSON.stringify([only.only, only.visibleLayers, only.back, only.layersBack]));

  // ---- the console: the same catalogue, categories, the store of a weather example
  const con = await ev(async () => {
    const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)), Q = await import("/building/queries.js"), o = {};
    A.shell.openTab("console"); await sl(300);
    const cs = document.getElementById("conCat"), pick = document.getElementById("conPick"), st = document.getElementById("conStore");
    o.cats = [...cs.options].map((x) => x.textContent); o.groups = [...pick.querySelectorAll("optgroup")].map((g) => g.children.length); o.total = o.groups.reduce((a, b) => a + b, 0);
    cs.value = "weather"; cs.dispatchEvent(new Event("change")); await sl(50); o.weatherOpts = pick.querySelectorAll("option[value]:not([value=''])").length;
    pick.value = String(A.examples.findIndex((x) => x.id === "weather.hottest-day")); pick.dispatchEvent(new Event("change")); await sl(100);
    o.store = st.value; o.text = A.console.getText().includes("wx:coll-y2025-day-tmax") && /Store: the weather file/.test(A.console.getText());
    await A.console.run(); for (let n = 0; n < 60 && !(A.results.get() && A.results.get().source === "console"); n++) await sl(100);
    o.weatherRows = A.results.get() && A.results.get().rows.length;
    cs.value = ""; cs.dispatchEvent(new Event("change")); await sl(50);
    pick.value = String(A.examples.findIndex((x) => x.id === "cross.rooms-coldest-day")); pick.dispatchEvent(new Event("change")); await sl(100);
    o.crossStore = st.value; o.crossText = /Store: the house, the services and the weather in one store/.test(A.console.getText());
    await A.console.run(); for (let n = 0; n < 100 && !(A.results.get() && A.results.get().source === "console" && A.results.get().rows.length > 1); n++) await sl(100);
    o.crossRows = A.results.get() && A.results.get().rows.length; o.label = document.getElementById("conGraph").textContent; o.info = Q.storeInfo("all");
    o.code = !!document.querySelector("#tp-console .ed-gut");
    Q.setStore("main"); await sl(50); o.back = st.value; return o;
  });
  check(con.cats.length === Object.keys(cat.by).length + 1 && con.total === cat.n && con.weatherOpts === cat.by.weather, "console: a category select (All and one per category of the catalogue) and the examples grouped by category: " + JSON.stringify([con.cats.length, con.total, con.weatherOpts]));
  check(con.store === "weather" && con.text && con.weatherRows === 1, "console: a weather example loads its text, switches the store to the weather file and runs there: " + JSON.stringify([con.store, con.text, con.weatherRows]));
  check(con.crossStore === "all" && con.crossText && con.crossRows >= 7 && /one store|House \+ services \+ weather/.test(con.label) && con.info && con.info.triples > 100000 && con.back === "main", "console: a cross-graph example switches to the one store built from the house, services and weather files and runs there: " + JSON.stringify([con.crossStore, con.crossRows, con.label, con.info]));
  notes.oneStore = con.info;

  // ---- the cross-graph example equals a page-side recomputation
  const cross = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), W = A.weather;
    const e = A.examples.find((x) => x.id === "cross.rooms-coldest-day"), r = await Q.runEntry(e, null, { quiet: true });
    const days = W.daysOfYear(2025).map((d) => W.daily(d, "y2025").tmin), lo = Math.min(...days), ties = days.filter((v) => Math.abs(v - lo) < 0.06).length, rooms = A.graph.nodes.filter((n) => n.k === "Space").length;
    const o = { rows: r.rows.length, expected: rooms * ties, rooms, ties, lo, got: [...new Set(r.rows.map((x) => +x.outdoor_tmin_C))], hasRooms: new Set(r.rows.map((x) => x.room)).size };
    const y = A.examples.find((x) => x.id === "cross.pv-yield"), ry = await Q.runEntry(y, null, { quiet: true });
    o.yieldRows = ry.rows.length; o.yieldOk = ry.rows.every((x) => Math.abs(+x.yield_kWh - Math.round(+x.peakKw * +x.ghi_kWh_m2 * 0.8)) <= 1);
    const hl = A.examples.find((x) => x.id === "cross.heat-load-vs-outdoor"), rh = await Q.runEntry(hl, null, { quiet: true });
    o.liftOk = rh.rows.every((x) => Math.abs(+x.lift_K - (+x.setpointC - +x.outdoor_tmin_C)) <= 0.11); o.heatRooms = rh.rows.length;
    // the plain examples need no merged store: the weather examples run on the weather file, the others on the house and services file
    o.stores = [...new Set(A.examples.map((x) => x.store))].sort().join();
    return o;
  });
  check(cross.rows === cross.expected && Math.abs(cross.got[0] - cross.lo) <= 0.06 && cross.got.length === cross.ties && cross.hasRooms === cross.rooms, "cross-graph: the rooms against the coldest day of 2025 returns rooms x coldest days as the page's own weather data says: " + JSON.stringify(cross));
  check(cross.yieldRows === 12 && cross.yieldOk && cross.liftOk && cross.heatRooms === 7 && ["all", "main", "weather"].every((s) => cross.stores.split(",").includes(s)), "cross-graph: the yield and the heating lift are consistent with their own columns, the house, weather and merged stores in use (the session stores come with the session examples): " + JSON.stringify([cross.yieldRows, cross.yieldOk, cross.liftOk, cross.stores]));

  // ---- WebMCP: list_examples sees the catalogue, run_sparql still works
  const mcp = await call("list_examples"), rs = await call("run_sparql", { query: "PREFIX bot: <https://w3id.org/bot#> SELECT (COUNT(?r) AS ?n) WHERE { ?r a bot:Space }", show: false });
  check(mcp.v && mcp.v.examples.length === cat.n && mcp.v.examples.every((x) => x.label && /SELECT/.test(x.query) && /PREFIX/.test(x.query)) && /brick/.test(mcp.v.prefixes) && mcp.v.graph, "list_examples lists the whole catalogue with runnable text: " + (mcp.v && mcp.v.examples.length));
  const nRooms = await ev(() => window.reteBuilding.roomByGuid.size + (window.reteBuilding.basement ? window.reteBuilding.basement.rooms().length : 0));   // the seven rooms of the house and the one designed cellar room of the 2026-12-07 data: all bot:Space
  check(rs.v && nRooms === 8 && rs.v.rows[0].n.startsWith('"' + nRooms + '"'), "run_sparql still answers on the combined graph (7 rooms of the house + 1 cellar room): " + JSON.stringify(rs.v && rs.v.rows));
  notes.listExamplesFields = mcp.v && Object.keys(mcp.v.examples[0]).join(",");

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  check(bad.length === 0, "no failed requests: " + bad.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", ...notes, fails }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 600)] }, null, 2)); process.exit(1); });
