// The swimming pool and its plant house of the FZK-Haus viewer (docs/building/fixtures-pool.js, pool.js, pool-view.js, pool-ui.js): the drawings at the data's points, the lawn opened over the basin,
// the water at the level variable, the cover, the flow in the pipes by the multiport position, the handle and the gauge, the heat balance (conservation, a sunny day, a cold night open and closed,
// the heat pump), the level (backwash, auto-fill, the house water meter), the dosing interlock, the five scenarios, the pool's electricity in the energy model, the state variables and their warnings,
// Spanish and German, an idle page. Needs the services data (FZK_SYSTEMS_DIR) and the weather (FZK_WEATHER_DIR: the pool model runs on the weather source).
// Usage: FZK_SYSTEMS_DIR=... FZK_WEATHER_DIR=... node check_building_pool.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// the page open, and the pool's state, which comes with the weather file (the pool spins up from it): one limit for both (the state had 60 s: a
// software-GL run beside two others took longer for the second page)
const OPEN_MS = 170000;
async function openPage(browser, lang) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.pool && window.reteBuilding.pool.view, null, { timeout: OPEN_MS });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await openPage(browser);
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 13 }); });
  await page.waitForFunction(() => window.reteBuilding.pool.state(), null, { timeout: OPEN_MS });
  const data = await ev(() => { const d = window.reteBuilding.systems, P = d.pool; return { ids: P.nodes, nodes: d.nodes.filter((n) => P.nodes.includes(n.id)).map((n) => [n.id, n.p, n.type]), waterZ: P.basin.waterZ, scen: P.scenarios.map((id) => { const s = d.scenarios.find((x) => x.id === id); return [id, s.affected.length]; }) }; });

  // ---- 1. the things: at the data's points (5 cm), none the generic box
  const drawn = await ev((list) => {
    const A = window.reteBuilding, out = { bad: [], unknown: [] };
    for (const [id, p] of list) {
      const t = A.svc.thingFor(id); if (!t) { out.bad.push(id + ": no thing"); continue; } if (t.unknown) out.unknown.push(id);
      t.obj.updateMatrixWorld(true); const b = { min: [1e9, 1e9, 1e9], max: [-1e9, -1e9, -1e9] };
      t.obj.traverse((o) => { if (!o.isMesh || o.name === "hit") return; o.geometry.computeBoundingBox(); const bb = o.geometry.boundingBox; for (const x of [bb.min.x, bb.max.x]) for (const y of [bb.min.y, bb.max.y]) for (const z of [bb.min.z, bb.max.z]) { const v = new (A.camera.position.constructor)(x, y, z).applyMatrix4(o.matrixWorld); [v.x, v.y, v.z].forEach((c, k) => { b.min[k] = Math.min(b.min[k], c); b.max[k] = Math.max(b.max[k], c); }); } });
      const inside = [0, 1, 2].every((k) => p[k] >= b.min[k] - 0.05 && p[k] <= b.max[k] + 0.05), moved = t.obj.position.distanceTo(new (A.camera.position.constructor)(...p)) <= 0.05;
      if (!inside && !moved) out.bad.push(id + " p=" + p.join(","));
    }
    return out;
  }, data.nodes.filter((n) => !/^(breaker|rcd)$/.test(n[2])).map((n) => [n[0], n[1]]));   // cb-21 and rcd-pool are modules on the consumer unit (the things check)
  check(drawn.bad.length === 0, "every pool node is drawn at the data's point (5 cm): " + JSON.stringify(drawn.bad.slice(0, 6)));
  check(drawn.unknown.length === 0, "no pool node falls back to the generic box: " + drawn.unknown.join());
  for (const id of ["pool-shell", "pool-coping", "pool-surround", "pool-ladder", "pool-light-1", "pool-cover", "pool-shower", "plant-house", "pool-pump", "pool-filter", "pool-multiport", "pool-heatpump"]) check(data.ids.includes(id), id + " is in the data");

  // ---- 2. the lawn is open over the basin; trees stay off the zone
  const hole = await ev(async () => {
    const A = window.reteBuilding, T = await import("three"), rc = new T.Raycaster(), hits = {};
    A.renderNow();
    for (const [name, x, y] of [["basin", 9, -7.2], ["deep", 6, -8], ["shallow", 12, -6], ["lawn", 20, -2]]) {
      rc.set(new T.Vector3(x, y, 8), new T.Vector3(0, 0, -1)); const list = []; A.scene.traverse((o) => { if (o.isMesh && o.visible && o.geometry && o.name !== "hit") list.push(o); });
      const h = []; for (const o of list) { try { h.push(...rc.intersectObject(o, false)); } catch { /* a proxy */ } } h.sort((p, q) => p.distance - q.distance);
      hits[name] = h.length ? { z: +h[0].point.z.toFixed(2), name: h[0].object.name || h[0].object.type } : null;
    }
    return hits;
  });
  check(hole.basin && hole.basin.z < -0.3 && hole.deep && hole.deep.z < -0.3 && hole.shallow && hole.shallow.z < -0.3, "a ray straight down inside the footprint hits the pool, not the lawn: " + JSON.stringify(hole));
  check(!hole.lawn || hole.lawn.z > -0.1, "outside the footprint it does not hit the pool: " + JSON.stringify(hole.lawn));
  const trees = await ev(() => { const A = window.reteBuilding; const sc = A.scene.getObjectByName("sceneryTrees") || null; const out = []; A.scene.traverse((o) => { if (o.isInstancedMesh && o.count > 0 && /tree|crown|trunk|bush|rock/i.test(o.name || "") && !/litter/i.test(o.name)) { const m = new (A.camera.position.constructor)(); const M = new o.matrix.constructor(); for (let i = 0; i < o.count; i++) { o.getMatrixAt(i, M); m.setFromMatrixPosition(M); out.push([+m.x.toFixed(1), +m.y.toFixed(1), o.name]); } } }); return { n: out.length, inZone: out.filter(([x, y]) => { const C = A.pool.view.hole(); return x > C.x0 && x < C.x1 && y > C.y0 && y < C.y1; }).length }; });
  check(trees.n === 0 || trees.inZone === 0, "no tree, bush or rock inside the tree-free zone of the pool: " + JSON.stringify(trees));

  // ---- 3. the water: at the level variable, moves with the level
  const w1 = await ev(() => { const A = window.reteBuilding, s = A.pool.raw(), z0 = A.pool.view.waterZ(); return { z0, lv: s.level, zWant: data0() }; function data0() { return A.systems.pool.basin.waterZ + s.level / 100; } });
  check(near(w1.z0, w1.zWant, 0.002), "the water surface is at the data's water level + the level variable: " + JSON.stringify(w1));
  const w2 = await ev(() => { const A = window.reteBuilding, s = A.pool.raw(); s.level -= 4; A.pool.view.refresh(); return { z: A.pool.view.waterZ(), want: A.systems.pool.basin.waterZ + s.level / 100 }; });
  check(near(w2.z, w2.want, 0.002) && w2.z < w1.z0 - 0.03, "the surface follows the level when it changes: " + JSON.stringify(w2));
  await ev(() => { const A = window.reteBuilding; A.pool.raw().level += 4; A.pool.view.refresh(); });

  // ---- 4. the cover: the sheet covers the water closed, not open; it moves only while the page animates
  await page.waitForFunction(() => !Object.values(window.reteBuilding.pool.view.tickers()).some(Boolean), null, { timeout: 20000 });
  const cv = await ev(async () => {
    const A = window.reteBuilding, out = {}; const sh = () => A.svc.thingFor("pool-cover").dyn.sheet;
    A.pool.set({ cover: "open" }); A.pool.view.refresh(); out.open = { u: A.pool.view.cover().u, sx: sh().scale.x, tick: A.pool.view.tickers().cover };
    A.pool.set({ cover: "closed" }); A.pool.view.refresh(); out.closed = { u: A.pool.view.cover().u, sx: sh().scale.x, tick: A.pool.view.tickers().cover };
    A.pool.set({ cover: "open" }); A.pool.view.refresh();
    return out;
  });
  check(cv.open.u < 0.01 && cv.open.sx < 0.01 && cv.closed.u > 0.99 && cv.closed.sx > 0.99, "the cover sheet is unrolled over the water when closed and rolled up when open: " + JSON.stringify(cv));
  check(!cv.open.tick && !cv.closed.tick, "with the page not animating the cover jumps (no ticker)");
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: true }); A.pool.set({ cover: "closed" }); });
  await page.waitForFunction(() => window.reteBuilding.pool.view.cover().moving || window.reteBuilding.pool.view.cover().u > 0.99, null, { timeout: 10000 });
  const mid = await ev(() => window.reteBuilding.pool.view.cover());
  await page.waitForFunction(() => window.reteBuilding.pool.view.cover().u > 0.99 && !window.reteBuilding.pool.view.tickers().cover, null, { timeout: 15000 });
  check(mid.moving || mid.u > 0.99, "while animating the cover slides (a ticker that ends when it arrives)");
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.pool.set({ cover: "open" }); });
  await page.waitForFunction(() => window.reteBuilding.pool.view.cover().u < 0.01, null, { timeout: 15000 });

  // ---- 4b. every route opens the cover and it STAYS open: a person's explicit open/close wins over "auto" (regression: a state set through setState was not an event of the day, so the model
  // replayed the day from its start when the clock stepped back and "auto" closed the cover again a moment later). At night, animation off, then again after reset('all').
  const routes = await ev(async () => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = { steps: [], fails: [] };
    const CM = await import("/building/contextmenu.js");
    const node = () => A.getState("pool-cover"), sheetU = () => A.pool.view.cover().u;
    const night = async () => { A.pool.reset(); A.sun.set({ date: "2026-07-15", time: 22.5 }); await sleep(150); };   // a fresh model each time: the events of one route must not leak into the next
    const routesDef = {
      setState: () => A.setState("pool-cover", "open"),
      toggleState: () => A.toggleState("pool-cover"),
      contextMenu: () => { const it = CM.itemsFor({ id: "pool-cover" }).find((i) => i.id === "state:open"); if (!it || it.disabled) throw new Error("no enabled Open item"); it.run(); },
      inspector: () => { A.select("pool-cover"); const b = [...document.querySelectorAll("#info button")].find((x) => /^(open|abrir|öffnen)$/i.test(x.textContent.trim())); if (!b) throw new Error("the inspector has no Open button: " + [...document.querySelectorAll("#info button")].map((x) => x.textContent.trim()).join("|")); b.click(); },
      poolSection: async () => { A.pool.openSection(); const sec = document.getElementById("poolSec"); if (sec) sec.open = true; let s = null; for (let i = 0; i < 40 && !(s = document.getElementById("poolCover")); i++) await sleep(100); if (!s) throw new Error("no cover control"); s.value = "open"; s.dispatchEvent(new Event("change", { bubbles: true })); },
      poolSet: () => A.pool.set({ cover: "open" }),
      terminal: async () => { const r = await A.terminal.run("pool set cover open"); if (!r.ok) throw new Error(r.output); },
    };
    for (const [name, run] of Object.entries(routesDef)) {
      await night();
      const before = { node: node(), model: A.pool.raw().cover, auto: A.pool.settings().cover };
      let err = null; try { await run(); } catch (e) { err = String(e.message || e); }
      const now = { node: node(), set: A.pool.settings().cover, model: A.pool.raw().cover, u: sheetU() };
      // the clock steps back and forward: the day is replayed, the cover must stay open
      A.sun.set({ time: 22.0 }); await sleep(100); A.sun.set({ time: 23.0 }); await sleep(100);
      const later = { node: node(), set: A.pool.settings().cover, model: A.pool.raw().cover, u: sheetU() };
      const ok = !err && before.node === "closed" && now.node === "open" && now.model === "open" && later.node === "open" && later.model === "open" && later.set === "open" && later.u < 0.01;
      out.steps.push([name, ok]); if (!ok) out.fails.push({ name, err, before, now, later });
    }
    // closing by hand at noon stays closed too, and "auto" takes over again when asked
    A.sun.set({ date: "2026-07-15", time: 13 }); A.pool.set({ cover: "auto" }); await sleep(100); A.setState("pool-cover", "closed"); A.sun.set({ time: 12.5 }); await sleep(100); A.sun.set({ time: 13.5 }); await sleep(100);
    out.handClosed = [node(), A.pool.settings().cover]; A.pool.set({ cover: "auto" }); A.sun.set({ time: 13.75 }); await sleep(100); out.backToAuto = [node(), A.pool.settings().cover];
    // reset('all'): the cover as on a fresh load, and a route works again
    A.setState("pool-cover", "open"); A.reset("all"); await sleep(200); out.afterReset = [A.pool.settings().cover]; await night(); A.setState("pool-cover", "open"); A.sun.set({ time: 22.7 }); await sleep(100); out.afterResetOpen = node();
    // the sheet is pickable (a click on it selects the cover) and so is the roller; the water above it does not take the click
    A.pool.set({ cover: "closed" }); A.pool.view.refresh(); A.clearSelection();
    const T = await import("three"), th = A.svc.thingFor("pool-cover"), c = new T.Box3().setFromObject(th.obj).getCenter(new T.Vector3()); c.z += 0.3;
    A.controls.target.copy(c); A.camera.position.set(c.x - 3, c.y - 6, c.z + 5); A.camera.lookAt(c); A.camera.updateMatrixWorld(true); A.renderNow();
    const v = c.clone().project(A.camera), r = A.renderer.domElement.getBoundingClientRect(), hit = A.pickAt(r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height);
    out.pick = hit && (hit.id || (hit.object && hit.object.userData && hit.object.userData.id) || JSON.stringify(Object.keys(hit)).slice(0, 80));
    A.pool.set({ cover: "auto" }); A.reset("all"); A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 13 }); A.pool.set({ cover: "open" }); A.pool.view.refresh(); await sleep(100);   // the state the next sections expect
    return out;
  });
  check(routes.fails.length === 0, "every route opens the cover at night and it stays open (setState, toggleState, the context menu, the inspector, the Pool section, pool.set, the terminal; animation off): " + JSON.stringify(routes.fails).slice(0, 700));
  check(routes.handClosed[0] === "closed" && routes.handClosed[1] === "closed" && routes.backToAuto[1] === "auto" && routes.backToAuto[0] === "open", "a cover closed by hand at noon stays closed; choosing auto gives the rule back: " + JSON.stringify([routes.handClosed, routes.backToAuto]));
  check(routes.afterReset[0] === "auto" && routes.afterResetOpen === "open", "after reset('all') the setting is auto again and a route still opens the cover: " + JSON.stringify([routes.afterReset, routes.afterResetOpen]));
  check(routes.pick === "pool-cover", "a click on the closed sheet picks the cover (the water above it does not take the click): " + JSON.stringify(routes.pick));

  // ---- 5. the pipes flow only with the pump on, by the multiport position; the handle and the gauge follow
  const fl = await ev(() => {
    const A = window.reteBuilding, live = (id) => A.svc.thingFor(id).live, out = {}, ang = () => A.svc.thingFor("pool-multiport").dyn.handle.rotation.z;
    const at = (label) => { out[label] = { ret: live("pipe-pool-return"), waste: live("pipe-pool-waste-1"), suction: live("pipe-pool-valve-suction-pump"), flowSwitch: live("pool-flow-switch"), handle: +ang().toFixed(3) }; };
    A.pool.set({ valve: "filter" }); at("filter"); A.pool.set({ valve: "backwash" }); at("backwash"); A.pool.set({ valve: "waste" }); at("waste"); A.pool.set({ valve: "filter" });
    A.setState("pool-pump", "off"); at("pumpOff"); A.setState("pool-pump", "on"); at("pumpOn");
    return out;
  });
  check(fl.filter.ret && !fl.filter.waste && fl.filter.flowSwitch, "filter: the return line flows, the waste line does not: " + JSON.stringify(fl.filter));
  check(!fl.backwash.ret && fl.backwash.waste && !fl.backwash.flowSwitch, "backwash: the waste line flows, the return does not: " + JSON.stringify(fl.backwash));
  check(!fl.waste.ret && fl.waste.waste, "waste: the waste line flows: " + JSON.stringify(fl.waste));
  check(!fl.pumpOff.ret && !fl.pumpOff.suction && fl.pumpOn.ret, "no flow in the pipes with the pump off, flow again with it on: " + JSON.stringify([fl.pumpOff, fl.pumpOn]));
  check(Math.abs(fl.filter.handle - fl.backwash.handle) > 0.5 && Math.abs(fl.backwash.handle - fl.waste.handle) > 0.5, "the multiport handle turns to its position: " + [fl.filter.handle, fl.backwash.handle, fl.waste.handle]);
  const gauge = await ev(() => { const A = window.reteBuilding, s = A.pool.raw(), n = A.svc.thingFor("pool-filter").dyn.needle, o = {}; s.fp = 0.5; A.pool.view.refresh(); o.clean = n.rotation.x; s.fp = 1.2; A.pool.view.refresh(); o.dirty = n.rotation.x; s.fp = 0.5; A.pool.view.refresh(); return o; });
  check(Math.abs(gauge.dirty - gauge.clean) > 0.4, "the gauge needle follows the filter pressure: " + JSON.stringify(gauge));

  // ---- 6. the heat balance (pure runs, synthetic weather where the weather would hide the point)
  const hb = await ev(() => {
    const A = window.reteBuilding, P = A.pool, C = P.params().capacityJK, out = {};
    const night = (T, wind, RH) => (d, h) => ({ T, RH, wind, cloud: 0, ghi: 0, precip: 0, elev: -10 });
    const run = (o) => { const r = P.day("2026-10-12", { Tw0: 18, wx: o.wx, set: o.set, season: true, to: o.to }); return r; };
    for (const cover of ["open", "closed"]) { const r = run({ wx: night(4, 3, 70), set: { cover, heatPump: "off", pump: "off" }, to: 8 }); out["night_" + cover] = { dT: r.Tw1 - 18, evap: r.today.evapMm, net: r.today.net, stored: C * (r.Tw1 - 18) / 3.6e6 }; }
    const sunny = P.day("2026-07-15", { Tw0: 20, set: { cover: "open", heatPump: "off" }, season: true, from: 7, to: 18 });
    out.sunny = sunny && { dT: sunny.Tw1 - 20, evap: sunny.today.evapMm, net: sunny.today.net, stored: C * (sunny.Tw1 - 20) / 3.6e6, solar: sunny.today.qSolar, evapKwh: sunny.today.qEvap };
    const covered = P.day("2026-07-15", { Tw0: 24, set: { cover: "closed", heatPump: "off" }, season: true });
    const openDay = P.day("2026-07-15", { Tw0: 24, set: { cover: "open", heatPump: "off" }, season: true }); out.openDay = { dT: openDay.Tw1 - 24, evap: openDay.today.evapMm }; out.sunnyClosed = covered && { evap: covered.today.evapMm };
    const hp = (on) => P.day("2026-10-12", { Tw0: 20, wx: (d, h) => ({ T: 15, RH: 60, wind: 0, cloud: 1, ghi: 0, precip: 0, elev: -5 }), set: { cover: "closed", heatPump: on ? "on" : "off", pump: "on", setPoint: 30 }, season: true, to: 3 });
    const a = hp(true), b = hp(false); out.hp = { perHour: (a.Tw1 - b.Tw1) / 3, want: 9000 * 3600 / C, kwhEl: a.today.elHp, kwhTh: a.today.qHp };
    return out;
  });
  notes.heat = hb;
  check(hb.sunny && near(hb.sunny.stored, hb.sunny.net, 0.01 * Math.max(1, Math.abs(hb.sunny.net))) && near(hb.night_open.stored, hb.night_open.net, 0.01 * Math.max(1, Math.abs(hb.night_open.net))), "energy is conserved: the heat stored equals the sum of the flows within 1 %: " + JSON.stringify([hb.sunny, hb.night_open]));
  check(hb.sunny.dT > 0.3, "a sunny July day with the cover open warms the water: " + hb.sunny.dT.toFixed(2) + " K");
  check(hb.night_open.dT < -0.2, "a clear cold night with the cover open cools it: " + hb.night_open.dT.toFixed(2) + " K");
  check(hb.night_closed.evap <= 0.15 * hb.night_open.evap && Math.abs(hb.night_closed.dT) < Math.abs(hb.night_open.dT) * 0.6, "closed, the night's evaporation is the data's 10 % and the loss is smaller: " + JSON.stringify([hb.night_open, hb.night_closed]));
  check(hb.openDay.evap >= 2 && hb.openDay.evap <= 14 && hb.sunnyClosed.evap < 1.2, "evaporation of a July day is plausible (2 to 14 mm for this correlation) and near zero closed: " + hb.openDay.evap.toFixed(1) + " / " + hb.sunnyClosed.evap.toFixed(2) + " mm");
  check(near(hb.hp.perHour, hb.hp.want, hb.hp.want * 0.3) && hb.hp.kwhEl > 0 && hb.hp.kwhEl < hb.hp.kwhTh / 2.4, "the heat pump raises the water by about capacity / (volume rho c) per hour: " + JSON.stringify(hb.hp));

  // ---- 7. the level: backwash, auto-fill, the house water meter; the filter pressure resets
  const lv = await ev(async () => {
    const A = window.reteBuilding, P = A.pool, out = {}, s0 = () => P.raw();
    const sc = await import("/building/scenarios.js"); void sc;
    // pure: a backwash from a known state
    const base = P.day("2026-07-15", { Tw0: 24, set: { pump: "on", autoFill: false }, season: true, to: 0.0001 }).state; base.fp = 1.0; base.bw = { phase: "backwash", left: 3 }; base.level = 0;
    const r = P.day("2026-07-15", { state: base, set: { pump: "on", autoFill: false }, season: true, from: 12, to: 12.15 });
    out.bw = { drop: -r.state.level, fp: r.state.fp, wasteM3: r.today.wasteM3, bwDone: r.state.bw === null, surface: P.params().areaM2, flow: P.params().backwashM3h };
    // auto-fill needs the cold water: the same low level with and without it
    const low = (fill) => { const s = P.day("2026-07-15", { Tw0: 24, set: { pump: "on" }, season: true, to: 0.0001 }).state; s.level = -6; return P.day("2026-07-15", { state: s, set: { pump: "on" }, av: { pump: true, flowPath: true, heatPump: true, fill: fill, control: true, dosePh: true, doseCl: true, lights: true }, season: true, from: 12, to: 14 }); };
    const f1 = low(true), f0 = low(false); out.fill = { withWater: [f1.today.fillM3, f1.state.level], without: [f0.today.fillM3, f0.state.level] };
    // live: the house meter goes up by the same volume
    const sv = A.statevars, m0 = sv.getValue("water-meter-reading", "water-meter"), fill0 = P.state().fillTotalM3; s0().level = -6; s0().fillOn = false;
    A.sun.set({ date: "2026-07-15", time: 13.5 }); A.sun.set({ date: "2026-07-15", time: 15 });
    const m1 = sv.getValue("water-meter-reading", "water-meter"), fill1 = P.state().fillTotalM3; out.meter = { dMeter: m1 - m0, dFill: fill1 - fill0 };
    return out;
  });
  check(lv.bw.bwDone || lv.bw.fp <= 0.9, "a backwash sequence ends and the filter pressure is back to clean: " + JSON.stringify(lv.bw));
  check(near(lv.bw.wasteM3 * 100 / lv.bw.surface, lv.bw.drop, 0.2) && lv.bw.wasteM3 >= lv.bw.flow * 3 / 60 - 0.05, "a backwash lowers the level by flow x duration / surface: " + JSON.stringify(lv.bw));
  check(lv.fill.withWater[0] > 0.5 && lv.fill.withWater[1] > -6 && lv.fill.without[0] === 0 && lv.fill.without[1] <= -6, "the auto-fill restores the level only when cold water reaches the spout: " + JSON.stringify(lv.fill));
  check(lv.meter.dFill > 0.3 && near(lv.meter.dMeter, lv.meter.dFill, 0.002), "the house water meter goes up by the volume the pool took: " + JSON.stringify(lv.meter));
  // a live backwash with the clock stopped: the clock is moved on for its minutes and the model ends in 'filter'
  await ev(() => { window.reteBuilding.pool.backwash(); });
  await page.waitForFunction(() => { const s = window.reteBuilding.pool.state(); return s && !s.backwash && s.valve === "filter"; }, null, { timeout: 40000 });
  const bw = await ev(() => { const s = window.reteBuilding.pool.state(); return { fp: s.filterBar, valve: s.valve, bw: s.today.backwashes }; });
  check(bw.fp <= 0.55 && bw.bw >= 1, "after the live backwash and rinse the filter pressure is back: " + JSON.stringify(bw));

  // ---- 8. the dosing interlock: chemistry changes with flow only
  const dos = await ev(() => {
    const P = window.reteBuilding.pool, mk = (flow) => { const s = P.day("2026-07-15", { Tw0: 24, set: { pump: "on" }, season: true, to: 0.0001 }).state; s.ph = 7.6; s.redox = 600; return P.day("2026-07-15", { state: s, set: { pump: "on" }, av: { pump: true, flowPath: flow, heatPump: true, fill: true, control: flow, dosePh: flow, doseCl: flow, lights: true }, season: true, from: 10, to: 12 }); };
    const a = mk(true), b = mk(false); return { withFlow: [a.state.ph, a.state.redox], noFlow: [b.state.ph, b.state.redox] };
  });
  check(dos.withFlow[0] < 7.5 && dos.withFlow[1] > 650 && dos.noFlow[0] >= 7.6 && dos.noFlow[1] <= 600, "dosing corrects pH and redox only with flow: " + JSON.stringify(dos));

  // ---- 9. the scenarios: the data's affected counts, and what they do to the model
  const sc = await ev(async () => { const A = window.reteBuilding, out = {}; for (const id of A.systems.pool.scenarios) { const p = await A.scenarios.impact(id); out[id] = p.affected.length; } return out; });
  for (const [id, n] of data.scen) check(sc[id] === n, `scenario ${id}: the page's impact model gives the data's ${n} things (got ${sc[id]})`);
  const scn = await ev(async () => {
    const A = window.reteBuilding, out = {}; await A.scenarios.run("pool-pump-breaker-tripped"); A.sun.set({ date: "2026-07-15", time: 14 });
    out.pump = { flow: A.svc.thingFor("pool-flow-switch").live, dose: A.svc.thingFor("pool-dosing-chlorine").live, hp: A.svc.thingFor("pool-heatpump").live }; await A.scenarios.stop();
    await A.scenarios.run("pool-cover-left-open"); out.cover = A.pool.settings().cover; await A.scenarios.stop(); out.coverAfter = A.pool.settings().cover;
    await A.scenarios.run("pool-heatpump-off"); out.hpOff = A.pool.settings().heatPump; await A.scenarios.stop(); out.hpAfter = A.pool.settings().heatPump;
    await A.scenarios.run("pool-autofill-stuck-main-closed"); out.spout = A.svc.thingFor("pool-fill-spout").live; await A.scenarios.stop();
    await A.scenarios.run("pool-backwash"); out.bw = A.pool.state().valve; await A.scenarios.stop();
    return out;
  });
  check(!scn.pump.flow && !scn.pump.dose && !scn.pump.hp, "pump breaker tripped: no flow, no dosing, no heat pump branch: " + JSON.stringify(scn.pump));
  check(scn.cover === "open" && scn.hpOff === "off" && scn.hpAfter !== "off" && !scn.spout && scn.bw === "backwash", "the scenarios act on the pool (cover left open, heat pump off, fill stuck, backwash): " + JSON.stringify(scn));
  const cmp = await ev(() => window.reteBuilding.pool.coverComparison("2026-10-12"));
  check(cmp && cmp.closed.dT > cmp.open.dT, "the cover left open on a cold night loses more than the closed one: " + JSON.stringify(cmp));

  // ---- 10. the energy model has the pool's load
  const en = await ev(async () => {
    const A = window.reteBuilding, e = A.energy.run ? A.energy : await A.loadEnergy(), out = {};
    const cons = (date, pool) => { e.setParams({ pool }); return e.runDay(date, { _store: false }).totals.consumptionKwh; };
    out.julSeason = cons("2026-07-15", "season"); out.julOff = cons("2026-07-15", "off"); out.janSeason = cons("2026-01-15", "season"); out.janOff = cons("2026-01-15", "off"); out.janAll = cons("2026-01-15", "all");
    e.setParams({ pool: "season" }); const y = e.runYear({ _store: false }); out.yearSeason = y.totals.noPv ? y.totals.noPv.consumptionKwh : null; e.setParams({ pool: "off" }); const y0 = e.runYear({ _store: false }); out.yearOff = y0.totals.noPv ? y0.totals.noPv.consumptionKwh : null; e.setParams({ pool: "season" });
    return out;
  });
  notes.energy = en;
  check(en.julSeason > en.julOff + 3 && near(en.janSeason, en.janOff, 0.01) && en.janAll > en.janOff, "the pool's electricity is in the energy day in season, absent out of season and when off: " + JSON.stringify(en));
  check(en.yearSeason != null && en.yearOff != null && en.yearSeason - en.yearOff > 300 && en.yearSeason - en.yearOff < 6000, "the year includes it: " + (en.yearSeason - en.yearOff).toFixed(0) + " kWh (the data assumes 1,870)");

  // ---- 11. state variables are live; warnings fire once
  const vr = await ev(async () => {
    const A = window.reteBuilding, sv = A.statevars, s = A.pool.state(), out = { got: {} };
    out.got.T = [sv.getValue("pool-water-temperature", "pool-water"), s.waterC]; out.got.level = [sv.getValue("pool-water-level", "pool-water"), s.levelCm]; out.got.fp = [sv.getValue("pool-filter-pressure", "pool-filter"), s.filterBar];
    const logs = []; const o = A.log; A.log = (...a) => { logs.push(a); return o(...a); };
    const t0 = A.sun.get().time; A.pool.raw().fp = 0.5; A.sun.set({ date: "2026-07-15", time: Math.min(22, t0 + 0.25) }); A.pool.raw().fp = 1.0; A.sun.set({ date: "2026-07-15", time: Math.min(22.5, t0 + 0.5) }); A.sun.set({ date: "2026-07-15", time: Math.min(23, t0 + 0.75) }); A.sun.set({ date: "2026-07-15", time: Math.min(23.5, t0 + 1) });
    out.dirtyLogs = logs.filter((l) => l[1] === "pool" && /dirty/.test(l[2])).length; A.log = o; return out;
  });
  check(near(vr.got.T[0], vr.got.T[1], 0.01) && near(vr.got.level[0], vr.got.level[1], 0.01) && near(vr.got.fp[0], vr.got.fp[1], 0.01), "the state variables are provided live from the model: " + JSON.stringify(vr.got));
  check(vr.dirtyLogs === 1, "the 'filter dirty' warning fires once per crossing: " + vr.dirtyLogs);

  // ---- 12. the section, the readings card, idle, z-fighting
  await ev(() => { window.reteBuilding.pool.openSection(); const d = document.getElementById("poolSec"); if (d) d.open = true; });
  await page.waitForFunction(() => { const b = document.getElementById("poolBody"); return b && b.querySelector("#poolPump"); }, null, { timeout: 15000 });
  const sec = await ev(() => document.getElementById("poolBody").textContent.length);
  check(sec > 200, "the Pool section renders in the Services panel (" + sec + " characters)");
  const card = await ev(() => { const A = window.reteBuilding; return { ok: A.readings.open("pool"), has: A.readings.list().some((x) => x.id === "pool") }; });
  check(card.has, "the readings card for the pool exists");
  const idle = await ev(async () => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.readings.close(); await new Promise((r) => setTimeout(r, 400)); const f0 = A.renderer.info.render.frame; await new Promise((r) => setTimeout(r, 1500)); return { frames: A.renderer.info.render.frame - f0, tickers: A.pool.view.tickers() }; });
  check(idle.frames <= 1 && !Object.values(idle.tickers).some(Boolean), "idle renders nothing with the pool visible and the animation off: " + JSON.stringify(idle));
  const zf = await ev(async () => { const A = window.reteBuilding; const r = await A.findCoplanar(); return { unhandled: r.unhandled.length, sample: r.unhandled.slice(0, 3) }; });
  check(zf.unhandled === 0, "no unhandled coplanar pairs: " + JSON.stringify(zf));
  const calls = await ev(() => { const A = window.reteBuilding; A.camera.position.set(20, -18, 9); A.controls.target.set(9, -7, 0); A.controls.update(); A.renderNow(); return A.renderer.info.render.calls; });
  notes.drawCallsPoolInView = calls;
  check(errs.length === 0, "no page errors: " + errs.slice(0, 3).join(" | "));

  // ---- 13. Spanish and German: no missing keys
  for (const lang of ["es", "de"]) {
    const o = await openPage(browser, lang);
    await o.ev(() => { const A = window.reteBuilding; A.sun.set({ date: "2026-07-15", time: 13 }); });
    await o.page.waitForFunction(() => window.reteBuilding.pool.state(), null, { timeout: OPEN_MS });
    await o.ev(() => { window.reteBuilding.pool.openSection(); document.getElementById("poolSec").open = true; });
    await o.page.waitForFunction(() => { const b = document.getElementById("poolBody"); return b && b.querySelector("#poolPump"); }, null, { timeout: 15000 });
    const r = await o.ev(() => { const A = window.reteBuilding; A.readings.open("pool"); const txt = document.getElementById("poolBody").textContent; return { txt: txt.slice(0, 120), miss: [...A.i18n.missing].filter((s) => /pool|backwash|simulat|heat pump|Cover|Pump|Fill|Lights|Set point|redox|turnover|evaporation|Readings|Valve position|Operation|Source|total/i.test(s)) }; });
    check(r.miss.length === 0 && !/Swimming pool|Backwash now/.test(r.txt), `${lang}: the Pool section and its readings have no missing keys: ` + JSON.stringify(r));
    check(o.errs.length === 0, `${lang}: no page errors: ` + o.errs.slice(0, 2).join(" | "));
  }
  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.error(e); process.exit(2); });
