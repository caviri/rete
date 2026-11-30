// The SESSION GRAPH of the FZK-Haus viewer (docs/building/session-graph.js): what the page computes (sun and moon, the thermal day, the energy day, the weather the models
// used, the live state, the measurements) as a graph built in the browser, in the vocabulary of the weather graph, so that the four graphs join.
// Checked: nothing is built at load and an idle page draws nothing; after asking, the graph has observations of every kind (7 rooms x 24 hourly temperatures, one state per stateful
// thing) with units and procedures; the values equal the page's own APIs (sun at noon, a room at 15:00, PV at noon, the weather at 15:00); every feature of interest exists in the
// house or services graph; the cross-graph example names the warmest room at 15:00 and the outdoor temperature of the weather; changing the date marks the graph stale and a
// rebuild changes the sun rows; a measurement with an instrument adds an observation; the two SHACL shapes conform and fail when a required triple is removed from a copy of the
// N-Triples; the download is N-Triples that the engine rebuilds to the same triple count; the examples run in English and Spanish with the labels of the data, German has all texts.
// Needs FZK_SYSTEMS_DIR (and FZK_WEATHER_DIR) or the live data addresses, see _fzk_data.mjs. Usage: PGPORT=8090 node check_building_session.mjs   (about 60 s)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;
const num = (term) => { const m = /^"(-?[\d.eE+-]+)"/.exec(String(term)); return m ? +m[1] : NaN; };

async function open(browser, lang) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 820 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|no drawing for the node type|Raycaster.camera/.test(m.text())) errs.push(m.text().slice(0, 300)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { ctx, page, errs };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const en = await open(browser, "");
  const ev = (f, a) => en.page.evaluate(f, a);

  // ---- nothing is built at load; an idle page draws nothing
  const load = await ev(async () => {
    const A = window.reteBuilding; A.scenery && A.scenery.set({ animate: false }); const s = A.session && A.session.stats();
    let last = A.frameCount, quiet = 0; for (let i = 0; i < 120 && quiet < 3000; i++) { await new Promise((r) => setTimeout(r, 200)); if (A.frameCount === last) quiet += 200; else { quiet = 0; last = A.frameCount; } }
    const f0 = A.frameCount; await new Promise((r) => setTimeout(r, 1000));
    return { has: !!A.session, built: s && s.built, builds: s && s.builds, idleFrames: A.frameCount - f0, api: A.session ? Object.keys(A.session) : [] };
  });
  check(load.has && load.built === false && load.builds === 0, "nothing is built at load: " + JSON.stringify(load));
  check(load.idleFrames === 0, "an idle page draws nothing (the session module adds no ticker): " + load.idleFrames + " frames in 1 s");
  for (const k of ["graph", "nt", "stats", "dirty", "rebuild", "query", "validate", "download", "onChange"]) check(load.api.includes(k), "app.session." + k + " exists");

  // ---- "Inputs changed from their defaults" on the fresh page: none (a default is the module's own default, compared as the same value); one parameter changed: exactly one row more
  const chg = await ev(async () => {
    const A = window.reteBuilding, e = A.examples.find((x) => x.id === "session.inputs-changed"); if (!e) return null;
    await A.loadEnergy(); await A.session.graph(); await A.session.rebuild();
    const rows = async () => (await A.session.query(e.text)).rows.map((r) => [r.scope, r.input, r.value, r.default].map((x) => String(x).slice(0, 60)).join(" | "));
    const r0 = await rows(), p0 = A.energy.params().persons; A.energy.setParams({ persons: p0 + 2 }); await A.session.rebuild(); const r1 = await rows();
    A.energy.reset(); await A.session.rebuild(); const r2 = await rows();
    return { r0, n1: r1.length, added: r1.filter((x) => !r0.includes(x)), n2: r2.length };
  });
  notes.inputsChangedFresh = chg && chg.r0;
  // the same through WebMCP (get_session_inputs, explain_result) and the terminal (explain <iri>)
  const via = await ev(async () => {
    const T = window.reteBuildingTools, o = {}, bill = "https://w3id.org/rete/cad/fzk-haus/ses/obs-energy-total-bill";
    const gi = await T.call("get_session_inputs", { changedOnly: true }); o.changed = gi.count; const all = await T.call("get_session_inputs", {}); o.all = all.count; o.scoped = (await T.call("get_session_inputs", { scope: "energy" })).inputs.every((x) => x.scope === "energy");
    const ex = await T.call("explain_result", { iri: bill }); o.explain = { runs: ex.runs.length, inputs: ex.inputs.length };
    try { await T.call("explain_result", { iri: "https://example.org/nothing" }); o.refused = false; } catch (e) { o.refused = /Nothing in the session graph/.test(String(e.message || e)); }
    const tr = window.reteBuilding.terminal ? await window.reteBuilding.terminal.run("explain " + bill) : null; o.terminal = tr ? { ok: tr.ok, lines: String(tr.output || "").split("\n").length } : null;
    return o;
  });
  check(via.changed === chg.r0.length && via.all > 50 && via.scoped && via.explain.runs >= 1 && via.explain.inputs >= 20 && via.refused && via.terminal && via.terminal.ok && via.terminal.lines >= 20, "get_session_inputs, explain_result and the terminal's explain answer as the session graph does (and refuse what it does not hold): " + JSON.stringify(via));
  check(chg && chg.r0.length <= 2, "on a fresh page the example 'Inputs changed from their defaults' lists only what differs from a default (at most 2 rows, explained in the README): " + JSON.stringify(chg && chg.r0));
  check(chg && chg.n1 === chg.r0.length + 1 && chg.added.length === 1 && /persons/i.test(chg.added[0]) && chg.n2 === chg.r0.length, "changing one parameter (the energy model's persons) adds exactly that one row, and its reset takes it away again: " + JSON.stringify(chg && { added: chg.added, n1: chg.n1, n2: chg.n2 }));

  // ---- ask: the day is the 21st of June, 15:00
  const day = "2026-06-21";
  const built = await ev(async (day) => {
    const A = window.reteBuilding; const num = (t) => { const m = /^"(-?[\d.eE+-]+)"/.exec(String(t)); return m ? +m[1] : NaN; }; A.sun.set({ date: day, time: 15 });
    const t0 = performance.now(), g = await A.session.graph(), ms = Math.round(performance.now() - t0), s = A.session.stats();
    const q = async (sp) => { const j = await A.session.query(sp); return j.rows; };
    const P = "PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX ses: <https://w3id.org/rete/cad/session#> PREFIX qudt: <http://qudt.org/schema/qudt/> PREFIX s: <https://w3id.org/rete/cad/fzk-haus/sys/> PREFIX sx: <https://w3id.org/rete/cad/fzk-haus/ses/> PREFIX wx: <https://w3id.org/rete/cad/fzk-haus/wx/> PREFIX bot: <https://w3id.org/bot#> PREFIX sys: <https://w3id.org/rete/cad/sys#>";
    const o = { ms, s, hasGraph: !!g };
    o.kinds = (await q(P + " SELECT ?k (COUNT(?o) AS ?n) WHERE { ?o a sosa:Observation ; ses:kind ?k } GROUP BY ?k")).map((r) => [r.k, num(r.n)]);
    o.noUnit = num((await q(P + " SELECT (COUNT(?o) AS ?n) WHERE { ?o a sosa:Observation FILTER NOT EXISTS { ?o qudt:unit ?u } }"))[0].n);
    o.noProc = num((await q(P + " SELECT (COUNT(?o) AS ?n) WHERE { ?o a sosa:Observation FILTER NOT EXISTS { ?o sosa:usedProcedure ?u } }"))[0].n);
    o.noRun = num((await q(P + " SELECT (COUNT(?o) AS ?n) WHERE { ?o a sosa:Observation FILTER NOT EXISTS { ?o <http://www.w3.org/ns/prov#wasGeneratedBy> ?u } }"))[0].n);
    o.perRoom = (await q(P + " SELECT ?r (COUNT(?o) AS ?n) WHERE { ?r ses:hourlyTemperature ?o } GROUP BY ?r")).map((r) => num(r.n));
    o.rooms = A.systems.rooms.length; o.stateful = s.stateful;
    // the values against the page's own APIs
    const sunNoon = A.sun.position({ date: day, time: 12 }), th = A.thermal.last(), z = A.thermal.zones[0], en = A.energy.runDay(day, { _store: false });
    const e12 = (await q(P + " SELECT ?e WHERE { sx:obs-sun-elevation-h12 sosa:hasSimpleResult ?e }"))[0].e;
    const r15 = (await q(P + " SELECT ?t WHERE { <https://w3id.org/rete/cad/fzk-haus/ses/obs-thermal-" + z.guid + "-temp-h15> sosa:hasSimpleResult ?t }"))[0].t;
    const pv12 = (await q(P + " SELECT ?p WHERE { sx:obs-energy-pv-h12 sosa:hasSimpleResult ?p }"))[0].p;
    let pvApi = 0; for (let k = 0; k < 4; k++) pvApi += en.series.pvW[48 + k]; pvApi /= 4;
    const w15 = (await q(P + " SELECT ?t WHERE { sx:obs-weather-air-temperature-h15 sosa:hasSimpleResult ?t }"))[0].t;
    o.vals = { sunSession: e12, sunApi: sunNoon.elevation, roomSession: r15, roomApi: th.temps[z.i][90], pvSession: pv12, pvApi, wxSession: w15, wxApi: A.weather.at(day, 15).T };
    o.sunRows = (await q(P + " SELECT ?e WHERE { ?o ses:kind \"sun\" ; sosa:observedProperty sx:prop-sun-elevation ; sosa:hasSimpleResult ?e ; ses:hour ?h } ORDER BY DESC(?e) LIMIT 1")).map((r) => num(r.e));
    return o;
  }, day);
  notes.build = { ms: built.ms, triples: built.s.triples, observations: built.s.observations, buildMs: built.s.buildMs, parts: built.s.parts, partMs: built.s.partMs };
  const K = Object.fromEntries(built.kinds.map(([k, n]) => [String(k).replace(/"/g, ""), n]));
  check(built.hasGraph && built.s.triples > 5000 && built.s.triples < 40000, "the session graph has a typical size (5,000 to 40,000 triples): " + built.s.triples);
  check(K.sun >= 48 && K.moon >= 48, "sun and moon observations (hourly and the page's clock): " + JSON.stringify(K));
  check(K.thermal >= built.rooms * 24 * 3, "thermal: 7 rooms x 24 hours x (temperature, heat, solar gain): " + K.thermal + " for " + built.rooms + " rooms");
  check(K.energy >= 24 * 5 && K.weather >= 24 * 3 && K.state >= built.stateful, "energy, weather used and state (one per stateful thing, " + built.stateful + ") observations: " + JSON.stringify(K));
  check(built.noUnit === 0 && built.noProc === 0 && built.noRun === 0, "every observation has a unit, a procedure and a run: " + JSON.stringify({ noUnit: built.noUnit, noProc: built.noProc, noRun: built.noRun }));
  check(built.perRoom.length === built.rooms && built.perRoom.every((n) => n === 24), "every room has 24 hourly temperatures: " + JSON.stringify(built.perRoom));
  const V = built.vals;
  check(near(num(V.sunSession), V.sunApi, 0.01), "sun elevation at noon equals app.sun: " + V.sunSession + " vs " + V.sunApi);
  check(near(num(V.roomSession), V.roomApi, 0.006), "a room's 15:00 temperature equals the thermal result: " + V.roomSession + " vs " + V.roomApi);
  check(near(num(V.pvSession), V.pvApi, 0.06), "PV at noon equals app.energy (mean of the four 15 minute steps): " + V.pvSession + " vs " + V.pvApi);
  check(near(num(V.wxSession), V.wxApi, 0.06), "the weather used at 15:00 equals app.weather: " + V.wxSession + " vs " + V.wxApi);

  // ---- every feature of interest exists in the house or services graph (asked of the stored graph, not of the session)
  const foi = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js");
    const j = await A.session.query("PREFIX sosa: <http://www.w3.org/ns/sosa/> SELECT DISTINCT ?f WHERE { ?o sosa:hasFeatureOfInterest ?f }");
    const list = j.rows.map((r) => r.f), vals = list.join(" ");
    const m = await Q.runSparql("SELECT ?f WHERE { VALUES ?f { " + vals + " } FILTER NOT EXISTS { ?f ?p ?o } }", null, { store: "main", quiet: true });
    return { n: list.length, missing: m.rows.map((r) => r.f) };
  });
  // the roof window is an opening of the services JSON (`openings[roof-window-1]`, a state of the page); since 2026-12-03 the data names its graph subject (`roofWindow.graphSubject.iri`, typed, 70 triples and more) and the session graph
  // links its state observation to it: no allowance for a data gap any more
  check(foi.n >= 12 && foi.missing.length === 0, "every feature of interest (" + foi.n + ") is in the house or services graph, the roof window's through the data's graph subject: missing " + JSON.stringify(foi.missing.slice(0, 5)));
  const rwLink = await ev(async () => { const A = window.reteBuilding, g = A.systems.roofWindow.graphSubject.iri, j = await A.session.query("PREFIX sosa: <http://www.w3.org/ns/sosa/> SELECT ?o WHERE { ?o sosa:hasFeatureOfInterest <" + g + "> }"); return { iri: g, n: j.rows.length }; });
  notes.roofWindowLink = rwLink;
  check(rwLink.n >= 1, "the roof window's state observation points at the data's graph subject " + rwLink.iri + ": " + rwLink.n + " observation(s)");

  // ---- the cross-graph example: the warmest room at 15:00 and the weather's outdoor temperature
  const cross = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), e = A.examples.find((x) => x.id === "session.warmest-at-15");
    const r = await Q.runEntry(e, null, { quiet: true }), z = A.thermal.zones, last = A.thermal.last();
    let best = null; for (const q of z) { const T = last.temps[q.i][90]; if (!best || T > best.T) best = { T, label: q.label, guid: q.guid }; }
    const rm = A.systems.rooms.find((x) => x.guid === best.guid);
    return { rows: r.rows.length, first: r.rows[0], best, en: rm.labels.en, store: e.store, wx: A.weather.at(A.sun.get().date, 15).T };
  });
  check(cross.rows === 7 && cross.store === "allsession", "the cross-graph example returns a row per room on the merged store: " + cross.rows + " " + cross.store);
  check(cross.first && cross.first.room === cross.en && near(+cross.first.room_C, cross.best.T, 0.06), "its first row is the warmest room " + cross.en + " at " + cross.best.T.toFixed(2) + ": " + JSON.stringify(cross.first));
  check(cross.first && near(+cross.first.outside_C, cross.wx, 0.06) && cross.first.daily_mean_C !== "" && cross.first.weather_source === "tmy", "it carries the outdoor temperature the models used at 15:00 and the weather graph's daily mean: " + JSON.stringify(cross.first));

  // ---- the other examples answer
  const ex = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), out = [];
    for (const e of A.examples.filter((x) => x.category === "session")) { try { const r = await Q.runEntry(e, null, { quiet: true }); out.push([e.id, r.rows.length, e.min, e.allowEmpty]); } catch (er) { out.push([e.id, -1, String(er.message || er).slice(0, 100)]); } }
    return out;
  });
  check(ex.length >= 9, "the Session category has examples: " + ex.length);
  for (const [id, n, min, allowEmpty] of ex) check(n >= (allowEmpty ? 0 : min), "example " + id + " answers: " + n + " rows (needs " + min + ")");

  // ---- the hottest day of 2025 end to end (the button's own preparation)
  const hot = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), e = A.examples.find((x) => x.id === "session.hottest-day-2025");
    const r0 = await A.session.prepare(e.prepare); await Q.rebuildStore("allsession");
    const r = await Q.runEntry(e, null, { quiet: true }), f = A.weather.findDay("hottest", "y2025");
    return { prep: r0, date: A.sun.get().date, row: r.rows[0], find: f, source: A.weather.source() };
  });
  check(hot.source === "y2025" && hot.row && /2025-/.test(String(hot.row.date)) && String(hot.row.date).endsWith(hot.find.monthDay), "the hottest-day example sets the date and runs: " + JSON.stringify([hot.date, hot.find && hot.find.monthDay, hot.row && hot.row.date]));
  check(hot.row && near(+hot.row.hottest_2025_tmax_C, hot.find.value, 0.06), "it shows the hottest daily maximum of the weather graph: " + (hot.row && hot.row.hottest_2025_tmax_C) + " vs " + (hot.find && hot.find.value));

  // ---- staleness: a new date marks it stale, a rebuild changes the sun rows; the merged store says so; a measurement adds an observation
  const stale = await ev(async (day) => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), o = {}; const num = (t) => { const m = /^"(-?[\d.eE+-]+)"/.exec(String(t)); return m ? +m[1] : NaN; };
    A.weather.setSource("tmy"); A.sun.set({ date: day, time: 12 }); await A.session.graph();
    const maxEl = async () => num((await A.session.query("PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX ses: <https://w3id.org/rete/cad/session#> PREFIX sx: <https://w3id.org/rete/cad/fzk-haus/ses/> SELECT (MAX(?e) AS ?m) WHERE { ?o ses:kind \"sun\" ; sosa:observedProperty sx:prop-sun-elevation ; sosa:hasSimpleResult ?e }")).rows[0].m);
    o.summer = await maxEl(); o.cleanBefore = A.session.dirty();
    A.sun.set({ date: "2026-12-21", time: 12 }); o.dirtyAfterDate = A.session.dirty(); o.why = A.session.stats().why;
    o.mergedStale = Q.sessionStale("allsession");
    await A.session.rebuild(); o.winter = await maxEl(); o.cleanAfter = !A.session.dirty();
    const n0 = A.session.stats().counts.measurement || 0;
    await A.loadWalk(); A.tools.record({ tool: "ir", toolName: "Infrared thermometer", value: 21.3, unit: "°C", text: "21.3 °C", room: A.systems.rooms[0].label, where: "test wall", point: [1, 1, 1], tag: "" });
    o.dirtyAfterTool = A.session.dirty(); await A.session.rebuild();
    o.measure = [n0, A.session.stats().counts.measurement || 0];
    o.rows = (await A.session.query("PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX ses: <https://w3id.org/rete/cad/session#> SELECT ?o ?v WHERE { ?o ses:kind \"measurement\" ; sosa:hasSimpleResult ?v }")).rows.length;
    return o;
  }, day);
  check(stale.cleanBefore === false && stale.dirtyAfterDate === true && stale.why.includes("date"), "changing the date marks the graph stale: " + JSON.stringify([stale.cleanBefore, stale.dirtyAfterDate, stale.why]));
  check(stale.mergedStale === true, "the merged store says it is stale (it is rebuilt on demand, not on every change)");
  check(stale.summer > stale.winter + 20 && stale.cleanAfter, "a rebuild changes the sun rows: highest elevation " + stale.summer + " in June, " + stale.winter + " in December");
  check(stale.dirtyAfterTool && stale.measure[1] === stale.measure[0] + 1 && stale.rows >= 1, "a measurement with an instrument adds an observation: " + JSON.stringify([stale.dirtyAfterTool, stale.measure, stale.rows]));

  // ---- SHACL: the two shapes conform, and fail when a required triple is removed from a copy of the N-Triples
  const sh = await ev(async () => {
    const A = window.reteBuilding, o = {}; await A.session.graph();
    const ok1 = await A.session.validate("hourly"), ok2 = await A.session.validate("units"), nt = A.session.nt(), lines = nt.split("\n");
    o.conform = [ok1.conforms, ok2.conforms];
    const hi = lines.findIndex((l) => l.includes("session#hourlyTemperature")), ui = lines.findIndex((l) => l.includes("qudt.org/schema/qudt/unit>") && l.includes("/obs-thermal-"));
    const a = lines.slice(); a.splice(hi, 1); const b = lines.slice(); b.splice(ui, 1);
    const bad1 = await A.session.validate("hourly", { nt: a.join("\n") }), bad2 = await A.session.validate("units", { nt: b.join("\n") });
    o.fail = [bad1.conforms, bad2.conforms, bad1.count, bad2.count];
    return o;
  });
  check(sh.conform[0] === true && sh.conform[1] === true, "both shapes conform on the session graph: " + JSON.stringify(sh.conform));
  check(sh.fail[0] === false && sh.fail[1] === false && sh.fail[2] >= 1 && sh.fail[3] >= 1, "both shapes fail when a required triple is removed from a copy: " + JSON.stringify(sh.fail));

  // ---- the download: N-Triples that the engine rebuilds to the same triple count
  const dl = en.page.waitForEvent("download", { timeout: 20000 });
  await ev(() => { window.reteBuilding.session.download("nt"); });
  const d = await dl, name = d.suggestedFilename(), chunks = []; const stream = await d.createReadStream(); for await (const c of stream) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  const rb = await ev(async (text) => {
    const A = window.reteBuilding, m = await import("/engine/rete_wasm.js"); await m.default();
    const g = new m.Graph(m.build_bytes(new TextEncoder().encode(text), "nt", "", "")), n = JSON.parse(g.info()).quads;
    return { n, expected: A.session.stats().triples, same: text === A.session.nt() };
  }, text);
  check(/^fzk-haus-session-.*\.nt$/.test(name) && rb.same, "the download is the session graph as N-Triples: " + name);
  check(rb.n === rb.expected, "the engine rebuilds the downloaded N-Triples to the same triple count: " + rb.n + " vs " + rb.expected);
  const dl2 = en.page.waitForEvent("download", { timeout: 20000 }); await ev(() => { window.reteBuilding.session.download("rete"); }); const d2 = await dl2;
  check(/\.rete$/.test(d2.suggestedFilename()), "the .rete download: " + d2.suggestedFilename());

  // ---- the external inputs: complete against the modules' own getters, stale on change, an override keeps the original, dependencies, the shape
  const inp = await ev(async () => {
    const A = window.reteBuilding, o = {}, sl = (ms) => new Promise((r) => setTimeout(r, ms));
    const P = "PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX ses: <https://w3id.org/rete/cad/session#> PREFIX prov: <http://www.w3.org/ns/prov#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX sx: <https://w3id.org/rete/cad/fzk-haus/ses/> ";
    const q = async (s) => (await A.session.query(P + s)).rows, v = (t) => { const m = /^"(.*?)"/.exec(String(t)); return m ? m[1] : String(t); };
    A.weather.setSource("tmy"); A.sun.set({ date: "2026-06-21", time: 15 }); await A.session.graph();
    // complete: every key of the getters is an input node
    const keys = A.session.inputKeys(), have = new Set((await q("SELECT ?i WHERE { ?i a ses:Input }")).map((r) => r.i.slice(1, -1))), missing = [], per = {};
    for (const [scope, ks] of Object.entries(keys)) { per[scope] = ks.length; for (const k of ks) { const iri = "https://w3id.org/rete/cad/fzk-haus/ses/input-" + scope + "-" + String(k).replace(/[^A-Za-z0-9_.-]+/g, "-"); if (!have.has(iri)) missing.push(scope + "." + k); } }
    o.per = per; o.missing = missing.slice(0, 8); o.nMissing = missing.length; o.total = have.size;
    const ep = A.energy.params(); o.energyTop = Object.keys(ep).filter((k) => ep[k] != null && typeof ep[k] !== "object").filter((k) => !have.has("https://w3id.org/rete/cad/fzk-haus/ses/input-energy-" + k));
    o.scopes = (await q("SELECT DISTINCT ?s WHERE { ?i a ses:Input ; ses:scope ?s }")).map((r) => v(r.s)).sort();
    // a changed parameter: stale, the new value, changed from the default
    A.energy.setParams({ persons: 6 }); o.staleParam = A.session.dirty(); await A.session.rebuild();
    const pr = (await q("SELECT ?v ?d ?c WHERE { sx:input-energy-persons ses:value ?v ; ses:defaultValue ?d ; ses:changed ?c }"))[0]; o.persons = pr && [v(pr.v), v(pr.d), v(pr.c)];
    A.energy.reset();
    // a state set from outside
    const lamp = A.svc.pickIds().find((id) => /^light-/.test(id) && !/out/.test(id)); A.setState(lamp, "on"); await sl(200); o.staleState = A.session.dirty(); await A.session.rebuild();
    const st = (await q("SELECT ?v ?o ?by WHERE { sx:input-states-" + lamp + " ses:value ?v ; ses:originalValue ?o ; ses:setBy ?by }"))[0]; o.state = st && [v(st.v), v(st.o), v(st.by)]; A.setState(lamp, "off");
    // a what-if: an Override with the original kept, and the results that used it
    A.weather.setScenario("coldsnap"); o.staleWx = A.session.dirty(); await A.session.rebuild();
    const dr = (await q("SELECT ?v ?o ?s WHERE { sx:input-drivers-air-temperature a ses:Override ; ses:value ?v ; ses:originalValue ?o ; ses:simulatedInput ?s }"))[0]; o.override = dr && [+v(dr.v), +v(dr.o), v(dr.s)];
    const pre = (await q("SELECT ?o WHERE { sx:input-weather-preset a ses:Override ; ses:originalValue ?o }"))[0]; o.preset = pre && v(pre.o);
    o.overriddenResults = (await q("SELECT (COUNT(DISTINCT ?o) AS ?n) WHERE { ?o prov:wasGeneratedBy ?r . ?r prov:used ?d . ?d ses:simulatedInput true }")).map((r) => +v(r.n))[0];
    // dependencies: the bill and a room temperature
    const bill = await A.session.explain("https://w3id.org/rete/cad/fzk-haus/ses/obs-energy-total-bill"), z = A.thermal.zones[0], room = await A.session.explain("https://w3id.org/rete/cad/fzk-haus/ses/obs-thermal-" + z.guid + "-temp-h15");
    o.bill = [...new Set(bill.inputs.map((x) => v(x.scope)))].sort(); o.room = [...new Set(room.inputs.map((x) => v(x.scope)))].sort();
    o.billHasPersons = bill.inputs.some((x) => /input-energy-persons/.test(x.input)); o.roomHasPersons = room.inputs.some((x) => /input-energy-persons/.test(x.input));
    // the shape: conforms, and fails when broken
    const ok = await A.session.validate("inputs"), nt = A.session.nt(), lines = nt.split("\n");
    const a = lines.filter((l) => !(l.startsWith("<https://w3id.org/rete/cad/fzk-haus/ses/run-state> <http://www.w3.org/ns/prov#used>"))), vi = lines.findIndex((l) => /input-energy-persons> <https:\/\/w3id.org\/rete\/cad\/session#value>/.test(l)), b2 = lines.slice(); b2.splice(vi, 1);
    const bad1 = await A.session.validate("inputs", { nt: a.join("\n") }), bad2 = await A.session.validate("inputs", { nt: b2.join("\n") });
    o.shape = [ok.conforms, bad1.conforms, bad2.conforms, bad1.count, bad2.count];
    o.triples = A.session.stats().triples; o.inputsMs = A.session.stats().partMs.inputs; o.inputsTriples = A.session.stats().parts.inputs;
    A.weather.resetScenario(); await A.session.rebuild();
    return o;
  });
  notes.inputs = { total: inp.total, perScope: inp.per, triples: inp.inputsTriples, ms: inp.inputsMs };
  check(inp.nMissing === 0 && inp.energyTop.length === 0 && inp.total >= 50, "every key of the modules' getters (energy, weather, thermal, pool, signals, land) is an input node: missing " + JSON.stringify(inp.missing) + " " + JSON.stringify(inp.energyTop));
  for (const s of ["site", "time", "datasets", "drivers", "energy", "weather", "thermal", "states", "scenario", "constants", "land"]) check(inp.scopes.includes(s), "the inventory has the scope " + s + ": " + inp.scopes.join(","));
  check(inp.staleParam === true && inp.persons && inp.persons[0] === "6" && inp.persons[1] !== "6" && inp.persons[2] === "true", "changing an energy parameter marks the graph stale; the rebuilt graph shows the value and changed from default: " + JSON.stringify([inp.staleParam, inp.persons]));
  check(inp.staleState === true && inp.state && inp.state[0] === "on" && inp.state[1] === "off" && inp.state[2] === "user", "a state set from outside is an Override with its rest value and who set it: " + JSON.stringify([inp.staleState, inp.state]));
  check(inp.staleWx === true && inp.override && inp.override[2] === "true" && inp.override[0] < inp.override[1] - 3 && inp.preset === "data" && inp.overriddenResults > 100, "a weather what-if is an Override with the original kept (the temperature driver " + JSON.stringify(inp.override) + ", preset from " + inp.preset + "), and results used it: " + inp.overriddenResults);
  check(["datasets", "drivers", "energy", "site", "time"].every((s) => inp.bill.includes(s)) && inp.billHasPersons, "the bill depends on the energy parameters, the weather drivers, the site, the time and the datasets: " + inp.bill.join(","));
  check(["datasets", "drivers", "thermal", "site", "time"].every((s) => inp.room.includes(s)) && !inp.room.includes("energy") && !inp.roomHasPersons, "a room temperature depends on the thermal run's inputs and not on the energy parameters: " + inp.room.join(","));
  check(inp.shape[0] === true && inp.shape[1] === false && inp.shape[2] === false && inp.shape[3] >= 1 && inp.shape[4] >= 1, "the inputs shape conforms and fails when a run loses its inputs or an input its value: " + JSON.stringify(inp.shape));

  // ---- the stats say where the time went; the page is quiet again afterwards
  const again = await ev(async () => { const A = window.reteBuilding; const t0 = performance.now(); await A.session.rebuild(); const ms = Math.round(performance.now() - t0); const s = A.session.stats(); return { ms, buildMs: s.buildMs, triples: s.triples, builds: s.builds }; });
  notes.rebuild = again; check(again.ms < 5000, "a rebuild takes " + again.ms + " ms (under software GL)");
  check(en.errs.length === 0, "no page errors (English): " + en.errs.join(" | "));

  // ---- Spanish: the examples answer with the labels of the data; German has every text of the category
  const es = await open(browser, "es");
  const esr = await es.page.evaluate(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), I = await import("/building/i18n.js"); A.sun.set({ date: "2026-06-21", time: 15 });
    await A.session.graph();
    const e = A.examples.find((x) => x.id === "session.band-hours"), r = await Q.runEntry(e, null, { quiet: true });
    const labels = A.systems.rooms.map((x) => x.labels.es), got = r.rows.map((x) => x.room);
    const D = (await import("/building/i18n/session.js")).default.de, X = await import("/building/examples.js"), titles = X.catalogue({ t: (k) => k, lang: "en", sel: null }).filter((x) => x.category === "session").map((x) => x.title);
    const lab = (await A.session.query("PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX sx: <https://w3id.org/rete/cad/fzk-haus/ses/> SELECT ?l WHERE { sx:input-energy-persons rdfs:label ?l FILTER(LANG(?l) = 'es') }")).rows.map((r) => r.l);
    const Ds = (await import("/building/i18n/session.js")).default.de;
    return { inputLabel: lab, deInput: Ds["Energy model parameters"], title: e.title, got, labels, cat: I.t("Session"), deMissing: titles.filter((x) => !D[x]) , esMissing: [...I.missing].filter((k) => /session|Session|room|thermal|sun/i.test(k) && /graph|Graph|session/i.test(k)) };
  });
  check(esr.got.length === 7 && esr.got.every((x) => esr.labels.includes(x)), "Spanish: the example lists the rooms by their Spanish names: " + JSON.stringify(esr.got));
  check(esr.title !== "Rooms outside the comfortable band and for how many hours" && esr.cat === "Sesión", "Spanish: the titles are translated: " + esr.title);
  check(esr.inputLabel.length === 1 && /Parámetros del modelo de energía/.test(esr.inputLabel[0]) && /Parameter des Energiemodells/.test(esr.deInput), "Spanish and German: the inputs have labels: " + JSON.stringify([esr.inputLabel, esr.deInput]));
  check(esr.deMissing.length === 0, "German: every title of the category has a translation: " + esr.deMissing.join(" | "));
  check(es.errs.length === 0, "no page errors (Spanish): " + es.errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 600)], notes }, null, 2)); process.exit(1); });
