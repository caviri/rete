// Trackpad in first person and flight (docs/building/mouse-look.js classifyWheel / wheelIntent, walk.js, fly.js, tools.js) and the aim after the lock.
// There is no trackpad here, so wheel events are synthesised on the 3D canvas as a browser delivers them: a two-finger scroll is a run of small,
// fractional or sideways deltas, a pinch the same with ctrlKey, a mouse wheel integer steps of 100. Asserts:
//   the heuristic classifies a table of samples (wheel steps with gaps, lines, small and fractional deltas, sideways deltas, rapid runs, the 300 ms memory);
//   first person, locked and not: deltaX turns by 0.0016 rad/px, deltaY tilts, a full swipe is 60 to 90 degrees, pitch stops at 1.4 rad, the instrument stays;
//   a mouse wheel step still changes the instrument and does not turn the view; a ctrlKey run narrows the field of view from 70 to 28, the reverse restores it,
//   defaultPrevented, and nothing is prevented or zoomed off the 3D view; setting off: the scroll switches instruments like a wheel, on: a wheel looks;
//   the setting is saved and the palette command cycles it; flight: scroll looks, the wheel still sets the speed, pinch zooms;
//   after the lock is released (freeMouse and the X key) the aim stays at the crosshair, still drawn, until the cursor has moved more than 4 px, then it follows it;
//   no page errors.
// Needs the network for the house and FZK_SYSTEMS_DIR as the other check_building*.mjs. A headless browser has no pointer lock: it is replaced as in check_building_look.mjs.
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();
const near = (x, y, e = 1e-6) => Math.abs(x - y) <= e;

function fakeLock() {
  const P = (window.__pl = { el: null });
  Object.defineProperty(Document.prototype, "pointerLockElement", { configurable: true, get() { return P.el; } });
  Element.prototype.requestPointerLock = function () { const el = this; return new Promise((res) => setTimeout(() => { P.el = el; document.dispatchEvent(new Event("pointerlockchange")); res(); }, 0)); };
  Document.prototype.exitPointerLock = function () { if (!P.el) return; P.el = null; setTimeout(() => document.dispatchEvent(new Event("pointerlockchange")), 0); };
}
function helpers() {
  const a = window.reteBuilding, cv = a.renderer.domElement;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 8000) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await sleep(20); return !!f(); };
  const r = cv.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  // one wheel event on the canvas; true when the page prevented its default
  const wheel = (o, el = cv) => { const e = new WheelEvent("wheel", { bubbles: true, cancelable: true, composed: true, deltaMode: 0, clientX: cx, clientY: cy, ...o }); el.dispatchEvent(e); return e.defaultPrevented; };
  // n events, as a run (they arrive in one task: no gap, as a pad's burst)
  const run = (n, o) => { let all = true; for (let i = 0; i < n; i++) all = wheel(o) && all; return all; };
  const rest = () => sleep(400);   // the gesture memory (300 ms) fades
  const W = () => a.walk.state;
  const move = (x, y, dx, dy) => cv.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, composed: true, pointerType: "mouse", pointerId: 1, isPrimary: true, clientX: x, clientY: y, movementX: dx, movementY: dy }));
  window.__tp = { a, cv, sleep, until, cx, cy, wheel, run, rest, W, move };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 560 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await page.addInitScript(fakeLock);
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
  await page.evaluate(helpers);
  const ev = (f, arg) => page.evaluate(f, arg);
  const ready = (Date.now() - t0) / 1000;

  // ---- the heuristic: a table of samples, each case on a memory of its own
  const H = await ev(async () => {
    const { classifyWheel } = await import("./building/mouse-look.js");
    const E = (deltaY, t, o = {}) => ({ deltaMode: 0, deltaX: 0, deltaY, timeStamp: t, ...o });
    const seq = (list) => { const mem = {}; return list.map((e) => classifyWheel(e, mem)); };
    return {
      step100: seq([E(100, 0)]), step120: seq([E(-120, 0)]), step240: seq([E(240, 0)]),
      stepsWithGaps: seq([E(100, 0), E(100, 200), E(100, 400), E(100, 900)]),
      stepsRapid: seq([E(120, 0), E(120, 8), E(120, 16)]),
      lines: seq([E(3, 0, { deltaMode: 1 }), E(3, 500, { deltaMode: 1 })]),
      linesSideways: seq([E(3, 0, { deltaMode: 1, deltaX: 2 })]),
      pages: seq([E(1, 0, { deltaMode: 2 })]),
      fractional: seq([E(4.25, 0)]), tiny: seq([E(0.5, 0)]), small: seq([E(12, 0)]), under40: seq([E(39, 0)]), at40: seq([E(40, 0)]),
      sideways: seq([E(0, 0, { deltaX: 1 })]), sidewaysWithY: seq([E(100, 0, { deltaX: 3 })]),
      rapidRun: seq([E(53, 0), E(53, 10), E(53, 20), E(53, 30), E(53, 700)]),
      slowInts: seq([E(53, 0), E(53, 60)]),
      memoryKeeps: seq([E(5.5, 0), E(100, 100), E(100, 250)]),
      memoryExpires: seq([E(5.5, 0), E(100, 500)]),
      wheelThenPad: seq([E(100, 0), E(2.5, 50), E(100, 120)]),
      zero: seq([E(0, 0)]),
    };
  });
  const eq = (k, want) => check(JSON.stringify(H[k]) === JSON.stringify(want), `classifyWheel ${k}: ${JSON.stringify(H[k])}, wanted ${JSON.stringify(want)}`);
  const W_ = "wheel", T_ = "trackpad";
  eq("step100", [W_]); eq("step120", [W_]); eq("step240", [W_]); eq("stepsWithGaps", [W_, W_, W_, W_]); eq("stepsRapid", [W_, W_, W_]);
  eq("lines", [W_, W_]); eq("linesSideways", [W_]); eq("pages", [W_]);
  eq("fractional", [T_]); eq("tiny", [T_]); eq("small", [T_]); eq("under40", [T_]); eq("at40", [W_]);
  eq("sideways", [T_]); eq("sidewaysWithY", [T_]);
  eq("rapidRun", [W_, T_, T_, T_, W_]); eq("slowInts", [W_, W_]);
  eq("memoryKeeps", [T_, T_, T_]); eq("memoryExpires", [T_, W_]); eq("wheelThenPad", [W_, T_, T_]); eq("zero", [W_]);

  // ---- first person, locked
  const S = await ev(async () => {
    const { a, until, W, wheel, run, rest, sleep } = window.__tp, R = {};
    await a.loadWalk(); a.walk.enter({ x: 2, y: 2, yaw: 0, storey: 0 }); R.locked = await until(() => W().locked);
    await until(() => !W().gliding); a.tools.select("hand"); await rest();
    R.mode = (await import("./building/mouse-look.js")).trackpadMode();
    const sel = () => a.tools.selected();
    // sideways: 10 x 30 px turn by -300 x 0.0016 rad
    let y0 = W().yaw, p0 = W().pitch; R.prevX = run(10, { deltaX: 30, deltaY: 0 }); await sleep(30);
    R.turn = { yaw: W().yaw - y0, pitch: W().pitch - p0, want: -300 * 0.0016, sel: sel() };
    await rest();
    // up and down: 10 x 12.5 px
    y0 = W().yaw; p0 = W().pitch; run(10, { deltaX: 0, deltaY: 12.5 }); await sleep(30);
    R.tilt = { yaw: W().yaw - y0, pitch: W().pitch - p0, want: -125 * 0.0016, sel: sel() };
    await rest();
    // a full swipe: 800 px
    a.walk.teleport(2, 2, { yaw: 0, pitch: 0 }); await rest(); y0 = W().yaw; run(10, { deltaX: -80, deltaY: 0 }); R.swipeDeg = (W().yaw - y0) * 180 / Math.PI;
    await rest();
    // the limits: pitch stops at +-1.4
    run(40, { deltaX: 0, deltaY: -60.5 }); R.up = W().pitch; await rest(); run(80, { deltaX: 0, deltaY: 60.5 }); R.down = W().pitch; R.sel = sel();
    a.walk.teleport(2, 2, { yaw: 0, pitch: 0 }); await rest();
    // a mouse wheel: steps of 100 cycle the instrument and do not turn the view
    y0 = W().yaw; p0 = W().pitch; const s0 = sel(); wheel({ deltaY: 100 }); await sleep(150); wheel({ deltaY: 100 }); await sleep(150);
    R.wheel = { sel0: s0, sel1: sel(), yaw: W().yaw - y0, pitch: W().pitch - p0 };
    a.tools.select("hand"); await rest();
    // a pinch: ctrlKey, small deltas; out narrows the field of view (70 to 28), in restores it; the page's own zoom is prevented
    y0 = W().yaw; R.fov0 = a.camera.fov; R.pinch = [];
    R.pinchPrevented = run(5, { ctrlKey: true, deltaY: -10 }); R.pinch.push(a.camera.fov);
    R.pinchPrevented = run(5, { ctrlKey: true, deltaY: -10 }) && R.pinchPrevented; R.pinch.push(a.camera.fov);
    run(3, { ctrlKey: true, deltaY: -10 }); R.pinch.push(a.camera.fov);   // past the limit: stays at 28
    R.pinchBack = run(5, { ctrlKey: true, deltaY: 10 }); R.pinch.push(a.camera.fov); run(5, { ctrlKey: true, deltaY: 10 }); R.pinch.push(a.camera.fov);
    R.pinchYaw = W().yaw - y0; R.pinchSel = sel();
    // not over the 3D view: nothing is prevented, nothing zooms
    R.offView = wheel({ ctrlKey: true, deltaY: -10 }, document.body); R.offFov = a.camera.fov;
    return R;
  });
  check(S.locked, "first person took the (stand-in) pointer lock");
  check(S.mode === "auto", "the setting starts at auto: " + S.mode);
  check(S.prevX, "the scroll events over the view are prevented");
  check(near(S.turn.yaw, S.turn.want) && near(S.turn.pitch, 0) && S.turn.sel === "hand", "deltaX turns by 0.0016 rad per px and the instrument stays: " + JSON.stringify(S.turn));
  check(near(S.tilt.pitch, S.tilt.want) && near(S.tilt.yaw, 0) && S.tilt.sel === "hand", "deltaY tilts by 0.0016 rad per px (scrolling down looks down) and the instrument stays: " + JSON.stringify(S.tilt));
  check(Math.abs(S.swipeDeg) >= 60 && Math.abs(S.swipeDeg) <= 90 && S.swipeDeg > 0, "a full swipe of 800 px (to the left) turns 60 to 90 degrees to the left: " + S.swipeDeg);
  check(near(S.up, 1.4) && near(S.down, -1.4) && S.sel === "hand", "the pitch stops at +-1.4 rad: " + JSON.stringify([S.up, S.down, S.sel]));
  check(S.wheel.sel1 !== S.wheel.sel0 && near(S.wheel.yaw, 0) && near(S.wheel.pitch, 0), "a mouse wheel step still changes the instrument and does not turn the view: " + JSON.stringify(S.wheel));
  check(near(S.fov0, 70) && near(S.pinch[0], 70 - 42 * 0.6, 0.01) && near(S.pinch[1], 28, 0.01) && near(S.pinch[2], 28, 0.01), "a pinch out narrows the field of view to 28 degrees and stops there: " + JSON.stringify([S.fov0, S.pinch]));
  check(S.pinchBack !== undefined && near(S.pinch[3], 70 - 42 * 0.4, 0.01) && near(S.pinch[4], 70, 0.01), "a pinch in restores it: " + JSON.stringify(S.pinch));
  check(S.pinchPrevented && S.pinchBack, "a pinch is prevented (the browser page does not zoom)");
  check(near(S.pinchYaw, 0) && S.pinchSel === "hand", "a pinch neither turns the view nor changes the instrument: " + JSON.stringify([S.pinchYaw, S.pinchSel]));
  check(S.offView === false && near(S.offFov, 70), "a pinch off the 3D view is left to the page: " + JSON.stringify([S.offView, S.offFov]));

  // ---- without the lock, the settings, the command
  const F = await ev(async () => {
    const { a, until, W, wheel, run, rest, sleep } = window.__tp, R = {};
    const sel = () => a.tools.selected();
    a.walk.freeMouse(); R.free = await until(() => W().free && !W().locked); a.tools.select("hand"); a.walk.teleport(2, 2, { yaw: 0, pitch: 0 }); await rest();
    let y0 = W().yaw; run(10, { deltaX: 30, deltaY: 0 }); await sleep(30); R.unlocked = { yaw: W().yaw - y0, sel: sel() };
    await rest();
    // off: the scroll is a wheel (it switches the instrument), a pinch still zooms
    a.shell.setTrackpad("off"); a.tools.select("hand"); a.walk.teleport(2, 2, { yaw: 0, pitch: 0 }); await rest();
    y0 = W().yaw; let p0 = W().pitch; run(10, { deltaX: 0, deltaY: 12.5 }); await sleep(150); R.off = { sel: sel(), yaw: W().yaw - y0, pitch: W().pitch - p0 };
    await rest(); run(5, { ctrlKey: true, deltaY: -10 }); R.offPinch = a.camera.fov; run(5, { ctrlKey: true, deltaY: 10 }); R.offPinchBack = a.camera.fov; await rest();
    // on: a mouse wheel step looks (a notch tilts by 100 x 0.0016) and does not switch
    a.shell.setTrackpad("on"); a.tools.select("hand"); a.walk.teleport(2, 2, { yaw: 0, pitch: 0 }); await rest();
    y0 = W().yaw; p0 = W().pitch; wheel({ deltaY: 100 }); await sleep(150); R.on = { sel: sel(), yaw: W().yaw - y0, pitch: W().pitch - p0 };
    await sleep(500); R.saved = (() => { try { return JSON.parse(localStorage.getItem("reteBuilding.ui.v1")).trackpad; } catch { return null; } })();
    // the palette command cycles auto, on, off: from on it goes to off, then auto
    R.cmd = a.commands.list().some((c) => c.id === "walk.trackpad");
    await a.commands.run("walk.trackpad"); R.cmd1 = (await import("./building/mouse-look.js")).trackpadMode();
    await a.commands.run("walk.trackpad"); R.cmd2 = (await import("./building/mouse-look.js")).trackpadMode();
    a.shell.setTrackpad("auto"); R.back = (await import("./building/mouse-look.js")).trackpadMode();
    return R;
  });
  check(F.free && near(F.unlocked.yaw, -0.48) && F.unlocked.sel === "hand", "without the pointer lock the scroll looks around too: " + JSON.stringify([F.free, F.unlocked]));
  check(F.off.sel !== "hand" && near(F.off.yaw, 0) && near(F.off.pitch, 0), "setting off: the scroll switches instruments like a wheel and does not look: " + JSON.stringify(F.off));
  check(near(F.offPinch, 70 - 42 * 0.6, 0.01) && near(F.offPinchBack, 70, 0.01), "setting off: a pinch still zooms: " + JSON.stringify([F.offPinch, F.offPinchBack]));
  check(F.on.sel === "hand" && near(F.on.pitch, -0.16) && near(F.on.yaw, 0), "setting on: a mouse wheel step looks (and does not switch): " + JSON.stringify(F.on));
  check(F.saved === "on", "the setting is kept with the page's saved state: " + F.saved);
  check(F.cmd && F.cmd1 === "off" && F.cmd2 === "auto" && F.back === "auto", "the palette command walk.trackpad cycles the setting: " + JSON.stringify([F.cmd, F.cmd1, F.cmd2, F.back]));

  // ---- the aim after the lock: the crosshair until the cursor has moved more than 4 px
  const A = await ev(async () => {
    const { a, until, W, move, cx, cy, rest, sleep } = window.__tp, R = {};
    a.walk.captureMouse(); R.locked = await until(() => W().locked); await rest();
    const id = (t) => (t ? t.id : null);
    let A0 = null, P = null;   // what the crosshair meets, and a point of the view that meets something else
    for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
      a.walk.teleport(2, 2, { yaw, pitch: 0 }); await sleep(60); A0 = id(a.walk.target());
      for (const [dx, dy] of [[-300, 0], [300, 0], [-200, 100], [200, 100], [-200, -100], [200, -100], [-380, 150], [380, 150]]) { const q = id(a.walk.target(cx + dx, cy + dy)); if (q !== A0) { P = { x: cx + dx, y: cy + dy, id: q }; break; } }
      if (P) break;
    }
    R.A0 = A0; R.P = P; R.cases = [];
    if (!P) return R;
    for (const how of ["freeMouse", "key X"]) {
      if (how === "key X") { a.walk.captureMouse(); await until(() => W().locked && !W().free); R.lockedAim = a.walk.aimCursor; dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true })); }
      else a.walk.freeMouse();
      await until(() => W().free && !W().locked);
      const cross = () => { const e = document.querySelector("#walkUi .wk-cross"); return !!e && getComputedStyle(e).display !== "none"; };
      const c = { how, free: W().free, aimStart: a.walk.aimCursor, atP0: id(a.walk.target(P.x, P.y)), cross0: cross() };
      move(P.x, P.y, 2, 1); await sleep(30);   // 2.2 px: not yet
      c.aimSmall = a.walk.aimCursor; c.atPSmall = id(a.walk.target(P.x, P.y)); c.crossSmall = cross();
      move(P.x + 1, P.y, 3, 0); await sleep(30);   // 5.2 px together: the cursor aims
      c.aimMoved = a.walk.aimCursor; c.atPMoved = id(a.walk.target(P.x, P.y)); c.crossMoved = cross(); c.ptr = W().ptr;
      R.cases.push(c);
    }
    return R;
  });
  check(A.locked, "the lock was taken again for the aim test");
  check(A.P != null, "a point of the view that meets something other than the crosshair does (the aim test needs one): " + JSON.stringify([A.A0, A.P]));
  if (A.P) {
    check(A.lockedAim === false, "while the lock is ours the cursor does not aim (aimCursor false)");
    for (const c of A.cases) {
      check(c.free && c.aimStart === false && c.atP0 === A.A0 && c.cross0, `${c.how}: right after the lock is released the aim is the crosshair's and the crosshair is drawn: ` + JSON.stringify([c.atP0, A.A0, c.aimStart, c.cross0]));
      check(c.aimSmall === false && c.atPSmall === A.A0 && c.crossSmall, `${c.how}: a move of 2 px does not change the aim: ` + JSON.stringify([c.aimSmall, c.atPSmall, c.crossSmall]));
      check(c.aimMoved === true && c.atPMoved === A.P.id && !c.crossMoved && c.ptr && c.ptr[0] === A.P.x + 1, `${c.how}: after more than 4 px the cursor aims and the crosshair is hidden: ` + JSON.stringify([c.aimMoved, c.atPMoved, A.P.id, c.crossMoved, c.ptr]));
    }
  }

  // ---- flight
  const Y = await ev(async () => {
    const { a, until, sleep, run, wheel, rest, W } = window.__tp, R = {};
    a.walk.leave(); await sleep(300); R.orbit = a.camera.fov;
    await a.loadFly(); a.fly.enter({ position: [-6, -4, 2], yaw: 0, pitch: 0 }); await sleep(100); await rest();
    const i0 = a.fly.info(); R.fov0 = a.camera.fov;
    run(10, { deltaX: 30, deltaY: 0 }); await sleep(30); const i1 = a.fly.info();
    R.turn = i1.yaw - i0.yaw; R.speed1 = i1.speed;
    await rest(); run(10, { deltaX: 0, deltaY: 12.5 }); await sleep(30); const i2 = a.fly.info(); R.tilt = i2.pitch - i1.pitch; R.speed2 = i2.speed;
    await rest(); const prevented = wheel({ deltaY: 100 }); await sleep(30); R.wheelSpeed = [i2.speed, a.fly.info().speed]; R.wheelPrevented = prevented; R.wheelYaw = a.fly.info().yaw - i2.yaw;
    await rest(); run(5, { ctrlKey: true, deltaY: -10 }); R.pinch = a.camera.fov; run(5, { ctrlKey: true, deltaY: -10 }); R.pinchMax = a.camera.fov; run(10, { ctrlKey: true, deltaY: 10 }); R.pinchBack = a.camera.fov;
    a.fly.leave(); await sleep(100); R.after = a.camera.fov;
    return R;
  });
  check(near(Y.turn, -0.48, 0.002) && near(Y.tilt, -0.2, 0.002) && near(Y.speed1, Y.speed2), "flight: the scroll turns and tilts and leaves the speed: " + JSON.stringify([Y.turn, Y.tilt, Y.speed1, Y.speed2]));
  check(Y.wheelSpeed[1] < Y.wheelSpeed[0] && near(Y.wheelYaw, 0) && Y.wheelPrevented, "flight: a mouse wheel step still sets the speed and does not turn: " + JSON.stringify([Y.wheelSpeed, Y.wheelYaw]));
  check(near(Y.fov0, 60, 0.01) && near(Y.pinch, 60 - 32 * 0.6, 0.01) && near(Y.pinchMax, 28, 0.01) && near(Y.pinchBack, 60, 0.01), "flight: a pinch narrows the view to 28 and back to 60: " + JSON.stringify([Y.fov0, Y.pinch, Y.pinchMax, Y.pinchBack]));
  check(near(Y.after, Y.orbit, 0.01), "leaving flight puts the field of view back: " + JSON.stringify([Y.after, Y.orbit]));
  check(errs.length === 0, "no page errors: " + errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, readyS: ready, seconds: (Date.now() - t0) / 1000, table: H, aim: A }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 400)] }, null, 2)); process.exit(1); });
