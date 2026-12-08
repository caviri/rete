// The house water reservoir of the FZK-Haus (docs/building/reservoir.js, fixtures-reservoir.js, systems.js held(); data 2026-12-07 `reservoir`): DESIGNED, simulated with typical values.
// What it checks: every node of the set is drawn where the data says (the box of the node, within 4 cm); the data's sizing arithmetic (4 persons x 125 l x 2 days = 1000 l = pi r^2 h)
// and both supply paths to valve-main (the set, the bypass) reach every cold fixture, in the DATA (a walk on feeds with either path alone) and in the PAGE's live state: at rest
// (the set in service, the bypass closed) and with the bypass open and the set's two isolating valves closed; a closed valve blocks, both paths closed = no water. The mains cut
// (valve-curb closed): the house keeps its water from the tank, the level falls on the page clock by the data's demand (peak with a tap open: 3 m3/h, so 1000 l last 20 min), at
// 0 the pump runs dry and its protection trips it after 10 s, then the fixtures have no water; the pump is switched off to reset it, the mains come back, the float valve fills the tank
// at 1.5 m3/h. The scenario water-curb-closed still lists exactly what the data says (the page's reserve does not change it). The pump's states are operable, the valves too, the
// water gauge reads level, flow and pressure on the tank, pump and switch, the state variables follow, reset restores the defaults. The Services panel lists the system and has its
// block, the inspector's card has the sizing arithmetic with the 'designed' and 'typical' labels, search finds the set, the WebMCP tools answer. Spanish and German: every string.
// Draw calls: measured with and without the reservoir layer. No page error.
// Needs FZK_SYSTEMS_DIR (and FZK_LAND_DIR) as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_reservoir.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, FZK_ARGS, DRAW_CALL_BUDGET } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();
const J = (o) => JSON.stringify(o);
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const src = (f) => readFileSync(fileURLToPath(new URL("../../../docs/building/" + f, import.meta.url)), "utf8");

const COLD = ["sink-kitchen", "dishwasher", "wc", "basin-bad", "shower-bad", "washing-machine", "tap-outdoor", "dhw-tank", "heating-fill"];

const main = async () => {
  const data = await readSystemsJson(), R = data.reservoir;
  const node = (id) => data.nodes.find((n) => n.id === id);
  // ---- the data
  check(R && R.version === 1 && R.designed === true && R.system === "reservoir" && R.nodes.length === 12 && R.runs.length === 13, "the data has the reservoir section: " + J(R && [R.version, R.designed, R.nodes && R.nodes.length, R.runs && R.runs.length]));
  const Z = R.sizing;
  check(Z.persons * Z.litresPerPersonDay === Z.demandLPerDay && Z.demandLPerDay * Z.autonomyDays === Z.usableVolumeL && near(Math.PI * (Z.tankInsideDiameterM / 2) ** 2 * Z.usableHeightM * 1000, Z.usableVolumeL, Z.toleranceL), "sizing: 4 x 125 = 500 l per day, x 2 days = 1000 l = pi r^2 h within " + Z.toleranceL + " l: " + J([Z.persons, Z.litresPerPersonDay, Z.demandLPerDay, Z.usableVolumeL, Z.usableHeightM]));
  const feeds = data.feeds, kids = new Map(); for (const [a, b] of feeds) (kids.get(a) || kids.set(a, []).get(a)).push(b);
  const reach = (from, skip) => { const seen = new Set([from]), q = [from]; while (q.length) { const x = q.shift(); for (const c of kids.get(x) || []) if (!seen.has(c) && !skip.has(c)) { seen.add(c); q.push(c); } } return seen; };
  const both = reach("water-main", new Set()), setOnly = reach("water-main", new Set(["res-bypass-valve"])), bypassOnly = reach("water-main", new Set(["res-isolate-in", "res-isolate-out"]));
  check(COLD.every((id) => both.has(id) && setOnly.has(id) && bypassOnly.has(id)), "in the data every cold fixture is fed from water-main through the set alone and through the bypass alone: " + J(COLD.filter((id) => !(both.has(id) && setOnly.has(id) && bypassOnly.has(id)))));
  check(!feeds.some(([a, b]) => a === "water-meter" && b === "valve-main") && feeds.filter(([, b]) => b === "valve-main").map((f) => f[0]).sort().join() === "res-bypass-valve,res-isolate-out", "the old feed water-meter -> valve-main is gone; valve-main has the two feeders: " + J(feeds.filter(([, b]) => b === "valve-main")));
  const anyOf = data.rules.find((r) => r.id === "rule-water-set-or-bypass");
  check(anyOf && anyOf.kind === "supply-any-of" && anyOf.node === "valve-main" && anyOf.alternatives.join() === "res-isolate-out,res-bypass-valve", "rule-water-set-or-bypass is a supply-any-of on valve-main with the two paths");
  check(node("res-bypass-valve").state === "closed" && node("res-isolate-in").state === "open" && node("res-isolate-out").state === "open" && node("res-pump").state === "off" && node("res-bypass-valve").storey === 0 && R.nodes.every((id) => node(id)), "the rest states: bypass closed, the set's valves open, the pump off");
  // ---- the sources: every string of the page's reservoir code has Spanish and German
  const pack = (await import(fileURLToPath(new URL("../../../docs/building/i18n/reservoir.js", import.meta.url)).replace(/^([A-Za-z]):/, "file:///$1:").replace(/\\/g, "/"))).default;
  const keys = new Set(); for (const f of ["reservoir.js"]) { const s = src(f); let m; const re = /\bt\(\s*'((?:[^'\\]|\\.)*)'/g; while ((m = re.exec(s))) keys.add(m[1].replace(/\\'/g, "'")); const re2 = /\? '((?:[^'\\]|\\.)*)' : '((?:[^'\\]|\\.)*)'/g; while ((m = re2.exec(s))) { keys.add(m[1]); keys.add(m[2]); } }
  const exKeys = [...src("examples.js").matchAll(/add\('water', '(reservoir-sizing|reservoir-set|meter-feeds)', t\('((?:[^'\\]|\\.)*)'\), t\('((?:[^'\\]|\\.)*)'\)/g)].flatMap((m) => [m[2], m[3]]);
  const noTr = (l) => [...keys, ...exKeys].filter((k) => /[A-Za-z]{3}/.test(k) && !/^( class=| selected)/.test(k) && !["open", "bypass", "set", "closed", "none"].includes(k) && k !== "simulated" && k !== "flow" && k !== "no flow" && !pack[l][k.replace(/\\'/g, "'")]);
  check(noTr("es").length === 0 && noTr("de").length === 0, "every t() string of reservoir.js and the three examples is in the Spanish and the German pack: " + J([noTr("es").slice(0, 4), noTr("de").slice(0, 4)]));
  check(/'reservoir'/.test(src("i18n.js")) && /installReservoir/.test(src("fixtures.js")) && /initReservoir/.test(src("main.js")), "the pack, the drawings and the module are registered");

  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    const page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|GPU stall|WebGL|swiftshader/i.test(m.text())) errs.push(m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.reservoir && window.reteBuilding.svc, null, { timeout: 290000 });
    await page.evaluate(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 9 }); });
    await page.waitForTimeout(500);
    return { page, errs };
  };
  const { page, errs } = await open("");
  const ev = (f, arg) => page.evaluate(f, arg);
  const live = (ids) => ev((ids) => ids.map((id) => [id, window.reteBuilding.svc.isLive(id)]), ids);
  const allLive = async (ids) => (await live(ids)).filter(([, l]) => !l).map(([id]) => id);

  // ---- drawn where the data says
  const drawn = await ev((R) => {
    const a = window.reteBuilding, out = [], THREE = a.THREE || null;
    for (const id of R.nodes) {
      const t = a.svc.thingFor(id); if (!t) { out.push({ id, error: "no thing" }); continue; }
      const n = t.d, b = n.box, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]; let meshes = 0;
      t.obj.updateWorldMatrix(true, true);
      for (const m of t.meshes) {
        if (m.userData.dynamic || (m.userData.mats && m.userData.rotates)) continue;
        const g = m.geometry; if (!g) continue; g.computeBoundingBox(); const bb = g.boundingBox, M = m.matrixWorld;
        for (const x of [bb.min.x, bb.max.x]) for (const y of [bb.min.y, bb.max.y]) for (const z of [bb.min.z, bb.max.z]) { const e = M.elements, X = e[0] * x + e[4] * y + e[8] * z + e[12], Y = e[1] * x + e[5] * y + e[9] * z + e[13], Z = e[2] * x + e[6] * y + e[10] * z + e[14]; lo[0] = Math.min(lo[0], X); lo[1] = Math.min(lo[1], Y); lo[2] = Math.min(lo[2], Z); hi[0] = Math.max(hi[0], X); hi[1] = Math.max(hi[1], Y); hi[2] = Math.max(hi[2], Z); }
        meshes++;
      }
      out.push({ id, type: n.type, meshes, lo, hi, box: b, obj: t.obj.position.toArray(), p: n.p });
    }
    return out;
  }, R);
  const bad = drawn.filter((d) => d.error || !d.meshes || [0, 1, 2].some((i) => d.lo[i] < d.box[i] - 0.04 || d.hi[i] > d.box[i + 3] + 0.04 || Math.abs((d.lo[i] + d.hi[i]) / 2 - (d.box[i] + d.box[i + 3]) / 2) > 0.06));
  notes.drawn = drawn.map((d) => d.id + ":" + d.meshes);
  check(drawn.length === 12 && bad.length === 0, "every node of the set is drawn inside its box (within 4 cm) and centred on it: " + J(bad.map((d) => [d.id, d.lo && d.lo.map((v) => +v.toFixed(3)), d.hi && d.hi.map((v) => +v.toFixed(3)), d.box])));

  // ---- at rest
  const R0 = await ev(() => {
    const a = window.reteBuilding, S = a.reservoir, s = S.state(), th = (id) => a.svc.thingFor(id);
    return { s, lvl: a.statevars.getValue("res-level", "res-tank"), flow: a.statevars.getValue("res-flow", "res-pump"), press: a.statevars.getValue("res-pressure", "res-pressure-switch"), states: ["res-isolate-in", "res-float-valve", "res-suction-valve", "res-pump", "res-isolate-out", "res-bypass-valve", "res-drain-cock"].map((id) => a.getState(id)),
      bypass: { live: th("res-bypass-valve").live, standby: !!th("res-bypass-valve").standby, marker: th("res-bypass-valve").marker.visible }, marks: a.svc.nodes.filter((n) => n.marker && n.marker.visible).map((n) => n.id) };
  });
  notes.rest = { state: R0.s, vars: [R0.lvl, R0.flow, R0.press] };
  check(R0.s.simulated && R0.s.designed && R0.s.level.litres === 1000 && R0.s.mains.live && R0.s.house.supplied && R0.s.house.servedBy === "set" && R0.s.pump.state === "off" && R0.s.pump.flowM3h === 0 && R0.s.valves.bypass === "closed" && R0.s.floatValve.state === "closed" && R0.s.pressure.bar === 4, "at rest: 1000 l, mains live, the set feeds the house, pump off, bypass closed, float valve closed, 4 bar: " + J(R0.s));
  check(R0.lvl === 1000 && R0.flow === 0 && R0.press === 4 && R0.states.join() === "open,closed,open,off,open,closed,closed", "the state variables read the model and the states are the data's: " + J([R0.lvl, R0.flow, R0.press, R0.states]));
  check((await allLive([...COLD, "valve-main", "water-meter", ...R.nodes.filter((id) => id !== "res-bypass-valve" && id !== "res-drain-cock")])).length === 0, "at rest (the set in service) valve-main, every cold fixture and every node of the set (but the two valves that rest closed on purpose) are live: " + J(await allLive([...COLD, "valve-main", ...R.nodes.filter((id) => id !== "res-bypass-valve" && id !== "res-drain-cock")])));
  check(R0.bypass.live === false && R0.bypass.standby === true && R0.bypass.marker === false && !R0.marks.some((id) => R.nodes.includes(id) || COLD.includes(id)), "the bypass valve at rest is not live but STANDBY (no red cross), nothing of the set or of the cold fixtures is marked: " + J([R0.bypass, R0.marks.filter((id) => /^res-/.test(id))]));

  // ---- the bypass: the house runs on the mains, the set is out of service
  const B1 = await ev(() => {
    const a = window.reteBuilding, set = (id, s) => a.setState(id, s); const out = {};
    set("res-bypass-valve", "open"); set("res-isolate-in", "closed"); set("res-isolate-out", "closed");
    out.cfg = a.reservoir.state(); out.liveNow = ["valve-main", "sink-kitchen", "wc", "dhw-tank"].map((id) => a.svc.isLive(id)); out.outletLive = a.svc.isLive("res-isolate-out"); out.bypassLive = a.svc.isLive("res-bypass-valve");
    out.why = a.svc.thingFor("res-isolate-out").why && a.svc.thingFor("res-isolate-out").why.text;
    return out;
  });
  notes.bypass = { servedBy: B1.cfg.house.servedBy, outletWhy: B1.why };
  check(B1.cfg.house.supplied && B1.cfg.house.servedBy === "bypass" && B1.liveNow.every(Boolean) && B1.bypassLive && !B1.outletLive, "bypass open, set closed: the house is supplied by the bypass, the closed outlet valve blocks the set: " + J(B1));
  check((await allLive(COLD)).length === 0, "bypass configuration: every cold fixture is live: " + J(await allLive(COLD)));
  const B2 = await ev(() => { const a = window.reteBuilding; a.setState("res-bypass-valve", "closed"); return { servedBy: a.reservoir.state().house, live: ["valve-main", "sink-kitchen"].map((id) => a.svc.isLive(id)), why: a.svc.thingFor("valve-main").why && a.svc.thingFor("valve-main").why.text }; });
  check(B2.live.every((l) => !l) && B2.servedBy.servedBy === "none" && B2.servedBy.supplied === false, "both paths closed: valve-main and the fixtures have no water: " + J(B2));
  const B3 = await ev(() => { const a = window.reteBuilding; a.setState("res-bypass-valve", "open"); a.setState("res-isolate-in", "open"); a.setState("res-isolate-out", "open"); const s = a.reservoir.state(); a.setState("res-bypass-valve", "closed"); return { s: s.house, live: a.svc.isLive("valve-main") }; });
  check(B3.live && B3.s.supplied, "bypass AND set open: valve-main live (either path is enough): " + J(B3));
  check((await allLive([...COLD, "valve-main", "res-tank", "res-pump", "res-isolate-out"])).length === 0, "back to rest: everything live again");
  const Q = await ev(async () => {
    const a = window.reteBuilding, X = await import("/building/examples.js"), Qm = await import("/building/queries.js"), ids = ["sink-kitchen", "dishwasher", "wc", "basin-bad", "shower-bad", "washing-machine", "tap-outdoor", "dhw-tank", "heating-fill"];
    const r = await Qm.runSparql(X.withPrefixes(`SELECT ?x WHERE { s:water-main brick:feeds+ ?x }`), null, { quiet: true }), r2 = await Qm.runSparql(X.withPrefixes(`SELECT ?x WHERE { s:water-meter brick:feeds+ ?x }`), null, { quiet: true });
    const have = (rows) => new Set(rows.map((row) => String(Object.values(row)[0]).split("/").pop().replace(/>$/, "")));
    const A = have(r.rows), Bs = have(r2.rows);
    const ex = {}; for (const id of ["reservoir-sizing", "reservoir-set", "meter-feeds"]) { const e = a.examples.find((x) => x.id === "water." + id); ex[id] = e ? await Qm.runSparql(X.withPrefixes(e.query), null, { quiet: true }).then((q) => q.rows.length).catch((er) => "error " + er.message) : "missing"; }
    return { fromMain: ids.filter((i) => !A.has(i)), fromMeter: ids.filter((i) => !Bs.has(i)), viaSet: ["res-tank", "res-pump", "res-vessel", "res-bypass-valve", "valve-main"].filter((i) => !Bs.has(i)), ex };
  });
  notes.sparql = Q;
  check(Q.fromMain.length === 0 && Q.fromMeter.length === 0 && Q.viaSet.length === 0, "SPARQL brick:feeds+ from water-main and from water-meter still reaches every cold fixture, the set and the bypass: " + J(Q));
  check(Q.ex["reservoir-sizing"] === 1 && Q.ex["reservoir-set"] >= 10 && Q.ex["meter-feeds"] >= 6, "the three reservoir examples run: " + J(Q.ex));

  // ---- the pump and the valves are operable like the other devices
  const P1 = await ev(async () => {
    const a = window.reteBuilding, S = a.reservoir, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
    out.states = a.states("res-pump"); out.valveStates = a.states("res-bypass-valve"); out.float = a.states("res-float-valve");
    a.setState("res-pump", "on"); out.pokeOn = a.getState("res-pump"); S.run(1); out.afterRun = a.getState("res-pump");   // no demand: the pressure switch stops it at the next clock step
    a.toggleState("res-pump"); out.toggled = a.getState("res-pump"); S.run(1); out.toggledAfter = a.getState("res-pump");
    a.svc.setTap("sink-kitchen", true); await sleep(50); out.tapOn = { pump: a.getState("res-pump"), s: S.state() };
    a.setState("res-pump", "off"); out.manualOff = { pump: a.getState("res-pump"), press: S.state().pressure.bar, house: a.svc.isLive("sink-kitchen") }; a.setState("res-pump", "on"); out.backOn = a.getState("res-pump");
    a.setState("res-pump", "tripped"); out.steppedPast = a.getState("res-pump");   // a person cannot trip it: only the dry run does
    a.svc.setTap("sink-kitchen", false); await sleep(50); out.tapOff = a.getState("res-pump"); out.float2 = a.getState("res-float-valve");
    a.setState("res-float-valve", "open"); out.floatPoked = a.getState("res-float-valve"); S.run(1); out.floatAfter = a.getState("res-float-valve");   // automatic: a poke stands until the model moves (the clock), then the float decides
    a.toggleState("res-drain-cock"); out.cock = a.getState("res-drain-cock"); a.toggleState("res-drain-cock");
    return out;
  });
  notes.pump = P1;
  check(P1.states.join() === "off,on,tripped" && P1.valveStates.join() === "open,closed" && P1.float.join() === "closed,open", "states: pump off/on/tripped, valves open/closed, float valve closed/open: " + J([P1.states, P1.valveStates, P1.float]));
  check(P1.pokeOn === "on" && P1.afterRun === "off" && P1.toggled === "on" && P1.toggledAfter === "off", "a person's 'on' with no tap open: the pump is on, the pressure switch stops it at the next clock step (no demand): " + J([P1.pokeOn, P1.afterRun, P1.toggled, P1.toggledAfter]));
  check(P1.tapOn.pump === "on" && near(P1.tapOn.s.pump.flowM3h, 3, 0.01) && near(P1.tapOn.s.pressure.bar, 3.25, 0.01) && P1.tapOn.s.house.tapOpen, "a tap opened: the pump starts by the pressure switch, 3 m3/h, between 2.5 and 4 bar: " + J(P1.tapOn));
  check(P1.manualOff.pump === "off" && P1.manualOff.press === 0 && P1.manualOff.house === true && P1.backOn === "on" && P1.steppedPast === "off" && P1.tapOff === "off" && P1.float2 === "closed" && P1.floatPoked === "open" && P1.floatAfter === "closed" && P1.cock === "open", "switched off by a person with a tap running it stays off (no pressure), on again, a step past on switches it off, the tap closed stops it, the float valve is automatic, the drain cock opens: " + J([P1.manualOff, P1.backOn, P1.steppedPast, P1.tapOff, P1.float2, P1.floatPoked, P1.cock]));

  // ---- the water gauge: level, flow and pressure
  const G = await ev(() => {
    const a = window.reteBuilding, S = a.reservoir, g = (id) => S.gauge(id), out = {};
    out.tank = g("res-tank"); out.pump = g("res-pump"); out.sw = g("res-pressure-switch"); out.vessel = g("res-vessel"); out.valve = g("res-isolate-in"); out.pipe = g("pipe-res-supply"); out.byp = g("res-bypass-valve"); out.none = g("sink-kitchen");
    a.svc.setTap("sink-kitchen", true); out.suctionRun = g("pipe-res-suction-1"); out.returnRun = g("pipe-res-return"); out.fill = g("pipe-res-supply"); out.bypRun = g("pipe-c-meter-main"); a.svc.setTap("sink-kitchen", false);
    out.waterTest = ["res-tank", "res-pump", "pipe-res-supply", "res-isolate-in"].map((id) => { const t = a.svc.thingFor(id); return [id, t.system, /water/.test(t.system), !!(t.d.props && t.d.props.waterSystem)]; });
    return out;
  });
  notes.gauge = { tank: G.tank, pump: G.pump, sw: G.sw, supply: G.pipe };
  check(G.tank.value === 1000 && G.tank.unit === "l" && G.pump.unit === "m³/h" && G.pump.value === 0 && G.sw.unit === "bar" && G.sw.value === 4 && G.vessel.unit === "bar" && G.none === null && G.tank.lines.includes("simulated"), "the water gauge reads the level (l) on the tank, the flow (m3/h) on the pump, the pressure (bar) on the switch and vessel, nothing on a sink; it says simulated: " + J([G.tank, G.pump, G.sw]));
  check(G.suctionRun.value === 3 && G.returnRun.value === 3 && G.fill.value === 0 && G.bypRun.value === 0 && G.byp.big === "0" || G.byp.lines.includes("closed"), "a tap open: 3 m3/h in the suction and return pipes, none in the bypass and none in the filling line (the tank is full); the closed bypass valve reads closed: " + J([G.suctionRun, G.returnRun, G.fill, G.bypRun, G.byp]));
  check(G.waterTest.every(([id, sys, w, flag]) => sys === "reservoir" && !w && (flag || /^pipe-/.test(id))), "the system id `reservoir` does not say water; every node of the set carries props.waterSystem, which the gauge accepts: " + J(G.waterTest));
  const GT = await ev(async () => { const m = await import("/building/placed-tools.js"); return typeof m; }).catch(() => "none");
  void GT;

  // ---- the mains cut: the house keeps its water until the tank is empty, then the pump trips
  const C1 = await ev(async () => {
    const a = window.reteBuilding, S = a.reservoir, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = {}, fixtures = ["sink-kitchen", "dishwasher", "wc", "basin-bad", "shower-bad", "washing-machine", "tap-outdoor", "dhw-tank", "heating-fill"];
    const fl = () => fixtures.filter((id) => !a.svc.isLive(id));
    a.setState("valve-curb", "closed"); await sleep(50);
    out.cut = { mains: S.state().mains, supplied: S.state().house.supplied, dead: fl(), tank: a.svc.isLive("res-tank"), float: a.svc.isLive("res-float-valve"), msg: S.state().message, autonomy: S.state().autonomy };
    a.svc.setTap("sink-kitchen", true); await sleep(50);
    out.tap = { pump: a.getState("res-pump"), flow: S.state().pump.flowM3h, demand: S.state().house.demandLPerHour };
    S.run(10); out.t10 = { level: S.state().level.litres, var: a.statevars.getValue("res-level", "res-tank"), pump: a.getState("res-pump"), dead: fl(), flowVar: a.statevars.getValue("res-flow", "res-pump") };
    S.run(9); out.t19 = { level: S.state().level.litres, dead: fl(), pump: a.getState("res-pump") };
    S.step(1 / 60 + 1 / 3600);    // the last minute: the tank empties, the pump runs dry for a few seconds of the clock
    out.empty = { level: S.state().level.litres, pump: a.getState("res-pump"), dry: S.state().pump.dryRunning, dead: fl(), held: S.holds("res-tank") };
    S.step(4 / 3600); out.dry4 = { pump: a.getState("res-pump"), dead: fl().length };
    S.step(7 / 3600); out.tripped = { pump: a.getState("res-pump"), dead: fl(), tank: a.svc.isLive("res-tank"), why: a.svc.thingFor("sink-kitchen").why && a.svc.thingFor("sink-kitchen").why.text, marker: a.svc.thingFor("sink-kitchen").marker.visible, flow: S.state().pump.flowM3h, press: S.state().pressure.bar, msg: S.state().message };
    a.setState("res-pump", "on"); out.stillTripped = a.getState("res-pump");
    a.setState("res-pump", "off"); out.reset = a.getState("res-pump");
    a.svc.setTap("sink-kitchen", false); await sleep(30);
    a.setState("valve-curb", "open"); await sleep(50);
    out.back = { mains: S.state().mains.live, float: a.getState("res-float-valve"), dead: fl(), level: S.state().level.litres };
    S.run(20); out.fill20 = { level: S.state().level.litres, float: a.getState("res-float-valve") };
    S.run(30); out.full = { level: S.state().level.litres, float: a.getState("res-float-valve"), pump: a.getState("res-pump"), press: S.state().pressure.bar };
    return out;
  });
  notes.mainsCut = C1;
  check(C1.cut.mains.cut && C1.cut.supplied && C1.cut.dead.length === 0 && C1.cut.tank && !C1.cut.float && /reservoir/i.test(C1.cut.msg || "") && near(C1.cut.autonomy.hoursAtAverage, 48, 0.1) && near(C1.cut.autonomy.minutesAtPeak, 20, 0.1), "the mains cut (curb valve closed): the float valve is dead, the tank and every cold fixture stay live, a message says so, 1000 l = 48 h at the average = 20 min at the peak: " + J(C1.cut));
  check(C1.tap.pump === "on" && near(C1.tap.flow, 3, 0.01) && near(C1.tap.demand, 3000, 1), "a tap opened with the mains cut: the pump runs at the data's peak 3 m3/h: " + J(C1.tap));
  check(near(C1.t10.level, 500, 3) && C1.t10.var === Math.round(C1.t10.level) && C1.t10.dead.length === 0 && near(C1.t10.flowVar, 3, 0.01) && near(C1.t19.level, 50, 3) && C1.t19.dead.length === 0, "10 minutes of the clock: 1000 - 3000 l/h x 10 min = 500 l (the state variable follows), 19 minutes: 50 l, the house is still supplied: " + J([C1.t10, C1.t19]));
  check(C1.empty.level === 0 && C1.empty.pump === "on" && C1.empty.dry && C1.empty.dead.length === 0 && C1.empty.held && C1.dry4.pump === "on" && C1.dry4.dead === 0, "the tank empties: the pump starts dry, and for the first seconds the protection has not tripped yet (house still live): " + J([C1.empty, C1.dry4]));
  check(C1.tripped.pump === "tripped" && C1.tripped.dead.length === COLD.length && !C1.tripped.tank && /no water/.test(C1.tripped.why || "") && C1.tripped.marker === true && C1.tripped.flow === 0 && C1.tripped.press === 0 && /empty/.test(C1.tripped.msg || ""), "after 10 s of dry run the pump TRIPS and every cold fixture has no water (red cross, a reason that names the cut): " + J(C1.tripped));
  check(C1.stillTripped === "tripped" && C1.reset === "off", "a tripped pump cannot be switched on; off resets it: " + J([C1.stillTripped, C1.reset]));
  check(C1.back.mains && C1.back.float === "open" && C1.back.dead.length === 0 && C1.back.level === 0 && near(C1.fill20.level, 493, 3) && C1.fill20.float === "open" && C1.full.level === 1000 && C1.full.float === "closed" && C1.full.pump === "off" && C1.full.press === 4, "mains back: the float valve opens and fills 1.5 m3/h (1500 l/h less the average use of the house: 493 l in 20 min), closes at 1000 l: " + J([C1.back, C1.fill20, C1.full]));

  // ---- the scenario water-curb-closed keeps listing what the data says, the live state shows the reserve
  const SC = await ev(() => {
    const a = window.reteBuilding, r = a.svc.applyScenario("water-curb-closed"), sc = a.svc.scenarios.find((s) => s.id === "water-curb-closed");
    const out = { same: r.same, affected: r.affected.length, expected: sc.affected.length, resAffected: r.affected.filter((id) => /^res-/.test(id)).length, expectedRes: sc.affected.filter((id) => /^res-/.test(id)).length, houseLive: a.svc.isLive("valve-main"), tank: a.svc.isLive("res-tank"), mains: a.reservoir.state().mains.cut, level: a.reservoir.state().level.litres };
    a.svc.resetStates(); out.after = { curb: a.getState("valve-curb"), mains: a.reservoir.state().mains.live, suspended: a.reservoir.suspended() };
    return out;
  });
  notes.scenario = SC;
  check(SC.same && SC.affected === SC.expected && SC.resAffected === SC.expectedRes && SC.expectedRes >= 9 && SC.houseLive && SC.tank && SC.mains && SC.after.curb === "open" && SC.after.mains && !SC.after.suspended, "scenario water-curb-closed: the page's list equals the data's (" + SC.expected + ", " + SC.expectedRes + " of the set) while the house is live from the reserve; reset puts the curb valve back: " + J(SC));

  // ---- the model messages, reset
  const RS = await ev(() => {
    const a = window.reteBuilding, S = a.reservoir; S.setLevel(300); a.setState("res-bypass-valve", "open"); a.setState("res-isolate-out", "closed");
    const before = { level: S.state().level.litres, bypass: a.getState("res-bypass-valve") };
    a.reset("all"); return { before, after: { level: S.state().level.litres, bypass: a.getState("res-bypass-valve"), out: a.getState("res-isolate-out"), pump: a.getState("res-pump"), float: a.getState("res-float-valve"), live: a.svc.isLive("sink-kitchen") } };
  });
  check(RS.before.level === 300 && RS.before.bypass === "open" && RS.after.level === 1000 && RS.after.bypass === "closed" && RS.after.out === "open" && RS.after.pump === "off" && RS.after.float === "closed" && RS.after.live, "Reset everything restores the level, the valves and the states: " + J(RS));

  // ---- the page: the Services panel, the inspector, search, WebMCP
  const U = await ev(async () => {
    const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
    const sec = document.getElementById("resSection"); if (sec) sec.open = true; await sleep(150);
    out.panel = sec ? sec.textContent.replace(/\s+/g, " ") : null; out.inLayers = !!(sec && document.getElementById("layers") && document.getElementById("layers").contains(sec));
    out.layer = a.svc.layerState().find((l) => l.id === "reservoir" || l.id === "svc-reservoir") || null; out.layerIds = a.svc.layerState().map((l) => l.id);
    out.counts = a.svc.counts("reservoir");
    out.buttons = [...document.querySelectorAll("#resSection [data-res-toggle]")].map((b) => b.dataset.resToggle);
    document.querySelector("#resSection [data-res-toggle='res-bypass-valve']").click(); await sleep(100); out.clicked = a.getState("res-bypass-valve"); document.querySelector("#resSection [data-res-toggle='res-bypass-valve']").click(); await sleep(100);
    document.querySelector("#resSection [data-res-run='6']").click(); await sleep(150);
    out.search = a.svc.find({ text: "reservoir" }).map((t) => t.id).filter((id) => /^res-/.test(id));
    a.select("res-tank"); await sleep(400); const card = document.querySelector(".res-card[data-res='res-tank']"); out.tankCard = card ? card.textContent.replace(/\s+/g, " ") : null; out.sizingLis = card ? [...card.querySelectorAll(".res-sizing li")].map((l) => l.textContent) : [];
    a.select("res-pump"); await sleep(400); const pc = document.querySelector(".res-card[data-res='res-pump']"); out.pumpCard = pc ? pc.textContent.replace(/\s+/g, " ") : null;
    a.select("res-bypass-valve"); await sleep(400); const bc = document.querySelector(".res-card[data-res='res-bypass-valve']"); out.bypassCard = bc ? bc.textContent.replace(/\s+/g, " ") : null;
    out.hint = (document.getElementById("resHint") || {}).textContent;
    const T = window.reteBuildingTools; out.g = await T.call("get_reservoir", {}).catch((e) => ({ error: String(e.message || e) })); out.run = await T.call("run_reservoir", { minutes: 5 }).catch((e) => ({ error: String(e.message || e) }));
    out.setPump = await T.call("set_device_state", { id: "res-pump", state: "off" }).catch((e) => ({ error: String(e.message || e) }));
    out.names = Object.keys(T).slice(0, 3);
    return out;
  });
  notes.ui = { buttons: U.buttons, search: U.search.length, hint: U.hint };
  check(U.panel && /House water reservoir/.test(U.panel) && /1,?000 l/.test(U.panel) && U.inLayers && U.layer && U.layer.visible !== false && U.buttons.join() === "res-isolate-in,res-isolate-out,res-bypass-valve" && U.clicked === "open", "the Services panel lists the system `reservoir` as a layer and has the block with the level, the valve buttons (they operate the valves): " + J([U.layer, U.layerIds.slice(-4), U.buttons, U.clicked]));
  check(U.search.length >= 5 && U.search.includes("res-tank") && U.search.includes("res-pump"), "search finds the set: " + J(U.search));
  check(U.sizingLis.length === 3 && /4 persons x 125 l per person and day = 500 l per day/.test(U.sizingLis[0]) && /500 l per day x 2 days of autonomy = 1,?000 l usable/.test(U.sizingLis[1]) && /1\.273 m/.test(U.sizingLis[2]) && /Designed/.test(U.tankCard || "") && /(designed)/.test(U.tankCard || ""), "the tank's inspector card has the sizing arithmetic (persons x l/day x days) labelled designed: " + J([U.sizingLis, (U.tankCard || "").slice(0, 160)]));
  check(/typical/.test(U.pumpCard || "") && /0\.75 kW/.test(U.pumpCard || "") && /10 s/.test(U.pumpCard || "") && /closed at rest/.test(U.bypassCard || "") && /Bypass/.test(U.bypassCard || ""), "the pump's card says typical (0.75 kW, 3 m3/h at 40 m, 10 s protection), the bypass valve's card says what it is for: " + J([U.pumpCard, U.bypassCard]));
  check(U.g && U.g.simulated && U.g.designed && U.g.sizing && U.g.sizing.usableVolumeL === 1000 && Array.isArray(U.g.steps) && U.g.params && U.run && U.run.level && !U.run.error && U.setPump && !U.setPump.error, "WebMCP: get_reservoir (state, sizing, steps), run_reservoir, set_device_state on the pump: " + J([U.g && Object.keys(U.g).slice(0, 6), U.run && U.run.error, U.setPump]));

  // ---- the draw calls of the reservoir layer
  const DC = await ev(async () => {
    const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
    const calls = () => { a.renderNow(); return a.renderer.info.render.calls; };
    const layer = a.svc.layers.get("reservoir"); out.hasLayer = !!layer;
    await a.loadWalk(); a.walk.teleport(4.3, 2.6, { storey: -1, yaw: -1.4, pitch: 0 }); await sleep(400); out.where = a.walk.info();
    const x0 = a.svc.isXray(); a.svc.setXray(true); await sleep(300);
    layer.setVisible(true); await sleep(200); out.xrayOn = calls(); layer.setVisible(false); await sleep(200); out.xrayOff = calls(); layer.setVisible(true); await sleep(200);
    a.svc.setXray(x0); await sleep(200); out.inCellar = calls(); try { a.walk.stop && a.walk.stop(); } catch { /* not walking */ }
    out.def = calls(); out.tri = a.renderer.info.render.triangles;
    return out;
  });
  notes.drawCalls = DC;
  check(DC.hasLayer && DC.xrayOn - DC.xrayOff <= 8 && DC.def <= DRAW_CALL_BUDGET, `the reservoir layer adds at most 8 draw calls (x-ray, set shown / hidden: ${DC.xrayOn} / ${DC.xrayOff}) and the default view stays within ${DRAW_CALL_BUDGET}: ${DC.def}`);
  check(errs.length === 0, "no page errors: " + J(errs.slice(0, 4)));
  await page.context().close();

  // ---- Spanish and German
  for (const lang of ["es", "de"]) {
    const L = await open(lang);
    const X = await L.page.evaluate(async (lang) => {
      const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), I = await import("/building/i18n.js"), before = new Set(I.missing), out = {};
      const sec = document.getElementById("resSection"); if (sec) sec.open = true; await sleep(150); out.panel = sec ? sec.textContent.replace(/\s+/g, " ") : null;
      a.select("res-tank"); await sleep(400); const c = document.querySelector(".res-card[data-res='res-tank']"); out.card = c ? c.textContent.replace(/\s+/g, " ") : null;
      a.select("res-pump"); await sleep(400); const pc = document.querySelector(".res-card[data-res='res-pump']"); out.pumpCard = pc ? pc.textContent.replace(/\s+/g, " ") : null;
      a.reservoir.setLevel(500); a.setState("valve-curb", "closed"); await sleep(100); out.msg = a.reservoir.state().message; a.setState("valve-curb", "open"); a.reservoir.reset();
      out.hint = (document.getElementById("resHint") || {}).textContent; out.gauge = a.reservoir.gauge("res-tank").lines;
      out.name = a.svc.names.thing("res-tank"); out.sys = a.svc.names.system("reservoir");
      out.miss = [...I.missing].filter((k) => !before.has(k) && /reservoir|tank|pump|bypass|valve|mains|float|dry-run|pressure|sizing|designed|typical|persons|water/i.test(k));
      return out;
    }, lang);
    const W = { es: ["Depósito de agua de la casa", "Agua en el depósito", "Válvula del bypass", "Bomba de presión"], de: ["Hauswasserspeicher", "Wasser im Speicher", "Bypassventil", "Druckerhöhungspumpe"] }[lang];
    notes[lang] = { name: X.name, sys: X.sys, missing: X.miss };
    check(W.every((w) => (X.panel || "").includes(w)) && /4 (personas|Personen)/.test(X.card || "") && /(diseñad|Entworfen)/i.test(X.card || "") && /(típic|typisch)/i.test(X.pumpCard || "") && X.msg && !/The mains/.test(X.msg) && (X.gauge || []).some((l) => /1[.,\s]?000/.test(l) && /(útiles|nutzbar)/.test(l)), `${lang}: the block, the card, the message and the gauge are in the language: ` + J([X.panel && X.panel.slice(0, 160), X.card && X.card.slice(0, 160), X.msg, X.gauge]));
    check(X.name !== "House water reservoir: polyethylene vertical tank for potable water, 1.00 m inside diameter, 1.45 m high, 1000 l usable up to the overflow (designed: 4 persons x 125 l per person and day x 2 days)" && X.sys !== "House water reservoir (designed)", `${lang}: the names come from the data's labels in the language: ` + J([X.name, X.sys]));
    check(X.miss.length === 0, `${lang}: every sentence of the reservoir is translated (no missing key): ` + J(X.miss));
    check(L.errs.length === 0, `${lang}: no page errors: ` + J(L.errs.slice(0, 4)));
    await L.page.context().close();
  }

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
