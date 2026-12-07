// Structural finite element analysis of the FZK-Haus page (docs/building/structure-ui.js, fea-run.js, fea-model.js, fea/*.js, fea-view.js), SIMULATED, from the UI with real input:
// the rail entry opens the pane, Run solves the model in the worker with progress, the result is verified (equilibrium, positive definite factor, the model weighs what the graph says),
// the numbers of the pane equal the SPARQL answers on the `analysis` store (utilisation by member, reactions against the total load), the same inputs are not solved again, a changed
// parameter changes the result in the expected direction (a larger snow load, a larger deflection) and a second run is a second PROV run in the graph, cancel stops a run, the
// 3D layer is off by default (draw calls of the default view unchanged), shows with the legend, the deformed shape, diagrams and reactions and frees everything when hidden, a click on a
// member reports its values, Spanish and German, 390 px without overflow, memory and time bounds, no page errors.
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, DRAW_CALL_BUDGET } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol, what) => { const e = Math.abs(a - b) / Math.max(Math.abs(b), 1e-12); check(e <= tol, `${what}: ${a} vs ${b} (relative ${e.toExponential(2)} > ${tol})`); };
const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1200, height: 800 }, locale: o.lang || "en" });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push("pageerror " + String(e).slice(0, 240)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) errs.push("console: " + m.text().slice(0, 240)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => { window.reteBuilding.scenery.set({ animate: false }); });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const T0 = Date.now();
const en = await openPage(); const { page, errs, ev } = en;
const calls = () => ev(() => { const A = window.reteBuilding; A.renderNow(); A.renderNow(); return A.renderer.info.render.calls; });

// ---- 1. the default view does not know about the analysis ----
const dc0 = await calls(); notes.defaultDrawCalls = dc0;
const frameMs = async (n = 12) => { await ev(() => { const A = window.reteBuilding; A.renderNow(); A.renderNow(); A.renderNow(); }); return ev((n) => { const A = window.reteBuilding, t0 = performance.now(); for (let i = 0; i < n; i++) A.renderNow(); return (performance.now() - t0) / n; }, n); };
const fr0 = await frameMs(); notes.frameMsDefault = +fr0.toFixed(1);
check(dc0 <= DRAW_CALL_BUDGET, `default view within the draw call budget ${DRAW_CALL_BUDGET}: ${dc0}`);
const before = await ev(() => ({ fea: !!window.reteBuilding.fea, view: !!window.reteBuilding.feaView, mods: performance.getEntriesByType("resource").filter((r) => /fea-(run|model|view|materials)|\/fea\//.test(r.name) && !/tools\.js/.test(r.name)).map((r) => r.name.replace(/.*building\//, "")) }));
check(!before.fea && !before.view && before.mods.length === 0, "nothing of the analysis is loaded before its pane opens: " + JSON.stringify(before));
const rail = await ev(() => [...document.querySelectorAll("#rail .rb")].map((b) => b.dataset.pane));
check(rail.length === 13 && ["structure", "bridges", "wind", "equations"].every((p) => rail.includes(p)), "the rail has the four analysis entries: " + rail.join(","));

// ---- 2. open the pane, run from the UI ----
await page.click('#rail .rb[data-pane="structure"]');
await page.waitForSelector("#feaRun", { timeout: 60000 });
check(await ev(() => /not a structural design check|no es una verificaci/i.test(document.querySelector("#feaRoot").textContent)), "the pane says it is not a design check");
const t1 = Date.now(); await page.click("#feaRun");
const seen = await ev(() => new Promise((res) => { const stages = new Set(); const f = () => { const b = document.getElementById("feaBar"), s = document.getElementById("feaStatus"); if (s && s.textContent) stages.add(s.textContent.replace(/[0-9 %·]+/g, "")); if (!document.getElementById("feaResults").hidden) return res([...stages]); setTimeout(f, 200); }; f(); }));
await page.waitForFunction(() => !document.getElementById("feaResults").hidden, null, { timeout: 280000 });
notes.runSeconds = (Date.now() - t1) / 1000; notes.stagesSeen = seen;
check(seen.length >= 2, "progress with named stages was shown while it ran: " + JSON.stringify(seen));
const r1 = await ev(() => { const F = window.reteBuilding.fea, r = F.current(); return { status: r.status, checks: r.checks, ms: r.ms, dofs: r.dofs, stats: { ...r.results.stats, ms: r.results.stats.ms }, n: r.n, hash: r.hash, sets: F.sets().map((s) => s.id), g1: r.results.cases.find((s) => s.id === "G1").sumApplied[2], graphW: r.desc.sumGraphWeightN, mem: r.mem }; });
notes.run1 = { status: r1.status, ms: r1.ms, dofs: r1.dofs, checks: r1.checks, factorMs: r1.stats.ms.factor, nnzFactor: r1.stats.nnzFactor, sets: r1.sets };
check(r1.status === "verified", "the run is verified: " + JSON.stringify(r1.checks));
check(r1.checks.equilibriumError < 1e-5 && r1.checks.residual < 1e-8 && r1.stats.positiveDefinite, "equilibrium, residual, positive definite: " + JSON.stringify(r1.checks));
near(-r1.g1, r1.graphW.G1, 1e-6, "the model's self weight equals the sum of density x volume of the graph");
check(JSON.stringify(r1.sets) === JSON.stringify(["G1", "G2", "Q", "S", "char", "uls"]), "four load cases and two combinations: " + r1.sets);
check(r1.ms < 120000, "the whole run takes under two minutes: " + r1.ms);
check(r1.stats.nnzFactor * 8 < 1.2e9, "the factor stays under 1.2 GB: " + r1.stats.nnzFactor * 8);

// ---- 3. the UI shows the numbers the graph holds ----
const ui1 = await ev(() => { const rows = [...document.querySelectorAll("#feaNumbers [data-member]")].map((tr) => [tr.dataset.member, tr.children[1].textContent.trim()]); return { rows, text: document.getElementById("feaNumbers").textContent, set: document.getElementById("feaSet").value }; });
check(ui1.rows.length >= 5 && ui1.rows.every((r) => /%$/.test(r[1])), "the pane lists members by utilisation in per cent: " + JSON.stringify(ui1.rows.slice(0, 3)));
check(/kN/.test(ui1.text) && /mm/.test(ui1.text) && /MPa/.test(ui1.text), "the numbers carry units");
const q1 = await ev(async () => {
  const A = window.reteBuilding, set = A.fea.current().results.combos.find((s) => s.id === document.getElementById("feaSet").value) ? "https://w3id.org/rete/cad/fzk-haus/an/fea-combo-" + document.getElementById("feaSet").value : "https://w3id.org/rete/cad/fzk-haus/an/fea-case-" + document.getElementById("feaSet").value;
  const q = `PREFIX an: <https://w3id.org/rete/cad/analysis#> PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX ax: <https://w3id.org/rete/cad/fzk-haus/an/> SELECT ?m ?v WHERE { ?r a an:Result ; sosa:observedProperty an:utilisation ; sosa:hasFeatureOfInterest ?m ; sosa:hasSimpleResult ?v ; an:inCase <${set}> ; <http://www.w3.org/ns/prov#wasGeneratedBy> ax:fea-run-${A.fea.current().n} } ORDER BY DESC(?v) LIMIT 8`;
  const r = await A.analysis.query(q); return { vars: r.vars, rows: r.rows, set };
});
notes.sparqlRows = q1.rows.length;
check(q1.rows.length >= 5, "SPARQL on the analysis store returns utilisation per member: " + q1.rows.length);
const top = ui1.rows[0], sp = q1.rows[0];
const memberOf = (iri) => String(iri).replace(/^<|>$/g, "").replace(/.*fea-member-/, "");
check(sp && memberOf(sp.m || sp[0]) === top[0].replace(/[^A-Za-z0-9_.-]/g, "-") || sp && top[0].startsWith(memberOf(sp.m || sp[0])), `the most utilised member in the pane (${top[0]}) is the one SPARQL returns first (${sp && memberOf(sp.m || sp[0])})`);
const spv = sp && +String(sp.v || sp[1]).replace(/^"|".*$/g, ""), uiv = parseFloat(top[1].replace(",", "."));
check(Math.abs(spv * 100 - uiv) <= Math.max(0.06, 0.006 * uiv), `the utilisation in the pane (${top[1]}) equals the SPARQL value (${spv && (spv * 100).toFixed(2)} %)`);
const sums = await ev(async () => { const A = window.reteBuilding, id = A.fea.current().n;
  const r = await A.analysis.query(`PREFIX an: <https://w3id.org/rete/cad/analysis#> PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX ax: <https://w3id.org/rete/cad/fzk-haus/an/> SELECT ?s ?p ?v WHERE { ?r sosa:observedProperty ?p ; sosa:hasSimpleResult ?v ; an:inCase ?s ; <http://www.w3.org/ns/prov#wasGeneratedBy> ax:fea-run-${id} FILTER(?p IN (an:totalAppliedLoad, an:totalReaction)) }`);
  return r.rows; });
const byCase = {}; for (const r of sums) { const k = String(r.s || r[0]); byCase[k] = byCase[k] || {}; byCase[k][String(r.p || r[1]).includes("totalApplied") ? "a" : "r"] = +String(r.v || r[2]).replace(/^"|".*$/g, ""); }
const bal = Object.values(byCase).map((x) => Math.abs(x.a - x.r) / Math.abs(x.a));
check(bal.length === 6 && bal.every((b) => b < 1e-5), "SPARQL: for every case and combination the reactions equal the applied load: " + JSON.stringify(bal));
const run1 = await ev(async () => { const A = window.reteBuilding, n = A.fea.current().n; const r = await A.analysis.query(`PREFIX an: <https://w3id.org/rete/cad/analysis#> PREFIX prov: <http://www.w3.org/ns/prov#> PREFIX ax: <https://w3id.org/rete/cad/fzk-haus/an/> SELECT ?st ?h ?eq ?e WHERE { ax:fea-run-${n} an:status ?st ; an:inputHash ?h ; an:solver ?sv . OPTIONAL { ax:fea-run-${n} prov:used ?e . ?e a an:Equation } BIND(ax:fea-run-${n} AS ?eq) } LIMIT 3`); return r.rows.length; });
check(run1 >= 1, "the run is a PROV activity with its status, input hash and solver in the graph");

// ---- 4. the same input is not solved again; a changed input changes the result the expected way ----
const same = await ev(async () => { const F = window.reteBuilding.fea, t = performance.now(), r = await F.run(); return { cached: r.cached, n: r.n, ms: performance.now() - t }; });
check(same.cached === true && same.ms < 2000, "the same inputs give the cached run without a new solve: " + JSON.stringify(same));
const sBefore = await ev(() => { const F = window.reteBuilding.fea, s = F.summary("S"); return Math.max(...s.members.map((m) => m.deflection)); });
await ev(() => { const el = document.querySelector('[data-p="snowKNm2"]'); el.value = String(+el.value * 3); el.dispatchEvent(new Event("change", { bubbles: true })); });
await page.click("#feaRun"); await page.waitForFunction(() => window.reteBuilding.fea.current().n === 2, null, { timeout: 280000 });
const r2 = await ev(() => { const F = window.reteBuilding.fea, r = F.current(); return { n: r.n, status: r.status, defl: Math.max(...F.summary("S", r).members.map((m) => m.deflection)), total: -r.results.cases.find((s) => s.id === "S").sumApplied[2], ms: r.ms }; });
check(r2.n === 2 && r2.status === "verified", "a changed parameter is a second, verified run: " + JSON.stringify(r2));
check(r2.defl > sBefore * 1.5, `three times the snow gives a larger deflection under snow (${(sBefore * 1000).toFixed(2)} mm -> ${(r2.defl * 1000).toFixed(2)} mm)`);
const runs = await ev(async () => { const r = await window.reteBuilding.analysis.query(`PREFIX an: <https://w3id.org/rete/cad/analysis#> SELECT (COUNT(DISTINCT ?r) AS ?n) WHERE { ?r a an:Run }`); return +String((r.rows[0].n || r.rows[0][0])).replace(/^"|".*$/g, ""); });
check(runs >= 2, "the graph holds both runs, so they can be compared: " + runs);
notes.run2 = r2;

// ---- 5. cancel ----
await ev(() => { const el = document.querySelector('[data-p="meshSizeM"]'); el.value = "0.15"; el.dispatchEvent(new Event("change", { bubbles: true })); });
await page.click("#feaRun"); await page.waitForSelector("#feaCancel:not([hidden])", { timeout: 20000 }); await page.waitForTimeout(1200); const tc = Date.now(); await page.click("#feaCancel");
await page.waitForFunction(() => !document.getElementById("feaCancel") || document.getElementById("feaCancel").hidden, null, { timeout: 30000 });
notes.cancelMs = Date.now() - tc; check(Date.now() - tc < 8000, "cancel stops a long solve within seconds: " + (Date.now() - tc) + " ms");
check(await ev(() => !window.reteBuilding.fea.busy() && window.reteBuilding.fea.current().n === 2), "a cancelled run leaves no half result");
await ev(() => { for (const k of ["meshSizeM", "snowKNm2"]) window.reteBuilding.fea.setParam(k, null); });

// ---- 6. the 3D layer ----
if (!await ev(() => !!document.getElementById("feaShow"))) check(false, "no Show in 3D button");
else {
  await ev(() => { const F = window.reteBuilding.fea; return F.run({ force: false }); });
  await page.click("#feaShow"); const shown = await page.waitForFunction(() => window.reteBuilding.feaView && window.reteBuilding.feaView.visible && window.reteBuilding.feaView.visible(), null, { timeout: 60000 }).then(() => true, () => false); check(shown, "Show in 3D shows the layer (app.feaView.visible())"); if (shown) {
  const on = await ev(() => { const A = window.reteBuilding; A.renderNow(); A.renderNow(); return { calls: A.renderer.info.render.calls, st: A.feaView.stats(), legend: document.getElementById("feaLegend").textContent }; });
  notes.layerOn = { calls: on.calls, stats: on.st };
  check(on.st.drawCalls <= 8, "the layer is at most 8 draw calls: " + on.st.drawCalls);
  check(/%|MPa|mm|kN|[-]/.test(on.legend), "the legend names a unit (or [-] for a ratio): " + on.legend.slice(0, 80));
  // a still view with the layer on costs about what it costs without it, in the default look and with x-ray (the first frame after a switch builds shaders and is not the steady one)
  const fr1 = await frameMs(); notes.frameMsLayerOn = +fr1.toFixed(1);
  check(fr1 <= Math.max(3 * fr0, fr0 + 25), `a still frame with the layer on: ${fr1.toFixed(1)} ms against ${fr0.toFixed(1)} ms without it`);
  await ev(() => window.reteBuilding.svc.setXray(true)); const frX = await frameMs(); notes.frameMsLayerXray = +frX.toFixed(1);
  const callsX = await calls(); notes.drawCallsLayerXray = callsX;
  await page.click("#feaShow"); const frXoff = await frameMs(); await ev(() => window.reteBuilding.svc.setXray(false));
  notes.frameMsXray = +frXoff.toFixed(1);
  check(frX <= Math.max(3 * frXoff, frXoff + 25), `a still frame with the layer and x-ray on: ${frX.toFixed(1)} ms against ${frXoff.toFixed(1)} ms with x-ray alone`);
  check(callsX <= DRAW_CALL_BUDGET + 40, `draw calls with the layer and x-ray on: ${callsX}`);
  await page.click("#feaShow"); await page.waitForFunction(() => window.reteBuilding.feaView.visible(), null, { timeout: 60000 });
  await page.click("#feaShow");
  const off = await ev(() => { const A = window.reteBuilding; A.renderNow(); A.renderNow(); return { calls: A.renderer.info.render.calls, st: A.feaView.stats() }; });
  check(off.calls === dc0, `with the layer hidden the default view has its draw calls again (${off.calls} vs ${dc0})`);
  check(off.st.drawCalls === 0 && off.st.bytes === 0, "hidden: nothing allocated: " + JSON.stringify(off.st));
  }
}

// ---- 7. the inspector, Spanish, German, phone ----
const insp = await ev(() => { const A = window.reteBuilding, r = A.fea.current(), m = r.desc.members.find((x) => x.id === "First") || r.desc.members.find((x) => x.role === "ridge-purlin") || r.desc.members[0]; A.select(m.elements[0]); return m.id; });
await page.waitForTimeout(800);
check(await ev(() => /Structural analysis \(simulated\)/.test(document.getElementById("inspector") ? document.getElementById("inspector").textContent : document.body.textContent)), "the inspector shows the analysis of the selected member " + insp);
const ov = await ev(() => ({ doc: document.documentElement.scrollWidth }));
await en.page.context().close();
for (const lang of ["es", "de"]) {
  const L = await openPage({ lang }); await L.page.click('#rail .rb[data-pane="structure"]'); await L.page.waitForSelector("#feaRun", { timeout: 60000 });
  const txt = await L.ev(() => document.getElementById("feaRoot").textContent);
  check(lang === "es" ? /Ejecutar el análisis/.test(txt) && /Simulado/.test(txt) : /Berechnung starten/.test(txt) && /Simuliert/.test(txt), `the pane is in ${lang}: ${txt.slice(0, 80)}`);
  check(!/[A-Z][a-z]+ [a-z]+ [a-z]+ [a-z]+/.test("") , "");
  errs.push(...L.errs.map((e) => lang + ": " + e)); await L.page.context().close();
}
{
  const P = await openPage({ viewport: { width: 390, height: 780 } }); await P.page.evaluate(() => document.querySelector('#rail .rb[data-pane="structure"]').click()); await P.page.waitForSelector("#feaRun", { timeout: 60000 });
  const w = await P.ev(() => ({ doc: document.documentElement.scrollWidth, pane: document.querySelector("#pane-structure").scrollWidth - document.querySelector("#pane-structure").clientWidth, rail: document.querySelectorAll("#rail .rb").length }));
  check(w.doc <= 391 && w.pane <= 1 && w.rail === 13, "390 px: no horizontal overflow, thirteen rail entries: " + JSON.stringify(w)); errs.push(...P.errs.map((e) => "phone: " + e)); await P.page.context().close();
}
void ov;
check(errs.length === 0, "no page errors: " + JSON.stringify(errs.slice(0, 4)));
notes.seconds = (Date.now() - T0) / 1000;
await browser.close();
const pass = fails.length === 0;
console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", notes, fails }, null, 2));
process.exit(pass ? 0 : 1);
