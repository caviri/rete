// The weather layer of the FZK-Haus viewer (docs/building/weather*.js): the data and its time conventions, the simulate presets, the weather
// state variables, the thermal day on the weather's hours, the 3D look (light, rain particles, the idle rule), the panel in English and Spanish
// with the attribution lines, and the page without the weather file.
// The house comes from data.graphplaza.com; the services and the weather files come from local folders (neither is uploaded yet):
//   FZK_SYSTEMS_DIR=D:/.../data/cad/systems FZK_WEATHER_DIR=D:/.../data/cad/weather node check_building_weather.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, SYSTEMS_NAME, WEATHER_NAME } from "./_fzk_data.mjs";
import { readFile } from "node:fs/promises";

const PORT = process.env.PGPORT || "8090";
const SDIR = process.env.FZK_SYSTEMS_DIR || "", WDIR = process.env.FZK_WEATHER_DIR || "";
const SN = SYSTEMS_NAME, WN = WEATHER_NAME;
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, e = 1e-6) => typeof a === "number" && Math.abs(a - b) <= e;

async function fetchJsonRetry(url, tries = 5) { for (let a = 0; ; a++) { try { const r = await fetch(url); if (!r.ok) throw new Error("HTTP " + r.status); return await r.json(); } catch (e) { if (a >= tries - 1) throw e; await new Promise((r) => setTimeout(r, 1500 * (a + 1))); } } }
const weather = WDIR ? JSON.parse(await readFile(`${WDIR}/${WN}.json`, "utf8")) : await fetchJsonRetry(`https://data.graphplaza.com/cad/${WN}.json`);

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  async function openPage(o = {}) {
    const ctx = await browser.newContext({ viewport: { width: o.w || 1300, height: o.h || 850 }, locale: o.lang || "en" });
    const page = await ctx.newPage(); const errs = [], bad = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
    page.on("response", (r) => { if (r.status() >= 400 && !/\/cad\/fzk-haus-weather/.test(r.url())) bad.push(r.status() + " " + r.url().slice(0, 100)); });
    await routeFzkData(page, { weather: !o.noWeather });
    await page.goto(`http://localhost:${PORT}/building.html?quality=high${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
    return { ctx, page, errs, bad, ev: (f, a) => page.evaluate(f, a) };
  }

  // ================= the page with the weather =================
  const { ctx, page, errs, bad, ev } = await openPage();
  const has = await ev(() => !!window.reteBuilding.weather);
  check(has, "app.weather exists when the weather file is served");
  if (!has) { console.log(JSON.stringify({ verdict: "FAIL", fails }, null, 2)); await browser.close(); process.exit(1); }
  const src = await ev(() => { const w = window.reteBuilding.weather; return { sources: w.sources().map((s) => [s.id, s.hours, !!s.attribution]), def: w.source(), active: w.active(), svc: !!window.reteBuilding.svc }; });
  check(src.sources.length === 2 && src.sources.every((s) => s[1] === 8760 && s[2]) && src.def === "tmy" && src.active, "both sources are there with 8760 hours and an attribution; the default is the typical year: " + JSON.stringify(src));

  // ---- the values and their conventions (three instants picked from the JSON at run time)
  const V = weather.series, idx = (y, m, d, h) => (Date.UTC(y, m - 1, d, h) - Date.UTC(2025, 0, 1)) / 3600000;
  const iSum = idx(2025, 6, 21, 12), iWin = idx(2025, 1, 15, 9), iMar = idx(2025, 3, 30, 10);   // local 14:00 CEST, 10:00 CET, 12:00 CEST (the day the clock goes forward)
  const r = await ev(([iSum, iWin, iMar]) => {
    const w = window.reteBuilding.weather, o = {};
    w.setSource("y2025");
    const a = w.at("2026-06-21", 14), b = w.at("2026-06-21", 13.5), c = w.at("2026-01-15", 10), d = w.at("2026-03-30", 12);
    o.sumT = a.T; o.sumRH = a.RH; o.sumIdx = a.utcIndex; o.sumGhiMid = b.GHI; o.sumDniMid = b.DNI; o.winT = c.T; o.winWind = c.wind; o.winDir = c.windDir; o.marT = d.T; o.marIdx = d.utcIndex;
    o.precipMid = w.at("2026-06-21", 13.5).precip; o.cloud = w.at("2026-06-21", 14).cloud;
    w.setSource("tmy");
    const t1 = w.at("2026-06-21", 14.18), t2 = w.at("2026-06-21", 14.5), t3 = w.at("2026-06-21", 2);
    o.tmyGhi = t1.GHI; o.tmyDni = t1.DNI; o.tmyT = t2.T; o.tmyRH = t2.RH; o.tmyIdx = t1.utcIndex; o.night = [t3.GHI, t3.DNI, t3.DHI]; o.nightY = (() => { w.setSource("y2025"); const x = w.at("2026-12-21", 3); return [x.GHI, x.DNI, x.DHI]; })();
    return o;
  }, [iSum, iWin, iMar]);
  const y = V.y2025.values, m = V.tmy.values;
  check(r.sumIdx === iSum && near(r.sumT, y.T2m[iSum], 1e-9) && near(r.sumRH, y.RH[iSum], 1e-9), `2025, local 14:00 on 21 Jun (daylight saving, 12:00 UTC) is index ${iSum}: T ${r.sumT} vs ${y.T2m[iSum]}`);
  check(near(r.sumGhiMid, y.GHI[iSum], 1e-9) && near(r.sumDniMid, y.DNI[iSum], 1e-9), `2025 irradiance is the mean of the preceding hour: local hour 13 to 14 (middle 13:30) is the label at its end, index ${iSum}: ${r.sumGhiMid} vs ${y.GHI[iSum]}`);
  check(near(r.winT, y.T2m[iWin], 1e-9) && near(r.winWind, y.wind[iWin], 1e-9) && near(r.winDir, y.windDir[iWin], 1e-6), `2025, local 10:00 on 15 Jan (CET, 09:00 UTC) is index ${iWin}`);
  check(near(r.marT, y.T2m[iMar], 1e-9) && r.marIdx === iMar, `2025, local 12:00 on 30 Mar (the clock goes forward at 02:00 local, so CEST) is index ${iMar}`);
  check(near(r.tmyGhi, m.GHI[iSum], 1e-9) && near(r.tmyDni, m.DNI[iSum], 1e-9) && r.tmyIdx === iSum, `typical year irradiance is the value at label + 0.18 h: local 14:11 (12:11 UTC) on 21 Jun is index ${iSum}: ${r.tmyGhi} vs ${m.GHI[iSum]}`);
  check(near(r.tmyT, m.T2m[iSum], 1e-9) && near(r.tmyRH, m.RH[iSum], 1e-9), "typical year temperature is the hour that starts at the label (middle of the hour at 12:30 UTC)");
  check(r.night.every((v) => v === 0) && r.nightY.every((v) => v === 0), "irradiance is 0 at night in both sources: " + JSON.stringify([r.night, r.nightY]));
  // interpolation inside the hour is linear for an instant value
  const li = await ev(() => { const w = window.reteBuilding.weather; w.setSource("y2025"); const a = w.at("2026-06-21", 14).T, b = w.at("2026-06-21", 15).T, mid = w.at("2026-06-21", 14.5).T; return [a, b, mid]; });
  check(near(li[2], (li[0] + li[1]) / 2, 1e-6), "an instant value (2025 temperature) is interpolated linearly inside the hour");
  // the day series sums to about the daily total (a UTC day is not a local day, so a few percent)
  const dd = await ev(() => { const w = window.reteBuilding.weather; w.setSource("y2025"); const s = w.irradianceDay("2025-06-21", { stepMinutes: 60 }); const dly = w.daily("2025-06-21"); return { n: s.length, kwh: s.reduce((a, x) => a + x.ghi, 0) / 1000, daily: dly.ghi, ten: w.irradianceDay("2025-06-21", { stepMinutes: 10 }).length, year: Array.from(w.yearIterator({ stepMinutes: 180 })).length }; });
  check(dd.n === 24 && dd.ten === 144 && dd.year === 365 && Math.abs(dd.kwh - dd.daily) / dd.daily < 0.06, "irradianceDay gives 24 hourly (144 ten-minute) steps; a day's sum is within 6 % of the daily total: " + JSON.stringify(dd));

  // ---- the weather state variables
  const sv = await ev(() => { const a = window.reteBuilding, S = a.statevars, w = a.weather, site = S.siteThing();   // the thing the weather variables are on: `site` in the 2026-11-30 data, the page's own thing for older data
    w.setSource("y2025"); a.sun.set({ date: "2026-07-02", time: 15 }); const vs = S.variables({ kind: "site" }), n = w.now();
    return { n: vs.length, ids: vs.map((v) => v.id), T: S.getValue("weather-air-temperature", site), nowT: +n.T.toFixed(2), lvl: S.levelOf("weather-air-temperature", site).id, cond: S.getValue("weather-conditions", site), applies: S.appliesTo(site).length, live: vs.every((v) => v.live), setErr: (() => { try { S.setValue("weather-air-temperature", site, 20); return null; } catch (e) { return String(e.message).slice(0, 60); } })() }; });
  check(sv.n === 11 && sv.T === sv.nowT && /^weather-air-temperature-/.test(sv.lvl) && typeof sv.cond === "string" && sv.applies === 11 && sv.live && sv.setErr, "eleven weather state variables of the site, read live, not settable: " + JSON.stringify(sv));

  // ---- the panel: the hottest day button
  await ev(() => { window.reteBuilding.weather.setSource("tmy"); window.reteBuilding.shell.openSide("weather"); });
  await page.locator('#weatherSec [data-src="y2025"]').click();
  await page.locator('#weatherSec [data-find="hottest"]').click();
  const tm = weather.daily.y2025.tmax; let bi = 0; tm.forEach((v, i) => { if (v > tm[bi]) bi = i; });
  const hot = await ev(() => window.reteBuilding.sun.get().date);
  check(hot === weather.daily.y2025.dates[bi], `the Hottest button goes to the day of the highest daily maximum (${weather.daily.y2025.dates[bi]}): ${hot}`);
  const att = await ev(() => { const e = document.getElementById("wxAttr"); return e ? { text: e.textContent, vis: e.offsetParent !== null } : null; });
  check(att && att.vis && /Open-Meteo/.test(att.text) && /CC BY 4.0/.test(att.text) && /Copernicus/.test(att.text), "the active source's attribution is visible in the panel: " + JSON.stringify(att));
  await page.locator('#weatherSec [data-src="tmy"]').click();
  await page.waitForFunction(() => { const e = document.getElementById("wxAttr"); return e && /PVGIS/.test(e.textContent); }, null, { timeout: 15000 }).catch(() => {});   // the panel redraws after the source changes: wait for it, a slow runner needs more than a fixed pause
  const att2 = await ev(() => { const e = document.getElementById("wxAttr"); return e && e.textContent; });
  check(att2 && /PVGIS/.test(att2) && /European Commission/.test(att2), "the typical year's attribution shows when it is the source");

  // ---- the simulate presets
  const pr = await ev(() => { const w = window.reteBuilding.weather, a = window.reteBuilding; w.setSource("y2025"); a.sun.set({ date: "2025-07-02", time: 13 }); w.resetScenario();
    const base = w.at(), o = {}; const take = (n) => { const x = w.at(); o[n] = { T: x.T, GHI: x.GHI, DNI: x.DNI, DHI: x.DHI, cloud: x.cloud, precip: x.precip, wind: x.wind }; };
    take("data"); w.setScenario("overcast"); take("overcast"); w.setScenario("heatwave"); take("heatwave"); w.setScenario("storm"); take("storm"); w.setScenario("rain"); take("rain"); w.setScenario("snow"); take("snow"); w.setScenario("fog"); take("fog");
    w.setScenario("data"); take("again"); o.base = { T: base.T, GHI: base.GHI, DNI: base.DNI, DHI: base.DHI }; o.sim = (w.setScenario({ dT: 3 }), w.simulated()); w.resetScenario(); o.simOff = w.simulated(); return o; });
  const dh = (x) => x.DHI / Math.max(x.GHI, 1);
  check(pr.overcast.GHI < 0.5 * pr.data.GHI && pr.overcast.DNI < 0.1 * pr.data.DNI && dh(pr.overcast) > dh(pr.data) + 0.3, "overcast lowers GHI and DNI and raises the diffuse share: " + JSON.stringify([pr.data, pr.overcast]));
  check(near(pr.heatwave.T, pr.data.T + 8, 1e-9) && near(pr.storm.T, pr.data.T - 3, 1e-9) && pr.storm.wind === 15 && pr.rain.precip === 4 && pr.rain.cloud >= 0.9 && pr.snow.T <= -1.5 && pr.fog.wind === 1, "presets add their offsets: heat wave +8 K, storm -3 K and 15 m/s, rain 4 mm/h with at least 90 % cloud, snow below zero, fog 1 m/s");
  check(pr.again.T === pr.data.T && pr.again.GHI === pr.data.GHI && pr.again.DNI === pr.data.DNI && pr.again.DHI === pr.data.DHI && pr.again.GHI === pr.base.GHI, "the 'data' preset restores the data exactly");
  check(pr.sim === true && pr.simOff === false, "simulated() is true with an override and false after Reset");

  // ---- the thermal day on the weather's hours
  const th = await ev(async () => { const a = window.reteBuilding, w = a.weather; await a.loadThermal(); const out = {};
    for (const s of ["off", "tmy", "y2025"]) { w.setSource(s); for (const d of ["2026-06-21", "2026-12-21"]) { const r = a.thermal.run({ date: d }); out[s + " " + d] = { src: r.weather && r.weather.source, tmin: r.tmin, tmax: r.tmax, heat: r.totals.heatingKWh, solar: r.totals.solarKWh, peak: Math.max(...r.rows.map((x) => x.maxC)) }; } }
    w.setSource("tmy"); const legacy = a.thermal.run({ date: "2026-12-21", weather: false }); out.legacy = { src: legacy.weather && legacy.weather.source, tmin: legacy.tmin, tmax: legacy.tmax, heat: legacy.totals.heatingKWh, solar: legacy.totals.solarKWh };
    return out; });
  const O = th["off 2026-12-21"], T = th["tmy 2026-12-21"], Y = th["y2025 2026-12-21"];
  check(O.src === "off" && T.src === "tmy" && Y.src === "y2025", "a thermal run records which weather it used: " + [O.src, T.src, Y.src]);
  check(T.heat !== O.heat && Y.heat !== T.heat && T.tmax !== O.tmax && Y.solar !== T.solar, "the thermal day changes with the weather source: " + JSON.stringify([O, T, Y]));
  check(near(O.tmin, 0.5, 1e-9) && near(O.tmax, 5.5, 1e-9) && th.legacy.heat === O.heat && th.legacy.solar === O.solar && th.legacy.src === "off", "with the weather off (or weather:false) the thermal day is the old one: " + JSON.stringify([O, th.legacy]));
  // the open thermal panel runs again when the weather changes
  const re = await ev(async () => { const a = window.reteBuilding; a.weather.setSource("tmy"); await a.thermalUi.runAndShow({}); const s0 = a.thermal.last().weather.source; a.weather.setSource("y2025"); await new Promise((r) => setTimeout(r, 500)); const s1 = a.thermal.last() && a.thermal.last().weather.source; a.weather.setScenario("heatwave"); await new Promise((r) => setTimeout(r, 500)); const l = a.thermal.last(); const note = document.getElementById("thWx"); const dis = document.getElementById("thClear").disabled; a.weather.resetScenario(); return { s0, s1, sc: l && l.weather.scenario && l.weather.scenario.preset, note: note && note.textContent.length > 20, dis }; });
  check(re.s0 === "tmy" && re.s1 === "y2025" && re.sc === "heatwave" && re.note && re.dis, "an open thermal panel runs again when the source or the scenario changes and says where its weather comes from: " + JSON.stringify(re));

  // ---- the 3D look
  const lk = await ev(async () => { const a = window.reteBuilding, w = a.weather, sunL = a.lighting.sun(), hemi = a.lighting.hemi(); w.setSource("y2025"); a.sun.set({ date: "2025-07-02", time: 13 }); await a.loadScenery();
    const o = {}; const sl = () => new Promise((r) => setTimeout(r, 120)); const rd = (n) => { o[n] = { sun: sunL.intensity, hemi: hemi.intensity, shadow: sunL.castShadow, cover: a.scenery && a.weatherFx.state().scenery && a.weatherFx.state().scenery.cover }; };
    w.setScenario("clear"); await sl(); rd("clear"); w.setScenario("overcast"); await sl(); rd("overcast"); w.setScenario("clear"); await sl(); rd("clear2"); w.setSource("off"); await sl(); rd("off"); w.setSource("y2025"); w.resetScenario(); return o; });
  check(lk.overcast.sun < 0.15 * lk.clear.sun && lk.overcast.hemi > 0.9 * lk.clear.hemi && lk.overcast.cover > 0.9 && lk.clear.cover < 0.1, "overcast lowers the sun's intensity (soft or no shadows) and keeps the sky fill; the clouds cover the dome: " + JSON.stringify(lk));
  check(near(lk.clear2.sun, lk.clear.sun, 1e-6) && lk.off.sun > 3.5 && near(lk.off.hemi, lk.clear.hemi, 0.2), "clear restores the sun; weather off is the page's own light: " + JSON.stringify([lk.clear2, lk.off]));
  // a particle layer is what weather-fx.js marks as one (userData.weatherLayer); other things in the scene (the weathervane on the ridge, decoration) are not layers of the weather
  const rn = await ev(async () => { const a = window.reteBuilding, w = a.weather, o = {}; const st = () => a.weatherFx.state(); const names = () => a.scene.children.filter((c) => c.userData && c.userData.weatherLayer).map((c) => c.name);
    a.sun.set({ date: "2025-07-02", time: 13 }); w.setSource("y2025"); a.scenery.set({ on: true, animate: true }); w.setScenario("rain"); await new Promise((r) => setTimeout(r, 300));
    o.on = { p: st().particles, ticking: st().ticking, nodes: names(), calls: st().drawCalls };
    a.scenery.set({ animate: false }); await new Promise((r) => setTimeout(r, 300)); o.off = { p: st().particles, ticking: st().ticking, nodes: names(), anim: a.isAnimating() };
    // idle: nothing renders with the weather on and the animation off
    // still first: the last frame of switching the animation off may come late on a slow runner; then nothing for 0.9 s
    { let last = a.frameCount, quiet = 0; for (let k = 0; k < 150 && quiet < 10; k++) { await new Promise((r) => setTimeout(r, 100)); if (a.frameCount === last) quiet++; else { quiet = 0; last = a.frameCount; } } }
    const f0 = a.frameCount; await new Promise((r) => setTimeout(r, 900)); o.idleFrames = a.frameCount - f0;
    a.scenery.set({ animate: true }); w.setScenario("snow"); await new Promise((r) => setTimeout(r, 300)); o.snow = { p: st().particles, type: st().type };
    w.setScenario("storm"); await new Promise((r) => setTimeout(r, 300)); o.storm = { p: st().particles, th: w.now().conditions };
    a.setQuality("low"); await new Promise((r) => setTimeout(r, 300)); o.low = { p: st().particles, ticking: st().ticking }; a.setQuality("high"); w.resetScenario(); await new Promise((r) => setTimeout(r, 300)); o.after = { p: st().particles, nodes: names(), ticking: st().ticking };
    return o; });
  check(rn.on.p.rain > 0 && rn.on.ticking && rn.on.nodes.includes("weatherRain") && rn.on.calls >= 1, "rain creates particles while the animation is on: " + JSON.stringify(rn.on));
  check(rn.off.p.rain === 0 && !rn.off.ticking && rn.off.nodes.length === 0, "and removes them when the animation is switched off: " + JSON.stringify(rn.off));
  check(rn.idleFrames === 0, "the idle page renders nothing with the weather on and the animation off (" + rn.idleFrames + " frames in 0.9 s)");
  check(rn.snow.p.snow > 0 && rn.snow.type === "snow" && rn.storm.p.rain > 1500 && rn.storm.th === "thunderstorm", "snow makes flakes, the thunderstorm heavy rain: " + JSON.stringify([rn.snow, rn.storm]));
  check(rn.low.p.rain === 0 && rn.low.p.snow === 0 && !rn.low.ticking && rn.after.nodes.length === 0 && !rn.after.ticking, "at low quality there are no particles, and the data's dry weather has none: " + JSON.stringify([rn.low, rn.after]));
  check(errs.length === 0, "no page errors with the weather on: " + errs.join(" | "));

  // ---- the Display panel's switches
  const dp = await ev(async () => { const a = window.reteBuilding; a.shell.openSide("display"); await new Promise((r) => setTimeout(r, 300)); const boxes = [...document.querySelectorAll('#displayBody input[data-d^="wx:"]')]; const n = boxes.length; await a.commands.run("display.set", "wx:rain=off"); const off = a.weather.fx().rain; await a.commands.run("display.set", "wx:rain=on"); return { n, off, on: a.weather.fx().rain }; });
  check(dp.n === 4 && dp.off === false && dp.on === true, "the Display panel has the four weather effect switches and they set the state: " + JSON.stringify(dp));
  await ctx.close();

  // ================= Spanish =================
  const es = await openPage({ lang: "es" });
  const tr = await es.ev(async () => { const a = window.reteBuilding; a.weather.setScenario("snow"); a.shell.openSide("weather"); a.shell.openTab("weather"); await new Promise((r) => setTimeout(r, 500)); a.weatherUi.view("year"); await new Promise((r) => setTimeout(r, 300)); a.weatherUi.view("sparql"); await new Promise((r) => setTimeout(r, 200)); a.weatherUi.view("day"); a.shell.openSide("display"); await new Promise((r) => setTimeout(r, 300)); a.shell.openSide("states"); await new Promise((r) => setTimeout(r, 300));
    const sec = document.getElementById("weatherSec").textContent; return { missing: [...a.i18n.missing], title: sec.slice(0, 60), banner: /Tiempo simulado/.test(sec), rail: document.getElementById("rail-weather").getAttribute("aria-label") }; });
  check(tr.missing.length === 0 && tr.banner && /Tiempo/.test(tr.rail), "the panel, the tab, the Display and States panels in Spanish have no missing translations: " + JSON.stringify(tr));
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.join(" | "));
  await es.ctx.close();

  // ================= without the weather file =================
  const no = await openPage({ noWeather: true });
  const nw = await no.ev(async () => { const a = window.reteBuilding; await a.loadThermal(); const r = a.thermal.run({ date: "2026-12-21" }); a.shell.openSide("weather"); await new Promise((q) => setTimeout(q, 200)); const sec = document.getElementById("weatherSec");
    return { weather: !!a.weather, fx: !!a.weatherFx, note: sec.textContent.length > 10 && !sec.querySelector("button"), tmin: r.tmin, tmax: r.tmax, wx: r.weather, sunI: +a.lighting.sun().intensity.toFixed(2), displayWx: document.querySelectorAll('#displayBody input[data-d^="wx:"]').length }; });
  check(!nw.weather && !nw.fx && nw.note && nw.tmin === 0.5 && nw.tmax === 5.5 && nw.wx === null, "without the weather file the page is ready, has no weather UI but a note, and the thermal day is the old one: " + JSON.stringify(nw));
  check(no.errs.length === 0 && no.bad.length === 0, "no errors and no failed requests (apart from the weather file) without it: " + no.errs.concat(no.bad).join(" | "));
  await no.ctx.close();

  // ---- the WebMCP tools of the weather
  const w2 = await openPage(); const ev2 = w2.ev;
  const call = (name, args) => ev2((p) => window.reteBuildingTools.call(p[0], p[1] || {}).then((v) => ({ v }), (e) => ({ err: String(e.message || e) })), [name, args || {}]);
  let wtr = await call("get_weather");
  check(wtr.v && wtr.v.source === "tmy" && wtr.v.active && typeof wtr.v.now.T === "number" && wtr.v.sources.length === weather.sources.length && wtr.v.sources.every((s) => /CC BY 4.0/.test(s.licence) && s.attribution.length > 50), "get_weather: source, the hour now and the required attribution of every source: " + JSON.stringify(wtr).slice(0, 200));
  wtr = await call("set_weather_source", { source: "y2025" }); check(wtr.v && wtr.v.source === "y2025", "set_weather_source switches to the real year");
  wtr = await call("set_weather_source", { source: "nonsense" }); check(!!wtr.err, "set_weather_source refuses an unknown source");
  wtr = await call("set_weather_scenario", { preset: "overcast" }); check(wtr.v && wtr.v.simulated && wtr.v.scenario.preset === "overcast", "set_weather_scenario applies a preset"); wtr = await call("set_weather_scenario", { rain: 5 }); check(wtr.v && wtr.v.scenario.rain === 5 && wtr.v.scenario.preset === "custom", "set_weather_scenario changes one value"); wtr = await call("set_weather_scenario", {}); check(wtr.v && !wtr.v.simulated, "set_weather_scenario with nothing removes the what-if");
  wtr = await call("get_weather_day", { date: "2026-06-21" }); check(wtr.v && wtr.v.steps.length === 8 && wtr.v.steps.every((s) => typeof s.T === "number") && JSON.stringify(wtr).length < 6000, "get_weather_day: eight 3-hour steps and a daily summary");
  wtr = await call("find_weather_day", { kind: "hottest", jump: true }); check(wtr.v && /^\d{4}-\d\d-\d\d$/.test(String(wtr.v.date || "")) , "find_weather_day finds the hottest day of the source and jumps there: " + JSON.stringify(wtr).slice(0, 160));
  await call("set_weather_source", { source: "off" }); wtr = await call("get_weather_day", {}); check(!!wtr.err, "get_weather_day says the weather is off");
  // ---- the rules: rain with an open window, snow on the roof, storm
  const rules = await ev2(async () => {
    const a = window.reteBuilding, W = a.weather, o = {}; W.setSource("tmy"); a.sun.set({ date: "2026-06-21", time: 14 });
    const win = a.systems.openings.find((x) => x.exterior && x.kind === "window" && x.operation !== "fixed" && x.operation !== "centre-pivot-round"); const room = a.systems.rooms.find((r) => r.guid === win.rooms[0]);
    a.setState(win.guid, "open", { instant: true }); a.logs.clear(); W.setScenario("rain"); await new Promise((r) => setTimeout(r, 200));
    o.rain = a.logs.entries().filter((e) => e.source === "weather" && /raining/.test(e.message)).map((e) => e.message); o.room = a.i18n.dl("rooms", room.guid, room.label);   // the name as the page shows it (names.js), not the IFC spelling 
    a.setState(win.guid, "closed", { instant: true }); W.setScenario("snow"); a.sun.set({ date: "2026-01-15", time: 12 }); await new Promise((r) => setTimeout(r, 200));
    o.ground = W.ground(); o.snow = a.logs.entries().filter((e) => e.source === "weather" && /snow/.test(e.message)).map((e) => e.message);
    a.logs.clear(); W.setScenario("storm"); await new Promise((r) => setTimeout(r, 200)); o.storm = a.logs.entries().filter((e) => e.source === "weather" && /Storm wind/.test(e.message)).map((e) => e.message);
    W.resetScenario(); a.setState(win.guid, "closed", { instant: true }); return o;
  });
  check(rules.rain.length === 1 && rules.rain[0].includes(rules.room), "rain with an exterior window open: one warning that names the room (" + rules.room + "): " + rules.rain.join(" | "));
  check(rules.storm.length === 1, "storm wind: one notification: " + rules.storm.join(" | "));
  check(rules.ground.snowCm > 0 ? rules.snow.length >= 1 : true, "snow on the ground: a note on the roof (snow " + rules.ground.snowCm + " cm): " + rules.snow.join(" | "));

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", thermal: th, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String(e && e.stack || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
