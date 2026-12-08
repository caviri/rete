// Emptying the pool of the FZK-Haus through the designed plant in the cellar (docs/building/pool-drain.js, pool.js, pool-view.js, swim.js; data 2026-12-07 `poolDrain`, version 2).
// There is NO tank and NO diverter: the drain pump sends the pool water to the sewer through the drain valve (drain-tee, drain-valve, drain-pump, drain-check, drain-sewer-tee,
// pool-gully). It is a procedure of several steps with several tools, done here with real input: the pool pump switched off (hand), the VALVE KEY (a hand tool, chosen with
// Tab and a digit) on the drain valve, the WATER GAUGE on the suction pipe, the pump switched on (hand). Wrong order is harmless and explained: the bare hand does not turn the key
// valve, the pump with the valve closed trips its dry-run protection after the data's 10 s, the valve open with the pump off moves nothing, the circulation pump still on is stopped.
// The flow is the data's rule (pump curve against the pipe), the level of the pool falls on the page clock, the time to empty equals the data's figure (`times.emptyHours`), the
// empty pool has no water surface and the walker stands on its floor, the dry-run protection stops the pump, off resets it, the valve is closed with the key. Refill is the
// reverse: valve closed (key), pump off, pool-fill-valve open (hand: closing it stops the make-up), the auto-fill tops the pool up from the mains at the pool model's rate with a gauge
// check on pool-autofill-valve, the circulation pump back on at the skimmers. The auto-fill is locked out while the drain valve is open or the pump runs. Spanish and German; the
// WebMCP tools do the same and refuse a key valve without the key. No tank anywhere in the page.
// The walker reaches the plant through app APIs here (teleport onto storey -1), on purpose: the way in (down the outside stair with W held, E on the door, in, across the room
// and back up) is walked once with real key presses in check_building_basement.mjs, and a second long walk here would only repeat it. The valves, the pump and the keys are used
// here as a person does (aim, real click or key).
// Step 3 (the water gauge on the suction side) reads the drain valve in practice: the buried pipe stubs are not pickable, so the crosshair cannot meet the pipe itself. The
// check tries the pipe first and then the valve and the pump, and says which one answered (notes.gauge0); the reading is the same flow on all of them.
// Needs FZK_SYSTEMS_DIR (and FZK_LAND_DIR) as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_pooldrain.mjs
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
  const run = (id) => a.systems.runs.find((r) => r.id === id);
  const centre = () => { const r = a.renderer.domElement.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const targetId = () => { const [cx, cy] = centre(); const t = a.walk.target(cx, cy); return t ? t.id : null; };
  // stand somewhere sensible near a thing (ring of positions around the point, the aisle side first) and look at it until the crosshair meets exactly it
  const reach = async (id, o = {}) => {
    const n = node(id), box = n && n.box ? [(n.box[0] + n.box[3]) / 2, (n.box[1] + n.box[4]) / 2, (n.box[2] + n.box[5]) / 2] : null, pts = o.pts || (box ? [n.p, box] : [n.p]), storey = o.storey != null ? o.storey : n.storey, tried = [];
    for (const p of pts) for (const r of (o.radii || [0.9, 1.3, 1.8, 0.6, 2.4])) for (const deg of [90, 60, 120, 30, 150, 0, 180, 270, 300, 240, 330, 210]) {
      const x = p[0] + r * Math.cos(deg * Math.PI / 180), y = p[1] + r * Math.sin(deg * Math.PI / 180);
      a.walk.teleport(x, y, { storey }); const w = W(), ez = a.walk.info().z; if (Math.hypot(w.x - x, w.y - y) > 0.3) continue;
      aim(p[0], p[1], p[2]); await sleep(90);
      const t = targetId(); tried.push(t); if (t === id) return { id: t, at: [+w.x.toFixed(2), +w.y.toFixed(2)], eye: +ez.toFixed(2) };
    }
    return { id: null, tried: [...new Set(tried)].slice(0, 8) };
  };
  const useKey = async () => { key("e"); key("e", false); await sleep(250); };
  // the page clock moves on by `min` minutes, in steps of at most 20
  const adv = async (min) => { let m = min; while (m > 1e-6) { const d = Math.min(20, m), g = a.sun.get(); a.sun.set({ date: g.date, time: g.time + d / 60 }); m -= d; await sleep(30); } await sleep(120); return a.poolDrain.state(); };
  const clockH = () => { const g = a.sun.get(); return g.time; };
  window.__d = { a, sleep, key, W, aim, node, run, reach, useKey, adv, centre, targetId, clockH };
}

// the sources of the page: no tank, no diverter anywhere
function pageSources() {
  const root = fileURLToPath(new URL("../../../docs/building/", import.meta.url)), out = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = d + f; if (statSync(p).isDirectory()) walk(p + "/"); else if (/\.js$/.test(f)) out.push([p.slice(root.length), readFileSync(p, "utf8")]); } };
  walk(root); return out;
}

const main = async () => {
  const data = await readSystemsJson(), D = data.poolDrain;
  const TXT = (list, id, l) => (list.find((x) => x.id === id).text)[l];
  check(D && D.version === 2 && D.procedure.drain.length === 6 && D.procedure.refill.length === 5 && D.wrongOrder.length === 4 && D.tool.id === "valve-key", "the data has the drain plant (version 2), its two procedures, 4 wrong-order cases and its tool");
  check(!D.tank && !D.routes.tank && !D.routes.refill && !D.valves.diverter && !D.valves.tankOutlet && D.tool.operates.length === 1 && D.tool.operates[0] === "drain-valve", "the data has no tank, no diverter and the valve key operates only the drain valve: " + J([Object.keys(D.routes), D.valves, D.tool.operates]));
  check(["drain-tank", "drain-tank-valve", "drain-diverter", "drain-refill-tee"].every((id) => !data.nodes.some((n) => n.id === id)) && D.nodes.join() === "drain-tee,drain-valve,drain-pump,drain-check,drain-sewer-tee", "the data's nodes of the plant: " + J(D.nodes));
  check(D.procedure.drain.map((s) => s.tool).join() === "hand,valve-key,water-gauge,hand,hand,valve-key" && D.procedure.refill.map((s) => s.tool).join() === "valve-key,hand,hand,water-gauge,hand", "the procedures use the three tools hand, valve-key and water-gauge: " + J([D.procedure.drain.map((s) => s.tool), D.procedure.refill.map((s) => s.tool)]));
  // the sources of the page
  const src = pageSources(), tankFiles = src.filter(([, s]) => /drain-tank|drain-diverter|drain-refill-tee|DIVERTER_ANGLE|state-drain-diverter/.test(s)).map(([f]) => f);
  check(tankFiles.length === 0, "no tank and no diverter of the pool drain anywhere in the page's sources: " + J(tankFiles));
  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    const page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|GPU stall|WebGL|swiftshader/i.test(m.text())) errs.push(m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.pool && window.reteBuilding.pool.view && window.reteBuilding.poolDrain, null, { timeout: 290000 });
    await page.evaluate(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 9 }); A.pool.set({ cover: "open" }); });
    await page.waitForFunction(() => window.reteBuilding.pool.state(), null, { timeout: 290000 });
    await page.evaluate(helpers);
    return { page, errs };
  };
  const { page, errs } = await open("");
  const ev = (f, arg) => page.evaluate(f, arg);
  const tap = async (k) => { await page.keyboard.press(k); await page.waitForTimeout(150); };
  const chooseTool = async (id) => {   // Tab to the page of the tool, then its digit: the real way
    const t = await ev((id) => window.__d.a.tools.list().find((x) => x.id === id) || null, id); if (!t) return null;
    for (let i = 0; i < 4; i++) { const pg = await ev(() => +(document.querySelector(".tb-pn") || { textContent: "1" }).textContent.split("/")[0]); if (pg === t.page) break; await tap("Tab"); }
    await tap(String(t.slot)); return ev(() => window.__d.a.tools.selected());
  };
  const clickCentre = async () => { const [cx, cy] = await ev(() => window.__d.centre()); await page.mouse.click(cx, cy); await page.waitForTimeout(400); };

  // ---- at rest: the section, the first step, the figures of the data
  const R0 = await ev(async () => {
    const { a, sleep } = window.__d; a.pool.openSection(); const sec = document.getElementById("poolSec"); if (sec) sec.open = true; await sleep(600);
    const el = document.getElementById("poolDrain"), s = a.poolDrain.state();
    let tankVar = "absent"; try { tankVar = a.statevars.getValue("drain-tank-level", "drain-pump"); } catch { /* absent: as it must be */ }
    return { s, html: el ? el.textContent.replace(/\s+/g, " ") : null, hint: (document.getElementById("poolDrainHint") || {}).textContent, steps: [...document.querySelectorAll("#poolDrainSteps li")].map((li) => li.dataset.step + ":" + li.dataset.done),
      level: a.pool.raw().level, vars: [a.statevars.getValue("drain-flow", "drain-pump")], tankVar, keys: Object.keys(a.poolDrain.state()), eta: a.poolDrain.etaEmptyH(0), params: a.poolDrain.params(), things: ["drain-tank", "drain-tank-valve", "drain-diverter"].map((id) => !!a.svc.thingFor(id)), nodes: a.systems.nodes.filter((n) => n.system === "pool-drain").map((n) => n.id) };
  });
  notes.rest = { pool: R0.s.pool, hint: R0.s.hint, etaFull: R0.eta, steps: R0.steps };
  check(R0.s.valve === "closed" && R0.s.pump === "off" && R0.s.flowM3h === 0 && R0.s.pool.volumeM3 > 44 && R0.s.simulated && R0.s.designed && R0.s.autoFillLocked === false && R0.s.toSewerM3 === 0, "at rest: valve closed, pump off, no flow, the pool full, simulated and designed, the auto-fill free: " + J(R0.s));
  check(!R0.keys.some((k) => /tank|diverter/i.test(k)) && R0.tankVar === "absent" && R0.things.every((x) => !x) && R0.nodes.sort().join() === "drain-check,drain-pump,drain-sewer-tee,drain-tee,drain-valve", "the page has no tank, no diverter, no tank level variable: " + J([R0.keys, R0.tankVar, R0.things, R0.nodes]));
  check(R0.html && /Water in the pool/.test(R0.html) && /Drain valve/.test(R0.html) && /Drain pump/.test(R0.html) && /Auto-fill/.test(R0.html) && /Time to empty/.test(R0.html) && /simulated/.test(R0.html) && /What goes wrong/.test(R0.html) && !/Buffer tank|Tank outlet|Diverter/.test(R0.html), "the Pool section shows the pool, the valve, the pump, the auto-fill, the time to empty and what goes wrong, and no tank: " + J(R0.html && R0.html.slice(0, 400)));
  check(D.wrongOrder.every((w) => R0.html.includes(w.text.en.slice(0, 40))), "the section lists all the wrong-order cases of the data with their consequence");
  check(R0.s.hint.step === 1 && R0.s.hint.thing === "pool-pump" && R0.s.hint.tool === "hand" && R0.hint && R0.hint.includes(D.procedure.drain[0].text.en.slice(0, 30)) && R0.steps.join() === "1:0,2:0,3:0,4:0,5:0,6:0", "the next step is the data's first: the circulation pump, by hand: " + J([R0.s.hint, R0.hint, R0.steps]));
  check(J(R0.vars) === "[0]", "the state variable of the flow reads 0: " + J(R0.vars));
  check(near(R0.eta, D.times.emptyHours, 0.05) && near(R0.s.emptyFromFullH, D.times.emptyHours, 1e-9) && near(R0.params.route.flowAtStartM3h, 13.74, 0.01), `the page's own integral of the data's rule from a full pool is the data's ${D.times.emptyHours} h: ${R0.eta.toFixed(3)} h`);
  const V0 = R0.s.pool.volumeM3, lvl0 = R0.level;

  // ---- in the cellar: the plant is drawn and can be seen
  const SEE = await ev(async () => {
    const { a, sleep } = window.__d; await a.loadWalk(); a.walk.enter({ x: 8.0, y: 2.1, storey: -1, yaw: 0, lock: false }); await sleep(600);
    const vis = (o) => { for (let q = o; q; q = q.parent) if (!q.visible) return false; return true; };
    const ids = [...a.poolDrain.data.nodes, ...a.poolDrain.data.runs].filter((id) => { const n = a.systems.nodes.find((q) => q.id === id); const r = a.systems.runs.find((q) => q.id === id); return n ? n.storey === -1 : r && r.props && r.props.laying === "surface"; });
    const hidden = ids.filter((id) => { const t = a.svc.thingFor(id); return !t || !vis(t.obj) || !t.meshes.some((m) => vis(m)); });
    const B = a.basement;
    return { n: ids.length, ids, hidden, cellar: B && B.visible ? B.visible() : null, unknown: ids.filter((id) => a.svc.thingFor(id) && a.svc.thingFor(id).unknown), stubs: B && B.objects && B.objects["pipe-stubs"] ? B.objects["pipe-stubs"].userData.count : null, tool: a.tools.list().find((t) => t.id === "valve-key") || null, gauge: a.tools.list().find((t) => t.id === "water") || null, info: a.walk.info() };
  });
  notes.see = { n: SEE.n, hidden: SEE.hidden, stubs: SEE.stubs, cellar: SEE.cellar, storey: SEE.info.storey };
  check(SEE.cellar !== false && SEE.n >= 5 && SEE.hidden.length === 0 && SEE.unknown.length === 0, "below, every thing and pipe of the plant in the cellar is drawn and visible, none as the generic box: " + J(SEE));
  check(SEE.stubs == null || SEE.stubs >= 2, "the buried pipes are drawn from the cellar wall to their fittings: " + SEE.stubs);
  check(SEE.tool && SEE.tool.slot <= 9 && /Valve key/.test(SEE.tool.name) && SEE.gauge && SEE.gauge.slot <= 9, "the valve key and the water gauge are hand tools of the hotbar: " + J([SEE.tool, SEE.gauge]));
  await page.evaluate(() => window.__d.a.poolDrain.autoClock(false));   // the check moves the clock itself (autoClock is tested once, below)

  // ---- wrong order 1: the bare hand does not turn a key valve
  const W1 = await ev(async () => { const { a, reach, useKey } = window.__d; const r = await reach("drain-valve"); await useKey(); return { r, tool: a.tools.selected(), state: a.getState("drain-valve"), msg: a.poolDrain.state().message }; });
  check(W1.r.id === "drain-valve" && W1.tool === "hand" && W1.state === "closed" && W1.msg === TXT(D.wrongOrder, "valve-by-hand", "en"), "wrong order: the use key with the bare hand does not turn the drain valve, and says why: " + J(W1));
  // ---- wrong order 2: the pump with the valve closed: the dry-run protection trips after the data's 10 s, off resets it
  const W2 = await ev(async () => {
    const { a, reach, useKey, adv, key } = window.__d, out = {}; out.r = await reach("drain-pump"); key("e"); key("e", false); out.on = a.getState("drain-pump");
    const s1 = await adv(0.1); out.at6s = s1.pump;   // 6 seconds of the page clock: still on (the data: 10 s)
    const s = await adv(0.2); out.after = s.pump; out.msg = s.message; out.flow = s.flowM3h; out.pool = s.pool.volumeM3; out.lock = s.autoFillLocked;
    await reach("drain-pump"); await useKey(); out.reset = a.getState("drain-pump"); out.msg2 = a.poolDrain.state().message;
    return out;
  });
  check(W2.r.id === "drain-pump" && W2.on === "on" && W2.at6s === "on" && W2.after === "tripped" && W2.flow === 0 && near(W2.pool, V0, 0.02) && W2.msg === TXT(D.wrongOrder, "pump-on-valve-closed", "en") && W2.reset === "off", "wrong order: the pump with the valve closed moves no water, trips its dry-run protection after 10 s (not at 6 s) and is reset by switching it off: " + J(W2));
  // ---- wrong order 3: the valve open with the pump off: nothing flows. The valve key: Tab, digit, click
  const sel = await chooseTool("valve-key");
  check(sel === "valve-key", "Tab and the digit choose the valve key: " + sel);
  const W3 = await ev(async () => { const { a, reach } = window.__d; const r = await reach("drain-valve"); return { r }; });
  await clickCentre();
  let how = "click", vst = await ev(() => window.__d.a.getState("drain-valve"));
  if (vst !== "open") { how = "use key"; await ev(() => window.__d.useKey()); vst = await ev(() => window.__d.a.getState("drain-valve")); }
  notes.valveKey = { how, aimed: W3.r };
  const W3b = await ev(async () => { const { a, adv } = window.__d, t = a.svc.thingFor("drain-valve"), out = { spindle: t.dyn.spindle.rotation.z, msg: a.poolDrain.state().message, lock: a.poolDrain.fillLock(), hint: a.poolDrain.hint(), meas: a.tools.measurements().length }; const s = await adv(10); out.after = { flow: s.flowM3h, vol: s.pool.volumeM3, fill: s.autoFill }; return out; });
  check(W3.r.id === "drain-valve" && vst === "open" && Math.abs(W3b.spindle) > 1.5 && W3b.lock === true, "the valve key opens the drain valve, its spindle turns a quarter, the auto-fill is locked out: " + J([W3.r, vst, how, W3b.spindle, W3b.lock]));
  check(W3b.msg === TXT(D.wrongOrder, "valve-open-pump-off", "en") && W3b.after.flow === 0 && near(W3b.after.vol, V0, 0.02) && W3b.after.fill.locked === true && W3b.after.fill.filling === false && W3b.hint.step === 1, "wrong order: the valve open with the pump off moves nothing in 10 minutes, the auto-fill stays locked, and the section says so: " + J(W3b));
  // ---- wrong order 4 and the skimmer rule: the circulation pump still on while the pool is drained below the skimmers
  const W4 = await ev(async () => {
    const { a, reach, useKey, adv } = window.__d, out = {};
    a.pool.set({ pump: "on" }); await new Promise((r) => setTimeout(r, 200)); out.circ0 = a.getState("pool-pump");
    await reach("drain-pump"); await useKey(); out.pump = a.getState("drain-pump");
    let s = await adv(5); out.s5 = { flow: s.flowM3h, level: s.pool.levelCm, circ: s.circulationPump };
    s = await adv(20); out.s = { level: s.pool.levelCm, circ: s.circulationPump, msg: s.message, flow: s.flowM3h }; out.circ = a.getState("pool-pump");
    a.setState("pool-pump", "on"); await new Promise((r) => setTimeout(r, 200)); out.again = { circ: a.getState("pool-pump"), msg: a.poolDrain.state().message };   // switched on below the skimmers: stays off
    await reach("drain-pump"); await useKey(); out.pumpOff = a.getState("drain-pump");
    return out;
  });
  check(W4.circ0 === "on" && W4.pump === "on" && W4.s5.circ === "on" && W4.s5.flow > 12 && W4.s.level < -12 && W4.circ === "off" && W4.s.circ === "off" && W4.s.msg === TXT(D.wrongOrder, "circulation-pump-on", "en"), "wrong order: the circulation pump still on is stopped when the water goes below the skimmers (-12 cm), and the section says why: " + J(W4));
  check(W4.again.circ === "off" && /below the skimmers/.test(W4.again.msg || "") && W4.pumpOff === "off", "below the skimmers the circulation pump cannot be switched on: " + J(W4.again));
  // close the valve with the key and restore the water: the real procedure starts from a full pool
  await chooseTool("valve-key");
  const RS = await ev(async () => {
    const { a, reach, useKey, adv } = window.__d, out = {}; await reach("drain-valve"); await useKey(); out.valve = a.getState("drain-valve"); a.tools.select("hand");
    const v = a.pool.volume(); a.pool.shiftVolume(a.poolDrain.data.pool.volumeM3 - v); a.pool.set({ pump: "auto" }); a.poolDrain.reset(); const s = await adv(2); out.s = s; out.lock = a.poolDrain.fillLock(); out.level = a.pool.raw().level; return out;
  });
  check(RS.valve === "closed" && RS.s.pool.volumeM3 > V0 - 0.3 && RS.lock === false, "after the wrong orders the valve is closed with the key and the water is back: " + J([RS.valve, RS.s.pool, RS.lock, RS.level]));
  const V1 = RS.s.pool.volumeM3, clock1 = await ev(() => window.__d.clockH());

  // ---- the procedure. Step 1: the circulation pump off, by hand (the pool pump's switch, E) or, if it cannot be reached, the Pool section
  const S1 = await ev(async () => {
    const { a, reach, useKey } = window.__d, out = {}; a.pool.set({ pump: "on" }); await new Promise((r) => setTimeout(r, 200)); out.before = a.getState("pool-pump");
    out.r = await reach("pool-pump", { storey: 0 }); if (out.r.id) { a.tools.select("hand"); await useKey(); } out.after = a.getState("pool-pump");
    a.walk.teleport(8.0, 2.1, { storey: -1 }); await new Promise((r) => setTimeout(r, 400)); return out;
  });
  let how1 = "E on the pool pump";
  if (S1.after !== "off") { how1 = "the Pool section"; await page.selectOption("#poolPump", "off"); await page.waitForTimeout(400); }
  const P1 = await ev(() => { const { a } = window.__d; return { circ: a.getState("pool-pump"), hint: a.poolDrain.hint(), steps: a.poolDrain.steps().map((s) => s.done) }; });
  notes.step1 = { how: how1, reached: S1.r };
  check(P1.circ === "off" && P1.hint.step === 2 && P1.hint.thing === "drain-valve" && P1.hint.tool === "valve-key" && P1.steps.join() === "true,false,false,false,false,false", "step 1: the circulation pump is off (" + how1 + "), the next step is the drain valve with the valve key: " + J([S1, P1]));
  // step 2: the valve key opens the valve
  await chooseTool("valve-key");
  const P2 = await ev(async () => { const { a, reach } = window.__d; const r = await reach("drain-valve"); return { r, tool: a.tools.selected() }; });
  await clickCentre();
  let vst2 = await ev(() => window.__d.a.getState("drain-valve")); if (vst2 !== "open") { await ev(() => window.__d.useKey()); vst2 = await ev(() => window.__d.a.getState("drain-valve")); }
  const P2b = await ev(() => { const { a } = window.__d; return { hint: a.poolDrain.hint(), lock: a.poolDrain.fillLock(), gauged: a.poolDrain.state().gauged }; });
  check(P2.r.id === "drain-valve" && P2.tool === "valve-key" && vst2 === "open" && P2b.lock === true, "step 2: the valve key opens the drain valve and the auto-fill is locked out: " + J([P2, vst2, P2b.lock]));
  check(P2b.hint.step === 3 && P2b.hint.tool === "water-gauge" && P2b.hint.check === true && P2b.hint.onRun === "pipe-drain-suction" && P2b.gauged.drain === false, "the next step is the gauge check on the suction pipe, not done yet: " + J(P2b));
  // step 3: the water gauge on the suction side, with the valve open and the pump off (flooded suction: water stands at the pump, nothing flows)
  await chooseTool("water");
  const G0 = await ev(async () => {
    const { a, reach } = window.__d, out = { tries: [] };
    const pts = (a.systems.runs.find((r) => r.id === "pipe-drain-suction").path || []).slice(-2); const mid = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2, (pts[0][2] + pts[1][2]) / 2];
    for (const [id, o] of [["pipe-drain-suction", { pts: [mid, [7.5, 0.45, -2.1], [7.5, 0.35, -2.1]] }], ["drain-valve", {}], ["pipe-drain-valve-pump", { pts: [[7.75, 0.62, -2.86]] }], ["drain-pump", {}]]) {
      const r = await reach(id, { ...o, storey: -1 }).catch(() => ({ id: null })); out.tries.push([id, r.id]); if (r.id) { out.on = id; break; }
    }
    return out;
  });
  const n0 = await ev(() => window.__d.a.tools.measurements().length);
  await clickCentre();
  const G1 = await ev(() => { const { a } = window.__d, m = a.tools.measurements(), last = m[m.length - 1] || null; return { n: m.length, last: last && { thing: last.thing, value: last.value, unit: last.unit, tag: last.tag, tool: last.tool, text: last.text }, hint: a.poolDrain.hint(), gauged: a.poolDrain.state().gauged }; });
  notes.gauge0 = { on: G0.on, tries: G0.tries, last: G1.last };
  check(G0.on && G1.n === n0 + 1 && G1.last.tool === "water" && G1.last.unit === "m³/h" && G1.last.value === 0 && G1.last.tag === "simulated" && G1.gauged.drain === true, "step 3: the water gauge on the suction side of the plant reads the flow (0: the valve is open and the pump is off), marked simulated, and counts as the check: " + J([G0, G1]));
  check(G1.hint.step === 4 && G1.hint.thing === "drain-pump" && G1.hint.tool === "hand", "the next step is the pump, by hand: " + J(G1.hint));

  // ---- step 4: the pump on, by hand. With the clock stopped the running pump moves it on
  const clockBefore = await ev(() => window.__d.clockH());
  await chooseTool("hand").catch(() => null); await ev(() => window.__d.a.tools.select("hand"));
  const P4 = await ev(async () => {
    const { a, reach, useKey, adv, sleep } = window.__d, out = {}, D_ = a.poolDrain.data;
    a.poolDrain.autoClock(true); out.r = await reach("drain-pump"); window.__d.cOn = a.sun.get().time; await useKey(); out.pump = a.getState("drain-pump");
    const z0 = a.pool.view.waterZ(), v0 = a.poolDrain.state().pool.volumeM3, g0 = a.sun.get().time; await sleep(1500); out.clockMovedMin = (a.sun.get().time - g0) * 60; a.poolDrain.autoClock(false);   // the clock stood still: the running pump moves it on
    const s = await adv(3); out.s = s; out.dz = a.pool.view.waterZ() - z0; out.dV = v0 - s.pool.volumeM3; out.level = a.pool.raw().level;
    out.vars = a.statevars.getValue("drain-flow", "drain-pump"); out.html = (document.getElementById("poolDrain") || {}).textContent; out.fillOn = a.pool.raw().fillOn; out.circ = a.getState("pool-pump");
    out.flowRule = Math.sqrt((D_.pump.shutOffHeadM - (D_.routes.sewer.dischargeZ - (D_.pool.waterZ + out.level / 100))) / (D_.pump.curveK + D_.routes.sewer.frictionR));
    return out;
  });
  notes.pump = { flow: P4.s.flowM3h, dz: +P4.dz.toFixed(4), clockMovedMin: +P4.clockMovedMin.toFixed(2), flowRule: +P4.flowRule.toFixed(2) };
  check(P4.r.id === "drain-pump" && P4.pump === "on" && P4.s.route === "sewer", "step 4: the use key switches the drain pump on, the water goes to the sewer: " + J([P4.r, P4.pump, P4.s.route]));
  check(near(P4.s.flowM3h, D.routes.sewer.flowAtStartM3h, 0.25) && near(P4.s.flowM3h, P4.flowRule, 0.1), `the flow is the data's rule for the route (${D.routes.sewer.flowAtStartM3h} m3/h at the start) at the pool's level: ${P4.s.flowM3h} (the rule: ${P4.flowRule.toFixed(2)})`);
  check(P4.clockMovedMin > 1.5 && P4.clockMovedMin < 6, "with the clock stopped the running pump moves the page clock on: " + P4.clockMovedMin.toFixed(2) + " min in 1.5 s");
  check(P4.dV > 0.5 && near(P4.s.toSewerM3, V1 - P4.s.pool.volumeM3, 0.03), "what leaves the pool goes to the sewer: " + J([P4.s.toSewerM3, V1, P4.s.pool]));
  check(P4.dz < -0.015 && near(P4.dz, -(P4.dV / D.pool.surfaceM2), 0.006), "the water surface of the pool falls by the volume over the surface: " + J([P4.dz, P4.dV / D.pool.surfaceM2]));
  check(near(P4.vars, P4.s.flowM3h, 0.02) && P4.circ === "off" && P4.fillOn === false && P4.s.autoFillLocked === true, "the state variable follows, the circulation pump stays off, the auto-fill stays locked: " + J([P4.vars, P4.circ, P4.fillOn]));
  check(/m³\/h/.test(P4.html || "") && /Time to empty/.test(P4.html || ""), "the section shows the flow and the time to empty: " + J((P4.html || "").slice(0, 240)));
  // the water gauge on the pump and on the suction side while it runs
  await chooseTool("water");
  const G2 = await ev(async () => { const { a, reach } = window.__d, out = { sel: a.tools.selected() }; out.t = (await reach("drain-pump")).id; out.r = a.tools.use(); out.flow = a.poolDrain.state().flowM3h; out.t2 = (await reach("drain-valve")).id; out.r2 = a.tools.use(); out.r3 = a.poolDrain.readGauge("pipe-drain-suction"); return out; });
  notes.gauge = G2.r && { value: G2.r.value, unit: G2.r.unit, thing: G2.r.thing, tag: G2.r.tag };
  check(G2.sel === "water" && G2.t === "drain-pump" && G2.r && G2.r.thing === "drain-pump" && G2.r.unit === "m³/h" && near(G2.r.value, G2.flow, 0.3) && G2.r.tag === "simulated", "the water gauge on the pump reads the flow, marked simulated: " + J(G2));
  check(G2.r2 && G2.r2.thing === "drain-valve" && near(G2.r2.value, G2.flow, 0.3) && G2.r3.unit === "m³/h" && near(G2.r3.value, G2.flow, 0.3) && G2.r3.thing === "pipe-drain-suction", "the gauge on the valve and on the suction pipe read the same flow: " + J([G2.r2 && G2.r2.value, G2.r3]));
  await tap("1");

  // ---- the pool empties on the page clock: the time equals the data's
  const E = await ev(async () => {
    const { a, adv } = window.__d, out = { mid: null }, tStart = window.__d.cOn;   // the clock when the pump was switched on
    let s = a.poolDrain.state(), guard = 0;
    while (s.pump === "on" && guard++ < 400) {
      const step = s.pool.volumeM3 > 4 ? 10 : 1; s = await adv(step);
      if (s.pool.levelCm < -60 && !out.mid) out.mid = { flow: s.flowM3h, level: s.pool.levelCm, circ: s.circulationPump, fillOn: a.pool.raw().fillOn };
      if (s.pool.levelCm < -150 && !out.end) out.end = { flow: s.flowM3h, level: s.pool.levelCm };
    }
    out.s = s; out.hours = (a.sun.get().time - tStart); out.raw = { level: a.pool.raw().level, Tw: a.pool.raw().Tw, fillOn: a.pool.raw().fillOn }; out.ps = a.pool.state();
    a.renderNow(); out.waterVisible = a.pool.view.waterMesh().visible; out.msg = s.message; out.circ = a.getState("pool-pump");
    return out;
  });
  const hoursToEmpty = E.hours - 10 / 3600;   // the page stops the pump 10 s after the pool ran dry
  notes.empty = { hours: +hoursToEmpty.toFixed(3), data: D.times.emptyHours, flowAtEnd: E.end && E.end.flow, sewerM3: E.s.toSewerM3, endVolume: E.s.pool.volumeM3 };
  check(E.s.pool.empty && E.s.pump === "tripped" && E.s.pool.volumeM3 <= 0.06 && E.s.route !== "sewer" && E.msg === "The pool is empty: the dry-run protection stopped the drain pump. Switch it off to reset it.", "the pool is empty, the dry-run protection stopped the pump, and the section says so: " + J([E.s.pool, E.s.pump, E.msg]));
  check(near(hoursToEmpty, D.times.emptyHours, 0.1), `the time to empty on the page clock is the data's ${D.times.emptyHours} h (${D.pool.volumeM3} m3 through the pump curve against the pipe): ${hoursToEmpty.toFixed(3)} h`);
  check(E.mid && E.mid.flow < D.routes.sewer.flowAtStartM3h + 0.2 && E.mid.flow > D.times.flowAtEndM3h - 0.2 && E.mid.level < -60 && E.mid.circ === "off" && E.mid.fillOn === false && E.end && near(E.end.flow, D.times.flowAtEndM3h, 0.25), `the flow falls as the level falls, from ${D.routes.sewer.flowAtStartM3h} to the data's ${D.times.flowAtEndM3h} m3/h at the end, the circulation pump stays off and the auto-fill stays shut: ` + J([E.mid, E.end]));
  check(near(E.s.toSewerM3, V1 - E.s.pool.volumeM3, 0.15) && near(E.s.toSewerM3, D.pool.volumeM3 - D.pool.emptyBelowM3, 0.4), "the volumes add up: what went to the sewer is what left the pool (all but the 50 l in the sump of the main drain): " + J([E.s.toSewerM3, V1, E.s.pool.volumeM3]));
  check(E.ps.empty === true && E.ps.volumeM3 <= 0.06 && E.raw.fillOn === false && Number.isFinite(E.raw.Tw), "the pool model has an empty pool and does not fill it: " + J([E.ps.volumeM3, E.ps.empty, E.raw]));
  check(E.waterVisible === false, "the empty pool has no water surface: " + E.waterVisible);
  // step 5 and 6: the pump off (resets the protection), the valve closed with the key
  const E1 = await ev(async () => { const { a, reach, useKey } = window.__d; a.tools.select("hand"); const r = await reach("drain-pump"); await useKey(); return { r: r.id, pump: a.getState("drain-pump"), hint: a.poolDrain.hint() }; });
  check(E1.r === "drain-pump" && E1.pump === "off" && E1.hint.step === 6 && E1.hint.thing === "drain-valve" && E1.hint.tool === "valve-key", "step 5: off resets the pump, the valve is next, with the key: " + J(E1));
  await chooseTool("valve-key");
  const E2 = await ev(async () => { const { a, reach, useKey } = window.__d; const r = await reach("drain-valve"); await useKey(); return { r: r.id, sel: a.tools.selected(), valve: a.getState("drain-valve"), hint: a.poolDrain.hint(), lock: a.poolDrain.fillLock(), steps: a.poolDrain.steps().map((s) => s.done), fillOn: a.pool.raw().fillOn }; });
  check(E2.sel === "valve-key" && E2.valve === "closed" && E2.hint.done === true && E2.steps.every(Boolean) && E2.lock === false, "step 6: with the valve key in the hand the use key closes the valve; the procedure is done and the auto-fill is free: " + J(E2));

  // ---- the empty pool in first person: the walker stands on the basin floor
  const SWIM = await ev(async () => {
    const { a, sleep } = window.__d, B = a.pool.P.basin, r = B.innerRect, x = 9, k = (r[1][0] - x) / (r[1][0] - r[0][0]), fz = B.floorZShallow + (B.floorZDeep - B.floorZShallow) * k;
    a.walk.teleport(x, (r[0][1] + r[2][1]) / 2, { storey: 0 }); await sleep(3500);
    const i = a.walk.info(); a.walk.teleport(8.0, 2.1, { storey: -1 }); await sleep(300);
    return { z: i.z, fz, expected: fz + 1.65, swimming: a.walk.swimming ? a.walk.swimming() : null };
  });
  notes.emptyPoolWalk = SWIM;
  check(near(SWIM.z, SWIM.expected, 0.06) && SWIM.swimming !== true, "in the empty pool the walker stands on the basin floor and does not swim: " + J(SWIM));

  // ---- refill, the reverse: the valve is closed and the pump is off already; the auto-fill tops the pool up from the mains
  await page.selectOption("#poolDrainGoal", "refill"); await page.waitForTimeout(300);
  const RF0 = await ev(() => { const { a } = window.__d, s = a.poolDrain.state(); return { goal: a.poolDrain.goal(), hint: a.poolDrain.hint(), steps: a.poolDrain.steps().map((x) => x.done), fill: s.autoFill, valve: a.getState("pool-autofill-valve"), lock: a.poolDrain.fillLock(), html: (document.getElementById("poolDrainSteps") || {}).textContent }; });
  check(RF0.goal === "refill" && RF0.steps.join() === "true,true,true,false,false" && RF0.hint.step === 4 && RF0.hint.thing === "pool-autofill-valve" && RF0.hint.tool === "water-gauge" && RF0.fill.filling === true && RF0.valve === "open" && RF0.lock === false, "refill: the valve is closed and the pump off, the auto-fill is open, the next step is the gauge on the auto-fill valve: " + J(RF0));
  // the mains branch of the make-up closed by hand (pool-fill-valve): the step is asked again, the make-up stops; opened again it goes on
  const RF1 = await ev(async () => {
    const { a, reach, useKey, adv } = window.__d, out = {}; a.tools.select("hand");
    out.r = await reach("pool-fill-valve", { storey: 0 }); await useKey(); out.closed = a.getState("pool-fill-valve");
    const v0 = a.poolDrain.state().pool.volumeM3; const s = await adv(10); out.s = { filling: s.autoFill.filling, gain: s.pool.volumeM3 - v0, hint: s.hint, valve: a.getState("pool-autofill-valve") };
    await reach("pool-fill-valve", { storey: 0 }); await useKey(); out.open = a.getState("pool-fill-valve"); await adv(2); out.s2 = a.poolDrain.state().autoFill; out.hint2 = a.poolDrain.hint();
    return out;
  });
  check(RF1.r.id === "pool-fill-valve" && RF1.closed === "closed" && RF1.s.filling === false && RF1.s.gain < 0.01 && RF1.s.hint.step === 3 && RF1.s.hint.thing === "pool-fill-valve" && RF1.s.hint.tool === "hand", "refill: with the pool's fill valve closed by hand the make-up stops and the section asks for it: " + J(RF1));
  check(RF1.open === "open" && RF1.s2.filling === true && RF1.hint2.step === 4, "refill: opened again the auto-fill goes on: " + J([RF1.open, RF1.s2, RF1.hint2]));
  // the water gauge on the auto-fill valve (aim at it, real click): the make-up flow of the pool model
  await chooseTool("water");
  // the auto-fill valve stands inside the box of the chlorine dosing pump in the data (z 0.03..0.17 against 0.075..0.625): it is tried first, and when the crosshair cannot meet it the gauge reads the mains branch's own valve (pool-fill-valve), same flow
  const RG0 = await ev(async () => { const { a, reach } = window.__d; let r = await reach("pool-autofill-valve", { storey: 0 }), on = "pool-autofill-valve", tried = r.tried; if (!r.id) { r = await reach("pool-fill-valve", { storey: 0 }); on = "pool-fill-valve"; } return { r: r.id, on, tried, sel: a.tools.selected() }; });
  const m0 = await ev(() => window.__d.a.tools.measurements().length);
  await clickCentre();
  const RG = await ev(() => { const { a } = window.__d, m = a.tools.measurements(), last = m[m.length - 1] || null, s = a.poolDrain.state(); return { n: m.length, last: last && { thing: last.thing, value: last.value, unit: last.unit, tag: last.tag }, hint: a.poolDrain.hint(), gauged: s.gauged, fillRate: a.pool.p.fillM3h, vol: s.pool.volumeM3, v12: a.pool.volumeAt(-12) }; });
  notes.refillGauge = { reach: RG0.r, on: RG0.on, notAimable: RG0.on !== "pool-autofill-valve" ? RG0.tried : null, last: RG.last };
  check(RG0.r === RG0.on && RG.n === m0 + 1 && RG.last.thing === RG0.on && RG.last.unit === "m³/h" && near(RG.last.value, RG.fillRate, 0.05) && RG.last.tag === "simulated" && RG.gauged.refill === true, "refill: the water gauge on the auto-fill valve reads the make-up flow, simulated: " + J([RG0, RG.last, RG.fillRate]));
  check(RG.hint.step === 5 && RG.hint.waiting === true && near(RG.hint.etaH, (RG.v12 - RG.vol) / RG.fillRate, 0.2), "refill: the next step waits for the water to come back to the skimmers, the section says how long (from the make-up rate and the volume table): " + J(RG.hint));
  // five hours on the clock: the pool gains the make-up rate times the time; its level follows the data's level-volume table
  const RF2 = await ev(async () => {
    const { a, adv, sleep } = window.__d, out = {}, v0 = a.poolDrain.state().pool.volumeM3; const s = await adv(300); out.s = s; out.gain = s.pool.volumeM3 - v0; out.level = a.pool.raw().level; out.table = a.poolDrain.data.pool.levelVolume.table; out.rate = a.pool.p.fillM3h;
    a.renderNow(); out.waterVisible = a.pool.view.waterMesh().visible; out.autoFill = a.getState("pool-autofill-valve"); out.gauge = a.poolDrain.gauge("pool-autofill-valve");
    a.setState("pool-pump", "on"); await sleep(250); out.circ = a.getState("pool-pump"); out.msg = a.poolDrain.state().message;
    return out;
  });
  const interp = (tb, v) => { for (let i = 0; i < tb.length - 1; i++) { const A = tb[i], B = tb[i + 1]; if (v <= A.volumeM3 && v >= B.volumeM3) return A.levelCm + (B.levelCm - A.levelCm) * (A.volumeM3 - v) / (A.volumeM3 - B.volumeM3); } return null; };
  const expLevel = interp(RF2.table, RF2.s.pool.volumeM3);
  notes.refill = { gainM3: +RF2.gain.toFixed(2), rate: RF2.rate, level: +RF2.level.toFixed(1), tableLevel: expLevel && +expLevel.toFixed(1) };
  check(near(RF2.gain, RF2.rate * 5, 0.6) && RF2.autoFill === "open" && RF2.gauge.value === RF2.rate && RF2.waterVisible === true, "refill: in 5 hours of the page clock the auto-fill brings back about " + RF2.rate + " m3 per hour from the mains and the water surface is there again: " + J([RF2.gain, RF2.autoFill, RF2.gauge, RF2.waterVisible]));
  check(expLevel != null && near(RF2.level, expLevel, 3), "the pool's level follows the data's level-volume table for the water that is in it: " + J([RF2.level, expLevel, RF2.s.pool.volumeM3]));
  check(RF2.circ === "off" && /below the skimmers/.test(RF2.msg || ""), "refill: the circulation pump stays off while the water is below the skimmers: " + J([RF2.circ, RF2.msg]));
  // the water is back at the skimmers (the 37 hours of the make-up are shortened with the pool's own volume call): the last step, the circulation pump on
  const RF3 = await ev(async () => {
    const { a, adv } = window.__d, out = {}, v = a.pool.volume(); a.pool.shiftVolume(a.pool.volumeAt(-10) - v); await adv(1); out.h5 = a.poolDrain.hint(); out.lvl = a.pool.raw().level;
    out.text = a.poolDrain.steps("refill").find((s) => s.step === 5).text; return out;
  });
  check(RF3.h5.step === 5 && RF3.h5.waiting !== true && RF3.h5.tool === "hand" && RF3.h5.thing === "pool-pump" && RF3.text === D.procedure.refill[4].text.en, "refill: with the water back at the skimmers the last step is the circulation pump, by hand: " + J([RF3.h5, RF3.lvl]));
  await page.selectOption("#poolPump", "on"); await page.waitForTimeout(500);
  const RF4 = await ev(() => { const { a } = window.__d; return { circ: a.getState("pool-pump"), hint: a.poolDrain.hint(), sec: (document.getElementById("poolDrainHint") || {}).textContent, lock: a.poolDrain.fillLock() }; });
  check(RF4.circ === "on" && RF4.hint.done === true && /Done/.test(RF4.sec || "") && RF4.lock === false, "refill: the circulation pump is on again, the procedure is done: " + J(RF4));
  check(errs.length === 0, "no page errors: " + J(errs.slice(0, 4)));

  // ---- Spanish and German, and the WebMCP tools
  const miss0 = new Set();
  for (const lang of ["es", "de"]) {
    const L = await open(lang);
    const X = await L.page.evaluate(async () => {
      const { a, sleep, reach, useKey } = window.__d, T = window.reteBuildingTools, out = {}, run = async (n, x) => { try { return await T.call(n, x || {}); } catch (e) { return { error: String(e.message || e) }; } };
      const mi = await import(new URL("building/i18n.js", location.href).href); const before = new Set(mi.missing);
      a.pool.openSection(); const sec = document.getElementById("poolSec"); if (sec) sec.open = true; await sleep(600);
      out.html = (document.getElementById("poolDrain") || {}).textContent; out.hint = a.poolDrain.hint().text; out.wrong = [...document.querySelectorAll("#poolDrainWrong p")].map((p) => p.textContent);
      await a.loadWalk(); out.tool = (a.tools.list().find((t) => t.id === "valve-key") || {}).name; out.gaugeTool = (a.tools.list().find((t) => t.id === "water") || {}).name;
      a.walk.enter({ x: 8.0, y: 2.1, storey: -1, yaw: 0, lock: false }); await sleep(400); a.tools.select("hand"); await reach("drain-valve"); await useKey(); out.byHand = a.poolDrain.state().message;
      out.g0 = await run("get_pool_drain");
      out.noKey = await run("pool_drain_step", { thing: "drain-valve", state: "open" });
      out.oldTank = await run("pool_drain_step", { thing: "drain-tank-valve", state: "open", tool: "valve-key" });
      out.oldHatch = await run("pool_drain_step", { thing: "cellar-hatch", state: "open" });
      out.badGauge = await run("pool_drain_step", { thing: "sink-kitchen", tool: "water-gauge" });
      out.s1 = await run("pool_drain_step", { thing: "pool-pump", state: "off" });
      out.s2 = await run("pool_drain_step", { thing: "drain-valve", state: "open", tool: "valve-key" });
      out.s3 = await run("pool_drain_step", { thing: "pipe-drain-suction", tool: "water-gauge" });
      out.s4 = await run("pool_drain_step", { thing: "drain-pump", state: "on", tool: "hand", minutes: 60 });
      out.after = await run("get_pool_drain", { goal: "drain" });
      out.stepText = (out.s4.steps || []).map((s) => s.text);
      out.miss = [...mi.missing].filter((k) => !before.has(k) && /pool|drain|valve|skimmer|auto-fill|gauge|sewer|pump|dry-run|spindle|clock|step|tool/i.test(k));
      return out;
    });
    const T_ = (o) => o[lang];
    notes[lang] = { tool: X.tool, hint: X.hint, byHand: X.byHand, missing: X.miss };
    const H = { es: ["Vaciado de la piscina", "Válvula de vaciado", "Siguiente paso", "Qué sale mal"], de: ["Pool entleeren", "Entleerungsschieber", "Nächster Schritt", "Was schiefgeht"] }[lang];
    check(H.every((w) => (X.html || "").includes(w)) && X.hint === T_(D.procedure.drain[0].text) && X.tool === T_(D.tool.labels) && X.gaugeTool && !/Water gauge/.test(X.gaugeTool) && !/Buffer|Puffer|Diverter|Umschalt|desviador|Depósito de reserva/i.test(X.html || ""), `${lang}: the section, the step of the data, the names of the two tools: ` + J([(X.html || "").slice(0, 200), X.hint, X.tool, X.gaugeTool]));
    check(X.wrong.length === 4 && D.wrongOrder.every((w) => X.wrong.some((p) => p.includes(T_(w.text).slice(0, 30)))), `${lang}: the four wrong-order cases in the language of the page: ` + J(X.wrong));
    check(X.byHand === T_(D.wrongOrder.find((w) => w.id === "valve-by-hand").text), `${lang}: the bare hand on the key valve: ` + J(X.byHand));
    check(X.miss.length === 0, `${lang}: every sentence of the plant is translated (no missing key): ` + J(X.miss));
    if (lang === "es") {
      check(X.g0 && X.g0.simulated === true && X.g0.designed === true && Array.isArray(X.g0.steps) && X.g0.steps.length === 6 && X.g0.wrongOrder.length === 4 && !Object.keys(X.g0).some((k) => /tank|diverter/i.test(k)) && X.g0.emptyFromFullH === D.times.emptyHours, "WebMCP get_pool_drain: the state, the 6 steps, the 4 wrong-order cases, no tank: " + J(X.g0 && (X.g0.error || X.g0.hint)));
      check(X.noKey && /valve key/.test(X.noKey.error || "") && X.oldTank.error && X.oldHatch.error && /Not a thing/.test(X.oldTank.error) && X.badGauge.error, "WebMCP pool_drain_step refuses a key valve without the key, the old tank valve and hatch, and a gauge on something else: " + J([X.noKey, X.oldTank, X.oldHatch, X.badGauge]));
      check(X.s2 && X.s2.valve === "open" && X.s3 && X.s3.gauge && X.s3.gauge.unit === "m³/h" && X.s3.gauged.drain === true && X.s4 && X.s4.pump === "on" && X.s4.route === "sewer" && X.s4.pool.volumeM3 < D.pool.volumeM3 - 12 && near(X.s4.toSewerM3, 60 / 60 * 13.4, 1.2) && X.s4.circulationPump === "off", "WebMCP pool_drain_step does the procedure (key, gauge, pump) and lets the clock run: " + J(X.s4 && (X.s4.error || [X.s4.pump, X.s4.route, X.s4.pool, X.s4.toSewerM3, X.s3 && X.s3.gauged])));
      check(X.after && X.after.steps && X.after.steps.every((s) => s.text) && X.after.hint.step === 5, "WebMCP: the steps carry the data's text and the hint moves on: " + J(X.after && X.after.hint));
    }
    check(L.errs.length === 0, `${lang}: no page errors: ` + J(L.errs.slice(0, 4)));
    await L.page.context().close();
  }
  void miss0; void lvl0; void clockBefore; void clock1;

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
