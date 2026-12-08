// The propane hob, the extract hood and the rainwater of the FZK-Haus viewer (docs/building/fixtures-gas.js, gas-live.js, rain-live.js, thing-actions.js, systems.js, scenarios.js; data 2026-12-01 `gas`,
// 2026-12-02 `hood`, `rain`): every node of the three systems is drawn at the data's point and none is the generic box, the gas pipe is yellow and continuous from the cabinet to the hob, a burner lights only
// with gas and with the spark or by hand (rule-gas-supply), one simulated hour of four burners on high takes 0.582 kg out of the cylinder, the regulator changes over at empty (one log line), both empty put the
// burners out, a leak raises the alarm, closes the solenoid and puts the burners out, the hood opens its flap first and is held off by a stuck flap, the kitchen CO2 rises with the burners and falls faster
// with a higher stage and with a window open, the hood's heat loss and fan energy appear, the rain fills the barrel and the diverter changes the share, water runs in the downpipes only while it rains and the
// page animates, the facade draws no gutter, downpipe, gully or barrel any more, all 38 scenarios give the data's affected sets (redundant-supply and the either-cylinder rule included), an idle page renders
// nothing, Spanish and German texts, no page errors.
//   FZK_SYSTEMS_DIR=D:/.../data/cad/systems FZK_WEATHER_DIR=D:/.../data/cad/weather FZK_LAND_DIR=D:/.../data/cad/land node check_building_gas.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, DRAW_CALL_BUDGET, readSystemsJson } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, e) => typeof a === "number" && Math.abs(a - b) <= e;
const data = await readSystemsJson();   // the folder of FZK_SYSTEMS_DIR or the published file (_fzk_data.mjs: one place for the version, retries on the network)
if (!data.gas || !data.hood || !data.rain) { console.log(JSON.stringify({ verdict: "SKIP", note: "this data has no gas, hood or rain section (before 2026-12-02)" })); process.exit(0); }

const SIMPLE = data.nodes.some((n) => n.type === "rain-splash-block");   // 2026-12-04: each downpipe discharges at its foot over a splash block, nothing is buried or piped to the rain garden
const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, locale: o.lang || "en" });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) errs.push("console: " + m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=${o.lang && o.lang !== "en" ? "low" : "high"}${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => { window.reteBuilding.scenery.set({ animate: false }); window.reteBuilding.sun.set({ date: "2026-12-02", time: 10 }); });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const en = await openPage();
const { errs, ev } = en;

// ---- 1. everything is drawn at the data's point, none is the generic box, the pipe is yellow and continuous ----
const NEW = data.nodes.filter((n) => /^(gas-|hood-|rain-|tv-coax-box$|co-kueche$|cooker-hood$)/.test(n.id));
const draw = await ev((ids) => {
  const A = window.reteBuilding, out = { missing: [], unknown: [], far: [], noMesh: [], types: {} };
  for (const id of ids) {
    const t = A.svc.thingFor(id); if (!t) { out.missing.push(id); continue; }
    if (t.unknown) out.unknown.push(id);
    const p = t.d.p, o = t.obj.position; out.types[t.d.type] = (out.types[t.d.type] || 0) + 1;
    if (Math.hypot(o.x - p[0], o.y - p[1]) > 0.012 || Math.abs(o.z - p[2]) > 0.4) out.far.push(id + " " + o.toArray().map((v) => +v.toFixed(3)) + " vs " + p);
    if (!t.meshes.length) out.noMesh.push(id);
  }
  const gas = A.systems.runs.filter((r) => r.system === "gas" && r.props && r.props.gasMedium);
  const col = (id) => { const t = A.svc.thingFor(id); const m = t && t.meshes[0]; return m && m.userData.mats ? m.userData.mats.live.color.getHexString() : null; };
  out.colours = gas.map((r) => [r.id, !!(r.props && r.props.hose), col(r.id)]);
  // continuity of the fixed pipe: the end of each run is the start of the next, cabinet regulator to the hob's socket
  const pipes = ["pipe-gas-entry", "pipe-gas-solenoid", "pipe-gas-kitchen", "pipe-gas-tae-socket"].map((id) => A.systems.runs.find((r) => r.id === id));
  out.gaps = pipes.slice(1).map((r, i) => Math.hypot(...r.path[0].map((v, k) => v - pipes[i].path[pipes[i].path.length - 1][k])));
  out.clips = pipes.map((r) => { const t = A.svc.thingFor(r.id); return t.meshes.length; });
  const gutters = A.facade && A.facade.gutters ? A.facade.gutters() : null; out.facade = gutters ? { drawnByFacade: gutters.drawnByFacade, runs: gutters.runs.length, pipes: gutters.pipes.length } : null;
  out.layer = A.svc.layerState().find((l) => l.id === "gas");
  out.draws = A.renderer.info.render.calls;
  return out;
}, NEW.map((n) => n.id));
notes.draw = { nodes: NEW.length, types: Object.keys(draw.types).length, draws: draw.draws, facade: draw.facade };
check(draw.missing.length === 0 && draw.unknown.length === 0 && draw.noMesh.length === 0, `every one of the ${NEW.length} nodes of gas, hood, rain and the coax box is drawn and none is the generic box: ${JSON.stringify([draw.missing, draw.unknown, draw.noMesh])}`);
check(draw.far.length === 0, "each stands at the data's point (the ground only moves the rain things in z): " + JSON.stringify(draw.far.slice(0, 5)));
check(draw.colours.length >= 5 && draw.colours.filter(([, hose]) => !hose).every(([, , c]) => c === "f2c200"), "the fixed gas pipe is the data's yellow: " + JSON.stringify(draw.colours));
check(draw.colours.filter(([, hose]) => hose).every(([, , c]) => c !== "f2c200"), "the hoses are black or stainless, not the pipe's yellow");
check(draw.gaps.every((g) => g < 0.002) && draw.clips.every((n) => n >= 2), "the pipe is continuous from the regulator to the socket (gaps " + JSON.stringify(draw.gaps) + ") and carries clips along its whole route (the plinth void too): " + JSON.stringify(draw.clips));
check(draw.facade && draw.facade.drawnByFacade === false && draw.facade.runs === 2 && draw.facade.pipes === 4, "the facade draws no gutter, downpipe, gully or barrel any more (decoration zero), its obstacles stay: " + JSON.stringify(draw.facade));
check(draw.draws <= DRAW_CALL_BUDGET + 12, "draw calls with the three systems: " + draw.draws + " (budget " + DRAW_CALL_BUDGET + ")");

// ---- 2. the burners: gas, spark or hand; consumption, changeover, both empty, leak ----
const burn = await ev(async () => {
  const A = window.reteBuilding, G = A.gas, out = {}; const st = (id) => A.getState(id);
  const logsOf = (re) => A.logs.entries().filter((e) => e.source === "gas" && re.test(e.message)).length;
  out.start = { cyl: G.cylinders().map((c) => [c.state, +c.contentKg.toFixed(2)]), reg: st("gas-changeover"), lit: G.burners().map((b) => b.lit) };
  for (let i = 1; i <= 4; i++) G.setBurner(i, "high");
  out.lit = G.burners().map((b) => [b.lit, b.byHand]); out.kw = G.powerKw();
  const c0 = G.content("gas-cyl-1"); A.sun.set({ time: 11 }); out.dropKg = c0 - G.content("gas-cyl-1"); out.today = G.today().kg;
  out.knobs = Object.values(A.svc.thingFor("gas-hob").dyn).filter((m) => m.userData && m.userData.burner).map((m) => +m.rotation.x.toFixed(2));
  out.flames = A.svc.nodes.filter((t) => t.d.type === "gas-burner").map((t) => [!!t.dyn.flame, t.dyn.flame && t.dyn.flame.visible]);
  out.flow = A.svc.runs.filter((r) => /^pipe-gas-/.test(r.id)).map((r) => r.flowing);
  for (let i = 1; i <= 4; i++) G.setBurner(i, "off");
  // without gas: the entry valve closed
  A.setState("gas-entry-valve", "closed"); G.setBurner(1, "high"); out.noGas = { lit: G.burners()[0].lit, state: st("gas-burner-1") }; A.setState("gas-entry-valve", "open");
  // a power cut (scenario of the data): the ignition is dead, the burner lights by hand
  await A.scenarios.run("power-cut-with-gas-hob"); G.setBurner(2, "medium"); out.cut = { lit: G.burners()[1].lit, byHand: G.burners()[1].byHand, igLive: A.svc.isLive("gas-ignition"), hood: A.svc.isLive("cooker-hood") }; G.setBurner(2, "off"); A.scenarios.stop();
  // changeover: the service cylinder is nearly empty
  A.statevars.setValue("gas-cylinder-content", "gas-cyl-1", 0.52, { source: "test" }); A.logs.clear();
  G.setBurner(1, "high"); G.setBurner(2, "high"); A.sun.set({ time: 12 });
  out.changeover = { cyl: G.cylinders().map((c) => c.state), reg: st("gas-changeover"), lines: logsOf(/regulator changed over/), lit: G.burners().filter((b) => b.lit).length };
  // both empty: the reserve runs out too
  A.statevars.setValue("gas-cylinder-content", "gas-cyl-2", 0.55, { source: "test" }); A.sun.set({ time: 13 });
  out.both = { cyl: G.cylinders().map((c) => c.state), live: A.svc.isLive("gas-hob"), lit: G.burners().filter((b) => b.lit).length, states: G.burners().map((b) => b.state), flameFailure: logsOf(/Flame failure/) };
  G.setBurner(1, "high"); out.deadHob = { lit: G.burners()[0].lit, state: st("gas-burner-1") };
  // exchange: refill both
  G.replaceCylinder("gas-cyl-1"); G.replaceCylinder("gas-cyl-2");
  out.replaced = { cyl: G.cylinders().map((c) => [c.state, c.contentKg]), reg: st("gas-changeover"), live: A.svc.isLive("gas-hob") };
  for (let i = 1; i <= 4; i++) G.setBurner(i, "off");
  // leak: the detector alarms, closes the solenoid, the burners go out
  G.setBurner(3, "high"); G.leak(2); A.sun.set({ time: 13.5 });
  out.leak = { det: st("gas-detector"), sol: st("gas-solenoid"), lel: +G.state().lelPct.toFixed(1), lit: G.burners().filter((b) => b.lit).length, hobLive: A.svc.isLive("gas-hob") };
  G.leak(0); A.sun.set({ time: 14 });
  try { G.resetSolenoid(); } catch (e) { out.resetErr = e.message; }
  out.reset = { det: st("gas-detector"), sol: st("gas-solenoid"), hobLive: A.svc.isLive("gas-hob") };
  const acts = (id) => (A.thingActions ? A.thingActions(id).map((a) => a.id) : []);
  out.actions = { cyl: acts("gas-cyl-1"), det: acts("gas-detector"), cab: acts("gas-cabinet") };
  return out;
});
notes.gas = { dropKg: burn.dropKg, changeover: burn.changeover, leak: burn.leak };
check(burn.start.cyl[0][0] === "in-service" && near(burn.start.cyl[0][1], 8, 0.01) && burn.start.cyl[1][0] === "reserve" && near(burn.start.cyl[1][1], 11, 0.01) && burn.start.reg === "service-1" && burn.start.lit.every((b) => !b), "the start is the data's: 8.0 kg in service, 11.0 kg in reserve, service-1, nothing burns: " + JSON.stringify(burn.start));
check(burn.lit.every(([l]) => l) && near(burn.kw, 7.5, 0.001) && burn.lit.every(([, h]) => h === false), "four burners on high burn with the spark (7.5 kW): " + JSON.stringify(burn.lit));
check(near(burn.dropKg, 0.582, 0.582 * 0.02) && near(burn.today, burn.dropKg, 0.001), "one simulated hour of the four burners on high lowers the cylinder by 0.582 kg (+-2 %): " + burn.dropKg);
check(burn.knobs.length === 4 && burn.knobs.every((a) => a > 2.5) && burn.flames.every(([has, vis]) => has && vis), "the knobs stand at high and the flames are shown: " + JSON.stringify([burn.knobs, burn.flames]));
check(burn.flow.every((f) => f === true), "gas moves in the pipes while a burner burns (flow flags): " + JSON.stringify(burn.flow));
check(burn.noGas.lit === false && burn.noGas.state === "off", "with the entry valve closed a burner does not light and stays off: " + JSON.stringify(burn.noGas));
check(burn.cut.lit === true && burn.cut.byHand === true && burn.cut.igLive === false && burn.cut.hood === false, "in a power cut (scenario power-cut-with-gas-hob) the burner lights by hand, the spark and the hood are dead: " + JSON.stringify(burn.cut));
check(burn.changeover.cyl[0] === "empty" && burn.changeover.cyl[1] === "in-service" && burn.changeover.reg === "service-2" && burn.changeover.lines === 1 && burn.changeover.lit === 2, "at empty the regulator changes over to the reserve with ONE log line and the burners keep burning: " + JSON.stringify(burn.changeover));
check(burn.both.cyl.join() === "empty,empty" && burn.both.live === false && burn.both.lit === 0 && burn.both.states.every((s) => s === "off") && burn.both.flameFailure >= 1, "both empty: the hob is dead and every burner went out (flame failure): " + JSON.stringify(burn.both));
check(burn.deadHob.lit === false && burn.deadHob.state === "off", "a dead hob does not light: " + JSON.stringify(burn.deadHob));
check(burn.replaced.cyl[0][0] === "in-service" && burn.replaced.cyl[1][0] === "reserve" && burn.replaced.cyl.every(([, k]) => near(k, 11, 0.001)) && burn.replaced.live === true, "replacing the empty cylinders gives gas back (the first one serves, the second waits): " + JSON.stringify(burn.replaced));
check(burn.leak.det === "alarm" && burn.leak.sol === "closed" && burn.leak.lit === 0 && burn.leak.hobLive === false && burn.leak.lel >= 10, "a leak: the detector alarms, the solenoid closes, the burners go out: " + JSON.stringify(burn.leak));
check(burn.reset.sol === "open" && burn.reset.det === "ok" && burn.reset.hobLive === true, "after the leak is repaired the solenoid is reset by hand and gas is back: " + JSON.stringify([burn.reset, burn.resetErr]));
check(burn.actions.cyl.includes("replace") && burn.actions.det.includes("test") && burn.actions.cab.includes("door"), "the context menu and the inspector get the cylinder exchange, the detector test and the cabinet door: " + JSON.stringify(burn.actions));

// ---- 3. the hood: interlock, flow, a stuck flap, a stuck damper; the kitchen air ----
const hood = await ev(async () => {
  const A = window.reteBuilding, H = A.hood, G = A.gas, out = {}, st = (id) => A.getState(id), kit = data_kitchen();
  function data_kitchen() { return A.systems.thermal.zones.find((z) => z.label === "Küche").room; }
  const idx = (re) => A.logs.entries().findIndex((e) => e.source === "gas" && re.test(e.message));
  A.logs.clear(); out.before = { stage: H.stage(), phase: H.phase(), flap: st("hood-makeup-air-flap"), flow: H.flow() };
  H.set("stage-2");
  out.on = { phase: H.phase(), flap: st("hood-makeup-air-flap"), flow: H.flow(), running: H.running(), capture: H.capture(), blade: H.flapOpen(), flapLine: idx(/Make-up air flap: opening first/), fanLine: idx(/hood fan is released/), ducts: A.svc.runs.filter((r) => /^duct-hood-/.test(r.id)).map((r) => r.flowing), draws: A.svc.thingFor("sock-hood") && A.svc.thingFor("cooker-hood").live };
  out.stages = {}; for (const s of ["stage-1", "stage-2", "stage-3", "boost"]) { H.set(s); out.stages[s] = [H.flow(), H.capture(), H.fanW()]; }
  H.set("off"); out.off = { phase: H.phase(), flow: H.flow(), flap: st("hood-makeup-air-flap"), runOnS: H.runOnLeftS() };
  A.sun.set({ time: A.sun.get().time + 0.05 }); out.afterRunOn = { phase: H.phase(), flap: st("hood-makeup-air-flap") };
  // stuck flap (scenario): held off
  await A.scenarios.run("hood-makeup-flap-stuck"); A.logs.clear(); H.set("stage-1");
  out.stuckFlap = { phase: H.phase(), running: H.running(), flow: H.flow(), warn: A.logs.entries().filter((e) => /held off/.test(e.message)).length, warnings: H.warnings().length };
  H.set("off"); A.scenarios.stop();
  // stuck damper: the fan runs, no flow
  await A.scenarios.run("hood-duct-flap-stuck-closed"); H.set("stage-2"); out.stuckDamper = { phase: H.phase(), running: H.running(), flow: H.flow(), ducts: A.svc.runs.filter((r) => /^duct-hood-/.test(r.id)).map((r) => r.flowing) }; H.set("off"); A.scenarios.stop();
  A.sun.set({ time: A.sun.get().time + 0.1 });
  // the kitchen air: settle, then four burners on high for 0.3 h under four conditions
  const settle = () => { for (let i = 1; i <= 4; i++) G.setBurner(i, "off"); H.set("off"); for (const o of A.systems.openings) if (o.rooms && o.rooms.includes(kit) && o.kind === "window") { try { A.setState(o.guid, "closed"); } catch { /* fixed */ } } G.step(6); };
  const trial = (stage, win) => {
    settle(); const base = G.kitchen().co2Ppm; for (let i = 1; i <= 4; i++) G.setBurner(i, "high"); if (stage) H.set(stage);
    if (win) { const o = A.systems.openings.find((q) => q.rooms && q.rooms.includes(kit) && q.kind === "window" && !q.fixed); A.setState(o.guid, "open"); }
    G.step(0.3); const k = G.kitchen(); return { rise: k.co2Ppm - base, rh: k.relativeHumidityPct, gainW: k.gainW, lossW: H.heatLossW(), n: k.air.n, captured: k.captured };
  };
  out.co2 = { none: trial(null, false), s1: trial("stage-1", false), boost: trial("boost", false), win: trial(null, true) };
  // the thermal extras and the fan energy
  settle(); for (let i = 1; i <= 4; i++) G.setBurner(i, "high"); H.set("stage-3");
  const ex = A.thermalExtra(kit); out.extra = { gainW: ex.gainW, hv: ex.hvWPerK, expectGain: 0.7 * 7.5 * 1000 * (1 - 0.8), expectHv: 0.34 * 257 };
  A.sun.set({ time: A.sun.get().time + 0.5 }); out.fan = H.today(); out.card = !!(A.readings && A.readings.has && A.readings.has("gas-hob"));
  out.vars = { flow: A.statevars.getValue("hood-extract-flow", "cooker-hood"), co2: A.statevars.getValue("room-co2", kit), hobKw: A.statevars.getValue("gas-hob-power", "gas-hob") };
  const air = A.tools && A.tools.sample ? null : null; out.airTool = air;
  settle();
  return out;
});
notes.hood = { stages: hood.stages, co2: hood.co2 };
check(hood.before.stage === "off" && hood.before.phase === "off" && hood.before.flap === "closed" && hood.before.flow === 0, "the hood starts off with its flap closed: " + JSON.stringify(hood.before));
check(hood.on.phase === "running" && hood.on.flap === "open" && hood.on.running && near(hood.on.flow, 206, 0.5) && near(hood.on.capture, 0.7, 0.001) && hood.on.blade === 1, "stage-2: the flap opened, the fan runs at 206 m3/h (the data's effective flow) with capture 0.70: " + JSON.stringify(hood.on));
check(hood.on.flapLine >= 0 && hood.on.fanLine > hood.on.flapLine, "the log says the flap opens first, then the fan is released: " + JSON.stringify([hood.on.flapLine, hood.on.fanLine]));
check(hood.on.ducts.length === 2 && hood.on.ducts.every((f) => f === true), "water of the duct runs carry air while the fan extracts: " + JSON.stringify(hood.on.ducts));
check(near(hood.stages["stage-1"][0], 135, 0.5) && near(hood.stages["stage-3"][0], 257, 0.5) && near(hood.stages.boost[0], 300, 0.5) && near(hood.stages.boost[1], 0.85, 0.001) && hood.stages.boost[2] === 140 && hood.stages["stage-1"][2] === 35, "the stages give the data's flow, capture and fan power: " + JSON.stringify(hood.stages));
check(hood.off.phase === "run-on" && hood.off.flow === 0 && hood.off.flap === "open" && hood.off.runOnS > 50 && hood.afterRunOn.phase === "off" && hood.afterRunOn.flap === "closed", "switched off: the fan stops at once, the flap closes after the 60 s run-on of the page clock: " + JSON.stringify([hood.off, hood.afterRunOn]));
check(hood.stuckFlap.phase === "held" && hood.stuckFlap.running === false && hood.stuckFlap.flow === 0 && hood.stuckFlap.warn >= 1, "a stuck make-up air flap (scenario) holds the hood off with a warning: " + JSON.stringify(hood.stuckFlap));
check(hood.stuckDamper.phase === "blocked" && hood.stuckDamper.running === true && hood.stuckDamper.flow === 0 && hood.stuckDamper.ducts.every((f) => f === false), "a stuck damper: the fan runs and nothing leaves, the duct is still: " + JSON.stringify(hood.stuckDamper));
check(hood.co2.none.rise > 1500 && hood.co2.s1.rise < hood.co2.none.rise && hood.co2.boost.rise < hood.co2.s1.rise && hood.co2.win.rise < hood.co2.none.rise, "the kitchen CO2 rises with the burners and rises less with the hood on a higher stage and with a window open: " + JSON.stringify(Object.fromEntries(Object.entries(hood.co2).map(([k, v]) => [k, Math.round(v.rise)]))));
check(near(hood.extra.gainW, hood.extra.expectGain, 1) && near(hood.extra.hv, hood.extra.expectHv, 0.01), "thermal.js gets the burners' heat that the hood leaves (0.7 kW per kW x (1 - 0.80)) and the hood's loss 0.34 Wh/(m3 K) x 257 m3/h: " + JSON.stringify(hood.extra));
check(hood.fan.fanWh > 20 && hood.fan.heatLossWh > 0 && hood.fan.minutes > 20, "the fan's electricity and the ventilation heat loss are counted: " + JSON.stringify(hood.fan));
check(hood.card && hood.vars.flow === 257 && hood.vars.co2 > 450 && hood.vars.hobKw === 7.5, "the Gas readings card exists and the state variables carry flow, CO2 and the hob power: " + JSON.stringify(hood.vars));

// ---- 4. rain: the barrel, the diverter, the water in the downpipes, the garden ----
const rain = await ev(async (SIMPLE) => {
  const A = window.reteBuilding, R = A.rain, out = {}, st = (id) => A.getState(id);
  A.weather.setScenario({ rain: 5 }); A.scenery.set({ animate: true });
  out.state = R.state(); out.flowingRainy = A.svc.runs.filter((r) => R.owns(r.id) && R.flowing(r.id)).length; out.flowFlags = A.svc.runs.filter((r) => R.owns(r.id)).filter((r) => r.flowing).map((r) => r.id);
  out.ticker = A.svc.flowState().running; out.dpFlow = A.svc.flowState().flowing.includes("pipe-rain-dp-sw");
  const L0 = R.level(); R.step(1, 5); out.rise = R.level() - L0; out.expect = 35.75 * 5;
  A.sun.set({ time: A.sun.get().time + 1 }); out.viaClock = R.level(); out.overAfterClock = R.overflowL();
  R.step(1, 5); out.afterFull = { level: R.level(), div: st("rain-diverter"), share: R.share(), overflow: R.overflowL(), garden: R.garden().litres };
  const g0 = R.garden().litres; R.step(1, 5); out.gardenGain = R.garden().litres - g0;
  R.waterGarden(100); out.afterWater = { level: R.level(), div: st("rain-diverter") };
  A.setState("rain-diverter", "to-drain"); const l1 = R.level(); R.step(1, 5); out.drainShare = { share: R.share(), delta: R.level() - l1 };
  A.setState("rain-diverter", "to-barrel");
  A.weather.setScenario({ rain: 0 }); A.sun.set({ time: A.sun.get().time + 0.5 });
  out.dry = { flowing: A.svc.runs.filter((r) => R.owns(r.id)).filter((r) => r.flowing).length, dp: A.svc.flowState().flowing.includes("pipe-rain-dp-sw") };
  A.scenery.set({ animate: false }); out.stillTicker = A.svc.flowState().running;
  out.nodes = (SIMPLE ? ["rain-gutter-s", "rain-dp-sw", "rain-splash-sw", "rain-splash-se", "rain-splash-nw", "rain-splash-ne", "rain-diverter", "rain-barrel"] : ["rain-gutter-s", "rain-dp-sw", "rain-gully-sw", "rain-diverter", "rain-barrel", "rain-soakaway-sw", "rain-garden-inlet"]).map((id) => { const t = A.svc.thingFor(id); return [id, t.system, !t.unknown, A.svc.layerState().find((l) => l.id === t.system) ? true : false]; });
  out.actions = A.thingActions("rain-barrel").map((a) => a.id);
  A.weather.setScenario({ rain: null });
  return out;
}, SIMPLE);
notes.rain = { rise: rain.rise, afterFull: rain.afterFull, gardenGain: rain.gardenGain };
check(rain.state.raining && rain.flowingRainy >= (SIMPLE ? 9 : 12) && rain.flowFlags.includes("pipe-rain-dp-sw") && rain.ticker === true && rain.dpFlow, "while it rains and the page animates, water runs in the downpipes (flow flags and the animation): " + JSON.stringify([rain.flowingRainy, rain.ticker, rain.dpFlow]));
check(near(rain.rise, rain.expect, 0.5), "the barrel rises by 35.75 l per mm: " + rain.rise + " l for 5 mm in an hour (expected " + rain.expect + ")");
check(rain.viaClock > 40 + rain.expect, "the page clock does the same (an hour later): " + rain.viaClock);
check(rain.afterFull.level === 250 && rain.afterFull.div === "to-drain" && rain.afterFull.share === 0 && rain.overAfterClock > 100, "the barrel holds 250 l, the diverter (rule at 240 l) sends the rest to the drain: " + JSON.stringify(rain.afterFull));
if (SIMPLE) check(rain.gardenGain === 0 && rain.afterFull.garden === 0, "nothing is piped to the rain garden any more (it only takes surface water): " + rain.gardenGain + " l per hour of 5 mm/h, total " + rain.afterFull.garden);
else check(rain.gardenGain > 300, "the rain garden gets the east side's water: " + rain.gardenGain + " l per hour of 5 mm/h");
check(rain.afterWater.level === 150 && rain.afterWater.div === "to-barrel", "'water the garden' takes litres from the barrel and the diverter fills it again: " + JSON.stringify(rain.afterWater));
check(rain.drainShare.share === 0 && near(rain.drainShare.delta, 0, 0.01), "with the diverter on to-drain the barrel gets no share: " + JSON.stringify(rain.drainShare));
check(rain.dry.flowing === 0 && rain.dry.dp === false && rain.stillTicker === false, "with no rain, or without animation, nothing flows or animates: " + JSON.stringify([rain.dry, rain.stillTicker]));
check(rain.nodes.every(([, sys, ok, lay]) => sys === "drainage" && ok && lay) && rain.actions.includes("water"), (SIMPLE ? "gutters, downpipes, the four splash blocks, diverter and barrel" : "gutters, downpipes, gullies, diverter, barrel, soakaway and pit") + " are pickable things of the drainage layer: " + JSON.stringify(rain.nodes));

// ---- 4b. 2026-12-04: the splash blocks. Four of them, each fed by its downpipe, none buried, no buried rainwater run; water shows at the foot in rain and not when dry ----
if (SIMPLE) {
  const fed = { "rain-splash-sw": ["rain-dp-sw"], "rain-splash-se": ["rain-dp-se"], "rain-splash-nw": ["rain-dp-nw"], "rain-splash-ne": ["rain-diverter", "rain-barrel"] };
  const feeds = new Set((data.feeds || []).map((f) => f[0] + ">" + f[1]));
  const blocks = data.nodes.filter((n) => n.type === "rain-splash-block"), rainRuns = data.runs.filter((r) => /^pipe-rain-/.test(r.id));
  check(blocks.length === 4 && Object.keys(fed).every((id) => blocks.some((b) => b.id === id)), "the data has four splash blocks: " + blocks.map((b) => b.id));
  check(Object.entries(fed).every(([id, srcs]) => srcs.every((s) => feeds.has(s + ">" + id))), "each splash block is fed by its downpipe (the north-east one by the diverter and the barrel's overflow)");
  check(blocks.every((b) => b.props.dischargesTo === "ground" && b.props.fallAwayPercent === 2 && /not ideal/.test(b.props.note || "")) && !data.nodes.some((n) => /^rain-(gully|soakaway|chamber|infiltration)/.test(n.type) || n.id === "rain-garden-inlet"), "splash block props (dischargesTo ground, fall 2 %, honest note) and no gully, soakaway, chamber or pit left");
  check(rainRuns.every((r) => !r.props || (r.props.laying !== "buried" && !r.props.fallPercent)) && blocks.every((b) => b.p[2] > -0.31), "no rainwater run is buried and no splash block is below the ground: " + JSON.stringify(rainRuns.filter((r) => r.props && r.props.laying === "buried").map((r) => r.id)));
  const sp = await ev(async () => {
    const A = window.reteBuilding, R = A.rain, out = { geo: [], rain: {}, dry: {}, still: {} }, ids = ["rain-splash-sw", "rain-splash-se", "rain-splash-nw", "rain-splash-ne"];
    for (const id of ids) {
      const t = A.svc.thingFor(id), g = A.groundZ(t.d.p[0], t.d.p[1]); const box = (() => { let lo = 1e9, hi = -1e9; t.obj.updateMatrixWorld(true); t.obj.traverse((o) => { if (o.isMesh && o.userData.mats && !o.userData.dynamic && o.userData.mats.live.color.getHexString() === "b4b3ad") { o.geometry.computeBoundingBox(); const b = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld); lo = Math.min(lo, b.min.z); hi = Math.max(hi, b.max.z); } }); return [lo, hi]; })();
      out.geo.push([id, +(box[0] - g).toFixed(3), +(box[1] - g).toFixed(3), Object.keys(t.dyn).sort().join()]);
    }
    A.setState("rain-diverter", "to-barrel"); R.step(3, 0);    // dry, the diverter on the barrel
    const read = () => Object.fromEntries(ids.map((id) => { const t = A.svc.thingFor(id), d = t.dyn; return [id, { wet: +R.splash(id).wet.toFixed(3), flow: +R.splash(id).flow.toFixed(3), sheet: +d.wetBlock.scale.x.toFixed(3), gravel: +d.wetGravel.scale.x.toFixed(3), op: +d.wetBlock.userData.mats.live.opacity.toFixed(3), stream: +d.stream.scale.z.toFixed(3) }]; }));
    out.dry0 = read();
    R.step(0.05, 1); out.rain.light = read();                                              // light rain first (the sheets only grow while it rains harder), diverter to-barrel
    R.step(0.2, 5); out.rain.barrel = read();                                            // rain, diverter to-barrel: the north-east block stays dry
    A.setState("rain-diverter", "to-drain"); R.step(0.05, 5); out.rain.ground = read();   // the diverter sends the water to the ground: all four
    R.step(0.05, 20); out.rain.heavy = read();
    R.step(0.3, 0); out.fading = read(); R.step(3, 0); out.dry = read();
    A.setState("rain-diverter", "to-barrel");
    out.garden = R.garden(); out.simple = R.simple; out.state = R.state().splash ? Object.keys(R.state().splash).length : 0;
    return out;
  });
  notes.splash = sp.rain.ground["rain-splash-sw"];
  check(sp.geo.every(([, lo, hi, dyn]) => lo > -0.03 && lo < 0.04 && hi > 0.05 && hi < 0.14 && dyn === "stream,wetBlock,wetGravel"), "each splash block is drawn on the ground (bottom and top above the drawn ground, with its water parts): " + JSON.stringify(sp.geo));
  check(Object.values(sp.dry0).every((q) => q.wet === 0 && q.flow === 0 && q.sheet < 0.01 && q.gravel < 0.01 && q.op === 0 && q.stream < 0.01), "dry: no water at the foot of any downpipe: " + JSON.stringify(sp.dry0["rain-splash-sw"]));
  const b = sp.rain.barrel;
  check(["rain-splash-sw", "rain-splash-se", "rain-splash-nw"].every((id) => b[id].flow > 0 && b[id].wet > 0 && b[id].sheet > 0.1 && b[id].gravel > 0.1 && b[id].op > 0.1 && b[id].stream > 0.01) && b["rain-splash-ne"].flow === 0 && b["rain-splash-ne"].sheet < 0.01, "in rain water shows at the foot of the three plain downpipes (stream, sheet on the block, sheet on the gravel); the north-east one stays dry while the diverter fills the barrel: " + JSON.stringify([b["rain-splash-sw"], b["rain-splash-ne"]]));
  check(Object.values(sp.rain.ground).every((q) => q.flow > 0 && q.sheet > 0.1), "the diverter on to-drain puts the north-east water on its block too: " + JSON.stringify(sp.rain.ground["rain-splash-ne"]));
  const l = sp.rain.light["rain-splash-sw"], hv = sp.rain.heavy["rain-splash-sw"];
  check(hv.wet > l.wet && hv.gravel > l.gravel && hv.op > l.op, "the water on the block and the gravel grows with the rain rate: " + JSON.stringify([l, hv]));
  check(sp.fading["rain-splash-sw"].flow === 0 && sp.fading["rain-splash-sw"].wet > 0 && sp.fading["rain-splash-sw"].wet < hv.wet && Object.values(sp.dry).every((q) => q.wet === 0 && q.sheet < 0.01 && q.op === 0 && q.stream < 0.01), "when the rain stops the stream is gone at once, the sheets fade and are gone after a few hours: " + JSON.stringify([sp.fading["rain-splash-sw"], sp.dry["rain-splash-sw"]]));
  check(sp.garden.litres === 0 && sp.garden.litresToday === 0 && sp.simple === true && sp.state === 4, "app.rain.garden() still answers and pipes 0 litres: " + JSON.stringify(sp.garden));
}

// ---- 5. every scenario of the data gives the data's affected set ----
const sc = await ev(async () => {
  const A = window.reteBuilding, d = A.systems, out = { n: d.scenarios.length, bad: [], kinds: {} };
  for (const s of d.scenarios) {
    const p = await A.scenarios.impact(s.id), a = new Set(s.affected), b = new Set(p.affected); out.kinds[s.kind || "supply"] = (out.kinds[s.kind || "supply"] || 0) + 1;
    const miss = [...a].filter((x) => !b.has(x)), extra = [...b].filter((x) => !a.has(x));
    if (miss.length || extra.length) out.bad.push(`${s.id}: data ${a.size}, page ${b.size}, missing ${miss.slice(0, 4)}, extra ${extra.slice(0, 4)}`);
  }
  // running the redundant-supply scenario really changes over
  await A.scenarios.run("gas-cylinder-empty"); out.redundant = { cyl: ["gas-cyl-1", "gas-cyl-2"].map((c) => A.getState(c)), reg: A.getState("gas-changeover"), live: A.svc.isLive("gas-hob") }; A.scenarios.stop();
  out.after = { cyl: ["gas-cyl-1", "gas-cyl-2"].map((c) => A.getState(c)), reg: A.getState("gas-changeover") };
  await A.scenarios.run("tv-coax-cut"); out.tv = A.tv ? A.tv.reception() : null; A.scenarios.stop();
  return out;
});
notes.scenarios = { n: sc.n, kinds: sc.kinds };
check(sc.n === 38 && sc.bad.length === 0, `all ${sc.n} scenarios: the page's affected set equals the data's (redundant-supply and the either-cylinder rule included): ` + JSON.stringify(sc.bad));
check(sc.kinds["redundant-supply"] === 1 && sc.redundant.cyl.join() === "empty,in-service" && sc.redundant.reg === "service-2" && sc.redundant.live === true, "gas-cylinder-empty (redundant-supply) runs as the changeover: nothing downstream is lost: " + JSON.stringify(sc.redundant));
check(sc.after.cyl.join() === "in-service,reserve" && sc.after.reg === "service-1", "stopping it puts the cylinders and the regulator back: " + JSON.stringify(sc.after));
check(sc.tv && sc.tv.status === "none" && sc.tv.connected === false, "tv-coax-cut: the television has no signal: " + JSON.stringify(sc.tv && [sc.tv.status, sc.tv.connected, sc.tv.reason]));

// ---- 6. idle, the context menu, the answers of the tools ----
const idle = await ev(async () => {
  const A = window.reteBuilding; A.scenery.set({ animate: false }); A.weather.setScenario({ rain: null });
  A.gas.setBurner(1, "low"); await new Promise((r) => setTimeout(r, 1500)); A.renderNow && A.renderNow();
  let last = A.frameCount, quiet = 0; for (let i = 0; i < 40 && quiet < 1500; i++) { await new Promise((r) => setTimeout(r, 250)); if (A.frameCount === last) quiet += 250; else { quiet = 0; last = A.frameCount; } }
  const f0 = A.frameCount; await new Promise((r) => setTimeout(r, 2500)); const still = A.frameCount - f0;
  const items = A.contextMenu && A.contextMenu.itemsFor ? A.contextMenu.itemsFor("gas-cyl-1").map((i) => i.id) : [];
  const tools = window.reteBuildingTools ? window.reteBuildingTools.list().map((t) => t.name) : [];
  A.gas.setBurner(1, "off");
  return { still, items, tools: ["get_gas_state", "set_burner", "replace_cylinder", "set_hood", "get_rain_state"].filter((n) => tools.includes(n)) };
});
notes.idle = idle.still;
check(idle.still === 0, "an idle page renders nothing with a lit burner and the animation off: " + idle.still + " frames in 2.5 s");
check(idle.items.includes("act:replace"), "the context menu of a cylinder offers the exchange: " + JSON.stringify(idle.items));
check(idle.tools.length === 5, "the WebMCP tools get_gas_state, set_burner, replace_cylinder, set_hood, get_rain_state are registered: " + JSON.stringify(idle.tools));
check(errs.length === 0, "no page errors (English): " + JSON.stringify(errs.slice(0, 5)));

// ---- 7. Spanish and German: no untranslated text in what this module says ----
for (const lang of ["es", "de"]) {
  const L = await openPage({ lang });
  const r = await L.ev(async () => {
    const A = window.reteBuilding, I = await import("/building/i18n.js");
    A.gas.setBurner(1, "high"); A.gas.setBurner(2, "medium"); A.hood.set("stage-2"); A.gas.leak(0); A.gas.testDetector(true); A.gas.testDetector(false);
    A.weather.setScenario({ rain: 4 }); A.rain.step(1, 4); A.rain.waterGarden(10); A.weather.setScenario({ rain: null });
    A.statevars.setValue("gas-cylinder-content", "gas-cyl-1", 0.52, { source: "test" }); A.sun.set({ time: 14 });
    try { A.roofWindow.hand("cleaning"); A.roofWindow.hand("closed"); A.roofWindow.set("wide"); } catch { /* the refusals are texts too */ }
    A.thingActions("gas-cyl-1"); A.thingActions("gas-detector"); A.thingActions("cooker-hood");
    const X = await import("/building/examples.js"); const ex = X.catalogue({ t: I.t, lang: I.lang }).filter((e) => e.category === "gas").length; X.CATEGORIES.forEach((c) => I.t(c.title)); Object.values(X.CATEGORY_NOTES).forEach((s) => I.t(s));
    await A.shell.openTab("energy"); await new Promise((q) => setTimeout(q, 1200));
    return { lang: I.lang, missing: [...I.missing], examples: ex, card: !!document.getElementById("enGas"), rain: A.rain.state().litresPerMm };
  });
  notes[lang] = { missing: r.missing.length, examples: r.examples };
  check(r.lang === lang && r.missing.length === 0 && r.examples === 12 && r.card, `${lang}: this module's messages, actions, examples, categories and the Energy tab's propane line ask for no untranslated text: ` + JSON.stringify([r.missing.slice(0, 10), r.examples, r.card]));
  check(L.errs.length === 0, `no page errors (${lang}): ` + JSON.stringify(L.errs.slice(0, 5)));
  await L.page.context().close();
}

console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
