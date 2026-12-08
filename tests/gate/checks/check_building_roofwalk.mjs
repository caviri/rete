// Walking on the roof in first person (docs/building/walk.js, step-walk.js): the two roof planes are fitted once from the roof slabs (with their outlines in plan) and the
// walker stands on them. A flight that comes down over the roof lands on it (the eye 1.65 m over the plane at that point, info().on is "roof"), the eye follows the plane while
// walking (the change in height is the slope times the distance, no step, no jump from frame to frame, equal to a ray cast onto the roof mesh at every frame), the ridge is crossed
// from one plane to the other, walking past the eave is a fall to the ground with the eased landing (6 m/s at most), the chimney blocks, a jump from the roof comes back to the roof
// and a jump plus a double Space takes off again. On the upper floor (the gallery, storey 1) the walker is not lifted onto the roof and the living room is unchanged.
// Drives the walker by key events and app.walk.teleport, samples by animation frames. Needs the network for the house (data.graphplaza.com), FZK_SYSTEMS_DIR and FZK_LAND_DIR as the
// other check_building*.mjs. Usage: node check_building_roofwalk.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], M = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, e) => Math.abs(a - b) <= e;
const t0 = Date.now();

// helpers in the page: window.__rw
async function helpers() {
  const a = window.reteBuilding, THREE = await import("three");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 8000) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await sleep(20); return !!f(); };
  const key = (type, k) => window.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true }));
  const frame = () => new Promise((r) => requestAnimationFrame((ts) => setTimeout(() => r(ts), 0)));   // after the page's own step of this frame
  const roofMeshes = [...a.nodeByGuid].filter(([, n]) => n.c === "IfcSlab" && /^Dach/.test(n.l)).map(([g]) => a.meshByGuid.get(g)).filter(Boolean);
  const nf = (fn) => (a.section ? a.section.noFilter(fn) : fn());
  // the roof height at (x, y) by a ray cast onto the roof meshes (three rays 6 cm apart across the ridge, where the two slabs meet exactly: the highest hit)
  const rayZ = (x, y) => {
    let best = null;
    for (const dy of [0, -0.06, 0.06]) {   // the ray itself; the two beside it only when it falls between the slabs
      const rc = new THREE.Raycaster(new THREE.Vector3(x, y + dy, 40), new THREE.Vector3(0, 0, -1), 0, 80); rc.camera = a.camera;
      const h = nf(() => rc.intersectObjects(roofMeshes, false))[0]; if (h && (best == null || h.point.z > best)) best = h.point.z;
      if (best != null && dy === 0) break;
    }
    return best;
  };
  const W = () => a.walk.state, info = () => a.walk.info();
  async function sampleFor(ms, stop) {
    const out = [], end = performance.now() + ms;
    while (performance.now() < end) {
      const t = await frame(), i = info(), w = W();
      out.push({ t, x: w.x, y: w.y, z: i.z, zc: a.camera.position.z, on: i.on, storey: i.storey, vz: w.vz || 0, zOff: w.zOff || 0 });
      if (stop && stop(out[out.length - 1], out) === true) break;
    }
    return out;
  }
  const planes = () => a.walk.roofPlanes();
  const win = () => { const r = a.roofWindow && a.roofWindow.objects && a.roofWindow.objects.root; return r ? new THREE.Box3().setFromObject(r).expandByScalar(1.3) : null; };
  const far = (x, y, m) => {
    for (const b of a.walk.roofBlockers()) { const dx = x - Math.min(Math.max(x, b.x0), b.x1), dy = y - Math.min(Math.max(y, b.y0), b.y1); if (Math.hypot(dx, dy) < m) return false; }
    const w = win(); if (w && x >= w.min.x && x <= w.max.x && y >= w.min.y && y <= w.max.y) return false;
    return true;
  };
  // all of the points of a path are on the roof (the same plane when `id`), clear of the blockers and the roof window
  const pathOk = (x, y, dx, dy, len, id, margin = 0.6, side = true) => {
    for (let s = 0; s <= len + 1e-9; s += 0.1) {
      const px = x + dx * s, py = y + dy * s, r = a.walk.roofAt(px, py);
      if (!r || (id && r.id !== id) || !far(px, py, margin)) return false;
      if (side) for (const [ex, ey] of [[0.6, 0], [-0.6, 0], [0, 0.6], [0, -0.6]]) if (!a.walk.roofAt(px + ex, py + ey)) return false;
    }
    return true;
  };
  window.__rw = { a, THREE, sleep, until, key, frame, rayZ, W, info, sampleFor, planes, far, pathOk, win, roofMeshes };
}

// the frame-to-frame rate of the camera height (m/s, the frame time capped at 0.1 s as the page does) and the worst deviation of the eye from the ray cast roof height
const worstRate = (s) => { let w = 0; for (let i = 1; i < s.length; i++) { const dt = Math.min((s[i].t - s[i - 1].t) / 1000, 0.1) || 0.016; w = Math.max(w, Math.abs(s[i].zc - s[i - 1].zc) / dt); } return w; };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 320, height: 200 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) errs.push(m.text().slice(0, 300)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ev = (f, arg) => page.evaluate(f, arg);
  await ev(async () => {
    const a = window.reteBuilding; if (a.scenery) a.scenery.set({ animate: false }); if (a.facade) a.facade.set({ detail: "medium" });
    await a.loadWalk();
    a.walk.enter({ x: -6, y: 5, yaw: 0, storey: 0, lock: false });
  });
  await ev(helpers);

  // ---- 0. the planes
  const pl = await ev(() => { const { a, planes } = window.__rw; return { planes: planes(), blockers: a.walk.roofBlockers(), box: a.houseBox.max.z }; });
  M.planes = pl.planes.map((p) => ({ id: p.id, name: p.name, n: p.n, z0: p.z0, area: p.area, outline: p.outline }));
  M.blockers = pl.blockers;
  const slopes = pl.planes.map((p) => Math.hypot(p.n[0], p.n[1]) / p.n[2]);
  check(pl.planes.length >= 2 && pl.planes.every((p) => p.n[2] > 0.8 && p.n[2] < 0.95 && p.area > 5), "the roof is two sloped planes (a normal z of 0.8 to 0.95, over 5 m2 each): " + JSON.stringify(M.planes.map((p) => [p.id, p.n, p.area])));
  check(pl.planes.length >= 2 && Math.abs(Math.atan(slopes[0]) - Math.atan(slopes[1])) < 0.02 && near(Math.atan(slopes[0]) * 180 / Math.PI, 30, 3), "both planes lean about 30 degrees: " + JSON.stringify(slopes.map((s) => +(Math.atan(s) * 180 / Math.PI).toFixed(2))));
  const agree = await ev(() => {
    const { a, rayZ } = window.__rw, out = []; let worst = 0;
    for (const p of a.walk.roofPlanes()) for (const [fx, fy] of [[0, 0], [0.6, 0], [-0.6, 0], [0, 0.6], [0, -0.6]]) {
      const x = p.px + fx * (Math.max(...p.outline.map((v) => v[0])) - Math.min(...p.outline.map((v) => v[0]))) / 3, y = p.py + fy * (Math.max(...p.outline.map((v) => v[1])) - Math.min(...p.outline.map((v) => v[1]))) / 3;
      const r = a.walk.roofAt(x, y), z = rayZ(x, y); if (!r || z == null) continue; out.push([+x.toFixed(2), +y.toFixed(2)]); worst = Math.max(worst, Math.abs(r.z - z));
    }
    return { n: out.length, worst };
  });
  M.planeVsRay = agree;
  check(agree.n >= 6 && agree.worst < 0.02, "the fitted planes equal a ray cast onto the roof meshes (2 cm): " + JSON.stringify(agree));
  check(M.blockers.some((b) => b.id === "chimney"), "the chimney is one of the things that block on the roof: " + JSON.stringify(M.blockers.map((b) => b.id)));

  // a point on each plane, away from the ridge, the eave, the blockers and the roof window, with a clear way of 4 m up the slope
  const spots = await ev(() => {
    const { a, pathOk } = window.__rw, out = [];
    for (const p of a.walk.roofPlanes()) {
      const ux = -p.n[0] / Math.hypot(p.n[0], p.n[1]), uy = -p.n[1] / Math.hypot(p.n[0], p.n[1]);   // up the slope
      const xs = p.outline.map((v) => v[0]), ys = p.outline.map((v) => v[1]); let best = null;
      for (let x = Math.min(...xs); x <= Math.max(...xs); x += 0.25) for (let y = Math.min(...ys); y <= Math.max(...ys); y += 0.25) {
        if (!pathOk(x, y, ux, uy, 3.5, p.id, 0.8)) continue;
        const d = Math.hypot(x - p.px, y - p.py); if (!best || d < best.d) best = { x, y, d };
      }
      out.push({ id: p.id, x: best && best.x, y: best && best.y, ux, uy, nx: p.n[0], ny: p.n[1], nz: p.n[2] });
    }
    return out;
  });
  M.spots = spots;
  check(spots.length >= 2 && spots.every((s) => s.x != null), "each roof plane has a clear spot with 3.5 m of slope in front: " + JSON.stringify(spots));
  const S = spots.find((s) => s.x != null) || spots[0];

  // ---- 1. a flight comes down over the roof and lands on it
  const land = await ev(async (s) => {
    const { a, until, key, rayZ, info, W, sleep } = window.__rw, o = {};
    a.walk.teleport(-6, 5, { yaw: 0, pitch: 0, storey: 0 }); a.walk.setFlying(true);
    key("keydown", " "); await until(() => info().z > a.houseBox.max.z + 1.0, 60000); key("keyup", " ");
    W().x = s.x; W().y = s.y; await sleep(150);
    o.above = info().z; key("keydown", "Shift");
    o.landed = await until(() => !a.walk.isFlying(), 60000); key("keyup", "Shift"); await sleep(250);
    const i = info(), w = W(); o.info = { on: i.on, storey: i.storey, z: i.z, x: i.x, y: i.y, flying: i.flying }; o.rayZ = rayZ(w.x, w.y); o.roof = w.roof; o.zc = a.camera.position.z; o.zOff = w.zOff;
    return o;
  }, S);
  M.land = land;
  check(land.landed && land.info.on === "roof" && land.roof === true && !land.info.flying, "a flight that comes down over the roof ends on it, info().on is roof: " + JSON.stringify(land));
  check(land.rayZ != null && near(land.info.z, land.rayZ + 1.65, 0.03) && near(land.zc, land.rayZ + 1.65, 0.04), "the eye is 1.65 m over the roof plane at that point (a ray cast onto the roof mesh): " + JSON.stringify({ eye: land.info.z, cam: land.zc, rayZ: land.rayZ }));
  check(land.info.storey >= 1 && land.info.z > 4.5, "the walker did not go through the roof into the upper floor: " + JSON.stringify(land.info));

  // ---- 2. up the slope, then down again: the eye follows the plane
  // the yaw: forward is (-sin yaw, cos yaw); so for the heading (ux, uy) the yaw is atan2(-ux, uy)
  const slope2 = await ev(async (s) => {
    const { a, key, rayZ, info, W, sampleFor, sleep } = window.__rw;
    const run = async (hx, hy, dist, from) => {
      a.walk.teleport(from.x, from.y, { yaw: Math.atan2(-hx, hy), pitch: 0, roof: true }); await sleep(250);
      const x0 = W().x, y0 = W().y, z0 = info().z; key("keydown", "w");
      const smp = await sampleFor(12000, (q) => (q.x - x0) * hx + (q.y - y0) * hy >= dist); key("keyup", "w"); await sleep(150);
      const last = smp[smp.length - 1], d = (last.x - x0) * hx + (last.y - y0) * hy;
      let dev = 0; for (const q of smp) { const r = rayZ(q.x, q.y); if (r != null) dev = Math.max(dev, Math.abs(q.z - 1.65 - r)); }
      let w = 0; for (let i = 1; i < smp.length; i++) { const dt = Math.min((smp[i].t - smp[i - 1].t) / 1000, 0.1) || 0.016; w = Math.max(w, Math.abs(smp[i].zc - smp[i - 1].zc) / dt); }
      return { dist: +d.toFixed(3), dz: +(last.z - z0).toFixed(4), dev: +dev.toFixed(4), worstRate: +w.toFixed(3), offRoof: smp.filter((q) => q.on !== "roof").length, frames: smp.length, end: [last.x, last.y] };
    };
    const tan = Math.hypot(s.nx, s.ny) / s.nz;
    const up = await run(s.ux, s.uy, 3, { x: s.x, y: s.y });
    const down = await run(-s.ux, -s.uy, 3, { x: s.x + s.ux * 3.3, y: s.y + s.uy * 3.3 });
    return { tan, up, down };
  }, S);
  M.slope = slope2;
  check(slope2.up.dist >= 2.9 && near(slope2.up.dz, slope2.tan * slope2.up.dist, 0.03), "walking 3 m up the slope raises the eye by the slope times the distance (3 cm): " + JSON.stringify(slope2.up) + " tan " + slope2.tan.toFixed(3));
  check(slope2.down.dist >= 2.9 && near(slope2.down.dz, -slope2.tan * slope2.down.dist, 0.03), "walking 3 m down the slope lowers it by the same (3 cm): " + JSON.stringify(slope2.down));
  check(slope2.up.dev < 0.03 && slope2.down.dev < 0.03, "at every frame the eye is 1.65 m over the roof mesh under it (3 cm): " + slope2.up.dev + " " + slope2.down.dev);
  check(slope2.up.worstRate <= 1.6 && slope2.down.worstRate <= 1.6, "no jump from frame to frame: the camera height changes at 1.6 m/s at most (1.7 m/s over a 30 degree slope is 1.0 m/s, the head bob 0.2): " + slope2.up.worstRate + " " + slope2.down.worstRate);
  check(slope2.up.offRoof === 0 && slope2.down.offRoof === 0, "the walker stays on the roof while on it (info().on)");

  // ---- 3. over the ridge, from one plane to the other
  const ridge = await ev(async () => {
    const { a, key, rayZ, info, W, sampleFor, sleep, pathOk } = window.__rw, P = a.walk.roofPlanes();
    // along y from the first plane to the second, at an x where the way is clear of everything (the vane, the chimney, the window)
    let found = null;
    for (const dir of [1, -1]) for (let x = -3; x <= 6 && !found; x += 0.5) { const y0 = 5 - 2.3 * dir; if (pathOk(x, y0, 0, dir, 4.6, null, 0.9)) found = { x, y0, dir }; }
    if (!found) return { found: null };
    a.walk.teleport(found.x, found.y0, { yaw: found.dir > 0 ? 0 : Math.PI, pitch: 0, roof: true }); await sleep(250);
    const y0 = W().y, z0 = info().z; key("keydown", "w");
    const smp = await sampleFor(12000, (q) => Math.abs(q.y - y0) >= 4.4); key("keyup", "w"); await sleep(150);
    let dev = 0, top = -1e9; for (const q of smp) { const r = rayZ(q.x, q.y); if (r != null) dev = Math.max(dev, Math.abs(q.z - 1.65 - r)); top = Math.max(top, q.z); }
    let w = 0; for (let i = 1; i < smp.length; i++) { const dt = Math.min((smp[i].t - smp[i - 1].t) / 1000, 0.1) || 0.016; w = Math.max(w, Math.abs(smp[i].zc - smp[i - 1].zc) / dt); }
    return { found, planes: P.length, z0, top, zEnd: smp[smp.length - 1].z, dev, worstRate: w, offRoof: smp.filter((q) => q.on !== "roof").length, moved: Math.abs(W().y - y0) };
  });
  M.ridge = ridge;
  check(ridge.found && ridge.moved >= 4.3 && ridge.top > ridge.z0 + 1 && ridge.zEnd < ridge.top - 0.9 && ridge.dev < 0.05 && ridge.worstRate <= 1.6 && ridge.offRoof === 0, "over the ridge the eye rises to the ridge and comes down the other plane, smooth, on the roof all the way (5 cm at the seam): " + JSON.stringify(ridge));

  // ---- 4. the chimney blocks
  const chim = await ev(async () => {
    const { a, key, info, W, sampleFor, sleep, pathOk } = window.__rw, b = a.walk.roofBlockers().find((o) => o.id === "chimney");
    if (!b) return { found: false };
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, hx = (b.x1 - b.x0) / 2, hy = (b.y1 - b.y0) / 2; let run = null;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const off = (dx ? hx : hy) + 0.25 + 1.2, sx = cx - dx * off, sy = cy - dy * off;
      let ok = true; for (let s = 0; s <= 1.2 + 1e-9; s += 0.1) if (!a.walk.roofAt(sx + dx * s, sy + dy * s)) ok = false;
      if (ok) { run = { dx, dy, sx, sy }; break; }
    }
    if (!run) return { found: true, run: null, box: b };
    a.walk.teleport(run.sx, run.sy, { yaw: Math.atan2(-run.dx, run.dy), pitch: 0, roof: true }); await sleep(250);
    const d0 = Math.hypot(Math.max(b.x0 - W().x, 0, W().x - b.x1), Math.max(b.y0 - W().y, 0, W().y - b.y1));
    key("keydown", "w"); await sampleFor(3500); key("keyup", "w"); await sleep(200);
    const x = W().x, y = W().y, d1 = Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1));
    return { found: true, box: b, run, d0, d1, on: info().on, blockedAtCentre: a.walk.blocked(cx, cy, W().storey) };
  });
  M.chimney = chim;
  check(chim.found && chim.run && chim.d0 > 1.1 && chim.d1 >= 0.23 && chim.d1 <= 0.5 && chim.on === "roof" && chim.blockedAtCentre, "walking into the chimney stops 25 cm from it (the walker's radius), on the roof: " + JSON.stringify(chim));

  // ---- 5. walking off the eave is a fall to the ground, with the eased landing
  const eave = await ev(async () => {
    const { a, key, info, W, sampleFor, sleep, pathOk } = window.__rw, o = { tries: [] };
    // the plane that leans toward +y (the north side: no porch or deck there) or any other, walking down the slope from a clear spot to the eave
    for (const p of a.walk.roofPlanes().sort((u, v) => v.n[1] - u.n[1])) {
      const m = Math.hypot(p.n[0], p.n[1]), hx = p.n[0] / m, hy = p.n[1] / m;   // down the slope
      let spot = null;
      for (let x = Math.min(...p.outline.map((v) => v[0])) + 0.5; x <= Math.max(...p.outline.map((v) => v[0])) && !spot; x += 0.5) for (let y = Math.min(...p.outline.map((v) => v[1])); y <= Math.max(...p.outline.map((v) => v[1])) && !spot; y += 0.1) {
        const r = a.walk.roofAt(x, y); if (!r || r.id !== p.id) continue;
        // the eave is 1 to 3 m ahead, and the way to it is clear
        let s = 0; while (s < 6 && a.walk.roofAt(x + hx * s, y + hy * s)) s += 0.05;
        if (s > 1.5 && s < 3.5 && pathOk(x, y, hx, hy, s - 0.4, null, 0.8, false)) spot = { x, y, s };
      }
      o.tries.push({ id: p.id, spot });
      if (!spot) continue;
      a.walk.teleport(spot.x, spot.y, { yaw: Math.atan2(-hx, hy), pitch: 0, roof: true }); await sleep(300);
      o.start = { x: W().x, y: W().y, z: info().z };
      key("keydown", "w");
      const smp = await sampleFor(15000, (q) => q.on !== "roof" && q.on !== "air" && !q.vz && !q.zOff);   // until on the ground again
      key("keyup", "w"); await sleep(1200);
      const i = info(), w = W(), air = smp.filter((q) => q.on !== "roof" && q.zOff > 0.05);
      let fall = 0; for (let k = 1; k < smp.length; k++) { const dt = Math.min((smp[k].t - smp[k - 1].t) / 1000, 0.1) || 0.016; if (smp[k].zOff > 0.02) fall = Math.max(fall, Math.abs(smp[k].z - smp[k - 1].z) / dt); }
      o.end = { on: i.on, storey: i.storey, z: i.z, zOff: w.zOff, vz: w.vz, roof: w.roof, ground: a.walk.surfaceZ(w.x, w.y) };
      o.airFrames = air.length; o.fallRate = fall; o.fell = smp.some((q) => q.on !== "roof");
      break;
    }
    return o;
  });
  M.eave = eave;
  check(eave.start && eave.fell && eave.end && (eave.end.on === "ground" || eave.end.on === "platform") && eave.end.storey === 0 && eave.end.roof === false && !eave.end.zOff && near(eave.end.z, eave.end.ground + 1.65, 0.04),
    "walking off the eave ends on the ground at the walking height, info().on is no longer roof (no invisible wall): " + JSON.stringify(eave));
  check(eave.airFrames >= 3 && eave.fallRate <= 6.6, "the walker falls (a few frames in the air) at 6 m/s at most, the eased landing: " + JSON.stringify({ air: eave.airFrames, rate: eave.fallRate }));

  // ---- 6. a jump from the roof comes back to the roof, then a jump and a double Space take off
  const jump = await ev(async (s) => {
    const { a, key, info, W, sampleFor, sleep, rayZ } = window.__rw, o = {};
    a.walk.teleport(s.x, s.y, { yaw: 0, pitch: 0, roof: true }); await sleep(300);
    const z0 = info().z; key("keydown", " "); key("keyup", " ");
    const smp = await sampleFor(1600); o.peak = Math.max(...smp.map((q) => q.z)) - z0; o.onRoofAll = smp.every((q) => q.on === "roof");
    await sleep(300); const w = W(), i = info(); o.end = { on: i.on, zOff: w.zOff, vz: w.vz, dz: i.z - rayZ(w.x, w.y) - 1.65 };
    // a jump and a double Space: flying, and rising above the roof
    await sleep(400);
    key("keydown", " "); key("keyup", " "); await sleep(120); key("keydown", " ");
    o.flying = await (async () => { const end = performance.now() + 1500; while (!a.walk.isFlying() && performance.now() < end) await sleep(20); return a.walk.isFlying(); })();
    const h0 = info().z; await sleep(1400); key("keyup", " "); o.rose = info().z - h0; o.onAir = info().on;
    // down again with Shift: on the roof
    key("keydown", "Shift"); o.back = await (async () => { const end = performance.now() + 30000; while (a.walk.isFlying() && performance.now() < end) await sleep(30); return !a.walk.isFlying(); })(); key("keyup", "Shift"); await sleep(300);
    o.after = { on: info().on, z: info().z, rayZ: rayZ(W().x, W().y) };
    return o;
  }, S);
  M.jump = jump;
  check(jump.peak > 0.3 && jump.peak < 0.8 && jump.onRoofAll && jump.end.on === "roof" && near(jump.end.zOff, 0, 0.001) && !jump.end.vz && Math.abs(jump.end.dz) < 0.03, "a jump from the roof lifts the eye about half a metre and comes back to the roof: " + JSON.stringify({ peak: jump.peak, onRoofAll: jump.onRoofAll, end: jump.end }));
  check(jump.flying && jump.rose > 1.5 && jump.onAir === "air", "a jump and a double Space on the roof take off as from the ground: " + JSON.stringify({ flying: jump.flying, rose: jump.rose, on: jump.onAir }));
  check(jump.back && jump.after.on === "roof" && jump.after.rayZ != null && near(jump.after.z, jump.after.rayZ + 1.65, 0.03), "and Shift brings it down on the roof again: " + JSON.stringify(jump.after));

  // ---- 7. the upper floor stays the upper floor; the living room is unchanged
  const rooms = await ev(async () => {
    const { a, key, info, W, sleep } = window.__rw, o = {}, mid = (r) => [r.polygon.reduce((s, q) => s + q[0], 0) / r.polygon.length, r.polygon.reduce((s, q) => s + q[1], 0) / r.polygon.length];
    a.walk.leave({ animate: false }); a.walk.enter({ x: -6, y: 5, yaw: 0, storey: 0, lock: false }); await sleep(200);
    o.afterLeave = { roof: W().roof, storey: info().storey, on: info().on }; o.floor1 = +a.graph.storeys[1].el + 0.001;
    const up = a.systems.rooms.find((r) => r.storey === 1), liv = a.systems.rooms.find((r) => /Wohn/.test(r.label) && r.storey === 0) || a.systems.rooms.find((r) => r.storey === 0);
    if (!up || !liv) return { ...o, missing: true };
    const [ux, uy] = a.walk.findFree(...mid(up), 1), [lx, ly] = a.walk.findFree(...mid(liv), 0);
    a.walk.teleport(ux, uy, { yaw: 0, pitch: 0, storey: 1 }); await sleep(400);
    let i = info(); o.up = { room: up.label, on: i.on, storey: i.storey, z: i.z, roof: W().roof };
    key("keydown", "w"); await sleep(1200); key("keyup", "w"); await sleep(200); i = info(); o.upWalked = { on: i.on, storey: i.storey, z: i.z, roof: W().roof };
    a.walk.teleport(lx, ly, { yaw: 0, pitch: 0, storey: 0 }); await sleep(400);
    i = info(); o.liv = { room: liv.label, on: i.on, storey: i.storey, z: i.z, floor: a.walk.surfaceZ(lx, ly) };
    // a point on the upper floor under a roof slope: the headroom rule holds (blocked where a ray up leaves less than 1.75 m under the roof)
    o.headroomRule = a.walk.blocked(ux, uy, 1) === false;
    return o;
  });
  M.rooms = rooms;
  check(rooms.afterLeave && rooms.afterLeave.roof === false && rooms.afterLeave.storey === 0 && rooms.afterLeave.on !== "roof", "leaving first person on the roof and entering again starts on the ground, not on the roof: " + JSON.stringify(rooms.afterLeave));
  check(!rooms.missing && rooms.up.on === "floor" && rooms.up.storey === 1 && rooms.up.roof === false && near(rooms.up.z, rooms.floor1 + 1.65, 0.05), "a walker placed on the upper floor stays on it (on floor, storey 1, the eye 1.65 m over the floor): " + JSON.stringify(rooms.up));
  check(!rooms.missing && rooms.upWalked.on === "floor" && rooms.upWalked.storey === 1 && rooms.upWalked.roof === false && near(rooms.upWalked.z, rooms.floor1 + 1.65, 0.05), "and walking on it keeps it there: " + JSON.stringify(rooms.upWalked));
  check(!rooms.missing && rooms.liv.on === "floor" && rooms.liv.storey === 0 && near(rooms.liv.z, rooms.liv.floor + 1.65, 0.03), "the living room on the ground floor is unchanged (on floor, storey 0, 1.65 m over the floor): " + JSON.stringify(rooms.liv));
  check(!rooms.missing && rooms.headroomRule === true, "the upper floor's own rules still apply under the roof (a free spot is free)");

  // ---- 8. the ground and a platform report themselves; the roof is not tested when the walker is far from it
  const kinds = await ev(async () => {
    const { a, sleep, W, info } = window.__rw;
    a.walk.teleport(-6, 5, { yaw: 0, pitch: 0, storey: 0 }); await sleep(300); const g = info().on;
    const porch = a.walkSurfaces.list.find((s) => /^porch-slab/.test(s.id)); let p = null;
    if (porch) { const b = porch.box || [Math.min(...porch.polygon.map((v) => v[0])), Math.min(...porch.polygon.map((v) => v[1])), Math.max(...porch.polygon.map((v) => v[0])), Math.max(...porch.polygon.map((v) => v[1]))]; a.walk.teleport((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, { yaw: 0, pitch: 0, storey: 0 }); await sleep(400); p = info().on; }
    return { ground: g, platform: p, roof: W().roof };
  });
  M.kinds = kinds;
  check(kinds.ground === "ground" && kinds.roof === false && (kinds.platform === null || kinds.platform === "platform"), "on the garden info().on is ground, on the porch slab platform: " + JSON.stringify(kinds));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", seconds: +((Date.now() - t0) / 1000).toFixed(1), measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), measured: M, fails }, null, 2)); process.exit(1); });
