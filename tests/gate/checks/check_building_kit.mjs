// The homemade CO2 monitor kit of the 2026-12-04 services data (docs/building/fixtures-kit.js, kit.js, i18n/kit.js, the tool get_kit): a designed example on a side table in the living room,
// not part of the house's controls. The 42 nodes and 12 wires are there, the table and the board are drawn within 2 cm of the data's boxes, the wires in their colours and thin,
// the LED that the living room's room-co2 asks for is lit (500, 1000 and 1500 ppm, and the thresholds' edges) and none while RCD 1 is tripped, back after reset_states; the card in
// the inspector has the firmware text (scrollable, a copy button) and the wiring table; get_kit returns the wiring; the example "which pin drives the red LED" answers D10;
// Spanish shows Spanish; the kit adds at most two draw calls; no page errors.
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, DRAW_CALL_BUDGET, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], M = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  const data = await readSystemsJson();
  const K = data.kit, kitNodes = data.nodes.filter((n) => n.system === "kit"), kitRuns = data.runs.filter((r) => r.system === "kit");
  const room = K.room, thr = K.thresholds;
  // the level a value falls in, from the data's bounds and their inclusive flags (read here, not from the page)
  const levelOf = (ppm) => (thr.find((h) => (h.lowerInclusive ? ppm >= h.lowerPpm : ppm > h.lowerPpm) && (h.upperInclusive ? ppm <= h.upperPpm : ppm < h.upperPpm)) || {}).id || null;
  const trip = data.scenarios.find((s) => s.id === "trip-rcd-1");

  const browser = await launchBrowser({ args: FZK_ARGS });
  async function open(query) {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 820 } }), page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 240000 });
    await page.waitForTimeout(1500);
    const T = (n, a) => page.evaluate(([n, a]) => window.reteBuildingTools.call(n, a).then((r) => r, (e) => ({ __error: String(e.message) })), [n, a || {}]);
    return { ctx, page, errs, T, ev: (f, a) => page.evaluate(f, a) };
  }

  const p = await open("?quality=medium");
  const { T, ev } = p;

  // ---- the things exist, as the data says
  const have = await ev(([ids, rids]) => { const A = window.reteBuilding, S = A.svc; return { nodes: ids.filter((i) => S.has(i) && S.thingFor(i).kind === "node").length, runs: rids.filter((i) => S.has(i) && S.thingFor(i).kind === "run").length, kit: !!A.kit, system: S.sysList.some((s) => s.id === "kit") }; }, [kitNodes.map((n) => n.id), kitRuns.map((r) => r.id)]);
  M.have = have;
  check(kitNodes.length === 42 && kitRuns.length === 12 && K.wires.length === 12 && K.pins.length === 30, `the data has 42 kit nodes, 12 runs, 12 wires, 30 pins: ${kitNodes.length} ${kitRuns.length} ${K.wires.length} ${K.pins.length}`);
  check(have.nodes === 42 && have.runs === 12 && have.kit && have.system, "the page has the 42 nodes, the 12 wires, the system kit and app.kit: " + JSON.stringify(have));

  // ---- drawn within 2 cm of the data's boxes (the table, the board; every part is checked and the worst reported), the wires in their colours and thin
  const drawn = await ev(async ([nodes, runs]) => {
    const THREE = await import("three"), A = window.reteBuilding, S = A.svc, out = { boxes: {}, worst: 0, worstId: null, wires: [] };
    for (const n of nodes) {
      const t = S.thingFor(n.id); if (!t.meshes.length) { out.boxes[n.id] = null; continue; }
      const b = new THREE.Box3(); for (const m of t.meshes) { m.updateWorldMatrix(true, false); b.expandByObject(m); }
      const flat = n.id === "kit-co2-monitor", d = Math.max(Math.abs(b.min.x - n.box[0]), Math.abs(b.min.y - n.box[1]), flat ? 0 : Math.abs(b.min.z - n.box[2]), Math.abs(b.max.x - n.box[3]), Math.abs(b.max.y - n.box[4]), flat ? 0 : Math.abs(b.max.z - n.box[5]));   // the whole kit is drawn as the outline of its footprint on the table (its height is its parts')
      out.boxes[n.id] = +d.toFixed(4); if (d > out.worst) { out.worst = d; out.worstId = n.id; }
    }
    for (const r of runs) {
      const t = S.thingFor(r.id), m = t.meshes[0], P = m.geometry.attributes.position, segs = r.path.slice(1).map((q, i) => new THREE.Line3(new THREE.Vector3(...r.path[i]), new THREE.Vector3(...q))), v = new THREE.Vector3(), c = new THREE.Vector3();
      let rad = 0; for (let i = 0; i < P.count; i++) { v.fromBufferAttribute(P, i); rad = Math.max(rad, Math.min(...segs.map((l) => { l.closestPointToPoint(v, true, c); return c.distanceTo(v); }))); }   // the tube's radius: the farthest a vertex lies from the path
      out.wires.push({ id: r.id, hex: m.userData.mats.live.color.getHexString(), thin: +(rad * 2).toFixed(5), visible: t.obj.visible });
    }
    return out;
  }, [kitNodes, kitRuns]);
  M.drawn = { worst: drawn.worst, worstId: drawn.worstId };
  check(drawn.boxes["kit-table"] != null && drawn.boxes["kit-table"] < 0.02, "the table is drawn within 2 cm of the data's box: " + drawn.boxes["kit-table"]);
  check(drawn.boxes["kit-board"] != null && drawn.boxes["kit-board"] < 0.02, "the board is drawn within 2 cm of the data's box: " + drawn.boxes["kit-board"]);
  check(drawn.worst < 0.02, `every drawn part is within 2 cm of its box (worst ${drawn.worstId}: ${drawn.worst})`);
  check(drawn.wires.length === 12 && drawn.wires.every((w) => w.hex === kitRuns.find((r) => r.id === w.id).props.colourHex.slice(1).toLowerCase()), "every wire is drawn in its colourHex: " + JSON.stringify(drawn.wires.filter((w) => w.hex !== kitRuns.find((r) => r.id === w.id).props.colourHex.slice(1).toLowerCase())));
  const jumpers = drawn.wires.filter((w) => kitRuns.find((r) => r.id === w.id).props.wire === "jumper");
  check(jumpers.length === 11 && jumpers.every((w) => w.thin >= 0.0015 && w.thin <= 0.004 && w.visible), "the 11 jumper wires are thin (about 2 mm across) and visible: " + JSON.stringify(jumpers.map((w) => w.thin)));
  check(new Set(drawn.wires.map((w) => w.hex)).size >= 6, "the wires use their own colours (6 or more): " + [...new Set(drawn.wires.map((w) => w.hex))].join());

  // ---- visible in the normal view: the layer is on by default, the kit things are visible, each part has a drawn mesh
  const vis = await ev(() => { const A = window.reteBuilding, S = A.svc, shown = (o) => { for (let q = o; q; q = q.parent) if (!q.visible) return false; return true; }, ids = ["kit-table", "kit-breadboard", "kit-board", "kit-sensor", "kit-led-green", "kit-resistor-red", "kit-psu"];
    return { layer: S.layerState().find((l) => l.id === "kit"), shown: ids.map((i) => [i, shown(S.thingFor(i).obj), S.thingFor(i).meshes.length]) }; });
  M.vis = vis;
  check(vis.layer && vis.layer.visible && vis.layer.nodes === 42 && vis.layer.runs === 12, "the layer kit is on by default with 42 nodes and 12 runs: " + JSON.stringify(vis.layer));
  check(vis.shown.every(([, s, n]) => s && n > 0), "the table, breadboard, board, sensor, LED, resistor and power supply are visible and have drawn meshes: " + JSON.stringify(vis.shown));

  // ---- draw calls: the kit adds at most two, the whole view stays in the budget
  const calls = await ev(async () => { const A = window.reteBuilding, T = window.reteBuildingTools; await T.call("set_system_visibility", { system: "all", visible: true }); A.renderNow(); const all = A.renderer.info.render.calls;
    await T.call("set_system_visibility", { system: "kit", visible: false }); A.renderNow(); const without = A.renderer.info.render.calls; await T.call("set_system_visibility", { system: "kit", visible: true }); A.renderNow();
    await T.call("set_system_visibility", { system: "all", visible: false }); await T.call("set_system_visibility", { system: "kit", visible: true }); A.renderNow(); const only = A.renderer.info.render.calls; await T.call("set_system_visibility", { system: "all", visible: false }); A.renderNow(); const none = A.renderer.info.render.calls;
    await T.call("set_system_visibility", { system: "all", visible: true }); A.renderNow(); return { all, without, kit: all - without, onlyKitLayer: only - none }; });
  M.calls = calls;
  check(calls.kit <= 2 && calls.kit >= 0, `the kit adds at most 2 draw calls (the view with every layer, minus the view without the kit's layer; onlyKitLayer is the view with the kit alone, which also draws the batches it shares): ${JSON.stringify(calls)}`);
  check(calls.all <= DRAW_CALL_BUDGET, `draw calls with every system on within the budget (${DRAW_CALL_BUDGET}): ${calls.all}`);

  // ---- the LEDs follow the living room's CO2
  const led = async () => ev(() => { const A = window.reteBuilding, S = A.svc, o = {}; for (const c of ["green", "amber", "red"]) { const t = S.thingFor("kit-led-" + c); o[c] = { glow: t.dyn.led.userData.glow || 0, live: t.live }; } return { glow: o, state: A.kit.state(), co2: A.statevars.getValue("room-co2", window.reteBuilding.systems.kit.room) }; });
  const lit = (s) => ["green", "amber", "red"].filter((c) => s.glow[c].glow > 0);
  M.led = {};
  const L0 = await led(); M.led.default = { co2: L0.co2, lit: lit(L0) };
  check(lit(L0).length === (levelOf(L0.co2) ? 1 : 0) && (!levelOf(L0.co2) || lit(L0)[0] === levelOf(L0.co2)) && L0.state.power, `at the default CO2 of the living room (${L0.co2} ppm) the LED of the data's threshold is lit: ${JSON.stringify(M.led.default)}`);
  for (const ppm of [500, 1000, 1500, 800, 1200, 1201, 799]) {
    const r = await T("set_value", { variable: "room-co2", thing: room, value: ppm }); await ev(() => window.reteBuilding.renderNow());
    const s = await led(), want = levelOf(ppm); M.led[ppm] = lit(s);
    check(!r.__error && s.co2 === ppm && lit(s).length === 1 && lit(s)[0] === want && s.state.lit === want && s.state.level === want, `room-co2 ${ppm} ppm lights the ${want} LED only: ` + JSON.stringify([r.__error || "ok", lit(s), s.state.lit]));
  }
  check(M.led[500][0] === "green" && M.led[1000][0] === "amber" && M.led[1500][0] === "red", "500 ppm green, 1000 ppm amber, 1500 ppm red: " + JSON.stringify([M.led[500], M.led[1000], M.led[1500]]));
  // the lit LED is seen: a pixel check at the LED in the 3D view is not made (the room is behind walls); the emissive of its own mesh is what the batch draws
  const emis = await ev(() => { const S = window.reteBuilding.svc, t = S.thingFor("kit-led-" + window.reteBuilding.kit.state().lit), el = t.dyn.led.userData.el; return { glow: t.dyn.led.userData.glow, hasEl: !!el, color: t.dyn.led.userData.mats.glowColor }; });
  M.emis = emis; check(emis.glow > 0 && emis.hasEl && /^#/.test(emis.color), "the lit LED has its own emissive in the batch: " + JSON.stringify(emis));
  // the LED of the draw order: 1500 ppm now; trip RCD 1: every LED dark and the kit has no power
  const sc = await T("apply_scenario", { id: "trip-rcd-1" });
  check(sc.affectedCount === trip.affected.length, `RCD 1 tripped: ${trip.affected.length} things affected (the data's own number): ` + JSON.stringify(sc).slice(0, 200));
  const kitAffected = ["kit-psu", "kit-board", "kit-sensor", "kit-led-green", "kit-led-amber", "kit-led-red"], inAffected = kitAffected.filter((i) => trip.affected.includes(i));
  check(inAffected.length === 6, "the supply chain of the kit is in the scenario's affected things: " + inAffected.join());
  const dark = await led(); M.led.tripped = { lit: lit(dark), power: dark.state.power };
  check(lit(dark).length === 0 && dark.state.power === false && dark.state.lit === null && dark.glow.red.live === false, "with RCD 1 tripped no LED is lit and the kit has no power: " + JSON.stringify(M.led.tripped));
  const kitGet = await T("get_kit", { firmware: false });
  check(kitGet.hasPower === false && kitGet.ledLit === null, "get_kit says no power and no LED lit while RCD 1 is tripped: " + JSON.stringify([kitGet.hasPower, kitGet.ledLit]));
  await T("reset_states", {});
  const back = await led(); M.led.back = { co2: back.co2, lit: lit(back), power: back.state.power };
  check(back.state.power === true && lit(back).length === 1 && lit(back)[0] === levelOf(back.co2), "after reset_states the kit has power and the LED of the CO2 is lit again: " + JSON.stringify(M.led.back));

  // ---- the inspector: what it is, thresholds, wiring, firmware
  await T("set_value", { variable: "room-co2", thing: room, value: 1000 });
  await ev(() => { const A = window.reteBuilding; A.select("kit-co2-monitor"); if (A.shell && A.shell.openInspector) A.shell.openInspector(); });
  await p.page.waitForTimeout(400);
  const card = await ev(() => { const c = document.querySelector("#inspector [data-kit]"); if (!c) return null; const pre = c.querySelector("[data-kit-firmware]"), cs = getComputedStyle(pre), tb = c.querySelector("[data-kit-wiring]");
    return { text: c.textContent, fw: pre.textContent, scroll: pre.scrollHeight > pre.clientHeight, overflow: cs.overflowY, mono: /mono|Consolas|Menlo|Courier/i.test(cs.fontFamily), copy: !!c.querySelector("[data-kit-copy]"), rows: tb.querySelectorAll("tr").length, rowText: [...tb.querySelectorAll("tr")].slice(1).map((r) => [...r.children].map((x) => x.textContent)), pins: c.querySelectorAll("[data-kit-pins] button").length, now: c.querySelector("[data-kit-now]").textContent }; });
  M.card = card && { rows: card.rows, pins: card.pins, scroll: card.scroll, overflow: card.overflow, now: card.now };
  check(!!card, "the inspector shows the kit's card");
  if (card) {
    check(/designed/.test(card.text) && /homemade/.test(card.text) && /not part of the controls of the house/.test(card.text), "the card says it is a designed, homemade example and not part of the controls of the house");
    check(/below 800 ppm/.test(card.text) && /800 to 1200 ppm/.test(card.text) && /above 1200 ppm/.test(card.text), "the card has the thresholds: " + card.text.slice(card.text.indexOf("Thresholds"), card.text.indexOf("Thresholds") + 200));
    check(card.fw.includes("SoftwareSerial") && card.fw === K.firmware.sourceCode, "the firmware block holds the data's source text (SoftwareSerial)");
    check(card.scroll && /auto|scroll/.test(card.overflow) && card.mono && card.copy, "the firmware is in a scrollable monospace block with a copy button: " + JSON.stringify([card.scroll, card.overflow, card.mono, card.copy]));
    check(card.rows === 13 && card.rowText.some((r) => r[0] === "white wire" && r[1].endsWith("D10")), "the wiring table has 12 wires with colour, from pin and to pin: " + JSON.stringify(card.rowText.filter((r) => /white/.test(r[0]))));
    check(card.pins === 30, "the card lists the 30 pins: " + card.pins);
    check(/Amber LED/.test(card.now) && /1000/.test(card.now), "the card says which LED is lit now (1000 ppm: amber): " + card.now);
  }
  await ev(() => window.reteBuilding.select("kit-board")); await p.page.waitForTimeout(300);
  const cardBoard = await ev(() => { const c = document.querySelector("#inspector [data-kit]"); return !!c && c.querySelector("[data-kit-firmware]").textContent.includes("SoftwareSerial"); });
  check(cardBoard, "selecting the board shows the same card with the firmware");
  // a pin is pickable and keeps its own card
  const pin = await ev(() => { const A = window.reteBuilding; const r = A.select("kit-board-d10"); return { sel: r && r.id, thing: !!A.svc.thingFor("kit-board-d10").meshes.length }; });
  check(pin.sel === "kit-board-d10" && pin.thing, "a pin can be selected and is drawn: " + JSON.stringify(pin));
  // the card follows the lamp while it is on the screen
  await ev(() => window.reteBuilding.select("kit-co2-monitor")); await T("set_value", { variable: "room-co2", thing: room, value: 1500 });
  const now2 = await ev(() => { const e = document.querySelector("#inspector [data-kit-now]"); return e && e.textContent; });
  check(/Red LED/.test(now2 || "") && /1500/.test(now2 || ""), "the card line follows the value (1500 ppm: red): " + now2);

  // ---- get_kit, the tool
  const gk = await T("get_kit");
  M.getKit = gk.__error || { parts: gk.parts && gk.parts.length, pins: gk.pins && gk.pins.length, wires: gk.wires && gk.wires.length, ledLit: gk.ledLit };
  check(!gk.__error && gk.parts.length === K.parts.length && gk.pins.length === 30 && gk.wires.length === 12 && gk.thresholds.length === 3, "get_kit lists the parts, 30 pins, 12 wires and 3 thresholds: " + JSON.stringify(M.getKit));
  check(!gk.__error && gk.designedExample === true && gk.homemade === true && gk.partOfHouseControl === false && gk.hasPower === true && gk.ledLit === "red" && gk.co2Ppm === 1500, "get_kit: designed, homemade, not part of the house control, powered, 1500 ppm, red lit: " + JSON.stringify([gk.designedExample, gk.homemade, gk.partOfHouseControl, gk.hasPower, gk.ledLit, gk.co2Ppm]));
  const w10 = !gk.__error && gk.wires.find((w) => w.id === "kit-wire-led-red");
  check(w10 && w10.from.pinName === "D10" && w10.colour === "white" && w10.colourHex === "#f4f4f4" && /resistor-red/.test(w10.to.pin), "get_kit gives the wiring of the red LED: " + JSON.stringify(w10));
  check(!gk.__error && gk.firmware.sourceCode.includes("SoftwareSerial") && gk.firmware.licence === "CC0-1.0" && gk.firmware.pins.PIN_LED_RED.number === 10, "get_kit has the firmware source and its pins");
  check(!gk.__error && JSON.stringify(gk).length < 18000, "get_kit stays under the size of a tool result: " + JSON.stringify(gk).length);
  const tools = await ev(() => window.reteBuildingTools.list().find((x) => x.name === "get_kit"));
  check(tools && tools.readOnly === true, "get_kit is a read-only tool");

  // ---- the SPARQL example: which pin drives the red LED
  const ex = await T("list_examples", { category: "kit" });
  const red = !ex.__error && ex.examples.find((e) => /red LED/i.test(e.label || ""));
  check(!!red, "list_examples has the example 'which pin drives the red LED': " + (ex.__error || ex.examples.map((e) => e.id).join()));
  if (red) {
    const q = await T("run_sparql", { query: red.query, show: false });
    M.sparql = q.__error || q.rows;
    check(!q.__error && q.rows.length === 1 && /D10/.test(JSON.stringify(q.rows[0])) && /white/.test(JSON.stringify(q.rows[0])), "the example answers D10 (white wire): " + JSON.stringify(q.__error || q.rows));
  }
  const exAll = !ex.__error && ex.examples.length;
  check(exAll === 4, "the category kit has 4 examples (82 to 85 of the data's queries): " + exAll);
  check(p.errs.length === 0, "no page errors: " + p.errs.join(" | "));
  await p.ctx.close();

  // ---- Spanish shows Spanish
  const es = await open("?lang=es");
  await es.ev(() => { const A = window.reteBuilding; A.select("kit-co2-monitor"); if (A.shell && A.shell.openInspector) A.shell.openInspector(); });
  await es.page.waitForTimeout(400);
  const esCard = await es.ev(() => { const c = document.querySelector("#inspector [data-kit]"); return c ? { text: c.textContent, hdr: [...c.querySelectorAll("th")].map((x) => x.textContent), sys: window.reteBuilding.svc.names.system("kit"), layers: document.getElementById("layers").textContent } : null; });
  const esData = data.i18n.systems.kit.es;
  check(esCard && /Umbrales:/.test(esCard.text) && /Cableado:/.test(esCard.text) && /casero/.test(esCard.text) && /por debajo de 800 ppm/.test(esCard.text) && /cable blanco/.test(esCard.text), "the card in Spanish: " + (esCard && esCard.text.slice(0, 200)));
  check(esCard && esCard.hdr.join() === "Color del cable,Patilla de origen,Patilla de destino", "the wiring table header in Spanish: " + (esCard && esCard.hdr.join()));
  check(esCard && esCard.sys === esData && esCard.layers.includes(esData), `the Services panel lists the system with its Spanish name (${esData}): ` + (esCard && esCard.sys));
  const esKit = await es.T("get_kit", { firmware: false });
  check(!esKit.__error && /Cable de conexión/.test(esKit.wires[0].label), "the wires' labels come in Spanish: " + (esKit.__error || esKit.wires[0].label));
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.join(" | "));
  await es.ctx.close();

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
