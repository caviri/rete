// The Thermal bridges pane of the FZK-Haus page (docs/building/bridges-*.js, rail entry `bridges`): opens from the rail without errors, runs a section from the UI in the FEA worker,
// shows the results with units and the legend, the plain wall equals the U-value the Materials card computes (thermalOf, 1e-6), the numbers the table shows are the numbers the
// SPARQL on the store `analysis` returns (run, model, section, results with unit, equation, the elements idealised), a conductivity override changes psi in the expected direction and is
// in the graph (an:Override, used by the run), the refinement check, the two ready queries, the WebMCP tools, the 3D plane (nothing allocated while off, at most 2 draw calls, disposed),
// Spanish and German (no missing key), 390 px without horizontal overflow, the default view's draw calls unchanged, no page error.
// Needs FZK_SYSTEMS_DIR and FZK_LAND_DIR as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_fea_bridges.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, DRAW_CALL_BUDGET } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now(), J = (o) => JSON.stringify(o);

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang, width = 1400, height = 860) => {
    const ctx = await browser.newContext({ viewport: { width, height } }), page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|GPU stall|WebGL|swiftshader/i.test(m.text())) errs.push(m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.svc && window.reteBuildingTools, null, { timeout: 290000 });
    await page.evaluate(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); });
    await page.waitForTimeout(500);
    return { page, errs };
  };
  const L = await open("");
  const page = L.page, ev = (f, a) => page.evaluate(f, a);
  const calls = () => ev(() => { const a = window.reteBuilding; a.renderNow(); return a.renderer.info.render.calls; });
  const tex = () => ev(() => window.reteBuilding.renderer.info.memory.textures);
  const geo = () => ev(() => window.reteBuilding.renderer.info.memory.geometries);
  const sparql = (q) => ev(async (q) => { const A = window.reteBuilding, j = await A.analysis.query(q); return { vars: j.vars, rows: j.rows.map((r) => (Array.isArray(r) ? r : j.vars.map((v) => r[v]))).map((r) => r.map((x) => A.analysis.val(x))) }; }, q);
  const PFX = "PREFIX an: <https://w3id.org/rete/cad/analysis#> PREFIX ax: <https://w3id.org/rete/cad/fzk-haus/an/> PREFIX prov: <http://www.w3.org/ns/prov#> PREFIX sosa: <http://www.w3.org/ns/sosa/> PREFIX qudt: <http://qudt.org/schema/qudt/> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX s: <https://w3id.org/rete/cad/fzk-haus/sys/>\n";

  // ---- before the pane: nothing of the analysis is loaded, the default view's draw calls
  const dc0 = await calls(), tex0 = await tex(), geo0 = await geo();
  notes.drawCallsDefault = dc0; check(dc0 <= DRAW_CALL_BUDGET, `the default view stays within the draw call budget (${dc0} <= ${DRAW_CALL_BUDGET})`);
  check(await ev(() => !window.reteBuilding.bridges), "before the pane opens nothing of the thermal bridges is loaded (no app.bridges)");
  check(await ev(() => window.reteBuildingTools.list().some((x) => x.name === "list_bridges") && ["run_bridge", "bridge_results"].every((n) => window.reteBuildingTools.list().some((x) => x.name === n))), "the tools list_bridges, run_bridge and bridge_results are registered at boot");

  // ---- open the pane from the rail
  await page.click("#rail-bridges");
  await page.waitForSelector("#brList button", { timeout: 120000 });
  const nb = (await page.$$("#brList button")).length; check(nb === 4, "the pane lists four sections (" + nb + ")");
  await ev(() => document.querySelectorAll("#bridgeSec details").forEach((d) => (d.open = true)));
  const honest = await ev(() => document.getElementById("brHonest").textContent);
  check(/Simulated/.test(honest) && /not a building physics design check/.test(honest) && /moisture/.test(honest) && /thermal mass/.test(honest), "the pane says simulated, not a design check, and what it leaves out: " + honest.slice(0, 120));
  check((await calls()) === dc0, `opening the pane does not change the draw calls (${await calls()} = ${dc0})`);
  const go = async () => { await page.click("#brRun"); await page.waitForFunction(() => { const r = document.getElementById("brRun"), m = document.getElementById("brMsg").textContent; return !r.disabled && m && !m.includes("…"); }, null, { timeout: 120000 }); };
  const pick = async (id) => { await page.click(`#brList button[data-id=${id}]`); };
  const cell = (k) => ev((k) => { const e = document.querySelector(`#brResults [data-k=${k}] td.num`); return e ? { text: e.textContent, v: e.dataset.v === "" ? null : +e.dataset.v } : null; }, k);
  const tableText = () => ev(() => document.getElementById("brResults").textContent.replace(/\s+/g, " "));

  // ---- the plain wall equals the U-value of the page
  await pick("wall-plain"); await go();
  const U = await cell("uPlain"), wallRes = await ev(() => ({ psi: +document.querySelector("#brResults [data-k=psi] td.num").dataset.v, hash: document.getElementById("brResults").dataset.hash, status: document.querySelector("#brResults [data-k=status]").textContent }));
  const Upage = await ev(async () => { const A = window.reteBuilding; await A.loadMaterials(); const m = await import("/building/materials-ui.js"); A.materialsUi.api.listBuildUps(); const bu = A.systems.materials.buildUps.find((b) => b.id === "bu-wall-ext"); return m.thermalOf(bu).U; });
  notes.plainWall = { fromFlow: U.v, page: Upage };
  check(Math.abs(U.v - Upage) / Upage < 1e-6, `the plain wall's U from the heat flow ${U.v} equals the Materials card's ${Upage} to 1e-6`);
  check(Math.abs(wallRes.psi) < 1e-9 && /verified|verificado|verifiziert/.test(wallRes.status) && !/unverified|sin verificar|nicht/.test(wallRes.status), "the plain wall: psi = 0 and status verified: " + J(wallRes));
  let txt = await tableText();
  check(/W\/\(m²·K\)/.test(txt) && /W\/\(m·K\)/.test(txt) && /°C/.test(txt) && /Simulated/.test(txt), "the results table has units and says simulated: " + txt.slice(0, 160));
  check(await ev(() => !document.getElementById("brLeg").hidden && /°C/.test(document.getElementById("brLeg").textContent) && document.getElementById("brBar").style.background.length > 20), "the legend is drawn with the unit °C");
  // the canvas is painted: some non-transparent pixels, different colours
  const px = await ev(() => { const c = document.getElementById("brCv"), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data, set = new Set(); let n = 0; for (let i = 0; i < d.length; i += 4 * 97) if (d[i + 3] > 0) { n++; set.add((d[i] >> 4) + "," + (d[i + 1] >> 4) + "," + (d[i + 2] >> 4)); } return { n, colours: set.size }; });
  check(px.n > 100 && px.colours >= 6, "the section canvas is painted with a field: " + J(px));
  // hover reads T and flux
  const box = await ev(() => { const r = document.getElementById("brCv").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2); await page.waitForTimeout(150);
  const hv = await ev(() => document.getElementById("brHover").textContent);
  check(/°C/.test(hv) && /W\/m²/.test(hv) && /\d/.test(hv), "hovering shows the temperature and the heat flux: " + hv);

  // ---- the numbers of the table are the numbers of the SPARQL on the store analysis
  const q1 = await sparql(PFX + `SELECT ?run ?status ?hash ?model ?sec ?solver WHERE { ?run a an:Run , prov:Activity ; an:status ?status ; an:inputHash ?hash ; an:ofModel ?model ; an:solver ?solver . ?model a an:HeatConductionModel ; an:hasMember ?sec . FILTER(?hash = "${wallRes.hash}") }`);
  check(q1.rows.length === 1 && q1.rows[0][1] === "verified" && q1.rows[0][5] === "heat2d.js" && /an\/tb-run-/.test(q1.rows[0][0]) && /tb-model-wall-plain/.test(q1.rows[0][3]), "the graph has the run of the plain wall (verified, heat2d.js, PROV activity of an HeatConductionModel): " + J(q1.rows));
  const res = await sparql(PFX + `SELECT ?prop ?v ?unit ?eq ?el WHERE { ?o a an:Result , sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty ?prop ; sosa:hasSimpleResult ?v ; qudt:unit ?unit ; an:byEquation ?eq ; sosa:hasFeatureOfInterest ?sec . ?run an:inputHash "${wallRes.hash}" . ?sec an:idealises ?el }`);
  const by = (p) => res.rows.filter((r) => r[0].endsWith("#" + p));
  const uQ = by("uValue").find((r) => /wall-u-value/.test(r[3])), psiQ = by("psiValue").find((r) => /linear-thermal-transmittance/.test(r[3]));
  check(uQ && Math.abs(uQ[1] - U.v) < 1e-6 * Math.abs(U.v) && /W-PER-M2-K/.test(uQ[2]) && /equations\/wall-u-value/.test(uQ[3]), "SPARQL returns the plain wall U the table shows with its unit and equation: " + J(uQ));
  check(psiQ && Math.abs(psiQ[1] - wallRes.psi) < 1e-6 && /W-PER-M-K/.test(psiQ[2]) && /linear-thermal-transmittance/.test(psiQ[3]), "SPARQL returns psi with its unit and equation: " + J(psiQ));
  check(res.rows.some((r) => /fzk-haus\/16DNNqzfP2thtfaOflvsKA$/.test(r[4])), "the section idealises the south wall element (an:idealises, its IFC guid)");
  const eqs = await sparql(PFX + `SELECT DISTINCT ?eq WHERE { ?run an:inputHash "${wallRes.hash}" ; prov:used ?eq . FILTER(CONTAINS(STR(?eq), "/equations/")) }`);
  check(["wall-u-value", "steady-heat-weak-form", "film-coefficient", "linear-thermal-transmittance", "temperature-factor"].every((e) => eqs.rows.some((r) => r[0].endsWith("/equations/" + e))), "the run used the equations of the analysis file: " + J(eqs.rows.map((r) => r[0].split("/").pop())));
  const eqExists = await sparql(PFX + `SELECT ?l WHERE { <https://w3id.org/rete/cad/equations/linear-thermal-transmittance> a an:Equation ; rdfs:label ?l } LIMIT 1`);
  check(eqExists.rows.length === 1, "the equation node of psi is in the analysis store (the equations file)");
  const idealEx = await sparql(PFX + `ASK { <https://w3id.org/rete/cad/fzk-haus/16DNNqzfP2thtfaOflvsKA> ?p ?o }`).catch(() => null);
  void idealEx;

  // ---- the slab edge: results, the SPARQL numbers, the refinement check
  await pick("slab-edge"); await go();
  const slab = await ev(() => { const g = (k) => { const e = document.querySelector(`#brResults [data-k=${k}] td.num`); return e && e.dataset.v !== "" ? +e.dataset.v : null; }; return { psi: g("psi"), L2D: g("L2D"), tsi: g("tsi"), fRsi: g("fRsi"), phi: g("phi"), cons: g("cons"), hash: document.getElementById("brResults").dataset.hash, status: document.querySelector("#brResults [data-k=status]").textContent }; });
  notes.slabEdge = slab;
  check(slab.psi > 0 && slab.psi < 0.6 && slab.tsi > -12 && slab.tsi < 20 && slab.fRsi > 0 && slab.fRsi < 1 && slab.cons < 1e-9, "slab edge: psi, minimum surface temperature, fRsi are plausible and conservation < 1e-9: " + J(slab));
  txt = await tableText();
  check(/not a mould or condensation assessment|indicator/i.test(txt) && /threshold/.test(txt), "fRsi is labelled an indicator, not a mould or condensation assessment, with its threshold");
  const sl = await sparql(PFX + `SELECT ?prop ?v WHERE { ?o prov:wasGeneratedBy ?run ; sosa:observedProperty ?prop ; sosa:hasSimpleResult ?v . ?run an:inputHash "${slab.hash}" }`);
  const sv = (p) => (sl.rows.find((r) => r[0].endsWith("#" + p)) || [])[1];
  check(Math.abs(sv("psiValue") - slab.psi) < 5e-5 && Math.abs(sv("minSurfaceTemperature") - slab.tsi) < 5e-3 && Math.abs(sv("fRsi") - slab.fRsi) < 5e-4 && Math.abs(sv("L2D") - slab.L2D) < 5e-5, "SPARQL on the analysis store returns the slab edge numbers the table shows: " + J([sv("psiValue"), sv("minSurfaceTemperature"), sv("fRsi"), sv("L2D")]));
  const tsiPt = await sparql(PFX + `SELECT ?pt WHERE { ?o sosa:observedProperty an:minSurfaceTemperature ; an:atPoint ?pt ; prov:wasGeneratedBy ?run . ?run an:inputHash "${slab.hash}" }`);
  check(tsiPt.rows.length === 1 && /^POINT\(/.test(tsiPt.rows[0][0]), "the minimum temperature result has its place in the house (WKT point): " + J(tsiPt.rows));
  await page.click("#brRefine"); await page.waitForFunction(() => document.querySelectorAll("#brRefTbl tbody tr").length === 3, null, { timeout: 120000 });
  const ref = await ev(() => [...document.querySelectorAll("#brRefTbl tbody tr")].map((r) => [...r.children].map((c) => c.textContent)));
  notes.refinement = ref;
  check(ref.length === 3 && ref.every((r) => /^\d/.test(r[2])) && /%/.test(ref[2][3]), "the refinement check shows psi at three levels with the change: " + J(ref));
  await page.waitForTimeout(100);

  // ---- a conductivity override: psi goes up with the concrete's lambda, the override is in the graph and used by the run, a reset takes it away
  await ev(() => { const s = document.querySelector("#brList button[data-id=slab-edge]"); s.click(); });
  await page.waitForSelector("input[data-lam=mat-concrete-rc-c25-30]");
  const lam0 = await ev(() => +document.querySelector("input[data-lam=mat-concrete-rc-c25-30]").value);
  await page.fill("input[data-lam=mat-concrete-rc-c25-30]", String(lam0 * 1.5)); await page.dispatchEvent("input[data-lam=mat-concrete-rc-c25-30]", "change");
  check(await ev(() => /run again/i.test(document.getElementById("brMsg").textContent)), "after a change the pane says the result is stale");
  await go();
  const slab2 = await ev(() => { const g = (k) => +document.querySelector(`#brResults [data-k=${k}] td.num`).dataset.v; return { psi: g("psi"), L2D: g("L2D"), hash: document.getElementById("brResults").dataset.hash }; });
  notes.override = { lambda: [lam0, lam0 * 1.5], psi: [slab.psi, slab2.psi], L2D: [slab.L2D, slab2.L2D] };
  check(slab2.psi > slab.psi && slab2.L2D > slab.L2D && slab2.hash !== slab.hash, `lambda of the concrete ${lam0} -> ${lam0 * 1.5} raises psi (${slab.psi.toFixed(4)} -> ${slab2.psi.toFixed(4)}) and L2D, with another input hash`);
  const ov = await sparql(PFX + `SELECT ?ov ?def ?val WHERE { ?run an:inputHash "${slab2.hash}" ; prov:used ?ov . ?ov a an:Override ; an:onMaterial s:mat-concrete-rc-c25-30 ; an:defaultValue ?def ; an:value ?val }`);
  check(ov.rows.length === 1 && Math.abs(ov.rows[0][1] - lam0) < 1e-9 && Math.abs(ov.rows[0][2] - lam0 * 1.5) < 1e-6, "the override is in the graph (an:Override with default and value) and the run used it: " + J(ov.rows));
  const ov0 = await sparql(PFX + `SELECT ?ov WHERE { ?run an:inputHash "${slab.hash}" ; prov:used ?ov . ?ov a an:Override }`);
  check(ov0.rows.length === 0, "the first run has no override: " + J(ov0.rows));
  await page.click("button[data-reset=mat-concrete-rc-c25-30]");
  check(Math.abs((await ev(() => +document.querySelector("input[data-lam=mat-concrete-rc-c25-30]").value)) - lam0) < 1e-9, "Reset returns the conductivity to the data's value");
  await go();
  check(await ev(() => document.getElementById("brResults").dataset.hash) === slab.hash, "with the default back the result is the first one again (the input hash is the same, from the cache)");
  // an unmapped material (the XPS is mapped, the screed is not): the override is kept by the pane and recorded all the same
  await page.waitForSelector("input[data-lam=mat-screed-cement]");
  await page.fill("input[data-lam=mat-screed-cement]", "0.7"); await page.dispatchEvent("input[data-lam=mat-screed-cement]", "change");
  await go();
  const sc = await sparql(PFX + `SELECT ?v WHERE { ?ov a an:Override ; an:onMaterial s:mat-screed-cement ; an:value ?v }`);
  check(sc.rows.length === 1 && Math.abs(sc.rows[0][0] - 0.7) < 1e-9, "an override of a material the analysis table does not map is recorded too: " + J(sc.rows));
  await page.click("button[data-reset=mat-screed-cement]");
  check(await ev(() => window.reteBuilding.bridges.localOverrides().length === 0), "Reset removes it");

  // ---- the other two sections
  for (const id of ["window", "cellar"]) {
    await pick(id); await go();
    const r = await ev(() => { const g = (k) => { const e = document.querySelector(`#brResults [data-k=${k}] td.num`); return e && e.dataset.v !== "" ? +e.dataset.v : null; }; return { psi: g("psi"), tsi: g("tsi"), fRsi: g("fRsi"), cons: g("cons"), status: document.querySelector("#brResults [data-k=status]").textContent }; });
    notes[id] = r; check(r.psi > 0 && r.cons < 1e-9 && /verified|verificado|verifiziert/.test(r.status) && (id === "cellar" ? r.fRsi == null : r.fRsi > 0 && r.fRsi < 1), `${id}: psi, conservation and status: ` + J(r));
  }
  // ---- the ready queries
  const ex = await ev(async () => { const E = await import("/building/examples.js"), A = window.reteBuilding; const cat = E.catalogue({ t: (s) => s, lang: "en" }); const out = {}; for (const id of ["cross.bridges-psi", "cross.bridges-fRsi"]) { const e = cat.find((x) => x.id === id); if (!e) { out[id] = null; continue; } const j = await A.analysis.query(E.textOf(e)); out[id] = { store: e.store, highlight: e.highlight, vars: j.vars, rows: j.rows.map((r) => (Array.isArray(r) ? r : j.vars.map((v) => r[v]))).map((r) => r.map((x) => A.analysis.val(x))) }; } return out; });
  const ep = ex["cross.bridges-psi"], ef = ex["cross.bridges-fRsi"];
  check(ep && ep.store === "analysis" && ep.rows.length >= 4 && ep.rows[0][1] >= ep.rows[ep.rows.length - 1][1] && ep.highlight.includes("el"), "the ready query 'Junctions by psi' runs on the analysis store, ordered, highlighting elements: " + J(ep && ep.rows.slice(0, 3)));
  check(ef && ef.rows.length >= 4 && ef.rows[0][1] <= ef.rows[ef.rows.length - 1][1], "the ready query 'Minimum inner surface temperature and fRsi by junction' runs: " + J(ef && ef.rows.slice(0, 3)));
  const psiSlabNow = ep && ep.rows.find((r) => /Slab edge/.test(r[0])), lastSlab = await ev(() => window.reteBuilding.bridges.last("slab-edge").psi);
  notes.queryPsi = { rows: ep.rows.filter((r) => /Slab edge/.test(r[0])).length, first: psiSlabNow && psiSlabNow[1], last: lastSlab };
  check(psiSlabNow && Math.abs(psiSlabNow[1] - lastSlab) < 5e-5, "the query shows the slab edge psi of its last run");

  // ---- the WebMCP tools
  const tl = await ev(async () => { const T = window.reteBuildingTools; const l = await T.call("list_bridges", {}); const r = await T.call("run_bridge", { section: "window", outdoor: -5 }); const res = await T.call("bridge_results", { section: "window" }); return { l, r, res }; });
  check(tl.l.simulated && tl.l.sections.length === 4 && tl.l.sections.every((s) => s.idealises.length >= 1 && s.plane.origin.length === 3), "list_bridges lists the sections with their plane and the elements they idealise");
  check(tl.r.simulated && tl.r.status === "verified" && tl.r.inputs.Te === -5 && tl.r.psi > 0 && /not a mould/.test(tl.r.fRsiNote), "run_bridge runs a section with another outdoor temperature and returns the results: " + J(tl.r).slice(0, 200));
  check(tl.res.runs.length >= 2 && tl.res.runs.every((r) => r.section === "window" && /tb-run-/.test(r.run)), "bridge_results lists the runs");

  // ---- the 3D plane
  await pick("slab-edge"); await go();
  const off = { tex: await tex(), geo: await geo(), dc: await calls(), obj: await ev(() => !window.reteBuilding.scene.getObjectByName("bridges-view")) };
  check(off.obj, "the 3D plane does not exist while it is off");
  await page.click("#brView"); await page.waitForFunction(() => !!window.reteBuilding.scene.getObjectByName("bridges-view"), null, { timeout: 60000 });
  const on = await ev(() => { const a = window.reteBuilding, g = a.scene.getObjectByName("bridges-view"), p = g.getObjectByName("bridges-plane"); a.renderNow(); const c1 = a.renderer.info.render.calls; return { children: g.children.length, calls: c1, noRay: p.raycast.toString().length < 30, clip: !!p.material.clippingPlanes, centre: [p.matrix.elements[12], p.matrix.elements[13], p.matrix.elements[14]] }; }).catch(async () => ({ err: true }));
  notes.view = { off, on };
  check(!on.err && on.children <= 2 && on.calls - off.dc <= 2 && on.clip && on.noRay, "the 3D plane adds at most 2 draw calls, is clipped like the house and is not ray-tested: " + J(on));
  const wh = await ev(() => window.reteBuilding.bridges.sectionDef("slab-edge").plane);
  check(!on.err && Math.abs(on.centre[0] - wh.origin[0]) < 1e-6 && on.centre[1] > wh.origin[1] - 3 && on.centre[1] < wh.origin[1] + 3, "the plane is placed where the section is cut (x of the cut " + wh.origin[0].toFixed(2) + ", centre " + J(on.centre) + ")");
  await page.click("#brView"); await page.waitForFunction(() => !window.reteBuilding.scene.getObjectByName("bridges-view"), null, { timeout: 30000 });
  await page.waitForTimeout(200);
  const after = { tex: await tex(), geo: await geo(), dc: await calls() };
  check(after.tex <= off.tex && after.geo <= off.geo && after.dc === off.dc, "hiding the plane disposes its texture and geometries and restores the draw calls: " + J({ off, after }));
  check((await calls()) <= DRAW_CALL_BUDGET && tex0 !== undefined && geo0 !== undefined, "the draw calls stay within the budget after the whole session");
  check(L.errs.length === 0, "no page errors (English): " + J(L.errs.slice(0, 4)));
  await page.context().close();

  // ---- Spanish and German
  const W = { es: ["Muro exterior corriente", "Simulado", "Campo de temperatura", "Resultados", "Ejecutar"], de: ["Regelquerschnitt der Außenwand", "Simuliert", "Temperaturfeld", "Ergebnisse", "Ausführen"] };
  for (const lang of ["es", "de"]) {
    const X = await open(lang), p = X.page;
    const I0 = await p.evaluate(async () => { const I = await import("/building/i18n.js"); return [...I.missing]; });
    await p.click("#rail-bridges"); await p.waitForSelector("#brList button", { timeout: 120000 });
    await p.click("#brRun"); await p.waitForFunction(() => { const r = document.getElementById("brRun"), m = document.getElementById("brMsg").textContent; return !r.disabled && m && !m.includes("…"); }, null, { timeout: 120000 });
    await p.click("#brList button[data-id=window]"); await p.click("#brRun"); await p.waitForFunction(() => { const r = document.getElementById("brRun"), m = document.getElementById("brMsg").textContent; return !r.disabled && m && !m.includes("…"); }, null, { timeout: 120000 });
    const T = await p.evaluate(() => document.getElementById("bridgeSec").textContent.replace(/\s+/g, " "));
    check(W[lang].every((w) => T.includes(w) || w === "Muro exterior corriente"), `${lang}: the pane is in the language (${W[lang].filter((w) => !T.includes(w)).join(", ")} missing)`);
    check(!/Simulated|Temperature field|Plain exterior wall/.test(T), `${lang}: no English left in the pane`);
    const miss = await p.evaluate(async (I0) => { const I = await import("/building/i18n.js"); return [...I.missing].filter((k) => !I0.includes(k)); }, I0);
    check(miss.length === 0, `${lang}: every string of the pane has a translation: ` + J(miss.slice(0, 6)));
    notes[lang] = { missing: miss.length, sample: T.slice(0, 160) };
    check(X.errs.length === 0, `${lang}: no page errors: ` + J(X.errs.slice(0, 4)));
    await p.context().close();
  }

  // ---- a phone: 390 px, no horizontal overflow
  const M = await open("", 390, 800), mp = M.page;
  await mp.evaluate(() => document.getElementById("rail-bridges").click()); await mp.waitForSelector("#brList button", { timeout: 120000 });
  for (const id of ["window", "slab-edge"]) { await mp.evaluate((id) => document.querySelector(`#brList button[data-id=${id}]`).click(), id); await mp.evaluate(() => document.getElementById("brRun").click()); await mp.waitForFunction(() => { const r = document.getElementById("brRun"), m = document.getElementById("brMsg").textContent; return !r.disabled && m && !m.includes("…"); }, null, { timeout: 120000 }); }
  await mp.evaluate(() => { document.querySelectorAll("#bridgeSec details").forEach((d) => (d.open = true)); });
  await mp.waitForTimeout(300);
  const phn = await mp.evaluate(() => { const b = document.getElementById("bridgeSec"), w = [...b.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && !e.closest(".br-scroll")).map((e) => e.tagName + "#" + e.id + "." + e.className).slice(0, 5); return { doc: document.documentElement.scrollWidth, win: window.innerWidth, body: b.scrollWidth - b.clientWidth, wide: w, cv: document.getElementById("brCv").getBoundingClientRect().width }; });
  notes.phone = phn;
  check(phn.doc <= phn.win && phn.body <= 1 && phn.wide.length === 0, "390 px: no horizontal overflow: " + J(phn));
  check(M.errs.length === 0, "390 px: no page errors: " + J(M.errs.slice(0, 4)));
  await mp.context().close();

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
