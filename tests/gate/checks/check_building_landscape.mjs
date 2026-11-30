// The far landscape of the FZK-Haus viewer (docs/building/landscape.js, landscape-data.js): the diorama behind the scenery.
// It exists after the scenery loads and costs at most 6 draw calls and 15,000 triangles; the river lies WEST and the high ridge SE in true bearings
// (the model's +Y is turned from true north); no hard edge where the scenery ground ends and the fields begin; the horizon is not empty in any of the
// four directions and differs between them; at night the town has lit points and the ridges are darker than the sky; the fog preset hides the ridges
// and the clear sky brings them back; snow whitens the fields; with the animation off nothing renders and the turbines stand still; the Display switch
// hides the landscape and brings it back; the labels in Spanish and German; the four-view backdrop draws it; no page errors.
// Services and weather files come from local folders until they are uploaded (see _fzk_data.mjs):
//   FZK_SYSTEMS_DIR=D:/.../data/cad/systems FZK_WEATHER_DIR=D:/.../data/cad/weather node check_building_landscape.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import scenePack from "../../../docs/building/i18n/scene.js";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const M = {};   // the measurements, printed with the verdict
const near = (a, b, e) => typeof a === "number" && Math.abs(a - b) <= e;

// helpers that live in the page: the camera, the canvas pixels, the numbers taken from them (nothing big travels to node)
const HELPERS = () => {
  const a = window.reteBuilding;
  const cv = a.renderer.domElement, c2 = document.createElement("canvas"), g = c2.getContext("2d", { willReadFrequently: true });
  const north = () => a.sun.site.northAzimuthDeg * Math.PI / 180;
  const hb = a.houseBox, cx = (hb.min.x + hb.max.x) / 2, cy = (hb.min.y + hb.max.y) / 2;
  const lum = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  const grab = () => { a.renderNow(); c2.width = cv.width; c2.height = cv.height; g.drawImage(cv, 0, 0); return { w: cv.width, h: cv.height, d: g.getImageData(0, 0, cv.width, cv.height).data }; };
  const view = (v) => {
    a.controls.maxPolarAngle = Math.PI * 0.95; a.controls.minDistance = 0.1;
    const th = (v.bearing || 0) * Math.PI / 180 + north(), p = (v.pitch || 0) * Math.PI / 180, z = v.z != null ? v.z : hb.max.z + 30, x = v.x != null ? v.x : cx, y = v.y != null ? v.y : cy;
    a.camera.fov = v.fov || 45; a.camera.updateProjectionMatrix();
    a.camera.position.set(x, y, z);
    a.controls.target.set(x + Math.sin(th) * Math.cos(p) * 40, y + Math.cos(th) * Math.cos(p) * 40, z + Math.sin(p) * 40);
    a.controls.update();
  };
  const rows = (im, y0, y1, x0 = 0, x1 = im.w) => { const o = []; for (let y = y0; y <= y1; y++) { let r = 0, gg = 0, b = 0, n = 0; for (let x = x0; x < x1; x++) { const i = (y * im.w + x) * 4; r += im.d[i]; gg += im.d[i + 1]; b += im.d[i + 2]; n++; } o.push([r / n, gg / n, b / n]); } return o; };
  const mean = (im, y0, y1) => { const r = rows(im, y0, y1), n = r.length; return [0, 1, 2].map((k) => r.reduce((s, q) => s + q[k], 0) / n); };
  const distinct = (im, y0, y1) => { const s = new Set(); for (let y = y0; y <= y1; y++) for (let x = 0; x < im.w; x += 2) { const i = (y * im.w + x) * 4; s.add((im.d[i] >> 3) * 1024 + (im.d[i + 1] >> 3) * 32 + (im.d[i + 2] >> 3)); } return s.size; };
  const diffBand = (v, y0f, y1f) => {   // the landscape on against off, in a band of rows given as fractions of the height
    view(v); const on = grab(); a.landscape.set({ visible: false }); const off = grab(); a.landscape.set({ visible: true });
    let n = 0, sum = 0, lOn = 0, lOff = 0, warm = 0; const y0 = Math.round(on.h * y0f), y1 = Math.round(on.h * y1f);
    for (let y = y0; y <= y1; y++) for (let x = 0; x < on.w; x++) {
      const i = (y * on.w + x) * 4, dl = Math.abs(lum(on.d, i) - lum(off.d, i)), a2 = lum(on.d, i), b2 = lum(off.d, i);
      sum += dl; if (dl > 3) { n++; lOn += a2; lOff += b2; }
      if (dl > 35 && on.d[i] > on.d[i + 2] + 20 && a2 > b2) warm++;
    }
    return { n, mean: sum / ((y1 - y0 + 1) * on.w), lOn: n ? lOn / n : 0, lOff: n ? lOff / n : 0, warm };
  };
  window.__ls = {
    setup: () => { if (a.sun.setPathVisible) a.sun.setPathVisible(false); if (a.moon && a.moon.setPathVisible) a.moon.setPathVisible(false); a.scenery.set({ animate: false, dither: 0.55 }); a.controls.enabled = false; },
    clear: () => { if (a.weather) { a.weather.setScenario("data"); a.weather.setScenario({ cloud: 0.1 }); } },
    scenario: (s) => { if (a.weather) { a.weather.setScenario("data"); if (s) a.weather.setScenario(s); } },
    time: (date, time) => a.sun.set({ date, time }),
    view, grab, diffBand,
    horizon: (bearing) => { view({ bearing, pitch: 0 }); const im = grab(), c = Math.round(im.h / 2); return { mean: mean(im, c + 3, c + 43), n: distinct(im, c + 3, c + 43) }; },
    strip: (v, d0, d1) => {   // the mean colour of each row between two ground distances, from the camera height
      view(v); const im = grab(), H = v.z, f = (im.h / 2) / Math.tan(a.camera.fov * Math.PI / 360), p = Math.abs(v.pitch || 0) * Math.PI / 180, cyp = im.h / 2;
      const row = (d) => Math.round(cyp + f * Math.tan(Math.atan(H / d) - p));
      const y0 = Math.max(0, row(d1)), y1 = Math.min(im.h - 1, row(d0)), r = rows(im, y0, y1, Math.round(im.w * 0.1), Math.round(im.w * 0.9));
      let worst = 0; for (let i = 4; i < r.length; i++) for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(r[i][k] - r[i - 4][k]));
      return { y0, y1, n: r.length, worst, first: r[0], last: r[r.length - 1] };
    },
    fieldsMean: (v) => { view(v); const im = grab(), c = Math.round(im.h / 2); const m = mean(im, c - 8, c + 8); return { mean: m, lum: 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2], sat: Math.max(...m) - Math.min(...m) }; },
    info: () => a.landscape.info(), get: () => a.landscape.get(),
    calls: () => { a.renderNow(); return { calls: a.renderer.info.render.calls, tris: a.renderer.info.render.triangles }; },
    uni: (name, key) => { const o = a.scene.getObjectByName(name); return o ? o.material.uniforms[key].value : null; },
    objects: () => { const r = a.scene.getObjectByName("landscape"); return r ? r.children.map((o) => [o.name, o.visible]) : null; },
  };
  return true;
};

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  async function openPage(o = {}) {
    const ctx = await browser.newContext({ viewport: { width: o.w || 1000, height: o.h || 680 }, locale: o.lang || "en" });
    const page = await ctx.newPage(); const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    await routeFzkData(page, { weather: o.weather !== false });
    await page.goto(`http://localhost:${PORT}/building.html?quality=high${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
    await page.waitForFunction(() => window.reteBuilding.landscape, null, { timeout: 60000 });
    await page.evaluate(HELPERS);
    return { ctx, page, errs, ev: (f, a) => page.evaluate(f, a) };
  }
  const { ctx, page, errs, ev } = await openPage();
  const L = (name, ...args) => page.evaluate(([n, a]) => window.__ls[n](...a), [name, args]);
  await L("setup");
  const hasWeather = await ev(() => !!window.reteBuilding.weather);

  // ---- it exists, within its budget
  const info = await L("info");
  check(info && info.visible && info.layers.length === 4, "app.landscape exists after the scenery loads with four layers: " + JSON.stringify(info && info.layers && info.layers.map((l) => l.id)));
  check(info.drawCalls >= 3 && info.drawCalls <= 6, "at most 6 draw calls: " + info.drawCalls);
  check(info.triangles > 5000 && info.triangles < 15000 && info.maxTriangles < 15000, "well under 15,000 triangles: " + info.triangles + " (max " + info.maxTriangles + ")");
  await L("time", "2026-06-21", 14); await L("clear");
  await L("view", { bearing: 150, pitch: -2, z: 40 });
  const on = await L("calls"); await ev(() => window.reteBuilding.landscape.set({ visible: false })); const off = await L("calls"); await ev(() => window.reteBuilding.landscape.set({ visible: true })); const on2 = await L("calls");
  check(on.calls - off.calls === info.drawCalls && on2.calls === on.calls, `the renderer's own count: the landscape adds ${on.calls - off.calls} draw calls (info says ${info.drawCalls}) and the switch gives them back: ${off.calls} off, ${on.calls} on`);
  check(Math.abs((on.tris - off.tris) - info.triangles) <= info.triangles * 0.02 + 10, `the renderer's own triangle count agrees with info(): +${on.tris - off.tris} vs ${info.triangles}`);

  // ---- where things are, in true bearings
  const north = await ev(() => window.reteBuilding.sun.site.northAzimuthDeg);
  const P = Object.fromEntries(info.places.map((p) => [p.id, p]));
  check(P.rhine && P.rhine.bearingDeg > 250 && P.rhine.bearingDeg < 290 && P.rhine.distanceM > 1000 && P.rhine.distanceM < 6000, "the Rhine lies to the west, a few km away: " + JSON.stringify(P.rhine));
  check(P.blackforest && P.blackforest.bearingDeg > 120 && P.blackforest.bearingDeg < 200 && P.blackforest.distanceM > 8000, "the Black Forest lies to the south-east / south: " + JSON.stringify(P.blackforest));
  const ridges = ["blackforest", "kraichgau", "vosges", "odenwald"].map((k) => P[k]);
  check(ridges.every(Boolean) && P.blackforest.heightM === Math.max(...ridges.map((r) => r.heightM)), "the Black Forest is the highest ridge: " + ridges.map((r) => r && r.id + " " + r.heightM).join(", "));
  check(P.karlsruhe && Math.abs(P.karlsruhe.bearingDeg - 193) <= 15, "the town lies south-south-west, about 193 degrees true: " + JSON.stringify(P.karlsruhe));
  check(P.town && P.town.bearingDeg === P.karlsruhe.bearingDeg && P.town.distanceM === P.karlsruhe.distanceM, "the id `town` names the same place for other modules: " + JSON.stringify(P.town));
  check(P.vosges && P.vosges.bearingDeg > 240 && P.vosges.bearingDeg < 300 && P.vosges.distanceM > P.rhine.distanceM, "the Vosges are a faint line beyond the Rhine in the west");
  const origin = info.origin, th = (b) => (b + north) * Math.PI / 180;
  check(info.places.every((p) => near(p.world[0], origin[0] + Math.sin(th(p.bearingDeg)) * p.distanceM, 3 + p.distanceM * 0.0011) && near(p.world[1], origin[1] + Math.cos(th(p.bearingDeg)) * p.distanceM, 3 + p.distanceM * 0.0011)),
    `the model positions follow the bearings turned by the site's north (${north.toFixed(1)} degrees)`);
  check(near(info.north, north, 1e-6), "the landscape uses the site's north");

  // ---- the seam: the scenery ground fades into the fields without an edge (rows of the picture for ground from 80 to 300 m away, clear sky, and the low sun)
  for (const [hour, lbl] of [[14, "noon"], [20.9, "golden hour"]]) {
    await L("time", "2026-06-21", hour);
    const s = await L("strip", { bearing: 150, pitch: -1.5, z: 40 }, 80, 300);
    M["seam " + lbl] = +s.worst.toFixed(1);
    check(s.n > 60 && s.worst < 12, `no hard edge between the ground and the fields (${lbl}): the largest change of a row's mean colour over 4 rows is ${s.worst.toFixed(1)} (below 12) across ${s.n} rows`);
  }

  // ---- the horizon is not empty: the band just below it, from 30 m above the roof, in the four directions
  await L("time", "2026-06-21", 14); await L("clear");
  const H = {}; for (const [k, b] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]]) H[k] = await L("horizon", b);
  M.horizonColours = Object.fromEntries(Object.entries(H).map(([k, h]) => [k, h.n]));
  check(Object.values(H).every((h) => h.n >= 3), "at least three distinct colours in the band below the horizon in every direction: " + JSON.stringify(Object.fromEntries(Object.entries(H).map(([k, h]) => [k, h.n]))));
  const keys = Object.keys(H); let minDist = 1e9;
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) minDist = Math.min(minDist, Math.hypot(...[0, 1, 2].map((c) => H[keys[i]].mean[c] - H[keys[j]].mean[c])));
  M.horizonMinDistance = +minDist.toFixed(1);
  check(minDist > 2.5, "the horizon differs between the directions (mean colours at least 2.5 apart): " + minDist.toFixed(1) + " " + JSON.stringify(Object.fromEntries(Object.entries(H).map(([k, h]) => [k, h.mean.map((v) => Math.round(v))]))));

  // ---- ridges against the sky: contrast clear, in fog, clear again
  const ridgeView = { bearing: 150, pitch: 1, z: 40 };
  const cClear = await L("diffBand", ridgeView, 0.25, 0.52);
  M.ridgeContrastClear = +cClear.mean.toFixed(2);
  check(cClear.n > 800 && cClear.mean > 4, "the ridges show against the sky in clear weather: " + JSON.stringify(cClear));
  if (hasWeather) {
    await L("scenario", "fog"); await L("time", "2026-06-21", 14);
    const cFog = await L("diffBand", ridgeView, 0.25, 0.52);
    M.ridgeContrastFog = +cFog.mean.toFixed(2);
    check(cFog.mean < cClear.mean * 0.35, `the fog preset hides the far ridges: contrast ${cFog.mean.toFixed(2)} against ${cClear.mean.toFixed(2)} clear`);
    await L("clear");
    const cBack = await L("diffBand", ridgeView, 0.25, 0.52);
    check(cBack.mean > cClear.mean * 0.7, `clear weather brings them back: ${cBack.mean.toFixed(2)} against ${cClear.mean.toFixed(2)}`);
  }

  // ---- night: the town is lit, the ridges are darker than the sky they cover
  await L("time", "2026-06-21", 23.3); await L("clear");
  const nTown = await L("diffBand", { bearing: 193, pitch: -1.5, z: 40 }, 0.3, 0.6);
  M.nightTownWarmPixels = nTown.warm;
  check(nTown.warm >= 6, "at night the town has lit points (warm pixels not in the unlit view): " + nTown.warm);
  const nRidge = await L("diffBand", { bearing: 150, pitch: 1, z: 40 }, 0.25, 0.52);
  check(nRidge.n > 400 && nRidge.lOn < nRidge.lOff, `at night the ridges are darker than the sky they cover: ${nRidge.lOn.toFixed(1)} against ${nRidge.lOff.toFixed(1)} over ${nRidge.n} pixels`);
  await L("time", "2026-06-21", 14);

  // ---- snow whitens the fields
  if (hasWeather) {
    await L("time", "2026-01-15", 12); await L("scenario", { cloud: 0.1 });
    const dry = await L("fieldsMean", { bearing: 150, pitch: -4, z: 40 });
    await L("scenario", "snow");
    const snow = await L("fieldsMean", { bearing: 150, pitch: -4, z: 40 });
    const u = await L("uni", "landscapeFields", "uSnow");
    check(u > 0.3 && snow.lum > dry.lum + 25 && snow.sat < dry.sat, `snow whitens the fields: luminance ${dry.lum.toFixed(0)} to ${snow.lum.toFixed(0)}, colour spread ${dry.sat.toFixed(0)} to ${snow.sat.toFixed(0)}, uSnow ${u}`);
    await L("scenario", null); await L("clear"); await L("time", "2026-06-21", 14);
  }

  // ---- quality levels: ridges and fields only, then more, then everything
  const lv = {};
  for (const q of ["low", "medium", "high"]) { await ev((q) => window.reteBuilding.setQuality(q), q); lv[q] = await L("get"); }
  check(lv.low.drawCalls === 2 && lv.medium.drawCalls === 2 && lv.high.drawCalls === info.drawCalls && lv.low.triangles < lv.medium.triangles && lv.medium.triangles < lv.high.triangles,
    "low draws the fields and the ridges only, medium adds woods, town and river, high adds the details, the turbines and the lights: " + JSON.stringify(Object.fromEntries(Object.entries(lv).map(([k, v]) => [k, [v.drawCalls, v.triangles]]))));

  // ---- idle: with the animation off nothing renders and the turbines stand still; with it on the rotors turn
  await ev(() => window.reteBuilding.scenery.set({ animate: false }));
  await page.waitForFunction(() => { const a = window.reteBuilding; const n = a.frameCount; if (window.__fc !== n) { window.__fc = n; window.__fcT = performance.now(); return false; } return performance.now() - window.__fcT > 1500; }, null, { timeout: 20000, polling: 100 });
  await ev(() => {   // who asks for a frame while the page is idle (named in the failure message)
    const a = window.reteBuilding; window.__rr = [];
    if (a.__rrWrapped) return;
    a.__rrWrapped = true; const o = a.requestRender;
    a.requestRender = function (...x) { window.__rr.push(String(new Error("r").stack).split(String.fromCharCode(10)).slice(2, 4).join(" < ").replace(/http:[^ )]*[/]/g, "")); return o.apply(this, x); };
  });
  const idle0 = await ev(() => ({ f: window.reteBuilding.frameCount, a: window.reteBuilding.landscape.get().turbineAngle, t: window.reteBuilding.landscape.get().time }));
  await page.waitForTimeout(700);
  const idle1 = await ev(() => ({ f: window.reteBuilding.frameCount, a: window.reteBuilding.landscape.get().turbineAngle, t: window.reteBuilding.landscape.get().time }));
  check(idle1.f === idle0.f && idle1.a === idle0.a && idle1.t === idle0.t, "animation off: no frames are drawn and the turbines and the water stand still: " + JSON.stringify([idle0, idle1]) + " render requests: " + JSON.stringify(await ev(() => window.__rr)));
  await ev(() => window.reteBuilding.scenery.set({ animate: true, wind: 0.6 }));
  const a0 = idle0.a;
  const moved = await page.waitForFunction((a0) => window.reteBuilding.landscape.get().turbineAngle !== a0, a0, { timeout: 15000, polling: 100 }).then(() => true, () => false);
  check(moved, "animation on: the turbines turn with the wind");
  if (hasWeather) {   // the nacelles turn slowly into the weather's wind (the direction it comes from), only while animating
    const y0 = await ev(() => { const w = window.reteBuilding.weather; w.setScenario("data"); w.setScenario({ wind: 8, windDir: 200 }); return window.reteBuilding.landscape.get(); });
    const into = await page.waitForFunction(() => Math.abs(window.reteBuilding.landscape.get().turbineYaw - 200) < 2, null, { timeout: 15000, polling: 100 }).then(() => true, () => false);
    check(y0.windFrom === 200 && into, "the nacelles turn into a wind from 200 degrees: from " + y0.turbineYaw + " to " + (await ev(() => window.reteBuilding.landscape.get().turbineYaw)));
    await ev(() => { const w = window.reteBuilding.weather; w.setScenario("data"); w.setScenario({ wind: 8, windDir: 90 }); window.reteBuilding.scenery.set({ animate: false }); });
    await page.waitForTimeout(800); const ya = await ev(() => window.reteBuilding.landscape.get().turbineYaw); await page.waitForTimeout(600);
    check(ya === (await ev(() => window.reteBuilding.landscape.get().turbineYaw)), "animation off: the nacelles do not turn");
    await ev(() => { window.reteBuilding.weather.setScenario("data"); window.reteBuilding.scenery.set({ animate: true }); });
  }
  await ev(() => window.reteBuilding.scenery.set({ animate: false }));
  await page.waitForFunction(() => { const a = window.reteBuilding; const n = a.frameCount; if (window.__fc !== n) { window.__fc = n; window.__fcT = performance.now(); return false; } return performance.now() - window.__fcT > 1500; }, null, { timeout: 20000, polling: 100 });
  const s0 = await ev(() => window.reteBuilding.landscape.get().turbineAngle); await page.waitForTimeout(500); const s1 = await ev(() => window.reteBuilding.landscape.get().turbineAngle);
  check(s0 === s1, "animation off again: the rotors stop");

  // ---- the Display switch
  await ev(() => { const a = window.reteBuilding; a.shell.openSide("display"); });
  const sw = page.locator('#displayBody input[data-d="landscape"]');
  await sw.waitFor({ state: "attached", timeout: 15000 });
  const before = await L("calls");
  await sw.evaluate((el) => el.click());
  await page.waitForFunction(() => window.reteBuilding.landscape.get().visible === false, null, { timeout: 8000 });
  const hidden = await L("calls"); const gh = await L("get");
  const unchecked = await page.waitForFunction(() => !document.querySelector('#displayBody input[data-d="landscape"]').checked, null, { timeout: 5000 }).then(() => true, () => false);
  check(gh.drawCalls === 0 && hidden.calls === before.calls - info.drawCalls && unchecked, `the Display switch "Distant landscape" hides it (draw calls ${before.calls} to ${hidden.calls})`);
  await sw.evaluate((el) => el.click());
  await page.waitForFunction(() => window.reteBuilding.landscape.get().visible === true, null, { timeout: 8000 });
  const back = await L("calls");
  check(back.calls === before.calls && back.tris === before.tris, `and gives the draw calls back: ${back.calls} against ${before.calls}`);
  const sceneryOff = await ev(async () => { const a = window.reteBuilding; a.scenery.set({ on: false }); const c = a.landscape.get().drawCalls; a.scenery.set({ on: true }); return c; });
  check(sceneryOff === 0, "the landscape goes with the scenery: " + sceneryOff);

  // ---- the ground cutaway looks under the lawn: the landscape stands aside while it is on
  const cut = await ev(() => { const a = window.reteBuilding, o = {}; a.ground.setCutaway("trench"); o.trench = [a.landscape.get().drawCalls, a.landscape.get().suspended]; a.ground.setCutaway("none"); o.none = a.landscape.get().drawCalls; return o; });
  check(cut.trench[0] === 0 && cut.trench[1] === true && cut.none === info.drawCalls, "the ground cutaway puts the landscape aside and brings it back: " + JSON.stringify(cut));

  // ---- the labels on the horizon (default off)
  const lab = await ev(() => { const a = window.reteBuilding, o = {}; o.before = a.landscape.get().labels; a.landscape.labels(true, 0); a.renderNow(); o.shown = a.scene.getObjectByName("landscapeLabels") ? a.scene.getObjectByName("landscapeLabels").children.length : 0; o.on = a.landscape.get().labels; a.landscape.labels(false); o.after = a.scene.getObjectByName("landscapeLabels") ? 1 : 0; return o; });
  check(lab.before === false && lab.on === true && lab.shown >= 5 && lab.after === 0, "the horizon labels are off by default, show for the named places and go away: " + JSON.stringify(lab));

  // ---- the blurred backdrop of the four-view layout draws it
  const bd = await ev(async () => { const a = window.reteBuilding; const o = {}; try { a.viewport.setLayout("quad"); a.viewport.setBackdrop(true); a.renderNow(); a.renderNow(); o.ok = true; o.calls = a.landscape.get().drawCalls; a.viewport.setBackdrop(false); a.viewport.setLayout("single"); a.renderNow(); } catch (e) { o.err = String(e); } return o; });
  check(bd.ok && bd.calls >= 3, "the four-view layout with the blurred backdrop draws without errors: " + JSON.stringify(bd));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  await ctx.close();

  // ---- the labels in Spanish and German: the packs, and the page itself
  for (const [lang, want] of [["es", { Rhine: "Rin", "Black Forest": "Selva Negra" }], ["de", { Rhine: "Rhein", "Black Forest": "Schwarzwald" }]]) {
    const pack = scenePack[lang] || {};
    const keysNeeded = ["Distant landscape", "Rhine", "Black Forest", "Karlsruhe", "Kraichgau", "Vosges", "Odenwald", "Transmitter", "Wind turbines", "Bridge"];
    check(keysNeeded.every((k) => typeof pack[k] === "string" && pack[k].length), `the ${lang} pack has the landscape texts: missing ${keysNeeded.filter((k) => !pack[k]).join(", ") || "none"}`);
    check(Object.entries(want).every(([k, v]) => pack[k] === v), `${lang}: ${Object.keys(want).map((k) => k + " = " + pack[k]).join(", ")}`);
  }
  {
    const es = await openPage({ lang: "es", w: 800, h: 560 });
    const names = await es.ev(() => Object.fromEntries(window.reteBuilding.landscape.info().places.map((p) => [p.id, p.name])));
    check(names.rhine === "Rin" && names.blackforest === "Selva Negra", "the page in Spanish names the places Rin and Selva Negra: " + JSON.stringify([names.rhine, names.blackforest]));
    check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.join(" | "));
    await es.ctx.close();
  }

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", drawCalls: info.drawCalls, triangles: info.triangles, measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
