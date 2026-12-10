// The material analysis properties UI (docs/building/fea-materials-ui.js, fea-materials-tools.js): the block "Analysis properties" in the Materials panel card and in the inspector of an
// element, the values and origins it shows equal what SPARQL reads from the analysis store, a changed value is recorded as an an:Override (default, new value, unit) and read back from the
// store, Reset removes it, a class change for timber works, the two tools, the two ready queries, Spanish and German, no page errors, the default view's draw calls unchanged, 390 px without
// horizontal overflow, and LAZY: nothing of fea-materials.js, fea-materials-ui.js or the tracked table is fetched before a card or an inspected element needs it.
//   FZK_SYSTEMS_DIR=... FZK_LAND_DIR=... node check_building_fea_materials.mjs   (see tests/gate/run-building.sh)
import { appendFileSync, mkdirSync } from "node:fs";
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, DRAW_CALL_BUDGET } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
let step = "start";
mkdirSync(".cache", { recursive: true }); const LOG = ".cache/fea-materials-progress.log", T0 = Date.now(); const logp = (m) => { try { appendFileSync(LOG, ((Date.now() - T0) / 1000).toFixed(1) + "s " + m + String.fromCharCode(10)); } catch { /* no cache dir */ } };
const check = (ok, what) => { logp((ok ? "ok   " : "FAIL ") + what.slice(0, 160)); if (!ok) fails.push(what); };
const near = (a, b, tol) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;
const CONC = "mat-concrete-rc-c25-30", TIMB = "mat-timber-softwood-c24";
const HEAVY = /fea-materials\.js|fea-materials-ui\.js|analysis\.rete/;

const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: { width: o.width || 1400, height: o.height || 860 }, locale: o.lang || "en" });
  const page = await ctx.newPage(), errs = [], reqs = []; page.setDefaultTimeout(40000);
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera|GPU stall|WebGL|swiftshader|Canvas2D/i.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
  page.on("request", (r) => { if (HEAVY.test(r.url())) reqs.push(r.url().split("/").pop()); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => { const A = window.reteBuilding; A.scenery && A.scenery.set({ animate: false }); });
  return { page, errs, reqs, ctx, ev: (f, a) => page.evaluate(f, a) };
}
// the rows of the block of one material, as the person sees them
const rowsOf = (id) => `(() => { const root = document.querySelector('.fm[data-mat="${id}"]'); if (!root) return null; const rows = {}; for (const r of root.querySelectorAll('.fm-row')) rows[r.dataset.fmProp] = { value: +r.querySelector('input').value, unit: r.dataset.unit, origin: r.dataset.origin, overridden: r.dataset.overridden === 'true', chip: (r.querySelector('.fm-chip') || {}).textContent, source: r.querySelector('[data-source]') ? r.querySelector('[data-source]').textContent : null, text: r.textContent }; return { rows, cls: root.querySelector('[data-class]').dataset.class, classOrigin: root.querySelector('[data-class-origin]').dataset.classOrigin, text: root.textContent, options: [...root.querySelectorAll('[data-fm-class] option')].map((o) => o.value), overrides: [...root.querySelectorAll('[data-overrides] li')].map((l) => l.textContent), why: (root.querySelector('[data-why]') || {}).textContent || '', none: /Nothing/.test(root.querySelector('[data-overrides]').textContent), simplification: (root.querySelector('[data-simplification]') || {}).textContent || '' }; })()`;
const sparql = (P, q) => P.ev(async (q) => { const A = window.reteBuilding, j = await A.analysis.query(A.analysis.ANS + "\n" + q); return j.rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && v[0] === "<" ? v.slice(1, -1) : A.analysis.val(v)]))); }, q);
const setInput = async (P, id, key, text) => { const loc = P.page.locator(`.fm[data-mat="${id}"] input[data-fm-in="${key}"]`); await loc.fill(String(text)); await loc.blur(); };

try {
// ================= English, desktop =================
logp("opening the page");
const P = await openPage();
logp("page ready");
const { ev } = P;
const calls = () => ev(() => { const a = window.reteBuilding; a.renderNow(); return a.renderer.info.render.calls; });
const calls0 = await calls();
check(calls0 > 5 && calls0 <= DRAW_CALL_BUDGET, `draw calls of the default view within the budget ${DRAW_CALL_BUDGET}: ${calls0}`);
await P.page.waitForTimeout(1500);
check(P.reqs.length === 0, "lazy: nothing of fea-materials.js, fea-materials-ui.js or the table is fetched at page start: " + JSON.stringify(P.reqs));
const tools0 = await ev(() => window.reteBuildingTools.list().map((t) => t.name).filter((n) => /material_propert/.test(n)));
check(tools0.length === 2 && tools0.includes("get_material_properties") && tools0.includes("set_material_property"), "the two WebMCP tools are registered at page start: " + JSON.stringify(tools0));
check(P.reqs.length === 0, "lazy: registering the tools and the inspector provider loads nothing of the analysis properties: " + JSON.stringify(P.reqs));

step = "the panel: the list opens without the block's code, a card o"; logp("step " + step);
await ev(() => window.reteBuilding.shell.openSide("materials"));
await P.page.waitForSelector(".mt-card canvas", { timeout: 60000 });
await P.page.waitForTimeout(800);
check(P.reqs.length === 0, "lazy: the Materials list (no card open) still loads nothing of the analysis properties: " + JSON.stringify(P.reqs));
await ev((id) => window.reteBuilding.materialsUi.open(id), CONC);
await P.page.waitForSelector(`.fm[data-mat="${CONC}"] [data-fm-prop="E"]`, { timeout: 60000 });
check(P.reqs.some((r) => /fea-materials\.js/.test(r)) && P.reqs.some((r) => /analysis\.rete/.test(r)), "lazy: opening a card loads fea-materials.js and the table: " + JSON.stringify(P.reqs));

const conc = await ev(rowsOf(CONC)), data = await ev(() => window.reteBuilding.systems.materials.catalogue.find((m) => m.id === "mat-concrete-rc-c25-30").props);
notes.concrete = { cls: conc.cls, classOrigin: conc.classOrigin, rows: Object.fromEntries(Object.entries(conc.rows).map(([k, r]) => [k, [r.value, r.unit, r.origin, r.source]])) };
check(/Analysis properties/.test(conc.text) && /simulated, assumed/.test(conc.text), "the block is titled Analysis properties and says simulated, assumed");
check(conc.rows.E && conc.rows.G && conc.rows.nu && conc.rows.rho && conc.rows.lambda && conc.rows.fk, "the concrete card shows E, G, nu, density, conductivity and the strength: " + Object.keys(conc.rows).join(","));
check(conc.rows.E.value === 31000 && conc.rows.E.unit === "MPa" && conc.rows.E.origin === "standard" && /EN 1992-1-1/.test(conc.rows.E.source || ""), "E is 31000 MPa, a standard class value with its source: " + JSON.stringify(conc.rows.E));
check(conc.rows.nu.value === 0.2 && conc.rows.nu.origin === "standard" && conc.rows.nu.unit === "", "nu is 0.2, unitless, a standard class value: " + JSON.stringify(conc.rows.nu));
check(conc.rows.G.origin === "derived" && conc.rows.G.unit === "MPa" && near(conc.rows.G.value, 31000 / 2.4, 1) && conc.rows.G.source === null, "G is derived from E and nu (" + (31000 / 2.4).toFixed(0) + " MPa) and shows no source: " + JSON.stringify(conc.rows.G));
check(conc.rows.rho.origin === "data" && conc.rows.rho.value === data.density.value && conc.rows.lambda.origin === "data" && conc.rows.lambda.value === data.lambda.value, "density and conductivity are the services data's: " + JSON.stringify([conc.rows.rho.value, data.density.value, conc.rows.lambda.value, data.lambda.value]));
check(Object.values(conc.rows).every((r) => (r.source !== null) === (r.origin === "standard")), "a source is shown only on a standard class value: " + JSON.stringify(Object.entries(conc.rows).map(([k, r]) => [k, r.origin, r.source !== null])));
check(conc.rows.kE && conc.rows.kE.origin === "assumption" && /assumption/.test(conc.rows.kE.chip), "the stiffness factor is an assumption and its chip says so: " + JSON.stringify(conc.rows.kE));
check(conc.classOrigin === "data" && /C25\/30/.test(conc.why) && /uncracked|cracking/.test(conc.simplification) && conc.options.length === 3, "the class says it comes from the data, why, the simplification of cracked concrete and two other classes: " + JSON.stringify([conc.classOrigin, conc.why.slice(0, 60), conc.simplification.slice(0, 50), conc.options]));
check(/Changing a value changes the next run of the analyses \(structure, thermal bridges\); runs already made keep their values\./.test(conc.text) && conc.none, "the block says a change applies to the next run, and nothing is changed yet");

step = "SPARQL reads the same numbers"; logp("step " + step);
const sq = await sparql(P, `SELECT ?v ?src ?unit WHERE { s:${CONC} an:assumedClass ?c . ?c an:hasPropertyValue ?pv . ?pv an:property an:youngsModulus ; qudt:numericValue ?v ; qudt:unit ?unit ; dcterms:source ?src }`.replace("SELECT", "PREFIX dcterms: <http://purl.org/dc/terms/>\nSELECT"));
const sqnu = await sparql(P, `SELECT ?v WHERE { s:${CONC} an:assumedClass ?c . ?c an:hasPropertyValue ?pv . ?pv an:property an:poissonRatio ; qudt:numericValue ?v }`);
notes.sparql = { E: sq, nu: sqnu };
check(sq.length === 1 && sq[0].v === conc.rows.E.value && /EN 1992-1-1/.test(sq[0].src) && /MegaPA$/.test(sq[0].unit) && sqnu.length === 1 && sqnu[0].v === conc.rows.nu.value, "SPARQL reads the same E, its source and nu as the card: " + JSON.stringify([sq, sqnu]));

step = "ready queries"; logp("step " + step);
const rq = await ev(async () => { const A = window.reteBuilding, X = await import("/building/examples.js"), out = {}; for (const id of ["cross.analysis-properties", "cross.analysis-overrides"]) { const e = (A.examples || []).find((x) => x.id === id); if (!e) { out[id] = { missing: true }; continue; } try { const j = await A.analysis.query(X.withPrefixes(e.query)); out[id] = { rows: j.rows.length, store: e.store, sample: j.rows.slice(0, 2) }; } catch (err) { out[id] = { err: String(err.message || err).slice(0, 200) }; } } return out; });
notes.ready = rq;
check(rq["cross.analysis-properties"] && rq["cross.analysis-properties"].rows >= 20 && rq["cross.analysis-properties"].store === "analysis", "the ready query 'material properties used and where they come from' returns the properties: " + JSON.stringify(rq["cross.analysis-properties"]).slice(0, 200));
check(rq["cross.analysis-overrides"] && rq["cross.analysis-overrides"].rows === 0, "the ready query 'what did I override' is empty before any change: " + JSON.stringify(rq["cross.analysis-overrides"]).slice(0, 200));

step = "an override of E is recorded and read back, a bad value is r"; logp("step " + step);
await setInput(P, CONC, "E", "-5");
const bad1 = await ev(() => ({ inv: document.querySelector('.fm input[data-fm-in="E"]').getAttribute("aria-invalid"), err: document.querySelector('[data-fm-err="E"]').textContent, n: window.reteBuilding.feaMaterials.overrides().length }));
await setInput(P, CONC, "nu", "0.7");
const bad2 = await ev(() => ({ inv: document.querySelector('.fm input[data-fm-in="nu"]').getAttribute("aria-invalid"), err: document.querySelector('[data-fm-err="nu"]').textContent, n: window.reteBuilding.feaMaterials.overrides().length }));
check(bad1.inv === "true" && /positive/.test(bad1.err) && bad1.n === 0 && bad2.inv === "true" && bad2.n === 0, "a negative E and a Poisson's ratio of 0.7 are refused with a message and record nothing: " + JSON.stringify([bad1, bad2]));
await setInput(P, CONC, "E", "20000");
await P.page.waitForSelector(`.fm[data-mat="${CONC}"] [data-fm-prop="E"][data-overridden="true"]`, { timeout: 10000 });
const ch = await ev(rowsOf(CONC)), api = await ev((id) => { const m = window.reteBuilding.feaMaterials.get(id); return { E: m.E, G: m.G, ov: window.reteBuilding.feaMaterials.overrides() }; }, CONC);
check(ch.rows.E.value === 20000 && ch.rows.E.overridden && api.E === 20000e6 && near(ch.rows.G.value, 20000 / 2.4, 1) && near(api.G, 20000e6 / 2.4, 1e4), "after typing 20000 the card, the API and the derived G (" + (20000 / 2.4).toFixed(0) + ") follow: " + JSON.stringify([ch.rows.E.value, ch.rows.G.value, api.E]));
check(ch.overrides.length === 1 && /31000/.test(ch.overrides[0]) && /20000/.test(ch.overrides[0]) && /default 31000 MPa/.test(ch.rows.E.text), "'What you changed' lists the default and the new value: " + JSON.stringify(ch.overrides));
const ov = await sparql(P, `SELECT ?dv ?nv ?u ?sim ?when WHERE { ?ov a an:Override ; an:onMaterial s:${CONC} ; an:property an:youngsModulus ; an:defaultValue ?dv ; an:value ?nv ; qudt:unit ?u ; an:simulated ?sim ; prov:generatedAtTime ?when }`);
notes.override = ov;
check(ov.length === 1 && ov[0].dv === 31000 && ov[0].nv === 20000 && /MegaPA$/.test(ov[0].u) && ov[0].sim === true && !!ov[0].when, "SPARQL finds the an:Override: material, property, default 31000, new 20000, unit MPa: " + JSON.stringify(ov));
const rq2 = await ev(async () => { const A = window.reteBuilding, X = await import("/building/examples.js"), g = (id) => (A.examples || []).find((x) => x.id === id); const o = await A.analysis.query(X.withPrefixes(g("cross.analysis-overrides").query)), p = await A.analysis.query(X.withPrefixes(g("cross.analysis-properties").query)); return { ov: o.rows.map((r) => [A.analysis.val(r.what), A.analysis.val(r.default_value), A.analysis.val(r.new_value), A.analysis.val(r.unit)]), changed: p.rows.filter((r) => r.changed_to != null).map((r) => [A.analysis.val(r.property), A.analysis.val(r.changed_to)]) }; });
check(rq2.ov.length === 1 && rq2.ov[0][0] === "youngsModulus" && rq2.ov[0][1] === 31000 && rq2.ov[0][2] === 20000 && rq2.ov[0][3] === "MegaPA" && rq2.changed.length === 1 && rq2.changed[0][1] === 20000, "the two ready queries show the override: " + JSON.stringify(rq2));
await P.page.click(`.fm[data-mat="${CONC}"] [data-fm-reset="E"]`);
await P.page.waitForSelector(`.fm[data-mat="${CONC}"] [data-fm-prop="E"][data-overridden="false"]`, { timeout: 10000 });
const rs = await ev(rowsOf(CONC)), ov2 = await sparql(P, `SELECT ?ov WHERE { ?ov a an:Override }`);
check(rs.rows.E.value === 31000 && ov2.length === 0 && rs.none, "Reset puts E back to 31000 and the an:Override is gone from the store: " + JSON.stringify([rs.rows.E.value, ov2.length]));

step = "timber: another class"; logp("step " + step);
await ev((id) => window.reteBuilding.materialsUi.open(id), TIMB);
await P.page.waitForSelector(`.fm[data-mat="${TIMB}"] [data-fm-prop="E"]`, { timeout: 30000 });
const tm = await ev(rowsOf(TIMB));
check(tm.cls === "C24" && tm.rows.E.value === 11000 && /EN 338/.test(tm.rows.E.source || "") && /along the grain/.test(tm.simplification) && ["C24", "C16", "C30", "GL24h"].every((c) => tm.options.includes(c)) && /orthotropic|Orthotropic/i.test(tm.simplification), "timber C24: E 11000 MPa from EN 338, the orthotropy simplification, the other classes: " + JSON.stringify([tm.cls, tm.rows.E, tm.options]));
check(tm.rows.fk && /bending/.test(tm.rows.fk.text) && tm.rows.fk.value === 24, "the timber strength says it is the bending strength, 24 MPa: " + JSON.stringify(tm.rows.fk && tm.rows.fk.text.slice(0, 80)));
await P.page.selectOption(`.fm[data-mat="${TIMB}"] [data-fm-class]`, "C30");
await P.page.waitForFunction(() => { const i = document.querySelector('.fm[data-mat="mat-timber-softwood-c24"] input[data-fm-in="E"]'); return i && +i.value === 12000; }, null, { timeout: 10000 });
const t30 = await ev(rowsOf(TIMB)), co = await sparql(P, `SELECT ?dv ?nv WHERE { ?ov a an:Override ; an:onMaterial s:${TIMB} ; an:ofInput an:assumedClass ; an:defaultValue ?dv ; an:value ?nv }`);
check(t30.cls === "C30" && t30.classOrigin === "override" && t30.rows.E.value === 12000 && t30.rows.E.origin === "standard" && /EN 338, class C30/.test(t30.rows.E.source || "") && co.length === 1 && /\/C24$/.test(co[0].dv) && /\/C30$/.test(co[0].nv), "choosing C30 gives E 12000 MPa from EN 338 and records an an:Override of the class (C24 to C30): " + JSON.stringify([t30.cls, t30.rows.E.value, co]));
await setInput(P, TIMB, "E", "13000");
await P.page.waitForSelector(`.fm[data-mat="${TIMB}"] [data-fm-prop="E"][data-overridden="true"]`, { timeout: 10000 });
await P.page.click(`.fm[data-mat="${TIMB}"] [data-fm-reset-class]`);
await P.page.waitForFunction(() => { const i = document.querySelector('.fm[data-mat="mat-timber-softwood-c24"] input[data-fm-in="E"]'); return i && +i.value === 11000; }, null, { timeout: 10000 });
const tback = await ev(rowsOf(TIMB)), n0 = await ev(() => window.reteBuilding.feaMaterials.overrides().length);
check(tback.cls === "C24" && tback.classOrigin === "data" && tback.rows.E.value === 11000 && n0 === 0, "resetting the class puts C24 and 11000 MPa back and drops the value typed for the other class: " + JSON.stringify([tback.cls, tback.rows.E.value, n0]));

step = "reset all"; logp("step " + step);
await setInput(P, TIMB, "E", "10000");
await ev((id) => window.reteBuilding.feaMaterials.setValue(id, "E", 22000), CONC);
await P.page.waitForSelector(`.fm[data-mat="${TIMB}"] [data-fm-reset-all]`, { timeout: 10000 });
const two = await ev(() => window.reteBuilding.feaMaterials.overrides().length);
await P.page.click(`.fm[data-mat="${TIMB}"] [data-fm-reset-all]`);
const none = await ev(() => window.reteBuilding.feaMaterials.overrides().length), ov3 = await sparql(P, `SELECT ?ov WHERE { ?ov a an:Override }`);
check(two === 2 && none === 0 && ov3.length === 0, "Reset all clears the overrides of every material from the API and from the store: " + JSON.stringify([two, none, ov3.length]));

step = "the tools"; logp("step " + step);
const tl = await ev(async () => {
  const T = window.reteBuildingTools, o = {};
  const l = await T.call("get_material_properties", {}); o.list = l.materials.map((m) => m.id); o.listSim = l.simulated;
  const g = await T.call("get_material_properties", { material: "timber" }); o.timber = { id: g.id, cls: g.class.id, props: g.properties.map((p) => p.key), sim: g.simulated, E: g.properties.find((p) => p.key === "E") };
  const s = await T.call("set_material_property", { material: "concrete", property: "E", value: 25000 }); o.set = { id: s.id, E: s.properties.find((p) => p.key === "E"), ov: s.overrides };
  o.store = (await window.reteBuilding.analysis.query(window.reteBuilding.analysis.ANS + "\nSELECT ?nv WHERE { ?ov a an:Override ; an:property an:youngsModulus ; an:value ?nv }")).rows.map((r) => window.reteBuilding.analysis.val(r.nv));
  o.errNeg = await T.call("set_material_property", { material: "concrete", property: "E", value: -3 }).then(() => null, (e) => String(e.message || e));
  o.errMat = await T.call("get_material_properties", { material: "unobtainium" }).then(() => null, (e) => String(e.message || e));
  const c = await T.call("set_material_property", { material: "timber", class: "C16" }); o.cls = c.class.id;
  const r = await T.call("set_material_property", { material: "concrete", property: "E", reset: true }); o.reset = r.overrides.length;
  await T.call("set_material_property", { material: "timber", reset: true }); o.left = window.reteBuilding.feaMaterials.overrides().length;
  return o;
});
notes.tools = tl;
check(tl.list.length === 7 && tl.list.includes(CONC) && tl.listSim === true && tl.timber.cls === "C24" && tl.timber.props.includes("E") && tl.timber.sim === true && tl.timber.E.value === 11000, "get_material_properties lists the 7 materials with a class and describes timber: " + JSON.stringify([tl.list.length, tl.timber]));
check(tl.set.id.startsWith("mat-concrete") && tl.set.E.value === 25000 && tl.set.E.overridden === true && tl.set.E.default === 31000 && tl.set.ov.length === 1 && tl.store.length === 1 && tl.store[0] === 25000, "set_material_property records an override that the store reads back: " + JSON.stringify([tl.set, tl.store]));
check(/positive/.test(tl.errNeg || "") && /unobtainium/.test(tl.errMat || "") && tl.cls === "C16" && tl.reset === 0 && tl.left === 0, "the tools refuse a negative value and an unknown material, change a class, and reset: " + JSON.stringify([tl.errNeg, tl.errMat, tl.cls, tl.reset, tl.left]));

step = "the inspector of a rafter"; logp("step " + step);
const pick = await ev(() => {
  const A = window.reteBuilding, M = A.systems.materials, c = Object.entries(M.byElement).filter(([id, e]) => (e.materials || []).includes("mat-timber-softwood-c24") && A.nodeByGuid.has(id)).map(([id]) => ({ id, n: A.nodeByGuid.get(id) }));
  const r = c.find((x) => /sparr|rafter/i.test(String(x.n.l))) || c.find((x) => /Member|Beam/i.test(String(x.n.c))) || c[0];
  return r ? { id: r.id, label: r.n.l, cls: r.n.c, candidates: c.length } : null;
});
notes.rafter = pick;
check(pick && pick.id, "the data has an element made of the C24 timber that the page can select: " + JSON.stringify(pick));
await ev((id) => { const A = window.reteBuilding; A.clearSelection && A.clearSelection(); A.select(id, { focus: false }); }, pick.id);
await P.page.waitForSelector(`[data-fea-slot="${pick.id}"] .fm[data-mat="${TIMB}"] [data-fm-prop="E"]`, { timeout: 60000 });
const ins = await ev((id) => { const s = document.querySelector(`[data-fea-slot="${id}"]`); return { text: s.textContent.slice(0, 120), E: +s.querySelector('input[data-fm-in="E"]').value, hidden: s.hidden, title: s.querySelector("h4").textContent }; }, pick.id);
check(ins.E === 11000 && !ins.hidden && /Analysis properties: /.test(ins.title), "the inspector of the selected timber element shows the block with E 11000 MPa: " + JSON.stringify(ins));
{ const loc = P.page.locator(`[data-fea-slot="${pick.id}"] input[data-fm-in="E"]`); await loc.fill("9000"); await loc.blur(); }   // the same block, from the inspector: both views follow
const sync = await ev(() => ({ api: window.reteBuilding.feaMaterials.get("mat-timber-softwood-c24").E, n: window.reteBuilding.feaMaterials.overrides().length }));
check(sync.api === 9000e6 && sync.n === 1, "a change typed in the inspector block reaches the API and the record: " + JSON.stringify(sync));
await ev(() => window.reteBuilding.feaMaterials.clearOverrides());
// an element with no analysis class (a window pane or a door) shows no block and nothing breaks
const noblock = await ev(async () => { const A = window.reteBuilding, M = A.systems.materials, fm = A.feaMaterials; const id = Object.entries(M.byElement).find(([k, e]) => A.nodeByGuid.has(k) && (e.materials || []).length && !(e.materials || []).some((m) => fm.get(m)) && !(e.buildUps || []).length); if (!id) return { none: true }; A.select(id[0], { focus: false }); await new Promise((r) => setTimeout(r, 1500)); const s = document.querySelector(`[data-fea-slot="${id[0]}"]`); return { id: id[0], slotGone: !s || !s.querySelector(".fm") }; });
notes.noblock = noblock;
check(noblock.none || noblock.slotGone, "an element whose material has no analysis class shows no block: " + JSON.stringify(noblock));
await ev(() => { const A = window.reteBuilding; A.clearSelection && A.clearSelection(); A.shell.closeSide && A.shell.closeSide(); });
await P.page.waitForTimeout(500);
const calls1 = await calls();
check(calls1 <= DRAW_CALL_BUDGET && calls1 === calls0, `the default view draws the same number of calls after all of it (${calls0} before, ${calls1} after, budget ${DRAW_CALL_BUDGET})`);
check(P.errs.length === 0, "no page errors (English): " + JSON.stringify(P.errs.slice(0, 5)));
await P.ctx.close();

// ================= Spanish and German =================
for (const [lang, want] of [["es", { head: /Propiedades de análisis/, sim: /simulado, supuesto/, e: /Módulo de Young/, chip: /valor de norma/, next: /Cambiar un valor cambia la próxima ejecución/, reset: /Restablecer/ }], ["de", { head: /Analyseeigenschaften/, sim: /simuliert, angenommen/, e: /Elastizitätsmodul/, chip: /Normwert/, next: /Ein geänderter Wert ändert den nächsten Lauf/, reset: /Zurücksetzen|Reset/ }]]) {
  const L = await openPage({ lang });
  await L.ev(() => window.reteBuilding.shell.openSide("materials"));
  await L.page.waitForSelector(".mt-card canvas", { timeout: 60000 });
  await L.ev((id) => window.reteBuilding.materialsUi.open(id), CONC);
  await L.page.waitForSelector(`.fm[data-mat="${CONC}"] [data-fm-prop="E"]`, { timeout: 60000 });
  await setInput(L, CONC, "E", "20000");
  await L.page.waitForSelector(`.fm[data-mat="${CONC}"] [data-fm-prop="E"][data-overridden="true"]`, { timeout: 10000 });
  const x = await L.ev(async () => {
    const I = await import("/building/i18n.js"), root = document.querySelector('.fm[data-mat="mat-concrete-rc-c25-30"]'), src = (await (await fetch("/building/fea-materials-ui.js")).text()) + (await (await fetch("/building/fea-materials-tools.js")).text());
    return { lang: I.lang, text: root.textContent, chips: [...root.querySelectorAll(".fm-chip")].map((c) => c.textContent), missing: [...I.missing].filter((k) => src.includes("t('" + k.replace(/'/g, "\\'") + "'") || src.includes('t("' + k + '"') || /ν|Young|Poisson/.test(k) && src.includes(k)), why: (root.querySelector("[data-why]") || {}).textContent };
  });
  notes[lang] = { chips: [...new Set(x.chips)], why: (x.why || "").slice(0, 60), missing: x.missing };
  check(x.lang === lang && want.head.test(x.text) && want.sim.test(x.text) && want.e.test(x.text) && want.chip.test(x.chips.join(" ")) && want.next.test(x.text) && want.reset.test(x.text), `${lang}: the block is in the language: ` + JSON.stringify({ chips: x.chips.slice(0, 5), head: x.text.slice(0, 80) }));
  check(!/The numbers the analyses take|What you changed|Assumed class/.test(x.text) && x.missing.length === 0, `${lang}: no English text left and no missing key: ` + JSON.stringify(x.missing.slice(0, 6)));
  check(lang === "es" ? /Los datos nombran la clase de hormigón/.test(x.why) : /Die Daten nennen die Betonklasse/.test(x.why), `${lang}: the reason of the class is the table's text in the language: ` + x.why);
  check(L.errs.length === 0, `no page errors (${lang}): ` + JSON.stringify(L.errs.slice(0, 5)));
  await L.ctx.close();
}

// ================= a phone =================
const S = await openPage({ width: 390, height: 800 });
await S.ev(() => window.reteBuilding.shell.openSide("materials"));
await S.page.waitForSelector(".mt-card canvas", { timeout: 60000 });
await S.ev((id) => window.reteBuilding.materialsUi.open(id), TIMB);
await S.page.waitForSelector(`.fm[data-mat="${TIMB}"] [data-fm-prop="E"]`, { timeout: 60000 });
await setInput(S, TIMB, "E", "9000");
await S.page.waitForSelector(`.fm[data-mat="${TIMB}"] [data-fm-prop="E"][data-overridden="true"]`, { timeout: 10000 });
const ovw = await S.ev(() => { const f = document.querySelector(".fm"), mt = document.querySelector(".mt"); return { doc: document.documentElement.scrollWidth, fm: f.scrollWidth - f.clientWidth, mt: mt.scrollWidth - mt.clientWidth, w: f.clientWidth }; });
check(ovw.doc <= 391 && ovw.fm <= 1 && ovw.mt <= 1, "390 px: the block has no horizontal overflow: " + JSON.stringify(ovw));
check(S.errs.length === 0, "no page errors (390 px): " + JSON.stringify(S.errs.slice(0, 5)));
await S.ctx.close();

} catch (e) { fails.push("crashed at step \"" + step + "\": " + String(e && e.message || e).slice(0, 500)); }
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
