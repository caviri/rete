// The VISION MODES of the FZK-Haus viewer (docs/building/vision.js, vision-modes.js, vision-extras.js, vision-ui.js, vision-boot.js): the whole house repainted by one quantity (Thermal, Noise,
// Air), see-through, the storeys as layers, with a HUD.
// Checked: nothing is made before a mode is first used (the stand-in, no HUD, the default view's draw calls under the budget); each mode switches on with real input (the key B, the chip and its
// menu, the HUD's own buttons, the View menu) and the picture changes; the colour of the floor of two rooms with different values is the colour of the legend's palette at the model's value
// (the inferno ramp in Thermal, viridis in Noise, the data's own CO2 thresholds in Air); readPixels on a floor equals the legend colour; Thermal is not one colour; the noise ramp rises in lightness; the legend names the unit and the range and the tag says SIMULATED or ESTIMATED; Normal comes back
// pixel-identical (a screenshot and the canvas) and with the draw calls it had; a storey chip isolates one storey and Explode lifts the storeys; a state change (the television on, a person
// and a window in the bedroom) changes the colour of the right room and not of a closed-off one; the probe reads the model's own value of the room under the pointer; the rings stop moving
// when no source is on and under prefers-reduced-motion, and an idle page draws no frame; the section cut and X-ray combine; a mode registered by another module appears in the switch, the
// menu and the palette; Spanish and German; a phone width keeps the controls on screen; the first use allocates little (geometries, textures) and no page error. Screenshots of each mode:
// tests/gate/.cache/vision/.
// Usage: PGPORT=8090 FZK_SYSTEMS_DIR=... FZK_LAND_DIR=... node check_building_vision.mjs   (about 3 minutes)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, DRAW_CALL_BUDGET, readSystemsJson } from "./_fzk_data.mjs";
import { mkdirSync } from "node:fs";

const PORT = process.env.PGPORT || "8090", SHOTS = new URL("../.cache/vision/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
mkdirSync(SHOTS, { recursive: true });
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const data = await readSystemsJson();
if (!data.acoustics || !data.air) { console.log(JSON.stringify({ verdict: "SKIP", note: "this data has no air or acoustics section (before 2026-12-04)" })); process.exit(0); }
const AC = data.acoustics, room = (l) => AC.rooms.find((r) => r.label === l);
const WOHNEN = room("Wohnen").guid, BAD = room("Bad").guid, SCHLAF = room("Schlafzimmer").guid, FLUR = room("Flur").guid;
const winSchlaf = data.air.openings.find((o) => o.room === SCHLAF && /Fenster/.test(o.label)) || data.air.openings.find((o) => o.room === SCHLAF);
const doorGuids = AC.separations.filter((s) => s.kind === "door").map((d) => d.element);

const browser = await launchBrowser({ args: FZK_ARGS });
const step = (m) => console.error("[step] " + m);
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1400, height: 860 }, locale: o.lang || "en", reducedMotion: o.reduced ? "reduce" : "no-preference", hasTouch: !!o.touch });
  const page = await ctx.newPage(), errs = [];
  page.on("pageerror", (e) => { errs.push(String(e).slice(0, 300)); console.error("[pageerror] " + String(e).slice(0, 300)); });
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|no drawing for the node type|GPU stall/.test(m.text())) { errs.push("console: " + m.text().slice(0, 300)); console.error("[console] " + m.text().slice(0, 600)); } });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${o.lang && o.lang !== "en" ? "?lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const calls0 = await page.evaluate(() => { const A = window.reteBuilding; A.renderNow(); return A.renderer.info.render.calls; });
  await page.evaluate(async () => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-12-15", time: 14 }); await A.loadThermal(); A.thermal.run(); await new Promise((r) => setTimeout(r, 800)); });
  const ev = (f, a) => Promise.race([page.evaluate(f, a), new Promise((_, rj) => setTimeout(() => rj(new Error("page call took more than 90 s: " + String(f).slice(0, 120))), 90000))]);
  return { ctx, page, errs, ev, calls0, wait: (ms) => page.waitForTimeout(ms) };
}
// every door closed, every source off, nobody home, the air at the outdoor value: the same recipe as the Services sections' check
const QUIET = ([doors, win]) => {
  const A = window.reteBuilding;
  for (const d of doors) A.setState(d, "closed");
  for (const [n, s] of [["hrv-unit", "off"], ["hp-outdoor", "off"], ["pool-pump", "off"], ["tv-set", "standby"], ["cooker-hood", "off"], [win, "closed"]]) { try { A.setState(n, s); } catch (e) { /* not there */ } }
  for (const s of A.acoustics.sources()) A.acoustics.setMode(s.id, null);
  for (const r of A.air.rooms()) A.air.setOccupancy(r.guid, 0);
  A.air.reset();
};
// the colour of the canvas at the floor of a room, read in the same task as the render (the drawing buffer is valid until the task ends); a 5 x 5 mean round the projected point.
// The point is the floor of the room at a place where the plan has no wall: the middle of the room's polygon (the largest inscribed box is not needed for this house)
const PIXEL = ([guid, side, exact]) => {   // exact: also readPixels of the drawing buffer at the point, and the probe's value there with the legend's colour for it
  const A = window.reteBuilding, r = A.systems.rooms.find((x) => x.guid === guid), poly = r.polygon;
  // the point of the room's floor furthest from its walls (a grid search): no wall, door or stair edge under the pixels
  const segD = (x, y, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], k = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(x - a[0] - k * dx, y - a[1] - k * dy); };
  const inside = (x, y) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) if ((poly[i][1] > y) !== (poly[j][1] > y) && x < (poly[j][0] - poly[i][0]) * (y - poly[i][1]) / (poly[j][1] - poly[i][1]) + poly[i][0]) c = !c; return c; };
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]); let cx = 0, cy = 0, best = -1;
  for (let x = Math.min(...xs); x <= Math.max(...xs); x += 0.1) for (let y = Math.min(...ys); y <= Math.max(...ys); y += 0.1) if (inside(x, y)) { let d = 1e9; for (let i = 0; i < poly.length; i++) d = Math.min(d, segD(x, y, poly[i], poly[(i + 1) % poly.length])); if (d > best) { best = d; cx = x; cy = y; } }
  const z = r.z0 + 0.02 + A.vision.offsetAtZ(r.z0 + 0.5), v = A.camera.position.clone().set(cx, cy, z + (side || 0)).project(A.camera);
  A.renderNow();
  let gl = null;
  if (exact) { const g0 = A.renderer.getContext(), c0 = A.renderer.domElement, b = new Uint8Array(4); g0.readPixels(Math.round((v.x * 0.5 + 0.5) * c0.width), Math.round((v.y * 0.5 + 0.5) * c0.height), 1, 1, g0.RGBA, g0.UNSIGNED_BYTE, b); gl = [b[0], b[1], b[2]]; }
  const cv = A.renderer.domElement, c2 = document.createElement("canvas"); c2.width = cv.width; c2.height = cv.height; const g = c2.getContext("2d"); g.drawImage(cv, 0, 0);
  const px = Math.round((v.x * 0.5 + 0.5) * cv.width), py = Math.round((-v.y * 0.5 + 0.5) * cv.height);
  const d = g.getImageData(px - 2, py - 2, 5, 5).data; let rr = 0, gg = 0, bb = 0; for (let i = 0; i < d.length; i += 4) { rr += d[i]; gg += d[i + 1]; bb += d[i + 2]; }
  const n = d.length / 4, clientAt = [(v.x * 0.5 + 0.5) * cv.clientWidth, (-v.y * 0.5 + 0.5) * cv.clientHeight], out = { rgb: [rr / n, gg / n, bb / n].map((x) => Math.round(x)), at: [px, py], clientAt };
  if (exact) { const rc = cv.getBoundingClientRect(), pr = A.vision.probeAt(rc.left + clientAt[0], rc.top + clientAt[1]); out.gl = gl; out.probe = pr && { value: pr.value, kind: pr.kind, what: pr.what }; out.want = pr && pr.value != null ? A.vision.colourFor(pr.value) : null; }
  return out;
};
const canvasHash = () => {
  const A = window.reteBuilding; A.renderNow(); const cv = A.renderer.domElement, c2 = document.createElement("canvas"); c2.width = 480; c2.height = 300; const g = c2.getContext("2d"); g.drawImage(cv, 0, 0, 480, 300);
  const d = g.getImageData(0, 0, 480, 300).data; let h = 0; for (let i = 0; i < d.length; i += 3) h = (h * 31 + d[i]) | 0; return h;
};
// CIE lightness L* of an sRGB colour (0 to 255 a channel)
const lstar = ([r, g, b]) => { const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }, Y = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); return Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const cosine = (a, b) => (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b) || 1);
// a pixel is "the palette colour at the value" when it points the same way in colour space (the room's glow and the ghost sheets over the floor only add light of the same hue) and is not much darker
const likeColour = (px, want) => cosine(px, want) > 0.97 && Math.hypot(...px) / (Math.hypot(...want) || 1) > 0.8 && Math.hypot(...px) / (Math.hypot(...want) || 1) < 2.1;

const en = await openPage(), { errs, ev, page, wait } = en;
check(en.calls0 <= DRAW_CALL_BUDGET, "the default view at load draws " + en.calls0 + " calls, budget " + DRAW_CALL_BUDGET);
const TOP = () => { const A = window.reteBuilding, c = A.camera, ctl = A.controls, b = A.houseBox; window.__cam = [c.position.toArray(), ctl.target.toArray()]; const cx = (b.min.x + b.max.x) / 2, cy = (b.min.y + b.max.y) / 2; ctl.target.set(cx, cy, 0); c.position.set(cx, cy - 0.05, 45); ctl.update(); A.renderNow(); };
const BACK = () => { const A = window.reteBuilding; A.camera.position.fromArray(window.__cam[0]); A.controls.target.fromArray(window.__cam[1]); A.controls.update(); A.renderNow(); };
await ev(QUIET, [doorGuids, winSchlaf.guid]);
await ev(() => window.reteBuilding.sun.set({ date: "2026-12-15", time: 14 }));

// ---- 0. nothing before the first use; the default view as it was
step("0 nothing before the first use");
const pre = await ev(() => { const A = window.reteBuilding; A.renderNow(); return { stub: A.vision.stub, hud: !!document.getElementById("visionHud"), chip: !!document.getElementById("visionChip"), calls: A.renderer.info.render.calls, mem: { ...A.renderer.info.memory }, progs: A.renderer.info.programs.length, mode: A.vision.mode(), active: A.vision.active() }; });
check(pre.stub === true && !pre.hud && pre.chip && pre.mode === "normal" && !pre.active, "before the first use app.vision is the stand-in, there is no HUD, the chip is in the top bar: " + JSON.stringify(pre));
notes.pre = pre;
await page.mouse.move(5, 5);
await ev(() => { window.reteBuilding.requestRender(); return new Promise((r) => setTimeout(r, 400)); });
const normalShot = await page.screenshot({ clip: { x: 340, y: 60, width: 1050, height: 740 } }), normalHash = await ev(canvasHash);

// ---- 1. each mode on with real input
step("1 key, chip, HUD, menu");
await page.keyboard.press("b");   // Normal -> Thermal (loads the module: a moment)
await page.waitForFunction(() => window.reteBuilding.vision.mode() === "thermal" && window.reteBuilding.vision.info().fade >= 1, null, { timeout: 60000 });
await ev(() => window.reteBuilding.vision.setFx({ scan: false })); await wait(500);
const th = await ev(() => { const A = window.reteBuilding, v = A.vision; return { mode: v.mode(), body: document.body.classList.contains("vision"), hud: !document.getElementById("visionHud").hidden, tag: document.querySelector("#visionHud .vh-tag").textContent, lt: document.querySelector("#visionHud .vh-lt").textContent, legend: v.legend(), info: v.info(), stub: v.stub, modes: v.modes().map((m) => m.id) }; });
check(th.mode === "thermal" && th.body && th.hud && th.stub === false, "B switches Thermal on and shows the HUD: " + JSON.stringify([th.mode, th.body, th.hud]));
check(/ESTIMATED/.test(th.tag) && /°C|°F/.test(th.lt), "the thermal tag says ESTIMATED and the legend its unit: " + th.tag + " / " + th.lt);
check(["normal", "thermal", "noise", "air"].every((m) => th.modes.includes(m)), "the modes are normal, thermal, noise, air: " + th.modes);
check(th.info.cost && th.info.cost.calls > 0 && th.info.cost.calls < 500, "a vision frame draws a few hundred calls at most: " + JSON.stringify(th.info.cost));
notes.thermalCost = th.info.cost;
// the house is not one colour: the surfaces of the house (walls, windows, floors, roof, doors) span at least a third of the legend between their 5th and 95th percentile, and no eighth of the legend holds most of them
const spread = await ev(() => {
  const V = window.reteBuilding.vision, st = V.state(), rg = V.legend().range, pts = []; let tot = 0;
  for (let i = 0; i < st.N; i++) { const x = st.slots[1].vals[i]; if (!Number.isFinite(x) || !st.counts[i] || st.meta[i].kind !== "surface") continue; pts.push([x, st.counts[i]]); tot += st.counts[i]; }
  pts.sort((p, q) => p[0] - q[0]); const at = (q) => { let a = 0; for (const [x, w] of pts) { a += w; if (a >= q * tot) return x; } return pts[pts.length - 1][0]; };
  const bins = new Array(8).fill(0); for (const [x, w] of pts) bins[Math.min(7, Math.max(0, Math.floor((x - rg[0]) / (rg[1] - rg[0]) * 8)))] += w;
  return { rg, p5: at(0.05), p95: at(0.95), bins: bins.map((b) => +(b / tot).toFixed(2)) };
});
check((spread.p95 - spread.p5) >= (spread.rg[1] - spread.rg[0]) / 3, "Thermal: the surfaces shown span at least a third of the legend (5th to 95th percentile " + spread.p5.toFixed(1) + " to " + spread.p95.toFixed(1) + " in " + spread.rg + ")");
check(Math.max(...spread.bins) < 0.75, "Thermal: no eighth of the legend holds 75 % of the house surfaces: " + JSON.stringify(spread.bins));
notes.thermalSpread = spread;
await page.screenshot({ path: SHOTS + "thermal.png" });
const thermalShot = await page.screenshot({ clip: { x: 340, y: 60, width: 1050, height: 740 } });
check(!thermalShot.equals(normalShot), "the Thermal picture differs from the normal one");
await ev(() => window.reteBuilding.vision.cycle(1)); await wait(900);
check((await ev(() => window.reteBuilding.vision.mode())) === "noise", "B again goes to Noise");
await page.click("#visionHud [data-mode=air]"); await wait(900);
check((await ev(() => window.reteBuilding.vision.mode())) === "air", "the HUD's own button switches Air on");
await page.click("#visionHud [data-mode=normal]"); await wait(700);
check((await ev(() => window.reteBuilding.vision.mode())) === "normal" && (await ev(() => document.getElementById("visionHud").hidden)), "the HUD's Normal button turns it off and hides the HUD");
await page.click("#visionChip"); await page.waitForSelector("[role=menu]", { timeout: 5000 });
const menuText = await ev(() => [...document.querySelectorAll("[role=menu] [role=menuitemradio],[role=menu] [role=menuitem],[role=menu] button")].map((b) => b.textContent.trim()).join("|"));
check(/Thermal/.test(menuText) && /Noise/.test(menuText) && /Air/.test(menuText), "the chip opens a menu with the modes: " + menuText.slice(0, 200));
await page.click("[role=menu] >> text=Noise"); await page.keyboard.press("Escape"); await wait(900);
check((await ev(() => window.reteBuilding.vision.mode())) === "noise", "the chip's menu switches Noise on");
await ev(() => window.reteBuilding.vision.setMode("normal")); await wait(700);
const mem1 = await ev(() => { window.reteBuilding.renderNow(); return { ...window.reteBuilding.renderer.info.memory }; });
check(mem1.geometries - pre.mem.geometries <= 60 && mem1.textures - pre.mem.textures <= 16, "the first use of the three modes made few geometries and textures (no copy of the scene): " + JSON.stringify([pre.mem, mem1]));
notes.memoryAfterFirstUse = [pre.mem, mem1];

// ---- 2. the colour of a room's floor is the legend's colour at the model's value
step("2 colours equal the legend");
await ev(() => { const A = window.reteBuilding; A.sun.set({ date: "2026-12-15", time: 14 }); A.vision.setFx({ scan: false }); });
// Thermal: two rooms with different air temperatures (the bath is heated more than the hall on this day?) - read both and take the two furthest apart
await ev(TOP);
await ev(async () => { const A = window.reteBuilding; await A.vision.setMode("thermal"); A.vision.setStorey("ground"); A.vision.setExplode(0); await new Promise((r) => setTimeout(r, 900)); });
await page.screenshot({ path: SHOTS + "thermal-ground.png" });
const tvals = await ev(() => { const A = window.reteBuilding; return A.systems.rooms.filter((r) => r.storey === 0).map((r) => [r.guid, A.statevars.getValue("room-air-temperature", r.guid)]); });
const tsorted = tvals.slice().sort((a, b) => a[1] - b[1]), tLo = tsorted[0], tHi = tsorted[tsorted.length - 1];
check(tHi[1] - tLo[1] > 0.4, "two ground-floor rooms differ in air temperature by more than 0.4 K: " + tLo[1] + " / " + tHi[1]);
for (const [name, [g, T]] of [["coldest", tLo], ["warmest", tHi]]) {
  const px = await ev(PIXEL, [g]), want = await ev((T) => window.reteBuilding.vision.colourFor(T), T);
  check(likeColour(px.rgb, want), "Thermal: the floor of the " + name + " ground-floor room (" + T.toFixed(1) + ") is the palette colour " + JSON.stringify(want) + ", the picture has " + JSON.stringify(px.rgb));
  notes["thermal_" + name] = { T, want, got: px.rgb };
}
const pxA = await ev(PIXEL, [tLo[0]]), pxB = await ev(PIXEL, [tHi[0]]);
check(dist(pxA.rgb, pxB.rgb) > 25, "the two rooms are painted differently: " + JSON.stringify([pxA.rgb, pxB.rgb]));
const palName = await ev(() => window.reteBuilding.vision.legend().palette);
check(palName === "inferno", "Thermal uses the inferno ramp by default (iron and grey are on the palette button): " + palName);

// Noise: the television on makes the living room loud; the bath stays as it was
await ev(async () => { const A = window.reteBuilding; await A.vision.setMode("noise"); });
await wait(800);
const nQuiet = { w: (await ev(PIXEL, [WOHNEN])).rgb, b: (await ev(PIXEL, [BAD])).rgb }, lvQuiet = await ev(() => Object.fromEntries(window.reteBuilding.acoustics.rooms().map((r) => [r.id, r.levelDbA])));
await page.screenshot({ path: SHOTS + "noise-quiet.png" });
await ev(() => window.reteBuilding.setState("tv-set", "on")); await wait(1200);
await page.screenshot({ path: SHOTS + "noise-tv.png" });
const nTv = { w: (await ev(PIXEL, [WOHNEN])).rgb, b: (await ev(PIXEL, [BAD])).rgb }, lv = await ev(() => Object.fromEntries(window.reteBuilding.acoustics.rooms().map((r) => [r.id, r.levelDbA])));
const wantTv = await ev((v) => window.reteBuilding.vision.colourFor(v), lv[WOHNEN]), noiseLeg = await ev(() => window.reteBuilding.vision.legend());
check(likeColour(nTv.w, wantTv), "Noise: the living room with the television on (" + lv[WOHNEN].toFixed(1) + " dB(A)) is the palette colour " + JSON.stringify(wantTv) + ", the picture has " + JSON.stringify(nTv.w));
check(dist(nTv.w, nQuiet.w) > 60, "the television on changes the living room's colour: " + JSON.stringify([nQuiet.w, nTv.w]));
// with every source off the model gives no level at all: the rooms are the "no model" grey, dark and without hue
check(lvQuiet[WOHNEN] == null && lvQuiet[BAD] == null && Math.hypot(...nQuiet.w) < 110 && Math.hypot(...nQuiet.b) < 110, "with no source on there is no level and the rooms are the dark no-data grey: " + JSON.stringify([lvQuiet[WOHNEN], lvQuiet[BAD], nQuiet.w, nQuiet.b]));
if (lv[BAD] != null) { const wantBadTv = await ev((v) => window.reteBuilding.vision.colourFor(v), lv[BAD]); check(likeColour(nTv.b, wantBadTv), "the bath with the television on (" + lv[BAD].toFixed(1) + " dB(A) through the walls) is the palette colour " + JSON.stringify(wantBadTv) + ": " + JSON.stringify(nTv.b)); }
check(lv[WOHNEN] > lv[BAD] + 5, "the living room is the loudest (the model's own numbers): " + [lv[WOHNEN], lv[BAD]].join(" "));
check(lstar(nTv.w) > lstar(nQuiet.w) + 25 && lstar(nTv.w) > lstar(nTv.b), "loud is light and quiet is dark (the ramp rises in lightness): " + JSON.stringify([nTv.w, nQuiet.w, nTv.b]));
check(noiseLeg.unit === "dB(A)" && noiseLeg.tag === "simulated" && noiseLeg.range[0] === 20 && noiseLeg.range[1] === 80, "the noise legend is in dB(A), 20 to 80, tagged simulated: " + JSON.stringify([noiseLeg.unit, noiseLeg.tag, noiseLeg.range]));
const rings = await ev(() => { const v = window.reteBuilding.vision; return { sources: v.def("noise").emitters().map((e) => ({ id: e.id, rings: e.rings.length, text: e.text })) }; });
check(rings.sources.some((s) => /sound-tv-set/.test(s.id) && s.rings >= 1), "the television that is on is an emitter with rings: " + JSON.stringify(rings));
check((await ev(() => window.reteBuilding.isAnimating())) === true, "while a source is on the rings animate (a ticker is running)");
const noisePins = await ev(() => window.reteBuilding.visionUi.pins());
check(noisePins.some((p) => /Tele|TV|55/i.test(p.text)), "the television has a mark on the picture: " + JSON.stringify(noisePins).slice(0, 300));
await ev(() => window.reteBuilding.setState("tv-set", "standby")); await wait(500);

// Air: a person and the window in the bedroom; the CO2 colour follows the data's thresholds and the window brings it down
await ev(async ([g, w]) => { const A = window.reteBuilding; await A.vision.setMode("air"); A.air.setOccupancy(g, 3); A.air.step(5400); await new Promise((r) => setTimeout(r, 800)); }, [SCHLAF, winSchlaf.guid]);
await page.screenshot({ path: SHOTS + "air-people.png" });
const co2a = await ev((g) => window.reteBuilding.air.state().rooms[g].co2Ppm, SCHLAF), aLeg = await ev(() => window.reteBuilding.vision.legend());
const aPx = await ev(PIXEL, [SCHLAF]), aWant = await ev((v) => window.reteBuilding.vision.colourFor(v), co2a), flurBefore = (await ev(PIXEL, [BAD])).rgb;
check(co2a > 800 && likeColour(aPx.rgb, aWant), "Air: the bedroom with three persons for 90 minutes (" + Math.round(co2a) + " ppm) is the palette colour " + JSON.stringify(aWant) + ", the picture has " + JSON.stringify(aPx.rgb));
const dataLevels = await ev(() => window.reteBuilding.statevars.variable("room-co2").levels);
const tickVals = aLeg.ticks.map((x) => x.value), bandNames = (aLeg.bands || []).map((b) => b.from);
check(dataLevels.slice(1).every((l) => tickVals.includes(l.min) && bandNames.includes(l.min)), "the CO2 legend has the thresholds of the data (" + dataLevels.map((l) => l.min).join(", ") + "): ticks " + tickVals + " bands " + bandNames);
check(aLeg.unit === "ppm" && aLeg.tag === "simulated", "the air legend is in ppm and tagged simulated");
await ev(([w]) => { const A = window.reteBuilding; A.setState(w, "open"); A.air.step(2400); return new Promise((r) => setTimeout(r, 900)); }, [winSchlaf.guid]);
const co2b = await ev((g) => window.reteBuilding.air.state().rooms[g].co2Ppm, SCHLAF), aPx2 = await ev(PIXEL, [SCHLAF]), bPx2 = await ev(PIXEL, [BAD]);
check(co2b < co2a - 100 && dist(aPx2.rgb, aPx.rgb) > 30, "a window opened: the bedroom's CO2 fell (" + Math.round(co2a) + " to " + Math.round(co2b) + ") and its colour changed: " + JSON.stringify([aPx.rgb, aPx2.rgb]));
check(dist(bPx2.rgb, flurBefore) < 12, "the bath, behind a closed door, keeps its colour: " + JSON.stringify([flurBefore, bPx2.rgb]));
await page.screenshot({ path: SHOTS + "air-window.png" });
const airPins = await ev(() => window.reteBuilding.visionUi.pins());
check(airPins.some((p) => /3/.test(p.text)), "the three persons are marked: " + JSON.stringify(airPins).slice(0, 300));

// ---- 2b. the pixel is the legend's colour: readPixels of the drawing buffer on the floor of a room equals the legend's colour for the value the probe reads there.
// To read one surface alone the room glows, rings and pool water are not drawn and the house is cut 0.3 m above the floor (the walls and ceilings above are gone, the floor's solid face stays).
step("2b pixel equals legend");
const EXACT_ON = (z) => { const A = window.reteBuilding; window.__xtras = A.vision.state().extras; A.vision.setExtras(null); A.section.set("z", { enabled: true, position: z }); A.requestRender(); return new Promise((r) => setTimeout(r, 400)); };
const EXACT_OFF = () => { const A = window.reteBuilding; A.vision.setExtras(window.__xtras); A.section.set("z", { enabled: false }); A.requestRender(); };
const z0Of = (g) => ev((g) => window.reteBuilding.systems.rooms.find((x) => x.guid === g).z0, g);
const exactCases = [["thermal", tLo[0], "the coldest ground-floor room"], ["thermal", tHi[0], "the warmest ground-floor room"], ["noise", WOHNEN, "the living room with the television on"]];
for (const [m, g, label] of exactCases) {
  await ev(async ([m]) => { const A = window.reteBuilding; if (m === "noise") A.setState("tv-set", "on"); await A.vision.setMode(m); A.vision.setStorey("ground"); A.vision.setExplode(0); await new Promise((r) => setTimeout(r, 1200)); }, [m]);
  await ev(EXACT_ON, await z0Of(g) + 0.3);
  const ex = await ev(PIXEL, [g, 0, true]);
  await ev(EXACT_OFF);
  const okKind = ex.probe && ex.probe.value != null && ex.probe.kind === "surface";
  check(okKind && ex.want && ex.gl && Math.max(...ex.gl.map((c, i) => Math.abs(c - ex.want[i]))) <= 3, m + ": readPixels on the floor of " + label + " is the legend colour for its value: " + JSON.stringify(ex));
  notes["exact_" + m + "_" + label] = ex;
}
await ev(() => window.reteBuilding.setState("tv-set", "standby"));
// the noise ramp rises in lightness all the way (a sequential ramp: nothing to confuse for a colour-blind reader); the thermal ramp too
for (const m of ["noise", "thermal"]) {
  const ramp = await ev(async (m) => { await window.reteBuilding.vision.setMode(m); await new Promise((r) => setTimeout(r, 500)); return window.reteBuilding.vision.legend().ramp; }, m), L = ramp.map(lstar);
  check(L.every((x, i) => i === 0 || x >= L[i - 1] - 0.05) && L[L.length - 1] - L[0] > 50, m + ": the ramp is monotonic in lightness (" + L[0].toFixed(1) + " to " + L[L.length - 1].toFixed(1) + ", " + ramp.length + " steps)");
  notes["lightness_" + m] = [L[0], L[L.length - 1]];
}

// ---- 3. the probe reads the model's value
step("3 probe");
await ev(async () => { const A = window.reteBuilding; await A.vision.setMode("noise"); A.setState("tv-set", "on"); A.vision.setStorey("ground"); A.vision.setExplode(0); await new Promise((r) => setTimeout(r, 1000)); });
const where = await ev(PIXEL, [WOHNEN]), box = await page.evaluate(() => { const r = window.reteBuilding.renderer.domElement.getBoundingClientRect(); return { x: r.x, y: r.y }; });
await page.mouse.move(box.x + where.clientAt[0] + 2, box.y + where.clientAt[1] + 2); await page.mouse.move(box.x + where.clientAt[0], box.y + where.clientAt[1]); await wait(700);
const probeTxt = await ev(() => { const p = document.querySelector("#visionHud .vh-probe"); return p && !p.hidden ? p.innerText : null; }), lvW = await ev((g) => window.reteBuilding.acoustics.rooms().find((r) => r.id === g).levelDbA, WOHNEN);
check(probeTxt && Math.abs(parseFloat(String(probeTxt).replace(",", ".")) - lvW) < 0.06, "the probe over the living room's floor reads the model's " + lvW.toFixed(1) + " dB(A): " + JSON.stringify(probeTxt));
await page.screenshot({ path: SHOTS + "probe.png" });
await page.mouse.click(box.x + where.clientAt[0], box.y + where.clientAt[1]); await wait(300);
check((await ev(() => !!window.reteBuilding.visionUi.pinnedAt())) === true && !(await ev(() => window.reteBuilding.selectedInfo && window.reteBuilding.selectedInfo())), "a click pins the probe and does not select an element");
await page.keyboard.press("Escape"); await page.mouse.move(5, 5);
const probeNone = await ev(() => window.reteBuilding.vision.probeAt(2, 2));
check(probeNone === null || probeNone.outside || probeNone.value == null, "outside the 3D view or on nothing the probe has no value");

await ev(BACK);
// ---- 4. layers: one storey on its own, the storeys apart
step("4 layers");
await ev(async () => { const A = window.reteBuilding; await A.vision.setMode("air"); A.vision.setStorey("all"); A.vision.setExplode(0); await new Promise((r) => setTimeout(r, 900)); });
const flat = await page.screenshot({ clip: { x: 340, y: 60, width: 1050, height: 740 } });
const stos = await ev(() => window.reteBuilding.vision.storeys());
check(stos.length >= 2 && stos.some((s) => s.id === "ground") && stos.some((s) => s.id === "attic"), "the layers are the storeys of the house (cellar, ground, attic): " + JSON.stringify(stos.map((s) => s.id)));
await ev(() => window.reteBuilding.vision.setExplode(0.55)); await wait(1200);
const lift = await ev(() => ({ attic: window.reteBuilding.vision.offsetAtZ(3.6), ground: window.reteBuilding.vision.offsetAtZ(1), cellar: window.reteBuilding.vision.offsetAtZ(-1.5) }));
check(lift.attic > 0.8 && Math.abs(lift.ground) < 0.01 && (lift.cellar < -0.8 || stos.every((s) => s.id !== "cellar")), "Explode lifts the attic and drops the cellar, the ground floor stays: " + JSON.stringify(lift));
await page.screenshot({ path: SHOTS + "air-exploded.png" });
const exploded = await page.screenshot({ clip: { x: 340, y: 60, width: 1050, height: 740 } });
check(!exploded.equals(flat), "the exploded picture differs from the flat one");
const groundLabel = stos.find((s) => s.id === "ground").label;
await page.click(`#visionHud .vh-chips button:has-text("${groundLabel}")`); await wait(900);
const iso = await ev(() => ({ storey: window.reteBuilding.vision.storey(), pressed: [...document.querySelectorAll("#visionHud .vh-chips [aria-pressed=true]")].map((b) => b.textContent) }));
await page.screenshot({ path: SHOTS + "air-isolate-ground.png" });
const isoShot = await page.screenshot({ clip: { x: 340, y: 60, width: 1050, height: 740 } });
check(iso.storey === stos.find((s) => s.id === "ground").index && !isoShot.equals(exploded), "a click on the ground-floor chip isolates it and the picture changes: " + JSON.stringify(iso));
const atticHit = await ev(() => { const A = window.reteBuilding, r = A.systems.rooms.find((x) => x.storey === 1), cv = A.renderer.domElement, v = A.camera.position.clone().set(r.polygon[0][0] + 0.8, r.polygon[0][1] + 0.8, r.z0 + 0.02 + A.vision.offsetAtZ(r.z0 + 0.5)).project(A.camera); return A.vision.probeAt(cv.getBoundingClientRect().x + (v.x * 0.5 + 0.5) * cv.clientWidth, cv.getBoundingClientRect().y + (-v.y * 0.5 + 0.5) * cv.clientHeight); });
check(!atticHit || atticHit.outside || (atticHit.what && !/Dach|attic|Galerie/i.test(atticHit.room || "")), "with the ground floor alone the attic is not there to be hit: " + JSON.stringify(atticHit));
await ev(() => window.reteBuilding.vision.setStorey("all"));

// ---- 5. the section cut and X-ray combine
step("5 section and x-ray");
const c0 = await ev(canvasHash);
await ev(() => { const A = window.reteBuilding; A.section.set("z", { enabled: true, position: 1.4 }); A.requestRender(); return new Promise((r) => setTimeout(r, 500)); });
const c1 = await ev(canvasHash), cutInfo = await ev(() => window.reteBuilding.vision.info());
check(c1 !== c0 && cutInfo.cost.calls > 0, "a section cut changes the vision picture and it still draws: " + JSON.stringify(cutInfo.cost));
await page.screenshot({ path: SHOTS + "air-section.png" });
await ev(() => { const A = window.reteBuilding; A.section.set("z", { enabled: false }); A.svc.setXray(true); A.requestRender(); return new Promise((r) => setTimeout(r, 500)); });
const c2 = await ev(canvasHash);
check(c2 !== c0, "X-ray makes the shell fainter in a vision mode");
await ev(() => { const A = window.reteBuilding; A.svc.setXray(false); A.requestRender(); });

// ---- 6. idle: no frame without a moving thing; the rings stop under reduced motion
step("6 idle");
await ev(async () => { const A = window.reteBuilding; await A.vision.setMode("thermal"); await new Promise((r) => setTimeout(r, 1200)); });
const idleA = await ev(async () => { const A = window.reteBuilding, f0 = A.frameCount; await new Promise((r) => setTimeout(r, 1500)); return [f0, A.frameCount, A.isAnimating()]; });
check(idleA[0] === idleA[1] && idleA[2] === false, "an idle page in Thermal draws no frame: " + JSON.stringify(idleA));
await ev(async () => { const A = window.reteBuilding; await A.vision.setMode("noise"); A.setState("tv-set", "standby"); for (const s of A.acoustics.sources()) { try { if (s.hasPageState) A.setState(s.node, "off"); else A.acoustics.setMode(s.id, null); } catch (e) { /* none */ } } await new Promise((r) => setTimeout(r, 1500)); });
const idleN = await ev(async () => { const A = window.reteBuilding, on = A.acoustics.sources().filter((s) => s.on).map((s) => s.id), f0 = A.frameCount; await new Promise((r) => setTimeout(r, 1500)); return [on, f0, A.frameCount, A.isAnimating(), A.vision.def("noise").emitters().length]; });
check(idleN[0].length === 0 && idleN[1] === idleN[2] && idleN[3] === false && idleN[4] === 0, "Noise with no source on draws no frame when idle: " + JSON.stringify(idleN));
await ev(() => window.reteBuilding.setState("hrv-unit", "on")); await wait(500);
const run1 = await ev(async () => { const A = window.reteBuilding, f0 = A.frameCount; await new Promise((r) => setTimeout(r, 1200)); return [A.frameCount - f0, A.isAnimating()]; });
check(run1[0] > 5 && run1[1] === true, "with a source on the rings animate frame after frame: " + JSON.stringify(run1));
await ev(() => window.reteBuilding.vision.setMode("normal")); await wait(800);
const idleOff = await ev(async () => { const A = window.reteBuilding, f0 = A.frameCount; await new Promise((r) => setTimeout(r, 1200)); return [f0, A.frameCount, A.isAnimating()]; });
check(idleOff[0] === idleOff[1] && idleOff[2] === false, "back in Normal the page is idle again: " + JSON.stringify(idleOff));

// ---- 7. Normal is the normal picture again
step("7 normal comes back");
await ev(QUIET, [doorGuids, winSchlaf.guid]);   // the states the page had when the first picture was taken: the window and the doors shut, nothing on
await ev(() => { window.reteBuilding.requestRender(); return new Promise((r) => setTimeout(r, 600)); });
await page.mouse.move(5, 5); await wait(300);
const after = await page.screenshot({ clip: { x: 340, y: 60, width: 1050, height: 740 } }), afterHash = await ev(canvasHash), post = await ev(() => { const A = window.reteBuilding; A.renderNow(); return { calls: A.renderer.info.render.calls, override: A.scene.overrideMaterial === null, hidden: A.scene.children.filter((c) => c.name === "land" || c.name === "scenery").every((c) => c.visible), mem: { ...A.renderer.info.memory }, hud: document.getElementById("visionHud").hidden, body: document.body.classList.contains("vision") }; });
check(afterHash === normalHash, "Normal comes back pixel-identical on the canvas: " + normalHash + " vs " + afterHash);
check(after.equals(normalShot), "Normal comes back pixel-identical in a screenshot of the page");
check(post.calls === pre.calls && post.override && post.hidden && post.hud && !post.body, "Normal draws the calls it drew before (" + pre.calls + " vs " + post.calls + "), no override material is left, the scenery is back, the HUD is hidden: " + JSON.stringify(post));

// ---- 8. a mode that another module registers
step("8 registry");
const reg = await ev(async () => {
  const A = window.reteBuilding, v = A.vision;
  v.registerMode({ id: "demo", label: () => "Demo", tag: "typical", unit: () => "u", events: [], range: { auto: false, fixed: [0, 10] }, stops: [[0, 0, 255], [255, 0, 0]], valueOf: (m) => (m.kind === "surface" && m.s.kind === "floor" ? 5 : null), format: (x) => String(x) });
  await new Promise((r) => setTimeout(r, 200));
  const ids = v.modes().map((m) => m.id), cmd = (window.reteBuilding.commands && window.reteBuilding.commands.list ? window.reteBuilding.commands.list() : []).some((c) => c.id === "vision.demo");
  await v.setMode("demo"); await new Promise((r) => setTimeout(r, 800)); const L = v.legend(); await v.setMode("normal");
  return { ids, cmd, hudBtn: [...document.querySelectorAll("#visionHud [data-mode]")].map((b) => b.dataset.mode), tag: L.tag };
});
check(reg.ids.includes("demo") && reg.hudBtn.includes("demo") && reg.tag === "typical", "a mode registered with one object appears in the switch and works: " + JSON.stringify(reg));
await ev(() => window.reteBuilding.vision.setMode("normal"));

// ---- 9. WebMCP
step("9 WebMCP");
const mcp = await ev(async () => {
  const T = window.reteBuildingTools; if (!T || !T.call) return { absent: true, names: T ? Object.keys(T).slice(0, 5) : null };
  const a = await T.call("set_vision_mode", { mode: "noise", storey: "all", explode: 0.3, scanlines: false }), b = await T.call("get_vision_mode", {});
  const c = await T.call("set_vision_mode", { mode: "thermal" }); await T.call("set_vision_mode", { mode: "normal" });
  let err = null; try { await T.call("set_vision_mode", { mode: "nope" }); } catch (e) { err = String(e.message); }
  return { a: { mode: a.mode, unit: a.legend && a.legend.unit, rooms: a.rooms.length }, b: { mode: b.mode, tag: b.legend && b.legend.tag, rooms: b.rooms.length, first: b.rooms[0], storeys: b.storeys.length, modes: b.modes.map((m) => m.id) }, c: { mode: c.mode, unit: c.legend.unit, tag: c.legend.tag }, err };
});
check(!mcp.absent && mcp.a.mode === "noise" && mcp.a.unit === "dB(A)" && mcp.b.rooms >= 7 && mcp.b.first && "value" in mcp.b.first && mcp.c.mode === "thermal" && /estimated/.test(mcp.c.tag) && /Vision mode/.test(mcp.err || ""), "set_vision_mode and get_vision_mode answer with the legend and the room values: " + JSON.stringify(mcp));

// ---- 10. the flight and first person
step("10 first person");
const fp = await ev(async () => {
  const A = window.reteBuilding; await A.walk.enter({ lock: true }); await A.loadWalk(); await new Promise((r) => setTimeout(r, 1200));
  const o = { mode0: A.vision.mode() };
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", bubbles: true })); await new Promise((r) => setTimeout(r, 1500));
  o.mode1 = A.vision.mode(); o.fade = A.vision.info().fade; o.calls = A.vision.info().cost && A.vision.info().cost.calls; await A.vision.setMode("normal"); await A.walk.leave({}); await new Promise((r) => setTimeout(r, 800));
  return o;
});
check(fp.mode0 === "normal" && fp.mode1 === "thermal" && fp.fade >= 1 && fp.calls > 0, "B works in first person: " + JSON.stringify(fp));

check(errs.length === 0, "no page error: " + errs.slice(0, 3).join(" | "));
await en.ctx.close();

// ---- 11. reduced motion
step("11 reduced motion");
const rm = await openPage({ reduced: true });
await rm.ev(QUIET, [doorGuids, winSchlaf.guid]);
await rm.ev(async () => { const A = window.reteBuilding; await A.vision.setMode("noise"); A.setState("hrv-unit", "on"); await new Promise((r) => setTimeout(r, 1500)); });
const rmo = await rm.ev(async () => { const A = window.reteBuilding, f0 = A.frameCount, scan = getComputedStyle(document.querySelector("#visionHud .vh-scan")).display; await new Promise((r) => setTimeout(r, 1500)); return { frames: A.frameCount - f0, animating: A.isAnimating(), scan, fade: A.vision.info().fade, rings: A.vision.def("noise").emitters().length }; });
check(rmo.frames === 0 && rmo.animating === false && rmo.scan === "none" && rmo.fade >= 1 && rmo.rings >= 1, "under reduced motion the mode is on at once, the rings stand still, the scanlines are off and the page is idle: " + JSON.stringify(rmo));
await rm.page.screenshot({ path: SHOTS + "noise-reduced.png" });
check(rm.errs.length === 0, "no page error under reduced motion: " + rm.errs.slice(0, 2).join(" | "));
await rm.ctx.close();

// ---- 12. Spanish and German
for (const [lang, words] of [["es", { sim: "SIMULADO", est: "ESTIMADO", noise: "Ruido", air: "Aire", cellar: "Sótano" }], ["de", { sim: "SIMULIERT", est: "GESCHÄTZT", noise: "Lärm", air: "Luft", cellar: "Keller" }]]) {
  step("12 " + lang);
  const L = await openPage({ lang });
  await L.ev(async () => { const A = window.reteBuilding; await A.vision.setMode("noise"); await new Promise((r) => setTimeout(r, 900)); });
  const t1 = await L.ev(() => document.getElementById("visionHud").innerText);
  await L.ev(async () => { await window.reteBuilding.vision.setMode("thermal"); await new Promise((r) => setTimeout(r, 700)); });
  const t2 = await L.ev(() => document.getElementById("visionHud").innerText);
  await L.ev(async () => { await window.reteBuilding.vision.setMode("air"); await new Promise((r) => setTimeout(r, 700)); });
  const t3 = await L.ev(() => document.getElementById("visionHud").innerText);
  await L.page.screenshot({ path: SHOTS + "air-" + lang + ".png" });
  check(t1.includes(words.sim) && t1.includes(words.noise) && /dB\(A\)/.test(t1), lang + ": the noise HUD speaks the language: " + t1.replace(/\n/g, " | ").slice(0, 300));
  check(t2.includes(words.est), lang + ": the thermal tag is " + words.est);
  check(t3.includes(words.air) && /ppm/.test(t3), lang + ": the air HUD speaks the language");
  check(!/SIMULATED|ESTIMATED|Storeys|Explode|Legend|no model|range (auto|fixed|locked)/.test(t1 + t2 + t3), lang + ": no English is left in the HUD: " + (t1 + t2 + t3).replace(/\n/g, " | ").slice(0, 300));
  const menu = await L.ev(() => window.reteBuilding.vision.storeys().map((s) => s.label).join("|"));
  check(menu.includes(words.cellar) || !/Cellar/.test(menu), lang + ": the cellar layer is named in the language: " + menu);
  check(L.errs.length === 0, lang + ": no page error: " + L.errs.slice(0, 2).join(" | "));
  await L.ctx.close();
}

// ---- 13. a phone width
step("13 phone");
const ph = await openPage({ viewport: { width: 390, height: 800 }, touch: true });
await ph.ev(async () => { await new Promise((r) => setTimeout(r, 500)); });
const fab = await ph.page.$("#visionFab"), fabBox = fab ? await fab.boundingBox() : null;
check(fabBox && fabBox.x >= 0 && fabBox.x + fabBox.width <= 390 && fabBox.y + fabBox.height <= 800, "on a phone the view has a Vision button on screen: " + JSON.stringify(fabBox));
if (fab) { await fab.tap().catch(() => fab.click()); await ph.page.waitForFunction(() => window.reteBuilding.vision.mode() === "thermal", null, { timeout: 60000 }).catch(() => {}); }
await ph.wait(1200);
const pbox = await ph.ev(() => { const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; }; return { mode: window.reteBuilding.vision.mode(), modes: r("#visionHud .vh-modes"), legend: r("#visionHud .vh-legend"), side: r("#visionHud .vh-side"), note: r("#visionHud .vh-note"), vw: innerWidth, vh: innerHeight }; });
const inside = (b) => b && b[0] >= 0 && b[1] >= 0 && b[0] + b[2] <= pbox.vw + 1 && b[1] + b[3] <= pbox.vh + 1;
check(pbox.mode === "thermal" && inside(pbox.modes) && inside(pbox.legend) && inside(pbox.side) && inside(pbox.note), "the HUD fits a 390 px phone: " + JSON.stringify(pbox));
await ph.page.screenshot({ path: SHOTS + "thermal-phone.png" });
check(ph.errs.length === 0, "no page error on the phone: " + ph.errs.slice(0, 2).join(" | "));
await ph.ctx.close();

await browser.close();
console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fails, notes }, null, 1));
process.exit(fails.length ? 1 : 0);
