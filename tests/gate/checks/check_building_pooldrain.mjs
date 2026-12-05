// Emptying the pool of the FZK-Haus through the designed plant in the cellar (docs/building/pool-drain.js, pool.js, pool-view.js, swim.js; data 2026-12-05 `poolDrain`).
// It is a procedure of several steps with several tools, done here with real input: the Pool section's pump control, the use key on the diverter and on the pump switch,
// the valve key (a hand tool, chosen with Tab and a digit) on the two shut-off valves, the water gauge on a pipe.
//   The plant is drawn and visible in the cellar. Wrong order is harmless and explained: the bare hand does not turn a key valve, the pump with both valves closed trips its
//   dry-run protection. Then the procedure: circulation pump off, the valve opened with the key, the pump on: the flow is the data's rule (pump curve against the pipe), the
//   water surface of the pool falls with the page clock, the tank fills, the float switch stops the pump at the tank's usable volume, the diverter to the sewer, the rest
//   leaves in the data's time, the empty pool has no water surface and the walker stands on its floor, the dry-run protection stops the pump. Refill: the tank's water goes
//   back, the volumes add up. The section shows the levels, the states and the next step; Spanish; the WebMCP tools do the same and refuse a key valve without the key.
// Needs FZK_SYSTEMS_DIR (and FZK_LAND_DIR) as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_pooldrain.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();
const J = (o) => JSON.stringify(o);
const near = (a, b, tol) => Math.abs(a - b) <= tol;

function helpers() {
  const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = (k, down = true) => window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { key: k, bubbles: true }));
  const W = () => a.walk.state;
  const aim = (x, y, z) => { const w = W(), ez = a.walk.info().z, dx = x - w.x, dy = y - w.y; a.walk.teleport(w.x, w.y, { yaw: Math.atan2(-dx, dy), pitch: Math.atan2(z - ez, Math.hypot(dx, dy)) }); };
  const node = (id) => a.systems.nodes.find((n) => n.id === id);
  // look at a thing (its point, or a point given) and say what the crosshair meets
  const look = async (id, p) => { const n = node(id); p = p || n.p; aim(p[0], p[1], p[2]); await sleep(150); const r = a.renderer.domElement.getBoundingClientRect(); const t = a.walk.target(r.left + r.width / 2, r.top + r.height / 2); return t ? t.id : null; };
  const useKey = async () => { key("e"); key("e", false); await sleep(250); };
  // the page clock moves on by `min` minutes, in steps of at most 20
  const adv = async (min) => { let m = min; while (m > 1e-6) { const d = Math.min(20, m), g = a.sun.get(); a.sun.set({ date: g.date, time: g.time + d / 60 }); m -= d; await sleep(30); } await sleep(120); return a.poolDrain.state(); };
  const centre = () => { const r = a.renderer.domElement.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  window.__d = { a, sleep, key, W, aim, node, look, useKey, adv, centre };
}

const main = async () => {
  const data = await readSystemsJson(), D = data.poolDrain;
  check(D && D.procedure.drain.length >= 7 && D.procedure.refill.length >= 6 && D.wrongOrder.length >= 5 && D.tool.id === "valve-key", "the data has the drain plant, its procedures and its tool");
  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    const page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|GPU stall|WebGL|swiftshader/i.test(m.text())) errs.push(m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.pool && window.reteBuilding.pool.view && window.reteBuilding.poolDrain && window.reteBuilding.basement, null, { timeout: 290000 });
    await page.evaluate(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 9 }); A.pool.set({ cover: "open" }); });
    await page.waitForFunction(() => window.reteBuilding.pool.state(), null, { timeout: 290000 });
    await page.evaluate(helpers);
    return { page, errs };
  };
  const { page, errs } = await open("");
  const ev = (f, arg) => page.evaluate(f, arg);
  const tap = async (k) => { await page.keyboard.press(k); await page.waitForTimeout(150); };

  // ---- at rest: the section, the first step
  const R0 = await ev(async () => {
    const { a, sleep } = window.__d; a.pool.openSection(); const sec = document.getElementById("poolSec"); if (sec) sec.open = true; await sleep(600);
    const el = document.getElementById("poolDrain"), s = a.poolDrain.state();
    return { s, html: el ? el.textContent.replace(/\s+/g, " ") : null, hint: (document.getElementById("poolDrainHint") || {}).textContent, level: a.pool.raw().level, wz: a.pool.view.waterZ(), vars: [a.statevars.getValue("drain-tank-level", "drain-tank"), a.statevars.getValue("drain-flow", "drain-pump")] };
  });
  notes.rest = { pool: R0.s.pool, tank: R0.s.tank, hint: R0.s.hint };
  check(R0.s.valve === "closed" && R0.s.tankValve === "closed" && R0.s.diverter === "tank" && R0.s.pump === "off" && R0.s.tank.litres === 0 && R0.s.flowM3h === 0 && R0.s.pool.volumeM3 > 44 && R0.s.simulated && R0.s.designed, "at rest: valves closed, diverter on tank, pump off, tank empty, the pool full: " + J(R0.s));
  check(R0.html && /Water in the pool/.test(R0.html) && /Buffer tank/.test(R0.html) && /Drain valve/.test(R0.html) && /Drain pump/.test(R0.html) && /Diverter/.test(R0.html) && /simulated/.test(R0.html), "the Pool section shows the pool, the tank, the valves and the pump: " + J(R0.html && R0.html.slice(0, 300)));
  check(R0.s.hint.step === 1 && R0.s.hint.thing === "pool-pump" && R0.hint && R0.hint.includes(D.procedure.drain[0].text.en.slice(0, 30)), "the next step is the data's first: the circulation pump: " + J([R0.s.hint, R0.hint]));
  check(J(R0.vars) === "[0,0]", "the state variables of the tank level and the flow read 0: " + J(R0.vars));
  const V0 = R0.s.pool.volumeM3;

  // ---- in the cellar: the plant is drawn and can be seen
  const SEE = await ev(async () => {
    const { a, sleep } = window.__d; await a.loadWalk(); a.walk.enter({ x: 9.65, y: 1.35, storey: -1, yaw: 0, lock: false }); await sleep(500);
    const vis = (o) => { for (let q = o; q; q = q.parent) if (!q.visible) return false; return true; };
    const ids = [...a.poolDrain.data.nodes, ...a.poolDrain.data.runs].filter((id) => { const n = a.systems.nodes.find((q) => q.id === id); const r = a.systems.runs.find((q) => q.id === id); return n ? n.storey === -1 : r && r.props && r.props.laying === "surface"; });
    const hidden = ids.filter((id) => { const t = a.svc.thingFor(id); return !t || !vis(t.obj) || !t.meshes.some((m) => vis(m)); });
    return { n: ids.length, hidden, cellar: a.basement.visible(), unknown: ids.filter((id) => a.svc.thingFor(id) && a.svc.thingFor(id).unknown), stubs: a.basement.objects["pipe-stubs"] ? a.basement.objects["pipe-stubs"].userData.count : 0, tool: a.tools.list().find((t) => t.id === "valve-key") || null, info: a.walk.info() };
  });
  notes.see = SEE;
  check(SEE.cellar && SEE.n >= 12 && SEE.hidden.length === 0 && SEE.unknown.length === 0, "below, every thing and pipe of the plant in the cellar is drawn and visible, none as the generic box: " + J(SEE));
  check(SEE.stubs >= 2, "the two buried pipes are drawn from the cellar wall to their fittings: " + SEE.stubs);
  check(SEE.tool && SEE.tool.slot <= 9 && /Valve key/.test(SEE.tool.name), "the valve key is a hand tool of the hotbar: " + J(SEE.tool));

  // ---- wrong order 1: the bare hand does not turn a key valve
  const W1 = await ev(async () => { const { a, look, useKey } = window.__d; const t = await look("drain-valve", [9.65, 0.76, -2.0]); await useKey(); return { t, state: a.getState("drain-valve"), msg: a.poolDrain.state().message }; });
  check(W1.t === "drain-valve" && W1.state === "closed" && W1.msg === D.wrongOrder.find((w) => w.id === "valve-by-hand").text.en, "the use key with the bare hand does not turn the drain valve, and says why: " + J(W1));
  // ---- wrong order 2: the pump with both valves closed: the dry-run protection trips, off resets it
  const W2 = await ev(async () => {
    const { a, look, useKey, adv } = window.__d, out = {}; out.t = await look("drain-pump", [10.14, 0.83, -2.6]); window.__d.key("e"); window.__d.key("e", false); out.on = a.getState("drain-pump");   // read at once: the running pump moves the clock on
    const s = await adv(2); out.after = s.pump; out.msg = s.message; out.flow = s.flowM3h; out.pool = s.pool.volumeM3;
    await look("drain-pump", [10.14, 0.83, -2.6]); await useKey(); out.reset = a.getState("drain-pump");
    return out;
  });
  check(W2.t === "drain-pump" && W2.on === "on" && W2.after === "tripped" && W2.flow === 0 && near(W2.pool, V0, 0.02) && W2.msg === D.wrongOrder.find((w) => w.id === "pump-on-valves-closed").text.en && W2.reset === "off", "the pump with both valves closed moves no water, trips its dry-run protection and is reset by switching it off: " + J(W2));

  // ---- the procedure. Step 1: the circulation pump off, in the Pool section
  await page.selectOption("#poolPump", "off"); await page.waitForTimeout(400);
  const P1 = await ev(() => { const { a } = window.__d; return { circ: a.getState("pool-pump"), hint: a.poolDrain.hint() }; });
  check(P1.circ === "off" && P1.hint.step >= 3, "step 1: the circulation pump is off, the hint moves on (the walker is in the cellar already): " + J(P1));
  // step 4: the valve key: Tab to its page, its digit, then the click (or the use key) on the valve
  const tool = SEE.tool;
  for (let i = 0; i < 4; i++) { const pg = await ev(() => +(document.querySelector(".tb-pn") || { textContent: "1" }).textContent.split("/")[0]); if (pg === tool.page) break; await tap("Tab"); }
  await tap(String(tool.slot));
  const sel = await ev(() => window.__d.a.tools.selected());
  check(sel === "valve-key", "Tab and the digit choose the valve key: " + sel);
  const tv = await ev(() => window.__d.look("drain-valve", [9.65, 0.76, -2.0]));
  const [cx, cy] = await ev(() => window.__d.centre());
  await page.mouse.click(cx, cy); await page.waitForTimeout(400);
  let how = "click", vst = await ev(() => window.__d.a.getState("drain-valve"));
  if (vst !== "open") { how = "use key"; await ev(() => window.__d.useKey()); vst = await ev(() => window.__d.a.getState("drain-valve")); }
  notes.valveKey = { how, aimed: tv };
  const P4 = await ev(() => { const { a } = window.__d, t = a.svc.thingFor("drain-valve"); return { hint: a.poolDrain.hint(), spindle: t.dyn.spindle.rotation.z, msg: a.poolDrain.state().message, lock: a.poolDrain.fillLock(), ms: a.tools.measurements().slice(-1)[0] || null }; });
  check(tv === "drain-valve" && vst === "open" && Math.abs(P4.spindle) > 1.5 && P4.lock === true, "step 4: the valve key opens the drain valve, its spindle turns a quarter, the auto-fill is locked out: " + J([tv, vst, how, P4]));
  check(P4.msg === D.wrongOrder.find((w) => w.id === "valve-open-pump-off").text.en && P4.hint.step === 5 && P4.hint.thing === "drain-pump", "the valve open with the pump off: nothing flows, and the section says the pump is next: " + J(P4));
  // step 5: the pump on, by hand
  await tap("1");
  const P5 = await ev(async () => {
    const { a, look, useKey, adv, sleep } = window.__d, out = {};
    out.tool = a.tools.selected(); out.t = await look("drain-pump", [10.14, 0.83, -2.6]); await useKey(); out.pump = a.getState("drain-pump");
    const z0 = a.pool.view.waterZ(), g0 = a.sun.get().time; await sleep(1500); out.clockMovedMin = (a.sun.get().time - g0) * 60; a.poolDrain.autoClock(false);   // the clock stood still: the running pump moves it on (switched off from here: the check moves the clock itself)
    const s = await adv(3); out.s = s; out.dz = a.pool.view.waterZ() - z0; out.level = a.pool.raw().level;
    out.vars = [a.statevars.getValue("drain-tank-level", "drain-tank"), a.statevars.getValue("drain-flow", "drain-pump")];
    out.bar = a.svc.thingFor("drain-tank").dyn.level.scale.z; out.circ = a.getState("pool-pump");
    out.html = (document.getElementById("poolDrain") || {}).textContent;
    return out;
  });
  notes.tank = { flow: P5.s.flowM3h, litres: P5.s.tank.litres, dz: +P5.dz.toFixed(4), clockMovedMin: +P5.clockMovedMin.toFixed(2) };
  check(P5.tool === "hand" && P5.t === "drain-pump" && P5.pump === "on" && P5.s.route === "tank", "step 5: the use key switches the drain pump on, the water goes to the tank: " + J([P5.tool, P5.t, P5.pump, P5.s.route]));
  check(near(P5.s.flowM3h, D.routes.tank.flowAtStartM3h, 0.5), `the flow is the data's rule for the tank route (${D.routes.tank.flowAtStartM3h} m3/h at the start): ${P5.s.flowM3h}`);
  check(P5.clockMovedMin > 1.5 && P5.clockMovedMin < 6, "with the clock stopped the running pump moves the page clock on: " + P5.clockMovedMin.toFixed(2) + " min in 1.5 s");
  check(P5.s.tank.litres > 700 && P5.s.tank.litres < 2000 && near(V0 - P5.s.pool.volumeM3, P5.s.tank.volumeM3, 0.03), "the tank fills with what leaves the pool: " + J([P5.s.tank, P5.s.pool, V0]));
  check(P5.dz < -0.02 && near(P5.dz, -(P5.s.tank.volumeM3 / D.pool.surfaceM2), 0.006), "the water surface of the pool falls by the volume over the surface: " + J([P5.dz, P5.s.tank.volumeM3 / D.pool.surfaceM2]));
  check(P5.vars[0] === P5.s.tank.litres && near(P5.vars[1], P5.s.flowM3h, 0.02) && P5.bar > 0.3, "the state variables and the tank's level bar follow: " + J([P5.vars, P5.bar]));
  check(/m³\/h/.test(P5.html || ""), "the section shows the flow: " + J((P5.html || "").slice(0, 200)));
  // the water gauge on the pipe behind the pump: the flow, simulated
  const wt = await ev(() => window.__d.a.tools.list().find((t) => t.id === "water"));
  for (let i = 0; i < 4; i++) { const pg = await ev(() => +(document.querySelector(".tb-pn") || { textContent: "1" }).textContent.split("/")[0]); if (pg === wt.page) break; await tap("Tab"); }
  await tap(String(wt.slot));
  const G = await ev(async () => { const { a, look } = window.__d, out = { sel: a.tools.selected() }; out.t = await look("drain-pump", [10.14, 0.83, -2.6]); out.r = a.tools.use(); out.flow = a.poolDrain.state().flowM3h; return out; });
  notes.gauge = G.r && { value: G.r.value, unit: G.r.unit, thing: G.r.thing, tag: G.r.tag };
  check(G.sel === "water" && G.r && G.r.thing === "drain-pump" && G.r.unit === "m³/h" && near(G.r.value, G.flow, 0.3) && G.r.tag === "simulated", "the water gauge on the pump reads the flow, marked simulated: " + J(G));
  await tap("1");
  // the tank full: the float switch stops the pump
  const F = await ev(async () => { const { a, adv } = window.__d; const s = await adv(8); return { s, pump: a.getState("drain-pump") }; });
  check(F.pump === "off" && F.s.tank.full && F.s.tank.litres === Math.round(D.tank.usableVolumeM3 * 1000) && near(V0 - F.s.pool.volumeM3, D.tank.usableVolumeM3, 0.03) && F.s.message === D.wrongOrder.find((w) => w.id === "tank-full").text.en, "the float switch stops the pump when the tank holds its usable volume, and the section says so: " + J(F));
  check(F.s.hint.thing === "drain-diverter", "the next step is the diverter to the sewer: " + J(F.s.hint));
  // step 6: the diverter to the sewer (the use key steps it on), the pump on, the rest leaves
  const SW = await ev(async () => {
    const { a, look, useKey, adv } = window.__d, out = {};
    out.t = await look("drain-diverter", [10.5, 0.76, -1.9]); await useKey(); out.div = a.getState("drain-diverter"); out.lever = a.svc.thingFor("drain-diverter").dyn.lever.rotation.x;
    await look("drain-pump", [10.14, 0.83, -2.6]); await useKey(); out.pump = a.getState("drain-pump");
    const s1 = await adv(60); out.s1 = s1; out.wz1 = a.pool.view.waterZ(); out.Tw1 = a.pool.raw().Tw; out.circ = a.getState("pool-pump"); out.fill1 = a.pool.raw().fillOn;
    let s = s1, min = 60; while (s.pump === "on" && min < 330) { s = await adv(15); min += 15; }
    out.s = s; out.minutes = min; out.raw = { level: a.pool.raw().level, Tw: a.pool.raw().Tw, fillOn: a.pool.raw().fillOn }; out.ps = a.pool.state();
    a.renderNow(); out.waterVisible = a.pool.view.waterMesh().visible;
    return out;
  });
  notes.sewer = { flowAfter1h: SW.s1.flowM3h, poolAfter1h: SW.s1.pool, minutes: SW.minutes, end: SW.s.pool, sewerM3: SW.s.toSewerM3, waterVisible: SW.waterVisible };
  check(SW.t === "drain-diverter" && SW.div === "sewer" && Math.abs(SW.lever) > 1.5 && SW.pump === "on" && SW.s1.route === "sewer", "step 6: the use key turns the diverter to the sewer, the pump runs again: " + J([SW.t, SW.div, SW.lever, SW.pump, SW.s1.route]));
  check(SW.s1.flowM3h > 9 && SW.s1.flowM3h < D.routes.sewer.flowAtStartM3h + 0.2 && SW.s1.pool.levelCm < -30 && SW.circ === "off" && SW.fill1 === false && Number.isFinite(SW.Tw1), "after an hour to the sewer the level is far below the skimmers, the flow is below the starting flow, the circulation pump stays off and the auto-fill stays shut: " + J([SW.s1.flowM3h, SW.s1.pool, SW.circ, SW.fill1, SW.Tw1]));
  check(SW.s.pool.empty && SW.s.pump === "tripped" && near(SW.minutes / 60, D.times.sewerHours, 0.6) && near(SW.s.toSewerM3, D.tank.restToSewerM3, 0.15), `the pool is empty after about the data's ${D.times.sewerHours} h, ${D.tank.restToSewerM3} m3 went to the sewer, the dry-run protection stopped the pump: ` + J([SW.minutes, SW.s.pool, SW.s.pump, SW.s.toSewerM3]));
  check(SW.ps.empty === true && SW.ps.volumeM3 <= 0.06 && SW.raw.fillOn === false, "the pool model has an empty pool and does not fill it: " + J([SW.ps.volumeM3, SW.ps.empty, SW.raw]));
  check(SW.waterVisible === false, "the empty pool has no water surface: " + SW.waterVisible);
  // steps 7 and 8: the pump off, the valve closed with the key
  const E1 = await ev(async () => { const { a, look, useKey } = window.__d; await look("drain-pump", [10.14, 0.83, -2.6]); await useKey(); return { pump: a.getState("drain-pump"), hint: a.poolDrain.hint() }; });
  check(E1.pump === "off" && E1.hint.thing === "drain-valve" && E1.hint.tool === "valve-key", "step 7: off resets the pump, the valve is next, with the key: " + J(E1));
  for (let i = 0; i < 4; i++) { const pg = await ev(() => +(document.querySelector(".tb-pn") || { textContent: "1" }).textContent.split("/")[0]); if (pg === tool.page) break; await tap("Tab"); }
  await tap(String(tool.slot));
  const E2 = await ev(async () => { const { a, look, useKey } = window.__d; const t = await look("drain-valve", [9.65, 0.76, -2.0]); await useKey(); return { t, sel: a.tools.selected(), valve: a.getState("drain-valve"), hint: a.poolDrain.hint(), lock: a.poolDrain.fillLock() }; });
  check(E2.sel === "valve-key" && E2.valve === "closed" && E2.hint.done === true, "step 8: with the valve key in the hand the use key closes the valve; the procedure is done: " + J(E2));

  // ---- the empty pool in first person: the walker stands on the basin floor
  const SWIM = await ev(async () => {
    const { a, sleep } = window.__d, B = a.pool.P.basin, r = B.innerRect, x = 9, k = (r[1][0] - x) / (r[1][0] - r[0][0]), fz = B.floorZShallow + (B.floorZDeep - B.floorZShallow) * k;
    a.walk.teleport(x, (r[0][1] + r[2][1]) / 2, { storey: 0 }); await sleep(3500);
    const i = a.walk.info(); a.walk.teleport(9.65, 1.35, { storey: -1 }); await sleep(300);
    return { z: i.z, fz, expected: fz + 1.65 };
  });
  notes.emptyPoolWalk = SWIM;
  check(near(SWIM.z, SWIM.expected, 0.06), "in the empty pool the walker stands on the basin floor: " + J(SWIM));

  // ---- refill from the tank: the reverse
  await page.selectOption("#poolDrainGoal", "refill"); await page.waitForTimeout(300);
  const RF = await ev(async () => {
    const { a, look, useKey, adv, key, sleep } = window.__d, out = {};
    out.goal = a.poolDrain.goal(); out.h0 = a.poolDrain.hint();
    out.t1 = await look("drain-tank-valve", [10.67, 0.76, -2.5]); await useKey(); out.tv = a.getState("drain-tank-valve");
    a.tools.select("hand");
    await look("drain-diverter", [10.5, 0.76, -1.9]); await useKey(); out.div = a.getState("drain-diverter");
    await look("drain-pump", [10.14, 0.83, -2.6]); await useKey(); out.pump = a.getState("drain-pump");
    const s1 = await adv(3); out.s1 = s1;
    const s2 = await adv(12); out.s2 = s2; out.wz = a.pool.view.waterZ(); out.level = a.pool.raw().level;
    a.renderNow(); out.waterVisible = a.pool.view.waterMesh().visible;
    await look("drain-pump", [10.14, 0.83, -2.6]); await useKey(); out.pumpOff = a.getState("drain-pump");
    a.tools.select("valve-key"); await look("drain-tank-valve", [10.67, 0.76, -2.5]); await useKey(); out.tvClosed = a.getState("drain-tank-valve"); a.tools.select("hand");
    out.h1 = a.poolDrain.hint(); out.lock = a.poolDrain.fillLock();
    const v0 = a.poolDrain.state().pool.volumeM3; await adv(60); out.fill = { before: v0, after: a.poolDrain.state().pool.volumeM3, fillOn: a.pool.raw().fillOn, autoFill: a.pool.settings().autoFill };
    void key; void sleep;
    return out;
  });
  notes.refill = { h0: RF.h0, route: RF.s1.route, flow: RF.s1.flowM3h, back: RF.s2.backToPoolM3, pool: RF.s2.pool, level: RF.level, fill: RF.fill };
  check(RF.goal === "refill" && RF.h0.thing === "drain-tank-valve" && RF.h0.tool === "valve-key", "refill: the section's procedure switch asks for the tank outlet valve, with the key: " + J(RF.h0));
  check(RF.t1 === "drain-tank-valve" && RF.tv === "open" && RF.div === "pool" && RF.pump === "on" && RF.s1.route === "refill" && RF.s1.flowM3h > 8, "refill: the valve key opens the tank outlet, the diverter goes to pool, the pump sends the tank's water back: " + J([RF.t1, RF.tv, RF.div, RF.pump, RF.s1.route, RF.s1.flowM3h]));
  check(RF.s2.tank.litres === 0 && near(RF.s2.backToPoolM3, D.tank.usableVolumeM3, 0.02) && near(RF.s2.pool.volumeM3, D.tank.usableVolumeM3, 0.08) && RF.s2.pump === "tripped" && RF.waterVisible === true, "refill: the 2 m3 of the tank are back in the pool, the water surface is there again, the dry-run protection stops the pump at the empty tank: " + J([RF.s2.tank, RF.s2.pool, RF.s2.pump, RF.s2.backToPoolM3, RF.waterVisible]));
  check(RF.pumpOff === "off" && RF.tvClosed === "closed" && RF.lock === false, "refill: the pump off and the outlet valve closed with the key; the auto-fill is free again: " + J([RF.pumpOff, RF.tvClosed, RF.lock, RF.h1]));
  check(RF.fill.after > RF.fill.before + 0.2, "with the plant closed the auto-fill tops the pool up from the mains on the page clock: " + J(RF.fill));
  check(errs.length === 0, "no page errors: " + J(errs.slice(0, 4)));

  // ---- Spanish, and the WebMCP tools
  const es = await open("es");
  const ES = await es.page.evaluate(async () => {
    const { a, sleep } = window.__d, T = window.reteBuildingTools, out = {}, run = async (n, x) => { try { return await T.call(n, x || {}); } catch (e) { return { error: String(e.message || e) }; } };
    a.pool.openSection(); const sec = document.getElementById("poolSec"); if (sec) sec.open = true; await sleep(600);
    out.html = (document.getElementById("poolDrain") || {}).textContent; out.hint = a.poolDrain.hint().text;
    await a.loadWalk(); out.tool = (a.tools.list().find((t) => t.id === "valve-key") || {}).name;
    out.g0 = await run("get_pool_drain");
    out.noKey = await run("pool_drain_step", { thing: "drain-valve", state: "open" });
    out.s1 = await run("pool_drain_step", { thing: "pool-pump", state: "off" });
    out.s2 = await run("pool_drain_step", { thing: "drain-diverter", state: "sewer" });
    out.s3 = await run("pool_drain_step", { thing: "drain-valve", state: "open", tool: "valve-key" });
    out.s4 = await run("pool_drain_step", { thing: "drain-pump", state: "on", minutes: 60 });
    out.msgEs = a.poolDrain.state().message;
    out.bas = await run("get_basement");
    a.walk.enter({ x: 9.65, y: 1.35, storey: -1, yaw: 0, lock: false }); await sleep(300); a.tools.select("hand"); a.toggleState("drain-tank-valve"); out.byHand = a.poolDrain.state().message;
    return out;
  });
  notes.es = { tool: ES.tool, hint: ES.hint, byHand: ES.byHand };
  check(/Vaciado de la piscina/.test(ES.html || "") && /Depósito de reserva/.test(ES.html || "") && /Siguiente paso/.test(ES.html || "") && ES.hint === D.procedure.drain[0].text.es && ES.tool === D.tool.labels.es, "Spanish: the section, the step of the data and the name of the tool: " + J([(ES.html || "").slice(0, 160), ES.hint, ES.tool]));
  check(ES.byHand === D.wrongOrder.find((w) => w.id === "valve-by-hand").text.es, "Spanish: the bare hand on a key valve: " + J(ES.byHand));
  check(ES.g0 && ES.g0.simulated === true && ES.g0.designed === true && Array.isArray(ES.g0.steps) && ES.g0.steps.length >= 6, "WebMCP get_pool_drain: the state and the steps: " + J(ES.g0 && (ES.g0.error || ES.g0.hint)));
  check(ES.noKey && /valve key/.test(ES.noKey.error || ""), "WebMCP pool_drain_step refuses a key valve without the valve key: " + J(ES.noKey));
  check(ES.s3 && ES.s3.valve === "open" && ES.s4 && ES.s4.pump === "on" && ES.s4.route === "sewer" && ES.s4.pool.volumeM3 < 35 && ES.s4.toSewerM3 > 9 && ES.s4.circulationPump === "off", "WebMCP pool_drain_step does the procedure and lets the clock run: " + J(ES.s4 && (ES.s4.error || [ES.s4.pump, ES.s4.route, ES.s4.pool, ES.s4.toSewerM3])));
  check(ES.bas && ES.bas.designed === true && ES.bas.rooms && ES.bas.rooms.length === 2, "WebMCP get_basement: " + J(ES.bas && (ES.bas.error || ES.bas.rooms)));
  check(es.errs.length === 0, "Spanish: no page errors: " + J(es.errs.slice(0, 4)));

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
