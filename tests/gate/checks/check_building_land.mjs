// The land layer of the FZK-Haus viewer (docs/building/land.js, land-view.js, land-trees.js, land-ui.js; data fzk-haus-land-2026-11-30.json, CONTRACT.md next to it):
// the terrain mesh against the recipe, the pads, no lawn over the pool or in the house, everything standing on the ground, the walker's eye along a walk across the hollow, the covers and
// soils by pick, the 8 trees and 26 shrubs at the data's places and sizes (and the pre-land layout), the root volumes, the conflict click, the years slider, the phenology dates on both weather
// sources against the contract, the crowns in January and July, the shading interface, the page without the land file, an idle page, Spanish and German.
// Reads the published data, or the local folders of FZK_SYSTEMS_DIR, FZK_WEATHER_DIR and FZK_LAND_DIR; two comparisons need the land folder (its reference/ and raw/, not published)
// and are listed in notes.notRun without it. Usage: node check_building_land.mjs
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, LAND_DIR, readLandJson } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const require = createRequire(import.meta.url);

async function openPage(browser, lang, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page, opts);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const addDays = (md, d) => new Date(Date.UTC(2025, +md.slice(0, 2) - 1, +md.slice(3, 5) + d)).toISOString().slice(5, 10);
const dayDiff = (a, b) => Math.abs((Date.UTC(2025, +a.slice(0, 2) - 1, +a.slice(3, 5)) - Date.UTC(2025, +b.slice(0, 2) - 1, +b.slice(3, 5))) / 864e5);

const main = async () => {
  // the land JSON: the local folder, else the published file (it used to skip without FZK_LAND_DIR, which the gate counts as a failure). Two files of the land folder are not
  // published: reference/terrain-h.js (the contract's terrain formula, an implementation apart from the page's) and raw/page-layout.json (the tree layout before the land layer);
  // without FZK_LAND_DIR the mesh is compared with app.land.h instead of the formula, and both comparisons that need them are listed in notes.notRun
  const J = await readLandJson();
  const refH = LAND_DIR ? require(`${LAND_DIR}/reference/terrain-h.js`).h : null, R = J.terrain.recipe;
  if (!LAND_DIR) notes.notRun = ["app.land.h against the reference formula of the land contract (reference/terrain-h.js is not published)", "the tree layout against the one captured before the land layer (raw/page-layout.json is not published)"];
  // the page holds the ground at the pad level out to 3.5 m from the footprint (the data's apron is 1.5 m) and blends to the data's relief over 3 m: a correction the data should take over
  const hr = J.terrain.flatThings.find((q) => q.id === "house").rect, FL = [hr[0] - 2, hr[1] - 2, hr[2] + 2, hr[3] + 2];
  const cosw = (d, b) => (d <= 0 ? 1 : d >= b ? 0 : 0.5 * (1 + Math.cos(Math.PI * d / b)));
  const sdr = (x, y, r) => { const qx = Math.abs(x - (r[0] + r[2]) / 2) - (r[2] - r[0]) / 2, qy = Math.abs(y - (r[1] + r[3]) / 2) - (r[3] - r[1]) / 2; return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0); };
  const H = (x, y) => { const z = refH(R, x, y), w = cosw(sdr(x, y, FL), 3); return z + w * (-0.3 - z); };
  const layout0 = LAND_DIR ? JSON.parse(await readFile(`${LAND_DIR}/raw/page-layout.json`, "utf8")) : null;
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await openPage(browser);
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-01", time: 13 }); });

  // ---- 1. the layer is there
  const st = await ev(() => { const A = window.reteBuilding; return { land: !!A.land, info: A.land && A.land.info(), adopted: Object.keys(A.land.adopted()).length, unmatched: A.land.unmatched(), plants: A.land.plants().length, api: ["h", "covers", "soilAt", "trees", "setYears", "phenology", "set"].filter((k) => typeof A.land[k] !== "function") }; });
  check(st.land && st.api.length === 0, "app.land has h, covers, soilAt, trees, setYears, phenology and set: " + JSON.stringify(st.api));
  check(st.plants === 34 && st.adopted === 34 && st.unmatched.length === 0, "34 plants of the data, every one is an instance the page draws: " + JSON.stringify({ n: st.plants, adopted: st.adopted, un: st.unmatched }));
  notes.terrain = st.info && { vertices: st.info.terrainVertices, triangles: st.info.terrainTriangles };

  // ---- 2. the terrain mesh against the recipe (2 cm), flat pads at -0.30
  const pts = []; for (let x = -12; x <= 26; x += 3.5) for (let y = -10; y <= 22; y += 3.5) pts.push([x, y]);
  for (const [x, y] of [[9, -7], [6, 5], [-1, 5], [2, 11.5], [13, 4], [1.4, -7.5], [19.5, 13], [23, -5]]) pts.push([x, y]);
  const mesh = await ev(async (pts) => {
    const A = window.reteBuilding, T = await import("three"), g = A.scene.getObjectByName("sceneryGround"), rc = new T.Raycaster(); A.renderNow();
    const out = [], c = new T.Vector3(), M = g.matrixWorld;
    for (const [x, y] of pts) { rc.set(c.set(x, y, 20).clone(), new T.Vector3(0, 0, -1)); const hits = []; T.Mesh.prototype.raycast.call(g, rc, hits); out.push([x, y, hits.length ? hits[0].point.z : null, A.land.h(x, y)]); }
    return { out, flat: g.position.z, land: g.userData.land };
  }, pts);
  const dev = mesh.out.map(([x, y, zm, zh]) => (zm == null ? 9 : Math.abs(zm - (refH ? H(x, y) : zh)))), devApi = refH ? mesh.out.map(([x, y, , zh]) => Math.abs(zh - H(x, y))) : null;
  notes.meshMaxDevCm = +(Math.max(...dev) * 100).toFixed(2); if (devApi) notes.apiMaxDevMm = +(Math.max(...devApi) * 1000).toFixed(3);
  if (devApi) check(Math.max(...devApi) < 0.0005, "app.land.h equals the recipe (0.5 mm): " + Math.max(...devApi));
  check(Math.max(...dev) <= 0.02, "the terrain mesh equals the recipe at the sample points (2 cm)" + (refH ? "" : ", through app.land.h (the reference formula needs FZK_LAND_DIR)") + ": max " + (Math.max(...dev) * 100).toFixed(2) + " cm");
  const padAt = (x, y) => mesh.out.find((o) => o[0] === x && o[1] === y);
  check(near(padAt(6, 5)[2], -0.3, 0.012) && near(padAt(9, -7)[2], -0.3, 0.012) && near(padAt(-1, 5)[2], -0.3, 0.02), "the mesh is -0.30 at the house, its apron and the pool pad: " + JSON.stringify([padAt(6, 5), padAt(9, -7), padAt(-1, 5)]));
  const hmax = Math.max(...mesh.out.map((o) => o[2])), hmin = Math.min(...mesh.out.map((o) => o[2]));
  check(hmax - hmin > 0.3 && hmax - hmin < 1, "the garden is not flat: relief " + (hmax - hmin).toFixed(2) + " m");

  // ---- 3. no lawn above the pool or inside the house
  const cov = await ev((J) => {
    const A = window.reteBuilding, L = A.land, bad = [];
    const rect = (id, r, step) => { for (let x = r[0]; x <= r[2]; x += step) for (let y = r[1]; y <= r[3]; y += step) { const c = L.coverAt(x, y); if (c && /^(lawn|meadow|verge|bed|mulch|vegetable)$/.test(c.id)) bad.push(id + ":" + x.toFixed(1) + "," + y.toFixed(1) + ":" + c.id); } };
    const f = Object.fromEntries(J.terrain.flatThings.map((q) => [q.id, q.rect]));
    rect("house", [0.3, 0.3, 11.7, 9.7], 0.7); rect("shell", f["pool-shell"], 0.5);
    return { bad: bad.slice(0, 8), n: bad.length, house: L.coverAt(6, 5), pool: L.coverAt(9, -7) };
  }, J);
  check(cov.n === 0, "no lawn, meadow or bed over the pool shell or inside the house: " + JSON.stringify(cov.bad));
  check(cov.house && cov.house.id === "building" && cov.pool && cov.pool.id === "water", "the house is a building and the pool water is water: " + JSON.stringify([cov.house && cov.house.id, cov.pool && cov.pool.id]));
  const poolAbs = await ev(() => { const A = window.reteBuilding; return { patch: !!A.scene.getObjectByName("poolLawn"), kerb: !!A.scene.getObjectByName("poolKerb"), terrace: A.pool && A.pool.view ? A.pool.view.hole() : null }; });
  check(!poolAbs.patch && !poolAbs.kerb, "no sunken terrace patch and kerb at the pool: " + JSON.stringify(poolAbs));

  // ---- 3b. the house on the ground: flat around it, a plinth under the walls, a porch at the doors; nothing page-drawn floats or is buried
  const flatAround = await ev(() => { const L = window.reteBuilding.land; let worst = 0; for (let x = -3.4; x <= 15.4; x += 0.5) for (let y = -3.4; y <= 13.4; y += 0.5) worst = Math.max(worst, Math.abs(L.h(x, y) + 0.3)); return { worst, base: L.houseBase(), doors: window.reteBuilding.scenery_layout.doors.length }; });
  check(flatAround.worst <= 0.01, "the ground within 3.4 m of the footprint is flat at -0.30 to 1 cm: " + flatAround.worst);
  check(flatAround.base.plinth >= 4 && flatAround.base.porches === flatAround.doors && flatAround.base.mesh, "a plinth under the exterior walls and a porch at each door: " + JSON.stringify(flatAround));
  const gaps = await ev(async () => {
  const A = window.reteBuilding, T = await import("three"), b = new T.Box3(), rc = new T.Raycaster(), out = {}, sup = [];
  const top = o => { while (o.parent && o.parent !== A.scene) o = o.parent; return o; };
  const g = A.scene.getObjectByName("sceneryGround"); A.scene.updateMatrixWorld(true);
  const cand = [];
  A.scene.traverse(o => { if (!o.isMesh || !o.visible || !o.geometry || o.isInstancedMesh || o === g) return; const t = top(o); if (/^(ground|skyDome|landscape|land|trench|poolView|scenery)$/.test(t.name) && t.name !== "land") return; if (t.name === "land" && o.name !== "landHouseBase") return; if (o.name === "hit") return; sup.push(o); if (t === A.house && A.nodeByGuid.has(o.userData.guid)) return; if (t === A.house && !/facade/.test(t.name + (o.parent && o.parent.name))) { let p = o, ok = false; while (p) { if (p.name === "facade") ok = true; p = p.parent; } if (!ok) return; } cand.push(o); });
  const down = new T.Vector3(0, 0, -1);
  for (const o of cand) {
    b.setFromObject(o); if (!isFinite(b.min.z) || b.max.x - b.min.x > 8 || b.min.z > 1.2 || b.min.z < -0.8) continue;
    const cx = (b.min.x + b.max.x) / 2, cy = (b.min.y + b.max.y) / 2; let best = A.land.h(cx, cy);
    rc.set(new T.Vector3(cx, cy, b.min.z + 0.003), down); rc.far = 3;
    for (const s of sup) { if (s === o) continue; const bb = new T.Box3().setFromObject(s); if (cx < bb.min.x || cx > bb.max.x || cy < bb.min.y || cy > bb.max.y || bb.max.z > b.min.z + 0.01 || bb.max.z < best) continue; const hs = rc.intersectObject(s, false); if (hs.length && hs[0].point.z > best) best = hs[0].point.z; }
    const gap = b.min.z - best; if (gap > 0.02 || gap < -0.05) { let p = o; const path = []; while (p && p !== A.scene) { path.unshift(p.name || p.type); p = p.parent; } const k = path.slice(0, 3).join("/"); const e = out[k] || (out[k] = { n: 0, gaps: [] }); e.n++; if (e.gaps.length < 4) e.gaps.push(+gap.toFixed(3)); }
  }
  return out;
});
  const bad = Object.entries(gaps).filter(([, v]) => v.gaps.some((g) => g < 0.4));
  check(bad.length === 0, "no page-drawn object floats (2 cm) or is buried (5 cm); only the flower boxes on the wall (0.5 m up) are above the ground: " + JSON.stringify(bad.slice(0, 5)));
  notes.audit = gaps;
  const wallBase = await ev(async () => { const A = window.reteBuilding, T = await import("three"), b = new T.Box3(), m = A.scene.getObjectByName("landHouseBase"); b.setFromObject(m); let wz = 9; A.nodeByGuid.forEach((n, g) => { if (n.c === "IfcWallStandardCase") { const bb = new T.Box3().setFromObject(A.meshByGuid.get(g)); wz = Math.min(wz, bb.min.z); } }); return { baseMin: b.min.z, baseMax: b.max.z, wallMin: wz }; });
  check(near(wallBase.baseMin, -0.32, 0.01) && wallBase.baseMax >= wallBase.wallMin, "the plinth runs from the pad up to the base of the walls (no air under them): " + JSON.stringify(wallBase));
  const pathStones = await ev(() => { const A = window.reteBuilding; if (!A.facade || !A.facade.path) return null; const st = A.facade.path().stones, w = st.map((q) => q.z - A.land.h(q.x, q.y)); return { n: st.length, min: Math.min(...w), max: Math.max(...w) }; });
  check(!pathStones || (pathStones.min > -0.02 && pathStones.max < 0.06), "the façade's stone path follows the ground (stones seated within 2 cm below to 6 cm above its surface): " + JSON.stringify(pathStones));

  // ---- 4. things stand on the ground (3 cm)
  const stand = await ev(() => {
    const A = window.reteBuilding, T = A.camera.position.constructor, out = {}, M = new (A.camera.matrix.constructor)(), p = new T();
    for (const n of ["treeA", "treeB", "bush", "rock", "tuft", "flower", "fence"]) { const im = A.scene.getObjectByName(n); let worst = 0, k = 0; for (let i = 0; i < im.count; i++) { im.getMatrixAt(i, M); p.setFromMatrixPosition(M); const d = Math.abs(p.z - A.land.h(p.x, p.y)); if (d > worst) worst = d; k++; } out[n] = { n: k, worstCm: +(worst * 100).toFixed(2) }; }
    return out;
  });
  check(Object.values(stand).every((o) => o.n > 0 && o.worstCm <= 3), "trees, bushes, rocks, tufts, flowers and the fence stand on the terrain (3 cm): " + JSON.stringify(stand));
  notes.standing = stand;

  // ---- 5. the walker's eye along a walk across the hollow (no jump)
  const walk = await ev(async () => {
    const A = window.reteBuilding; await A.loadWalk(); A.walk.enter({ x: 12, y: 2, yaw: 0.6, storey: 0 }); await new Promise((r) => setTimeout(r, 400));
    const zs = [], exp = [], L = A.land, path = [[14, 0], [19.5, 13.5]]; let maxStep = 0, maxErr = 0;
    for (let i = 0; i <= 120; i++) { const u = i / 120, x = path[0][0] + (path[1][0] - path[0][0]) * u, y = path[0][1] + (path[1][1] - path[0][1]) * u; A.walk.teleport(x, y, { yaw: 0.6, pitch: 0 }); const z = A.camera.position.z; zs.push(z); exp.push(L.h(x, y) + 1.65); }
    for (let i = 1; i < zs.length; i++) maxStep = Math.max(maxStep, Math.abs(zs[i] - zs[i - 1]));
    for (let i = 0; i < zs.length; i++) maxErr = Math.max(maxErr, Math.abs(zs[i] - exp[i]));
    const span = Math.max(...zs) - Math.min(...zs), onPad = (() => { A.walk.teleport(5, 5, { yaw: 0, pitch: 0 }); return A.camera.position.z; })();
    A.walk.leave(); return { maxStep, maxErr, span, onPad, steps: zs.length };
  });
  check(walk.maxErr < 0.01, "the eye is 1.65 m over the terrain along the walk (1 cm): " + JSON.stringify(walk));
  check(walk.maxStep < 0.02 && walk.span > 0.2, "the eye follows the hollow without a jump (steps of 0.5 m under 2 cm, a swing of " + walk.span.toFixed(2) + " m)");
  check(near(walk.onPad, 1.651, 0.01), "on the flat pad of the house the eye is where it always was (1.651): " + walk.onPad);
  notes.walk = { maxStepCm: +(walk.maxStep * 100).toFixed(2), swingM: +walk.span.toFixed(2) };

  // ---- 5b. first person by F: the first time at the gate just inside the fence, facing the door; later where the walker last stood; a page reset forgets it
  const fe = await ev(async () => {
    const A = window.reteBuilding, L = A.scenery_layout; await A.loadWalk(); A.reset("all"); await new Promise((r) => setTimeout(r, 200));
    const info = () => { const w = A.walk.info(); return { x: w.x, y: w.y, yaw: w.yaw, z: w.z }; }, out = {};
    A.walk.enter({}); await new Promise((r) => setTimeout(r, 200)); out.first = info();
    const p1 = L.path[1], p2 = L.path[2], dx = p2[0] - p1[0], dy = p2[1] - p1[1], d2 = dx * dx + dy * dy;
    const t = Math.max(0, Math.min(1, ((out.first.x - p1[0]) * dx + (out.first.y - p1[1]) * dy) / d2));
    out.onPath = Math.hypot(out.first.x - (p1[0] + dx * t), out.first.y - (p1[1] + dy * t)); out.gate = Math.hypot(out.first.x - p2[0], out.first.y - p2[1]);
    const fx = L.front.x - out.first.x, fy = L.front.y - out.first.y, ang = Math.atan2(-fx, fy); let da = Math.abs(out.first.yaw - ang) % (Math.PI * 2); if (da > Math.PI) da = Math.PI * 2 - da; out.faceDeg = da * 180 / Math.PI;
    const ff = await A.walk.findFree(out.first.x, out.first.y, 0); out.free = Math.hypot(ff[0] - out.first.x, ff[1] - out.first.y) < 0.02;
    out.eyeErr = out.first.z - (A.land.h(out.first.x, out.first.y) + 1.65);   // outdoors the eye is 1.65 m over the ground (step-walk.js: the pad is at -0.30, the house floor at 0)
    A.walk.teleport(out.first.x + 4, out.first.y + 0.5, { yaw: 1.1 }); out.moved = info(); A.walk.leave(); await new Promise((r) => setTimeout(r, 1500));
    A.walk.enter({}); await new Promise((r) => setTimeout(r, 200)); out.again = info(); A.walk.leave(); await new Promise((r) => setTimeout(r, 1500));
    A.reset("all"); await new Promise((r) => setTimeout(r, 200)); A.walk.enter({}); await new Promise((r) => setTimeout(r, 200)); out.afterReset = info(); A.walk.leave();
    return out;
  });
  check(fe.onPath < 0.3 && fe.gate > 0.8 && fe.gate < 2.0 && fe.free && fe.faceDeg < 20 && Math.abs(fe.eyeErr) < 0.01, "F the first time: on the path 1-2 m inside the fence at the gate, free, facing the door within 20 deg, eyes at the normal height: " + JSON.stringify(fe.first) + " " + JSON.stringify({ onPath: fe.onPath, gate: fe.gate, face: fe.faceDeg, free: fe.free, eye: fe.eyeErr }));
  check(Math.hypot(fe.again.x - fe.moved.x, fe.again.y - fe.moved.y) < 0.03 && Math.abs(fe.again.yaw - fe.moved.yaw) < 0.03, "F again returns to where the walker last stood: " + JSON.stringify({ moved: fe.moved, again: fe.again }));
  check(Math.hypot(fe.afterReset.x - fe.first.x, fe.afterReset.y - fe.first.y) < 0.03, "after a page reset the next entry is the gate again: " + JSON.stringify(fe.afterReset));

  // ---- 6. covers and soils by pick
  const picks = await ev((J) => {
    const A = window.reteBuilding, L = A.land, out = { bad: [], n: 0 };
    const mid = (P) => { let x = 0, y = 0; for (const q of P) { x += q[0]; y += q[1]; } return [x / P.length, y / P.length]; };
    for (const c of J.covers) { const [x, y] = mid(c.polygons[0]); const r = L.coverAt(x, y); out.n++; if (!r || r.id !== c.id) out.bad.push("cover " + c.id + " -> " + (r && r.id)); }
    for (const s of J.soils) { const [x, y] = mid(s.polygons[0]); const r = L.soilAt(x, y); out.n++; if (!r || r.id !== s.id) out.bad.push("soil " + s.id + " -> " + (r && r.id)); }
    // a 3D pick: the camera looks down at the rain garden, the ray goes through it
    A.camera.position.set(19, 6, 12); A.controls.target.set(19.5, 13, -0.5); A.controls.update(); A.renderNow();
    const v = new (A.camera.position.constructor)(19.5, 13.5, L.h(19.5, 13.5)).project(A.camera), r = A.renderer.domElement.getBoundingClientRect();
    const p = L.pickAt(r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height);
    out.ray = p && { kind: p.kind, cover: p.cover && p.cover.id, soil: p.soil && p.soil.id, label: p.label, dz: p.z - L.h(p.x, p.y) };
    return out;
  }, J);
  check(picks.bad.length === 0, "a point in every cover and soil unit returns it (" + picks.n + " points): " + JSON.stringify(picks.bad));
  check(picks.ray && picks.ray.kind === "ground" && picks.ray.cover === "rain-garden" && /gley/.test(picks.ray.soil) && /m²/.test(picks.ray.label), "a pick of the wet spot says rain garden on gley loam with its area: " + JSON.stringify(picks.ray));

  // ---- 7. the plants: places, sizes, the layout before the land layer
  const pl = await ev((J) => {
    const A = window.reteBuilding, L = A.land, out = { bad: [], n: 0, scale: [] };
    for (const p of [...J.trees, ...J.shrubs]) { const i = L.instance(p.id); out.n++; if (!i) { out.bad.push(p.id + ": no instance"); continue; }
      const dz = Math.abs(i.z - L.h(p.x, p.y)), dxy = Math.hypot(i.x - p.x, i.y - p.y), ds = Math.abs(i.scale[0] / p.page.scale - 1) + Math.abs(i.scale[2] / p.page.scale - 1);
      if (dxy > 0.06 || dz > 0.03 || ds > 0.01) out.bad.push(`${p.id}: dxy ${dxy.toFixed(3)} dz ${dz.toFixed(3)} ds ${ds.toFixed(3)}`); out.scale.push(i.scale[0] / p.page.scale); }
    const g = A.scenery_layout.garden; out.garden = g.map((q) => [q.x, q.y, q.s, q.k]);
    return out;
  }, J);
  check(pl.bad.length === 0 && pl.n === 34, "the 8 trees and 26 shrubs stand at the data's places (6 cm) with its sizes (1 %): " + JSON.stringify(pl.bad.slice(0, 4)));
  if (layout0) { let layoutBad = 0; for (const g0 of layout0.garden) { const g = pl.garden.find((q) => Math.hypot(q[0] - g0.x, q[1] - g0.y) < 0.05); if (!g || Math.abs(g[2] / g0.s - 1) > 0.01 || g[3] !== g0.k) layoutBad++; }
    check(layoutBad === 0 && pl.garden.length === layout0.garden.length, "the tree layout is the one captured before the land layer (8 trees, 5 cm, 1 % in size, same shapes): " + layoutBad + " differ"); }

  // ---- 8. roots: below ground, toggle
  await ev(() => window.reteBuilding.land.set({ roots: false, soil: false }));
  const r0 = await ev(() => window.reteBuilding.land.info().roots.visible);
  await ev(() => window.reteBuilding.land.set({ roots: true }));
  const roots = await ev(() => {
    const A = window.reteBuilding, L = A.land, V = L.view, out = { bodies: 0, above: 0, areaAbove: 0, cones: V.cones.visible, area: V.area.visible, rings: V.rings.visible, glowline: 0, vol: L.info().roots.volumeM3 }, M = new (A.camera.matrix.constructor)(), pos = V.area.geometry.attributes.position;
    for (let i = 0; i < V.cones.count; i++) { V.cones.getMatrixAt(i, M); const e = M.elements, cz = e[14], hz = e[10] / 2; out.bodies++; const p = L.plants()[i]; if (cz + hz > p.z + 0.01) out.above++; }
    for (let i = 0; i < pos.count; i++) if (pos.getZ(i) > L.h(pos.getX(i), pos.getY(i)) + 0.01) out.areaAbove++;
    out.tris = pos.count / 3; return out;
  });
  check(!r0 && roots.cones && roots.area && roots.rings && roots.bodies === 34 && roots.vol > 1000, "the root space shows with its toggle (34 bodies, volume " + Math.round(roots.vol) + " m3, off before): " + JSON.stringify(roots));
  check(roots.above === 0 && roots.areaAbove === 0 && roots.tris > 100, "the root volumes sit below the ground: " + JSON.stringify({ above: roots.above, areaAbove: roots.areaAbove, tris: roots.tris }));
  const sRoots = await ev(() => { const L = window.reteBuilding.land, s = L.plant("tree-03"); const z = L.rootZone("rootzone-tree-03"); return { plate: s.root.plateRadiusM, rpa: s.root.rpaRadiusM, body: s.root.bodyRadiusM, suf: s.root.sufficiency, zNow: z.now.plateRadiusM, zRpa: z.now.rpaRadiusM, zBody: z.now.radiusM, zSuf: z.now.sufficiency }; });
  check(near(sRoots.plate, sRoots.zNow, 0.12) && near(sRoots.rpa, sRoots.zRpa, 0.15) && near(sRoots.body, sRoots.zBody, 0.1) && near(sRoots.suf, sRoots.zSuf, 0.25), "the lime's root numbers today are the data's: " + JSON.stringify(sRoots));
  await ev(() => window.reteBuilding.land.set({ roots: false }));
  check(!(await ev(() => window.reteBuilding.land.info().roots.visible)), "the root space hides with its toggle");
  const xr = await ev(() => { const A = window.reteBuilding; A.svc.setXray && A.svc.setXray(true); const v = A.land.info().roots.visible; A.svc.setXray && A.svc.setXray(false); return v; });
  check(xr, "the roots show in x-ray");
  const ca = await ev(() => { const A = window.reteBuilding; A.ground.setCutaway("trench"); const v = A.land.info().roots.visible; const tz = A.ground.trench(); A.ground.setCutaway("none"); return { v, tz: tz && tz.topZ }; });
  check(ca.v && near(ca.tz, -0.3, 0.005), "the roots show in the ground cutaway, whose top is the terrain level (-0.30): " + JSON.stringify(ca));

  // ---- 9. the Land section and the conflict click
  await ev(() => window.reteBuilding.shell.openSide("display"));
  await page.waitForFunction(() => document.getElementById("landSec"), null, { timeout: 20000 });
  const sec = await ev(() => { const b = document.getElementById("landSec"); return { checks: b.querySelectorAll("input[type=checkbox]").length, range: !!b.querySelector('input[type=range]'), ph: b.querySelectorAll(".land-ph").length, conf: b.querySelectorAll("[data-land-conf]").length, txt: b.textContent, honest: /not a survey/.test(b.textContent), phLine: (b.querySelector(".land-ph") || {}).textContent }; });
  check(sec.checks === 4 && sec.range && sec.ph >= 4 && sec.conf >= 3 && sec.honest, "the Land section: 4 switches, the years slider, the foliage lines, the conflicts and the honesty line: " + JSON.stringify({ c: sec.checks, r: sec.range, ph: sec.ph, conf: sec.conf, h: sec.honest }));
  const click = await ev(async () => {
    const A = window.reteBuilding, b = document.querySelector('#landSec [data-land-conf="conf-002"]'); if (!b) return { none: true };
    b.click(); await new Promise((r) => setTimeout(r, 300)); const info = A.land.info(), sel = A.selectedInfo ? A.selectedInfo() : null;
    return { glow: info.glow, sel: sel && (sel.id || sel.label || sel.name || JSON.stringify(sel).slice(0, 80)), line: A.land.view.glow.visible };
  });
  check(click.glow === "conf-002" && click.line && /cab-service-buried|Cable|service/i.test(String(click.sel)), "a click on the conflict (oak ↔ the buried service cable) glows the run and selects it: " + JSON.stringify(click));
  await ev(() => window.reteBuilding.land.highlight(null));

  // ---- 10. years: the lime +18 years, resets
  const yrs = await ev(async () => {
    const A = window.reteBuilding, L = A.land, r = document.querySelector('#landSec input[data-land="years"]'), h0 = L.plant("tree-03").heightM, i0 = L.instance("tree-03");
    r.value = "18"; r.dispatchEvent(new Event("input", { bubbles: true })); await new Promise((q) => setTimeout(q, 300));
    const h18 = L.plant("tree-03").heightM, i18 = L.instance("tree-03"), raw = L.plantRaw("tree-03"), shown = i18.scale[2] / i18.base * raw.page.scale / raw.page.scale * raw.heightM, lab = document.querySelector("[data-land-years]").textContent, nConf = L.conflicts().filter((c) => c.active).length;
    A.reset("all"); await new Promise((q) => setTimeout(q, 300));
    return { h0, h18, shown, lab, y: L.years(), hr: L.plant("tree-03").heightM, ir: L.instance("tree-03").scale[2] / i0.scale[2], nConf, slider: document.querySelector('#landSec input[data-land="years"]').value };
  });
  check(near(yrs.h18, 19.2, 19.2 * 0.03) && near(yrs.shown, 19.2, 19.2 * 0.03), "the lime at +18 years is 19.2 m within 3 % (contract table), model " + yrs.h18.toFixed(2) + ", drawn " + yrs.shown.toFixed(2));
  check(yrs.y === 0 && near(yrs.hr, 13.65, 0.05) && near(yrs.ir, 1, 1e-6) && yrs.slider === "0", "the page's reset puts the years back to 0 and the lime to 13.65 m: " + JSON.stringify(yrs));
  notes.lime = { h0: +yrs.h0.toFixed(2), h18: +yrs.h18.toFixed(2), conflictsActiveAt18: yrs.nConf };
  const mature = await ev(() => { const L = window.reteBuilding.land; L.setYears(0); const a = L.conflicts().filter((c) => c.active).length; L.setYears(60); const b = L.conflicts().filter((c) => c.active).length, s = L.plant("tree-02"); L.setYears(0); return { now: a, at60: b, oakR: s.root.bodyRadiusM }; });
  check(mature.at60 > mature.now, "growing to 60 years brings the 'at maturity' conflicts: " + JSON.stringify(mature));
  await ev(() => window.reteBuilding.land.setYears(0));

  // ---- 11. phenology: the dates on both sources equal the contract, the crowns
  const ph = J.phenology, rows = [];
  for (const sp of ["tilia-cordata", "carpinus-betulus", "quercus-robur"]) {
    for (const [src, key] of [["tmy", "tmy"], ["y2025", "y2025"]]) {
      const d = await ev(([sp, src]) => { const L = window.reteBuilding.land, x = L.phenologyDates(sp, src); return { b: x.budburst && x.budburst.md, f: x.fullLeaf && x.fullLeaf.md, p: x.peakColour && x.peakColour.md, z: x.bare && x.bare.md }; }, [sp, src]);
      const e = ph.exampleDates[sp][key], md = (s) => s.slice(5);
      rows.push({ sp, src, page: d, contract: { b: md(e.budburst), z: md(e.bare) } });
      check(d.b && d.z && dayDiff(d.b, md(e.budburst)) <= 1 && dayDiff(d.z, md(e.bare)) <= 1 && dayDiff(d.p, md(e.peakColour)) <= 1, `${sp} ${src}: budburst ${d.b} / peak ${d.p} / bare ${d.z} equal the contract's ${md(e.budburst)} / ${md(e.peakColour)} / ${md(e.bare)} (1 day)`);
    }
  }
  notes.phenology = rows;
  const crown = await ev(async () => {
    const A = window.reteBuilding, L = A.land, out = {}; A.weather.setSource("tmy");
    const at = async (date) => { A.sun.set({ date, time: 13 }); await new Promise((r) => setTimeout(r, 250)); const i = L.instance("tree-03"), f = L.phenology("tilia-cordata"), pine = L.instance("tree-08"); return { stage: f.stage, leaf: i.leaf, col: i.color, light: L.treeLight("treeA", L.adopted()["tree-03"].i), pineLeaf: pine.leaf, source: f.source }; };
    out.jan = await at("2026-01-15"); out.jul = await at("2026-07-01"); out.peak = await at("2026-10-22");
    A.weather.setSource("y2025"); out.bud25 = L.phenology("tilia-cordata").dates.budburst.md; A.weather.setSource("tmy"); out.bud = L.phenology("tilia-cordata").dates.budburst.md;
    A.weather.setSource("off"); await new Promise((r) => setTimeout(r, 250)); A.sun.set({ date: "2026-07-01", time: 13 }); await new Promise((r) => setTimeout(r, 250)); out.off = L.phenology("tilia-cordata"); A.weather.setSource("tmy");
    return out;
  });
  const cd = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  check(crown.jan.leaf === 0 && crown.jan.stage === "dormant" && crown.jan.pineLeaf === 1, "crowns of the lime are bare in January (leaf 0) and the pine keeps its needles: " + JSON.stringify({ jan: crown.jan.stage, leaf: crown.jan.leaf, pine: crown.jan.pineLeaf }));
  check(crown.jul.leaf > 0.9 && cd(crown.jul.col, crown.peak.col) > 0.3, "the lime's crown colour on 1 July differs from the peak-colour day (distance " + cd(crown.jul.col, crown.peak.col).toFixed(2) + ") and is in full leaf: " + JSON.stringify({ jul: crown.jul.stage, peak: crown.peak.stage }));
  check(crown.jan.light > crown.jul.light + 0.3 && crown.jul.light < 0.2, "the light the crown lets through is " + crown.jan.light + " bare and " + crown.jul.light + " in leaf");
  check(crown.bud25 !== crown.bud && crown.bud === "04-21" && crown.bud25 === "04-12", "switching the weather source moves the lime's budburst: typical " + crown.bud + ", 2025 " + crown.bud25);
  check(crown.off.source === "calendar" && crown.off.stage === "full-leaf", "with the weather off the calendar of the data is used: " + crown.off.source + " " + crown.off.stage);

  // ---- 12. shading interface: crowns for the energy model, with the foliage's weight
  const shade = await ev(async () => {
    const A = window.reteBuilding; await A.loadEnergy(); const c = A.energy.casterList({ treesShade: true }), tr = c.filter((q) => q.tree), crowns = A.land.crowns();
    A.sun.set({ date: "2026-01-15", time: 13 }); await new Promise((r) => setTimeout(r, 250)); const wJan = A.land.crowns().map((q) => q.light);
    A.sun.set({ date: "2026-07-01", time: 13 }); await new Promise((r) => setTimeout(r, 250)); const wJul = A.land.crowns().map((q) => q.light);
    return { casters: c.length, trees: tr.length, crowns: crowns.length, jan: wJan[0], jul: wJul[0], sig: typeof A.signals };
  });
  check(shade.trees >= 24 && shade.crowns === 8 && shade.jan > shade.jul + 0.3, "the energy model still gets the tree crowns (" + shade.trees + " solids), now with the transparency of the foliage: " + JSON.stringify(shade));

  // ---- 13. idle, the minimap, the queries
  const idle = await ev(async () => { const A = window.reteBuilding; A.scenery.set({ animate: false }); await new Promise((r) => setTimeout(r, 500)); const f0 = A.renderer.info.render.frame; await new Promise((r) => setTimeout(r, 1500)); return { frames: A.renderer.info.render.frame - f0 }; });
  check(idle.frames <= 1, "idle renders nothing with the land layer on: " + JSON.stringify(idle));
  const mm = await ev(async () => { const A = window.reteBuilding; A.land.set({ contours: true }); await new Promise((r) => setTimeout(r, 300)); const a = A.minimap.canvas.toDataURL().length; A.land.set({ contours: false }); await new Promise((r) => setTimeout(r, 300)); const b = A.minimap.canvas.toDataURL().length; return { a, b, c: A.land.view.contours.visible }; });
  check(mm.a !== mm.b, "the minimap draws the contour lines when asked: " + JSON.stringify(mm));
  const q = await ev(async () => { const A = window.reteBuilding, { runSparql, setStore } = await import("/building/queries.js"); try { const j = await runSparql("SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }", null, { store: "land", quiet: true }); return { n: j.rows && j.rows[0] }; } catch (e) { return { err: String(e.message || e).slice(0, 120) }; } });
  check(q.n && !q.err, "the land graph answers SPARQL as a store of its own: " + JSON.stringify(q));
  const calls = await ev(() => { const A = window.reteBuilding; A.camera.position.set(30, -20, 22); A.controls.target.set(8, 6, 0); A.controls.update(); A.renderNow(); return { calls: A.renderer.info.render.calls, tris: A.renderer.info.render.triangles, land: A.land.info() }; });
  notes.draw = { calls: calls.calls, triangles: calls.tris, land: calls.land.drawCalls };
  // ---- 13b. the services that meet the ground sit ON the drawn ground (regression: lids, grates and pits were built for the legacy level -0.03, so with the land layer's pad at -0.30
  // the sewer connection's cover floated 31 cm up, the meter pit's 29 cm, the gully's grate 10 cm). Covers flush within 1 cm (the pit's cross bars may stand 1 cm proud), the shaft
  // reaches down to the invert of the data, dashed route markers draped on the terrain, buried runs below it, what stands on the terrain (the mast) has its foot on it.
  const aud = await ev(async () => {
    const A = window.reteBuilding, T = await import("three"), out = { covers: {}, dash: { n: 0, bad: 0, worst: 0 }, buried: [], mast: null, shafts: {} };
    A.renderNow();
    const box = (th, pick) => { const b = new T.Box3(); th.obj.updateMatrixWorld(true); th.obj.traverse((o) => { if (o.isMesh && o.name !== "hit" && !o.userData.noFlow && pick(o)) { o.geometry.computeBoundingBox(); b.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld)); } }); return b; };
    for (const id of ["sewer-connection", "meter-pit", "pool-gully"]) { const th = A.svc.thingFor(id); if (!th) continue; const p = th.d.p, g = A.groundZ(p[0], p[1]), b = box(th, (o) => !o.userData.under); out.covers[id] = { top: +(b.max.z - g).toFixed(3) }; const all = box(th, () => true); out.shafts[id] = { invertZ: p[2], bottom: +all.min.z.toFixed(2), depthBelowGround: +(g - all.min.z).toFixed(2) }; }
    for (const th of A.svc.runs) th.obj.traverse((o) => { if (o.isMesh && o.userData.noFlow && !o.userData.clips && !o.userData.conduit && o.geometry) {   /* the conduit tubes (2026-12-03) are no route markers */ const P = o.geometry.attributes.position; for (let i = 0; i < P.count; i++) { const d = P.getZ(i) - A.groundZ(P.getX(i), P.getY(i)); out.dash.n++; out.dash.worst = Math.max(out.dash.worst, Math.abs(d - 0.012)); if (Math.abs(d - 0.012) > 0.02) out.dash.bad++; } } });
    for (const r of A.svc.runs) { if (r.d.laying !== "buried") continue; const bad = r.d.path.filter((q) => q[2] > A.groundZ(q[0], q[1]) - 0.02); if (bad.length) out.buried.push(r.id); }
    const m = A.svc.thingFor("ws-mast"); if (m) { const b = box(m, () => true), g = A.groundZ(m.d.p[0], m.d.p[1]); out.mast = +(b.min.z - g).toFixed(3); }
    return out;
  });
  notes.groundAudit = aud;
  for (const [id, c] of Object.entries(aud.covers)) check(Math.abs(c.top) <= 0.012, `${id}: the cover is flush with the ground (top ${c.top} m above it)`);
  for (const [id, s] of Object.entries(aud.shafts)) check(s.bottom <= s.invertZ + 0.15 || id === "pool-gully", `${id}: the chamber reaches down to the invert of the data (z ${s.invertZ}, drawn to ${s.bottom})`);
  check(aud.dash.n > 100 && aud.dash.bad === 0, "every dashed route marker lies 12 mm over the drawn ground (" + aud.dash.n + " vertices, worst " + aud.dash.worst.toFixed(3) + "): " + aud.dash.bad + " off");
  check(aud.buried.length === 0, "buried runs stay below the drawn ground along their whole length: " + aud.buried.join());
  check(aud.mast != null && Math.abs(aud.mast) <= 0.02, "the weather mast stands on the drawn ground: foot " + aud.mast);

  check(errs.length === 0, "no page errors: " + errs.slice(0, 3).join(" | "));
  await page.context().close();

  // ---- 14. without the land file: today's flat look, no errors
  const flat = await openPage(browser, null, { land: false });
  const fl = await flat.ev(() => { const A = window.reteBuilding, g = A.scene.getObjectByName("sceneryGround"), P = g.geometry.attributes.position; let zs = new Set(); for (let i = 0; i < Math.min(P.count, 200); i++) zs.add(+(P.getZ(i) + g.position.z).toFixed(3)); return { land: !!A.land, z: [...zs], patch: !!A.scene.getObjectByName("poolLawn"), trees: A.scenery.get().trees, sec: !!document.getElementById("landSec"), ready: A.ready }; });
  check(!fl.land && fl.z.length === 1 && fl.z[0] === -0.03 && fl.patch && fl.ready, "without the land file the ground is flat at -0.03 and the sunken terrace is as before: " + JSON.stringify(fl));
  check(flat.errs.length === 0, "the page without the land file has no errors: " + flat.errs.slice(0, 3).join(" | "));
  await flat.page.context().close();

  // ---- 15. Spanish and German
  for (const lang of ["es", "de"]) {
    const o = await openPage(browser, lang);
    await o.ev(() => { const A = window.reteBuilding; A.sun.set({ date: "2026-07-01", time: 13 }); A.shell.openSide("display"); });
    await o.page.waitForFunction(() => document.getElementById("landSec"), null, { timeout: 20000 });
    const r = await o.ev(async () => { const A = window.reteBuilding; const txt = document.getElementById("landSec").textContent; A.land.set({ soil: true }); await new Promise((q) => setTimeout(q, 200)); A.land.selectPlant("tree-03"); await new Promise((q) => setTimeout(q, 300)); const card = document.getElementById("landCard"), label = A.land.label(20, 13); return { txt: txt.slice(0, 100), card: card && card.textContent.slice(0, 140), label, miss: [...A.i18n.missing].filter((s) => /year|Land|Foliage|budburst|Root|conflict|survey|Soil|Relief|contour|mature|Sufficiency/i.test(s)).slice(0, 6) }; });
    check(r.miss.length === 0 && !/Years from now|Foliage by temperature|Root space/.test(r.txt), `${lang}: the Land section has no missing keys: ` + JSON.stringify(r.miss) + " " + r.txt);
    check(r.card && !/Sufficiency ratio|Rooting body/.test(r.card) && /\d/.test(r.card), `${lang}: the plant card is translated: ` + (r.card || "").slice(0, 100));
    check(r.label && (lang === "es" ? /jardín|prado|césped|pradera|humedal|lluvia/i.test(r.label) : /Regengarten|Wiese|Rasen/i.test(r.label)), `${lang}: the cover label comes from the data in this language: ` + r.label);
    check(o.errs.length === 0, `${lang}: no page errors: ` + o.errs.slice(0, 2).join(" | "));
    await o.page.context().close();
  }
  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.error(e); process.exit(2); });
