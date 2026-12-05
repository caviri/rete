// The stairs of the FZK-Haus by hand (docs/building/stair-walk.js, walk.js): the stair is walkable geometry, the walker takes it with the movement keys.
//   Up: real key presses (W held, the view steered the way a hand turns the mouse, the check sets the yaw, the page never does): the eye rises monotonically, never by more than a
//   riser per frame, over the 15 treads, the storey changes once, half way, the scripted climb never starts, the walker ends on the gallery floor. Stop half way: nothing moves,
//   the eye stands at the tread. Turn and go down: the eye falls monotonically to the ground floor, the storey changes back once. The sides are solid (outwards, inwards), the
//   opening of the upper floor is not a way into the void. Sprint is faster, the stair is slower than the flat, crouching on the stair lowers the eye and standing up raises it.
//   "Stairs: climb automatically": off by default (E and walking into the foot do not start the scripted climb), on it does, the setting is saved. A flight added with
//   app.walk.addStair (a straight one): the eye follows its treads, its sides block, removing it takes it away. Taking off to fly from the stair keeps the eye.
// Needs FZK_SYSTEMS_DIR (and FZK_LAND_DIR) as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_stairwalk.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();

// in the page: window.__sw
function helpers() {
  const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = (k, down = true) => window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { key: k, bubbles: true }));
  const W = () => a.walk.state;
  const sp = a.meshByGuid.get(a.graph.nodes.find((q) => q.c === "IfcStair").n).userData.stair;
  // the view the way a hand steers it round the spiral: forward along the walking line (sign +1 up, -1 down), pulled towards the radius `rw`
  const along = (sign, rw = 0.48) => () => {
    const w = W(), dx = w.x - sp.cx, dy = w.y - sp.cy, r = Math.hypot(dx, dy) || 1, ang = Math.atan2(dy, dx), k = (r - rw) * 2.5;
    const fx = -Math.sin(ang) * sp.dir * sign - dx / r * k, fy = Math.cos(ang) * sp.dir * sign - dy / r * k; w.yaw = Math.atan2(-fx, fy);
  };
  const aimAt = (x, y) => () => { const w = W(); w.yaw = Math.atan2(-(x - w.x), y - w.y); };
  const radial = (sign) => () => { const w = W(), dx = w.x - sp.cx, dy = w.y - sp.cy; w.yaw = Math.atan2(-sign * dx, sign * dy); };   // outwards (+1) or inwards (-1)
  // one sample per animation frame: [ms, x, y, eye z, storey, tread, yaw, climbing, radius, fz]
  const drive = (steer, until, ms = 25000) => new Promise((res) => {
    const out = [], t0 = performance.now();
    const f = () => {
      const t = performance.now() - t0; if (steer) steer(out, t);
      const w = W(), c = a.camera.position;
      out.push([t, w.x, w.y, c.z, w.storey, w.fl ? w.fk : null, w.yaw, w.climbing, Math.hypot(w.x - sp.cx, w.y - sp.cy), w.fz]);
      if ((until && until(out, t)) || t > ms) res(out); else requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  });
  const hold = async (k, ms) => { key(k); await sleep(ms); key(k, false); await sleep(60); };
  window.__sw = { a, sleep, key, W, sp, along, aimAt, radial, drive, hold };
}
const monotone = (S, up, tol = 0.002) => { let run = up ? -1e9 : 1e9, worst = 0; for (const s of S) { if (up) { run = Math.max(run, s[3]); worst = Math.max(worst, run - s[3]); } else { run = Math.min(run, s[3]); worst = Math.max(worst, s[3] - run); } } return { worst: +worst.toFixed(4), ok: worst <= tol }; };
const maxDz = (S) => { let m = 0; for (let i = 1; i < S.length; i++) m = Math.max(m, Math.abs(S[i][3] - S[i - 1][3])); return +m.toFixed(4); };
const storeyChanges = (S) => { const ch = []; for (let i = 1; i < S.length; i++) if (S[i][4] !== S[i - 1][4]) ch.push({ from: S[i - 1][4], to: S[i][4], z: +S[i][3].toFixed(3) }); return ch; };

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
  const EYE = 1.65, F0 = 0.001, F1 = 2.701;

  await ev(async () => { const { a, sleep } = window.__sw; await a.loadWalk(); a.walk.enter({ x: 5.9, y: 2.0, storey: 0, yaw: 0, lock: false }); await sleep(200); });

  // ---- the default: by hand
  const D = await ev(() => { const { a } = window.__sw; return { auto: a.walk.stairsAuto(), stairs: a.walk.stairs().map((s) => s.id + ":" + s.kind), api: ["addStair", "removeStair", "stairs", "setStairsAuto"].every((k) => typeof a.walk[k] === "function") }; });
  check(D.auto === false && D.api && D.stairs.includes("main:spiral"), "the stair is by hand by default, the house's flight is registered as the spiral, the api is there: " + JSON.stringify(D));

  // ---- up: from the floor beside the stair, W held, the hand steering
  const UP = await ev(async () => {
    const { a, sleep, key, W, sp, aimAt, along, drive } = window.__sw;
    const foot = [sp.cx + 0.5 * Math.cos(sp.th[0] - 0.55), sp.cy + 0.5 * Math.sin(sp.th[0] - 0.55)];
    a.walk.teleport(sp.cx + 1.7 * Math.cos(sp.th[0] - 0.55), sp.cy + 1.7 * Math.sin(sp.th[0] - 0.55), { storey: 0, yaw: 0 }); W().cr = 0; await sleep(150);
    const z0 = a.camera.position.z; let phase = 0; const spiral = along(1), toFoot = aimAt(foot[0], foot[1]);
    key("w");
    const west = aimAt(5.5, 3.64);
    const S = await drive((o, t) => { const w = W(), l = o[o.length - 1]; if (Math.hypot(w.x - sp.cx, w.y - sp.cy) < 0.8) phase = 1; if (l && l[4] === 1 && l[5] === null) phase = 2; (phase === 2 ? west : phase ? spiral : toFoot)(); }, (o) => { const l = o[o.length - 1]; return l[4] === 1 && l[9] === null && l[3] > 4.3; }, 30000);
    key("w", false); await sleep(900);
    return { z0, S, end: { z: a.camera.position.z, storey: W().storey, climbing: W().climbing, fl: !!W().fl, fz: W().fz, info: a.walk.info() } };
  });
  const S = UP.S, SF = S.filter((s) => s[9] !== null), tr = new Set(S.map((s) => s[5]).filter((k) => k != null));
  check(Math.abs(UP.z0 - (F0 + EYE)) < 0.03, "up: the walker starts on the ground floor, standing: " + UP.z0);
  check(S.every((s) => s[7] === false), "up: the scripted climb never starts (the stair is by hand)");
  check(monotone(SF, true).ok, "up: the eye height rises monotonically: " + JSON.stringify(monotone(SF, true)));
  check(maxDz(SF) < 0.2, "up: the eye never jumps by more than a riser (0.177 m) in a frame: " + maxDz(SF));
  check(tr.size >= 12 && Math.max(...tr) === 14, "up: the walker stands on the treads in turn (" + tr.size + " of 15 seen, the last is 14)");
  const ch = storeyChanges(S);
  check(ch.length === 1 && ch[0].from === 0 && ch[0].to === 1 && ch[0].z > 2.7 && ch[0].z < 3.5, "up: the storey changes once, half way up the flight: " + JSON.stringify(ch));
  check(UP.end.storey === 1 && Math.abs(UP.end.z - (F1 + EYE)) < 0.03 && !UP.end.fl && UP.end.fz === null && UP.end.info.storey === 1 && !UP.end.climbing, "up: it ends on the gallery floor, standing, off the flight, info() says storey 1: " + JSON.stringify(UP.end));
  // the speed on the flight: the path along the treads over the time on them is slower than the flat walk (1.7 m/s)
  const onF = S.filter((s) => s[5] != null); let len = 0; for (let i = 1; i < onF.length; i++) len += Math.hypot(onF[i][1] - onF[i - 1][1], onF[i][2] - onF[i - 1][2]);
  const spd = len / ((onF[onF.length - 1][0] - onF[0][0]) / 1000);
  check(spd > 0.4 && spd < 1.2, "up: the speed on the flight is slower than on the flat (1.7 m/s): " + spd.toFixed(2) + " m/s");

  // ---- stop half way: nothing moves
  const H = await ev(async () => {
    const { a, sleep, key, W, sp, along, drive } = window.__sw;
    a.walk.teleport(sp.cx + 0.48 * Math.cos(sp.th[0] - 0.4), sp.cy + 0.48 * Math.sin(sp.th[0] - 0.4), { storey: 0, yaw: 0 }); await sleep(100);
    key("w"); await drive(along(1), (o) => o[o.length - 1][5] >= 6, 15000); key("w", false); await sleep(900);
    const w = W(), p0 = { x: w.x, y: w.y, z: a.camera.position.z, k: w.fk, yaw: w.yaw, storey: w.storey };
    await sleep(1200);
    const p1 = { x: w.x, y: w.y, z: a.camera.position.z, k: w.fk, yaw: w.yaw, storey: w.storey };
    return { p0, p1, top: sp.top[p0.k], idle: a.walk.info().stair };
  });
  check(H.p0.k >= 6 && Math.hypot(H.p1.x - H.p0.x, H.p1.y - H.p0.y) < 1e-6 && Math.abs(H.p1.z - H.p0.z) < 0.001 && H.p1.k === H.p0.k && H.p1.yaw === H.p0.yaw, "half way: with no key held nothing moves, the view does not turn: " + JSON.stringify(H));
  check(Math.abs(H.p0.z - (H.top + EYE)) < 0.012 && H.idle && H.idle.tread === H.p0.k, "half way: the eye stands at the tread under the feet, info().stair says which: " + JSON.stringify([H.p0.z, H.top + EYE, H.idle]));

  // ---- the sides are solid: pushing outwards, then inwards, from half way up
  const SD = await ev(async () => {
    const { a, sleep, key, W, sp, radial, drive } = window.__sw, out = {};
    const k0 = W().fk, z0 = a.camera.position.z;
    key("w"); const so = await drive(radial(1), null, 2200); key("w", false); await sleep(300);
    out.outMaxR = Math.max(...so.map((s) => s[8])); out.outDz = Math.abs(a.camera.position.z - z0);
    key("w"); const si = await drive(radial(-1), null, 2200); key("w", false); await sleep(300);
    out.inMinR = Math.min(...si.map((s) => s[8])); out.inDz = Math.abs(a.camera.position.z - z0); out.k0 = k0; out.rOut = sp.rOut;
    return out;
  });
  check(SD.outMaxR < SD.rOut - 0.045 - 0.17 + 0.02 && SD.outDz < 0.19, "the side of the flight (railing) is solid: pushing outwards stays inside the balustrade, the height changes by one riser at most (sliding along the rail): " + JSON.stringify(SD));
  check(SD.inMinR > 0.25 && SD.inDz < 0.19, "the column is solid: pushing inwards stays out of it, the height changes by one riser at most (sliding along the rail): " + JSON.stringify(SD));

  // ---- turn and go down: from the same place
  const DN = await ev(async () => {
    const { a, sleep, key, W, sp, along, radial, drive } = window.__sw;
    key("w"); await drive(along(1), (o) => o[o.length - 1][5] >= 10, 15000);   // up first, past the storey change
    let ph = 0; const out = radial(1), back = along(-1);
    key("w", false); await sleep(500); back(); await sleep(50); key("w");   // stop, turn round (the hand), go
    const S = await drive((o) => { const l = o[o.length - 1]; if (l && l[4] === 0 && l[5] === null) ph = 1; (ph ? out : back)(); }, (o) => { const l = o[o.length - 1]; return l[4] === 0 && l[9] === null && l[3] < 1.7; }, 25000);
    key("w", false); await sleep(900);
    return { S, end: { z: a.camera.position.z, storey: W().storey, fl: !!W().fl, fz: W().fz, climbing: W().climbing } };
  });
  const DF = DN.S.filter((s) => s[9] !== null);
  check(monotone(DF, false).ok && maxDz(DF) < 0.2 && DN.S.every((s) => s[7] === false), "down: turning round and walking goes down, the eye falls monotonically, never by more than a riser a frame: " + JSON.stringify([monotone(DF, false), maxDz(DF)]));
  const chd = storeyChanges(DN.S);
  check(chd.length === 1 && chd[0].from === 1 && chd[0].to === 0, "down: the storey changes back once: " + JSON.stringify(chd));
  check(DN.end.storey === 0 && Math.abs(DN.end.z - (F0 + EYE)) < 0.03 && !DN.end.fl && DN.end.fz === null, "down: it ends on the ground floor, standing: " + JSON.stringify(DN.end));

  // ---- the opening of the upper floor: walking from the gallery through the mouth onto the stair is possible, into the void is not
  const OP = await ev(async () => {
    const { a, sleep, key, W, sp, drive } = window.__sw, out = {};
    a.walk.teleport(6.4, 3.62, { storey: 1, yaw: -Math.PI / 2 }); await sleep(150);
    key("w"); const S = await drive(null, null, 3500); key("w", false);   // east, through the mouth, towards the opening
    out.minZ = Math.min(...S.map((s) => s[3])); out.maxX = Math.max(...S.map((s) => s[1])); out.endStorey = W().storey; out.onStair = !!W().fl; out.rOut = sp.rOut; out.cx = sp.cx; out.t11 = sp.top[11] + 1.65;
    a.walk.teleport(9.5, 4.6, { storey: 1, yaw: Math.PI }); await sleep(150);   // south from the gallery's north strip, into the void beside the stair
    key("w"); const S2 = await drive(null, null, 2500); key("w", false);
    out.minZ2 = Math.min(...S2.map((s) => s[3])); out.minY2 = Math.min(...S2.map((s) => s[2]));
    return out;
  });
  check(OP.minZ > OP.t11 - 0.02 && OP.maxX < OP.cx + 0.9, "the opening: walking east from the gallery through the mouth steps onto the stair (the only way down), never into the void: the eye stays above tread 11 and inside the balustrade: " + JSON.stringify(OP));
  check(OP.minZ2 > 2.701 + EYE - 0.05 && OP.minY2 > 4.0, "the opening: walking south from the north strip is stopped by the guard (no way into the void): " + JSON.stringify(OP));

  // ---- sprint, crouch
  const SC = await ev(async () => {
    const { a, sleep, key, W, sp, along, drive } = window.__sw, out = {};
    const run = async (shift) => {
      a.walk.teleport(sp.cx + 0.48 * Math.cos(sp.th[0] - 0.4), sp.cy + 0.48 * Math.sin(sp.th[0] - 0.4), { storey: 0, yaw: 0 }); await sleep(200);
      if (shift) key("shift"); key("w");
      const S = await drive(along(1), (o) => o[o.length - 1][5] >= 12, 20000); key("w", false); if (shift) key("shift", false); await sleep(300);
      const first = S.find((s) => s[5] != null); return (S[S.length - 1][0] - first[0]) / 1000;
    };
    out.tWalk = await run(false); out.tRun = await run(true);
    // crouch on the flight: the eye drops, standing up brings it back
    a.walk.teleport(sp.cx + 0.48 * Math.cos(sp.th[0] - 0.4), sp.cy + 0.48 * Math.sin(sp.th[0] - 0.4), { storey: 0, yaw: 0 }); await sleep(100);
    key("w"); await drive(along(1), (o) => o[o.length - 1][5] >= 6, 15000); key("w", false); await sleep(700);
    const z0 = a.camera.position.z; key("c"); await sleep(700); out.dropped = z0 - a.camera.position.z; out.cr = W().cr; key("c", false); await sleep(900);
    out.back = Math.abs(a.camera.position.z - z0); out.crAfter = W().cr;
    return out;
  });
  check(SC.tRun < SC.tWalk * 0.75, "sprint (Shift) climbs faster: " + SC.tRun.toFixed(2) + " s against " + SC.tWalk.toFixed(2) + " s");
  check(Math.abs(SC.dropped - 0.65) < 0.06 && SC.cr === 1 && SC.back < 0.01 && SC.crAfter === 0, "crouching on the flight lowers the eye by 0.65 m, standing up on the flight is possible: " + JSON.stringify(SC));

  // ---- taking off to fly from the flight keeps the eye
  const FL = await ev(async () => {
    const { a, sleep, key, W, sp, along, drive } = window.__sw;
    a.walk.teleport(sp.cx + 0.48 * Math.cos(sp.th[0] - 0.4), sp.cy + 0.48 * Math.sin(sp.th[0] - 0.4), { storey: 0, yaw: 0 }); await sleep(100);
    key("w"); await drive(along(1), (o) => o[o.length - 1][5] >= 8, 15000); key("w", false); await sleep(600);
    const z0 = a.camera.position.z; a.walk.setFlying(true); await sleep(200);
    const out = { dz: Math.abs(a.camera.position.z - z0), fl: !!W().fl, fz: W().fz, flying: a.walk.isFlying() };
    a.walk.setFlying(false); await sleep(300); out.landed = { flying: a.walk.isFlying(), z: a.walk.info().z, fz: W().fz, fl: !!W().fl };
    a.walk.teleport(5.9, 2.0, { storey: 0, yaw: 0 });
    return out;
  });
  check(FL.dz < 0.02 && !FL.fl && FL.fz === null && FL.flying && FL.landed.fz === null && !FL.landed.fl && Number.isFinite(FL.landed.z), "taking off from the flight keeps the eye and leaves the flight, landing is clean: " + JSON.stringify(FL));

  // ---- a flight added with addStair: a straight one in the living room
  const ST = await ev(async () => {
    const { a, sleep, key, W, drive } = window.__sw, out = {};
    const id = a.walk.addStair({ id: "test-straight", from: [8.8, 1.6, 0.001], to: [11.0, 1.6, 1.0], width: 1.0, risers: 6 });
    out.id = id; out.listed = a.walk.stairs().map((s) => s.id); out.keepBlocks = a.walk.blocked(10, 1.6, 0);
    a.walk.teleport(8.0, 1.6, { storey: 0, yaw: -Math.PI / 2 }); await sleep(150);
    key("w"); const up = await drive(null, null, 5000); key("w", false); await sleep(800);
    out.upZ = up.filter((s) => s[9] !== null).map((s) => s[3]); out.endZ = a.camera.position.z; out.endX = W().x; out.stairInfo = a.walk.info().stair; out.endStorey = W().storey;
    out.upMono = (() => { let run = -1e9, worst = 0; for (const z of out.upZ) { run = Math.max(run, z); worst = Math.max(worst, run - z); } return worst; })();
    // sideways at the top: the sides are solid
    W().yaw = 0; key("w"); const sd = await drive(null, null, 2000); key("w", false);   // north
    out.maxY = Math.max(...sd.map((s) => s[2]));
    W().yaw = Math.PI; key("w"); const sd2 = await drive(null, null, 2500); key("w", false);   // south
    out.minY = Math.min(...sd2.map((s) => s[2]));
    // back down to the floor
    W().yaw = Math.PI / 2; key("w"); const dn = await drive(null, (o) => o[o.length - 1][3] < 1.7 && !W().fl, 8000); key("w", false); await sleep(800);
    out.downEnd = a.camera.position.z; out.downFl = !!W().fl;
    out.removed = a.walk.removeStair("test-straight"); out.after = a.walk.stairs().map((s) => s.id); out.keepAfter = a.walk.blocked(10, 1.6, 0);
    return out;
  });
  check(ST.id === "test-straight" && ST.listed.includes("test-straight") && ST.keepBlocks, "addStair: the straight flight is registered and its keep-out zone blocks app.walk.blocked: " + JSON.stringify([ST.id, ST.listed, ST.keepBlocks]));
  check(ST.upMono < 0.002 && Math.abs(ST.endZ - (F0 + 5 * (1.0 - F0) / 6 + EYE)) < 0.03 && ST.stairInfo && ST.stairInfo.id === "test-straight", "addStair: the eye follows its treads to the top one and the walker stops at the end (no floor there): " + JSON.stringify({ mono: ST.upMono, z: ST.endZ, want: F0 + 5 * (1.0 - F0) / 6 + EYE, info: ST.stairInfo, x: ST.endX }));
  check(ST.maxY < 1.6 + 0.5 - 0.17 + 0.02 && ST.minY > 1.6 - 0.5 + 0.17 - 0.02, "addStair: the sides of the flight are solid: " + JSON.stringify([ST.maxY, ST.minY]));
  check(ST.downEnd > F0 + EYE - 0.03 && ST.downEnd < F0 + EYE + 0.03 && !ST.downFl, "addStair: walking back down ends on the floor: " + JSON.stringify([ST.downEnd, ST.downFl]));
  check(ST.removed === true && !ST.after.includes("test-straight") && ST.keepAfter === false, "removeStair takes the flight away: " + JSON.stringify([ST.removed, ST.after, ST.keepAfter]));

  // ---- "Stairs: climb automatically": off, then on, and saved
  const AU = await ev(async () => {
    const { a, sleep, key, W } = window.__sw, out = {};
    a.walk.teleport(5.9, 2.0, { storey: 0, yaw: -0.9 }); W().cr = 0; await sleep(150);
    let started = false; const iv = setInterval(() => { if (W().climbing) started = true; }, 30);
    key("w"); await sleep(2500); key("w", false); key("e"); key("e", false); await sleep(300); clearInterval(iv);
    out.offStarted = started; out.offAuto = a.walk.stairsAuto();
    a.walk.setStairsAuto(true); out.onAuto = a.walk.stairsAuto(); a.walk.teleport(5.9, 2.0, { storey: 0, yaw: -0.9 }); await sleep(150);
    key("w"); const s0 = performance.now(); while (!W().climbing && performance.now() - s0 < 8000) await sleep(30); out.onStarted = W().climbing; key("w", false);
    const s1 = performance.now(); while (W().climbing && performance.now() - s1 < 40000) await sleep(100);
    out.onStorey = W().storey; out.onZ = a.walk.info().z;
    await sleep(400); out.saved = JSON.parse(localStorage.getItem("reteBuilding.ui.v1") || "{}").stairsAuto;
    a.walk.setStairsAuto(false); a.walk.teleport(5.9, 2.0, { storey: 0, yaw: 0 }); await sleep(100);
    return out;
  });
  check(AU.offAuto === false && AU.offStarted === false, "stairs off (the default): walking into the foot and E do not start the scripted climb: " + JSON.stringify(AU));
  check(AU.onAuto === true && AU.onStarted === true && AU.onStorey === 1 && Math.abs(AU.onZ - (F1 + EYE)) < 0.05 && AU.saved === true, "stairs on: walking into the foot plays the scripted climb up to the gallery, the setting is saved: " + JSON.stringify(AU));
  check(errs.length === 0, "no page errors: " + JSON.stringify(errs.slice(0, 4)));

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes: { up: { frames: S.length, seconds: +((S[S.length - 1][0] - S[0][0]) / 1000).toFixed(2), treads: tr.size, speed: +spd.toFixed(2), maxDz: maxDz(SF), storey: ch }, half: H.p0, sides: SD, down: { storey: chd, maxDz: maxDz(DF) }, opening: OP, sprint: [SC.tWalk, SC.tRun], crouch: [SC.dropped, SC.back], fly: FL, straight: { endZ: ST.endZ, maxY: ST.maxY, minY: ST.minY }, auto: AU } }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
