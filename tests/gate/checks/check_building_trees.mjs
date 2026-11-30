// Branches inside the crowns and fallen leaves of the FZK-Haus viewer (docs/building/tree-detail.js; land-trees.js holds the crown shader, i18n/trees.js the texts):
// a skeleton for every deciduous tree and shrub of the data, inside its crown ellipsoid and starting at the ground (none for the conifers), regenerated with the years slider and restored on reset;
// the litter: zero in July, growing after the peak colour to its maximum when the tree is bare, the colour of the species, lying on the terrain (2 cm), blown downwind, different on the two weather
// sources, decaying (less in March than in December, none in June), with snow, in the air only while the animation runs; the draw-call budget and the switches (API, Display panel, quality low), the
// same state on the same date, an idle page, the texts in Spanish and German, no page errors.
// Reads the published data, or the local folders of FZK_SYSTEMS_DIR, FZK_WEATHER_DIR and FZK_LAND_DIR (_fzk_data.mjs). Usage: node check_building_trees.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  // the land file is published (2026-11-30): the check runs on the live address as well as on a local folder (it used to skip without FZK_LAND_DIR, which the gate counts as a failure)
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 700 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ev = (f, a) => page.evaluate(f, a);
  await page.waitForFunction(() => window.reteBuilding.treeDetail && window.reteBuilding.treeDetail.info().plants > 0, null, { timeout: 30000 }).catch(() => {});
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.setQuality("high"); A.weather.setSource("tmy"); A.weather.setScenario("data"); A.land.setYears(0); A.sun.set({ date: "2026-07-10", time: 12 }); });
  // a date, then the state (the work of the module is batched in a microtask)
  await ev(() => {
    const A = window.reteBuilding, T = A.treeDetail;
    window.__go = async (d) => { A.sun.set({ date: d, time: 12 }); await new Promise((r) => setTimeout(r, 40)); return window.__snap(); };
    window.__snap = () => { const i = T.info(); return { n: i.litterInstances, dc: i.drawCalls, tri: i.triangles, air: i.airLeaves, snow: i.snowCm, drift: i.meanDriftM, pt: Object.fromEntries(i.perTree.map((q) => [q.id, q])) }; };
    window.__stat = (id) => { const L = T.litter(id); if (!L.length) return { n: 0 }; let r = 0, g = 0, b = 0, cx = 0, cy = 0, zerr = 0, d = 0; const c = T.crown(id) || (() => { const p = A.land.plant(id); return { x: p.x, y: p.y }; })(); for (const q of L) { r += q[3]; g += q[4]; b += q[5]; cx += q[0]; cy += q[1]; zerr = Math.max(zerr, Math.abs(q[2] - A.groundZ(q[0], q[1]))); } const n = L.length; return { n, col: [r / n, g / n, b / n], cx: cx / n, cy: cy / n, zerr }; };
  });

  // ---- 1. the API
  const api = await ev(() => { const T = window.reteBuilding.treeDetail; return T ? { keys: ["set", "get", "info", "vertices", "crown", "litter"].filter((k) => typeof T[k] !== "function"), get: T.get(), info: T.info() } : null; });
  check(api && api.keys.length === 0, "app.treeDetail has set, get, info, vertices, crown and litter: " + JSON.stringify(api && api.keys));
  check(api && api.get.branches === true && api.get.litter === true, "both on by default at quality high: " + JSON.stringify(api && api.get));
  notes.build = api && api.info.buildMs;

  // ---- 2. branches: every deciduous individual has a skeleton in its crown ellipsoid that starts at the ground; none for the conifers
  const br = await ev(() => {
    const A = window.reteBuilding, T = A.treeDetail, out = [];
    for (const p of A.land.plants()) {
      const v = T.vertices(p.id), c = T.crown(p.id);
      if (!v || !c) { out.push({ id: p.id, dec: !p.evergreen, n: 0 }); continue; }
      let maxQ = 0, minZ = 1e9, foot = 0, nfoot = 0;
      for (const [x, y, z] of v) { const q = Math.hypot((x - c.cx) / c.rxy, (y - c.cy) / c.rxy, (z - c.cz) / c.rz); if (z > c.base + 0.05 && q > maxQ) maxQ = q; minZ = Math.min(minZ, z); if (z - c.z0 < 0.25) { foot = Math.max(foot, Math.hypot(x - c.x, y - c.y)); nfoot++; } }
      out.push({ id: p.id, dec: !p.evergreen, n: v.length, maxQ: +maxQ.toFixed(3), gap: +(minZ - A.groundZ(c.x, c.y)).toFixed(3), foot: +foot.toFixed(2), nfoot, shrub: c.shrub });
    }
    return out;
  });
  const dec = br.filter((b) => b.dec), con = br.filter((b) => !b.dec);
  check(dec.length >= 20 && dec.every((b) => b.n > 100), "every deciduous tree and shrub of the data has a skeleton: " + dec.filter((b) => b.n <= 100).map((b) => b.id).join(","));
  check(dec.every((b) => b.maxQ <= 1.08), "every vertex is inside the crown ellipsoid (1.08): " + dec.filter((b) => b.maxQ > 1.08).map((b) => b.id + ":" + b.maxQ).join(","));
  check(dec.every((b) => Math.abs(b.gap) <= 0.1 && b.nfoot > 0 && b.foot <= 0.7), "every skeleton starts at the ground at its trunk: " + JSON.stringify(dec.filter((b) => !(Math.abs(b.gap) <= 0.1 && b.nfoot > 0 && b.foot <= 0.7)).slice(0, 3)));
  check(con.length >= 5 && con.every((b) => b.n === 0), "the conifers get no branches: " + con.filter((b) => b.n).map((b) => b.id).join(","));
  const trees = dec.filter((b) => !b.shrub);
  check(trees.length === 3 && trees.every((b) => b.n > 800), "3 deciduous trees with a real skeleton each: " + JSON.stringify(trees.map((b) => b.n)));
  notes.skeleton = { deciduous: dec.length, conifers: con.length, treeVertices: trees.map((b) => b.n) };
  // the crowns of the plants with branches are not drawn bare (attribute aBr), the others keep the old look
  const aBr = await ev(() => { const g = window.reteBuilding.scene.getObjectByName("treeA").geometry.attributes.aBr; let s = 0; for (const v of g.array) s += v; return { s, n: g.array.length }; });
  check(aBr.s >= 3 && aBr.s < aBr.n, "the crown attribute aBr marks the plants with branches (and not the far ring): " + JSON.stringify(aBr));

  // ---- 3. growth: taller at +20 years, restored on reset
  const g0 = await ev(() => { const T = window.reteBuilding.treeDetail, c = T.crown("tree-02"), v = T.vertices("tree-02"); return { top: c.top, zmax: Math.max(...v.map((q) => q[2])), n: v.length }; });
  await ev(() => window.reteBuilding.land.setYears(20));
  await page.waitForFunction((t) => window.reteBuilding.treeDetail.crown("tree-02").top > t + 0.5, g0.top, { timeout: 20000 }).catch(() => {});
  const g1 = await ev(() => { const A = window.reteBuilding, T = A.treeDetail, c = T.crown("tree-02"), v = T.vertices("tree-02"); let q0 = 0; for (const [x, y, z] of v) { const q = Math.hypot((x - c.cx) / c.rxy, (y - c.cy) / c.rxy, (z - c.cz) / c.rz); if (z > c.base + 0.05) q0 = Math.max(q0, q); } return { top: c.top, zmax: Math.max(...v.map((q) => q[2])), maxQ: q0 }; });
  check(g1.top > g0.top + 0.5 && g1.zmax > g0.zmax + 0.5, "the skeleton grows with the years slider: " + JSON.stringify({ g0, g1 }));
  check(g1.maxQ <= 1.08, "the grown skeleton is inside the grown crown: " + g1.maxQ);
  await ev(() => window.reteBuilding.land.setYears(0));
  await page.waitForFunction((t) => Math.abs(window.reteBuilding.treeDetail.crown("tree-02").top - t) < 0.01, g0.top, { timeout: 20000 }).catch(() => {});
  const g2 = await ev(() => { const T = window.reteBuilding.treeDetail; return { top: T.crown("tree-02").top, zmax: Math.max(...T.vertices("tree-02").map((q) => q[2])) }; });
  check(Math.abs(g2.top - g0.top) < 0.01 && Math.abs(g2.zmax - g0.zmax) < 0.01, "the skeleton is back at 0 years: " + JSON.stringify({ g0, g2 }));

  // ---- 4. the litter over the year (typical year)
  const dates = await ev(() => { const L = window.reteBuilding.land, o = {}; for (const s of ["quercus-robur", "tilia-cordata", "carpinus-betulus"]) o[s] = L.phenologyDates(s, "tmy"); return o; });
  const md = (s, k) => dates[s][k].md, plus = (m, d) => new Date(Date.UTC(2026, +m.slice(0, 2) - 1, +m.slice(3, 5) + d)).toISOString().slice(0, 10);
  const oak = "tree-02", lime = "tree-03";
  const jul = await ev(() => window.__go("2026-07-10"));
  check(jul.n === 0 && jul.dc <= 2 && jul.dc >= 1, "July: no litter, the branches are 1 or 2 draw calls: " + JSON.stringify({ n: jul.n, dc: jul.dc }));
  const pk = plus(md("quercus-robur", "peakColour"), 0), bare = plus(md("quercus-robur", "bare"), 0);
  const s0 = await ev((d) => window.__go(d), plus(md("quercus-robur", "peakColour"), -3)), s1 = await ev((d) => window.__go(d), plus(md("quercus-robur", "peakColour"), 6)), s2 = await ev((d) => window.__go(d), plus(md("quercus-robur", "peakColour"), 12));
  const s3 = await ev((d) => window.__go(d), bare);
  check(s0.pt[oak].litterFraction === 0, "no oak litter before its peak colour: " + s0.pt[oak].litterFraction);
  check(s1.pt[oak].lost > 0 && s1.pt[oak].litterFraction > 0, "after the peak colour the oak's litter grows: " + JSON.stringify(s1.pt[oak]));
  check(s2.pt[oak].litterFraction > s1.pt[oak].litterFraction && s3.pt[oak].litterFraction > s2.pt[oak].litterFraction, "the oak's litter keeps growing to the bare day: " + [s1, s2, s3].map((s) => s.pt[oak].litterFraction.toFixed(3)).join(" < "));
  check(s3.pt[oak].lost >= 0.99 && s3.n > s1.n, "at the bare day all the oak's leaves are down (lost " + s3.pt[oak].lost + "), the total litter is greater: " + s1.n + " -> " + s3.n);
  notes.oak = { peak: pk, bare, litter: [s0.pt[oak].litterFraction, s1.pt[oak].litterFraction, s2.pt[oak].litterFraction, s3.pt[oak].litterFraction].map((v) => +v.toFixed(3)) };

  // colours: yellow under the lime, russet under the oak; on the ground; downwind
  await ev((d) => window.__go(d), "2026-11-20");
  const c = await ev(([a, b, h]) => ({ oak: window.__stat(a), lime: window.__stat(b), horn: window.__stat(h) }), [oak, lime, "tree-01"]);
  const dist = Math.hypot(...[0, 1, 2].map((i) => c.oak.col[i] - c.lime.col[i]));
  check(c.oak.n > 50 && c.lime.n > 50 && dist > 0.04 && c.lime.col[1] / c.lime.col[0] > c.oak.col[1] / c.oak.col[0], "lime and oak litter differ in colour (lime yellower): " + JSON.stringify({ oak: c.oak.col, lime: c.lime.col, dist }));
  check(c.oak.zerr <= 0.02 && c.lime.zerr <= 0.02 && c.horn.zerr <= 0.02, "the decals lie on the terrain (2 cm): " + [c.oak.zerr, c.lime.zerr, c.horn.zerr].join(" "));
  const windOf = (sp) => ev(([from, to, src]) => {
    const A = window.reteBuilding, north = (A.sun.site && A.sun.site.northAzimuthDeg) || 0, out = {};
    const days = []; for (let d = new Date(from + "T00:00:00Z"); d <= new Date(to + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
    let vx = 0, vy = 0, ws = 0; for (const d of days) { const w = A.weather.at(d, 12, { source: src, data: true }), dd = A.weather.daily(d, src), th = (w.windDir + 180 + north) * Math.PI / 180; vx += dd.wind * Math.sin(th); vy += dd.wind * Math.cos(th); ws += dd.wind; }
    return { vx, vy, mean: ws / days.length };
  }, [plus(md(sp, "peakColour"), 0), plus(md(sp, "bare"), 0), "tmy"]);
  let aligned = 0; const cosines = {};
  for (const [id, s, sp] of [["tree-02", c.oak, "quercus-robur"], ["tree-03", c.lime, "tilia-cordata"], ["tree-01", c.horn, "carpinus-betulus"]]) {
    const wind = await windOf(sp);
    const p = await ev((i) => { const q = window.reteBuilding.land.plant(i); return { x: q.x, y: q.y }; }, id), dx = s.cx - p.x, dy = s.cy - p.y, m = Math.hypot(dx, dy) * Math.hypot(wind.vx, wind.vy) || 1, cs = (dx * wind.vx + dy * wind.vy) / m;
    cosines[id] = { shift: +Math.hypot(dx, dy).toFixed(2), cos: +cs.toFixed(2) }; if (cs > 0.2 && Math.hypot(dx, dy) > 0.15) aligned++;
  }
  check(aligned >= 2, "the litter centroid is displaced downwind of the trunk for at least 2 of the 3 trees: " + JSON.stringify(cosines));
  notes.downwind = cosines;

  // the weather source changes the state of a fixed date
  const wA = await ev(() => { const A = window.reteBuilding; return { d: A.land.phenologyDates("quercus-robur", "tmy"), e: A.land.phenologyDates("quercus-robur", "y2025") }; });
  const probe = await ev(async () => {
    const A = window.reteBuilding, out = {};
    for (const src of ["tmy", "y2025"]) { A.weather.setSource(src); await new Promise((r) => setTimeout(r, 40)); const rows = []; for (const d of ["2026-11-02", "2026-11-09", "2026-11-14", "2026-11-25"]) { const s = await window.__go(d); rows.push([s.n, +s.pt["tree-02"].lost.toFixed(2), +s.pt["tree-03"].lost.toFixed(2)]); } out[src] = rows; }
    A.weather.setSource("tmy"); await new Promise((r) => setTimeout(r, 40)); return out;
  });
  check(JSON.stringify(probe.tmy) !== JSON.stringify(probe.y2025), "the two weather sources give a different litter state on fixed dates: " + JSON.stringify(probe));
  notes.sources = { tmyBare: wA.d.bare.md, y2025Bare: wA.e.bare.md };

  // decay: less in March than in December, none in June
  const dec15 = await ev(() => window.__go("2026-12-15")), mar = await ev(() => window.__go("2027-03-10")), jun = await ev(() => window.__go("2026-06-20")), nov = await ev(() => window.__go("2026-11-25"));
  check(mar.n > 0 && mar.n < dec15.n && dec15.n < nov.n * 1.01 && jun.n === 0, "decay: " + [nov.n, dec15.n, mar.n, jun.n].join(" > ") + " (late November, December, March, June)");
  notes.decay = { nov: nov.n, dec: dec15.n, mar: mar.n, jun: jun.n };

  // ---- 5. snow: a day with snow lying in the data, then the preset
  const sn = await ev(async () => {
    const A = window.reteBuilding, hits = [];
    for (const src of ["y2025", "tmy"]) for (let d = new Date(Date.UTC(2026, 10, 14)); d <= new Date(Date.UTC(2026, 11, 31)); d.setUTCDate(d.getUTCDate() + 1)) { const ds = d.toISOString().slice(0, 10); A.weather.setSource(src); const g = A.weather.ground(ds, 12); if (g.snowCm > 1) { hits.push([src, ds, +g.snowCm.toFixed(1)]); if (hits.length >= 1) break; } }
    return hits;
  });
  notes.snowDaysInData = sn;
  await ev(() => { const A = window.reteBuilding; A.weather.setSource("tmy"); A.weather.setScenario("snow"); });
  const snow = await ev(async () => { const s = await window.__go("2026-12-05"), st = window.__stat("tree-02"), p = Object.values(s.pt).reduce((a, q) => a + q.coveredBySnow, 0); return { ...s, st, covered: p }; });
  check(snow.snow > 0.3, "the snow preset puts snow on the ground: " + snow.snow + " cm");
  check(snow.st.n === 0 || snow.st.zerr <= 0.02, "leaves on the snow lie at the ground's height (the page's snow is a colour of the ground): " + snow.st.zerr);
  await ev(() => window.reteBuilding.weather.setScenario("data"));
  const nosnow = await ev(() => window.__go("2026-12-05"));
  check(nosnow.snow < 0.3, "no snow without the preset on that day: " + nosnow.snow);
  notes.snow = { presetCm: snow.snow, litterWithSnow: snow.n, litterWithout: nosnow.n, coveredBySnow: snow.covered };
  if (sn.length) { const d = sn[0]; const r = await ev(async ([src, ds]) => { const A = window.reteBuilding; A.weather.setSource(src); await new Promise((q) => setTimeout(q, 40)); const s = await window.__go(ds); A.weather.setSource("tmy"); return { n: s.n, snow: s.snow, covered: Object.values(s.pt).reduce((a, q) => a + q.coveredBySnow, 0) }; }, d); notes.snowDay = { day: d, ...r }; check(r.snow > 0.3 && r.covered > 0, "on a snow day of the data the older leaves are under the snow: " + JSON.stringify(r)); }

  // ---- 6. the switches and the draw calls
  await ev(() => window.__go("2026-11-20"));
  const sw = await ev(async () => {
    const A = window.reteBuilding, T = A.treeDetail, m = await import("/building/display-panel.js"), out = {}, aBrSum = () => { let s = 0; for (const v of A.scene.getObjectByName("treeA").geometry.attributes.aBr.array) s += v; return s; };
    const wait = () => new Promise((r) => setTimeout(r, 40));
    out.on = T.info(); out.onSum = aBrSum();
    await m.applySetting("branches=off"); await wait(); out.brOff = T.info(); out.brOffSum = aBrSum(); out.brGet = T.get();
    await m.applySetting("leaves=off"); await wait(); out.allOff = T.info();
    await m.applySetting("branches=on"); await m.applySetting("leaves=on"); await wait(); out.back = T.info(); out.backSum = aBrSum();
    T.set({ branches: "auto", litter: "auto" }); A.setQuality("low"); await wait(); out.low = T.info(); out.lowGet = T.get();
    A.setQuality("medium"); await wait(); out.med = T.info();
    A.setQuality("high"); await wait(); out.high = T.info();
    return out;
  });
  check(sw.on.drawCalls >= 3 && sw.on.drawCalls <= 4, "branches (2) and litter (1) are 3 draw calls, 4 with leaves in the air: " + sw.on.drawCalls);
  check(sw.brOff.drawCalls === 1 && sw.brOff.litterInstances > 0 && sw.brOffSum === 0 && sw.brGet.branches === false, "display.set branches=off: litter only, the crowns back to their old look: " + JSON.stringify({ dc: sw.brOff.drawCalls, sum: sw.brOffSum }));
  check(sw.allOff.drawCalls === 0 && sw.allOff.litterInstances === 0, "both off: no draw call from this module: " + sw.allOff.drawCalls);
  check(sw.back.drawCalls === sw.on.drawCalls && sw.back.litterInstances === sw.on.litterInstances && sw.backSum === sw.onSum, "both on again: the same draw calls and litter as before: " + JSON.stringify({ a: sw.on.drawCalls, b: sw.back.drawCalls, n: [sw.on.litterInstances, sw.back.litterInstances] }));
  check(sw.low.drawCalls === 0 && sw.lowGet.branches === false && sw.lowGet.litter === false && sw.lowGet.auto.branches === true, "quality low switches both off by default: " + JSON.stringify({ dc: sw.low.drawCalls, get: sw.lowGet }));
  check(sw.med.drawCalls >= 3 && sw.med.litterInstances > 0 && sw.high.drawCalls === sw.on.drawCalls, "medium and high bring them back: " + [sw.med.drawCalls, sw.high.drawCalls].join(" "));
  check(sw.on.triangles < 160000 && sw.on.litterSlots <= 30000, "within the budget (160k triangles, 30k leaves): " + sw.on.triangles + " triangles, " + sw.on.litterSlots + " slots");
  check(sw.med.litterSlots <= 15000, "at medium at most 15,000 leaves: " + sw.med.litterSlots);
  notes.cost = { drawCalls: sw.on.drawCalls, triangles: sw.on.triangles, limbTriangles: sw.on.limbTriangles, twigTriangles: sw.on.twigTriangles, litterInstances: sw.on.litterInstances, slots: { high: sw.on.litterSlots, medium: sw.med.litterSlots }, buildMs: sw.on.buildMs };

  // ---- 7. the same date is the same picture
  const det = await ev(async () => {
    const A = window.reteBuilding, hash = (id) => JSON.stringify(A.treeDetail.litter(id).slice(0, 200).map((q) => q.map((v) => +v.toFixed(4))));
    await window.__go("2026-11-22"); const a = hash("tree-02"), n1 = A.treeDetail.info().litterInstances; await window.__go("2027-03-01"); await window.__go("2026-11-22"); return { same: a === hash("tree-02"), n: n1 === A.treeDetail.info().litterInstances };
  });
  check(det.same && det.n, "the same date gives the same litter, leaf for leaf: " + JSON.stringify(det));

  // ---- 8. leaves in the air only while the animation runs, in leaf fall, in wind
  const air = await ev(async () => {
    const A = window.reteBuilding, T = A.treeDetail, W = A.weather, out = {}; let day = null;
    for (let d = new Date(Date.UTC(2026, 9, 31)); d <= new Date(Date.UTC(2026, 10, 14)); d.setUTCDate(d.getUTCDate() + 1)) { const ds = d.toISOString().slice(0, 10); if (W.daily(ds, "tmy").wind >= 2.2) { day = ds; break; } }
    out.day = day; if (!day) return out;
    A.sun.set({ date: day, time: 12 }); await new Promise((r) => setTimeout(r, 60)); out.still = T.info().airLeaves;
    A.scenery.set({ animate: true }); await new Promise((r) => setTimeout(r, 200)); out.anim = T.info().airLeaves; out.animating = A.scenery.get().animating; out.dcAnim = T.info().drawCalls;
    A.scenery.set({ animate: false }); await new Promise((r) => setTimeout(r, 100)); out.stopped = T.info().airLeaves;
    A.sun.set({ date: "2026-07-10", time: 12 }); A.scenery.set({ animate: true }); await new Promise((r) => setTimeout(r, 150)); out.july = T.info().airLeaves; A.scenery.set({ animate: false });
    A.setQuality("low"); A.scenery.set({ animate: true }); A.sun.set({ date: day, time: 12 }); await new Promise((r) => setTimeout(r, 150)); out.low = T.info().airLeaves; A.scenery.set({ animate: false }); A.setQuality("high");
    return out;
  });
  if (!air.day) notes.air = "no windy day in the leaf fall of the typical year: skipped";
  else {
    check(air.still === 0 && air.stopped === 0 && air.july === 0 && air.low === 0, "no leaves in the air with the animation off, in July or at quality low: " + JSON.stringify(air));
    check(!air.animating || air.anim > 0, "leaves in the air in leaf fall with the animation on: " + JSON.stringify(air));
    notes.air = { day: air.day, leaves: air.anim, animating: air.animating };
  }

  // ---- 9. idle: nothing renders
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-11-20", time: 12 }); });
  await page.waitForTimeout(2500);
  const f0 = await ev(() => window.reteBuilding.frameCount); await page.waitForTimeout(1500); const f1 = await ev(() => window.reteBuilding.frameCount);
  check(f1 === f0, "an idle page renders nothing: " + (f1 - f0) + " frames");

  // ---- 10. Spanish and German
  const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..", "..", "..", "docs", "building");
  const pack = await import(join(root, "i18n", "trees.js").replace(/\\/g, "/").replace(/^([A-Za-z]):/, "file:///$1:")).then((m) => m.default).catch(() => null);
  const panel = await readFile(join(root, "display-panel.js"), "utf8");
  const used = [...panel.matchAll(/t\('((?:Branches in the trees|Fallen leaves|Real branches inside[^']*|The leaves of the trees that lose them[^']*))'\)/g)].map((m) => m[1]);
  check(pack && pack.es && pack.de && used.length >= 4 && used.every((k) => pack.es[k] && pack.de[k]), "Spanish and German texts for the two switches and their notes: " + (pack ? used.filter((k) => !(pack.es[k] && pack.de[k])).join(" | ") : "pack missing") + " (" + used.length + " strings in the panel)");
  check(JSON.stringify(Object.keys((pack || { es: {} }).es).sort()) === JSON.stringify(Object.keys((pack || { de: {} }).de).sort()), "the Spanish and German packs have the same keys");
  const i18n = await readFile(join(root, "i18n.js"), "utf8"); check(/'trees'/.test(i18n), "i18n.js lists the trees pack");

  check(errs.length === 0, "no page errors: " + errs.slice(0, 3).join(" | "));
  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 500)], notes }, null, 2)); process.exit(1); });
