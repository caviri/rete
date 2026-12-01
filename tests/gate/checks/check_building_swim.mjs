// Swimming in the pool of the FZK-Haus viewer (docs/building/swim.js, hooks in walk.js and pool.js). Walking onto the open pool drops the walker in (gravity, a splash) and the eye
// floats 0.14 m above the LIVE water level: never under it (every frame is sampled, the fall too), no per-frame eye step above the walker's bound (6 m/s of its fall); the head bobs
// (breathing still, a larger stroke while swimming; only the eye height; reduced motion: none); a change of the level moves the eye; the swimming speed is 40 % of the walking speed
// (Shift 60 %); the basin walls hold the swimmer, and keeping moving against any wall for 0.3 s gets out (an eased rise onto the paving, within 0.6 s of the push), at the ladder at once;
// crouch does not submerge; a push (Space) keeps the eye above the water; a double Space flies off the water; a closed cover blocks entry (one hint); closing the cover while swimming
// is refused (command, state change, the auto rule); ice carries the walker; idle floating with reduced motion renders no more than standing still. Needs FZK_SYSTEMS_DIR and
// FZK_WEATHER_DIR (the pool model runs on the weather) and FZK_LAND_DIR as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... FZK_WEATHER_DIR=... node check_building_swim.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();

function helpers() {
  const A = window.reteBuilding, S = (window.__s = { rows: [], simT: 0, last: performance.now(), frames: 0, skip: false, logs: [] });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 30000) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await sleep(15); return !!f(); };
  A.on("render", () => {
    // the walker's own step of this frame (app.frameDt, from the frame's time): the time read here, after the drawing, differed from it by the drawing's
    // own uneven time in software GL (a 4 mm "excess" over the 6 m/s bound)
    const n = performance.now(), dt = A.frameDt != null ? A.frameDt : Math.min(0.1, (n - S.last) / 1000); S.last = n; S.simT += dt; S.frames++;
    // the walker is loaded lazily (app.loadWalk below): a frame drawn before it exists has nothing to record (this handler threw there once, a page error of the check itself)
    if (!A.walk || !A.walk.state) return;
    const W = A.walk.state, v = A.pool && A.pool.view;
    S.rows.push({ t: S.simT, dt, z: A.camera.position.z, x: W.x, y: W.y, wz: v ? v.waterZ() : -0.38, sw: A.walk.swimming(), cl: !!W.climbing, fl: !!W.flying, yaw: W.yaw, cr: W.cr || 0, cut: S.skip }); S.skip = false;
  });
  const orig = A.log; A.log = (...a) => { S.logs.push(String(a[2])); return orig && orig.apply(A, a); };
  const sim = async (s) => { const t = S.simT; await until(() => S.simT - t >= s, 90000); return S.simT - t; };
  const tp = (x, y, yaw) => { S.skip = true; A.walk.teleport(x, y, { yaw, pitch: 0 }); };
  const last = () => S.rows[S.rows.length - 1];
  // teleport into the basin and wait until floating (the fall, the splash, the settling)
  const intoWater = async (x, y, yaw) => { tp(x, y, yaw); await until(() => { const r = last(); return r && r.sw && r.z - r.wz < 0.3; }, 30000); await sim(1.6); };
  const stats = (rows, f) => { const v = rows.map(f); return { min: Math.min(...v), max: Math.max(...v), mean: v.reduce((a, b) => a + b, 0) / v.length }; };
  window.__w = { stats, A, sleep, until, sim, tp, last, intoWater, S };
}

const stats = (rows, f) => { const v = rows.map(f); return { min: Math.min(...v), max: Math.max(...v), mean: v.reduce((a, b) => a + b, 0) / v.length }; };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 320, height: 200 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.pool && window.reteBuilding.pool.view, null, { timeout: 170000 });
  const ev = (f, a) => page.evaluate(f, a);
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 13 }); });
  await page.waitForFunction(() => window.reteBuilding.pool.state(), null, { timeout: 60000 });
  await ev(() => { const A = window.reteBuilding; A.pool.set({ cover: "open" }); });
  await ev(helpers);
  const ready = (Date.now() - t0) / 1000;
  const key = async (k, down = true) => (down ? page.keyboard.down(k) : page.keyboard.up(k));
  const tap = async (k) => { await page.keyboard.down(k); await page.keyboard.up(k); };

  const st = await ev(async () => { const { A, tp, until } = window.__w; await A.loadWalk(); A.walk.enter({ x: 9, y: -2.6, yaw: Math.PI, storey: 0, lock: false }); await until(() => !A.walk.state.gliding); await window.__w.sim(0.4); const r = window.__w.last(); return { z: r.z, wz: r.wz, api: typeof A.walk.swimming, info: A.walk.info().swimming }; });
  check(st.api === "function" && st.info === false, "app.walk.swimming() exists, info().swimming false on land: " + JSON.stringify(st));
  const GROUND = await ev(() => { const { A, tp, sim, last } = window.__w; return sim(0.3).then(() => { tp(9, -3.1, Math.PI); return sim(0.3).then(() => last().z); }); });
  notes.groundEyeZ = +GROUND.toFixed(3); notes.waterZ = st.wz;

  // ---- walking speed on the paving (east along the south... the north paving), for the ratio
  const walkV = await ev(async () => {
    const { tp, sim, S } = window.__w; tp(4.0, -4.3, -Math.PI / 2); await sim(0.3);
    return 0;
  });
  await key("w"); const a0 = await ev(() => ({ x: window.__w.last().x, t: window.__w.S.simT })); await ev(() => window.__w.sim(1.2)); const a1 = await ev(() => ({ x: window.__w.last().x, t: window.__w.S.simT })); await key("w", false);
  const walkSpeed = (a1.x - a0.x) / (a1.t - a0.t); notes.walkSpeed = +walkSpeed.toFixed(3);
  check(walkSpeed > 1.4 && walkSpeed < 1.9, "walking speed on the paving is about 1.7 m/s: " + walkSpeed.toFixed(2));

  // ---- 1. from the paving into the open pool: the fall, the splash, the float
  await ev(() => { const { tp, sim } = window.__w; tp(9, -4.2, Math.PI); return sim(0.3); });
  const i0 = await ev(() => window.__w.S.rows.length);
  await key("w");
  const inW = await ev(() => window.__w.until(() => window.__w.last().sw, 30000)); await key("w", false);
  check(inW, "walking south from the paving onto the open pool puts the walker in the water (swimming())");
  await ev(() => window.__w.until(() => { const r = window.__w.last(); return r.z - r.wz < 0.3; }));
  await ev(() => window.__w.sim(2.0));
  const fall = await ev((i) => window.__w.S.rows.slice(i).map((r) => ({ ...r })), i0);
  const swRows = fall.filter((r) => r.sw);
  check(swRows.length > 5 && swRows.every((r) => r.z >= r.wz + 0.05 - 1e-6), "never below the water surface while falling and floating (every frame): min " + Math.min(...swRows.map((r) => r.z - r.wz)).toFixed(3));
  const topFall = Math.max(...swRows.map((r) => r.z - r.wz)); notes.fallFromAbove = +topFall.toFixed(2);
  check(topFall > 1.0, "the walker falls from standing height (gravity) down to the water: " + topFall.toFixed(2) + " m above it at the start");
  let worst = 0; for (let k = 1; k < fall.length; k++) { if (fall[k].cut) continue; const b = 6 * fall[k].dt + 0.03; worst = Math.max(worst, Math.abs(fall[k].z - fall[k - 1].z) - b); }
  check(worst <= 0, "no per-frame eye step above the walker's bound (6 m/s): excess " + worst.toFixed(3));
  const ev1 = await ev(() => ({ info: window.__w.A.walk.info() }));
  check(ev1.info.swimming === true && ev1.info.storey === 0, "info().swimming is true in the water, the storey stays 0");
  // floating still: breathing bob
  const still0 = await ev(() => window.__w.S.rows.length); await ev(() => window.__w.sim(3.4));
  const still = await ev((i) => window.__w.S.rows.slice(i).map((r) => ({ ...r })), still0);
  const hs = stats(still, (r) => r.z - r.wz); notes.floatHeight = { min: +hs.min.toFixed(3), max: +hs.max.toFixed(3) };
  check(hs.min >= 0.10 && hs.max <= 0.18, "floating: the eye is 0.10-0.18 m above the water: " + JSON.stringify(notes.floatHeight));
  check(hs.max - hs.min >= 0.04 && hs.max - hs.min <= 0.08, "floating still: a breathing bob of about +-3 cm (peak to peak " + (hs.max - hs.min).toFixed(3) + ")");
  const depthDeep = await ev(() => { const { A, intoWater, last } = window.__w; return intoWater(5.6, -7.2, 0).then(() => last().z - last().wz); });
  const depthShallow = await ev(() => { const { A, intoWater, last } = window.__w; return intoWater(12.4, -8.2, 0).then(() => last().z - last().wz); });
  check(Math.abs(depthDeep - depthShallow) < 0.08 && depthDeep > 0.08 && depthShallow > 0.08, "the deep end and the shallow end make no difference to the eye: " + depthDeep.toFixed(3) + " / " + depthShallow.toFixed(3));

  // ---- 2. the level moves the eye
  await ev(() => window.__w.intoWater(9, -7.2, Math.PI / 2));
  const lvl = await ev(async () => { const { A, sim, last } = window.__w, s = A.pool.raw(), l0 = s.level; const r = []; s.level = l0 + 3; A.emit("pool", { what: "sim" }); await sim(1.8); const stats = window.__w.stats, a = stats(window.__s.rows.slice(-12), (q) => q.z - q.wz); r.push(a.min, a.max, last().wz); s.level = l0; A.emit("pool", { what: "sim" }); await sim(1.8); const b = stats(window.__s.rows.slice(-12), (q) => q.z - q.wz); r.push(b.min, b.max, last().wz); return r; });
  check(lvl[0] >= 0.09 && lvl[1] <= 0.19 && lvl[3] >= 0.09 && lvl[4] <= 0.19 && Math.abs((lvl[2] - lvl[5]) - 0.03) < 0.005, "a change of the pool level (+3 cm, back) moves the eye with it: " + JSON.stringify(lvl.map((v) => +v.toFixed(3))));

  // ---- 3. swimming: speed 40 % of walking (Shift 60 %), the stroke bob, only the eye height
  await ev(() => window.__w.intoWater(11.6, -7.2, Math.PI / 2));   // west
  await key("w"); await ev(() => window.__w.sim(1.6));
  const sw0 = await ev(() => { const l = window.__w.last(); return { x: l.x, t: window.__w.S.simT, i: window.__w.S.rows.length }; });
  await ev(() => window.__w.sim(2.0));
  const sw1 = await ev(() => { const l = window.__w.last(); return { x: l.x, t: window.__w.S.simT }; });
  const swim = await ev((i) => window.__w.S.rows.slice(i).map((r) => ({ ...r })), sw0.i); await key("w", false);
  const swimSpeed = (sw0.x - sw1.x) / (sw1.t - sw0.t); notes.swimSpeed = +swimSpeed.toFixed(3); notes.ratio = +(swimSpeed / walkSpeed).toFixed(3);
  check(Math.abs(swimSpeed / walkSpeed - 0.4) < 0.07, "swimming speed is about 40 % of the walking speed: " + notes.ratio);
  const hb = stats(swim, (r) => r.z - r.wz); notes.swimBob = { min: +hb.min.toFixed(3), max: +hb.max.toFixed(3) };
  check(hb.min >= 0.05 && hb.max - hb.min >= 0.08 && hb.max - hb.min <= 0.15, "swimming: a stroke bob of about +-5-6 cm, never under 5 cm above the water: " + JSON.stringify(notes.swimBob));
  let yawMoved = 0; for (const r of swim) yawMoved = Math.max(yawMoved, Math.abs(r.yaw - swim[0].yaw)); check(yawMoved < 1e-6, "the bob writes no yaw: " + yawMoved);
  // Shift: the faster stroke
  await ev(() => window.__w.intoWater(12.2, -7.2, Math.PI / 2));
  await key("Shift"); await key("w"); await ev(() => window.__w.sim(1.5));
  const f0 = await ev(() => ({ x: window.__w.last().x, t: window.__w.S.simT })); await ev(() => window.__w.sim(1.4)); const f1 = await ev(() => ({ x: window.__w.last().x, t: window.__w.S.simT })); await key("w", false); await key("Shift", false);
  const fastRatio = ((f0.x - f1.x) / (f1.t - f0.t)) / walkSpeed; notes.fastRatio = +fastRatio.toFixed(3);
  check(Math.abs(fastRatio - 0.6) < 0.1, "Shift: a faster stroke at about 60 % of the walking speed: " + notes.fastRatio);

  // ---- 4. the walls hold the swimmer; out after the push at any wall point; at the ladder at once
  const exits = {};
  for (const [name, x, y, yaw, wall] of [["west", 5.26, -8.0, Math.PI / 2, (r) => r.x < 5.0], ["north", 8.0, -5.46, 0, (r) => r.y > -5.2], ["south", 7.0, -8.94, Math.PI, (r) => r.y < -9.2], ["east", 12.74, -8.2, -Math.PI / 2, (r) => r.x > 13.0]]) {
    await ev((a) => window.__w.intoWater(a[0], a[1], a[2]), [x, y, yaw]);
    const i = await ev(() => window.__w.S.rows.length), tk = await ev(() => window.__w.S.simT);
    await key("w");
    const got = await ev(() => window.__w.until(() => window.__w.last().cl, 20000)); const tr0 = await ev(() => window.__w.S.simT);
    await ev(() => window.__w.until(() => !window.__w.last().cl && !window.__w.last().sw, 30000)); await key("w", false); await ev(() => window.__w.sim(0.3));
    const rows = await ev((i0) => window.__w.S.rows.slice(i0).map((r) => ({ ...r })), i);
    const beforeRise = rows.filter((r) => !r.cl && r.sw), end = rows[rows.length - 1];
    const dt = tr0 - tk; exits[name] = { got, push: +dt.toFixed(2), x: +end.x.toFixed(2), y: +end.y.toFixed(2), z: +end.z.toFixed(3) };
    check(got && dt <= 0.6 && dt >= 0.25, name + " wall: the rise starts 0.3 s after the push (within 0.6 s): " + dt.toFixed(2));
    check(!beforeRise.some(wall), name + " wall: the swimmer stays inside the footprint until the rise");
    check(!end.sw && !end.cl && wall(end) && Math.abs(end.z - GROUND) < 0.06, name + " wall: ends standing on the paving outside the basin: " + JSON.stringify(exits[name]) + " ground " + GROUND.toFixed(3));
    const rise = rows.filter((r) => r.cl); const zs = rise.map((r) => r.z); let mono = true; for (let k = 1; k < zs.length; k++) if (zs[k] < zs[k - 1] - 0.05) mono = false;
    check(rise.length >= 3 && mono && rise.every((r) => r.z >= r.wz + 0.05), name + " wall: an eased rise, never under the water (" + rise.length + " frames)");
    let wst = 0; for (let k = 1; k < rows.length; k++) { if (rows[k].cut) continue; wst = Math.max(wst, Math.abs(rows[k].z - rows[k - 1].z) - (6 * rows[k].dt + 0.03)); }
    check(wst <= 0, name + " wall: no per-frame eye step above the bound: " + wst.toFixed(3));
  }
  await ev(() => window.__w.intoWater(12.74, -5.8, -Math.PI / 2));
  const tkL = await ev(() => window.__w.S.simT); await key("w");
  const gotL = await ev(() => window.__w.until(() => window.__w.last().cl, 20000)); const trL = await ev(() => window.__w.S.simT); await key("w", false);
  await ev(() => window.__w.until(() => !window.__w.last().cl && !window.__w.last().sw, 30000));
  check(gotL && trL - tkL < 0.2, "at the ladder the rise starts at once: " + (trL - tkL).toFixed(2) + " s");
  notes.ladderPush = +(trL - tkL).toFixed(2);
  const endL = await ev(() => window.__w.last()); check(endL.x > 13.0 && !endL.sw, "the ladder gets out onto the east coping side: x " + endL.x.toFixed(2));

  // ---- 5. crouch does not submerge, a push keeps the eye above the water, double Space flies off
  await ev(() => window.__w.intoWater(9, -7.2, Math.PI / 2));
  const c0 = await ev(() => window.__w.S.rows.length); await key("c"); await ev(() => window.__w.sim(1.5)); await key("Control"); await ev(() => window.__w.sim(0.8)); await key("Control", false); await key("c", false);
  const crow = await ev((i) => window.__w.S.rows.slice(i).map((r) => ({ ...r })), c0);
  check(crow.every((r) => r.z >= r.wz + 0.05 && r.cr === 0) && Math.min(...crow.slice(5).map((r) => r.z - r.wz)) >= 0.09, "crouch (C, Ctrl) does not submerge the eye: min " + Math.min(...crow.map((r) => r.z - r.wz)).toFixed(3));
  const p0 = await ev(() => window.__w.S.rows.length); await tap(" "); await ev(() => window.__w.sim(1.4));
  const prow = await ev((i) => window.__w.S.rows.slice(i).map((r) => ({ ...r })), p0);
  const ph = stats(prow, (r) => r.z - r.wz);
  check(prow.every((r) => r.sw && r.z >= r.wz + 0.05) && ph.max < 0.4, "Space in the water is a small push: the walker stays in the water, max " + ph.max.toFixed(3) + " above it");
  await ev(() => window.__w.sim(0.6));
  await tap(" "); await ev(() => window.__w.sleep(60)); await page.keyboard.down(" ");
  const flew = await ev(() => window.__w.until(() => window.__w.A.walk.isFlying() && window.__w.last().z - window.__w.last().wz > 0.9, 30000)); await page.keyboard.up(" ");
  const fr = await ev(() => ({ sw: window.__w.A.walk.swimming(), fl: window.__w.A.walk.isFlying(), up: window.__w.last().z - window.__w.last().wz }));
  check(flew && !fr.sw && fr.fl, "a double Space takes off from the water: " + JSON.stringify(fr));
  await ev(() => window.__w.A.walk.setFlying(false));

  // ---- 6. ice carries the walker
  await ev(() => { const { A, tp } = window.__w; A.pool.raw().Tw = -1; A.emit("pool", { what: "sim" }); tp(9, -4.0, Math.PI); });
  await ev(() => window.__w.sim(0.6)); await key("w");
  await ev(() => window.__w.until(() => window.__w.last().y < -6.5, 30000)); await ev(() => window.__w.sim(1.5)); await key("w", false);
  const ice = await ev(() => ({ r: window.__w.last(), sw: window.__w.A.walk.swimming() }));
  check(!ice.sw && ice.r.y < -6.5 && Math.abs(ice.r.z - ice.r.wz - 1.65) < 0.08, "frozen: the walker walks on the ice at the water level (eye " + (ice.r.z - ice.r.wz).toFixed(3) + " above it, not swimming)");
  await ev(() => window.__w.tp(9, -7.0, 0)); await ev(() => window.__w.sim(0.5)); await key("w");
  await ev(() => window.__w.until(() => window.__w.last().y > -4.6, 30000)); await ev(() => window.__w.sim(1.6)); await key("w", false);
  const off = await ev(() => window.__w.last()); check(Math.abs(off.z - GROUND) < 0.05 && off.y > -4.7, "back on the paving the eye is at the standing height again: " + off.z.toFixed(3) + " vs " + GROUND.toFixed(3));
  await ev(() => { const { A } = window.__w; A.pool.raw().Tw = 22; A.emit("pool", { what: "sim" }); });

  // ---- 7. the cover closed blocks entry, with one hint; closing it while swimming is refused
  await ev(() => { const { A, tp } = window.__w; A.pool.set({ cover: "closed" }); tp(9, -4.2, Math.PI); window.__s.logs.length = 0; });
  await ev(() => window.__w.sim(0.4)); await key("w"); await ev(() => window.__w.sim(2.4)); await key("w", false);
  const blk = await ev(() => ({ y: window.__w.last().y, sw: window.__w.A.walk.swimming(), logs: window.__s.logs.slice(), z: window.__w.last().z }));
  check(!blk.sw && blk.y > -5.2, "the closed cover blocks entry: the walker stays on the coping side (y " + blk.y.toFixed(2) + ")");
  check(blk.logs.filter((l) => /cover is closed/.test(l)).length === 1, "one hint 'The cover is closed' in the log: " + JSON.stringify(blk.logs));
  await ev(() => { const { A } = window.__w; A.pool.set({ cover: "open" }); });
  await ev(() => window.__w.until(() => window.__w.A.pool.view.cover().u < 0.5, 20000));
  await ev(() => window.__w.intoWater(9, -7.2, Math.PI / 2));
  const veto = await ev(async () => {
    const { A, sim, S } = window.__w, r = {}; S.logs.length = 0;
    try { A.pool.set({ cover: "closed" }); r.threw = false; } catch (e) { r.threw = true; r.msg = String(e.message); }
    try { A.setState("pool-cover", "closed"); } catch { /* none */ } A.emit("state", { id: "pool-cover", state: "closed", prev: "open" });
    await sim(0.5); r.node = A.getState("pool-cover"); r.state = A.pool.raw().cover; r.settings = A.pool.settings().cover; r.u = A.pool.view.cover().u;
    A.pool.set({ cover: "auto" }); A.sun.set({ date: "2026-07-15", time: 23.5 }); A.pool.sync(); await sim(0.5); r.auto = A.pool.raw().cover; r.sw = A.walk.swimming();
    r.logs = S.logs.slice(); return r;
  });
  check(veto.threw && /someone is in the pool/.test(veto.msg), "closing the cover while swimming through the settings is refused: " + JSON.stringify(veto.msg));
  check(veto.node === "open" && veto.state === "open", "the cover node and the model stay open after a state change to closed while swimming: " + JSON.stringify(veto));
  check(veto.auto === "open" && veto.sw, "the auto rule (night) does not close the cover over a swimmer: " + veto.auto);
  check(veto.logs.some((l) => /stays open/.test(l)), "the refusal is logged: " + JSON.stringify(veto.logs));
  await ev(() => { const { A } = window.__w; A.sun.set({ date: "2026-07-15", time: 13 }); A.pool.set({ cover: "open" }); });

  // ---- 8. idle: floating still with reduced motion renders no more than standing still; the bob is off
  await page.emulateMedia({ reducedMotion: "reduce" });
  await ev(() => window.__w.A.walk.teleport(9, -3.1, { yaw: 0, pitch: 0 })); await ev(() => window.__w.sim(0.5));
  const fa = await ev(async () => { const { S, sleep } = window.__w, f0 = S.frames; await sleep(2500); return S.frames - f0; });
  await ev(() => window.__w.intoWater(9, -7.2, 0)); await ev(() => window.__w.sim(1.0));
  const fb = await ev(async () => { const { S, sleep } = window.__w, f0 = S.frames, i0 = S.rows.length; await sleep(2500); return { n: S.frames - f0, rows: S.rows.slice(i0).map((r) => r.z - r.wz) }; });
  notes.idleFrames = { standing: fa, floating: fb.n };
  check(fb.n <= fa * 1.3 + 3, "floating still renders no more than standing still: " + fb.n + " vs " + fa + " frames");
  check(Math.max(...fb.rows) - Math.min(...fb.rows) < 0.01, "reduced motion: no bob");
  await page.emulateMedia({ reducedMotion: "no-preference" });

  await ev(() => window.__w.A.walk.leave());
  check(errs.length === 0, "no page errors: " + JSON.stringify(errs.slice(0, 4)));
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", ready_s: +ready.toFixed(1), total_s: +((Date.now() - t0) / 1000).toFixed(1), notes, exits, fails }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error("check_building_swim crashed:", e && e.stack || e); process.exit(2); });
