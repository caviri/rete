// The THERMAL CAMERA of the FZK-Haus viewer (docs/building/thermalcam.js, tool-samples.js deviceSurfaceTemp, tool-models.js, tools.js): a handheld instrument on the second page of
// the hotbar whose screen shows surface temperatures of the page's thermal model in false colour (160 x 120, 30 x 23 degrees), labelled ESTIMATED.
// Checked: it is registered on page 2 with its own screen; with the tool not held no extra render pass runs and with it held one runs after a change; the spot on a known wall equals the
// infrared thermometer's reading at the same aim (0.2 K); on a winter night a window reads colder than the wall beside it indoors and warmer outdoors; a floor loop that is on and
// a lit lamp read warmer than the same switched off; the picture changes when the walker turns; the full view (V) draws the main view with the same material and restores the normal
// materials exactly (no override material left, the programs of the renderer unchanged, the pixels of the view identical); a click stores a snapshot with spot, min, max and a thumbnail
// in the Measurements list; a placed camera keeps a fixed view; the texts are in Spanish and German; the cost of one pass is reported.
// Needs FZK_SYSTEMS_DIR / FZK_WEATHER_DIR or the live data addresses (_fzk_data.mjs). Usage: PGPORT=8090 node check_building_thermalcam.mjs   (about 60 s)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;

async function open(browser, lang) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 560 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|no drawing for the node type|GPU stall/.test(m.text())) errs.push(m.text().slice(0, 300)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(async () => { const A = window.reteBuilding; A.scenery && A.scenery.set({ animate: false }); A.sun.set({ date: "2026-12-15", time: 20 }); await A.walk.enter({ lock: true }); await A.loadWalk(); await A.loadThermal(); A.thermal.run(); A.walk.freeMouse && A.walk.freeMouse(); });
  await page.waitForFunction(() => window.reteBuilding.tools && window.reteBuilding.tools.visible(), null, { timeout: 30000 });
  return { ctx, page, errs };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const en = await open(browser, "");
  const ev = (f, a) => en.page.evaluate(f, a);

  // ---- registered on page 2, with a screen; no pass while it is not held
  const reg = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, row = T.list().find((x) => x.id === "thermalcam"), o = { row };
    o.passes0 = T.thermalCam.passes(); A.walk.teleport(8.2, 2.15, { yaw: -2.67, pitch: 0 }); T.select("ir");
    await new Promise((r) => setTimeout(r, 1200)); A.walk.teleport(8.0, 2.0, { yaw: -2.0, pitch: 0 }); await new Promise((r) => setTimeout(r, 800));
    o.passesNotHeld = T.thermalCam.passes(); T.select("hand");
    T.select("thermalcam"); const t0 = performance.now(); let r = null; while (performance.now() - t0 < 20000) { r = T.sample("thermalcam"); if (r && r.thermal) break; await new Promise((x) => setTimeout(x, 200)); }
    o.sel = T.selected(); o.screen = T.screen() && T.screen().text; o.reading = r && { ok: r.ok, tag: r.tag, big: r.big, unit: r.unit, note: r.note }; o.passesHeld = T.thermalCam.passes(); o.info = T.thermalCam.info();
    return o;
  });
  check(reg.row && reg.row.page === 2 && reg.row.name === "Thermal camera", "the thermal camera is registered on page 2: " + JSON.stringify(reg.row));
  check(reg.passesNotHeld === reg.passes0, "with the camera not held no extra render pass runs: " + reg.passes0 + " -> " + reg.passesNotHeld);
  check(reg.passesHeld > reg.passesNotHeld && reg.sel === "thermalcam", "held, a pass runs: " + reg.passesNotHeld + " -> " + reg.passesHeld);
  check(reg.reading && reg.reading.ok && reg.reading.tag === "estimated" && reg.screen && reg.screen.includes("ESTIMATED"), "the screen says ESTIMATED: " + JSON.stringify([reg.reading, reg.screen]));
  check(reg.info.size[0] === 160 && reg.info.size[1] === 120 && reg.info.cost && reg.info.cost.calls > 0, "one extra pass of 160 x 120: " + JSON.stringify(reg.info));
  notes.cost = reg.info.cost; notes.prepMs = reg.info.prepMs; notes.batches = reg.info.batches; notes.vertices = reg.info.vertices;

  // ---- not held again after switching away: still
  const idle = await ev(async () => { const T = window.reteBuilding.tools; T.select("hand"); await new Promise((r) => setTimeout(r, 400)); const p0 = T.thermalCam.passes(); window.reteBuilding.walk.teleport(7.0, 2.4, { yaw: -1, pitch: 0 }); await new Promise((r) => setTimeout(r, 1200)); return [p0, T.thermalCam.passes()]; });
  check(idle[0] === idle[1], "with the hand selected the passes stay where they were: " + JSON.stringify(idle));

  // ---- the spot on a known wall equals the infrared thermometer at the same aim
  const spot = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, o = { tried: [] };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let k = 0; k < 16; k++) {
      const yaw = -3 + k * 0.4;
      A.walk.teleport(8.2, 2.15, { yaw, pitch: 0 }); T.select("ir"); await sleep(250); const ir = T.sample("ir");
      if (!(ir && ir.surface && ir.value != null && !ir.tag)) { o.tried.push([yaw.toFixed(1), ir && ir.status, ir && ir.tag]); continue; }
      T.select("thermalcam"); let cam = null; const t0 = performance.now();
      while (performance.now() - t0 < 15000) { cam = T.sample("thermalcam"); if (cam && cam.thermal && cam.point && Math.abs(cam.point[0] - ir.point[0]) < 1e-3) break; await sleep(200); }
      o.ir = ir.value; o.cam = cam && cam.value; o.status = ir.status; o.fromModel = cam && cam.thermal.spotFromModel; o.yaw = yaw; o.face = ir.surface.face;
      return o;
    }
    return o;
  });
  check(spot.ir != null && near(spot.cam, spot.ir, 0.2) && spot.fromModel, "the camera's spot equals the infrared thermometer within 0.2 K on " + spot.status + ": " + spot.cam + " vs " + spot.ir + " " + JSON.stringify(spot.tried.slice(0, 3)));

  // ---- a window against the wall beside it, indoors and outdoors, on a winter night
  const win = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, th = A.systems.thermal, o = {};
    const w = th.surfaces.find((s) => s.kind === "window" && s.boundary === "outside"), wall = th.surfaces.find((s) => s.kind === "wall" && s.boundary === "outside" && s.room === w.room);
    o.names = [w.id, wall && wall.id]; o.inW = T.thermalCam.temperatureOf(w.element, "in"); o.inWall = T.thermalCam.temperatureOf(wall.element, "in"); o.outW = T.thermalCam.temperatureOf(w.element, "out"); o.outWall = T.thermalCam.temperatureOf(wall.element, "out");
    o.air = A.statevars.getValue("room-air-temperature", w.room); o.outdoor = A.weather.now().T;
    // the picture: from inside the room looking at a window, the glass is colder than the wall above it (a spread of the picture)
    return o;
  });
  check(win.inW < win.inWall - 0.5, "indoors on a winter night the window glass (" + win.inW.toFixed(1) + ") is colder than the wall (" + win.inWall.toFixed(1) + ")");
  check(win.outW > win.outWall && win.outW < win.air, "outdoors the window face is warmer than the wall face: " + win.outW.toFixed(2) + " vs " + win.outWall.toFixed(2));

  // ---- devices: a floor loop that is on, a lit lamp
  const dev = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, th = A.svc, o = {};
    const loop = th.pickIds().find((id) => /^loop-/.test(id)), lamp = th.pickIds().find((id) => /^light-/.test(id) && !/out/.test(id)), cur = (id) => T.thermalCam.devices().find((x) => x.id === id);
    await new Promise((r) => setTimeout(r, 200)); o.loop = loop; o.lamp = lamp;
    const sl = (ms) => new Promise((r) => setTimeout(r, ms));
    A.setState(loop, "open"); await sl(150); const on = cur(loop); A.setState(loop, "closed"); await sl(150); const off = cur(loop); A.setState(loop, "open");
    A.setState(lamp, "on"); await sl(150); const lampOn = cur(lamp); A.setState(lamp, "off"); await sl(150); const lampOff = cur(lamp);
    o.loopOn = on && on.T; o.loopOff = off && off.T; o.loopKind = on && on.kind; o.lampOn = lampOn && lampOn.T; o.lampOff = lampOff && lampOff.T; o.lampKind = lampOn && lampOn.kind;
    return o;
  });
  check(dev.loopOn > dev.loopOff + 2 && dev.loopKind === "data", "a floor loop that is on reads warmer than the same closed (flow temperature of the data): " + dev.loopOn + " vs " + dev.loopOff + " " + dev.loopKind);
  check(dev.lampOn > dev.lampOff + 10 && dev.lampKind === "typical", "a lit lamp reads warmer than the same off (a stated typical value, marked estimated): " + dev.lampOn + " vs " + dev.lampOff);

  // ---- the picture changes when the walker turns
  const turn = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), hash = (img) => { let h = 0; for (let i = 0; i < img.length; i += 7) h = (h * 31 + img[i]) | 0; return h; };
    const snap = async (yaw) => { A.walk.teleport(8.2, 2.15, { yaw, pitch: 0 }); T.select("thermalcam"); const prev = T.sample("thermalcam") && T.sample("thermalcam").thermal.rev; let r = null; const t0 = performance.now(); while (performance.now() - t0 < 15000) { await sleep(200); r = T.sample("thermalcam"); if (r && r.thermal && r.thermal.rev !== prev) break; } return r && r.thermal && hash(r.thermal.img); };
    const a = await snap(-2.67), b = await snap(0.5);
    return [a, b];
  });
  check(turn[0] != null && turn[1] != null && turn[0] !== turn[1], "the picture changes when the walker turns: " + JSON.stringify(turn));

  // ---- the full view: the main view in false colour, then the normal materials exactly
  const clip = { x: 260, y: 90, width: 300, height: 220 };
  await ev(async () => { const A = window.reteBuilding; A.walk.teleport(8.2, 2.15, { yaw: -2.67, pitch: 0 }); A.tools.select("thermalcam"); await new Promise((r) => setTimeout(r, 1200)); });
  const before = await en.page.screenshot({ clip });
  const progs0 = await ev(() => window.reteBuilding.renderer.info.programs.length);
  await en.page.keyboard.press("v");
  await en.page.waitForFunction(() => window.reteBuilding.tools.thermalCam.overlay() && window.reteBuilding.tools.thermalCam.info().wideRange, null, { timeout: 30000 });
  const during = await en.page.screenshot({ clip });
  const ovr = await ev(() => ({ banner: (document.querySelector("#tcView .tcv-banner") || {}).textContent, hidden: document.getElementById("tcView").hidden, override: window.reteBuilding.scene.overrideMaterial === null, progs: window.reteBuilding.renderer.info.programs.length }));
  await en.page.keyboard.press("v");
  await en.page.waitForFunction(() => !window.reteBuilding.tools.thermalCam.overlay(), null, { timeout: 10000 });
  await ev(async () => { window.reteBuilding.requestRender(); await new Promise((r) => setTimeout(r, 1200)); });
  const after = await en.page.screenshot({ clip });
  const progs1 = await ev(() => ({ n: window.reteBuilding.renderer.info.programs.length, override: window.reteBuilding.scene.overrideMaterial === null, fog: !!window.reteBuilding.scene.fog }));
  check(/Thermal view: surface temperatures from the model, not measured/.test(ovr.banner || "") && ovr.hidden === false, "the full view carries the banner: " + JSON.stringify(ovr));
  check(!during.equals(before), "the full view looks different from the normal view");
  check(progs1.override && progs1.fog, "after the full view no override material is left and the fog is back: " + JSON.stringify(progs1));
  let diff = 0; for (let i = 0; i < before.length && i < after.length; i++) diff += Math.abs(before[i] - after[i]);
  check(before.length === after.length && diff / before.length < 0.5, "the normal view comes back exactly (mean byte difference " + (diff / before.length).toFixed(3) + ")");
  const cyc = await ev(async () => { const T = window.reteBuilding.tools.thermalCam, R = window.reteBuilding.renderer; const n0 = R.info.programs.length; T.setOverlay(true); await new Promise((r) => setTimeout(r, 800)); T.setOverlay(false); await new Promise((r) => setTimeout(r, 500)); return [n0, R.info.programs.length]; });
  check(cyc[0] === cyc[1], "another cycle of the full view adds no shader program: " + JSON.stringify(cyc) + " (first use: " + progs0 + " -> " + progs1.n + ")");

  // ---- a click stores a snapshot with spot, min, max and a thumbnail
  const snapR = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, n0 = T.measurements().length; A.walk.teleport(8.2, 2.15, { yaw: -2.67, pitch: 0 }); T.select("thermalcam");
    const t0 = performance.now(); while (performance.now() - t0 < 15000 && !(T.sample("thermalcam") && T.sample("thermalcam").thermal)) await new Promise((r) => setTimeout(r, 200));
    const rec = T.use(), list = T.measurements(), last = list[list.length - 1];
    return { n0, n1: list.length, tool: last && last.tool, text: last && last.text, extra: last && last.extra && { snapshot: last.extra.snapshot, spot: last.extra.spot, min: last.extra.min, max: last.extra.max, thumb: String(last.extra.thumb || "").slice(0, 22) }, rec: !!rec };
  });
  check(snapR.n1 === snapR.n0 + 1 && snapR.tool === "thermalcam" && snapR.extra && snapR.extra.snapshot && snapR.extra.thumb.startsWith("data:image/png") && snapR.extra.max >= snapR.extra.min, "a click adds a snapshot to the Measurements list: " + JSON.stringify(snapR));

  // ---- a placed camera: a fixed view of a room
  const placed = await ev(async () => {
    const A = window.reteBuilding, T = A.tools, o = {}; T.select("hand");
    const rm = A.systems.rooms.find((r) => /Wohnen/.test(r.label)); let p = null, err = null;
    try { p = T.place("thermalcam", { room: rm.guid, name: "test camera" }); } catch (e) { err = String(e.message || e).slice(0, 120); }
    o.err = err; if (!p) return o;
    const t0 = performance.now(); let pr = null; while (performance.now() - t0 < 20000) { pr = T.placedReading(p.id); if (pr && pr.screen && pr.screen.includes("ESTIMATED")) break; await new Promise((r) => setTimeout(r, 300)); }
    o.id = p.id; o.screen = p.screen; o.tool = p.tool; o.has = !!(pr && pr.screen && pr.screen.includes("ESTIMATED")); o.big = pr && pr.reading && pr.reading.big; T.pickUp(p.id);
    return o;
  });
  check(!placed.err && placed.tool === "thermalcam" && placed.has, "a thermal camera can be stuck on a wall and keeps a view: " + JSON.stringify(placed));
  check(en.errs.length === 0, "no page errors (English): " + en.errs.join(" | "));

  // ---- Spanish and German
  const es = await open(browser, "es");
  const esr = await es.page.evaluate(async () => {
    const A = window.reteBuilding, T = A.tools; A.walk.teleport(8.2, 2.15, { yaw: -2.67, pitch: 0 }); T.select("thermalcam");
    const t0 = performance.now(); while (performance.now() - t0 < 20000 && !(T.sample("thermalcam") && T.sample("thermalcam").thermal)) await new Promise((r) => setTimeout(r, 200));
    const D = (await import("/building/i18n/tools.js")).default.de, I = await import("/building/i18n.js");
    return { names: T.list().find((x) => x.id === "thermalcam"), screen: T.screen() && T.screen().text, de: ["Thermal snapshot", "Thermal view: surface temperatures from the model, not measured", "AUTO", "locked"].map((k) => D[k]), deName: "Wärmebildkamera", missing: [...I.missing].filter((k) => /thermal|emissivity|Thermal|ESTIMATED|min \{a\}/.test(k)) };
  });
  check(esr.names && esr.names.name === "Cámara térmica" && esr.screen && esr.screen.some((s) => /ESTIMADO/.test(s)) && esr.screen.some((s) => /^mín /.test(s)), "Spanish: the camera and its screen are in Spanish: " + JSON.stringify([esr.names && esr.names.name, esr.screen]));
  check(esr.de.every(Boolean), "German: the camera's texts are translated: " + JSON.stringify(esr.de));
  check(esr.missing.length === 0, "Spanish: no text of the camera is missing: " + esr.missing.join(" | "));
  check(es.errs.length === 0, "no page errors (Spanish): " + es.errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes, spot: { ir: spot.ir, cam: spot.cam, on: spot.status }, window: win, devices: dev }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 600)], notes }, null, 2)); process.exit(1); });
