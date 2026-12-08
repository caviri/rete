// The wind simulation of the FZK-Haus page (docs/building/wind*.js): SIMULATED, a coarse lattice Boltzmann large-eddy-style flow round the house (the solver itself is tested in node by
// check_building_wind_solver.mjs). Here, in the browser, at the lowest resolution: the layer is off by default (no wind module, no mesh, the default draw calls); the Wind pane runs the
// simulation from real input (the Run button) in a worker and shows progress, a legend with units, the pressure coefficient painted on the house, streamlines and tracers; the windward
// facade of the wind that blows has the highest Cp and is positive, the leeward one and the roof are negative; a second direction turns the pattern; the same inputs give the same
// numbers; a change of speed rescales the pressures by the speed squared without a new run; zero wind gives zero flow; the probe reads values; the page's graph (the analysis store) answers
// with the numbers the pane shows; the WebMCP tools agree; the air model is untouched unless asked; reduced motion stops the tracers; reset takes everything away and the draw calls are
// the default ones again; Spanish and German; a phone width; memory and step time are bounded; no page errors.
//   FZK_SYSTEMS_DIR=... FZK_LAND_DIR=... node check_building_wind.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const bail = (e) => { console.log(JSON.stringify({ verdict: "FAIL", notes, fails: [...fails, "exception: " + String((e && e.stack) || e).slice(0, 500)] }, null, 2)); process.exit(1); };
process.on("uncaughtException", bail); process.on("unhandledRejection", bail);
const browser = await launchBrowser({ args: FZK_ARGS });

async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1400, height: 860 }, locale: o.lang || "en", reducedMotion: o.reduced ? "reduce" : "no-preference", hasTouch: !!o.touch, isMobile: !!o.touch });
  const page = await ctx.newPage(), errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=${o.quality || "high"}${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-06-15", time: 12 }); });
  return { ctx, page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const calls = (ev) => ev(() => { const A = window.reteBuilding; A.renderNow(); return A.renderer.info.render.calls; });
const waitDone = (page, ms = 285000) => page.waitForFunction(() => ["done", "calm", "error", "unstable"].includes(window.reteBuilding.wind.state().status), null, { timeout: ms, polling: 1500 });
const facadeCp = () => { const R = window.reteBuilding.wind.results(); return R.facades.map((f) => ({ b: f.bearingDeg, cp: f.meanCp, pa: f.meanPressurePa, a: f.areaM2 })); };
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

const en = await openPage();
const { page, ev, errs } = en;

// ---------- off by default ----------
const q0 = await ev(() => window.reteBuilding.getQuality());
const base = await calls(ev);
const cam0 = await ev(() => { const A = window.reteBuilding; return { p: A.camera.position.toArray(), t: A.controls.target.toArray(), f: A.camera.fov }; });
const before = await ev(() => { const A = window.reteBuilding; return { hasWind: !!A.wind, node: !!A.scene.getObjectByName("wind-view"), tools: window.reteBuildingTools ? window.reteBuildingTools.list().map((t) => t.name) : [], railWind: !!document.querySelector('#rail [data-pane="wind"], #rail button[aria-label="Wind"], .rb[data-id="wind"]') }; });
check(!before.hasWind && !before.node, "off by default: no wind module and no wind mesh before the pane is opened");
for (const n of ["run_wind", "get_wind", "get_wind_cp", "get_wind_pressures", "probe_wind", "set_wind_view"]) check(before.tools.includes(n), "WebMCP tool " + n + " is registered at boot");
notes.defaultDrawCalls = base;
await ev(() => window.reteBuilding.shell.openSide("wind"));
await page.waitForSelector("#wnRun", { timeout: 30000 });
const afterOpen = await ev(() => { const A = window.reteBuilding; return { node: !!A.scene.getObjectByName("wind-view"), status: A.wind.state().status }; });
check(!afterOpen.node && afterOpen.status === "off", "opening the pane allocates nothing: no mesh, status off");
check((await calls(ev)) <= base, "opening the pane draws no more than the default (" + base + ")");
const heap0 = await ev(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));

// ---------- a run from the pane, following the weather ----------
const wx = await ev(() => window.reteBuilding.wind.conditions());
notes.weatherUsed = wx;
check(wx.source === "weather" && wx.follow, "the pane follows the weather by default: " + JSON.stringify(wx));
await page.selectOption("#wnRes", "low");
const t0 = Date.now();
await page.click("#wnRun");
await page.waitForFunction(() => /developing|preparing|averaging|finished/i.test(document.querySelector("#wnStatus").textContent), null, { timeout: 90000 });
await waitDone(page);
const runSecs = (Date.now() - t0) / 1000;
const A1 = await ev(() => { const w = window.reteBuilding.wind, s = w.state(); return { st: s.status, meta: s.meta, ms: s.progress.msPerStep, avg: s.progress.avgCount, steps: s.progress.steps, view: w.viewStats(), sum: w.summary() }; });
check(A1.st === "done", "the run finishes (" + A1.st + ")");
check(A1.meta && A1.meta.cells > 50000 && A1.meta.h === 0.8, "grid " + JSON.stringify(A1.meta && A1.meta.grid) + " of 0.8 m cells");
check(A1.avg > 100 && A1.sum.progress.averagingWindowSeconds > 0, "an averaging window of " + A1.avg + " steps (" + A1.sum.progress.averagingWindowSeconds + " s)");
check(A1.view.skin && A1.view.triangles > 5000 && A1.view.streamlines && A1.view.tracers > 0, "Cp painted on the house, streamlines and tracers are there: " + JSON.stringify(A1.view));
const legend = await ev(() => { const l = document.getElementById("windLegend"); return l && !l.hidden ? l.textContent : null; });
check(legend && /Cp/.test(legend) && /m\/s/.test(legend), "a legend with units is shown: " + legend);
const paneText = await ev(() => document.querySelector("#windSec").textContent);
check(/Facade facing/.test(paneText) && /Pa/.test(paneText) && /Windows, windward first/.test(paneText) && /Strongest wind/.test(paneText), "the pane lists facades, windows and the garden's strongest wind");
const callsOn = await calls(ev);
check(callsOn <= base + 9, `draw calls with the layer on: ${callsOn} (default ${base}, at most 9 more)`);
const heap1 = await ev(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
notes.low = { seconds: +runSecs.toFixed(1), msPerStep: A1.ms, cells: A1.meta.cells, workerMemoryMB: Math.round(A1.meta.memoryBytes / 1048576), heapGrowthMB: Math.round((heap1 - heap0) / 1048576), drawCallsOn: callsOn, surfacePieces: A1.meta.surfacePieces, voxel: A1.meta.voxel, units: { dt: A1.meta.units.dt, stepsPerT: A1.meta.stepsPerT } };
check(A1.ms > 0 && A1.ms < 150, "step time " + A1.ms + " ms at 0.8 m cells (limit 150)");
check(heap1 - heap0 < 700 * 1048576, "the page's heap grew by " + Math.round((heap1 - heap0) / 1048576) + " MB (limit 700)");
check(runSecs < 240, "the low resolution run took " + runSecs.toFixed(0) + " s (limit 240)");

// ---------- windward positive, leeward and roof negative, for the wind that blows ----------
const R1 = await ev(() => window.reteBuilding.wind.results());
const F1 = R1.facades, from1 = R1.run.fromDeg;
const windward = F1.reduce((a, b) => (angDiff(a.bearingDeg, from1) < angDiff(b.bearingDeg, from1) ? a : b)), leeward = F1.reduce((a, b) => (angDiff(a.bearingDeg, from1 + 180) < angDiff(b.bearingDeg, from1 + 180) ? a : b));
notes.facadesA = F1.map((f) => ({ bearing: f.bearingDeg, cp: f.meanCp, pa: f.meanPressurePa }));
check(windward.meanCp > 0.2, `the windward facade (${windward.bearingDeg} deg for wind from ${from1}) has positive mean Cp (${windward.meanCp})`);
check(leeward.meanCp < 0, `the leeward facade (${leeward.bearingDeg}) has negative mean Cp (${leeward.meanCp})`);
check(F1.every((f) => f.meanCp <= windward.meanCp), "no facade has a higher Cp than the windward one");
const roofCp = R1.roofPlanes.reduce((s, g) => s + g.meanCp * g.areaM2, 0) / R1.roofPlanes.reduce((s, g) => s + g.areaM2, 0);
check(roofCp < 0, "the roof has negative mean Cp (" + roofCp.toFixed(2) + ")");
check(R1.windows.length >= 8 && Math.max(...R1.windows.map((w) => w.meanCp)) > 0.3 && Math.min(...R1.windows.map((w) => w.meanCp)) < 0, "windows on both sides: " + R1.windows.length + " windows, Cp from " + Math.min(...R1.windows.map((w) => w.meanCp)) + " to " + Math.max(...R1.windows.map((w) => w.meanCp)));
check(R1.pedestrian && R1.pedestrian.maxSpeedMs > R1.pedestrian.undisturbedMs * 1.1, "the garden's strongest wind is above the undisturbed wind: " + JSON.stringify(R1.pedestrian));
const ref = R1.reference;
check(near(ref.dynamicPressurePa, 0.5 * 1.2 * ref.speedMs ** 2, 0.01), "reference dynamic pressure = 1/2 rho U^2 (" + ref.dynamicPressurePa + " Pa for " + ref.speedMs + " m/s)");
const pr = await ev(() => window.reteBuilding.wind.pressures());
check(pr.surfaces.length >= 10 && near(pr.surfaces.find((s) => s.kind === "facade").meanPa, pr.surfaces.find((s) => s.kind === "facade").meanCp * pr.referenceDynamicPressurePa, 0.01), "app.wind.pressures(): per-surface Pa with the reference dynamic pressure");

// ---------- a change of speed rescales, no new run ----------
const stepsBefore = await ev(() => window.reteBuilding.wind.state().progress.steps);
const p1 = await ev(() => window.reteBuilding.wind.pressures().surfaces.find((s) => s.kind === "facade").meanPa);
await ev(() => window.reteBuilding.wind.setConditions({ follow: false, speed: window.reteBuilding.wind.conditions().speed * 2, fromDeg: window.reteBuilding.wind.state().run.fromDeg }));
await page.waitForTimeout(700);
const st2 = await ev(() => { const w = window.reteBuilding.wind; return { st: w.state().status, steps: w.state().progress.steps, p: w.pressures().surfaces.find((s) => s.kind === "facade").meanPa, stale: w.state().stale }; });
check(st2.st === "done" && st2.steps === stepsBefore && !st2.stale, "doubling the speed does not start a new run");
check(near(st2.p / p1, 4, 0.01), "doubling the speed multiplies the pressure by 4 (" + (st2.p / p1).toFixed(3) + ")");

// ---------- the probe, with a real click ----------
await ev(() => window.reteBuilding.wind.setConditions({ follow: true }));
const camP0 = await ev(() => { const A = window.reteBuilding; return A.camera.position.toArray().concat(A.controls.target.toArray()); });
await page.click("#wnProbe");
const armed = await ev(() => window.reteBuilding.pickBlocked === true);
const box = await page.locator("#stage canvas").first().boundingBox();
await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
await page.waitForFunction(() => document.querySelector("#wnProbeOut [data-probe-speed]") || /inside a solid|outside/.test(document.querySelector("#wnProbeOut").textContent), null, { timeout: 15000 }).catch(() => {});
const pt = await ev(() => { const o = document.querySelector("#wnProbeOut"); return { speed: o.querySelector("[data-probe-speed]") && o.querySelector("[data-probe-speed]").textContent, p: o.querySelector("[data-probe-p]") && o.querySelector("[data-probe-p]").textContent, text: o.textContent.slice(0, 120) }; });
check(pt.speed && /m\/s/.test(pt.speed) && /Pa/.test(pt.p), "a click in probe mode reads speed and pressure: " + JSON.stringify(pt));
const pb = await ev(() => { const w = window.reteBuilding.wind; return { open: w.probe([-12, 5, 1.5]), win: w.probe([-30, 5, 1.5]), p: w.probe([6, 5, 1.5]) }; });
check(pb.open && pb.open.speedMs > 0 && Number.isFinite(pb.open.cp), "probe outside the house gives a speed and a Cp: " + JSON.stringify(pb.open));
check(pb.p && pb.p.solid, "probe inside the house says it is a solid");
const afterClick = await ev(() => { const A = window.reteBuilding; return { sel: A.selectedInfo ? A.selectedInfo() : null, cam: A.camera.position.toArray().concat(A.controls.target.toArray()) }; });
check(armed && !afterClick.sel && afterClick.cam.every((v, i) => near(v, camP0[i], 1e-6)), "an armed probe: the click selects nothing and the camera does not move (" + JSON.stringify({ armed, sel: !!afterClick.sel }) + ")");
await ev(() => window.reteBuilding.wind.ui.setProbing(false));
check(await ev(() => !window.reteBuilding.pickBlocked), "the page picks again when the probe is off");

// ---------- the colours on the house are the legend's: a pixel of the skin equals the palette at its Cp, in sun and in shade, at every quality ----------
const pixelOf = (kind, hour, quality) => page.evaluate(async ([kind, hour, quality]) => {
  const A = window.reteBuilding, w = A.wind, sf = w.surface(), E = w.evaluation(), C = await import("/building/wind-colors.js"), lg = w.legend();
  A.sun.set({ time: hour }); A.setQuality(quality); A.scenery.set({ animate: false });
  let best = null;
  for (let i = 0; i < sf.n; i++) {
    const g = E.groups[sf.grp[i]]; if (g.kind !== kind) continue;
    if (kind === "facade" && g.meanCp < Math.max(...E.groups.filter((x) => x.kind === "facade").map((x) => x.meanCp))) continue;
    const c = [(sf.pos[9 * i] + sf.pos[9 * i + 3] + sf.pos[9 * i + 6]) / 3, (sf.pos[9 * i + 1] + sf.pos[9 * i + 4] + sf.pos[9 * i + 7]) / 3, (sf.pos[9 * i + 2] + sf.pos[9 * i + 5] + sf.pos[9 * i + 8]) / 3];
    const v = [E.cpv[3 * i], E.cpv[3 * i + 1], E.cpv[3 * i + 2]], spread = Math.max(...v) - Math.min(...v);
    if (!(spread <= 0.03) || (kind === "facade" && (c[2] < 1.5 || c[2] > 4))) continue;
    if (!best || sf.area[i] > best.area) best = { i, c, n: [sf.nrm[3 * i], sf.nrm[3 * i + 1], sf.nrm[3 * i + 2]], area: sf.area[i], cp: (v[0] + v[1] + v[2]) / 3 };
  }
  if (!best) return { none: true };
  const d = kind === "roof" ? 9 : 7;
  A.camera.position.set(best.c[0] + best.n[0] * d, best.c[1] + best.n[1] * d, best.c[2] + best.n[2] * d); A.controls.target.set(...best.c); A.camera.updateProjectionMatrix(); A.controls.update();
  // the façade decoration (shutters, sills, bands) is not the skin: with the services data 2026-12-08 the second shutter stack of EG-Fenster-8 stands on the wall piece this probe picks (the largest
  // triangle of the windward facade), so the decoration is hidden for the one frame that is read and given back after it
  const decoVisible = A.facade ? A.facade.get().visible : null; if (A.facade && decoVisible) A.facade.set({ visible: false });
  A.renderNow();
  const gl = A.renderer.getContext(), W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, buf = new Uint8Array(4 * 9);
  gl.readPixels(Math.floor(W / 2) - 1, Math.floor(H / 2) - 1, 3, 3, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  const got = [0, 0, 0]; for (let k = 0; k < 9; k++) for (let q = 0; q < 3; q++) got[q] += buf[4 * k + q] / 9;
  if (A.facade && decoVisible) { A.facade.set({ visible: true }); A.renderNow(); }
  const want = C.lut("cp", (best.cp - lg.cp[0]) / (lg.cp[1] - lg.cp[0]));
  return { cp: best.cp, got: got.map(Math.round), want: want.map(Math.round), diff: Math.max(...got.map((x, q) => Math.abs(x - want[q]))) };
}, [kind, hour, quality]);
const pix = {};
for (const [kind, hour, quality] of [["facade", 12, "high"], ["roof", 12, "high"], ["facade", 2, "high"], ["roof", 2, "high"], ["facade", 12, "medium"], ["facade", 12, "low"], ["roof", 12, "low"]]) {
  const r = await pixelOf(kind, hour, quality); pix[`${kind} ${hour}h ${quality}`] = r;
  check(!r.none && r.diff <= 14, `the skin's pixel is the legend colour: ${kind} at ${hour} h, quality ${quality}: Cp ${r.cp && r.cp.toFixed(2)}, got ${JSON.stringify(r.got)}, the palette says ${JSON.stringify(r.want)}`);
}
notes.skinPixels = pix;
await ev((c) => { const A = window.reteBuilding; A.sun.set({ time: 12 }); A.setQuality(c.q); A.camera.position.fromArray(c.p); A.controls.target.fromArray(c.t); A.controls.update(); A.renderNow(); }, { q: q0, p: camP0.slice(0, 3), t: camP0.slice(3) });

// ---------- the graph: the analysis store answers with the numbers of the pane ----------
const ANS = await ev(() => window.reteBuilding.analysis.ANS);
const q = (body) => `${ANS}\nSELECT ${body.select} WHERE { ?run a an:WindRun ; prov:startedAtTime ?t . FILTER NOT EXISTS { ?o a an:WindRun ; prov:startedAtTime ?t2 . FILTER (?t2 > ?t) } ${body.where} } ${body.tail || ""}`;
const sq = async (s) => { const r = await ev((x) => window.reteBuilding.analysis.query(x), s); return r.rows || []; };
const rowsF = await sq(q({ select: "?label ?cp ?pa", where: `?obs a sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanPressureCoefficient ; sosa:hasFeatureOfInterest ?f ; sosa:hasSimpleResult ?cp . ?f a an:WindFacade ; rdfs:label ?label . FILTER(lang(?label)="en") OPTIONAL { ?po prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanWindPressure ; sosa:hasFeatureOfInterest ?f ; sosa:hasSimpleResult ?pa }`, tail: "ORDER BY DESC(?cp)" }));
const val = (t) => (t == null ? NaN : parseFloat(String(t).replace(/^"|"(\^\^.*)?$/g, "").replace(/"\^\^.*$/, "")));
const nowF = await ev(facadeCp);
check(rowsF.length === nowF.length, `SPARQL returns the ${nowF.length} facades (${rowsF.length})`);
if (rowsF.length === nowF.length) {
  const a = rowsF.map((r) => val(r.cp)).sort((x, y) => x - y), b = nowF.map((f) => f.cp).sort((x, y) => x - y);
  check(a.every((v, i) => near(v, b[i], 0.002)), "SPARQL facade Cp equal the pane's: " + JSON.stringify(a.map((v) => +v.toFixed(3))) + " against " + JSON.stringify(b.map((v) => +v.toFixed(3))));
}
const rowsW = await sq(q({ select: "?name ?cp", where: `?obs a sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMeanPressureCoefficient ; sosa:hasFeatureOfInterest ?w ; sosa:hasSimpleResult ?cp . ?w rdfs:label ?name ; a ?cls . FILTER (?cls IN (<https://w3id.org/rete/cad#IfcWindow>)) FILTER (?cp > 0) FILTER (lang(?name) = "en")`, tail: "ORDER BY DESC(?cp)" }));
const winNow = await ev(() => window.reteBuilding.wind.results().windows.filter((w) => w.meanCp > 0).length);
check(rowsW.length === winNow && rowsW.length > 0, `windows on the windward side by SPARQL: ${rowsW.length}, the pane: ${winNow} ${JSON.stringify(rowsW.slice(0, 4))}`);
const rowsP = await sq(q({ select: "?parameter ?value ?u", where: `?run ?p ?node . ?node qudt:numericValue ?value ; qudt:unit ?unit . FILTER (STRSTARTS(STR(?p), "https://w3id.org/rete/cad/analysis#wind")) BIND (STRAFTER(STR(?p), "#") AS ?parameter) BIND (STRAFTER(STR(?unit), "vocab/unit/") AS ?u)` }));
const par = Object.fromEntries(rowsP.map((r) => [String(r.parameter).replace(/"/g, ""), { v: val(r.value), u: String(r.u).replace(/"/g, "") }]));
check(par.windSpeedAt10m && near(par.windSpeedAt10m.v, wx.speed, 0.05) && par.windSpeedAt10m.u === "M-PER-SEC", "parameters of the last run in the graph with units: wind speed " + JSON.stringify(par.windSpeedAt10m) + " (weather " + wx.speed + ")");
check(par.windCellSize && near(par.windCellSize.v, 0.8, 1e-6) && par.windCellSize.u === "M" && par.windTimeStep && par.windTimeStep.u === "SEC" && par.windRoughnessLength && par.windEffectiveReynoldsNumber, "cell size, time step, roughness and Reynolds number are in the graph: " + JSON.stringify(Object.keys(par)));
const rowsE = await sq(q({ select: "?eq ?latex", where: `?run prov:used ?eq . ?eq a an:Equation ; an:latex ?latex .` }));
check(rowsE.length === 17, "the run links to the equations it used, with their LaTeX: " + rowsE.length);
const rowsM = await sq(q({ select: "?speed", where: `?obs a sosa:Observation ; prov:wasGeneratedBy ?run ; sosa:observedProperty an:WindMaximumPedestrianSpeed ; sosa:hasSimpleResult ?speed .` }));
const pedNow = await ev(() => window.reteBuilding.wind.results().pedestrian.maxSpeedMs);
check(rowsM.length === 1 && near(val(rowsM[0].speed), pedNow, 0.01), "the strongest wind at 1.5 m in the graph equals the pane's: " + (rowsM[0] && val(rowsM[0].speed)) + " against " + pedNow);
const rowsS = await sq(q({ select: "?x", where: `?run <http://www.w3.org/ns/prov#used> ?x . ?x a <https://w3id.org/rete/cad/analysis#Override>` }));
check(rowsS.length === 0, "following the weather writes no override");
const sim = await sq(q({ select: "?s", where: `?run <https://w3id.org/rete/cad/analysis#simulated> ?s .` }));
check(sim.length === 1 && /true/.test(String(sim[0].s)), "the run says it is simulated");

// ---------- the tools ----------
const tl = await ev(async () => {
  const T = window.reteBuildingTools, R = window.reteBuilding.wind.results(), w = R.windows[0], out = {};
  out.cp = await T.call("get_wind_cp", { id: w.id }); out.pr = await T.call("get_wind_pressures", {}); out.sum = await T.call("get_wind", {}); out.probe = await T.call("probe_wind", { x: -12, y: 5, z: 1.5 }); out.view = await T.call("set_wind_view", {}); out.w = w;
  return out;
});
check(tl.cp && near(tl.cp.meanCp, tl.w.meanCp, 0.001) && tl.cp.simulated, "get_wind_cp agrees with the pane: " + JSON.stringify(tl.cp));
check(tl.pr && tl.pr.referenceDynamicPressurePa > 0 && tl.pr.surfaces.length >= 10, "get_wind_pressures returns the surfaces and the reference dynamic pressure");
check(tl.sum && tl.sum.method && tl.sum.method.effectiveReynolds && tl.sum.results && tl.sum.results.facades.length === 4, "get_wind returns the method, the effective Reynolds number and the results");
check(tl.probe && tl.probe.speedMs > 0, "probe_wind reads the field");

// ---------- the air model is untouched unless asked ----------
const air0 = await ev(() => { const A = window.reteBuilding; return A.air ? { override: A.air.windOverride(), s: JSON.stringify(A.air.state().rooms).length } : null; });
if (air0) {
  check(!air0.override, "the air model keeps its own wind table by default");
  const f0 = await ev(() => JSON.stringify(window.reteBuilding.air.flows().filter((x) => x.kind === "opening").map((x) => [x.id, x.windPa])));
  await ev(() => window.reteBuilding.wind.useInAir(true));
  const f1 = await ev(() => ({ o: window.reteBuilding.air.windOverride(), f: JSON.stringify(window.reteBuilding.air.flows().filter((x) => x.kind === "opening").map((x) => [x.id, x.windPa])) }));
  check(f1.o, "useInAir(true) switches the air model to the simulated window pressures");
  await ev(() => window.reteBuilding.wind.useInAir(false));
  const f2 = await ev(() => ({ o: window.reteBuilding.air.windOverride(), f: JSON.stringify(window.reteBuilding.air.flows().filter((x) => x.kind === "opening").map((x) => [x.id, x.windPa])) }));
  check(!f2.o && f2.f === f0, "and back: the default air results are the same as before");
  void f1;
}

// ---------- a second direction turns the pattern; the same inputs repeat ----------
const dirB = (Math.round(from1) + 90) % 360;
await ev((d) => window.reteBuilding.wind.start({ fromDeg: d, speed: 5 }), dirB);
await waitDone(page);
const R2 = await ev(() => window.reteBuilding.wind.results());
const wB = R2.facades.reduce((a, b) => (R2.facades.indexOf(a) >= 0 && b.meanCp > a.meanCp ? b : a));
check(angDiff(wB.bearingDeg, dirB) <= 50 && wB.meanCp > 0.2, `wind from ${dirB}: the most pressed facade (${wB.bearingDeg}) faces it (Cp ${wB.meanCp})`);
check(angDiff(windward.bearingDeg, wB.bearingDeg) >= 60, "the windward facade changed when the wind turned (" + windward.bearingDeg + " then " + wB.bearingDeg + ")");
await ev((a) => window.reteBuilding.wind.start({ fromDeg: a.f, speed: 5 }), { f: Math.round(from1) });
await waitDone(page);
await ev((a) => window.reteBuilding.wind.start({ fromDeg: a.f, speed: 5 }), { f: Math.round(from1) });
const cpC = await (async () => { await waitDone(page); return ev(facadeCp); })();
await ev((a) => window.reteBuilding.wind.start({ fromDeg: a.f, speed: 5 }), { f: Math.round(from1) });
await waitDone(page);
const cpD = await ev(facadeCp);
check(JSON.stringify(cpC) === JSON.stringify(cpD), "the same inputs give the same numbers (two runs, wind " + Math.round(from1) + " degrees)");
const cpOrig = F1.map((f) => f.meanCp).sort((x, y) => x - y), cpNow = cpD.map((f) => f.cp).sort((x, y) => x - y);
check(cpOrig.every((v, i) => near(v, cpNow[i], 1e-3)), "the run with the weather's wind and the same wind set by hand agree");
notes.facadesRepeat = cpD;

// ---------- zero wind, a manual wind labelled as such in the graph ----------
await ev(() => window.reteBuilding.wind.start({ speed: 0, fromDeg: 270 }));
await waitDone(page, 20000);
const z = await ev(() => { const w = window.reteBuilding.wind; return { st: w.state().status, p: w.pressures(), v: w.viewStats(), msg: document.querySelector("#wnMsg").textContent }; });
check(z.st === "calm" && z.p.surfaces.length === 0 && z.p.referenceDynamicPressurePa === 0 && !z.v, "zero wind: calm, no flow, no pressure, no mesh (" + z.msg + ")");
await ev(() => window.reteBuilding.wind.start({ speed: 5, fromDeg: 250 }));
await waitDone(page);
const ov = await sq(`${ANS}\nSELECT ?v WHERE { ?run a an:WindRun ; prov:startedAtTime ?t ; prov:used ?o . ?o a an:Override ; an:value ?v . FILTER NOT EXISTS { ?r2 a an:WindRun ; prov:startedAtTime ?t2 . FILTER (?t2 > ?t) } }`);
check(ov.length === 2, "a wind set by hand is two overrides (speed, direction) that the run used: " + ov.length);

// ---------- reset takes everything away ----------
await page.click("#wnReset");
await ev(() => window.reteBuilding.clearSelection());   // the probe's click also selected what it hit (the outline costs two calls)
await page.waitForTimeout(500);
const rs = await ev(() => { const A = window.reteBuilding; return { node: !!A.scene.getObjectByName("wind-view"), st: A.wind.state().status, legend: document.getElementById("windLegend").hidden }; });
check(!rs.node && rs.st === "off" && rs.legend, "reset: no mesh, status off, legend hidden");
const camNow = await ev(() => { const A = window.reteBuilding; return { p: A.camera.position.toArray(), t: A.controls.target.toArray(), f: A.camera.fov }; });
notes.camera = { start: cam0, now: camNow };
await ev((c) => { const A = window.reteBuilding; A.camera.position.fromArray(c.p); A.controls.target.fromArray(c.t); A.camera.fov = c.f; A.camera.updateProjectionMatrix(); A.controls.update(); A.renderNow(); }, cam0);   // the probe's click selected something and the page may have moved the view
const qNow = await ev(() => window.reteBuilding.getQuality());
notes.qualityAfterRuns = { start: q0, now: qNow };
if (qNow !== q0) await ev((q) => window.reteBuilding.setQuality(q), q0);   // the page's own automatic downgrade can step in while a worker takes the cores
await ev(() => { window.reteBuilding.shell.closeSide(); window.reteBuilding.shell.closeInspector(); });   // the open panel narrows the view, which culls some objects: the default view has it closed
await page.waitForTimeout(900);
const callsReset = await calls(ev);
check(callsReset === base, "after reset the draw calls are the default ones again (" + callsReset + " against " + base + ")");

check(errs.length === 0, "no page errors in English: " + errs.slice(0, 3).join(" | "));
await en.ctx.close();

// ---------- reduced motion: the tracers stand still ----------
{
  const rm = await openPage({ reduced: true }); await rm.ev(() => window.reteBuilding.shell.openSide("wind")); await rm.page.waitForSelector("#wnRun");
  await rm.ev(() => window.reteBuilding.wind.start({ speed: 5, fromDeg: 250 })); await waitDone(rm.page);
  await rm.page.waitForTimeout(500);
  const f0 = await rm.ev(() => window.reteBuilding.frameCount); await rm.page.waitForTimeout(1500); const f1 = await rm.ev(() => window.reteBuilding.frameCount);
  const info = await rm.ev(() => ({ anim: window.reteBuilding.isAnimating(), v: window.reteBuilding.wind.viewStats(), note: !document.querySelector("#wnMotion").hidden }));
  check(f1 - f0 <= 2 && !info.anim && info.v.streamlines && info.v.tracers > 0 && info.note, `reduced motion: no frames drawn while it is done (${f1 - f0}), static streamlines, the note is shown`);
  check(rm.errs.length === 0, "no page errors with reduced motion: " + rm.errs.slice(0, 2).join(" | "));
  await rm.ctx.close();
}

// ---------- Spanish and German ----------
for (const lang of ["es", "de"]) {
  const L = await openPage({ lang }); await L.ev(() => window.reteBuilding.shell.openSide("wind")); await L.page.waitForSelector("#wnRun");
  const txt = await L.ev(() => document.querySelector("#windSec").textContent);
  const must = lang === "es" ? ["Simulado", "Ejecutar", "Seguir el tiempo", "Resolución", "Sonda"] : ["Simuliert", "Ausführen", "Dem Wetter folgen", "Auflösung", "Sonde"];
  check(must.every((w) => txt.includes(w)), `${lang}: the pane is translated (${must.filter((w) => !txt.includes(w)).join(", ")} missing)`);
  check(!/Simulated:|Follow the weather|Resolution|Probe a point/.test(txt), `${lang}: no English left in the pane`);
  await L.ev(() => window.reteBuilding.wind.start({ speed: 5, fromDeg: 250 })); await waitDone(L.page);
  const t2 = await L.ev(() => document.querySelector("#windSec").textContent + " " + document.getElementById("windLegend").textContent);
  check(!/Facade facing|Windows, windward|Strongest wind|Wind \(simulated\)|Reference dynamic pressure/.test(t2), `${lang}: the results are translated`);
  const miss = await L.ev(() => [...window.reteBuilding.i18n.missing].filter((k) => /wind|facade|roof|pressure|garden|probe/i.test(k)).slice(0, 5));
  check(miss.length === 0, `${lang}: no wind text without a translation: ${JSON.stringify(miss)}`);
  check(L.errs.length === 0, `no page errors in ${lang}: ` + L.errs.slice(0, 2).join(" | "));
  await L.ctx.close();
}

// ---------- a phone ----------
{
  const ph = await openPage({ viewport: { width: 390, height: 844 }, touch: true, quality: "low" });
  await ph.ev(() => window.reteBuilding.shell.openSide("wind")); await ph.page.waitForSelector("#wnRun");
  const w = await ph.ev(() => { const b = document.querySelector("#windSec"), s = document.querySelector("#side"); return { sw: b.scrollWidth, cw: b.clientWidth, side: s.getBoundingClientRect().width, vw: innerWidth }; });
  check(w.sw <= w.cw + 1 && w.side <= w.vw + 1, `phone: the Wind pane fits the width (${w.sw} in ${w.cw}, panel ${Math.round(w.side)} of ${w.vw})`);
  const btn = await ph.ev(() => { const r = document.querySelector("#wnRun").getBoundingClientRect(); return r.height; });
  check(btn >= 30, "phone: the Run button is tall enough to touch (" + btn + " px)");
  check(ph.errs.length === 0, "no page errors on a phone: " + ph.errs.slice(0, 2).join(" | "));
  await ph.ctx.close();
}

await browser.close();
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
process.exit(fails.length ? 1 : 0);
