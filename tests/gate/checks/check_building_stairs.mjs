// The guards and the stair of the FZK-Haus viewer (docs/building/railings.js, stair-walk.js, walk.js).
//   Railings: the two gallery guards (IfcRailing) and the balustrade of the spiral stair are drawn from the IFC geometry and written into the IFC element's own
//   proxy mesh, so the element keeps its guid and its one pickable and no draw call is added. Measured on the geometry the page draws: a handrail 4 to 5 cm, a guard
//   at least 0.9 m high, newel posts at the ends, vertical balusters with at most 12 cm clear between any two neighbours (and the posts), every part along the IFC
//   railing's line; a click on a baluster selects the railing's guid (the stair's balusters: the stair); the counts in the graph are the house's; the diagnostic for
//   coplanar faces finds nothing on the guards; the walker cannot pass either gallery guard.
//   The climb: the path from the stair's own geometry (15 treads, rise and arc from the mesh), the position follows the walking line within 15 cm, the eye never goes
//   down apart from the bob (3 cm), one pulse per tread, steps of the position and the turn bounded per frame (also from an approach at 45 degrees), it ends on the gallery
//   floor standing, the time is the path over the pace; going down mirrors it; S turns back from where you are to where you began; walking into the foot starts it;
//   with "reduce motion" no bob and no pulses; the mouse look still passes check_building_look.mjs (run it too); an idle page renders nothing after the climb.
// Needs FZK_SYSTEMS_DIR (and FZK_LAND_DIR) as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_stairs.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();

// helpers in the page: window.__st
function helpers() {
  const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 8000) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await sleep(20); return !!f(); };
  const key = (k, down = true) => window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { key: k, bubbles: true }));
  const W = () => a.walk.state;
  // frames: one sample per animation frame until cond(climbState) or the time is up
  const rec = (cond, ms = 30000) => new Promise((res) => {
    const out = [], t0 = performance.now();
    const f = () => {
      const c = a.camera.position, st = a.walk.climbState();
      out.push([performance.now(), c.x, c.y, c.z, W().yaw, W().pitch, st.phase, st.sigma, st.pulses, W().storey, st.elapsed || 0]);
      if (cond(st) || performance.now() - t0 > ms) res(out); else requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  });
  window.__st = { a, sleep, until, key, W, rec };
}
// distance from (x, y) to a polyline of [x, y, z]
const dist2 = (p, line) => { let best = 1e9; for (let i = 0; i + 1 < line.length; i++) { const [ax, ay] = line[i], [bx, by] = line[i + 1], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1, t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2)); best = Math.min(best, Math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy))); } return best; };
// what the samples of one climb say
function judge(S, plan, label, up) {
  const R = {}, n = S.length;
  let zmax = -1e9, zmin = 1e9, dip = 0, rise = 0, stepMax = 0, yawMax = 0, offLine = 0, worstStep = 0, worstYaw = 0;
  for (let i = 0; i < n; i++) {
    const [t, x, y, z, yaw] = S[i];
    zmax = Math.max(zmax, z); zmin = Math.min(zmin, z); dip = Math.max(dip, zmax - z); rise = Math.max(rise, z - zmin);
    if (S[i][6] === "stair") offLine = Math.max(offLine, dist2([x, y], plan.line));
    if (i) {
      const dt = S[i][10] - S[i - 1][10], dxy = Math.hypot(x - S[i - 1][1], y - S[i - 1][2]), dz = Math.abs(z - S[i - 1][3]), dy = Math.abs(yaw - S[i - 1][4]);
      worstStep = Math.max(worstStep, dxy / (1.5 * 1.1 * dt + 0.004)); { const q = dy / (6 * dt + 0.004); if (q > worstYaw) { worstYaw = q; R.yawAt = [i, +dt.toFixed(4), +dy.toFixed(4), S[i][6], +S[i][4].toFixed(3), +S[i-1][4].toFixed(3)]; } } stepMax = Math.max(stepMax, dz / (1.5 * 1.2 * dt + 0.004));   // dt: the climb's own clock (frames are capped at 0.1 s)
    }
  }
  // the eye: up the climb never goes down by more than the bob; down it never goes up
  let run = up ? -1e9 : 1e9, worstWrong = 0;
  for (const s of S) { if (up) { run = Math.max(run, s[3]); worstWrong = Math.max(worstWrong, run - s[3]); } else { run = Math.min(run, s[3]); worstWrong = Math.max(worstWrong, s[3] - run); } }
  Object.assign(R, { frames: n, seconds: +((S[n - 1][0] - S[0][0]) / 1000).toFixed(2), wrongWay: +worstWrong.toFixed(4), offLine: +offLine.toFixed(3), stepRatio: +worstStep.toFixed(2), yawRatio: +worstYaw.toFixed(2), vertRatio: +stepMax.toFixed(2), label });
  return R;
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 560 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !/Failed to load resource|GPU stall|WebGL|swiftshader|toNonIndexed/i.test(m.text())) errs.push(m.type() + ": " + m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
  await page.evaluate(helpers);
  const ev = (f, arg) => page.evaluate(f, arg);

  // ---- the elements: one railing per IfcRailing, the stair one, nothing added to the graph or the scene
  const G = await ev(async () => {
    const a = window.reteBuilding, { components } = await import("/building/states.js"), r3 = (x) => +x.toFixed(4);
    const count = (c) => a.graph.nodes.filter((n) => n.c === c).length;
    const out = { rails: count("IfcRailing"), stairs: count("IfcStair"), listed: a.railings.length, meshes: [], floor: a.graph.storeys[1].el, guard: [], stair: null, scene: {} };
    for (const n of a.graph.nodes.filter((q) => q.c === "IfcRailing")) {
      const m = a.meshByGuid.get(n.n), info = m.userData.railing, ax = info.axis, pa = ax === "x" ? "y" : "x", cs = components(m.geometry);
      const vert = cs.filter((c) => c.size.z > 0.5 && Math.max(c.size.x, c.size.y) < 0.08).sort((p, q) => p.box.min[ax] - q.box.min[ax]);
      let worst = 0; for (let i = 0; i + 1 < vert.length; i++) worst = Math.max(worst, vert[i + 1].box.min[ax] - vert[i].box.max[ax]);
      const L = info.to - info.from, hand = cs.find((c) => c.size[ax] > L * 0.9 && c.size.z > 0.04 && c.size.z < 0.05 && c.box.min.z > info.footZ + 0.5), bottom = cs.find((c) => c.size[ax] > L * 0.8 && c.size.z > 0.035 && c.size.z < 0.045 && c.box.min.z < info.footZ + 0.2);
      const along = cs.every((c) => Math.abs(c.center[pa] - info.across) < 0.05 && c.box.min[ax] > info.from - 0.02 && c.box.max[ax] < info.to + 0.02 && c.box.min.z > info.footZ - 0.01 && c.box.max.z < info.topZ + 0.01);
      const slim = vert.filter((c) => c.size.z > 0.7 && Math.max(c.size.x, c.size.y) < 0.03).length, posts = vert.filter((c) => Math.max(c.size.x, c.size.y) >= 0.035).length;
      const first = vert[0], last = vert[vert.length - 1];
      out.guard.push({ guid: n.n, len: r3(L), bars: slim, posts, worstClear: r3(worst), handrail: hand ? { thick: r3(hand.size[pa]), high: r3(hand.size.z), top: r3(hand.box.max.z - info.footZ) } : null, bottom: !!bottom,
        newels: !!(first && last && first.size[ax] >= 0.055 && last.size[ax] >= 0.055 && first.box.min[ax] < info.from + 0.01 && last.box.max[ax] > info.to - 0.01), along, tris: m.geometry.attributes.position.count / 3, proxy: m.material.visible === false, els: !!(m.userData.els && m.userData.els[0]) });
    }
    // the stair's balustrade
    const sn = a.graph.nodes.find((q) => q.c === "IfcStair"), sm = a.meshByGuid.get(sn.n), sp = sm.userData.stair, cs = components(sm.geometry);
    const treads = cs.filter((c) => c.size.z > 0.03 && c.size.z < 0.12 && Math.max(c.size.x, c.size.y) > 0.3);
    const col = cs.filter((c) => c.size.z > 1.5 && Math.max(c.size.x, c.size.y) < 0.4 && c.tris.length > 50 && Math.abs(c.center.x - sp.cx) < 0.05)[0];
    const bars = cs.filter((c) => c.size.z > 0.5 && Math.max(c.size.x, c.size.y) < 0.1 && c !== col).map((c) => ({ th: Math.atan2(c.center.y - sp.cy, c.center.x - sp.cx), w: Math.max(c.size.x, c.size.y), h: c.size.z, top: c.box.max.z, foot: c.box.min.z, c }));
    const rel = (t) => { const d = sp.dir * (t - sp.aS); return ((d % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); };
    bars.sort((p, q) => rel(p.th) - rel(q.th));
    let sw = 0; for (let i = 0; i + 1 < bars.length; i++) sw = Math.max(sw, (rel(bars[i + 1].th) - rel(bars[i].th)) * sp.rBalusters - (bars[i].w + bars[i + 1].w) / 2);
    const hand = cs.find((c) => c.tris.length > 500 && c.size.z > 2), tread0 = treads.map((c) => c.box.max.z).sort((p, q) => p - q);
    const slimS = bars.filter((b) => b.w < 0.045);
    // a guard height at every baluster: the handrail's top above the tread it stands on is at least 0.9 m (the baluster plus the 4.5 cm of the rail)
    const hs = slimS.map((b) => b.h + 0.045);
    out.stair = { treads: treads.length, rise: r3((tread0[tread0.length - 1] - tread0[0]) / (tread0.length - 1)), column: !!col, bars: slimS.length, newels: bars.filter((b) => b.w >= 0.045).length, worstClear: r3(sw), handrail: hand ? { tris: hand.tris.length, top: r3(hand.box.max.z) } : null,
      minGuard: r3(Math.min(...hs)), stairRail: a.stairRail, tris: sm.geometry.attributes.position.count / 3, proxy: sm.material.visible === false, spec: { treads: sp.treads, rise: sp.rise, rOut: sp.rOut, delta: sp.delta } };
    // nothing added to the scene: the meshes that carry the guid of a guard or the stair are the proxies, one each, and are not drawn (the batches draw them)
    const guids = new Set([...a.graph.nodes.filter((q) => q.c === "IfcRailing" || q.c === "IfcStair").map((q) => q.n)]);
    out.scene.meshes = []; a.scene.traverse((o) => { if (o.isMesh && o.userData.guid && guids.has(o.userData.guid)) out.scene.meshes.push([o.userData.guid, o.material.visible]); });
    out.scene.n = out.scene.meshes.length; out.scene.drawn = out.scene.meshes.filter((q) => q[1] !== false).length;
    return out;
  });
  check(G.rails === 2 && G.stairs === 1 && G.listed === 2, "the house has 2 IfcRailing and 1 IfcStair, one railing entry each: " + JSON.stringify([G.rails, G.stairs, G.listed]));
  check(G.scene.n === 3 && G.scene.drawn === 0, "the guards add no mesh to the scene (their parts are in the proxies of the IFC elements, drawn by the batches): " + JSON.stringify(G.scene));
  for (const g of G.guard) {
    check(g.proxy && g.els, "a gallery guard is the IFC element's own proxy, drawn from its batch range: " + JSON.stringify(g));
    check(g.handrail && g.handrail.thick >= 0.04 && g.handrail.thick <= 0.05 && g.handrail.top >= 0.9, "a gallery guard has a handrail of 4 to 5 cm, at least 0.9 m above the floor: " + JSON.stringify(g));
    check(g.bottom && g.newels && g.posts >= 3 && g.bars >= 8, "a gallery guard has newels at both ends, posts, a bottom rail and balusters: " + JSON.stringify(g));
    check(g.worstClear <= 0.12 && g.worstClear > 0, "a gallery guard has at most 12 cm clear between neighbours (balusters and posts): " + g.worstClear);
    check(g.along, "every part of a gallery guard lies along the IFC railing's line: " + g.guid);
  }
  const S0 = G.stair;
  check(S0.treads === 15 && S0.column && S0.spec.treads === 15 && S0.proxy, "the stair keeps its 15 treads and its column: " + JSON.stringify([S0.treads, S0.column, S0.spec]));
  check(S0.handrail && S0.handrail.tris > 500 && S0.newels >= 2 && S0.bars >= 20, "the stair has a handrail along the helix, newel posts and balusters: " + JSON.stringify(S0));
  check(S0.worstClear > 0 && S0.worstClear <= 0.12 && S0.minGuard >= 0.9, "the stair's balusters have at most 12 cm clear and the guard is at least 0.9 m: " + JSON.stringify([S0.worstClear, S0.minGuard]));

  // ---- picking: a click on a baluster selects the railing / the stair (orbit view, from inside)
  const P = await ev(async () => {
    const a = window.reteBuilding, { components } = await import("/building/states.js"), out = [];
    a.controls.enabled = true;
    const cv = a.renderer.domElement.getBoundingClientRect(), V = a.camera.position.constructor;
    const shoot = (eye, at) => { a.camera.position.set(...eye); a.controls.target.set(...at); a.controls.update(); a.camera.updateMatrixWorld(true); a.renderNow(); const p = new V(...at).project(a.camera); return { x: cv.left + (p.x + 1) / 2 * cv.width, y: cv.top + (1 - p.y) / 2 * cv.height, inView: Math.abs(p.x) < 0.9 && Math.abs(p.y) < 0.9 && p.z < 1 }; };
    const rail = a.graph.nodes.filter((q) => q.c === "IfcRailing");
    for (const n of rail) {
      const m = a.meshByGuid.get(n.n), info = m.userData.railing, ax = info.axis, bar = components(m.geometry).filter((c) => c.size.z > 0.7 && Math.max(c.size.x, c.size.y) < 0.03)[ax === "x" ? 20 : 3], at = [bar.center.x, bar.center.y, bar.center.z];
      const eye = ax === "x" ? [bar.center.x, bar.center.y - 1.6, 3.9] : [bar.center.x + 1.6, bar.center.y, 3.9];
      const s = shoot(eye, at); out.push({ guid: n.n, want: n.n, ...s, hit: s.inView ? a.pickAt(s.x, s.y) : null });
    }
    const sn = a.graph.nodes.find((q) => q.c === "IfcStair"), sm = a.meshByGuid.get(sn.n), sp = sm.userData.stair;
    const bar = components(sm.geometry).filter((c) => c.size.z > 0.5 && Math.max(c.size.x, c.size.y) < 0.045).map((c) => ({ c, d: Math.atan2(c.center.y - sp.cy, c.center.x - sp.cx) })).sort((p, q) => Math.abs(p.d + 1.2) - Math.abs(q.d + 1.2))[0].c;
    const s = shoot([5.2, 1.6, 1.6], [bar.center.x, bar.center.y, bar.center.z]); out.push({ guid: sn.n, want: sn.n, ...s, hit: s.inView ? a.pickAt(s.x, s.y) : null });
    return out;
  });
  for (const p of P) check(p.inView && p.hit && p.hit.id === p.want, "a click on a baluster selects its element (" + p.want + "): " + JSON.stringify(p));
  await ev(() => { const a = window.reteBuilding; a.camera.position.set(-6, -9, 7); a.controls.target.set(6, 5, 1.5); a.controls.update(); });

  // ---- z-fighting on the guards, and the two kinds of view that must still draw them
  const Z = await ev(async () => {
    const a = window.reteBuilding; a.setVisibility({ classes: ["Wall", "Slab", "Window", "Door", "Stair", "Railing", "Beam", "Member"], storeys: [0, 1], roof: true });
    const r = await a.findCoplanar(); const mine = r.unhandled.filter((g) => /Railing|Stair/.test(g.pair));
    return { unhandled: r.unhandled.length, mine: mine.slice(0, 4).map((g) => g.pair + " " + g.area + " at " + g.at.join(",")) };
  });
  check(Z.mine.length === 0, "no coplanar faces on the railings or the stair: " + JSON.stringify(Z));
  const M = await ev(async () => {
    const a = window.reteBuilding, out = {};
    const calls = () => { a.renderNow(); return a.renderer.info.render.calls; };
    const nodes = a.graph.nodes.filter((q) => q.c === "IfcRailing" || q.c === "IfcStair").map((q) => q.n);
    out.base = calls();
    a.select(nodes[0]); out.sel = !!a.selectedInfo(); a.clearSelection();
    out.cls = (() => { a.setColourMode && a.setColourMode("class"); const c = calls(); a.setColourMode && a.setColourMode("realistic"); return c; })();
    out.callsSame = Math.abs(out.cls - out.base) < 40;
    return out;
  });
  check(M.sel, "a railing can be selected by its guid: " + JSON.stringify(M));

  // ---- the walker: the gallery guards stop it, the stair's mouths are free
  const C = await ev(async () => {
    const { a, sleep, key, W } = window.__st; await a.loadWalk(); a.walk.enter({ x: 9.5, y: 3.3, storey: 1, yaw: 0, lock: false }); await sleep(150);
    const out = {}, hold = async (k, ms) => { key(k); await sleep(ms); key(k, false); await sleep(60); };
    a.walk.teleport(9.5, 3.3, { storey: 1, yaw: 0 }); await hold("w", 1500); out.northY = +W().y.toFixed(2); out.northStorey = W().storey;   // rail 2 along y = 4.05
    a.walk.teleport(6.5, 2.3, { storey: 1, yaw: -Math.PI / 2 }); await hold("w", 1500); out.westX = +W().x.toFixed(2);   // rail 1 along x = 7.37
    a.walk.teleport(9.5, 3.3, { storey: 1, yaw: 0 }); out.free = !a.walk.blocked(6.7, 3.9, 1, 1.7);
    const up = a.walk.stairPlan(true), dn = a.walk.stairPlan(false);
    out.exitUp = up && !a.walk.blocked(up.exit.x, up.exit.y, 1, 1.7); out.exitDown = dn && !a.walk.blocked(dn.exit.x, dn.exit.y, 0, 1.7);
    a.walk.teleport(5.9, 2.0, { storey: 0, yaw: -0.9 });
    return out;
  });
  check(C.northY < 3.9 - 0.2 && C.northStorey === 1, "the walker cannot pass the guard along the gallery's north edge: " + JSON.stringify(C));
  check(C.westX < 7.3 - 0.2, "the walker cannot pass the guard along the stair opening: " + JSON.stringify(C));
  check(C.exitUp && C.exitDown, "the stair's exit spots are free (up and down): " + JSON.stringify(C));

  // ---- the plan of the climb
  const PL = await ev(async () => {
    const { a } = window.__st, up = a.walk.stairPlan(true), dn = a.walk.stairPlan(false);
    return { up: { ...up, line: up.line.length }, dn: { ...dn, line: dn.line.length }, line: up.line };
  });
  check(PL.up.treads === S0.treads && PL.up.treads === 15, "the plan has the treads of the mesh: " + PL.up.treads + " vs " + S0.treads);
  check(Math.abs(PL.up.rise - S0.rise) < 0.002 && PL.up.pace === 0.55, "the rise is the mesh's and the pace 0.55 m/s: " + JSON.stringify([PL.up.rise, S0.rise, PL.up.pace]));
  check(Math.abs(PL.up.coreSeconds - PL.up.coreLength / PL.up.pace) < 0.02 && PL.up.duration > PL.up.coreSeconds && PL.up.duration < PL.up.coreSeconds + 5, "the time on the stair is the path over the pace: " + JSON.stringify([PL.up.coreSeconds, PL.up.coreLength, PL.up.duration]));
  check(Math.abs(PL.up.coreSeconds - PL.dn.coreSeconds) < 1e-6 && PL.dn.up === false, "going down is the same path (same time on the stair): " + JSON.stringify([PL.up.coreSeconds, PL.dn.coreSeconds]));

  // ---- walking into the stair's foot starts the climb, S turns back: from where you began to where you began
  const T = await ev(async () => {
    const { a, sleep, key, W, until, rec } = window.__st, out = {};
    a.walk.setStairsAuto(true);   // the scripted climb on walking into the foot is the "Stairs: climb automatically" setting (off by default: the stair is walked by hand, check_building_stairwalk.mjs)
    a.walk.teleport(5.9, 2.0, { storey: 0, yaw: -0.9 }); W().cr = 0; await sleep(100);
    let p0 = { x: W().x, y: W().y, yaw: W().yaw };
    key("w"); out.started = await until(() => { if (!W().climbing) p0 = { x: W().x, y: W().y, yaw: W().yaw }; return W().climbing; }, 8000); key("w", false);
    const SA = rec((st) => st.active && st.sigma > 2.2, 15000);
    await SA; const mid = a.walk.climbState(); out.mid = { sigma: mid.sigma, trip: mid.trip };
    key("s"); await sleep(500); key("s", false);
    const SB = await rec((st) => st.done, 20000);
    const st = a.walk.climbState(); out.from = st.from; out.end = { done: st.done, cancelled: st.cancelled, reversed: st.reversed, x: +W().x.toFixed(3), y: +W().y.toFixed(3), storey: W().storey, climbing: W().climbing };
    out.p0 = p0; out.zTop = SB.reduce((m, s) => Math.max(m, s[3]), 0); out.zEnd = a.walk.info().z;
    return out;
  });
  await ev(() => window.reteBuilding.walk.setStairsAuto(false));
  check(T.started, "walking into the foot of the stair (W held) starts the climb: " + JSON.stringify(T));
  check(T.end.cancelled && T.end.reversed >= 1 && T.end.storey === 0 && !T.end.climbing && Math.hypot(T.end.x - T.from.x, T.end.y - T.from.y) < 0.02, "S during the climb returns to where it began, on the ground floor: " + JSON.stringify(T));
  check(T.zTop > T.zEnd + 0.3 && Math.abs(T.zEnd - 1.65 - 0.001) < 0.03, "the eye went up the stair and came back down standing: " + JSON.stringify([T.zTop, T.zEnd]));

  // ---- up from an approach at 45 degrees (the whole climb), then down again from the gallery
  const runTrip = async (label, up) => {
    const R = await ev(async (up) => {
      const { a, sleep, until, rec } = window.__st, W = window.__st.W;
      const plan = a.walk.stairPlan(up); const t0 = performance.now(), ok = a.walk.climb({ up });
      const S = await rec((st) => st.done, 40000), st = a.walk.climbState();
      await sleep(120);
      return { ok, plan: { ...plan, line: undefined }, line: plan.line, S, st, end: { storey: W().storey, x: W().x, y: W().y, z: a.walk.info().z, cr: W().cr, climbing: W().climbing, blocked: a.walk.blocked(W().x, W().y, W().storey, 1.7) }, wall: performance.now() - t0 };
    }, up);
    return R;
  };
  await ev(() => { const { a, W } = window.__st; a.walk.teleport(5.6, 1.8, { storey: 0, yaw: 0.4 }); });   // 45 degrees off the foot's axis, looking elsewhere
  const U = await runTrip("up", true);
  check(U.ok, "the climb starts from the E key's path (app.walk.climb): " + JSON.stringify(U.plan));
  const JU = judge(U.S, { line: U.line }, "up", true);
  check(JU.wrongWay <= 0.03, "up: the eye never goes down by more than the bob: " + JSON.stringify(JU));
  check(JU.offLine <= 0.15, "up: the position follows the stair's walking line within 15 cm: " + JSON.stringify(JU));
  check(JU.stepRatio <= 1 && JU.yawRatio <= 1 && JU.vertRatio <= 1, "up: the position, the height and the turn change by bounded amounts per frame (no snap): " + JSON.stringify(JU));
  check(U.st.pulses === U.plan.treads && U.st.done && !U.st.cancelled, "up: one pulse per tread: " + JSON.stringify(U.st));
  check(Math.abs(U.st.elapsed - U.plan.duration) < 0.25 * U.plan.duration, "up: the time is the path over the pace: " + JSON.stringify([U.st.elapsed, U.plan.duration]));
  check(U.end.storey === 1 && Math.abs(U.end.z - (2.701 + 1.65)) < 0.03 && U.end.cr === 0 && !U.end.blocked && !U.end.climbing, "up: it ends on the gallery floor, standing, in a free spot: " + JSON.stringify(U.end));
  const D = await runTrip("down", false);
  const JD = judge(D.S, { line: D.line }, "down", false);
  check(D.ok && D.st.done && D.st.trip === "down", "down: the climb starts on the gallery: " + JSON.stringify(D.st));
  check(JD.wrongWay <= 0.03 && JD.offLine <= 0.15 && JD.stepRatio <= 1 && JD.yawRatio <= 1 && JD.vertRatio <= 1, "down: the same path backwards, no snap: " + JSON.stringify(JD));
  check(D.st.pulses === D.plan.treads, "down: one pulse per tread: " + JSON.stringify(D.st));
  check(D.end.storey === 0 && Math.abs(D.end.z - (0.001 + 1.65)) < 0.03 && !D.end.blocked && !D.end.climbing, "down: it ends on the ground floor, standing: " + JSON.stringify(D.end));
  // the bob is there: on the way up the eye height is not a straight line (the largest departure from the straight slope is a couple of centimetres at least)
  const zs = U.S.filter((s) => s[6] === "stair").map((s) => s[3]);
  let dev = 0; if (zs.length > 10) { const z0 = zs[0], z1 = zs[zs.length - 1]; zs.forEach((z, i) => { dev = Math.max(dev, Math.abs(z - (z0 + (z1 - z0) * i / (zs.length - 1)))); }); }
  check(dev > 0.01, "up: the eye rises step by step, not along a straight ramp: " + dev.toFixed(3));

  // ---- reduced motion: no bob, no pulses, the eye on a straight slope
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ev(() => { const { a } = window.__st; a.walk.teleport(5.9, 2.0, { storey: 0, yaw: -0.9 }); });
  const RM = await ev(async () => {
    const { a, sleep, key, W, rec } = window.__st, plan = a.walk.stairPlan(true);
    a.walk.climb({ up: true });
    const S = await rec((st) => st.active && st.sigma > 2.5, 15000); const st = a.walk.climbState();
    key("s"); await sleep(500); key("s", false); await rec((s) => s.done, 20000);
    const zs = S.filter((q) => q[6] === "stair").map((q) => q[3]); let back = 0, run = -1e9; for (const z of zs) { run = Math.max(run, z); back = Math.max(back, run - z); }
    return { reduced: plan.reduced, pulses: st.pulses, back: +back.toFixed(4), done: a.walk.climbState().done, climbing: W().climbing };
  });
  check(RM.reduced && RM.pulses === 0 && RM.back < 0.003 && RM.done && !RM.climbing, "reduced motion: no pulses and no bob, a straight eased slope: " + JSON.stringify(RM));
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // ---- an idle page renders nothing after the climb
  const idle = await ev(async () => { const { a, sleep } = window.__st; a.walk.leave(); let last = a.frameCount, quiet = 0; for (let i = 0; i < 40 && quiet < 1000; i++) { await sleep(250); if (a.frameCount === last) quiet += 250; else { quiet = 0; last = a.frameCount; } } const c0 = a.frameCount; await sleep(1500); return a.frameCount - c0; });
  // when it fails, the render debug of the page (scene.js app.renderDebug) says what asked for the frames
  const causes = idle === 0 ? null : await ev(async () => { const { a, sleep } = window.__st; const P = () => ({ cam: a.camera.position.toArray().map((v) => +v.toFixed(5)), tgt: a.controls.target.toArray().map((v) => +v.toFixed(5)), mode: a.mode, enabled: a.controls.enabled, walk: a.walk.info().active }); const p0 = P(); a.renderDebug.clear(); a.renderDebug.enable(); await sleep(1500); const f = a.renderDebug.frames(); a.renderDebug.disable(); return [JSON.stringify({ before: p0, after: P() })].concat(f.slice(-4).map((x) => JSON.stringify(x).slice(0, 400))); });   // the camera and the orbit target before and after: does something keep moving them?
  check(idle === 0, "an idle page renders nothing after the climb: " + idle + " frames" + (causes ? "; asked for by: " + causes.join(" || ") : ""));
  check(errs.length === 0, "no page errors: " + JSON.stringify(errs.slice(0, 4)));

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes: { guards: G.guard, stair: { treads: S0.treads, bars: S0.bars, newels: S0.newels, worstClear: S0.worstClear, minGuard: S0.minGuard }, plan: { duration: PL.up.duration, core: PL.up.coreSeconds, length: PL.up.length, stepSeconds: PL.up.stepSeconds }, up: JU, down: JD, pulses: [U.st.pulses, D.st.pulses], dev: +dev.toFixed(3), reduced: RM, picks: P.map((p) => p.hit && p.hit.id) } }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
