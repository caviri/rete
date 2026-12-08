// The Equations pane (docs/building/equations-ui.js, equations-core.js, equations-tools.js, README "Analysis panes"): the rail entry opens a list with every equation of the graph
// (the count equals a SPARQL count on the store and a count of the Turtle sources), each formula is drawn with native MathML (a box with a size, no content-MathML <apply> left in the DOM),
// the symbol table shows quantity kind and unit, a symbol with an:valueFrom shows a value that equals the SPARQL answer (with a context and without), the filters by model family, module and
// text agree with SPARQL, "copy LaTeX" copies the LaTeX of the graph, the shape set "Equations and analyses" of the Validate tab conforms on the shipped graph and complains about a run
// that lacks its model, the card for the inspector (app.equations.card) draws the equations behind a result, the five ready queries run on the analysis store and return rows, the three
// WebMCP tools answer, Spanish and German labels come from the graph, no page errors, the default view's draw calls do not move, 390 px has no horizontal overflow.
// A synthetic run and result (a "part" of the analysis graph, named eqcheck) stand in for an analysis run: it is only in the page of this check.
//   FZK_SYSTEMS_DIR=... node check_building_fea_equations.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, DRAW_CALL_BUDGET } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const J = (x) => JSON.stringify(x);
const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1400, height: 860 }, locale: o.lang || "en" });
  if (!o.noClipboard) { try { await ctx.grantPermissions(["clipboard-read", "clipboard-write"]); } catch (e) { /* not granted: the check falls back to what the page recorded */ } }
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera|GPU stall|swiftshader/i.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${o.lang && o.lang !== "en" ? "?lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuildingTools, null, { timeout: 290000 });
  await page.evaluate(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
  return { page, errs, ctx, ev: (f, a) => page.evaluate(f, a) };
}
const SYS = "https://w3id.org/rete/cad/sys#thermalConductivityWmK";
// a SPARQL answer on the tracked file (the equations are in it) as plain values, in the page
const QJS = `async (q, whole) => { const A = window.reteBuilding.analysis, j = whole ? await A.query(A.ANS + "\\n" + q) : await A.tableQuery(A.ANS + "\\n" + q); return j.rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, A.val(v)]))); }`;

const en = await openPage();
const { page, errs, ev } = en;
const Q = (q) => page.evaluate(`(${QJS})(${J(q)})`);
const QA = (q) => page.evaluate(`(${QJS})(${J(q)}, true)`);   // the whole analysis store (house, services, tracked file, parts)
const calls = () => ev(() => { const a = window.reteBuilding; a.renderNow(); return a.renderer.info.render.calls; });

// ---- 1. before the pane: the default view, the first call of the API (its cost), the counts
const callsBefore = await calls();
check(callsBefore <= DRAW_CALL_BUDGET, `draw calls of the default view within the budget ${DRAW_CALL_BUDGET}: ${callsBefore}`);
const nSparql = (await Q("SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?e a an:Equation }"))[0].n;
const nSym = (await Q("SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ?e a an:Equation ; an:hasSymbol ?s }"))[0].n;
const tList = await ev(async () => { const t0 = performance.now(), l = await window.reteBuilding.equations.list(), t1 = performance.now(), l2 = await window.reteBuilding.equations.list(); return { n: l.length, firstMs: Math.round(t1 - t0), againMs: Math.round(performance.now() - t1), n2: l2.length }; });
notes.equations = nSparql; notes.symbols = nSym; notes.list = tList;
check(nSparql >= 50 && tList.n === nSparql && tList.n2 === nSparql, `app.equations.list() has every equation of the graph (${nSparql} by SPARQL): ${J(tList)}`);
const cnt = await ev(() => window.reteBuilding.equations.count());
check(cnt.equations === nSparql && cnt.symbols === nSym, `count() equals the SPARQL counts of equations and symbols: ${J(cnt)} against ${nSparql}, ${nSym}`);
// the Turtle sources: the built file holds what they say
const src = await ev(async () => { let n = 0; const got = []; for (const f of ["equations.ttl", "equations-page.ttl", "equations-page-b.ttl", "equations-wind.ttl"]) { const r = await fetch("/building/fea/" + f); if (!r.ok) continue; const x = await r.text(); n += (x.match(/\ba an:Equation\b/g) || []).length; got.push(f); } return { n, got }; });
notes.sources = src;
check(src.n === nSparql, `the Turtle sources (${src.got.join(", ")}) say ${src.n} equations and the built file holds ${nSparql}`);
const whole = (await ev(async (q) => { const j = await window.reteBuilding.analysis.query(q); return j.rows.length ? window.reteBuilding.analysis.val(j.rows[0].n) : null; }, `${await ev(() => window.reteBuilding.analysis.ANS)}\nSELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?e a an:Equation }`));
check(whole === nSparql, `the whole analysis store (house, services, tracked file) counts the same equations: ${whole}`);

// ---- 2. the rail entry opens the pane, the list has them all, every formula is drawn
await page.locator('#rail .rb[data-pane="equations"]').click();
await page.waitForFunction(() => document.querySelectorAll("#eqList .eq-item").length > 0 && !document.getElementById("eqLoading"), null, { timeout: 120000 });
const pane = await ev(() => {
  const items = [...document.querySelectorAll("#eqList .eq-item")], c = document.getElementById("eqCount");
  const boxes = items.map((it) => { const m = it.querySelector("summary math"), r = m && m.getBoundingClientRect(); return { id: it.dataset.id, w: r ? r.width : 0, h: r ? r.height : 0, ns: m && m.namespaceURI }; });
  return { items: items.length, visible: items.filter((i) => !i.hidden).length, count: c.textContent, shown: c.dataset.shown, total: c.dataset.total, bad: boxes.filter((b) => !(b.w > 0 && b.h > 0) || b.ns !== "http://www.w3.org/1998/Math/MathML").slice(0, 5), apply: document.querySelectorAll("#eqSec apply, #eqSec ci, #eqSec cn").length, title: document.querySelector("#pane-equations h2").textContent, note: !!document.querySelector("#eqSec > p.note") };
});
notes.pane = { items: pane.items, count: pane.count };
check(pane.items === nSparql && pane.visible === nSparql && +pane.shown === nSparql && +pane.total === nSparql, `the pane lists every equation (${nSparql}): ${J({ items: pane.items, visible: pane.visible, shown: pane.shown, count: pane.count })}`);
check(pane.bad.length === 0, "every formula is drawn with native MathML: an element with a width and a height > 0 in the MathML namespace: " + J(pane.bad));
check(pane.apply === 0, "no content MathML (apply, ci, cn) is left in the DOM of the pane: " + pane.apply);
check(pane.note, "the honest note (the formula is what the code computes) is on the pane");
const callsOpen = await calls();
check(callsOpen === callsBefore, `opening the pane changes no draw call: ${callsBefore} then ${callsOpen}`);

// ---- 3. one equation in full: the one with a symbol fed by the thermal conductivity of the services
const eqA = (await Q(`SELECT ?e ?id ?latex WHERE { ?e an:hasSymbol ?s ; an:latex ?latex . ?s an:valueFrom <${SYS}> . BIND (STRAFTER(STR(?e), "equations/") AS ?id) } ORDER BY ?id LIMIT 1`))[0];
check(!!eqA, "the graph has an equation with a symbol fed by sys:thermalConductivityWmK");
notes.eqA = eqA && eqA.id;
await page.fill("#eqSearch", eqA.id);
await page.waitForFunction((id) => { const v = [...document.querySelectorAll("#eqList .eq-item")].filter((i) => !i.hidden); return v.length >= 1 && v.some((i) => i.dataset.id === id) && v.length < 20; }, eqA.id, { timeout: 20000 });
const found = await ev((id) => [...document.querySelectorAll("#eqList .eq-item")].filter((i) => !i.hidden).map((i) => i.dataset.id).includes(id), eqA.id);
check(found, "the search finds an equation by its id");
await page.locator(`#eqList .eq-item[data-id="${eqA.id}"] > summary`).click();
await page.waitForSelector(`#eqList .eq-item[data-id="${eqA.id}"] .eq-body table tbody tr`, { timeout: 20000 });
await page.waitForFunction((id) => [...document.querySelectorAll(`#eqList .eq-item[data-id="${id}"] td.eq-val`)].some((c) => c.dataset.kind && c.dataset.kind !== "none"), eqA.id, { timeout: 60000 });
const symsSparql = await Q(`SELECT ?name ?role ?kind ?unit ?from WHERE { <${eqA.e}> an:hasSymbol ?s . ?s an:symbol ?name ; an:role ?role . OPTIONAL { ?s qudt:hasQuantityKind ?kind } OPTIONAL { ?s qudt:unit ?unit } OPTIONAL { ?s an:valueFrom ?from } }`);
const tbl = await ev((id) => { const it = document.querySelector(`#eqList .eq-item[data-id="${id}"]`); return { open: it.open, rows: [...it.querySelectorAll(".eq-body table tbody tr")].map((tr) => { const td = [...tr.children].map((c) => c.textContent.trim()); return { name: tr.dataset.symbol, kind: td[2], unit: td[3], role: td[4], by: td[5], val: td[6], dk: tr.querySelector(".eq-val").dataset.kind, min: tr.querySelector(".eq-val").dataset.min, max: tr.querySelector(".eq-val").dataset.max, value: tr.querySelector(".eq-val").dataset.value, n: tr.querySelector(".eq-val").dataset.n }; }), heads: [...it.querySelectorAll(".eq-body thead th")].map((h) => h.textContent), copy: !!it.querySelector(".eq-copy"), where: it.querySelectorAll(".eq-where").length, body: it.querySelector(".eq-body").innerText, impl: (it.querySelector(".eq-impl") || {}).dataset ? it.querySelector(".eq-impl").dataset.impl : null }; }, eqA.id);
check(tbl.open && tbl.rows.length === symsSparql.length, `the symbol table has the ${symsSparql.length} symbols of the equation: ${tbl.rows.length}`);
check(tbl.heads.length === 7 && tbl.copy, "the table has its seven columns and the copy button: " + J(tbl.heads));
const noKind = tbl.rows.filter((r) => { const s = symsSparql.find((x) => x.name === r.name); return s && s.role !== "index" && ((s.kind && (r.kind === "—" || !r.kind)) || (s.unit && (r.unit === "—" || !r.unit))); });
check(noKind.length === 0 && tbl.rows.every((r) => r.kind && r.unit && r.role), "every symbol row shows its quantity kind and unit: " + J(noKind));
const fed = symsSparql.find((s) => s.from === SYS), fedRow = tbl.rows.find((r) => fed && r.name === fed.name);
check(fedRow && fedRow.by.includes("thermalConductivityWmK") && tbl.where >= 1, "the fed symbol names its graph property and has a where-from link: " + J(fedRow));
// the value equals the SPARQL answer
const agg = (await QA(`SELECT (MIN(?v) AS ?lo) (MAX(?v) AS ?hi) (COUNT(?v) AS ?n) WHERE { ?s <${SYS}> ?v FILTER (isLiteral(?v)) }`))[0];
notes.lambda = agg;
const same = (a, b) => Math.abs(+a - +b) <= 1e-9 * Math.max(1, Math.abs(+b));
check(fedRow && agg.n > 0 && (fedRow.dk === "range" ? same(fedRow.min, agg.lo) && same(fedRow.max, agg.hi) : same(fedRow.value, agg.lo) && agg.lo === agg.hi) && +fedRow.n === +agg.n, `the value of the symbol equals the SPARQL answer (min ${agg.lo}, max ${agg.hi}, ${agg.n} values): ${J(fedRow)}`);
check(fedRow && /in the graph|values of/.test(fedRow.val), "the value says it is a range read from the graph: " + (fedRow && fedRow.val));
// with a context: the value of one thing
const one = (await QA(`SELECT ?s ?v WHERE { ?s <${SYS}> ?v FILTER (isLiteral(?v)) } ORDER BY ?s LIMIT 1`))[0];
const fedIri = fed ? (await Q(`SELECT ?s WHERE { <${eqA.e}> an:hasSymbol ?s . ?s an:symbol "${fed.name}" }`))[0].s : "";
const ctxV = await ev(async ([sym, el]) => window.reteBuilding.equations.resolve(sym, { element: el }), [fedIri, one.s]);
check(ctxV.kind === "value" && same(ctxV.value, one.v), `with a thing as context the value is its own (${one.v}): ${J(ctxV)}`);
// the where-from link runs a query and shows rows
await page.locator(`#eqList .eq-item[data-id="${eqA.id}"] .eq-where`).first().click();
try { await page.waitForFunction(() => { const r = window.reteBuilding.results && window.reteBuilding.results.get && window.reteBuilding.results.get(); return r && r.rows && r.rows.length > 0 && /come/i.test(r.label); }, null, { timeout: 60000 }); } catch (e) { const d = await ev(async (sym) => { try { const j = await window.reteBuilding.analysis.query(window.reteBuilding.equations.whereFromQuery(sym)); return { rows: j.rows.length, r: !!window.reteBuilding.results, got: window.reteBuilding.results && window.reteBuilding.results.get && JSON.stringify(window.reteBuilding.results.get() && Object.keys(window.reteBuilding.results.get())) }; } catch (err) { return { error: String(err.message || err).slice(0, 300) }; } }, fedIri); check(false, "the where-from link did not show a result: " + J(d) + " " + J(errs.slice(0, 3))); }
const wf = await ev(() => { const r = window.reteBuilding.results.get() || { rows: [] }; return { rows: r.rows.length, label: r.label, store: r.store, hasSys: /thermalConductivityWmK/.test(r.query || "") }; });
check(wf.rows >= +agg.n && wf.store === "analysis" && wf.hasSys, "the where-from link shows the things that carry the property: " + J(wf));
// assumptions, validity, implemented in, used by
const ext = await Q(`SELECT ?impl WHERE { <${eqA.e}> an:implementedIn ?impl }`);
check(tbl.impl === ext[0].impl && /Used by/.test(tbl.body) && /Model family/.test(tbl.body) && /Source/.test(tbl.body), "the body names the implementing module and function, the model family, the source line and Used by");
// copy LaTeX
await page.locator(`#eqList .eq-item[data-id="${eqA.id}"] .eq-copy`).click();
await page.waitForFunction(() => document.querySelector(".eq-copy").dataset.copied !== undefined, null, { timeout: 10000 });
const cp = await ev(async () => { let clip = null; try { clip = await navigator.clipboard.readText(); } catch (e) { clip = null; } return { clip, rec: window.reteBuilding.equations.lastCopied, flag: document.querySelector(".eq-copy").dataset.copied }; });
check(cp.flag === "1" && cp.rec === eqA.latex && (cp.clip === null || cp.clip === eqA.latex), `copy LaTeX copies the LaTeX of the graph: ${J({ flag: cp.flag, same: cp.rec === eqA.latex, clipboard: cp.clip === null ? "not readable" : cp.clip === eqA.latex })}`);

// ---- 4. the filters agree with SPARQL
await page.fill("#eqSearch", "");
const doms = await Q("SELECT ?d (COUNT(DISTINCT ?e) AS ?n) WHERE { ?e a an:Equation ; an:domain ?d } GROUP BY ?d");
const domSeen = await ev(async (ds) => { const sel = document.getElementById("eqDomain"), out = []; for (const d of ds) { sel.value = d.d; sel.dispatchEvent(new Event("change")); await new Promise((r) => setTimeout(r, 250)); out.push({ d: d.d.split("#").pop(), want: d.n, got: [...document.querySelectorAll("#eqList .eq-item")].filter((i) => !i.hidden).length, opt: sel.selectedOptions[0] && sel.selectedOptions[0].textContent }); } sel.value = ""; sel.dispatchEvent(new Event("change")); await new Promise((r) => setTimeout(r, 250)); return out; }, doms);
check(domSeen.length >= 4 && domSeen.every((x) => x.want === x.got && new RegExp("\\(" + x.want + "\\)$").test(x.opt)), "the filter by model family shows exactly the equations of SPARQL, with their count in the option: " + J(domSeen.filter((x) => x.want !== x.got)));
notes.families = domSeen.map((x) => x.d + ":" + x.got);
const mods = await ev(async () => { const m = await window.reteBuilding.equations.modules(); const sel = document.getElementById("eqModule"), out = []; for (const x of m.slice(0, 4)) { sel.value = x.module; sel.dispatchEvent(new Event("change")); await new Promise((r) => setTimeout(r, 250)); out.push({ m: x.module, want: x.n, got: [...document.querySelectorAll("#eqList .eq-item")].filter((i) => !i.hidden).length }); } sel.value = ""; sel.dispatchEvent(new Event("change")); await new Promise((r) => setTimeout(r, 250)); return out; });
const modSparql = await Q("SELECT ?impl WHERE { ?e a an:Equation ; an:implementedIn ?impl }");
check(mods.length >= 2 && mods.every((x) => x.want === x.got && x.want === modSparql.filter((r) => String(r.impl).split(/\s+/)[0] === x.m).length), "the filter by module shows the equations whose implementedIn starts with that file: " + J(mods));
await page.fill("#eqSearch", "zzzz-no-such-word");
await page.waitForFunction(() => !document.getElementById("eqEmpty").hidden, null, { timeout: 10000 });
check(await ev(() => document.getElementById("eqCount").dataset.shown === "0"), "a search with no match says so and counts 0");
await page.fill("#eqSearch", "");
await page.waitForFunction((n) => +document.getElementById("eqCount").dataset.shown === n, nSparql, { timeout: 10000 });

// ---- 5. the validate shape set (before the synthetic run is there)
const val = await ev(async () => { const A = window.reteBuilding; A.shell.openTab("validate"); await new Promise((r) => setTimeout(r, 400)); const ex = A.validate.examples().find((e) => e.id === "analysis-equations"); const r = ex ? await A.validate.run({ id: "analysis-equations" }) : null; return { has: !!ex, label: ex && ex.label, r: r && { conforms: r.conforms, count: r.count, ms: r.ms, first: r.results.slice(0, 3).map((x) => [x.focusNode, x.resultPath, x.resultMessage]) }, text: document.getElementById("valReport").innerText.slice(0, 120), edit: document.querySelector("#valEd textarea") ? document.querySelector("#valEd textarea").value.length : -1 }; });
notes.validate = val.r;
check(val.has && val.r && val.r.conforms === true && val.r.count === 0, "the shape set Equations and analyses conforms on the shipped graph: " + J(val));
check(val.edit > 1000, "the shapes of fea/shapes.ttl are in the editor");
await ev(() => window.reteBuilding.shell.closeBottom && window.reteBuilding.shell.closeBottom());

// ---- 6. a synthetic run and result, the card, the tools, the ready queries
const RUN = "https://w3id.org/rete/cad/fzk-haus/an/eqcheck-run-1", RES = "https://w3id.org/rete/cad/fzk-haus/an/eqcheck-result-1", AN = "https://w3id.org/rete/cad/analysis#", PROV = "http://www.w3.org/ns/prov#", SOSA = "http://www.w3.org/ns/sosa/";
const eqB = (await Q(`SELECT ?e WHERE { ?e a an:Equation ; an:domain an:StructuralMechanics } ORDER BY ?e LIMIT 1`))[0].e;
const nt = [
  `<${RUN}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${AN}Run> .`, `<${RUN}> <${PROV}startedAtTime> "2099-01-01T00:00:00Z"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`, `<${RUN}> <${AN}solver> "eqcheck" .`, `<${RUN}> <${AN}status> "unverified" .`,
  `<${RUN}> <${PROV}used> <${eqA.e}> .`, `<${RUN}> <${PROV}used> <${eqB}> .`,
  `<${RES}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${AN}Result> .`, `<${RES}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${SOSA}Observation> .`, `<${RES}> <${AN}byEquation> <${eqA.e}> .`,
  `<${RES}> <${PROV}wasGeneratedBy> <${RUN}> .`, `<${RES}> <${SOSA}observedProperty> <${AN}uValue> .`, `<${RES}> <${SOSA}hasSimpleResult> "0.4"^^<http://www.w3.org/2001/XMLSchema#double> .`].join("\n");
await ev((t) => { const A = window.reteBuilding; A.analysis.registerPart("eqcheck", () => t); A.analysis.touch("eqcheck"); }, nt);
// the validate set sees the run without its model
const val2 = await ev(async () => { const r = await window.reteBuilding.validate.run({ id: "analysis-equations" }); return { conforms: r.conforms, count: r.count, paths: r.results.map((x) => String(x.resultPath || "").split("#").pop() + "@" + String(x.focusNode).split("/").pop()).slice(0, 6) }; });
check(val2.conforms === false && val2.count >= 1 && val2.paths.some((p) => /eqcheck-run-1/.test(p) || /ofModel/.test(p)), "the same shapes complain when a run has no model (the synthetic run): " + J(val2));
await ev(() => window.reteBuilding.shell.closeBottom && window.reteBuilding.shell.closeBottom());
// runs that used an equation (Used by) and the card
const used = await ev(async (e) => { const m = await window.reteBuilding.equations.get(e); return { runs: m.runs.map((r) => r.id), symbols: m.symbols.length, latex: m.latex, content: m.contentMathml.slice(0, 20), pres: (m.presentationMathml || "").slice(0, 40), shares: m.sharesQuantityKind.length }; }, eqA.e);
check(used.runs.includes("eqcheck-run-1") && used.symbols === symsSparql.length && used.latex === eqA.latex && /^<math/.test(used.content) && /^<math/.test(used.pres), "get(): latex, content and presentation MathML, the symbols and the runs that used it: " + J(used));
const cardInfo = await ev(async ([res, el]) => { const node = window.reteBuilding.equations.card(res, { context: { element: el }, values: { U: 0.4 } }); document.getElementById("eqSec").prepend(node); await node.ready; const m = node.querySelector("math"), r = m && m.getBoundingClientRect(); const lis = [...node.querySelectorAll("li")]; return { state: node.dataset.state, count: node.dataset.count, math: r ? [Math.round(r.width), Math.round(r.height)] : null, lines: lis.length, vals: lis.map((l) => [l.dataset.symbol, l.querySelector(".eq-val").dataset.kind || "", l.querySelector(".eq-val").dataset.value || "", l.querySelector(".eq-val").textContent]), title: (node.querySelector(".eq-cardtitle") || {}).textContent }; }, [RES, one.s]);
notes.card = { state: cardInfo.state, lines: cardInfo.lines };
check(cardInfo.state === "ready" && cardInfo.count === "1" && cardInfo.math && cardInfo.math[0] > 0 && cardInfo.math[1] > 0 && cardInfo.lines >= 2, "card(result): the equation behind the result with its formula drawn and one line per symbol: " + J(cardInfo));
const fedLine = cardInfo.vals.find((v) => fed && v[0] === fed.name);
check(fedLine && fedLine[1] === "value" && same(fedLine[2], one.v), `card with a thing as context: the line of the fed symbol shows the thing's own value ${one.v}: ${J(fedLine)}`);
await ev(() => document.querySelector("#eqSec > .eq-card").remove());
const T2 = await ev(async ([r, id]) => { const T = window.reteBuildingTools; const l = await T.call("list_equations", {}), l2 = await T.call("list_equations", { domain: "HeatConduction" }), l3 = await T.call("list_equations", { quantityKind: "ThermalConductivity" }); const g = await T.call("get_equation", { id }), f = await T.call("equations_for_result", { result: r }); const bad = await T.call("equations_for_result", {}).then(() => null, (e) => e.message); return { total: l.total, matching: l.matching, heat: l2.matching, lambda: l3.matching, syms: g.symbols.length, runs: g.runs && g.runs.length, fcount: f.count, fid: f.equations[0] && f.equations[0].id, bad, names: T.list().map((x) => x.name).filter((n) => /equation/.test(n)) }; }, [RES, eqA.id]);
const heatN = (await Q("SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?e an:domain an:HeatConduction }"))[0].n, lamN = (await Q("SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?e an:hasSymbol ?s . ?s qudt:hasQuantityKind <http://qudt.org/vocab/quantitykind/ThermalConductivity> }"))[0].n;
check(T2.names.length === 3 && T2.total === nSparql && T2.matching === nSparql && T2.heat === heatN && T2.lambda === lamN && T2.syms === symsSparql.length && T2.runs >= 1 && T2.fcount === 1 && T2.fid === eqA.id && /result|equation/i.test(T2.bad || ""), "the tools list_equations, get_equation and equations_for_result agree with SPARQL: " + J({ ...T2, heatN, lamN }));
// the ready queries
const ex = await ev(async () => { const A = window.reteBuilding, Q = await import("/building/queries.js"); const all = A.examples || []; const mine = all.filter((e) => e.category === "equations"); const out = []; for (const e of mine) { const t0 = performance.now(); try { const j = await Q.runSparql(e.text, null, { store: "analysis", quiet: true }); out.push({ label: e.label || e.title, rows: j.rows.length, vars: j.vars.join(","), ms: Math.round(performance.now() - t0), cat: e.category }); } catch (err) { out.push({ label: e.label || e.title, error: String(err.message || err).slice(0, 160) }); } } return out; });
notes.queries = ex;
const want = [/used by this run/i, /Where does this value come from/i, /use thermal conductivity/i, /by model family/i, /without a graph property/i];
check(ex.length >= 5 && want.every((re) => ex.some((e) => re.test(e.label) && !e.error && e.rows >= 1)), "the five ready queries run on the analysis store and return rows: " + J(ex));
const ex1 = ex.find((e) => /used by this run/i.test(e.label)), ex2 = ex.find((e) => /Where does this value come from/i.test(e.label));
check(ex1 && ex1.rows === 2 && ex2 && ex2.rows >= 1, "the run query answers with the two equations the synthetic run used and the where-from query with the symbols of its result: " + J([ex1, ex2]));
await ev(() => window.reteBuilding.analysis.registerPart("eqcheck", () => ""));
await ev(() => window.reteBuilding.analysis.touch("eqcheck"));
const callsEnd = await calls();
check(callsEnd === callsBefore, `the draw calls of the default view did not move through all of it: ${callsBefore} then ${callsEnd}`);
check(errs.length === 0, "no page errors: " + J(errs.slice(0, 5)));
await en.ctx.close();

// ---- 7. Spanish and German labels from the graph
for (const lang of ["es", "de"]) {
  const L = await openPage({ lang });
  const want = await L.page.evaluate(`(${QJS})(${J(`SELECT ?e ?l ?d ?dl WHERE { ?e a an:Equation ; rdfs:label ?l ; an:domain ?d . ?d rdfs:label ?dl FILTER (LANG(?l) = "${lang}" && LANG(?dl) = "${lang}") } ORDER BY ?e LIMIT 3`)})`);
  await L.page.locator('#rail .rb[data-pane="equations"]').click();
  await L.page.waitForFunction(() => document.querySelectorAll("#eqList .eq-item").length > 0 && !document.getElementById("eqLoading"), null, { timeout: 120000 });
  await L.page.locator("#eqList .eq-item > summary").first().click();
  await L.page.waitForSelector("#eqList .eq-item[open] .eq-body table tbody tr", { timeout: 30000 });
  const got = await L.ev((w) => { const out = w.map((x) => { const it = document.querySelector(`#eqList .eq-item[data-iri="${x.e}"]`); return it ? [it.querySelector(".eq-title").firstChild.textContent, it.querySelector(".eq-dom") && it.querySelector(".eq-dom").textContent] : null; }); const I = window.reteBuilding; return { out, head: document.querySelector("#pane-equations h2").textContent, placeholder: document.getElementById("eqSearch").placeholder, sel: document.getElementById("eqDomain").options[0].textContent, th: [...document.querySelectorAll("#eqList .eq-item[open] thead th")].map((h) => h.textContent).join("|"), lang: document.documentElement.lang, first: document.querySelector("#eqList .eq-item[open] .eq-title").firstChild.textContent, firstDomain: document.querySelector("#eqList .eq-item[open] .eq-dom").textContent, I: !!I }; }, want);
  const miss = await L.ev(async () => [...(await import("/building/i18n.js")).missing]);
  notes[lang] = { head: got.head, first: got.first, th: got.th, missing: miss.slice(0, 5) };
  check(want.length === 3 && got.out.every((o, i) => o && o[0] === want[i].l && o[1] === want[i].dl) && got.lang === lang, `${lang}: the titles and families of the equations are the graph's ${lang} labels: ${J({ want: want.map((w) => [w.l, w.dl]), got: got.out })}`);
  const mine = miss.filter((m) => /quation|symbol|model famil|textbook|formula|LaTeX|graph property|thermal conductivity|shape/i.test(m));
  check(mine.length === 0 && got.placeholder !== "Search equations and symbols" && !/^Symbol\|Meaning/.test(got.th) && got.sel !== "All model families", `${lang}: the pane's own texts are translated and nothing asks for an untranslated text: ${J({ mine, th: got.th, sel: got.sel })}`);
  check(L.errs.length === 0, `no page errors (${lang}): ` + J(L.errs.slice(0, 5)));
  await L.ctx.close();
}

// ---- 8. 390 px: no horizontal overflow, with an equation open
{
  const P = await openPage({ viewport: { width: 390, height: 844 } });
  await P.ev(() => window.reteBuilding.shell.openSide("equations"));
  await P.page.waitForFunction(() => document.querySelectorAll("#eqList .eq-item").length > 0 && !document.getElementById("eqLoading"), null, { timeout: 120000 });
  await P.page.locator("#eqList .eq-item > summary").first().click();
  await P.page.waitForSelector("#eqList .eq-item[open] .eq-body table tbody tr", { timeout: 30000 });
  await P.page.waitForTimeout(800);
  const o = await P.ev(() => { const d = document.documentElement, s = document.getElementById("eqSec"), r = s.getBoundingClientRect(), m = document.querySelector("#eqList .eq-item[open] summary math").getBoundingClientRect(); return { vw: innerWidth, doc: d.scrollWidth, body: document.body.scrollWidth, secW: Math.round(r.width), secOver: s.scrollWidth - s.clientWidth, mathW: Math.round(m.width), mathH: Math.round(m.height), rail: !!document.querySelector('#rail .rb[data-pane="equations"]') }; });
  notes.phone = o;
  check(o.doc <= o.vw && o.body <= o.vw && o.secOver <= 1 && o.mathW > 0 && o.mathH > 0, "390 px: no horizontal overflow of the page or the pane, the formula is drawn: " + J(o));
  check(P.errs.length === 0, "no page errors (390 px): " + J(P.errs.slice(0, 5)));
  await P.ctx.close();
}

console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
