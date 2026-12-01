// The energy side of the FZK-Haus viewer (docs/building/energy*.js, the parts in fixtures.js and systems.js): 24 solar modules on the roof where the data
// puts them, the inverter, the battery, the poles, the meter cabinet and the pit outside, the buried runs below the lawn and the sagging drop line, and the
// model (energy conservation, the battery's limits, nothing at night, June above December, the clipping limit, a plausible yield, the bill to the cent for both
// tariffs, what the battery, a string and the trees change), the state variables written for "now", the flow direction on the service cable and the Energy tab in
// English and Spanish. Needs the house (data.graphplaza.com) and the 2026-11-29 systems files: with FZK_SYSTEMS_DIR set they are answered from that folder.
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems PGPORT=8109 node check_building_energy.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, SYSTEMS_NAME } from "./_fzk_data.mjs";
import { readFile } from "node:fs/promises";

const PORT = process.env.PGPORT || "8090";
const DIR = process.env.FZK_SYSTEMS_DIR || "";
const NAME = SYSTEMS_NAME;
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const info = {};

async function openPage(browser, { lang = "en", w = 1300, h = 850 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push("console " + m.text().slice(0, 200)); });
  page.on("response", (r) => { if (r.status() >= 400 && /\/building\//.test(r.url())) errs.push(r.status() + " " + r.url().slice(0, 120)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?lang=${lang}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await openPage(browser);
  const missing0 = await ev(() => [...window.reteBuilding.i18n.missing]);
  const hasEnergy = await ev(() => !!(window.reteBuilding.svc && window.reteBuilding.systems && window.reteBuilding.systems.energy));
  check(hasEnergy, "the services layer loaded with an energy section (the 2026-11-29 systems files were served)");
  if (!hasEnergy) { console.log(JSON.stringify({ verdict: "FAIL", fails }, null, 2)); await browser.close(); process.exit(1); }

  // ---------- idle: the model and the tab are not loaded, nothing renders ----------
  const idle = await ev(async () => {
    const a = window.reteBuilding; a.scenery && a.scenery.set({ animate: false }); a.svc.setFlowAnimation(false);
    // wait for stillness first (the page may draw a last frame after load, e.g. when a one-off recompute finishes), then watch 0.9 s
    { let last = -1, quiet = 0; for (let i = 0; i < 120 && quiet < 3000; i++) { const c = a.frameCount; if (c === last) quiet += 250; else { quiet = 0; last = c; } await new Promise((r) => setTimeout(r, 250)); } }   // three quiet seconds: the last frame of an animation that ended (the cover, the flow) can come late on a slow machine
    const f0 = a.frameCount; await new Promise((r) => setTimeout(r, 900));
    return { stub: !!(a.energy && a.energy.stub), empty: document.getElementById("tp-energy").children.length === 0, frames: a.frameCount - f0, tabs: a.shell.TABS.map((t) => t[0]), calls: a.renderer.info.render.calls };
  });
  check(idle.stub && idle.empty, "before the Energy tab opens the model is a stand-in and the tab is empty");
  check(idle.frames === 0, `the idle page renders nothing with the Energy tab closed (${idle.frames} frames in 0.9 s)`);
  check(idle.tabs.includes("energy") && /^console,terminal,results,validate,graph,thermal,energy,weather,scenarios,(materials,)?logs$/.test(idle.tabs.join()), `the bottom panel has the Energy tab (${idle.tabs.join(",")})`);
  info.idleCalls = idle.calls;

  // ---------- the roof: 24 modules on the plane, within 2 cm ----------
  const roof = await ev(() => {
    const a = window.reteBuilding, s = a.svc, E = a.systems.energy, arr = E.pv.arrays[0], V3 = a.camera.position.constructor, out = { n: 0, worst: 0, offMin: 9, offMax: 0, planeWorst: 0, cast: 0, nonCast: 0, sizeBad: 0 };
    for (const m of arr.modules) {
      const t = s.thingFor(m.id); if (!t) continue; out.n++;
      const stripes = t.meshes.filter((x) => x.userData.pv && x.userData.mats.live.map);   // the glass is three stripes, one per bypass substring
      if (stripes.length !== 3) out.stripeBad = (out.stripeBad || 0) + 1;
      const glass = stripes[0];
      let sx = 0, sy = 0, sz = 0, cnt = 0; for (const st of stripes) { const pos = st.geometry.attributes.position; for (let i = 0; i < pos.count; i++) { sx += pos.getX(i); sy += pos.getY(i); sz += pos.getZ(i); cnt++; } } sx /= cnt; sy /= cnt; sz /= cnt;
      const n = new V3(...arr.normal).normalize(), d = new V3(sx - m.p[0], sy - m.p[1], sz - m.p[2]), off = d.dot(n), inPlane = d.clone().addScaledVector(n, -off).length();
      out.worst = Math.max(out.worst, inPlane); out.offMin = Math.min(out.offMin, off); out.offMax = Math.max(out.offMax, off);
      const el = glass.userData.el, b = el.parts[0].batch; if (b.meshes.opaque.castShadow) out.cast++; else out.nonCast++;
    }
    return out;
  });
  check(roof.n === 24, `24 modules are drawn (${roof.n})`);
  check(!roof.stripeBad, `every module has its glass in three stripes, one per bypass-diode substring (${roof.stripeBad || 0} modules without)`);
  check(roof.worst <= 0.02, `every module is where the data puts it, within 2 cm in the roof plane (worst ${(roof.worst * 100).toFixed(1)} cm)`);
  check(roof.offMin > 0.03 && roof.offMax < 0.15, `the modules stand a few cm above the tiles (${(roof.offMin * 100).toFixed(1)} to ${(roof.offMax * 100).toFixed(1)} cm)`);
  check(roof.cast === 24 && roof.nonCast === 0, "the modules cast shadows (their batch has castShadow)");
  const slab = await ev(async () => {
    const a = window.reteBuilding, arr = a.systems.energy.pv.arrays[0], obj = a.meshByGuid.get(arr.roofElement); if (!obj) return { err: "no roof mesh" };
    const THREE = await import("three"); const rc = new THREE.Raycaster(), n = new THREE.Vector3(...arr.normal).normalize(); let worst = 0, miss = 0;
    obj.updateWorldMatrix(true, true);
    for (const m of arr.modules) for (const c of m.corners) { rc.set(new THREE.Vector3(...c).addScaledVector(n, 0.5), n.clone().negate()); rc.far = 2; const h = a.section ? a.section.noFilter(() => rc.intersectObject(obj, true)) : rc.intersectObject(obj, true); if (!h.length) { miss++; continue; } worst = Math.max(worst, Math.abs(h[0].distance - 0.5)); }
    return { worst, miss };
  });
  check(!slab.err && slab.miss === 0 && slab.worst <= 0.03, `the corners of the modules lie on the roof plane within 3 cm (worst ${slab.worst ? (slab.worst * 100).toFixed(1) : "?"} cm, ${slab.miss} misses)`);
  const layer = await ev(async () => {
    const a = window.reteBuilding, s = a.svc, ids = a.systems.energy.pv.arrays[0].modules.map((m) => m.id), vis = () => { a.renderNow(); s.batch.sync(true); return ids.filter((id) => s.thingFor(id).meshes.every((m) => m.userData.el.vis)).length; };
    const calls0 = (a.renderNow(), a.renderer.info.render.calls), on = vis();
    s.setLayer("energy", false); const off = vis(); const calls1 = a.renderer.info.render.calls;
    s.setLayer("energy", true); const back = vis(); const calls2 = a.renderer.info.render.calls;
    s.isolate("energy"); const iso = s.thingFor(ids[0]).meshes[0].userData.el.st.alpha; s.isolate(null);
    return { on, off, back, calls0, calls1, calls2, isoAlpha: iso };
  });
  check(layer.on === 24 && layer.off === 0 && layer.back === 24, `the energy layer toggles the modules (${layer.on} on, ${layer.off} off, ${layer.back} on again)`);
  check(layer.calls2 - layer.calls1 <= 6, `24 modules cost at most a few draw calls (${layer.calls1} without, ${layer.calls2} with the energy layer)`);
  info.drawCallsEnergyOnOff = [layer.calls1, layer.calls2];

  // ---------- outdoors: poles, cabinet, pit, lines ----------
  const out = await ev(async () => {
    const a = window.reteBuilding, s = a.svc, D = a.systems, sv = D.services, hb = a.houseBox, THREE = await import("three"), plot = D.site.plot, res = { things: {}, plot };
    const box = (id, onlyAbove) => { const t = s.thingFor(id); const b = new THREE.Box3(); t.obj.updateWorldMatrix(true, true); for (const m of t.meshes) { if (onlyAbove && m.userData.under) continue; if (m.geometry) { m.geometry.computeBoundingBox(); b.union(m.geometry.boundingBox.clone().applyMatrix4(m.matrixWorld)); } } return b; };
    for (const id of ["service-pole", "meter-cabinet-pole", "meter-pit", "telephone-pole"]) { const b = box(id, true), c = b.getCenter(new THREE.Vector3()); res.things[id] = { c: [c.x, c.y, c.z], min: b.min.toArray(), max: b.max.toArray(), insidePlot: c.x > plot.x0 && c.x < plot.x1 && c.y > plot.y0 && c.y < plot.y1, outsideHouse: c.x < hb.min.x - 2 || c.x > hb.max.x + 2 || c.y < hb.min.y - 2 || c.y > hb.max.y + 2 }; }
    const verts = (id, f) => { const t = s.thingFor(id), out = []; for (const m of t.meshes) { if (!f(m)) continue; const p = m.geometry.attributes.position; for (let i = 0; i < p.count; i++) out.push([p.getX(i), p.getY(i), p.getZ(i)]); } return out; };
    // buried runs: outside the house box everything is below the lawn (z < -0.5)
    const outsideHouse = (v) => v[0] < hb.min.x - 0.5 || v[0] > hb.max.x + 0.5 || v[1] < hb.min.y - 0.5 || v[1] > hb.max.y + 0.5;
    res.buried = D.runs.filter((r) => r.props && r.props.laying === "buried").map((r) => { up = r.path.filter((p) => p[2] > -0.3), v = verts(r.id, (m) => m.userData.under).filter(outsideHouse).filter((p) => up.every((q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 0.6)); return { id: r.id, n: v.length, maxZ: Math.max(...v.map((p) => p[2])), under: s.thingFor(r.id).meshes.some((m) => m.userData.under) }; });
    // overhead runs: at least 3 m above the lawn, and the drop line hangs below its chord
    res.overhead = D.runs.filter((r) => r.props && r.props.laying === "overhead").map((r) => { const v = verts(r.id, (m) => !m.userData.noFlow), a0 = r.path[0], b0 = r.path[r.path.length - 1], mid = [(a0[0] + b0[0]) / 2, (a0[1] + b0[1]) / 2, (a0[2] + b0[2]) / 2];
      const dx = b0[0] - a0[0], dy = b0[1] - a0[1], dz = b0[2] - a0[2], L2 = dx * dx + dy * dy, depth = Math.max(...v.map((p) => { const t = Math.min(1, Math.max(0, ((p[0] - a0[0]) * dx + (p[1] - a0[1]) * dy) / L2)); return a0[2] + dz * t - p[2]; })); return { id: r.id, minZ: Math.min(...v.map((p) => p[2])), chordMidZ: mid[2], sagM: r.props.sagM, depth, under: s.thingFor(r.id).meshes.some((m) => m.userData.under) }; });
    // the pit: a round cover flush with the lawn, the chamber and the valve below
    const pit = s.thingFor(sv.water.pit), cover = box(sv.water.pit, true); res.pit = { ground: window.reteBuilding.groundZ(pit.d.p[0], pit.d.p[1]), coverTop: cover.max.z, coverW: cover.max.x - cover.min.x, under: pit.meshes.filter((m) => m.userData.under).length, valveUnder: s.thingFor(sv.water.stopValve).meshes.every((m) => m.userData.under), coverR: pit.d.props.coverDiameterM };
    // below ground things are hidden until the ground is see-through
    res.underOff = s.underState().on; s.setXray(true); res.underX = s.underState().on; s.setXray(false); res.underAfter = s.underState().on;
    a.ground.setCutaway("hidden"); res.underHidden = s.underState().on; a.ground.setCutaway("none"); res.underBack = s.underState().on;
    // the layout of the scenery keeps off them
    const L = a.scenery.layout(), pts = Object.entries(sv.keepClear.points), minD = (list) => Math.min(...list.map((q) => Math.min(...pts.map(([, p]) => Math.hypot(q[0] - p[0], q[1] - p[1])))));
    res.clear = { trees: minD(L.garden.map((g) => [g.x, g.y]).concat(L.nearTrees)), bushes: minD(L.bushes), rocks: minD(L.rocks) };
    const seg = D.runs.filter((r) => r.props && r.props.laying === "buried").flatMap((r) => r.path.slice(0, -1).map((p, i) => [p, r.path[i + 1]]).filter(([p, q]) => Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.1));
    const dist = (x, y, [p, q]) => { const dx = q[0] - p[0], dy = q[1] - p[1], t = Math.min(1, Math.max(0, ((x - p[0]) * dx + (y - p[1]) * dy) / (dx * dx + dy * dy))); return Math.hypot(x - p[0] - dx * t, y - p[1] - dy * t); };
    res.clear.fence = Math.min(...L.fence.map((f) => Math.min(...seg.map((s_) => dist(f[0], f[1], s_)))));
    res.clear.treesToBuried = Math.min(...L.garden.map((g) => g.x).length ? L.garden.map((g) => Math.min(...seg.map((s_) => dist(g.x, g.y, s_)))) : [99]);
    // the first view: the poles do not stand in front of the front door
    a.frameAll(true); a.renderNow();
    const cam = a.camera, W = a.renderer.domElement.clientWidth, H = a.renderer.domElement.clientHeight, proj = (x, y, z) => { const v = new THREE.Vector3(x, y, z).project(cam); return [(v.x + 1) / 2 * W, (1 - v.y) / 2 * H, v.z]; };
    const hinge = sv.frontDoor.hinge, door = proj(hinge[0], hinge[1], 1.0), polesAt = ["service-pole", "telephone-pole"].map((id) => { const p = s.thingFor(id).d.p; return [proj(p[0], p[1], 0), proj(p[0], p[1], 6.5)]; });
    res.view = { door, poles: polesAt, W, H, doorOnScreen: door[0] > 0 && door[0] < W && door[1] > 0 && door[1] < H };
    return res;
  });
  for (const [id, o] of Object.entries(out.things)) { check(o.insidePlot && o.outsideHouse, `${id} stands outside the house and inside the plot`); }
  check(out.things["service-pole"].max[2] - out.things["service-pole"].min[2] > 6.5 && out.things["telephone-pole"].max[2] - out.things["telephone-pole"].min[2] > 5.6, `the poles are 7 m and 6 m tall (${(out.things["service-pole"].max[2] - out.things["service-pole"].min[2]).toFixed(1)} and ${(out.things["telephone-pole"].max[2] - out.things["telephone-pole"].min[2]).toFixed(1)} m)`);
  check(Math.abs(out.things["meter-cabinet-pole"].c[2] - 1.2) < 0.15, `the meter cabinet is at 1.2 m (${out.things["meter-cabinet-pole"].c[2].toFixed(2)} m)`);
  check(out.buried.length >= 3 && out.buried.filter((b) => b.n > 0).every((b) => b.under && b.maxZ < -0.25), `every buried run is below the lawn outside the house (${out.buried.map((b) => b.id + " max z " + b.maxZ.toFixed(2)).join(", ")})`);
  check(out.overhead.length >= 3 && out.overhead.every((o) => !o.under && o.minZ > 3), `overhead runs are at least 3 m above the ground (${out.overhead.map((o) => o.id + " " + o.minZ.toFixed(1)).join(", ")})`);
  const drop = out.overhead.find((o) => o.id === "cab-tel-drop");
  check(out.overhead.every((o) => o.depth > o.sagM - 0.02 && o.depth < o.sagM + 0.04) && drop && drop.depth > 0.1, `the overhead lines sag below their chords by the sag of the data (${out.overhead.map((o) => o.id + " " + o.depth.toFixed(2) + " of " + o.sagM + " m").join(", ")})`);
  check(Math.abs(out.pit.coverTop - out.pit.ground) < 0.02 && out.pit.coverW > out.pit.coverR * 0.9 && out.pit.coverW < out.pit.coverR * 1.4 && out.pit.under > 0 && out.pit.valveUnder, `the meter pit has a round cover flush with the drawn ground (the land layer pad -0.30, the legacy lawn -0.03 without it; top ${out.pit.coverTop.toFixed(2)}, width ${out.pit.coverW.toFixed(2)} m), the chamber and the stop valve below`);
  check(!out.underOff && out.underX && !out.underAfter && out.underHidden && !out.underBack, "what is below the ground shows in x-ray and with the ground hidden, and only then");
  check(out.clear.trees >= 2 && out.clear.bushes >= 1 && out.clear.rocks >= 1 && out.clear.fence >= 0.9 && out.clear.treesToBuried >= 1.4, `trees, bushes and the fence keep off the poles, the pit and the buried routes (trees ${out.clear.trees.toFixed(1)} m, bushes ${out.clear.bushes.toFixed(1)}, fence ${out.clear.fence.toFixed(1)})`);
  check(out.view.doorOnScreen && out.view.poles.every(([b]) => Math.abs(b[0] - out.view.door[0]) > 70), `in the first view the poles do not hide the door (door at ${out.view.door.slice(0, 2).map(Math.round)}, poles at ${out.view.poles.map((p) => Math.round(p[0][0]) + "/" + Math.round(p[0][1])).join(" ")})`);
  info.outdoor = { drawCalls: idle.calls };

  // ---------- the model ----------
  const m = await ev(async () => {
    const a = window.reteBuilding, en = await a.loadEnergy(), E = a.systems.energy, T = E.tariff, B = E.battery, INV = E.inverter, o = {};
    if (a.weather) a.weather.setSource("off");   // this block is the monthly-climate model (the weather block below runs the same laws on the weather hours)
    const sum = (arr) => { let t = 0; for (const v of arr) t += v; return t; }, DT = en.DT;
    const mins = (s, f) => { let m_ = 1e9; for (let i = 0; i < s.length; i++) m_ = Math.min(m_, f(s[i], i)); return m_; };
    const checkDay = (date, over) => {
      const r = en.runDay(date, over), S = r.series, n = en.NS; let worstP = 0, worstL = 0, both = 0, night = 0, over8 = 0, soc = [1e9, -1e9], pch = 0, pdis = 0, worstE = 0;
      for (let s = 0; s < n; s++) {
        worstP = Math.max(worstP, Math.abs(S.pvW[s] - (S.toLoadW[s] + S.chargeW[s] + S.exportW[s] + S.curtailW[s]))); worstL = Math.max(worstL, Math.abs(S.loadW[s] - (S.toLoadW[s] + S.dischargeW[s] + S.importW[s])));
        if (S.importW[s] > 0.5 && S.exportW[s] > 0.5) both++; if (S.elevationDeg[s] <= 0 && S.pvW[s] !== 0) night++; if (S.pvW[s] > INV.ratedAcKw * 1000 + 0.01) over8++;
        soc[0] = Math.min(soc[0], S.socPct[s]); soc[1] = Math.max(soc[1], S.socPct[s]); pch = Math.max(pch, S.chargeW[s]); pdis = Math.max(pdis, S.dischargeW[s]);
        if (s) { const eta = Math.sqrt(B.roundTripEfficiency), exp_ = S.socKwh[s - 1] + S.chargeW[s] * DT / 1000 * eta - S.dischargeW[s] * DT / 1000 / eta; worstE = Math.max(worstE, Math.abs(S.socKwh[s] - exp_) - 0.0001 > 0 ? Math.abs(S.socKwh[s] - exp_) : 0); }
      }
      return { date, prod: r.totals.productionKwh, cons: r.totals.consumptionKwh, bill: r.totals.bill.total, imp: r.totals.importedKwh, exp: r.totals.exportedKwh, worstP, worstL, both, night, over8, socMin: soc[0], socMax: soc[1], pch, pdis, worstE, ms: r.ms, clippedMax: Math.max(...S.clippedW), maxPv: Math.max(...S.pvW), selfPct: r.totals.selfConsumptionPct, autarky: r.totals.autarkyPct, drift: Math.abs(S.socKwh[n - 1] - S.socStartKwh), series: { imp: Array.from(S.importW), exp: Array.from(S.exportW) } };
    };
    o.jun = checkDay("2026-06-21"); o.dec = checkDay("2026-12-21");
    o.decNoBat = checkDay("2026-12-21", { batteryScale: 0 }); o.junNoBat = checkDay("2026-06-21", { batteryScale: 0 });
    o.junOff = ["string-1", "string-2", "string-3"].map((id) => checkDay("2026-06-21", { strings: { [id]: false } }).prod);
    o.decOff = ["string-1", "string-2", "string-3"].map((id) => checkDay("2026-12-21", { strings: { [id]: false } }).prod);
    o.junNoTrees = checkDay("2026-06-21", { treesShade: false }).prod; o.decNoTrees = checkDay("2026-12-21", { treesShade: false }).prod;
    o.junHouseOff = checkDay("2026-06-21", { houseRays: false, treesShade: false }).prod; o.junHouseOn = checkDay("2026-06-21", { houseRays: true, treesShade: false }).prod;
    // the bill, for both tariffs, from the series and the prices of the data
    const priceTou = (s) => { const t = (s + 0.5) * DT; return t >= 6 && t < 22 ? T.timeOfUse.bands[0].importPerKwh : T.timeOfUse.bands[1].importPerKwh; };
    o.bills = ["flat", "tou"].map((tar) => { const r = en.runDay("2026-12-21", { tariff: tar }), S = r.series; let imp = 0, ex = 0; for (let s = 0; s < en.NS; s++) { imp += S.importW[s] * DT / 1000 * (tar === "flat" ? T.importPerKwh : priceTou(s)); ex += S.exportW[s] * DT / 1000 * T.exportPerKwh; } const own = imp - ex + T.standingPerMonth * 12 / 365; return { tar, model: r.totals.bill.total, own, diff: Math.abs(r.totals.bill.total - own) }; });
    o.billsJun = ["flat", "tou"].map((tar) => { const r = en.runDay("2026-06-21", { tariff: tar }), S = r.series; let imp = 0, ex = 0; for (let s = 0; s < en.NS; s++) { imp += S.importW[s] * DT / 1000 * (tar === "flat" ? T.importPerKwh : priceTou(s)); ex += S.exportW[s] * DT / 1000 * T.exportPerKwh; } const own = imp - ex + T.standingPerMonth * 12 / 365; return { tar, diff: Math.abs(r.totals.bill.total - own) }; });
    // the year
    const yFlat = en.runYear({ tariff: "flat", pool: "off" }), yTou = en.runYear({ tariff: "tou", pool: "off" }), yNo = en.runYear({ treesShade: false, pool: "off" });   // the data's targets are the house without the pool (the pool is its own load group, pool.js)
    const yb = (y) => { const t = y.totals.pvBattery; return Math.abs(t.billEur - (t.importCostEur - t.exportRevenueEur + t.standingEur)); };
    o.year = { ms: yFlat.ms, kwp: yFlat.peakKwp, yield: yFlat.specificYieldKwhPerKwp, unshaded: yNo.specificYieldKwhPerKwp, unshadedField: yFlat.specificYieldUnshadedKwhPerKwp, shadeLoss: yFlat.shadingLossPct, totals: { flat: yFlat.totals, tou: yTou.totals }, billDiff: [yb(yFlat), yb(yTou)], flatImportCost: Math.abs(yFlat.totals.pvBattery.importCostEur - yFlat.totals.pvBattery.importedKwh * T.importPerKwh), months: yFlat.months.map((x) => x.productionKwh), consNoPv: yFlat.totals.noPv.consumptionKwh, target: E.loads.annualTargetKwh, standing: yFlat.totals.pvBattery.standingEur, billMonthsSum: yFlat.months.reduce((q, x) => q + x.billEur, 0) + 0, ghi: yFlat.annualGhiKwhM2, ghiData: E.climate.annualGhiKwhM2 };
    o.sumMonths = yFlat.months.reduce((q, x) => q + x.productionKwh, 0);
    return o;
  });
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  // ---------- the model on real weather ----------
  const wx = await ev(async () => {
    const a = window.reteBuilding, en = await a.loadEnergy(), W = a.weather, o = {}, DT = en.DT;
    const laws = (date) => { const r = en.runDay(date), S = r.series; let worstP = 0, worstL = 0, night = 0, ghiDay = 0; for (let s = 0; s < en.NS; s++) { worstP = Math.max(worstP, Math.abs(S.pvW[s] - (S.toLoadW[s] + S.chargeW[s] + S.exportW[s] + S.curtailW[s]))); worstL = Math.max(worstL, Math.abs(S.loadW[s] - (S.toLoadW[s] + S.dischargeW[s] + S.importW[s]))); if (S.elevationDeg[s] <= 0 && S.pvW[s] !== 0) night++; ghiDay += S.ghiWm2[s] * DT / 1000; } return { prod: r.totals.productionKwh, worstP, worstL, night, weather: r.weather && r.weather.source, ghiDay, ghiReported: r.ghiDayKwhM2 }; };
    o.sources = W.sources().map((s) => s.id);
    W.setSource("off"); o.offDay = laws("2026-06-21"); const yOff = en.runYear({ _store: true }); o.off = { prod: yOff.totals.pvBattery.productionKwh, bill: yOff.totals.pvBattery.billEur, ms: yOff.ms, weather: yOff.weather, days: yOff.daysRun };
    // the day of the weather is the same day for the source: the hours of that day, not the monthly mean
    for (const src of ["tmy", "y2025"]) {
      if (!o.sources.includes(src)) continue;
      W.setSource(src); o[src + "Day"] = laws("2026-06-21"); o[src + "Dec"] = laws("2026-12-21");
      const t0 = performance.now(); const y = en.runYear({ _store: true }); const warm = en.runYear({ _store: false }).ms; o[src] = { warm, prod: y.totals.pvBattery.productionKwh, bill: y.totals.pvBattery.billEur, ms: y.ms, wall: performance.now() - t0, weather: y.weather, days: y.daysRun, months: y.months.length, ghi: y.annualGhiKwhM2, sumMonths: y.months.reduce((q, x) => q + x.productionKwh, 0), yearTotal: y.totals.pvBattery.productionKwh, noPv: y.totals.noPv.billEur, imported: y.totals.pvBattery.importedKwh, consumed: y.totals.pvBattery.consumptionKwh, fromBat: y.totals.pvBattery.fromBatteryKwh, exported: y.totals.pvBattery.exportedKwh, selfUse: y.totals.pvBattery.selfConsumedKwh };
      o[src].balance = Math.abs(o[src].consumed - (o[src].selfUse + o[src].fromBat + o[src].imported));
    }
    // a what-if is a different weather: the run is stale and the new one records it
    W.setSource("tmy"); en.runYear({ _store: true }); const before = en.get().year; W.setScenario("overcast"); await new Promise((r) => setTimeout(r, 120)); const after = en.get().year; o.staleAfterScenario = before !== null && after === null;
    const ovr = en.runYear({ _store: true }); o.overcast = { prod: ovr.totals.pvBattery.productionKwh, simulated: ovr.weather && ovr.weather.simulated };
    W.resetScenario(); W.setSource("tmy");
    // the Energy tab says which weather it used
    a.shell.openTab("energy"); await new Promise((r) => setTimeout(r, 700)); o.sub = document.getElementById("enSub").textContent; o.yearNote = (document.getElementById("enYearNote") || {}).textContent || "";
    a.shell.closeBottom();
    return o;
  });
  info.weather = wx;
  // ---- the WebMCP tools of the energy model
  const ecall = (name, args) => ev((p) => window.reteBuildingTools.call(p[0], p[1] || {}).then((v) => ({ v }), (e) => ({ err: String(e.message || e) })), [name, args || {}]);
  let er = await ecall("get_energy_now"); check(er.v && typeof er.v.productionW === "number" || (er.v && Object.keys(er.v).length > 3), "get_energy_now returns the model now: " + JSON.stringify(er).slice(0, 160));
  er = await ecall("run_energy_day", { date: "2026-06-21" }); check(er.v && er.v.totals.productionKwh > 10 && er.v.date === "2026-06-21" && er.v.weather && er.v.weather.source, "run_energy_day: totals and the weather used: " + JSON.stringify(er).slice(0, 200));
  er = await ecall("run_energy_year"); check(er.v && er.v.daysRun === 365 && er.v.months.length === 12 && er.v.totals.pvBattery.productionKwh > er.v.totals.noPv.productionKwh && JSON.stringify(er).length < 12000, "run_energy_year: 365 days, 12 months, three set-ups, small: " + er.v.totals.pvBattery.productionKwh + " kWh, " + JSON.stringify(er).length + " bytes");
  er = await ecall("get_energy_params"); check(er.v && er.v.params && er.v.defaults && er.v.params.tariff === er.v.defaults.tariff, "get_energy_params: parameters and defaults");
  er = await ecall("set_energy_params", { params: { batteryScale: 0 } }); check(er.v && er.v.params.batteryScale === 0, "set_energy_params changes a parameter"); er = await ecall("run_energy_day", { date: "2026-06-21" }); check(er.v && er.v.totals.billEur !== undefined, "the next run uses it"); er = await ecall("set_energy_params", { reset: true }); check(er.v && er.v.params.batteryScale === 1, "set_energy_params reset puts the defaults back");
  er = await ecall("open_energy"); check(er.v && er.v.open && await ev(() => window.reteBuilding.shell.state().bottom) === "energy", "open_energy opens the Energy tab"); await ev(() => window.reteBuilding.shell.closeBottom());
  check(wx.tmy && wx.tmy.days === 365 && wx.tmy.months === 12 && wx.off.days === 365 && wx.tmy.weather && wx.tmy.weather.source === "tmy" && wx.off.weather === null, "the year run uses all 365 days of the weather source and records it (tmy " + JSON.stringify(wx.tmy && wx.tmy.weather) + ", off " + wx.off.weather + ")");
  check(wx.tmy && Math.abs(wx.tmy.prod - wx.off.prod) > 5 && wx.tmy.prod > 0.6 * wx.off.prod && wx.tmy.prod < 1.4 * wx.off.prod, "weather on changes the annual production but stays in the same range (" + [wx.off.prod, wx.tmy.prod, wx.y2025 && wx.y2025.prod].map((v) => v && v.toFixed(0)).join(" / ") + " kWh: climate / tmy / 2025)");
  if (wx.y2025) check(Math.abs(wx.y2025.prod - wx.tmy.prod) > 1 && wx.y2025.weather.source === "y2025", "the real year 2025 gives its own production: " + wx.y2025.prod.toFixed(0) + " against " + wx.tmy.prod.toFixed(0) + " kWh");
  for (const src of ["tmy", "y2025"]) if (wx[src]) {
    check(wx[src + "Day"].worstP < 0.5 && wx[src + "Day"].worstL < 0.5 && wx[src + "Day"].night === 0 && wx[src + "Dec"].worstP < 0.5 && wx[src + "Dec"].worstL < 0.5 && wx[src + "Day"].weather === src, src + ": conservation holds step by step on the weather hours, no production at night, the day records its source");
    check(wx[src].balance < 0.5 && Math.abs(wx[src].sumMonths - wx[src].yearTotal) < 0.5, src + ": over the year consumption = used from the sun + from the battery + imported (" + wx[src].balance.toFixed(3) + " kWh) and the months add up");
    check(wx[src].warm < 12000 && wx[src].ms < 25000, src + ": the year run takes " + wx[src].warm + " ms warm (about 0.5 s on a desktop; the budget is for a slow CI runner and guards against a runaway; " + wx[src].ms + " ms the first time, which pays for 365 days of sun positions)");
    check(Math.abs(wx[src + "Day"].ghiDay - wx[src + "Day"].ghiReported) < 0.01, src + ": the irradiance series of the day adds up to the day's total");
  }
  check(wx.staleAfterScenario && wx.overcast.simulated === true && wx.overcast.prod < wx.tmy.prod, "a weather what-if makes the stored run stale and the next run records it (overcast gives " + wx.overcast.prod.toFixed(0) + " against " + wx.tmy.prod.toFixed(0) + " kWh)");
  check(/Weather/.test(wx.sub) && /Typical|TMY/i.test(wx.sub), "the Energy tab says which weather it used: " + wx.sub + " | " + wx.yearNote.slice(0, 90));
  for (const d of [m.jun, m.dec]) {
    check(d.worstP < 0.5 && d.worstL < 0.5, `${d.date}: energy is conserved at every step (production = to the house + to the battery + exported + curtailed, within ${d.worstP.toFixed(3)} W; consumption = from the sun + from the battery + imported, within ${d.worstL.toFixed(3)} W)`);
    check(d.both === 0, `${d.date}: no import and export in the same step`);
    check(d.night === 0, `${d.date}: no production at night`);
    check(d.over8 === 0 && d.maxPv <= 8000.01, `${d.date}: the AC output never exceeds the inverter's 8 kW (max ${d.maxPv.toFixed(0)} W, clipped up to ${d.clippedMax.toFixed(0)} W)`);
    check(d.socMin >= 10 - 1e-3 && d.socMax <= 100 + 1e-3 && d.pch <= 5000.01 && d.pdis <= 5000.01, `${d.date}: the battery stays within its limits (${d.socMin.toFixed(1)} to ${d.socMax.toFixed(1)} %, charge up to ${d.pch.toFixed(0)} W, discharge up to ${d.pdis.toFixed(0)} W)`);
    check(d.worstE < 0.001 && d.drift < 0.01, `${d.date}: the battery's energy balance closes step by step (${d.worstE.toFixed(5)} kWh) and over the day (${d.drift.toFixed(4)} kWh)`);
  }
  check(m.jun.prod > m.dec.prod * 3, `June produces more than December (${m.jun.prod.toFixed(1)} against ${m.dec.prod.toFixed(1)} kWh)`);
  check(m.jun.ms < 400 && m.dec.ms < 400 && m.year.ms < 1500, `a day runs in ${m.jun.ms} ms and a year in ${m.year.ms} ms`);
  check(m.year.unshaded >= 900 && m.year.unshaded <= 1100, `unshaded, the south-east 30 degree array gives ${m.year.unshaded.toFixed(0)} kWh/kWp a year (900 to 1100 is plausible for Karlsruhe)`);
  check(m.year.yield <= m.year.unshaded + 1e-6 && m.year.yield > 0.6 * m.year.unshaded && m.year.unshaded <= m.year.unshadedField + 1e-6 && m.year.unshaded > 0.9 * m.year.unshadedField, `the trees only take yield away: with them <= without them <= nothing shading at all (the chimney also shades some modules, under 10 %) (${m.year.yield.toFixed(0)} / ${m.year.unshaded.toFixed(0)} / ${m.year.unshadedField.toFixed(0)}; ${m.year.shadeLoss.toFixed(1)} % lost)`);
  check(near(m.year.ghi, m.year.ghiData, 8), `the year's horizontal irradiation is the climate figure of the data (${m.year.ghi.toFixed(0)} against ${m.year.ghiData})`);
  check(near(m.year.totals.flat.noPv.consumptionKwh, m.year.target, 0.1 * m.year.target), `a year without solar uses about the data's ${m.year.target} kWh (${m.year.totals.flat.noPv.consumptionKwh.toFixed(0)})`);
  for (const b of m.bills.concat(m.billsJun.map((x) => ({ ...x, model: 0, own: 0 })))) check(b.diff < 0.01, `the day's bill equals import x price - export x price + standing within a cent (${b.tar}, off by ${(b.diff * 100).toFixed(3)} cent)`);
  check(m.year.billDiff[0] < 0.01 && m.year.billDiff[1] < 0.01 && m.year.flatImportCost < 0.01 && near(m.year.standing, 144, 0.01), `the year's bill is the sum of import cost minus export revenue plus the 144 EUR standing charge, for both tariffs (off by ${m.year.billDiff.map((x) => (x * 100).toFixed(3)).join(" and ")} cent)`);
  check(m.year.totals.tou.pvBattery.billEur !== m.year.totals.flat.pvBattery.billEur, "the two tariffs give different bills");
  check(m.year.totals.flat.pvBattery.billEur < m.year.totals.flat.pvOnly.billEur && m.year.totals.flat.pvOnly.billEur < m.year.totals.flat.noPv.billEur, `the bill falls from no solar to solar to solar + battery (${m.year.totals.flat.noPv.billEur.toFixed(0)}, ${m.year.totals.flat.pvOnly.billEur.toFixed(0)}, ${m.year.totals.flat.pvBattery.billEur.toFixed(0)} EUR)`);
  check(m.decNoBat.imp >= m.dec.imp - 1e-9 && m.year.totals.flat.pvOnly.importedKwh > m.year.totals.flat.pvBattery.importedKwh, `removing the battery raises the import (year ${m.year.totals.flat.pvBattery.importedKwh.toFixed(0)} to ${m.year.totals.flat.pvOnly.importedKwh.toFixed(0)} kWh)`);
  check(m.junOff.every((p) => (m.jun.prod - p) / m.jun.prod > 0.18 && (m.jun.prod - p) / m.jun.prod < 0.5), `switching one string off lowers the June production by about a third (${m.junOff.map((p) => (100 * (m.jun.prod - p) / m.jun.prod).toFixed(0) + " %").join(", ")})`);
  check(m.junNoTrees > m.jun.prod && m.decNoTrees > m.dec.prod, `trees that shade the array take production away (June ${m.jun.prod.toFixed(1)} against ${m.junNoTrees.toFixed(1)}, December ${m.dec.prod.toFixed(1)} against ${m.decNoTrees.toFixed(1)} kWh)`);
  check(near(m.junHouseOn, m.junHouseOff, 0.01 * m.junHouseOff), `the house does not shade its own roof plane (June, ${m.junHouseOn.toFixed(2)} with the rays against the house, ${m.junHouseOff.toFixed(2)} without)`);
  check(near(m.sumMonths, m.year.totals.flat.pvBattery.productionKwh, 0.01), "the year's production is the sum of its months");
  Object.assign(info, { jun: { prod: +m.jun.prod.toFixed(2), cons: +m.jun.cons.toFixed(2), bill: +m.jun.bill.toFixed(2), ms: m.jun.ms }, dec: { prod: +m.dec.prod.toFixed(2), cons: +m.dec.cons.toFixed(2), bill: +m.dec.bill.toFixed(2), ms: m.dec.ms }, year: { ms: m.year.ms, yield: +m.year.yield.toFixed(0), unshaded: +m.year.unshaded.toFixed(0), flat: { noPv: +m.year.totals.flat.noPv.billEur.toFixed(0), pvOnly: +m.year.totals.flat.pvOnly.billEur.toFixed(0), pvBattery: +m.year.totals.flat.pvBattery.billEur.toFixed(0), prod: +m.year.totals.flat.pvBattery.productionKwh.toFixed(0), cons: +m.year.totals.flat.pvBattery.consumptionKwh.toFixed(0), self: +m.year.totals.flat.pvBattery.selfConsumptionPct.toFixed(1), autarky: +m.year.totals.flat.pvBattery.autarkyPct.toFixed(1) }, tou: { noPv: +m.year.totals.tou.noPv.billEur.toFixed(0), pvOnly: +m.year.totals.tou.pvOnly.billEur.toFixed(0), pvBattery: +m.year.totals.tou.pvBattery.billEur.toFixed(0) } } });

  // ---------- the substrings, the wirings and the shade of the trees ----------
  const pv = await ev(async () => {
    const a = window.reteBuilding, en = await a.loadEnergy(), W = a.weather, o = {}, NM = 24, E = en.electrical, C = E.constants();
    if (W) W.setSource("off");
    const THREE = await import("three");
    const N = new THREE.Vector3(...a.systems.energy.pv.arrays[0].normal).normalize();
    // 1. the substring curve against the datasheet
    const m0 = E.module([1000, 1000, 1000], 25), s0 = E.string(Array(24).fill(1000), 25);
    o.stc = { P: m0.P, wp: C.wp, sP: s0.P, sV: s0.V, vmp8: 8 * C.vmp, voc: 3 * C.v0, vocData: C.voc };
    // 2. one substring dark: the diode takes it out, the string loses about its share plus the diode drop, and does not go to zero
    const dark = E.string([0, ...Array(23).fill(1000)], 25); o.dark = { ratio: dark.P / s0.P, bypassed: dark.bypassed, expect: (23 * C.vmpS - C.vd) / (24 * C.vmpS) };
    // 3. one substring partly shaded: the global MPPT takes the better of "bypass it" and "let it limit the current"; a tracker that stops at the first maximum takes the second
    o.partial = [200, 500, 800, 950].map((G) => { const gs = [G, ...Array(23).fill(1000)], g = E.string(gs, 25), l = E.string(gs, 25, { global: false }); return { G, g: g.P, l: l.P, b: dark.P, gb: g.bypassed, lb: l.bypassed }; });
    // 4. a synthetic shadow entering from the east: a wide awning high above the array; its edge is moved west until the wanted number of substrings are in the shade
    const date = "2026-06-21", S = 40, base = { treesShade: false, skyView: false }, orig = en.params();
    let xmin = 1e9, xmax = -1e9; for (const m of en.modules) for (const c of m.corners) { xmin = Math.min(xmin, c.x); xmax = Math.max(xmax, c.x); }
    const shaded = () => { const f = en.shadeData(date, base).f; let n = 0; for (let mi = 0; mi < NM; mi++) for (let g = 0; g < 3; g++) if (f[(S * NM + mi) * 3 + g] >= 0.99) n++; return n; };
    const awning = (xe) => en.addObstacle({ type: "box", min: [xe, -40, 12], max: [xe + 60, 40, 12.3] }, "test awning");
    const place = (target) => { for (let xe = xmax + 10; xe > xmin - 10; xe -= 0.1) { const id = awning(xe); const n = shaded(); if (n >= target) return { id, xe, n }; en.removeObstacle(id); } return null; };
    const step = (over, s_ = S) => en.runDay(date, { ...base, ...over, _store: false }).series.pvDcW[s_];
    o.obstacleApi = [en.obstacles().length];
    const sc = {};
    for (const target of [3, 9, 15, 27]) {
      const pl = place(target); if (!pl) { sc["t" + target] = null; continue; }
      o.obstacleApi.push(en.obstacles().length);
      const r = { n: pl.n, rows: step({ stringing: "rows" }), cols: step({ stringing: "columns" }), rowsNoWin: step({ stringing: "rows", mpptWindow: false }), colsNoWin: step({ stringing: "columns", mpptWindow: false }),
        opt: step({ wiring: "optimisers", optimiserEta: 1 }), par: step({ wiring: "parallel" }), micro: step({ wiring: "micro", microEta: 1, microLimitW: 2000 }), unshaded: step({ shade: false }) };
      // the day-wide ordering at every step (rows): optimisers >= 3 MPPT >= 1 MPPT, within the rounding of the model (0.3 % + 2 W)
      const opt = en.runDay(date, { ...base, wiring: "optimisers", optimiserEta: 1, _store: false }).series.pvDcW, des = en.runDay(date, { ...base, _store: false }).series.pvDcW, par = en.runDay(date, { ...base, wiring: "parallel", _store: false }).series.pvDcW;
      let bad = 0, worst = 0, nshaded = 0; for (let k = 0; k < en.NS; k++) { const tol = 0.003 * opt[k] + 2; if (des[k] > opt[k] + tol || par[k] > des[k] + tol) { bad++; worst = Math.max(worst, par[k] - des[k], des[k] - opt[k]); } if (opt[k] > 0 && des[k] < opt[k] - 3) nshaded++; }
      r.orderBad = bad; r.orderWorst = worst; r.shadedSteps = nshaded;
      let sr = 0, sc_ = 0; for (let k = S - 4; k <= S + 4; k++) { sr += step({ stringing: "rows" }, k); sc_ += step({ stringing: "columns" }, k); } r.rowsSum = sr; r.colsSum = sc_;   // (runs the whole day each time: it is cheap)
      sc["t" + target] = r;
      en.removeObstacle(pl.id);
    }
    o.scen = sc; o.obstacleApi.push(en.obstacles().length);
    // all equal when nothing is shaded
    const none = {}; for (const [k, ov] of Object.entries({ des: {}, par: { wiring: "parallel" }, opt: { wiring: "optimisers", optimiserEta: 1 }, micro: { wiring: "micro", microEta: 1, microLimitW: 2000 }, cols: { stringing: "columns" } })) none[k] = en.runDay(date, { ...base, ...ov, shade: false, _store: false }).series.pvDcW;
    let worstEq = 0; for (let k = 0; k < en.NS; k++) for (const key of ["par", "opt", "micro", "cols"]) worstEq = Math.max(worstEq, Math.abs(none[key][k] - none.des[k]) / Math.max(none.des[k], 50));
    o.equalNoShade = worstEq;
    // 5. the long string is refused, with the voltage reason
    try { en.setParams({ wiring: "long" }); o.longErr = null; } catch (e) { o.longErr = String(e.message); }
    const wl = en.wirings(); o.wirings = wl.map((w) => [w.id, w.enabled, w.reasonText]); o.wiringAfter = en.params().wiring;
    // 6. energy is conserved and nothing is made at night, for every wiring and both stringings (the trees as planted)
    const worst = { P: 0, night: 0, over8: 0 };
    for (const [w, st] of [["designed", "rows"], ["designed", "columns"], ["parallel", "rows"], ["optimisers", "rows"], ["micro", "rows"]]) { const r = en.runDay("2026-06-21", { wiring: w, stringing: st, _store: false }), Sx = r.series; for (let k = 0; k < en.NS; k++) { worst.P = Math.max(worst.P, Math.abs(Sx.pvW[k] - (Sx.toLoadW[k] + Sx.chargeW[k] + Sx.exportW[k] + Sx.curtailW[k]))); if (Sx.elevationDeg[k] <= 0 && Sx.pvW[k] !== 0) worst.night++; if (Sx.pvW[k] > 8000.01) worst.over8++; } }
    o.laws = worst;
    // 7. the shade of the model against a ray from each module's centre toward the sun through the meshes of the trees the 3D view draws. Like with like, by construction:
    //    the same sun vector (the model's own for that step), the same transparency (a hit on a crown weighs 1 - the light that instance lets through, app.land.treeLight,
    //    as the model weighs it), the model without the rays against the house (the mesh test rays only the trees), and the steps where an obstacle of the model (the chimney's box)
    //    stands between the module and the sun left out. What can still differ is geometry at a crown's edge: the model averages 36 points of the module, the test casts one ray
    //    from its centre, so a module the edge of a shadow crosses can go either way; that is the tolerance (85 % agreement, at most 5 % shaded only by the mesh).
    const trees = ["treeA", "treeB"].map((n) => a.scene.getObjectByName(n)).filter(Boolean); trees.forEach((t) => { t.updateMatrixWorld(true); t.computeBoundingSphere(); });
    const rc = new THREE.Raycaster(); rc.far = 200;
    const lightOf = (im, id) => (a.land && a.land.treeLight ? a.land.treeLight(im.name, id) : undefined);
    const meshShade = (org, d) => { rc.set(org, d); let w = 0; for (const im of trees) { const arr = []; THREE.InstancedMesh.prototype.raycast.call(im, rc, arr); for (const h of arr) { const L = lightOf(im, h.instanceId); w = Math.max(w, L != null ? 1 - L : 1); } } return w; };   // (the scenery switches the meshes' own raycast off)
    const obst = en.obstacles ? en.obstacles() : [], boxHit = (b, o, d) => { let t0 = -1e9, t1 = 1e9; for (const [p, dd, lo, hi] of [[o.x, d.x, b.min[0], b.max[0]], [o.y, d.y, b.min[1], b.max[1]], [o.z, d.z, b.min[2], b.max[2]]]) { if (Math.abs(dd) < 1e-12) { if (p < lo || p > hi) return false; continue; } let u = (lo - p) / dd, v = (hi - p) / dd; if (u > v) [u, v] = [v, u]; t0 = Math.max(t0, u); t1 = Math.min(t1, v); } return t0 <= t1 && t1 > 0; };
    const byObstacle = (org, d) => obst.some((b) => b.min && b.max && boxHit(b, org, d));
    const fm = (sd, k, mi) => (sd.f[(k * NM + mi) * 3] + sd.f[(k * NM + mi) * 3 + 1] + sd.f[(k * NM + mi) * 3 + 2]) / 3;
    const cands = [];
    for (let mo = 0; mo < 12; mo++) {   // the 21st of every month: the land's trees shade the array on fewer days than the old scenery's did, so the instants are looked for over the year
      const dt = "2026-" + String(mo + 1).padStart(2, "0") + "-21", sd = en.shadeData(dt, { houseRays: false });
      for (let k = 20; k < 80; k += 2) { if (sd.sun.el[k] <= 3) continue; let n = 0; for (let mi = 0; mi < NM; mi++) if (fm(sd, k, mi) > 0.5) n++; if (n >= 2 && n <= NM - 2) cands.push([dt, k, n]); }
    }
    const picks = []; for (let i = 0; i < Math.min(8, cands.length); i++) picks.push(cands[Math.floor((i + 0.5) * cands.length / Math.min(8, cands.length))]);
    let agree = 0, tot = 0, bothShaded = 0, onlyModel = 0, onlyMesh = 0, leftOut = 0;
    for (const [dt, k] of picks) { const sd = en.shadeData(dt, { houseRays: false }), d = sd.sun.dir[k];
      for (let mi = 0; mi < NM; mi++) { const m = en.modules[mi], org = m.p.clone().addScaledVector(N, 0.1); if (byObstacle(org, d)) { leftOut++; continue; } const hit = meshShade(org, d) > 0.5, model = fm(sd, k, mi) > 0.5; tot++; if (hit === model) { agree++; if (hit) bothShaded++; } else if (model) onlyModel++; else onlyMesh++; } }
    o.agree = { picks: picks.map((x) => x.join(" ")), candidates: cands.length, agree, tot, bothShaded, onlyModel, onlyMesh, leftOut };
    // 8. the roof tint marks exactly the substrings the model says are bypassed
    const pl = place(15); en.setParams({ ...base }); a.sun.set({ date, time: (S + 0.5) * en.DT }); en.setModuleTint(true); await new Promise((r) => setTimeout(r, 500));
    const snap = en.arrayAt((S + 0.5) * en.DT); let wrong = 0, byp = 0, lim = 0, limModel = 0, stripes = 0, frames = 0;
    for (const m of en.modules) { const t = a.svc.thingFor(m.id), subs = t.meshes.filter((x) => x.userData.pvSub != null).sort((x, y) => x.userData.pvSub - y.userData.pvSub), mo = snap.modules[m.i]; stripes += subs.length; if (t.meshes.some((x) => x.userData.pvFrame && x.userData.irrHex != null)) frames++;
      subs.forEach((x, k) => { const isB = x.userData.irrHex === en.TINT.bypass; if (isB !== mo.subs[k].bypassed) wrong++; if (isB) byp++; if (x.userData.irrHex === en.TINT.limiting) lim++; if (mo.subs[k].status === 3) limModel++; }); }
    o.tint = { wrong, byp, modelByp: snap.bypassedTotal, stripes, frames, lim, limModel, wiring: snap.wiring };
    en.setModuleTint(false); await new Promise((r) => setTimeout(r, 300)); o.tintOff = en.modules.every((m) => a.svc.thingFor(m.id).meshes.every((x) => x.userData.irrHex == null));
    en.removeObstacle(pl.id); en.reset(); o.leftObstacles = en.obstacles().length;
    // 9. the wirings over a year (climate): the same order as the days
    const cmp = en.compareWirings(); o.cmp = cmp.rows.map((r) => ({ w: r.wiring, s: r.stringing, kwh: r.productionKwh, loss: r.shadingLossPct, vsBound: r.vsBoundPct, hours: r.diodeSubstringHours })); o.cmpBound = cmp.boundKwh;
    o.year = en.runYear({ _store: false }); o.yearWarm = en.runYear({ _store: false }).ms; o.yearShade = o.year.shade; delete o.year;
    // the trees: trimming and removing them
    const prods = {}; for (const [k, ov] of Object.entries({ planted: {}, t7: { treeHeightM: 7 }, none: { treesShade: false } })) prods[k] = en.runDay("2026-06-21", { ...ov, _store: false }).totals.productionKwh; o.treeProd = prods;
    en.setParams({ treeHeightM: 7 }); o.trim = en.params().treeHeightM; en.reset(); o.trimReset = en.params().treeHeightM;
    return o;
  });
  info.pv = pv;
  check(Math.abs(pv.stc.P - pv.stc.wp) / pv.stc.wp < 0.02 && Math.abs(pv.stc.voc - pv.stc.vocData) / pv.stc.vocData < 0.02, "an unshaded module at STC gives the datasheet Pmp within 2 % (" + pv.stc.P.toFixed(1) + " W against " + pv.stc.wp + " W; the curve's Voc " + pv.stc.voc.toFixed(1) + " V against " + pv.stc.vocData + " V)");
  check(Math.abs(pv.stc.sP - 8 * pv.stc.wp) / (8 * pv.stc.wp) < 0.02 && Math.abs(pv.stc.sV - pv.stc.vmp8) / pv.stc.vmp8 < 0.02, "a string of 8 at STC gives 8 modules' Pmp at 8 x Vmp (" + pv.stc.sP.toFixed(0) + " W, " + pv.stc.sV.toFixed(1) + " V)");
  check(pv.dark.bypassed === 1 && pv.dark.ratio > 0.5 && Math.abs(pv.dark.ratio - pv.dark.expect) < 0.01, "one fully shaded substring is bypassed: the string keeps " + (100 * pv.dark.ratio).toFixed(1) + " % of its power (23 of 24 substrings less the diode drop = " + (100 * pv.dark.expect).toFixed(1) + " %), not zero");
  check(pv.partial.every((q) => Math.abs(q.g - Math.max(q.l, q.b)) / q.g < 0.01 && q.g >= q.l - 1e-6), "a partly shaded substring: the global MPPT takes the better of bypass and current limit (" + pv.partial.map((q) => q.G + " W/m2: " + q.g.toFixed(0) + " W, bypass " + q.b.toFixed(0) + ", limit " + q.l.toFixed(0)).join("; ") + ")");
  check(pv.partial[1].g > pv.partial[1].l * 1.3 && pv.partial[1].gb === 1 && pv.partial[1].lb === 0 && pv.partial[3].gb === 0 && pv.partial[3].g > pv.partial[3].b, "at 50 % the better choice is the bypass (the local maximum a first-maximum tracker finds is worse), at 95 % it is to keep the substring on");
  for (const [k, q] of Object.entries(pv.scen)) {
    check(q && q.orderBad === 0, "a shadow from the east over " + (q && q.n) + " substrings: optimisers >= 3 MPPT >= 1 MPPT at every step of the day (" + (q ? q.orderBad + " violations, worst " + q.orderWorst.toFixed(1) + " W, " + q.shadedSteps + " steps with a mismatch" : "no placement") + ")");
    check(q && q.opt >= q.rows - 2 && q.opt >= q.cols - 2 && q.cols <= q.unshaded + 1 && q.rows <= q.unshaded + 1 && q.micro >= q.rows - 2, "at the step with " + (q && q.n) + " substrings in the shade the ideal module-level power is the upper bound (" + (q ? [q.opt, q.cols, q.rows, q.par, q.unshaded].map(Math.round).join(" >= ") : "") + " W: optimisers, columns, rows, 1 MPPT, unshaded)");
    check(q && q.par <= q.rows + 0.003 * q.opt + 2 && q.cols > q.rows, "strings by columns beat strings by rows for a shadow that enters from one side: the shade stays in fewer strings (" + (q && q.cols.toFixed(0)) + " against " + (q && q.rows.toFixed(0)) + " W at " + (q && q.n) + " substrings; around that step " + (q && q.colsSum.toFixed(0)) + " against " + (q && q.rowsSum.toFixed(0)) + " W summed)");
  }
  check(pv.equalNoShade < 0.002, "with nothing in the shade every wiring and both stringings give the same power at every step (worst " + (100 * pv.equalNoShade).toFixed(3) + " %)");
  check(pv.longErr && /850/.test(pv.longErr) && /902/.test(pv.longErr) && pv.wiringAfter === "designed" && pv.wirings.find((w) => w[0] === "long")[1] === false && pv.wirings.filter((w) => w[1]).length === 4, "one string of 24 is refused with the voltage reason and the wiring stays as designed: " + pv.longErr);
  check(pv.laws.P < 0.5 && pv.laws.night === 0 && pv.laws.over8 === 0, "every wiring conserves energy at every step, makes nothing at night and stays under 8 kW AC (worst " + pv.laws.P.toFixed(3) + " W)");
  check(pv.agree.tot >= 60 && pv.agree.bothShaded >= 15 && pv.agree.agree / pv.agree.tot >= 0.85 && pv.agree.onlyMesh <= 0.05 * pv.agree.tot, "the modules the model calls shaded are the ones a ray from the module through the tree meshes of the 3D view finds shaded: " + pv.agree.agree + " of " + pv.agree.tot + " agree at " + pv.agree.picks.join(", ") + " (both shaded " + pv.agree.bothShaded + ", only the model " + pv.agree.onlyModel + ", only the mesh " + pv.agree.onlyMesh + "; " + pv.agree.candidates + " candidate instants, " + pv.agree.leftOut + " left out behind the chimney's box)");
  check(pv.tint.wrong === 0 && pv.tint.byp === pv.tint.modelByp && pv.tint.byp > 0 && pv.tint.stripes === 72 && pv.tint.frames === 24 && pv.tint.lim === pv.tint.limModel && pv.tintOff, "the roof tint marks exactly the substrings the model says are bypassed (" + pv.tint.byp + " of " + pv.tint.modelByp + ", " + pv.tint.wrong + " wrong, " + pv.tint.lim + " limiting, 72 stripes, 24 outlined) and goes away when it is switched off");
  check(pv.obstacleApi[1] === pv.obstacleApi[0] + 1 && pv.obstacleApi[pv.obstacleApi.length - 1] === pv.obstacleApi[0] && pv.leftObstacles === pv.obstacleApi[0], "addObstacle / removeObstacle add and take away a shade caster, from the count the model starts with (the chimney may be one) (" + pv.obstacleApi.join(",") + ")");
  { const get = (w, s_) => pv.cmp.find((r) => r.w === w && r.s === s_), od = get("optimisers", "rows"), dr = get("designed", "rows"), pr = get("parallel", "rows");
    check(pv.cmpBound >= dr.kwh * 0.997 && dr.kwh >= pr.kwh * 0.997 && od.kwh <= pv.cmpBound && pv.cmp.every((r) => r.loss >= 0 && r.vsBound >= -0.3), "over a year (climate) the order is the day's: module level " + pv.cmpBound.toFixed(0) + " >= 3 MPPT " + dr.kwh.toFixed(0) + " >= 1 MPPT " + pr.kwh.toFixed(0) + " kWh; optimisers " + od.kwh.toFixed(0) + " with their 98.5 %; strings by columns " + get("designed", "columns").kwh.toFixed(0) + " kWh"); }
  check(pv.yearWarm < 1500 && pv.yearShade.diodeSubstringHours > 0 && pv.yearShade.mismatchKwh > 0 && pv.yearShade.lossKwh > pv.yearShade.mismatchKwh, "the year (climate) reports the direct shade loss " + pv.yearShade.lossKwh.toFixed(0) + " kWh, the mismatch " + pv.yearShade.mismatchKwh.toFixed(0) + " kWh and " + pv.yearShade.diodeSubstringHours.toFixed(0) + " diode substring-hours in " + pv.yearWarm + " ms");
  check(pv.treeProd.planted < pv.treeProd.t7 && pv.treeProd.t7 < pv.treeProd.none && pv.trim === 7 && pv.trimReset === null, "trees trimmed to 7 m shade less than as planted and more than none (June day " + pv.treeProd.planted.toFixed(1) + " < " + pv.treeProd.t7.toFixed(1) + " < " + pv.treeProd.none.toFixed(1) + " kWh)");

  // ---------- the state variables for now, the LEDs and the flow ----------
  const now = await ev(async () => {
    const a = window.reteBuilding, en = a.energy, SV = a.statevars, s = a.svc, E = a.systems.energy, panel = s.nodes.find((n) => n.d.type === "panel").id, out = {};
    const read = () => ({ soc: SV.getValue("battery-soc", E.battery.id), pv: SV.getValue("pv-power", E.inverter.id), grid: SV.getValue("grid-power", E.meter.id), load: SV.getValue("house-load", panel), bat: SV.getValue("battery-power", E.battery.id) });
    const wait = () => new Promise((r) => setTimeout(r, 150));
    a.sun.set({ date: "2026-06-21", time: 13 }); await wait(); const c1 = en.current(), r1 = read(), live1 = s.energyLive(), dir1 = s.thingFor("cab-service-buried").flowDirNow, strFlow1 = s.thingFor("cab-pv-s1").flowing;
    a.sun.set({ time: 2 }); await wait(); const c2 = en.current(), r2 = read(), live2 = s.energyLive(), dir2 = s.thingFor("cab-service-buried").flowDirNow, strFlow2 = s.thingFor("cab-pv-s1").flowing;
    out.noon = { c: [c1.pvW, c1.loadW, c1.gridW, c1.batteryW, c1.socPct], r: r1, dir: dir1, strFlow: strFlow1, live: live1 && live1.pvW }; out.night = { c: [c2.pvW, c2.loadW, c2.gridW, c2.batteryW, c2.socPct], r: r2, dir: dir2, strFlow: strFlow2 };
    // a switch-off of the inverter disconnects the solar panels, a street power cut takes everything out
    a.sun.set({ time: 13 }); await wait();
    s.setState(E.battery.id, "off"); a.sun.set({ time: 2 }); await wait(); out.nightNoBat = { c: [en.current().gridW, en.current().batteryW], dir: s.thingFor("cab-service-buried").flowDirNow, flowing: s.thingFor("cab-service-buried").flowing }; s.setState(E.battery.id, "idle"); a.sun.set({ time: 13 }); await wait();
    s.setState(E.inverter.id, "off"); await wait(); out.invOff = { pv: en.current().pvW, load: en.current().loadW }; s.setState(E.inverter.id, "on"); await wait();
    s.applyScenario("street-power-cut"); await wait(); out.cut = { pv: en.current().pvW, load: en.current().loadW, grid: en.current().gridW, outage: en.current().outage }; s.resetStates(); await wait();
    s.applyScenario("service-fuse-out"); await wait(); out.fuse = { load: en.current().loadW, outage: en.current().outage }; s.resetStates(); await wait();
    { const c = en.current(); out.back = { pv: c.pvW > 100, outage: c.outage, pvW: Math.round(c.pvW), time: c.time, date: c.date, grid: s.isLive("grid-connection"), dead: s.nodes.filter((n) => !n.live).map((n) => n.id).slice(0, 8), inv: a.getState(E.inverter.id), bat: a.getState(E.battery.id) }; }
    // the stop valve of the pit
    s.applyScenario("water-curb-closed"); out.curbAffected = s.nodes.filter((n) => !n.live).length; s.resetStates();
    s.applyScenario("phone-line-cut"); out.phoneAffected = s.nodes.filter((n) => !n.live).length; s.resetStates();
    out.scen = ["street-power-cut", "service-fuse-out", "water-curb-closed", "phone-line-cut"].map((id) => { const r = s.applyScenario(id); const x = { id, same: r.same, affected: r.affected.length, expected: r.expected }; s.resetStates(); return x; });
    return out;
  });
  check(near(now.noon.r.pv, now.noon.c[0], 1) && near(now.noon.r.load, now.noon.c[1], 1) && near(now.noon.r.soc, now.noon.c[4], 0.01) && near(now.noon.r.grid, now.noon.c[2], 1) && near(now.noon.r.bat, now.noon.c[3], 1), `the state variables are written for the page's clock (13:00: PV ${now.noon.r.pv.toFixed(0)} W, load ${now.noon.r.load.toFixed(0)} W, grid ${now.noon.r.grid.toFixed(0)} W, battery ${now.noon.r.bat.toFixed(0)} W, charge ${now.noon.r.soc.toFixed(1)} %)`);
  check(now.noon.r.pv > 1500 && now.night.r.pv === 0 && now.night.r.load > 100, "at 13:00 the panels produce and at 02:00 they do not, while the house still draws");
  check(now.noon.dir === (now.noon.c[2] < -5 ? -1 : 1) && now.noon.strFlow === true && now.night.strFlow === false, `the strings carry current only in the sun, and the service cable's flow runs ${now.noon.c[2] < -5 ? "backwards (export)" : "forwards"} at noon (grid ${now.noon.c[2].toFixed(0)} W, direction ${now.noon.dir})`);
  check(now.night.c[2] >= 0 && now.nightNoBat.c[0] > 100 && now.nightNoBat.dir === 1 && now.nightNoBat.flowing, `at night, with the battery off, the service cable carries import, forwards (grid ${now.nightNoBat.c[0].toFixed(0)} W, direction ${now.nightNoBat.dir}); with the battery on it covers the night (grid ${now.night.c[2].toFixed(0)} W)`);
  check(now.invOff.pv === 0 && now.invOff.load > 100, "the inverter switched off disconnects the panels, the house keeps running on the grid");
  check(now.cut.pv === 0 && now.cut.load === 0 && now.cut.outage && now.fuse.outage && now.fuse.load === 0 && !now.back.outage && now.back.pv, "a street power cut or the service fuse out takes the house and the panels out (grid-tied, no backup); back to normal afterwards: " + JSON.stringify({ cut: now.cut, fuse: now.fuse, back: now.back }));
  check(now.scen.every((x) => x.same) && now.scen.find((x) => x.id === "water-curb-closed").affected >= 15, `the four new supply scenarios match their stored lists (${now.scen.map((x) => x.id + " " + x.affected + "/" + x.expected).join(", ")})`);

  // ---------- the Energy tab, English ----------
  const tab = await ev(async () => {
    const a = window.reteBuilding; a.shell.openTab("energy"); await new Promise((r) => setTimeout(r, 1200));
    const q = (s) => document.querySelector(s), n = (s) => document.querySelectorAll(s).length;
    return { tiles: n("#enTiles .en-tile"), flow: !!q("#enFlow svg"), day: !!q("#enDayChart svg"), soc: n("#enDayChart svg") === 2, year: !!q("#enYearChart svg"), bills: !!q("#enBillChart svg"), cases: n("#enCases tr"), yearTiles: n("#enYearTiles .en-tile"), ifs: n("#enIf .segb") >= 6, assume: n("#enAsList li"), missing: [...a.i18n.missing], sub: q("#enSub").textContent, active: a.shell.state().bottom, vals: [...document.querySelectorAll("#enTiles .v")].map((e) => e.textContent.trim()) };
  });
  check(tab.active === "energy" && tab.tiles === 4 && tab.flow && tab.day && tab.soc && tab.year && tab.bills && tab.cases >= 8 && tab.yearTiles === 4 && tab.ifs && tab.assume >= 12, `the Energy tab shows its tiles and charts (${tab.tiles} tiles, ${tab.cases} rows in the cases table, ${tab.assume} assumptions)`);
  const arr = await ev(async () => {
    const a = window.reteBuilding, en = a.energy, q = (x) => document.querySelector(x), qa = (x) => document.querySelectorAll(x), wait = (ms = 700) => new Promise((r) => setTimeout(r, ms)), o = {};
    if (a.weather) a.weather.setSource("off"); a.sun.set({ date: "2026-06-21", time: 9.1 }); await wait(1200);
    o.tiles = qa("#enArrSch g").length; o.stripes = qa("#enArrSch g rect:not([stroke])").length; o.strings = qa("#enArrStr .s").length; o.curves = qa("#enArrCurves svg").length; o.wirBtns = qa("#enArrCtl [data-wir]").length;
    const lb = q('#enArrCtl [data-wir="long"]'); o.longDisabled = !!(lb && lb.disabled); o.longTitle = lb ? lb.title : ""; o.note = q("#enArrNote").textContent;
    o.legend = q("#enArrLeg").textContent.length; o.bands = !!q("#enDayChart pattern");
    q('#enArrCtl [data-wir="optimisers"]').click(); await wait(900); o.optWiring = en.params().wiring; o.optCurves = qa("#enArrCurves svg").length; o.optColsDisabled = !!q('#enArrCtl [data-strg="columns"]').disabled; o.optChip = qa("#enChips .en-chip").length;
    q('#enArrCtl [data-wir="parallel"]').click(); await wait(900); o.parCurves = qa("#enArrCurves svg").length; o.parText = q("#enArrStr").textContent.slice(0, 160);
    q('#enArrCtl [data-wir="designed"]').click(); await wait(500); q('#enArrCtl [data-strg="columns"]').click(); await wait(900); o.colsStringing = en.params().stringing; o.colsStrings = qa("#enArrStr .s").length;
    q('#enIf [data-tree="4"]').click(); await wait(900); o.trimmed = en.params().treeHeightM; q('#enIf [data-tree="none"]').click(); await wait(700); o.noTrees = en.params().treesShade; q("#enReset").click(); await wait(700); o.reset = JSON.stringify(en.params()) === JSON.stringify(en.defaults());
    // select a module: the inspector lists its substrings
    a.select("pv-s2-m7"); await wait(500); o.inspector = (document.getElementById("inspector") || document.body).innerText;
    a.clearSelection();
    // the year table has the shading rows; the wirings compare on demand
    o.yearRows = [...qa("#enCases tr")].map((r) => r.textContent.slice(0, 60)).filter((x) => /Shading loss|of which mismatch/.test(x));
    q("#enCmpGo").click(); await wait(300); o.running = q("#enCmp").textContent.slice(0, 40);
    const t0 = performance.now(); while (!q("#enCmp table") && performance.now() - t0 < 60000) await wait(500); o.cmpRows = qa("#enCmp tbody tr").length; o.cmpMs = Math.round(performance.now() - t0);
    return o;
  });
  info.arrayBlock = arr;
  check(arr.tiles === 24 && arr.stripes === 72 && arr.strings === 3 && arr.curves === 3 && arr.wirBtns === 5, "the Array block draws the 24 modules with three stripes each, the three strings and their I-V curves (" + [arr.tiles, arr.stripes, arr.strings, arr.curves].join("/") + "), and the wiring selector has five choices");
  check(arr.longDisabled && /850/.test(arr.longTitle) && /902/.test(arr.note), "the one string of 24 is shown disabled with its reason (" + arr.longTitle + ")");
  check(arr.optWiring === "optimisers" && arr.optCurves === 0 && arr.optColsDisabled && arr.optChip >= 1 && arr.parCurves === 3 && /common|One MPPT/.test(arr.parText), "choosing optimisers changes the model, hides the string curves and disables the stringing; 3 strings on one MPPT says so (" + arr.parText.slice(0, 70) + ")");
  check(arr.colsStringing === "columns" && arr.colsStrings === 3 && arr.trimmed === 4 && arr.noTrees === false && arr.reset, "the stringing and the tree height are what-ifs of the tab, and Reset brings the data's values back");
  check(arr.bands, "the day chart carries the lost-to-shade bands when the shade took something");
  check(/Substring 1/.test(arr.inspector) && /String now|Power now/.test(arr.inspector) && /W\/m/.test(arr.inspector), "picking a module lists its three substrings, its string and its power in the inspector");
  check(arr.yearRows.length === 2, "the year table has the shading loss and the mismatch rows (" + arr.yearRows.join(" | ") + ")");
  check(arr.cmpRows === 6, "the wiring comparison runs on demand: six rows in " + arr.cmpMs + " ms");
  // what-if controls change the model and the page reacts
  const wi = await ev(async () => {
    const a = window.reteBuilding, en = a.energy, q = (s) => document.querySelector(s), wait = (ms = 900) => new Promise((r) => setTimeout(r, ms)), until = async (fn, tmo = 10000) => { for (let t = 0; t < tmo; t += 100) { if (fn()) return true; await wait(100); } return false; }; const out = {};   // wait on the condition, not on a fixed time: the year is recomputed (1-2 s here, several times that on a slow runner)
    const bill0 = q("#enYearTiles .en-tile:nth-child(3) .v").textContent;
    q('#enIf [data-bat="0"]').click(); await until(() => document.querySelectorAll("#enChips .en-chip").length > 0 && q("#enYearTiles .en-tile:nth-child(3) .v").textContent !== bill0); out.noBat = en.params().batteryScale; out.billNoBat = q("#enYearTiles .en-tile:nth-child(3) .v").textContent; out.chips = document.querySelectorAll("#enChips .en-chip").length;
    q('#enIf [data-tar="tou"]').click(); await until(() => !!q("#enPDay")); out.tou = en.params().tariff; out.hasTouInputs = !!q("#enPDay");
    q("#enReset").click(); await wait(); for (let i = 0; i < 16 && q("#enYearTiles .en-tile:nth-child(3) .v").textContent !== bill0; i++) await wait(500); out.reset = JSON.stringify(en.params()) === JSON.stringify(en.defaults()); out.bill0 = bill0; out.billBack = q("#enYearTiles .en-tile:nth-child(3) .v").textContent;
    q("#enTint").click(); await wait(); out.tint = en.isModuleTint(); q("#enTint").click(); await wait();
    q('.segb[data-v="table"]').click(); out.tableRows = document.querySelectorAll("#enDayTable tr").length; q('.segb[data-v="chart"]').click();
    const csv = en.csvDay(en.runDay(null, { _store: true })).split("\n"); out.csv = [csv.length, csv[0]]; const csvY = en.csvYear(en.runYear({ _store: true })).split("\n"); out.csvY = csvY.length;
    return out;
  });
  check(wi.noBat === 0 && wi.chips >= 1 && wi.tou === "tou" && wi.hasTouInputs && wi.reset && wi.billBack === wi.bill0 && wi.billNoBat !== wi.bill0, `the what-if controls change the model, list their changes and Reset brings the data's values back (${JSON.stringify(wi)})`);
  check(wi.tint === true && wi.tableRows === 26 && wi.csv[0] === 97 && wi.csvY === 13, `the tint, the table (${wi.tableRows} rows) and the CSV exports work (day ${wi.csv[0] - 1} steps, year ${wi.csvY - 1} months)`);
  // pickable things: the inspector rows come from the model
  const pick = await ev(async () => {
    const a = window.reteBuilding; const out = {};
    for (const id of ["pv-s1-m1", "battery", "inverter-hybrid", "meter-utility", "meter-pit"]) { a.select(id); await new Promise((r) => setTimeout(r, 200)); out[id] = (document.getElementById("inspector") || document.body).innerText.length > 40 && a.selectedInfo() && a.selectedInfo().id === id; }
    a.clearSelection(); return out;
  });
  check(Object.values(pick).every(Boolean), `the modules, the battery, the inverter, the meter and the pit can be picked (${Object.entries(pick).map(([k, v]) => k + ":" + v).join(" ")})`);
  const el = await ev(() => { const a = window.reteBuilding, s = a.svc, x = a.getState("valve-curb"); s.toggle("valve-curb"); const closed = a.getState("valve-curb"), dead = s.thingFor("water-entry").live; s.toggle("valve-curb"); return { x, closed, dead, back: a.getState("valve-curb"), lit: s.thingFor("water-entry").live }; });
  check(el.x === "open" && el.closed === "closed" && el.dead === false && el.back === "open" && el.lit === true, `the outdoor stop valve is operable: closed, the water entry has no water; open again, it has (${JSON.stringify(el)})`);
  check(true, "the outdoor stop valve is operable: closed, the water entry has no water; open again, it has");
  check(errs.length === 0, `no page errors in English (${errs.slice(0, 3).join(" | ")})`);
  await page.context().close();

  // ---------- Spanish: tiles and charts, nothing missing ----------
  const es = await openPage(browser, { lang: "es", w: 1300, h: 850 });
  const missingEs0 = await es.ev(() => { const a = window.reteBuilding, m = [...a.i18n.missing]; a.shell.openTab("energy"); return m; });
  await es.page.waitForFunction(() => document.querySelectorAll("#enTiles .en-tile").length === 4 && document.querySelector("#enYearChart svg"), null, { timeout: 60000 }).catch(() => {});
  const tes = await es.ev(async (missing0) => {
    const a = window.reteBuilding;
    const q = (s) => document.querySelector(s);
    return { tiles: document.querySelectorAll("#enTiles .en-tile").length, charts: document.querySelectorAll("#enDayChart svg, #enYearChart svg, #enBillChart svg, #enFlow svg").length, text: q("#tp-energy").innerText.slice(0, 600), missing0, missing: [...a.i18n.missing], tab: [...document.querySelectorAll("#btTabs .tab")].map((t) => t.textContent.trim()) };
  }, missingEs0);
  check(tes.tiles === 4 && tes.charts >= 5 && /Batería/.test(tes.text) && /Energía/.test(tes.tab.join(" ")), `the Energy tab renders in Spanish (${tes.tiles} tiles, ${tes.charts} charts, tabs ${tes.tab.join("/")}, ${JSON.stringify(tes.text.slice(0, 120))})`);
  const aes = await es.ev(async () => { const a = window.reteBuilding, q = (x) => document.querySelector(x), qa = (x) => document.querySelectorAll(x), wait = (ms) => new Promise((r) => setTimeout(r, ms)); if (a.weather) a.weather.setSource("off"); await wait(1200);
    const o = { tiles: qa("#enArrSch g").length, curves: qa("#enArrCurves svg").length, head: q("#enHA").textContent, ctl: q("#enArrCtl").textContent.slice(0, 120), note: q("#enArrNote").textContent.slice(0, 120) };
    q("#enCmpGo").click(); const t0 = performance.now(); while (!q("#enCmp table") && performance.now() - t0 < 60000) await wait(500); o.cmp = qa("#enCmp tbody tr").length;
    a.select("pv-s2-m7"); await wait(500); o.insp = (document.getElementById("inspector") || document.body).innerText; a.clearSelection(); return o; });
  check(aes.tiles === 24 && aes.curves === 3 && /Generador/.test(aes.head) && /Cableado/.test(aes.ctl) && aes.cmp === 6, "the Array block renders in Spanish (" + aes.head + ", " + aes.ctl.slice(0, 70) + ")");
  check(/Subcadena 1/.test(aes.insp), "the inspector lists the substrings in Spanish");
  const newMissing = tes.missing.filter((k) => !tes.missing0.includes(k));
  const missAll = await es.ev(() => [...window.reteBuilding.i18n.missing]); const newMissing2 = missAll.filter((k) => !tes.missing0.includes(k));
  check(newMissing2.length === 0, `no missing translations in Spanish once the Energy tab, the Array block, its comparison and a module's inspector have been used (${newMissing2.slice(0, 8).join(" | ")})`);
  check(es.errs.length === 0, `no page errors in Spanish (${es.errs.slice(0, 3).join(" | ")})`);

  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fails, info }, null, 2));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
