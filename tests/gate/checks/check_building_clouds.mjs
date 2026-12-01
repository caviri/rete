// Passing cloud shadows of the FZK-Haus viewer (docs/building/cloud-shadows.js, i18n/clouds.js; scene.js setCloudShade, the shaders of scenery.js and landscape.js).
// One seeded cumulus field at 1,200 m drifts with the weather's wind; its cover is the weather's cloud cover, so the share of time the sun at the house is covered is the
// cloud fraction. What is checked: no shadow with a clear sky, at night, with the sun at the horizon or when overcast; at 25, 50 and 75 % cover the covered share of a simulated
// period is within 0.05 of the cover (the tolerance: 4,950 samples of 15 minutes over 150 days, measured within 0.005); the sun light dims when `sunCovered` is high and
// returns exactly to the same number when the cloud has passed; the ground at the house is darker with it and follows the JS shade along a line (the shader and the model are
// one function); the drift goes along the wind; the same date and time give the same state and the same pixels with the animation off, which renders nothing; with the animation
// on and clouds in the sky it moves (no ticker with a clear sky or reduced motion); the Display switch gives back the draw calls and the light exactly; the texts in Spanish and German; no page errors.
// Services and weather files come from local folders until they are uploaded (see _fzk_data.mjs):
//   FZK_SYSTEMS_DIR=D:/.../data/cad/systems FZK_WEATHER_DIR=D:/.../data/cad/weather node check_building_clouds.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import cloudsPack from "../../../docs/building/i18n/clouds.js";

const PORT = process.env.PGPORT || "8090";
const T0 = Date.now();
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const M = {};
const near = (a, b, e) => typeof a === "number" && Math.abs(a - b) <= e;

// helpers that live in the page
const HELPERS = () => {
  const a = window.reteBuilding, cs = a.cloudShadows;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const settle = async () => {   // the state follows the clock after a microtask: wait for it, and for the frame
    for (let i = 0; i < 100; i++) { const s = cs.state(); if (Math.abs(s.sunElevation - a.sun.get().elevation) < 0.02 || s.reason) break; await wait(10); }
    await wait(20); a.renderNow();
  };
  const at = async (date, time) => { a.sun.set({ date, time }); await settle(); return cs.state(); };
  const hb = a.houseBox, cx = (hb.min.x + hb.max.x) / 2, cy = (hb.min.y + hb.max.y) / 2;
  const cv = a.renderer.domElement, c2 = document.createElement("canvas"), g = c2.getContext("2d", { willReadFrequently: true });
  const grab = () => { a.renderNow(); c2.width = cv.width; c2.height = cv.height; g.drawImage(cv, 0, 0); return { w: cv.width, h: cv.height, d: g.getImageData(0, 0, cv.width, cv.height).data }; };
  const lum = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  const hash = (im) => { let h = 2166136261 >>> 0; for (let i = 0; i < im.d.length; i += 7) h = Math.imul(h ^ im.d[i], 16777619) >>> 0; return h; };
  const look = (from, to, fov = 60) => { a.camera.fov = fov; a.camera.updateProjectionMatrix(); a.camera.position.set(...from); a.controls.target.set(...to); a.controls.update(); a.renderNow(); };
  const first = async (date, h0, h1, pred, step = 0.003) => {   // the first time of a day at which the pure model satisfies pred
    for (let h = h0; h < h1; h += step) { const f = cs.factorAt({ date, time: h }); if (pred(f)) return h; }
    return null;
  };
  const sunI = () => a.lighting.sun().intensity;
  const sunC = () => a.lighting.sun().color.clone();
  window.__cs = {
    setup: () => { if (a.sun.setPathVisible) a.sun.setPathVisible(false); if (a.moon && a.moon.setPathVisible) a.moon.setPathVisible(false); a.scenery.set({ animate: false }); a.controls.enabled = false; a.controls.maxPolarAngle = Math.PI * 0.95; a.controls.minDistance = 0.1; a.controls.maxDistance = 20000; },
    scenario: (s) => { a.weather.setScenario("data"); if (s) a.weather.setScenario(s); },
    at, grab, hash, look, first, sunI, wait, settle, cx, cy,
    state: () => cs.state(),
    stats: (cover, days, date0) => {   // the covered share over a simulated period, from the pure model, at the weather of each moment
      a.weather.setScenario("data"); a.weather.setScenario({ cloud: cover });
      let n = 0, sum = 0, over = 0, minF = 9, maxF = 0;
      for (let d = 0; d < days; d++) {
        const date = new Date(Date.UTC(2026, 3, 1 + d)).toISOString().slice(0, 10);
        for (let h = 8; h <= 16; h += 0.25) { const f = cs.factorAt({ date, time: h }); if (f.elevation < 8) continue; n++; sum += f.sunCovered; if (f.sunCovered > 0.5) over++; minF = Math.min(minF, f.factor); maxF = Math.max(maxF, f.factor); }
      }
      return { n, mean: sum / n, over: over / n, minF, maxF };
    },
    maxCovered: (date, h0, h1, step) => { let m = 0; for (let h = h0; h <= h1; h += step) m = Math.max(m, cs.factorAt({ date, time: h }).sunCovered); return m; },
  };
  return true;
};

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  async function openPage(o = {}) {
    const ctx = await browser.newContext({ viewport: { width: o.w || 900, height: o.h || 600 }, locale: o.lang || "en", reducedMotion: o.reduced ? "reduce" : "no-preference" });
    const page = await ctx.newPage(); const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    await routeFzkData(page, { weather: true });
    await page.goto(`http://localhost:${PORT}/building.html?quality=high${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
    await page.waitForFunction(() => window.reteBuilding.cloudShadows, null, { timeout: 60000 });
    await page.evaluate(HELPERS);
    return { ctx, page, errs, ev: (f, a) => page.evaluate(f, a) };
  }
  const { ctx, page, errs, ev } = await openPage();
  const C = (name, ...args) => page.evaluate(([n, a]) => window.__cs[n](...a), [name, args]);
  await C("setup");
  if (!(await ev(() => !!window.reteBuilding.weather))) { console.log(JSON.stringify({ verdict: "SKIP", reason: "no weather file (set FZK_WEATHER_DIR)" })); process.exit(0); }

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] it exists");
  // ---- it exists
  const api = await ev(() => { const c = window.reteBuilding.cloudShadows; return { fn: ["set", "get", "state", "factorAt", "shadeAt"].every((k) => typeof c[k] === "function"), get: c.get(), field: { height: c.field().height, tile: c.field().tile } }; });
  check(api.fn && api.get.visible === true && api.get.drawCalls === 0 && api.field.height === 1200, "app.cloudShadows has set, get, state, factorAt, shadeAt; on by default, no draw call, clouds at 1,200 m: " + JSON.stringify(api));
  const evOk = await ev(async () => { let n = 0; const off = window.reteBuilding.on("cloudshadow", () => { n++; }); window.reteBuilding.cloudShadows.set({ visible: false }); window.reteBuilding.cloudShadows.set({ visible: true }); if (typeof off === "function") off(); return n; });
  check(evOk >= 2, "the event cloudshadow comes with every change of the switch: " + evOk);

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] clear sky: no shadow, the light is the weather's own");
  // ---- clear sky: no shadow, the light is the weather's own
  await C("scenario", "clear"); await C("at", "2026-06-21", 13);
  const clr = await ev(async () => { const a = window.reteBuilding, s = a.cloudShadows.state(), I = window.__cs.sunI(); a.cloudShadows.set({ visible: false }); await window.__cs.settle(); const I0 = window.__cs.sunI(); a.cloudShadows.set({ visible: true }); await window.__cs.settle(); return { s, I, I0, pure: window.__cs.maxCovered("2026-06-21", 6, 20, 0.05) }; });
  check(clr.s.coverage === 0 && clr.s.sunCovered === 0 && clr.pure === 0 && clr.I === clr.I0 && clr.I > 0, "clear sky: nothing is covered all day, and the sun light is exactly what it is without the module: " + JSON.stringify({ cov: clr.s.coverage, sc: clr.s.sunCovered, pure: clr.pure, I: clr.I, I0: clr.I0 }));
  const dayClear = await ev(() => { let m = 0; for (let d = 0; d < 30; d++) m = Math.max(m, window.__cs && window.reteBuilding.cloudShadows.factorAt({ date: new Date(Date.UTC(2026, 5, 1 + d)).toISOString().slice(0, 10), time: 12 + d * 0.1 }).sunCovered); return m; });
  check(dayClear === 0, "clear sky, 30 different days: never a shadow: " + dayClear);

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] night and the horizon: none (the moon casts none)");
  // ---- night and the horizon: none (the moon casts none)
  await C("scenario", { cloud: 0.5 });
  const night = await C("at", "2026-06-21", 23.5);
  check(night.sunElevation < -5 && night.sunCovered === 0 && night.amplitude === 0 && night.factor === 1, "at night nothing is covered and the factor is 1: " + JSON.stringify({ el: night.sunElevation, sc: night.sunCovered, a: night.amplitude, f: night.factor }));
  const dawn = await ev(() => { const c = window.reteBuilding.cloudShadows; let worst = 0; for (let h = 2; h < 4.6; h += 0.01) { const f = c.factorAt({ date: "2026-06-21", time: h }); if (f.elevation < 0.2) worst = Math.max(worst, f.sunCovered); } return worst; });
  check(dawn === 0, "with the sun below 0.2 degrees there is no shadow either: " + dawn);

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] overcast: no moving shadows, the weather's dimming is the whole story");
  // ---- overcast: no moving shadows, the weather's dimming is the whole story
  await C("scenario", "overcast");
  const ov = await ev(async () => { const c = window.reteBuilding.cloudShadows; await window.__cs.at("2026-06-21", 13); const s = c.state(); return { s, pure: window.__cs.maxCovered("2026-06-21", 9, 17, 0.02) }; });
  check(ov.s.coverage >= 0.9 && ov.s.sunCovered === 0 && ov.pure === 0 && ov.s.factor === 1 && ov.s.animating === false, "overcast: no shadow at any time of the day, factor 1, nothing animates: " + JSON.stringify({ cov: ov.s.coverage, sc: ov.s.sunCovered, pure: ov.pure, f: ov.s.factor, an: ov.s.animating }));

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] the probability: the covered share of a simulated period is about the cloud fraction");
  // ---- the probability: the covered share of a simulated period is about the cloud fraction
  const SP = {};
  for (const c of [0.25, 0.5, 0.75]) {
    SP[c] = await C("stats", c, 150);
    M["covered share at cover " + c] = { mean: +SP[c].mean.toFixed(3), over50: +SP[c].over.toFixed(3), n: SP[c].n };
    check(near(SP[c].mean, c, 0.05) && near(SP[c].over, c, 0.06), `cover ${c}: the sun at the house is covered ${(SP[c].mean * 100).toFixed(1)} % of ${SP[c].n} samples (over half: ${(SP[c].over * 100).toFixed(1)} %), tolerance 5 points`);
  }
  const fewHi = await C("stats", 0.1, 150);
  M["covered share at cover 0.1"] = { mean: +fewHi.mean.toFixed(3), over50: +fewHi.over.toFixed(3) };
  check(near(fewHi.mean, 0.1, 0.05) && fewHi.over > 0.03 && fewHi.over < 0.16, `a few clouds (10 %): occasional shadows, ${(fewHi.over * 100).toFixed(1)} % of the time`);
  check(SP[0.25].over < SP[0.5].over && SP[0.5].over < SP[0.75].over, "broken sky is shaded more often than a few clouds");
  check(SP[0.5].minF < 0.2 && SP[0.5].maxF > 1, `the direct light factor goes from ${SP[0.5].minF.toFixed(2)} under cloud to ${SP[0.5].maxF.toFixed(2)} between the clouds (the weather's average direct light is kept)`);

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] the light: dims under cloud, back to the same number when it has passed");
  // ---- the light: dims under cloud, back to the same number when it has passed
  await C("scenario", { cloud: 0.5, wind: 6, windDir: 270 });
  const tCov = await ev(() => window.__cs.first("2026-06-21", 11, 15, (f) => f.sunCovered > 0.98));
  const tOpen1 = await ev(() => window.__cs.first("2026-06-21", 11, 15, (f) => f.sunCovered === 0));
  const tOpen2 = await ev(([t]) => window.__cs.first("2026-06-21", t + 0.05, 15, (f) => f.sunCovered === 0, 0.003), [tCov]);
  check(tCov != null && tOpen1 != null && tOpen2 != null, "half cover on the 21st of June has covered and open moments: " + JSON.stringify([tOpen1, tCov, tOpen2]));
  const L = {};
  L.open1 = await C("at", "2026-06-21", tOpen1); L.I1 = await C("sunI");
  L.col1 = await ev(() => { const c = window.__cs.sunI && window.reteBuilding.lighting.sun().color; return [c.r, c.g, c.b]; });
  L.cov = await C("at", "2026-06-21", tCov); L.Ic = await C("sunI");
  L.colc = await ev(() => { const c = window.reteBuilding.lighting.sun().color, h = window.reteBuilding.lighting.hemi().color; return { c: [c.r, c.g, c.b], h: [h.r, h.g, h.b] }; });
  L.open2 = await C("at", "2026-06-21", tOpen2); L.I2 = await C("sunI");
  L.shaded = await ev(() => { const a = window.reteBuilding; return a.lighting.hemi().intensity; });
  M.sunLight = { open: +L.I1.toFixed(4), covered: +L.Ic.toFixed(4), open2: +L.I2.toFixed(4), factor: L.cov.factor };
  check(L.open1.sunCovered === 0 && L.cov.sunCovered > 0.98 && L.Ic < L.I1 * 0.3 && L.Ic > 0, `the sun light drops to ${(L.Ic / L.I1 * 100).toFixed(0)} % of its open value while the house is under cloud (below 30 %)`);
  check(Math.abs(L.I2 - L.I1) <= 1e-9 * L.I1, `after the cloud has passed the sun light is the same number as before it came: ${L.I1} then ${L.I2}`);
  const dc = (x, y) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  check(dc(L.colc.c, L.colc.h) < dc(L.col1, L.colc.h) - 0.01, "under cloud the sun light is a little closer to the sky light colour: " + JSON.stringify([L.col1.map((v) => +v.toFixed(3)), L.colc.c.map((v) => +v.toFixed(3))]));
  const offOn = await ev(async () => { const a = window.reteBuilding; await window.__cs.at("2026-06-21", 13.0); const I = window.__cs.sunI(), f = a.cloudShadows.state().factor; a.cloudShadows.set({ visible: false }); await window.__cs.settle(); const I0 = window.__cs.sunI(); a.cloudShadows.set({ visible: true }); await window.__cs.settle(); const I3 = window.__cs.sunI(); return { I, I0, I3, f, st: a.cloudShadows.state().visible }; });
  check(offOn.I3 === offOn.I && near(offOn.I, offOn.I0 * offOn.f, 2e-3 * offOn.I0), "the switch off gives back the weather's own sun light and on the module's: " + JSON.stringify(offOn));

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] the ground: darker with the shadow at the house, and the shader agrees with the model along a line");
  // ---- the ground: darker with the shadow at the house, and the shader agrees with the model along a line
  await C("scenario", { cloud: 0.5, wind: 6, windDir: 270 });
  await ev(() => { const a = window.reteBuilding; a.shell.closeSide(); a.shell.closeBottom(); a.minimap && a.minimap.show(false); });
  const patch = async (date, h) => { await C("at", date, h); return ev(() => { const w = window.__cs; w.look([w.cx, w.cy - 0.01, 70], [w.cx, w.cy, 0], 55); const im = w.grab(); let s = 0, n = 0; for (let y = Math.floor(im.h * 0.12); y < im.h * 0.9; y += 3) for (let x = Math.floor(im.w * 0.12); x < im.w * 0.88; x += 3) { const i = (y * im.w + x) * 4; const g = im.d[i + 1]; if (g > im.d[i] && g > im.d[i + 2]) { s += 0.299 * im.d[i] + 0.587 * im.d[i + 1] + 0.114 * im.d[i + 2]; n++; } } return { lum: s / n, n, sc: window.reteBuilding.cloudShadows.state().sunCovered, sh: window.reteBuilding.cloudShadows.shadeAt(w.cx, w.cy) }; });
  };
  const gOpen = await patch("2026-06-21", tOpen1), gCov = await patch("2026-06-21", tCov);
  M.groundLuminance = { open: +gOpen.lum.toFixed(1), covered: +gCov.lum.toFixed(1) };
  check(gOpen.n > 500 && gCov.n > 500 && gCov.lum < gOpen.lum * 0.8, `the lawn around the house is darker under the shadow: luminance ${gOpen.lum.toFixed(0)} open, ${gCov.lum.toFixed(0)} covered (below 80 %)`);
  check(near(gCov.sh, gCov.sc, 0.01) && near(gOpen.sh, gOpen.sc, 0.01), `the ground function at the house gives sunCovered: shadeAt ${gCov.sh.toFixed(3)} against ${gCov.sc.toFixed(3)} covered, ${gOpen.sh.toFixed(3)} against ${gOpen.sc.toFixed(3)} open`);
  // an edge near the house: the picture's brightness along a line follows the model's shade
  const edge = await ev(async () => {
    const w = window.__cs, a = window.reteBuilding, cs = a.cloudShadows;
    for (let h = 10.6; h < 15; h += 0.004) {
      const D = { date: "2026-06-21", time: h }; if (cs.factorAt(D).sunCovered < 0.95) continue;
      for (let k = 0; k < 36; k++) { const an = k * Math.PI / 18, ca = Math.cos(an), sa = Math.sin(an); if (cs.shadeAt(w.cx + ca * 65, w.cy + sa * 65, 0, D) < 0.35 && cs.shadeAt(w.cx + ca * 20, w.cy + sa * 20, 0, D) > 0.75) {
        a.sun.set(D); await w.settle();
        // top-down camera over the house: the row of ground pixels along the direction; sample the model along the same line
        w.look([w.cx, w.cy - 0.01, 100], [w.cx, w.cy, 0], 60); const im = w.grab();
        const fpx = (im.h / 2) / Math.tan(a.camera.fov * Math.PI / 360), prof = [];
        for (let m = 12; m <= 70; m += 5) {   // metres along the direction; world to the screen with the camera looking down (x right, y up on the screen)
          const dx = ca * m, dy = sa * m, sx = Math.round(im.w / 2 + fpx * dx / 100), sy = Math.round(im.h / 2 - fpx * dy / 100);
          if (sx < 4 || sy < 4 || sx > im.w - 5 || sy > im.h - 5) { prof.push(null); continue; }
          let s = 0, n = 0; for (let yy = -3; yy <= 3; yy++) for (let xx = -3; xx <= 3; xx++) { const i = ((sy + yy) * im.w + sx + xx) * 4; s += 0.299 * im.d[i] + 0.587 * im.d[i + 1] + 0.114 * im.d[i + 2]; n++; }
          prof.push({ m, lum: s / n, shade: cs.shadeAt(w.cx + dx, w.cy + dy) });
        }
        return { h, an, prof: prof.filter(Boolean) };
      } }
    }
    return null;
  });
  if (edge) {
    const P = edge.prof, mean = (a) => a.reduce((t, p) => t + p.lum, 0) / a.length, lo = P.filter((p) => p.shade < 0.4), hi = P.filter((p) => p.shade > 0.6);
    M.edge = { points: P.length, open: lo.length ? +mean(lo).toFixed(1) : null, shaded: hi.length ? +mean(hi).toFixed(1) : null };
    check(lo.length >= 2 && hi.length >= 2 && mean(lo) > mean(hi) * 1.15, `across a shadow edge near the house the picture is brighter where the model says open than where it says shade: ${JSON.stringify(M.edge)} (ratio above 1.15)`);
  } else check(false, "no shadow edge within 65 m of the house found on the 21st of June (the search is deterministic: the field or the weather changed)");

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] the sun disc behind a cloud: the sky draws the field that shades the house");
  // ---- the sun disc behind a cloud: the sky draws the field that shades the house
  const sunPix = async (t) => { await C("at", "2026-06-21", t); return ev(() => { const a = window.reteBuilding, w = window.__cs, d = a.lastSun.dir; w.look([w.cx + 30, w.cy, 1.6], [w.cx + 30 + d.x * 40, w.cy + d.y * 40, 1.6 + d.z * 40], 30); const im = w.grab(); const sx = Math.round(im.w / 2), sy = Math.round(im.h / 2); let s = 0, n = 0; for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) { const i = ((sy + y) * im.w + sx + x) * 4; s += 0.299 * im.d[i] + 0.587 * im.d[i + 1] + 0.114 * im.d[i + 2]; n++; } return s / n; });
  };
  const sOpen = await sunPix(tOpen1), sCov = await sunPix(tCov);
  M.sunDiscLuminance = { open: +sOpen.toFixed(1), covered: +sCov.toFixed(1) };
  check(sCov < sOpen - 8, `the cloud that shades the house is in front of the sun in the sky: the sun pixel is ${sOpen.toFixed(0)} open and ${sCov.toFixed(0)} covered`);

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] drift: along the wind, from the weather");
  // ---- drift: along the wind, from the weather
  const north = await ev(() => window.reteBuilding.sun.site.northAzimuthDeg);
  const drift = async (from) => {
    await C("scenario", { cloud: 0.5, wind: 6, windDir: from }); await C("at", "2026-06-21", 12);
    await ev(() => window.reteBuilding.scenery.set({ animate: true, wind: 0.5 }));
    await page.waitForFunction(() => window.reteBuilding.cloudShadows.state().animating === true, null, { timeout: 8000 });
    const a = await C("state"); await page.waitForTimeout(900); const b = await C("state");
    await ev(() => window.reteBuilding.scenery.set({ animate: false }));
    return { a, b };
  };
  for (const from of [270, 90, 180]) {
    const { a, b } = await drift(from);
    const T = 24000, wrapD = (v) => ((v + T / 2) % T + T) % T - T / 2, dx = wrapD(b.offset[0] - a.offset[0]), dy = wrapD(b.offset[1] - a.offset[1]), len = Math.hypot(dx, dy);
    const th = (from + 180 + north) * Math.PI / 180, ex = Math.sin(th), ey = Math.cos(th);
    M["drift from " + from] = { moved_m: +len.toFixed(1), speed: a.speed, dot: +((dx * ex + dy * ey) / (len || 1)).toFixed(4) };
    check(a.windFrom === from && near(a.windToward[0], ex, 0.01) && near(a.windToward[1], ey, 0.01) && len > 5 && (dx * ex + dy * ey) / len > 0.99 && a.speed >= 14 && a.speed <= 42,
      `wind from ${from} degrees: the clouds move ${len.toFixed(0)} m in 0.9 s along (${ex.toFixed(2)}, ${ey.toFixed(2)}) at ${a.speed} m/s (14 to 42 shown)`);
  }

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] deterministic with the animation off, and it renders nothing");
  // ---- deterministic with the animation off, and it renders nothing
  await C("scenario", { cloud: 0.5, wind: 6, windDir: 270 });
  const d1 = await C("at", "2026-06-21", tCov); await ev(() => { const w = window.__cs; w.look([w.cx - 40, w.cy - 40, 30], [w.cx - 90, w.cy - 70, 0], 60); window.__ref = w.grab().d.slice(); window.__refUrl = window.reteBuilding.renderer.domElement.toDataURL("image/png"); });
  await C("at", "2026-03-02", 9.3); await C("at", "2026-06-21", 7); const d2 = await C("at", "2026-06-21", tCov);
  const px = await ev(() => { const w = window.__cs; w.look([w.cx - 40, w.cy - 40, 30], [w.cx - 90, w.cy - 70, 0], 60); const d = w.grab().d; let n = 0, mx = 0; for (let i = 0; i < d.length; i++) if (d[i] !== window.__ref[i]) { n++; mx = Math.max(mx, Math.abs(d[i] - window.__ref[i])); } return { n, mx, of: d.length }; });
  if (process.env.CS_DUMP) { const u = await ev(() => [window.__refUrl, window.reteBuilding.renderer.domElement.toDataURL("image/png")]); const { writeFileSync } = await import("node:fs"); writeFileSync(process.env.CS_DUMP + "/cs_chk_A.png", Buffer.from(u[0].split(",")[1], "base64")); writeFileSync(process.env.CS_DUMP + "/cs_chk_B.png", Buffer.from(u[1].split(",")[1], "base64")); }
  if (px.n > px.of * 2e-5) await ev(() => { const d = window.__cs.grab().d; const W = Math.round(Math.sqrt(d.length / 4 * 556 / 600)); let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; for (let i = 0; i < d.length; i += 4) { if (d[i] !== window.__ref[i] || d[i + 1] !== window.__ref[i + 1]) { const p = i / 4, x = p % W, y = Math.floor(p / W); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } } window.__box = [x0, y0, x1, y1, W]; });
  if (px.n > px.of * 2e-5) M.differs = await ev(() => window.__box);
  M.determinism = px;
  check(JSON.stringify(d1.offset) === JSON.stringify(d2.offset) && d1.sunCovered === d2.sunCovered && px.n <= px.of * 2e-5 && px.mx <= 2, `the same date and time give the same state and the same pixels with the animation off (up to the shadow map's rounding): ${JSON.stringify([d1.offset, d1.sunCovered])} ${px.n} of ${px.of} values differ, by ${px.mx} at most`);
  await ev(() => window.reteBuilding.scenery.set({ animate: false }));
  await page.waitForFunction(() => { const a = window.reteBuilding, n = a.frameCount; if (window.__fc !== n) { window.__fc = n; window.__fcT = performance.now(); return false; } return performance.now() - window.__fcT > 1200; }, null, { timeout: 20000, polling: 100 });
  const i0 = await ev(() => ({ f: window.reteBuilding.frameCount, s: window.reteBuilding.cloudShadows.state() }));
  await page.waitForTimeout(800);
  const i1 = await ev(() => ({ f: window.reteBuilding.frameCount, s: window.reteBuilding.cloudShadows.state() }));
  check(i1.f === i0.f && JSON.stringify(i1.s.offset) === JSON.stringify(i0.s.offset) && i0.s.animating === false, `animation off: no frame is drawn and nothing moves: ${i0.f} then ${i1.f}`);
  // animation on: it ticks; with a clear sky or overcast or reduced motion it does not
  await ev(() => window.reteBuilding.scenery.set({ animate: true, wind: 0.5 }));
  await page.waitForFunction(() => window.reteBuilding.cloudShadows.state().animating === true, null, { timeout: 8000 }).catch(() => {});
  const an0 = await ev(() => ({ f: window.reteBuilding.frameCount, o: window.reteBuilding.cloudShadows.state().offset, an: window.reteBuilding.cloudShadows.state().animating }));
  await page.waitForTimeout(600);
  const an1 = await ev(() => ({ f: window.reteBuilding.frameCount, o: window.reteBuilding.cloudShadows.state().offset }));
  check(an0.an && an1.f > an0.f && JSON.stringify(an1.o) !== JSON.stringify(an0.o), `animation on with half cover: frames are drawn and the field moves: ${an0.f} to ${an1.f}`);
  for (const [name, sc] of [["clear", "clear"], ["overcast", "overcast"]]) {
    await C("scenario", sc); await page.waitForTimeout(150);
    const s = await C("state");
    check(s.animating === false, `animation on with a ${name} sky: no cloud ticker (animating ${s.animating})`);
  }
  await C("scenario", { cloud: 0.5, wind: 6, windDir: 270 });
  await ev(() => window.reteBuilding.scenery.set({ animate: false }));

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] the switch: draw calls and the light come back");
  // ---- the switch: draw calls and the light come back
  await C("at", "2026-06-21", tCov);
  const sw = await ev(async () => { const a = window.reteBuilding, cs = a.cloudShadows, w = window.__cs; a.renderNow(); const on = a.renderer.info.render.calls, I = w.sunI(); cs.set({ visible: false }); await w.settle(); const off = a.renderer.info.render.calls, I0 = w.sunI(); cs.set({ visible: true }); await w.settle(); return { on, off, back: a.renderer.info.render.calls, I, I0, I3: w.sunI(), get: cs.get() }; });
  M.drawCalls = { on: sw.on, off: sw.off };
  check(sw.on === sw.off && sw.back === sw.on && sw.get.drawCalls === 0, `the module adds no draw call: ${sw.on} on, ${sw.off} off, ${sw.back} on again`);
  check(sw.I3 === sw.I && sw.I0 > sw.I, `the light comes back exactly when switched on again: ${sw.I} / ${sw.I0} / ${sw.I3}`);
  const sw2 = await ev(async () => { const a = window.reteBuilding; a.weather.setSource("off"); await window.__cs.settle(); const s1 = a.cloudShadows.state(); const I1 = window.__cs.sunI(); a.weather.setSource("tmy"); await window.__cs.settle(); return { s1, I1 }; });
  check(sw2.s1.active === false && sw2.s1.sunCovered === 0 && sw2.s1.factor === 1, "with the weather off there is no cloud shadow: " + JSON.stringify({ a: sw2.s1.active, why: sw2.s1.reason }));

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] the Display switch and the languages");
  // ---- the Display switch and the languages
  await ev(() => { window.reteBuilding.shell.openSide("display"); });
  await page.waitForFunction(() => document.querySelector('#displayBody input[data-d="cloudshadows"]'), null, { timeout: 10000 });
  const sw3 = await ev(async () => {
    const box = document.querySelector('#displayBody input[data-d="cloudshadows"]'), a = window.reteBuilding, o = { on: box.checked, label: box.parentElement.textContent.trim() };
    await a.commands.run("display.set", "cloudshadows=off"); o.off = a.cloudShadows.get().visible; o.boxOff = box.checked;
    await a.commands.run("display.set", "cloudshadows=on"); o.on2 = a.cloudShadows.get().visible; return o;
  });
  check(sw3.on === true && sw3.label === "Cloud shadows" && sw3.off === false && sw3.on2 === true, "the Display panel has the switch 'Cloud shadows', it follows display.set: " + JSON.stringify(sw3));
  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  await ctx.close();

  // reduced motion: shadows stay, nothing ticks
  {
    const r = await openPage({ reduced: true });
    await r.page.evaluate(() => window.__cs.setup());
    await r.page.evaluate(() => { window.__cs.scenario({ cloud: 0.5, wind: 6, windDir: 270 }); window.reteBuilding.scenery.set({ animate: true, wind: 0.5 }); });
    await r.page.waitForTimeout(500);
    const s = await r.page.evaluate(() => window.reteBuilding.cloudShadows.state());
    check(s.animating === false && s.active === true && s.coverage === 0.5, "reduced motion: the field stays and nothing ticks: " + JSON.stringify({ an: s.animating, cov: s.coverage }));
    check(r.errs.length === 0, "no page errors with reduced motion: " + r.errs.join(" | "));
    await r.ctx.close();
  }

  console.error("[" + ((Date.now() - T0) / 1000).toFixed(1) + "s] Spanish and German");
  // ---- Spanish and German
  await Promise.all(["es", "de"].map(async (lang) => {   // the two pages load at the same time
    const r = await openPage({ lang });
    await r.page.evaluate(() => window.reteBuilding.shell.openSide("display"));
    await r.page.waitForFunction(() => document.querySelector('#displayBody input[data-d="cloudshadows"]'), null, { timeout: 20000 });
    const label = await r.page.evaluate(() => document.querySelector('#displayBody input[data-d="cloudshadows"]').parentElement.textContent.trim());
    check(typeof cloudsPack[lang]["Cloud shadows"] === "string" && cloudsPack[lang]["Cloud shadows"] !== "Cloud shadows" && label === cloudsPack[lang]["Cloud shadows"], `the page in ${lang} shows ${cloudsPack[lang]["Cloud shadows"]}: ${label}`);
    check(r.errs.length === 0, `no page errors in ${lang}: ` + r.errs.join(" | "));
    await r.ctx.close();
  }));

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
