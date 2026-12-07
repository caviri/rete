// The services layer and the thermal model of the FZK-Haus viewer (docs/building/systems*.js, thermal*.js):
// the layers register and toggle, every device has a part at its position, plates sit on their walls, a switch
// turns its lights on and off with real light, a tripped breaker takes everything downstream out and the page's
// set equals the scenario's list and the answer of the SPARQL query on the graph, a trace from a socket reaches
// the grid connection, the new WebMCP tools work, and the thermal day gives plausible numbers.
// Needs the network for the house (geometry, index, graph come from data.graphplaza.com) and the two systems files:
// with FZK_SYSTEMS_DIR set, the two R2 addresses are answered from that directory, otherwise the live R2 files are used.
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems node check_building_systems.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, DRAW_CALL_BUDGET, FZK_ARGS, SYSTEMS_NAME } from "./_fzk_data.mjs";
import { readFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const PORT = process.env.PGPORT || "8090";
const DIR = process.env.FZK_SYSTEMS_DIR || "";
const NAME = SYSTEMS_NAME;
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  const page = await ctx.newPage();
  const errs = [], bad = [], cons = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") cons.push(m.text().slice(0, 200)); });
  page.on("response", (r) => { if (r.status() >= 400) bad.push(r.status() + " " + r.url().slice(0, 120)); });
  await routeFzkData(page);
  await page.addInitScript(() => {
    window.__reg = [];
    Object.defineProperty(document, "modelContext", { value: { registerTool: (t, o) => { window.__reg.push({ name: t.name, exec: typeof t.execute === "function", signal: !!(o && o.signal) }); } } });
  });
  await page.goto(`http://localhost:${PORT}/building.html`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ev = (f, a) => page.evaluate(f, a);
  const call = (name, args) => page.evaluate(
    ([n, a]) => window.reteBuildingTools.call(n, a).then((v) => ({ v, bytes: JSON.stringify(v).length }), (e) => ({ err: String(e.message || e) })),
    [name, args || {}]);
  const hasSvc = await ev(() => !!window.reteBuilding.svc);
  check(hasSvc, "the services layer loaded (the systems files were served)");
  if (!hasSvc) { console.log(JSON.stringify({ verdict: "FAIL", fails }, null, 2)); await browser.close(); process.exit(1); }
  const data = await ev(() => { const d = window.reteBuilding.systems; return { nodes: d.nodes.length, runs: d.runs.length, systems: d.systems.map((s) => s.id), scenarios: d.scenarios.map((s) => ({ id: s.id, kind: s.kind || "supply", off: s.off, affected: s.affected, switchable: s.off.every((id) => { const t = window.reteBuilding.svc && window.reteBuilding.svc.thingFor(id); return !!(t && t.hasState); }) })) }; });

  // ---- WebMCP: the registered list is the union of the page's tool arrays; every tool has execute, a schema and a signal
  const want = ["list_systems", "set_system_visibility", "list_devices", "get_device", "set_device_state", "trace_supply", "list_scenarios", "apply_scenario", "reset_states", "set_xray", "get_site", "set_site", "get_thermal_model", "run_thermal_day", "get_window_sun"];
  const reg = await ev(async () => {
    const app = window.reteBuilding, W = await import("/building/webmcp.js");
    const arrays = { house: W.buildingTools(), shell: W.shellTools(), services: app.svc ? W.systemsTools() : [], perf: W.perfTools() };
    try { arrays.viewport = (await import("/building/webmcp-viewport.js")).viewportTools(app); } catch (e) { arrays.viewport = []; }
    try { arrays.features = (await import("/building/webmcp-features.js")).featureTools(); } catch (e) { arrays.features = []; }
    try { const M = await import("/building/webmcp-modules.js"); arrays.modules = M.moduleTools(); arrays.delegated = await M.delegatedTools(); } catch (e) { arrays.modules = []; arrays.delegated = []; }   // photos, session, pool, land, placed instruments, signals, year overview
    const names = Object.values(arrays).flat().map((t) => t.name);
    return { reg: window.__reg, ann: window.reteWebMCP, listed: window.reteBuildingTools.list().map((t) => t.name), expected: names, schemas: window.reteBuildingTools.list().every((t) => t.inputSchema && t.inputSchema.type === "object" && typeof t.description === "string" && t.description.length > 10) };
  });
  const regNames = reg.reg.map((t) => t.name);
  check(reg.ann.supported && reg.expected.length >= 30 && regNames.length === reg.expected.length && new Set(regNames).size === regNames.length && reg.expected.every((n) => regNames.includes(n) && reg.listed.includes(n)) && reg.listed.length === reg.expected.length, `the registered tools are exactly the union of the page's tool arrays (${reg.expected.length} expected, ${regNames.length} registered, ${reg.listed.length} listed)`);
  check(reg.reg.every((t) => t.exec && t.signal) && reg.schemas, "every registered tool has execute, an AbortSignal, an object schema and a description");
  check(want.every((n) => regNames.includes(n)), "the services tools are among them");

  // ---- layers
  const lay = await ev(() => { const a = window.reteBuilding, s = a.svc; return { rows: document.querySelectorAll("#layers .sys").length, state: s.layerState().map((l) => [l.id, l.visible, l.nodes + l.runs]), title: /Building services/.test(document.getElementById("layersSec").textContent), note: /not part of the original IFC/.test(document.getElementById("layers").textContent) }; });
  check(lay.rows >= 10, "a toggle row per system: " + lay.rows);
  check(lay.state.length === data.systems.length && lay.state.filter((l) => !l[1]).map((l) => l[0]).join() === "structure" && lay.title && lay.note, "layers: every system on except structure, title and the 'not part of the IFC' note: " + JSON.stringify(lay.state.map((l) => l[0] + ":" + l[1])));
  check(lay.state.reduce((n, l) => n + l[2], 0) === data.nodes + data.runs, "layer counts add up to nodes + runs");
  let r = await call("set_system_visibility", { system: "electrical", visible: true });
  check(r.v && r.v.layers.find((l) => l.id === "electrical").visible === true && await ev(() => window.reteBuilding.svc.sysGroup.get("electrical").visible), "set_system_visibility shows a layer");
  await ev(() => document.getElementById("svcNone").click());
  check(await ev(() => window.reteBuilding.svc.layerState().every((l) => !l.visible)), "the None button hides every layer");
  await ev(() => document.getElementById("svcAll").click());
  check(await ev(() => window.reteBuilding.svc.layerState().every((l) => l.visible)), "the All button shows every layer");
  await ev(() => { const cb = document.querySelector("#layers label.sys input"); cb.click(); cb.click(); });
  r = await call("set_system_visibility", { system: "nope", visible: true });
  check(!!r.err, "set_system_visibility refuses an unknown system");
  await call("set_system_visibility", { system: "all", visible: false }); await call("set_system_visibility", { system: "lighting", visible: true });

  // ---- parts at their positions, plates on their walls
  const geo = await ev(async () => {
    const a = window.reteBuilding, s = a.svc, out = { missing: [], far: [], noPick: 0, meshes: 0, plates: 0, offWall: [], moved: s.report.shifted.length };
    const THREE = await import("three");
    const walls = []; a.nodeByGuid.forEach((n, g) => { if (n.c === "IfcWallStandardCase") { const o = a.meshByGuid.get(g); if (o) walls.push(o); } });
    if (a.basement) { a.basement.show(true); for (const k of ["interior", "outside"]) if (a.basement.objects[k]) { a.basement.objects[k].updateWorldMatrix(true, false); walls.push(a.basement.objects[k]); } }   // the plates of the designed cellar (2026-12-07) sit on the cellar's own walls: the interior is drawn (and met by a ray) only while the cellar is shown
    const ray = new THREE.Raycaster();
    for (const t of s.nodes) {
      const o = t.obj; if (!o || !t.meshes.length) { out.missing.push(t.id); continue; }
      out.meshes += t.meshes.length;
      o.updateWorldMatrix(true, true);
      const box = new THREE.Box3().setFromObject(o).expandByScalar(0.3), p = new THREE.Vector3(...t.d.p);
      if (!box.containsPoint(p)) out.far.push(t.id);
      if (!a.pickables.has(o)) out.noPick++;
      if (["socket", "switch", "data-outlet", "thermostat"].includes(t.d.type)) {
        out.plates++;
        const n = new THREE.Vector3(1, 0, 0).applyQuaternion(o.getWorldQuaternion(new THREE.Quaternion()));
        ray.set(o.position.clone().addScaledVector(n, 0.05), n.clone().negate()); ray.far = 0.2;
        const h = ray.intersectObjects(walls, true)[0];
        if (!h || h.distance > 0.05 + 0.02 + 1e-6) out.offWall.push(t.id + ":" + (h ? h.distance.toFixed(3) : "none"));
      }
    }
    for (const t of s.runs) if (!a.pickables.has(t.obj)) out.noPick++;
    if (a.basement) a.basement.show(null);
    return out;
  });
  check(!geo.missing.length && !geo.far.length && geo.noPick === 0, `every node has a part around its position and every node and run is pickable: ${JSON.stringify({ missing: geo.missing.slice(0, 4), far: geo.far.slice(0, 4), noPick: geo.noPick })}`);
  check(geo.plates >= 40 && geo.offWall.length === 0, `socket, switch, data outlet and thermostat plates sit on their wall (${geo.plates} plates): ${geo.offWall.slice(0, 5).join(" ")}`);
  check(geo.meshes > 300, "fixtures are built from primitives: " + geo.meshes + " meshes");

  // ---- a switch turns its light on and off, with real light
  const light = await ev(() => {
    const a = window.reteBuilding, s = a.svc, st = (id) => s.stateOf(s.thingFor(id));
    const rl = () => a.scene.children.find((o) => o.name === "svcLights").children.map((l) => l.intensity);
    const glow = (id) => Math.max(...a.lookOf(s.thingFor(id).dyn.lamp).emissive);
    const o = { before: [st("sw-kueche"), st("light-kueche-1"), glow("light-kueche-1"), Math.max(...rl())] };
    a.setState("sw-kueche", "on");
    o.on = [st("light-kueche-1"), st("spot-kueche-1"), st("spot-kueche-4"), glow("light-kueche-1"), glow("spot-kueche-2"), Math.max(...rl())];
    a.emit("interact", { id: "sw-kueche" });          // use in walk mode
    o.off = [st("sw-kueche"), st("light-kueche-1"), glow("light-kueche-1"), Math.max(...rl())];
    a.emit("interact", { id: "sw-kueche" });
    o.again = [st("sw-kueche"), st("light-kueche-1")];
    a.setState("sw-flur-a", "on");                    // a two-way switch: the other one follows
    o.twoWay = [st("sw-flur-b"), st("light-flur-1"), st("light-flur-2")];
    a.setState("sw-flur-b", "off");
    o.twoWay2 = [st("sw-flur-a"), st("light-flur-1")];
    a.setInteriorLights(false); o.allOff = [s.nodes.filter((t) => s.INDOOR_LIGHTS.has(t.d.type) && st(t.id) === "on").length, Math.max(...rl())];
    a.setInteriorLights(true); o.allOn = s.nodes.filter((t) => s.INDOOR_LIGHTS.has(t.d.type) && st(t.id) === "on").length;
    a.setInteriorLights(false);
    return o;
  });
  check(light.before[0] === "off" && light.before[2] === 0 && light.before[3] === 0, "lights start off: " + JSON.stringify(light.before));
  check(light.on[0] === "on" && light.on[1] === "on" && light.on[2] === "on" && light.on[3] > 1 && light.on[4] > 1 && light.on[5] > 1, "a switch turns on the lights it controls, they glow and the room gets a real light: " + JSON.stringify(light.on));
  check(light.off[0] === "off" && light.off[1] === "off" && light.off[2] === 0 && light.off[3] === 0 && light.again[0] === "on" && light.again[1] === "on", "use on a switch toggles the light: " + JSON.stringify([light.off, light.again]));
  check(light.twoWay.join() === "on,on,on" && light.twoWay2.join() === "off,off", "a two-way switch and its lights stay in step: " + JSON.stringify([light.twoWay, light.twoWay2]));
  check(light.allOff[0] === 0 && light.allOff[1] === 0 && light.allOn >= 20, "setInteriorLights drives the fixtures: " + JSON.stringify([light.allOff, light.allOn]));

  // ---- a breaker trips: the page, the scenario's list and the graph agree
  r = await call("list_scenarios");
  check(r.v && r.v.scenarios.length === data.scenarios.length, "list_scenarios: " + (r.v && r.v.scenarios.length));
  const kitchen = await ev(() => {
    const a = window.reteBuilding, s = a.svc, st = (id) => s.stateOf(s.thingFor(id)); a.setInteriorLights(true);
    const glowK = () => Math.max(...a.lookOf(s.thingFor("light-kueche-1").dyn.lamp).emissive);
    const before = [glowK(), s.isLive("light-kueche-1")];
    s.setState("cb-1", "off");           // C1 is the lighting circuit of the ground floor
    return { before, after: [glowK(), s.isLive("light-kueche-1"), s.why("light-kueche-1") && s.why("light-kueche-1").text, st("cb-1")], info: (() => { a.select("light-kueche-1"); return document.getElementById("info").textContent; })() };
  });
  check(kitchen.before[0] > 1 && kitchen.before[1] === true && kitchen.after[0] === 0 && kitchen.after[1] === false && /no power: breaker C1 is off/.test(kitchen.after[2] || "") && kitchen.after[3] === "off", "tripping C1 darkens the kitchen light and says why: " + JSON.stringify(kitchen.after));
  check(/not live/.test(kitchen.info) && /no power: breaker C1 is off/.test(kitchen.info), "the info panel says why a thing has no power");
  await ev(() => window.reteBuilding.svc.resetStates());
  // scenarios that switch off something with a state (a breaker, a valve); the structural ones remove walls and lintels, which the viewer does not model
  for (const s of data.scenarios.filter((x) => x.switchable)) {
    r = await call("apply_scenario", { id: s.id, run_query: true });
    const exp = new Set(s.affected), got = new Set(r.v ? Object.values(r.v.affectedByRoom).flat() : []);
    const full = r.v && !r.v.truncated;
    check(r.v && r.v.affectedCount === s.affected.length && r.v.sameAsStoredAnswer === true && (!full || (got.size === exp.size && [...exp].every((x) => got.has(x)))), `scenario ${s.id}: the page's set equals the stored list (${r.v && r.v.affectedCount} of ${s.affected.length}) ${r.err || ""}`);
    if (s.kind === "redundant-supply") check(r.v && r.v.graph && r.v.graph.approximate === true && r.v.graph.count >= s.affected.length && r.v.graph.modelCount === s.affected.length, `scenario ${s.id} (redundant supply, exact: false): the SPARQL query lists everything downstream (count above the 2 that change), the exact set is what changes over (${JSON.stringify(r.v && r.v.graph)})`);
    else if (s.kind === "structure") check(r.v && r.v.graph && r.v.graph.approximate === true && r.v.graph.sameSet === true && r.v.graph.modelCount === s.affected.length && r.v.graph.count >= s.affected.length, `scenario ${s.id} (structure): the SPARQL query is an approximation that contains the exact set (${JSON.stringify(r.v && r.v.graph)})`);   // a path rule: everything that bears on the removed element, the exact set is a subset
    else check(r.v && r.v.graph && r.v.graph.sameSet === true && r.v.graph.count === s.affected.length, `scenario ${s.id}: the SPARQL query on the graph gives the same set (${JSON.stringify(r.v && r.v.graph)})`);
  }
  check(await ev(() => /graph/i.test(document.getElementById("footer-title").textContent) && !!window.reteBuilding.results.get() && window.reteBuilding.graphSource.includes("fzk-haus-systems")), "the query ran on the combined graph and its table shows (Results tab)");
  r = await call("apply_scenario", { id: "nope" });
  check(!!r.err, "apply_scenario refuses an unknown scenario");
  await ev(() => window.reteBuilding.shell.openTab("scenarios"));   // the tab is built on its first open (scenario-view.js)
  await page.waitForSelector('.scen-btn[data-id="trip-rcd-2"]', { timeout: 20000 });
  await ev(() => document.querySelector('.scen-btn[data-id="trip-rcd-2"]').click());
  const rcd2 = data.scenarios.find((x) => x.id === "trip-rcd-2").affected.length;   // the data's count, not a number written here
  await page.waitForFunction((n) => new RegExp("Affected: " + n + " things").test(document.getElementById("scenOut").textContent), rcd2, { timeout: 20000 });
  check(await ev((n) => new RegExp("Affected: " + n + " things").test(document.getElementById("scenOut").textContent) && document.querySelectorAll("#scenGroups details").length >= 4, rcd2), "the scenario panel lists the affected things grouped by room");
  r = await call("reset_states");
  // everything is live again except what the DATA starts without supply: a thing whose default state is one the supply rule blocks on (the anemometer's plug connector starts `disconnected`) and what lies behind it
  const deadIds = await ev(() => { const d = window.reteBuilding.systems, block = d.rules.find((x) => x.id === "rule-supply").blockingStates, nodeById = new Map(d.nodes.map((n) => [n.id, n])), dead = new Set(); for (const sc of d.scenarios.filter((x) => (x.kind || "supply") === "supply")) { if (sc.off.length && sc.off.every((id) => { const n = nodeById.get(id); return n && !(window.reteBuilding.cutStates && n.type in window.reteBuilding.cutStates) && (block[n.type] || []).includes(n.state) && (d.states[n.type] || [])[0] !== n.state; })) { sc.affected.forEach((x) => dead.add(x)); sc.off.forEach((x) => dead.add(x)); } } return [...dead]; });   // a type that rests in its blocking state (the make-up air flap rests closed) is a load or a controller, not a gate
  // 2026-12-03: the pool's waste port rests CLOSED in the data (it opens in backwash, rinse and waste) and `rule-supply.normallyClosed` lists the branch behind it (the port, the tee, the gully and their runs): STANDBY at rest,
  // not dead. They have no flow (not live) but they are no failure, nothing is marked, and the house sewer connection, which the stack also feeds, is live. So the things that are dead at rest are EXACTLY what the data starts
  // without supply (the anemometer's plug and the sensor behind it), and the standby ones are exactly the rule's list.
  const nc = await ev(() => window.reteBuilding.systems.rules.find((x) => x.id === "rule-supply").normallyClosed);
  const rest0 = await ev(([dead, nc]) => {
    const A = window.reteBuilding, off = A.svc.nodes.filter((t) => !t.live && !t.standby).map((t) => t.id).sort(), sb = A.svc.nodes.filter((t) => t.standby).map((t) => t.id).sort(), sr = A.svc.runs.filter((t) => t.standby).map((t) => t.id);
    const red = A.svc.nodes.filter((t) => t.marker && t.marker.visible).map((t) => t.id), amber = A.svc.nodes.filter((t) => t.markerRest && t.markerRest.visible).map((t) => t.id).sort();
    return { off, sb, sr, red, amber, sewer: A.svc.thingFor("sewer-connection").live, deadLive: dead.some((id) => A.svc.thingFor(id).live), runsTouch: sr.every((id) => { const d = A.svc.thingFor(id).d; return [d.from, d.to].some((e) => A.svc.isStandby(e)); }) };
  }, [deadIds, nc]);
  notes.restState = rest0;
  const ncOwn = await ev(() => window.reteBuilding.systems.nodes.filter((n) => n.system === "reservoir" && n.props && n.props.normallyClosed).map((n) => n.id));   // 2026-12-07: the reservoir's bypass valve and drain cock rest closed on purpose too (props.normallyClosed): standby
  check(r.v && nc && JSON.stringify(rest0.off) === JSON.stringify([...deadIds].sort()) && !rest0.deadLive, "reset_states restores everything except what the data starts without supply, exactly (" + deadIds.join(",") + "): dead at rest " + JSON.stringify(rest0.off));
  check(nc && JSON.stringify(rest0.sb) === JSON.stringify([...new Set([...nc.nodes, ...ncOwn])].sort()) && nc.runs.every((id) => rest0.sr.includes(id)) && rest0.runsTouch && rest0.sewer === true, "the pool's waste branch (" + (nc && nc.nodes.join(",")) + " and their runs) is STANDBY at rest, the sewer connection is live: " + JSON.stringify([rest0.sb, rest0.sr, rest0.sewer]));
  check(rest0.red.length === 0 && JSON.stringify(rest0.amber) === JSON.stringify([...deadIds].sort()), "at rest no thing is marked as failed (no red cross); what the data leaves unplugged on purpose carries the amber standby mark: red " + JSON.stringify(rest0.red) + ", amber " + JSON.stringify(rest0.amber));

  // ---- trace
  const srcs = await ev(() => window.reteBuilding.systems.rules.find((x) => x.id === "rule-supply").sources);   // the sources of each system, from the data
  r = await call("trace_supply", { id: "sock-buero-1" });
  check(r.v && srcs.electrical.includes(r.v.source) && r.v.path[0].id === r.v.source && r.v.path.some((p) => /^rcd-/.test(p.id)) && r.v.path.some((p) => /^cb-/.test(p.id)) && r.v.path.at(-1).id === "sock-buero-1" && r.v.runs.length >= 1, "trace from a socket reaches the electrical source of the data (" + srcs.electrical + "): " + (r.v && r.v.text.slice(0, 160)));
  check(await ev(() => { const s = window.reteBuilding.svc; return s.tints.trace.size >= 5 && s.thingFor(s.lastTrace.runs[0]).tint != null; }), "the traced path and its cables are highlighted");
  r = await call("trace_supply", { id: "tap-outdoor" });
  check(r.v && srcs["water-cold"].includes(r.v.source), "trace of a tap reaches the cold-water source of the data (" + srcs["water-cold"] + "): " + (r.v && r.v.source));
  r = await call("trace_supply", { id: "no-such" });
  check(!!r.err, "trace_supply refuses an unknown id");
  await ev(() => window.reteBuilding.svc.clearTrace());
  const info = await ev(() => { const a = window.reteBuilding; a.select("sock-buero-1"); const b = [...document.querySelectorAll("#info button")].find((x) => /Trace to source/.test(x.textContent)); b.click(); return { traced: a.svc.lastTrace && a.svc.lastTrace.source, text: document.getElementById("info").textContent }; });
  check(srcs.electrical.includes(info.traced) && /Supply path/.test(info.text) && /Upstream/.test(info.text) && /Belongs to/i.test(info.text) && /Circuit/.test(info.text), "the info panel shows its supply path, what feeds it, its circuit and the trace button works");
  await ev(() => window.reteBuilding.svc.clearTrace());

  // ---- the new tools
  r = await call("list_systems");
  check(r.v && r.v.systems.length === data.systems.length && r.v.systems[0].sources, "list_systems");
  r = await call("list_devices", { system: "electrical", type: "socket", room: "Buero" });
  check(r.v && r.v.total === 5 && r.v.items.every((x) => x.type === "socket" && x.room === "Buero" && x.live === true), "list_devices filters by system, type and room: " + (r.v && r.v.total));
  r = await call("list_devices", { text: "breaker", limit: 5 });
  check(r.v && r.v.returned === 5 && r.v.total >= 19, "list_devices text and limit");
  r = await call("list_devices", { system: "nope" });
  check(!!r.err, "list_devices refuses an unknown system");
  r = await call("get_device", { id: "rcd-1" });
  const r2 = await call("get_device", { id: "cb-4" });
  check(r.v && r.v.state === "on" && r.v.allowed.join() === "on,off" && r.v.feeds.length >= 9 && r.v.fedBy.length >= 1 && r2.v && r2.v.groups.some((g) => g.kind === "circuit" && g.props.loadW > 0), "get_device: state, what it feeds, its circuit");
  r = await call("get_device", { id: "nope" });
  check(!!r.err, "get_device refuses an unknown id");
  r = await call("set_device_state", { id: "cb-4", state: "off" });
  check(r.v && r.v.state === "off" && r.v.notLiveNow > 5, "set_device_state trips a breaker: " + JSON.stringify(r.v && [r.v.state, r.v.notLiveNow]));
  r = await call("get_device", { id: "sock-wohnen-1" });
  check(r.v && r.v.live === false && /no power: breaker C4 is off/.test(r.v.why), "get_device says why: " + (r.v && r.v.why));
  r = await call("set_device_state", { id: "cb-4", state: "bogus" });
  check(!!r.err, "set_device_state refuses a bad state");
  r = await call("set_device_state", { id: "sock-wohnen-1", state: "on" });
  check(!!r.err, "a socket has no state to set");
  await call("reset_states");
  await ev(() => window.reteBuilding.clearResult());   // a shown query result dims the context, which is not x-ray
  r = await call("set_xray", { on: true });
  const xr = await ev(() => { const a = window.reteBuilding; const w = a.graph.nodes.find((n) => n.c === "IfcWallStandardCase"); let m; a.meshByGuid.get(w.n).traverse((o) => { if (o.isMesh && !m) m = o; }); return a.lookOf(m).alpha; });
  check(r.v && r.v.xray === true && xr < 0.2, "set_xray makes the walls translucent: " + xr);
  r = await call("set_xray", { isolate: "heating" });
  const iso = await ev(() => { const s = window.reteBuilding.svc; return [window.reteBuilding.lookOf(s.thingFor("sock-buero-1").meshes[0]).alpha, window.reteBuilding.lookOf(s.thingFor("loop-buero-1").meshes[0]).alpha, document.getElementById("isoSel").value]; });
  check(r.v && r.v.isolated === "heating" && iso[0] < 0.2 && iso[1] === 1 && iso[2] === "heating", "isolate fades the other systems: " + JSON.stringify(iso));
  r = await call("set_xray", { on: false, isolate: null });
  const xr2 = await ev(() => { const a = window.reteBuilding; const w = a.graph.nodes.find((n) => n.c === "IfcWallStandardCase"); let m; a.meshByGuid.get(w.n).traverse((o) => { if (o.isMesh && !m) m = o; }); return a.lookOf(m).alpha; });
  check(xr2 === 1 && r.v.isolated === null, "x-ray off restores the walls: " + xr2);
  r = await call("set_xray", { isolate: "nope" });
  check(!!r.err, "isolate refuses an unknown system");
  r = await call("get_site");
  check(r.v && Math.abs(r.v.northAzimuthDeg - 50) < 0.5 && Math.abs(r.v.latitude - 49.1) < 0.1, "get_site: " + JSON.stringify(r.v && [r.v.northAzimuthDeg, r.v.latitude]));
  r = await call("set_site", {});
  check(!!r.err, "set_site wants something to change");
  r = await call("get_thermal_model");
  check(r.v && r.v.zones.length === 7 && r.v.windows.length === 12 && r.v.constructions.length >= 5 && r.bytes < 18500 && r.v.surfacesPerRoom.length === 7, "get_thermal_model: " + (r.v && r.v.zones.length) + " zones, " + r.bytes + " bytes");

  // ---- speed: draw calls with every system on, stable memory, picking through the batches
  const speed = await ev(async () => {
    const A = window.reteBuilding, T = window.reteBuildingTools, snap = () => { A.renderNow(); const i = A.renderer.info; return [i.memory.geometries, i.memory.textures, i.programs.length]; };
    await T.call("set_system_visibility", { system: "all", visible: true }); A.renderNow();
    const all = { calls: A.renderer.info.render.calls, tris: A.renderer.info.render.triangles };
    await T.call("set_system_visibility", { system: "all", visible: false }); A.renderNow(); const none = A.renderer.info.render.calls;
    const base = snap(), rounds = [];
    for (let k = 0; k < 2; k++) { await T.call("set_system_visibility", { system: "all", visible: true }); const on = snap(); A.colourMode = null; A.setColourMode("class"); A.setColourMode("realistic"); await T.call("set_system_visibility", { system: "all", visible: false }); rounds.push([on, snap()]); }
    await T.call("set_system_visibility", { system: "lighting", visible: true });
    return { all, none, base, rounds };
  });
  check(speed.all.calls <= DRAW_CALL_BUDGET && speed.all.calls < speed.none + 60, "draw calls with every system on: " + speed.all.calls + " (the house alone " + speed.none + ", before the batches 865)");
  check(speed.rounds.every((r) => r[1][0] === speed.base[0] && r[1][1] === speed.base[1]) && speed.rounds[0][0][2] === speed.rounds[1][0][2], "geometries and textures return to the same counts after all layers and the colour mode were toggled twice: " + JSON.stringify(speed));
  await ev(() => window.reteBuilding.svc.setXray(true));
  const ids = await ev(() => { const s = window.reteBuilding.svc; return s.nodes.filter((t) => t.d.type === 'socket').slice(0, 6).map((t) => t.id); });
  const hits = [];
  for (const id of ids) {
    // the click before selected a socket and started the glide that frames it: on a fast renderer it runs on in the frames between this and the click and
    // turns the camera away (measured on the GPU: the wall behind was picked), so it is ended before the camera is placed
    const at = await ev(async (id) => { const A = window.reteBuilding; if (A.animateCam && A.animateCam.cancel) A.animateCam.cancel(); A.clearResult(); A.clearSelection(); await window.reteBuildingTools.call('set_system_visibility', { system: 'electrical', visible: true }); const t = A.svc.thingFor(id); const V = A.camera.position.constructor, Q = A.camera.quaternion.constructor; const n = new V(1, 0, 0).applyQuaternion(t.obj.getWorldQuaternion(new Q())), c = t.obj.getWorldPosition(new V()); A.camera.position.copy(c).addScaledVector(n, 0.45); A.controls.target.copy(c); A.camera.lookAt(c); A.controls.update(); A.renderNow(); const r = A.renderer.domElement.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, id);
    await page.mouse.click(at.x, at.y); await page.waitForTimeout(300);
    hits.push([id, await ev(() => { const s = window.reteBuilding.selectedInfo(); return s && s.id; })]);
  }
  check(ids.length >= 4 && hits.filter((h) => h[0] === h[1]).length >= Math.ceil(ids.length / 2), 'a click on a socket drawn from the batches selects that socket (the click goes to the proxies; a neighbour in the same line of sight can win): ' + JSON.stringify(hits));
  await ev(() => { window.reteBuilding.clearSelection(); window.reteBuilding.svc.setXray(false); });
  await call("set_system_visibility", { system: "all", visible: false }); await call("set_system_visibility", { system: "lighting", visible: true });

  // ---- the new node types: pre-wall, pendants, unknown types
  const nw = await ev(async () => {
    const A = window.reteBuilding, s = A.svc, pw = s.nodes.find((t) => t.d.type === "pre-wall"), o = {};
    o.prewall = !!pw; if (pw) { o.hidden = !pw.obj.parent.visible; await window.reteBuildingTools.call("set_system_visibility", { system: "water-cold", visible: true }); A.renderNow(); o.shownByColdWater = pw.obj.parent.visible; await window.reteBuildingTools.call("set_system_visibility", { system: "water-cold", visible: false }); A.renderNow(); }
    const pend = s.nodes.filter((t) => t.d.props && t.d.props.dropM); o.pendants = pend.length;
    if (pend[0]) { const b = new (A.houseBox.constructor)().setFromObject(pend[0].obj); o.cord = +(b.max.z - b.min.z).toFixed(2); o.drop = pend[0].d.props.dropM; }
    return o;
  });
  check(!nw.prewall || (nw.hidden && nw.shownByColdWater), "the pre-wall shows with the cold-water layer: " + JSON.stringify(nw));
  check(nw.pendants === 0 || nw.cord > nw.drop * 0.9, "a pendant has a cord of its drop length: " + JSON.stringify(nw));

  // ---- the sliding terrace door
  const sd = await ev(async () => {
    const A = window.reteBuilding, T = A.camera.position.constructor, B = A.houseBox.constructor, od = A.systems.openings.find((x) => x.label === "Terrassentuer");
    const n = A.graph.nodes.find((x) => x.l === "Terrassentuer"), g = A.meshByGuid.get(n.n), info = A.slidingInfo(n.n), out = { op: od && od.operation, travel: od && od.travel, slide: od && od.slide, has: !!info, panels: info ? info.panels.length : 0, movers: info ? info.panels.filter((p) => p.moving).length : 0 };
    const mv = () => { let b = null; g.traverse((o) => { if (o.isMesh && o.userData.part === "leaf0-0") b = new B().setFromObject(o); }); return b; };
    const fixed = () => { let b = new B(); g.traverse((o) => { if (o.isMesh && /^(frame|fixed)/.test(o.userData.part || "")) b.union(new B().setFromObject(o)); }); return b; };
    const a0 = mv(), f0 = fixed(); A.setState(n.n, "open", { instant: true }); const a1 = mv(), f1 = fixed();
    const d = a1.getCenter(new T()).sub(a0.getCenter(new T())); out.moved = d.toArray().map((v) => +v.toFixed(3)); out.fixedStill = f0.min.equals(f1.min) && f0.max.equals(f1.max);
    let rot = 0; g.traverse((o) => { rot += Math.abs(o.rotation.x) + Math.abs(o.rotation.y) + Math.abs(o.rotation.z); }); out.rotation = +rot.toFixed(4);
    A.setState(n.n, "closed", { instant: true });
    const w = (await A.loadWalk()), run = (x) => { w.teleport(x, -1.5, { storey: 0, yaw: 0 }); w.step(0, 3); return +w.info().y.toFixed(2); };
    out.closedThrough = run(5.35); out.fixedThrough = run(6.6);
    A.setState(n.n, "open", { instant: true }); out.openThrough = run(5.35); out.openFixedThrough = run(6.6);
    A.setState(n.n, "closed", { instant: true }); w.leave();
    return out;
  });
  check(sd.has && sd.op === "sliding" && sd.movers === sd.panels - 1 && Math.abs(sd.moved[0] - sd.travel * (sd.panels - 1) * Math.sign(sd.slide[0])) < 0.02 && Math.abs(sd.moved[1]) < 0.02 && Math.abs(sd.moved[2]) < 0.02 && sd.rotation === 0 && sd.fixedStill, "opening the terrace door slides every panel but the last along the data's direction (the first by travel x (panels - 1)), with no rotation, the frame and the last panel stay: " + JSON.stringify(sd));
  check(sd.closedThrough < 0.2 && sd.openThrough > 0.8 && sd.openFixedThrough < 0.2 && sd.fixedThrough < 0.2, "the walker passes the cleared part of the open sliding door and not the fixed panels or the closed door: " + JSON.stringify([sd.closedThrough, sd.openThrough, sd.fixedThrough, sd.openFixedThrough]));

  // ---- z-fighting with the services on: faces that share a plane have a rule, except what cannot be seen
  const zf = await ev(async () => { const A = window.reteBuilding; await window.reteBuildingTools.call("set_system_visibility", { system: "all", visible: true }); const r = await A.findCoplanar(); await window.reteBuildingTools.call("set_system_visibility", { system: "all", visible: false }); await window.reteBuildingTools.call("set_system_visibility", { system: "lighting", visible: true }); const area = r.unhandled.reduce((a, g) => a + g.area, 0); return { tri: r.triangles, groups: r.groups, unhandled: r.unhandled.slice(0, 5).map((g) => g.pair + " " + g.area), area: +area.toFixed(3) }; });
  check(zf.tri > 50000 && zf.area < 0.5, "with every system on the unhandled coplanar overlap is under half a square metre (touching appliances): " + JSON.stringify(zf));

  // ---- the sun and the physics
  const sky = await ev(() => { const a = window.reteBuilding, th = a.thermal, o = {}; for (const d of ["2026-06-21", "2026-12-21"]) { const el = a.sun.position({ date: d, time: a.sun.sunTimes(d).solarNoon }).elevation, c = th.clearSky(d, el); o[d] = { el, dni: c.dni, dhi: c.dhi }; } return o; });
  check(sky["2026-06-21"].dni > 850 && sky["2026-06-21"].dni < 950 && sky["2026-12-21"].dni > 500 && sky["2026-12-21"].dni < 760, `clear-sky direct normal irradiance at solar noon: ${Math.round(sky["2026-06-21"].dni)} W/m2 in June, ${Math.round(sky["2026-12-21"].dni)} in December`);
  await ev(() => window.reteBuilding.weather.setSource("off"));   // the thermal expectations below are for the monthly-climate model; with weather data they are in check_building_weather.mjs
  const day = async (a) => { const x = await call("run_thermal_day", a); return x.v || { err: x.err }; };
  const june = await day({ date: "2026-06-21", clearness: 1, heating: true });
  const dec = await day({ date: "2026-12-21", clearness: 1, heating: true });
  const finite = (d) => d.rooms.every((x) => [x.minC, x.maxC, x.solarGainKWh, x.heatingKWh, x.swingK].every(Number.isFinite));
  const juneOff = await day({ date: "2026-06-21", clearness: 1, heating: true, blinds: false, summerBypass: false, nightVentilation: false });
  const decOff = await day({ date: "2026-12-21", clearness: 1, heating: true, blinds: false, summerBypass: false, nightVentilation: false });
  const hi = (d) => Math.max(...d.rooms.map((x) => x.maxC));
  check(june.rooms && finite(june) && june.rooms.every((x) => x.minC > 18 && x.maxC < 30 && x.swingK < 6) && hi(june) >= 24 && hi(june) <= 28, "June with windows shut and the bypass, night ventilation and blinds on: the peak is 24 to 28 C: " + JSON.stringify(june.rooms && june.rooms.map((x) => [x.room, x.minC, x.maxC])));
  check(finite(juneOff) && hi(juneOff) > 30 && hi(juneOff) - hi(june) > 5, "with the three off the house is as hot as before: " + hi(juneOff) + " C against " + hi(june));
  check(Math.abs(hi(dec) - hi(decOff)) < 0.01 && Math.abs(dec.totals.heatingKWh - decOff.totals.heatingKWh) < 0.01, "December is the same with the summer measures on or off: " + dec.totals.heatingKWh + " kWh");
  await day({ date: "2026-06-21", clearness: 1 });   // the defaults again: the panel shows them
  check(june.options && june.options.summerBypass === true && june.options.nightVentilation === true && june.options.blinds === true && await ev(() => ["thBypass", "thNightVent", "thBlinds"].every((id) => document.getElementById(id) && document.getElementById(id).checked)), "the three options are in the Thermal panel, on by default: " + JSON.stringify([june.options, await ev(() => ["thBypass", "thNightVent", "thBlinds"].map((id) => document.getElementById(id) && document.getElementById(id).checked))]));
  check(dec.rooms && finite(dec) && dec.rooms.every((x) => x.minC > 15 && x.maxC < 28 && x.swingK < 4), "December temperatures are held near the set points: " + JSON.stringify(dec.rooms && dec.rooms.map((x) => [x.room, x.minC, x.maxC])));
  check(june.totals.solarKWh > dec.totals.solarKWh * 1.5 && june.totals.solarKWh > 15 && dec.totals.solarKWh > 3, `June solar gain through the windows exceeds December: ${june.totals.solarKWh} vs ${dec.totals.solarKWh} kWh`);
  check(dec.totals.heatingKWh > 15 && dec.totals.heatingKWh < 90 && june.totals.heatingKWh < 1, `winter heating energy per day is plausible: ${dec.totals.heatingKWh} kWh in December, ${june.totals.heatingKWh} in June`);
  check(june.runMs < 2000 && dec.runMs < 2000 && june.settled && dec.settled, `the thermal day runs in well under two seconds: ${june.runMs} ms, ${dec.runMs} ms`);
  const design = await day({ date: "2026-12-21", clearness: 0, outdoorMinC: -12, outdoorMaxC: -12, heating: true });
  const dkw = design.totals.heatingKWh / 24;
  check(dkw > 3.2 && dkw < 6.5, `at the design outdoor temperature of -12 C the heating needs ${dkw.toFixed(2)} kW on average (design load 4.82 kW, less the internal gains)`);
  check(dec.rooms.some((x) => x.sunOnRoom === "morning") && dec.rooms.some((x) => x.sunOnRoom === "afternoon"), "some rooms get the morning sun, others the afternoon sun: " + dec.rooms.map((x) => x.room + ":" + x.sunOnRoom).join(" "));
  const zs = await ev(async () => { const A = window.reteBuilding; await A.scenery.set({ on: true, treesShade: false }); const th = A.thermal; const w = th.windows[0]; th.invalidate(); const a = th.sunlit(w, A.sun.position({ date: "2026-06-21", time: 12 }).direction); const t = A.scenery.shadeTargets(); return { a, targets: t.length }; });
  check(zs.targets === 0, "the trees are not in the thermal ray casts unless 'trees shade the house' is on: " + JSON.stringify(zs));
  const ws = await call("get_window_sun", { time: "12:00", date: "2026-06-21" }), wn = await call("get_window_sun", { time: "01:00", date: "2026-06-21" });
  check(ws.v && ws.v.windows.length === 12 && ws.v.windows.some((w) => w.sunlitFraction > 0.5 && w.irradianceWm2 > 300) && wn.v.windows.every((w) => w.sunlitFraction === 0 && w.transmittedW === 0), "get_window_sun: lit at noon, dark at night");
  r = await call("get_window_sun", { window: "EG-Fenster-5", time: 11, date: "2026-06-21" });
  check(r.v && r.v.windows.length === 1 && r.v.windows[0].label === "EG-Fenster-5", "get_window_sun for one window");
  r = await call("get_window_sun", { window: "nope" });
  check(!!r.err, "get_window_sun refuses an unknown window");
  // what-ifs: true north, windows, ventilation, heat pump
  const peak = (d) => d.rooms.reduce((a, b) => (b.maxC > a.maxC ? b : a)).room;
  const baseJun = june, gainOf = (d) => d.rooms.map((x) => x.solarGainKWh);
  await call("set_site", { northAzimuthDeg: 230 });
  const turned = await day({ date: "2026-06-21", clearness: 1 }), decTurned = await day({ date: "2026-12-21", clearness: 1 });
  const moved = gainOf(dec).some((g, i) => Math.abs(g - gainOf(decTurned)[i]) > 0.25 * Math.max(g, 1)) || peak(dec) !== peak(decTurned);
  const sz = (d) => d.rooms.find((x) => x.room === "Schlafzimmer").solarGainKWh;
  check(moved && sz(decTurned) > 3 * sz(dec), `turning true north by 180 degrees moves the winter gains between rooms (the bedroom gets the sun): ${sz(dec)} -> ${sz(decTurned)} kWh, peak ${peak(dec)} -> ${peak(decTurned)}, ${JSON.stringify([gainOf(dec), gainOf(decTurned)])}`);
  check(turned.rooms.find((x) => x.room === "Wohnen").sunOnRoom !== baseJun.rooms.find((x) => x.room === "Wohnen").sunOnRoom, "...and the living room's sun moves from morning to afternoon: " + baseJun.rooms.find((x) => x.room === "Wohnen").sunOnRoom + " -> " + turned.rooms.find((x) => x.room === "Wohnen").sunOnRoom);
  await call("set_site", { northAzimuthDeg: 50 });
  const back = await day({ date: "2026-06-21", clearness: 1 });
  check(Math.abs(back.totals.solarKWh - june.totals.solarKWh) < 0.01, "north back at 50 degrees gives the first result again");
  await ev(() => { const a = window.reteBuilding; a.openables().forEach((o) => { if (o.kind === "window" && a.states(o.guid).includes("open")) a.setState(o.guid, "open", { instant: true }); }); });
  const opened = await day({ date: "2026-06-21", clearness: 1 });
  check(Math.max(...opened.rooms.map((x) => x.maxC)) < Math.max(...june.rooms.map((x) => x.maxC)) - 1.0, `open windows cool the rooms in June: ${Math.max(...june.rooms.map((x) => x.maxC))} -> ${Math.max(...opened.rooms.map((x) => x.maxC))}`);
  await call("reset_states");
  await call("set_device_state", { id: "hrv-unit", state: "off" });
  const noHrv = await day({ date: "2026-12-21", clearness: 1 });
  check(noHrv.ventilationHeatRecovery === false && noHrv.totals.heatingKWh > dec.totals.heatingKWh + 1, `closing the ventilation unit costs heat in winter: ${dec.totals.heatingKWh} -> ${noHrv.totals.heatingKWh} kWh`);
  await call("reset_states");
  await call("set_device_state", { id: "hp-outdoor", state: "off" });
  const noHp = await day({ date: "2026-12-21", clearness: 1 });
  check(noHp.totals.heatingKWh === 0 && Math.min(...noHp.rooms.map((x) => x.minC)) < Math.min(...dec.rooms.map((x) => x.minC)) - 1, `heat pump off in winter: no heating, rooms cool: ${Math.min(...dec.rooms.map((x) => x.minC))} -> ${Math.min(...noHp.rooms.map((x) => x.minC))}`);
  await call("reset_states");
  r = await call("run_thermal_day", { date: "2026-13-45" });
  check(!!r.err, "run_thermal_day refuses a bad date");

  // ---- the panel, the views, the export
  await day({ date: "2026-06-21", clearness: 1 });
  const ui = await ev(async () => {
    const a = window.reteBuilding, th = a.thermal;
    const o = { panel: !document.getElementById("thermalPanel").hidden, rows: document.querySelectorAll("#thTable tr[data-g]").length, canvas: document.getElementById("thChart").width > 100 };
    a.thermalUi.setSunView(true); a.sun.set({ time: 9 }); const m = a.thermalUi.sunFractions(); const morning = Object.values(m).filter((v) => v > 0).length;
    a.sun.set({ time: 17 }); const e = a.thermalUi.sunFractions(); const evening = Object.values(e).filter((v) => v > 0).length;
    o.sunViews = [morning, evening, JSON.stringify(Object.keys(m).filter((k) => m[k] > 0).sort()) !== JSON.stringify(Object.keys(e).filter((k) => e[k] > 0).sort())];
    a.thermalUi.setSunView(false);
    a.thermalUi.setTempView(true); a.sun.set({ time: 15 }); const c1 = a.thermalUi.view; o.temp = c1.temps;
    const col = (guid) => { let c = null; a.scene.traverse((x) => { if (x.userData && x.userData.room === guid && x.isMesh) c = x.material.color.getHexString(); }); return c; };
    o.tint = [...new Set(th.zones.map((z) => col(z.guid)))].length;
    a.thermalUi.setTempView(false);
    o.csv = th.csv().split("\n").length; o.csvHead = th.csv().split("\n")[0].slice(0, 60);
    return o;
  });
  check(ui.panel && ui.rows === 7 && ui.canvas, "the thermal panel shows a chart and a table row per room");
  check(ui.sunViews[0] > 0 && ui.sunViews[1] > 0 && ui.sunViews[2], "sun on windows: different windows are lit in the morning and the afternoon: " + JSON.stringify(ui.sunViews));
  check(ui.temp && ui.tint >= 3, "room temperatures tint the floors in 3D: " + ui.tint + " colours");
  check(ui.csv === 146 && /^time,hour,outdoor_C/.test(ui.csvHead), "CSV export has a row per step: " + ui.csv);
  r = await call("run_sparql", { query: "PREFIX sys: <https://w3id.org/rete/cad/sys#> PREFIX brick: <https://brickschema.org/schema/Brick#> SELECT (COUNT(?z) AS ?n) WHERE { ?z a sys:Zone }" });
  check(r.v && /^"7"/.test(r.v.rows[0].n), "run_sparql sees the combined graph (7 zones): " + JSON.stringify(r.v && r.v.rows));
  r = await call("list_examples");
  check(r.v && r.v.examples.length === await ev(() => window.reteBuilding.examples.length) && r.v.examples.length >= 60 && /brick/.test(r.v.prefixes) && r.v.graph && r.v.graph.includes(NAME), "list_examples lists the whole catalogue (houses and services, by category) and names the combined graph: " + (r.v && r.v.examples.length));
  const ex = await ev(async () => {
    const out = {};
    for (const id of ["electrical.sockets-per-room", "electrical.load-vs-breaker", "electrical.kitchen-breaker", "electrical.rcd-protects", "thermal.south-windows", "thermal.surfaces-bathroom", "hvac.heat-load", "water.drain-to-sewer"]) {
      const k = window.reteBuilding.examples.findIndex((x) => x.id === id);
      document.querySelectorAll(".qbtn")[k].click();
      const label = window.reteBuilding.examples[k].label;
      await new Promise((res) => { let n = 0; const iv = setInterval(() => { n++; if (document.getElementById("footer-title").textContent === label && window.reteBuilding.results.get() && window.reteBuilding.results.get().label === label || n > 300) { clearInterval(iv); res(); } }, 100); });
      out[label] = [document.querySelectorAll("#results tbody tr").length, (window.reteBuilding.resultPicks || []).length, window.reteBuilding.svc.nodes.filter((t) => t.tint != null).length, window.reteBuilding.lastQueryInfo().matched];
    }
    return out;
  });
  // the fixtures the data says drain and whose drain reaches the sewer connection along the feeds (brick:feeds+): the cellar tank and the cellar floor drain drain into the sump, whose pump lifts it to the pool's waste line and so to the gully and the sewer connection (2026-12-05, second batch)
  const drainSources = await ev(() => { const S = window.reteBuilding.systems, adj = new Map(); for (const [a, b] of S.feeds) (adj.get(a) || adj.set(a, []).get(a)).push(b); const reach = (a) => { const seen = new Set(), st = [a]; while (st.length) for (const y of adj.get(st.pop()) || []) if (!seen.has(y)) { seen.add(y); st.push(y); } return seen; }; return new Set(S.drainsTo.filter(([, d]) => reach(d).has("sewer-connection")).map((x) => x[0])).size; });
  const circuits = await ev(() => window.reteBuilding.systems.groups.filter((g) => g.kind === "circuit").length);   // one breaker per circuit group of the data
  const exv = Object.values(ex);
  check(exv.length === 8 && exv.every((v) => v[0] > 0) && ex["Sockets per room"][0] === 8 && ex["Sockets per room"][3] === 7 && ex["Sockets per room"][1] === 1 && ex["Sockets per room"][1] + ex["Sockets per room"][3] === ex["Sockets per room"][0] /* every row lights up: the seven rooms of the house (matched) and, since the 2026-12-07 data, the one cellar room with the sockets of the pumps and the general ones (one pick) */ && ex["What the kitchen breaker feeds"][1] === 11 && ex["What the kitchen breaker feeds"][2] >= 8 && ex["Load per circuit against its breaker"][1] === circuits && ex["Fixtures that drain to the sewer"][1] === drainSources && ex["South-facing windows: area and g-value"][3] === 3, "the services queries run on the graph and highlight in 3D: " + JSON.stringify(ex));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  check(bad.length === 0, "no failed requests: " + bad.join(" | "));
  const conErr = cons.filter((c) => !/Failed to load resource/.test(c));
  check(conErr.length === 0, "no console errors: " + conErr.join(" | "));

  // ---- runs in the walls and the PV array on the roof
  const iw = await ev(() => {
    const a = window.reteBuilding, s = a.svc, out = {};
    a.clearSelection(); if (a.clearResult) a.clearResult(); s.clearTrace(); s.resetStates(); s.isolate(null); s.setXray(false); if (a.section) a.section.reset();   // nothing selected, traced, isolated or cut: the page as it opens
    const inside = s.runs.filter((t) => ["in-wall", "in-floor", "in-ceiling", "in-screed", "in-duct"].includes((t.d.props || {}).laying));   // the data's laying classes (2026-11-30): inside the house's fabric
    const surf = s.runs.filter((t) => t.d.props && ["overhead", "surface", "buried", "in-pit"].includes(t.d.props.laying) && !(t.d.props.laying === "buried" || t.d.props.laying === "in-pit"));
    out.n = inside.length; out.surfN = surf.length; out.hiddenDefault = inside.every((t) => !t.obj.visible); out.surfaceVisible = surf.every((t) => t.obj.visible);
    s.setXray(true); out.xray = inside.every((t) => t.obj.visible); s.setXray(false); out.back = inside.every((t) => !t.obj.visible);
    const r0 = inside[0]; s.setTint("select", [r0.id], () => 0); out.selected = r0.obj.visible; s.setTint("select", [], () => 0); out.cleared = !r0.obj.visible;
    const tr = s.showTrace("sock-buero-1"); out.traced = tr.runs.filter((id) => inside.includes(s.thingFor(id))).every((id) => s.thingFor(id).obj.visible) && tr.runs.length > 0; s.clearTrace(); out.traceCleared = inside.every((t) => !t.obj.visible);
    const pv = s.nodes.filter((t) => t.d.type === "pv-module"); out.pv = pv.length; out.pvOn = pv.every((t) => t.obj.visible); a.setVisibility({ roof: false }); out.pvOff = pv.every((t) => !t.obj.visible); a.setVisibility({ roof: true }); out.pvBack = pv.every((t) => t.obj.visible);
    return out;
  });
  check(iw.n > 50 && iw.hiddenDefault && iw.xray && iw.back && iw.selected && iw.cleared && iw.traced && iw.traceCleared && iw.surfN > 0 && iw.surfaceVisible, "runs inside the house are hidden by default and shown in x-ray, when selected and when traced; outdoor and overhead runs stay visible: " + JSON.stringify(iw));
  check(iw.pv > 0 && iw.pvOn && iw.pvOff && iw.pvBack, "the PV modules go with the roof toggle: " + JSON.stringify([iw.pv, iw.pvOn, iw.pvOff, iw.pvBack]));

  // ---- the data and television cables in conduits, and their pull boxes (2026-12-03): hidden like the in-wall power runs, in x-ray a translucent tube round each cable in the tint of its signal, the spares dashed,
  // the stretch outside the house black; the pull boxes are real flush boxes with a lid, they face their room, the television still has its signal through them
  const cd = await ev(async () => {
    const a = window.reteBuilding, s = a.svc, S = a.systems, out = {}, F = await import("/building/fixtures.js"), THREE = await import("three");
    a.clearSelection(); s.clearTrace(); s.resetStates(); s.isolate(null); s.setXray(false); if (a.section) a.section.reset();
    const dr = S.runs.filter((r) => r.props && r.props.conduit), dn = S.nodes.filter((n) => n.type === "conduit-pull-box");
    const cond = dr.map((r) => s.thingFor(r.id)), pbs = dn.map((n) => s.thingFor(n.id)), cable = cond.filter((t) => !t.d.props.spare), spare = cond.filter((t) => t.d.props.spare);
    out.n = [dr.length, cond.filter(Boolean).length, cable.length, spare.length, dn.length, pbs.filter(Boolean).length, S.conduits && S.conduits.items.length];
    out.hidden = cond.every((t) => !t.obj.visible) && pbs.every((t) => !t.obj.visible);
    s.setXray(true); out.xray = cond.every((t) => t.obj.visible) && pbs.every((t) => t.obj.visible); s.setXray(false);
    s.setTint("select", [cable[0].id], () => 0); out.selRun = cable[0].obj.visible && pbs.filter((t) => t.d.props.conduitRun === cable[0].id).every((t) => t.obj.visible); s.setTint("select", [], () => 0);
    const OD = { M20: 0.02, M25: 0.025, M32: 0.032 }, tubeOf = (t) => t.meshes.filter((m) => m.userData.conduit), glassy = (m) => m.userData.mats.live.transparent && m.userData.mats.live.opacity < 0.6;
    out.tubes = cable.map((t) => { const tb = tubeOf(t), tint = tb.filter(glassy)[0], b = new THREE.Box3(); for (const m of tb) { m.geometry.computeBoundingBox(); b.union(m.geometry.boundingBox); } return { id: t.id, size: t.conduit.size, want: t.d.props.conduitSize, glass: !!tint, tint: tint && tint.userData.mats.live.color.getHexString(), signal: t.d.props.signal, cableR: F.runRadius(t.d), od: OD[t.d.props.conduitSize] }; });
    out.uv = cable.map((t) => { const black = tubeOf(t).filter((m) => !glassy(m)), mix = t.d.props.layingMixM || {}; return { id: t.id, black: black.length, blackHex: black[0] && black[0].userData.mats.live.color.getHexString(), outside: t.conduit.outsideM, want: mix.outside || 0 }; });
    // a spare: a dashed tube (pieces along the longest segment with gaps), translucent, pale
    out.spare = spare.map((t) => { const p = t.d.path, i = p.map((q, k) => k ? Math.hypot(q[0] - p[k - 1][0], q[1] - p[k - 1][1], q[2] - p[k - 1][2]) : 0).reduce((b, l, k, arr) => (l > arr[b] ? k : b), 0), A0 = new THREE.Vector3(...p[i - 1]), B0 = new THREE.Vector3(...p[i]), L = A0.distanceTo(B0), d = B0.clone().sub(A0).normalize(), m = t.meshes[0], P = m.geometry.attributes.position, par = new Set(), v = new THREE.Vector3();
      for (let k = 0; k < P.count; k++) { v.fromBufferAttribute(P, k); const w = v.clone().sub(A0), u = w.dot(d); if (u > -1e-3 && u < L + 1e-3 && w.clone().addScaledVector(d, -u).length() < 0.03) par.add(Math.round(u * 1000)); }
      return { id: t.id, len: +L.toFixed(2), params: par.size, glass: glassy(m), hex: m.userData.mats.live.color.getHexString(), meshes: t.meshes.length, size: t.conduit.size }; });
    // the pull boxes: a flush box with a lid, not the generic box; its lid faces the room that has the cover (props.accessFrom, through the wall props.wall)
    out.pb = pbs.map((t) => { const box = new THREE.Box3(); t.obj.updateMatrixWorld(true); const parts = []; t.obj.traverse((o) => { if (o.isMesh && o.name !== "hit") { parts.push(o); o.geometry.computeBoundingBox(); box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld)); } });
      const d = new THREE.Vector3(1, 0, 0).applyQuaternion(t.obj.quaternion), room = t.d.props.accessFrom && a.roomByGuid.get(t.d.props.accessFrom), p = new THREE.Vector3(...t.d.p), toRoom = room ? room.center.clone().sub(p) : null, sz = box.getSize(new THREE.Vector3());
      const ax = Math.abs(d.x) > 0.5 ? "x" : "y";
      return { id: t.id, unknown: !!t.unknown, parts: parts.length, size: sz.toArray().map((x) => +x.toFixed(3)), faces: toRoom ? Math.sign(toRoom[ax]) === Math.sign(d[ax]) : null, label: !!(t.d.labels && t.d.labels.es && t.d.labels.de) }; });
    // the supply: each pull box has its supplier from the data's feeds; the multiswitch's pull boxes follow the multiswitch
    out.feeds = pbs.map((t) => [t.id, (s.parents.get(t.id) || []).length > 0, t.live]);
    const ms = "tv-multiswitch", cb = "tv-coax-box";
    out.coax = { suppliers: (s.parents.get(cb) || []).length, dependants: (s.children.get(cb) || []).length, hung: pbs.filter((t) => (s.parents.get(t.id) || []).includes(ms)).map((t) => t.id) };
    a.setState(ms, "off"); out.msOff = out.coax.hung.map((id) => s.thingFor(id).live); a.setState(ms, "on");
    out.liveAfter = pbs.every((t) => t.live);
    return out;
  });
  notes.conduits = { n: cd.n, spare: cd.spare, coax: cd.coax };
  check(cd.n[0] === 18 && cd.n.slice(0, 2).every((x) => x === 18) && cd.n[2] === 16 && cd.n[3] === 2 && cd.n[4] === 20 && cd.n[5] === 20 && cd.n[6] === 18, "the data has 18 conduits (16 cables, 2 spares; the two Ethernet runs to the cellar are among the cables) and 20 pull boxes and the page has a thing for each: " + JSON.stringify(cd.n));
  check(cd.hidden && cd.xray && cd.selRun, "conduit runs and pull boxes are hidden like the in-wall power runs, shown in x-ray, and when their run is selected: " + JSON.stringify([cd.hidden, cd.xray, cd.selRun]));
  check(cd.tubes.every((t) => t.glass && t.size === t.want && t.od / 2 > t.cableR && t.tint === (t.signal === "antenna" ? "ff5ad1" : "a6ff4d")), "every cable in a conduit has a translucent tube, thicker than the cable, tinted by its signal (data lime, television magenta): " + JSON.stringify(cd.tubes.filter((t) => !(t.glass && t.size === t.want && t.od / 2 > t.cableR))));
  check(cd.uv.every((u) => Math.abs(u.outside - u.want) < 0.2 && (u.want > 0 ? u.black >= 1 && u.blackHex === "16181b" : u.black === 0)) && cd.uv.some((u) => u.want > 0), "the stretch outside the house is black (the UV-resistant conduit) where the data says so (layingMixM.outside) and nowhere else: " + JSON.stringify(cd.uv.filter((u) => u.want > 0 || u.black)));
  check(cd.spare.length === 2 && cd.spare.every((x) => x.glass && x.hex === "dfe6ef" && x.meshes === 1 && x.params >= 2 * Math.floor(x.len / 0.23)), "the spare conduits are one dashed, translucent, pale tube each (no cable): " + JSON.stringify(cd.spare));
  check(cd.pb.every((p) => !p.unknown && p.parts >= 4 && Math.max(...p.size) < 0.2 && p.faces !== false && p.label), "the 21 pull boxes are real flush boxes with a lid (at least four parts, under 20 cm), their lid faces the room of props.accessFrom, labelled in es and de: " + JSON.stringify(cd.pb.filter((p) => p.unknown || p.parts < 4 || Math.max(...p.size) >= 0.2 || p.faces === false || !p.label)));
  const tvx = await ev(async () => {
    const a = window.reteBuilding, T = a.tv, o = {}; if (!T) return null;
    if (a.weather && a.weather.setScenario) a.weather.setScenario({ rain: 0 });
    a.svc.resetStates(); a.setState("tv-set", "on"); T.setChannel("aerial"); o.sat = T.reception(); T.setChannel("weather"); o.dtt = T.reception(); T.setChannel("aerial");
    a.svc.applyScenario("tv-coax-cut"); o.cut = T.reception(); a.svc.resetStates(); o.back = T.reception(); a.svc.resetStates();
    const lb = a.systems.services.tv.linkBudget; o.want = lb.recomputed ? [lb.recomputed.after.satelliteOutletLevelDbuv, lb.recomputed.after.terrestrialOutletLevelDbuv] : null;
    return o;
  });
  notes.tv = tvx && { sat: tvx.sat && tvx.sat.level, dtt: tvx.dtt && tvx.dtt.level, cut: tvx.cut && [tvx.cut.status, tvx.cut.reason], want: tvx.want };
  check(!tvx || (tvx.want && tvx.sat.connected && tvx.sat.level === tvx.want[0] && tvx.dtt.level === tvx.want[1] && tvx.cut.status === "none" && tvx.cut.connected === false && !!tvx.cut.reason && tvx.back.connected === true), "the television still gets its signal through the conduits (the outlet levels are the data's recomputed.after: satellite " + (tvx && tvx.want && tvx.want[0]) + ", terrestrial " + (tvx && tvx.want && tvx.want[1]) + " dBuV) and tv-coax-cut gives no signal with the reason: " + JSON.stringify(notes.tv));
  check(cd.feeds.every((f) => f[1] && f[2]) && cd.coax.suppliers === 1 && cd.coax.dependants === 1 && cd.coax.hung.length >= 5 && cd.msOff.every((l) => l === false) && cd.liveAfter, "every pull box has its supplier in the data's feeds and is live; the sealed entry box still has one supplier and one dependant; the multiswitch's pull boxes lose supply with it: " + JSON.stringify([cd.coax, cd.msOff]));

  // ---- the data (Ethernet) and television cables (2026-12-05, second batch; the cellar's two Ethernet runs are among them): every run of the data is drawn along its whole path, hidden like the other
  // in-wall runs, shown in x-ray and by "Isolate one system" in the Services panel; data, television and power differ in colour and the Services panel has a row (swatch) for each system; a click selects a run
  // and the inspector names its cable and its two ends. Screenshots of what was seen go to tests/gate/.cache/building/n3-data-*.png
  const SHOT = fileURLToPath(new URL("../.cache/building/", import.meta.url));
  await mkdir(SHOT, { recursive: true });
  const shot = async (name) => { await page.screenshot({ path: SHOT + "n3-data-" + name + ".png" }); };
  const look = (pos, tgt) => ev(([p, t]) => { const A = window.reteBuilding; if (A.animateCam && A.animateCam.cancel) A.animateCam.cancel(); A.camera.position.set(...p); A.controls.target.set(...t); A.camera.lookAt(...t); A.controls.update(); A.renderNow(); }, [pos, tgt]);
  const dc = await ev(async () => {
    const A = window.reteBuilding, s = A.svc, S = A.systems, THREE = await import("three"), F = await import("/building/fixtures.js"), o = {};
    A.clearSelection(); s.clearTrace(); s.resetStates(); s.isolate(null); s.setXray(false); if (A.section) A.section.reset();
    const sig = (r) => r.props && r.props.signal, len = (r) => r.path.reduce((q, p, i) => q + (i ? Math.hypot(p[0] - r.path[i - 1][0], p[1] - r.path[i - 1][1], p[2] - r.path[i - 1][2]) : 0), 0);
    const kinds = { data: S.runs.filter((r) => sig(r) === "data"), antenna: S.runs.filter((r) => sig(r) === "antenna") };
    const bodies = (t) => t.meshes.filter((m) => !m.userData.conduit && !m.userData.clips);
    const drawn = (r) => { const t = s.thingFor(r.id); if (!t || !bodies(t).length) return false; const box = new THREE.Box3(), pb = new THREE.Box3(), rad = F.runRadius(r);
      for (const m of bodies(t)) { m.geometry.computeBoundingBox(); box.union(m.geometry.boundingBox); } for (const p of r.path) pb.expandByPoint(new THREE.Vector3(...p));
      return ["x", "y", "z"].every((k) => box.min[k] <= pb.min[k] + 0.001 && box.max[k] >= pb.max[k] - 0.001 && box.min[k] >= pb.min[k] - rad - 0.06 && box.max[k] <= pb.max[k] + rad + 0.06); };
    for (const [k, rs] of Object.entries(kinds)) {
      const ts = rs.map((r) => s.thingFor(r.id));
      o[k] = { n: rs.length, things: ts.filter(Boolean).length, drawn: rs.filter(drawn).length, notDrawn: rs.filter((r) => !drawn(r)).map((r) => r.id), lengthM: +rs.reduce((q, r) => q + len(r), 0).toFixed(2), propM: +rs.reduce((q, r) => q + r.props.lengthM, 0).toFixed(2), hidden: ts.every((t) => !t.obj.visible), systems: [...new Set(rs.map((r) => r.system))] };
      s.setXray(true); o[k].xray = ts.every((t) => t.obj.visible); s.setXray(false);
      s.isolate(k === "data" ? "network" : "tv"); o[k].shown = ts.every((t) => t.obj.visible); s.isolate(null);
    }
    o.cellar = kinds.data.filter((r) => /cellar/.test(r.id)).map((r) => r.id);
    // colours: the drawn cable of a data run, of a television run, of a power cable, and the tubes' tints
    const hex = (m) => m.userData.mats.live.color.getHexString(), cableOf = (id) => bodies(s.thingFor(id))[0];
    const power = S.runs.find((r) => r.system === "electrical" && r.kind === "cable" && !(r.props && r.props.conduit));
    o.col = { data: hex(cableOf(kinds.data[0].id)), antenna: hex(cableOf(kinds.antenna[0].id)), power: hex(cableOf(power.id)), tubeData: F.CONDUIT_TINT["conduit-data"], tubeAntenna: F.CONDUIT_TINT["conduit-tv"] };
    const C = (h) => new THREE.Color("#" + h.replace("#", "")), D = (a, b) => { const x = C(a), y = C(b); return +Math.hypot(x.r - y.r, x.g - y.g, x.b - y.b).toFixed(2); };
    o.dist = { dataAntenna: D(o.col.data, o.col.antenna), dataPower: D(o.col.data, o.col.power), antennaPower: D(o.col.antenna, o.col.power), tubeDataTubeAntenna: D(o.col.tubeData, o.col.tubeAntenna), tubeDataPower: D(o.col.tubeData, o.col.power), tubeAntennaPower: D(o.col.tubeAntenna, o.col.power) };
    // the legend: a row with a swatch in the system's colour for each system of the data runs and for the power cables
    const rows = [...document.querySelectorAll("#layers label.sys")].map((l) => ({ text: l.textContent, bg: l.querySelector(".swatch").style.backgroundColor }));
    o.legend = ["network", "tv", "electrical"].map((id) => { const sy = S.systems.find((x) => x.id === id), lb = s.layerState().find((x) => x.id === id), row = rows.find((r) => r.text.includes(lb.label)); const c = new THREE.Color(sy.color).getHexString();
      const m = row && row.bg.match(/\d+/g); return { id, label: lb.label, row: !!row, swatch: m ? m.map((v) => (+v).toString(16).padStart(2, "0")).join("") : null, want: c, runs: lb.runs }; });
    // the thickness: the cable's and its tube's diameter in mm
    o.mm = { cable: +(2000 * F.runRadius(kinds.data[0])).toFixed(1), tube: { M20: 20, M25: 25, M32: 32 }[kinds.data[0].props.conduitSize] };
    // the ready query that lights the cables
    const k = A.examples.findIndex((x) => x.id === "network.conduit-runs"); o.q = null;
    if (k >= 0) { document.querySelectorAll(".qbtn")[k].click(); const label = A.examples[k].label;
      await new Promise((res) => { let n = 0; const iv = setInterval(() => { n++; if (document.getElementById("footer-title").textContent === label && A.results.get() && A.results.get().label === label || n > 300) { clearInterval(iv); res(); } }, 100); });
      const ids = [...kinds.data, ...kinds.antenna].map((r) => r.id);
      o.q = { rows: document.querySelectorAll("#results tbody tr").length, lit: ids.filter((id) => s.thingFor(id).tint != null).length, shown: ids.filter((id) => s.thingFor(id).obj.visible).length, want: ids.length }; A.clearResult(); }
    s.setXray(false); s.isolate(null);
    return o;
  });
  notes.dataTv = dc;
  check(dc.data.n === 10 && dc.antenna.n === 6 && dc.cellar.length === 2, "the data has 10 data (Ethernet, telephone) and 6 television runs, two of the data runs go to the cellar: " + JSON.stringify([dc.data.n, dc.antenna.n, dc.cellar]));
  for (const k of ["data", "antenna"]) {
    check(dc[k].things === dc[k].n && dc[k].drawn === dc[k].n && Math.abs(dc[k].lengthM - dc[k].propM) < 0.05 * dc[k].n, "every " + k + " run of the data is drawn (a thing with a mesh that lies along its whole path) and its length is the data's lengthM: " + JSON.stringify(dc[k]));
    check(dc[k].hidden && dc[k].xray && dc[k].shown, "the " + k + " runs are hidden like the other in-wall runs, drawn in x-ray and drawn by \"Isolate one system\" of the Services panel: " + JSON.stringify([dc[k].hidden, dc[k].xray, dc[k].shown]));
  }
  check(Object.values(dc.dist).every((d) => d > 0.3), "data, television and power cables differ in colour (cable and tube tint, distance in RGB above 0.3): " + JSON.stringify([dc.col, dc.dist]));
  check(dc.legend.every((l) => l.row && l.swatch === l.want && l.runs > 0), "the Services panel has a row with the system's colour for network, television and electrical: " + JSON.stringify(dc.legend));
  check(dc.q && dc.q.rows === dc.q.want && dc.q.lit === dc.q.want && dc.q.shown === dc.q.want, "the ready query 'Data and television cables in conduits' lists every data and television run, lights them and draws them although they are concealed: " + JSON.stringify(dc.q));
  // ---- seen: screenshots (orbit, near, the cellar) and a click on three runs, each in its own place: a data run in the house, a television run, a data run to the cellar
  const aim = (id, off) => ev(([id_, off_]) => { const A = window.reteBuilding, r = A.systems.runs.find((x) => x.id === id_), V = A.camera.position.constructor; A.clearSelection(); if (A.animateCam && A.animateCam.cancel) A.animateCam.cancel();
    let best = 0, bi = 1; for (let i = 1; i < r.path.length; i++) { const l = Math.hypot(r.path[i][0] - r.path[i - 1][0], r.path[i][1] - r.path[i - 1][1], r.path[i][2] - r.path[i - 1][2]); if (l > best) { best = l; bi = i; } }
    const a = r.path[bi - 1], b = r.path[bi], mid = new V((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
    A.camera.position.set(mid.x + off_[0], mid.y + off_[1], mid.z + off_[2]); A.controls.target.copy(mid); A.camera.lookAt(mid); A.controls.update(); A.renderNow();
    const rc = A.renderer.domElement.getBoundingClientRect(), v = mid.clone().project(A.camera); return { x: rc.left + (v.x + 1) / 2 * rc.width, y: rc.top + (1 - v.y) / 2 * rc.height, mid: mid.toArray(), seg: [a, b] }; }, [id, off]);
  const quiet = () => ev(() => { const A = window.reteBuilding; A.shell.closeSide(); A.shell.closeBottom(); });   // a bigger 3D view for the pictures
  await quiet();
  await ev(() => { const A = window.reteBuilding; A.svc.setXray(true); if (A.basement && A.basement.show) A.basement.show(true); });
  const pk = [];
  for (const [id, off, name] of [["cat-wohnen", [0.0, 0.7, -0.4], "pick_data"], ["cab-tv-out-wohnen-1", [0.7, 0.0, -0.4], "pick_tv"], ["cat-cellar-2", [0, -0.8, 0.0], "pick_cellar"]]) {
    await ev((sys) => { window.reteBuilding.svc.isolate(sys); }, id.startsWith("cab-tv") ? "tv" : "network");   // in isolate the rest is dimmed context, which a click does not pick: the way a person finds a cable inside a wall
    const at = await aim(id, off); await page.waitForTimeout(500);
    await page.mouse.click(at.x, at.y); await page.waitForTimeout(500); await shot(name);
    pk.push(await ev((id_) => { const A = window.reteBuilding, si = A.selectedInfo(), r = A.systems.runs.find((x) => x.id === id_), txt = (document.getElementById("info") || document.body).textContent;
      return { id: id_, sel: si && si.id, cable: r.props.cable || null, hasCable: !!r.props.cable && txt.includes(r.props.cable), hasEnds: !!document.querySelector('#info [data-go="' + r.from + '"]') && !!document.querySelector('#info [data-go="' + r.to + '"]'), signal: r.props.signal, hasConduit: txt.includes(r.props.conduit) || /conduit/i.test(txt) }; }, id));
  }
  await ev(() => { window.reteBuilding.svc.isolate(null); });
  notes.dataTvPicks = pk;
  check(pk.every((p) => p.sel === p.id), "a click on a data run, a television run and a data run to the cellar selects it: " + JSON.stringify(pk.map((p) => [p.id, p.sel])));
  check(pk.every((p) => p.hasEnds && p.hasConduit && p.hasCable), "the inspector names its cable (Cat 6a S/FTP, the coax), its conduit and its two ends: " + JSON.stringify(pk));
  // orbit and near views: normal (nothing of the cables), x-ray, one system isolated, the cellar, near the switch and the Flur wall
  await ev(() => { const A = window.reteBuilding; A.clearSelection(); A.shell.closeInspector(); A.svc.setXray(false); A.svc.isolate(null); if (A.basement && A.basement.show) A.basement.show(false); });
  await look([-7, -13, 9], [6, 4, 1.5]); await page.waitForTimeout(600); await shot("orbit_normal");
  await ev(() => { window.reteBuilding.svc.setXray(true); }); await page.waitForTimeout(600); await shot("orbit_xray");
  await ev(() => { window.reteBuilding.svc.isolate("network"); }); await page.waitForTimeout(600); await shot("orbit_isolate_network");
  await ev(() => { window.reteBuilding.svc.isolate("tv"); }); await page.waitForTimeout(600); await shot("orbit_isolate_tv");
  await ev(() => { const A = window.reteBuilding; A.svc.isolate("network"); if (A.basement && A.basement.show) A.basement.show(true); }); await look([13, -5, 3], [8.5, 2.5, -1.5]); await page.waitForTimeout(700); await shot("cellar_isolate_network");
  await look([4.5, 1.2, 1.6], [8, 4.2, 0.6]); await page.waitForTimeout(600); await shot("near_floor_isolate_network");
  await ev(() => { const A = window.reteBuilding; A.svc.isolate(null); A.svc.setXray(true); }); await look([2.2, 3.0, 1.8], [3.7, 4.3, 1.8]); await page.waitForTimeout(600); await shot("near_switch_xray");
  const walk = await ev(async () => { const A = window.reteBuilding; try { await A.camera.setMode("walk", { position: [3.0, 5.2, 0.0], look: [1, -0.9, 0.35] }); return A.camera.getMode(); } catch (e) { return String(e); } });
  await page.waitForTimeout(700); await shot("walk_flur_xray");
  await ev(async () => { const A = window.reteBuilding; try { await A.camera.setMode("orbit"); } catch (e) { /* stays */ } A.svc.setXray(false); A.svc.isolate(null); if (A.basement && A.basement.show) A.basement.show(false); A.clearSelection(); });
  notes.dataTvWalk = walk;

  // ---- no run crosses a window or door: through the opening (its clear outline, 1 cm in, within the wall) or in front of it (0.3 m either side of the wall,
  // inside the outline); pipes in the floor build-up under a door threshold are not in the way. The 2026-12-02 data has nine such runs (the owner saw three
  // cables across the window of the room with the heat pump); the data is corrected in 2026-12-03: on older data the list must be exactly the known one
  // (an expected failure, written down), from 2026-12-03 on it must be empty.
  const rx = await ev(() => {
    const a = window.reteBuilding, S = a.systems, out = [];
    const segBox = (p, q, lo, hi) => { let t0 = 0, t1 = 1; for (let k = 0; k < 3; k++) { const d = q[k] - p[k]; if (Math.abs(d) < 1e-12) { if (p[k] < lo[k] || p[k] > hi[k]) return null; continue; } let u = (lo[k] - p[k]) / d, v = (hi[k] - p[k]) / d; if (u > v) [u, v] = [v, u]; t0 = Math.max(t0, u); t1 = Math.min(t1, v); if (t0 > t1) return null; } return [t0, t1]; };
    for (const o of S.openings || []) {
      if (!o.box) continue; const [lo0, hi0] = o.box, thin = hi0[0] - lo0[0] < hi0[1] - lo0[1] ? 0 : 1;
      for (const r of S.runs || []) { const rad = (r.d || 0.02) / 2, P = r.path || [];
        for (let i = 0; i + 1 < P.length; i++) { const p = P[i], q = P[i + 1];
          if (o.kind === "door" && Math.max(p[2], q[2]) < 0.2 && /floor|screed/.test((r.props && r.props.laying) || "")) continue;
          const lo = lo0.map((v, k) => (k === thin ? v - 0.3 - rad : v + 0.01 - rad)), hi = hi0.map((v, k) => (k === thin ? v + 0.3 + rad : v - 0.01 + rad)), s = segBox(p, q, lo, hi);
          if (s && (s[1] - s[0]) * Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) >= 0.02) { out.push(r.id + " / " + o.label); break; } } }
    }
    return [...new Set(out)].sort();
  });
  const sysDate = (/(\d{4}-\d{2}-\d{2})/.exec(SYSTEMS_NAME) || [])[1] || "";
  notes.runsAcrossOpenings = { data: sysDate, found: rx };
  check(sysDate >= "2026-12-03" && rx.length === 0, `no run crosses a window or door opening, through it or in front of it (the ${sysDate} data re-lays the nine runs of 2026-12-02 that did): ` + JSON.stringify(rx));

  // ---- phone width
  const phone = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true });
  const pp = await phone.newPage(); const perr = [];
  pp.on("pageerror", (e) => perr.push(String(e).slice(0, 200)));
  await routeFzkData(pp);
  await pp.goto(`http://localhost:${PORT}/building.html`, { waitUntil: "load" });
  await pp.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ph = await pp.evaluate(async () => {
    const a = window.reteBuilding; await a.loadThermal(); await a.thermalUi.runAndShow({});
    const p = document.getElementById("thermalPanel").getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, iw: innerWidth, panelW: Math.round(p.width), panelRight: Math.round(p.right), layers: document.querySelectorAll("#layers .sys").length, quality: a.getQuality() };
  });
  check(ph.sw <= ph.iw && ph.panelRight <= ph.iw + 1 && ph.layers >= 10 && perr.length === 0, "phone width: " + JSON.stringify(ph) + perr.join("|"));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", notes, nodes: data.nodes, runs: data.runs, meshes: geo.meshes, shiftedFixtures: geo.moved, thermal: { juneSolarKWh: june.totals.solarKWh, decSolarKWh: dec.totals.solarKWh, decHeatingKWh: dec.totals.heatingKWh, designKW: +dkw.toFixed(2), dniJune: Math.round(sky["2026-06-21"].dni), runMs: [june.runMs, dec.runMs] }, fails }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main();
