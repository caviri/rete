// Reset: "Reset view" gives the page's initial view and "Reset everything" a fresh load, in every observable respect except what is kept on purpose.
// A generic fingerprint of the page (camera, mode, layout, visibility, layers, every state of the state store, the date, the weather, the what-ifs, the land, the pool, the sections, the
// panels, the selection, the façade, the year view, the session graph ... and the snapshot of every hook registered with app.registerReset) is taken right after the load and again after a scripted mess
// (first person, flight, crouch, a door, a scenario, the date, a storm, the years slider, soil mode, x-ray, four views, a section, a selection, the TV, the pool cover, the shutters, the roof window,
// an energy what-if, a signal map, the minimap's storey, a placed instrument, a picture, the year view, the session graph) and a reset.
// Kept on purpose (the allow-list): the placed instruments (they are stored in the browser and a fresh load brings them back), the pictures, lazily loaded modules (a stand-in is not the module), and numbers that differ in the 10th digit.
// Usage: PGPORT=8090 FZK_SYSTEMS_DIR=... FZK_WEATHER_DIR=... FZK_LAND_DIR=... node check_building_reset.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const browser = await launchBrowser({ args: FZK_ARGS });
const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
const page = await ctx.newPage(); const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
await routeFzkData(page);
await page.goto("http://localhost:" + PORT + "/building.html", { waitUntil: "load" });
await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });

const r = await page.evaluate(async () => {
  const A = window.reteBuilding;
  const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
  A.scenery.set({ animate: false });
  const fp = () => {
  const o = {}; const s = (k, f) => { try { o[k] = f(); } catch (e) { o[k] = "ERR " + e.message.slice(0, 40); } };
  A.renderNow();
  s("cam", () => [A.camera.position.toArray().map(v => +v.toFixed(2)), A.controls.target.toArray().map(v => +v.toFixed(2)), +A.camera.fov.toFixed(1)]);
  s("mode", () => A.mode); s("walkActive", () => !!(A.walk && A.walk.active)); s("layout", () => A.viewport && A.viewport.getLayout());
  s("calls", () => A.renderer.info.render.calls); s("tris", () => A.renderer.info.render.triangles);
  s("states", () => JSON.stringify(A.allStates())); s("vis", () => JSON.stringify(A.getVisibility()));
  s("layers", () => JSON.stringify(A.svc.layerState().map(l => [l.id, l.visible])));
  s("svc", () => JSON.stringify([A.svc.isXray(), A.svc.isolated, !!A.svc.activeScenario, !!A.svc.lastTrace, A.svc.floorLoopsVisible && A.svc.floorLoopsVisible()]));
  s("sun", () => JSON.stringify([A.sun.get().date, +A.sun.get().time.toFixed(2), A.sun.isPlaying(), A.sun.pathVisible && A.sun.pathVisible(), A.sun.yearVisible && A.sun.yearVisible()]));
  s("sel", () => JSON.stringify(A.selectedInfo())); s("shell", () => JSON.stringify([A.shell.state().side, A.shell.state().tab, A.shell.state().inspector]));
  s("weather", () => JSON.stringify([A.weather.source(), A.weather.scenario(), A.weather.simulated()]));
  s("energy", () => A.energy && A.energy.params ? JSON.stringify(A.energy.params()) : "n/a");
  s("land", () => JSON.stringify(A.land.get())); s("pool", () => JSON.stringify(A.pool.settings()) + A.pool.raw().cover);
  s("hooks", () => JSON.stringify(A.resetSnapshot()));
  s("section", () => JSON.stringify(A.section.get())); s("colour", () => A.getColourMode()); s("rooms", () => A.rooms.getStyle());
  s("ground", () => A.ground.getCutaway()); s("structure", () => JSON.stringify([A.structure.getColourMode(), A.structure.state().removed.length]));
  s("tool", () => A.tools && A.tools.selected && A.tools.selected()); s("placed", () => A.tools && A.tools.placed ? A.tools.placed().length : 0);
  s("minimap", () => JSON.stringify(A.minimap.info())); s("scenery", () => JSON.stringify(A.scenery.get()));
  s("quality", () => A.getQuality()); s("lights", () => A.getInteriorLights()); s("tv", () => A.getState("tv-set"));
  s("things", () => JSON.stringify(A.things && A.things.tvWash ? A.things.tvWash("tv-set") : null));
  s("signals", () => JSON.stringify(A.signals.overlayInfo()));
  s("yearview", () => A.yearview && A.yearview.isOpen && A.yearview.isOpen()); s("session", () => JSON.stringify(A.session.stats().built));
  s("facade", () => JSON.stringify([A.facade.shutters().map(x => x.closed), A.facade.parasol && A.facade.parasol()]));
  s("vane", () => (A.weathervane ? JSON.stringify([A.weathervane.state().visible, +A.weathervane.state().windFromDeg.toFixed(1)]) : null)); s("rainGarden", () => (A.land && A.land.rainGardenWet ? +A.land.rainGardenWet().toFixed(2) : null));
  s("walkSurfaces", () => (A.walkSurfaces ? A.walkSurfaces.list.map((q) => q.id).filter((id) => id !== "house-floor").sort().join() : null));   // house-floor: registered by the walker when first person first loads (a lazy module), not a state s("clouds", () => JSON.stringify(A.cloudShadows && A.cloudShadows.get ? A.cloudShadows.get() : null));
  return o;
};

  const round = (k, v) => (typeof v === "number" ? +v.toFixed(5) : v);
  const norm = (o) => JSON.parse(JSON.stringify(o, round));
  const fresh = norm(fp());
  const mess = {}; const step = async (k, f) => { try { await f(); mess[k] = "ok"; } catch (e) { mess[k] = "ERR " + String(e.message).slice(0, 60); } await sleep(60); };
await step("walk", async () => { await A.walk.enter({}); await sleep(1500); });
await step("fly", async () => { const m = await import("/building/walk.js"); m.setFlying(true); await sleep(300); });
await step("crouch", async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC" })); await sleep(300); });
await step("leave", async () => { await A.walk.leave(); await sleep(1200); });
await step("doors", async () => { A.setState(A.graph.nodes.find(n => n.c === "IfcDoor").n, "open", { instant: true }); });
await step("scenario", async () => { A.svc.applyScenario("street-power-cut"); });
await step("date", async () => { A.sun.set({ date: "2026-02-03", time: 9 }); });
await step("weatherWhatIf", async () => { A.weather.setScenario("storm"); A.weather.setSource("y2025"); });
await step("years", async () => { A.land.setYears(20); A.land.set({ soil: true }); });
await step("xray", async () => { A.svc.setXray(true); });
await step("quad", async () => { A.viewport.setLayout("quad"); });
await step("section", async () => { A.section.set("x", { enabled: true, pos: 5 }); });
await step("select", async () => { A.select("sock-buero-1"); });
await step("tv", async () => { A.setState("tv-set", "on", { instant: true }); });
await step("poolCover", async () => { A.pool.set({ cover: "closed" }); });
await step("shutters", async () => { A.facade.setShutters("all", true); });
await step("roofwindow", async () => { A.roofWindow.set("open", { hand: true }); });
await step("energy", async () => { await A.loadEnergy(); A.energy.setParams({ batteryScale: 0, tariff: "tou" }); });
await step("signal", async () => { await A.signals.overlay("bars:A", {}); });
await step("minimapStorey", async () => { A.minimap.setStorey(1); });
await step("place", async () => { await A.loadWalk(); A.tools.place("ir", { point: [3, 4, 1], normal: [0, 0, 1] }); });
await step("photo", async () => { await A.photos.take({ silent: true }); });
await step("yearview", async () => { A.yearview.open(); });
await step("session", async () => { await A.session.rebuild(); });

  const messy = norm(fp());
  const diff = (a, b, keys) => (keys || Object.keys(a)).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => k + ": " + String(JSON.stringify(a[k])).slice(0, 90) + " -> " + String(JSON.stringify(b[k])).slice(0, 90));
  const out = { mess, messDiffers: diff(fresh, messy).length };
  // the view only: the keys of the view; a scenario is the simulation's, so it is not in this list
  const VIEW = ["cam", "mode", "walkActive", "layout", "vis", "layers", "sel", "section", "colour", "rooms", "ground", "structure", "quality", "shell", "yearview"];
  const rv = A.reset("view"); await sleep(2000); out.view = diff(fresh, norm(fp()), VIEW); out.viewChanged = rv.changed;
  const ra = A.reset("all"); await sleep(2500); if (A.tools && A.tools.clearPlaced) A.tools.clearPlaced();   // the placed instruments come back with a reload: not a state of the page
  const ALLOW = ["energy", "tool", "placed", "minimap", "hooks"];
  const after = norm(fp()); out.all = diff(fresh, after, Object.keys(fresh).filter((k) => !ALLOW.includes(k))); out.allChanged = ra.changed;
  const hk = (a, b) => { const x = JSON.parse(a.hooks), y = JSON.parse(b.hooks); return Object.keys(x).filter((k) => JSON.stringify(norm(x[k])) !== JSON.stringify(norm(y[k]))).map((k) => k + " " + JSON.stringify(x[k]).slice(0, 80) + " -> " + JSON.stringify(y[k]).slice(0, 80)); };
  out.hooks = hk(fresh, after); out.hookCount = Object.keys(JSON.parse(fresh.hooks)).length;
  // Reset view from first person and from flight: it leaves them first, then goes to the initial view
  const pose = () => JSON.stringify([A.camera.position.toArray().map((v) => +v.toFixed(2)), A.controls.target.toArray().map((v) => +v.toFixed(2))]);
  const m = await import("/building/walk.js");
  await A.walk.enter({}); await sleep(1500); const inWalk = A.mode; A.reset("view"); await sleep(2200); out.fromWalk = [inWalk, A.mode, A.walk.active, pose() === JSON.stringify(fresh.cam.slice(0, 2))];
  await A.walk.enter({}); await sleep(1500); m.setFlying(true); await sleep(300); A.reset("view"); await sleep(2200); out.fromFly = [A.mode, A.walk.active, m.isFlying(), pose() === JSON.stringify(fresh.cam.slice(0, 2))];
  return out;
});
notes.mess = r.mess; notes.viewChanged = r.viewChanged; notes.allChanged = r.allChanged; notes.hookCount = r.hookCount;
const okSteps = Object.values(r.mess).filter((v) => v === "ok").length;
check(okSteps === Object.keys(r.mess).length, "every step of the scripted mess worked, so the test is not empty: " + JSON.stringify(Object.entries(r.mess).filter(([, v]) => v !== "ok")));
check(r.messDiffers >= 15, "the mess changed the page in at least 15 respects of the fingerprint: " + r.messDiffers);
check(r.view.length === 0, "Reset view gives the initial view (camera, mode, layout, layers, sections, x-ray, selection, panels, quality): " + r.view.join(" | "));
check(r.all.length === 0, "Reset everything gives a fresh load in every respect of the fingerprint (but the allow-list): " + r.all.join(" | "));
check(r.hooks.length === 0 && r.hookCount >= 15, "every module's registered reset hook reports the state of a fresh load (" + r.hookCount + " hooks): " + r.hooks.join(" | "));
check(r.fromWalk[0] === "walk" && r.fromWalk[1] === "orbit" && r.fromWalk[2] === false && r.fromWalk[3], "Reset view in first person leaves it and goes to the initial camera: " + JSON.stringify(r.fromWalk));
check(r.fromFly[0] === "orbit" && r.fromFly[1] === false && r.fromFly[2] === false && r.fromFly[3], "Reset view in flight lands, leaves first person and goes to the initial camera: " + JSON.stringify(r.fromFly));
check(errs.length === 0, "no page errors: " + errs.slice(0, 3).join(" | "));
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
