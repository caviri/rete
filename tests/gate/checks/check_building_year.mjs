// The year overview of the FZK-Haus viewer (docs/building/yearview.js, yearview-ui.js, i18n/year.js): a sheet over the 3D view with a calendar heat map per channel (the weather
// data and the simulated energy, cost and thermal channels), the progressive computing (the thermal year runs a day at a time, an estimate is replaced by the model's value),
// the key figures, the by-hour carpets, the day strip, the cost section, the difference between the two weather years, the cache, the CSV, registerChannel, three layouts, Spanish.
// The check does not wait for 365 thermal runs: it computes the energy year and 12 thermal days (compute({ thermalDays: 12 })) and tests the mechanism on those.
// Needs the house (data.graphplaza.com) and the systems file (FZK_SYSTEMS_DIR); the weather files are read from R2.
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems PGPORT=8109 node check_building_year.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import { readFile } from "node:fs/promises";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const info = {};
const ARGS = FZK_ARGS;

async function openPage(browser, { lang = "en", w = 1400, h = 900 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push("console " + m.text().slice(0, 200)); });
  page.on("response", (r) => { if (r.status() >= 400 && /\/building\//.test(r.url())) errs.push(r.status() + " " + r.url().slice(0, 120)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?lang=${lang}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.waitForFunction(() => window.reteBuilding.svc && window.reteBuilding.yearview, null, { timeout: 60000 }).catch(() => {});
  return { page, ctx, errs, ev: (f, a) => page.evaluate(f, a) };
}
const stillness = (ev) => ev(async () => {
  const a = window.reteBuilding; a.scenery && a.scenery.set({ animate: false }); a.svc && a.svc.setFlowAnimation(false);
  for (let i = 0, last = -1; i < 40; i++) { const c = a.frameCount; if (c === last) break; last = c; await new Promise((r) => setTimeout(r, 400)); }
});

const main = async () => {
  const browser = await launchBrowser({ args: ARGS });
  const { page, errs, ev } = await openPage(browser);
  const ok0 = await ev(() => !!(window.reteBuilding.svc && window.reteBuilding.systems && window.reteBuilding.systems.energy && window.reteBuilding.yearview));
  check(ok0, "the services layer loaded with an energy section and app.yearview exists");
  if (!ok0) { console.log(JSON.stringify({ verdict: "FAIL", fails, errs }, null, 2)); await browser.close(); process.exit(1); }
  await stillness(ev);

  // ---------- closed: nothing is built on screen, nothing runs ----------
  const pre = await ev(() => { const a = window.reteBuilding, yv = a.yearview; const sh = document.getElementById("yearSheet"); return { hidden: !sh || sh.hidden, open: yv.isOpen(), api: ["open", "close", "isOpen", "compute", "progress", "data", "channel", "registerChannel", "exportCsv", "onProgress"].filter((k) => typeof yv[k] !== "function"), state: yv.progress().state, cmd: !!(a.terminal && a.terminal.helpEntries("year").some((e) => e.name === "year")), thermalLast: a.thermal && a.thermal.last ? a.thermal.last() : null }; });
  check(pre.hidden && !pre.open, "the year sheet is closed at load");
  check(pre.api.length === 0, `the API has open, close, isOpen, compute, progress, data, channel, registerChannel, exportCsv, onProgress (missing: ${pre.api.join(",")})`);
  check(pre.cmd, "the terminal has a `year` command");
  check(pre.state === "idle", `nothing is computed before the first open (${pre.state})`);

  // ---------- open: covers the stage; the weather and energy years are computed, 12 thermal days, nothing of the page moves ----------
  const run = await ev(async () => {
    const a = window.reteBuilding, yv = a.yearview; await a.loadEnergy(); await a.loadThermal(); await new Promise((r) => setTimeout(r, 600)); for (let i = 0, l = -1; i < 20; i++) { if (a.frameCount === l) break; l = a.frameCount; await new Promise((r) => setTimeout(r, 300)); }
    const g0 = a.sun.get(), f0 = a.frameCount, marks = { time: 0, thermal: 0, statevalues: 0 };
    a.on("time", () => { marks.time++; }); a.on("thermal", () => { marks.thermal++; }); a.on("statevalues", () => { marks.statevalues++; });
    const calls = { runDay: 0, run: 0 }, rd = a.energy && !a.energy.stub ? a.energy.runDay : null;   // spies come later: the model is loaded by the first compute
    const seq = []; let fAt = null; yv.onProgress((p) => { seq.push([p.energy, p.thermal, p.state]); if (fAt == null && p.energy > 0) fAt = a.frameCount; });
    const t0 = performance.now(); await yv.open({ thermalDays: 12 }); const ms = performance.now() - t0;
    const g1 = a.sun.get(), sh = document.getElementById("yearSheet"), st = document.getElementById("stage"), sr = sh.getBoundingClientRect(), tr = st.getBoundingClientRect(), mid = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
    void rd; void calls;
    return { ms: Math.round(ms), dateSame: g0.date === g1.date && g0.time === g1.time, marks, frames: a.frameCount - (fAt ?? f0), framesAll: a.frameCount - f0, covers: Math.abs(sr.width - tr.width) < 2 && Math.abs(sr.height - tr.height) < 2 && sh.contains(mid), visible: !sh.hidden && sh.offsetParent !== null, seq: seq.length, last: seq[seq.length - 1], thermalLast: a.thermal && a.thermal.last ? a.thermal.last() : null, open: yv.isOpen(), prog: yv.progress() };
  });
  info.openMs = run.ms; info.progressEvents = run.seq;
  check(run.visible && run.open && run.covers, "the open sheet covers the stage exactly");
  check(run.dateSame, "computing the year did not move the page's date or time");
  check(run.marks.time === 0 && run.marks.thermal === 0 && run.marks.statevalues === 0, `no time, thermal or statevalues events while the year computed (${JSON.stringify(run.marks)})`);
  check(run.frames <= 3, `the 3D view is not redrawn per computed day while the sheet covers it (at most 3 frames in 400 slices, not one a day: a late redraw of the model's first load is allowed) (${run.frames} frames from the first computed day on, ${run.framesAll} from the click)`);
  check(run.thermalLast == null, "thermal.last() is as before the year (none): the year loop left no day behind");
  check(run.prog.energy === 365 && run.prog.thermal === 12 && run.prog.complete === false, `progress says 365 energy days and 12 thermal days, not complete (${JSON.stringify(run.prog)})`);
  check(run.seq > 2, `progress was reported as it went (${run.seq} reports)`);

  // ---------- the weather channels are the data; the attribution is shown ----------
  const wx = await ev(() => {
    const a = window.reteBuilding, yv = a.yearview, w = a.weather, src = w.source(), out = [], E = (id) => yv.channel(id).values;
    for (const date of ["2026-01-15", "2026-06-21", "2026-07-02"]) {
      const i = yv.dates().indexOf(date), d = w.daily(date, src); out.push({ date, tmean: [E("tmean")[i], d.tmean], tmin: [E("tmin")[i], d.tmin], tmax: [E("tmax")[i], d.tmax], ghi: [E("ghi")[i], d.ghi], wind: [E("wind")[i], d.wind], hdd: [E("hdd")[i], Math.max(0, a.systems.energy.loads.heatPump.heatDemand.heatingLimitC - d.tmean)] });
    }
    const sh = document.getElementById("yearSheet"), at = document.getElementById("yvAttr"), r = at.getBoundingClientRect();
    return { out, attr: at.textContent, want: w.attribution(src), shown: !sh.hidden && r.width > 0 && r.height > 0, src, sun: { dl: E("daylight")[yv.dates().indexOf("2026-06-21")], d1: E("daylight")[yv.dates().indexOf("2026-12-21")], el: E("noonel")[yv.dates().indexOf("2026-06-21")] }, flags: { precip: yv.channel("precip").available, cloud: yv.channel("cloud").available } };
  });
  for (const o of wx.out) for (const k of ["tmean", "tmin", "tmax", "ghi", "wind", "hdd"]) check(Math.abs(o[k][0] - o[k][1]) < 0.002 + 1e-5 * Math.abs(o[k][1]), `${o.date}: the ${k} channel equals the weather data (${o[k][0]} vs ${o[k][1]})`);
  check(wx.attr === wx.want && wx.want.length > 20 && wx.shown, "the weather attribution of the source is shown in the open sheet");
  check(wx.sun.dl > 16 && wx.sun.d1 < 8.5 && wx.sun.el > 60 && wx.sun.el < 66, `daylight and the noon elevation come from the sun module (${JSON.stringify(wx.sun)})`);
  check(wx.flags.precip === false && wx.flags.cloud === false, "precipitation and cloud cover are channels of the 2025 data only (not available on the typical year)");

  // ---------- the energy channels are the model's: runDay for two dates, the year against runYear, the bill by its formula ----------
  const en = await ev(() => {
    const a = window.reteBuilding, yv = a.yearview, E = a.energy, P = E.params().prices, out = { days: [] }, ov = { _store: false, useThermal: false, lite: true };
    for (const date of ["2026-03-10", "2026-07-02"]) {
      const i = yv.dates().indexOf(date), r = E.runDay(date, ov), r0 = E.runDay(date, { ...ov, noBattery: true }), rn = E.runDay(date, { ...ov, noPv: true, noBattery: true }), v = (id) => yv.channel(id).values[i];
      out.days.push({ date, pv: [v("pv"), r.totals.productionKwh], cons: [v("cons"), r.totals.consumptionKwh], imp: [v("imp"), r.totals.importedKwh], exp: [v("exp"), r.totals.exportedKwh], bill: [v("bill"), r.totals.bill.total], billSolar: [v("billSolar"), r0.totals.bill.total], billNoSolar: [v("billNoSolar"), rn.totals.bill.total],
        formula: [v("bill"), v("imp") * P.importPerKwh - v("exp") * P.exportPerKwh + P.standingPerMonth * 12 / 365], savings: [v("savings"), rn.totals.bill.total - r.totals.bill.total] });
    }
    const sum = (id) => yv.channel(id).values.reduce((s, x) => s + x, 0), ch = (id) => yv.channel(id), ry = E.runYear({ _store: false });
    out.year = { pv: [ch("pv").year, sum("pv"), ry.totals.pvBattery.productionKwh], cons: [ch("cons").year, sum("cons"), ry.totals.pvBattery.consumptionKwh], imp: [ch("imp").year, sum("imp"), ry.totals.pvBattery.importedKwh], exp: [ch("exp").year, sum("exp"), ry.totals.pvBattery.exportedKwh], bill: [ch("bill").year, sum("bill"), ry.totals.pvBattery.billEur], billNoSolar: [ch("billNoSolar").year, sum("billNoSolar"), ry.totals.noPv.billEur], billSolar: [ch("billSolar").year, sum("billSolar"), ry.totals.pvOnly.billEur] };
    const cum = ch("cumBill").values; out.cum = [cum[364], ch("bill").year, cum[0], ch("bill").values[0]];
    const groups = yv.channels().filter((x) => x.id.startsWith("cons_")).map((x) => x.id); out.groups = [groups.reduce((s, g) => s + ch(g).year, 0), ch("cons").year]; out.nGroups = groups.length;
    out.sp = [ch("yield").year, ch("pv").year / a.systems.energy.pv.arrays[0].peakKw];
    out.pctRatio = [ch("selfpct").year, 100 * ch("self").year / ch("pv").year, ch("autarky").year, 100 * (ch("cons").year - ch("imp").year) / ch("cons").year];
    return out;
  });
  for (const d of en.days) for (const k of ["pv", "cons", "imp", "exp", "bill", "billSolar", "billNoSolar", "savings", "formula"]) check(Math.abs(d[k][0] - d[k][1]) < 0.002 + 1e-5 * Math.abs(d[k][1]), `${d.date}: the ${k} channel equals ${k === "formula" ? "import x price - export x price + standing charge / 365" : "app.energy.runDay"} (${d[k][0].toFixed(4)} vs ${d[k][1].toFixed(4)})`);
  for (const [k, v] of Object.entries(en.year)) { check(Math.abs(v[0] - v[1]) <= 1e-4 * Math.abs(v[1]) + 0.01, `the year total of ${k} is the sum of its days (${v[0].toFixed(2)} vs ${v[1].toFixed(2)})`); const tol = k === "cons" ? 0.003 : 0.02; check(Math.abs(v[0] - v[2]) <= tol * Math.abs(v[2]) + 0.5, `the year total of ${k} is app.energy.runYear's within ${tol * 100} % (${v[0].toFixed(1)} vs ${v[2].toFixed(1)}; runYear shades each day of a month as its middle day)`); }
  info.yearVsRunYear = Object.fromEntries(Object.entries(en.year).map(([k, v]) => [k, +(100 * (v[0] / v[2] - 1)).toFixed(2) + " %"]));
  check(Math.abs(en.cum[0] - en.cum[1]) < 0.01 && Math.abs(en.cum[2] - en.cum[3]) < 1e-3, `the cumulative bill ends at the year's bill (${en.cum[0].toFixed(2)} vs ${en.cum[1].toFixed(2)}) and starts at the first day's`);
  check(Math.abs(en.groups[0] - en.groups[1]) < 0.01 * en.groups[1], `the load groups add up to the house consumption (${en.groups[0].toFixed(0)} vs ${en.groups[1].toFixed(0)})`);
  check(Math.abs(en.sp[0] - en.sp[1]) < 0.01, "the specific yield is the production per kWp");
  check(Math.abs(en.pctRatio[0] - en.pctRatio[1]) < 0.01 && Math.abs(en.pctRatio[2] - en.pctRatio[3]) < 0.01, "the self-consumption and autarky of the year are worked out from the sums, not averaged over days");

  // ---------- monthly aggregates follow each channel's rule ----------
  const agg = await ev(() => {
    const yv = window.reteBuilding.yearview, DIM = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31], out = {};
    for (const [id, rule] of [["pv", "sum"], ["tmean", "mean"], ["tmax", "max"], ["tmin", "min"], ["frost", "sum"], ["cumBill", "last"]]) {
      const c = yv.channel(id), v = c.values; let s = 0, bad = 0;
      for (let m = 0, i0 = 0; m < 12; m++) { const seg = v.slice(i0, i0 + DIM[m]), want = rule === "sum" ? seg.reduce((a, b) => a + b, 0) : rule === "mean" ? seg.reduce((a, b) => a + b, 0) / seg.length : rule === "max" ? Math.max(...seg) : rule === "min" ? Math.min(...seg) : seg[seg.length - 1]; if (Math.abs(want - c.monthly[m]) > 1e-3 * Math.max(1, Math.abs(want))) bad++; i0 += DIM[m]; s += c.monthly[m]; }
      out[id] = { rule: c.aggregate, bad, june: c.monthly[5] };
    }
    return out;
  });
  for (const [id, r] of Object.entries(agg)) check(r.bad === 0, `the monthly aggregate of ${id} follows its rule (${r.rule}), ${r.bad} months off`);
  check(agg.pv.june > 500 && agg.tmean.june < 40, "PV is summed over the month (kWh) and the temperature averaged (°C)");

  // ---------- the thermal channels: estimates and model values ----------
  const th = await ev(() => {
    const a = window.reteBuilding, yv = a.yearview, h = yv.channel("th_heat"), hp = yv.channel("th_hp"), est = h.estimates, E = a.systems.energy.loads.heatPump, c = E.heatDemand, wx = yv.channel("tmean").values;
    const model = [], estimateOk = []; let nEst = 0;
    for (let i = 0; i < 365; i++) {
      const f = c.designHeatLoadW * Math.max(0, (c.heatingLimitC - wx[i]) / (c.heatingLimitC - c.designOutdoorC)) * 24 / 1000;
      if (est[i]) { nEst++; estimateOk.push(Math.abs(h.values[i] - f) < 1e-3 * Math.max(1, f)); } else model.push({ i, v: h.values[i], f, tmax: yv.channel("th_tmax").values[i], over: yv.channel("th_over").values[i], room: yv.channel("th_tmax").values[i] });
    }
    const roomCh = yv.channels().filter((c0) => c0.id.startsWith("room_")).length;
    return { nEst, estOk: estimateOk.every(Boolean), model, tmaxNaN: yv.channel("th_tmax").values.filter((v) => Number.isNaN(v)).length, roomCh, zones: a.thermal.zones.length, hpModel: model.length ? hp.values[model[0].i] : null, prog: yv.progress(), summary: yv.summary().heatDemandIsEstimate };
  });
  check(th.nEst === 353 && th.model.length === 12, `353 days of the heat demand are still the estimate and 12 are the model's (${th.nEst} / ${th.model.length})`);
  check(th.estOk, "an estimate cell is the degree-day line of the data at the day's mean temperature: design load x (limit - T) / (limit - design) x 24 h");
  check(th.model.some((m) => m.f > 1 && Math.abs(m.v - m.f) > 0.02 * m.f) || th.model.every((m) => m.f < 1), "the model's value replaced the estimate on the computed days (it differs from the degree-day line)");
  check(th.model.every((m) => Number.isFinite(m.tmax) && m.tmax > 5 && m.tmax < 45), "the warmest-room channel has a model value on every computed day");
  check(th.tmaxNaN === 353, `the channels that have no estimate are pending (NaN) on the other days (${th.tmaxNaN})`);
  check(th.roomCh === th.zones && th.roomCh > 0, `a sub-channel per room (${th.roomCh} of ${th.zones})`);
  check(th.summary === true, "the heat-demand tile says it is an estimate while days are missing");

  // ---------- the sheet: header, tiles, maps ----------
  const ui1 = await ev(() => {
    const sh = document.getElementById("yearSheet"), maps = [...sh.querySelectorAll("#yvMaps .yv-map")], tiles = [...sh.querySelectorAll("#yvTiles .yv-tile")], hon = document.getElementById("yvHonest").textContent;
    return { maps: maps.map((m) => m.dataset.id), tiles: tiles.map((t) => t.textContent.slice(0, 40)), honest: hon, what: document.getElementById("yvWhat").textContent, hours: sh.querySelectorAll(".yv-carpet").length, cost: document.getElementById("yvCost").querySelectorAll("svg").length, nHatchLegend: sh.textContent.includes("estimate"), over: document.documentElement.scrollWidth <= innerWidth + 1 };
  });
  check(ui1.maps.length >= 8 && ["tmean", "ghi", "pv", "cons", "imp", "bill"].every((id) => ui1.maps.includes(id)), `a heat map per essential channel (${ui1.maps.join(",")})`);
  check(ui1.tiles.length >= 12, `the key figures are tiles (${ui1.tiles.length})`);
  check(/not a forecast and not a quote/.test(ui1.honest) && /flat tariff|two-band tariff/.test(ui1.what) && /PVGIS/.test(ui1.what), "the header has the year, the tariff and the honesty line");
  check(ui1.hours >= 2 && ui1.cost === 2, `the by-hour carpets (${ui1.hours}) and the two cost charts (${ui1.cost}) are drawn`);

  // the PV map: June more saturated than December, through the module's own colour function and by reading pixels at two cell centres
  const col = await ev(() => {
    const yv = window.reteBuilding.yearview, dates = yv.dates(), chroma = (m) => { let s = 0, n = 0; for (let i = 0; i < 365; i++) if (+dates[i].slice(5, 7) === m) { s += yv.colour("pv", i).chroma; n++; } return s / n; };
    const cv = document.querySelector('#yvMaps .yv-map[data-id="pv"] canvas'), r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1, ctx = cv.getContext("2d"), gx = 22, gy = 15, cw = (r.width - gx) / 12, rh = r.width < 330 ? 5 : 6;
    const px = (m, d) => { const d0 = ctx.getImageData(Math.round((gx + (m - 1) * cw + cw / 2) * dpr), Math.round((gy + (d - 1) * rh + rh / 2) * dpr), 1, 1).data; return [d0[0], d0[1], d0[2]]; };
    const ch = (c) => Math.max(...c) - Math.min(...c), jun = px(6, 15), dec = px(12, 15), cj = yv.colour("pv", dates.indexOf("2026-06-15")), cd = yv.colour("pv", dates.indexOf("2026-12-15"));
    return { june: chroma(6), dec: chroma(12), pxJun: ch(jun), pxDec: ch(dec), fnJun: cj.chroma, fnDec: cd.chroma, same: Math.abs(jun[0] - cj.rgb[0]) < 3 && Math.abs(jun[1] - cj.rgb[1]) < 3 && Math.abs(jun[2] - cj.rgb[2]) < 3 && Math.abs(dec[0] - cd.rgb[0]) < 3 };
  });
  check(col.june > col.dec + 20, `the PV colour is more saturated in June than in December (chroma ${col.june.toFixed(0)} vs ${col.dec.toFixed(0)})`);
  check(col.pxJun > col.pxDec + 20 && col.same, `the pixels of the PV canvas at 15 June and 15 December agree with the colour function and June is the more saturated (${col.pxJun} vs ${col.pxDec})`);

  // linked hover: the same date outlined in every map
  const mapBox = await ev(() => { const cv = document.querySelector('#yvMaps .yv-map[data-id="tmean"] .yv-cv'); cv.scrollIntoView({ block: "center" }); const r = cv.getBoundingClientRect(), gx = 22, gy = 15, cw = (r.width - gx) / 12; return { x: r.left + gx + 6 * cw + cw / 2, y: r.top + gy + 1 * 6 + 3, cw, left: r.left, top: r.top, w: r.width }; });   // 2 July
  await page.mouse.move(mapBox.x, mapBox.y);
  await page.waitForFunction(() => [...document.querySelectorAll("#yvMaps .yv-map")].filter((m) => !m.classList.contains("na")).every((m) => m.querySelector(".yv-ov.hl").style.display === "block"), null, { timeout: 5000 }).catch(() => {});
  const hov = await ev(() => { const ms = [...document.querySelectorAll("#yvMaps .yv-map")].filter((m) => !m.classList.contains("na")); return ms.map((m) => { const o = m.querySelector(".yv-ov.hl"), r = m.querySelector(".yv-cv").getBoundingClientRect(), cw = (r.width - 22) / 12; return { id: m.dataset.id, shown: o.style.display === "block", okX: Math.abs(parseFloat(o.style.left) - (22 + 6 * cw)) < 1, okY: Math.abs(parseFloat(o.style.top) - (15 + 1 * 6)) < 1, tot: m.querySelector(".tot").textContent }; }); });
  check(hov.length >= 8 && hov.every((h) => h.shown && h.okX && h.okY), `hovering 2 July in the temperature map outlines 2 July in all ${hov.length} maps (${hov.filter((h) => !(h.shown && h.okX && h.okY)).map((h) => h.id).join(",")} off)`);
  check(hov.every((h) => /Jul/.test(h.tot)), "each map's header shows the value of the hovered day");

  // drag over days: totals of the selection
  await page.mouse.down(); await page.mouse.move(mapBox.x + mapBox.cw, mapBox.y + 12, { steps: 4 }); await page.mouse.up();
  const rng = await ev(() => { const d = document.getElementById("yvDay"); return { hidden: d.hidden, text: d.textContent.slice(0, 160), rows: d.querySelectorAll(".yv-rng tr").length }; });
  check(!rng.hidden && rng.rows >= 8 && /days/.test(rng.text), `dragging over days shows totals for the selection (${rng.rows} rows: ${rng.text.slice(0, 60)})`);

  // click a day: the day strip, and "Go to this day in the house"
  await page.mouse.click(mapBox.x, mapBox.y);
  await page.waitForFunction(() => /Thu 2 July|2 July|2 de julio|Jul/.test(document.getElementById("yvDay").textContent) && !document.getElementById("yvDay").hidden, null, { timeout: 5000 }).catch(() => {});
  const day = await ev(() => { const d = document.getElementById("yvDay"); return { hidden: d.hidden, charts: d.querySelectorAll(".yv-ch svg").length, paths: d.querySelectorAll(".yv-ch path").length, text: d.querySelector("b") ? d.querySelector("b").textContent : "", go: !!d.querySelector("#yvGo"), rooms: d.querySelector(".yv-ch h4").textContent }; });
  check(!day.hidden && day.charts === 3 && day.paths >= 6 && day.go && /July/.test(day.text), `clicking a cell opens the day strip with 3 charts (${day.text}, ${day.charts} charts)`);
  await page.click("#yvGo");
  const go = await ev(() => ({ date: window.reteBuilding.sun.get().date, open: window.reteBuilding.yearview.isOpen(), hidden: document.getElementById("yearSheet").hidden, cover: document.elementFromPoint(innerWidth / 2, innerHeight / 2) && !document.getElementById("yearSheet").contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2)) }));
  check(/-07-02$/.test(go.date) && !go.open && go.hidden, `"Go to this day in the house" sets the page date to 2 July and closes the view (${go.date})`);
  check(go.cover, "after closing the 3D view is on top again");

  // ---------- the cache: opening again does not compute ----------
  const again = await ev(async () => {
    const a = window.reteBuilding, yv = a.yearview, calls = { runDay: 0, run: 0 }, rd = a.energy.runDay, tr = a.thermal.run;
    a.energy.runDay = function (...x) { calls.runDay++; return rd.apply(this, x); }; a.thermal.run = function (...x) { calls.run++; return tr.apply(this, x); };
    const t0 = performance.now(); await yv.open({ thermalDays: 12 }); const ms = performance.now() - t0, p = yv.progress();
    window.__spy = { calls, rd, tr };
    return { calls: { ...calls }, ms: Math.round(ms), state: p.state, open: yv.isOpen() };
  });
  check(again.open && again.calls.runDay === 0 && again.calls.run === 0 && again.ms < 1500, `a second open computes nothing: no runDay, no thermal run, ${again.ms} ms (${JSON.stringify(again.calls)})`);

  // ---------- CSV, registerChannel, the chooser ----------
  const csv = await ev(() => {
    const yv = window.reteBuilding.yearview, text = yv.exportCsv(), lines = text.split("\n"), head = lines[0].split(","), avail = yv.channels().filter((c) => c.available).length, vis = [...document.querySelectorAll("#yvMaps .yv-map:not(.na)")].map((m) => m.dataset.id), v2 = yv.exportCsv({ ids: vis }).split("\n");
    return { rows: lines.length, cols: head.length, avail, visRows: v2.length, visCols: v2[0].split(",").length, vis: vis.length, first: lines[1].split(",")[0], last: lines[365].split(",")[0], head: head.slice(0, 3) };
  });
  check(csv.rows === 366 && csv.first === "2026-01-01" && csv.last === "2026-12-31", `the CSV has a header and 365 days (${csv.rows} lines)`);
  check(csv.cols === csv.avail + 1 && csv.visRows === 366 && csv.visCols === csv.vis + 1, `one column per channel (${csv.cols - 1} of ${csv.avail}) and per visible map (${csv.visCols - 1} of ${csv.vis})`);
  const reg = await ev(async () => {
    const yv = window.reteBuilding.yearview, n0 = document.querySelectorAll("#yvMaps .yv-map").length;
    const off = yv.registerChannel({ id: "test_week", group: "pool", label: "Test: day of the week", unit: "d", decimals: 0, daily: (i) => i % 7 });
    document.getElementById("yvChan").click(); await new Promise((r) => setTimeout(r, 200));
    const box = document.querySelector('#yvPop [data-id="test_week"]'); if (!box) return { err: "no checkbox" };
    box.click(); await new Promise((r) => setTimeout(r, 300));
    const n1 = document.querySelectorAll("#yvMaps .yv-map").length, c = yv.channel("test_week"), m = document.querySelector('#yvMaps .yv-map[data-id="test_week"]');
    document.getElementById("yvChan").click();
    const out = { n0, n1, v: c.values.slice(0, 8), agg: c.year, canvas: !!m && m.querySelector("canvas").width > 0 };
    off(); await new Promise((r) => setTimeout(r, 100)); out.gone = !yv.channel("test_week"); return out;
  });
  check(!reg.err && reg.n1 === reg.n0 + 1 && reg.canvas && reg.v[3] === 3 && reg.gone, `registerChannel adds a map that can be chosen and drawn, and the returned function takes it out (${JSON.stringify(reg)})`);
  // a table per channel
  const tbl = await ev(async () => { const b = document.querySelector('#yvMaps .yv-map[data-id="pv"] [data-b="tbl"]'); b.click(); await new Promise((r) => setTimeout(r, 200)); const t = document.querySelector('#yvMaps .yv-map[data-id="pv"] .yv-tbl'); const r = { hidden: t.hidden, rows: t.querySelectorAll("tbody tr").length, ths: t.querySelectorAll("th").length }; b.click(); return r; });
  check(!tbl.hidden && tbl.rows === 32 && tbl.ths === 13, `a channel as a table: 31 days and the month row, 12 months (${tbl.rows} rows, ${tbl.ths} headings)`);
  // week layout
  const wk = await ev(async () => { document.querySelector('#yvLay [data-l="week"]').click(); await new Promise((r) => setTimeout(r, 300)); const cv = document.querySelector('#yvMaps .yv-map[data-id="pv"] canvas'), h1 = cv.getBoundingClientRect().height; document.querySelector('#yvLay [data-l="month"]').click(); await new Promise((r) => setTimeout(r, 300)); return { week: h1, month: document.querySelector('#yvMaps .yv-map[data-id="pv"] canvas').getBoundingClientRect().height }; });
  check(wk.week < wk.month * 0.6, `the week x weekday layout is the shorter one (${wk.week.toFixed(0)} px vs ${wk.month.toFixed(0)} px)`);

  // ---------- the other year: 2025, the difference ----------
  const y25 = await ev(async () => {
    const a = window.reteBuilding, yv = a.yearview, tmeanTyp = yv.channel("tmean").values.slice(), t0 = performance.now();
    await yv.compute({ source: "y2025", thermalDays: 2 }); const ms = performance.now() - t0;
    const d = a.weather.daily("2026-07-02", "y2025"), i = yv.dates().indexOf("2026-07-02"), prog = yv.progress();
    document.getElementById("yvDiffAll").click(); await new Promise((r) => setTimeout(r, 400));
    const diff = yv.diff("pv"), nz = diff ? diff.filter((v) => Math.abs(v) > 0.5).length : 0, dsh = document.getElementById("yvDiffAll");
    const cv = document.querySelector('#yvMaps .yv-map[data-id="pv"]'), leg = cv.querySelector(".yv-leg").textContent, unit = cv.querySelector(".u").textContent;
    return { ms: Math.round(ms), src: a.weather.source(), tmean: [yv.channel("tmean").values[i], d.tmean], differs: tmeanTyp.some((v, k) => Math.abs(v - yv.channel("tmean").values[k]) > 0.5), prog, nz, dshown: !dsh.hidden, pressed: dsh.getAttribute("aria-pressed"), leg, unit, precip: yv.channel("precip").available, cloud: yv.channel("cloud").available, partner: yv.partner(), colour: yv.colour("pv", i, { diff: true }) };
  });
  info.y2025Ms = y25.ms;
  check(y25.src === "y2025" && Math.abs(y25.tmean[0] - y25.tmean[1]) < 0.002 && y25.differs, `switching to 2025 recomputed: the temperature channel is the 2025 data (${y25.tmean[0]} vs ${y25.tmean[1]})`);
  check(y25.prog.energy === 365, "the energy year was computed again for 2025");
  check(y25.precip && y25.cloud, "precipitation and cloud cover exist on the 2025 year");
  check(y25.partner && y25.partner.source === "tmy" && y25.dshown && y25.pressed === "true", "with both years cached the difference toggle is offered and on");
  check(y25.nz > 100 && y25.colour && /2025/.test(y25.leg), `the difference 2025 - typical shows non-zero cells (${y25.nz} days differ by more than 0.5 kWh in PV) in the map`);
  // back to the typical year: cached, no model calls
  const back = await ev(async () => { const a = window.reteBuilding, yv = a.yearview, c0 = { ...window.__spy.calls }; const t0 = performance.now(); await yv.compute({ source: "tmy", thermalDays: 12 }); return { ms: Math.round(performance.now() - t0), src: a.weather.source(), calls: { runDay: window.__spy.calls.runDay - c0.runDay, run: window.__spy.calls.run - c0.run }, hpv: yv.channel("pv").year }; });
  check(back.src === "tmy" && back.calls.runDay === 0 && back.calls.run === 0, `switching back to the typical year is served from the cache (${JSON.stringify(back.calls)}, ${back.ms} ms)`);
  check(Math.abs(back.hpv - en.year.pv[0]) < 0.01, "the cached typical year is the one computed first");

  // ---------- the tile that links to a day ----------
  const tile = await ev(async () => {
    const yv = window.reteBuilding.yearview, want = yv.summary().sunniest.date.slice(5), t = [...document.querySelectorAll("#yvTiles button.yv-tile")].find((b) => /Sunniest|soleado/i.test(b.textContent));
    if (!t) return { err: "no tile" }; t.click(); await new Promise((r) => setTimeout(r, 200)); return { date: window.reteBuilding.sun.get().date, want, open: yv.isOpen() };
  });
  check(!tile.err && tile.date.slice(5) === tile.want && !tile.open, `the sunniest-day tile sets the page's date and closes the view (${tile.date} vs ${tile.want})`);

  // ---------- the Energy tab has a button that opens the view ----------
  const enb = await ev(async () => {
    const a = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); a.shell.openTab("energy");
    for (let i = 0; i < 60 && !document.getElementById("enYear"); i++) await sl(250);
    const b = document.getElementById("enYear"); if (!b) return { err: "no button" };
    b.click(); await sl(300); const r = { open: a.yearview.isOpen(), text: b.textContent }; a.yearview.close(); a.shell.closeBottom(); return r;
  });
  check(!enb.err && enb.open, `the Energy tab has a "Year overview" button that opens the view (${enb.err || enb.text})`);

  // ---------- layouts: no horizontal overflow at 1400, with the dock on the right and at 390 px ----------
  await ev(() => window.reteBuilding.yearview.open({ thermalDays: 12 }));
  const lay = async (name) => ev((nm) => { const sh = document.getElementById("yearSheet"), b = document.getElementById("yvBody"), maps = document.getElementById("yvMaps"), cols = getComputedStyle(maps).gridTemplateColumns.split(" ").length; return { nm, sheet: sh.scrollWidth <= sh.clientWidth + 1, body: b.scrollWidth <= b.clientWidth + 1, page: document.documentElement.scrollWidth <= innerWidth + 1, cols, w: Math.round(sh.clientWidth), canvasOk: [...maps.querySelectorAll("canvas")].every((c) => c.getBoundingClientRect().right <= sh.getBoundingClientRect().right + 1), wide: [...sh.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().right > b.getBoundingClientRect().right + 1).slice(0, 6).map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().right)) }; }, name);
  const L1 = await lay("1400");
  await ev(() => { window.reteBuilding.shell.setDock("right"); window.reteBuilding.shell.openTab("console"); }); await page.waitForTimeout(700);
  await ev(() => { window.reteBuilding.shell.setDock("right"); }); await page.setViewportSize({ width: 1100, height: 800 }); await page.waitForTimeout(800);
  const L2 = await lay("dock right"); await ev(() => window.reteBuilding.shell.setDock("bottom")); await ev(() => window.reteBuilding.shell.closeBottom());
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(900);
  const L3 = await lay("390");
  const tiny = await ev(() => { const t = document.querySelector("#yvTiles"); return { cols: getComputedStyle(t).gridTemplateColumns.split(" ").length, tabbable: !!document.getElementById("yvBack").offsetParent }; });
  for (const L of [L1, L2, L3]) check(L.sheet && L.body && L.page && L.canvasOk, `${L.nm}: no horizontal overflow (${L.w} px wide, ${L.cols} map columns; ${(L.wide || []).join(' | ')})`);
  check(L1.cols >= 2 && L3.cols === 1, `the maps are ${L1.cols} a row at 1400 px and 1 at 390 px`);
  info.layouts = [L1, L2, L3]; info.tiny = tiny;
  await page.screenshot({ path: process.env.YR_SHOT ? process.env.YR_SHOT + "/check-390.png" : "/tmp/check-390.png" }).catch(() => {});
  await page.setViewportSize({ width: 1400, height: 900 });

  // ---------- nothing runs after closing ----------
  const idle = await ev(async () => {
    const a = window.reteBuilding, yv = a.yearview; await yv.open();   // continues the thermal days it has not computed, in the background of the open sheet
    await new Promise((r) => setTimeout(r, 600)); const mid = yv.progress(); yv.close(); await new Promise((r) => setTimeout(r, 300));
    const c0 = { ...window.__spy.calls }, f0 = a.frameCount, p0 = yv.progress(); await new Promise((r) => setTimeout(r, 1800));
    return { running: mid.state, after: yv.progress().state, d: { runDay: window.__spy.calls.runDay - c0.runDay, run: window.__spy.calls.run - c0.run }, frames: a.frameCount - f0, paused: p0.state, thermalLast: a.thermal.last() };
  });
  check(idle.d.runDay === 0 && idle.d.run === 0 && idle.frames === 0, `after closing the computing stopped: no model runs and no frames in 1.8 s (${JSON.stringify(idle.d)}, ${idle.frames} frames, state ${idle.paused})`);
  check(idle.thermalLast == null, "closing put thermal.last() back as it was before the year (none)");
  check(errs.length === 0, `no page errors in English (${errs.slice(0, 3).join(" | ")})`);
  await page.close();

  // ---------- Spanish ----------
  const es = await openPage(browser, { lang: "es" });
  await stillness(es.ev);
  const eso = await es.ev(async () => {
    const a = window.reteBuilding, yv = a.yearview; await yv.open({ energy: false, thermalDays: 0 });
    const sh = document.getElementById("yearSheet"), tb = document.querySelector('#yvMaps .yv-map[data-id="tmean"] [data-b="tbl"]'); tb.click(); await new Promise((r) => setTimeout(r, 300));
    const ths = [...document.querySelectorAll('#yvMaps .yv-map[data-id="tmean"] .yv-tbl th')].map((t) => t.textContent), miss = [...a.i18n.missing];
    return { head: sh.querySelector("h2").textContent, ths, miss, text: sh.textContent.slice(0, 400), lab: [...document.querySelectorAll("#yvMaps .yv-map b")].map((b) => b.textContent).slice(0, 4), src: [...document.querySelectorAll("#yvSrc button")].map((b) => b.textContent), pvPending: yv.channel("pv").values.every((v) => Number.isNaN(v)), tmeanDrawn: yv.channel("tmean").values.every((v) => Number.isFinite(v)) && (() => { const cv = document.querySelector('#yvMaps .yv-map[data-id="tmean"] canvas'); return cv.width > 0; })() };
  });
  check(eso.head === "Resumen del año", `Spanish: the sheet has its Spanish title (${eso.head})`);
  check(eso.ths.includes("ene") && eso.ths.includes("dic") && !eso.ths.includes("Jan"), `Spanish: month names come from Intl in the page language (${eso.ths.slice(0, 4).join(",")})`);
  check(eso.miss.length === 0, `Spanish: no text of the year view is missing a translation (${eso.miss.slice(0, 5).join(" | ")})`);
  check(/Año típico/.test(eso.src.join()) && !/Typical year/.test(eso.text), `Spanish: the source buttons are translated (${eso.src.join(" | ")})`);
  check(eso.pvPending && eso.tmeanDrawn, "with the energy model not run, its channels are pending (hatched) while the weather ones are drawn");
  check(es.errs.length === 0, `no page errors in Spanish (${es.errs.slice(0, 3).join(" | ")})`);
  // the packs: every key in both languages with the same placeholders
  const pack = await readFile(new URL("../../../docs/building/i18n/year.js", import.meta.url), "utf8").catch(() => "");
  const keys = (blk) => [...blk.matchAll(/^\s+"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)",?$/gm)].map((m) => [m[1], m[2]]);
  const iEs = pack.indexOf("  es: {"), iDe = pack.indexOf("  de: {"), K_es = keys(pack.slice(iEs, iDe)), K_de = keys(pack.slice(iDe));
  const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  check(K_es.length > 150 && K_es.length === K_de.length && K_es.every(([k], i) => K_de[i][0] === k), `the pack has the same ${K_es.length} keys in es and de`);
  check(K_es.every(([k, v], i) => ph(k) === ph(v) && ph(k) === ph(K_de[i][1])), "the placeholders of every text are the same in en, es and de");
  await es.page.close();

  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fails, info }, null, 2));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
